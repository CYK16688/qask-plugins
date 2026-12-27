import assert from 'node:assert/strict'
import {test} from 'node:test'
import {coreModule, installTsLoader} from './support/ts-loader.mjs'

await installTsLoader()
const {AdoptionCleanupQueue} = await import(coreModule('adoption-cleanup-queue.ts'))

for (const state of ['done', 'blocked']) {
  test('failed ' + state + ' write retries the result without running cleanup again', async t => {
    t.mock.timers.enable({apis:['setTimeout']})
    let job = {token:'first', integrationId:'merge', state:'waiting', started:Date.now(), attempts:0}
    let writes = 0, removals = 0, task
    const queue = new AdoptionCleanupQueue({
      exclusive: (_, work) => task = work(),
      read: async () => ({adoptionCleanups:[job]}),
      remove: async () => {
        removals++
        return state === 'done' ? {removed:['a'], branchesDeleted:['a'], kept:[]} : {removed:[], kept:[{reason:'busy'}]}
      },
      remaining: async () => 'tree',
      save: async (_, result) => {
        if (++writes <= 2) throw new Error('store offline')
        job = result
      },
    })
    t.after(() => queue.dispose())
    await assert.rejects(queue.finish('id', job), /store offline/)
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(10000)
      await task?.catch(() => {})
    }
    assert.equal(job.state, state)
    assert.equal(removals, 1)
  })
}

test('expired cleanup checks the remaining checkout without resuming deletion', async () => {
  for (const remaining of ['none', 'branch', 'tree']) {
    let removed = false
    const queue = new AdoptionCleanupQueue({
      remove: async () => { removed = true },
      remaining: async () => remaining,
      save: async () => {},
    })
    const job = await queue.finish('id', {token:'first', integrationId:'merge', state:'waiting', started:1, attempts:0})
    assert.equal(removed, false)
    assert.equal(job.state, remaining === 'none' ? 'done' : 'blocked')
    assert.equal(Boolean(job.branchOnly), remaining !== 'tree')
  }
})

test('a suspended result never overwrites a newer cleanup request', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const job = {token:'first', integrationId:'merge', state:'waiting', started:Date.now(), attempts:0}
  let writes = 0, task
  const queue = new AdoptionCleanupQueue({
    exclusive: (_, work) => task = work(),
    read: async () => ({adoptionCleanups:[{...job, token:'second'}]}),
    remove: async () => ({removed:['a'], branchesDeleted:['a'], kept:[]}),
    save: async () => {
      writes++
      throw new Error('store offline')
    },
  })
  t.after(() => queue.dispose())
  await assert.rejects(queue.finish('id', job), /store offline/)
  t.mock.timers.tick(10000)
  await task
  assert.equal(writes, 1)
})
