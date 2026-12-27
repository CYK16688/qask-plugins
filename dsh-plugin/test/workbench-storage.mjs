import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { emptyComparisons } from '../lib/comparison-store.js'
import { dshWorkbenchData } from '../lib/workbench-data.js'
import { openDshWorkbenchStorage } from '../lib/workbench-storage.js'
import { savedRun, savedRoute } from './fixtures/persisted-comparison.mjs'
import { fixtureRoot, testWithWorkbenchData as test } from './fixtures/workbench-data.mjs'

function ownership(sessionId, runId, seedEnd = 0) {
  return {identity: {sessionId, runId, version: 2, sourceSessionId: 'source', atSeq: seedEnd - 1,
    mode: 'plan', cwd: '/project', repoRoot: '/project', sourceCwd: '/project', nativeWorkbench: true,
    instruction: '', testCommand: ''}, seedEnd, seedDigest: 'seed'}
}

const witness = {sessionId: 'session-a', headerCreatedAt: 1, callId: 'test', command: 'npm test',
  exitCode: 0, cwd: '/project', checkout: {root: '/project', repositoryIdentity: 'repo',
    branch: 'main', head: 'commit', contentFingerprint: 'hash'}}

function nativeStorage() {
  let durable
  let opened = false
  let failure
  let unreadable = false
  const ctx = {storageDomain: {async open(spec) {
    assert.equal(spec.name, 'qask_workbench')
    assert.equal(spec.layout, 'single')
    assert.equal(opened, false, 'DSH cannot open the same domain twice')
    if (unreadable) throw Object.assign(new Error('malformed medium'), {code: 'malformed-medium'})
    let memory = durable === undefined ? spec.global.initial : spec.global.schema.parse(durable)
    opened = true
    return {
      global: {
        get() { assert.ok(opened); return memory },
        async set(value) {
          assert.ok(opened)
          if (failure === 'before') { failure = undefined; throw new Error('storage write rejected') }
          durable = spec.global.schema.parse(JSON.parse(JSON.stringify(value)))
          if (failure === 'after') { failure = undefined; throw new Error('storage write acknowledgement lost') }
          memory = value
        },
      },
      async close() { opened = false },
    }
  }}}
  return {ctx, dropDomain: () => { durable = undefined }, fail: outcome => { failure = outcome },
    damageDomain: () => { unreadable = true },
    editRecords: change => change(durable.records)}
}

test('a changed DSH storage contract cannot initialize over an existing profile', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'host-contract'))
  let writes = 0, closed = 0
  for (const get of [undefined, () => Promise.resolve({}), () => Promise.reject(new Error('async read')), () => ({data: 'new format'})]) {
    const host = {storageDomain: {async open() {
      return {global: {get, set() { writes++ }}, async close() { closed++ }}
    }}}
    await assert.rejects(openDshWorkbenchStorage(host, data), /不兼容/)
  }
  assert.equal(writes, 0)
  assert.equal(closed, 4)
})

test('a new DSH profile enables autonomous launch before the first settings save', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'automatic-launch'))
  const storage = await openDshWorkbenchStorage(nativeStorage().ctx, data)
  t.after(() => storage.close())
  assert.equal((await storage.store.readToolAccess()).automatic, 'proactive')
  assert.equal((await storage.store.readSettings()).presets.length, 0)
})

test('an unchanged update preserves the revision and does not consume a pending write failure', async t => {
  const host = nativeStorage()
  const storage = await openDshWorkbenchStorage(host.ctx, dshWorkbenchData(join(fixtureRoot(t), 'no-op')))
  t.after(() => storage.close())
  const {store} = storage
  await store.update(db => { db.lastTaskWindowCount = 2 }, false, false)
  const {revision} = await store.stateBackups()
  host.fail('before')
  assert.equal(await store.update(db => db.lastTaskWindowCount, false, false), 2)
  assert.equal((await store.stateBackups()).revision, revision)
  await assert.rejects(store.update(db => { db.lastTaskWindowCount = 3 }, false, false), /storage write rejected/)
  assert.equal((await store.readMetadata()).lastTaskWindowCount, 2)
})

test('session lookups isolate model choices, parent history and continuation after ownership writes', async t => {
  const storage = await openDshWorkbenchStorage(nativeStorage().ctx, dshWorkbenchData(join(fixtureRoot(t), 'session-lookups')))
  t.after(() => storage.close())
  const {store} = storage
  await store.update(db => {
    db.runs.push(savedRun('parent', {sourceCwd: '/original'}),
      savedRun('child', {parentRunId: 'parent', entry: 'task', nativeWorkbench: true,
        routes: [savedRoute('mainline', {sessionId: 'child'}), savedRoute('helper')]}))
    db.continuations.child = {runId: 'child', routeId: 'helper', sessionId: 'helper'}
  }, false, false)
  const run = await store.readModelRun('helper', 'task')
  run.routes.length = 0
  const checkpoint = await store.readContinuation('child')
  checkpoint.sessionId = 'wrong'
  await storage.updateRecords(records => records.set('retired-run:old', true))
  assert.equal((await store.readOriginalRun('helper')).sourceCwd, '/original')
  assert.equal((await store.readContinuation('child')).sessionId, 'helper')
  assert.equal(await store.readModelRun('child', 'task'), undefined)
  assert.equal(await store.readModelRun('helper', 'standalone'), undefined)
  assert.deepEqual(await store.readRunIds(), new Set(['parent', 'child']))
})

test('notifications skip other sources and manual runs without reviving archived launches', async t => {
  const storage = await openDshWorkbenchStorage(nativeStorage().ctx, dshWorkbenchData(join(fixtureRoot(t), 'notify')))
  t.after(() => storage.close())
  const {store} = storage
  await store.update(db => {
    const tool = {trigger: 'tool', sourceSessionId: 'source'}
    db.runs.push(savedRun('older', tool), savedRun('latest', tool),
      savedRun('manual', {sourceSessionId: 'source'}), savedRun('other', {trigger: 'tool'}))
  }, false, false)
  const summary = await store.readNotification('source', undefined, true)
  assert.equal(summary.run.id, 'latest')
  assert.equal(summary.run.routes, undefined)
  const full = await store.readNotification('source', undefined, false)
  full.run.phase = 'cancelled'
  assert.equal((await store.readNotification('source', undefined, true)).run.phase, 'ready')
  assert.deepEqual(await store.readNotification('missing', 'previous', true), {run: undefined, cursor: 'previous'})
  await store.update(db => { db.runs[1].archivedAt = db.runs[1].createdAt }, false, false)
  assert.deepEqual(await store.readNotification('source', undefined, true), {run: undefined, cursor: 'latest'})
})

test('DSH imports historical state once and stores subsequent state and records together in its domain', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'storage-migration'))
  const original = { ...emptyComparisons(), lastTaskWindowCount: 3,
    runs: [savedRun('legacy')] }
  const path = join(data.paths.stateDirectory, 'state.json')
  await mkdir(data.paths.stateDirectory, {recursive: true})
  const raw = JSON.stringify(original)
  await writeFile(path, raw)

  const host = nativeStorage()
  let storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  assert.equal((await storage.store.readMetadata()).lastTaskWindowCount, 3)
  await assert.rejects(openDshWorkbenchStorage(host.ctx, data), /已有正在运行/)
  await Promise.all([
    storage.updateRecords(records => records.set('candidate:session-1', ownership('session-1', 'legacy'))),
    storage.store.update(db => { db.lastTaskWindowCount = 4 }, false, false),
    storage.updateRecords(records => records.set('candidate:session-2', ownership('session-2', 'legacy'))),
  ])
  await storage.store.update(db => { db.runs = [] }, false, false)
  assert.equal(storage.readRecord('retired-run:legacy'), true)
  assert.equal(await readFile(path, 'utf8'), raw, 'the original file is never written after import')
  await storage.close()
  await writeFile(path, '{broken: legacy file no longer participates}')

  storage = await openDshWorkbenchStorage(host.ctx, data)
  assert.equal((await storage.store.readMetadata()).lastTaskWindowCount, 4)
  assert.deepEqual((await storage.store.readMetadata()).runs, [])
  assert.equal(storage.readRecord('retired-run:legacy'), true)
  assert.deepEqual(storage.listRecords('candidate:').sort(([a], [b]) => a.localeCompare(b)), [
    ['candidate:session-1', ownership('session-1', 'legacy')], ['candidate:session-2', ownership('session-2', 'legacy')],
  ])
  await storage.close()
  host.dropDomain()
  storage = await openDshWorkbenchStorage(host.ctx, data)
  assert.equal(storage.recovery, 'missing')
  await assert.rejects(storage.store.readMetadata(), {code: 'state-recovery-required'})
})

test('DSH rejects malformed legacy state without retiring it or blocking a later valid migration', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'storage-malformed'))
  const path = join(data.paths.stateDirectory, 'state.json')
  await mkdir(data.paths.stateDirectory, {recursive: true})
  await writeFile(path, '{broken')
  const host = nativeStorage()
  await assert.rejects(openDshWorkbenchStorage(host.ctx, data), SyntaxError)
  assert.equal(await readFile(path, 'utf8'), '{broken')
  await writeFile(path, JSON.stringify({...emptyComparisons(), lastTaskWindowCount: 8}))
  const storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  assert.equal((await storage.store.readMetadata()).lastTaskWindowCount, 8)
})

test('DSH resolves unknown host write outcomes from durable state before authorizing reads', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'storage-uncertain'))
  const host = nativeStorage()
  const storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  host.fail('before')
  await assert.rejects(storage.updateRecords(records => records.set('candidate:no', true)), /rejected/)
  assert.equal(storage.readRecord('candidate:no'), undefined)
  host.fail('after')
  await storage.updateRecords(records => records.set('candidate:yes', {runId: 'run-1'}))
  const record = storage.readRecord('candidate:yes')
  assert.deepEqual(record, {runId: 'run-1'})
  record.runId = 'uncommitted change'
  assert.deepEqual(storage.readRecord('candidate:yes'), {runId: 'run-1'})
})

test('DSH records detached and removed candidates without erasing their native ownership', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'storage-retirement'))
  const {ctx} = nativeStorage()
  const storage = await openDshWorkbenchStorage(ctx, data)
  t.after(() => storage.close())
  const route = savedRoute('current', {priorAttempts: [{sessionId: 'prior'}]})
  await storage.store.update(db => { db.runs.push(savedRun('run-1', {routes: [route]})) }, false, false)
  await storage.updateRecords(records => {
    for (const sessionId of ['current', 'prior']) records.set('candidate:' + sessionId, ownership(sessionId, 'run-1'))
  })
  await storage.store.update(db => { db.runs[0].routes[0].detachedAt = 'now' }, false, false)
  assert.equal(storage.readRecord('retired-candidate:current'), true)
  assert.equal(storage.readRecord('retired-candidate:prior'), true)
  await storage.store.update(db => { delete db.runs[0].routes[0].detachedAt }, false, false)
  assert.equal(storage.readRecord('retired-candidate:current'), undefined)
  assert.equal(storage.readRecord('retired-candidate:prior'), undefined)
  await storage.store.update(db => { db.runs[0].routes[0].priorAttempts = [] }, false, false)
  assert.equal(storage.readRecord('retired-candidate:prior'), true)
  assert.deepEqual(storage.readRecord('candidate:prior'), ownership('prior', 'run-1'))
  assert.equal(storage.readRecord('retired-candidate:current'), undefined)
})

test('DSH restores workflow state without creating or reversing native retirements', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'state-restore'))
  const store = await openDshWorkbenchStorage(nativeStorage().ctx, data)
  t.after(() => store.close())
  await store.store.backupState()
  const [older] = (await store.store.stateBackups()).backups
  await store.store.update(db => { db.runs.push(savedRun('later')) }, false, false)
  await store.updateRecords(records => {
    records.set('retired-run:explicit', true)
    records.set('candidate:later', ownership('later', 'later'))
  })
  const {revision} = await store.store.stateBackups()
  const {previousBackupId} = await store.store.restoreStateBackup(older.id, revision, older.digest)
  assert.deepEqual((await store.store.readMetadata()).runs, [])
  assert.equal(store.readRecord('retired-run:later'), undefined)
  assert.equal(store.readRecord('retired-run:explicit'), true)
  assert.equal(store.readRecord('candidate:later').identity.runId, 'later')
  const undo = await store.store.stateBackups()
  const previous = undo.backups.find(backup => backup.id === previousBackupId)
  await store.store.restoreStateBackup(previous.id, undo.revision, previous.digest)
  assert.deepEqual((await store.store.readMetadata()).runs.map(run => run.id), ['later'])
  assert.equal(store.readRecord('retired-run:later'), undefined)
  assert.equal(store.readRecord('retired-run:explicit'), true)
})

test('DSH restores a lost domain from a complete backup and leaves legacy files untouched', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'lost-domain'))
  const host = nativeStorage()
  let storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  const legacy = JSON.stringify({...emptyComparisons(), lastTaskWindowCount: 2})
  const state = join(data.paths.stateDirectory, 'state.json')
  await writeFile(state, legacy)
  const backupDirectory = join(data.paths.stateDirectory, '..', 'state-backups')
  await mkdir(backupDirectory, {recursive: true})
  await writeFile(join(backupDirectory, 'state-old.json'), legacy)
  await storage.store.update(db => { db.lastTaskWindowCount = 4 }, false, false)
  await storage.updateRecords(records => {
    records.set('candidate:session-a', ownership('session-a', 'run-a'))
    records.set('retired-run:removed', true)
    records.set('test-witnesses:session-a', [witness])
  })
  await storage.store.backupState()
  await storage.close()
  host.dropDomain()
  storage = await openDshWorkbenchStorage(host.ctx, data)
  assert.equal(storage.recovery, 'missing')
  const {backups, revision} = await storage.store.stateBackups()
  const original = backups.find(item => item.id === 'state-old.json')
  const complete = backups.find(item => item.includesHostRecords && item.id !== original.id)
  await assert.rejects(storage.store.restoreStateBackup(original.id, revision, original.digest, true), {code: 'incomplete-backup'})
  assert.equal(await readFile(state, 'utf8'), legacy)
  assert.equal((await storage.store.restoreStateBackup(complete.id, revision, complete.digest)).previousBackupId, undefined)
  assert.equal(storage.recovery, 'restart')
  await storage.close()
  storage = await openDshWorkbenchStorage(host.ctx, data)
  assert.equal(storage.recovery, undefined)
  assert.equal((await storage.store.readMetadata()).lastTaskWindowCount, 4)
  assert.equal(storage.readRecord('candidate:session-a').identity.runId, 'run-a')
  assert.equal(storage.readRecord('retired-run:removed'), true)
  assert.deepEqual(storage.readRecord('test-witnesses:session-a'), [witness])
  assert.equal(await readFile(state, 'utf8'), legacy)
})

test('DSH can list backups despite a damaged storage medium and refuses to overwrite it', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'damaged-domain'))
  const host = nativeStorage()
  let storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  await storage.store.backupState()
  await storage.close()
  host.damageDomain()
  storage = await openDshWorkbenchStorage(host.ctx, data)
  assert.equal(storage.recovery, 'damaged')
  const {backups: [backup], revision} = await storage.store.stateBackups()
  assert.equal(backup.includesHostRecords, true)
  await assert.rejects(storage.store.restoreStateBackup(backup.id, revision, backup.digest), {code: 'state-recovery-required'})
})

test('DSH backfills missing candidates without overriding native evidence or undoing removals', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'ledger-restore'))
  const host = nativeStorage()
  let storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  await storage.store.update(db => { db.runs.push(savedRun('run-a', {routes: [savedRoute('a'), savedRoute('b')]})) }, false, false)
  await storage.updateRecords(records => {
    for (const sessionId of ['a', 'b']) records.set('candidate:' + sessionId, ownership(sessionId, 'run-a', 5))
  })
  await storage.store.backupState()
  const [backup] = (await storage.store.stateBackups()).backups
  await storage.close()
  host.editRecords(records => {
    delete records['candidate:a']
    records['candidate:b'].seedEnd = 7
  })
  storage = await openDshWorkbenchStorage(host.ctx, data)
  const restore = async () => storage.store.restoreStateBackup(backup.id, (await storage.store.stateBackups()).revision, backup.digest)
  await restore()
  assert.equal(storage.readRecord('candidate:a').seedEnd, 5)
  assert.equal(storage.readRecord('candidate:b').seedEnd, 7)
  await storage.store.update(db => { db.runs = [] }, false, false)
  const before = await storage.store.stateBackups()
  await assert.rejects(restore(), {code: 'retired-workbench'})
  assert.equal(storage.readRecord('retired-run:run-a'), true)
  assert.deepEqual((await storage.store.readMetadata()).runs, [])
  assert.deepEqual(await storage.store.stateBackups(), before)
})

test('DSH ownership callbacks cannot publish asynchronous mutations or leak their late rejection', async t => {
  const host = nativeStorage()
  const data = dshWorkbenchData(join(fixtureRoot(t), 'sync-records'))
  const storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  await assert.rejects(storage.updateRecords(async records => {
    records.set('candidate:bad', true)
    await gate
    throw Error('delayed callback error')
  }), /synchronous/)
  await storage.updateRecords(records => records.set('candidate:good', true))
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(storage.readRecord('candidate:bad'), undefined)
  assert.equal(storage.readRecord('candidate:good'), true)
})

test('a malformed candidate opens read-only recovery without overwriting the domain', async t => {
  const data = dshWorkbenchData(join(fixtureRoot(t), 'malformed-candidate'))
  const host = nativeStorage()
  let storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  await storage.store.backupState()
  await storage.close()
  host.editRecords(records => { records['candidate:one'] = null })
  storage = await openDshWorkbenchStorage(host.ctx, data)
  assert.equal(storage.recovery, 'damaged')
  assert.equal((await storage.store.stateBackups()).backups.length, 1)
  await assert.rejects(storage.store.readMetadata(), {code: 'state-recovery-required'})
  host.editRecords(records => assert.equal(records['candidate:one'], null))
})

test('new backups omit deleted adoption text and inherited copies on the deleted session, preserving live history', async t => {
  const {removeSessionRecords} = await import('../lib/workbench-records.js')
  const data = dshWorkbenchData(join(fixtureRoot(t), 'deleted-receipts'))
  const host = nativeStorage()
  let storage = await openDshWorkbenchStorage(host.ctx, data)
  t.after(() => storage.close())
  const receipt = {sessionId: 'one', requestId: 'adopted', cwd: '/project', text: 'DELETED_RESULT', headerCreatedAt: 1, seq: 2}
  await storage.updateRecords(records => {
    records.set('candidate:one', {...ownership('one', 'run'), inheritedAdoptions: [{...receipt, text: 'DELETED_INHERITED'}]})
    records.set('adoption:one', [receipt])
    records.set('adoption:shared', [{...receipt, sessionId: 'shared', text: 'LIVE_RESULT'}])
  })
  await storage.store.backupState()
  const [previous] = (await storage.store.stateBackups()).backups
  const bytes = id => readFile(join(storage.store.stateBackupDirectory, id), 'utf8')
  const original = await bytes(previous.id)
  assert.match(original, /DELETED_RESULT/)
  await removeSessionRecords(storage, 'one')
  await storage.close()
  storage = await openDshWorkbenchStorage(host.ctx, data)
  await storage.store.backupState()
  const next = (await storage.store.stateBackups()).backups.find(backup => backup.id !== previous.id)
  const latest = await bytes(next.id)
  assert.doesNotMatch(latest, /DELETED_RESULT|DELETED_INHERITED/)
  assert.match(latest, /LIVE_RESULT/)
  assert.match(latest, /retired-candidate:one/)
  assert.equal(await bytes(previous.id), original)
})
