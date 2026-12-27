// Run "seed ROOT CASE", "cut ROOT CASE", then "verify ROOT CASE" in separate processes.
// ROOT must be a new disposable absolute directory. On READY kill only the writer,
// or power off its disposable VM externally. No guest sync or shutdown after READY.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs/promises'
import {writeSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, dirname, isAbsolute, join} from 'node:path'
import {coreModule, installTsLoader} from '../support/ts-loader.mjs'

const [action, root, checkpoint, interruption] = process.argv.slice(2)
const killedProcess = interruption === 'sigkill'
const cases = ['first-ack', 'object-linked', 'manifest-linked', 'state-staged', 'state-renamed', 'capture-ack',
  'backup-renamed', 'restore-before-live', 'restore-renamed', 'restore-ack', 'gc-object-unlinked', 'gc-manifest-unlinked', 'gc-ack',
  'capture-sync-failure', 'restore-sync-failure', 'gc-sync-failure']
assert.ok(isAbsolute(root) && root !== dirname(root))
assert.ok(['seed', 'cut', 'reject', 'verify'].includes(action) && cases.includes(checkpoint))
const repo = join(root, 'repository')
const profile = join(root, 'nested', 'profile')
const directory = join(profile, 'state')
const vault = join(profile, 'vault')
const marker = join(root, 'fixture.json')
const events = []
const backup = checkpoint === 'backup-renamed'
const restore = checkpoint.startsWith('restore-')
const gc = checkpoint.startsWith('gc-')
function pause(point) {
  if (action !== 'cut' || point !== checkpoint) return
  if (point.endsWith('-ack') && process.platform !== 'win32') assertBarriers(point)
  writeSync(1, 'READY ' + point + '\n')
  // Freeze at the exact successful syscall, before the application can proceed.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
}
// SIGKILL alone keeps the kernel cache alive. Assert the successful syscall
// order too, so deleting a barrier fails even on filesystems that flush eagerly.
function assertBarriers(point) {
  let cursor = 0
  const expect = (kind, path, prefix = false) => {
    const i = events.findIndex(([op, value], index) => index >= cursor && kind === op &&
      (prefix ? value.startsWith(path) : value === path))
    assert.ok(i >= 0, 'Missing ordered barrier ' + kind + ' ' + path)
    cursor = i + 1
    return events[i][1]
  }
  if (point === 'capture-ack') {
    const objects = join(vault, 'sha1.git', 'objects')
    expect('sync', objects + '/', true)
    const blob = expect('link', objects + '/', true)
    expect('sync', dirname(blob))
    expect('sync', join(objects, 'pack'))
    expect('sync', objects)
    expect('sync', join(vault, 'sha1.git', 'refs', 'dsh-comparison', 'commits'))
    expect('sync', vault)
    expect('sync', join(vault, 'snapshots', '.snapshot-'), true)
    expect('link', join(vault, 'snapshots', 'candidate.json'))
    expect('sync', join(vault, 'snapshots'))
  }
  if (point === 'capture-ack' || point === 'restore-ack') {
    const path = expect('rename', join(profile, 'state-backups') + '/', true)
    if (point === 'restore-ack') assert.ok(basename(path).startsWith('state-before-restore-'))
    expect('sync', dirname(path))
    expect('sync', join(profile, 'state-backups'))
  }
  if (point === 'gc-ack') {
    expect('sync', directory)
    expect('sync', join(profile, 'state-backups'))
    expect('unlink', join(vault, 'sha1.git', 'objects') + '/', true)
    expect('sync', join(vault, 'sha1.git', 'objects'))
    expect('unlink', join(vault, 'snapshots', 'garbage.json'))
    expect('sync', join(vault, 'snapshots'))
  }
  expect('sync', join(directory, '.state-'), true)
  expect('rename', join(directory, 'state.json'))
  for (const path of [directory, profile, dirname(profile), root]) expect('sync', path)
}

let failures = 0
if (action === 'cut' || action === 'reject') {
  for (const name of ['link', 'rename', 'unlink', 'open']) {
    const real = fs[name]
    fs[name] = async function (...args) {
      const result = await real(...args)
      const [source, dest] = args
      if (name === 'open' && typeof source === 'string') {
        const sync = result.sync.bind(result)
        result.sync = async () => {
          if (action === 'reject' && (
            checkpoint === 'capture-sync-failure' && source === join(vault, 'sha1.git', 'objects') ||
            checkpoint === 'restore-sync-failure' && basename(dirname(source)) === 'state-backups' ||
            checkpoint === 'gc-sync-failure' && source === directory)) {
            failures++
            throw Object.assign(Error('Injected sync error'), {code: 'EIO'})
          }
          await sync()
          events.push(['sync', source])
          if (basename(source).startsWith('.state-')) pause('state-staged')
        }
      } else if (name !== 'open') events.push([name, dest ?? source])
      if (name === 'link' && dest.startsWith(join(vault, 'sha1.git', 'objects') + '/')) pause('object-linked')
      if (name === 'link' && dest === join(vault, 'snapshots', 'candidate.json')) pause('manifest-linked')
      if (name === 'rename' && dest === join(directory, 'state.json')) pause(restore ? 'restore-renamed' : 'state-renamed')
      if (name === 'rename' && basename(dest).startsWith('state-') && dest.endsWith('.json')) pause('backup-renamed')
      if (name === 'open' && restore && typeof source === 'string' && basename(source).startsWith('.state-')) pause('restore-before-live')
      if (name === 'unlink' && source.startsWith(join(vault, 'sha1.git', 'objects') + '/')) pause('gc-object-unlinked')
      if (name === 'unlink' && source === join(vault, 'snapshots', 'garbage.json')) pause('gc-manifest-unlinked')
      return result
    }
  }
  syncBuiltinESMExports()
}

await installTsLoader()
const {createWorkbenchDataScope} = await import(coreModule('data-home.ts'))
const {ComparisonStore} = await import(coreModule('comparison-store.ts'))
const {captureComparisonSnapshot, verifySnapshotForRestore, materializeComparisonSnapshot} =
  await import(coreModule('comparison-snapshot.ts'))
const scope = createWorkbenchDataScope({stateDirectory: directory, snapshotVault: vault, sessionDeletionDirectory: join(profile, 'jobs')})
const store = new ComparisonStore(scope, {coordinateProcesses: true})
const git = (...args) => execFileSync('git', ['-C', repo, ...args], {stdio: 'pipe'})
const run = (id, snapshot) => ({id, taskId: id, sourceSessionId: id, sourceCwd: repo,
  createdAt: '2025-01-01', updatedAt: '2025-01-01', trigger: 'manual', phase: 'ready', question: id,
  mode: 'plan', attachments: [], includeUntracked: [], routes: [], ...(snapshot && {snapshot, snapshotId: snapshot.id})})
const capture = async id => {
  await fs.writeFile(join(repo, 'fixture'), id + '\n')
  return captureComparisonSnapshot(repo, {id})
}
await scope.run(async () => {
  if (action === 'seed') {
    await fs.mkdir(root, {mode: 0o700})
    await fs.mkdir(repo)
    git('init', '--template=', '--object-format=sha1', '-b', 'main')
    await fs.writeFile(join(repo, 'fixture'), 'initial\n')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base')
    let restoreId, discardedBlob
    if (checkpoint !== 'first-ack') {
      const original = await capture('original')
      await store.update(db => { db.runs = [run('original', original)] })
      if (restore) {
        await store.backupState()
        restoreId = (await store.stateBackups()).backups[0].id
        await store.update(db => { db.runs[0].question = 'prior-to-restore' })
      }
      if (gc) {
        const garbage = await capture('garbage')
        discardedBlob = garbage.files[0].oid
        await store.update(db => { db.runs.push(run('garbage', garbage)) })
        await store.update(db => { db.runs.pop() }, true)
        for (let i = 0; i < 8; i++) await store.backupState()
      }
    }
    await fs.writeFile(marker, JSON.stringify({checkpoint, restoreId, discardedBlob}))
    return
  }
  const seed = JSON.parse(await fs.readFile(marker, 'utf8'))
  assert.equal(seed.checkpoint, checkpoint)
  if (action === 'reject') {
    const before = await fs.readFile(join(directory, 'state.json'))
    if (gc) {
      await store.maintainSnapshots() // best-effort maintenance must leave the release retryable
      await verifySnapshotForRestore('garbage')
    } else if (restore) {
      const {revision, backups} = await store.stateBackups()
      const saved = backups.find(b => b.id === seed.restoreId)
      await assert.rejects(store.restoreStateBackup(saved.id, revision, saved.digest), {code: 'unavailable'})
    } else {
      await assert.rejects(capture('candidate'), {code: 'EIO'})
      await assert.rejects(fs.access(join(vault, 'snapshots', 'candidate.json')), {code: 'ENOENT'})
    }
    assert.ok(failures > 0)
    assert.deepEqual(await fs.readFile(join(directory, 'state.json')), before)
    await verifySnapshotForRestore('original')
    return
  }
  if (action === 'cut') {
    if (checkpoint === 'first-ack') await store.update(db => { db.runs = [run('first')] })
    else if (backup) await store.backupState()
    else if (gc) await store.maintainSnapshots()
    else if (restore) {
      const {revision, backups} = await store.stateBackups()
      const saved = backups.find(b => b.id === seed.restoreId)
      await store.restoreStateBackup(saved.id, revision, saved.digest)
    } else {
      await store.withSnapshotActivity(async () => {
        const snapshot = await capture('candidate')
        await store.update(db => { db.runs = [run('candidate', snapshot)] }, true)
      })
    }
    if (checkpoint.endsWith('-ack')) pause(checkpoint)
    throw Error('Did not reach ' + checkpoint)
  }

  const db = await store.readMetadata()
  if (checkpoint === 'first-ack') {
    assert.deepEqual(db.runs.map(r => r.id), ['first'])
    return
  }
  assert.equal(db.runs.length, 1)
  const [live] = db.runs
  const allowed = checkpoint === 'capture-ack' ? ['candidate'] :
    checkpoint === 'state-renamed' ? (killedProcess ? ['candidate'] : ['original', 'candidate']) : ['original']
  assert.ok(allowed.includes(live.id), live.id)
  const snapshot = await verifySnapshotForRestore(live.snapshotId)
  const checkout = await materializeComparisonSnapshot(snapshot, 'recover')
  assert.equal(await fs.readFile(join(checkout.cwd, 'fixture'), 'utf8'), live.id + '\n')
  const {backups, revision} = await store.stateBackups()
  // Verify every published fixture backup was offered, including object reachability.
  const names = await fs.readdir(store.stateBackupDirectory).catch(e => { if (e.code !== 'ENOENT') throw e; return [] })
  assert.deepEqual(backups.map(b => b.id).sort(), names.filter(n => /^state-.*\.json$/.test(n)).sort())
  if (checkpoint === 'capture-ack' || live.id === 'candidate' || (backup && killedProcess)) {
    assert.ok(backups.length > 0, 'The previous revision was backed up before live publication')
    let foundOriginal = false
    for (const entry of backups) {
      const envelope = JSON.parse(await fs.readFile(join(store.stateBackupDirectory, entry.id), 'utf8'))
      const db = JSON.parse(envelope.raw ?? Buffer.from(envelope.base64, 'base64').toString())
      if (db.runs[0]?.id === 'original') foundOriginal = true
    }
    assert.ok(foundOriginal)
  }
  if (checkpoint === 'manifest-linked' && killedProcess) await verifySnapshotForRestore('candidate')
  if (restore) {
    assert.ok(backups.some(b => b.id === seed.restoreId))
    assert.ok((checkpoint === 'restore-renamed' ? (killedProcess ? ['original'] : ['original', 'prior-to-restore']) :
      checkpoint === 'restore-ack' ? ['original'] : ['prior-to-restore']).includes(live.question))
    const rollback = backups.find(b => b.beforeRestore)
    assert.ok(rollback)
    await store.restoreStateBackup(rollback.id, revision, rollback.digest)
    assert.equal((await store.readMetadata()).runs[0].question, 'prior-to-restore')
  }
  if (gc) {
    assert.ok(backups.length >= 8)
    if (checkpoint === 'gc-ack') assert.equal(db.releasedSnapshots, undefined)
    if (checkpoint === 'gc-manifest-unlinked' && killedProcess) {
      await assert.rejects(fs.access(join(vault, 'snapshots', 'garbage.json')), {code: 'ENOENT'})
    }
    await store.maintainSnapshots()
    assert.equal((await store.readMetadata()).releasedSnapshots, undefined)
    await assert.rejects(fs.access(join(vault, 'snapshots', 'garbage.json')), {code: 'ENOENT'})
    await assert.rejects(fs.access(join(vault, 'sha1.git', 'objects', seed.discardedBlob.slice(0, 2), seed.discardedBlob.slice(2))), {code: 'ENOENT'})
    await verifySnapshotForRestore('original')
  }
})
