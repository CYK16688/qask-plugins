import {test} from 'node:test'
import assert from 'node:assert/strict'
import {canViewPaneChanges, confirmReview, readReview, reviewMaterial, timelineProgress} from '../lib/native-collaboration.js'
import {installNativeCollaboration} from '../lib/native-collaboration-ui.js'
import {savedRoute, savedRun} from './fixtures/persisted-comparison.mjs'

const tracked = {path: 'one.js', previousPath: 'a.js', binary: false, status: 'renamed', hunks: [
  {oldStart: 5, oldLines: 1, newStart: 5, newLines: 1, lines: ['-const n = 1', '+const n = 2']},
]}
const local = {sessionId: 'A', kind: 'local'}
const signal = new AbortController().signal

test('native file action uses displayed hunks and whole-tree review honors scope and the selected text only', async () => {
  const file = await readReview({localDiff: () => ({ok:true, value:{files:[tracked]}})}, {...local, file: tracked}, signal)
  assert.deepEqual(file.files, [tracked])
  const files = [tracked, {...tracked, path: 'notes', untracked: true}, {...tracked, path: 'binary', binary: true},
    {...tracked, path: 'large', oversized: true}]
  const forge = {localDiff: async (...args) => {
    assert.deepEqual(args, ['A', {kind: 'branch', base: null, commits: null}, signal])
    return {ok: true, value: {files}}
  }}
  const diff = await readReview(forge, {...local, scope: 'branch'}, signal)
  const {text, count} = reviewMaterial(local, diff, new Set([0,2,3]))
  assert.equal(count, 1)
  assert.match(text, /a\.js.*one\.js"\]\n@@ -5,1 \+5,1 @@\n-const n = 1\n\+const n = 2/)
  assert.doesNotMatch(text, /notes|binary|large/)
  assert.match(reviewMaterial(local, diff, new Set([1])).text, /notes/)
  assert.equal(reviewMaterial(local, diff, new Set()).text, '')
  const huge = {...tracked, hunks: [{...tracked.hunks[0], lines: ['+' + 'x'.repeat(40000)]}]}
  const full = reviewMaterial(local, {files: [tracked, huge]}, new Set([0,1]))
  assert.equal(full.tooLong, true)
  assert.equal(full.text, '')
})

test('bound PR checks the head while the review page uses its own read API and rejects invalid URLs', async () => {
  const url = 'https://example.org/owner/repo/pull/4'
  const source = {kind: 'change', url, sessionId: 'A', headSha: 'aabb'}
  const diff = {headSha: 'aabb', files: [tracked]}
  const result = {ok: true, value: diff}
  const forge = {
    changeRequestDiff(...args) { assert.deepEqual(args, ['A', url, null, signal]); return result },
    reviewDiff(...args) { assert.deepEqual(args, [url, null, signal]); return result },
  }
  assert.equal(await readReview(forge, source, signal), diff)
  assert.equal(await readReview(forge, {...source, kind: 'review'}, signal), diff)
  await assert.rejects(readReview(forge, {...source, headSha: 'changed'}, signal), /提交已变化/)
  for (const invalid of ['file:///tmp/test', url+'?a=1', 'https://me@example.org/pr/4']) {
    await assert.rejects(readReview(forge, {...source, url: invalid}, signal), /PR 链接/)
  }
  await assert.rejects(readReview({localDiff: () => ({ok: false})}, local, signal), /无法读取/)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(readReview({localDiff: () => result}, local, controller.signal), {name: 'AbortError'})
})

test('review confirms selected paths instead of stale row numbers and rejects changed files and PR heads', async () => {
  const preview = {files: [tracked, {...tracked, path:'other'}]}
  const selected = new Set([0])
  const {text} = reviewMaterial(local, preview, selected)
  let value = {files: [...preview.files].reverse()}
  const forge = {localDiff: () => ({ok:true, value}), reviewDiff: () => ({ok:true, value})}
  const confirm = () => confirmReview(forge, local, preview, selected, text, signal)
  assert.equal(await confirm(), true)
  value.files = [{...tracked, untracked: true}]
  assert.equal(await confirm(), false)
  value.files = []
  assert.equal(await confirm(), false)
  value.files = [{...tracked, hunks:[{...tracked.hunks[0], lines:['+new']}]}]
  assert.equal(await confirm(), false)
  await assert.rejects(readReview(forge, {...local,file:tracked}, signal), /补丁不一致/)
  value.files = [{...tracked, digest:'b'}]
  await assert.rejects(readReview(forge, {...local,file:{...tracked,digest:'a'}}, signal), /补丁不一致/)
  const pr = {...local, kind:'review', url:'https://example.org/pr/1', file:tracked}
  value = {headSha:'before',files:[tracked, {...tracked,path:'extra'}]}
  const single = await readReview(forge, pr, signal)
  assert.equal(single.files.length, 1)
  const patch = reviewMaterial(pr,single,selected).text
  assert.equal(await confirmReview(forge,pr,single,selected,patch,signal),true)
  value.headSha = 'after'
  assert.equal(await confirmReview(forge,pr,single,selected,patch,signal),false)
})

test('worktree changes are only available for live windows', () => {
  const task = savedRun('group', {entry: 'task', sourceSessionId: 'main', nativeWorkbench: true, mainline: {phase: 'idle'},
    routes: ['A','B','C','D'].map(id => savedRoute(id, {cwd: '/work/'+id}))})
  task.routes[1].detachedAt = 'yesterday'
  task.routes[2].releasedWorktree = {}
  task.routes[3].cleanedAt = 'today'
  assert.ok(canViewPaneChanges(task, 'main'))
  assert.ok(canViewPaneChanges(task, 'A'))
  for (const id of ['B','C','D','other']) assert.equal(canViewPaneChanges(task, id), false)
  assert.equal(canViewPaneChanges({...task, dismissedAt: 'today'}, 'A'), false)
  assert.equal(canViewPaneChanges({...task, mainline: {phase: 'unavailable'}}, 'main'), false)
})

test('timeline counts tasks in every tree except retired ones and leaves unavailable timelines empty', () => {
  assert.equal(timelineProgress(undefined), undefined)
  assert.equal(timelineProgress({trees: []}), undefined)
  assert.equal(timelineProgress({trees: [{tasks: [{status:'retired'}, {status:'done'}]},
    {tasks: [{status:'active'}, {status:'blocked'}]}]}), '1/3 · 1 项受阻')
})

test('native review and collaboration use optional slots, guard stale pane actions and leave other panels alone', () => {
  const slots = new Map()
  let current
  let alert
  let detach
  const ctx = {layout: {panelInfo: {getSnapshot: () => ({activePanelId: 'forge-review'})}},
    get: key => key === 'contextMenus' ? {notify: msg => { alert = msg }} : undefined,
    slots: {inject: (_, cb) => cb(), register: ({name}, comp) => slots.set(name, comp),
      entriesOfSlot: () => [{options: {key: 'forge-review'}}]},
    inject(names, cb) {
      assert.ok(names.includes('remote.forgePanel'))
      cb({get: () => ({forgePanel: {}}), effect: start => { detach = start() }})
    }}
  const React = {createElement: (type, props, ...children) => ({type, props, children})}
  const app = installNativeCollaboration(ctx, React, {Button:'button',MenuItemButton:'menuitem'}, {current: () => current})
  current = {sessionId:'A',runId:'r'}
  const run = savedRun('r', {nativeWorkbench: true, entry: 'standalone',
    routes: [savedRoute('A', {cwd: '/A'}), savedRoute('B', {cwd: '/B', releasedWorktree:{}})]})
  assert.equal(app.paneActions(run, 'B'), undefined, 'released worktrees have no actions')
  assert.equal(app.paneActions(run, 'A'), undefined)
  delete run.routes[1].releasedWorktree
  const get = ctx.get
  ctx.get = key => key === 'forgeChanges' ? {open() {}} : get(key)
  const actions = app.paneActions(run, 'A')
  assert.deepEqual(Object.keys(actions), ['changes'])
  current = {sessionId:'B',runId:'r'}
  actions.changes()
  assert.match(alert, /已变化/)
  assert.ok(slots.has('conversation.session.panel.section'))
  assert.ok(slots.has('shell.overlay'))
  assert.equal(slots.get('conversation.input.dock')({sessionId: 'A'}).type, 'button')
  const toolbar = slots.get('forge.changes.toolbar')
  const props = {target:{sessionId:'A',source:{kind:'local'}},form:'menu'}
  assert.equal(toolbar(props).type, 'menuitem')
  assert.equal(slots.get('forge.changes.file.menu')({...props,file:{...tracked,binary:true}}), null)
  assert.equal(slots.get('forge.change-request.card.actions')({sessionId:'A',url:'pr',ref:{}}).type, 'button')
  detach()
  assert.equal(toolbar(props), null)
})

test('review keeps the chosen files when the diff order changes', async () => {
  const slots = new Map()
  const models = [{provider: 'p', model: 'alpha'}, {provider: 'p', model: 'beta'}]
  let modelsAvailable = false
  let order = ['a.js', 'b.js']
  const forge = {
    localDiff: async () => ({ok: true, value: {files: order.map(path => ({
      path, status: 'modified', binary: false,
      hunks: [{oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+' + path]}],
    }))}}),
  }
  const api = {
    current: () => undefined,
    status: () => undefined,
    sessionPresentation: () => ({}),
    sidebar: {afterSelection: () => false, cancel() {}},
    openGroup() {}, openSession() { return true }, openReview() {}, useLanguage() {},
    request: async (method) => {
      if (method === 'native.review.context') return {cwd: '/repo'}
      if (method === 'comparison.standalone.prepare') {
        return {models: modelsAvailable ? models : [], settings: {layoutModels: {dual: models}}}
      }
      throw new Error('unexpected request ' + method)
    },
  }
  const ctx = {
    layout: {panelInfo: {getSnapshot: () => ({activePanelId: null})}},
    get: key => key === 'contextMenus' ? {notify() {}} : key === 'forgeChanges' ? {open() {}} : undefined,
    slots: {
      inject: (_, callback) => callback(),
      register: ({name}, component) => { slots.set(name, component); return () => slots.delete(name) },
    },
    inject(names, callback) {
      if (names.includes('remote.forgePanel')) {
        callback({get: () => ({forgePanel: forge}), effect: register => register()})
      }
    },
    effect() {},
  }
  const hooks = new Map()
  let activeHooks, cursor, effects, dirty, visited
  const React = {
    createElement(type, props, ...children) { return {type, props: props ?? {}, children} },
    useState(initial) {
      const component = activeHooks
      const index = cursor++
      if (!Object.hasOwn(component, index)) component[index] = typeof initial === 'function' ? initial() : initial
      return [component[index], value => {
        const next = typeof value === 'function' ? value(component[index]) : value
        if (!Object.is(component[index], next)) { component[index] = next; dirty = true }
      }]
    },
    useRef(initial) { return React.useState(() => ({current: initial}))[0] },
    useEffect(effect, dependencies) {
      const component = activeHooks
      const index = cursor++
      const previous = component[index]
      if (previous && dependencies.length === previous.dependencies.length &&
          dependencies.every((value, i) => Object.is(value, previous.dependencies[i]))) return
      effects.push(() => {
        previous?.cleanup?.()
        component[index] = {dependencies, cleanup: effect()}
      })
    },
  }
  function evaluate(node, path) {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((item, index) => evaluate(item, path + '.' + index))
    if (typeof node.type === 'function') {
      const key = path + ':' + node.type.name + ':' + (node.props.key ?? '')
      visited.add(key)
      activeHooks = hooks.get(key) ?? []
      hooks.set(key, activeHooks)
      cursor = 0
      const props = {...node.props}
      if (node.children.length) props.children = node.children.length === 1 ? node.children[0] : node.children
      return evaluate(node.type(props), key)
    }
    return {...node, children: node.children.map((child, index) => evaluate(child, path + '.' + (child?.props?.key ?? index)))}
  }
  let overlay
  let tree
  function render() {
    do {
      dirty = false
      effects = []
      visited = new Set()
      tree = evaluate(React.createElement(overlay, {}), 'overlay')
      for (const [key, component] of hooks) {
        if (visited.has(key)) continue
        for (const hook of component) hook?.cleanup?.()
        hooks.delete(key)
      }
      effects.forEach(effect => effect())
    } while (dirty)
  }
  async function settle() {
    for (let tick = 0; tick < 5; tick++) {
      render()
      await new Promise(setImmediate)
    }
    render()
  }
  function find(node, predicate) {
    if (!node || typeof node !== 'object') return undefined
    if (Array.isArray(node)) {
      for (const item of node) { const match = find(item, predicate); if (match) return match }
      return undefined
    }
    if (predicate(node)) return node
    return find(node.children, predicate)
  }
  const hasText = text => Boolean(find(tree, node => node.type === 'span' && node.children.includes(text)))
  const checkbox = path => {
    const label = find(tree, node => node.type === 'label' &&
      Boolean(find(node, child => child.type === 'span' && child.children.includes(path))))
    assert.ok(label, 'missing file row ' + path)
    return find(label, node => node.type === 'input')
  }
  installNativeCollaboration(ctx, React, {Button: 'button', Modal: 'div', MenuItemButton: 'menuitem'}, api)
  overlay = slots.get('shell.overlay')
  render()
  const action = slots.get('forge.changes.toolbar')({target: {sessionId: 'A', source: {kind: 'local'}}, form: 'menu'})
  action.props.onSelect()
  await settle()
  assert.equal(checkbox('a.js').props.checked, true)
  assert.equal(checkbox('b.js').props.checked, true)
  checkbox('a.js').props.onChange()
  await settle()
  assert.equal(checkbox('a.js').props.checked, false)
  assert.ok(hasText('已选文件 1 / 2'))
  order = ['b.js', 'a.js']
  modelsAvailable = true
  const refresh = find(tree, node => node.type === 'button' && node.children.includes('重新读取模型'))
  assert.ok(refresh)
  refresh.props.onClick()
  await settle()
  assert.equal(checkbox('b.js').props.checked, true, 'the selected file follows its path after a diff reorder')
  assert.equal(checkbox('a.js').props.checked, false)
  assert.ok(hasText('已选文件 1 / 2'))
})
