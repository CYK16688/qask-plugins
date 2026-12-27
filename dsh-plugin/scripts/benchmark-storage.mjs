// Measure the plugin's store with JSON serialization, excluding Desktop's physical domain I/O.
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {ComparisonService} from '../lib/comparison.js'
import {openDshWorkbenchStorage} from '../lib/workbench-storage.js'
import {dshWorkbenchData} from '../lib/workbench-data.js'
import {savedRun, savedRoute} from '../test/fixtures/persisted-comparison.mjs'

async function medianMs(operation) {
  const samples = []
  for (let i = 0; i < 11; i++) {
    const start = performance.now()
    await operation(i)
    samples.push(performance.now() - start)
  }
  return +samples.sort((a,b) => a-b)[5].toFixed(3)
}

async function measure(runs) {
  const root = await mkdtemp(join(tmpdir(), 'qask-storage-'))
  let json, storage
  const data = dshWorkbenchData(root)
  const ctx = {storageDomain: {async open({global}) {
    let value = json ? global.schema.parse(JSON.parse(json)) : global.initial
    return {global: {
      get: () => value,
      async set(next) {
        json = JSON.stringify(next)
        value = global.schema.parse(JSON.parse(json))
      },
    }, async close() {}}
  }}}
  try {
    storage = await openDshWorkbenchStorage(ctx, data)
    await storage.store.update(db => {
      db.runs = Array.from({length:runs}, (_, i) => savedRun('run-' + i, {
        trigger: 'tool', question: 'x'.repeat(4096), routes: [savedRoute('a-' + i), savedRoute('b-' + i)],
      }))
    }, false, false)
    const service = new ComparisonService(ctx, {store: storage.store, storage})
    const notifyMs = await medianMs(async () => {
      const summary = await service.notifications('run-0', undefined, true)
      assert.equal(summary.run.id, 'run-0')
    })
    const ownershipMs = await medianMs(async i => {
      await storage.updateRecords(records => records.set('retired-run:sample', i % 2 === 0 ? true : undefined))
      await storage.store.readSettings()
    })
    const idsMs = await medianMs(async () => assert.equal((await storage.store.readRunIds()).size, runs))
    const noopMs = await medianMs(() => storage.store.update(() => {}, false, false))
    const medianSaveMs = await medianMs(i =>
      storage.store.update(db => { db.lastTaskWindowCount = 2 + i % 2 }, false, false))
    await storage.close()
    const start = performance.now()
    storage = await openDshWorkbenchStorage(ctx, data)
    assert.equal((await storage.store.readMetadata()).runs.length, runs)
    return {runs, bytes:Buffer.byteLength(json), notifyMs, ownershipMs, idsMs, noopMs, medianSaveMs,
      reopenMs:+(performance.now() - start).toFixed(1)}
  } finally {
    await storage?.close()
    await rm(root, {recursive:true, force:true})
  }
}

for (const runs of [10, 100, 1000]) console.log(await measure(runs))
