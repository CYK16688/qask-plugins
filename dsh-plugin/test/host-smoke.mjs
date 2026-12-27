import {savedRun, savedRoute} from './fixtures/persisted-comparison.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { promisify } from 'node:util'
import { apply, inject } from '../lib/index.js'
import { emptyComparisons } from '../lib/comparison-store.js'
import { storePath } from '../lib/store.js'
import { dshWorkbenchData } from '../lib/workbench-data.js'
import { assertWorkbenchHostContract } from '../../workbench-core/test/fixtures/workbench-host-contract.mjs'

const exec = promisify(execFile)
const hubSessionId = 'hub-1'
const testDshHome = await realpath(await mkdtemp(join(tmpdir(), 'dsh-multipane-home-')))
const data = dshWorkbenchData(testDshHome)
process.env.DSH_HOME = testDshHome
after(() => rm(testDshHome, { recursive: true, force: true }))

async function fixture(t, {freezeController = false} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-multipane-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await realpath(root)
  const statePath = data.run(() => storePath(workspace, hubSessionId))
  const created = []
  const services = new Map()
  const listeners = new Map()
  const routes = new Map()
  const disposers = []
  let domainValue = {revision: randomUUID(), raw: JSON.stringify(emptyComparisons()), records: {}}
  const store = {
    async read() { return JSON.parse(domainValue.raw) },
    async update(change) {
      const state = await this.read()
      change(state)
      domainValue = {...domainValue, revision: randomUUID(), raw: JSON.stringify(state)}
    },
  }
  const owner = {principal: {kind: 'owner'}, signal: new AbortController().signal}
  let peer = owner
  const ctx = {
    modelController: {async catalog() { return {groups: []} }},
    webServer: { register(r) { routes.set(r.path, r); return () => routes.delete(r.path) } },
    storageDomain: {async open() { return {global: {
      get: () => domainValue,
      async set(value) { domainValue = structuredClone(value) },
    }, async close() {}} }},
    sessions: {
      get(id) { return id === hubSessionId ? { header: { cwd: workspace } } : undefined },
      async flush() {},
    },
    sessionController: {
      async resolveAgent() { assert.fail('this fixture must not resume an agent') },
      async prompt() { return { accepted: true } },
    },
    agents: {
      async createFromData(data, options) {
        created.push(options)
        assert.fail('this fixture must not launch a session')
      },
    },
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    on(name, callback) { listeners.set(name, callback) },
    get(name) { return services.get(name) },
  }
  if (freezeController) Object.freeze(ctx.sessionController)
  await apply(ctx)
  t.after(async () => { for (const dispose of disposers.reverse()) await dispose() })
  assert.deepEqual([...routes.keys()], ['/qask/api', '/multipane/api'])

  async function call(method, payload = {}, options = 'POST') {
    const opts = typeof options === 'string' ? { verb: options } : (options ?? {})
    const route = routes.get(opts.prefix ?? '/qask/api')
    assert.equal(route.kind, 'prefix')
    assert.equal(route.auth, 'required')
    const req = [Buffer.from(JSON.stringify(payload))]
    req.headers = opts.contentType ? { 'content-type': opts.contentType } : undefined
    req.method = opts.verb ?? 'POST'
    req.url = route.path + '/' + method
    const res = {
      writeHead(status) { this.status = status },
      end(body) { this.json = JSON.parse(body) },
    }
    await route.handler(req, res, 'peer' in opts ? opts.peer : peer)
    return res
  }
  async function ok(method, payload) {
    const { status, json } = await call(method, payload)
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.ok, true)
    return json.value
  }
  return { workspace, statePath, created, services, listeners, ctx, call, ok, store,
    setOwner(active) { peer = active ? owner : {...owner, principal: {kind: 'guest'}} },
  }
}

async function initGit(workspace) {
  await exec('git', ['-c', 'init.templateDir=', 'init', '--quiet'], { cwd: workspace })
  await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    'commit', '--quiet', '--allow-empty', '-m', 'initial'], { cwd: workspace })
}

test('DSH maps the old explicit default to autonomous launch and preserves manual opt-out', async t => {
  const {ok, store} = await fixture(t)
  assert.equal((await store.read()).settings.automatic, 'explicit')
  const defaults = await ok('comparison.settings.get', {})
  assert.equal(defaults.automatic, 'proactive')
  for (const automatic of ['manual', 'explicit', 'proactive']) {
    const saved = await ok('comparison.settings.save', {settings:{...defaults, automatic}})
    const expected = automatic === 'manual' ? 'manual' : 'proactive'
    assert.equal(saved.automatic, expected)
    assert.equal((await store.read()).settings.automatic, expected)
    assert.equal((await ok('comparison.settings.get', {})).automatic, expected)
  }
})

test('incompatible core services stop activation before opening storage', async () => {
  let touched = false
  await assert.rejects(apply({webServer: {register() {}}, effect() {}, on() {},
    storageDomain: {open() { touched = true }}}), /sessionController.resolveAgent/)
  assert.equal(touched, false)
})

test('host diagnostics only recognize the running DSH installation and stay usable after an upgrade', async t => {
  const {services, ok, workspace, ctx} = await fixture(t)
  const inspect = () => ok('native.session.capabilities', {})
  assert.equal((await inspect()).version, undefined)
  const installAnchor = join(workspace, 'package.json')
  services.set('profileContext', {installAnchor})
  await writeFile(installAnchor, JSON.stringify({name:'other', version:'0.3.0-rc.5'}))
  assert.equal((await inspect()).version, undefined)
  await writeFile(installAnchor, JSON.stringify({name:'@deepseek-ai/dsh', version:'0.4.0'}))
  const info = await inspect()
  assert.equal(info.version, '0.4.0')
  assert.equal(info.workbench, false, 'missing agent services are detected independently of the version')
  assert.deepEqual(await ok('comparison.workbenches', {}), [])
  assert.equal(typeof info.deletion, 'boolean')
  ctx.sessionController.agents = {composeAgent() {}, serializeImageAdmission() {}}
  services.set('llm', {isModelInCatalog() {}, resolveCallConfig() {}})
  services.set('sessionQuery', {observeSession() {}})
  services.set('workingDirectory', {get() {}})
  assert.equal((await inspect()).workbench, false, 'seeded sessions require sessionData')
  services.set('sessionData', {create() {}})
  assert.equal((await inspect()).workbench, true, '0.4.0 with the required interfaces needs no allowlist')
  services.delete('workingDirectory')
  assert.equal((await inspect()).workbench, false, 'a detached interface is rechecked')
  await writeFile(installAnchor, '{')
  assert.equal((await inspect()).version, undefined)
})

test('standalone web login can only be launched by the owner via POST', async t => {
  const {call, setOwner, ok} = await fixture(t)
  assert.equal((await call('native.web.open', {}, 'GET')).status, 405)
  setOwner(false)
  assert.equal((await call('native.web.open')).status, 403)
  setOwner(true)
  assert.equal(typeof (await ok('native.session.capabilities', {})).deletion, 'boolean')
  assert.equal(typeof (await ok('native.web.capabilities', {})).window, 'boolean')
})

test('DSH business errors keep actionable HTTP responses without exposing host diagnostics', async t => {
  const f = await fixture(t)
  const sessionId = 'missing-native-session'
  const method = 'comparison.task.model.get'
  const secret = '/private/host/session-index'
  const remote = code => Object.assign(new Error(secret), {
    name: 'RemoteError', code, isDSHRemoteError: true, details: {path: secret},
  })
  const missing = Object.assign(new Error(secret), {
    name: 'SessionQueryError', code: 'SESSION_QUERY_SESSION_NOT_FOUND',
  })
  const warn = t.mock.method(console, 'warn', () => {})
  const cases = [
    [missing, 404, 'not-found', '找不到此 DSH 会话。'],
    [remote('session/not-found'), 404, 'not-found', '找不到此 DSH 会话。'],
    [remote('session/model-unavailable'), 400, 'model-unavailable', '请选择可用的模型。'],
    [remote('session/writer-held'), 409, 'session-busy', '此会话正在使用中，请稍后重试。'],
    [remote('gateway/internal'), 500, 'internal', '请外援在本机处理请求时出错。请重试，若仍失败，请重新打开工作台。'],
    [Object.assign(new Error(secret), {code: 'session/model-unavailable'}), 500, 'internal', '请外援在本机处理请求时出错。请重试，若仍失败，请重新打开工作台。'],
  ]
  for (const [failure, status, code, message] of cases) {
    f.services.set('sessionQuery', { observeSession() { throw failure } })
    const response = await f.call(method, {sessionId})
    assert.equal(response.status, status)
    assert.deepEqual(response.json, {ok: false, error: {code, message}})
  }
  f.services.set('workspaceRegistry', {archivedSessionIds: [sessionId]})
  const archived = await f.call(method, {sessionId})
  assert.equal(archived.status, 409)
  assert.equal(archived.json.error.code, 'session-archived')
  assert.equal(warn.mock.callCount(), 2, 'only unexpected failures reach internal logging')
})

test('an immutable DSH controller stays usable and unobservable agents block worktree deletion', async t => {
  const f = await fixture(t, {freezeController: true})
  await initGit(f.workspace)
  const checkout = join(f.workspace, 'retained-checkout')
  await exec('git', ['worktree', 'add', '-qb', 'retain-checkout', checkout], { cwd: f.workspace })
  assert.equal(f.listeners.has('agent/pre-step'), true)
  const id = 'git-worktree:' + createHash('sha256').update(checkout).digest('hex')
  const { items: [item] } = await f.ok('comparison.cleanup.project.delete.preview', { cwd: f.workspace, id })
  assert.equal(item.canRemove, false)
  assert.match(item.reason, /无法核对工作树的实时会话状态/)
  assert.deepEqual(await f.ctx.sessionController.prompt(), { accepted: true })
  assert.equal(await realpath(checkout), checkout)
})

test('native DSH access rebuilds a deleted worktree only when the ordinary conversation continues', async (t) => {
  const f = await fixture(t)
  await initGit(f.workspace)
  const checkout = join(f.workspace, 'other-checkout')
  const branch = 'dsh-ordinary-continuation'
  await exec('git', ['worktree', 'add', '-qb', branch, checkout], { cwd: f.workspace })
  const session = { header: { id: 'ordinary-dsh-session', cwd: f.workspace } }
  const agent = { id: session.header.id, session, status: 'idle', inbox: { hasPending: false } }
  f.ctx.agents.list = () => [agent]
  f.ctx.agents.get = id => id === agent.id ? agent : undefined
  f.services.set('workingDirectory', { get: () => checkout })
  f.services.set('sessionQuery', { listSessions: () => assert.fail('must not scan history to delete or continue') })
  const id = 'git-worktree:' + createHash('sha256').update(checkout).digest('hex')
  const { items: [item] } = await f.ok('comparison.cleanup.project.delete.preview', { cwd: f.workspace, id })
  assert.equal(item.canRemove, true, item.reason)
  await f.ok('comparison.cleanup.project.delete', { cwd: f.workspace, items: [{ id, fingerprint: item.fingerprint }], skipProjectPreview: true })
  await assert.rejects(realpath(checkout), { code: 'ENOENT' })
  assert.equal((await exec('git', ['branch', '--list', branch], { cwd: f.workspace })).stdout.trim(), branch)

  const access = f.listeners.get('working-directory/access')
  const signal = new AbortController().signal
  let fellBack = false
  await assert.rejects(access({ agent, path: null, signal }, async () => {
    fellBack = true
    return f.workspace
  }))
  assert.equal(fellBack, false, 'idle inspection must not change the saved cwd')
  await assert.rejects(realpath(checkout), { code: 'ENOENT' })
  assert.equal(await access({ agent, path: f.workspace, signal }, async () => f.workspace), f.workspace)
  await assert.rejects(realpath(checkout), { code: 'ENOENT' })

  agent.status = 'running'
  assert.equal(await access({ agent, path: null, signal }, () => realpath(checkout)), checkout)
  assert.equal((await exec('git', ['branch', '--show-current'], { cwd: checkout })).stdout.trim(), branch)
  assert.equal(agent.session, session)

  agent.status = 'idle'
  async function deleteAgain() {
    const {items: [preview]} = await f.ok('comparison.cleanup.project.delete.preview', {cwd: f.workspace, id})
    assert.equal(preview.canRemove, true, preview.reason)
    await f.ok('comparison.cleanup.project.delete', {cwd: f.workspace, items: [{id, fingerprint: preview.fingerprint}], skipProjectPreview: true})
    await assert.rejects(realpath(checkout), {code: 'ENOENT'})
  }
  await deleteAgain()
  const preStep = f.listeners.get('agent/pre-step')
  assert.equal(await preStep({agent, step: 1, signal}, () => realpath(checkout)), checkout,
    'a prompt admitted after cleanup must first restore its own checkout')
  await deleteAgain()
  assert.deepEqual(await f.ok('native.worktree.prepare', {sessionId: agent.id}), {restored: true})
  assert.equal(await realpath(checkout), checkout)
  assert.equal((await exec('git', ['branch', '--show-current'], {cwd: checkout})).stdout.trim(), branch)
})

test('native collaboration reads empty active groups before history and verifies the exact review checkout', async t => {
  const f = await fixture(t)
  const runId = randomUUID()
  const sessionId = 'session-comparison-' + randomUUID() + '-1'
  const payload = {runId, sessionId}
  const cwd = join(f.workspace, 'dedicated')
  f.ctx.agents.get = id => id === sessionId ? {session: {header: {id, cwd: f.workspace}}} : undefined
  f.services.set('workingDirectory', {get: () => cwd})
  const registry = {archivedSessionIds: []}
  f.services.set('workspaceRegistry', registry)
  await f.store.update(db => db.runs.push(savedRun(runId, {
    entry: 'standalone', nativeWorkbench: true, sourceCwd: f.workspace,
    routes: [savedRoute('one', {sessionId, cwd})],
  })))
  assert.equal((await f.ok('native.collaboration.groups', payload))[0].members[0].sessionId, sessionId)
  assert.deepEqual(await f.ok('native.collaboration.groups', {...payload, sessionId:'other'}), [])
  const context = await f.ok('native.review.context', payload)
  assert.equal(context.cwd, cwd)
  assert.equal(context.origin, runId)
  await f.store.update(db => { db.runs.find(run => run.id === runId).entry = 'task' })
  assert.equal((await f.ok('native.review.context', payload)).origin, runId)
  assert.equal((await f.call('native.review.context', {...payload, runId:'missing'})).json.error.code, 'bad-state')
  await f.store.update(db => {
    db.runs.find(run => run.id === runId).routes[0].releasedWorktree = {
      path: cwd, commit: 'a'.repeat(40), repositoryIdentity: 'project',
    }
  })
  assert.deepEqual((await f.ok('native.collaboration.groups', {sessionId}))[0].removed, [sessionId])
  assert.equal((await f.call('native.review.context', payload)).json.error.code, 'bad-state')
  registry.archivedSessionIds.push(sessionId)
  assert.deepEqual(await f.ok('native.collaboration.groups', payload), [])
  assert.equal((await f.call('native.review.context', payload)).status, 409)
  f.setOwner(false)
  assert.equal((await f.call('native.collaboration.groups', payload)).status, 403)
})

test('DSH requires Git for writable launches and fails closed on a host without read-only support', async (t) => {
  const f = await fixture(t)
  const safe = await mkdtemp(join(homedir(), '.qask-git-setup-test-'))
  t.after(() => rm(safe, {recursive: true, force: true}))
  const settings = await f.ok('comparison.settings.get', {})
  await f.ok('comparison.settings.save', {settings: {...settings, worktree: {...settings.worktree, location: 'adjacent'}}})
  const input = {clientRequestId: randomUUID(), nativeWorkbench: true, layout: 'dual', cwd: safe}
  const unsafe = await f.call('comparison.standalone.open', {...input, cwd: f.workspace})
  assert.equal(unsafe.status, 400)
  assert.equal(unsafe.json.error.code, 'worktree-location')
  const invalidDirectory = await f.call('comparison.worktree.directory.check', {path: f.workspace})
  assert.equal(invalidDirectory.json.error.code, 'worktree-location')
  const missing = await f.call('comparison.standalone.open', input)
  assert.equal(missing.json.error.code, 'git-setup-required')
  const skippedTask = await f.call('comparison.start', {...input, sourceSessionId: hubSessionId, question: '', chatOnly: true})
  assert.equal(skippedTask.json.error.code, 'git-setup-required')
  const skippedResume = await f.call('comparison.git.launch', {runId: randomUUID(), chatOnly: true})
  assert.equal(skippedResume.json.error.code, 'git-setup-required')
  assert.equal(f.created.length, 0)
  const chat = await f.call('comparison.standalone.open', {...input, requireGitChoice: true, chatOnly: true})
  assert.equal(chat.json.error.code, 'unavailable')
  assert.match(chat.json.error.message, /只读/)
  assert.equal(f.created.length, 0)
  await assert.rejects(readFile(join(safe, '.git', 'HEAD')), {code: 'ENOENT'})
})

test('new merges use the integration endpoint', async (t) => {
  const f = await fixture(t)
  for (const action of ['preview', 'apply']) {
    const oldRoute = await f.call('comparison.git.merge.' + action)
    assert.equal(oldRoute.status, 404)
    assert.equal(oldRoute.json.error.message, 'unknown method')
    const currentRoute = await f.call('comparison.git.integration.' + action)
    assert.equal(currentRoute.json.error.code, 'bad-request')
  }
})

test('the workbench list ignores old pane groups and leaves their saved state untouched', async (t) => {
  const f = await fixture(t)
  const legacyPath = join(f.workspace, '.dsh', 'multipane', hubSessionId + '.json')
  const record = JSON.stringify({
    version: 1, hubSessionId, layout: {preset: 'triple', paneCount: 2}, panes: [
      {id: 'first', sessionId: 'cold-pane', title: 'Existing conversation', model: null, worktree: null},
      {id: 'web', sessionId: '', kind: 'web', title: 'Existing link', web: {url: 'https://example.com/', partition: 'old-web'}},
    ], broadcasts: [{id: 'old-broadcast', text: 'An earlier question', targets: []}],
  })
  await mkdir(dirname(legacyPath), {recursive: true})
  await writeFile(legacyPath, record)
  f.services.set('workspaceRegistry', {list: () => [{id: 'project', path: f.workspace}], archivedSessionIds: []})

  assert.deepEqual(await f.ok('comparison.workbenches', {cwd: f.workspace}), [])
  assert.equal(await readFile(legacyPath, 'utf8'), record)
  await assert.rejects(readFile(f.statePath), {code: 'ENOENT'})

  t.after(() => rm(f.statePath, {force: true}))
  await mkdir(dirname(f.statePath), {recursive: true})
  await writeFile(f.statePath, record)
  assert.deepEqual(await f.ok('comparison.workbenches', {cwd: f.workspace, archiveFilter: 'all'}), [])
  assert.deepEqual(await f.ok('comparison.workbenches', {sessionId: 'cold-pane'}), [])
  assert.equal(await readFile(legacyPath, 'utf8'), record)
  assert.equal(await readFile(f.statePath, 'utf8'), record)
})

test('authenticated host routes archive, filter, and restore a workbench', async (t) => {
  const f = await fixture(t)
  const {store} = f
  const runId = randomUUID()
  t.after(() => store.update(db => { db.runs = db.runs.filter(run => run.id !== runId) }))
  const createdAt = new Date().toISOString()
  await store.update(db => {
    db.runs.push({
      ...savedRun(runId), taskId: hubSessionId, sourceSessionId: hubSessionId, sourceCwd: f.workspace,
      entry: 'task', phase: 'ready', trigger: 'manual', conversationStarted: true, createdAt, updatedAt: createdAt,
      question: 'Saved workbench', routes: [],
    })
  })
  const filters = {cwd: f.workspace}
  assert.deepEqual((await f.ok('comparison.workbenches', filters)).map(group => group.id), [runId])
  f.setOwner(false)
  assert.equal((await f.call('comparison.workbench.archive', {runId})).status, 403)
  f.setOwner(true)
  const archived = await f.ok('comparison.workbench.archive', {runId})
  assert.equal(archived.id, runId)
  assert.ok(archived.archivedAt)
  assert.deepEqual(await f.ok('comparison.workbenches', filters), [])
  const archive = await f.ok('comparison.workbenches', {...filters, archiveFilter: 'archived'})
  assert.deepEqual(archive.map(group => [group.id, group.archivedAt]), [[runId, archived.archivedAt]])
  assert.deepEqual(await f.ok('comparison.workbenches', {...filters, archiveFilter: 'all'}), archive)
  assert.equal((await f.call('comparison.workbenches', {...filters, archiveFilter: 'invalid'})).status, 400)
  assert.equal((await f.call('comparison.workbench.unarchive', {runId, archivedAt: '2025-01-01T00:00:00.000Z'})).status, 409)
  assert.deepEqual(await f.ok('comparison.workbenches', {...filters, archiveFilter: 'archived'}), archive)
  assert.deepEqual(await f.ok('comparison.workbench.unarchive', {runId}), {id: runId})
  assert.deepEqual((await f.ok('comparison.workbenches', filters)).map(group => group.id), [runId])
})

test('DSH does not expose worktree recycling or restoration routes', async (t) => {
  const f = await fixture(t)
  await assertWorkbenchHostContract((prefix, method, payload) => f.call(method, payload, {prefix}), {recycle: false})
  for (const method of ['comparison.cleanup.apply', 'comparison.cleanup.detached', 'comparison.cleanup.project.apply',
    'comparison.cleanup.restore', 'comparison.cleanup.project.restore', 'native.session.worktree-recovery.preview',
    'native.session.worktree-recovery.restore']) {
    const {status} = await f.call(method)
    assert.equal(status, 404, method)
  }
  const direct = await f.call('comparison.cleanup.project.delete.preview', {cwd: f.workspace})
  assert.deepEqual(direct.json, {ok: true, value: {items: []}})
})

test('Desktop 0.3 passes an admitted owner to both workbench routes', async t => {
  const f = await fixture(t)
  const owner = { principal: {kind: 'owner'}, signal: new AbortController().signal }
  for (const prefix of ['/qask/api', '/multipane/api']) {
    const call = peer => f.call('comparison.workbenches', {cwd: f.workspace}, {prefix, peer})
    for (const peer of [undefined, null, {}, {...owner, principal: {kind: 'guest'}}, {...owner, signal: AbortSignal.abort()}]) {
      assert.equal((await call(peer)).status, 403)
    }
    const response = await call(owner)
    assert.equal(response.status, 200)
    assert.deepEqual(response.json.value, [])
  }
})

test('authenticated comparison routes declare their host services and require POST', async (t) => {
  const f = await fixture(t)
  for (const service of ['agents', 'sessionData', 'modelController', 'sessionController', 'workingDirectory', 'sessionPersistence']) {
    assert.ok(inject.includes(service), service + ' must be declared to Cordis')
  }
  const payload = {cwd: f.workspace}
  f.setOwner(false)
  assert.equal((await f.call('comparison.workbenches', payload)).status, 403)
  f.setOwner(true)
  assert.equal((await f.call('comparison.workbenches', payload, 'GET')).status, 405)
  assert.deepEqual(await f.ok('comparison.workbenches', payload), [])
})

test('retired pane and comparison endpoints are not registered in the DSH host', async (t) => {
  const { call } = await fixture(t)
  for (const method of ['state', 'pane.add', 'pane.remove', 'pane.latest', 'pane.messages', 'pane.worktree',
    'session.delete.preview', 'session.delete', 'turn', 'broadcast.results', 'layout.set', 'models.set', 'worktree.list',
    'comparison.workbench.window.add', 'comparison.task.adoption.cleanup.preview',
    'comparison.task.adoption.cleanup.confirm', 'comparison.implement']) {
    const { status, json } = await call(method, {}, {prefix: '/multipane/api'})
    assert.equal(status, 404, method)
    assert.equal(json.error.code, 'not-found', method)
  }
})

test('comparison.prepare returns the native model catalog for a manual comparison', async (t) => {
  const f = await fixture(t)
  await initGit(f.workspace)
  const sourceSessionId = 'comparison-source'
  const sourceModel = { provider: 'provider-b', model: 'shared-id' }
  f.services.set('sessionQuery', {
    async observeSession(id) {
      assert.equal(id, sourceSessionId)
      return {
        header: { cwd: f.workspace },
        events: [],
        projections: { values: { modelSelection: { next: sourceModel } } },
      }
    },
  })
  f.ctx.modelController.catalog = async () => ({
    groups: [
      { id: 'provider-a', models: [{ id: 'shared-id', name: 'Provider A model' }] },
      { id: 'provider-b', models: [{ id: 'shared-id', name: 'Provider B model' }, { id: 'another-id' }] },
    ],
  })

  const prepared = await f.ok('comparison.prepare', { sourceSessionId })
  assert.equal(prepared.source.sessionId, sourceSessionId)
  assert.deepEqual(prepared.source.model, sourceModel)
  assert.deepEqual(prepared.models, [
    { provider: 'provider-a', model: 'shared-id', name: 'Provider A model' },
    { provider: 'provider-b', model: 'shared-id', name: 'Provider B model' },
    { provider: 'provider-b', model: 'another-id' },
  ])
})

test('the authenticated native sidebar can delete ordinary and grouped sessions with their own confirmation', async (t) => {
  const f = await fixture(t)
  const ordinary = 'native-ordinary'
  const grouped = 'native-grouped'
  const legacyRecord = JSON.stringify({
    version: 1, hubSessionId, layout: {preset: 'dual'}, panes: [
      {id: 'old-window', sessionId: grouped, title: 'Previously grouped', model: null, worktree: null},
    ],
  })
  t.after(() => rm(f.statePath, {force: true}))
  await mkdir(dirname(f.statePath), {recursive: true})
  await writeFile(f.statePath, legacyRecord)
  const {store} = f
  const root = join(f.workspace, 'native-session-store')
  const files = new Map()
  const projectSessions = [ordinary, grouped]
  const leases = new Set()
  const running = new Set()
  const emitted = []
  for (const id of projectSessions) {
    const directory = join(root, 'project', id)
    const path = join(directory, 'session.jsonl')
    await mkdir(directory, {recursive: true})
    await Promise.all([writeFile(path, 'chat'), writeFile(join(directory, 'artifact.txt'), 'keep me')])
    files.set(id, {path, header: {id, cwd: f.workspace}})
  }
  const activeSession = {header: files.get(ordinary).header}
  const activeAgent = {id: ordinary, session: activeSession, status: 'idle', inbox: {hasPending: false}}
  const effect = {label: `agentLoop.lifecycle(${ordinary})`}
  let sessionLoaded = true
  const dispose = Object.assign(async () => { sessionLoaded = false }, {[Symbol.for('cordis.effect')]: effect})
  f.ctx.sessions.get = id => sessionLoaded && id === ordinary ? activeSession : undefined
  f.ctx.agents.get = id => sessionLoaded && id === ordinary ? activeAgent : undefined
  f.ctx.sessionController.agents = {ctx: {fiber: {
    _disposables: new Set([dispose]), getEffects: () => sessionLoaded ? [effect] : [],
  }}}
  const groupId = 'native-sidebar-delete-group'
  const now = new Date().toISOString()
  await store.update(db => {
    db.runs.push({...savedRun(groupId), taskId: `standalone-${groupId}`, entry: 'standalone', phase: 'ready', nativeWorkbench: true,
      workbenchName: '项目里的组合', createdAt: now, updatedAt: now, sourceCwd: f.workspace,
      sourceSessionId: `standalone-${groupId}`, routes: [
        {...savedRoute('removed'), sessionId: grouped, title: '窗口 1', cwd: f.workspace, dispatches: []},
        {...savedRoute('kept'), sessionId: 'another-window', title: '窗口 2', cwd: f.workspace, dispatches: []},
      ]})
  })
  t.after(() => store.update(db => { db.runs = db.runs.filter(run => run.id !== groupId) }))
  f.services.set('sessionPersistence', {
    root,
    async stat(id) {
      const file = files.get(id)
      if (!file) return
      const contents = await readFile(file.path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
      if (contents !== undefined) return {header: file.header, revision: contents, location: {kind: 'jsonl', path: file.path}}
    },
    locate(header) { return {path: files.get(header.id).path} },
    async acquireLease(id) {
      assert.equal(leases.has(id), false)
      if (id === ordinary) assert.equal(sessionLoaded, false, 'the original DSH lifecycle releases the session before deletion')
      leases.add(id)
      return { async release() { leases.delete(id) } }
    },
    async readGenerationHeader({sourcePath}, id) {
      assert.equal(sourcePath, files.get(id).path)
      return {header: files.get(id).header}
    },
  })
  f.services.set('workspaceRegistry', {
    list() { return [{sessionIds: projectSessions, async detachSession(id) { projectSessions.splice(projectSessions.indexOf(id), 1) }}] },
    async archiveSession(id) { assert.ok(leases.has(id)) },
    async unarchiveSession() {},
    async unpinSession() {},
  })
  f.services.set('sessionQuery', {
    async observeSession(id) { return {header: files.get(id).header, events: [], projections: {values: {title: id}}} },
  })
  f.ctx.waterfall = async (_name, {sessionId}) => running.has(sessionId) ? [{kind: 'running'}] : []
  f.ctx.emit = (...args) => emitted.push(args)

  const sidebarRequest = (method, payload) => f.call(`native.session.delete${method}`, payload,
    {contentType: 'application/json'})
  f.setOwner(false)
  assert.equal((await sidebarRequest('.preview', {sessionId: ordinary})).status, 403)
  f.setOwner(true)
  const first = await sidebarRequest('.preview', {sessionId: ordinary})
  assert.equal(first.status, 200, JSON.stringify(first.json))
  assert.equal(first.json.value.title, ordinary)
  assert.deepEqual(first.json.value.workbenches, [])
  assert.ok(first.json.value.directories.includes(f.workspace))
  assert.equal((await sidebarRequest('', {sessionId: grouped, token: first.json.value.token})).status, 409)
  const ordinaryPath = files.get(ordinary).path
  await writeFile(ordinaryPath, 'chat edited after preview')
  assert.equal((await sidebarRequest('', {sessionId: ordinary, token: first.json.value.token})).json.error.code, 'stale')
  const {json: {value: {token: ordinaryToken}}} = await sidebarRequest('.preview', {sessionId: ordinary})
  f.setOwner(false)
  assert.equal((await sidebarRequest('', {sessionId: ordinary, token: ordinaryToken})).status, 403)
  f.setOwner(true)
  running.add(ordinary)
  assert.equal((await sidebarRequest('', {sessionId: ordinary, token: ordinaryToken})).json.error.code, 'busy')
  assert.equal(await readFile(ordinaryPath, 'utf8'), 'chat edited after preview')
  assert.equal(sessionLoaded, true)
  running.delete(ordinary)
  assert.equal((await sidebarRequest('', {sessionId: ordinary, token: ordinaryToken})).json.value.status, 'removed')
  assert.equal((await sidebarRequest('.preview', {sessionId: ordinary})).status, 404)

  const second = await sidebarRequest('.preview', {sessionId: grouped})
  assert.equal(second.status, 200, JSON.stringify(second.json))
  assert.deepEqual(second.json.value.workbenches.sort(), ['1 个旧版工作台', '项目里的组合'])
  assert.equal(await readFile(f.statePath, 'utf8'), legacyRecord)
  assert.equal((await sidebarRequest('', {sessionId: grouped, token: second.json.value.token})).json.value.status, 'removed')
  assert.deepEqual(JSON.parse(await readFile(f.statePath, 'utf8')).panes, [])
  assert.deepEqual((await store.read()).runs.find(run => run.id === groupId).routes.map(route => route.sessionId), ['another-window'])
  assert.deepEqual(projectSessions, [])
  assert.deepEqual(emitted, [['api-session/removed', ordinary], ['api-session/removed', grouped]])
  assert.equal(leases.size, 0)
  for (const {path} of files.values()) {
    await assert.rejects(readFile(path, 'utf8'), {code: 'ENOENT'})
    assert.equal(await readFile(join(dirname(path), 'artifact.txt'), 'utf8'), 'keep me')
  }
})

test('only confirmed removals are replayed for local workbench cleanup', async t => {
  const f = await fixture(t)
  const id = randomUUID()
  await f.store.update(db => db.runs.push(savedRun(id, {entry:'standalone', nativeWorkbench:true,
    sourceCwd:f.workspace, routes:[savedRoute('one', {sessionId:'existing-session', cwd:f.workspace})]})))
  assert.equal((await f.call('comparison.workbench.dissolve', {runId:id})).json.error.code, 'bad-state')
  assert.deepEqual(await f.ok('comparison.workbench.retired', {}), [])
  await f.store.update(db => { db.runs.find(run => run.id === id).routes = [] })
  assert.deepEqual(await f.ok('comparison.workbench.dissolve', {runId:id}), {dissolved:true})
  assert.deepEqual(await f.ok('comparison.workbench.retired', {}), [id])
})

test('the JSON API rejects a declared non-JSON content type', async (t) => {
  const f = await fixture(t)
  const payload = {cwd: f.workspace}
  assert.equal((await f.call('comparison.workbenches', payload, {contentType: 'application/x-www-form-urlencoded'})).status, 415)
  assert.equal((await f.call('comparison.workbenches', payload, {contentType: 'text/plain'})).status, 415)
  assert.equal((await f.call('comparison.workbenches', payload, {contentType: 'application/json; charset=utf-8'})).status, 200)
  assert.deepEqual(await f.ok('comparison.workbenches', payload), [])
  assert.equal((await f.call('comparison.workbench.recovered', {}, {prefix: '/multipane/api'})).status, 200)
})
