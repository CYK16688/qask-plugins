import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {Worker} from 'node:worker_threads'
import {coreModule, installTsLoader} from './support/ts-loader.mjs'
import {generateStateSchema} from './support/generate-state-schema.mjs'
import {typescriptForBoundaryTests} from './support/module-boundaries.mjs'

await installTsLoader()
const {ComparisonStore, emptyComparisons, readComparisonState} = await import(coreModule('comparison-store.ts'))
const {createWorkbenchDataScope, workbenchProfileData} = await import(coreModule('data-home.ts'))
const {captureCommittedComparisonSnapshot, materializeComparisonSnapshot} = await import(coreModule('comparison-snapshot.ts'))
const {ComparisonProcessCoordination} = await import(coreModule('comparison-store-lock.ts'))

async function temporaryRoot(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qask-persistence-')))
  t.after(() => rm(root, {recursive: true, force: true}))
  return root
}
const run = (id, extra = {}) => ({id, taskId: id, sourceSessionId: id, sourceCwd: '/repo', createdAt: '2025-01-01',
  updatedAt: '2025-01-01', trigger: 'manual', phase: 'ready', question: 'fixture', mode: 'plan',
  attachments: [], includeUntracked: [], routes: [], ...extra})
const scopeAt = (root, name) => createWorkbenchDataScope({stateDirectory: join(root, name),
  snapshotVault: join(root, name + '-vault'), sessionDeletionDirectory: join(root, name + '-jobs')})

test('portable persisted shape matches the current durable TypeScript interfaces', async () => {
  assert.equal(await generateStateSchema(), await readFile(new URL('../src/comparison-state-shapes.ts', import.meta.url), 'utf8'))
})

test('recovery validates adoption cleanup jobs before scheduling them', () => {
  const db = emptyComparisons()
  const job = {integrationId: 'merge', token: 'cleanup', state: 'waiting', started: 1, attempts: 0}
  const saved = run('workbench', {adoptionCleanups: [job]})
  db.runs.push(saved)
  const reopen = () => readComparisonState(JSON.stringify(db))
  assert.deepEqual(reopen().runs[0].adoptionCleanups, [job])
  for (const invalid of [{}, [null], [{...job, state: 'unexpected'}], [{...job, started: 'today'}]]) {
    saved.adoptionCleanups = invalid
    assert.throws(reopen, /adoptionCleanups/)
  }
})

test('the store type rejects an async or occasionally asynchronous callback', async t => {
  const ts = await typescriptForBoundaryTests()
  const fixture = join(await temporaryRoot(t), 'transaction.mts')
  const module = fileURLToPath(new URL('../src/comparison-store.ts', import.meta.url))
  const hostModule = fileURLToPath(new URL('../../dsh-plugin/src/workbench-storage.ts', import.meta.url))
  // The DSH source is optional in a Pi-only distribution.
  const dsh = await readFile(hostModule).then(() => true, () => false)
  await writeFile(fixture, `import type {ComparisonStore} from ${JSON.stringify(module)}
    declare const store: ComparisonStore
    const result: Promise<number> = store.update(db => db.runs.length)
    // @ts-expect-error transactions must finish synchronously
    store.update(async db => db.runs.length)
    // @ts-expect-error a union containing a promise is also unsafe
    store.update(db => db.runs.length ? 1 : Promise.resolve(0))
    ${dsh ? `import type {DshWorkbenchStorage} from ${JSON.stringify(hostModule)}
    declare const host: DshWorkbenchStorage
    // @ts-expect-error ownership writes require synchronous callbacks
    host.updateRecords(async records => records.set('candidate', 1))` : ''}`)
  const program = ts.createProgram([fixture], {strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    allowImportingTsExtensions: true, noEmit: true})
  const errors = program.getSemanticDiagnostics(program.getSourceFile(fixture))
  assert.deepEqual(errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, '\n')), [])
})

test('rejects invalid live and backup states without overwriting good history or stripping extension fields', async t => {
  const store = new ComparisonStore(scopeAt(await temporaryRoot(t), 'state'))
  const route = {id: 'r', sessionId: 's', title: 'route', instruction: '', attempt: 1, phase: 'idle', dispatches: []}
  await store.update(db => db.runs.push(run('good', {extraField: {revision: 2}, routes: [route]})))
  const valid = await readFile(join(store.directory, 'state.json'), 'utf8')
  for (const change of [
    db => db.runs.push(null),
    db => db.runs.push(run('good')),
    db => { delete db.runs[0].routes },
    db => db.runs[0].routes.push(route),
    db => { db.runs[0].routes[0].result = {id: 'result', status: 'completed', replies: [null], tests: []} },
    db => { db.continuations.key = {runId: 'missing', routeId: 'r', sessionId: 's'} },
    db => { db.runs[0].routes[0].workspaceSnapshot = {committedSnapshotRef: 'bad'} },
    db => { db.runs[0].routes[0].dispatches = [null] },
  ]) {
    await assert.rejects(store.update(change))
    assert.equal(await readFile(join(store.directory, 'state.json'), 'utf8'), valid)
    const invalid = JSON.parse(valid)
    change(invalid)
    assert.throws(() => readComparisonState(JSON.stringify(invalid)))
  }
  assert.deepEqual((await store.readRun('good')).extraField, {revision: 2})
  await writeFile(join(store.directory, 'state.json'), JSON.stringify({...JSON.parse(valid), runs: [run('good'), null]}))
  await store.backupState()
  assert.deepEqual((await store.stateBackups()).backups, [])
  await assert.rejects(store.readRun('good'))
  assert.ok((await readFile(join(store.directory, 'state.json'), 'utf8')).includes('good'))
})

test('copied foreign envelopes and unbound inboxes cannot restore into a custom sibling scope', async t => {
  const root = await temporaryRoot(t)
  const [a,b] = ['A','B'].map(name => new ComparisonStore(scopeAt(root, name), {coordinateProcesses: true}))
  for (const [name, store] of [['A', a], ['B', b]]) {
    await store.update(db => db.runs.push(run(name)))
    await store.backupState()
  }
  const {backups: [foreign]} = await b.stateBackups()
  const {revision, backups: [own]} = await a.stateBackups()
  assert.notEqual(own.id, foreign.id)
  const inbox = join(root, 'state-backups')
  await writeFile(join(inbox, 'state-unbound.json'), JSON.stringify({...emptyComparisons(), runs: [run('unknown')]}))
  await writeFile(join(a.stateBackupDirectory, foreign.id), await readFile(join(b.stateBackupDirectory, foreign.id)))
  await assert.rejects(a.restoreStateBackup(foreign.id, revision, foreign.digest), {code: 'incomplete-backup'})
  assert.deepEqual((await a.stateBackups()).backups.map(b => b.id), [own.id])
  assert.equal((await a.readMetadata()).runs[0].id, 'A')
  for (let i = 0; i < 9; i++) await a.backupState()
  assert.equal((await a.stateBackups()).backups.length, 8)
  assert.deepEqual(await readFile(join(a.stateBackupDirectory, foreign.id)), await readFile(join(b.stateBackupDirectory, foreign.id)))
  // Canonical original profile layouts (including pre-Qask homes) can still
  // explicitly restore a legacy unbound JSON backup when no live state remains.
  const old = join(root, 'old-home', 'plugin-data', 'dsh-multipane', 'state-backups')
  await mkdir(old, {recursive: true})
  await writeFile(join(old, 'state-old.json'), JSON.stringify({...emptyComparisons(), runs: [run('history')]}))
  const migrated = new ComparisonStore(workbenchProfileData(join(root, 'old-home')))
  const preview = await migrated.stateBackups()
  assert.equal(preview.backups[0].legacyUnbound, true)
  await assert.rejects(migrated.restoreStateBackup('state-old.json', preview.revision, preview.backups[0].digest), {code: 'unbound-backup'})
  await migrated.restoreStateBackup('state-old.json', preview.revision, preview.backups[0].digest, true)
  assert.equal((await migrated.readMetadata()).runs[0].id, 'history')
})

test('backup pins a materializable snapshot through GC, rejects incomplete recovery, then expires and releases its objects', async t => {
  const root = await temporaryRoot(t)
  const scope = scopeAt(root, 'state')
  const repo = join(root, 'repo')
  await mkdir(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {stdio: 'pipe', encoding: 'utf8'}).trim()
  git('init', '--template=', '-b', 'main')
  await writeFile(join(repo, 'fixture'), 'backup-only contents\n')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'backup')
  await scope.run(async () => {
    const store = new ComparisonStore(scope, {coordinateProcesses: true})
    const snapshot = await captureCommittedComparisonSnapshot(repo)
    await store.update(db => db.runs.push(run('retained', {snapshot, snapshotId: snapshot.id})))
    await store.backupState()
    const {backups: [backup]} = await store.stateBackups()
    await store.update(db => { db.runs = [] }, true)
    await store.maintainSnapshots()
    const path = join(store.directory, 'state.json')
    const before = await readFile(path, 'utf8')
    const preview = await store.stateBackups()
    const vault = scope.paths.snapshotVault
    git('--git-dir=' + join(vault, 'sha1.git'), 'repack', '-ad')
    for (const dependency of [join(vault, 'snapshots', snapshot.id + '.json'), join(vault, 'sha1.git', 'objects', 'pack')]) {
      await rename(dependency, dependency + '.offline')
      assert.ok(!(await store.stateBackups()).backups.some(b => b.id === backup.id), dependency)
      await assert.rejects(store.restoreStateBackup(backup.id, preview.revision, backup.digest), {code: 'incomplete-backup'})
      assert.equal(await readFile(path, 'utf8'), before)
      await rename(dependency + '.offline', dependency)
    }
    await store.restoreStateBackup(backup.id, preview.revision, backup.digest)
    const recovered = await store.readRun('retained')
    const checkout = await materializeComparisonSnapshot(recovered.snapshot, 'check')
    assert.equal(await readFile(join(checkout.cwd, 'fixture'), 'utf8'), 'backup-only contents\n')
    await rm(join(vault, 'routes', snapshot.id), {recursive: true})
    await store.update(db => { db.runs = [] }, true)
    await store.maintainSnapshots()
    assert.deepEqual((await store.readMetadata()).releasedSnapshots, [snapshot.id])
    for (let i = 0; i < 8; i++) await store.backupState()
    await store.maintainSnapshots()
    assert.equal((await store.readMetadata()).releasedSnapshots, undefined)
    await assert.rejects(readFile(join(vault, 'snapshots', snapshot.id + '.json')), {code: 'ENOENT'})
    assert.throws(() => git('--git-dir=' + join(vault, 'sha1.git'), 'cat-file', '-e', snapshot.commit))
    assert.equal(git('rev-parse', 'HEAD'), snapshot.commit)
  })
})

test('rejects callbacks returning delayed rejections before publication and can immediately transact again', async t => {
  const store = new ComparisonStore(scopeAt(await temporaryRoot(t), 'state'), {coordinateProcesses: true})
  await store.update(db => { db.lastTaskWindowCount = 2 })
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  await assert.rejects(store.update(async db => { db.lastTaskWindowCount = 4; await gate; throw Error('late') }), /synchronous/)
  assert.equal((await store.readMetadata()).lastTaskWindowCount, 2)
  await store.update(db => { db.lastTaskWindowCount++ })
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await store.readMetadata()).lastTaskWindowCount, 3)
})

test('worker thread lease acquisitions fail before announcement and the live parent remains usable', async t => {
  const directory = await temporaryRoot(t)
  const loader = new URL('./support/ts-loader.mjs', import.meta.url).href
  const script = `import {parentPort} from 'node:worker_threads'
    import {installTsLoader, coreModule} from ${JSON.stringify(loader)}
    await installTsLoader()
    const {ComparisonProcessCoordination} = await import(coreModule('comparison-store-lock.ts'))
    const lock = new ComparisonProcessCoordination(${JSON.stringify(directory)})
    const results = await Promise.allSettled([lock.tryExclusive(), lock.tryMaintenance(() => 1),
      lock.withOperation('write', () => 1), lock.withOperation('activity', () => 1)])
    parentPort.postMessage(results.map(r => r.reason?.message))
    setInterval(() => {}, 1000)`
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(script)))
  try {
    const [errors] = await once(worker, 'message', {signal: AbortSignal.timeout(5000)})
    assert.deepEqual(errors, Array(4).fill('Workbench leases require the Node main thread'))
    assert.deepEqual(await readdir(directory), [])
  } finally { await worker.terminate() }
  assert.deepEqual(await new ComparisonProcessCoordination(directory).tryMaintenance(async () => 42), {value: 42})
})

test('an intact manifest and commit cannot restore a corrupt private blob', async t => {
  const {deflateSync} = await import('node:zlib')
  const {captureComparisonSnapshot} = await import(coreModule('comparison-snapshot.ts'))
  const root = await temporaryRoot(t)
  const scope = scopeAt(root, 'state')
  const repo = join(root, 'checkout')
  await mkdir(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {stdio: 'pipe'})
  git('init', '--template=', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'base')
  await writeFile(join(repo, 'dirty'), 'abc')
  await scope.run(async () => {
    const snapshot = await captureComparisonSnapshot(repo, {includeUntracked: ['dirty']})
    const store = new ComparisonStore(scope)
    await store.update(db => db.runs.push(run('saved', {snapshot, snapshotId: snapshot.id})))
    await store.backupState()
    const saved = (await store.stateBackups()).backups[0]
    await store.update(db => { db.runs = [] }, true)
    const {revision} = await store.stateBackups()
    const [blob] = snapshot.files
    const path = join(scope.paths.snapshotVault, 'sha1.git', 'objects', blob.oid.slice(0, 2), blob.oid.slice(2))
    await rm(path)
    for (const damage of ['missing', 'wrong bytes at the correct name and size']) {
      if (damage !== 'missing') await writeFile(path, deflateSync(Buffer.from('blob 3\0bad')))
      await assert.rejects(store.restoreStateBackup(saved.id, revision, saved.digest), {code: 'incomplete-backup'}, damage)
      assert.equal((await store.stateBackups()).revision, revision)
      assert.deepEqual((await store.readMetadata()).runs, [])
    }
  })
})

test('file-backed snapshot, state, backup, restore and collection survive writer SIGKILL at publication boundaries',
  {skip: process.platform === 'win32'}, async t => {
    const {spawn} = await import('node:child_process')
    const {createInterface} = await import('node:readline')
    const root = await temporaryRoot(t)
    const fixture = fileURLToPath(new URL('./fixtures/storage-interruption.mjs', import.meta.url))
    for (const point of ['first-ack', 'object-linked', 'manifest-linked', 'state-staged', 'state-renamed', 'capture-ack',
      'backup-renamed', 'restore-before-live', 'restore-renamed', 'restore-ack', 'gc-object-unlinked', 'gc-manifest-unlinked', 'gc-ack']) {
      await t.test(point, async () => {
        const directory = join(root, point)
        execFileSync(process.execPath, [fixture, 'seed', directory, point], {stdio: 'pipe'})
        const child = spawn(process.execPath, [fixture, 'cut', directory, point], {stdio: ['ignore', 'pipe', 'pipe']})
        const exit = once(child, 'exit')
        const lines = createInterface({input: child.stdout})
        let stderr = ''
        child.stderr.on('data', data => { stderr += data })
        try {
          const ready = await Promise.race([once(lines, 'line', {signal: AbortSignal.timeout(20000)}),
            exit.then(() => { throw Error('Missing checkpoint ' + point + ': ' + stderr) })])
          assert.deepEqual(ready, ['READY ' + point])
        } finally {
          child.kill('SIGKILL')
          lines.close()
        }
        assert.deepEqual(await exit, [null, 'SIGKILL'])
        execFileSync(process.execPath, [fixture, 'verify', directory, point, 'sigkill'], {stdio: 'pipe'})
      })
    }
  })

test('failed publication barriers preserve live state and leave collection retryable', {skip: process.platform === 'win32'}, async t => {
  const root = await temporaryRoot(t)
  const fixture = fileURLToPath(new URL('./fixtures/storage-interruption.mjs', import.meta.url))
  for (const point of ['capture-sync-failure', 'restore-sync-failure', 'gc-sync-failure']) {
    const directory = join(root, point)
    execFileSync(process.execPath, [fixture, 'seed', directory, point], {stdio: 'pipe'})
    execFileSync(process.execPath, [fixture, 'reject', directory, point], {stdio: 'pipe'})
  }
})

test('snapshot recovery creates private Git metadata under a group or world writable login umask',
  {skip: process.platform === 'win32'}, async t => {
    const root = await temporaryRoot(t)
    const fixture = fileURLToPath(new URL('./fixtures/storage-interruption.mjs', import.meta.url))
    for (const mask of ['0002', '0000']) {
      const directory = join(root, mask)
      const runFixture = action => execFileSync('/bin/sh', ['-c', 'umask "$1"; shift; exec "$@"', 'fixture', mask,
        process.execPath, fixture, action, directory, 'state-renamed'], {stdio: 'pipe'})
      runFixture('seed')
      const sourceMetadata = join(directory, 'repository', '.git')
      const originalMode = (await stat(sourceMetadata)).mode
      assert.ok(originalMode & 0o020)
      runFixture('verify')
      const vault = join(directory, 'nested', 'profile', 'vault')
      const metadata = join(vault, 'routes', 'original', 'recover', 'worktree', '.git')
      for (const gitDir of [join(vault, 'sha1.git'), metadata]) {
        for (const name of ['', 'HEAD', 'config', 'refs', 'objects']) {
          assert.equal((await stat(join(gitDir, name))).mode & 0o077, 0, join(gitDir, name))
        }
      }
      assert.equal((await stat(sourceMetadata)).mode, originalMode)
      // An already published directory has to pass the ownership check on every reopen.
      await chmod(metadata, 0o775)
      assert.throws(() => runFixture('verify'), /unexpected path or ownership/)
      assert.equal((await stat(metadata)).mode & 0o777, 0o775)
    }
  })

test('GC retries a restored release manifest whose commit is gone and stays closed on missing retained roots', async t => {
  const root = join(await temporaryRoot(t), 'profile')
  const fixture = fileURLToPath(new URL('./fixtures/storage-interruption.mjs', import.meta.url))
  execFileSync(process.execPath, [fixture, 'seed', root, 'gc-ack'])
  const profile = join(root, 'nested', 'profile')
  const vault = join(profile, 'vault')
  const scope = createWorkbenchDataScope({stateDirectory: join(profile, 'state'), snapshotVault: vault,
    sessionDeletionDirectory: join(profile, 'jobs')})
  const store = new ComparisonStore(scope)
  const manifest = join(vault, 'snapshots', 'garbage.json')
  const raw = await readFile(manifest)
  const original = JSON.parse(await readFile(join(vault, 'snapshots', 'original.json'), 'utf8'))
  const retained = join(vault, 'sha1.git', 'objects', original.commit.slice(0, 2), original.commit.slice(2))
  await rename(retained, retained + '.offline')
  await store.maintainSnapshots()
  assert.deepEqual((await store.readMetadata()).releasedSnapshots, ['garbage'])
  assert.deepEqual(await readFile(manifest), raw)
  await rename(retained + '.offline', retained)
  await store.maintainSnapshots()
  assert.equal((await store.readMetadata()).releasedSnapshots, undefined)
  // ext4 replayed the old manifest and queue after the object/ref deletion was durable.
  await writeFile(manifest, raw)
  await store.update(db => { db.releasedSnapshots = ['garbage'] })
  await store.maintainSnapshots()
  assert.equal((await store.readMetadata()).releasedSnapshots, undefined)
  await assert.rejects(readFile(manifest), {code: 'ENOENT'})
  assert.equal((await store.readRun('original')).snapshot.commit, original.commit)
})

test('GC recovers a partially unlinked exclusive pack and preserves independent and retained packs', async t => {
  const root = join(await temporaryRoot(t), 'profile')
  const fixture = fileURLToPath(new URL('./fixtures/storage-interruption.mjs', import.meta.url))
  execFileSync(process.execPath, [fixture, 'seed', root, 'gc-ack'])
  const profile = join(root, 'nested', 'profile')
  const vault = join(profile, 'vault')
  const archive = join(vault, 'sha1.git')
  const objects = join(archive, 'objects')
  const scope = createWorkbenchDataScope({stateDirectory: join(profile, 'state'), snapshotVault: vault,
    sessionDeletionDirectory: join(profile, 'jobs')})
  const store = new ComparisonStore(scope)
  const graph = async id => JSON.parse(await readFile(join(vault, 'snapshots', id + '.json'), 'utf8'))
  const git = (args, input) => execFileSync('git', ['-C', archive, ...args], {encoding: 'utf8', input}).trim()
  const pack = async (oids, dropIndex, dropPayload = false) => {
    const prefix = join(objects, 'pack', 'pack')
    const hash = git(['pack-objects', prefix], oids.join('\n') + '\n')
    for (const oid of oids) await rm(join(objects, oid.slice(0, 2), oid.slice(2)), {force: true})
    if (dropIndex) await rm(prefix + '-' + hash + '.idx')
    if (dropPayload) await rm(prefix + '-' + hash + '.pack')
    return prefix + '-' + hash
  }
  const original = await graph('original'), garbage = await graph('garbage')
  const held = await pack(git(['rev-list', '--objects', '--no-object-names', original.commit]).split('\n'), false)
  const retired = await pack(git(['rev-list', '--objects', '--no-object-names', garbage.commit, '^' + original.commit]).split('\n'), true)
  const unrelatedBlob = git(['hash-object', '-w', '--stdin'], 'independent\n')
  const unrelated = await pack([unrelatedBlob], true)
  const indexOnly = await pack([git(['hash-object', '-w', '--stdin'], 'old sidecar\n')], false, true)
  const preserved = [held + '.pack', held + '.idx', unrelated + '.pack', indexOnly + '.idx']
  const contents = await Promise.all(preserved.map(path => readFile(path)))
  await store.maintainSnapshots()
  assert.equal((await store.readMetadata()).releasedSnapshots, undefined)
  await assert.rejects(readFile(retired + '.pack'), {code: 'ENOENT'})
  await assert.rejects(readFile(unrelated + '.idx'), {code: 'ENOENT'})
  assert.deepEqual(await Promise.all(preserved.map(path => readFile(path))), contents)
  const {verifySnapshotForRestore} = await import(coreModule('comparison-snapshot.ts'))
  await scope.run(() => verifySnapshotForRestore('original'))
})
