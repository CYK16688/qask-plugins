import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { CANDIDATE_RECORD_PREFIX, listRecoveredWorkbenches } from '../lib/workbench-reconciliation.js'

const project = resolve('example-project')
const checkout = resolve('example-checkout')

function fixture() {
  const records = new Map()
  const nativeIdentities = new Map()
  const catalogue = []
  const runs = []
  const archived = []
  const observed = []
  const add = (id, runId, {createdAt = 1, seedComplete = true, sourceCwd = project, identity: extra, header} = {}) => {
    const identity = {version: 2, runId, sessionId: id, sourceSessionId: 'parent', atSeq: -1,
      cwd: checkout, repoRoot: checkout, sourceCwd, mode: 'plan', nativeWorkbench: true, ...extra}
    const record = {identity, headerCreatedAt: seedComplete ? createdAt : undefined, seedEnd: 2, seedDigest: 'saved-seed'}
    const entry = {header: {id, cwd: checkout, isSeeded: true, createdAt, ...header}}
    records.set(CANDIDATE_RECORD_PREFIX + id, record)
    nativeIdentities.set(id, identity)
    catalogue.push(entry)
    return entry
  }
  const storage = {
    store: {async readRunIds() { return new Set(runs.map(run => run.id)) }},
    readRecord: key => records.get(key),
    listRecords: prefix => [...records].filter(([key]) => key.startsWith(prefix)),
  }
  const ctx = {sessionPersistence: {async list() { return [...catalogue] }}, workspaceRegistry: {archivedSessionIds: archived}}
  const native = {async readOwnedCandidate(id) { observed.push(id); return nativeIdentities.get(id) }}
  return {records, nativeIdentities, catalogue, runs, archived, observed, add, storage, ctx, native}
}

test('read-only reconciliation groups only durably owned native workbench sessions with matching saved headers', async () => {
  const {records, nativeIdentities, catalogue, runs, archived, observed, add, storage, ctx, native} = fixture()
  add('second', 'lost', {createdAt: 3})
  add('first', 'lost', {createdAt: 2})
  archived.push('second')

  runs.push({id: 'already-known'})
  add('normal', 'already-known')
  records.set('retired-run:forgotten', true)
  add('disposed', 'forgotten')
  records.set('retired-candidate:detached', true)
  add('detached', 'lost')
  add('pending', 'lost', {seedComplete: false})
  add('wrong-incarnation', 'lost', {header: {createdAt: 50}})
  add('wrong-directory', 'lost', {header: {cwd: project}})
  add('child', 'lost', {header: {origin: 'subagent'}})
  add('bad-seed', 'lost')
  nativeIdentities.delete('bad-seed')
  add('unpersisted', 'lost')
  catalogue.pop()
  catalogue.push(add('ambiguous', 'lost'))
  add('legacy-plan', 'old', {identity: {nativeWorkbench: undefined}})
  catalogue.push({header: {id: 'legacy-or-unowned', cwd: checkout, createdAt: 1, isSeeded: true}})
  const before = structuredClone(records)

  const recovered = await listRecoveredWorkbenches(ctx, storage, native)
  assert.deepEqual(recovered, [{id: 'lost', sourceCwd: project, members: [
    {sessionId: 'first', createdAt: 2, archived: false}, {sessionId: 'second', createdAt: 3, archived: true},
  ]}])
  assert.deepEqual(observed, ['second', 'first', 'bad-seed'])
  assert.deepEqual(records, before)
  assert.deepEqual(runs, [{id: 'already-known'}])
})

test('reconciliation rechecks storage after reading host history so concurrent restores and removals cannot reappear', async () => {
  const {records, nativeIdentities, runs, add, storage, ctx} = fixture()
  add('restoring', 'restored')
  add('retiring', 'removed')
  add('replacing', 'lost')
  add('stable', 'lost')
  const native = {async readOwnedCandidate(id) {
    if (id === 'restoring') runs.push({id: 'restored'})
    if (id === 'retiring') records.set('retired-run:removed', true)
    if (id === 'replacing') {
      const key = CANDIDATE_RECORD_PREFIX + id
      records.set(key, {...records.get(key), seedDigest: 'replacement'})
    }
    return nativeIdentities.get(id)
  }}
  assert.deepEqual(await listRecoveredWorkbenches(ctx, storage, native), [{id: 'lost', sourceCwd: project,
    members: [{sessionId: 'stable', createdAt: 1, archived: false}]}])
})

test('recovered continuations preserve sessions without guessing a project or archive state', async () => {
  const {add, storage, ctx, native} = fixture()
  add('earlier', 'lost')
  add('later', 'lost', {sourceCwd: checkout, createdAt: 2})
  delete ctx.workspaceRegistry
  assert.deepEqual(await listRecoveredWorkbenches(ctx, storage, native), [{id: 'lost', members: [
    {sessionId: 'earlier', createdAt: 1}, {sessionId: 'later', createdAt: 2},
  ]}])
  await assert.rejects(listRecoveredWorkbenches({}, storage, native), {code: 'unavailable', status: 503})
})
