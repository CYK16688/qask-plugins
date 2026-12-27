import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, lstat, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { savedRun, savedRoute } from './fixtures/persisted-comparison.mjs'
import { fixtureRoot, testWithWorkbenchData as test } from './fixtures/workbench-data.mjs'
import { ComparisonStore, emptyComparisons } from '../lib/comparison-store.js'
import { dshWorkbenchData } from '../lib/workbench-data.js'

function temporaryDirectory(t) {
  return join(fixtureRoot(t), 'state')
}

test('persists concurrent updates for the same host database and reads state after restart', async (t) => {
  const directory = temporaryDirectory(t)
  const first = new ComparisonStore(directory)
  const second = new ComparisonStore(directory)
  assert.deepEqual(await first.read(), emptyComparisons())
  const keys = Array.from({ length: 24 }, (_, i) => 'source-' + i)
  await Promise.all(keys.map((key, i) => (i % 2 ? first : second).update((db) => {
    db.runs.push(savedRun('run-' + i, {routes: [savedRoute('route-' + i, {sessionId: 'session-' + i})]}))
    db.continuations[key] = { sessionId: 'session-' + i, runId: 'run-' + i, routeId: 'route-' + i }
  })))
  const reopened = new ComparisonStore(directory)
  const current = await reopened.read()
  assert.deepEqual(Object.keys(current.continuations).sort(), keys.sort())
  assert.deepEqual(await readdir(directory), ['state.json'])
  if (process.platform !== 'win32') {
    assert.equal((await lstat(directory)).mode & 0o077, 0)
    assert.equal((await lstat(join(directory, 'state.json'))).mode & 0o077, 0)
  }
})

test('DSH processes serialize writes even when one opens a new store through a home alias', { timeout: 20_000 }, async t => {
  const root = fixtureRoot(t)
  const home = join(root, 'dsh-home')
  const alias = join(root, 'dsh-link')
  const release = join(root, 'release')
  const fixture = fileURLToPath(new URL('./fixtures/write-comparison-store.mjs', import.meta.url))
  const children = []
  await mkdir(home)
  await symlink(home, alias, process.platform === 'win32' ? 'junction' : 'dir')

  function start(key, dshHome, gate) {
    const started = join(root, key + '-started')
    const entered = join(root, key + '-entered')
    const child = spawn(process.execPath, [fixture, key, started, entered, ...(gate ? [gate] : [])], {
      env: { ...process.env, DSH_HOME: dshHome }, stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const exited = once(child, 'exit')
    children.push({child, exited})
    async function waitFor(path) {
      for (let attempt = 0; attempt < 400; attempt++) {
        const missing = await access(path).then(() => false, error => {
          if (error.code !== 'ENOENT') throw error
          return true
        })
        if (!missing) return
        assert.equal(child.exitCode, null, stderr)
        await delay(10)
      }
      assert.fail('The store writer did not reach ' + path)
    }
    return {child, started: () => waitFor(started), entered: () => waitFor(entered), async finished() {
      const [code, signal] = await exited
      assert.equal(code, 0, stderr || signal)
    }}
  }

  try {
    const first = start('first', alias, release)
    await first.entered()
    const storeDirectory = join(home, 'plugin-data', 'qask', 'workbench')
    const leases = join(storeDirectory, '.leases')
    assert.ok((await readdir(leases)).some(name => name.startsWith(`write-${first.child.pid}-`)))
    const second = start('second', home)
    await second.started()
    await writeFile(release, '')
    await Promise.all([first.finished(), second.finished()])

    const persisted = JSON.parse(await readFile(join(storeDirectory, 'state.json'), 'utf8'))
    assert.deepEqual(Object.keys(persisted.continuations).sort(), ['first', 'second'])
    assert.deepEqual(await readdir(leases), [])
  } finally {
    await Promise.all(children.map(({child, exited}) => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      return exited
    }))
  }
})

test('shell dispatches reuse a small merge-test index and see commits from another store', async t => {
  const directory = temporaryDirectory(t)
  const store = new ComparisonStore(directory)
  const targets = await store.readMergeTestTargets()
  assert.equal(targets.size, 0)
  assert.equal(await store.readMergeTestTargets(), targets)
  await store.update(db => {
    db.runs.push(savedRun('indexed', {testCommand: 'make acceptance', integrations: [{id: 'merged', at: 'today',
      before: 'first', after: 'second', sources: [], target: {cwd: '/tmp/example', head: 'second'}}]}))
  })
  const own = await store.readMergeTestTargets()
  assert.deepEqual([...own.get('/tmp/example')], ['make acceptance'])
  assert.equal(await store.readMergeTestTargets(), own)
  const other = new ComparisonStore(directory)
  await other.update(db => { db.runs[0].testCommand = 'go test ./...' })
  assert.deepEqual([...(await store.readMergeTestTargets()).get('/tmp/example')], ['go test ./...'])
  assert.deepEqual(await new ComparisonStore(directory).readMergeTestTargets(), await store.readMergeTestTargets())
})

test('keeps corrupt records intact and recovers after a failed callback', async (t) => {
  const directory = temporaryDirectory(t)
  const store = new ComparisonStore(directory)
  const statePath = join(directory, 'state.json')
  await mkdir(directory)
  for (const corrupt of ['{"version":1, "settings":', '{"version":99, "runs":[]}']) {
    await writeFile(statePath, corrupt)
    await assert.rejects(store.read())
    await assert.rejects(store.update((db) => { db.runs = [] }))
    assert.equal(await readFile(statePath, 'utf8'), corrupt)
    assert.deepEqual(await readdir(directory), ['state.json'])
  }
  await writeFile(statePath, JSON.stringify(emptyComparisons()))
  await assert.rejects(store.update((db) => {
    db.settings.automatic = 'manual'
    throw new Error('fixture transaction aborted')
  }), /fixture transaction aborted/)
  assert.equal((await store.read()).settings.automatic, 'explicit')
  await store.update((db) => { db.settings.automatic = 'manual' })
  assert.equal((await new ComparisonStore(directory).read()).settings.automatic, 'manual')
})

test('maintenance prunes stale write files and preserves older workbenches and their references', async (t) => {
  const directory = temporaryDirectory(t)
  const store = new ComparisonStore(directory)
  await store.update((db) => {
    db.runs.push(savedRun('original', {workbenchName: '保留的工作台'}))
    for (let i = 0; i < 60; i++) db.runs.push(savedRun('new-' + i, {updatedAt: '2025-01-02', routes: [savedRoute('r', {sessionId: 's'})]}))
    db.runs.at(-1).parentRunId = 'original'
    db.continuations['task-x'] = { sessionId: 's', runId: 'new-59', routeId: 'r' }
  })
  const saved = await readFile(join(directory, 'state.json'), 'utf8')
  const stale = join(directory, '.state-00000000-0000-4000-8000-000000000001.tmp')
  const freshName = '.state-00000000-0000-4000-8000-000000000002.tmp'
  const fresh = join(directory, freshName)
  const unrelated = join(directory, 'unrelated.tmp')
  await writeFile(stale, 'x'); await writeFile(fresh, 'x'); await writeFile(unrelated, 'x')
  const past = new Date(Date.now() - 60 * 60_000)
  await utimes(stale, past, past)
  await utimes(unrelated, past, past)
  const result = await store.maintenance()
  assert.equal(result.removedTemp, 1, 'only the stale temp file is removed')
  assert.equal(await readFile(join(directory, 'state.json'), 'utf8'), saved)
  assert.deepEqual((await readdir(directory)).sort(), [freshName, 'state.json', 'unrelated.tmp'])
})

async function restoreFirst(store) {
  const {backups: [backup], revision} = await store.stateBackups()
  return store.restoreStateBackup(backup.id, revision, backup.digest)
}

test('restore replaces optional fields and preserves the exact overwritten state for undo', async t => {
  const directory = temporaryDirectory(t)
  const store = new ComparisonStore(directory)
  await store.update(db => { db.runs.push(savedRun('older')) })
  await store.backupState()
  await store.update(db => {
    db.runs = [savedRun('current')]
    db.releasedGitCheckouts = {newer: {path: '/newer', repository: '/repo', commit: 'head', repositoryIdentity: 'repo', directoryIdentity: 'dir', fingerprint: 'newer'}}
    db.lastTaskWindowCount = 4
  })
  const current = await readFile(join(directory, 'state.json'), 'utf8')
  const {previousBackupId} = await restoreFirst(store)
  const restored = await store.readMetadata()
  assert.deepEqual(restored.runs.map(run => run.id), ['older'])
  assert.equal(restored.releasedGitCheckouts, undefined)
  assert.equal(restored.lastTaskWindowCount, undefined)
  const checkpointFile = JSON.parse(await readFile(join(store.stateBackupDirectory, previousBackupId), 'utf8'))
  assert.equal(Buffer.from(checkpointFile.base64, 'base64').toString(), current)
  const undo = await store.stateBackups()
  const checkpoint = undo.backups.find(item => item.id === previousBackupId)
  assert.equal(checkpoint.beforeRestore, true)
  await store.restoreStateBackup(checkpoint.id, undo.revision, checkpoint.digest)
  assert.equal(await readFile(join(directory, 'state.json'), 'utf8'), current)
})

test('restore rejects newer cross-process writes and a changed backup', async t => {
  const root = fixtureRoot(t)
  const data = dshWorkbenchData(join(root, 'cross-process'))
  const store = data.run(() => new ComparisonStore(undefined, {coordinateProcesses: true}))
  await store.update(db => { db.lastTaskWindowCount = 2 })
  await store.backupState()
  const preview = await store.stateBackups()
  const [backup] = preview.backups
  const fixture = fileURLToPath(new URL('./fixtures/write-comparison-store.mjs', import.meta.url))
  const child = spawn(process.execPath, [fixture, 'newer', join(root, 'started'), join(root, 'entered')], {
    env: {...process.env, DSH_HOME: join(root, 'cross-process')}, stdio: 'inherit',
  })
  assert.deepEqual(await once(child, 'exit'), [0, null])
  await assert.rejects(store.restoreStateBackup(backup.id, preview.revision, backup.digest), {code: 'stale-preview'})
  assert.ok((await store.readMetadata()).continuations.newer)
  const fresh = await store.stateBackups()
  await writeFile(join(store.stateBackupDirectory, backup.id), JSON.stringify(emptyComparisons()))
  await assert.rejects(store.restoreStateBackup(backup.id, fresh.revision, backup.digest), {code: 'stale-preview'})
  assert.ok((await store.readMetadata()).continuations.newer)
})

test('a failed checkpoint leaves current state unchanged', async t => {
  const directory = temporaryDirectory(t)
  const store = new ComparisonStore(directory)
  await store.update(db => { db.lastTaskWindowCount = 2 })
  await store.backupState()
  await store.update(db => { db.lastTaskWindowCount = 4 })
  t.mock.method(store, 'saveStateBackup', async () => { throw new Error('disk full') })
  await assert.rejects(restoreFirst(store), {code: 'unavailable'})
  assert.equal((await store.readMetadata()).lastTaskWindowCount, 4)
})

test('restore refuses to interrupt an operation that still needs to publish its state', async t => {
  const store = new ComparisonStore(temporaryDirectory(t))
  await store.update(db => { db.lastTaskWindowCount = 2 })
  await store.backupState()
  const preview = await store.stateBackups()
  const [backup] = preview.backups
  await store.withSnapshotActivity(async () => {
    await assert.rejects(store.restoreStateBackup(backup.id, preview.revision, backup.digest), {code: 'busy'})
    await store.update(db => { db.lastTaskWindowCount = 4 })
  })
  assert.equal((await store.readMetadata()).lastTaskWindowCount, 4)
})

test('restore preserves malformed on-disk state and rotates complete backups', async t => {
  const directory = temporaryDirectory(t)
  const store = new ComparisonStore(directory)
  await store.update(db => { db.lastTaskWindowCount = 2 })
  for (let index = 0; index < 10; index++) await store.backupState()
  const backupDir = store.stateBackupDirectory
  assert.equal((await readdir(backupDir)).length, 8)
  assert.equal((await store.stateBackups()).backups.length, 8)
  const malformed = Buffer.from([0x7b, 0xff])
  await writeFile(join(directory, 'state.json'), malformed)
  const {previousBackupId} = await restoreFirst(store)
  assert.equal((await store.readMetadata()).lastTaskWindowCount, 2)
  assert.deepEqual(Buffer.from(JSON.parse(await readFile(join(backupDir, previousBackupId), 'utf8')).base64, 'base64'), malformed)
  assert.equal((await readdir(backupDir)).length, 8)
  assert.equal((await store.stateBackups()).backups.length, 7)
})

test('orphan cleanup preserves live, unavailable, registered and rebuildable worktrees', async t => {
  const directory = temporaryDirectory(t)
  const root = dirname(directory)
  const repo = join(root, 'repository')
  await mkdir(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim()
  git('init', '-q', '-b', 'main', '--template=')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Initial')
  const commit = git('rev-parse', 'HEAD')
  const common = join(repo, '.git')
  const identity = await lstat(common, {bigint: true})
  const repositoryIdentity = createHash('sha256').update(JSON.stringify([common, String(identity.dev), String(identity.ino)])).digest('hex')
  const present = join(root, 'present')
  const registered = join(root, 'registered')
  await mkdir(present)
  git('worktree', 'add', '-qb', 'registered', registered)
  await rm(registered, {recursive: true})
  const released = join(root, 'released')
  git('worktree', 'add', '-qb', 'released', released)
  git('worktree', 'remove', released)
  const entry = (id, path) => ({id, routeId: id, sessionId: id, title: id, cwd: path, path, projectCwd: repo, runId: 'run-1'})
  const release = (id, path, branch) => ({repository: repo, path, branch, commit, repositoryIdentity, directoryIdentity: 'dir', fingerprint: id})
  const store = new ComparisonStore(directory)
  const returned = join(root, 'returned')
  await store.update(db => {
    db.projectWorktrees = [entry('present', present), entry('registered', registered),
      entry('unreachable', join(root, 'unmounted', 'checkout')), entry('returned', returned),
      entry('stale', join(root, 'stale-project'))]
    db.releasedGitCheckouts = {
      live: release('live', released, 'released'),
      detached: release('detached', join(root, 'detached'), undefined),
      stale: release('stale', join(root, 'stale-release'), 'absent'),
      dismissed: {...release('dismissed', join(root, 'dismissed'), 'absent'),
        dismissal: {runId: 'run-1', routeId: 'route-1'}, branchDeletion: {status: 'deleted', fingerprint: 'deleted'}},
    }
  })
  const health = await store.stateHealth()
  assert.deepEqual(health.orphanProjectWorktrees.map(item => item.id), ['returned', 'stale'])
  assert.deepEqual(health.orphanReleasedCheckouts.map(item => item.id), ['stale'])
  await mkdir(returned)
  await assert.rejects(store.forgetOrphans(health.token), {code: 'stale-preview'})
  const rechecked = await store.stateHealth()
  assert.deepEqual(await store.forgetOrphans(rechecked.token), {projectWorktrees: 1, releasedCheckouts: 1})
  const after = await store.readMetadata()
  assert.deepEqual(after.projectWorktrees.map(item => item.id), ['present', 'registered', 'unreachable', 'returned'])
  assert.deepEqual(Object.keys(after.releasedGitCheckouts), ['live', 'detached', 'dismissed'])
  assert.equal(git('rev-parse', 'refs/heads/released'), commit)
})
