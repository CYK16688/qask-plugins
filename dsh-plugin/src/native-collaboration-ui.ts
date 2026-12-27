import { reviewModelPicker, sendReadOnlyReview } from '../../workbench-ui/src/readonly-review.js'
import type { ReactHost } from '../../workbench-ui/src/comparison-client-helpers.js'
import { type WorkbenchGroup, type WorkbenchMember, type ComparisonRun } from '../../workbench-core/src/comparison-types.js'
import { waitingLabels, type SessionActivity } from './project-workbench-sidebar.js'
import { WORKBENCHES_CHANGED_EVENT } from '../../workbench-ui/src/workbench-groups.js'
import { createNativeSidebarLink } from './native-sidebar-link.js'
import { canViewPaneChanges, confirmReview, readReview, reviewMaterial, timelineProgress,
  type ReviewSource, type ReviewSnapshot } from './native-collaboration.js'

type Current = {sessionId: string; runId: string}
interface Collaboration {
  request(method: string, payload: object, signal?: AbortSignal): Promise<any>
  status(): {subscribe(listener: () => void): () => void} | undefined
  sessionPresentation(sessionId: string): SessionActivity & {title?: string}
  current(): Current | undefined
  openGroup(group: WorkbenchGroup): void
  openSession(sessionId: string): boolean
  openReview(run: ComparisonRun): void
  sidebar: ReturnType<typeof createNativeSidebarLink>
  useLanguage(): void
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e)
const noop = () => {}
const reviewFileKey = (file: {path: string; digest?: string}) => file.path + '\0' + (file.digest ?? '')
export function installNativeCollaboration(ctx: any, React: ReactHost, primitives: any, api: Collaboration) {
  const h = React.createElement
  const {Button, Modal, MenuItemButton, StateDot} = primitives
  const button = (label: string, action: () => void, disabled = false, primary = false) =>
    h(Button, {type: 'button', size: 'sm', variant: primary ? 'primary' : 'outline', disabled, onClick: action}, label)
  const errorLine = (text?: string) => text && h('div', {role: 'alert', className: 'qask-collab-error'}, text)
  const notify = (text: string) => ctx.get?.('contextMenus')?.notify?.(text)
  const nativeSidebar = createNativeSidebarLink(ctx, api.openSession)
  ctx.effect?.(() => nativeSidebar.cancel, 'qask: native progress sidebar')
  const hasTimeline = () => Boolean(ctx.get?.('sidebarRightTabs')?.get?.('timeline') &&
    typeof ctx.get?.('sidebarRight')?.openTabIn === 'function')
  const hasChanges = () => typeof ctx.get?.('forgeChanges')?.open === 'function'
  const isCurrent = ({sessionId, runId}: Current) => {
    const active = api.current()
    return active?.sessionId === sessionId && active.runId === runId
  }
  let forge: any
  ctx.inject?.(['remote', 'remote.forgePanel'], (scope: any) => {
    scope.effect(() => {
      forge = scope.get('remote').forgePanel
      return () => { forge = undefined }
    }, 'qask: native change reader')
  })
  let show: ((source: ReviewSource) => void) | undefined
  const open = (source: ReviewSource) => {
    if (show) show(source)
    else notify('协作面板尚未就绪，请重试。')
  }
  function reveal(sessionId: string, kind: 'changes' | 'timeline', close: () => void) {
    const links = api.current() ? api.sidebar : nativeSidebar
    if (links.afterSelection(sessionId, () => {
      if (kind === 'changes') ctx.get('forgeChanges').open({sessionId, source: {kind: 'local'}})
      else ctx.get('sidebarRight').openTabIn(sessionId, 'timeline')
    }, true)) close()
  }

  function paneActions(run: ComparisonRun, sessionId: string) {
    if (!hasChanges() || !canViewPaneChanges(run, sessionId)) return
    return {changes: () => {
      if (isCurrent({runId: run.id, sessionId})) reveal(sessionId, 'changes', noop)
      else notify('所选窗口已变化，请重新核对。')
    }}
  }

  function useRead<T>(read: (signal: AbortSignal) => Promise<T>, deps: unknown[], watchGroups = false) {
    const [data, set] = React.useState<{value?: T; error?: string}>({})
    const [revision, refresh] = React.useState(0)
    const retry = () => refresh(n => n + 1)
    React.useEffect(() => {
      const controller = new AbortController()
      const signal = controller.signal
      set({})
      void read(signal).then(value => { if (!signal.aborted) set({value}) },
        e => { if (!signal.aborted) set({error: message(e)}) })
      if (watchGroups) globalThis.addEventListener?.(WORKBENCHES_CHANGED_EVENT, retry)
      return () => {
        controller.abort()
        if (watchGroups) globalThis.removeEventListener?.(WORKBENCHES_CHANGED_EVENT, retry)
      }
    }, [...deps, revision])
    return {...data, retry}
  }

  function groupsFor(sessionId: string, signal?: AbortSignal): Promise<(WorkbenchGroup & {removed: string[]})[]> {
    return api.request('native.collaboration.groups', {sessionId}, signal)
  }

  function Member({member, close, removed}: {member: WorkbenchMember; close: () => void; removed: boolean}) {
    const id = member.sessionId
    const disabled = member.archived || member.unavailable
    const timeline = !disabled && hasTimeline() ? ctx.sessions.binding?.(id)?.session?.projections?.faceOf?.('timeline') : undefined
    const [, tick] = React.useState(0)
    React.useEffect(() => timeline?.subscribe?.(() => tick(n => n + 1)), [timeline])
    const progress = timelineProgress(timeline?.getSnapshot?.())
    const status = api.sessionPresentation(id)
    const pending = status.pendingInteraction
    const running = status.running || status.runningSubagentIds?.length
    const dot = disabled ? undefined : pending ? 'warning' : running ? 'ongoing' :
      status?.completionUnread ? (status.completionFailed ? 'error' : 'done') : undefined
    const label = member.archived ? '已归档' : disabled ? '不可用' : pending ? waitingLabels[pending] : running ? '运行中' :
      status?.completionUnread ? (status.completionFailed ? '执行失败' : '未读') : removed ? '工作树已清理' : '当前空闲'
    const title = member.generatedTitle ? member.title : status.title || member.title
    return h('div', {className: 'qask-member'},
      h('button', {className: 'qask-member-name', type: 'button', title, disabled,
        onClick: () => { if (api.openSession(id)) close() }},
        dot && StateDot && h(StateDot, {state: dot}), h('span', null, title)),
      h('span', {className: 'qask-member-state'}, label),
      !disabled && hasTimeline() && h('button', {type: 'button', className: 'qask-member-link', title: '打开时间线',
        'aria-label': title + ' · ' + '打开时间线', onClick: () => reveal(id, 'timeline', close)}, progress || '时间线'))
  }

  function Progress({sessionId, close}: {sessionId: string; close: () => void}) {
    api.useLanguage()
    const groups = useRead(signal => groupsFor(sessionId, signal), [sessionId], true)
    const watch = Boolean(groups.value?.length)
    const [, tick] = React.useState(0)
    React.useEffect(() => {
      if (!watch) return
      const update = () => tick(n => n + 1)
      const stop = api.status()?.subscribe?.(update)
      const stopList = ctx.sessions.list?.subscribe?.(update)
      return () => { stop?.(); stopList?.() }
    }, [watch])
    if (!groups.value?.length) return null
    return h('div', {className: 'qask-collab'}, ...groups.value.map(group =>
      h('div', {key: group.id, className: 'qask-members'},
        h('button', {type: 'button', className: 'qask-member-link',
          onClick: () => { close(); api.openGroup(group) }}, group.title + ' ↗'),
        ...group.members.map(member => h(Member, {key: member.sessionId, member, close, removed: group.removed.includes(member.sessionId)})))))
  }

  function modal(title: string, close: () => void, body: any, action?: any, busy = false) {
    return h(Modal, {open: true, title, closeLabel: '关闭', className: 'qask-collab-modal',
      onClose: busy ? noop : close, footer: action && h('div', {className: 'qask-collab-actions'},
        button('取消', close, busy), action)}, h('div', {className: 'qask-collab'}, body))
  }
  function useSubmit(close: () => void) {
    const lock = React.useRef(false)
    const alive = React.useRef(true)
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState('')
    React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
    const submit = (run: () => Promise<() => void>) => {
      if (lock.current) return
      setBusy(true)
      lock.current = true
      setError('')
      void run().then(finish => {
        if (alive.current) { close(); finish() }
      }).catch(e => {
        if (alive.current) { setError(message(e)); setBusy(false); lock.current = false }
      })
    }
    return {busy, error, submit, alive}
  }
  function Review({source, close}: {source: ReviewSource; close: () => void}) {
    const active = api.current()
    const [origin] = React.useState(active?.sessionId === source.sessionId ? active.runId : undefined)
    const [link, setLink] = React.useState(source.url ?? '')
    const [url, load] = React.useState(source.url)
    const [scope, setScope] = React.useState<ReviewSource['scope']>('uncommitted')
    const [choice, choose] = React.useState<Set<string> | undefined>(undefined)
    function loadUrl(next?: string): void {
      choose(undefined)
      load(next)
    }
    const {busy, submit, error, alive} = useSubmit(close)
    const [modelKeys, setModelKeys] = React.useState<string[]>([])
    const request = React.useRef<{id: string; material: string; keys: string[]} | undefined>(undefined)
    const read = useRead(async signal => {
      if (source.kind === 'review' && !url) return
      const [context, diff]: [{cwd: string; origin?: string}, ReviewSnapshot] = await Promise.all([
        api.request('native.review.context', {sessionId: source.sessionId, runId: origin}, signal),
        readReview(forge, {...source, url, scope}, signal),
      ])
      const prepare = await api.request('comparison.standalone.prepare', {cwd: context.cwd, nativeWorkbench: true, layoutManaged: true}, signal)
      return {context, diff, prepare}
    }, [source, url, scope])
    const title = '代码评审'
    if (source.kind === 'review' && !url) return modal(title, close, h('label', {className: 'qask-fields'}, 'PR 链接',
      h('input', {type: 'url', value: link, onChange: (e: any) => setLink(e.target.value)})),
      button('读取改动', () => loadUrl(link.trim()), !link.trim(), true))
    const scopePicker = source.kind === 'local' && h('label', {className: 'qask-fields'}, '评审范围',
      h('select', {value: scope, disabled: busy, onChange: (e: any) => { choose(undefined); setScope(e.target.value) }},
        h('option', {value: 'uncommitted'}, '当前会话未提交改动'),
        h('option', {value: 'staged'}, '已暂存改动'),
        h('option', {value: 'unstaged'}, '未暂存改动'),
        h('option', {value: 'branch'}, '当前分支与默认基线')))
    if (!read.value) return modal(title, close, read.error ? h('div', null, scopePicker, errorLine(read.error),
      button('重试', read.retry), source.kind === 'review' && button('更换链接', () => loadUrl(undefined))) : '读取中…')
    const {context, diff, prepare} = read.value
    const pair = reviewModelPicker(h, prepare, modelKeys, setModelKeys, busy)
    const files = diff.files.map((file, index) => ({file, index})).filter(({file}) =>
      !file.binary && !file.oversized && file.hunks.length > 0)
    const skipped = diff.files.length - files.length + (diff.omitted ?? 0)
    const selectedKeys = choice ?? new Set(files.filter(({file}) => !file.untracked).map(({file}) => reviewFileKey(file)))
    const selected = new Set(files.filter(({file}) => selectedKeys.has(reviewFileKey(file))).map(({index}) => index))
    const material = reviewMaterial({...source, url, scope}, diff, selected)
    async function confirm() {
      const signal = AbortSignal.timeout(30000)
      const current = await api.request('native.review.context', {sessionId: source.sessionId, runId: origin}, signal)
      if (!alive.current || current.cwd !== context.cwd || current.origin !== context.origin) {
        throw new Error('所选窗口已变化，请重新核对。')
      }
      if (!await confirmReview(forge, {...source, url, scope}, diff, selected, material.text, signal)) {
        if (alive.current) { choose(undefined); read.retry() }
        throw new Error('文件改动已更新，请核对后再开始评审。')
      }
    }
    function start() {
      submit(async () => {
        await confirm()
        if (!alive.current) throw new Error('所选窗口已变化，请重新核对。')
        if (request.current?.material !== material.text || request.current.keys !== modelKeys) {
          request.current = {id: globalThis.crypto.randomUUID(), material: material.text, keys: modelKeys}
        }
        const created = await sendReadOnlyReview((method, payload) => api.request('comparison.' + method, payload),
          () => alive.current, request.current.id, context.cwd, pair.selected, material.text,
          context.origin ? {runId: context.origin, sessionId: source.sessionId} : undefined, confirm)
        return () => api.openReview(created)
      })
    }
    return modal(title, close, h('div', {className: 'qask-fields'},
      scopePicker || h('strong', null, material.title), h('small', null, context.cwd),
      prepare.models?.length ? pair.fields : button('重新读取模型', () => read.retry(), busy),
      h('small', null, '将同一份改动发送到两个新只读窗口。'),
      h('div', {className: 'qask-collab-actions'},
        h('span', null, '已选文件' + ' ' + material.count + ' / ' + files.length),
        button('选择已跟踪文件', () => choose(undefined), busy), button('清空选择', () => choose(new Set()), busy)),
      files.length ? h('div', {className: 'qask-files'}, ...files.map(({file, index}) =>
        h('label', {key: reviewFileKey(file)}, h('input', {type: 'checkbox', checked: selected.has(index), disabled: busy, onChange: () => {
          const key = reviewFileKey(file)
          const next = new Set(selectedKeys)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          choose(next)
        }}), h('span', null, file.path), file.untracked && h('small', null, '未跟踪')))) : h('div', null, '没有可评审的文本改动。',
          button('刷新改动', () => read.retry(), busy)),
      skipped > 0 && h('small', null, '已跳过二进制、无文本补丁或超限文件' + ' · ' + skipped),
      material.tooLong && errorLine('所选补丁超过广播上限，请减少文件后再试。'),
      material.text && h('details', null, h('summary', null, '预览完整评审材料' + ' · ' + material.text.length),
        h('pre', null, material.text)),
      errorLine(error)), button(busy ? '正在发送…' : '开始评审', start, busy || !material.text || pair.selected.length !== 2, true), busy)
  }

  function Overlay() {
    const [source, set] = React.useState<ReviewSource | undefined>(undefined)
    api.useLanguage()
    React.useEffect(() => {
      show = value => set(previous => previous ?? value)
      return () => { show = undefined }
    }, [])
    if (!source) return null
    const close = () => set(undefined)
    return h(Review, {source, close})
  }

  function reviewAction(source: ReviewSource, form: 'bar' | 'menu' | 'button', dismiss = noop) {
    if (!forge) return null
    const label = source.file ? '代码评审 · 此文件' : source.kind === 'local' ? '代码评审' : '代码评审 · PR'
    const start = () => { dismiss(); open(source) }
    if (form === 'menu') return h(MenuItemButton, {onSelect: start}, label)
    if (form === 'button') return button(label, start)
    return h(Button, {size: 'sm', variant: 'toolbar', title: label, 'aria-label': label, onClick: start,
      icon: h('svg', {viewBox: '0 0 20 20', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinejoin: 'round', 'aria-hidden': true},
        h('path', {d: 'M2 3h11v8H7l-3 3v-3H2ZM8 14h5l3 3v-3h2V7h-3M5 6h5M5 8h3'}))})
  }
  const register = (name: string, component: any, options = {}) =>
    ctx.slots.inject(name, () => ctx.slots.register({name, id: 'qask.collaboration', order: 120, ...options}, component))
  register('shell.overlay', Overlay)
  register('conversation.session.panel.section', ({sessionId, dismissOverlay}: any) =>
    sessionId ? h(Progress, {key: sessionId, sessionId, close: dismissOverlay}) : null, {label: () => '组合进度'})
  register('forge.changes.toolbar', ({target, form, close}: any) =>
    reviewAction({sessionId: target.sessionId, ...target.source}, form, close))
  register('forge.changes.file.menu', ({target, file, dismiss}: any) =>
    file.binary || !file.hunks?.length ? null : reviewAction({sessionId: target.sessionId, ...target.source, file}, 'menu', dismiss))
  register('forge.change-request.card.actions', ({sessionId, url, ref, headSha}: any) =>
    sessionId && ref ? reviewAction({sessionId, kind: 'change', url, headSha}, 'bar') : null)
  // The standalone review page deliberately supplies no ChangesTarget and keeps its
  // staged URL private. Its embedded conversation owns the Session, not the PR.
  register('conversation.input.dock', ({sessionId}: any) =>
    sessionId && ctx.layout.panelInfo?.getSnapshot?.()?.activePanelId === 'forge-review'
      ? reviewAction({sessionId, kind: 'review'}, 'button') : null)
  return {paneActions, hasReview: () => typeof forge?.localDiff === 'function'}
}
