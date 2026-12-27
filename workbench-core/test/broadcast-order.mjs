import assert from 'node:assert/strict'
import {test} from 'node:test'
import {coreModule, installTsLoader} from './support/ts-loader.mjs'

await installTsLoader()
const {nativeDispatches} = await import(coreModule('comparison-helpers.ts'))
const dispatch = (id, phase) => ({id, requestId: id, text: id, phase})
const event = (id, seq) => ({seq, type: 'agent/inbox/spliced', data: {target: 'next-turn',
  inserted: [{id: 'msg-' + id, source: {kind: 'user', rpcId: id}, content: [{type:'text', text:id}]}]}})

test('refresh keeps an earlier cancelled reservation from hiding the latest queued broadcast', () => {
  const route = {dispatches: [dispatch('never-sent', 'cancelled'), dispatch('queued', 'queued')]}
  const events = [event('queued', 1)]
  const updated = nativeDispatches(route, events, true)
  assert.equal(updated.at(-1).id, 'queued')
  assert.equal(nativeDispatches({dispatches:updated}, events, true), undefined)
})

test('host order wins among delivered messages without displacing an outstanding reservation', () => {
  const route = {dispatches: [dispatch('b', 'queued'), dispatch('a', 'queued'), dispatch('c', 'not-sent')]}
  const updated = nativeDispatches(route, [event('a', 1), event('b', 2)], true)
  assert.deepEqual(updated.map(item => item.id), ['a','b','c'])
})
