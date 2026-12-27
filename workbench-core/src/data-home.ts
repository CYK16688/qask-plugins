import { AsyncLocalStorage } from 'node:async_hooks'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { containsPath, isEnoent } from './path-utils.js'

/** Files owned by one host instance. A vault belongs to one state directory. */
export interface WorkbenchDataPaths {
  stateDirectory: string
  snapshotVault: string
  sessionDeletionDirectory: string
  managedWorktrees?: string
  legacyPanesDirectory?: string
}

export interface WorkbenchDataScope {
  readonly paths: Readonly<WorkbenchDataPaths>
  run<T>(action: () => T): T
}

// Only a profile composed through the historical layout knows which old,
// unbound backup inbox the host used. Custom scopes never infer one from a parent.
const legacyBackupInboxes = new WeakMap<WorkbenchDataScope, string>()
export function legacyProfileBackupInbox(scope: WorkbenchDataScope): string | undefined {
  return legacyBackupInboxes.get(scope)
}

const activeData = new AsyncLocalStorage<WorkbenchDataScope>()

export function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    // A new state directory may not exist yet. Its lock must still be addressed
    // through the same physical path by every instance of the host.
    return join(canonicalPath(parent), relative(parent, path))
  }
}

function storagePath(path: string): string {
  if (!isAbsolute(path)) throw new TypeError('Workbench data paths must be absolute')
  return canonicalPath(resolve(path))
}

export function createWorkbenchDataScope({
  stateDirectory, snapshotVault, sessionDeletionDirectory, managedWorktrees, legacyPanesDirectory,
}: WorkbenchDataPaths): WorkbenchDataScope {
  const paths = Object.freeze({
    stateDirectory: storagePath(stateDirectory),
    snapshotVault: storagePath(snapshotVault),
    sessionDeletionDirectory: storagePath(sessionDeletionDirectory),
    ...(managedWorktrees === undefined ? {} : { managedWorktrees: storagePath(managedWorktrees) }),
    ...(legacyPanesDirectory === undefined ? {} : { legacyPanesDirectory: storagePath(legacyPanesDirectory) }),
  })
  const stores = [paths.stateDirectory, paths.snapshotVault, paths.sessionDeletionDirectory,
    ...(paths.managedWorktrees ? [paths.managedWorktrees] : [])]
  for (const [index, parent] of stores.entries()) {
    if (stores.some((child, childIndex) => index !== childIndex && containsPath(parent, child))) {
      throw new TypeError('Workbench state, snapshots and deletion jobs require separate directories')
    }
  }
  const scope: WorkbenchDataScope = { paths, run: action => activeData.run(scope, action) }
  return scope
}

function pathIsPresent(path: string): boolean {
  try { lstatSync(path); return true }
  catch (error) { if (isEnoent(error)) return false; throw error }
}

/** Existing profiles keep one state/lock/vault set and all registered checkout paths. */
export function workbenchProfileData(home: string): WorkbenchDataScope {
  const pluginData = resolve(home, 'plugin-data')
  const root = join(pluginData, 'qask')
  const legacy = join(pluginData, 'dsh-multipane')
  const state = {
    stateDirectory: join(root, 'workbench'),
    snapshotVault: join(root, 'snapshot-vault'),
    sessionDeletionDirectory: join(root, 'session-deletions'),
  }
  const previous = {
    stateDirectory: join(legacy, 'comparisons'),
    snapshotVault: join(legacy, 'comparison'),
    sessionDeletionDirectory: join(legacy, 'session-deletions'),
  }
  const hasPrevious = Object.values(previous).some(pathIsPresent) ||
    ['state-backups', 'session-deletion-indices'].some(name => pathIsPresent(join(legacy, name)))
  if (hasPrevious && Object.values(state).some(pathIsPresent)) {
    throw new Error('发现两套工作台存储，请先核对数据目录。')
  }
  const scope = createWorkbenchDataScope({
    ...(hasPrevious ? previous : state),
    managedWorktrees: join(root, 'worktrees'),
    legacyPanesDirectory: legacy,
  })
  legacyBackupInboxes.set(scope, join(dirname(scope.paths.stateDirectory), 'state-backups'))
  return scope
}

export function currentWorkbenchDataScope(): WorkbenchDataScope | undefined {
  return activeData.getStore()
}

export function workbenchDataPaths(): Readonly<WorkbenchDataPaths> {
  const scope = currentWorkbenchDataScope()
  if (!scope) throw new Error('Workbench data paths were not configured by the host')
  return scope.paths
}
