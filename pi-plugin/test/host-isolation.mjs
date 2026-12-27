import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startWorkbench } from '../dist/server.mjs'

test('Pi keeps settings and histories in its explicit dataDir even when DSH_HOME is set', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qask-host-isolation-'))
  const oldHome = process.env.DSH_HOME
  const decoy = join(directory, 'other-host')
  const protectedDirectory = join(decoy, 'plugin-data', 'dsh-multipane', 'comparisons')
  await mkdir(protectedDirectory, { recursive: true })
  const protectedFile = join(protectedDirectory, 'state.json')
  const sentinel = JSON.stringify({ version: 1, settings: { automatic: 'manual', defaultPresetId: '', presets: [], stopOthersOnSelect: false },
    runs: [], continuations: {}, preserved: 'must stay byte-for-byte identical' })
  await writeFile(protectedFile, sentinel)
  process.env.DSH_HOME = decoy
  let host
  t.after(async () => {
    await host?.close()
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    await rm(directory, { recursive: true, force: true })
  })
  const dataDir = join(directory, 'pi')
  const agentDir = join(directory, 'agent')
  await mkdir(agentDir)
  host = await startWorkbench({ dataDir, agentDir })
  const token = (await (await fetch(host.url)).text()).match(/name="qask-token" content="([^"]+)"/)[1]
  function request(path, body = {}) {
    return fetch(new URL(path, host.url), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-qask-token': token }, body: JSON.stringify(body),
    })
  }
  async function core(path, body = {}) {
    const reply = await (await request(path, body)).json()
    assert.equal(reply.ok, true, JSON.stringify(reply))
    return reply.value
  }
  const settings = await core('qask/api/settings.get')
  assert.equal(settings.automatic, 'explicit')
  for (const path of ['qask/api/settings.get', 'qask/api/comparison.settings.get', 'multipane/api/comparison.settings.get']) {
    const unauthorized = await fetch(new URL(path, host.url), {method: 'POST'})
    assert.equal(unauthorized.status, 403)
  }
  await core('qask/api/settings.save', { settings: { ...settings, taskWindowCount: 3 } })
  await core('qask/api/settings.save', { settings: { ...settings, automatic: 'manual', taskWindowCount: 4 } })
  assert.equal((await core('qask/api/comparison.settings.get')).taskWindowCount, 4)
  assert.equal((await core('multipane/api/comparison.settings.get')).taskWindowCount, 4)
  const preview = await core('qask/api/state.backups')
  const [original] = preview.backups
  assert.ok(original)
  await core('qask/api/settings.save', { settings: { ...settings, taskWindowCount: 5 } })
  const selection = {backupId: original.id, expectedRevision: preview.revision, digest: original.digest}
  const outdated = await request('qask/api/state.restore', selection)
  assert.equal(outdated.status, 409)
  assert.equal((await outdated.json()).error.code, 'stale-preview')
  assert.equal((await core('qask/api/settings.get')).taskWindowCount, 5)
  const confirmed = await core('qask/api/state.backups')
  const restored = await core('qask/api/state.restore', {...selection, expectedRevision: confirmed.revision})
  assert.equal((await core('qask/api/settings.get')).taskWindowCount, 3)
  const undo = await core('qask/api/state.backups')
  const checkpoint = undo.backups.find(item => item.id === restored.previousBackupId)
  assert.equal(checkpoint.beforeRestore, true)
  await core('qask/api/state.restore', {backupId: checkpoint.id, expectedRevision: undo.revision, digest: checkpoint.digest})
  const health = await core('qask/api/state.health')
  assert.deepEqual(await core('qask/api/state.forgetOrphans', {token: health.token}), {projectWorktrees: 0, releasedCheckouts: 0})
  await host.close(); host = undefined
  const stored = JSON.parse(await readFile(join(dataDir, 'plugin-data', 'qask', 'workbench', 'state.json'), 'utf8'))
  assert.equal(stored.settings.taskWindowCount, 5)
  assert.equal(await readFile(protectedFile, 'utf8'), sentinel)
})
