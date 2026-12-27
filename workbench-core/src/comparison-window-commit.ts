import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdtemp, open, readFile, rename, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Json as hash } from './path-utils.js'
import { ComparisonError } from './comparison-helpers.js'
import { comparisonSnapshotLimits, readWorkbenchFile, writeLooseGitBlob } from './comparison-snapshot.js'
import { liveCheckoutOptions, withoutCheckoutFilters } from './git-checkout.js'
import { runGitText } from './safe-git.js'

export interface WindowCommitBinding {
  runId: string; routeId: string; sessionId: string; sessionCwd: string; cwd: string; branch: string; head: string
  repositoryIdentity: string; directoryIdentity: string
}
interface FileEntry {path: string; mode: string; oid: string; staged: boolean; untracked: boolean}
export interface WindowCommitPreview {
  branch: string; head: string; fingerprint: string; files: {path: string; staged: boolean; deleted: boolean}[]
}
/** A source checkout committed right before a worktree launch; it has no window or run of its own. */
export interface LaunchCommitBinding {
  cwd: string; branch: string; head: string; repositoryIdentity: string; directoryIdentity: string
}
export interface LaunchCommitPreview {
  branch: string; head: string; fingerprint: string
  files: {path: string; staged: boolean; deleted: boolean; added: boolean}[]
}

const stale = () => new ComparisonError('stale-preview', '窗口文件、暂存区或分支已变化，请重新预览。', 409)
const invalid = () => new ComparisonError('bad-request', '请选择本次预览中的文件，并填写提交信息。')
const busy = () => new ComparisonError('busy', '窗口工作树正在进行 Git 操作，请完成后重新预览。', 409)
const modePattern = /^(100644|100755|120000)$/
const fileReadConcurrency = 4
const blobWriteConcurrency = 2

function records(value: string): string[] {
  if (!value) return []
  if (!value.endsWith('\0') || value.includes('\uFFFD')) throw new ComparisonError('unsupported-file', 'Git 文件清单无法完整读取。')
  return value.slice(0, -1).split('\0')
}

function gitAt(cwd: string, overrides: string[]) {
  return (args: string[], input?: string | Buffer, index?: string) => runGitText(cwd, [...overrides, ...args],
    {...liveCheckoutOptions, input, env: {GIT_OPTIONAL_LOCKS: '0', ...(index && {GIT_INDEX_FILE: index})}})
}
type Git = ReturnType<typeof gitAt>

async function inventory(binding: WindowCommitBinding, git: Git, save = new Set<string>()) {
  const {cwd, head} = binding
  const [status, index, mode, metadata, commonDir] = await Promise.all([
    git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none']),
    git(['ls-files', '-v', '--stage', '-z']),
    git(['config', '--type=bool', '--get', 'core.filemode']).catch((error) => {
      if (error.code !== 1) throw error
      return 'true'
    }),
    git(['rev-parse', '--absolute-git-dir']),
    save.size ? git(['rev-parse', '--path-format=absolute', '--git-common-dir']) : Promise.resolve(''),
  ])
  for (const marker of ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START']) {
    const exists = await lstat(join(metadata, marker)).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (exists) throw busy()
  }
  const entries = new Map<string, {mode: string; oid: string}>()
  for (const row of records(index)) {
    const match = /^([A-Za-z]) (\d+) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(row)
    if (!match || /^[a-zS]$/.test(match[1]) || match[4] !== '0') throw busy()
    entries.set(match[5], {mode: match[2], oid: match[3]})
  }
  const changes = records(status)
  // A staged deletion with a new untracked file at the same path is two porcelain rows.
  const stagedPaths = new Set(changes.filter(row => row[0] !== ' ' && row[0] !== '?').map(row => row.slice(3)))
  const paths = changes.filter(row => !row.startsWith('?? ') || !stagedPaths.has(row.slice(3)))
  if (paths.length > comparisonSnapshotLimits.files) throw new ComparisonError('too-many-files', '改动文件太多，无法预览窗口提交。')
  const working = paths.filter(row => row.startsWith(' ') || row.startsWith('??')).map(row => row.slice(3))
  const [attrs, configuredCrlf] = await Promise.all([
    working.length ? git(['check-attr', '-z', '--stdin', '--all'], working.join('\0') + '\0').then(records) : [],
    working.length ? git(['config', '--get', 'core.autocrlf']).catch(error => {
      if (error.code !== 1) throw error
      return ''
    }) : '',
  ])
  const gitConversion = new Set<string>()
  const convertAll = !['', 'false', 'no', 'off', '0'].includes(configuredCrlf.toLowerCase())
  if (paths.some(row => row[0] === 'D')) {
    const changed = records(await git(['diff-index', '--cached', '--raw', '--no-renames', '-z', head]))
    if (changed.some((item, index) => index % 2 === 0 && item.startsWith(':160000 '))) {
      throw new ComparisonError('unsupported-file', '工作树含子模块、嵌套仓库或外部 Git 过滤器，无法核实此提交。')
    }
  }
  const filtered = new Set<string>()
  for (let n = 0; n < attrs.length; n += 3) {
    gitConversion.add(attrs[n])
    if (attrs[n + 1] === 'filter' && !['unset', 'unspecified'].includes(attrs[n + 2])) filtered.add(attrs[n])
  }
  const dirCache = new Map<string, Promise<boolean>>()
  const files: FileEntry[] = new Array(paths.length)
  const selectedBlobs: {path: string; oid: string; raw: boolean}[] = []
  let bytes = 0
  const hashAlgo = head.length === 40 ? 'sha1' : 'sha256'
  const hashBlob = (data: Buffer) => createHash(hashAlgo).update(`blob ${data.length}\0`).update(data).digest('hex')
  const readContent = async (path: string, cache: typeof dirCache) => {
    const file = await readWorkbenchFile(cwd, path, cache).catch(() => {
      throw new ComparisonError('unsupported-file', '文件已变化、体积过大或无法安全读取，请检查后重新预览。', 409)
    })
    if (!file) throw stale()
    return file
  }
  for (let offset = 0; offset < paths.length; offset += fileReadConcurrency) {
    const slice = paths.slice(offset, offset + fileReadConcurrency)
    const batch = await Promise.allSettled(slice.map(async (row) => {
      const path = row.slice(3)
      const tracked = entries.get(path)
      const staged = row[0] !== ' ' && row[0] !== '?'
      if ((staged ? row[0] : row[1]) === 'D' && (!tracked || modePattern.test(tracked.mode))) {
        return {file: {path, staged, untracked: row.startsWith('??'), mode: '0', oid: '0'.repeat(head.length)}, size: 0}
      }
      if (staged && tracked && modePattern.test(tracked.mode)) {
        return {file: {path, staged, untracked: row.startsWith('??'), ...tracked}, size: 0}
      }
      if (staged || (tracked && !modePattern.test(tracked.mode)) || path.endsWith('/') || filtered.has(path)) {
        throw new ComparisonError('unsupported-file', '工作树含子模块、嵌套仓库或外部 Git 过滤器，无法核实此提交。')
      }
      const file = await readContent(path, dirCache)
      const raw = file.mode === '120000' || (!convertAll && !gitConversion.has(path))
      const oid = raw ? hashBlob(file.data) : await git(['hash-object', '--path=' + path, '--stdin'], file.data)
      if (save.has(path)) selectedBlobs.push({path, oid, raw})
      const fileMode = file.mode !== '120000' && mode === 'false'
        ? tracked?.mode === '100755' ? '100755' : '100644' : file.mode
      return {file: {path, staged, untracked: row.startsWith('??'), mode: fileMode, oid}, size: file.data.length}
    }))
    for (const [index, result] of batch.entries()) {
      if (result.status === 'rejected') throw result.reason
      bytes += result.value.size
      if (bytes > comparisonSnapshotLimits.totalBytes) throw new ComparisonError('too-large', '文件内容过大，无法预览窗口提交。')
      files[offset + index] = result.value.file
    }
  }
  const fingerprint = hash([binding, files])
  const writeBlobs = async () => {
    const objectDirs = new Set<string>()
    const currentDirs: typeof dirCache = new Map()
    for (let offset = 0; offset < selectedBlobs.length; offset += blobWriteConcurrency) {
      const batch = await Promise.allSettled(selectedBlobs.slice(offset, offset + blobWriteConcurrency).map(async ({path, oid, raw}) => {
        const {data} = await readContent(path, currentDirs)
        if (raw) {
          if (hashBlob(data) !== oid) throw stale()
          await writeLooseGitBlob(commonDir || metadata, oid, data, objectDirs)
        } else if (await git(['hash-object', '-w', '--path=' + path, '--stdin'], data) !== oid) {
          throw stale()
        }
      }))
      for (const result of batch) {
        if (result.status === 'rejected') throw result.reason
      }
    }
  }
  return {files, fingerprint, writeBlobs}
}

const launchStale = () => new ComparisonError('stale-preview', '原目录的改动、暂存区或分支已变化，请重新核对。', 409)
const launchInvalid = () => new ComparisonError('bad-request', '请重新核对要提交的改动，并填写提交信息。')

function launchWindowBinding(binding: LaunchCommitBinding): WindowCommitBinding {
  return {runId: 'launch', routeId: 'source', sessionId: '', sessionCwd: binding.cwd, cwd: binding.cwd,
    branch: binding.branch, head: binding.head, repositoryIdentity: binding.repositoryIdentity,
    directoryIdentity: binding.directoryIdentity}
}

/** Every changed file Git reports is part of the work, so ignored files stay out and new files join. */
async function launchInventory(binding: LaunchCommitBinding) {
  return inventory(launchWindowBinding(binding), gitAt(binding.cwd, await withoutCheckoutFilters(binding.cwd)))
}

export async function previewLaunchCommit(binding: LaunchCommitBinding): Promise<LaunchCommitPreview> {
  const {files, fingerprint} = await launchInventory(binding)
  return {branch: binding.branch, head: binding.head, fingerprint,
    files: files.map(({path, mode, staged, untracked}) => ({path, staged, deleted: mode === '0', added: untracked}))}
}

/** Commit every change the preview listed, including new files that Git is not ignoring. */
export async function applyLaunchCommit(readBinding: () => Promise<LaunchCommitBinding>,
  fingerprint: string, message: string) {
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw launchInvalid()
  const binding = await readBinding()
  const {files, fingerprint: verified} = await launchInventory(binding)
  if (verified !== fingerprint) throw launchStale()
  if (!files.length) throw new ComparisonError('launch-commit-empty', '原目录没有可提交的改动。')
  return applyWindowCommit(async () => launchWindowBinding(await readBinding()), fingerprint,
    files.map(file => file.path), message)
}

/** Agent launches have no reviewed preview, so they commit exactly the state Git reports right now. */
export async function commitLaunchChanges(readBinding: () => Promise<LaunchCommitBinding>, message: string) {
  const binding = await readBinding()
  const {files, fingerprint} = await launchInventory(binding)
  if (!files.length) throw new ComparisonError('launch-commit-empty', '原目录没有可提交的改动。')
  return applyWindowCommit(async () => launchWindowBinding(await readBinding()), fingerprint,
    files.map(file => file.path), message)
}

export async function previewWindowCommit(binding: WindowCommitBinding): Promise<WindowCommitPreview> {
  const {files, fingerprint} = await inventory(binding, gitAt(binding.cwd, await withoutCheckoutFilters(binding.cwd)))
  return {branch: binding.branch, head: binding.head, fingerprint,
    files: files.map(({path, mode, staged}) => ({path, staged, deleted: mode === '0'}))}
}

export async function applyWindowCommit(readBinding: () => Promise<WindowCommitBinding>, fingerprint: string,
  paths: unknown, message: string) {
  if (!/^[a-f0-9]{64}$/.test(fingerprint) || !Array.isArray(paths) || !paths.length || paths.length > comparisonSnapshotLimits.files ||
      !paths.every(path => typeof path === 'string' && path.length && !path.includes('\0')) || new Set(paths).size !== paths.length ||
      !message.trim() || message.length > 4096 || message.includes('\0')) throw invalid()
  const selected = new Set<string>(paths)
  const binding = await readBinding()
  const {cwd, branch} = binding
  const ref = 'refs/heads/' + branch
  const git = gitAt(cwd, await withoutCheckoutFilters(cwd))
  const receipt = 'qask: commit ' + hash([binding.runId, binding.routeId, binding.sessionId, fingerprint, [...selected].sort(), message])
  const last = await git(['reflog', 'show', '-1', '--format=%H%x00%gs', ref])
  const index = await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
  if (last === binding.head + '\0' + receipt) {
    // The ref is published before installing the locked index, as in Git commit.
    // A crashed or concurrent writer may still own it; keep explicit recovery possible.
    const pending = await lstat(index + '.lock').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (pending) throw new ComparisonError('commit-published', '提交已写入，但暂存区未能更新，请核对分支和暂存区。', 409)
    return {branch, head: binding.head}
  }
  const scratch = await mkdtemp(join(tmpdir(), 'qask-window-commit-'))
  try {
    const lockPath = index + '.lock'
    const lock = await open(lockPath, 'wx', 0o666).catch(error => {
      if (error.code === 'EEXIST') throw busy()
      throw error
    })
    const ownLock = await lock.stat({bigint: true})
    const checkLock = async () => {
      const stat = await lstat(lockPath, {bigint: true}).catch(() => undefined)
      if (stat?.dev !== ownLock.dev || stat.ino !== ownLock.ino) throw stale()
    }
    let installed = false
    let published: string | undefined
    try {
      const verified = await inventory(binding, git, selected)
      if (verified.fingerprint !== fingerprint) throw stale()
      const included = verified.files.filter(item => selected.has(item.path))
      if (included.length !== selected.size) throw invalid()
      // Persist only the reviewed and selected working files as blobs.
      await verified.writeBlobs()
      const indexData = included.map(file => file.mode + ' ' + file.oid + '\t' + file.path + '\0').join('')
      const commitIndex = join(scratch, 'commit-index')
      await git(['read-tree', binding.head], undefined, commitIndex)
      await git(['update-index', '-z', '--index-info'], indexData, commitIndex)
      const tree = await git(['write-tree'], undefined, commitIndex)
      const changed = records(await git(['diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', binding.head, tree]))
      if (!changed.length || changed.some(path => !selected.has(path))) throw invalid()
      await Promise.all(['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map(variable => git(['var', variable]))).catch(() => {
        throw new ComparisonError('git-identity', '请先配置 Git 的 user.name 和 user.email，再创建窗口提交。')
      })
      const head = await git(['commit-tree', '--no-gpg-sign', tree, '-p', binding.head, '-F', '-'], message)
      // Preserve unselected staged changes and the unstaged half of partially staged files.
      // A checkout whose first commit has no tracked file can have no index at all; Git
      // reads that as an empty one, so the merged index may start from nothing.
      const next = join(scratch, 'next-index')
      await copyFile(index, next).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      await git(['update-index', '-z', '--index-info'], indexData, next)
      await lock.writeFile(await readFile(next))
      await lock.sync()
      await lock.close()
      const latest = await readBinding()
      if (hash(latest) !== hash(binding) || (await inventory(binding, git)).fingerprint !== fingerprint) throw stale()
      await checkLock()
      await git(['update-ref', '--create-reflog', '--no-deref', '-m', receipt, ref, head, binding.head])
      published = head
      await checkLock()
      await rename(lockPath, index)
      installed = true
      return {branch, head}
    } catch (error) {
      if (published && !installed) {
        await git(['update-ref', '--no-deref', ref, binding.head, published]).catch(() => {
          throw new ComparisonError('commit-published', '提交已写入，但暂存区未能更新，请核对分支和暂存区。', 409)
        })
      }
      throw error
    } finally {
      await lock.close().catch(() => undefined)
      if (!installed) {
        const stat = await lstat(lockPath, {bigint: true}).catch(() => undefined)
        if (stat?.dev === ownLock.dev && stat.ino === ownLock.ino) await unlink(lockPath)
      }
    }
  } finally {
    await rm(scratch, {recursive: true, force: true})
  }
}
