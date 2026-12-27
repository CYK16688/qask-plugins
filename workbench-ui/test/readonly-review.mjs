import assert from 'node:assert/strict'
import test from 'node:test'
import { installTsLoader, uiModule } from '../../workbench-core/test/support/ts-loader.mjs'

await installTsLoader()
const { sendReadOnlyReview } = await import(uiModule('readonly-review.ts'))

function review({fresh = true, loseReply = false, failClose = false} = {}) {
  const calls = []
  const cwd = '/work'
  const run = {id: 'pair', entry: 'standalone', nativeWorkbench: true, chatOnly: true, layout: 'dual',
    sourceCwd: cwd, routes: ['one','two'].map(id => ({id, cwd, sessionId: id, dispatches: []}))}
  async function call(method, payload) {
    calls.push([method, payload])
    if (method === 'standalone.open') return fresh ? {...run, createdReview: true} : run
    if (method === 'get') return run
    if (method === 'workbench.close') {
      if (failClose) throw new Error('offline')
      return {status: 'removed'}
    }
    if (method === 'followup' && loseReply) throw new Error('unknown delivery')
    throw new Error(method)
  }
  const send = () => sendReadOnlyReview(call, () => true, 'request', cwd,
    [{provider: 'one', model: 'a'}, {provider: 'two', model: 'b'}], 'patch', undefined,
    async () => { if (!loseReply) throw new Error('patch changed') })
  return {calls, send}
}

test('a changed review closes only the two windows it just created and keeps the original error', async () => {
  for (const failClose of [false, true]) {
    const {calls, send} = review({failClose})
    await assert.rejects(send(), /patch changed/)
    assert.deepEqual(calls.map(([method]) => method), ['standalone.open', 'get', 'workbench.close'])
    assert.deepEqual(calls.at(-1)[1], {runId:'pair', sessionIds:['one', 'two']})
  }
})

test('a reused pair or an uncertain delivery never requests automatic removal', async () => {
  for (const options of [{fresh:false}, {loseReply:true}]) {
    const {calls, send} = review(options)
    await assert.rejects(send(), options.loseReply ? /unknown delivery/ : /patch changed/)
    assert.equal(calls.some(([method]) => method === 'workbench.close'), false)
  }
})
