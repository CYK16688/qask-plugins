import { filterSkippedChecks } from './test-evidence.js'
import { syncDirectory, syncDirectoryChain } from './storage-durability.js'
import { validateComparisonDatabase } from './comparison-state-schema.js'
import { assertSyncMutation, type SyncMutation } from './sync-mutation.js'
import { canonicalPath, legacyProfileBackupInbox, type WorkbenchDataScope } from './data-home.js'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { BigIntStats } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { comparisonStorageRoot, isCommittedSnapshotId, readComparisonSnapshot, verifySnapshotForRestore, type ComparisonSnapshot } from './comparison-snapshot.js'
import { collectReleasedSnapshots, snapshotReferences } from './comparison-snapshot-cleanup.js'
import { ComparisonProcessCoordination } from './comparison-store-lock.js'
import { normalizeStoredComparisonSettings } from './comparison-settings.js'
import { ComparisonError, continuationCheckpoint, ownsSession } from './comparison-helpers.js'
import { isNativeMainline } from './comparison-types.js'
import { inspectWorktreeRecords, type ComparisonStateHealth } from './comparison-state-health.js'
import { containsPath, isEnoent, sha256Json } from './path-utils.js'
import type { ComparisonDispatch, ComparisonResult, ComparisonRoute, ComparisonRun, ComparisonSettings, ProjectComparisonWorktree } from './comparison-types.js'
import type { LayoutPresetId } from './layout.js'

export interface ComparisonLayoutModelRevision { time: number; sessionId?: string; seq?: number }

export interface ReleasedGitCheckout {
  repository: string
  path: string
  branch?: string
  commit: string
  repositoryIdentity: string
  durableRepositoryIdentity?: string
  directoryIdentity: string
  durableDirectoryIdentity?: string
  fingerprint: string
  pending?: true
  dismissal?: {runId: string; routeId: string; worktreeId?: string}
  branchDeletion?: NonNullable<ComparisonRoute['releasedWorktree']>['branchDeletion']
}

type LegacyWorktreeRelease = NonNullable<ComparisonRoute['releasedWorktree']>
export type WorktreeRelease = {record: ReleasedGitCheckout} |
  {legacy: LegacyWorktreeRelease; runId: string; routeId: string; sourceCwd: string}

export interface ComparisonStateBackup {
  id: string
  createdAt: string
  size: number
  runs: number
  digest: string
  beforeRestore: boolean
  includesHostRecords?: true
  legacyUnbound?: true
}

export interface ComparisonStateBackups {
  revision: string
  backups: ComparisonStateBackup[]
}

export type ComparisonStateHealthPreview = ComparisonStateHealth & {token: string}

export interface ComparisonDatabase {
  version: 1
  settings: ComparisonSettings
  lastTaskWindowCount?: number
  layoutModelRevisions?: Partial<Record<LayoutPresetId, Array<ComparisonLayoutModelRevision | null>>>
  runs: ComparisonRun[]
  projectWorktrees?: ProjectComparisonWorktree[]
  releasedGitCheckouts?: Record<string, ReleasedGitCheckout>
  releasedSnapshots?: string[]
  continuations: Record<string, { sessionId: string; runId: string; routeId: string }>
}

/** A host may own the durable database while the core still owns the worktree and vault. */
export interface ComparisonStateBackend {
  read(): {revision: string; raw?: string; records?: Record<string, unknown>}
  checkRestore?(state: ComparisonDatabase, records: Record<string, unknown> | undefined): void
  write(raw: string, runs: readonly ComparisonRun[], change:
    {reason: 'update'; previous: readonly ComparisonRun[]} |
    {reason: 'restore'; records?: Record<string, unknown>}): Promise<string>
}

interface ComparisonToolAccess {
  automatic: ComparisonSettings['automatic']
  restrictedSessions: ReadonlySet<string>
  resultSessions: ReadonlySet<string>
}

export function emptyComparisons(): ComparisonDatabase {
  return { version: 1, settings: { automatic: 'explicit', defaultPresetId: '', presets: [], stopOthersOnSelect: false },
    runs: [], continuations: {} }
}

function mergeTestTargets(db: ComparisonDatabase) {
  const targets = new Map<string, Set<string>>()
  for (const run of db.runs) {
    if (run.dismissedAt || run.phase === 'cancelled') continue
    for (const receipt of [...run.merges ?? [], ...run.integrations ?? []]) {
      const cwd = receipt.target?.cwd
      if (!cwd) continue
      const commands = targets.get(cwd) ?? new Set<string>()
      commands.add((run.testCommand ?? '').trim())
      targets.set(cwd, commands)
    }
  }
  return targets
}

function revisionOf(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

const snapshotFields = new Set(['snapshot', 'workspaceSnapshot', 'workspaceBaseline'])
const stateBackupName = /^state-[a-z0-9-]+\.json$/i
const scopedBackupFormat = 'qask-workbench-backup-v2'
const hostBackupFormat = 'qask-workbench-host-backup-v1'
const stateBackupLimit = 8
const stateBackupInterval = 10 * 60_000
const workbenchRootCacheLimit = 64
type WorkbenchSnapshotRoots = Pick<ComparisonSnapshot, 'projectRoot' | 'repoRoot'>

export class ComparisonSnapshotUnavailableError extends Error {
  constructor() { super('工作台共同起点无法读取，原记录已保留。') }
}

function storeSnapshotReference(key: string, value: unknown): unknown {
  if (!snapshotFields.has(key) || !value || typeof value !== 'object' || !('id' in value) || !isCommittedSnapshotId(value.id) ||
      !('files' in value) || !Array.isArray(value.files)) return value
  return {committedSnapshotRef: value.id}
}

function normalizeReadState(value: ComparisonDatabase): ComparisonDatabase {
  // Old receipts inferred a target result from the checkout seen when the UI refreshed.
  for (const run of value.runs) {
    if (run.appliedResult?.verification) {
      run.appliedResult.verification = filterSkippedChecks(run.appliedResult.verification, run.testCommand)
    }
    for (const record of [...run.merges ?? [], ...run.integrations ?? []]) {
      if (record.verification) record.verification = filterSkippedChecks(record.verification, run.testCommand)
      const verification = record.verification
      if (verification && verification.status !== 'pending' && !verification.evidence?.provenance?.checkout) {
        verification.note = verification.status === 'passed' ? '命令成功，目标版本待核验' : '命令失败，目标版本待核验'
        verification.status = 'pending'
        delete verification.verifiedAt
      }
    }
  }
  return value
}

function readBackupPayload(raw: string): {db: ComparisonDatabase; records?: Record<string, unknown>} {
  const parsed = JSON.parse(raw)
  if (parsed?.format !== hostBackupFormat) return {db: normalizeReadState(validateState(parsed))}
  if (typeof parsed.raw !== 'string' || !parsed.records || typeof parsed.records !== 'object' ||
      Array.isArray(parsed.records)) throw new Error('备份中的宿主记录格式无法读取。')
  return {db: normalizeReadState(readComparisonState(parsed.raw)), records: parsed.records}
}

export function readComparisonState(raw: string): ComparisonDatabase {
  return validateState(JSON.parse(raw))
}

function validateState(db: ComparisonDatabase): ComparisonDatabase {
  if (!db || db.version !== 1 || !Array.isArray(db.runs) || !Array.isArray(db.settings?.presets) || !db.continuations) {
    throw new Error('方案对比记录格式无法读取，原文件已保留。')
  }
  db.settings = normalizeStoredComparisonSettings(db.settings)
  validateComparisonDatabase(db)
  for (const run of db.runs) {
    if (Array.isArray(run?.workbenchArchiveRollback) && run.workbenchArchiveRollback.length === 0) {
      delete run.workbenchArchiveRollback
    }
  }
  return db
}

export function storedSnapshotId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return
  if ('id' in value && typeof value.id === 'string') return value.id
  if ('committedSnapshotRef' in value && isCommittedSnapshotId(value.committedSnapshotRef)) return value.committedSnapshotRef
}

export async function readSnapshotReference(value: unknown): Promise<ComparisonSnapshot | undefined> {
  if (!value) return
  if (typeof value !== 'object' || !('committedSnapshotRef' in value)) return value as ComparisonSnapshot
  const id = value.committedSnapshotRef
  const snapshot = isCommittedSnapshotId(id) && await readComparisonSnapshot(id).catch(() => undefined)
  if (!snapshot) throw new ComparisonSnapshotUnavailableError()
  return snapshot
}

function displayResult(result?: ComparisonResult): ComparisonResult | undefined {
  if (!result) return
  const {snapshot, workspaceBaseline, ...display} = result
  return display
}

function displayDispatch(dispatch: ComparisonDispatch): ComparisonDispatch {
  return {...dispatch, result: displayResult(dispatch.result)}
}

function displayAttempt<T extends Pick<ComparisonRoute, 'workspaceSnapshot' | 'result' | 'restoredResult'> &
  {dispatches?: ComparisonDispatch[]}>(attempt: T): T {
  return {...attempt, workspaceSnapshot: attempt.workspaceSnapshot ? {id: storedSnapshotId(attempt.workspaceSnapshot)} : undefined,
    result: displayResult(attempt.result), restoredResult: displayResult(attempt.restoredResult),
    dispatches: attempt.dispatches?.map(displayDispatch)}
}

function displayPreparation(preparation: NonNullable<ComparisonRoute['implementationPreparation']>) {
  const {snapshot, ...display} = preparation
  return {...display, snapshot: undefined}
}

async function hydrateSnapshots(value: unknown, requireAvailable: boolean): Promise<void> {
  const references = new Map<string, Array<{committedSnapshotRef?: string}>>()
  const collect = (current: unknown) => {
    if (!current || typeof current !== 'object') return
    for (const [key, entry] of Object.entries(current)) {
      if (key === 'files' || key === 'checkoutFiles') continue
      const id = snapshotFields.has(key) && entry?.committedSnapshotRef
      if (isCommittedSnapshotId(id) && Object.keys(entry).length === 1) {
        const matches = references.get(id) ?? []
        matches.push(entry)
        references.set(id, matches)
      } else collect(entry)
    }
  }
  collect(value)
  const entries = [...references]
  const loaded = await Promise.all(entries.map(([id]) => readComparisonSnapshot(id).catch(() => undefined)))
  for (let i = 0; i < entries.length; i++) {
    const [, matches] = entries[i]
    const snapshot = loaded[i]
    if (!snapshot) {
      if (requireAvailable) throw new ComparisonSnapshotUnavailableError()
      continue
    }
    for (const match of matches) {
      delete match.committedSnapshotRef
      Object.assign(match, snapshot)
    }
  }
}

function comparisonToolAccess(db: ComparisonDatabase): ComparisonToolAccess {
  const taskIds = new Set<string>()
  const resultSessions = new Set<string>()
  const restrictedSessions = new Set<string>()
  const sessionsToTasks = new Map<string, string>()
  for (const run of db.runs) {
    if (run.entry !== 'standalone') {
      taskIds.add(run.taskId)
      resultSessions.add(run.taskId)
      resultSessions.add(run.sourceSessionId)
    }
    for (const route of run.routes) {
      for (const attempt of [route, ...route.priorAttempts ?? []]) {
        if (!attempt.sessionId) continue
        if (!sessionsToTasks.has(attempt.sessionId)) sessionsToTasks.set(attempt.sessionId, run.taskId)
        if (run.entry !== 'standalone' && attempt.sessionId !== run.sourceSessionId) restrictedSessions.add(attempt.sessionId)
      }
    }
  }
  for (const [sessionId, taskId] of sessionsToTasks) {
    if (taskIds.has(taskId)) resultSessions.add(sessionId)
  }
  for (const { sessionId } of Object.values(db.continuations)) restrictedSessions.delete(sessionId)
  return {automatic: db.settings.automatic, restrictedSessions, resultSessions}
}

/** One private host-owned database. Session identity is independent of changing cwd. */
const writes = new Map<string, Promise<unknown>>()
const snapshotActivity = new Map<string, { active: number; maintenance?: Promise<void> }>()

/** Publish both a synced payload and its directory entry. */
async function publishStateFile(directory: string, name: string, staging: string, raw: string): Promise<void> {
  const temporary = join(directory, staging)
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(raw)
      await file.sync()
    } finally { await file.close() }
    await rename(temporary, join(directory, name))
    await syncDirectoryChain(directory)
  } finally { await rm(temporary, {force: true}) }
}

export class ComparisonStore {
  private testTargets?: {revision: string; targets: ReturnType<typeof mergeTestTargets>}
  private toolAccess?: {revision: string; access: Promise<ComparisonToolAccess>}
  private worktreeReleases?: {revision: string; releases: ReadonlyMap<string, WorktreeRelease>}
  private metadata?: {revision: string; raw?: string; value: ComparisonDatabase}
  private readonly workbenchSnapshotRoots = new Map<string, WorkbenchSnapshotRoots>()
  private readonly processCoordination?: ComparisonProcessCoordination
  private readonly stateBackend?: ComparisonStateBackend
  private readonly stateBackupDirectory: string
  private readonly backupOwner: string
  private readonly legacyBackupDirectory?: string
  private backupPinCache?: {revision: string; ids: Set<string>}
  private lastStateBackupAt = 0
  readonly directory: string
  constructor(readonly data: WorkbenchDataScope, { directory = data.paths.stateDirectory, coordinateProcesses = false, stateBackend }: {
    directory?: string; coordinateProcesses?: boolean; stateBackend?: ComparisonStateBackend
  } = {}) {
    this.directory = canonicalPath(resolve(directory))
    this.backupOwner = sha256Json([this.directory, data.paths.snapshotVault, data.paths.sessionDeletionDirectory,
      data.paths.managedWorktrees ?? null])
    const stores = [this.directory, data.paths.snapshotVault, data.paths.sessionDeletionDirectory, data.paths.managedWorktrees]
    const parent = dirname(this.directory)
    // A custom scope can legitimately use the name state-backups for its live
    // vault or database. Choose a distinct sibling in that layout.
    const candidates = [join(parent, 'state-backups', this.backupOwner), join(parent, '.qask-backup-' + this.backupOwner)]
    const backupDirectory = candidates.find(dir => stores.every(path => !path || (!containsPath(path, dir) && !containsPath(dir, path))))
    if (!backupDirectory) throw new Error('工作台备份目录与其他数据目录重叠。')
    this.stateBackupDirectory = backupDirectory
    if (this.directory === data.paths.stateDirectory) this.legacyBackupDirectory = legacyProfileBackupInbox(data)
    this.stateBackend = stateBackend
    if (coordinateProcesses) this.processCoordination = new ComparisonProcessCoordination(this.directory)
  }

  private snapshotActivity() {
    let activity = snapshotActivity.get(this.directory)
    if (!activity) snapshotActivity.set(this.directory, activity = {active: 0})
    return activity
  }

  /** A capture and the state edit that publishes its reference form one live operation. */
  async withSnapshotActivity<T>(operation: () => Promise<T>): Promise<T> {
    const activity = this.snapshotActivity()
    while (activity.maintenance) await activity.maintenance
    activity.active++
    try {
      return await this.withProcessRead(operation)
    } finally {
      activity.active--
    }
  }

  maintainSnapshots(cleanTemp = false): Promise<void> {
    // Only use the vault that is paired with this host's primary state file.
    if (this.directory !== this.data.paths.stateDirectory) return Promise.resolve()
    const activity = this.snapshotActivity()
    if (activity.maintenance) return activity.maintenance
    if (activity.active) return Promise.resolve()
    const collect = async () => {
      const revision = await this.stateRevision()
      if (!cleanTemp && revision === this.maintenanceRevision) return
      if (cleanTemp) {
        await this.maintenance()
        await this.removeAbandonedCaptureDirectories()
      }
      const current = await this.readCurrent()
      if (!current.releasedSnapshots?.length) { this.maintenanceRevision = revision; return }
      const db = {...current}
      const queue = [...new Set(current.releasedSnapshots)]
      const verify = async () => {
        if (await this.stateRevision() !== revision) throw new Error('Comparison state changed during snapshot maintenance')
      }
      // A killed writer can leave a visible rename or backup expiry before its
      // directory flush. Fence those decisions before destroying their objects.
      if (!this.stateBackend) await syncDirectoryChain(this.directory)
      await syncDirectoryChain(this.stateBackupDirectory).catch(error => { if (!isEnoent(error)) throw error })
      const pins = await this.backupSnapshotPins()
      // Keep a backup-only release queued until its last recovery copy expires.
      const deleted = await collectReleasedSnapshots(queue.filter(id => !pins.has(id)), snapshotReferences(db), verify)
      if (!deleted.size) return
      await verify()
      const remaining = queue.filter(id => !deleted.has(id))
      if (remaining.length) db.releasedSnapshots = remaining
      else delete db.releasedSnapshots
      await this.writeCurrent(db)
    }
    const operation = this.enqueue(async () => {
      if (!cleanTemp && await this.stateRevision() === this.maintenanceRevision) return
      if (this.processCoordination) await this.processCoordination.tryMaintenance(collect)
      else await collect()
    }).catch(() => undefined)
    activity.maintenance = operation
    void operation.then(() => { if (activity.maintenance === operation) delete activity.maintenance })
    return operation
  }

  private maintenanceRevision?: string

  async read(): Promise<ComparisonDatabase> {
    return this.withSnapshotActivity(async () => {
      const db = await this.readMetadata()
      await hydrateSnapshots(db, false)
      return db
    })
  }

  // Never expose cached mutable objects to callers. Clone only the requested result.
  private async savedState(): Promise<ComparisonDatabase> {
    await writes.get(this.directory)?.catch(() => undefined)
    return this.readCurrent()
  }

  async readMetadata(): Promise<ComparisonDatabase> {
    return structuredClone(await this.savedState())
  }

  async readRunIds(): Promise<Set<string>> {
    return new Set((await this.savedState()).runs.map(run => run.id))
  }

  async readContinuation(taskId: string) {
    return continuationCheckpoint(await this.savedState(), taskId)
  }

  async readProjectWorktree(id: string) {
    return structuredClone((await this.savedState()).projectWorktrees?.find(tree => tree.id === id))
  }

  async readLayoutRevisions() {
    return structuredClone((await this.savedState()).layoutModelRevisions)
  }

  async readModelRun(sessionId: string, entry: 'task' | 'standalone') {
    const {runs} = await this.savedState()
    return structuredClone(runs.find(run => run.entry === entry && (entry === 'task'
      ? run.nativeWorkbench && run.routes.some(route => route.sessionId === sessionId && !isNativeMainline(run, route))
      : run.layout && !run.dismissedAt && run.routes.some(route => route.sessionId === sessionId && route.cwd && !route.cleanedAt))))
  }

  async readOriginalRun(source: string | ComparisonRun) {
    const {runs} = await this.savedState()
    let run = typeof source === 'string' ? runs.find(item => item.routes.some(route => ownsSession(route, source))) : source
    const visited = new Set<string>()
    while (run?.parentRunId && !visited.has(run.id)) {
      visited.add(run.id)
      const parentId = run.parentRunId
      const parent = runs.find(item => item.id === parentId)
      if (!parent) break
      run = parent
    }
    return run && {sourceCwd: run.sourceCwd, snapshot: structuredClone(run.snapshot)}
  }

  async readRestoration(parentId: string, resultId: string) {
    return this.withSnapshotActivity(async () => {
      const {runs} = await this.savedState()
      const existing = runs.find(run => run.parentRunId === parentId && run.restoration?.createWorktree &&
        run.restoration.resultId === resultId && !run.dismissedAt && run.phase !== 'cancelled')
      if (!existing) return
      const run = structuredClone(existing)
      await hydrateSnapshots(run, false)
      return run
    })
  }

  async readNotification(sourceSessionId: string, since: string | undefined, summaryOnly: boolean) {
    const read = async () => {
      const {runs} = await this.savedState()
      for (let i = runs.length - 1; i >= 0; i--) {
        const saved = runs[i]
        if (saved.sourceSessionId !== sourceSessionId || saved.trigger !== 'tool') continue
        const {id, phase, createdAt, gitSetupRequired, sourceAtSeq} = saved
        if (saved.archivedAt || id === since) return {run: undefined, cursor: id}
        if (summaryOnly) return {run: {id, sourceSessionId, phase, createdAt, gitSetupRequired, sourceAtSeq}, cursor: id}
        const run = structuredClone(saved)
        await hydrateSnapshots(run, false)
        return {run, cursor: id}
      }
      return {run: undefined, cursor: since ?? ''}
    }
    return summaryOnly ? read() : this.withSnapshotActivity(read)
  }

  async readReleasedCheckout(id: string): Promise<ReleasedGitCheckout | undefined> {
    return structuredClone((await this.savedState()).releasedGitCheckouts?.[id])
  }

  async readToolSettings(sessionId: string) {
    const db = await this.savedState()
    const parent = db.runs.find(run => !run.nativeWorkbench && run.routes.some(route => ownsSession(route, sessionId)))
    if (!parent || db.continuations[parent.taskId]?.sessionId === sessionId) return structuredClone(db.settings)
  }

  async readSettings(): Promise<ComparisonSettings> {
    return structuredClone((await this.savedState()).settings)
  }

  private async findRun(id: string, db?: ComparisonDatabase): Promise<ComparisonRun | undefined> {
    db ??= await this.savedState()
    return db.runs.find(candidate => candidate.id === id)
  }

  async readRunMetadata(id: string, db?: ComparisonDatabase): Promise<ComparisonRun | undefined> {
    return structuredClone(await this.findRun(id, db))
  }

  async readRun(id: string, db?: ComparisonDatabase, requireSnapshots = true): Promise<ComparisonRun | undefined> {
    return this.withSnapshotActivity(async () => {
      const run = await this.readRunMetadata(id, db)
      if (run) await hydrateSnapshots(run, requireSnapshots)
      return run
    })
  }

  private withProcessRead<T>(operation: () => Promise<T>): Promise<T> {
    return this.data.run(() => this.processCoordination ? this.processCoordination.withOperation('activity', operation) : operation())
  }

  async readWorkbenchView(id: string): Promise<ComparisonRun | undefined> {
    return this.withSnapshotActivity(async () => {
      const run = await this.findRun(id)
      if (!run) return
      const snapshot = await this.displaySnapshotRoots(run.snapshot)
      const {mainline} = run
      return structuredClone({
        ...run,
        snapshot,
        routes: run.routes.map(route => ({
          ...displayAttempt(route),
          implementationPreparation: route.implementationPreparation && displayPreparation(route.implementationPreparation),
          implementationPreparationHistory: route.implementationPreparationHistory?.map(displayPreparation),
          priorAttempts: route.priorAttempts?.map(displayAttempt),
        })),
        mainline: mainline && {...mainline, result: displayResult(mainline.result),
          results: mainline.results?.map(result => displayResult(result)!)},
      })
    })
  }

  private async displaySnapshotRoots(value: unknown): Promise<WorkbenchSnapshotRoots | undefined> {
    if (!value) return
    if (typeof value === 'object' && 'committedSnapshotRef' in value && isCommittedSnapshotId(value.committedSnapshotRef)) {
      // Only the workbench header needs these immutable strings. Operational
      // reads still open and validate the complete manifest each time.
      const key = join(comparisonStorageRoot(), value.committedSnapshotRef)
      const cached = this.workbenchSnapshotRoots.get(key)
      if (cached) {
        this.workbenchSnapshotRoots.delete(key)
        this.workbenchSnapshotRoots.set(key, cached)
        return cached
      }
      const snapshot = await readSnapshotReference(value).catch(() => undefined)
      if (!snapshot) return
      const roots = {projectRoot: snapshot.projectRoot, repoRoot: snapshot.repoRoot}
      this.workbenchSnapshotRoots.set(key, roots)
      if (this.workbenchSnapshotRoots.size > workbenchRootCacheLimit) {
        const oldest = this.workbenchSnapshotRoots.keys().next()
        if (!oldest.done) this.workbenchSnapshotRoots.delete(oldest.value)
      }
      return roots
    }
    const {projectRoot, repoRoot} = value as ComparisonSnapshot
    return {projectRoot, repoRoot}
  }

  /** Only a small path/command index crosses into the host's frequent shell dispatches. */
  async readMergeTestTargets(): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    await writes.get(this.directory)?.catch(() => undefined)
    const revision = await this.stateRevision()
    if (this.testTargets?.revision === revision) return this.testTargets.targets
    const targets = mergeTestTargets(await this.readCurrent())
    this.testTargets = {revision, targets}
    return targets
  }

  async readToolAccess(): Promise<ComparisonToolAccess> {
    await writes.get(this.directory)?.catch(() => undefined)
    const revision = await this.stateRevision()
    if (this.toolAccess?.revision === revision) return this.toolAccess.access
    const access = this.readCurrent().then(comparisonToolAccess)
    this.toolAccess = {revision, access}
    try { return await access } catch (error) {
      if (this.toolAccess?.access === access) this.toolAccess = undefined
      throw error
    }
  }

  async readWorktreeReleases(): Promise<ReadonlyMap<string, WorktreeRelease>> {
    await writes.get(this.directory)?.catch(() => undefined)
    const revision = await this.stateRevision()
    if (this.worktreeReleases?.revision === revision) return this.worktreeReleases.releases
    const db = await this.readCurrent()
    const releases = new Map<string, WorktreeRelease>()
    for (const run of db.runs) {
      for (const route of run.routes) {
        if (route.releasedWorktree && !route.purgedAt) releases.set(route.releasedWorktree.path,
          {legacy: route.releasedWorktree, runId: run.id, routeId: route.id, sourceCwd: run.sourceCwd})
      }
    }
    for (const record of Object.values(db.releasedGitCheckouts ?? {})) {
      // An ended comparison keeps its chat history even when its branch is discarded.
      if (record.dismissal || record.branchDeletion?.status !== 'deleted') releases.set(record.path, {record})
    }
    this.worktreeReleases = {revision, releases: structuredClone(releases)}
    return this.worktreeReleases.releases
  }

  private async stateRevision(): Promise<string> {
    if (this.stateBackend) return this.stateBackend.read().revision
    return stat(join(this.directory, 'state.json'), {bigint: true}).then(revisionOf, error => {
      if (error.code === 'ENOENT') return 'missing'
      throw error
    })
  }

  private async readStateText(): Promise<string | undefined> {
    if (this.stateBackend) return this.stateBackend.read().raw
    return (await this.readStateFile())?.toString('utf8')
  }

  private async readStateFile(): Promise<Buffer | undefined> {
    try { return await readFile(join(this.directory, 'state.json')) }
    catch (error) { if (!isEnoent(error)) throw error }
  }

  /** Keep a small rolling copy outside the live state directory for explicit recovery. */
  async backupState(): Promise<void> {
    await this.withWrite(() => this.backupCurrent())
  }

  private async backupCurrent(): Promise<void> {
    const raw = await this.currentBackupContents()
    if (raw === undefined) return
    try { readBackupPayload(raw.toString()) } catch { return }
    await this.saveStateBackup(raw)
    await this.pruneStateBackups()
  }

  private async currentBackupContents(): Promise<string | Buffer | undefined> {
    if (!this.stateBackend) return this.readStateFile()
    const {raw, records} = this.stateBackend.read()
    if (raw === undefined || records === undefined) return raw
    return JSON.stringify({format: hostBackupFormat, raw, records}) + '\n'
  }

  private async saveStateBackup(raw: string | Buffer, beforeRestore = false): Promise<string> {
    if (canonicalPath(this.stateBackupDirectory) !== this.stateBackupDirectory) throw new Error('备份目录已变化。')
    await mkdir(this.stateBackupDirectory, { recursive: true, mode: 0o700 })
    if (await realpath(this.stateBackupDirectory) !== this.stateBackupDirectory) throw new Error('备份目录已变化。')
    const suffix = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`
    const name = `state-${beforeRestore ? 'before-restore-' : ''}${suffix}.json`
    const payload = typeof raw === 'string' ? {raw} : {base64: raw.toString('base64')}
    await publishStateFile(this.stateBackupDirectory, name, `.backup-${suffix}.tmp`,
      JSON.stringify({format: scopedBackupFormat, owner: this.backupOwner, ...payload}) + '\n')
    this.lastStateBackupAt = Date.now()
    return name
  }

  private decodeBackup(raw: string, legacy: boolean) {
    const parsed = JSON.parse(raw)
    if (legacy) {
      if (parsed?.format === scopedBackupFormat) throw new Error('备份目录与文件归属不符。')
      return readBackupPayload(raw)
    }
    if (parsed?.format !== scopedBackupFormat || parsed.owner !== this.backupOwner) throw new Error('备份属于其他工作台。')
    if (typeof parsed.raw === 'string') return readBackupPayload(parsed.raw)
    if (typeof parsed.base64 === 'string') return readBackupPayload(Buffer.from(parsed.base64, 'base64').toString())
    throw new Error('备份格式无法读取。')
  }

  private async backupFiles(directory = this.stateBackupDirectory, legacy = false) {
    if (canonicalPath(directory) !== directory) throw new Error('备份目录已变化。')
    const names = await readdir(directory).catch(error => {
      if (isEnoent(error)) return []
      throw error
    })
    const entries = await Promise.all(names.filter(name => stateBackupName.test(name)).map(async name => {
      const path = join(directory, name)
      const info = await lstat(path, {bigint: true}).catch(error => { if (!isEnoent(error)) throw error })
      return info?.isFile() ? [{name, path, legacy, revision: revisionOf(info), time: info.mtimeNs, size: Number(info.size)}] : []
    }))
    return entries.flat().sort((left, right) => left.time === right.time ? right.name.localeCompare(left.name) :
      left.time > right.time ? -1 : 1)
  }

  private async allBackupFiles() {
    const scoped = await this.backupFiles()
    if (!this.legacyBackupDirectory) return scoped
    // Unbound files are read only in the original profile's historical inbox.
    // Do not rotate/delete them on behalf of a modern store.
    const names = new Set(scoped.map(file => file.name))
    const historical = await this.backupFiles(this.legacyBackupDirectory, true)
    return [...scoped, ...historical.filter(file => !names.has(file.name))]
  }

  private async backupSnapshotPins() {
    const files = await this.allBackupFiles()
    const revision = sha256Json(files.map(file => [file.path, file.revision]))
    if (this.backupPinCache?.revision === revision) return this.backupPinCache.ids
    const ids = new Set<string>()
    for (const file of files) {
      // A transient read error must stop collection. Only structurally invalid
      // or foreign bytes are known not to be restorable by this reader.
      const raw = await readFile(file.path, 'utf8')
      let archived
      try { archived = this.decodeBackup(raw, file.legacy) } catch { continue }
      for (const id of snapshotReferences(archived.db)) ids.add(id)
    }
    this.backupPinCache = {revision, ids}
    return ids
  }

  private async verifyBackup(db: ComparisonDatabase, checked = new Map<string, Promise<ComparisonSnapshot>>()) {
    const embedded: ComparisonSnapshot[] = []
    for (const id of snapshotReferences(db, snapshot => embedded.push(snapshot))) {
      let pending = checked.get(id)
      if (!pending) checked.set(id, pending = verifySnapshotForRestore(id))
      await pending
    }
    for (const copy of embedded) {
      const stored = await checked.get(copy.id)!
      if (stored.repoRoot !== copy.repoRoot || stored.cwdRelative !== copy.cwdRelative ||
          stored.commit !== copy.commit || stored.baseCommit !== copy.baseCommit || stored.tree !== copy.tree ||
          stored.checkoutTree !== copy.checkoutTree || stored.contentFingerprint !== copy.contentFingerprint ||
          stored.repositoryIdentity !== copy.repositoryIdentity) throw new Error('快照与备份内容不符。')
    }
  }

  async stateBackups(): Promise<ComparisonStateBackups> {
    return this.withSnapshotActivity(() => this.listBackups())
  }

  private async listBackups(): Promise<ComparisonStateBackups> {
    await writes.get(this.directory)?.catch(() => undefined)
    const revision = await this.stateRevision()
    const checked = new Map<string, Promise<ComparisonSnapshot>>()
    const backups: ComparisonStateBackup[] = []
    for (const {name, path, time, size, legacy} of await this.allBackupFiles()) {
      try {
        const raw = await readFile(path, 'utf8')
        const {db, records} = this.decodeBackup(raw, legacy)
        await this.verifyBackup(db, checked)
        backups.push({id: name, createdAt: new Date(Number(time / 1_000_000n)).toISOString(), size, runs: db.runs.length,
          digest: sha256Json(raw), beforeRestore: name.startsWith('state-before-restore-'),
          ...(legacy && {legacyUnbound: true}), ...(records !== undefined && {includesHostRecords: true})})

      } catch { /* A corrupt state can be preserved for manual recovery without offering it for normal restore. */ }
    }
    return {revision, backups}
  }

  async restoreStateBackup(id: string, expectedRevision: string, digest: string, confirmLegacyScope = false): Promise<{runs: number; previousBackupId?: string}> {
    if (!stateBackupName.test(id)) throw new ComparisonError('bad-request', '无法识别这个状态备份。')
    return this.withExclusiveStateChange(async () => {
      if (await this.stateRevision() !== expectedRevision) {
        throw new ComparisonError('stale-preview', '工作台状态已变化，请重新核对备份。', 409)
      }
      let raw: string
      let legacy: boolean
      try {
        const file = (await this.allBackupFiles()).find(file => file.name === id)
        if (!file) throw new Error('Not a backup file')
        raw = await readFile(file.path, 'utf8')
        legacy = file.legacy
      } catch { throw new ComparisonError('stale-preview', '找不到这个状态备份，请重新核对。', 409) }
      if (sha256Json(raw) !== digest) {
        throw new ComparisonError('stale-preview', '所选备份已变化，请重新核对。', 409)
      }
      if (legacy && confirmLegacyScope !== true) {
        throw new ComparisonError('unbound-backup', '旧版备份没有记录所属工作台，请先确认它来自当前配置。', 409)
      }
      let decoded: ReturnType<typeof readBackupPayload>
      try {
        decoded = this.decodeBackup(raw, legacy)
        await this.verifyBackup(decoded.db)
      } catch {
        throw new ComparisonError('incomplete-backup', '备份的工作台记录或快照不完整，当前状态已保留。', 409)
      }
      const {db, records} = decoded
      this.stateBackend?.checkRestore?.(db, records)
      // Keep even malformed file-backed state byte-for-byte for offline recovery.
      const current = await this.currentBackupContents()
      let previousBackupId: string | undefined
      if (current !== undefined) {
        try { previousBackupId = await this.saveStateBackup(current, true) }
        catch { throw new ComparisonError('unavailable', '无法保存恢复前的状态，当前工作台状态已保留。', 503) }
      }
      // Restoring is another release of the overwritten live state. Preserve
      // its queue even if the restored database predates the original release.
      if (current !== undefined) {
        let prior: ComparisonDatabase | undefined
        try { prior = readBackupPayload(current.toString()).db } catch { /* checkpoint preserves damaged bytes */ }
        if (prior) {
          const live = snapshotReferences(db)
          const released = [...new Set([...db.releasedSnapshots ?? [], ...prior.releasedSnapshots ?? [],
            ...snapshotReferences(prior)])].filter(id => !live.has(id))
          if (released.length) db.releasedSnapshots = released
          else delete db.releasedSnapshots
        }
      }
      await this.writeCurrent(db, 'restore', records)
      if (previousBackupId) await this.pruneStateBackups(previousBackupId).catch(() => undefined)
      this.workbenchSnapshotRoots.clear()
      return {runs: db.runs.length, ...(previousBackupId && {previousBackupId})}
    })
  }

  private async inspectStateHealth(db: ComparisonDatabase, revision: string): Promise<ComparisonStateHealthPreview> {
    const health = await inspectWorktreeRecords(db)
    return {...health, token: sha256Json([revision, health])}
  }

  async stateHealth(): Promise<ComparisonStateHealthPreview> {
    await writes.get(this.directory)?.catch(() => undefined)
    const revision = await this.stateRevision()
    const health = await this.inspectStateHealth(await this.readCurrent(), revision)
    if (await this.stateRevision() !== revision) throw new ComparisonError('stale-preview', '工作台状态已变化，请重新核对记录。', 409)
    return health
  }

  async forgetOrphans(token: string): Promise<{projectWorktrees: number; releasedCheckouts: number}> {
    return this.withExclusiveStateChange(async () => {
      const revision = await this.stateRevision()
      const db = structuredClone(await this.readCurrent())
      const health = await this.inspectStateHealth(db, revision)
      if (token !== health.token) throw new ComparisonError('stale-preview', '目录或 Git 记录已变化，请重新核对。', 409)
      const projectIds = new Set(health.orphanProjectWorktrees.map(item => item.id))
      const releaseIds = new Set(health.orphanReleasedCheckouts.map(item => item.id))
      if (!projectIds.size && !releaseIds.size) return {projectWorktrees: 0, releasedCheckouts: 0}
      if (db.projectWorktrees) db.projectWorktrees = db.projectWorktrees.filter(item => !projectIds.has(item.id))
      if (db.releasedGitCheckouts) for (const id of releaseIds) delete db.releasedGitCheckouts[id]
      await this.writeCurrent(db)
      return {projectWorktrees: projectIds.size, releasedCheckouts: releaseIds.size}
    })
  }

  private async pruneStateBackups(keep?: string): Promise<void> {
    const files = await this.backupFiles()
    if (files.length <= stateBackupLimit) return
    // A copied profile can contain foreign or damaged envelopes. Only rotate
    // backups whose owner can be established, including raw pre-restore bytes.
    const entries = []
    for (const file of files) {
      const raw = await readFile(file.path, 'utf8')
      let envelope
      try { envelope = JSON.parse(raw) } catch { continue }
      if (envelope?.format === scopedBackupFormat && envelope.owner === this.backupOwner) entries.push(file)
    }
    const preserved = entries.find(entry => entry.name === keep)
    const limit = stateBackupLimit - (preserved ? 1 : 0)
    const expired = entries.filter(entry => entry !== preserved).slice(limit)
    for (const entry of expired) await rm(entry.path, {force: true})
    if (expired.length) await syncDirectory(this.stateBackupDirectory)
  }

  private async readCurrent(): Promise<ComparisonDatabase> {
    if (this.stateBackend) {
      const {revision, raw} = this.stateBackend.read()
      if (raw === undefined) throw new ComparisonError('state-recovery-required', '请先恢复工作台存储。', 503)
      // Ownership-only writes change the host revision but leave workflow JSON intact.
      if (this.metadata?.revision !== revision) {
        const value = this.metadata?.raw === raw ? this.metadata.value : normalizeReadState(readComparisonState(raw))
        this.metadata = {revision, raw, value}
      }
      return this.metadata.value
    }
    const revision = await this.stateRevision()
    if (this.metadata?.revision === revision) return this.metadata.value
    const raw = await this.readStateText()
    const value = raw === undefined ? emptyComparisons() : normalizeReadState(readComparisonState(raw))
    if (revision === await this.stateRevision()) this.metadata = {revision, value}
    return value
  }

  /** Remove abandoned write files. Saved workbenches are user history. */
  async maintenance(options: { staleTempMs?: number } = {}): Promise<{ removedTemp: number }> {
    const staleTempMs = options.staleTempMs ?? 10 * 60_000
    let removedTemp = 0
    const now = Date.now()
    const locations = [{directory: this.directory, staging: /^\.state-.*\.tmp$/},
      {directory: this.stateBackupDirectory, staging: /^\.backup-[0-9TZ-]+-[a-f0-9-]{36}\.tmp$/}]
    if (this.directory === this.data.paths.stateDirectory) {
      locations.push({directory: join(this.data.paths.snapshotVault, 'snapshots'),
        staging: /^\.snapshot-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/})
    }
    for (const {directory, staging} of locations) {
      try {
        if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) continue
        for (const name of await readdir(directory)) {
          if (!staging.test(name)) continue
          const path = join(directory, name)
          const info = await lstat(path).catch(() => undefined)
          if (info?.isFile() && now - info.mtimeMs > staleTempMs) { await rm(path, { force: true }); removedTemp++ }
        }
      } catch { /* directory may not exist yet */ }
    }
    return { removedTemp }
  }

  /** Clean scratch directories left by a stopped snapshot process. Their names encode no user path. */
  private async removeAbandonedCaptureDirectories(): Promise<void> {
    const root = comparisonStorageRoot()
    try {
      if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) return
      const cutoff = Date.now() - 24 * 60 * 60_000
      for (const name of await readdir(root)) {
        if (!/^(?:capture|vault)-[a-zA-Z0-9]{6}$/.test(name)) continue
        const path = join(root, name)
        const info = await lstat(path)
        if (info.isDirectory() && info.mtimeMs < cutoff) await rm(path, { recursive: true, force: true })
      }
    } catch { /* An absent or unavailable vault has no known scratch files to remove. */ }
  }

  /** A run scope requires its snapshots. Metadata-only edits leave snapshot references opaque. */
  update<T>(change: SyncMutation<ComparisonDatabase, T>, releaseSnapshots = false, snapshotScope?: string | false): Promise<T> {
    const write = async () => {
      const db = structuredClone(await this.readCurrent())
      if (snapshotScope !== false) {
        await hydrateSnapshots(snapshotScope === undefined ? db : db.runs.find(run => run.id === snapshotScope), snapshotScope !== undefined)
      }
      const before = releaseSnapshots ? snapshotReferences(db) : undefined
      const result = change(db)
      assertSyncMutation(result)
      if (before?.size) {
        const after = snapshotReferences(db)
        const released = [...before].filter(id => !after.has(id))
        if (released.length) db.releasedSnapshots = [...new Set([...db.releasedSnapshots ?? [], ...released])]
      }
      await this.writeCurrent(db)
      return result
    }
    return this.withWrite(write)
  }

  private withWrite<T>(write: () => Promise<T>): Promise<T> {
    return this.enqueue(() => this.processCoordination ? this.processCoordination.withOperation('write', write) : write())
  }

  private withExclusiveStateChange<T>(change: () => Promise<T>): Promise<T> {
    const busy = () => new ComparisonError('busy', '工作台正在处理其他操作，请稍后重新核对。', 409)
    // Do not wait on an activity lease while in the write queue. The holder may
    // need a queued write to finish publishing a worktree or snapshot.
    return this.enqueue(async () => {
      if (this.snapshotActivity().active) throw busy()
      if (!this.processCoordination) return change()
      const result = await this.processCoordination.tryMaintenance(change)
      if (!result) throw busy()
      return result.value
    })
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const operation = (writes.get(this.directory) ?? Promise.resolve()).catch(() => undefined).then(() => this.data.run(fn))
    writes.set(this.directory, operation)
    void operation.finally(() => { if (writes.get(this.directory) === operation) writes.delete(this.directory) }).catch(() => undefined)
    return operation
  }

  private async writeCurrent(db: ComparisonDatabase, reason: 'update' | 'restore' = 'update', records?: Record<string, unknown>): Promise<void> {
    const serialized = JSON.stringify(db, storeSnapshotReference) + '\n'
    // An identical host payload has already been validated. Keep scheduled backups
    // and explicit restores, including restores that change only ownership records.
    const unchanged = reason === 'update' && this.stateBackend?.read().raw === serialized
    const value = unchanged ? undefined : normalizeReadState(readComparisonState(serialized))
    if (reason === 'update' && (this.lastStateBackupAt === 0 || Date.now() - this.lastStateBackupAt > stateBackupInterval)) {
      // Scheduled rolling copies remain best-effort; a restore's rollback copy is mandatory.
      await this.backupCurrent().catch(() => undefined)
    }
    if (!value) return
    if (this.stateBackend) {
      const change = reason === 'restore' ? {reason, records} : {reason, previous: (await this.readCurrent()).runs}
      const revision = await this.stateBackend.write(serialized, value.runs, change)
      this.metadata = {revision, raw: serialized, value}
      return
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await publishStateFile(this.directory, 'state.json', `.state-${randomUUID()}.tmp`, serialized)
    const revision = await this.stateRevision()
    this.metadata = {revision, value}
  }
}
