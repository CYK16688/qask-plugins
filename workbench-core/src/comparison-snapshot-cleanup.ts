import { link, symlink, lstat, mkdtemp, readdir, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { syncDirectory } from './storage-durability.js'
import { syncVaultDirectories, comparisonStorageGit, comparisonStorageRoot, parseComparisonSnapshot, type ComparisonSnapshot } from './comparison-snapshot.js'

const storageId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const snapshotFields = new Set(['snapshot', 'workspaceSnapshot', 'workspaceBaseline'])

export function snapshotReferences(value: unknown, inline?: (snapshot: ComparisonSnapshot) => void): Set<string> {
  const references = new Set<string>()
  const add = (id: unknown) => {
    if (typeof id === 'string' && storageId.test(id)) references.add(id)
  }
  function visit(current: unknown): void {
    if (!current || typeof current !== 'object') return
    if (Array.isArray(current)) {
      current.forEach(visit)
      return
    }
    for (const [key, entry] of Object.entries(current)) {
      if (key === 'files' || key === 'checkoutFiles') continue // Snapshot inventories are Git objects, not snapshot IDs.
      if (key === 'snapshotId' || key === 'committedSnapshotRef') add(entry)
      if (snapshotFields.has(key)) {
        add(entry?.id)
        if (entry?.id && Array.isArray(entry.files)) inline?.(entry)
      }
      visit(entry)
    }
  }
  visit(value)
  return references
}

async function absent(path: string): Promise<boolean> {
  return lstat(path).then(() => false, error => {
    if (error.code === 'ENOENT') return true
    throw error
  })
}

async function regularFile(path: string): Promise<void> {
  if (!(await lstat(path)).isFile()) throw new Error('Unexpected snapshot file type')
}

async function directory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('Unexpected snapshot directory')
}

function pinnedObjects(snapshot: ComparisonSnapshot): string[] {
  return snapshot.checkoutTree ? [snapshot.commit, snapshot.checkoutTree] : [snapshot.commit]
}

function rootObjects(snapshot: ComparisonSnapshot): string[] {
  return [...pinnedObjects(snapshot), snapshot.baseCommit, snapshot.tree]
}

async function reachable(vault: string, roots: ReadonlySet<string>, allowMissing = false): Promise<Set<string>> {
  let inputs = [...roots]
  if (allowMissing && inputs.length) {
    // Git 2.43 rejects a missing starting OID on stdin even with --ignore-missing.
    // A released root may already be durably gone while its manifest reappears.
    const report = await comparisonStorageGit(vault, ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
      {input: inputs.join('\n') + '\n'})
    const rows = report.split('\n')
    if (rows.length !== inputs.length) throw new Error('Incomplete released root inventory')
    inputs = inputs.filter((oid, i) => {
      if (rows[i] === oid + ' missing') return false
      if (rows[i] !== oid + ' commit' && rows[i] !== oid + ' tree') throw new Error('Unexpected released root: ' + oid)
      return true
    })
  }
  if (!inputs.length) return new Set()
  const raw = await comparisonStorageGit(vault, ['rev-list', '--topo-order', '--objects', '--no-object-names', '--stdin',
    ...(allowMissing ? ['--missing=allow-any'] : [])], {input: inputs.join('\n') + '\n'})
  return new Set(raw.split('\n').filter(value => /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(value)))
}

// Rebuild absent indexes in a private Git object view, never in the live vault.
// The pack payload alone is not evidence of ownership. Its complete inventory
// must still pass the same reachability test as a normally indexed pack.
async function withPackView<T>(vault: string, format: ComparisonSnapshot['objectFormat'],
  use: (view: string, indexes: Map<string, string>, entries: Set<string>) => Promise<T>): Promise<T> {
  const packDirectory = join(vault, 'objects', 'pack')
  const entries = new Set(await readdir(packDirectory))
  const packName = format === 'sha1' ? /^pack-([a-f0-9]{40})\.pack$/ : /^pack-([a-f0-9]{64})\.pack$/
  const indexes = new Map<string, string>()
  let scratch: string | undefined
  try {
    for (const name of entries) {
      const hash = packName.exec(name)?.[1]
      if (!hash) continue
      const stem = 'pack-' + hash
      const index = stem + '.idx'
      if (entries.has(index)) { indexes.set(stem, join(packDirectory, index)); continue }
      if (!scratch) {
        // Existing capture scratch recovery also covers an interrupted index rebuild.
        scratch = await mkdtemp(join(dirname(vault), 'capture-'))
        await comparisonStorageGit(scratch, ['init', '--bare', '--template=', '--object-format=' + format])
        await writeFile(join(scratch, 'objects', 'info', 'alternates'), '../../' + basename(vault) + '/objects\n', {flag: 'wx'})
      }
      const pack = join(packDirectory, name)
      await regularFile(pack)
      const privatePack = join(scratch, 'objects', 'pack', name)
      if (process.platform === 'win32') await link(pack, privatePack)
      else await symlink(pack, privatePack)
      const found = await comparisonStorageGit(scratch, ['index-pack', privatePack])
      if (found !== hash) throw new Error('Unexpected snapshot pack checksum')
      indexes.set(stem, join(scratch, 'objects', 'pack', index))
    }
    return await use(scratch ?? vault, indexes, entries)
  } finally {
    if (scratch) await rm(scratch, {recursive: true, force: true})
  }
}

async function readReflog(vault: string, removedRefs: string[]): Promise<string> {
  const log = (exclude: string[]) => comparisonStorageGit(vault,
    ['reflog', 'show', ...exclude.map(ref => '--exclude=' + ref), '--all', '--format=%H'])
  try { return await log([]) }
  catch (error) {
    // An old interrupted collector may have lost the object but retained its
    // release ref. Exclude only release refs confirmed to have no reflog.
    const exclude: string[] = []
    for (const ref of removedRefs) {
      try { await comparisonStorageGit(vault, ['reflog', 'exists', ref]) }
      catch (e) {
        if ((e as {code?: number}).code !== 1) throw e
        exclude.push(ref)
      }
    }
    if (!exclude.length) throw error
    return log(exclude)
  }
}

async function collectVault(vault: string, format: ComparisonSnapshot['objectFormat'],
  discarded: ComparisonSnapshot[], kept: ComparisonSnapshot[], verify: () => Promise<void>): Promise<void> {
  if (!discarded.length || await absent(vault)) return
  await directory(vault)
  const objects = join(vault, 'objects')
  const packDirectory = join(objects, 'pack')
  await directory(objects)
  await directory(packDirectory)
  if (!await absent(join(objects, 'info', 'alternates'))) throw new Error('Snapshot vault has alternate objects')
  const refs = await comparisonStorageGit(vault, ['for-each-ref', '--format=%(refname) %(objectname)'])
  const keptObjects = new Set(kept.flatMap(rootObjects))
  const candidates = new Set(discarded.flatMap(pinnedObjects))
  const pinNamespace = /^refs\/dsh-comparison\/(commits|checkout-trees)\/([a-f0-9]{40}|[a-f0-9]{64})$/
  const deletes = new Map<string, string>()
  for (const line of refs.split('\n').filter(Boolean)) {
    const [ref, oid] = line.split(' ')
    if (pinNamespace.exec(ref)?.[2] === oid && candidates.has(oid) && !keptObjects.has(oid)) {
      deletes.set(ref, oid)
    } else keptObjects.add(oid)
  }
  const reflog = await readReflog(vault, [...deletes.keys()])
  for (const oid of reflog.split('\n').filter(Boolean)) keptObjects.add(oid)
  const {exclusive, packIndexes, packPayloads} = await withPackView(vault, format, async (view, indexes, entries) => {
    // Retained roots must be intact in the real vault. Only discarded roots
    // may use a missing-index recovery view or tolerate missing objects.
    const [retained, exclusive] = await Promise.all([reachable(vault, keptObjects), reachable(view, candidates, true)])
    for (const oid of retained) exclusive.delete(oid)
    const packIndexes: string[] = []
    const packPayloads: string[] = []
    for (const [stem, index] of indexes) {
      if (!exclusive.size) break
      if (entries.has(stem + '.keep') || entries.has(stem + '.promisor')) continue
      const prefix = join(packDirectory, stem)
      await regularFile(prefix + '.pack')
      await regularFile(index)
      const description = await comparisonStorageGit(view, ['verify-pack', '-v', index])
      const ids = description.split('\n').map(line => line.split(' ')[0])
        .filter(value => /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(value))
      if (ids.length && ids.every(id => exclusive.has(id))) {
        if (entries.has(stem + '.rev')) packIndexes.push(prefix + '.rev')
        if (entries.has(stem + '.idx')) packIndexes.push(prefix + '.idx')
        packPayloads.push(prefix + '.pack')
      }
    }
    return {exclusive, packIndexes, packPayloads}
  })
  const loose: string[] = []
  const objectDirectories = new Set(await readdir(objects))
  for (const oid of exclusive) {
    if (!objectDirectories.has(oid.slice(0, 2))) continue
    const parent = join(objects, oid.slice(0, 2))
    const path = join(parent, oid.slice(2))
    if (await absent(path)) continue
    await directory(parent)
    await regularFile(path)
    loose.push(path)
  }
  await verify()
  if (refs !== await comparisonStorageGit(vault, ['for-each-ref', '--format=%(refname) %(objectname)'])) {
    throw new Error('Snapshot vault refs changed during maintenance')
  }
  if (deletes.size) {
    const commands = [...deletes].map(([ref, oid]) => `delete ${ref} ${oid}`)
    await comparisonStorageGit(vault, ['-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync', 'update-ref', '--stdin'],
      {input: ['start', ...commands, 'prepare', 'commit', ''].join('\n')})
    await syncVaultDirectories(vault)
  }
  // rev-list discovers objects from the released roots. Keep the graph
  // walkable for as long as possible if collection is killed between unlinks.
  // In particular a loose commit must outlive its exclusive blobs and trees.
  for (const path of [...loose.reverse(), ...packIndexes]) {
    await regularFile(path)
    await unlink(path)
  }
  // A power cut may leave a pack without its index. That state is recoverable
  // from the payload; do not allow a new dangling index with no payload.
  if (packPayloads.length) {
    await syncDirectory(packDirectory)
    for (const path of packPayloads) {
      await regularFile(path)
      await unlink(path)
    }
  }
  await syncVaultDirectories(vault)
}

/** Consider only IDs released by a committed database edit. Never discover garbage by walking the vault. */
export async function collectReleasedSnapshots(candidates: readonly string[], live: ReadonlySet<string>,
  verify: () => Promise<void>): Promise<Set<string>> {
  const completed = new Set(candidates.filter(id => live.has(id)))
  const requested = candidates.filter(id => !completed.has(id) && storageId.test(id)).slice(0, 128)
  if (!requested.length) return completed
  const location = comparisonStorageRoot()
  if (await absent(location)) return new Set([...completed, ...requested])
  if (!(await lstat(location)).isDirectory()) throw new Error('Unexpected snapshot storage directory')
  const root = await realpath(location)
  const manifests = join(root, 'snapshots')
  if (await absent(manifests)) return new Set([...completed, ...requested])
  await directory(manifests)
  const names = (await readdir(manifests)).sort()
  const protectedIds = new Set<string>()
  const kept: ComparisonSnapshot[] = []
  const discarded: ComparisonSnapshot[] = []
  const available = new Set(names)
  for (const id of requested) {
    if (!available.has(id + '.json')) completed.add(id)
    // Older private copies may still use the snapshot through a route marker.
    if (!await absent(join(root, 'routes', id))) protectedIds.add(id)
  }
  const pending = new Set(requested.filter(id => !completed.has(id) && !protectedIds.has(id)))
  if (!pending.size) {
    await syncDirectory(manifests) // A previous collector may have died just after unlink.
    return completed
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const path = join(manifests, name)
    await regularFile(path)
    const snapshot = parseComparisonSnapshot(name.slice(0, -5), await readFile(path, 'utf8'))
    const destination = pending.has(snapshot.id) ? discarded : kept
    destination.push(snapshot)
  }
  const verifyManifests = async () => {
    await verify()
    if (JSON.stringify(names) !== JSON.stringify((await readdir(manifests)).sort())) {
      throw new Error('Snapshot manifests changed during maintenance')
    }
    for (const id of pending) if (!await absent(join(root, 'routes', id))) throw new Error('Snapshot route was retained')
  }
  for (const format of ['sha1', 'sha256'] as const) {
    await collectVault(join(root, format + '.git'), format,
      discarded.filter(snapshot => snapshot.objectFormat === format),
      kept.filter(snapshot => snapshot.objectFormat === format), verifyManifests)
  }
  await verifyManifests()
  for (const snapshot of discarded) {
    await unlink(join(manifests, snapshot.id + '.json'))
    completed.add(snapshot.id)
  }
  await syncDirectory(manifests)
  return completed
}
