import assert from 'node:assert/strict'
import { loadClient } from './client-smoke.mjs'
import { LAYOUT_PRESET_LIST } from '../lib/layout.js'

// Minimal renderer for the actual slot functions. The desktop integration
// exercises the same build with DSH's own React and slot renderer.
const hooks = new Map()
let activeHooks, cursor, effects, visited, dirty
const React = {
  createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
  useState(initial) {
    const component = activeHooks
    const index = cursor++
    if (!Object.hasOwn(component, index)) component[index] = typeof initial === 'function' ? initial() : initial
    return [component[index], (value) => {
      const next = typeof value === 'function' ? value(component[index]) : value
      if (!Object.is(component[index], next)) { component[index] = next; dirty = true }
    }]
  },
  useRef(current) { return React.useState(() => ({ current }))[0] },
  useEffect(effect, dependencies) {
    const component = activeHooks
    const index = cursor++
    const previous = component[index]
    if (previous && dependencies.length === previous.dependencies.length && dependencies.every((value, i) => Object.is(value, previous.dependencies[i]))) return
    effects.push(() => {
      previous?.cleanup?.()
      component[index] = { dependencies, cleanup: effect() }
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
    const children = node.children.length === 1 ? node.children[0] : node.children
    return evaluate(node.type({...node.props, ...(node.children.length && {children})}), key)
  }
  return { ...node, children: node.children.map((child, i) => evaluate(child, path + '.' + (child?.props?.key ?? i))) }
}

function render() {
  do {
    dirty = false
    effects = []
    visited = new Set()
    workbench = panels.has(selectedPanel)
      ? evaluate(React.createElement(panels.get(selectedPanel), { useSessions: (select) => select(sessions) }), 'main')
      : null
    for (const [key, component] of hooks) {
      if (visited.has(key)) continue
      for (const hook of component) hook?.cleanup?.()
      hooks.delete(key)
    }
    effects.forEach((effect) => effect())
  } while (dirty)
}

function find(node, predicate) {
  if (!node || typeof node !== 'object' || node.props?.hidden) return undefined
  if (Array.isArray(node)) return node.map((item) => find(item, predicate)).find(Boolean)
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const match = find(child, predicate)
    if (match) return match
  }
}
const byName = (label) => find(workbench, (node) => node.props['aria-label'] === label)
const byText = (text, type) => find(workbench, (node) => node.type === type && node.children.includes(text))
const userInput = (node, value) => node.props.onChange({ currentTarget: { value } })
async function settle() {
  for (let tick = 0; tick < 4; tick++) {
    render()
    await new Promise(setImmediate)
  }
  render()
}
const sessions = { ids: ['other', 'hub'], byId: { other: { title: 'Another session' }, hub: { displayTitle: 'Current session', retainedBy: { mainView: 1 } } } }
const projectRuns = new Map()
const registeredProjects = [{ path: '/registered-project', name: '示例项目' }]
const createdPaths = []
let pickedDirectory
let finishPickedRegistration
const pickedRegistration = new Promise(resolve => { finishPickedRegistration = resolve })
const workspaces = {
  async create({ path }) {
    createdPaths.push(path)
    const canonicalPath = {
      '/picked-project-link': '/picked-project',
      '/typed-project-link': '/typed-project',
    }[path]
    if (!canonicalPath) throw new Error('项目目录不存在。')
    if (path === '/picked-project-link') await pickedRegistration
    const title = canonicalPath.slice(1)
    registeredProjects.push({ path: canonicalPath, name: title })
    return { id: title, path: canonicalPath, title, sessionIds: [] }
  },
}
const requests = []
const timers = new Map()
let timerId = 0
const storedSettings = new Map()
let workbench
let selectedPanel = null
let missingStorage = false
const layoutService = { selectPanel(id) { selectedPanel = id } }
const { panels, panelId } = await loadClient(React, {
  AbortController, AbortSignal, Error, setTimeout, clearTimeout,
  localStorage: { getItem: key => storedSettings.get(key), setItem: (key, value) => { storedSettings.set(key, value) } },
  setInterval(callback) { timers.set(++timerId, callback); return timerId },
  clearInterval(id) { timers.delete(id) },
  async fetch(route, init) {
    const action = route.split('/').at(-1)
    const method = route.startsWith('/qask/api/') && !action.startsWith('native.') ? 'comparison.' + action : action
    const payload = JSON.parse(init.body)
    requests.push({ method, payload })
    let value
    switch (method) {
      case 'comparison.standalone.prepare':
        if (missingStorage) return {status: 503, text: async () => JSON.stringify({
          ok: false, error: {code: 'state-recovery-required', message: '请先恢复工作台存储。'},
        })}
        value = { source: { sessionId: '', cwd: payload.cwd ?? '', active: false }, workspaceRequired: !payload.cwd, models: [],
          capabilities: { plan: true, trial: false },
          settings: { automatic: 'explicit', defaultPresetId: '', presets: [], stopOthersOnSelect: false } }
        break
      case 'comparison.state.backups':
        value = {revision: 'lost-domain', ...(missingStorage && {recovery: 'missing'}), backups: [
          {id: 'state-old.json', digest: 'old', size: 100, runs: 1, createdAt: '2026-12-01T00:00:00.000Z'},
          {id: 'state-complete.json', digest: 'complete', size: 200, runs: 2, createdAt: '2026-12-02T00:00:00.000Z',
            includesHostRecords: true},
        ]}
        break
      case 'comparison.state.restore':
        value = {restored: true, restartRequired: true, runs: 2}
        break
      case 'comparison.list': value = { runs: [] }; break
      case 'comparison.workbenches': value = []; break
      case 'comparison.workbench.recovered':
        value = [{id: 'recovered', sourceCwd: '/registered-project', members: [{sessionId:'hub', createdAt:0}]}]
        break
      case 'comparison.settings.get':
        value = {automatic: 'explicit', defaultPresetId: '', presets: [], stopOthersOnSelect: false}
        break
      case 'comparison.projects': value = registeredProjects; break
      case 'comparison.standalone.open': {
        const preset = LAYOUT_PRESET_LIST.find(({ id }) => id === payload.layout)
        assert.ok(preset)
        const id = `project-run:${payload.cwd}:${payload.layout}`
        value = { id, layout: payload.layout, entry: 'standalone', sourceCwd: payload.cwd,
          phase: 'ready', mode: 'plan', question: '', attachments: [],
          routes: Array.from({ length: preset.count }, (_, index) => ({ title: `窗口 ${index + 1}`, instruction: '',
            id: String(index), sessionId: `${id}:${index}`,
            cwd: payload.cwd, phase: 'idle', attempt: 1, dispatches: [] })),
        }
        projectRuns.set(id, value)
        break
      }
      case 'comparison.get': value = projectRuns.get(payload.runId); break
      case 'comparison.git.status': value = {}; break
      default: throw new Error('unexpected route ' + method)
    }
    return { status: 200, text: async () => JSON.stringify({ ok: true, value }) }
  },
}, layoutService, { workspaces, get: name => name === 'workspaces' ? workspaces : name === 'uiWorkspace' ? {pickDirectory: async () => pickedDirectory} : undefined })

render()
assert.equal(workbench, null)
assert.equal(requests.length, 0)
layoutService.selectPanel(panelId)
await settle()
assert.equal(byName('配置窗口'), undefined)
assert.equal(byName('窗口 1'), undefined)
assert.equal(byName('窗口 2'), undefined)
assert.ok(byText('请在顶部选择项目', 'span'))
assert.equal(workbench.props['data-maximized'], undefined)
byName('项目').props.onClick()
await settle()
assert.equal(byName('工作目录').props.value, '')
assert.equal(byText('开始对话', 'button'), undefined)
userInput(byName('工作目录'), '/missing-directory')
render()
byText('打开项目', 'button').props.onClick()
await settle()
assert.ok(byText('项目目录不存在。', 'div'))
assert.ok(byName('选择项目'))
assert.equal(byName('工作目录').props.value, '/missing-directory')
assert.deepEqual(createdPaths, ['/missing-directory'])
assert.equal(requests.some(({ method }) => method === 'comparison.standalone.open'), false)
assert.equal(requests.some(({ payload }) => payload.cwd === '/missing-directory'), false)
byText('选择目录', 'button').props.onClick()
await settle()
assert.deepEqual(createdPaths, ['/missing-directory'], 'cancelled picker leaves the existing project chooser open')
assert.ok(byName('选择项目'))
pickedDirectory = '/missing-picked-directory'
byText('选择目录', 'button').props.onClick()
await settle()
assert.ok(byText('项目目录不存在。', 'div'))
assert.equal(byName('工作目录').props.value, pickedDirectory)
byText('打开项目', 'button').props.onClick()
await settle()
const attemptsBeforeOpen = ['/missing-directory', '/missing-picked-directory', '/missing-picked-directory']
assert.deepEqual(createdPaths, attemptsBeforeOpen)
pickedDirectory = '/picked-project-link'
byText('选择目录', 'button').props.onClick()
await settle()
assert.deepEqual(createdPaths, [...attemptsBeforeOpen, '/picked-project-link'])
assert.equal(requests.some(({ method }) => method === 'comparison.standalone.open'), false)
assert.equal(requests.some(({ payload }) => payload.cwd === '/picked-project-link'), false)
finishPickedRegistration()
await settle()
assert.deepEqual(requests.filter(({ method }) => method === 'comparison.standalone.prepare').at(-1).payload,
  { cwd: '/picked-project', layoutManaged: true, nativeWorkbench: true })
assert.equal(byName('项目').props.title, '/picked-project')
assert.equal(byName('双格布局').props['aria-pressed'], true)
assert.ok(byName('窗口 1 的工作树'))
assert.ok(byName('窗口 2 的工作树'))
assert.ok(byName('广播消息'))
assert.equal(byName('选择项目'), undefined)
assert.equal(byName('单格布局'), undefined)
// Layout buttons only rearrange a live workbench; a fresh standalone stays at its
// persisted two-window layout until it actually starts.
assert.equal(byName('双格布局').props['aria-pressed'], true)
assert.equal(byName('窗口 3'), undefined)
byName('项目').props.onClick()
await settle()
find(byName('选择项目'), (node) => node.type === 'button' && node.props.title === '/registered-project').props.onClick()
await settle()
assert.equal(byName('项目').props.title, '/registered-project')
assert.equal(byName('选择项目'), undefined)
assert.deepEqual(createdPaths, [...attemptsBeforeOpen, '/picked-project-link'], 'existing project skips native creation')
byName('项目').props.onClick()
await settle()
userInput(byName('其他项目目录'), '/typed-project-link')
render()
byText('打开项目', 'button').props.onClick()
await settle()
assert.deepEqual(createdPaths, [...attemptsBeforeOpen, '/picked-project-link', '/typed-project-link'])
assert.equal(byName('项目').props.title, '/typed-project')
assert.equal(byName('选择项目'), undefined)
assert.equal(requests.some(({ payload }) => payload.cwd === '/typed-project-link'), false)
assert.deepEqual(requests.filter(({ method }) => method === 'comparison.standalone.open').map(({ payload }) => [payload.cwd, payload.layout]),
  [['/picked-project', 'dual'], ['/registered-project', 'dual'], ['/typed-project', 'dual']])
byName('历史记录').props.onClick()
await settle()
assert.ok(byName('从原生会话恢复'))
byText('查看数据备份', 'button').props.onClick()
await settle()
assert.ok(byName('数据备份'))
layoutService.selectPanel(null)
render()
assert.equal(timers.size, 0)
missingStorage = true
const startRecovery = requests.length
layoutService.selectPanel(panelId)
await settle()
assert.ok(byText('恢复工作台存储', 'h1'))
assert.equal(byName('广播消息'), undefined)
assert.equal(byName('窗口 1'), undefined)
assert.equal(byText('恢复所选备份', 'button').props.disabled, false)
byText('恢复所选备份', 'button').props.onClick()
await settle()
byText('确认恢复', 'button').props.onClick()
await settle()
assert.ok(byText('已恢复工作台存储。请重启宿主以继续。', 'p'))
assert.deepEqual(requests.slice(startRecovery).find(({method}) => method === 'comparison.state.restore').payload,
  {backupId: 'state-complete.json', expectedRevision: 'lost-domain', digest: 'complete'})
assert.equal(requests.slice(startRecovery).some(({method}) => method === 'comparison.standalone.open'), false)
layoutService.selectPanel(null)
render()
console.log('client navigation, native project registration and initial workbench layout OK')
