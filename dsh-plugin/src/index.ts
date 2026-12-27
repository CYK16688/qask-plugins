import manifest from '../package.json' with { type: 'json' }
import { mkdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createNativeWebWindow, supportsNativeWindow } from '../../workbench-core/src/native-web-window.js'
import { workbenchGroup, workbenchMembers } from '../../workbench-core/src/comparison-helpers.js'
import { createComparisonHandlers, createSessionManagementHandlers, requireSessionId, requireString } from '../../workbench-core/src/api.js'
import { createWorkbenchHttpHandler, WORKBENCH_API_PREFIXES } from '../../workbench-core/src/api-transport.js'
import { ComparisonError } from '../../workbench-core/src/comparison-helpers.js'
import type { WorkbenchDataScope } from '../../workbench-core/src/data-home.js'
import { setPlatformName } from '../../workbench-core/src/platform.js'
import { ComparisonService } from './comparison.js'
import { registerComparisonTools } from './comparison-tools.js'
import { supportsSessionDeletion } from './session-delete-native.js'
import { createSessionDeletion, createWorkbenchSessionDeletion } from './session-deletion.js'
import { installNativeWorktreeHooks } from './native-worktree-hooks.js'
import { listComparisonModels, validateComparisonModel } from './model-catalog.js'
import type { MultipaneHostContext } from './host-context.js'
import { mapDshHostError } from './host-errors.js'
import { dshWorkbenchData } from './workbench-data.js'
import { dshWorkbenchPolicy } from './workbench-adoption.js'
import { openDshWorkbenchStorage, type DshWorkbenchStorage } from './workbench-storage.js'
import { RETIRED_RUN_RECORD_PREFIX } from './workbench-records.js'
import { listRecoveredWorkbenches } from './workbench-reconciliation.js'

export type { AgentFace, MultipaneHostContext, SessionFace } from './host-context.js'
export const name = 'dsh-qask'
export const inject = ['webServer', 'sessions', 'sessionData', 'modelController', 'agents', 'sessionController', 'agentDefaultModel', 'llm', 'sessionQuery', 'workspaceRegistry', 'workingDirectory', 'sessionPersistence', 'storageDomain']

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

export async function apply(ctx: MultipaneHostContext): Promise<void> {
  // Check the runtime contract before taking a lock or touching user storage.
  for (const [name, method] of Object.entries({
    'webServer.register': ctx.webServer?.register, effect: ctx.effect, on: ctx.on,
    'sessionController.resolveAgent': ctx.sessionController?.resolveAgent,
    'sessions.flush': ctx.sessions?.flush, 'modelController.catalog': ctx.modelController?.catalog,
  })) {
    if (typeof method !== 'function') throw new Error(`DSH 缺少必要接口 ${name}，请外援未启动。`)
  }
  const data = dshWorkbenchData()
  await data.run(async () => {
    const storage = await openDshWorkbenchStorage(ctx, data)
    try {
      if (storage.recovery) mountStorageRecovery(ctx, data, storage)
      else await mountWorkbench(ctx, storage)
    }
    catch (error) {
      await storage.close()
      throw error
    }
  })
}

function mountStorageRecovery(ctx: MultipaneHostContext, data: WorkbenchDataScope, storage: DshWorkbenchStorage): void {
  const needsRecovery = async () => {
    throw new ComparisonError('state-recovery-required', '请先恢复工作台存储。', 503)
  }
  const handlers = new Map<string, (payload: Record<string, unknown>) => Promise<unknown>>([
    ['comparison.prepare', needsRecovery],
    ['comparison.standalone.prepare', needsRecovery],
    ['comparison.state.backups', async () => ({...await storage.store.stateBackups(), recovery: storage.recovery})],
    ['comparison.state.restore', async payload => {
      const restored = await storage.store.restoreStateBackup(requireString(payload, 'backupId'),
        requireString(payload, 'expectedRevision'), requireString(payload, 'digest'), payload.confirmLegacyScope === true)
      return {restored: true, ...restored, restartRequired: true}
    }],
  ])
  ctx.effect(() => () => storage.close(), 'qask: storage recovery lifecycle')
  registerWorkbenchApi(ctx, data, handlers, needsRecovery)
}

// Use the running profile's installation anchor, never a potentially stale
// copy of DSH in the user's node_modules. Diagnostics must not block startup.
async function hostVersion(ctx: MultipaneHostContext) {
  try {
    const anchor = ctx.get?.('profileContext')?.installAnchor
    if (typeof anchor !== 'string' || !isAbsolute(anchor)) return
    const {name, version} = JSON.parse(await readFile(anchor, 'utf8'))
    if (name === '@deepseek-ai/dsh' && typeof version === 'string' && /^\d+\.\d+\.\d+[-+.\w]*$/.test(version)) return version
  } catch { /* Older hosts may not expose the profile. */ }
}

async function mountWorkbench(ctx: MultipaneHostContext, storage: DshWorkbenchStorage): Promise<void> {
  // The shared core renders platform names in its user-facing text; tell it which
  // host this is. DSH stays "DSH"; other adapters pass their own name.
  setPlatformName('DSH')
  const comparisons = new ComparisonService(ctx, {
    store: storage.store,
    storage,
    policy: dshWorkbenchPolicy,
    validateModel: model => validateComparisonModel(ctx, model),
    models: () => listComparisonModels(ctx),
  })
  await comparisons.native.migrateLegacyOwnership()
  await comparisons.native.reconcileReservedCandidates()
  const sessionDeletion = createSessionDeletion(comparisons.native.nativeSessionDeletion, comparisons)
  const workbenchDeletion = createWorkbenchSessionDeletion(comparisons.workbenchSessionDeletion, comparisons)
  const {data} = comparisons.store
  ctx.effect(() => {
    const dispose = data.run(() => comparisons.activate())
    return () => data.run(async () => { try { await dispose() } finally { await storage.close() } })
  }, 'qask: workbench lifecycle')
  const prepareNativeWorktree = installNativeWorktreeHooks(ctx, comparisons)
  ctx.on?.('workspace/session-unarchiving', ({ sessionId }) => data.run(() =>
    comparisons.noteIndividuallyRestoredMember(sessionId).catch(error => {
      console.warn('[请外援] 暂时无法保存子会话的侧栏显示状态：', errorMessage(error))
    })))
  let resumed: Promise<void> | undefined
  ctx.effect(() => data.run(() => {
    const logError = (error: unknown) => console.warn('[请外援] 会话永久删除尚未完成：', errorMessage(error))
    resumed = sessionDeletion.resume(logError).catch(logError)
      .then(() => workbenchDeletion.resume(logError)).catch(logError)
  }), 'qask: resume confirmed session deletions')
  if (ctx.inject) ctx.inject(['tools'], scope => registerComparisonTools(scope, comparisons))
  else if (ctx.get?.('tools')) registerComparisonTools(ctx, comparisons)
  const handlers = createSessionManagementHandlers(comparisons, sessionDeletion, workbenchDeletion)
  // The profile is owned by this DSH installation, independent of the current project or plugin version.
  const webDirectory = join(data.paths.stateDirectory, 'web-window')
  const webWindow = createNativeWebWindow(webDirectory)
  ctx.effect(() => () => webWindow.close(), 'qask: standalone web window')
  handlers.set('native.session.capabilities', async () => {
    const version = await hostVersion(ctx)
    return {deletion: supportsSessionDeletion(ctx), plugin: manifest.version, version,
      workbench: comparisons.native.canCreateWorkbench()}
  })
  handlers.set('native.web.capabilities', async () => ({ window: supportsNativeWindow() }))
  handlers.set('native.web.open', async () => {
    if (!supportsNativeWindow()) throw new ComparisonError('bad-state', '独立网页窗口需要 macOS 14 或更高版本。')
    try {
      await mkdir(webDirectory, {recursive: true, mode: 0o700})
      await webWindow.open()
      return { opened: true }
    } catch {
      throw new ComparisonError('bad-state', '无法打开独立网页窗口，请检查插件安装后重试。')
    }
  })
  handlers.set('comparison.workbench.retired', async () => {
    await resumed
    return storage.listRecords<boolean>(RETIRED_RUN_RECORD_PREFIX)
      .flatMap(([key, retired]) => retired === true ? [key.slice(RETIRED_RUN_RECORD_PREFIX.length)] : [])
  })
  handlers.set('comparison.workbench.recovered', () => listRecoveredWorkbenches(ctx, storage, comparisons.native))
  // The history list intentionally hides empty runs. An active workbench
  // still needs live membership before the first message or draft.
  const activeGroups = async (sessionId: string, id?: string) => {
    const match = id ? await storage.store.readRunMetadata(id) : undefined
    const runs = id ? match ? [match] : [] : (await storage.store.readMetadata()).runs
    const archived = new Set<string>(ctx.get?.('workspaceRegistry')?.archivedSessionIds ?? [])
    return runs.flatMap(run => {
      if (!run.nativeWorkbench || run.archivedAt || run.workbenchDeletion || run.dismissedAt) return []
      if (run.sourceSessionId !== sessionId && !run.routes.some(route => route.sessionId === sessionId)) return []
      const members = workbenchMembers(run, archived, 'display')
      if (!members.some(member => member.sessionId === sessionId && !member.archived)) return []
      const group = workbenchGroup(run, members, {})
      const removed = run.routes.filter(route => route.releasedWorktree || route.cleanedAt).map(route => route.sessionId)
      return [{...group, removed}]
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  handlers.set('native.collaboration.groups', p => activeGroups(requireSessionId(p, 'sessionId'),
    p.runId === undefined ? undefined : requireString(p, 'runId')))
  // Resolve the owning checkout from the Session, including a native worktree.
  // The project root in the client list can name a different checkout.
  handlers.set('native.review.context', async p => {
    const sessionId = requireSessionId(p, 'sessionId')
    const cwd = await comparisons.native.readSessionDirectory(sessionId)
    if (!cwd) throw new ComparisonError('bad-state', '所选窗口已变化，请重新核对。')
    if (ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(sessionId)) {
      throw new ComparisonError('session-archived', '原会话已归档', 409)
    }
    const groups = await activeGroups(sessionId, p.runId === undefined ? undefined : requireString(p, 'runId'))
    const active = groups.length === 1 ? groups[0] : undefined
    const member = active?.members.find(item => item.sessionId === sessionId)
    if ((p.runId !== undefined && !active) || member?.unavailable || active?.removed.includes(sessionId)) {
      throw new ComparisonError('bad-state', '所选窗口已变化，请重新核对。')
    }
    return {cwd, origin: active?.id, ...(member ? {title: member.title, generatedTitle: member.generatedTitle} : {})}
  })
  handlers.set('native.worktree.prepare', async (p) => {
    const sessionId = requireSessionId(p, 'sessionId')
    const cwd = await comparisons.native.readSessionDirectory(sessionId)
    return {restored: await prepareNativeWorktree(sessionId, cwd)}
  })
  for (const [method, handler] of createComparisonHandlers(comparisons)) {
    handlers.set(method, p => {
      if (Array.isArray(p.admittingSessionIds) && p.admittingSessionIds.length) {
        const hints = p.admittingSessionIds.slice(0, 64)
        const ids = hints.flatMap(sessionId => {
          try { return [requireSessionId({sessionId}, 'sessionId')] } catch { return [] }
        })
        return comparisons.native.withNativePromptHints(ids, () => handler(p))
      }
      return handler(p)
    })
  }
  registerWorkbenchApi(ctx, data, handlers)
}

function registerWorkbenchApi(ctx: MultipaneHostContext, data: WorkbenchDataScope,
  handlers: Parameters<typeof createWorkbenchHttpHandler>[0],
  fallback?: NonNullable<Parameters<typeof createWorkbenchHttpHandler>[1]>['fallback']): void {
  const handler = createWorkbenchHttpHandler(handlers, {
    allowWhitespaceBody: true,
    mapError: mapDshHostError,
    ...(fallback && { fallback }),
  })
  for (const path of WORKBENCH_API_PREFIXES) ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path, auth: 'required',
    handler(request, response, peer) {
      if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted !== false) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ok: false, error: {code: 'forbidden', message: 'forbidden'}}))
        return
      }
      return data.run(() => handler(request, response))
    },
  }), 'qask: api')
}
