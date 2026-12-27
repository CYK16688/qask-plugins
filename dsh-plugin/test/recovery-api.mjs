import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../lib/index.js'
import { dshWorkbenchData } from '../lib/workbench-data.js'

test('storage recovery rejects ordinary workbench API calls with a recovery error', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-recovery-api-'))
  t.after(() => rm(home, {recursive: true, force: true}))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })

  const data = dshWorkbenchData(home)
  await mkdir(join(data.paths.stateDirectory, '.qask-storage-domain-migrated'), {recursive: true})
  const routes = new Map()
  const disposers = []
  let closed = 0
  const ctx = {
    on() {},
    sessions: {flush() {}},
    sessionController: {resolveAgent() {}},
    modelController: {catalog() {}},
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    storageDomain: {
      async open() {
        return {
          global: {
            get: () => ({revision: '', raw: '', records: {}}),
            async set() { assert.fail('recovery mode must not write storage') },
          },
          async close() { closed++ },
        }
      },
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  await apply(ctx)
  t.after(async () => { for (const dispose of disposers.reverse()) await dispose() })
  assert.deepEqual([...routes.keys()], ['/qask/api', '/multipane/api'])

  async function call(prefix, method) {
    const route = routes.get(prefix)
    const request = [Buffer.from('{}')]
    request.method = 'POST'
    request.url = prefix + '/' + method
    request.headers = {}
    const response = {
      headersSent: false,
      writeHead(status) { this.status = status },
      end(body) { this.body = JSON.parse(body) },
    }
    await route.handler(request, response, {
      principal: {kind: 'owner'}, signal: new AbortController().signal,
    })
    return response
  }

  for (const [prefix, method] of [
    ['/qask/api', 'workbenches'],
    ['/multipane/api', 'notifications'],
    ['/qask/api', 'workbench.retired'],
    ['/qask/api', 'prepare'],
  ]) {
    const response = await call(prefix, method)
    assert.equal(response.status, 503)
    assert.equal(response.body.ok, false)
    assert.equal(response.body.error.code, 'state-recovery-required')
  }
  const backups = await call('/qask/api', 'state.backups')
  assert.equal(backups.status, 200, JSON.stringify(backups.body))
  assert.equal(backups.body.error, undefined)
  assert.equal(backups.body.value.recovery, 'missing')
})
