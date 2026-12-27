import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebBroadcastView } from '../../workbench-ui/test/support/web-broadcast-view.mjs'
import { setImmediate } from 'node:timers/promises'
import { createWebChatWorkbench, hasWebDraft, mountWebChatGuest, rememberWebChatUrl, rememberedWebChatUrl } from '../lib/web-chat.js'
import { createWebPanels } from '../lib/web-panels.js'
import { webChatPresets } from '../lib/web-chat-adapters.js'
import { readWebChatSettings, saveWebChatSettings } from '../lib/web-chat-settings.js'

function viewport() {
  const events = new Map()
  const attributes = new Map()
  const navigations = []
  function start(url) {
    events.get('did-start-navigation')({ url, isMainFrame: true, isInPlace: false })
  }
  function ready(url) {
    events.get('did-navigate')({ url })
    events.get('dom-ready')()
  }
  const guest = {
    style: {},
    setAttribute: (name, value) => attributes.set(name, value),
    addEventListener: (name, listener) => events.set(name, listener),
    loadURL: async url => {
      navigations.push(url)
      start(url)
      ready(url)
    },
    remove: () => { guest.removed = true },
  }
  const frame = {
    ownerDocument: { createElement: name => { assert.equal(name, 'webview'); return guest } },
    appendChild: element => { assert.equal(element, guest); frame.attached = true },
  }
  return { frame, guest, attributes, navigations, events, start, ready }
}

test('web chat panes attach separate native guests and release only their own lease', async () => {
  const released = []
  const openRequests = new Map()
  const workspaces = []
  const bridge = {
    acquire: async workspace => {
      workspaces.push(workspace)
      return { lease: String(workspaces.length), partition: 'native-browser-partition' }
    },
    release: async lease => { released.push(lease) },
    onOpenRequested: (lease, listener) => {
      openRequests.set(lease, listener)
      return () => openRequests.delete(lease)
    },
  }
  const first = viewport()
  const second = viewport()
  const states = [[], []]
  const closeFirst = mountWebChatGuest(bridge, first.frame, 'https://example.com/a', state => states[0].push(state))
  const closeSecond = mountWebChatGuest(bridge, second.frame, 'https://example.org/b', state => states[1].push(state))
  try {
    await setImmediate()
    assert.equal(first.attributes.get('src'), 'about:blank#1')
    assert.equal(second.attributes.get('src'), 'about:blank#2')
    assert.equal(first.attributes.get('partition'), second.attributes.get('partition'))
    assert.equal(workspaces[0], workspaces[1])
    assert.equal(first.frame.attached, true)
    assert.equal(second.frame.attached, true)

    first.events.get('dom-ready')()
    second.events.get('dom-ready')()
    await setImmediate()
    assert.deepEqual(first.navigations, ['https://example.com/a'])
    assert.deepEqual(second.navigations, ['https://example.org/b'])
    assert.deepEqual(states.map(values => values.at(-1)), ['ready', 'ready'])

    openRequests.get('2')('file:///tmp/note.txt')
    openRequests.get('2')('https://example.org/thread')
    await setImmediate()
    assert.deepEqual(second.navigations, ['https://example.org/b', 'https://example.org/thread'])

    closeFirst()
    closeFirst()
    await setImmediate()
    assert.deepEqual(released, ['1'])
    assert.equal(first.guest.removed, true)
    assert.equal(second.guest.removed, undefined)
    assert.equal(openRequests.has('1'), false)
    assert.equal(openRequests.has('2'), true)
  } finally {
    closeFirst()
    closeSecond()
  }
})

test('only a chat page from the configured site is remembered as its last URL', t => {
  const sites = webBroadcastFixture(t)
  const site = sites[0]
  assert.equal(rememberedWebChatUrl(site), site.url)
  rememberWebChatUrl(site, 'https://chatgpt.com/c/previous-chat')
  assert.equal(rememberedWebChatUrl(site), 'https://chatgpt.com/c/previous-chat')
  rememberWebChatUrl(site, 'https://chatgpt.com/auth/login')
  assert.equal(rememberedWebChatUrl(site), 'https://chatgpt.com/c/previous-chat',
    'a login page does not replace the remembered chat route')
  rememberWebChatUrl(site, 'https://chatgpt.com/')
  assert.equal(rememberedWebChatUrl(site), site.url, 'returning to the start route clears the remembered page')
  rememberWebChatUrl(site, 'https://chatgpt.com/c/old-chat')
  const renamed = {...site, url: 'https://gemini.google.com/app'}
  assert.equal(rememberedWebChatUrl(renamed), renamed.url, 'changed site URLs never inherit an old page')
})

test('chat navigation is isolated per workbench and forgotten even when the panel was never reopened', t => {
  const [site] = webBroadcastFixture(t)
  const first = 'https://chatgpt.com/c/first'
  const second = 'https://chatgpt.com/c/second'
  rememberWebChatUrl(site, first, 'a')
  assert.equal(rememberedWebChatUrl(site, 'b'), site.url)
  assert.equal(rememberedWebChatUrl(site), site.url)
  rememberWebChatUrl(site, second, 'b')
  rememberWebChatUrl(site, first + '?code=temporary', 'b')
  assert.equal(rememberedWebChatUrl(site, 'a'), first)
  createWebPanels(() => ({})).forget('a')
  assert.equal(rememberedWebChatUrl(site, 'a'), site.url)
  assert.equal(rememberedWebChatUrl(site, 'b'), second)
})

test('guest navigation reports settled main-frame URLs', async () => {
  const { frame, guest, events, ready } = viewport()
  const seen = []
  const bridge = {
    acquire: async () => ({lease: 'navigation-memory', partition: 'native-browser-partition'}),
    release: async () => {},
    onOpenRequested: () => () => {},
  }
  guest.loadURL = async () => {}
  const close = mountWebChatGuest(bridge, frame, 'https://chatgpt.com/',
    () => {}, undefined, url => seen.push(url))
  try {
    await setImmediate()
    events.get('dom-ready')()
    events.get('did-navigate')({url: 'https://chatgpt.com/'})
    assert.deepEqual(seen, ['https://chatgpt.com/'])
    events.get('did-navigate-in-page')({url: 'https://chatgpt.com/c/next', isMainFrame: true})
    assert.deepEqual(seen, ['https://chatgpt.com/', 'https://chatgpt.com/c/next'])
  } finally { close() }
})

test('closing a web pane before native acquire completes releases the late lease', async () => {
  let acquired
  const released = []
  const { frame } = viewport()
  const bridge = {
    acquire: () => new Promise(resolve => { acquired = resolve }),
    release: async lease => { released.push(lease) },
    onOpenRequested: () => assert.fail('unmounted pane attached a guest'),
  }
  const close = mountWebChatGuest(bridge, frame, 'https://example.com/', () => {})
  await setImmediate()
  close()
  acquired({ lease: 'late', partition: 'native-browser-partition' })
  await setImmediate()
  assert.deepEqual(released, ['late'])
  assert.equal(frame.attached, undefined)
})

test('a stalled destination gets its own deadline and a later navigation can recover', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { frame, guest, events, ready } = viewport()
  const states = []
  const released = []
  const bridge = {
    acquire: async () => ({ lease: 'slow', partition: 'native-browser-partition' }),
    release: async lease => { released.push(lease) },
    onOpenRequested: () => () => {},
  }
  let finishNavigation
  guest.loadURL = () => new Promise(resolve => { finishNavigation = resolve })
  const close = mountWebChatGuest(bridge, frame, 'https://example.com/chat', state => states.push(state))
  try {
    await setImmediate()
    t.mock.timers.tick(14_000)
    events.get('dom-ready')()
    await setImmediate()
    assert.equal(typeof finishNavigation, 'function')
    t.mock.timers.tick(14_999)
    assert.equal(states.at(-1), 'loading')
    t.mock.timers.tick(1)
    assert.equal(states.at(-1), 'failed', 'the website can now be retried')
    assert.deepEqual(released, [], 'loading slowly does not discard the live guest')

    finishNavigation()
    ready('https://example.com/chat')
    await setImmediate()
    assert.equal(states.at(-1), 'ready')

    events.get('did-start-navigation')({ isMainFrame: true, isInPlace: false })
    assert.equal(states.at(-1), 'loading')
    close()
    const beforeClose = states.length
    t.mock.timers.tick(15_000)
    events.get('dom-ready')()
    await setImmediate()
    assert.equal(states.length, beforeClose, 'a closed pane ignores the deadline and late page events')
    assert.deepEqual(released, ['slow'])
  } finally { close() }
})

test('an older loadURL result does not reopen broadcasting during a newer navigation', async () => {
  const first = 'https://chatgpt.com/c/previous'
  const next = 'https://chatgpt.com/c/next'
  for (const abort of [false, true]) {
    const { frame, guest, events, start, ready } = viewport()
    const states = []
    const scripts = []
    let finish, dispatch, activeUrl = first
    const bridge = {
      acquire: async () => ({ lease: 'navigation', partition: 'native-browser-partition' }),
      release: async () => {},
      onOpenRequested: () => () => {},
    }
    guest.loadURL = url => new Promise((resolve, reject) => {
      start(url)
      finish = abort ? () => reject(Object.assign(new Error('cancelled'), { code: 'ERR_ABORTED' })) : resolve
    })
    guest.getURL = () => activeUrl
    guest.executeJavaScript = async script => { scripts.push(script); return {status: 'sent'} }
    const close = mountWebChatGuest(bridge, frame, first, state => states.push(state), value => { dispatch = value })
    try {
      await setImmediate()
      events.get('dom-ready')()
      await setImmediate()
      start(next)
      finish()
      ready(first)
      await setImmediate()
      assert.equal(states.at(-1), 'loading')
      assert.equal((await dispatch('draft')).status, 'unavailable')
      assert.deepEqual(scripts, [])

      activeUrl = next
      ready(next)
      assert.equal(states.at(-1), 'ready')
      assert.equal((await dispatch('draft')).status, 'sent')
      assert.ok(scripts[0].includes(JSON.stringify(next)))
    } finally { close() }
  }
})

test('only the pending navigation can restore the last ready page on abort', async () => {
  const first = 'https://chatgpt.com/c/previous'
  const superseded = 'https://chatgpt.com/c/superseded'
  const next = 'https://chatgpt.com/c/next'
  const { frame, guest, events, start, ready } = viewport()
  const states = []
  const scripts = []
  let dispatch, activeUrl = first
  const bridge = {
    acquire: async () => ({ lease: 'navigation-abort', partition: 'native-browser-partition' }),
    release: async () => {},
    onOpenRequested: () => () => {},
  }
  guest.getURL = () => activeUrl
  guest.executeJavaScript = async script => { scripts.push(script); return { status: 'sent' } }
  const abort = validatedURL => events.get('did-fail-load')({ isMainFrame: true, errorCode: -3, validatedURL })
  const close = mountWebChatGuest(bridge, frame, first, state => states.push(state), value => { dispatch = value })
  try {
    await setImmediate()
    events.get('dom-ready')()
    await setImmediate()
    assert.equal(states.at(-1), 'ready')

    start(superseded)
    start(next)
    abort(superseded)
    assert.equal(states.at(-1), 'loading')
    assert.equal((await dispatch('test draft')).status, 'unavailable')
    assert.deepEqual(scripts, [])

    activeUrl = next
    ready(next)
    assert.equal(states.at(-1), 'ready')
    start(superseded)
    abort(superseded)
    assert.equal(states.at(-1), 'ready', 'an abort of the current navigation restores the active page')
  } finally { close() }
})

test('a fill-only guest reports unconfirmed filling even after navigation to a send-capable chat', async () => {
  const configured = 'https://copilot.com/'
  const active = 'https://copilot.com/chat'
  const { frame, guest, events, start, ready } = viewport()
  let dispatch
  let attempted = false
  const bridge = {
    acquire: async () => ({ lease: 'fill-only', partition: 'native-browser-partition' }),
    release: async () => {},
    onOpenRequested: () => () => {},
  }
  guest.getURL = () => active
  guest.executeJavaScript = async () => {
    attempted = true
    throw new Error('Guest result could not be read')
  }
  const close = mountWebChatGuest(bridge, frame, configured, () => {}, value => { dispatch = value })
  try {
    await setImmediate()
    events.get('dom-ready')()
    await setImmediate()
    start(active)
    ready(active)
    assert.equal((await dispatch('draft')).status, 'fill-uncertain')
    assert.equal(attempted, true)
  } finally { close() }
})

test('restoring a chat does not grant a legacy fill-only site permission to send', async t => {
  webBroadcastFixture(t)
  localStorage.setItem('dsh-multipane.web-chat', JSON.stringify({urls: ['https://copilot.com/']}))
  const [site] = readWebChatSettings().sites
  const chat = 'https://copilot.com/chat'
  rememberWebChatUrl(site, chat)
  const {frame, guest, events, navigations} = viewport()
  let dispatch
  guest.getURL = () => chat
  guest.executeJavaScript = async () => { throw new Error('no receipt') }
  const bridge = {
    acquire: async () => ({lease: 'restore', partition: 'test'}),
    release: async () => {},
    onOpenRequested: () => () => {},
  }
  t.after(mountWebChatGuest(bridge, frame, site.url, () => {}, value => { dispatch = value },
    undefined, rememberedWebChatUrl(site)))
  await setImmediate()
  events.get('dom-ready')()
  await setImmediate()
  assert.deepEqual(navigations, [chat])
  assert.equal((await dispatch('draft')).status, 'fill-uncertain')
})

function webBroadcastFixture(t) {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage)
    else delete globalThis.localStorage
  })
  const sites = webChatPresets.slice(0, 4).map((site, index) => ({ ...site, id: String(index) }))
  const storage = new Map([['dsh-multipane.web-chat', JSON.stringify({layout: 'quad', sites})]])
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } })
  return sites
}

const webBroadcastView = getBrowser => createWebBroadcastView(createWebChatWorkbench, getBrowser)

test('window assignments survive reopening without changing the site list and reset on explicit reorder', t => {
  const sites = webBroadcastFixture(t)
  const order = ['3', '1', '2', '0']
  saveWebChatSettings({layout:'dual', windowOrder:order})
  assert.deepEqual(webBroadcastView()().composer.recipients.map(item => item.id), ['3','1'])
  assert.deepEqual(readWebChatSettings().sites, sites)
  saveWebChatSettings({sites:sites.map(site => ({...site,draftOnly:true}))})
  assert.deepEqual(readWebChatSettings().windowOrder, order)
  saveWebChatSettings({sites:[...sites].reverse()})
  assert.equal(readWebChatSettings().windowOrder, undefined)
  assert.deepEqual(webBroadcastView()().composer.recipients.map(item => item.id), ['3','2'])
  for (const windowOrder of [['1','1','3','0'], ['a','1','2','3'], ['1']]) {
    globalThis.localStorage.setItem('dsh-multipane.web-chat', JSON.stringify({layout:'dual',sites,windowOrder}))
    assert.equal(readWebChatSettings().windowOrder, undefined)
    assert.deepEqual(webBroadcastView()().composer.recipients.map(item => item.id), ['0','1'])
  }
})

test('the all-sites layout survives reopening and switching back to a preset', t => {
  webBroadcastFixture(t)
  saveWebChatSettings({layout:'dual',sites:webChatPresets.map((site,i)=>({...site,id:String(i)}))})
  const render = webBroadcastView()
  assert.equal(render().composer.recipients.length, 2)
  render().action('全部网站')()
  const reopened = webBroadcastView()
  assert.equal(reopened().composer.recipients.length, 7)
  reopened().layout('双格布局')()
  assert.equal(webBroadcastView()().composer.recipients.length, 2)
})

test('a site error and a sign-in prompt after clicking send preserve the draft without selecting either site for retry', async t => {
  webBroadcastFixture(t)
  const browser = {}
  const render = webBroadcastView(() => browser)
  const dispatches = render().pane('0').dispatches
  dispatches.set('0', async () => ({status:'page-error'}))
  dispatches.set('1', async () => ({status:'login-required'}))
  render().pane('2').toggle(false)
  render().pane('3').toggle(false)
  render().composer.onTextChange('check before retry')
  render().composer.onSend()
  await setImmediate()
  const view = render()
  assert.equal(view.pane('0').result.status,'page-error')
  assert.equal(view.pane('1').result.status,'login-required')
  assert.deepEqual(view.composer.selectedPaneIds,[])
  assert.equal(view.composer.text,'check before retry')
  assert.ok(view.review)
})

test('a partial broadcast keeps the draft and selects only sites that can be retried', async t => {
  const sites = webBroadcastFixture(t)
  let browser
  const render = webBroadcastView(() => browser)
  assert.equal(render().composer, undefined, 'a host without an embedded browser cannot broadcast to websites')
  browser = {}
  const calls = []
  const dispatches = render().pane('0').dispatches
  function deliver(id, status) {
    dispatches.set(id, async text => {
      calls.push([id, text])
      return {status}
    })
  }
  deliver('0', 'sent')
  deliver('1', 'unavailable')
  deliver('2', 'uncertain')
  render().pane('3').toggle(false)
  render().composer.onTextChange('broadcast draft')
  render().composer.onSend()
  await setImmediate()

  const partial = render()
  assert.equal(partial.composer.text, 'broadcast draft')
  assert.deepEqual(partial.composer.selectedPaneIds, ['1'])
  assert.deepEqual(sites.map(({id}) => partial.pane(id).result?.status), ['sent', 'unavailable', 'uncertain', undefined])

  deliver('1', 'sent')
  partial.composer.onSend()
  assert.equal(render().composer.busy, true)
  assert.deepEqual(render().composer.selectedPaneIds, ['1'], 'an in-flight retry still shows its actual recipient')
  await setImmediate()
  assert.deepEqual(calls, ['0', '1', '2', '1'].map(id => [id, 'broadcast draft']))
  const retried = render()
  assert.equal(retried.composer.text, 'broadcast draft', 'keep the original draft while one send is unconfirmed')
  assert.deepEqual(retried.composer.selectedPaneIds, [])
  assert.equal(retried.composer.sendBlocked, '没有选中的网页')
  assert.ok(retried.review)
  assert.equal(typeof retried.clear, 'function')
  retried.composer.onSend()
  await setImmediate()
  assert.equal(calls.length, 4, 'clicking with no confirmed recipient does not dispatch')
  assert.deepEqual(sites.map(({id}) => retried.pane(id).result?.status), ['sent', 'sent', 'uncertain', undefined])

  deliver('2', 'sent')
  retried.pane('2').toggle(true)
  render().composer.onSend()
  await setImmediate()
  assert.equal(render().composer.text, '')
  assert.deepEqual(render().composer.selectedPaneIds, ['0', '1', '2'], 'normal recipient choices resume after retry')

  deliver('2', 'uncertain')
  render().composer.onTextChange('another broadcast')
  render().composer.onSend()
  await setImmediate()
  assert.equal(render().pane('2').result.status, 'uncertain')
  render().settings()
  render().editor.onSave({layout: 'quad', sites: sites.map(site =>
    site.id === '2' ? {...site, url: 'https://other.example/chat'} : site)})
  assert.equal(render().pane('2').result, undefined, 'a changed website does not inherit an old result')
  assert.deepEqual(render().composer.selectedPaneIds, [], 'a changed website is not selected for the old draft')

  render().composer.onTextChange('new draft')
  assert.deepEqual(render().composer.selectedPaneIds, [], 'editing the retained draft does not select unavailable or already sent sites')
  render().clear()
  assert.equal(render().composer.text, '')
  assert.deepEqual(render().composer.selectedPaneIds, ['0', '1', '2'], 'explicitly clearing restores manual recipient choices')
  assert.ok(sites.every(({id}) => !render().pane(id).result))
})

test('web retries do not reselect sites that already triggered send or received a draft', async t => {
  webBroadcastFixture(t)
  const render = webBroadcastView()
  const calls = []
  const dispatches = render().pane('0').dispatches
  for (const [id, status] of [['0', 'sent'], ['1', 'filled'], ['2', 'unavailable'], ['3', 'uncertain']]) {
    dispatches.set(id, async text => { calls.push([id, text]); return {status} })
  }
  render().composer.onTextChange('retry the original draft')
  render().composer.onSend()
  await setImmediate()

  for (const id of ['0', '1']) {
    const view = render()
    assert.equal(view.pane(id).recipientDisabled, true)
    assert.equal(view.composer.recipients.find(site => site.id === id).disabled, true)
    view.pane(id).toggle(true)
  }
  const retry = render()
  assert.deepEqual(retry.composer.selectedPaneIds, ['2'])
  assert.equal(retry.pane('3').recipientDisabled, false)
  retry.pane('3').toggle(true)
  assert.deepEqual(render().composer.selectedPaneIds, ['2', '3'])

  calls.length = 0
  render().composer.onSend()
  await setImmediate()
  assert.deepEqual(calls, ['2', '3'].map(id => [id, 'retry the original draft']))
  assert.equal(render().pane('0').result.status, 'sent')
  assert.equal(render().pane('1').result.status, 'filled')
})

test('a web retry sends immutable original text and starting a new broadcast clears prior outcomes and recipients', async t => {
  const sites = webBroadcastFixture(t)
  const render = webBroadcastView()
  const calls = []
  const dispatches = render().pane('0').dispatches
  for (const [id, status] of [['0', 'sent'], ['1', 'unavailable'], ['2', 'filled'], ['3', 'sent']]) {
    dispatches.set(id, async text => { calls.push([id, text]); return {status} })
  }
  render().composer.onTextChange('original message')
  render().composer.onSend()
  await setImmediate()
  assert.equal(render().composer.readOnly, true)
  assert.equal(render().composer.sendLabel, '重试原消息')
  render().composer.onTextChange('different message')
  assert.equal(render().composer.text, 'original message')

  const reloaded = webBroadcastView()
  assert.equal(reloaded().composer.text, 'original message')
  assert.equal(reloaded().composer.readOnly, true)
  const recoveredDispatches = reloaded().pane('0').dispatches
  recoveredDispatches.set('1', async text => { calls.push(['1', text]); return {status: 'unavailable'} })
  reloaded().composer.onTextChange('different after reload')
  reloaded().composer.onSend()
  await setImmediate()
  assert.deepEqual(calls.at(-1), ['1', 'original message'])
  assert.equal(reloaded().pane('0').result?.status, 'sent')

  const {setItem} = globalThis.localStorage
  globalThis.localStorage.setItem = () => { throw new Error('storage unavailable') }
  reloaded().action('编辑草稿')()
  assert.equal(reloaded().composer.readOnly, true)
  assert.equal(reloaded().pane('0').result?.status, 'sent')
  assert.match(reloaded().unsaved, /原消息和投递状态已保留/)
  globalThis.localStorage.setItem = setItem

  reloaded().action('编辑草稿')()
  assert.equal(reloaded().composer.text, 'original message')
  assert.equal(reloaded().composer.readOnly, false)
  assert.deepEqual(reloaded().composer.selectedPaneIds, [])
  assert.ok(sites.every(({id}) => !reloaded().pane(id).result))
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, [], 'the fresh recipient requirement survives reload')
  reloaded().composer.onTextChange('different message')
  reloaded().composer.onSend()
  await setImmediate()
  assert.equal(calls.length, 5)
  recoveredDispatches.set('0', async text => { calls.push(['0', text]); return {status: 'sent'} })
  reloaded().pane('0').toggle(true)
  reloaded().composer.onSend()
  await setImmediate()
  assert.deepEqual(calls.at(-1), ['0', 'different message'])
  assert.equal(reloaded().pane('1').result, undefined)
})

test('a legacy recovery draft remains available without allowing unverifiable text to retry', async t => {
  const [first, second] = webBroadcastFixture(t)
  globalThis.localStorage.setItem('dsh-multipane:web-chat:broadcast', JSON.stringify({
    version: 1, text: 'possibly edited original draft',
    results: [{id: first.id, url: first.url, result: {status: 'sent'}},
      {id: second.id, url: second.url, result: {status: 'unavailable'}}],
    retryIds: [second.id],
  }))
  const render = webBroadcastView()
  assert.equal(render().composer.text, 'possibly edited original draft')
  assert.equal(render().composer.readOnly, true)
  assert.equal(render().composer.sendBlocked, '无法核对原消息')
  assert.equal(render().pane(first.id).result?.status, 'sent')
  assert.equal(render().pane(second.id).result?.status, 'unavailable')
  let attempts = 0
  render().pane(second.id).dispatches.set(second.id, async () => { attempts++; return {status: 'sent'} })
  render().pane(second.id).toggle(true)
  render().composer.onSend()
  await setImmediate()
  assert.equal(attempts, 0)
  assert.deepEqual(render().composer.selectedPaneIds, [])
  render().action('编辑草稿')()
  assert.equal(render().composer.text, 'possibly edited original draft')
  assert.equal(render().composer.readOnly, false)
  assert.equal(render().pane(first.id).result, undefined)
})

test('a pending website can be revealed after shrinking the layout without changing its saved position', async t => {
  const sites = webBroadcastFixture(t)
  const render = webBroadcastView()
  const calls = []
  const dispatches = render().pane('0').dispatches
  for (const [id, status] of [['0', 'sent'], ['1', 'sent'], ['2', 'unavailable'], ['3', 'uncertain']]) {
    dispatches.set(id, async text => { calls.push([id, text]); return {status} })
  }
  render().composer.onTextChange('recover hidden websites')
  render().composer.onSend()
  await setImmediate()
  render().layout('双格布局')()
  assert.equal(render().pane('3').visible, false)
  assert.deepEqual(render().composer.selectedPaneIds, [])
  render().action(`查看 ${sites[3].name}`)()
  assert.equal(render().pane('3').visible, true)
  assert.equal(render().pane('3').checked, false, 'revealing an uncertain website does not select it')
  assert.equal(calls.length, 4)
  assert.deepEqual(readWebChatSettings().sites, sites)
  assert.equal(readWebChatSettings().layout, 'dual')
  render().action('恢复网页布局')()
  assert.equal(render().pane('3').visible, false)
  render().action(`查看 ${sites[2].name}`)()
  assert.deepEqual(render().composer.selectedPaneIds, ['2'], 'a confirmed unfilled destination stays selected')
})

test('web broadcast preserves its draft and recipients if the in-flight record cannot be saved', async t => {
  webBroadcastFixture(t)
  const render = webBroadcastView()
  let attempts = 0
  const draft = 'keep the original draft'
  const {setItem} = globalThis.localStorage
  for (const id of ['1', '2', '3']) render().pane(id).toggle(false)
  render().composer.onTextChange(draft)
  render().pane('0').dispatches.set('0', async () => {
    attempts++
    const reloaded = webBroadcastView()()
    assert.equal(reloaded.pane('0').result.status, 'uncertain', 'the recovery record exists before the guest can act')
    assert.deepEqual(reloaded.composer.selectedPaneIds, [])
    return {status: 'sent'}
  })

  globalThis.localStorage.setItem = () => { throw new Error('storage unavailable') }
  render().composer.onSend()
  await setImmediate()
  assert.equal(attempts, 0)
  assert.equal(render().composer.text, draft)
  assert.equal(render().composer.busy, false)
  assert.deepEqual(render().composer.selectedPaneIds, ['0'])
  assert.match(render().unsaved, /本次没有投递/)
  assert.equal(webBroadcastView()().composer.text, draft)
  assert.equal(webBroadcastView()().pane('0').result, undefined)

  globalThis.localStorage.setItem = setItem
  render().composer.onSend()
  await setImmediate()
  assert.equal(attempts, 1)
  assert.equal(render().pane('0').result, undefined)
  assert.equal(render().unsaved, undefined)
})

test('a reloaded broadcast restores its draft, recipients and delivery status without resending', async t => {
  const sites = webBroadcastFixture(t)
  const render = webBroadcastView()
  render().composer.onTextChange('draft across reload')
  render().pane('3').toggle(false)
  let restored = webBroadcastView()
  assert.equal(restored().composer.text, 'draft across reload')
  assert.deepEqual(restored().composer.selectedPaneIds, ['0', '1', '2'])
  restored().pane('3').toggle(true)
  assert.equal(restored().pane('3').checked, true)
  restored().pane('3').toggle(false)

  const calls = []
  const pending = Promise.withResolvers()
  const dispatches = restored().pane('0').dispatches
  for (const [id, result] of [['0', {status: 'sent'}], ['1', {status: 'unavailable'}], ['2', pending.promise]]) {
    dispatches.set(id, async text => {
      calls.push([id, text])
      return result
    })
  }
  restored().composer.onSend()
  const interrupted = webBroadcastView()
  assert.equal(interrupted().composer.text, 'draft across reload')
  assert.deepEqual(interrupted().composer.selectedPaneIds, [], 'nothing is known safe to retry yet')
  assert.deepEqual(sites.map(({id}) => interrupted().pane(id).result?.status),
    ['uncertain', 'uncertain', 'uncertain', undefined])
  let unexpectedDispatches = 0
  interrupted().pane('0').dispatches.set('0', async () => {
    unexpectedDispatches += 1
    return {status: 'sent'}
  })
  interrupted().composer.onSend()
  await setImmediate()

  const partial = webBroadcastView()
  assert.equal(unexpectedDispatches, 0, 'an interrupted delivery cannot be retried by default')
  assert.deepEqual(calls, ['0', '1', '2'].map(id => [id, 'draft across reload']))
  assert.deepEqual(partial().composer.selectedPaneIds, ['1'])
  assert.deepEqual(sites.map(({id}) => partial().pane(id).result?.status), ['sent', 'unavailable', 'uncertain', undefined])
  pending.resolve({status: 'uncertain'})
  await setImmediate()

  restored = webBroadcastView()
  assert.equal(restored().composer.text, 'draft across reload')
  assert.deepEqual(restored().composer.selectedPaneIds, ['1'])
  assert.deepEqual(sites.map(({id}) => restored().pane(id).result?.status), ['sent', 'unavailable', 'uncertain', undefined])
  restored().clear()
  const cleared = webBroadcastView()
  assert.equal(cleared().composer.text, '')
  assert.deepEqual(cleared().composer.selectedPaneIds, ['0', '1', '2'])
  assert.ok(sites.every(({id}) => !cleared().pane(id).result))
})

test('successful broadcasts finish silently with no dismiss action or stale receipts', async t => {
  const sites = webBroadcastFixture(t)
  const render = webBroadcastView()
  const dispatches = render().pane('0').dispatches
  for (const {id} of sites) dispatches.set(id, async () => ({status: id === '0' ? 'displayed' : 'sent'}))
  render().composer.onTextChange('all sent')
  render().composer.onSend()
  await setImmediate()
  for (const view of [render(), webBroadcastView()()]) {
    assert.equal(view.composer.text, '')
    assert.equal(view.layout('清除上次发送记录'), undefined)
    assert.equal(view.action('×'), undefined)
    assert.ok(sites.every(({id}) => !view.pane(id).result))
  }
})

test('changing a URL or adding a site cannot opt it into an existing web draft, including after reload', t => {
  const sites = webBroadcastFixture(t)
  const render = webBroadcastView()
  render().composer.onTextChange('material for the original websites')
  render().pane('1').toggle(false)
  render().settings()
  const updated = [...sites.slice(0, 2), {...sites[2], url:'https://replacement.example/'},
    {...sites[3], id:'new', url:'https://new.example/'}]
  render().editor.onSave(saveWebChatSettings({layout:'quad', sites:updated}))
  assert.deepEqual(render().composer.selectedPaneIds, ['0'])
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, ['0'])
  saveWebChatSettings({layout:'quad', sites})
  const restored = webBroadcastView()
  assert.deepEqual(restored().composer.selectedPaneIds, ['0'])
  restored().pane('2').toggle(true)
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, ['0', '2'])
  saveWebChatSettings({layout:'quad', sites:updated})
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, ['0'])
})

test('replacing or removing a site clears its exclusion while other recipient choices survive reload', t => {
  const sites = webBroadcastFixture(t)
  const render = webBroadcastView()
  const saveSites = next => {
    render().settings()
    const saved = saveWebChatSettings({layout: 'quad', sites: next})
    render().editor.onSave(saved)
  }
  render().pane('0').toggle(false)
  render().pane('1').toggle(false)
  render().pane('2').toggle(false)
  assert.deepEqual(render().composer.selectedPaneIds, ['3'])
  saveSites(sites.slice(1).map(site => site.id === '2' ? {...site, url: 'https://replacement.example/'} : site))
  assert.deepEqual(render().composer.selectedPaneIds, ['2', '3'])
  saveSites(sites)
  assert.deepEqual(render().composer.selectedPaneIds, ['0', '2', '3'])
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, ['0', '2', '3'])
})

test('a fresh web workspace has all Qask presets in order; saved choices can remove any or all of them', () => {
  const key = 'dsh-multipane.web-chat'
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const data = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  } })
  try {
    const initial = readWebChatSettings()
    assert.equal(initial.layout, 'dual')
    assert.deepEqual(initial.sites.map(({ name, url }) => ({ name, url })), webChatPresets)
    assert.deepEqual(initial.sites.map(site => site.name), ['ChatGPT', 'Gemini', '豆包', 'Claude', 'Copilot', 'DeepSeek', 'Kimi'])
    assert.equal(new Set(initial.sites.map(site => site.id)).size, 7)
    assert.deepEqual(initial.sites, readWebChatSettings().sites)
    assert.equal(data.has(key), false)
    const selected = [{ ...initial.sites[6], name: '我的 Kimi' }, { id: 'my-site', name: '自定义', url: 'https://example.com/' }]
    saveWebChatSettings({ sites: selected, layout: 'triple' })
    assert.deepEqual(readWebChatSettings(), { layout: 'triple', sites: selected })
    saveWebChatSettings({ sites: [] })
    assert.deepEqual(readWebChatSettings().sites, [])
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  }
})

test('old website slots migrate in order and subsequent layout changes preserve names and identities', () => {
  const key = 'dsh-multipane.web-chat'
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const data = new Map([[key, JSON.stringify({layout: 'triple', urls: ['https://one.example', '', 'https://two.example/chat']})]])
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  } })
  try {
    const initial = readWebChatSettings()
    assert.deepEqual(initial, { layout: 'triple', sites: [
      {id: 'legacy-0', name: 'one.example', url: 'https://one.example/'},
      {id: 'legacy-2', name: 'two.example', url: 'https://two.example/chat'},
    ] })
    const [first, second] = initial.sites
    saveWebChatSettings({ sites: [{...second, name: '第二个模型'}, first] })
    saveWebChatSettings({ layout: 'single' })
    assert.deepEqual(readWebChatSettings(), { layout: 'dual', sites: [{...second, name: '第二个模型'}, first] })
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  }
})

test('web settings reject normalized duplicate URLs and load only one entry from older settings', t => {
  const [first] = webBroadcastFixture(t)
  const duplicate = {...first, id: 'duplicate', url: first.url.replace(/\/$/u, '')}
  assert.throws(() => saveWebChatSettings({sites: [first, duplicate]}), /网址重复/)
  const settingsKey = 'dsh-multipane.web-chat'
  globalThis.localStorage.setItem(settingsKey, JSON.stringify({layout: 'dual', sites: [first, duplicate]}))
  assert.deepEqual(readWebChatSettings().sites, [first])
  globalThis.localStorage.setItem(settingsKey, JSON.stringify({layout: 'dual', urls: [first.url, duplicate.url]}))
  assert.equal(readWebChatSettings().sites.length, 1)
})

test('unreadable web preferences still open the default sites without overwriting saved data', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
  for (const getItem of [() => '{', () => { throw new Error('Storage is unavailable') }]) {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem, setItem: () => assert.fail('reading preferences must not overwrite them'),
    } })
    const {layout, sites} = readWebChatSettings()
    assert.equal(layout, 'dual')
    assert.deepEqual(sites.map(({name, url}) => ({name, url})), webChatPresets)
  }
})

test('web guest never evaluates a draft after a redirect or a released lease', async () => {
  const { frame, guest, events } = viewport()
  const bridge = {
    acquire: async () => ({ lease: 'dispatch', partition: 'native-browser-partition' }),
    release: async () => {},
    onOpenRequested: () => () => {},
  }
  let url = 'https://example.com/chat'
  const scripts = []
  guest.getURL = () => url
  guest.executeJavaScript = async script => { scripts.push(script); return {status: 'filled'} }
  let dispatch
  const close = mountWebChatGuest(bridge, frame, url, () => {}, value => { dispatch = value })
  try {
    await setImmediate()
    events.get('dom-ready')()
    await setImmediate()
    url = 'https://other.example/chat'
    assert.equal((await dispatch('local draft')).status, 'blocked')
    assert.equal(scripts.length, 0)
    url = 'https://example.com/chat'
    assert.equal((await dispatch('local draft')).status, 'filled')
    assert.equal(scripts.length, 1)
    const stale = dispatch
    close()
    assert.equal(dispatch, undefined)
    assert.equal((await stale('another draft')).status, 'unavailable')
    assert.equal(scripts.length, 1)
  } finally { close() }
})

test('switching a site from draft to send requires a fresh selection for saved drafts and retries', async t => {
  const sites = webBroadcastFixture(t)
  const draft = [{...sites[0], draftOnly: true}, ...sites.slice(1)]
  saveWebChatSettings({layout: 'quad', sites: draft})
  const render = webBroadcastView()
  render().composer.onTextChange('draft only')
  saveWebChatSettings({layout: 'quad', sites})
  assert.ok(!webBroadcastView()().composer.selectedPaneIds.includes('0'))
  saveWebChatSettings({layout: 'quad', sites: draft})
  render().composer.onSend()
  await setImmediate()
  assert.ok(render().composer.selectedPaneIds.includes('0'))
  saveWebChatSettings({layout: 'quad', sites})
  assert.ok(!webBroadcastView()().composer.selectedPaneIds.includes('0'))
})

test('a failed web adapter can be changed to draft-only and requires deliberate reselection', async t => {
  webBroadcastFixture(t)
  const render = webBroadcastView()
  render().composer.onTextChange('retry me')
  render().composer.onSend()
  await setImmediate()
  render().pane('0').draftOnly()
  assert.equal(readWebChatSettings().sites[0].draftOnly,true)
  assert.equal(render().pane('0').checked,false)
  assert.equal(render().composer.text,'retry me')
  render().pane('0').toggle(true)
  let mode
  render().pane('0').dispatches.set('0',async (_,draftOnly)=>{mode=draftOnly;return {status:'filled'}})
  render().composer.onSend()
  await setImmediate()
  assert.equal(mode,true)
})

test('attachments require new recipients, never follow a changed chat, and never silently retry as text', async t => {
  webBroadcastFixture(t)
  const render = webBroadcastView()
  let finish
  const buffer = new Promise(resolve => { finish = resolve })
  render().composer.onTextChange('review this file')
  render().composer.onFilesChange([{file: {name: 'local.txt', type: 'text/plain', size: 3, arrayBuffer: () => buffer}}])
  assert.deepEqual(render().composer.selectedPaneIds, [])
  let calls = 0
  let samePage = true
  const dispatch = Object.assign(async () => { calls++; return {status: 'filled'} }, {pinPage: () => () => samePage})
  render().pane('0').dispatches.set('0', dispatch)
  render().pane('0').toggle(true)
  render().composer.onSend()
  assert.equal(calls,0)
  assert.ok(render().action('确认添加附件'))
  render().action('返回编辑')()
  assert.equal(render().composer.text,'review this file')
  render().composer.onSend()
  render().action('确认添加附件')()
  samePage = false
  finish(Uint8Array.from([1, 2, 3]).buffer)
  await setImmediate()
  assert.equal(calls, 0)
  assert.equal(render().pane('0').result.status, 'unavailable')
  const restored = webBroadcastView()
  assert.equal(restored().composer.text, 'review this file')
  assert.equal(restored().composer.sendBlocked, '请重新添加附件')
  restored().pane('0').dispatches.set('0', dispatch)
  samePage = true
  restored().composer.onSend()
  await setImmediate()
  assert.equal(calls, 0)
  restored().action('编辑草稿')()
  assert.deepEqual(restored().composer.selectedPaneIds, [])
  assert.equal(restored().composer.text, 'review this file')
  assert.equal(restored().composer.sendBlocked, '请重新添加附件')
})

test('expanding a layout does not add recipients to an existing draft or attachment selection', async t => {
  webBroadcastFixture(t)
  saveWebChatSettings({layout:'dual'})
  const render = webBroadcastView()
  const calls = []
  const dispatches = render().pane('0').dispatches
  for (const id of ['0','1','2','3']) dispatches.set(id, async () => { calls.push(id); return {status:'sent'} })
  render().pane('1').toggle(false)
  render().composer.onTextChange('only for the first site')
  render().layout('四格布局')()
  render().composer.onSend()
  await setImmediate()
  assert.deepEqual(calls, ['0'])
  render().layout('双格布局')()
  render().composer.onFilesChange([{id:'f', file:new File(['private'], 'draft.txt')}])
  render().pane('0').toggle(true)
  render().layout('四格布局')()
  assert.deepEqual(render().composer.selectedPaneIds, ['0'])
})

test('forgetting a web panel discards late replies and keeps other scopes intact', async t => {
  const sites = webBroadcastFixture(t)
  let panels
  const render = createWebBroadcastView((react, modal, label, browser) => {
    panels = createWebPanels(scope => createWebChatWorkbench(react, modal, label, browser, undefined, scope))
    return panels.get('a')
  })
  const other = panels.get('a2')
  const old = panels.get('a')
  const standalone = panels.get()
  const key = 'dsh-multipane:web-chat:broadcast:run:a'
  let complete
  render().pane('0').dispatches.set('0', () => new Promise(resolve => { complete = resolve }))
  assert.equal(panels.hasDraft('a'), false)
  render().composer.onTextChange('discard after deletion')
  assert.equal(hasWebDraft('a'), true)
  render().composer.onSend()
  assert.equal(panels.hasDraft('a'), true)
  await setImmediate()
  assert.ok(localStorage.getItem(key))
  panels.forget('a')
  complete({status:'unavailable'})
  await setImmediate()
  panels.updateSites(sites)
  assert.equal(localStorage.getItem(key), null)
  assert.equal(panels.hasDraft('a'), false)
  assert.notEqual(panels.get('a'), old)
  assert.equal(panels.get('a2'), other)
  assert.equal(panels.get(), standalone)
})

test('a different project expanding the shared layout does not expand saved draft recipients', t => {
  webBroadcastFixture(t)
  saveWebChatSettings({layout:'dual'})
  const render = webBroadcastView()
  render().pane('1').toggle(false)
  render().composer.onTextChange('saved under dual layout')
  saveWebChatSettings({layout:'quad'})
  const reopened = webBroadcastView()
  assert.deepEqual(reopened().composer.selectedPaneIds, ['0'])
})

test('web draft checks ignore completed deliveries and preserve unsaved text', async t => {
  webBroadcastFixture(t)
  let panels
  const render = createWebBroadcastView((...args) => {
    panels = createWebPanels(scope => createWebChatWorkbench(...args, undefined, scope))
    return panels.get('a')
  })
  for (const id of ['0','1','2','3']) render().pane('0').dispatches.set(id, async () => ({status:'sent'}))
  render().composer.onTextChange('delivered')
  render().composer.onSend()
  await setImmediate()
  assert.equal(render().composer.text, '')
  assert.equal(hasWebDraft('a'), false)
  assert.equal(panels.hasDraft('a'), false)
  localStorage.setItem = () => { throw new Error('full') }
  render().composer.onTextChange('only in memory')
  assert.equal(hasWebDraft('a'), false)
  assert.equal(panels.hasDraft('a'), true)
  assert.equal(panels.hasDraft('b'), false)
})

test('legacy web drafts preserve text without stale receipts but require deliberate recipient selection', t => {
  const sites = webBroadcastFixture(t)
  const key = 'dsh-multipane:web-chat:broadcast'
  localStorage.setItem(key, JSON.stringify({
    version: 2, text: 'draft from two panes', draftOnly: [], excluded: ['1'],
    draftRecipients: sites.filter(site => site.id !== '1'),
    results: [{...sites[1], result: {status:'sent'}}],
  }))
  const render = webBroadcastView()
  assert.equal(render().composer.text, 'draft from two panes')
  assert.equal(render().pane('1').result, undefined)
  assert.deepEqual(render().composer.selectedPaneIds, [])
  render().pane('0').toggle(true)
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, ['0'])
  localStorage.setItem(key, JSON.stringify({
    version: 2, text: '', draftOnly: [], retry: {text: 'old retry', ids: ['0']},
    results: [{...sites[0], result: {status:'blocked'}}],
  }))
  const retry = webBroadcastView()
  assert.equal(retry().composer.text, 'old retry')
  assert.deepEqual(retry().composer.selectedPaneIds, [])
  retry().pane('0').toggle(true)
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, ['0'])
})

test('a late draft-only failure cannot preselect automatic sending during or after dispatch', async t => {
  const sites = webBroadcastFixture(t)
  saveWebChatSettings({sites: [{...sites[0], draftOnly: true}, ...sites.slice(1)]})
  let panel
  const render = createWebBroadcastView((...args) => panel = createWebChatWorkbench(...args))
  const first = Promise.withResolvers(), last = Promise.withResolvers()
  const dispatches = render().pane('0').dispatches
  dispatches.set('0', (_, draftOnly) => { assert.equal(draftOnly, true); return first.promise })
  dispatches.set('3', () => last.promise)
  render().composer.onTextChange('check before sending')
  render().composer.onSend()
  await setImmediate()
  panel.updateSites(saveWebChatSettings({sites}).sites)
  first.resolve({status: 'blocked'})
  await setImmediate()
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, ['1','2'])
  last.resolve({status: 'filled'})
  await setImmediate()
  assert.deepEqual(render().composer.selectedPaneIds, ['1','2'])
  const restored = webBroadcastView()
  assert.deepEqual(restored().composer.selectedPaneIds, ['1','2'])
  assert.equal(restored().composer.text, 'check before sending')
  assert.equal(restored().pane('0').result.status, 'blocked')
  restored().pane('0').toggle(true)
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, ['0','1','2'])
})

test('a failed attachment read preserves recipient changes made while the file was loading', async t => {
  const sites = webBroadcastFixture(t)
  saveWebChatSettings({sites: [{...sites[0], draftOnly:true}, ...sites.slice(1)]})
  let panel
  const render = createWebBroadcastView((...args) => panel = createWebChatWorkbench(...args))
  const file = Promise.withResolvers()
  render().composer.onTextChange('keep my draft')
  render().composer.onFilesChange([{file: {name:'a.txt', size:1, type:'text/plain', arrayBuffer: () => file.promise}}])
  render().pane('0').toggle(true)
  render().composer.onSend()
  render().action('确认添加附件')()
  panel.updateSites(saveWebChatSettings({sites}).sites)
  file.reject(new Error('read failed'))
  await setImmediate()
  assert.equal(render().composer.text, 'keep my draft')
  assert.deepEqual(render().composer.selectedPaneIds, [])
  assert.deepEqual(webBroadcastView()().composer.selectedPaneIds, [])
})

test('manual delivery hints expire on the next draft without affecting files or recipients', async t => {
  const sites = webBroadcastFixture(t)
  const view = webBroadcastView()
  for (const site of sites) view().pane(site.id).dispatches.set(site.id, async () => ({status:'filled'}))
  view().composer.onTextChange('previous')
  assert.equal(view().composer.recipients[0].delivery, undefined)
  view().composer.onSend()
  await setImmediate()
  assert.equal(view().action('清空发送状态'), undefined)
  assert.equal(view().action('放弃草稿'), undefined)
  assert.equal(view().pane('0').result.status, 'filled')
  assert.equal(view().pane('0').draftOnly, undefined)
  view().composer.onTextChange('next draft')
  assert.equal(view().pane('0').result, undefined)
  const files = [{id:'file',file:{size:10,name:'example.txt'}}]
  view().composer.onFilesChange(files)
  view().pane('1').toggle(true)
  assert.equal(view().composer.recipients[1].delivery, '手动发送')
  assert.equal(view().composer.text, 'next draft')
  assert.deepEqual(view().composer.files, files)
  assert.deepEqual(view().composer.selectedPaneIds, ['1'])
  assert.ok(sites.every(site => !view().pane(site.id).result))
  assert.equal(webBroadcastView()().composer.text, 'next draft')
})

test('a failed delivery to a replaced site restores an editable draft without selecting the replacement', async t => {
  const [site, other] = webBroadcastFixture(t)
  saveWebChatSettings({sites: [site, other]})
  let panel
  const render = createWebBroadcastView((...args) => panel = createWebChatWorkbench(...args))
  const pending = Promise.withResolvers()
  const dispatches = render().pane(site.id).dispatches
  dispatches.set(site.id, () => pending.promise)
  dispatches.set(other.id, async () => ({status: 'sent'}))
  render().composer.onTextChange('keep my message')
  render().composer.onSend()
  await setImmediate()
  panel.updateSites(saveWebChatSettings({sites: [{...site, url: 'https://example.com/'}, other]}).sites)
  pending.resolve({status: 'unavailable'})
  await setImmediate()
  for (const view of [render(), webBroadcastView()()]) {
    assert.equal(view.composer.text, 'keep my message')
    assert.equal(view.composer.readOnly, false)
    assert.deepEqual(view.composer.selectedPaneIds, [])
  }
})
