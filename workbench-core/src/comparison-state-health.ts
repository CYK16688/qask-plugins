import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { ComparisonDatabase } from './comparison-store.js'
import { registeredCheckouts } from './git-worktree-removal.js'
import { containsPath, isEnoent } from './path-utils.js'
import { runGitText } from './safe-git.js'
import { matchesReleasedWorktreeRepository, readWorktreeRepositoryEvidence } from './worktree-identity.js'
import { listLocalBranches } from './worktree.js'

interface WorktreeRecord {
  id: string
  path: string
  branch?: string
}

export interface ComparisonStateHealth {
  orphanProjectWorktrees: Array<WorktreeRecord & {title?: string}>
  orphanReleasedCheckouts: WorktreeRecord[]
}

/** Only absence under a reachable, canonical parent is evidence of a missing checkout. */
async function confirmedMissing(path: string): Promise<boolean> {
  if (!isAbsolute(path) || resolve(path) !== path || path === dirname(path)) return false
  try { await lstat(path); return false }
  catch (error) { if (!isEnoent(error)) return false }
  const parent = dirname(path)
  try { return (await lstat(parent)).isDirectory() && await realpath(parent) === parent }
  catch { return false }
}

export async function inspectWorktreeRecords(db: ComparisonDatabase): Promise<ComparisonStateHealth> {
  const repositories = new Map<string, ReturnType<typeof readRepository>>()
  async function readRepository(path: string) {
    if (!isAbsolute(path)) return
    try {
      const [identity, checkouts, branches] = await Promise.all([
        readWorktreeRepositoryEvidence(path), registeredCheckouts(path), listLocalBranches(path),
      ])
      return {identity, checkouts, branches: new Set(branches)}
    } catch { /* An inaccessible or unverifiable repository is not evidence of a stale record. */ }
  }
  function repository(path: string) {
    const pending = repositories.get(path) ?? readRepository(path)
    repositories.set(path, pending)
    return pending
  }
  function references(path: string) {
    return db.runs.some(run => (run.routes ?? []).some(route =>
      [route.cwd, route.repoRoot, route.allocatedWorktree?.path, route.releasedWorktree?.path,
        ...((route.priorAttempts ?? []).map(attempt => attempt.cwd))]
        .some(directory => directory && containsPath(path, directory))) ||
      run.retainedWorktrees?.some(tree => !tree.purgedAt && tree.path === path))
  }
  const orphanProjectWorktrees: ComparisonStateHealth['orphanProjectWorktrees'] = []
  for (const tree of db.projectWorktrees ?? []) {
    if (tree.purgedAt || tree.releasedWorktree || tree.directoryReleased || tree.snapshotId || tree.recyclePending ||
        tree.purgeIntent || tree.directDeleteIntent || tree.cleanupArchivedSessionIds?.length ||
        references(tree.path) || !await confirmedMissing(tree.path) ||
        (tree.quarantinePath && !await confirmedMissing(tree.quarantinePath))) continue
    const repo = await repository(tree.projectCwd)
    const branch = tree.allocation?.branch
    const allocation = tree.allocation?.linked
    if (!repo || (allocation && !matchesReleasedWorktreeRepository(repo.identity, allocation)) ||
        repo.checkouts.some(entry => entry.path === tree.path || entry.path === tree.quarantinePath) ||
        (branch && repo.branches.has(branch)) || !await confirmedMissing(tree.path) ||
        (tree.quarantinePath && !await confirmedMissing(tree.quarantinePath))) continue
    orphanProjectWorktrees.push({id: tree.id, path: tree.path, title: tree.title, branch})
  }

  const orphanReleasedCheckouts: ComparisonStateHealth['orphanReleasedCheckouts'] = []
  for (const [id, record] of Object.entries(db.releasedGitCheckouts ?? {})) {
    // Dismissal receipts govern whether the original session may rebuild its checkout.
    if (record.dismissal || record.pending || record.branchDeletion || references(record.path) ||
        db.projectWorktrees?.some(tree => !tree.purgedAt && tree.path === record.path) ||
        !await confirmedMissing(record.path)) continue
    const repo = await repository(record.repository)
    if (!repo || !matchesReleasedWorktreeRepository(repo.identity, record) ||
        repo.checkouts.some(entry => entry.path === record.path) ||
        (record.branch && repo.branches.has(record.branch))) continue
    if (!record.branch) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.commit)) continue
      const object = await runGitText(record.repository, ['cat-file', '--batch-check'], {
        input: record.commit + '\n', timeout: 5_000,
      }).catch(() => undefined)
      if (object !== record.commit + ' missing') continue
    }
    if (!await confirmedMissing(record.path)) continue
    orphanReleasedCheckouts.push({id, path: record.path, branch: record.branch})
  }
  return {orphanProjectWorktrees, orphanReleasedCheckouts}
}
