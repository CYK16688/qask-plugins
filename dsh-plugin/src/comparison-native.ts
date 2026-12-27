import { nativeAgentCapabilities } from './native-agent-capabilities.js'
import { mergeTestExecution } from './merge-test-execution.js'
import { createNativeSessionDeletion } from './session-delete-native.js'
import { optionalDshService } from './optional-host-service.js'
import { comparisonStorageGit } from '../../workbench-core/src/comparison-snapshot.js'
import { listWorktrees } from '../../workbench-core/src/worktree.js'
import { dshModelConfigError, missingSession, unavailableModel } from './host-errors.js'
import { ComparisonError } from '../../workbench-core/src/comparison-helpers.js'
import { hasPendingNativeInput, validateBoundary } from '../../workbench-core/src/native-events.js'
import { ADOPTION_CONTEXT_RECORD, adoptionContextText, type AdoptionContextInput,
  type CandidateArchiveInput, type CandidateArchiveOptions, type CandidateConfiguration, type CandidateIdentity, type CandidateInput,
  type ComparisonNativeEvent, type ComparisonNativeObservation, type Delivery, type DeliveryInput } from '../../workbench-core/src/host.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
export { latestSafeBoundary, validateBoundary } from '../../workbench-core/src/native-events.js'
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ComparisonChild, ComparisonModel } from '../../workbench-core/src/comparison-types.js'
import type { DshWorkbenchStorage } from './workbench-storage.js'
import { CANDIDATE_RECORD_PREFIX, adoptionKey, candidateKey, testWitnessKey, removeSessionRecords,
  type DshAdoptionRecord, type DshTestWitness, type DshCandidateOwnership } from './workbench-records.js'
import { MAX_BROADCAST_CHARS } from '../../workbench-core/src/comparison-types.js'
import type { TestCheckoutWitness } from '../../workbench-core/src/test-evidence.js'

export type { ComparisonNativeEvent, ComparisonNativeObservation } from '../../workbench-core/src/host.js'

type ApprovalPolicy = 'ask' | 'never'

function hasPublicApprovalPolicy(approval: any): boolean {
  return typeof approval?.overrideOf === 'function' && Boolean(approval.config && typeof approval.config === 'object')
}

function liveApprovalPolicy(approval: any, session: unknown): ApprovalPolicy | undefined {
  try {
    // The host publishes the session override and default separately.
    const policy = hasPublicApprovalPolicy(approval) ? approval.overrideOf(session) ?? approval.config.policy ?? 'ask' :
      typeof approval?.effectivePolicy === 'function' ? approval.effectivePolicy(session) : undefined
    return policy === 'ask' || policy === 'never' ? policy : undefined
  } catch { return undefined }
}

type PendingMessage = { id: string; source?: { kind?: string; rpcId?: string } }

// DSH parks these context updates until the next user turn. They never start
// work by themselves. Preserve the messages and keep fork validation strict.
function passiveStep(message: PendingMessage): boolean {
  const source = message?.source
  return !!source && Object.keys(source).length === 1 &&
    (source.kind === 'working-directory' || source.kind === 'user-approval' ||
     source.kind === 'model-selection' || source.kind === 'tool-registry')
}

function liveInputPending(inbox?: {hasPending?: boolean; nextTurn?: PendingMessage[]; nextStep?: PendingMessage[]}): boolean {
  if (!inbox) return false
  if (inbox.nextTurn?.length) return true
  if (Array.isArray(inbox.nextStep) && inbox.nextStep.length) {
    return !Array.isArray(inbox.nextTurn) || !inbox.nextStep.every(passiveStep)
  }
  return inbox.hasPending !== false
}


const OWNERSHIP_RECORD = 'plugin:dsh-multipane/comparison-candidate'
const CANDIDATE_CONTEXT = 'qask:comparison-restrictions'
const READ_TOOLS = new Set(['read', 'grep', 'glob', 'read_image'])
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const EXEC_TOOLS = new Set(['bash', 'pwsh'])
const DELEGATION_TOOLS = new Set(['subagent', 'subagent_fork', 'spawn_teammate'])
const TEAM_TOOLS = new Set(['spawn_teammate', 'wait_agent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'])
const ADJACENT_TOOLS = new Set(['list_agents', 'list_subagent_models', 'send_message', 'interrupt_agent'])
const PTC_READ_EXAMPLE = 'console.log(JSON.stringify(await tools.read({"file_path":"README.md"})));'


/** Match the native controller's ownership check. Ordinary forks also carry parentSession. */
export function isNativeSubagent(agent: any): boolean {
  const header = agent?.session?.header
  if (header?.origin === 'subagent') return true
  if (typeof header?.parentSession !== 'string') return false
  const agents = agent.ctx?.get?.('agents')
  const parent = agents?.get?.(header.parentSession)
  return Boolean(parent && agents.isOwnedBy?.(header.id, parent))
}

type ComparisonAdapterSetting = 'comparisonNativeTrialSandbox' | 'comparisonChildApproval' |
  'comparisonRequireLiveModel'

export function comparisonAdapterSetting(ctx: any, key: ComparisonAdapterSetting): any {
  return optionalDshService(ctx, key)
}

function legacyIdentity(header: any, event?: ComparisonNativeEvent): CandidateIdentity | undefined {
  const data = event?.data
  const repoRoot = data?.repoRoot ?? data?.cwd
  if (header?.isSeeded !== true || header.origin === 'subagent' || header.parentSession !== undefined ||
    event?.type !== OWNERSHIP_RECORD || event.ignorable !== true || (data?.version !== 1 && data?.version !== 2) ||
    data.sessionId !== header.id || !Number.isSafeInteger(data.atSeq) || data.atSeq + 2 !== event.seq ||
    typeof data.sourceSessionId !== 'string' || !data.sourceSessionId || data.sourceSessionId === header.id ||
    typeof data.runId !== 'string' || !data.runId ||
    (data.nativeWorkbench !== undefined && (data.nativeWorkbench !== true || data.version !== 2 || data.restoredPlan === true)) ||
    (data.taskMode !== undefined && (data.nativeWorkbench !== true || !['plan', 'trial'].includes(data.taskMode as string))) ||
    (data.chatOnly !== undefined && (data.chatOnly !== true || data.nativeWorkbench !== true || data.taskMode !== 'plan')) ||
    (data.implementationContinuation !== undefined && (data.implementationContinuation !== true || data.nativeWorkbench !== true ||
      data.mode !== 'trial' || data.taskMode !== 'trial' || data.chatOnly || data.atSeq < 0)) ||
    (data.mergeContinuation !== undefined && (data.mergeContinuation !== true || data.nativeWorkbench !== true ||
      data.standalone !== true || data.mode !== 'plan' || data.cwd !== repoRoot || data.atSeq < 0 ||
      data.implementationContinuation !== undefined || data.workspaceContinuation !== undefined || data.restoredPlan !== undefined ||
      data.taskMode !== undefined || data.chatOnly !== undefined)) ||
    (data.workspaceContinuation !== undefined && (data.workspaceContinuation !== true || data.nativeWorkbench !== true ||
      data.mode !== 'plan' || data.atSeq < 0 || data.implementationContinuation !== undefined || data.restoredPlan !== undefined ||
      data.taskMode !== (data.chatOnly ? 'plan' : undefined))) ||
    (data.standalone === true && !data.implementationContinuation && !data.mergeContinuation && !data.workspaceContinuation
      ? data.atSeq !== -1 : data.atSeq < (data.nativeWorkbench ? -1 : 0)) ||
    (data.layoutManaged !== undefined && (data.layoutManaged !== true || data.standalone !== true || data.version !== 2)) ||
    (data.taskModelManaged !== undefined && (data.taskModelManaged !== true || data.nativeWorkbench !== true || data.standalone === true || data.version !== 2)) ||
    (data.restoredPlan !== undefined && (data.restoredPlan !== true || data.standalone === true || data.mode !== 'plan' || data.version !== 2)) ||
    (data.model === undefined ? data.standalone !== true && data.nativeWorkbench !== true : !isModelSelection(data.model)) || repoRoot !== header.cwd ||
    typeof repoRoot !== 'string' || typeof data.cwd !== 'string' || !contains(repoRoot, data.cwd) ||
    (data.mode !== 'plan' && data.mode !== 'trial') ||
    (data.version === 2 ? data.repoRoot !== repoRoot || typeof data.sourceCwd !== 'string' || !isAbsolute(data.sourceCwd) ||
      typeof data.instruction !== 'string' || typeof data.testCommand !== 'string' :
      data.instruction !== undefined || data.testCommand !== undefined)) return undefined
  return { ...data, repoRoot } as unknown as CandidateIdentity
}

function isModelSelection(value: any): value is ComparisonModel {
  return typeof value?.provider === 'string' && Boolean(value.provider) &&
    typeof value.model === 'string' && Boolean(value.model)
}

function ownedModelSelection(events: ComparisonNativeEvent[], inheritedEventCount: number): ComparisonModel | undefined {
  // Forked history retains its model provenance, but it is not a choice for
  // this external window. Fold only the native selections/requests it owns.
  let pending: ComparisonModel | undefined
  let lastUsed: ComparisonModel | undefined
  for (let index = inheritedEventCount; index < events.length; index++) {
    const event = events[index]!
    if (event.type === 'model/selection') pending = isModelSelection(event.data) ? copyModelSelection(event.data) : undefined
    else if (event.type === 'request/header' && isModelSelection(event.data.header?.config)) {
      lastUsed = copyModelSelection(event.data.header.config)
      if (event.data.header.adapterDefaults?.reasoningEffort === true) delete lastUsed.reasoningEffort
      if (isDeepStrictEqual(pending, lastUsed)) pending = undefined
    }
  }
  return pending ?? lastUsed
}

function ownedSessionModel(session: any): ComparisonModel | undefined {
  return ownedModelSelection(session.snapshotEvents(session.inheritedEventCount), 0)
}

function copyModelSelection(selection: ComparisonModel & { reasoningEffort?: string }): ComparisonModel {
  const { provider, model, reasoningEffort } = selection
  return { provider, model, ...(typeof reasoningEffort === 'string' && reasoningEffort ? { reasoningEffort } : {}) }
}

function directorySeedDigest(event?: ComparisonNativeEvent): string | undefined {
  if (event?.type !== 'working-directory/change' || typeof event.data.cwd !== 'string') return
  return createHash('sha256').update(JSON.stringify([event.time, event.data.cwd])).digest('hex')
}

function requestMatches(message: { source?: { kind?: unknown; rpcId?: unknown } } | null | undefined, requestId: string) {
  return message?.source?.kind === 'user' && message.source.rpcId === requestId
}

function queuedRequest(agent: any, requestId: string): Delivery | undefined {
  const turn = agent.inbox.nextTurn.find((message: PendingMessage) => requestMatches(message, requestId))
  if (turn) return { status: 'queued', occurrenceId: turn.id }
  const step = agent.inbox.nextStep.find((message: PendingMessage) => requestMatches(message, requestId))
  if (step) return { status: 'steered', occurrenceId: step.id }
}

function ownEvents(session: any): ComparisonNativeEvent[] {
  return session.snapshotEvents(firstOwnedEvent(session))
}

function firstOwnedEvent(session: any): number {
  const first = session.inheritedEventCount + 1
  return session.eventAt?.(first)?.type === OWNERSHIP_RECORD ? first + 1 : first
}

function finishedPlan(identity: CandidateIdentity, events: ComparisonNativeEvent[]) {
  return identity.restoredPlan === true || events.some((event) => event.type === 'turn/end' && event.data.reason?.kind === 'completed')
}

function childSettlements(events: readonly ComparisonNativeEvent[], inheritedEventCount: number) {
  const returned: NonNullable<ComparisonNativeObservation['childSettlements']> = []
  const workflows = new Map<string, Map<number, { sessionId: string; outcome?: 'completed' | 'failed' }>>()
  for (const event of events.slice(inheritedEventCount)) {
    const source = event.data.source as { kind?: unknown; form?: unknown; senderSessionId?: unknown } | undefined
    const { type, seq, time } = event
    if (type === 'user/message' && event.surfaceOp === 'append' && source?.kind === 'subagent-settled' &&
      source.form === 'notice' && typeof source.senderSessionId === 'string') {
      returned.push({ sessionId: source.senderSessionId, seq, time })
    }
    // Foreground workflow children return to the awaiting tool, so the native
    // recorder closes their structured run instead of injecting an inbox notice.
    const { runId } = event.data
    if (typeof runId !== 'string' || !type.startsWith('tool-workflow/')) continue
    if (type === 'tool-workflow/run-start') {
      workflows.set(runId, new Map())
      continue
    }
    const members = workflows.get(runId)
    if (!members) continue
    if (type === 'tool-workflow/run-end') {
      for (const { sessionId, outcome } of members.values()) {
        if (outcome) returned.push({ sessionId, seq, time, outcome: event.data.stopReason === 'completed' ? outcome : 'failed' })
      }
      workflows.delete(runId)
      continue
    }
    const ordinal = event.data.seq
    if (!Number.isSafeInteger(ordinal)) continue
    if (type === 'tool-workflow/agent-start' && typeof event.data.childId === 'string') {
      members.set(ordinal, { sessionId: event.data.childId })
    }
    const member = members.get(ordinal)
    if (type === 'tool-workflow/agent-end' && member &&
      (event.data.outcome === 'completed' || event.data.outcome === 'failed')) member.outcome = event.data.outcome
  }
  return returned
}

function consumedRequest(event: ComparisonNativeEvent, requestId: string) {
  return event.type === 'user/message' && requestMatches(event.data.message ?? event.data, requestId)
}

function recordedRequest(event: ComparisonNativeEvent, requestId: string) {
  return consumedRequest(event, requestId) ||
    (event.type === 'agent/inbox/spliced' && event.data.inserted?.some((message) => requestMatches(message, requestId)))
}

type NativeMaterial = { type: 'file' | 'image'; attachment: { attachmentId: string; name?: string } }

function sessionMaterials(session: any): NativeMaterial[] {
  const refs = new Map<string, NativeMaterial>()
  for (const message of session.deriveMessages?.() ?? []) {
    for (const block of message.content) {
      if ((block.type === 'file' || block.type === 'image') && typeof block.attachment?.attachmentId === 'string') {
        refs.set(block.type + ':' + block.attachment.attachmentId, block)
      }
    }
  }
  return [...refs.values()]
}

function materialPath(agent: any, material: NativeMaterial): string | undefined {
  const attachments = agent.ctx.get('attachments')
  const hostPath = material.type === 'file'
    ? attachments?.fileHostPath(material.attachment)
    : attachments?.imageHostPath(material.attachment)
  return typeof hostPath === 'string' ? hostPath : undefined
}

function isSessionMaterialRead(agent: any, name: string, path: unknown) {
  if ((name !== 'read' && name !== 'read_image') || typeof path !== 'string' || !isAbsolute(path)) return false
  try {
    const resolved = realpathSync.native(path)
    return sessionMaterials(agent.session).some((material) => {
      const hostPath = materialPath(agent, material)
      const processPath = hostPath && agent.ctx.get('fs')?.processPathFromHostPath?.(hostPath)
      return typeof processPath === 'string' && resolved === canonical(processPath)
    })
  } catch { return false }
}

function canonical(path: string) {
  try { return realpathSync.native(path) } catch { return path }
}

// DSH's sandbox-policy-git registers the common Git directory on a live
// linked checkout. The registration belongs to that checkout, never the fork.
// Compare all other grants exactly. Do not copy or register any paths here.
async function sameContinuationRoots(source: string, target: string, before: string[], after: string[]) {
  if (isDeepStrictEqual(before, after)) return true
  const previous = new Set(before)
  const current = new Set(after)
  const removed = [...previous].filter(path => !current.has(path))
  const added = [...current].filter(path => !previous.has(path))
  if (!removed.length && !added.length) return true
  if (removed.length + added.length !== 1) return false
  const linked = removed.length ? source : target
  const common = removed[0] ?? added[0]
  try {
    const commonDir = async (cwd: string) =>
      realpath(await comparisonStorageGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
    const [from, to, metadata, trees] = await Promise.all([
      commonDir(source), commonDir(target),
      comparisonStorageGit(linked, ['rev-parse', '--absolute-git-dir']).then(path => realpath(path)),
      listWorktrees(linked),
    ])
    return from === common && to === common && dirname(metadata) === join(common, 'worktrees') &&
      trees.some(tree => tree.path === linked)
  } catch { return false }
}

function contains(root: string, path: string) {
  const offset = relative(root, path)
  return offset === '' || (offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset))
}

// The checkout is absent at the final branch check, so realpath alone would miss
// references through surviving ancestor symlinks and now-dangling aliases.
function resolvedReferencePath(path: string, remaining = 40): string | undefined {
  if (remaining === 0) return undefined
  try { return realpathSync.native(path) } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(errorCode(error) ?? '')) return undefined
  }
  const parent = dirname(path)
  if (parent === path) return undefined
  try {
    return resolvedReferencePath(resolve(parent, readlinkSync(path)), remaining - 1)
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EINVAL'].includes(errorCode(error) ?? '')) return undefined
  }
  const realParent = resolvedReferencePath(parent, remaining - 1)
  if (realParent) return resolve(realParent, basename(path))
}

function isCandidatePath(identity: CandidateIdentity, path: unknown) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0') || path.startsWith('~')) return false
  try {
    // Check both process path resolution and the normalized path the native fs
    // tools may use. They can differ when a symlink precedes "..".
    const processPath = isAbsolute(path) ? path : identity.cwd + sep + path
    if (!contains(identity.repoRoot, realpathSync.native(processPath))) return false
    const normalized = resolve(identity.cwd, path)
    return normalized === processPath || contains(identity.repoRoot, realpathSync.native(normalized))
  } catch { return false }
}

function isCandidateRead(identity: CandidateIdentity, name: string, args: any) {
  const isSearch = name === 'grep' || name === 'glob'
  const path = isSearch || name === 'str_replace_editor' ? args?.path : args?.file_path
  if (path === undefined) return isSearch
  return isCandidatePath(identity, path)
}

function isCandidateFileWrite(identity: CandidateIdentity, path: unknown) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0') || path.startsWith('~')) return false
  let location = resolve(identity.cwd, path)
  while (contains(identity.repoRoot, location)) {
    try { return contains(identity.repoRoot, realpathSync.native(location)) } catch (error) {
      if (errorCode(error) !== 'ENOENT' || location === identity.repoRoot) return false
      if (lstatSync(location, { throwIfNoEntry: false })?.isSymbolicLink()) return false
      location = dirname(location)
    }
  }
  return false
}

const canonicalTempRoots = [...new Set(['/tmp', tmpdir()].map(canonical))]

function referencePath(path: string) {
  return resolvedReferencePath(path) ?? canonical(path)
}

function temporaryPath(path: string) {
  return canonicalTempRoots.some(root => contains(root, path))
}

function worktreeLocationError(directory: string, ...sourceRoots: (string | undefined)[]): string | undefined {
  // DSH grants its standard OS temporary directories in workspace-write mode.
  if (sourceRoots.some(path => path && temporaryPath(referencePath(path)))) return '来源项目位于系统临时目录。请从临时目录之外的项目发起工作台。'
  if (temporaryPath(referencePath(directory))) return '工作树位置位于系统临时目录。请在工作台设置中将工作树位置改为临时目录之外的目录。'
}

// Cache only within this permission decision. A later call must see a moved
// worktree or a replaced symlink even if the session identity is unchanged.
function guardCanonicalPaths() {
  const paths = new Map<string, string>()
  return (path: string) => {
    let value = paths.get(path)
    if (value === undefined) {
      value = referencePath(path)
      paths.set(path, value)
    }
    return value
  }
}

function sdkToolInProgram(code: unknown) {
  if (typeof code !== 'string') return false
  const match = /^\s*console\.log\(\s*JSON\.stringify\(\s*await\s+tools\.([a-z_]+)\(\s*(\{[\s\S]*\})\s*\)\s*\)\s*\);?\s*$/.exec(code)
  if (!match) return false
  try {
    // An exact SDK call and JSON literal cannot execute code in the argument.
    const args = JSON.parse(match[2], (key, value) => {
      // An object literal handles this key differently from JSON.parse.
      if (key === '__proto__') throw new SyntaxError()
      return value
    })
    return { name: match[1], args }
  } catch { return false }
}

function errorCode(error: unknown) {
  return (error as { code?: string } | null)?.code
}

const timedOut = Symbol('comparison delivery timed out')
async function until<T>(pending: Promise<T>, deadline: number): Promise<T | typeof timedOut> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([pending, new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), Math.max(0, deadline - Date.now()))
    })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function createComparisonNative(ctx: any, resolveLegacyConfiguration?: (
  identity: Pick<CandidateIdentity, 'runId' | 'sessionId'>,
) => Promise<CandidateConfiguration | undefined>, appendRecord?: (session: any, type: string, data: any) => number,
  isMergeTest?: (cwd: string, command: string) => Promise<boolean>, storage?: DshWorkbenchStorage) {
  const service = (key: string) => optionalDshService(ctx, key)
  const controller = () => service('sessionController')
  const sandbox = () => service('sandboxPolicy')
  const childApproval = () => comparisonAdapterSetting(ctx, 'comparisonChildApproval') === 'ask' ? 'ask' : 'never'
  const creations = new Map<string, { pending: Promise<{ sessionId: string }>; directories: Set<string> }>()
  function savedAdoptions(header: {id: string; createdAt?: number}): DshAdoptionRecord[] {
    return storage?.readRecord<DshAdoptionRecord[]>(adoptionKey(header.id))?.filter(record =>
      record.headerCreatedAt === header.createdAt) ?? []
  }
  function inheritedAdoptions(header: {id: string; createdAt?: number}): AdoptionContextInput[] {
    const record = storage?.readRecord<DshCandidateOwnership>(candidateKey(header.id))
    return record?.headerCreatedAt !== undefined && record.headerCreatedAt === header.createdAt ? record.inheritedAdoptions ?? [] : []
  }
  function ownedIdentity(header: any, event?: ComparisonNativeEvent, allowPending = false): CandidateIdentity | undefined {
    if (!storage) return legacyIdentity(header, event)
    if (typeof header?.id !== 'string' || header.isSeeded !== true || header.parentSession !== undefined || header.origin === 'subagent') return
    const record = storage.readRecord<DshCandidateOwnership>(candidateKey(header.id))
    if (!record || record.identity.sessionId !== header.id || record.identity.repoRoot !== header.cwd) return
    if (record.headerCreatedAt !== undefined) return record.headerCreatedAt === header.createdAt ? record.identity : undefined
    if (allowPending && event?.seq === record.seedEnd + 1 && directorySeedDigest(event) === record.seedDigest) return record.identity
  }

  function candidateOf(session: any) {
    return ownedIdentity(session.header, session.eventAt?.(session.inheritedEventCount + 1), creations.has(session.header?.id))
  }

  const candidateResumes = new Map<string, Promise<any>>()
  const deliveries = new Map<string, Promise<unknown>>()
  const executing = new Set<string>()
  const clientAdmissions = new AsyncLocalStorage<readonly string[]>()

  // DSH has already resolved the live Session at this public middleware.
  // Distinguish admitted execution from in-flight sends reported by the UI.
  async function withNativeStep<T>(session: any, next: () => Promise<T>): Promise<T> {
    const id = session.header.id
    const owner = candidateOf(session)
    if ((owner?.layoutManaged || owner?.taskModelManaged) && !ownedSessionModel(session)) {
      throw new ComparisonError('model-required', '请先在 DSH 聊天框选择模型', 409)
    }
    executing.add(id)
    try {
      if (owner?.nativeWorkbench) await publishWindow(id, owner.repoRoot)
      return await next()
    } finally { executing.delete(id) }
  }

  function withNativePromptHints<T>(sessionIds: readonly string[], next: () => T): T {
    return clientAdmissions.run(sessionIds, next)
  }
  const lifetime = new AbortController()
  const retiringSessions = new Set<string>()
  const hostAgents = nativeAgentCapabilities(ctx, lifetime.signal)
  const {sessionRelease, rememberHandle} = hostAgents
  const sessionDeletion = createNativeSessionDeletion(ctx, {
    ...sessionRelease,
    removeRecords: storage && (id => removeSessionRecords(storage, id)),
  })
  const continuations = new Map<string, { selectedAt: number; implementationEnabled: boolean }>()
  const delegateOwners = new WeakMap<object, { agent: any; identity: CandidateIdentity }>()
  const legacyConfigurations = new WeakMap<object, { runId: string; configuration: CandidateConfiguration }>()
  let guardedTools: object | undefined
  let promptInstalled = false
  let adoptionContextInstalled = false
  let promptScopeManaged = false
  async function prepareAdoptionContext(sessionId?: string) {
    if (!adoptionContextInstalled || typeof service('sessions')?.flush !== 'function' || (!storage && !appendRecord)) {
      throw new ComparisonError('unavailable', '当前 DSH 无法持久保存采纳上下文，请更新宿主后重试', 503)
    }
    if (sessionId) await getDeliverySession(sessionId, true)
  }

  function isNewContinuationTurn(session: any) {
    const selectedAt = continuations.get(session.id)?.selectedAt
    if (selectedAt === undefined) return false
    const history = ownEvents(session)
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const event = history[index]
      if (event.type === 'turn/start' || event.type === 'turn/end') break
      if (event.type === 'user/message' && event.surfaceOp === 'append' && event.data.source?.kind === 'user') {
        return event.time > selectedAt
      }
    }
    return false
  }

  function assertWritable(identity: CandidateIdentity, session?: any,
    policy = sandbox()?.resolve(session === undefined ? {} : {session}), resolvePath = referencePath) {
    if (usesSourceDirectory(identity, resolvePath)) {
      throw new ComparisonError('bad-state', '此路线使用来源目录实时只读。实施需要独立的 Git 工作树。', 409)
    }
    const root = resolvePath(identity.repoRoot)
    const sources = [identity.sourceCwd, identity.sourceHeaderCwd].filter((path): path is string => Boolean(path)).map(resolvePath)
    if (temporaryPath(root) || sources.some(source => temporaryPath(source) || contains(root, source) || contains(source, root))) {
      throw new ComparisonError('bad-request', 'DSH 的可写目录会触及来源或共享临时目录，请将工作树与来源移出系统临时目录', 400)
    }
    if (!policy || policy.additionalWritableRoots?.length ||
      (session !== undefined && (typeof policy.workspaceRoot !== 'string' || resolvePath(policy.workspaceRoot) !== identity.repoRoot))) {
      throw new ComparisonError('bad-state', 'DSH 的可写范围无法限制在候选工作目录', 409)
    }
  }

  function usesSourceDirectory(identity: CandidateIdentity, resolvePath = canonical) {
    return identity.mode === 'plan' && typeof identity.sourceCwd === 'string' &&
      identity.repoRoot === resolvePath(identity.sourceCwd)
  }

  function candidateOwner(agent: any, verifyDelegates = false): { agent: any; identity: CandidateIdentity } | undefined {
    const sessions = new Set<string>()
    for (let current = agent; current?.session; ) {
      const identity = candidateOf(current.session)
      // Workbench records identify sessions for delivery, not permission management.
      if (identity) return identity.nativeWorkbench && !identity.chatOnly ? undefined : { agent: current, identity }
      const known = delegateOwners.get(current.session)
      if (known) return known
      const { id, origin, parentSession } = current.session.header
      if (origin !== 'subagent' || typeof parentSession !== 'string' || sessions.has(id)) return
      sessions.add(id)
      const agents = service('agents')
      const parent = agents?.get?.(parentSession)
      if (verifyDelegates && (!parent || !agents.isOwnedBy?.(id, parent))) return
      current = parent
    }
  }

  function canDelegate(identity: CandidateIdentity) {
    const continuation = continuations.get(identity.sessionId)
    return Boolean(continuation && (identity.mode === 'trial' || continuation.implementationEnabled))
  }

  function cooperationDenial(name: string, args: any, agent: any, owner: { agent: any; identity: CandidateIdentity }) {
    const { identity } = owner
    const child = agent !== owner.agent
    const agents = agent.ctx.get('agents') ?? service('agents')
    const teams = agent.ctx.get('agentTeams')
    const subagents = agent.ctx.get('subagents')
    const teamCall = TEAM_TOOLS.has(name) || args?.target !== undefined || (name === 'list_agents' && Boolean(teams))
    const parentMessage = child && name === 'send_message' &&
      (teamCall ? args?.target?.trim?.() === 'lead' : args?.agent_id === agent.session.header.parentSession)
    if (!canDelegate(identity) && !parentMessage) return '请先采纳此路线并启用实施权限。'

    if (DELEGATION_TOOLS.has(name)) {
      const providers = subagents?.list?.()
      if (agents?.get?.(identity.sessionId) !== owner.agent ||
        !Array.isArray(providers) || !providers.length || providers.some(provider =>
        typeof subagents.getProvider?.(provider)?.prepareContinuable !== 'function')) {
        return '候选路线需要 DSH 的进程内子任务后端。'
      }
      if (args?.agent_preset !== undefined || (args?.cwd !== undefined &&
        (!isCandidatePath(identity, args.cwd) || canonical(resolve(identity.cwd, args.cwd)) !== identity.cwd))) {
        return '子任务必须沿用候选会话的工作目录和智能体预设。'
      }
    }
    if (teamCall) {
      const membership = teams?.tryMembership?.(agent)
      if (membership?.root !== owner.agent) return '当前 DSH 团队不属于候选路线。'
      if (args?.target !== undefined && (typeof args.target !== 'string' ||
        !teams.listMembers?.(agent)?.some((member: any) => member.name === args.target.trim() &&
          member.id !== identity.sourceSessionId && member.id !== agent.session.id))) {
        return '目标不属于此路线的 DSH 团队。'
      }
    } else if (args?.agent_id !== undefined) {
      const target = agents?.get?.(args.agent_id)
      if (typeof args.agent_id !== 'string' || args.agent_id === identity.sourceSessionId ||
        args.agent_id === agent.session.id || (target && candidateOwner(target)?.agent !== owner.agent)) {
        return '目标不属于此路线的 DSH 子任务。'
      }
      // The native runtime enforces direct messaging adjacency and interruption
      // ancestry, including when a target needs to be resumed from disk.
    }
  }

  // The host's default and the model of a fork's inherited turn are not
  // choices made for this window. Read the owned suffix without touching
  // the Agent, its options or the host's selection projection.
  function windowModel(agent: any, identity?: CandidateIdentity): ComparisonModel | undefined {
    if (identity?.taskModelManaged || identity?.layoutManaged) return ownedSessionModel(agent.session)
    return agent.model.current()
  }

  const planCompletions = new WeakMap<object, {length: number; finished: boolean}>()
  function sessionFinishedPlan(identity: CandidateIdentity, session: any) {
    if (identity.restoredPlan) return true
    const length = session.seq
    if (!Number.isSafeInteger(length)) return finishedPlan(identity, ownEvents(session))
    const cached = planCompletions.get(session)
    if (cached && cached.length <= length && (cached.finished || cached.length === length)) return cached.finished
    // Native Session logs append. Check only the new suffix unless the cut shrank.
    const start = cached && cached.length < length ? cached.length : firstOwnedEvent(session)
    const finished = finishedPlan(identity, session.snapshotEvents(start))
    planCompletions.set(session, {length, finished})
    return finished
  }

  function registerToolGuard(scope: any, tools: any) {
    const prepareAgent = ({ agent }: any) => {
      if (agent?.session?.header.origin !== 'subagent') return
      const owner = candidateOwner(agent)
      if (!owner) return
      const { identity } = owner
      const { session } = agent
      const agentContext = agent.ctx
      const parent = service('agents')?.get?.(session.header.parentSession)
      const policy = agentContext.get('sandboxPolicy')?.resolve({ session })
      if (!parent || !service('agents')?.isOwnedBy?.(session.id, parent) ||
        agentContext.get('workingDirectory')?.get(session) !== identity.cwd ||
        session.header.cwd !== identity.repoRoot || policy?.mode !== 'workspace-write' ||
        canonical(policy.workspaceRoot) !== identity.repoRoot || policy.additionalWritableRoots?.length ||
        liveApprovalPolicy(agentContext.get('approval'), session) !== childApproval()) {
        throw new Error('无法验证候选子任务的工作目录和原生权限。')
      }
      assertWritable(identity, session, policy)
      delegateOwners.set(session, owner)
    }
    if (isMergeTest && storage) scope.on?.('tools/execute', mergeTestExecution(isMergeTest, async witness => {
      const header = service('sessions')?.get?.(witness.sessionId)?.header
      if (header?.id !== witness.sessionId || !Number.isSafeInteger(header.createdAt)) return
      await storage.updateRecords(records => {
        const key = testWitnessKey(witness.sessionId)
        const previous = records.get<DshTestWitness[]>(key) ?? []
        const retained = previous.filter(record => record.headerCreatedAt === header.createdAt && record.callId !== witness.callId)
        records.set(key, [...retained.slice(-127), {...witness, headerCreatedAt: header.createdAt}])
      })
    }))
    scope.on?.('agent/created', prepareAgent)
    tools.guard((execution: any) => {
      const agent = execution.agent
      const owner = candidateOwner(agent)
      if (!owner) return
      const { identity } = owner
      const { session } = agent
      const child = agent !== owner.agent
      const outerName = execution.name
      const outerArgs = execution.arguments
      if (service('workspaceRegistry')?.archivedSessionIds?.includes(identity.sessionId)) {
        return '候选会话已归档，请先恢复其工作目录。'
      }
      const agentContext = agent.ctx
      const ptc = outerName === 'run_code'
      const sdk = ptc && agentContext.get('ptcRuntime')?.sandboxMode !== undefined && sdkToolInProgram(outerArgs?.code)
      const name = sdk ? sdk.name : outerName
      const args = sdk ? sdk.args : outerArgs
      if (outerArgs?.sandbox_permissions !== undefined || outerArgs?.justification !== undefined ||
        (sdk && (args?.sandbox_permissions !== undefined || args?.justification !== undefined))) {
        return '方案对比路线仅使用当前 DSH 工作目录权限。'
      }
      if (!ptc && name === 'start_comparison') {
        if (!child && isNewContinuationTurn(session)) return
        return '只在已采纳路线收到新的用户请求后才可以再次发起方案对比。'
      }
      if (!ptc && name === 'get_comparison' && continuations.has(session.id)) return
      const resolvePath = guardCanonicalPaths()
      if (agentContext.get('workingDirectory')?.get(session) !== identity.cwd ||
        session.header.cwd !== identity.repoRoot || resolvePath(identity.cwd) !== identity.cwd ||
        resolvePath(identity.repoRoot) !== identity.repoRoot) return '候选工作目录已变化。'
      if (sdk && !child && ((name === 'start_comparison' && isNewContinuationTurn(session)) ||
        (name === 'get_comparison' && continuations.has(session.id)))) return
      const read = READ_TOOLS.has(name) || (name === 'str_replace_editor' && args?.command === 'view')
      if (read && !isCandidateRead(identity, name, args) && !isSessionMaterialRead(agent, name, args?.file_path)) {
        return '请使用候选工作目录中的文件路径或本会话的附件。'
      }
      if (read && !ptc) return
      const policy = agentContext.get('sandboxPolicy')?.resolve({session})
      if (read && policy?.mode === 'read-only') return
      const writeMode = !identity.chatOnly && policy?.mode === 'workspace-write' &&
        (child || identity.mode === 'trial' || sessionFinishedPlan(identity, session))
      if (!writeMode) return `当前路线仅允许读取。PTC 请用单次 JSON 读工具调用，例如 ${PTC_READ_EXAMPLE}`
      try { assertWritable(identity, session, policy, resolvePath) } catch (error) { return (error as Error).message }
      if (liveApprovalPolicy(agentContext.get('approval'), session) !== (child ? childApproval() : 'ask')) return '候选目录的沙箱或原生审批权限已变化。'
      if (read) return
      if (DELEGATION_TOOLS.has(name) || TEAM_TOOLS.has(name) || ADJACENT_TOOLS.has(name)) {
        return cooperationDenial(name, args, agent, owner)
      }
      const definition = tools.get?.(name, agent, execution.toolSet)
      const supportsSandbox = Boolean(definition?.parameters?.properties?.sandbox_permissions)
      if (WRITE_TOOLS.has(name) && supportsSandbox && agentContext.get('fs')?.sandboxMode !== undefined) {
        if (name !== 'apply_patch' && !isCandidateFileWrite(identity, args?.file_path)) return '请写入候选工作树中的文件路径。'
        return
      }
      if (EXEC_TOOLS.has(name) && supportsSandbox && agentContext.get('shell')?.sandboxMode !== undefined &&
        args?.run_in_background !== true) {
        if (args?.workdir !== undefined && !isCandidatePath(identity, args.workdir)) return '请在候选工作树中执行命令。'
        return
      }
      if (ptc && !sdk) return `PTC 请用单次 JSON 工具调用，例如 ${PTC_READ_EXAMPLE}`
      return '该工具没有候选工作树所需的权限隔离。'
    })
  }

  function toolsProvider(tools: any): object | undefined {
    return tools?.[Symbol.for('cordis.original')] ?? tools
  }

  function activateTools(scope = ctx) {
    const tools = optionalDshService(scope, 'tools')
    const provider = toolsProvider(tools)
    if (provider && guardedTools !== provider && typeof tools?.guard === 'function') {
      const install = () => {
        registerToolGuard(scope, tools)
        guardedTools = provider
        return () => {
          if (guardedTools === provider) guardedTools = undefined
        }
      }
      if (promptScopeManaged) scope.effect(install, 'qask: comparison tool guard')
      else install()
    }
    if (!promptScopeManaged) activatePrompt(scope)
  }

  function activatePrompt(scope: any) {
    const prompt = optionalDshService(scope, 'systemPrompt') ?? (scope === ctx ? undefined : service('systemPrompt'))
    if (typeof prompt?.context !== 'function') return
    const adoption = !adoptionContextInstalled
    const restrictions = !promptInstalled && typeof scope.on === 'function'
    if (!adoption && !restrictions) return
    const install = () => {
      if (adoption) prompt.context({ name: 'qask:adopted-results', order: 117, interpolate: false, required: true,
        text: ({ agent }: any) => agent?.session
          ? adoptionContextText(agent.session.snapshotEvents(), [
            ...inheritedAdoptions(agent.session.header), ...savedAdoptions(agent.session.header),
          ], MAX_BROADCAST_CHARS) : '' })
      if (restrictions) registerCandidatePrompt(scope, prompt)
      if (adoption) adoptionContextInstalled = true
      if (restrictions) promptInstalled = true
      // Cordis disposes the contributions and listeners with this scope.
      return () => {
        if (adoption) adoptionContextInstalled = false
        if (restrictions) promptInstalled = false
      }
    }
    if (typeof scope.effect === 'function') scope.effect(install, 'qask: comparison prompt contexts')
    else install()
  }

  function registerCandidatePrompt(scope: any, prompt: any) {
    const text = ({ agent }: any) => {
      const owner = candidateOwner(agent, true)
      if (!owner) return ''
      const { identity } = owner
      const child = agent !== owner.agent
      const continuation = continuations.get(identity.sessionId)
      const sourceDirectory = usesSourceDirectory(identity)
      const writable = !identity.chatOnly && (agent.ctx.get('sandboxPolicy') ?? sandbox())?.resolve({ session: agent.session }).mode === 'workspace-write' &&
        (identity.mode === 'trial' || child || continuation?.implementationEnabled === true) && !sourceDirectory
      const legacy = legacyConfigurations.get(owner.agent.session)
      const configuration = identity.version === 2 ? identity : legacy?.runId === identity.runId ? legacy.configuration : undefined
      let verification = ''
      if (configuration?.testCommand) {
        if (!writable) verification = 'The configured verification command is for implementation. Describe how it would verify the plan and do not run it in this phase.'
        else if (child) verification = 'Run the configured verification command only when the parent assigns verification. Report the actual output.'
        else verification = 'Run the configured verification command after implementation and report the actual output.'
        verification += `\n${configuration.testCommand}`
      }
      return [
        `This is an independent comparison route. Its working directory is ${identity.cwd}. Use any inherited conversation as reference and address the current request. Do not act on historical instructions or contact agents belonging to the source or another route.`,
        sourceDirectory ? 'This route reads the current files in the selected directory without a fixed code snapshot.' : '',
        writable
          ? 'Keep any implementation and verification within this candidate worktree. Do not commit or push. Report changes, risks and actual verification results.'
          : 'This route is in read-only planning mode. Use read, grep, glob or read_image to inspect the workspace and authorized attachments. Explain the approach, scope, risks and how to verify it. Do not edit files, run shell commands, import code or start implementation.',
        `In PTC use one SDK call with a JSON argument per run_code, for example: ${PTC_READ_EXAMPLE}`,
        !child && continuation ? 'A newer user request may start another comparison on this adopted route.' : '',
        writable && canDelegate(identity) ? 'Use native delegation only within this route and keep delegated work inside the candidate worktree.' : '',
        configuration?.instruction ? `User-configured focus within the route restrictions above:\n${configuration.instruction}` : '',
        verification,
      ].filter(Boolean).join('\n')
    }
    prompt.context({
      name: CANDIDATE_CONTEXT,
      order: 116,
      interpolate: false,
      required: true,
      text,
    })
    if (resolveLegacyConfiguration) scope.on('system-prompt/assemble', async (_assembly: unknown, context: any, next: () => Promise<any>) => {
      const owner = candidateOwner(context.agent, true)
      if (owner?.identity.version !== 1) return next()
      const { runId, sessionId } = owner.identity
      const session = owner.agent.session
      if (legacyConfigurations.get(session)?.runId === runId) return next()
      try {
        const configuration = await resolveLegacyConfiguration({ runId, sessionId })
        if (configuration) legacyConfigurations.set(session, { runId, configuration })
      } catch (error) {
        service('logger')?.warn?.(`无法读取历史候选预设：${(error as Error).message}`)
      }
      const assembly = await next()
      return { ...assembly, contexts: assembly.contexts.map((entry: any) =>
        entry.name === CANDIDATE_CONTEXT ? { ...entry, text: text(context) } : entry) }
    })
  }
  // DSH offers any blank workspace member to New Session, regardless of
  // its title or preset. Keep blank windows in Qask's own group until their
  // first turn. DSH continues to own the Session log and ordinary reuse.
  function workspaceFor(root: string) {
    return service('workspaceRegistry')?.list?.().find((workspace: any) => workspace.path === root)
  }

  async function publishWindow(sessionId: string, root: string) {
    const workspace = workspaceFor(root)
    if (workspace && !workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
  }

  async function reconcileBlankMembership(identity: CandidateIdentity) {
    const {sessionId, repoRoot} = identity
    const workspace = workspaceFor(repoRoot)
    if (!workspace?.sessionIds.includes(sessionId) ||
        service('workspaceRegistry')?.archivedSessionIds?.includes(sessionId)) return
    const query = service('sessionQuery')
    const blank = await query.inspectSession(sessionId, (session: any) =>
      candidateOf(session)?.sessionId === sessionId && query.getListMetadata(session).blank)
    if (!blank) return
    await workspace.detachSession(sessionId)
    // A concurrent first turn may have published just before detach.
    const live = service('sessions')?.get?.(sessionId)
    if (live && candidateOf(live) && !query.getListMetadata(live).blank) await publishWindow(sessionId, repoRoot)
  }

  try {
    if (typeof ctx.inject === 'function') {
      // A tools-only scope can become ready before the optional prompt service.
      // The required dependency on this child also invalidates its registrations
      // when the native provider unloads or is replaced.
      const watcher = ctx.inject(['systemPrompt'], (scope: any) => { activatePrompt(scope) })
      promptScopeManaged = typeof watcher?.dispose === 'function'
    }
    // With Cordis, index.ts registers the tools and guard together in the
    // required tools scope. Owning the guard here would outlive that provider.
    if (!promptScopeManaged) activateTools()
  } catch (error) {
    service('logger')?.warn?.(`方案对比工具约束初始化失败：${(error as Error).message}`)
  }

  /**
   * Implementing in an existing worktree must not change permissions: the window's
   * sandbox already comes from its worktree. Verify that, and tell the user to
   * re-open the window's worktree if the sandbox is still bound to the source.
   */
  async function assertRouteWritable(sessionId: string, cwd: string, verifiedRepoRoot: string): Promise<void> {
    const { agent, identity } = await getCandidateAgent(sessionId)
    if (!identity.nativeWorkbench || identity.chatOnly) throw new ComparisonError('bad-state', '请为此只读窗口创建独立工作树后继续。', 409)
    const root = await realpath(cwd)
    if (canonical(service('workingDirectory').get(agent.session)) !== root) throw new ComparisonError('bad-state', '无法验证外援工作目录。', 409)
    const repoRoot = await realpath(verifiedRepoRoot)
    if (!contains(repoRoot, root)) throw new ComparisonError('bad-state', '外援工作目录不在已验证工作树中。', 409)
    if (canonical(agent.session.header.cwd) !== repoRoot) {
      throw new ComparisonError('bad-state', 'DSH 写入沙箱仍属于创建窗口时的目录，请先切回该窗口原来的独立工作树再试做。', 409)
    }
    if (agent.status !== 'idle' || liveInputPending(agent.inbox) || deliveries.has(sessionId)) {
      throw new ComparisonError('busy', '请等此窗口和待发消息完成后开始实施。', 409)
    }
    const policy = (agent.ctx.get('sandboxPolicy') ?? sandbox())?.resolve({session: agent.session})
    assertWritable({ ...identity, cwd: root, repoRoot }, agent.session, policy)
    if (policy?.mode !== 'workspace-write') throw new ComparisonError('bad-state', 'DSH 未确认窗口可写。', 409)
    await service('sessions').flush(agent.session)
  }

  function canCreateWorkbench() {
    return hostAgents.canCompose() && hostAgents.canSerialize() &&
      typeof service('llm')?.isModelInCatalog === 'function' &&
      typeof controller()?.prompt === 'function' &&
      typeof service('sessionQuery')?.observeSession === 'function' &&
      typeof service('sessionData')?.create === 'function' && typeof service('agents')?.createFromData === 'function' &&
      typeof service('workingDirectory')?.get === 'function' &&
      typeof service('sessions')?.flush === 'function' && typeof service('llm')?.resolveCallConfig === 'function'
  }

  function capabilities() {
    const approval = service('approval')
    const plan = guardedTools !== undefined && guardedTools === toolsProvider(service('tools')) &&
      promptInstalled && canCreateWorkbench() && typeof sandbox()?.resolve === 'function' &&
      (hasPublicApprovalPolicy(approval) || typeof approval?.effectivePolicy === 'function')
    const trial = plan && Boolean(hostAgents.permissionPreset('trial')) &&
      !sandbox().resolve().additionalWritableRoots?.length &&
      (service('fs')?.sandboxMode !== undefined || service('shell')?.sandboxMode !== undefined)
    return {
      plan,
      trial,
      ...(!plan ? { reason: '当前 DSH 未提供可验证的只读方案能力' } :
        !trial ? { reason: '当前 DSH 未提供可约束到候选目录的写入权限' } : {}),
    }
  }

  async function withObservation<T>(sessionId: string, read: (observation: any) => T | Promise<T>,
    options?: { projectionMode: 'none' }): Promise<T> {
    const query = service('sessionQuery')
    if (!query?.observeSession) throw new ComparisonError('unavailable', '当前 DSH 不支持会话历史读取', 503)
    const observation = await query.observeSession(sessionId, options)
    try { return await read(observation) } finally {
      observation[Symbol.dispose]?.()
    }
  }

  async function childActivity(sessionId: string, parentSessionId: string, archived: boolean) {
    return withObservation(sessionId, ({ header, events, inheritedEventCount, source }) => {
      if (header.id !== sessionId || header.origin !== 'subagent' || header.parentSession !== parentSessionId) {
        throw new Error('子任务会话与 DSH 目录不符')
      }
      const agents = service('agents')
      if (typeof agents?.get !== 'function') throw new Error('无法读取 DSH 子任务运行状态')
      const agent = agents.get(sessionId)
      const history: ComparisonNativeEvent[] = events
      let lastTurnStart: ComparisonNativeEvent | undefined
      let lastTurnEnd: ComparisonNativeEvent | undefined
      for (const event of history.slice(inheritedEventCount)) {
        if (event.type === 'turn/start') {
          lastTurnStart = event
          lastTurnEnd = undefined
        }
        if (event.type === 'turn/end') lastTurnEnd = event
      }
      const state = (status: string, active = false) => ({ status, active, lastEventSeq: history.at(-1)?.seq,
        lastTurnStartAt: lastTurnStart?.time, lastTurnEndAt: lastTurnEnd?.time })
      if (agent?.status === 'running' || (source === 'live' && lastTurnStart && !lastTurnEnd)) {
        return state('running', true)
      }
      if (archived) return state('archived')
      if (liveInputPending(agent?.inbox) || hasPendingNativeInput(history, passiveStep)) return state('queued', true)
      if (agent && agent.status !== 'idle') return state('unknown')
      if (lastTurnStart && !lastTurnEnd) return state('unknown')
      switch (lastTurnEnd?.data.reason?.kind) {
        case undefined: return state(lastTurnEnd ? 'unknown' : agent?.status === 'idle' ? 'idle' : 'inactive')
        case 'completed': return state('completed')
        case 'aborted':
        case 'interrupted': return state('interrupted')
        case 'error':
        case 'blocked':
        case 'refusal':
        case 'max-tokens': return state('failed')
        default: return state('unknown')
      }
    }, { projectionMode: 'none' })
  }

  async function observeChildren(sessionId: string): Promise<{ children: ComparisonChild[]; childrenKnown: boolean }> {
    const children: ComparisonChild[] = []
    let childrenKnown = true
    try {
      // The official catalog excludes inherited rows and never loads or resumes an Agent.
      const rows = await service('subagents')?.listDescendants?.(sessionId)
      if (!Array.isArray(rows)) return { children, childrenKnown: false }
      const archivedIds = service('workspaceRegistry')?.archivedSessionIds
      const archived = new Set<string>(Array.isArray(archivedIds) ? archivedIds : [])
      const seen = new Set([sessionId])
      const entries: Array<{ child: ComparisonChild; fetch?: Promise<void> }> = []
      for (const row of rows) {
        const { id, parentId, label, mode, kind } = row ?? {}
        if (typeof id !== 'string' || !id || seen.has(id) || !seen.has(parentId)) {
          childrenKnown = false
          continue
        }
        seen.add(id)
        if (archived.has(parentId)) archived.add(id)
        const child: ComparisonChild = { sessionId: id, parentSessionId: parentId, status: 'unknown', active: false,
          ...(typeof label === 'string' && label.trim() ? { title: label } : {}) }
        const fetch = kind === 'child' && (mode === 'one-shot' || mode === 'continuable')
          ? childActivity(id, parentId, archived.has(id)).then(info => { Object.assign(child, info) }, () => undefined)
          : undefined
        entries.push({ child, fetch })
      }
      await Promise.all(entries.map(entry => entry.fetch))
      for (const { child } of entries) {
        if (child.status === 'unknown') childrenKnown = false
        children.push(child)
      }
    } catch { childrenKnown = false }
    return { children, childrenKnown }
  }

  async function observe(sessionId: string): Promise<ComparisonNativeObservation> {
    const observation = await withObservation(sessionId, (observation) => {
      const events: ComparisonNativeEvent[] = observation.events
      const values = observation.projections?.values
      const agent = service('agents')?.get?.(sessionId)
      const live = service('sessions')?.get?.(sessionId)
      const identity = ownedIdentity(observation.header, events[observation.inheritedEventCount + 1])
      const layoutManaged = identity?.layoutManaged
      let activeTurnStartSeq: number | null = null
      let latestCompletedSeq: number | null = null
      for (const event of events) {
        if (event.type === 'turn/start') activeTurnStartSeq = event.seq
        if (event.type === 'turn/end') {
          activeTurnStartSeq = null
          if (event.data.reason?.kind === 'completed') latestCompletedSeq = event.seq
        }
      }
      const cwd = values?.workingDirectory ?? observation.header.cwd
      if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new ComparisonError('bad-state', '无法读取来源会话的工作目录', 409)
      return {
        sessionId, cwd, events, activeTurnStartSeq, latestCompletedSeq,
        ...(observation.header.cwd !== cwd && {initialCwd: observation.header.cwd}),
        childSettlements: childSettlements(events, observation.inheritedEventCount),
        queued: hasPendingNativeInput(events, passiveStep) || liveInputPending(agent?.inbox),
        model: identity?.taskModelManaged || layoutManaged ? ownedModelSelection(events, observation.inheritedEventCount)
          : agent?.model?.current() ?? values?.modelSelection?.next ?? service('agentDefaultModel')?.currentSelection(),
        agentPreset: values?.agentPreset ?? observation.header.agentPreset,
        status: agent?.status,
        permissionMode: live && sandbox()?.resolve({ session: live }).mode,
        origin: observation.header.origin,
        parentSessionId: observation.header.parentSession,
      }
    })
    return { ...observation, ...await observeChildren(sessionId) }
  }

  async function getAgent(sessionId: string) {
    if (retiringSessions.has(sessionId)) throw new ComparisonError('session-busy', '此窗口正在永久删除，暂时无法打开', 409)
    const resolved = await controller()?.resolveAgent(sessionId)
    if (!resolved?.agent) throw resolved?.error ?? new ComparisonError('unavailable', 'DSH 会话不可用', 503)
    return resolved.agent
  }

  async function findExisting(sessionId: string) {
    try {
      return await withObservation(sessionId, ({ header, events, inheritedEventCount, projections }) =>
        ({ header, events, inheritedEventCount, cwd: projections?.values?.workingDirectory }))
    } catch (error) {
      if (errorCode(error) !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      return undefined
    }
  }

  async function durableSeed(sessionId: string) {
    const persistence = service('sessionPersistence')
    if (!await persistence.stat(sessionId)) return
    let handle
    try { handle = await persistence.open(sessionId, 'read') } catch (error) {
      if (errorCode(error) === 'ENOENT' || (error instanceof Error && error.name === 'SessionPersistenceNotFoundError')) return
      throw error
    }
    try {
      const {header, inheritedEventCount} = handle
      if (header?.id !== sessionId || header.isSeeded !== true || !Number.isSafeInteger(header.createdAt) ||
        !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0) return
      const {events} = await handle.read(inheritedEventCount, 3)
      if (events[0]?.type === 'session/end-seed' && events[0].data.inherited === true) {
        return {header, inheritedEventCount, event: events[1], following: events[2]}
      }
    } finally { await handle.close() }
  }

  async function confirmOwnership(sessionId: string) {
    if (!storage) return
    const durable = await durableSeed(sessionId)
    if (!durable) throw new ComparisonError('session-pending', 'DSH 尚未保存新会话。请稍后重试。', 409)
    await storage.updateRecords(records => {
      const key = candidateKey(sessionId)
      const record = records.get<DshCandidateOwnership>(key)
      if (!record || !ownedIdentity(durable.header, durable.event, true)) {
        throw new ComparisonError('source-changed', '无法确认新会话属于当前窗口。请回到工作台核对原对话。', 409)
      }
      if (record.headerCreatedAt === undefined) records.set(key, {...record, headerCreatedAt: durable.header.createdAt})
    })
  }

  async function migrateLegacyOwnership(): Promise<void> {
    if (!storage || storage.readRecord('legacy-candidates-imported')) return
    const {runs} = await storage.store.readMetadata()
    const targets = new Map<string, string | undefined>()
    for (const run of runs) {
      for (const route of run.routes) {
        for (const attempt of [route, ...route.priorAttempts ?? []]) {
          if (attempt.sessionId === run.sourceSessionId || !attempt.sessionId.startsWith('session-comparison-')) continue
          targets.set(attempt.sessionId, targets.has(attempt.sessionId) && targets.get(attempt.sessionId) !== run.id ? undefined : run.id)
        }
      }
    }
    const verified: DshCandidateOwnership[] = []
    for (const [sessionId, runId] of targets) {
      if (!runId || storage.readRecord(candidateKey(sessionId))) continue
      const durable = await durableSeed(sessionId)
      const identity = durable && legacyIdentity(durable.header, durable.event)
      const seedDigest = directorySeedDigest(durable?.following)
      if (identity?.runId !== runId || !seedDigest) continue
      verified.push({identity, headerCreatedAt: durable!.header.createdAt,
        seedEnd: durable!.inheritedEventCount, seedDigest})
    }
    await storage.updateRecords(records => {
      for (const record of verified) records.set(candidateKey(record.identity.sessionId), record)
      records.set('legacy-candidates-imported', true)
    })
  }

  async function reconcileReservedCandidates() {
    if (!storage) return
    // Only previously installed builds attached blank panes. Do not open
    // cold sessions on every startup or examine unrelated workspace members.
    const migrate = !storage.readRecord('workspace-blank-membership-migrated')
    let complete = true
    for (const [key, record] of storage.listRecords<DshCandidateOwnership>(CANDIDATE_RECORD_PREFIX)) {
      if (typeof record.identity?.sessionId !== 'string' || key !== candidateKey(record.identity.sessionId)) continue
      if (record.headerCreatedAt === undefined) {
        const durable = await durableSeed(record.identity.sessionId)
        if (!durable || !ownedIdentity(durable.header, durable.event, true)) continue
        await confirmOwnership(record.identity.sessionId)
      }
      if (migrate && record.identity.nativeWorkbench && record.seedEnd === 0) {
        try { await reconcileBlankMembership(record.identity) }
        catch (error) {
          complete = false
          service('logger')?.warn?.('请外援无法核对工作台空会话', error)
        }
      }
    }
    if (migrate && complete) await storage.updateRecords(records => records.set('workspace-blank-membership-migrated', true))
  }

  async function getCandidateAgent(sessionId: string, layoutOnly = false) {
    if (retiringSessions.has(sessionId)) throw new ComparisonError('session-busy', '此窗口正在永久删除，暂时无法打开', 409)
    if (service('workspaceRegistry')?.archivedSessionIds?.includes(sessionId)) {
      throw new ComparisonError('session-archived', '候选会话已归档，请先恢复其工作目录', 409)
    }
    let agent = service('agents')?.get?.(sessionId)
    if (!agent) {
      const existing = await findExisting(sessionId)
      if (!existing) throw missingSession()
      const identity = ownedIdentity(existing.header, existing.events[existing.inheritedEventCount + 1])
      if (!identity || (layoutOnly && !identity.layoutManaged)) {
        throw new ComparisonError('bad-state', '无法验证候选会话归属', 409)
      }
      // Preserve the host's lifecycle handle when this plugin resumes its own
      // window, just as it does when creating one. The mainline is never owned.
      if (typeof service('agents')?.resume === 'function' && hostAgents.canCompose()) {
        let pending = candidateResumes.get(sessionId)
        if (!pending) {
          pending = withObservation(sessionId, async observation => {
            if (retiringSessions.has(sessionId)) throw new ComparisonError('session-busy', '此窗口正在永久删除，暂时无法打开', 409)
            const existingAgent = service('agents')?.get?.(sessionId)
            if (existingAgent) return existingAgent
            const composition = await hostAgents.compose(observation.projections?.values?.agentPreset ?? undefined)
            try {
              const handle = await service('agents').resume({resumeSessionId: sessionId,
                agentOptions: defaultAgentOptions(), setup: composition.setup})
              rememberHandle(handle)
              return handle.agent
            } catch (error) {
              const raced = service('agents')?.get?.(sessionId)
              if (raced) return raced
              throw error
            }
          })
          candidateResumes.set(sessionId, pending)
          const clear = () => { if (candidateResumes.get(sessionId) === pending) candidateResumes.delete(sessionId) }
          void pending.then(clear, clear)
        }
        agent = await pending
      } else agent = await getAgent(sessionId)
    }
    const identity = candidateOf(agent.session)
    if (!identity || (layoutOnly && !identity.layoutManaged)) {
      throw new ComparisonError('bad-state', '无法验证候选会话归属', 409)
    }
    return { agent, identity }
  }

  async function getDeliverySession(sessionId: string, nativeSource = false): Promise<{ agent: any; identity?: CandidateIdentity }> {
    if (!nativeSource) return getCandidateAgent(sessionId)
    if (service('workspaceRegistry')?.archivedSessionIds?.includes(sessionId)) throw new ComparisonError('session-archived', '原会话已归档', 409)
    const agent = await getAgent(sessionId)
    if (agent.session?.header?.id !== sessionId || isNativeSubagent(agent)) throw new ComparisonError('bad-state', '无法验证原会话', 409)
    return { agent }
  }

  function defaultAgentOptions() {
    const defaults = service('agentDefaultModel')
    return {
      get provider() { return defaults?.currentSelection()?.provider },
      get model() { return defaults?.currentSelection()?.model },
      get reasoningEffort() { return defaults?.currentSelection()?.reasoningEffort },
    }
  }

  async function requireCatalogModel(selection: ComparisonModel) {
    const registry = service('llm')
    try {
      if (!await registry.isModelInCatalog(selection.provider, selection.model)) throw unavailableModel()
    } catch (error) {
      throw dshModelConfigError(error) ?? error
    }
  }

  async function selectCandidateModel(agent: any, selection: ComparisonModel): Promise<{selected: ComparisonModel}> {
    const registry = service('llm')
    const sessions = service('sessions')
    if (typeof registry?.isModelInCatalog !== 'function' ||
        typeof registry?.resolveCallConfig !== 'function' || typeof sessions?.flush !== 'function' || typeof agent.model?.select !== 'function') {
      throw new ComparisonError('unavailable', '当前 DSH 无法在此窗口选择模型', 503)
    }
    return hostAgents.serializeSelection(agent, async () => {
      await requireCatalogModel(selection)
      const selected = copyModelSelection(selection)
      try {
        await registry.resolveCallConfig(selected)
      } catch (error) {
        throw dshModelConfigError(error) ?? error
      }
      agent.model.select(selected)
      // DSH deduplicates a selection equal to the inherited route. Record
      // the explicit choice once even in that case, on this Session only.
      if (!ownedSessionModel(agent.session)) agent.session.append('model/selection', selected)
      await sessions.flush(agent.session)
      return {selected}
    })
  }

  function mergePermissions(header: { id: string; cwd: string }, events: ComparisonNativeEvent[], agent?: any) {
    const session = agent?.session ?? service('sessions')?.get?.(header.id)
    const approvalService = agent?.ctx.get('approval') ?? service('approval')
    const policy = (agent?.ctx.get('sandboxPolicy') ?? sandbox())?.resolve(session ? { session } : {})
    const latest = (type: string) => {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event.type === type) return event.data
      }
    }
    // A detached observation has no runtime grants. Its log supplies overrides to the host defaults.
    const mode = session ? policy?.mode : latest('sandbox/mode')?.mode ?? policy?.mode
    const approval = session ? liveApprovalPolicy(approvalService, session) :
      latest('approval/policy')?.policy ?? (approvalService?.config && (approvalService.config.policy ?? 'ask'))
    if (!policy || !['read-only', 'workspace-write', 'danger-full-access'].includes(mode) ||
        (approval !== 'ask' && approval !== 'never') ||
        (session && (session.header.id !== header.id || policy.workspaceRoot !== header.cwd))) {
      throw new ComparisonError('bad-state', '无法确认 DSH 的工作目录或权限。请核对原窗口的目录和权限设置。', 409)
    }
    const preset = latest('permission/preset')?.preset
    return { mode, approval, preset, additionalWritableRoots: policy.additionalWritableRoots ?? [] }
  }

  async function createCandidate(input: CandidateInput): Promise<{ sessionId: string }> {
    const nativeWorkbench = input.nativeWorkbench === true
    if (nativeWorkbench) {
      if (!canCreateWorkbench()) throw new ComparisonError('unavailable', '当前 DSH 不支持创建工作台会话，请更新 DSH 和请外援后重试。', 503)
      if (input.restoredPlan) throw new Error('历史方案恢复需要原方案对比模式')
    } else {
      const capability = capabilities()
      if (!capability[input.mode]) throw new Error(capability.reason)
    }
    if (input.sessionId === input.sourceSessionId) throw new Error('候选会话和来源会话必须独立')
    const cwd = await realpath(input.cwd)
    const repoRoot = input.repoRoot === undefined ? cwd : await realpath(input.repoRoot)
    if (!contains(repoRoot, cwd) || !(await stat(cwd)).isDirectory()) throw new Error('候选工作目录不可用')
    const standalone = input.standalone === true
    const implementationContinuation = input.implementationContinuation === true
    const mergeContinuation = input.mergeContinuation === true
    const workspaceContinuation = input.workspaceContinuation === true
    const directoryContinuation = mergeContinuation || workspaceContinuation
    const layoutManaged = input.layoutManaged === true
    const restoredPlan = input.restoredPlan === true
    if (input.taskMode !== undefined && (!nativeWorkbench || !['plan', 'trial'].includes(input.taskMode)) ||
        input.chatOnly && input.taskMode !== 'plan') {
      throw new Error('窗口的运行方式无效。')
    }
    if (layoutManaged && !standalone) throw new Error('只有独立窗口可以记忆布局模型')
    if (implementationContinuation && (!nativeWorkbench || input.mode !== 'trial' || input.taskMode !== 'trial' || input.chatOnly || input.atSeq < 0)) {
      throw new Error('实施会话缺少已确认的继承起点。')
    }
    if (input.mergeContinuation !== undefined && (!mergeContinuation || !nativeWorkbench || !standalone || input.mode !== 'plan' ||
        input.atSeq < 0 || cwd !== repoRoot || input.implementationContinuation !== undefined || input.restoredPlan !== undefined ||
        input.workspaceContinuation !== undefined || input.taskMode !== undefined || input.chatOnly !== undefined)) {
      throw new Error('合入接续需要独立工作台窗口的历史起点和目标目录。')
    }
    if (input.workspaceContinuation !== undefined && (!workspaceContinuation || !nativeWorkbench || input.mode !== 'plan' ||
        input.atSeq < 0 || implementationContinuation || restoredPlan || input.taskMode !== (input.chatOnly ? 'plan' : undefined))) {
      throw new Error('工作树切换需要已验证的工作台会话历史。')
    }
    const emptyStandalone = standalone && !implementationContinuation && !directoryContinuation
    if (emptyStandalone && (input.atSeq !== -1 || typeof input.sourceCwd !== 'string' || !isAbsolute(input.sourceCwd))) {
      throw new Error('独立候选缺少有效的工作目录或空会话起点')
    }
    const { sessionId, sourceSessionId, atSeq, model, mode, runId } = input
    if (model === undefined ? !standalone && !nativeWorkbench : !isModelSelection(model)) throw new Error('请为候选窗口选择模型')
    const create = async (source?: any) => {
      if (source && !(nativeWorkbench && atSeq === -1)) validateBoundary(source.events, atSeq)
      if (implementationContinuation) {
        const owner = source && ownedIdentity(source.header, source.events[source.inheritedEventCount + 1])
        if (!owner?.nativeWorkbench || owner.runId !== runId || atSeq < source.inheritedEventCount + 2) {
          throw new Error('无法确认实施会话的原窗口归属。')
        }
      }
      if (directoryContinuation) {
        const owner = source && ownedIdentity(source.header, source.events[source.inheritedEventCount + 1])
        if (source?.header.id !== sourceSessionId || !owner?.nativeWorkbench || Boolean(owner.standalone) !== standalone ||
            (owner.chatOnly && !input.chatOnly) ||
            owner.runId !== runId || atSeq < source.inheritedEventCount + 1) {
          throw new ComparisonError('source-changed', '无法确认工作目录接续的原窗口归属。请重新打开原窗口核对。', 409)
        }
      }
      if (restoredPlan) {
        const owner = source && ownedIdentity(source.header, source.events[source.inheritedEventCount + 1])
        const boundary = source?.events[atSeq]
        if (mode !== 'plan' || !owner?.standalone || !usesSourceDirectory(owner) || atSeq <= source.inheritedEventCount + 1 ||
            boundary?.type !== 'turn/end' || boundary.data.reason?.kind !== 'completed') {
          throw new Error('只能从独立只读窗口已完成的方案轮次继续实施')
        }
      }
      const identity: CandidateIdentity = {
        version: 2, sessionId, sourceSessionId, atSeq, cwd, repoRoot, mode, runId,
        instruction: input.instruction ?? '', testCommand: input.testCommand ?? '',
        sourceCwd: source ? source.projections?.values?.workingDirectory ?? source.header.cwd : await realpath(input.sourceCwd!),
        ...(source?.header.cwd ? { sourceHeaderCwd: source.header.cwd } : {}),
        ...(standalone ? { standalone: true } : {}),
        ...(implementationContinuation ? { implementationContinuation: true } : {}),
        ...(mergeContinuation ? { mergeContinuation: true } : {}),
        ...(workspaceContinuation ? { workspaceContinuation: true } : {}),
        ...(layoutManaged ? { layoutManaged: true } : {}),
        ...(restoredPlan ? { restoredPlan: true } : {}),
        ...(nativeWorkbench ? { nativeWorkbench: true } : {}),
        ...(nativeWorkbench && !standalone ? {taskModelManaged: true} : {}),
        ...(input.taskMode ? { taskMode: input.taskMode } : {}),
        ...(input.chatOnly ? { chatOnly: true } : {}),
        ...(model ? { model } : {}),
      }
      if (typeof identity.sourceCwd !== 'string' || !isAbsolute(identity.sourceCwd)) throw new Error('无法验证来源工作目录')
      const prefix: ComparisonNativeEvent[] = source ? source.events.slice(0, atSeq + 1) : []
      const verifyContinuation = async (header: any, events: ComparisonNativeEvent[], inherited: number, actualCwd: string, agent?: any) => {
        const owner = ownedIdentity(header, events[inherited + 1], true)
        if (header.id !== sessionId || header.cwd !== repoRoot || actualCwd !== cwd || inherited !== prefix.length ||
            events[inherited]?.type !== 'session/end-seed' || events[inherited]?.data.inherited !== true ||
            !(workspaceContinuation ? owner?.workspaceContinuation : owner?.mergeContinuation) ||
            !isDeepStrictEqual(prefix, events.slice(0, inherited))) {
          throw new ComparisonError('source-changed', '目标会话的目录或历史与原窗口不符。请返回原窗口核对。', 409)
        }
        const actual = mergePermissions(header, events, agent)
        if (input.chatOnly) {
          if (actual.mode !== 'read-only' || actual.approval !== 'never') throw new ComparisonError('bad-state', 'DSH 未确认共享目录的只读权限。', 409)
          return
        }
        const sourceAgent = service('agents')?.get?.(sourceSessionId)
        const sourceSession = sourceAgent?.session ?? service('sessions')?.get?.(sourceSessionId)
        const sourcePermissions = mergePermissions(source.header, sourceSession?.snapshotEvents() ?? source.events, sourceAgent)
        if (actual.mode !== sourcePermissions.mode || actual.approval !== sourcePermissions.approval ||
            (sourcePermissions.preset !== undefined && actual.preset !== sourcePermissions.preset)) {
          throw new ComparisonError('bad-state', '目标会话的权限模式或审批设置与原窗口不同。请核对 DSH 权限设置后重试。', 409)
        }
        if (!await sameContinuationRoots(source.header.cwd, header.cwd,
          sourcePermissions.additionalWritableRoots, actual.additionalWritableRoots)) {
          throw new ComparisonError('bad-state', '两个会话的额外可写目录不一致。请核对 DSH 的目录授权后重试。', 409)
        }
      }
      const existing = await findExisting(sessionId)
      if (existing) {
        const owner = ownedIdentity(existing.header, existing.events[atSeq + 2], true)
        if (!owner || owner.runId !== runId || owner.sourceSessionId !== sourceSessionId ||
          owner.atSeq !== atSeq || owner.cwd !== cwd || owner.repoRoot !== repoRoot || owner.mode !== mode ||
          Boolean(owner.standalone) !== standalone || Boolean(owner.layoutManaged) !== layoutManaged ||
          Boolean(owner.restoredPlan) !== restoredPlan || Boolean(owner.nativeWorkbench) !== nativeWorkbench ||
          Boolean(owner.implementationContinuation) !== implementationContinuation ||
          Boolean(owner.mergeContinuation) !== mergeContinuation || Boolean(owner.workspaceContinuation) !== workspaceContinuation ||
          (directoryContinuation && (owner.sourceHeaderCwd !== identity.sourceHeaderCwd || owner.sourceCwd !== identity.sourceCwd)) ||
          owner.taskMode !== identity.taskMode || owner.chatOnly !== identity.chatOnly ||
          (standalone && owner.sourceCwd !== identity.sourceCwd) ||
          (owner.version === 2 && (owner.instruction !== identity.instruction || owner.testCommand !== identity.testCommand)) ||
          !isDeepStrictEqual(owner.model, model) || existing.inheritedEventCount !== atSeq + 1 ||
          !isDeepStrictEqual(prefix, existing.events.slice(0, atSeq + 1))) {
          if (directoryContinuation) {
            throw new ComparisonError('source-changed', '已有的目标会话与本次接续不符。请核对原窗口的对话、模型和目录。', 409)
          }
          throw new Error('候选会话 ID 已被占用，无法确认归属')
        }
        if (directoryContinuation) await verifyContinuation(existing.header, existing.events, existing.inheritedEventCount, existing.cwd, service('agents')?.get?.(sessionId))
        await confirmOwnership(sessionId)
      } else {
        const requireNativeTrialSandbox = nativeWorkbench && mode === 'trial' && comparisonAdapterSetting(ctx, 'comparisonNativeTrialSandbox') === true
        if (mode === 'trial' && (!nativeWorkbench || requireNativeTrialSandbox)) assertWritable(identity)
        if (model) {
          await requireCatalogModel(model)
          await service('llm').resolveCallConfig(model)
        }
        const composition = await hostAgents.compose(source?.projections?.values?.agentPreset ?? undefined)
        // For a validated balanced prefix, this is buildForkSeed's exact inherited cut.
        // The suffix is staged in the same native seed transaction before either registry publishes.
        const seed = [...prefix]
        let time = prefix.at(-1)?.time ?? Date.now()
        const append = (type: string, data: ComparisonNativeEvent['data'], ignorable?: true) => {
          seed.push({ type, seq: seed.length, time, data, ...(ignorable ? { ignorable } : {}) })
        }
        append('session/end-seed', { inherited: true })
        if (storage) time = Date.now()
        else append(OWNERSHIP_RECORD, { ...identity }, true)
        append('working-directory/change', { cwd })
        const directorySeed = seed.at(-1)
        if (model) append('model/selection', { ...copyModelSelection(model) })
        if (composition.agentPreset !== undefined) append('agent-preset/selected', { agentPreset: composition.agentPreset })
        if (input.taskMode === 'trial') assertWritable(identity)
        const permissions = hostAgents.seedPermissions({
          mode, taskMode: input.taskMode, nativeWorkbench, requireNativeTrialSandbox, inherited: prefix.length > 0,
        })
        if (permissions) {
          if (permissions.preset !== undefined) append('permission/preset', {preset: permissions.preset})
          append('sandbox/mode', {mode: permissions.sandbox})
          append('approval/policy', {policy: permissions.approval})
        }
        if (storage) {
          const key = candidateKey(sessionId)
          const seedDigest = directorySeedDigest(directorySeed)!
          const adoptions = source && atSeq >= source.inheritedEventCount ? [
            ...inheritedAdoptions(source.header), ...savedAdoptions(source.header).filter(record => record.seq <= atSeq),
          ] : []
          await storage.updateRecords(records => {
            const previous = records.get<DshCandidateOwnership>(key)
            if (previous && (previous.headerCreatedAt !== undefined || !isDeepStrictEqual(previous.identity, identity))) {
              throw new Error('候选会话已有不同的归属或已被移除。')
            }
            records.set(key, {identity, seedEnd: prefix.length, seedDigest,
              ...(adoptions.length && {inheritedAdoptions: adoptions.map(({sessionId, requestId, cwd, text}) => ({sessionId, requestId, cwd, text}))})})
          })
        }
        const agentOptions = model ? copyModelSelection(model) : layoutManaged || identity.taskModelManaged ? {} : defaultAgentOptions()
        const agents = service('agents')
        const data = await service('sessionData').create(sessionId, {
          cwd: repoRoot, isSeeded: true, ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
        }, { seed, inheritedEventCount: prefix.length })
        const created = await agents.createFromData(data, {
          agentOptions,
          setup: async (agentCtx: any, agent: any) => {
            await composition.setup(agentCtx, agent)
            assertReady(agent, identity, { expectedModel: model, allowUnselected: !model })
            if (directoryContinuation) {
              const { session } = agent
              await verifyContinuation(session.header, session.snapshotEvents(), session.inheritedEventCount, cwd, agent)
            }
            if (input.taskMode) {
              const policy = (agent.ctx.get('sandboxPolicy') ?? sandbox())?.resolve({ session: agent.session })
              if (policy?.mode !== (input.taskMode === 'plan' ? 'read-only' : 'workspace-write')) {
                throw new Error('DSH 未确认窗口权限已生效。')
              }
              if (input.taskMode === 'trial') {
                assertWritable(identity, agent.session, policy)
                if (liveApprovalPolicy(service('approval'), agent.session) !== 'ask') throw new Error('DSH 未确认工作区审批策略。')
              }
              if (input.taskMode === 'plan' && !hostAgents.permissionPreset('plan') &&
                liveApprovalPolicy(service('approval'), agent.session) !== 'never') throw new Error('DSH 未确认只读窗口审批策略。')
            }
            if (!nativeWorkbench) await verifyMaterials(agent)
            if (input.title.trim()) service('sessionTitle')?.rename(agent.session, input.title)
          },
        })
        rememberHandle(created)
        await service('sessions').flush(created.agent.session)
        await confirmOwnership(sessionId)
      }
      // Inherited turns are already non-blank in DSH's Session list.
      if (source || nativeWorkbench) {
        const hasTurn = existing ? existing.events.some((event: ComparisonNativeEvent) => event.type === 'turn/start')
          : prefix.some((event: ComparisonNativeEvent) => event.type === 'turn/start')
        if (hasTurn) await publishWindow(sessionId, repoRoot)
      }
      return { sessionId }
    }
    return emptyStandalone ? create() : withObservation(input.sourceSessionId, create)
  }

  function assertReady(agent: any, identity: CandidateIdentity, {
    expectedModel, allowUnselected = false, allowImplementation = false,
  }: { expectedModel?: ComparisonModel; allowUnselected?: boolean; allowImplementation?: boolean } = {}) {
    const { session } = agent
    const workingDirectory = agent.ctx.get('workingDirectory') ?? service('workingDirectory')
    if (workingDirectory.get(session) !== identity.cwd || canonical(identity.cwd) !== identity.cwd ||
      canonical(identity.repoRoot) !== identity.repoRoot || session.header.cwd !== identity.repoRoot) {
      throw new Error('DSH 候选的实际工作目录与比较设置不符')
    }
    const selected = windowModel(agent, identity)
    if (expectedModel && (selected?.provider !== expectedModel.provider || selected?.model !== expectedModel.model)) {
      throw new Error('DSH 候选的实际模型与比较设置不符')
    }
    if (!allowUnselected && !isModelSelection(selected)) throw new Error('请先在 DSH 聊天框选择模型')
    if (identity.nativeWorkbench && !identity.chatOnly) return
    const policy = (agent.ctx.get('sandboxPolicy') ?? sandbox())?.resolve({ session })
    const approval = agent.ctx.get('approval') ?? service('approval')
    if (canonical(policy?.workspaceRoot) !== identity.repoRoot) throw new Error('DSH 候选的实际工作目录与比较设置不符')
    if (!identity.chatOnly && (identity.mode === 'trial' || (allowImplementation && policy.mode === 'workspace-write'))) {
      if (policy.mode !== 'workspace-write' || policy.additionalWritableRoots?.length || liveApprovalPolicy(approval, session) !== 'ask') {
        throw new Error('DSH 候选未启用所需的工作区写入和原生审批权限')
      }
      assertWritable(identity, session, policy)
    } else if (policy.mode !== 'read-only' || liveApprovalPolicy(approval, session) !== 'never') {
      throw new Error('DSH 候选未启用只读权限')
    }
  }

  async function verifyMaterials(agent: any) {
    const materials = sessionMaterials(agent.session)
    if (materials.some((material) => material.type === 'image')) {
      const current = windowModel(agent, candidateOf(agent.session))
      if (!isModelSelection(current)) throw new Error('请先在 DSH 聊天框选择模型')
      const info = await service('llm').resolveModelInfo(current.provider, current.model)
      if (info.inputModalities && !info.inputModalities.includes('image')) {
        throw new Error('此路线的模型无法读取共同上下文中的图片，请选择支持图片的模型')
      }
    }
    for (const material of materials) {
      const hostPath = materialPath(agent, material)
      const info = hostPath ? await stat(hostPath).catch(() => undefined) : undefined
      if (!info?.isFile() || (material.type === 'file' &&
        !agent.ctx.get('fs')?.processPathFromHostPath?.(hostPath))) {
        throw new Error('共同上下文中的附件不可读，请核对原会话的附件')
      }
    }
  }

  async function deliver(input: DeliveryInput): Promise<Delivery> {
    const { sessionId, requestId, text, receipts = [], mode = 'queue', nativeSource } = input
    if (deliveries.has(sessionId)) return { status: 'timeout' }
    const deadline = Date.now() + 15_000
    const admissionSignal = new AbortController()
    const operation = (async (): Promise<Delivery> => {
      const { agent, identity } = await getDeliverySession(sessionId, nativeSource)
      admissionSignal.signal.throwIfAborted()
      const existing = queuedRequest(agent, requestId)
      const history: ComparisonNativeEvent[] = identity
        ? ownEvents(agent.session)
        : agent.session.snapshotEvents(agent.session.inheritedEventCount)
      if (existing || history.some((event) => consumedRequest(event, requestId))) {
        try { await service('sessions').flush(agent.session) } catch { return { status: 'timeout' } }
        return queuedRequest(agent, requestId) ?? { status: 'sent' }
      }
      // A removed or claimed occurrence can precede the durable user/message.
      // Give the host time to reconcile the previous admission without resending.
      if (history.some((event) => recordedRequest(event, requestId))) return { status: 'timeout' }
      if (agent.session.snapshotEvents(0, agent.session.inheritedEventCount)
        .some((event: ComparisonNativeEvent) => recordedRequest(event, requestId))) {
        throw new Error('候选投递 ID 与继承的历史请求冲突')
      }
      if (identity && !identity.nativeWorkbench) {
        if (!(await stat(identity.cwd)).isDirectory()) throw new Error('候选工作目录不可用')
        await verifyMaterials(agent)
        const initial = !history.some((event) => event.type === 'user/message' &&
          event.surfaceOp === 'append' && event.data.source?.kind === 'user')
        assertReady(agent, identity, {
          expectedModel: initial && !identity.standalone ? identity.model : undefined,
          allowImplementation: finishedPlan(identity, history),
        })
      } else {
        const cwd = (agent.ctx.get('workingDirectory') ?? service('workingDirectory')).get(agent.session)
        if (typeof cwd !== 'string' || !isAbsolute(cwd) || !(await stat(cwd).catch(() => undefined))?.isDirectory()) {
          throw new Error('DSH 会话的工作目录不可用')
        }
        if (identity?.chatOnly) assertReady(agent, identity)
        else if (!isModelSelection(windowModel(agent, identity))) throw new Error('请先在 DSH 聊天框选择模型')
      }
      admissionSignal.signal.throwIfAborted()
      const content: Array<{ type: 'file'; receiptId: string } | { type: 'text'; text: string }> =
        receipts.map((receiptId) => ({ type: 'file', receiptId }))
      if (text.trim()) content.push({ type: 'text', text })
      const accepted = await controller().prompt({ sessionId, requestId, mode, content }, admissionSignal.signal)
      if (accepted?.accepted !== true) throw new Error('DSH 拒绝接收候选请求')
      try {
        await service('sessions').flush(agent.session)
      } catch { return { status: 'timeout' } }
      return queuedRequest(agent, requestId) ?? { status: 'sent' }
    })()
    deliveries.set(sessionId, operation)
    const release = () => { if (deliveries.get(sessionId) === operation) deliveries.delete(sessionId) }
    void operation.then(release, release)
    const result = await until(operation, deadline)
    if (result !== timedOut) return result
    admissionSignal.abort()
    return { status: 'timeout' }
  }

  async function recordAdoptionContext(input: AdoptionContextInput): Promise<{ status: 'recorded'; seq: number }> {
    const { sessionId, requestId, text, cwd } = input
    if (!requestId || !text.trim() || !isAbsolute(cwd)) throw new Error('采纳上下文不完整')
    if (deliveries.has(sessionId)) throw new Error('原主线正在接收消息，请稍后重试')
    const operation = (async () => {
      await prepareAdoptionContext(sessionId)
      const { agent } = await getDeliverySession(sessionId, true)
      const root = await realpath(cwd)
      if (!(await stat(root)).isDirectory()) throw new Error('原主线目录不可用')
      const assertReady = () => {
        if (agent.status !== 'idle' || service('workingDirectory')?.get(agent.session) !== root) {
          throw new Error('原主线仍在运行或工作目录已变化，请刷新后重试')
        }
        if (agent.session.snapshotEvents().some((event: ComparisonNativeEvent) => consumedRequest(event, requestId))) {
          throw new Error('旧版交接已进入原主线，请核对历史后继续')
        }
      }
      assertReady()
      // Older builds queued handoff prompts. Remove only this exact request
      // before recording context, so it cannot wake the model later.
      for (let attempts = 0; queuedRequest(agent, requestId); attempts += 1) {
        if (attempts >= 4) throw new Error('旧版交接消息仍在队列中，未保存新的采纳记录')
        const pending = queuedRequest(agent, requestId)!
        await controller().updateQueue({ sessionId, itemId: pending.occurrenceId, action: { kind: 'remove' } })
        await service('sessions').flush(agent.session)
        assertReady()
      }
      if (liveInputPending(agent.inbox)) throw new Error('原主线还有待发消息，请完成后重试')
      const history: ComparisonNativeEvent[] = agent.session.snapshotEvents()
      const existing = history.filter(event => event.type === ADOPTION_CONTEXT_RECORD && event.data.requestId === requestId)
      if (existing.length > 1 || (existing[0] && (existing[0].data.version !== 1 || existing[0].data.text !== text || existing[0].data.cwd !== root))) {
        throw new Error('此采纳请求已有不同的上下文记录，请刷新后核对')
      }
      if (storage) {
        const {header} = agent.session
        const seq = existing[0]?.seq ?? agent.session.seq
        if (header.id !== sessionId || !Number.isSafeInteger(header.createdAt) || !Number.isSafeInteger(seq)) {
          throw new Error('无法核对原主线会话的身份。')
        }
        await service('sessions').flush(agent.session)
        const durable = await service('sessionPersistence').stat(sessionId)
        if (durable?.header?.createdAt !== header.createdAt || durable.header.id !== sessionId) {
          throw new Error('无法核对原主线的持久会话。')
        }
        const recordedSeq = await storage.updateRecords(records => {
          assertReady()
          if (liveInputPending(agent.inbox)) throw new Error('原主线还有待发消息，请完成后重试')
          const key = adoptionKey(sessionId)
          const previous = (records.get<DshAdoptionRecord[]>(key) ?? []).filter(record => record.headerCreatedAt === header.createdAt)
          const same = previous.find(record => record.requestId === requestId)
          if (same) {
            if (same.text !== text || same.cwd !== root) throw new Error('此采纳请求已有不同的上下文记录，请刷新后核对')
            return same.seq
          }
          records.set(key, [...previous, {sessionId, requestId, cwd: root, text, seq, headerCreatedAt: header.createdAt}])
          return seq
        })
        return {status: 'recorded' as const, seq: recordedSeq}
      }
      const seq = existing[0]?.seq ?? appendRecord!(agent.session, ADOPTION_CONTEXT_RECORD, { version: 1, requestId, text, cwd: root })
      await service('sessions').flush(agent.session)
      const recorded = agent.session.eventAt(seq)
      if (recorded?.type !== ADOPTION_CONTEXT_RECORD || recorded.data.requestId !== requestId || recorded.data.text !== text) {
        throw new Error('DSH 未确认采纳上下文记录，请重试')
      }
      return { status: 'recorded' as const, seq }
    })()
    deliveries.set(sessionId, operation)
    try { return await operation } finally { deliveries.delete(sessionId) }
  }

  async function readSessionDirectory(sessionId: string): Promise<string | undefined> {
    const agent = service('agents')?.get?.(sessionId)
    if (agent) {
      const path = (agent.ctx?.get?.('workingDirectory') ?? service('workingDirectory'))?.get?.(agent.session)
      if (typeof path === 'string' && isAbsolute(path)) return path
    }
    const {header, cwd} = await readDirectoryObservation(sessionId)
    return header.id === sessionId && typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined
  }

  function readDirectoryObservation(sessionId: string): Promise<{header: {id: string; cwd?: string}; cwd: unknown}> {
    const query = service('sessionQuery')
    const directories = service('workingDirectory')
    if (typeof query?.inspectSession === 'function' && typeof directories?.get === 'function') {
      // DSH can read the directory projection at the current cut without computing unrelated projections.
      return query.inspectSession(sessionId, (session: {header: {id: string; cwd?: string}}) =>
        ({header: session.header, cwd: directories.get(session) ?? session.header.cwd}))
    }
    return withObservation(sessionId, ({header, projections}) =>
      ({header, cwd: projections?.values?.workingDirectory ?? header.cwd}))
  }

  async function readActiveWorktreeReferences(cwd: string): Promise<string[]> {
    const registered = service('agents')?.list?.()
    if (!Array.isArray(registered)) {
      throw new ComparisonError('bad-state', '当前 DSH 无法核对工作树的实时会话状态', 409)
    }
    const root = canonical(resolve(cwd))
    const refersToRoot = (path: string) => contains(root, resolve(path)) || contains(root, canonical(path))
    const active = new Set<string>()
    const incoming = new Set([...executing, ...(clientAdmissions.getStore() ?? [])])
    for (const agent of registered) {
      const { id, session, inbox, status } = agent
      const admitting = incoming.delete(id)
      if (status === 'idle' && inbox && !liveInputPending(inbox) && !deliveries.has(id) && !admitting) continue
      const workingDirectory = agent.ctx?.get?.('workingDirectory') ?? service('workingDirectory')
      const path = workingDirectory?.get?.(session)
      if (typeof id !== 'string' || typeof path !== 'string' || !isAbsolute(path)) {
        throw new Error('当前 DSH 无法核对运行中会话的工作目录')
      }
      if (refersToRoot(path)) active.add(id)
    }
    await Promise.all([...incoming].map(async id => {
      // Only the few named submissions in flight are consulted. A failed or
      // withdrawn submission may refer to a session that no longer exists.
      const path = await readSessionDirectory(id).catch(() => undefined)
      if (path && refersToRoot(path)) active.add(id)
    }))
    for (const [id, { directories }] of creations) {
      if ([...directories].some(refersToRoot)) active.add(id)
    }
    return [...active]
  }

  type SessionDirectorySnapshot = { header: { id: string; cwd?: string; createdAt?: number }; revision: string }
  const savedDirectories = new Map<string, { revision: string; cwd: string }>()
  let directoryRefresh: ReturnType<typeof setTimeout> | undefined
  let refreshingDirectories = false
  let refreshPending = false
  let directoryIndexRequested = false

  function scheduleDirectoryRefresh(): void {
    const signal = lifetime.signal
    if (directoryRefresh || signal.aborted) return
    if (refreshingDirectories) {
      refreshPending = true
      return
    }
    const persistence = service('sessionPersistence')
    if (typeof persistence?.list !== 'function' || typeof persistence?.open !== 'function') return
    directoryRefresh = setTimeout(() => {
      directoryRefresh = undefined
      refreshingDirectories = true
      void refreshSavedDirectories(persistence, signal).catch(() => undefined).finally(() => {
        refreshingDirectories = false
        if (refreshPending && !signal.aborted) {
          refreshPending = false
          scheduleDirectoryRefresh()
        }
      })
    }, 0)
    directoryRefresh.unref?.()
  }

  async function refreshSavedDirectories(persistence: any, signal: AbortSignal): Promise<void> {
    const snapshots: SessionDirectorySnapshot[] = await persistence.list({signal})
    const records = new Set(snapshots.map(({header}) => header.id))
    for (const id of savedDirectories.keys()) if (!records.has(id)) savedDirectories.delete(id)
    const liveIds = new Set<string>(service('sessions')?.list?.().map((session: {id: string}) => session.id))
    const pending = snapshots.filter(({header, revision}) =>
      !liveIds.has(header.id) && savedDirectories.get(header.id)?.revision !== revision)
    for (let i = 0; i < pending.length && !signal.aborted; i += 4) {
      await Promise.allSettled(pending.slice(i, i + 4).map(snapshot => savedDirectory(persistence, snapshot, signal)))
    }
  }

  async function savedDirectory(persistence: any, {header, revision}: SessionDirectorySnapshot, signal: AbortSignal) {
    if (typeof revision !== 'string') return
    const cached = savedDirectories.get(header.id)
    if (cached?.revision === revision) return cached.cwd
    function remember(cwd: unknown) {
      if (typeof cwd !== 'string' || !isAbsolute(cwd)) return
      if (!signal.aborted) savedDirectories.set(header.id, {revision, cwd})
      return cwd
    }
    if (typeof persistence?.open !== 'function') {
      const observation = await readDirectoryObservation(header.id)
      if (observation.header.id !== header.id || observation.header.cwd !== header.cwd) {
        throw new Error('DSH 会话目录与历史记录不一致')
      }
      return remember(observation.cwd)
    }
    const handle = await persistence.open(header.id, 'read', {signal})
    try {
      if (handle.header?.id !== header.id) throw new Error('DSH 会话目录与历史记录不一致')
      const {events} = await handle.read(undefined, undefined, {signal})
      if (!Array.isArray(events) || (handle.header.isSeeded &&
          (!Number.isSafeInteger(handle.inheritedEventCount) || handle.inheritedEventCount < 0 ||
            handle.inheritedEventCount > events.length))) return
      let cwd = handle.header.cwd ?? service('workingDirectory')?.defaultDirectory
      // The complete logical history includes inherited directory changes.
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index] as ComparisonNativeEvent | null
        if (!event || event.seq !== index || typeof event.type !== 'string') return
        if (event.type !== 'working-directory/change') continue
        cwd = event.data?.cwd
        break
      }
      return remember(cwd)
    } finally { await handle.close() }
  }

  function disposeNative() {
    lifetime.abort()
    clearTimeout(directoryRefresh)
    savedDirectories.clear()

  }
  if (typeof ctx.effect === 'function') ctx.effect(() => disposeNative, 'qask: comparison native lifecycle')
  else ctx.on?.('dispose', disposeNative)
  ctx.on?.('session/disposed', () => { if (directoryIndexRequested) scheduleDirectoryRefresh() })

  async function worktreeDirectoriesWithoutSessionReferences(cwds: readonly string[]): Promise<string[]> {
    if (!cwds.length) return []
    directoryIndexRequested = true
    try {
      const persistence = service('sessionPersistence')
      const sessions = service('sessions')
      const directories = service('workingDirectory')
      if (typeof persistence?.list !== 'function' || typeof sessions?.list !== 'function' || typeof directories?.get !== 'function') return []
      const snapshots: SessionDirectorySnapshot[] = await persistence.list()
      const liveSessions: any[] = sessions.list()
      const liveIds = new Set(liveSessions.map(session => session.id))
      const paths = new Set<unknown>()
      for (const session of liveSessions) {
        paths.add(directories.get(session))
        if (session.header?.cwd !== undefined) paths.add(session.header.cwd)
      }
      for (const creation of creations.values()) {
        for (const path of creation.directories) paths.add(path)
      }
      for (const {header, revision} of snapshots) {
        if (typeof header?.id !== 'string' || typeof revision !== 'string') return []
        // DSH can fall back to the immutable header's directory during resume.
        if (header.cwd !== undefined) paths.add(header.cwd)
        if (liveIds.has(header.id)) continue
        const saved = savedDirectories.get(header.id)
        if (saved?.revision !== revision) {
          scheduleDirectoryRefresh()
          return []
        }
        paths.add(saved.cwd)
      }
      const referenced = new Set<string>()
      for (const path of paths) {
        if (typeof path !== 'string' || !isAbsolute(path)) return []
        const canonicalPath = resolvedReferencePath(path)
        if (!canonicalPath) return []
        for (const start of [resolve(path), canonicalPath]) {
          for (let folder = start; !referenced.has(folder); folder = dirname(folder)) {
            referenced.add(folder)
          }
        }
      }
      return cwds.filter(cwd => {
        const root = isAbsolute(cwd) && resolvedReferencePath(cwd)
        return root && !referenced.has(root)
      })
    } catch { return [] }
  }

  async function canDeleteWorktreeBranch(cwd: string): Promise<boolean> {
    return (await worktreeDirectoriesWithoutSessionReferences([cwd])).length !== 0
  }

  async function readSessionReferences(cwd: string): Promise<Array<{ sessionId: string; archived: boolean; historical?: true }>> {
    const persistence = service('sessionPersistence')
    const query = service('sessionQuery')
    const workspace = service('workspaceRegistry')
    const sessions = service('sessions')
    const directories = service('workingDirectory')
    const listPersisted = typeof persistence?.list === 'function' && typeof sessions?.list === 'function'
    if ((!listPersisted && typeof query?.listSessions !== 'function') ||
      !Array.isArray(workspace?.archivedSessionIds)) throw new Error('当前 DSH 无法核对工作目录的会话引用')
    const root = canonical(resolve(cwd))
    const refersToRoot = (path: unknown) => typeof path === 'string' && isAbsolute(path) &&
      (contains(root, resolve(path)) || contains(root, canonical(path)))
    type Row = {header: SessionDirectorySnapshot['header']; revision?: string}
    const rows: Row[] = listPersisted ? await persistence.list() : await query.listSessions()
    const records = new Map(rows.map(row => [row.header.id, row]))
    for (const id of savedDirectories.keys()) if (!records.has(id)) savedDirectories.delete(id)
    const liveSessions = new Map<string, any>()
    for (const session of sessions?.list?.() ?? []) {
      liveSessions.set(session.id, session)
      if (!records.has(session.id)) records.set(session.id, {header: session.header})
    }
    const archived = new Set<string>(workspace.archivedSessionIds)
    async function reference({header, revision}: Row) {
      let observation
      const live = sessions?.get?.(header.id) ?? liveSessions.get(header.id)
      if (live && typeof directories?.get === 'function') {
        if (live.header.cwd !== header.cwd || live.header.createdAt !== header.createdAt) {
          throw new Error('DSH 会话目录与历史记录不一致')
        }
        observation = {header: live.header, cwd: directories.get(live) ?? live.header.cwd}
      } else {
        try {
          const stored = typeof revision === 'string'
            ? await savedDirectory(persistence, {header, revision}, lifetime.signal) : undefined
          observation = stored === undefined ? await readDirectoryObservation(header.id) : {header, cwd: stored}
        } catch (error) {
          if (errorCode(error) === 'ENOENT' || errorCode(error) === 'SESSION_QUERY_SESSION_NOT_FOUND' ||
            (error instanceof Error && error.name === 'SessionPersistenceNotFoundError')) return
          throw error
        }
      }
      if (observation.header.id !== header.id) throw new Error('DSH 会话目录与历史记录不一致')
      const active = refersToRoot(observation.cwd)
      if (!active && !refersToRoot(header.cwd) && !refersToRoot(observation.header.cwd)) return
      return {sessionId: header.id, archived: archived.has(header.id),
        ...(!active && typeof observation.cwd === 'string' && isAbsolute(observation.cwd) ? {historical: true as const} : {})}
    }
    const referenced: Array<{sessionId: string; archived: boolean; historical?: true}> = []
    const snapshots = [...records.values()]
    if (listPersisted && snapshots.every(row => typeof row.header.createdAt === 'number')) {
      snapshots.sort((a, b) => b.header.createdAt! - a.header.createdAt! || a.header.id.localeCompare(b.header.id))
    }
    for (let index = 0; index < snapshots.length; index += 8) {
      const matches = await Promise.all(snapshots.slice(index, index + 8).map(reference))
      for (const match of matches) if (match) referenced.push(match)
    }
    return referenced
  }

  async function verifyArchiveIdentity({ sessionId, cwd, runId }: CandidateArchiveInput, allowMissing: boolean) {
    const expectedCwd = await realpath(cwd).catch(error => {
      if (allowMissing && errorCode(error) === 'ENOENT') return resolve(cwd)
      throw error
    })
    const existing = await findExisting(sessionId)
    const owner = existing && ownedIdentity(existing.header, existing.events[existing.inheritedEventCount + 1])
    if (!owner || owner.cwd !== expectedCwd || owner.runId !== runId || canonical(owner.repoRoot) !== owner.repoRoot) {
      throw new Error('无法验证窗口会话的工作目录和归属')
    }
    return owner
  }

  async function candidateArchiveTree(input: CandidateArchiveInput, { allowMissing = false, worktree }: CandidateArchiveOptions = {}) {
    const owner = await verifyArchiveIdentity(input, allowMissing)
    const { sessionId, repoRoot } = owner
    const rows = await service('subagents')?.listDescendants?.(sessionId)
    if (!Array.isArray(rows)) throw new Error(worktree ? '无法确认子任务状态，请保留工作树' : '候选子任务状态未确认，无法归档')
    const sessionIds = [sessionId]
    const seen = new Set(sessionIds)
    const parents = new Map<string, string>()
    for (const row of rows) {
      if (row?.kind !== 'child' || (row.mode !== 'one-shot' && row.mode !== 'continuable') ||
        typeof row.id !== 'string' || !row.id || seen.has(row.id) || !seen.has(row.parentId)) {
        throw new Error('无法验证候选子任务的原生归属')
      }
      seen.add(row.id)
      parents.set(row.id, row.parentId)
      sessionIds.push(row.id)
    }
    const insideCheckout = (path: unknown) => {
      if (typeof path !== 'string' || !isAbsolute(path) || !contains(repoRoot, resolve(path))) return false
      try { return contains(repoRoot, realpathSync.native(path)) }
      catch (error) { return allowMissing && errorCode(error) === 'ENOENT' && path === resolve(path) }
    }
    const verifyMember = async (id: string, parentId?: string) => withObservation(id, observation => {
      const { header, events, inheritedEventCount } = observation
      if (header.id !== id || (parentId !== undefined && (header.origin !== 'subagent' || header.parentSession !== parentId))) {
        throw new Error('候选子任务的会话记录与原生目录不符')
      }
      const cwd = observation.projections?.values?.workingDirectory ?? header.cwd
      if (!insideCheckout(header.cwd) || !insideCheckout(cwd) || (parentId === undefined && cwd !== owner.cwd)) {
        throw new Error('候选会话或子任务的工作目录已变化')
      }
      const agents = service('agents')
      if (typeof agents?.get !== 'function') throw new Error('无法验证候选会话的活动状态')
      const agent = agents.get(id)
      const lastTurn = (events as ComparisonNativeEvent[]).slice(inheritedEventCount)
        .reverse().find(event => event.type === 'turn/start' || event.type === 'turn/end')
      if (lastTurn?.type === 'turn/start' || hasPendingNativeInput(events, passiveStep) || liveInputPending(agent?.inbox) ||
        (agent && agent.status !== 'idle') || deliveries.has(id) || creations.has(id) || candidateResumes.has(id) ||
        retiringSessions.has(id) || (!worktree && continuations.has(id))) {
        throw new Error(worktree ? '窗口或子任务仍在运行或有待发消息，请稍后重试' : '候选会话或子任务仍被使用，无法归档')
      }
    })
    await verifyMember(sessionId)
    for (const row of rows) await verifyMember(row.id, row.parentId)
    return { repoRoot, sessionIds, parents }
  }

  function archiveRegistry() {
    const workspace = service('workspaceRegistry')
    if (typeof workspace?.archiveSession !== 'function' || typeof workspace?.unarchiveSession !== 'function' ||
      !Array.isArray(workspace.archivedSessionIds)) {
      throw new Error('当前 DSH 无法归档或恢复候选会话')
    }
    return workspace
  }

  async function setCandidateArchive(sessionIds: string[], archived: boolean) {
    const workspace = archiveRegistry()
    const changed: string[] = []
    const isArchived = (id: string) => workspace.archivedSessionIds.includes(id)
    const set = (id: string, value: boolean) => value ? workspace.archiveSession(id) : workspace.unarchiveSession(id)
    try {
      for (const id of sessionIds) {
        if (isArchived(id) === archived) continue
        try { await set(id, archived) } finally {
          if (isArchived(id) === archived) changed.push(id)
        }
        if (isArchived(id) !== archived) throw new Error('无法确认 DSH 已更新候选会话归档状态')
      }
    } catch (error) {
      const failures: unknown[] = []
      for (const id of [...changed].reverse()) {
        if (isArchived(id) !== archived) continue
        try {
          await set(id, !archived)
          if (isArchived(id) === archived) throw new Error('无法确认候选会话的原归档状态已恢复')
        } catch (rollbackError) { failures.push(rollbackError) }
      }
      if (failures.length) throw new AggregateError([error, ...failures], '候选会话归档失败，部分原归档状态未能恢复')
      throw error
    }
    return changed
  }

  return {
    activateTools,
    worktreeLocationError,
    nativeSessionDeletion: sessionDeletion,
    workbenchSessionDeletion: sessionDeletion,
    assertRouteWritable,
    allowComparisonSource(sessionId: string, allowed = true, selectedAtMs = Date.now(), implementationEnabled = false) {
      if (allowed && Number.isFinite(selectedAtMs)) continuations.set(sessionId, { selectedAt: selectedAtMs, implementationEnabled })
      else continuations.delete(sessionId)
    },
    capabilities,
    canCreateWorkbench,
    observe,
    readActiveWorktreeReferences,
    async releaseIdleEnvironment(input: CandidateArchiveInput & {path: string}) {
      const {repoRoot,sessionIds} = await candidateArchiveTree(input, {worktree:true})
      if (repoRoot !== input.path || (await readActiveWorktreeReferences(repoRoot)).length) {
        throw new ComparisonError('busy', '工作树仍在使用或归属已变化，请重新核对。')
      }
      // Use the actual PTC owner, never a PID obtained from the checkout scan. Validate
      // every member before requesting release and leave shell/terminal handles alone.
      const idle = sessionIds.flatMap(id => {
        const agent = service('agents')?.get?.(id)
        if (!agent) return []
        if (agent.session?.header?.id !== id || agent.status !== 'idle' || liveInputPending(agent.inbox) ||
            executing.has(id) || deliveries.has(id) || candidateResumes.has(id) || retiringSessions.has(id)) {
          throw new ComparisonError('busy', '窗口或子任务仍在运行或有待发消息，请稍后重试')
        }
        const runtime = agent.ctx?.get?.('ptcRuntime')
        return runtime?.retainsState === true && typeof runtime.release === 'function' ? [{agent,runtime}] : []
      })
      await Promise.all(idle.map(({agent,runtime}) => runtime.release(agent)))
    },
    readSessionDirectory,
    withNativeStep,
    withNativePromptHints,
    worktreeDirectoriesWithoutSessionReferences,
    canDeleteWorktreeBranch,
    readSessionReferences,
    async readCandidateArchiveTree(input: CandidateArchiveInput, options?: CandidateArchiveOptions) {
      const { sessionIds } = await candidateArchiveTree(input, options)
      return { sessionIds }
    },
    async setWorkbenchMemberArchived({ sessionId, runId, archived }: { sessionId: string; runId: string; archived: boolean }): Promise<boolean> {
      const existing = await findExisting(sessionId)
      const owner = existing && ownedIdentity(existing.header, existing.events[existing.inheritedEventCount + 1])
      if (!owner || owner.runId !== runId || owner.sessionId !== sessionId) return false
      try {
        return (await setCandidateArchive([sessionId], archived)).length > 0
      } catch (error) {
        if (error instanceof Error && error.name === 'WorkspaceActiveSessionError') {
          throw new Error('组合中的会话仍在运行。请等待会话空闲后再归档。', { cause: error })
        }
        throw error
      }
    },
    async previewAdoptionSessions(input: CandidateArchiveInput) {
      const { sessionIds, parents } = await candidateArchiveTree(input, { allowMissing: true })
      const result: Array<{sessionId: string; title: string; revision: string}> = []
      for (const id of sessionIds) {
        const preview = await sessionDeletion.preview(id, {parentSessionId: parents.get(id)})
        if (preview.blockedReason) throw new Error(preview.blockedReason)
        if (preview.requiresRestart) throw new Error('DSH 暂时无法释放此会话，请稍后重试。')
        result.push({sessionId: id, title: preview.title, revision: preview.revision})
      }
      return result.reverse()
    },
    async removeAdoptionSession({sessionId, revision}: {sessionId: string; revision: string}) {
      if (retiringSessions.has(sessionId)) throw new ComparisonError('session-busy', '此窗口正在永久删除', 409)
      retiringSessions.add(sessionId)
      try {
        // Reconstruct child ownership on crash recovery without resuming any Agent
        // or requiring the already-deleted worktree directory to exist.
        const original = await findExisting(sessionId)
        let parentSessionId: string | undefined
        if (original?.header.origin === 'subagent') {
          const parentId = original.header.parentSession
          const seen = new Set([sessionId])
          let current = original
          let owner: CandidateIdentity | undefined
          for (let depth = 0; depth < 64; depth++) {
            if (current.header.origin !== 'subagent') {
              owner = ownedIdentity(current.header, current.events[current.inheritedEventCount + 1])
              break
            }
            const parent = current.header.parentSession
            if (typeof parent !== 'string' || seen.has(parent)) break
            seen.add(parent)
            const found = await findExisting(parent)
            if (!found) break
            current = found
          }
          if (!owner || typeof parentId !== 'string' || !contains(owner.repoRoot, original.header.cwd ?? '')) {
            throw new Error('无法确认待删除子会话仍属于本插件窗口')
          }
          parentSessionId = parentId
        }
        await sessionDeletion.remove(sessionId, {expectedRevision: revision, parentSessionId})
      } finally { retiringSessions.delete(sessionId) }
    },
    async archiveCandidate(input: CandidateArchiveInput & {expectedSessionIds?: string[]}): Promise<{ archivedSessionIds: string[] }> {
      const { repoRoot, sessionIds } = await candidateArchiveTree(input)
      if (input.expectedSessionIds && !isDeepStrictEqual(sessionIds, input.expectedSessionIds)) {
        throw new Error('候选会话或子任务已变化，请重新预览。')
      }
      const refs = await readSessionReferences(repoRoot)
      if (refs.some(ref => !sessionIds.includes(ref.sessionId))) throw new Error('其他会话仍引用此候选目录')
      return { archivedSessionIds: await setCandidateArchive(sessionIds.reverse(), true) }
    },
    async unarchiveCandidate(input: CandidateArchiveInput & { sessionIds?: string[] }): Promise<void> {
      const { sessionIds } = await candidateArchiveTree(input)
      const restore = new Set(input.sessionIds ?? [input.sessionId])
      if ([...restore].some(id => !sessionIds.includes(id))) {
        throw new Error('待恢复会话不属于此候选路线')
      }
      await setCandidateArchive(sessionIds.reverse().filter(id => restore.has(id)), false)
    },
    readEvents: (id: string) => withObservation(id, (observation): ComparisonNativeEvent[] => observation.events),
    readOwnEvents: (id: string) => withObservation(id, (observation): ComparisonNativeEvent[] =>
      observation.events.slice(observation.inheritedEventCount), { projectionMode: 'none' }),
    async readDurableEvents(id: string): Promise<ComparisonNativeEvent[]> {
      const sessions = service('sessions')
      const live = sessions?.get?.(id)
      if (live) await sessions.flush(live)
      const handle = await service('sessionPersistence').open(id, 'read')
      try {
        const {events} = await handle.read()
        return events
      } finally {
        await handle.close()
      }
    },
    async sessionExists(sessionId: string) {
      if (creations.has(sessionId) || service('sessions')?.get?.(sessionId) || service('agents')?.get?.(sessionId)) return true
      const persistence = service('sessionPersistence')
      return Boolean(await persistence.stat(sessionId) || await findExisting(sessionId))
    },
    validateBoundary,
    getAgent,
    async isCandidate(sessionId: string) {
      const observed = await findExisting(sessionId)
      return Boolean(observed && ownedIdentity(observed.header, observed.events[observed.inheritedEventCount + 1]))
    },
    migrateLegacyOwnership,
    reconcileReservedCandidates,
    async readOwnedCandidate(sessionId: string) {
      const durable = storage && await durableSeed(sessionId)
      if (!durable) return
      const record = storage?.readRecord<DshCandidateOwnership>(candidateKey(sessionId))
      const seed = durable.event?.type === OWNERSHIP_RECORD ? durable.following : durable.event
      if (!record?.seedDigest || directorySeedDigest(seed) !== record.seedDigest) return
      return ownedIdentity(durable.header, durable.event)
    },
    createCandidate(input: CandidateInput) {
      if (retiringSessions.has(input.sessionId)) throw new ComparisonError('session-busy', '此窗口正在永久删除，暂时无法打开', 409)
      // A later call rechecks its own intent after any in-flight creation.
      const previous = creations.get(input.sessionId)
      const pending = (previous?.pending.catch(() => undefined) ?? Promise.resolve()).then(() => createCandidate(input))
      const creation = { pending, directories: new Set([...(previous?.directories ?? []), input.cwd]) }
      creations.set(input.sessionId, creation)
      const release = () => { if (creations.get(input.sessionId) === creation) creations.delete(input.sessionId) }
      void pending.then(release, release)
      return pending
    },
    async readSelectedModel(sessionId: string, nativeSource?: boolean): Promise<ComparisonModel | undefined> {
      const { agent, identity } = await getDeliverySession(sessionId, nativeSource)
      if (identity?.chatOnly) assertReady(agent, identity, {allowUnselected: true})
      const current = windowModel(agent, identity)
      if (!isModelSelection(current)) return
      try {
        const requireLiveModel = nativeSource && comparisonAdapterSetting(ctx, 'comparisonRequireLiveModel')
        if (typeof requireLiveModel === 'function') await requireLiveModel(sessionId, current)
        else await requireCatalogModel(current)
        // The saved effort also needs validation against the current provider.
        if (current.reasoningEffort !== undefined) await service('llm').resolveCallConfig(current)
      } catch (error) {
        if (errorCode(error) === 'model-unavailable' || errorCode(error) === 'session/model-unavailable' || dshModelConfigError(error)) return
        throw error
      }
      return copyModelSelection(current)
    },
    async readLayoutModelSelection(sessionId: string): Promise<{ model: ComparisonModel; seq: number; time: number } | undefined> {
      try {
        return await withObservation(sessionId, ({ header, events, inheritedEventCount }) => {
          const identity = ownedIdentity(header, events[inheritedEventCount + 1])
          if (!identity?.layoutManaged) return
          // The seed model restores a remembered preference, so only choices
          // appended after the seed can update that preference.
          const legacySeed = events[inheritedEventCount + 1]?.type === OWNERSHIP_RECORD
          const first = inheritedEventCount + 2 + (legacySeed ? 1 : 0) + (identity.model ? 1 : 0)
          for (let index = events.length - 1; index >= first; index -= 1) {
            const event: ComparisonNativeEvent = events[index]
            if (event.type === 'model/selection' && isModelSelection(event.data)) {
              return { model: copyModelSelection(event.data), seq: event.seq, time: event.time }
            }
          }
        }, { projectionMode: 'none' })
      } catch (error) {
        if (errorCode(error) !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      }
    },
    async readManagedModelSelection(sessionId: string): Promise<{managed: boolean; model?: ComparisonModel}> {
      if (retiringSessions.has(sessionId)) throw new ComparisonError('session-busy', '此窗口正在永久删除，暂时无法打开', 409)
      if (service('workspaceRegistry')?.archivedSessionIds?.includes(sessionId)) {
        throw new ComparisonError('session-archived', '候选会话已归档，请先恢复其工作目录', 409)
      }
      return withObservation(sessionId, ({header, events, inheritedEventCount}) => {
        const identity = ownedIdentity(header, events[inheritedEventCount + 1])
        if (header.id !== sessionId || !identity) throw new ComparisonError('bad-state', '无法验证候选会话归属', 409)
        return identity.taskModelManaged
          ? {managed: true, model: ownedModelSelection(events, inheritedEventCount)}
          : {managed: false}
      }, {projectionMode: 'none'})
    },
    async selectTaskModel(sessionId: string, selection: unknown): Promise<{selected: ComparisonModel}> {
      if (!isModelSelection(selection)) throw unavailableModel()
      const {agent, identity} = await getCandidateAgent(sessionId)
      if (!identity.taskModelManaged) throw new ComparisonError('bad-state', '此窗口未使用任务内模型选择', 409)
      return selectCandidateModel(agent, selection)
    },
    async selectLayoutModel(sessionId: string, selection: unknown): Promise<{ selected: ComparisonModel }> {
      if (!isModelSelection(selection)) throw unavailableModel()
      const { agent } = await getCandidateAgent(sessionId, true)
      return selectCandidateModel(agent, selection)
    },
    deliver,
    prepareAdoptionContext,
    recordAdoptionContext,
    async readAdoptionContext(input: AdoptionContextInput) {
      if (!storage) return 'missing' as const
      const header = (await service('sessionPersistence').stat(input.sessionId))?.header
      if (header?.id !== input.sessionId || !Number.isSafeInteger(header.createdAt)) return 'unknown' as const
      const record = savedAdoptions(header).find(record => record.requestId === input.requestId)
      return !record ? 'missing' as const : record.text === input.text && record.cwd === input.cwd ? 'saved' as const : 'unknown' as const
    },
    async hasAdoptionContext(sessionId: string) {
      if (!storage) return false
      const header = (await service('sessionPersistence').stat(sessionId))?.header
      return header?.id === sessionId && savedAdoptions(header).length > 0
    },
    async readTestCheckoutWitnesses(sessionId: string): Promise<readonly TestCheckoutWitness[]> {
      if (!storage) return []
      const header = (await service('sessionPersistence').stat(sessionId))?.header
      if (header?.id !== sessionId || !Number.isSafeInteger(header.createdAt)) return []
      return storage.readRecord<DshTestWitness[]>(testWitnessKey(sessionId))?.filter(record => record.headerCreatedAt === header.createdAt) ?? []
    },
    async cancelQueued(sessionId: string, requestId: string, nativeSource?: boolean): Promise<boolean> {
      if (deliveries.has(sessionId)) return false
      const { agent } = await getDeliverySession(sessionId, nativeSource)
      const pending = queuedRequest(agent, requestId)
      if (!pending?.occurrenceId) return false
      try {
        await controller().updateQueue({ sessionId, itemId: pending.occurrenceId, action: { kind: 'remove' } })
      } catch (error) {
        if (errorCode(error) === 'session/queue-item-not-found') return false
        throw error
      }
      await service('sessions').flush(agent.session)
      return !queuedRequest(agent, requestId)
    },
  }
}

export type ComparisonNative = ReturnType<typeof createComparisonNative>
