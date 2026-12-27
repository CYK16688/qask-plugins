import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNativeSidebarLink } from '../lib/native-sidebar-link.js'
import { mountProjectWorkbenchSidebar } from '../lib/project-workbench-sidebar.js'

function fixture(t, initialSession, select = () => true) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let mounted = initialSession
  let seats = []
  const selected = []
  const notices = []
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    querySelectorAll(selector) {
      assert.equal(selector, '[data-sidebar-right-session]')
      return seats
    },
  } })
  t.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
    else delete globalThis.document
  })
  const ctx = { get(key) {
    if (key === 'sidebarRight') return { mounted: { getSnapshot: () => mounted } }
    if (key === 'contextMenus') return { notify: message => notices.push(message) }
  } }
  const link = createNativeSidebarLink(ctx, id => { selected.push(id); return select(id) })
  return {
    ...link, selected, notices,
    publish(id) { mounted = id },
    render(...views) {
      seats = views.map(({ id, hidden }) => ({
        getAttribute: () => id,
        closest: () => hidden ? {} : null,
      }))
    },
  }
}

test('a published native session waits for its own visible sidebar seat before replaying', t => {
  const helper = fixture(t, 'original')
  const replayed = []
  helper.afterSelection('embedded', () => replayed.push('native'))
  helper.publish('embedded')
  helper.render({ id: 'original' }, { id: 'embedded', hidden: true })
  t.mock.timers.tick(0)
  assert.deepEqual(helper.selected, ['embedded'])
  assert.deepEqual(replayed, [])

  helper.render({ id: 'embedded' })
  t.mock.timers.tick(16)
  t.mock.timers.tick(100)
  assert.deepEqual(replayed, ['native'])
  assert.deepEqual(helper.notices, [])
})

test('a newer link supersedes a pending selection and leaving the workbench cancels silently', t => {
  const helper = fixture(t)
  const replayed = []
  helper.afterSelection('first', () => replayed.push('first'))
  helper.afterSelection('second', () => replayed.push('second'))
  helper.publish('first')
  helper.render({ id: 'first' }, { id: 'second' })
  t.mock.timers.tick(0)
  assert.deepEqual(replayed, [])

  helper.publish('second')
  t.mock.timers.tick(16)
  helper.afterSelection('third', () => replayed.push('third'))
  helper.cancel()
  helper.publish('third')
  helper.render({ id: 'third' })
  t.mock.timers.tick(10_000)
  assert.deepEqual(replayed, ['second'])
  assert.deepEqual(helper.notices, [])
})

test('navigating away during a changes review cancels it even when the earlier session reopens', t => {
  const helper = fixture(t, 'candidate')
  assert.equal(helper.afterSelection('candidate', () => assert.fail('stale changes review'), true), true)
  assert.deepEqual(helper.selected, ['candidate'], 'review enters the native session from the embedded workbench')
  helper.publish('main')
  t.mock.timers.tick(0)
  helper.publish('candidate')
  helper.render({id: 'candidate'})
  t.mock.timers.tick(3_001)
  assert.deepEqual(helper.notices, [])
})

test('an already selected native session runs on a fresh turn without navigating', t => {
  const helper = fixture(t, 'current')
  helper.render({ id: 'current' })
  let ran = false
  helper.afterSelection('current', () => { ran = true })
  assert.equal(ran, false)
  t.mock.timers.tick(0)
  assert.equal(ran, true)
  assert.deepEqual(helper.selected, [])
})

test('a failed or uncommitted selection reports once and never runs the original action', t => {
  const failed = fixture(t, undefined, id => id !== 'rejected')
  const unexpected = () => assert.fail('link action executed without a native sidebar')
  failed.afterSelection('rejected', unexpected)
  assert.equal(failed.notices.length, 1)

  failed.afterSelection('slow', unexpected)
  failed.publish('slow')
  t.mock.timers.tick(3_001)
  failed.render({ id: 'slow' })
  t.mock.timers.tick(10_000)
  assert.equal(failed.notices.length, 2)
})

for (const nested of [false, true]) test(`mounted sidebar keeps IME focus without body scans (nested workspace: ${nested})`, async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']})
  const observers = []
  const changes = new Map()
  let document
  class Element {
    children = []
    dataset = {}
    attributes = new Map()
    listeners = new Map()
    isConnected = true
    append(...nodes) { this.children.push(...nodes) }
    prepend(...nodes) { this.children.unshift(...nodes) }
    replaceChildren(...nodes) { this.children = nodes }
    setAttribute(name, value) { this.attributes.set(name, value) }
    getAttribute(name) { return this.attributes.get(name) ?? null }
    removeAttribute(name) { this.attributes.delete(name) }
    addEventListener(event, listener) { this.listeners.set(event, listener) }
    removeEventListener(event) { this.listeners.delete(event) }
    contains(target) { return this === target || this.children.some(child => child.contains(target)) }
    find(predicate) {
      if (predicate(this)) return this
      for (const child of this.children) {
        const match = child.find(predicate)
        if (match) return match
      }
    }
    querySelector(selector) {
      if (selector === 'input[data-dsh-workbench-rename]') return this.find(node => node.attributes.has('data-dsh-workbench-rename'))
    }
    querySelectorAll() { return [] }
    focus() { document.activeElement = this }
    select() {}
    remove() { this.isConnected = false }
  }
  const tree = new Element()
  const parent = nested ? Object.assign(new Element(), {parentElement: tree}) : tree
  if (nested) parent.setAttribute('role', 'group')
  const section = Object.assign(new Element(), {parentElement: parent,
    insertBefore(node) { node.parentElement = this; this.append(node) }})
  const row = Object.assign(new Element(), {parentElement: {parentElement: section}, closest: () => tree})
  row.setAttribute('data-row-key', 'workspace:project')
  row.setAttribute('aria-expanded', 'true')
  let workspaceScans = 0
  tree.querySelector = () => { workspaceScans++; return row }
  tree.querySelectorAll = selector => selector.includes('workspace:') ? [row] : []
  document = {
    body: new Element(),
    querySelector() { workspaceScans++; return row },
    createElement() { return new Element() },
    createDocumentFragment() { return new Element() },
  }
  const MutationObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this) }
    observe() {}
    disconnect() {}
  }
  for (const [name, value] of Object.entries({document, MutationObserver})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, {configurable: true, value})
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else delete globalThis[name]
    })
  }
  const saved = []
  const workbench = {id: 'workbench', workspaceId: 'project', title: 'Original',
    createdAt: new Date().toISOString(), members: [{sessionId: 'session', title: 'Member'}]}
  const sidebar = mountProjectWorkbenchSidebar({
    loadGroups: async () => [workbench],
    openGroup() {},
    openSession() {},
    sessionPresentation: id => changes.get(id),
    renameGroup: async (id, title) => { saved.push({id, title}); return {...workbench, title} },
  })
  t.after(sidebar.dispose)
  assert.equal(sidebar.isMounted(), true)
  tree.isConnected = false
  assert.equal(sidebar.isMounted(), false)
  tree.isConnected = true
  t.mock.timers.tick(120)
  await new Promise(setImmediate)
  const before = workspaceScans
  observers[1].callback()
  assert.equal(workspaceScans, before)

  const title = section.find(node => node.getAttribute('aria-label') === '打开工作台 Original')
  changes.set('session', {updatedAt: Date.now()})
  sidebar.refreshSessionPresentation()
  await new Promise(setImmediate)
  const recentTitle = section.find(node => node.getAttribute('aria-label') === '打开工作台 Original')
  assert.ok(title && recentTitle)
  changes.set('session', {updatedAt: Date.now() + 100})
  sidebar.refreshSessionPresentation()
  await new Promise(setImmediate)
  assert.equal(section.find(node => node.getAttribute('aria-label') === '打开工作台 Original'), recentTitle)

  sidebar.rename(workbench.id)
  const input = section.querySelector('input[data-dsh-workbench-rename]')
  assert.ok(input)
  assert.equal(document.activeElement, input)
  input.listeners.get('compositionstart')()
  input.value = '中文输入'
  const form = section.find(node => node.children.includes(input))
  form.listeners.get('keydown')({key: 'Escape', isComposing: true, stopPropagation() {}})
  form.listeners.get('submit')({preventDefault() {}})
  assert.deepEqual(saved, [])
  changes.set('session', {updatedAt: Date.now() + 250, running: true})
  sidebar.refreshSessionPresentation()
  await new Promise(setImmediate)
  assert.equal(section.querySelector('input[data-dsh-workbench-rename]'), input)
  assert.equal(document.activeElement, input)
  input.listeners.get('compositionend')()
  form.listeners.get('submit')({preventDefault() {}})
  await new Promise(setImmediate)
  assert.deepEqual(saved, [{id: 'workbench', title: '中文输入'}])
  assert.equal(section.querySelector('input[data-dsh-workbench-rename]'), undefined)
})

test('native workspace navigation leaves Better Sidebar tasks and unrelated nested trees alone', async () => {
  const {bindWorkbenchSidebarNavigation} = await import('../lib/project-workbench-sidebar-navigation.js')
  let navigate, focused
  const tree = {
    addEventListener(_, handler) { navigate = handler },
    removeEventListener() { navigate = undefined },
    querySelectorAll() { return rows },
  }
  const taskTree = {}
  function row(owner, group = false) {
    return {
      closest(selector) {return selector === '[role="tree"]' ? owner : null},
      matches(selector) {
        if (selector.startsWith(':disabled')) return false
        return selector.includes('session:') || group && selector.includes('workbench-nav')
      },
      getClientRects() {return [{}]},
      focus() {focused = this},
    }
  }
  const first = row(tree), task = row(taskTree), group = row(tree, true), last = row(tree)
  const rows = [first, task, group, last]
  const unbind = bindWorkbenchSidebarNavigation(tree)
  function down(target) {
    let handled = false
    navigate({target, key: 'ArrowDown', preventDefault() {handled = true}, stopPropagation() {}})
    return handled
  }
  assert.equal(down(task), false)
  assert.equal(down(first), true)
  assert.equal(focused, group)
  assert.equal(down(group), true)
  assert.equal(focused, last)
  rows.splice(2, 1)
  assert.equal(down(first), false)
  unbind()
  assert.equal(navigate, undefined)
})
