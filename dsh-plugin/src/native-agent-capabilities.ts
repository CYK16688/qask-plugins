import { ComparisonError } from '../../workbench-core/src/comparison-helpers.js'
import type { ComparisonMode } from '../../workbench-core/src/comparison-types.js'
import { optionalDshService } from './optional-host-service.js'
import { NativeSessionDeleteError, type NativeSessionDeletionLifecycle } from './session-delete-native.js'

type Host = {get?(name: string): unknown}
interface Composition {
  agentPreset?: string
  setup(context: unknown, agent: unknown): unknown
}
interface ControllerAgents {
  composeAgent?(preset?: string): Promise<Composition>
  serializeImageAdmission?<T>(agent: object, admit: () => Promise<T>): Promise<T>
}
interface PermissionPresets {
  defaultPreset?: string
  names: readonly string[]
  resolve(name: string): {sandbox: string; approval: string}
}

const unsupported = () => new ComparisonError('unavailable',
  '当前 DSH 无法装配会话预设或同步模型选择，请更新 DSH 和请外援后重新打开工作台。', 503)

/** Resolve the current Cordis provider on each operation, including after a plugin reload. */
export function nativeAgentCapabilities(ctx: Host, signal: AbortSignal) {
  const service = (key: string) => optionalDshService(ctx, key)
  const agents = (): ControllerAgents | undefined => service('sessionController')?.agents
  function permissions(): PermissionPresets | undefined {
    const current = service('permissionPresets')
    if (current != null && (!Array.isArray(current.names) || typeof current.resolve !== 'function')) throw unsupported()
    return current
  }

  async function compose(preset?: string): Promise<Composition> {
    const current = agents()
    if (typeof current?.composeAgent !== 'function') throw unsupported()
    const result = await current.composeAgent(preset)
    if (typeof result?.setup !== 'function' ||
        (result.agentPreset !== undefined && typeof result.agentPreset !== 'string')) throw unsupported()
    return result
  }

  async function serializeSelection<T>(agent: object, admit: () => Promise<T>): Promise<T> {
    const current = agents()
    if (typeof current?.serializeImageAdmission !== 'function') throw unsupported()
    return current.serializeImageAdmission(agent, admit)
  }

  function permissionPreset(mode: ComparisonMode, presets = permissions()): string | undefined {
    return presets?.names.find(name => {
      const spec = presets.resolve(name)
      return mode === 'trial' ? spec.sandbox === 'workspace-write' && spec.approval === 'ask'
        : spec.sandbox === 'read-only' && spec.approval === 'never'
    })
  }

  function seedPermissions(input: {
    mode: ComparisonMode; taskMode?: ComparisonMode; nativeWorkbench: boolean; requireNativeTrialSandbox: boolean; inherited: boolean
  }) {
    const presets = permissions()
    if (input.taskMode || input.requireNativeTrialSandbox || !input.nativeWorkbench) {
      const mode = input.taskMode ?? input.mode
      const name = permissionPreset(mode, presets)
      if (mode === 'trial') {
        if (input.nativeWorkbench && !name) {
          throw new ComparisonError('unavailable', '当前 DSH 未提供带审批的工作区写入预设。', 503)
        }
        return {preset: name, sandbox: 'workspace-write', approval: 'ask'}
      }
      return {preset: name ?? (input.taskMode ? 'custom' : presets?.defaultPreset), sandbox: 'read-only', approval: 'never'}
    }
    if (input.inherited || presets?.defaultPreset === undefined) return
    const preset = presets.defaultPreset
    const {sandbox, approval} = presets.resolve(preset)
    return {preset, sandbox, approval}
  }

  // The factory disposer is the only public capability that releases an Agent's
  // writer handle and registry entries together. Do not detach live stores by hand.
  let ownedDisposers = new WeakMap<object, () => Promise<void>>()
  const sessionDisposer = (id: string) =>
    ownedDisposers.get(service('agents')?.get?.(id)) ?? nativeCandidateLifecycleDisposer(ctx, id)
  function rememberHandle(handle: {agent: object; dispose?: () => Promise<void>}) {
    const {agent, dispose} = handle
    if (!signal.aborted && typeof dispose === 'function' && !ownedDisposers.has(agent)) {
      ownedDisposers.set(agent, () => dispose.call(handle))
    }
  }
  const sessionRelease: NativeSessionDeletionLifecycle = {
    canReleaseIdle: id => typeof service('sessions')?.flush === 'function' && Boolean(sessionDisposer(id)),
    releaseIdle: async id => {
      const agent = service('agents')?.get?.(id)
      if (!agent || agent.status !== 'idle' || agent.inbox?.hasPending) {
        throw new NativeSessionDeleteError('busy', '此会话仍在运行或有待处理消息，请稍后重试。')
      }
      await service('sessions').flush(agent.session)
      const dispose = sessionDisposer(id)
      if (!dispose || service('agents')?.get?.(id) !== agent || agent.status !== 'idle' || agent.inbox?.hasPending) {
        throw new NativeSessionDeleteError('busy', 'DSH 暂时无法释放此会话，请稍后重试。')
      }
      await dispose()
      ownedDisposers.delete(agent)
    },
  }
  signal.addEventListener('abort', () => { ownedDisposers = new WeakMap() }, {once: true})
  return {
    canCompose: () => typeof agents()?.composeAgent === 'function',
    canSerialize: () => typeof agents()?.serializeImageAdmission === 'function',
    compose, serializeSelection, permissionPreset, seedPermissions, rememberHandle, sessionRelease,
  }
}

/**
 * Compatibility boundary for DSH versions whose Session controller discards the
 * AgentHandle returned by resume(). Invoke its original lifecycle effect, never
 * detach registry entries or close a writer handle independently.
 */
export function nativeCandidateLifecycleDisposer(ctx: Host, sessionId: string): (() => Promise<void>) | undefined {
  const service = (key: string) => optionalDshService(ctx, key)
  const agent = service('agents')?.get?.(sessionId)
  const session = service('sessions')?.get?.(sessionId)
  if (!agent || !session || agent.session !== session || agent.id !== sessionId || session.header?.id !== sessionId) return
  const readOwner = () => {
    const controller = service('sessionController')
    const original = controller?.[Symbol.for('cordis.original')] ?? controller
    return original?.agents?.ctx?.fiber
  }
  const label = `agentLoop.lifecycle(${sessionId})`
  const metadataKey = Symbol.for('cordis.effect')
  const readBinding = () => {
    try {
      const owner = readOwner()
      const registered = owner?._disposables
      if (typeof registered?.[Symbol.iterator] !== 'function' || typeof owner.getEffects !== 'function') return
      const effects = [...registered].filter(dispose => typeof dispose === 'function' && dispose[metadataKey]?.label === label)
      if (effects.length !== 1) return
      const dispose = effects[0]
      const metadata = dispose[metadataKey]
      const diagnostics = owner.getEffects()
      if (Array.isArray(diagnostics) && diagnostics.includes(metadata)) return {owner, dispose, metadata}
    } catch { /* Unsupported lifecycle shape. Retain the registered session. */ }
  }
  const binding = readBinding()
  if (!binding) return
  return async () => {
    const current = readBinding()
    if (service('agents')?.get?.(sessionId) !== agent || service('sessions')?.get?.(sessionId) !== session ||
      agent.status !== 'idle' || agent.inbox?.hasPending || current?.owner !== binding.owner ||
      current?.dispose !== binding.dispose || current?.metadata !== binding.metadata) {
      throw new NativeSessionDeleteError('busy', 'DSH 会话或其生命周期已变化，未删除会话')
    }
    await binding.dispose()
  }
}
