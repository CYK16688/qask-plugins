import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { browserLink } from '../lib/adapters.js'

const source = await readFile(new URL('../lib/dsh-client.js', import.meta.url), 'utf8')
const { plugin: { parseReply } } = instantiateClient()
assert.deepEqual(structuredClone(parseReply('{"ok":true,"value":42}', 200)), { ok: true, value: 42 })
assert.equal(parseReply('{"ok":true,"value":42}', 403).ok, false)
assert.equal(parseReply('<not-json>', 200).error.code, 'bad-reply')
assert.equal(browserLink('https://example.com'), 'https://example.com/')
assert.equal(browserLink('https://user:password@example.com'), null)
assert.equal(browserLink('javascript:alert(1)'), null)
assert.equal(browserLink('file:///private/tmp/a'), null)

function instantiateClient(React, globals = {}, modules = {}) {
  let plugin
  const dependencies = []
  const loader = { load({ id, factory }) {
    assert.equal(id, 'dsh-qask')
    plugin = factory((dependency) => {
      dependencies.push(dependency)
      if (Object.hasOwn(modules, dependency)) return modules[dependency]
      if (dependency === '@deepseek-ai/dsh-client-ui-primitives') return {}
      assert.equal(dependency, 'react')
      return React
    })
  } }
  runInNewContext(source, { window: { __ModuleLoader__: loader }, URL, ...globals })
  assert.equal(plugin.name, 'dsh-qask')
  return { plugin, dependencies }
}

export async function loadClient(React, globals = {}, layout = {}, context = {},
  { sidebarLabel = '请外援', strictWorkspaceAccess = false, modules = {} } = {}) {
  const { plugin, dependencies } = instantiateClient(React, globals, modules)
  const { SIDEBAR_SLOT, SLOT } = plugin
  const slots = new Map()
  const panels = new Map()
  const modelSlot = 'conversation.input.model'
  const modelControl = {options: {}, component: () => null, inject(id) {
    return {directory: context.get('modelDirectories').directoryFor(id).store}
  }}
  const blocks = new Map()
  const conversation = {blocks: {
    set: (id, value) => blocks.set(id, value),
    storeFor: id => ({getSnapshot: () => blocks.get(id), subscribe: () => () => {}}),
  }}
  const ctx = { layout, sessions: {}, conversation, ...context, slots: {
    inject(slot, register) {
      const dispose = register()
      assert.ok([...slots.values()].some(({ spec }) => spec.name === slot))
      return dispose
    },
    register(spec, component) {
      const id = spec.name + ':' + (spec.key ?? spec.id)
      slots.set(id, { spec, component })
      if (spec.name === SLOT) panels.set(spec.key, component)
      return () => {
        slots.delete(id)
        if (spec.name === SLOT) panels.delete(spec.key)
      }
    },
    entriesOfSlot(name) {
      const entries = [...slots.values()].filter(({ spec }) => spec.name === name)
        .map(({ spec, component }) => ({ options: spec, component, inject: spec.inject }))
      return name === modelSlot && !entries.length ? [modelControl] : entries
    },
  } }
  if (strictWorkspaceAccess) assert.ok(plugin.inject.includes('workspaces'), 'Cordis must wait for the workspace provider')
  plugin.apply(strictWorkspaceAccess ? new Proxy(ctx, {
    get(target, key, receiver) {
      if (key === 'workspaces') throw new Error('cannot get property "workspaces" without inject')
      return Reflect.get(target, key, receiver)
    },
  }) : ctx)
  assert.deepEqual(dependencies, ['react', '@deepseek-ai/dsh-client-ui-primitives',
    ...(modules['react-dom/client'] ? ['react-dom/client', 'react-dom'] : [])])
  const sidebarEntries = [...slots.values()].filter(({ spec }) => spec.name === SIDEBAR_SLOT)
  const [sidebar] = sidebarEntries
  const sessionMenu = slots.get('sidebar.workspaces.session.menu.item:multipane.open-workbench')?.component
  const deleteMenu = slots.get('sidebar.workspaces.session.menu.item:multipane.delete-session')?.component
  assert.deepEqual([...panels.keys()], [sidebar.spec.id, 'multipane-web'])
  assert.equal(sidebar.spec.label(), sidebarLabel)
  assert.equal(typeof sessionMenu, 'function')
  for (const { spec, component } of slots.values()) {
    if (spec.name !== SLOT) continue
    if (spec.key !== 'multipane-web') {
      assert.ok(Object.values(spec.children).some((entry) => entry.scope === 'session'))
    }
    assert.equal(typeof component, 'function')
  }
  assert.equal(typeof sidebar.component, 'function')
  function modelFor(sessionId) {
    const [entry] = ctx.slots.entriesOfSlot(modelSlot)
    return entry.component({sessionId, ...entry.inject(sessionId)}).props
  }
  return { panels, modelFor, panelId: sidebar.spec.id, sessionMenu, deleteMenu, sidebarLabel: sidebar.spec.label,
    sidebarEntries: sidebarEntries.map(({spec}) => ({id: spec.id, label: spec.label()})), parseReply: plugin.parseReply }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  test('web chat opens from the workspace menu without adding a second plugin sidebar entry', async t => {
    const React = {
      createElement: (type, props, ...children) => ({type, props, children}),
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect() {},
      useRef: value => ({current: value}),
    }
    const browser = {acquire() {}, release() {}, onOpenRequested() {}}
    for (const [bridge, capable] of [[undefined, false], [{acquire() {}}, false], [browser, true]]) {
      let panelId = 'existing-panel', update, workspaceMenu
      const selected = []
      const layout = {
        panelInfo: {getSnapshot: () => ({activePanelId: panelId}), subscribe: listener => { update = listener; return () => {} }},
        selectPanel(id) { selected.push(id); panelId = id; update?.() },
      }
      const client = await loadClient(React, {
        dshDesktop: {browser: bridge},
        fetch: () => assert.fail('opening the web panel must not open a project or a workbench'),
      }, layout, {
        effect(callback, label) {
          if (label === 'qask: panel selection') t.after(callback())
        },
        inject(keys, callback) {
          if (!keys.includes('contextMenus')) return
          callback({
            get: () => ({register(spec) {
              if (spec.target === 'workspace') workspaceMenu = spec
              return () => {}
            }}),
            effect(register) { t.after(register()) },
          })
        },
      })
      assert.deepEqual(client.sidebarEntries.map(entry => entry.id), ['multipane'])
      const action = workspaceMenu.resolve({path: '/workspace'}).find(entry => entry.id === 'web')
      assert.equal(action?.label === '网页对话', capable)
      assert.equal(typeof client.panels.get(client.panelId)({}).props.onWeb === 'function', capable)
      if (action) action.run()
      else layout.selectPanel('multipane-web')
      const web = client.panels.get('multipane-web')()
      assert.equal(web.props.standalone, true)
      if (!capable) {
        const rendered = web.type(web.props)
        assert.equal(rendered.children.length, 1)
        assert.deepEqual(Array.from(rendered.children[0].children[0].children), ['当前环境不支持内嵌浏览器'])
      }
      web.props.onBack()
      assert.deepEqual(selected, ['multipane-web', 'existing-panel'])
      if (!capable) continue
      const workbench = () => client.panels.get(client.panelId)({}).props
      workbench().onOpen('source')
      const task = workbench()
      task.onVisibleRun(task.intent.key, 'runA')
      task.onWeb('stale', {}, {text: 'expired'})
      assert.equal(panelId, client.panelId)
      task.onWeb('runA', {focused: 'routeA'}, {text: 'project A'})
      const linked = client.panels.get('multipane-web')()
      assert.equal(linked.props.key, 'runA')
      assert.equal(linked.props.projectMaterial.text, 'project A')
      linked.props.onBack()
      assert.equal(workbench().intent.webReturnView.focused, 'routeA')
      assert.equal(workbench().intent.runId, 'runA')
      workspaceMenu.resolve({path: '/B'}).find(entry => entry.id === 'web').run()
      const independent = client.panels.get('multipane-web')()
      assert.equal(independent.props.standalone, true)
      assert.equal(independent.props.key, 'standalone-web')
      assert.equal(independent.props.projectMaterial, undefined)
      independent.props.onBack()
      assert.equal(panelId, null)
      workbench().onOpen('source')
      const second = workbench()
      second.onWeb('runA', {}, {text: 'private'})
      action.run()
      const switched = client.panels.get('multipane-web')()
      assert.equal(switched.props.key, 'standalone-web')
      assert.equal(switched.props.projectMaterial, undefined)
    }
  })

  test('standalone web window menu follows the host capability instead of the platform name', async () => {
    const requested = []
    let workspaceMenu
    const React = {
      createElement: (type, props, ...children) => ({type, props, children}),
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect() {},
      useRef: value => ({current: value}),
    }
    await loadClient(React, {
      navigator: {platform: 'MacIntel'},
      async fetch(url) {
        const method = url.split('/').at(-1)
        requested.push(method)
        if (method === 'native.web.capabilities') return {status: 200, text: async () => JSON.stringify({ok: true, value: {window: false}})}
        assert.fail('unexpected request ' + method)
      },
    }, {
      panelInfo: {getSnapshot: () => ({activePanelId: null})},
      selectPanel() {},
    }, {
      get: () => undefined,
      effect() {},
      inject(keys, callback) {
        if (!keys.includes('contextMenus')) return
        callback({
          get: () => ({register(spec) {
            if (spec.target === 'workspace') workspaceMenu = spec
            return () => {}
          }}),
          effect(register) { register() },
        })
      },
    })
    await new Promise(setImmediate)
    assert.ok(requested.includes('native.web.capabilities'))
    const actions = workspaceMenu.resolve({path: '/workspace'})
    assert.equal(actions.some(action => action.id === 'web-window'), false)
  })

  test('client disposal resets host locale and registers native link cleanup without panel subscriptions', async () => {
    const effects = new Map()
    let reads = 0
    const locale = {getSnapshot() { reads++; return {active: 'en'} }}
    const client = await loadClient({createElement() {}}, {document: {documentElement: {lang: 'zh-CN'}}},
      {}, {
        get: key => key === 'locale' ? locale : undefined,
        effect(register, label) { if (label !== 'qask: styles') effects.set(label, register()) },
      }, {sidebarLabel: 'Qask'})
    const cancelLinks = effects.get('qask: native sidebar links')
    assert.equal(typeof cancelLinks, 'function')
    cancelLinks()
    effects.get('qask: host language')()
    const priorReads = reads
    assert.equal(client.sidebarLabel(), '请外援')
    assert.equal(reads, priorReads)
    assert.equal(typeof effects.get('qask: workbench menu lifetime'), 'function')
  })

  test('first activation registers the workbench when an optional service read returns undefined', async () => {
    const effects = []
    const { panels, panelId } = await loadClient({ createElement() {} }, { document: { body: {} } }, {}, {
      get: () => undefined,
      effect(_register, label) { effects.push(label) },
    }, { strictWorkspaceAccess: true })
    assert.ok(panels.has(panelId))
    assert.ok(!effects.includes('qask: project workbench rows'), 'a host without DOM observation keeps its unmodified sidebar')
  })

  test('follows the native selection while the previous and next main views are both retained', async t => {
    const retained = new Set()
    const requests = []
    const sessionListeners = new Set()
    const selectionListeners = new Set()
    let selected = 'old'
    const workspace = { selection: {
      getSnapshot: () => selected ? {sessionId: selected} : {},
      subscribe(listener) {
        selectionListeners.add(listener)
        return () => selectionListeners.delete(listener)
      },
    } }
    const client = await loadClient({
      createElement: (type, props) => ({type, props}),
      useState: initial => [typeof initial === 'function' ? initial() : initial],
      useEffect() {},
    }, {
      AbortController,
      setTimeout() { return 1 },
      clearTimeout() {},
      setInterval() { return 1 },
      clearInterval() {},
      async fetch(url, {body}) {
        assert.equal(url, '/qask/api/notifications')
        requests.push(JSON.parse(body).sourceSessionId)
        return {status: 200, text: async () => '{"ok":true,"value":{}}'}
      },
    }, {
      panelInfo: {getSnapshot: () => ({activePanelId: null})},
    }, {
      sessions: {list: {
        getSnapshot: () => ({byId: {
          old: {retainedBy: {mainView: Number(retained.has('old'))}},
          next: {retainedBy: {mainView: Number(retained.has('next'))}},
        }}),
        subscribe(listener) {
          sessionListeners.add(listener)
          return () => sessionListeners.delete(listener)
        },
      }},
      get: name => name === 'uiWorkspace' ? workspace : undefined,
      inject(names, callback) {
        if (names.includes('uiWorkspace')) callback({
          get: () => workspace,
          effect: register => { t.after(register()) },
        })
      },
      effect(register, label) {
        if (label === 'qask: comparison notifications') t.after(register())
      },
    })
    const workbench = client.panels.get(client.panelId)
    await new Promise(setImmediate)
    assert.deepEqual(requests, [], 'persisted selection alone is not a mounted session')
    // Origin capture may trust the persisted selection while the conversation
    // owns the main panel; polling must keep requiring a retained view.
    assert.equal(workbench({sessionId: 'old'}).props.intent.contextSessionId, 'old',
      'the origin capture uses the persisted selection before the view is retained')

    retained.add('old')
    sessionListeners.forEach(listener => listener())
    await new Promise(setImmediate)
    assert.deepEqual(requests, ['old'])

    // rc.5 retains the next view, updates uiWorkspace.selection, then releases the old view.
    retained.add('next')
    sessionListeners.forEach(listener => listener())
    selected = 'next'
    selectionListeners.forEach(listener => listener())
    assert.equal(workbench({sessionId: 'old'}).props.intent.contextSessionId, 'next')
    await new Promise(setImmediate)
    assert.deepEqual(requests, ['old', 'next'])

    selected = undefined
    selectionListeners.forEach(listener => listener())
    assert.equal(workbench({sessionId: 'old'}).props.intent.contextSessionId, undefined)
    await new Promise(setImmediate)
    assert.deepEqual(requests, ['old', 'next'])
  })

  test('closing a standalone workbench restores the native session selected during startup', async () => {
    let selected = 'original'
    const opened = []
    const workspace = {
      selection: {getSnapshot: () => ({sessionId: selected})},
      openSession(id) { opened.push(id); selected = id },
    }
    const {panels, panelId} = await loadClient({
      createElement: (type, props) => ({type, props}),
      useState: initial => [typeof initial === 'function' ? initial() : initial],
      useEffect() {},
    }, {}, {
      panelInfo: {getSnapshot: () => ({activePanelId: null})},
      beginNavigation: () => new AbortController().signal,
      selectPanel() {},
    }, {
      sessions: {list: {getSnapshot: () => ({byId: {}})}},
      get: name => name === 'uiWorkspace' ? workspace : name === 'sidebarRight' ? {mounted: {}} : undefined,
    })
    panels.get(panelId)({}).props.onStandalone('/fixture/project')
    const workbench = panels.get('conversation')({})
    workbench.props.onOpenSession('candidate')
    workbench.props.onExit()
    assert.deepEqual(opened, ['candidate', 'original'])
    assert.equal(panels.has('conversation'), false)
  })

  let state, effect, selectedPanel, openedSession
  let requestedSession
  let includePending
  let groupRequestFailed = false
  const cwd = '/fixture/project'
  const groups = ['recent', 'last-opened'].map(id => ({
    id, entry: 'standalone', sourceCwd: cwd, members: [{ sessionId: 'member' }],
  }))
  const { panels, panelId, sessionMenu } = await loadClient({
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      if (state === undefined) state = typeof initial === 'function' ? initial() : initial
      return [state, (value) => { state = value }]
    },
    useEffect(callback) { effect = callback },
  }, {
    AbortController,
    localStorage: { getItem: (key) => key === 'dsh-multipane:last-workbench:' + cwd ? 'last-opened' : null },
    async fetch(_url, { body }) {
      const payload = JSON.parse(body)
      requestedSession = payload.sessionId
      includePending = payload.includePending
      if (groupRequestFailed) return {status: 500, text: async () => '{}'}
      const value = requestedSession === 'source' ? [{ id: 'pending', entry: 'task', sourceCwd: cwd, sourceSessionId: 'source',
        pendingPreparation: true, members: [{ sessionId: 'source' }] }] : groups
      return { status: 200, text: async () => JSON.stringify({ ok: true, value }) }
    },
  }, { selectPanel: (id) => { selectedPanel = id } }, {
    get: (name) => name === 'uiWorkspace' ? { openSession: (id) => { openedSession = id } } : undefined,
  })
  let menuOpen = true
  const menuProps = { sessionId: 'member', useMenuOpenState: () => [menuOpen, (value) => { menuOpen = value }] }
  assert.equal(sessionMenu(menuProps), null)
  const cleanup = effect()
  await new Promise(setImmediate)
  assert.equal(requestedSession, 'member')
  assert.equal(includePending, true)
  const menuItem = sessionMenu(menuProps)
  assert.equal(menuItem.children[0], '打开所属工作台')
  menuItem.props.onClick()
  assert.equal(menuOpen, false)
  assert.equal(selectedPanel, panelId)
  cleanup()
  state = undefined
  const workbench = panels.get(panelId)({})
  assert.equal(workbench.props.intent.runId, 'last-opened')
  assert.equal(workbench.props.onOpenSession('member'), true)
  assert.equal(openedSession, 'member')

  menuOpen = true
  groups.forEach(group => { group.deletionPending = true })
  assert.equal(sessionMenu(menuProps), null)
  await effect()
  await new Promise(setImmediate)
  assert.equal(sessionMenu(menuProps), null, 'deletion pending workbenches are unavailable in the native menu')
  groups.forEach(group => { delete group.deletionPending })
  effect()
  await new Promise(setImmediate)
  assert.ok(sessionMenu(menuProps))
  groupRequestFailed = true
  effect()
  await new Promise(setImmediate)
  assert.equal(sessionMenu(menuProps), null, 'a failed lookup clears the earlier native menu entry')
  groupRequestFailed = false

  state = undefined
  menuOpen = true
  const pendingProps = { ...menuProps, sessionId: 'source' }
  assert.equal(sessionMenu(pendingProps), null)
  const stopPendingMenu = effect()
  await new Promise(setImmediate)
  const pendingMenuItem = sessionMenu(pendingProps)
  assert.equal(pendingMenuItem.children[0], '继续准备请外援')
  pendingMenuItem.props.onClick()
  assert.equal(selectedPanel, panelId)
  stopPendingMenu()
  state = undefined
  const task = panels.get(selectedPanel)({})
  assert.equal(task.props.intent.runId, 'pending')
  assert.equal(task.props.intent.sourceSessionId, 'source')

  let poll, noticePanel = null
  const notificationCadences = []
  const notices = []
  let phase = 'waiting_source'
  const incoming = await loadClient({ createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial], useEffect() {},
  }, {
    AbortController,
    setTimeout() { return 1 },
    clearTimeout() {},
    setInterval(callback, delay) { poll = callback; notificationCadences.push(delay); return 1 },
    clearInterval() {},
    async fetch(url, {body}) {
      assert.equal(url, '/qask/api/notifications')
      notices.push(JSON.parse(body))
      return {status: 200, text: async () => JSON.stringify({ok: true, value: {cursor: 'from-tool',
        run: {id: 'from-tool', phase, sourceSessionId: 'source', createdAt: new Date(Date.now() + 1000).toISOString()}}})}
    },
  }, {panelInfo: {getSnapshot: () => ({activePanelId: noticePanel})}, selectPanel: (id) => { noticePanel = id }}, {
    sessions: {list: {getSnapshot: () => ({byId: {source: {retainedBy: {mainView: 1}}}})}},
    effect(callback, label) { if (label === 'qask: comparison notifications') callback() },
  })
  await new Promise(setImmediate)
  assert.deepEqual(notificationCadences, [60_000, 2_000], 'an idle source backs off until a comparison is tracked')
  notices.length = 0
  await poll()
  assert.equal(noticePanel, null, 'waiting for source settlement does not interrupt the source panel')
  phase = 'waiting_layout'
  await poll()
  assert.deepEqual(notices, [{sourceSessionId: 'source', summaryOnly: true}, {sourceSessionId: 'source', summaryOnly: true}],
    'a deferred notice must not advance the cursor')
  assert.equal(noticePanel, 'multipane', 'a layout choice opens without a source event boundary')
  assert.equal(incoming.panels.get(noticePanel)({}).props.intent.runId, 'from-tool')

  function element() {
    const listeners = new Map()
    const attributes = new Map()
    let text = ''
    return {children: [], dataset: {}, isConnected: true,
      get textContent() { return this.children.length ? this.children.map(child => child.textContent).join('') : text },
      set textContent(value) { text = value; this.children = [] },
      append(...children) {
        for (const child of children) { child.parentNode = this; this.children.push(child) }
      },
      before(child) {
        child.parentNode = this.parentNode
        const siblings = this.parentNode.children
        siblings.splice(siblings.indexOf(this), 0, child)
      },
      prepend(...children) { this.children.unshift(...children) },
      replaceChildren(...children) { this.children = children },
      setAttribute(name, value) { attributes.set(name, value) },
      getAttribute(name) { return attributes.get(name) },
      removeAttribute(name) { attributes.delete(name) },
      toggleAttribute(name, force) { if (force) attributes.set(name, ''); else attributes.delete(name) },
      getBoundingClientRect() { return {left: 12, bottom: 34} },
      matches(selector) { return selector === ':focus-visible' },
      contains() { return false }, focus() {},
      addEventListener(type, listener) { listeners.set(type, listener) },
      removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type) },
      showModal() { this.open = true },
      close() { this.open = false; listeners.get('close')?.() },
      remove() {
        this.isConnected = false
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this)
      },
      dispatch(type, event) { listeners.get(type)?.(event) },
      click() { if (!this.disabled) return listeners.get('click')?.({stopPropagation() {}}) }}
  }
  function findNode(root, predicate) {
    const queue = [...(root.children ?? [])]
    while (queue.length) {
      const node = queue.shift()
      if (predicate(node)) return node
      queue.push(...(node.children ?? []))
    }
    return undefined
  }
  function dialogDocument(body) {
    const document = {
      body,
      activeElement: body,
      createElement(tag) {
        const node = element()
        node.tagName = tag.toUpperCase()
        node.focus = () => { document.activeElement = node }
        if (tag === 'dialog') {
          const showModal = node.showModal
          node.showModal = function () {
            showModal.call(this)
            findNode(this, (child) => child.autofocus && !child.disabled)?.focus()
          }
        }
        return node
      },
    }
    return document
  }
  const dialogReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {},
  }
  const body = element()
  const nativeDocument = dialogDocument(body)
  const trigger = nativeDocument.createElement('button')
  body.append(trigger)
  trigger.focus()
  const deleted = []
  let previewCount = 0
  const native = await loadClient(dialogReact, {
    document: nativeDocument,
    async fetch(url, args) {
      const payload = JSON.parse(args.body)
      deleted.push({url, payload})
      let value = {status: 'removed'}
      if (url.endsWith('.preview')) {
        previewCount++
        if (previewCount === 1) {
          return {status: 409, text: async () => JSON.stringify({ok: false, error: {code: 'busy', message: '会话仍在运行。'}})}
        }
        value = {title: '原生会话', directories: [previewCount === 2 ? '/tmp/native' : '/tmp/refreshed'],
          workbenches: [], token: 'token-' + previewCount}
        if (previewCount === 4) value = {title: '', directories: [], workbenches: [], token: 'token-4', pending: true}
      } else if (payload.token === 'token-2') {
        return {status: 409, text: async () => JSON.stringify({ok: false, error: {code: 'stale', message: '删除确认已过期。'}})}
      } else if (payload.token === 'token-3') {
        return {status: 409, text: async () => JSON.stringify({ok: false, error: {code: 'pending', message: '删除尚未完成，请重新核对后再试。'}})}
      }
      return {status: 200, text: async () => JSON.stringify({ok: true, value})}
    },
  }, {}, {effect() {}})
  let nativeMenuOpen = true
  const item = native.deleteMenu({sessionId: 'ordinary', useMenuOpenState: () => [nativeMenuOpen, (open) => { nativeMenuOpen = open }]})
  item.props.onClick()
  assert.equal(nativeMenuOpen, false)
  const dialog = findNode(body, (node) => node.tagName === 'DIALOG')
  assert.ok(dialog?.open, 'the native confirmation opens as a modal')
  assert.equal(nativeDocument.activeElement.textContent, '取消')
  assert.equal(dialog.getAttribute('aria-labelledby'), 'multipane-delete-title')
  assert.match(findNode(dialog, (node) => node.tagName === 'H2').textContent, /永久删除会话|永久删除「原生会话」？/)
  assert.equal(findNode(dialog, (node) => node.tagName === 'BUTTON' && node.textContent === '永久删除').disabled, true,
    'deletion waits for the preview before it can be confirmed')
  await new Promise(setImmediate)
  const confirmation = findNode(dialog, (node) => node.tagName === 'BUTTON' && node.textContent === '永久删除')
  const retryPreview = () => findNode(dialog, (node) => node.tagName === 'BUTTON' && node.textContent === '重新核对')
  const error = findNode(dialog, (node) => node.getAttribute('role') === 'alert')
  assert.equal(error.textContent, '会话仍在运行。')
  assert.doesNotMatch(dialog.textContent, /正在核对/)
  assert.equal(confirmation.disabled, true)
  assert.ok(retryPreview())
  retryPreview().click()
  await new Promise(setImmediate)
  assert.equal(confirmation.disabled, false)
  assert.ok(findNode(dialog, (node) => node.children?.some(child => child.textContent === '/tmp/native')), 'preserved locations stay visible')
  confirmation.click()
  await new Promise(setImmediate)
  assert.equal(error.textContent, '删除确认已过期。')
  assert.equal(confirmation.disabled, true)
  assert.doesNotMatch(dialog.textContent, /\/tmp\/native/)
  assert.equal(nativeDocument.activeElement, retryPreview(), 'expired confirmation focuses preview retry')
  confirmation.click()
  assert.equal(deleted.length, 3, 'the expired token cannot be submitted again')
  retryPreview().click()
  await new Promise(setImmediate)
  assert.equal(deleted.length, 4, 'refresh asks for a preview only')
  assert.equal(confirmation.disabled, false)
  assert.equal(nativeDocument.activeElement.textContent, '取消', 'the refreshed preview leaves focus on a safe action')
  assert.match(dialog.textContent, /\/tmp\/refreshed/)
  confirmation.click()
  await new Promise(setImmediate)
  assert.equal(nativeDocument.activeElement, retryPreview())
  retryPreview().click()
  await new Promise(setImmediate)
  assert.equal(confirmation.textContent, '继续永久删除')
  assert.equal(confirmation.disabled, false)
  assert.match(dialog.textContent, /此会话已确认删除，继续完成剩余步骤。/)
  confirmation.click()
  await new Promise(setImmediate)
  assert.deepEqual(deleted, [
    {url: '/qask/api/native.session.delete.preview', payload: {sessionId: 'ordinary'}},
    {url: '/qask/api/native.session.delete.preview', payload: {sessionId: 'ordinary'}},
    {url: '/qask/api/native.session.delete', payload: {sessionId: 'ordinary', token: 'token-2'}},
    {url: '/qask/api/native.session.delete.preview', payload: {sessionId: 'ordinary'}},
    {url: '/qask/api/native.session.delete', payload: {sessionId: 'ordinary', token: 'token-3'}},
    {url: '/qask/api/native.session.delete.preview', payload: {sessionId: 'ordinary'}},
    {url: '/qask/api/native.session.delete', payload: {sessionId: 'ordinary', token: 'token-4'}},
  ])
  assert.deepEqual(body.children, [trigger], 'a removed session closes the dialog')
  assert.equal(nativeDocument.activeElement, trigger, 'closing restores focus to its trigger')

  await test('Desktop mounts grouped conversations under project rows with live status, native menus and safe cleanup', async () => {
    const groupBody = element()
    const tree = element()
    const section = Object.assign(element(), {parentElement: tree,
      insertBefore(child, before) {
        this.children = this.children.filter(node => node !== child)
        child.parentNode = child.parentElement = this
        this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child)
        Object.defineProperty(child, 'nextSibling', {configurable: true,
          get: () => this.children[this.children.indexOf(child) + 1]})
      }})
    const anchor = element()
    section.insertBefore(anchor)
    const row = Object.assign(element(), {parentElement: anchor, closest: () => tree})
    row.setAttribute('data-row-key', 'workspace:project')
    row.setAttribute('aria-expanded', 'true')
    const nativeRows = ['archive-exclusive', 'archive-source', 'archive-pinned', 'archive-shared'].map(id => {
      const session = element()
      session.closest = () => tree
      session.setAttribute('data-row-key', 'session:' + id)
      return session
    })
    const ordinary = element()
    ordinary.setAttribute('data-row-key', 'session:ordinary')
    for (const session of [nativeRows[2], ordinary]) {
      session.matches = selector => selector.includes('session:')
      section.insertBefore(session)
    }
    tree.querySelectorAll = (selector) => selector.includes('workspace:') ? [row] : nativeRows
    const registeredMenus = new Map()
    const openedMenus = []
    const archiveNotices = []
    const menus = {
      register(provider) { registeredMenus.set(provider.target, provider) },
      open(target, point) { openedMenus.push({target, point}) },
      notify(text, success, action) { archiveNotices.push({text, success, action}) },
    }
    let nativeMenusAvailable = false
    const changeEvents = new EventTarget()
    let changeCount = 0
    changeEvents.addEventListener('qask-workbenches-changed', () => { changeCount++ })
    let reducedMotion = true
    let nextFrame
    const groupRequests = []
    const timers = new Map()
    let timerId = 0
    const navigation = []
    let activePanel = null
    let panelChanged
    let workspaceChanged
    let sessionListChanged
    let sessionRunning = false
    let workspacePath = cwd
    let disposeGroupRows
    let activeNativeSessionId
    let sessionStatuses = new Map()
    const statusListeners = new Set()
    let readingReady = true
    let notifyReady
    const nativeSessionStatus = {
      readingReady: {
        getSnapshot: () => readingReady,
        subscribe(listener) { notifyReady = listener; return () => { notifyReady = undefined } },
      },
      async mark(id, unread) {
        assert.equal(unread, false)
        setSessionStatuses([...sessionStatuses].filter(([key]) => key !== id))
      },
      getSnapshot: () => sessionStatuses,
      subscribe(listener) { statusListeners.add(listener); return () => statusListeners.delete(listener) },
    }
    function setSessionStatuses(entries) {
      sessionStatuses = new Map(entries)
      for (const listener of statusListeners) listener()
    }
    let releaseLateDelete
    const lateDelete = new Promise((resolve) => { releaseLateDelete = resolve })
    const runSidebarTimer = () => {
      assert.equal(timers.size, 1)
      const [id, {callback, delay}] = timers.entries().next().value
      timers.delete(id)
      callback()
      return delay
    }
    const flushSidebar = async () => {
      assert.equal(runSidebarTimer(), 120)
      await new Promise(setImmediate)
    }
    const memberUpdatedAt = Date.now() - 75 * 60_000
    let ordinaryTime = memberUpdatedAt + 1000
    const groupFixtures = [
      {id: 'empty', title: '没有成员的记录', members: [], dismissedAt: '2025-01-02'},
      {id: 'legacy', title: '旧组合', phase: 'running'},
      {id: 'adopted', title: '已采用组合', phase: 'ready', selectedRouteId: 'chosen', canForget: false},
      {id: 'failed', title: '删除失败组合'},
      {id: 'background', title: '后台组合'},
      {id: 'task', title: '任务组合', entry: 'task', sourceSessionId: 'task-source', dismissedAt: '2025-01-02'},
      {id: 'late', title: '延迟删除组合'},
      {id: 'dissolve', title: '待解散组合', phase: 'ready'},
      {id: 'archive', title: '归档组合', sourceSessionId: 'archive-source', updatedAt: new Date(memberUpdatedAt - 3_600_000).toISOString(), members: [
        {sessionId: 'archive-exclusive', title: '专属会话', createdByWorkbench: true},
        {sessionId: 'archive-source', title: '来源会话'},
        {sessionId: 'archive-pinned', title: '置顶会话', createdByWorkbench: true},
        {sessionId: 'archive-shared', title: '共享会话', createdByWorkbench: true},
      ]},
      {id: 'other', title: '共享所在组合', members: [{sessionId: 'archive-shared', title: '共享会话'},
        {sessionId: 'retained', title: '保留对话', retainedChat: true, createdByWorkbench: true}]},
    ].map((group) => ({entry: 'standalone', sourceCwd: cwd, ...group, workspaceId: 'project', createdAt: '2025-01-01',
      members: group.members ?? [{sessionId: group.id + '-session', title: group.title + '成员'}]}))
    let groupListBehavior = 'pending'
    let groupListRead
    const groupListReply = (value) => ({status: 200, text: async () => JSON.stringify({ok: true, value})})
    let dissolveBlocked = true
    const documentEvents = new EventTarget()
    const groupDocument = Object.assign(dialogDocument(groupBody), {
      createDocumentFragment: element,
      querySelector: () => row,
      visibilityState: 'visible',
      addEventListener: documentEvents.addEventListener.bind(documentEvents),
      removeEventListener: documentEvents.removeEventListener.bind(documentEvents),
    })
    const StateDot = () => {}
    let renderedDots = []
    let unmounted = false
    const createElement = groupDocument.createElement
    groupDocument.createElement = tag => {
      const node = createElement(tag)
      node.querySelectorAll = selector => {
        if (selector !== '[data-dsh-workbench-status] .dsh-project-workbenches__status') return []
        function collect(parent) {
          return parent.children.flatMap(child => {
            if (child.className !== 'dsh-project-workbenches__status') return collect(child)
            return parent.getAttribute('data-dsh-workbench-status') ? [{parentElement: parent}] : []
          })
        }
        return collect(node)
      }
      return node
    }
    const draftKey = 'dsh-multipane:web-chat:broadcast:run:dissolve'
    const drafts = new Map([[draftKey, 'web'], [draftKey + '-other', 'keep']])
    const {panels: groupPanels} = await loadClient(dialogReact, {
      localStorage: {getItem: key => drafts.get(key) ?? null, removeItem: key => drafts.delete(key)},
      document: groupDocument,
      AbortController,
      Event,
      addEventListener: changeEvents.addEventListener.bind(changeEvents),
      dispatchEvent: changeEvents.dispatchEvent.bind(changeEvents),
      removeEventListener: changeEvents.removeEventListener.bind(changeEvents),
      matchMedia: () => ({matches: reducedMotion}),
      requestAnimationFrame(callback) { nextFrame = callback; return 1 },
      cancelAnimationFrame() { nextFrame = undefined },
      MutationObserver: class { observe() {} disconnect() {} },
      queueMicrotask,
      setTimeout(callback, delay) { timers.set(++timerId, {callback, delay}); return timerId },
      clearTimeout(id) { timers.delete(id) },
      async fetch(url, {body, signal}) {
        assert.ok(url.startsWith('/qask/api/'))
        const method = 'comparison.' + url.split('/').at(-1)
        const payload = JSON.parse(body)
        groupRequests.push({method, payload})
        let value
        switch (method) {
          case 'comparison.workbenches':
            assert.equal(payload.archiveFilter, 'all')
            if (groupListBehavior === 'pending') return new Promise(resolve => {
              groupListRead = {signal, respond: (groups) => resolve(groupListReply(groups))}
            })
            if (groupListBehavior === 'error') {
              return {status: 500, text: async () => JSON.stringify({ok: false, error: {message: '暂时无法读取列表。'}})}
            }
            value = groupFixtures
            break
          case 'comparison.workbench.archive':
            value = {id: payload.runId, archivedAt: '2026-11-19T09:00:00.000Z'}
            groupFixtures.find(group => group.id === payload.runId).archivedAt = value.archivedAt
            break
          case 'comparison.workbench.unarchive':
            delete groupFixtures.find(group => group.id === payload.runId).archivedAt
            value = {id: payload.runId}
            break
          case 'comparison.workbench.dissolve': {
            assert.deepEqual(payload, {runId: 'dissolve'})
            if (dissolveBlocked) {
              dissolveBlocked = false
              return {status: 409, text: async () => JSON.stringify({ok: false, error: {message: '会话仍在执行，请稍后重试。'}})}
            }
            groupFixtures.splice(groupFixtures.findIndex(group => group.id === payload.runId), 1)
            value = {dissolved: true}
            break
          }
          case 'comparison.workbench.delete.preview':
            value = {title: groupFixtures.find(group => group.id === payload.runId).title, directories: ['/project'],
              workbenches: [], token: payload.runId + '-token', requiresRestart: false,
              sessionCount: 2, preservedSessionCount: 1}
            break
          case 'comparison.workbench.delete':
            if (payload.runId === 'legacy') {
              groupFixtures.find(group => group.id === payload.runId).deletionPending = true
              value = {status: 'pending'}
            } else {
              if (payload.runId === 'failed') {
                return {status: 409, text: async () => JSON.stringify({ok: false, error: {message: '删除失败'}})}
              }
              if (payload.runId === 'late') await lateDelete
              const index = groupFixtures.findIndex(group => group.id === payload.runId)
              assert.notEqual(index, -1)
              groupFixtures.splice(index, 1)
              value = {status: 'removed'}
            }
            break
          default: assert.fail('Unexpected method ' + method)
        }
        return {status: 200, text: async () => JSON.stringify({ok: true, value})}
      },
    }, {
      panelInfo: {
        getSnapshot: () => ({activePanelId: activePanel}),
        subscribe(listener) { panelChanged = listener; return () => { panelChanged = undefined } },
      },
      selectPanel(id) {
        activePanel = id
        navigation.push(['panel', id])
        panelChanged?.()
      },
    }, {
      sessions: {list: {getSnapshot: () => ({byId: {
        ordinary: {updatedAt: ordinaryTime},
        'archive-exclusive': {updatedAt: memberUpdatedAt, running: sessionRunning,
          retainedBy: {mainView: Number(activeNativeSessionId === 'archive-exclusive')}},
        'archive-pinned': {updatedAt: memberUpdatedAt + 3_600_000, blank: true,
          retainedBy: {mainView: Number(activeNativeSessionId === 'archive-pinned')}},
      }, projectionsBySession: {
        'archive-exclusive': {values: {subagentCatalog: [{id: 'child'}]}},
        'archive-source': {values: {subagentCatalog: [{id: 'child'}]}},
      }}), subscribe(listener) { sessionListChanged = listener; return () => { sessionListChanged = undefined } }}},
      get(name) {
        if (name === 'uiWorkspace') return {openSession(id) {
          navigation.push(['session', id])
          activeNativeSessionId = id
          if (sessionStatuses.has(id)) setSessionStatuses([...sessionStatuses].filter(([sessionId]) => sessionId !== id))
        }}
        if (name === 'contextMenus' && nativeMenusAvailable) return menus
        if (name === 'workspaces') return {list: {
          getSnapshot: () => ({pinnedSessionIds: ['archive-pinned'], items: [{workspaceId: 'project', path: workspacePath}]}),
          subscribe(listener) { workspaceChanged = listener; return () => { workspaceChanged = undefined } },
        }}
      },
      inject(names, callback) {
        if (names.includes('contextMenus')) callback({get: () => menus, effect: (register) => register()})
        if (names.includes('uiSession.sessionStatus')) callback({
          get: () => ({sessionStatus: nativeSessionStatus}), effect: register => register(),
        })
      },
      effect(callback, label) {
        if (label === 'qask: project workbench rows') disposeGroupRows = callback()
        else if (label === 'qask: panel selection') callback()
      },
    }, {modules: {
      '@deepseek-ai/dsh-client-ui-primitives': {StateDot},
      'react-dom/client': {createRoot: () => ({
        render(nodes) { renderedDots = nodes },
        unmount() { unmounted = true },
      })},
      'react-dom': {createPortal: (node, slot) => ({node, slot})},
    }})
    function findElement(node, matches) {
      if (matches(node)) return node
      return node.children.map((child) => findElement(child, matches)).find(Boolean)
    }
    const findAction = (node, label) => findElement(node, (child) => child.getAttribute('aria-label') === label)
    function showGroup(title, runId) {
      findAction(section, '打开工作台 ' + title).click()
      assert.equal(activePanel, 'multipane')
      const {props} = groupPanels.get(activePanel)({})
      assert.equal(props.intent.runId, runId)
      props.onVisibleRun(props.intent.key, runId)
      navigation.length = 0
      return props
    }

    const currentDialog = () => findNode(groupBody, (node) => node.tagName === 'DIALOG')
    const dialogButton = (text) => findNode(currentDialog(), (node) => node.tagName === 'BUTTON' && node.textContent === text)
    const dialogSubject = () => findNode(currentDialog(), node => node.id === 'multipane-delete-subject')
    const dialogHeading = () => findNode(currentDialog(), (node) => node.tagName === 'H2')
    const dialogDescription = () => findNode(currentDialog(), node => node.id === 'multipane-delete-description')
    const dialogDetails = () => {
      const dialog = currentDialog()
      return dialog && (dialog.children[0].children[1].children.find((node) => node.className === 'dsh-comparison__session-delete-details'))
    }
    const settleGroupDialog = () => new Promise(setImmediate)

    async function prepareGroupDeletion(title) {
      const action = findAction(section, '删除组合会话「' + title + '」')
      assert.equal(action.type, 'button')
      action.click()
      assert.ok(currentDialog()?.open, 'the native confirmation opens as a modal')
      return {
        heading: dialogHeading,
        description: dialogDescription,
        details: dialogDetails,
        settle: settleGroupDialog,
      }
    }

    await flushSidebar()
    const firstGroupRead = groupListRead
    assert.equal(runSidebarTimer(), 12_000)
    await new Promise(setImmediate)
    assert.equal(firstGroupRead.signal.aborted, true, 'a stalled first read is cancelled')
    const retryGroupList = () => findAction(section, '重试加载工作台')
    assert.match(section.textContent, /无法加载工作台/)
    assert.equal(nativeRows[0].getAttribute('data-dsh-workbench-grouped-session'), undefined)
    retryGroupList().click()
    retryGroupList().click()
    await flushSidebar()
    assert.notEqual(groupListRead, firstGroupRead)
    assert.match(section.textContent, /正在重新加载工作台/)
    assert.equal(retryGroupList().getAttribute('aria-disabled'), 'true')
    retryGroupList().click()
    groupListBehavior = 'ready'
    groupListRead.respond(groupFixtures)
    await new Promise(setImmediate)
    assert.equal(retryGroupList(), undefined)
    assert.equal(timers.size, 0, 'repeated retry clicks do not queue more requests')
    const archiveGroupRow = findAction(section, '打开工作台 归档组合')
    assert.ok(archiveGroupRow)
    assert.ok(findAction(section, '打开工作台 没有成员的记录'))
    assert.equal(findAction(section, '展开 没有成员的记录'), undefined)
    firstGroupRead.respond([])
    await new Promise(setImmediate)
    assert.equal(findAction(section, '打开工作台 归档组合'), archiveGroupRow, 'late timed-out data cannot replace recovered rows')
    const order = () => section.children.slice(1, 4).map(child =>
      child.getAttribute('data-row-key') ?? findElement(child, node => node.dataset?.dshWorkbenchId)?.dataset.dshWorkbenchId)
    assert.deepEqual(order(), ['session:archive-pinned', 'session:ordinary', 'archive'])
    ordinaryTime = memberUpdatedAt - 1000
    sessionListChanged()
    await new Promise(setImmediate)
    assert.deepEqual(order(), ['session:archive-pinned', 'archive', 'session:ordinary'],
      'member activity interleaves groups with native sessions even within the same displayed hour')
    const requestsBeforeActivity = groupRequests.length
    sessionRunning = true
    sessionListChanged()
    workspaceChanged()
    await new Promise(setImmediate)
    assert.equal(timers.size, 0, 'session activity and unchanged workspace structure do not schedule a list reload')
    assert.equal(groupRequests.length, requestsBeforeActivity)
    sessionRunning = false
    sessionListChanged()
    groupListBehavior = 'error'
    workspacePath = cwd + '/updated-project'
    workspaceChanged()
    await flushSidebar()
    assert.match(section.textContent, /工作台列表未更新/)
    assert.doesNotMatch(section.textContent, /无法加载工作台/)
    assert.ok(findAction(section, '打开工作台 归档组合'), 'already loaded workbenches are still available')
    assert.equal(nativeRows[0].getAttribute('data-dsh-workbench-grouped-session'), '')
    assert.deepEqual(archiveNotices, [], 'a background failure does not show a toast')
    groupListBehavior = 'pending'
    retryGroupList().click()
    await flushSidebar()
    assert.equal(retryGroupList().getAttribute('aria-disabled'), 'true')
    assert.ok(findAction(section, '打开工作台 归档组合'))
    groupListBehavior = 'ready'
    groupListRead.respond(groupFixtures)
    await new Promise(setImmediate)
    assert.equal(retryGroupList(), undefined)
    const groupTime = () => findElement(findAction(section, '打开工作台 归档组合'), node => node.tagName === 'TIME')
    const groupStatus = () => findAction(section, '打开工作台 归档组合').getAttribute('data-dsh-workbench-status')
    assert.equal(groupStatus(), undefined, 'idle does not display a status')
    setSessionStatuses([['archive-pinned', {running: true, completionUnread: true, pendingInteraction: {kind: 'approval'}}]])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), undefined, 'blank sessions have no visible status, just like DSH')
    const groupDot = () => renderedDots.find(({slot}) =>
      slot.parentElement === findAction(section, '打开工作台 归档组合'))?.node
    assert.equal(groupTime().textContent, '1小时')
    assert.equal(groupTime().getAttribute('datetime'), new Date(memberUpdatedAt).toISOString(), 'recent activity includes non-blank members')
    setSessionStatuses([['archive-exclusive', {running: true, completionUnread: false}]])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), 'ongoing')
    assert.equal(groupDot().type, StateDot)
    assert.equal(groupDot().props.state, 'ongoing')
    assert.equal(groupTime().textContent, '1小时', 'running marker does not replace the time')
    setSessionStatuses([
      ['archive-exclusive', {running: false, completionUnread: true}],
      ['archive-source', {running: true, completionUnread: false}],
    ])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), 'ongoing', 'a running member takes priority')
    assert.match(findAction(section, '打开工作台 归档组合').getAttribute('aria-description'), /有成员完成待查看/)
    setSessionStatuses([
      ['archive-exclusive', {running: false, completionUnread: true, pendingInteraction: {kind: 'approval'}}],
      ['archive-source', {running: true, completionUnread: false, pendingInteraction: {kind: 'question'}}],
      ['child', {running: true, completionUnread: false}],
    ])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), 'warning', 'pending interactions outrank running and completed')
    assert.equal(groupDot().props.state, 'warning')
    const warning = findAction(section, '打开工作台 归档组合')
    assert.match(warning.getAttribute('aria-description'), /待回答.*待审批.*进行中.*1 个子智能体运行中.*有成员完成待查看/)
    assert.match(warning.textContent, /2 项待处理/)
    assert.equal(groupTime(), undefined, 'pending label replaces the time')
    setSessionStatuses([['child', {running: true, completionUnread: false}]])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), 'ongoing', 'a subagent can keep a group active by itself')
    const failedTurn = ['archive-exclusive', {running: false, completionUnread: true, completionFailed: true}]
    setSessionStatuses([failedTurn, ['archive-source', {running: true}]])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), 'ongoing')
    assert.match(findAction(section, '打开工作台 归档组合').getAttribute('aria-description'), /运行出错/)
    setSessionStatuses([failedTurn, ['archive-source', {completionUnread: true}]])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), 'error')
    assert.equal(groupDot().props.state, 'error')
    setSessionStatuses([['archive-exclusive', {running: false, completionUnread: true}]])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), 'done')
    assert.equal(groupDot().props.state, 'done')
    assert.equal(groupTime().textContent, '1小时', 'time returns after pending interactions finish')
    assert.equal(findAction(section, '展开 归档组合').getAttribute('aria-expanded'), 'false')
    findAction(section, '展开 归档组合').click()
    const completedMember = findAction(section, '打开会话 专属会话')
    assert.equal(completedMember.getAttribute('data-dsh-workbench-status'), 'done')
    assert.equal(findElement(completedMember, node => node.tagName === 'TIME').textContent, '1小时')
    completedMember.click()
    await new Promise(setImmediate)
    assert.deepEqual(navigation.pop(), ['session', 'archive-exclusive'])
    assert.equal(groupStatus(), undefined, 'the host clears the completion after opening the session')
    assert.equal(findAction(section, '打开会话 专属会话').getAttribute('data-dsh-workbench-status'), undefined)
    assert.equal(findAction(section, '打开会话 专属会话').getAttribute('aria-current'), 'true')
    const groupRow = () => findAction(section, '打开工作台 归档组合')
    const childRow = () => findAction(section, '打开会话 专属会话')
    assert.equal(groupRow().getAttribute('role'), 'treeitem')
    assert.equal(childRow().getAttribute('aria-selected'), 'true')
    assert.equal(groupRow().getAttribute('aria-selected'), 'false')
    findAction(section, '收起 归档组合').click()
    assert.equal(groupRow().getAttribute('aria-selected'), 'true', 'collapsed group represents its hidden active member')
    assert.equal(childRow().getAttribute('aria-selected'), 'false')
    findAction(section, '展开 归档组合').click()
    assert.equal(childRow().getAttribute('aria-selected'), 'true')
    assert.equal(groupRow().getAttribute('aria-selected'), 'false')
    assert.equal(timers.size, 0, 'session status updates do not refetch groups')

    const transcript = (id, run = 'archive', hidden = false) => ({
      dataset: {multipaneNativeConversation: id},
      closest: selector => selector.includes('data-comparison-run') ? {dataset: {comparisonRun: run}} : hidden ? {} : null,
      getClientRects: () => [{}],
    })
    let sourceHidden = true
    groupDocument.querySelectorAll = () => [transcript('archive-exclusive'), transcript('archive-source', 'archive', sourceHidden)]
    const completion = {running: false, completionUnread: true}
    setSessionStatuses([['retained', completion]])
    await new Promise(setImmediate)
    assert.equal(findAction(section, '打开工作台 共享所在组合').getAttribute('data-dsh-workbench-status'), undefined)
    assert.equal(findAction(section, '打开会话 保留对话').getAttribute('data-dsh-workbench-status'), 'done')
    const exclusiveCompletion = ['archive-exclusive', completion]
    const sourceCompletion = ['archive-source', completion]
    const memberStatus = title => findAction(section, '打开会话 ' + title).getAttribute('data-dsh-workbench-status')
    setSessionStatuses([exclusiveCompletion, sourceCompletion])
    nativeRows[1].setAttribute('aria-selected', 'true')
    assert.equal(showGroup('没有成员的记录', 'empty').intent.startInResults, true)
    const archiveView = showGroup('归档组合', 'archive')
    assert.equal(archiveView.intent.startInResults, false)
    const paintStatus = async () => {
      const paint = nextFrame
      nextFrame = undefined
      paint?.()
      await new Promise(setImmediate)
    }
    archiveView.onVisibleSession(archiveView.intent.key, 'archive-exclusive')
    await paintStatus()
    assert.equal(memberStatus('专属会话'), undefined, 'the viewed pane is acknowledged through the host')
    assert.equal(groupRow().getAttribute('aria-selected'), 'true')
    assert.equal(childRow().getAttribute('aria-selected'), 'false', 'the full workbench owns selection even with a focused pane')
    assert.equal(nativeRows[1].getAttribute('aria-selected'), undefined)
    assert.equal(nativeRows[1].getAttribute('data-dsh-workbench-background-session'), 'session:archive-source')
    nativeRows[1].setAttribute('aria-selected', 'false')
    nativeRows[2].setAttribute('aria-selected', 'true')
    sessionListChanged()
    await paintStatus()
    assert.equal(nativeRows[1].getAttribute('data-dsh-workbench-background-session'), undefined)
    assert.equal(nativeRows[2].getAttribute('aria-selected'), undefined, 'native focus changes behind the workbench stay masked')
    assert.equal(memberStatus('来源会话'), 'done', 'a hidden pane remains unread')
    assert.equal(groupStatus(), 'done')

    groupDocument.visibilityState = 'hidden'
    documentEvents.dispatchEvent(new Event('visibilitychange'))
    sourceHidden = false
    archiveView.onVisibleSession(archiveView.intent.key, 'archive-source')
    await paintStatus()
    assert.equal(groupStatus(), 'done', 'a hidden workbench does not acknowledge its selected pane')
    groupDocument.visibilityState = 'visible'
    documentEvents.dispatchEvent(new Event('visibilitychange'))
    await paintStatus()
    assert.equal(groupStatus(), undefined, 'reading the last unread pane clears the group marker')
    assert.equal(sessionStatuses.get('archive-source').completionUnread, true, 'DSH still owns the native reminder')
    assert.equal(groupTime().textContent, '1小时')

    setSessionStatuses([['archive-source', {running: true, completionUnread: false}]])
    await paintStatus()
    changeEvents.dispatchEvent(new Event('blur'))
    assert.equal(groupDocument.visibilityState, 'visible')
    setSessionStatuses([sourceCompletion])
    await paintStatus()
    assert.equal(memberStatus('来源会话'), 'done', 'a pane completing while the DSH window is blurred remains unread')
    assert.equal(groupStatus(), 'done')
    changeEvents.dispatchEvent(new Event('focus'))
    await paintStatus()
    assert.equal(groupStatus(), undefined, 'a focused conversation acknowledges its completion')

    setSessionStatuses([['archive-exclusive', {running: true, completionUnread: false}]])
    await paintStatus()
    assert.equal(groupStatus(), 'ongoing')
    setSessionStatuses([exclusiveCompletion])
    await paintStatus()
    assert.equal(memberStatus('专属会话'), undefined, 'a visible second pane clears even without focus')
    archiveView.onVisibleSession(archiveView.intent.key, 'archive-exclusive')
    await paintStatus()
    assert.equal(groupStatus(), undefined)
    const readMarks = []
    nativeSessionStatus.mark = async (id, unread) => { readMarks.push([id, unread]) }
    groupDocument.querySelectorAll = () => [transcript('archive-exclusive', 'other'), transcript('archive-source', 'archive', true)]
    setSessionStatuses([])
    setSessionStatuses([exclusiveCompletion, sourceCompletion])
    nextFrame()
    assert.deepEqual(readMarks, [], 'the selected pane has not rendered yet')
    archiveView.onVisibleSession(archiveView.intent.key, 'archive-source')
    changeEvents.dispatchEvent(new Event('blur'))
    nextFrame()
    assert.deepEqual(readMarks, [], 'losing focus before paint preserves unread status')
    groupDocument.querySelectorAll = () => [transcript('archive-source'), transcript('archive-shared'),
      transcript('ordinary'), transcript('archive-exclusive', 'other')]
    setSessionStatuses([exclusiveCompletion, sourceCompletion, ['archive-shared', completion], ['ordinary', completion]])
    changeEvents.dispatchEvent(new Event('focus'))
    nextFrame()
    assert.deepEqual(readMarks, [], 'never write native, shared, unrelated, or another run’s read marks')
    await new Promise(setImmediate)
    assert.equal(memberStatus('共享会话'), undefined)
    assert.equal(findAction(section, '打开工作台 共享所在组合').getAttribute('data-dsh-workbench-status'), 'done')
    groupDocument.querySelectorAll = () => [transcript('archive-exclusive'), transcript('archive-source')]
    readingReady = false
    setSessionStatuses([exclusiveCompletion, sourceCompletion])
    await paintStatus()
    assert.deepEqual(readMarks, [], 'wait for DSH to accept read marks')
    readingReady = true
    notifyReady()
    await paintStatus()
    assert.deepEqual(readMarks, [['archive-exclusive', false]])
    await new Promise(setImmediate)
    assert.equal(groupStatus(), 'done', 'only a host update clears the reminder')
    setSessionStatuses([])
    setSessionStatuses([exclusiveCompletion])
    archiveView.onVisibleSession(archiveView.intent.key)
    await paintStatus()
    assert.equal(readMarks.length, 1, 'leaving the conversation before paint cancels the read')
    setSessionStatuses([])
    delete nativeSessionStatus.mark
    findAction(section, '收起 归档组合').click()

    for (const [id, title] of [['legacy', '旧组合'], ['adopted', '已采用组合']]) {
      showGroup(title, id)
      await new Promise(setImmediate)
      assert.equal(findAction(section, '打开工作台 ' + title).getAttribute('aria-current'), 'true')
      const groupDialog = await prepareGroupDeletion(title)
      assert.equal(dialogButton('永久删除组合会话').disabled, true)
      await settleGroupDialog()
      assert.equal(groupDialog.heading().textContent, '永久删除组合会话')
      assert.equal(dialogSubject().textContent, title)
      assert.match(groupDialog.description().textContent, /2 个会话的聊天消息/)
      assert.match(groupDialog.details().textContent, /独立的来源会话.*共 1 个/)
      assert.match(groupDialog.details().textContent, /原项目、工作树、分支和未提交的改动都会保留/)
      assert.ok(findNode(groupDialog.details(), (node) => node.textContent === '/project'))
      assert.deepEqual(groupRequests.at(-1), {method: 'comparison.workbench.delete.preview', payload: {runId: id}})
      dialogButton('永久删除组合会话').click()
      await settleGroupDialog()
      assert.deepEqual(groupRequests.at(-1), {method: 'comparison.workbench.delete', payload: {runId: id, token: id + '-token'}})
      if (id === 'legacy') {
        assert.deepEqual(navigation, [], 'pending deletion keeps the visible group open')
        assert.ok(currentDialog(), 'pending deletion keeps the dialog open')
        assert.equal(groupDialog.description().textContent, '重新核对后再确认删除。')
        assert.match(currentDialog().textContent, /删除尚未完成，请重新核对后再试。/)
        assert.doesNotMatch(currentDialog().textContent, /重启|退出并重新打开|已安排/)
        assert.equal(dialogButton('永久删除组合会话').disabled, true)
        const status = findNode(currentDialog(), (node) => node.getAttribute?.('role') === 'status')
        assert.equal(status.hidden, true, 'pending deletion hides the in-progress announcement')
        assert.equal(groupDocument.activeElement, dialogButton('重新核对'), 'incomplete deletion focuses retry')
        dialogButton('取消').click()
      } else {
        assert.deepEqual(navigation, [['panel', null]], 'removing the visible standalone group returns to the native panel')
      }
      await settleGroupDialog()
      assert.equal(currentDialog(), undefined)
      await flushSidebar()
      assert.equal(groupRequests.at(-1).method, 'comparison.workbenches')
      assert.equal(Boolean(findAction(section, '删除组合会话「' + title + '」')), id === 'legacy')
    }
    assert.ok(findElement(section, (child) => child.textContent === '待删除'))
    assert.equal(findAction(section, '打开工作台 旧组合').disabled, true)
    assert.equal(findAction(section, '打开会话 旧组合成员').disabled, true)
    const retry = await prepareGroupDeletion('旧组合')
    assert.deepEqual(groupRequests.at(-1), {method: 'comparison.workbench.delete.preview', payload: {runId: 'legacy'}})
    dialogButton('取消').click()
    await settleGroupDialog()

    showGroup('删除失败组合', 'failed')
    const failed = await prepareGroupDeletion('删除失败组合')
    await settleGroupDialog()
    dialogButton('永久删除组合会话').click()
    await settleGroupDialog()
    assert.ok(currentDialog(), 'a failed deletion keeps the dialog open')
    assert.match(findNode(currentDialog(), (node) => node.getAttribute?.('role') === 'alert').textContent, /删除失败/)
    assert.deepEqual(navigation, [], 'failed deletion keeps the visible group open')
    dialogButton('取消').click()
    await settleGroupDialog()

    const background = await prepareGroupDeletion('后台组合')
    await settleGroupDialog()
    dialogButton('永久删除组合会话').click()
    await settleGroupDialog()
    assert.equal(currentDialog(), undefined)
    assert.deepEqual(navigation, [], 'removing a background group keeps the visible group open')
    await flushSidebar()

    assert.equal(showGroup('任务组合', 'task').intent.startInResults, true)
    const taskDialog = await prepareGroupDeletion('任务组合')
    await settleGroupDialog()
    assert.ok(taskDialog.heading())
    dialogButton('永久删除组合会话').click()
    await settleGroupDialog()
    assert.deepEqual(navigation, [['panel', null], ['session', 'task-source']], 'removing the visible task returns to its source')
    await flushSidebar()

    const lateView = showGroup('延迟删除组合', 'late')
    const late = await prepareGroupDeletion('延迟删除组合')
    await settleGroupDialog()
    dialogButton('永久删除组合会话').click()
    assert.equal(groupRequests.at(-1).payload.runId, 'late')
    let escapePrevented = false
    currentDialog().dispatch('cancel', {preventDefault() { escapePrevented = true }})
    assert.equal(escapePrevented, true)
    assert.equal(currentDialog().open, true, 'Escape cannot close the dialog while deletion is in progress')
    lateView.onExit()
    assert.equal(activePanel, null)
    releaseLateDelete()
    await settleGroupDialog()
    assert.equal(currentDialog(), undefined)
    assert.deepEqual(navigation, [['panel', null]], 'a late deletion result does not navigate again after leaving the panel')
    await flushSidebar()

    nativeMenusAvailable = true
    changeEvents.dispatchEvent(new Event('qask-workbenches-changed'))
    await flushSidebar()
    const menuTarget = registeredMenus.get('qask.workbench')
    assert.equal(menuTarget.resolve({runId: 'archive'}).length, 0, 'a run ID alone does not authorize a menu')
    findAction(section, '组合会话操作 归档组合').click()
    assert.deepEqual(Array.from(menuTarget.resolve(openedMenus.at(-1).target.value), action => action.label),
      ['重命名', '归档', '解散组合，保留会话', '永久删除组合会话'])
    findAction(section, '组合会话操作 旧组合').click()
    assert.deepEqual(Array.from(menuTarget.resolve(openedMenus.at(-1).target.value), action => action.label), ['永久删除组合会话'])
    const name = findAction(section, '打开工作台 归档组合')
    const label = name.children[0]
    Object.assign(label, {scrollLeft: 0, scrollWidth: 150, clientWidth: 100})
    name.dispatch('focus')
    assert.equal(label.scrollLeft, 50, 'keyboard focus reveals the end immediately with reduced motion')
    name.dispatch('blur')
    assert.equal(label.scrollLeft, 0)
    reducedMotion = false
    const nameRow = findElement(section, child => child.children.includes(name))
    nameRow.dispatch('pointerenter', {pointerType: 'mouse'})
    nextFrame(100)
    nextFrame(1100)
    assert.equal(label.scrollLeft, 30, 'pointer hover scrolls at the native speed')
    nextFrame(2100)
    assert.equal(label.scrollLeft, 50)
    nameRow.dispatch('pointerleave')
    assert.equal(label.scrollLeft, 0)
    let keyboardMenuHandled = false
    name.dispatch('keydown', {key: 'F10', shiftKey: true, stopPropagation() {}, preventDefault() { keyboardMenuHandled = true }})
    assert.equal(keyboardMenuHandled, true)
    assert.deepEqual(structuredClone(openedMenus.at(-1)), {target: {kind: 'qask.workbench', value: {runId: 'archive', displayTitle: '归档组合'}},
      point: {x: 12, y: 34}})
    const exclusiveMember = findAction(section, '打开会话 专属会话')
    exclusiveMember.dispatch('contextmenu', {clientX: 31, clientY: 51, preventDefault() {}, stopPropagation() {}})
    assert.deepEqual(structuredClone(openedMenus.at(-1)), {target: {kind: 'session', value: {sessionId: 'archive-exclusive', displayTitle: '专属会话'}},
      point: {x: 31, y: 51}})
    findAction(section, '更多操作 专属会话').click()
    assert.deepEqual(structuredClone(openedMenus.at(-1)), {target: {kind: 'session', value: {sessionId: 'archive-exclusive', displayTitle: '专属会话'}},
      point: {x: 12, y: 34}})
    assert.equal(nativeRows[0].getAttribute('data-dsh-workbench-grouped-session'), '')
    const beforeArchiveEvent = changeCount
    findAction(section, '归档组合会话 归档组合').click()
    await new Promise(setImmediate)
    assert.deepEqual(groupRequests.at(-1), {method: 'comparison.workbench.archive', payload: {runId: 'archive'}})
    assert.equal(changeCount, beforeArchiveEvent + 1, 'successful archive refreshes both views through the shared event')
    await flushSidebar()
    assert.equal(findAction(section, '打开工作台 归档组合'), undefined)
    assert.ok(findAction(section, '打开工作台 共享所在组合'))
    assert.deepEqual(nativeRows.map(session => session.getAttribute('data-dsh-workbench-grouped-session')), [undefined, undefined, undefined, undefined])

    const recoveredMember = groupFixtures.find(group => group.id === 'archive').members[0]
    recoveredMember.showSeparately = true
    assert.equal(archiveNotices.at(-1).success, true)
    assert.equal(archiveNotices.at(-1).action.label, '撤销')
    await archiveNotices.at(-1).action.run()
    assert.deepEqual(groupRequests.at(-1), {method: 'comparison.workbench.unarchive',
      payload: {runId: 'archive', archivedAt: '2026-11-19T09:00:00.000Z'}})
    await flushSidebar()
    assert.ok(findAction(section, '打开工作台 归档组合'))
    assert.ok(findAction(section, '打开会话 专属会话'))
    assert.equal(nativeRows[0].getAttribute('data-dsh-workbench-grouped-session'), undefined)
    assert.equal(registeredMenus.has('session'), false, 'DSH must not contribute a worktree recovery action')

    showGroup('待解散组合', 'dissolve')
    findAction(section, '组合会话操作 待解散组合').click()
    const nativeGroupMenu = openedMenus.at(-1)
    assert.deepEqual(structuredClone(nativeGroupMenu.target), {kind: 'qask.workbench', value: {runId: 'dissolve', displayTitle: '待解散组合'}})
    const action = menuTarget.resolve(nativeGroupMenu.target.value).find(item => item.id === 'dissolve')
    const requestCount = groupRequests.length
    action.run()
    assert.equal(dialogHeading().textContent, '解散组合')
    assert.equal(dialogSubject().textContent, '待解散组合')
    assert.match(dialogDescription().textContent, /广播草稿和网页回执。各个会话、归档状态和工作树都会保留/)
    dialogButton('取消').click()
    await settleGroupDialog()
    assert.equal(groupRequests.length, requestCount, 'opening and cancelling the confirmation leaves the combination alone')
    action.run()
    const confirmDissolve = dialogButton('解散组合')
    assert.equal(confirmDissolve.textContent, '解散组合')
    confirmDissolve.click()
    await settleGroupDialog()
    assert.ok(currentDialog())
    assert.match(findNode(currentDialog(), (node) => node.getAttribute?.('role') === 'alert').textContent, /会话仍在执行/)
    assert.deepEqual(navigation, [])
    assert.equal(drafts.get(draftKey), 'web')
    dialogButton('解散组合').click()
    await settleGroupDialog()
    assert.equal(drafts.has(draftKey), false)
    assert.equal(drafts.get(draftKey + '-other'), 'keep')
    assert.equal(currentDialog(), undefined)
    assert.deepEqual(navigation, [['panel', null]])
    assert.deepEqual(groupRequests.slice(requestCount), [
      {method: 'comparison.workbench.dissolve', payload: {runId: 'dissolve'}},
      {method: 'comparison.workbench.dissolve', payload: {runId: 'dissolve'}},
    ])
    await flushSidebar()
    assert.equal(findAction(section, '打开工作台 待解散组合'), undefined)
    assert.equal(nativeRows[1].getAttribute('aria-selected'), 'false', 'never restore a superseded native selection')
    assert.equal(nativeRows[2].getAttribute('aria-selected'), 'true', 'leaving the workbench restores DSH selection')
    assert.equal(nativeRows[2].getAttribute('data-dsh-workbench-background-session'), undefined)
    groupListBehavior = 'pending'
    workspacePath = cwd
    workspaceChanged()
    await flushSidebar()
    disposeGroupRows()
    assert.equal(unmounted, true)
    await new Promise(setImmediate)
    assert.equal(groupListRead.signal.aborted, true, 'disposal cancels a pending sidebar read')
    assert.equal(timers.size, 0, 'disposal clears the request deadline')
    assert.equal(findAction(section, '打开工作台 归档组合'), undefined)
  })

  const projectBody = element()
  const projectDocument = dialogDocument(projectBody)
  const providers = new Map()
  const openedMenus = []
  const requests = []
  const navigation = []
  const recoveryState = []
  const recoveryEffects = []
  let renderingRecovery = false
  let nextHook = 0
  let selected = null
  const historyReact = {
    ...dialogReact,
    useRef: current => ({current}),
    useState(initial) {
      if (!renderingRecovery) return dialogReact.useState(initial)
      const index = nextHook++
      if (!(index in recoveryState)) recoveryState[index] = typeof initial === 'function' ? initial() : initial
      return [recoveryState[index], next => {
        recoveryState[index] = typeof next === 'function' ? next(recoveryState[index]) : next
      }]
    },
    useEffect(effect) { if (renderingRecovery) recoveryEffects.push(effect) },
  }
  const group = {id: 'saved', entry: 'standalone', title: '已保存的工作台', sourceCwd: cwd, phase: 'ready', members: []}
  const menus = {
    register(spec) { providers.set(spec.target, spec); return () => providers.delete(spec.target) },
    open(target) { openedMenus.push(target) },
  }
  const workspace = {openSession(sessionId) { navigation.push(['session', sessionId]) }}
  const historyClient = await loadClient(historyReact, {
    document: projectDocument, AbortController, AbortSignal,
    async fetch(url, {body, signal}) {
      const payload = JSON.parse(body)
      requests.push({url, payload, signal})
      let value
      if (url.endsWith('/workbench.recovered')) {
        value = [{id: 'lost', sourceCwd: cwd, members: [{sessionId: 'recovered', createdAt: 1, archived: false}]}]
      } else if (url.endsWith('/workbench.delete.preview')) {
        value = {title: group.title, directories: [cwd], workbenches: [group.title], token: 'reviewed', sessionCount: 1}
      } else if (url.endsWith('/workbench.delete')) value = {status: 'removed'}
      else assert.fail('unexpected request ' + url)
      return {status: 200, text: async () => JSON.stringify({ok: true, value})}
    },
  }, {
    panelInfo: {getSnapshot: () => ({activePanelId: selected})},
    selectPanel(id) { selected = id; navigation.push(['panel', id]) },
  }, {
    get: key => key === 'contextMenus' ? menus : key === 'uiWorkspace' ? workspace : undefined,
    sessions: {list: {getSnapshot: () => ({byId: {recovered: {displayTitle: '恢复出的原生会话'}}})}},
    effect() {},
    inject(keys, callback) {
      if (keys.includes('contextMenus')) callback({get: () => menus, effect: register => register()})
    },
  })
  const workbenchList = providers.get('workspace').resolve({path: cwd}).find(item => item.id === 'workbench-list')
  assert.equal(workbenchList.label, '工作台列表')
  workbenchList.run()
  assert.equal(selected, historyClient.panelId)
  const history = historyClient.panels.get(selected)({})
  assert.equal(history.props.intent.cwd, cwd)
  assert.equal(history.props.intent.startInHistory, true)
  assert.equal(history.props.intent.runId, undefined)
  assert.deepEqual(requests, [], 'opening project history does not create or restore a workbench')

  function findReact(node, predicate) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findReact(child, predicate)
        if (found) return found
      }
      return
    }
    return predicate(node) ? node : findReact(node.children, predicate)
  }
  const historyTree = history.type(history.props)
  const list = findReact(historyTree, node => typeof node.props?.onOpenGroupMenu === 'function')
  assert.ok(list, 'the existing grouped list is rendered through the main slot with its native actions')
  const recovery = findReact(historyTree, node => node.type === history.props.renderRecoveredWorkbenches().type)
  assert.ok(recovery, 'recovery is mounted only inside the grouped list')
  const renderRecovered = () => {
    nextHook = 0
    renderingRecovery = true
    try { return recovery.type(recovery.props) } finally { renderingRecovery = false }
  }
  assert.equal(renderRecovered(), null)
  const disposers = recoveryEffects.splice(0).map(effect => effect())
  await new Promise(setImmediate)
  assert.equal(requests[0].url, '/qask/api/workbench.recovered')
  const openRecovered = findReact(renderRecovered(), node => node.props?.title === '恢复出的原生会话')
  assert.ok(openRecovered)
  openRecovered.props.onClick()
  assert.deepEqual(navigation.at(-1), ['session', 'recovered'])
  assert.equal(requests.length, 1, 'a recovered conversation uses native navigation only')
  for (const dispose of disposers) dispose?.()
  assert.equal(requests[0].signal.aborted, true, 'closing history disposes its recovery request')

  history.props.onOpenGroup(group)
  const groupPanel = historyClient.panels.get(selected)({})
  assert.equal(groupPanel.props.intent.runId, group.id)
  groupPanel.props.onVisibleRun(groupPanel.props.intent.key, group.id)
  const archived = []
  const renamed = []
  assert.equal(list.props.onOpenGroupMenu(group, {x: 2, y: 4}, {
    rename: () => renamed.push(group.id), setArchived: value => { archived.push(value) },
  }), true)
  const target = openedMenus.at(-1)
  assert.equal(target.kind, 'qask.workbench')
  const groupActions = Array.from(providers.get(target.kind).resolve(target.value))
  assert.deepEqual(groupActions.map(action => action.id), ['rename', 'archive', 'dissolve', 'delete'])
  groupActions.find(action => action.id === 'rename').run()
  await groupActions.find(action => action.id === 'archive').run()
  assert.deepEqual(renamed, [group.id])
  assert.deepEqual(archived, [true])
  groupActions.find(action => action.id === 'delete').run()
  await new Promise(setImmediate)
  const groupDialog = findNode(projectBody, node => node.tagName === 'DIALOG')
  assert.ok(groupDialog?.open)
  const removeGroup = findNode(groupDialog, node => node.tagName === 'BUTTON' && node.textContent === '永久删除组合会话')
  assert.equal(removeGroup.disabled, false)
  removeGroup.click()
  await new Promise(setImmediate)
  assert.deepEqual(requests.slice(1).map(({url, payload}) => ({url, payload})), [
    {url: '/qask/api/workbench.delete.preview', payload: {runId: group.id}},
    {url: '/qask/api/workbench.delete', payload: {runId: group.id, token: 'reviewed'}},
  ])
  assert.deepEqual(navigation.at(-1), ['panel', null])
  assert.equal(findNode(projectBody, node => node.tagName === 'DIALOG'), undefined)

  console.log('client loader and protocol OK')
}
