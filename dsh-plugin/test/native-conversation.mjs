import { createSessionModelPicker, createSessionModelSeat } from '../lib/session-model-picker.js'
import assert from 'node:assert/strict'
import { createNativeConversation, NATIVE_SLOT_CHILDREN } from '../lib/native-conversation.js'

// Focused controller-lifecycle test. The desktop check exercises the real
// React scope provider and factory components delivered by DSH.
let current
const React = {
  createElement(type, props, ...children) { return { type, props, children } },
  useState(initial) {
    const { values } = current
    const index = current.cursor++
    if (!Object.hasOwn(values, index)) values[index] = initial
    return [values[index], (value) => {
      values[index] = typeof value === 'function' ? value(values[index]) : value
    }]
  },
  useEffect(effect, deps) {
    const instance = current
    const index = instance.cursor++
    const previous = instance.effects[index]
    if (previous && deps.every((value, index) => Object.is(value, previous.deps[index]))) return
    instance.pending.push(() => {
      previous?.cleanup?.()
      instance.effects[index] = { deps, cleanup: effect() }
    })
  },
}

const leases = []
const sessions = {
  retain(sessionId, options) {
    assert.deepEqual(options, { source: 'multipane', facets: { conversation: true } })
    let resolve, reject
    const ready = new Promise((accept, fail) => { resolve = accept; reject = fail })
    const lease = { sessionId, ready, resolve, reject, released: 0, release() { this.released++ } }
    leases.push(lease)
    return lease
  },
}

const factoryCalls = []
const preserved = []
const NativeConversation = createNativeConversation(React, sessions, undefined, undefined, id => {
  assert.equal(leases.findLast(lease => lease.sessionId === id).released, 0)
  preserved.push(id)
  return true
})
const SessionProvider = () => null
const renderFactorySlot = (...args) => {
  factoryCalls.push(args)
  return { type: 'stock-conversation' }
}
const fallback = { type: 'fallback' }
const props = (sessionId) => ({ sessionId, SessionProvider, renderFactorySlot, fallback })

function mount(sessionId, Conversation = NativeConversation, options = {}) {
  const entry = Conversation({ ...props(sessionId), ...options })
  const instance = { values: [], effects: [], pending: [] }
  function render() {
    current = instance
    instance.cursor = 0
    const tree = entry.type(entry.props)
    for (const commit of instance.pending.splice(0)) commit()
    return tree
  }
  const first = render()
  return { first, render, unmount: () => instance.effects.forEach((entry) => entry.cleanup?.()) }
}

assert.equal(NATIVE_SLOT_CHILDREN['multipane.session-anchor'].scope, 'session')
assert.equal(NativeConversation({ ...props('closed'), active: false }), null)
assert.equal(NativeConversation({ sessionId: 'unavailable', fallback }), fallback)

const first = mount('first')
const second = mount('second')
assert.equal(first.first.type, 'p')
assert.equal(second.first.type, 'p')
assert.equal(factoryCalls.length, 0)
assert.deepEqual(leases.map(({ sessionId }) => sessionId), ['first', 'second'])
leases[1].resolve()
await Promise.resolve()
assert.equal(first.render().type, 'p')
const secondTree = second.render()
assert.equal(secondTree.props['data-multipane-native-conversation'], 'second')
assert.equal(secondTree.children[0].type, SessionProvider)
assert.equal(secondTree.children[0].props.session, leases[1])
assert.equal(secondTree.children[0].children[0].type, 'stock-conversation')
assert.deepEqual(factoryCalls[0], [
  'conversation.content', { variant: 'embedded', phase: 'active', hero: false }, { fallback },
])

first.unmount()
assert.deepEqual(preserved, [])
leases[0].resolve()
await Promise.resolve()
assert.equal(leases[0].released, 1)
assert.equal(leases[1].released, 0)
assert.equal(factoryCalls.length, 1)
second.unmount()
assert.deepEqual(preserved, ['second'])
assert.equal(leases[1].released, 1)

const retry = mount('retry')
leases[2].reject(new Error('failed to open'))
await Promise.resolve()
const failed = retry.render()
assert.equal(failed.children[3].type,'details')
assert.match(failed.children[3].children[1].children[0], /failed to open/)
assert.equal(failed.children[2], fallback)
assert.equal(leases[2].released, 1)
failed.children[1].props.onClick()
retry.render()
assert.equal(retry.render().type, 'p')
assert.equal(leases[3].sessionId, 'retry')
retry.unmount()
assert.equal(leases[3].released, 1)

const nativeDefault = { provider: 'provider', model: 'default' }
const baseState = Object.freeze({current: nativeDefault, routable: true, retainedEffort: 'High'})
const catalog = Object.freeze({getSnapshot: () => baseState, subscribe: () => () => {}})
const projected = Object.freeze({getSnapshot: () => ({next: nativeDefault}), subscribe: () => () => {}})
const selects = []
let ready = 0
let failInstall = false
let rejectSelection = false
let ownTaskModel
let taskLookupStarted = false
const taskRequests = []
const hostSelect = () => assert.fail('managed panes must not alter the host default')
const nativeSlot = Object.freeze({
  component: () => null, options: {}, children: {'conversation.input.model.label': {kind: 'single', scope: 'session'}},
  inject: () => ({directory: catalog, select: hostSelect}),
})
const registrations = new Map()
const modelKey = 'conversation.input.model'
const blocked = new Map()
const listeners = new Map()
const blocks = {
  set(id, value) {
    if (value) blocked.set(id, value)
    else blocked.delete(id)
    for (const listener of listeners.get(id) ?? []) listener()
  },
  storeFor: id => ({getSnapshot: () => blocked.get(id), subscribe(listener) {
    if (!listeners.has(id)) listeners.set(id, new Set())
    listeners.get(id).add(listener)
    return () => listeners.get(id).delete(listener)
  }}),
}
const host = {
  conversation: {blocks},
  slots: {
    entriesOfSlot(key) { return registrations.has(key) ? [registrations.get(key)] : key === modelKey ? [nativeSlot] : [] },
    subscribe: () => () => {},
    register({name, inject, ...options}, component) {
      if (failInstall) throw new Error('slot unavailable')
      assert.equal(registrations.has(name), false)
      registrations.set(name, {component, inject, options})
      return () => registrations.delete(name)
    },
  },
  sessions: {binding: id => ({session: {projections: {faceOf: key => {
    assert.equal(key, 'modelSelection')
    return id.startsWith('layout') ? {...projected, getSnapshot: () => ({next: null})} : projected
  }}}})},
}
const picker = createSessionModelPicker({...React, useSyncExternalStore: (_, read) => read()}, host, {
  selectModel: async (sessionId, selection) => { selects.push({sessionId, selection}) },
  readTaskModel: async () => { taskLookupStarted = true; return { managed: true, model: ownTaskModel } },
  selectTaskModel: async (sessionId, selection) => {
    if (rejectSelection) throw new Error('selection rejected')
    taskRequests.push({sessionId, selection})
    ownTaskModel = selection
  },
})
function control(sessionId) {
  const slot = registrations.get(modelKey)
  return slot.component({sessionId, ...slot.inject(sessionId)}).props
}
const LayoutConversation = createNativeConversation(React, sessions, picker)
const layoutPane = mount('layout', LayoutConversation, {layoutManaged: true, onReady: () => {ready++}})
const duplicatePane = mount('layout', LayoutConversation, {layoutManaged: true})
const otherPane = mount('layout-other', LayoutConversation, {layoutManaged: true, modelRestoreFailure: 'unavailable'})
for (const lease of leases.slice(-3)) lease.resolve()
await Promise.resolve()
assert.equal(layoutPane.render().props['data-multipane-native-conversation'], 'layout')
assert.equal(ready, 1)
assert.equal(control('ordinary').select, hostSelect)
assert.equal(control('ordinary').directory, catalog)
const layout = control('layout')
assert.deepEqual(layout.directory.getSnapshot(), {current: null, routable: null})
assert.equal(layout.directory.getSnapshot(), layout.directory.getSnapshot())
const choice = {...nativeDefault, reasoningEffort: 'low'}
assert.match(blocked.get('layout').reason, /选择模型/)
assert.equal(blocked.has('ordinary'), false)
const applying = layout.select(choice)
assert.match(blocked.get('layout').reason, /切换模型/)
await applying
assert.equal(blocked.has('layout'), false)
assert.equal(blocked.get('layout-other').reason, '上次的模型配置不可用，请重新选择')
assert.deepEqual(selects, [{sessionId: 'layout', selection: choice}])
assert.deepEqual(layout.directory.getSnapshot().current, choice)
assert.equal(control('layout-other').directory.getSnapshot().current, null)
assert.equal(catalog.getSnapshot(), baseState)
layoutPane.unmount()
assert.equal(control('layout').directory, layout.directory)
duplicatePane.unmount()
assert.equal(control('layout').directory, catalog)
const foreign = {reason: 'Other plugin'}
blocks.set('layout-other', foreign)
otherPane.unmount()
assert.equal(blocked.get('layout-other'), foreign)
blocks.set('layout-other', undefined)
assert.equal(registrations.size, 0)

failInstall = true
let recoveredReady = 0
const degraded = mount('layout-degraded', LayoutConversation, {layoutManaged: true, onReady: () => { recoveredReady++ }})
leases.at(-1).resolve()
await Promise.resolve()
const degradedTree = degraded.render()
assert.equal(degradedTree.props['data-multipane-history-only'], true)
assert.equal(degradedTree.children[0].type, SessionProvider)
assert.equal(recoveredReady, 0)
assert.equal(registrations.size, 0)
failInstall = false
degradedTree.children[1].children[1].props.onClick()
degraded.render()
leases.at(-1).resolve()
await Promise.resolve()
assert.equal(degraded.render().props['data-multipane-history-only'], undefined)
assert.equal(recoveredReady, 1)
degraded.unmount()

const TaskConversation = createNativeConversation(React, sessions, picker)
const archivedTask = mount('archived-task', TaskConversation, {
  taskModelManaged: true, historyOnly: true, onReady: () => assert.fail('read-only history has no ready composer'),
})
leases.at(-1).resolve()
await new Promise(setImmediate)
const archivedTaskView = archivedTask.render()
assert.equal(taskLookupStarted, false, 'read-only history skips the task model lookup')
assert.equal(archivedTaskView.props['data-multipane-native-conversation'], 'archived-task')
assert.equal(archivedTaskView.props['data-multipane-history-only'], true)
assert.equal(catalog.getSnapshot(), baseState)
archivedTask.unmount()
const taskPane = mount('task-child', TaskConversation, { taskModelManaged: true })
await Promise.resolve()
assert.equal(taskLookupStarted, true, 'task model lookup starts without waiting for the conversation reference')
assert.equal(taskPane.render().type, 'p', 'the composer waits for the verified conversation reference')
leases.at(-1).resolve()
await new Promise(setImmediate)
assert.equal(taskPane.render().props['data-multipane-native-conversation'], 'task-child')
assert.deepEqual(control('task-child').directory.getSnapshot(), { current: null, routable: null })
let updates = 0
const unsubscribe = control('task-child').directory.subscribe(() => updates++)
const ownSelection = { provider: 'other', model: 'child-model' }
await control('task-child').select(ownSelection)
assert.deepEqual(taskRequests, [{ sessionId: 'task-child', selection: ownSelection }])
assert.deepEqual(control('task-child').directory.getSnapshot().current, ownSelection)
assert.equal(updates, 2, 'pending and committed')
rejectSelection = true
assert.deepEqual(await control('task-child').select(nativeDefault),
  { ok: false, error: { code: 'selection-failed', message: 'selection rejected' } })
assert.deepEqual(control('task-child').directory.getSnapshot().current, ownSelection)
unsubscribe()
taskPane.unmount()
assert.equal(catalog.getSnapshot(), baseState)
assert.equal(registrations.size, 0)
assert.equal(catalog.getSnapshot(), baseState)
const restoredTask = mount('task-child', TaskConversation, { taskModelManaged: true })
leases.at(-1).resolve()
await new Promise(setImmediate)
restoredTask.render()
assert.deepEqual(control('task-child').directory.getSnapshot().current, ownSelection, 'own selection survives reopen without using the inherited model')
restoredTask.unmount()
const LegacyTask = createNativeConversation(React, sessions, {
  ...picker,
  selectModel: () => assert.fail('legacy uses native selector'),
  readTaskModel: async () => ({ managed: false }),
})
const oldTask = mount('legacy-task', LegacyTask, { taskModelManaged: true })
leases.at(-1).resolve()
await new Promise(setImmediate)
oldTask.render()
assert.equal(catalog.getSnapshot(), baseState)
assert.equal(registrations.size, 0)
oldTask.unmount()

// A slow or stale model response cannot evict history or enable the wrong picker.
const originalSetTimeout = globalThis.setTimeout
const originalClearTimeout = globalThis.clearTimeout
const timeouts = new Map()
globalThis.setTimeout = (callback, delay) => {
  const id = Symbol()
  timeouts.set(id, {callback, delay})
  return id
}
globalThis.clearTimeout = id => { timeouts.delete(id) }
try {
  const lookups = []
  let slowReady = 0
  const SlowConversation = createNativeConversation(React, sessions, {
    ...picker,
    selectModel: () => assert.fail('not layout'),
    readTaskModel(_id, signal) {
      return new Promise(resolve => lookups.push({resolve, signal}))
    },
    selectTaskModel: () => assert.fail('no selection during the model lookup'),
  })
  const slow = mount('slow-task', SlowConversation, { taskModelManaged: true, onReady: () => { slowReady++ } })
  const reference = leases.at(-1)
  reference.resolve()
  await new Promise(setImmediate)
  assert.equal(slow.render().props['data-multipane-history-only'], true)
  assert.equal(slow.render().children[0].props.session, reference)
  assert.deepEqual([...timeouts.values()].map(x => x.delay), [35_000], 'retention deadline ended when history was ready')
  const [modelDeadline] = timeouts.values()
  modelDeadline.callback()
  assert.equal(lookups[0].signal.aborted, true)
  assert.equal(reference.released, 0)
  assert.equal(slowReady, 0)
  slow.render().children[1].children[1].props.onClick()
  await new Promise(setImmediate)
  lookups[0].resolve({ managed: true, model: nativeDefault })
  await new Promise(setImmediate)
  assert.equal(slow.render().props['data-multipane-history-only'], true)
  assert.equal(catalog.getSnapshot(), baseState)
  lookups[1].resolve({ managed: true, model: ownSelection })
  await new Promise(setImmediate)
  assert.equal(slow.render().props['data-multipane-history-only'], undefined)
  assert.equal(slowReady, 1)
  assert.equal(leases.at(-1), reference)
  assert.deepEqual(control('slow-task').directory.getSnapshot().current, ownSelection)
  slow.unmount()
  assert.equal(reference.released, 1)
} finally {
  globalThis.setTimeout = originalSetTimeout
  globalThis.clearTimeout = originalClearTimeout
}

// The public model seat reports a native Reply without mutating host state.
let reject = false
const seat = createSessionModelSeat('owned', catalog, projected, async () => {
  if (reject) throw Object.assign(new Error('Host rejected model'), {code: 'invalid-model'})
}, {managed: true})
const picked = seat.select(ownSelection)
assert.equal(seat.directory.getSnapshot().status, 'selecting')
assert.equal(seat.directory.getSnapshot().pending, ownSelection)
assert.equal((await seat.select(nativeDefault)).ok, false, 'do not race an in-flight write')
assert.deepEqual(await picked, {ok: true, value: undefined})
assert.ok(!seat.directory.getSnapshot().pending)
assert.deepEqual(seat.directory.getSnapshot().current, ownSelection)
reject = true
assert.deepEqual(await seat.select(nativeDefault), {ok: false, error: {code: 'invalid-model', message: 'Host rejected model'}})
assert.equal(seat.directory.getSnapshot().status, 'error')
assert.equal(seat.directory.getSnapshot().error, 'invalid-model: Host rejected model')
assert.deepEqual(seat.directory.getSnapshot().current, ownSelection)
assert.equal(catalog.getSnapshot(), baseState)

const selectedSessions = []
const openedLinks = []
let opensWebInSidebar = true
const NativeLinkConversation = createNativeConversation(React, sessions, undefined, {
  opensWebInSidebar: () => opensWebInSidebar,
  select(sessionId) { selectedSessions.push(sessionId); return true },
  afterSelection(sessionId, run) { selectedSessions.push(sessionId); run() },
})
const linkPane = mount('links', NativeLinkConversation, { nativeLinkSidebar: true })
leases.at(-1).resolve()
await Promise.resolve()
const { onClickCapture, onContextMenuCapture, onKeyDownCapture } = linkPane.render().props
const markdownLink = ({ tag, href, title, target = '_blank', file = false, attributes = [], inChat = true }) => {
  const values = { href, title }
  const element = {
    isConnected: true,
    click() {
      assert.equal(clickLink(element), false, 'native replay is allowed through capture')
      openedLinks.push({ href, title })
    },
    closest(selector) {
      if (selector.startsWith('pre,')) return null
      if (selector === '[data-text-interaction-source]') return file ? this : null
      return (selector === '[data-chat-flow]' ? inChat : true) ? this : null
    },
    getAttribute(name) { return values[name] ?? null },
    matches(selector) {
      return selector.startsWith('a[')
        ? tag === 'a' && href !== undefined && target === '_blank' && !attributes.includes('download')
        : tag === 'button' && !attributes.includes('data-ref-chip')
    },
  }
  return element
}
function clickLink(element, options = {}, capture = onClickCapture) {
  const { outside = false, ...fields } = options
  const event = {
    button: 0, target: { closest: () => element }, currentTarget: { contains: item => !outside && item === element },
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.propagationStopped = true },
    ...fields,
  }
  capture(event)
  return event.propagationStopped ?? false
}

const github = markdownLink({ tag: 'a', href: 'https://github.com/CYK16688/dsh-qask#readme' })
const local = markdownLink({ tag: 'button', title: './notes/复核 #1.md', file: true })
const mention = markdownLink({ tag: 'button', title: '/project/different/README.md', file: true })
assert.equal(clickLink(github), true, 'pointer activation enters the workbench preview')
assert.equal(clickLink(local, { detail: 0 }), true, 'keyboard activation uses the same capture path')
assert.equal(clickLink(mention), true)
assert.equal(clickLink(github, { metaKey: true }), false, 'the host keeps modified clicks')
assert.equal(clickLink(local, { metaKey: true }), true, 'modifier keys still open file buttons like the native renderer')
assert.equal(clickLink(github, { button: 2 }), false)
assert.equal(clickLink(github, { outside: true }), false, 'React portal events cannot open a workbench preview')
assert.equal(clickLink(markdownLink({ tag: 'a', href: 'mailto:hello@example.com' })), false)
assert.equal(clickLink(markdownLink({ tag: 'a', href: 'https://example.com', attributes: ['download'] })), false)
assert.equal(clickLink(markdownLink({ tag: 'a', href: 'https://example.com', target: '_self' })), false)
assert.equal(clickLink(markdownLink({ tag: 'a', href: 'https://example.com', inChat: false })), false)
assert.equal(clickLink(markdownLink({ tag: 'button', file: true })), true, 'native file actions also support links without titles')
assert.equal(clickLink(markdownLink({ tag: 'button', title: 'menu', file: true, attributes: ['data-ref-chip'] })), false)
assert.equal(clickLink(markdownLink({ tag: 'button', title: 'menu', file: false })), false)
opensWebInSidebar = false
assert.equal(clickLink(github), false, 'the host browser preference handles the original click')
assert.equal(clickLink(github, { type: 'contextmenu', button: 2 }, onContextMenuCapture), false)
assert.equal(clickLink(local, { type: 'keydown', key: 'F10', shiftKey: true }, onKeyDownCapture), false)
assert.equal(clickLink(local, { type: 'keydown', key: 'Enter' }, onKeyDownCapture), false)
assert.deepEqual(openedLinks, [
  { href: 'https://github.com/CYK16688/dsh-qask#readme', title: undefined },
  { href: undefined, title: './notes/复核 #1.md' },
  { href: undefined, title: '/project/different/README.md' },
  { href: undefined, title: './notes/复核 #1.md' },
  { href: undefined, title: undefined },
])
assert.deepEqual(selectedSessions, Array(7).fill('links'))
linkPane.unmount()

const release = picker.retain('layout-dispose')
assert.ok(blocked.has('layout-dispose'))
picker.dispose()
release()
assert.equal(blocked.has('layout-dispose'), false)
assert.equal(registrations.size, 0)

// A catalog miss is synchronous. A stale refresh must never acquire after unmount.
{
  const reads = []
  let pending = Promise.withResolvers()
  let refreshes = 0
  let published = false
  const listeners = new Set()
  const conversation = createNativeConversation(React, {
    list: {getSnapshot:() => ({byId:published ? {original:{}} : {}}),
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) }},
    refresh() { refreshes++; return pending.promise },
    retain(id, options) {
      reads.push(id)
      if (!published) throw new Error('sessions.retain: unknown session ' + id)
      return sessions.retain(id, options)
    },
  })
  const stale = mount('closed', conversation)
  await Promise.resolve()
  stale.unmount()
  pending.resolve()
  await new Promise(setImmediate)
  assert.deepEqual(reads, ['closed'])
  const restored = mount('original', conversation)
  await new Promise(setImmediate)
  const unavailable = restored.render()
  assert.equal(unavailable.props.className,'dsh-qask-session-recovery')
  assert.equal(unavailable.children[2],fallback)
  assert.deepEqual(reads, ['closed','original','original'])
  published = true
  listeners.forEach(fn => fn())
  restored.render()
  leases.at(-1).resolve()
  await new Promise(setImmediate)
  assert.equal(restored.render().props['data-multipane-native-conversation'],'original')
  restored.unmount()
  assert.equal(listeners.size,0)
  pending = Promise.withResolvers()
  published = false
  const ready = mount('original', conversation)
  await Promise.resolve()
  published = true
  pending.resolve()
  await new Promise(setImmediate)
  leases.at(-1).resolve()
  await new Promise(setImmediate)
  assert.equal(ready.render().props['data-multipane-native-conversation'],'original')
  ready.unmount()
  assert.equal(refreshes,3)
}
