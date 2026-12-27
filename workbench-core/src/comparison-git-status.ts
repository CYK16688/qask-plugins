import { constants } from 'node:fs'
import { open, realpath, lstat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { ComparisonRoute, ComparisonRun } from './comparison-types.js'
import { liveCheckoutOptions, withoutCheckoutFilters } from './git-checkout.js'
import { runGitText, streamGitOutput } from './safe-git.js'
import { gitWorktreeRoot } from './worktree.js'

interface ChangedFile { path: string; staged: boolean; unstaged: boolean; untracked: boolean; conflict: boolean }
const GIT_STATUS_TIMEOUT_MS = 4_000
interface AvailableGitStatus {
  unavailable?: false
  branch?: string
  commit?: string
  ahead?: number
  behind?: number
  changed: number
  conflicts: number
  files: ChangedFile[]
  overflowOverlaps?: string[]
  includedInTarget?: boolean
  shared?: boolean
}
export type ComparisonGitStatus = AvailableGitStatus | {unavailable: true}

export interface ScopedComparisonGitStatus {
  source: Pick<ComparisonRoute, 'id' | 'sessionId' | 'attempt' | 'cwd' | 'repoRoot' | 'branch'>
  target?: ComparisonRun['mergeTarget']
  sessionIds: string[]
  sessions: Record<string, ComparisonGitStatus>
}

// Enumerate names before reading content. A client selection must still be an
// unignored, untracked regular file in this checkout when the draft is built.
async function reviewNewFiles(root: string, selected: unknown) {
  const untracked: string[] = []
  let overflow = false
  let pending = ''
  const decoder = new StringDecoder('utf8')
  await streamGitOutput(root, ['ls-files', '--others', '--exclude-standard', '-z'], chunk => {
    const parts = (pending + decoder.write(chunk)).split('\0')
    pending = parts.pop()!
    for (const name of parts) {
      if (untracked.length < 200) untracked.push(name)
      else overflow = true
    }
  }, {...liveCheckoutOptions, timeout: GIT_STATUS_TIMEOUT_MS})
  if (!Array.isArray(selected) || selected.length > 20 || selected.some(path => typeof path !== 'string' || !untracked.includes(path))) {
    throw new Error('新文件清单已变化或超过 20 项，请重新选择。')
  }
  const additions: string[] = []
  let remaining = 18000
  for (const name of new Set<string>(selected)) {
    const path = join(root, name)
    const stat = await lstat(path)
    if (relative(root, path).split('\\').join('/') !== name || await realpath(path) !== path ||
        !stat.isFile() || stat.size > 256 * 1024) throw new Error(`请选择 256 KB 以内的普通文本文件。${name}`)
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    try {
      const opened = await file.stat()
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || !opened.isFile() || await realpath(path) !== path) {
        throw new Error('文件已变化，请重新选择。')
      }
      const buffer = Buffer.alloc(stat.size)
      const {bytesRead} = await file.read(buffer, 0, buffer.length, 0)
      const content = buffer.toString('utf8')
      if (bytesRead !== stat.size || content.includes('\0') || content.includes('\uFFFD')) {
        throw new Error(`无法作为文本读取，请取消勾选。${name}`)
      }
      const budget = Math.floor(remaining / (selected.length - additions.length))
      const clipped = content.length > budget
      const excerpt = content.slice(0, budget).replace(/[\uD800-\uDBFF]$/, '')
      remaining -= excerpt.length
      additions.push(`+++ ${JSON.stringify(name)}\n${excerpt}${clipped ? '\n…（已截断）' : ''}`)
    } finally { await file.close() }
  }
  return {untracked, overflow, additions}
}

export async function readReviewChanges(cwd: string, selected: unknown = []) {
  const root = await gitWorktreeRoot(cwd).catch(() => undefined)
  if (!root) return {patch: '', truncated: false}
  const readHead = async () => runGitText(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(error => {
    if (error.code !== 1) throw error
    return undefined
  })
  const head = await readHead()
  const files = await reviewNewFiles(root, selected)
  // Git knows the empty tree in both SHA-1 and SHA-256 repositories. Do not
  // write an object or touch the index just to review an unborn branch.
  const base = head ?? await runGitText(root, ['hash-object', '-t', 'tree', '--stdin'], {input: ''})
  const filters = await withoutCheckoutFilters(root)
  const decoder = new StringDecoder('utf8')
  let patch = ''
  const limit = 18_000
  await streamGitOutput(root, [...filters, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', base, '--'], chunk => {
    if (patch.length <= limit) patch += decoder.write(chunk).slice(0, limit + 1 - patch.length)
  }, {...liveCheckoutOptions, timeout: 10_000})
  if (head !== await readHead()) throw new Error('目标代码已变化，请重新核对。')
  return {...files, head, patch: patch.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''), truncated: patch.length > limit}
}

export async function readGitStatus(cwd: string, paths?: Set<string>): Promise<ComparisonGitStatus> {
  const status: AvailableGitStatus = { changed: 0, conflicts: 0, files: [] }
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let seenHead = false
  let renameSource = false
  const add = (record: string) => {
    if (renameSource) { renameSource = false; return }
    if (record.startsWith('# branch.head ')) {
      seenHead = true
      const branch = record.slice('# branch.head '.length)
      if (branch !== '(detached)') status.branch = branch
    } else if (record.startsWith('# branch.oid ')) {
      const oid = record.slice('# branch.oid '.length)
      if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) status.commit = oid
    } else if (record.startsWith('# branch.ab ')) {
      const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record)
      if (counts) { status.ahead = Number(counts[1]); status.behind = Number(counts[2]) }
    } else if (/^[12u?] /.test(record)) {
      const kind = record[0]
      const conflict = kind === 'u'
      status.changed++
      if (conflict) status.conflicts++
      if (paths || status.files.length < 60) {
        const pathOffset = kind === '?' ? 1 : kind === '1' ? 8 : kind === '2' ? 9 : 10
        const path = record.split(' ').slice(pathOffset).join(' ')
        paths?.add(path)
        if (status.files.length < 60) status.files.push({path, conflict, untracked: kind === '?',
          staged: !conflict && kind !== '?' && record[2] !== '.', unstaged: !conflict && kind !== '?' && record[3] !== '.'})
      }
      renameSource = kind === '2' // The next NUL record is the previous name of the same file.
    }
  }
  try {
    const filters = await withoutCheckoutFilters(cwd)
    await streamGitOutput(cwd, [...filters, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], chunk => {
      const records = (pending + decoder.write(chunk)).split('\0')
      pending = records.pop()!
      if (pending.length > 64 * 1024) throw new Error('Unterminated Git status record')
      for (const record of records) add(record)
    }, {...liveCheckoutOptions, timeout: GIT_STATUS_TIMEOUT_MS})
    if (!seenHead || pending || decoder.end() || renameSource) return {unavailable: true}
  } catch { return {unavailable: true} }
  return status
}

export async function comparisonGitStatus(run: ComparisonRun, sharedCheckouts?: ReadonlySet<string>,
  source?: ComparisonRoute, activeOnly = false, includeTarget = true):
  Promise<Record<string, ComparisonGitStatus> | ScopedComparisonGitStatus> {
  const target = run.mergeTarget
  const sourceDirectory = source?.repoRoot ?? source?.cwd
  const targets = run.routes.flatMap(route => {
    if (route.cleanedAt || route.releasedWorktree || !route.cwd || (activeOnly && route.detachedAt)) return []
    const directory = route.repoRoot ?? route.cwd
    return !source || directory === sourceDirectory || directory === target?.cwd ? [{sessionId: route.sessionId, directory}] : []
  })
  const mainline = run.mainline
  if (mainline?.cwd && mainline.phase !== 'unavailable' && (!source || mainline.cwd === sourceDirectory ||
      mainline.cwd === target?.cwd || (run.entry === 'task' && mainline.cwd === run.sourceCwd))) {
    targets.push({sessionId: mainline.sessionId, directory: mainline.cwd})
  }
  const detachedPaths = activeOnly ? [...new Set(run.routes.flatMap(route => {
    const path = route.repoRoot ?? route.cwd
    return route.detachedAt && !route.cleanedAt && !route.releasedWorktree && path ? [path] : []
  }))] : []
  const roots = new Map([...new Set([...targets.map(target => target.directory), ...detachedPaths])].map(directory =>
    [directory, gitWorktreeRoot(directory, {timeout: GIT_STATUS_TIMEOUT_MS}).catch(() => undefined)]))
  const byDirectory = new Map<string, string[]>()
  const resolvedDirectories = new Map<string, string>()
  const missing: Record<string, ComparisonGitStatus> = {}
  // For the window chooser, identify aliases that share its checkout without scanning the target's files.
  const scopedSessions = new Set<string>()
  const windowOnly = sourceDirectory !== undefined && !includeTarget
  const windowRoot = windowOnly ? await roots.get(sourceDirectory) : undefined
  for (const { sessionId, directory } of targets) {
    const root = await roots.get(directory)
    if (windowOnly && directory !== sourceDirectory && (!windowRoot || root !== windowRoot)) continue
    if (source) scopedSessions.add(sessionId)
    if (!root) {
      // Read failures in a known Git workbench are distinct from a non-Git directory.
      if (target || source) missing[sessionId] = {unavailable: true}
      continue
    }
    resolvedDirectories.set(directory, root)
    const sessions = byDirectory.get(root)
    if (sessions) sessions.push(sessionId)
    else byDirectory.set(root, [sessionId])
  }
  for (const path of detachedPaths) {
    const root = await roots.get(path)
    if (root) resolvedDirectories.set(path, root)
  }
  // Keep long inventories on the host. Only send additional paths that overlap.
  const seen = new Set<string>()
  const sharedPaths = new Set<string>()
  const entries = await Promise.all([...byDirectory].map(async ([directory, sessionIds]) => {
    const paths = new Set<string>()
    const status = await readGitStatus(directory, byDirectory.size > 1 ? paths : undefined)
    if (!status.unavailable) for (const path of paths) {
      if (seen.has(path)) sharedPaths.add(path)
      else seen.add(path)
    }
    return {directory, sessionIds, status, paths}
  }))
  for (const {status, paths} of entries) {
    if (status.unavailable || paths.size <= status.files.length) continue
    for (const {path} of status.files) paths.delete(path)
    const extra = [...paths].filter(path => sharedPaths.has(path))
    if (extra.length) status.overflowOverlaps = extra
  }
  // Use the branch actually checked out, including changes made outside the plugin.
  const branches = [...new Set(entries.flatMap(({status}) => !status.unavailable && status.branch ? ['refs/heads/' + status.branch] : []))]
  const included = target?.branch && branches.length
    ? await runGitText(target.cwd, ['for-each-ref', '--merged=refs/heads/' + target.branch,
      '--format=%(refname) %(objectname)', '--', ...branches], {timeout: GIT_STATUS_TIMEOUT_MS})
      .then(output => new Map(output.split('\n').map(line => {
        const [ref, oid] = line.split(' ')
        return [ref, oid] as const
      }))).catch(() => undefined)
    : undefined
  const sessions = {...missing, ...Object.fromEntries(entries.flatMap<readonly [string, ComparisonGitStatus]>(({directory, sessionIds, status: value}) => {
    if (value.unavailable) return sessionIds.map(id => [id, value] as const)
    if (included && value.branch && value.commit) {
      value.includedInTarget = included.get('refs/heads/' + value.branch) === value.commit
    }
    const detachedShare = activeOnly && run.routes.some(route => {
      const path = route.repoRoot ?? route.cwd
      return route.detachedAt && !route.cleanedAt && !route.releasedWorktree && path &&
        (path === directory || resolvedDirectories.get(path) === directory) && !sessionIds.includes(route.sessionId)
    })
    return sessionIds.map(id => [id, { ...value, shared: sessionIds.length > 1 || detachedShare || sharedCheckouts?.has(directory) === true }] as const)
  }))}
  if (!source) return sessions
  const {id, sessionId, attempt, cwd, repoRoot, branch} = source
  return {source: {id, sessionId, attempt, cwd, repoRoot, branch}, target,
    sessionIds: [...scopedSessions], sessions}
}
