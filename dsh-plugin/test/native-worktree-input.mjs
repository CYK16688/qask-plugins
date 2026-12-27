import assert from 'node:assert/strict'
import {test} from 'node:test'
import {installNativeWorktreeSkills, installNativeWorktreeReferences} from '../lib/native-worktree-input.js'

test('slash queries share preparation and cache ready bindings, with expiry and retry on failure', async t => {
  t.mock.timers.enable({apis: ['Date']})
  const querySignal = new AbortController().signal
  let source
  let ctx = {}
  let count = 0
  let resolve
  const deferred = new Promise(done => { resolve = done })
  let prepare = () => deferred
  const install = installNativeWorktreeSkills({
    registerSource(value) { source = value; return () => {} },
    sessionOf: () => ({menu: {getSnapshot: () => ({groups: []})}}),
  }, () => ({ctx}), () => { count++; return prepare() }, {
    skills: {list: async () => ({ok: true, value: {skills: [{name: 'review'}]}})},
  })
  t.after(install)
  const query = (query, signal = querySignal) => source.candidates({sessionId: 'session'}, {query, signal})
  const first = new AbortController()
  const obsolete = query('', first.signal)
  const current = query('r')
  first.abort()
  await assert.rejects(obsolete, {name: 'AbortError'})
  resolve(false)
  assert.deepEqual(await current, [])
  assert.deepEqual(await query('re'), [])
  assert.equal(count, 1)

  ctx = {}
  prepare = async () => true
  assert.deepEqual(await query('rev'), [{name: 'review'}])
  assert.deepEqual(await query('review'), [{name: 'review'}])
  assert.equal(count, 2)

  t.mock.timers.tick(15_001)
  prepare = async () => { throw new Error('offline') }
  assert.deepEqual(await query('review'), [])
  prepare = async () => false
  assert.deepEqual(await query('review'), [{name: 'review'}])
  assert.equal(count, 4)
})

test('explicit @ restores once and refreshes the original DSH menu only while the same session is active', async () => {
  let source, complete, refreshes = 0, starts = 0
  let ctx = {}
  const dispose = installNativeWorktreeReferences({
    registerSource(value) { source = value; return () => { source = undefined } },
    sessionOf(key) { assert.equal(key, ctx); return {refreshOpenMenu() { refreshes++ }} },
  }, () => ({ctx}), () => {
    starts++
    return new Promise(resolve => { complete = resolve })
  })
  assert.equal(source.trigger, '@')
  assert.equal(starts, 0)
  const query = (signal = new AbortController().signal) => source.candidates({sessionId: 'one'}, {signal})
  const previous = new AbortController()
  const obsolete = query(previous.signal)
  previous.abort()
  const latest = query()
  assert.equal(starts, 1)
  complete(true)
  assert.deepEqual(await Promise.all([obsolete, latest]), [[], []])
  assert.equal(refreshes, 1)
  const existing = query()
  complete(false)
  await existing
  const switched = query()
  ctx = {}
  complete(true)
  await switched
  const closed = query()
  dispose()
  complete(true)
  await closed
  assert.equal(refreshes, 1)
  assert.equal(source, undefined)
})
