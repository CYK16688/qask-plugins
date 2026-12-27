/** DSH slot contributions. Use the host's React so our hooks share its renderer. */
import { WORKBENCH_API_PREFIX, workbenchApiMethod } from '../../workbench-core/src/api-path.js'
import { BRAND_NAME } from '../../workbench-core/src/brand.js'
import { setPlatformName } from '../../workbench-core/src/platform.js'
import { clearBroadcastAttachments } from '../../workbench-ui/src/broadcast-attachment-cache.js'
import { cacheId, broadcastCacheId, type ReactHost, type ReviewFeedback } from '../../workbench-ui/src/comparison-client-helpers.js'
import { subscribeToForeground } from '../../workbench-ui/src/foreground.js'
import { createBroadcastComposer } from '../../workbench-ui/src/broadcast-composer.js'
import { createBroadcastSuggestions } from '../../workbench-ui/src/broadcast-suggestions.js'
import { createBroadcastVoiceInput } from './broadcast-voice.js'
import { createComparisonWorkbench, type ComparisonOpenIntent, type ComparisonWebReturnView, type WebProjectMaterial, type PaneMenuAction, type ToolsMenuAction } from '../../workbench-ui/src/comparison-client.js'
import { hasWorkbenchConversation, type ComparisonRun, type WorkbenchGroup } from '../../workbench-core/src/comparison-types.js'
import { BRAND_ICON_URL } from '../../workbench-core/src/brand.js'
import { createSessionModelPicker } from './session-model-picker.js'
import { createNativeConversation, NATIVE_SLOT_CHILDREN, type NativeConversationKit } from './native-conversation.js'
import { createNativeConversationDrafts } from './native-conversation-drafts.js'
import { installNativeCollaboration } from './native-collaboration-ui.js'
import { createNativeSidebarLink } from './native-sidebar-link.js'
import { createNativeWorkspaceClient, installNativeWorkbenchInput, nativeSidebarLinkOpening } from './native-workbench-client.js'
import { mountProjectWorkbenchSidebar, type PendingSessionInteraction } from './project-workbench-sidebar.js'
import { createSessionDeleteDialog } from './session-delete-dialog.js'
import { desktopCapabilities } from './desktop-capabilities.js'
import { createWebPanels } from './web-panels.js'
import { createWebChatWorkbench } from '../../workbench-ui/src/web-chat.js'
import { parseLocalizedReply, setWorkbenchLanguage, translateDiagnostic, translateMessage } from './locale.js'
import { dshWorkbenchPolicy } from './workbench-adoption.js'
import { lastViewedWorkbench, WORKBENCHES_CHANGED_EVENT, type OpenWorkbenchGroupMenu, type WorkbenchGroupMenuActions } from '../../workbench-ui/src/workbench-groups.js'
import type { RecoveredWorkbench } from './workbench-reconciliation.js'

declare const require: (id: string) => ReactHost & Parameters<typeof createSessionModelPicker>[0]
declare const __MULTIPANE_CSS__: string
const G: any = globalThis
const ACTIVE_NOTIFICATION_REFRESH_MS = 2_000
const TRACKED_NOTIFICATION_REFRESH_MS = 10_000
const IDLE_NOTIFICATION_REFRESH_MS = 60_000
const UNKNOWN_NOTIFICATION_GRACE_MS = 60_000
const workbenchMutationMethods = new Set([
  'comparison.start', 'comparison.standalone.open', 'comparison.restore',
  'comparison.forget', 'comparison.dismiss', 'comparison.dismiss.cleanup',
  'comparison.followup.reserve', 'comparison.followup', 'comparison.round.prepare', 'comparison.workbench.rename',
  'comparison.workbench.window.detach', 'comparison.workbench.window.attach',
  'comparison.workbench.resize', 'comparison.workbench.close',
  'comparison.cleanup.delete', 'comparison.cleanup.project.delete',
  'comparison.cleanup.purge', 'comparison.cleanup.project.purge',
  'comparison.worktree.set', 'comparison.worktree.branch', 'comparison.worktree.cancel', 'comparison.worktree.resume',
  'comparison.task.adoption.recovery.resolve',
  'comparison.implementation.prepare',
  'comparison.git.merge.continue',
  'comparison.git.integration.continue',
  'comparison.git.integration.cleanup',
  'comparison.git.integration.alternatives.cleanup',
  'comparison.adoption.cleanup.apply',
])
const worktreeRemovalMethods = new Set([
  'comparison.cleanup.releaseIdle',
  'comparison.dismiss.preview', 'comparison.dismiss.cleanup',
  'comparison.cleanup.project.delete.preview', 'comparison.cleanup.project.delete',
  'comparison.cleanup.delete.preview', 'comparison.cleanup.delete',
  'comparison.cleanup.project.purge', 'comparison.cleanup.purge',
  'comparison.selection.cleanup.preview', 'comparison.select',
  'comparison.adoption.cleanup.preview', 'comparison.adoption.cleanup.apply',
  'comparison.task.adoption.preview', 'comparison.task.adoption.confirm', 'comparison.task.adoption.recovery.resolve',
  'comparison.workbench.window.detach', 'comparison.workbench.resize.preview', 'comparison.workbench.resize',
  'comparison.git.integration.cleanup',
  'comparison.git.integration.alternatives.preview', 'comparison.git.integration.alternatives.cleanup',
])

export interface ApiError { code: string; message: string }
export type Reply = { ok: true; value: any } | { ok: false; error: ApiError }

export function parseReply(text: string, status: number): Reply {
  let payload: any
  try { payload = parseLocalizedReply(text) } catch {}
  if (status >= 200 && status < 300 && payload?.ok === true) return { ok: true, value: payload.value }
  if (typeof payload?.error?.message === 'string') {
    return { ok: false, error: { code: String(payload.error.code ?? 'unknown'), message: payload.error.message } }
  }
  return { ok: false, error: { code: 'bad-reply', message: translateMessage('接口返回异常（HTTP {0}）', status) } }
}

async function callHost(method: string, payload: object, signal?: any): Promise<Reply> {
  try {
    const response = await G.fetch(WORKBENCH_API_PREFIX + '/' + workbenchApiMethod(method), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: signal ?? G.AbortSignal?.timeout(35_000),
    })
    return parseReply(await response.text(), response.status)
  } catch (error) {
    return { ok: false, error: { code: 'network', message: translateDiagnostic(error instanceof Error ? error.message : String(error)) } }
  }
}

interface SessionSummary {
  title?: string
  displayTitle?: string
  updatedAt?: string | number
  blank?: boolean
  running?: boolean
  retainedBy?: { mainView?: number }
}
interface SessionList {
  byId?: Record<string, SessionSummary>
  projectionsBySession?: Record<string, { values: { subagentCatalog?: readonly { id: string }[] } }>
}
interface NativeSessionSelectionStore {
  getSnapshot(): { sessionId?: string }
  subscribe(listener: () => void): () => void
}
interface SessionStatusStore {
  readingReady?: {getSnapshot(): boolean; subscribe(listener: () => void): () => void}
  mark(sessionId: string, unread: boolean): Promise<void>
  getSnapshot(): ReadonlyMap<string, {
    running?: boolean
    completionUnread: boolean
    completionFailed: boolean
    pendingInteraction?: { kind: PendingSessionInteraction }
  }>
  subscribe(listener: () => void): () => void
}
interface WorkbenchProps extends NativeConversationKit {
  sessionId?: string
  useSessions?: (selector: (snapshot: SessionList) => SessionList) => SessionList
}
const selectSessions = (snapshot: SessionList) => snapshot

function installStyles(ctx: any): void {
  if (!G.document || typeof __MULTIPANE_CSS__ !== 'string') return
  ctx.effect(() => {
    const style = G.document.createElement('style')
    style.dataset.plugin = name
    style.textContent = __MULTIPANE_CSS__
    G.document.head.appendChild(style)
    return () => style.remove()
  }, 'qask: styles')
}

export const name = 'dsh-qask'
const PANEL_ID = 'multipane'
const WEB_PANEL_ID = 'multipane-web'
export const SLOT = 'main'
export const SIDEBAR_SLOT = 'sidebar.panellist'
const SESSION_MENU_SLOT = 'sidebar.workspaces.session.menu.item'
const WORKBENCH_MENU_TARGET = 'qask.workbench'
const PANE_MENU_TARGET = 'qask.window'
const TOOLS_MENU_TARGET = 'qask.tools'
export const inject = ['slots', 'layout', 'sessions', 'conversation', 'fileUpload', 'workspaces']

// One host renderer for all status slots in the DOM-managed project list.
function sidebarStatusDots(React: ReactHost, StateDot: unknown) {
  if (!StateDot) return
  try {
    const { createRoot } = require('react-dom/client') as any
    const { createPortal } = require('react-dom') as any
    if (typeof createRoot !== 'function' || typeof createPortal !== 'function') return
    let root: { render(nodes: unknown[]): void; unmount(): void } | undefined
    return {
      render(slots: HTMLElement[]) {
        if (!slots.length && !root) return
        root ??= createRoot(G.document.createDocumentFragment())
        root?.render(slots.map(slot => createPortal(React.createElement(StateDot, {
          state: slot.parentElement?.getAttribute('data-dsh-workbench-status'),
        }), slot)))
      },
      dispose() { root?.unmount() },
    }
  } catch { return }
}

/** Each plugin activation has its own open state and registrations. */
export function apply(ctx: any): void {
  if (typeof ctx.slots?.inject !== 'function' || typeof ctx.slots?.register !== 'function') {
    throw new Error('DSH 缺少界面注册接口，请外援界面未启动。')
  }
  setPlatformName('DSH')
  const locale = ctx.get?.('locale')
  const activeLanguage = () => locale?.getSnapshot?.()?.active
  const resetLanguage = setWorkbenchLanguage(activeLanguage)
  ctx.effect?.(() => resetLanguage, 'qask: host language')
  const React = require('react')
  const h = React.createElement
  function useWorkbenchLanguage(): void {
    const [, setLanguage] = React.useState(activeLanguage)
    React.useEffect(() => locale?.subscribe?.(() => setLanguage(activeLanguage())), [locale])
  }
  async function pickerRequest(method: string, payload: object, signal?: AbortSignal): Promise<any> {
    const reply = await callHost(method, payload, signal)
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
    return reply.value
  }
  const opensWebInSidebar = () => nativeSidebarLinkOpening(ctx)
  const nativeLinks = createNativeSidebarLink(ctx, selectSessionForSidebar)
  ctx.effect?.(() => nativeLinks.cancel, 'qask: native sidebar links')
  const { submittingSessionIds, ...nativeDraftActions } = createNativeConversationDrafts(ctx)
  const models = createSessionModelPicker(React, ctx, {
    selectModel: (sessionId, selection) => pickerRequest('comparison.layout.model.select', { sessionId, selection }),
    readTaskModel: (sessionId, signal) => pickerRequest('comparison.task.model.get', { sessionId }, signal),
    selectTaskModel: (sessionId, selection) => pickerRequest('comparison.task.model.select', { sessionId, selection }),
  })
  ctx.effect?.(() => models.dispose, 'qask: session model controls')
  const NativeConversation = createNativeConversation(React, ctx.sessions, models,
    { opensWebInSidebar, select: selectSessionForSidebar, afterSelection: nativeLinks.afterSelection },
  nativeDraftActions.preserveNativeDraft, () => {
    if (visibleWorkbenchSession) refreshWorkbenchCompletionStatus()
  })
  const primitives: any = require('@deepseek-ai/dsh-client-ui-primitives')
  const { MarkdownText, MarkdownDelegateProvider, Modal, Button, MenuItemButton } = primitives
  // Result cards render Markdown outside the host ChatView, so they need the same
  // delegate provider the native conversation uses for HTTP(S) links.
  function openExternalLink(value: string): void {
    let url: URL
    try { url = new URL(value) } catch { return }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return
    const sidebar = ctx.get?.('sidebarRight')
    const tabs = ctx.get?.('sidebarRightTabs')
    if (opensWebInSidebar() && tabs?.get?.('browser') !== undefined && typeof sidebar?.openTab === 'function') {
      try { sidebar.openTab('browser', { params: { url: url.href } }); return } catch { /* Fall through to the host browser. */ }
    }
    G.open?.(url.href, '_blank', 'noopener,noreferrer')
  }
  const ResultMarkdownText = MarkdownText
    ? (props: any) => MarkdownDelegateProvider
      ? h(MarkdownDelegateProvider, { openExternalLink }, h(MarkdownText, props))
      : h(MarkdownText, props)
    : undefined
  async function prepareNativeWorktree(sessionId: string, signal: AbortSignal): Promise<boolean> {
    const reply = await callHost('native.worktree.prepare', {sessionId}, signal)
    if (!reply.ok) throw new Error(reply.error.message)
    return reply.value?.restored === true
  }
  const catalogs = installNativeWorkbenchInput(ctx, prepareNativeWorktree, primitives.rankByName)
  const BroadcastVoiceInput = createBroadcastVoiceInput(React, ctx.slots, locale)
  const BroadcastComposer = createBroadcastComposer(React, createBroadcastSuggestions(catalogs, primitives), BroadcastVoiceInput)
  const {webBrowser, directoryPicker} = desktopCapabilities(ctx, G)
  let nativeWebWindow = false
  const openWebWindow = async () => {
    const reply = await callHost('native.web.open', {})
    if (!reply.ok) throw new Error(reply.error.message)
  }
  if (G.navigator?.platform?.startsWith('Mac')) {
    void callHost('native.web.capabilities', {}).then(reply => {
      if (reply.ok && reply.value?.window === true) nativeWebWindow = true
    })
  }
  // Keep the guest login partition shared, but never share a project draft or a retry.
  const webPanels = createWebPanels(scope =>
    createWebChatWorkbench(React, Modal, () => 'DSH 会话', webBrowser, translateDiagnostic, scope))
  const pendingAttachmentCleanup = new Set<string>()
  function onWorkbenchForgotten(runId: string) {
    webPanels.forget(runId)
    // Startup can replay many confirmed removals. Scan the bounded attachment cache once.
    pendingAttachmentCleanup.add(runId)
    if (pendingAttachmentCleanup.size === 1) void Promise.resolve().then(() => {
      const keys = [...pendingAttachmentCleanup].map(id => ({runKey: cacheId(id), batchPrefix: broadcastCacheId(id, '')}))
      pendingAttachmentCleanup.clear()
      return clearBroadcastAttachments(keys)
    })
    if (webRoute?.origin?.runId === runId) {
      webRoute = undefined
      if (ctx.layout.panelInfo.getSnapshot().activePanelId === WEB_PANEL_ID) ctx.layout.selectPanel(null)
    }
  }
  // Recovery restores the domain on restart. Do not resume background reads in this activation.
  let storageRecovery = false
  let projectWorkbenchSidebar: ReturnType<typeof mountProjectWorkbenchSidebar> | undefined
  let workbenchCompletionForeground: ReturnType<typeof subscribeToForeground> | undefined
  let readFrame: number | undefined
  const markingSessions = new Set<string>()
  const localReads = new Map<string, Map<string, SessionSummary['updatedAt']>>()
  let sessionStatus: SessionStatusStore | undefined
  let workbenchMenus = new WeakMap<object, { group: WorkbenchGroup; actions?: WorkbenchGroupMenuActions }>()
  function clearWorkbenchMenus(): void { workbenchMenus = new WeakMap() }
  ctx.effect?.(() => clearWorkbenchMenus, 'qask: workbench menu lifetime')
  // Only offer the host trigger once its menu contribution is actually registered;
  // the factory hides unhooked targets, which would silently drop the overflow menu.
  let nativeToolsMenu = false
  const sessionDelete = G.document?.body && createSessionDeleteDialog(G.document, {
    session: {
      preview: (sessionId) => pickerRequest('native.session.delete.preview', { sessionId }),
      async remove(sessionId, token) {
        const result = await pickerRequest('native.session.delete', { sessionId, token })
        G.dispatchEvent?.(new G.Event(WORKBENCHES_CHANGED_EVENT))
        return result
      },
    },
    group: {
      preview: (runId) => pickerRequest('comparison.workbench.delete.preview', { runId }),
      async remove(runId, token) {
        const result = await pickerRequest('comparison.workbench.delete', { runId, token })
        if (result.status === 'removed') {
          ComparisonWorkbench.forgetLocal(runId)
          closeDeletedWorkbench(runId)
        }
        G.dispatchEvent?.(new G.Event(WORKBENCHES_CHANGED_EVENT))
        return result
      },
    },
    async dissolve(runId) {
      const result = await pickerRequest('comparison.workbench.dissolve', { runId })
      if (result?.dissolved !== true) throw new Error('未能确认组合已解散，请重试。')
      ComparisonWorkbench.forgetLocal(runId)
      closeDeletedWorkbench(runId)
      G.dispatchEvent?.(new G.Event(WORKBENCHES_CHANGED_EVENT))
    },
  })
  if (sessionDelete) ctx.effect?.(() => () => sessionDelete.dispose(), 'qask: session deletion dialog')

  const { canOpenSession, openNativeSession, ...nativeWorkspaceActions } = createNativeWorkspaceClient(ctx)
  const publishedWorkbenches = new Set<string>()
  async function requestComparison(method: string, payload: object, signal?: AbortSignal): Promise<Reply> {
    const admittingSessionIds = worktreeRemovalMethods.has(method) ? submittingSessionIds() : []
    const reply = await callHost(method, admittingSessionIds.length ? {...payload, admittingSessionIds} : payload, signal)
    if (reply.ok && workbenchMutationMethods.has(method)) G.dispatchEvent?.(new G.Event(WORKBENCHES_CHANGED_EVENT))
    // Empty workbenches are omitted until their first conversation is ready.
    if (reply.ok && method === 'comparison.get' && Array.isArray(reply.value?.routes) &&
        !publishedWorkbenches.has(reply.value.id) && hasWorkbenchConversation(reply.value)) {
      publishedWorkbenches.add(reply.value.id)
      projectWorkbenchSidebar?.refresh()
    }
    return reply
  }
  function HostDiagnostics() {
    const [host, setHost] = React.useState<{deletion: boolean; version?: string; plugin?: string; workbench?: boolean} | null | undefined>(undefined)
    React.useEffect(() => {
      const controller = new G.AbortController()
      void callHost('native.session.capabilities', {}, controller.signal).then(reply => {
        if (!controller.signal.aborted) setHost(reply.ok && typeof reply.value?.deletion === 'boolean' ? reply.value : null)
      })
      return () => controller.abort()
    }, [])
    let picker = false
    try {
      const blocks = ctx.conversation?.blocks
      picker = Boolean(ctx.slots.entriesOfSlot('conversation.input.model')[0]?.component &&
        typeof blocks?.storeFor === 'function' && typeof blocks?.set === 'function' && typeof ctx.sessions?.binding === 'function')
    } catch { /* Optional host services can be inactive. */ }
    const status = (label: string, ready: boolean | null | undefined, missing: string) =>
      h('li', null, h('span', null, label),
        h('span', null, ready === undefined ? '检查中…' : ready === null ? '检查失败' : ready ? '已就绪' : missing))
    return h('div', null,
      host && h('div', {'data-qask-version': host.plugin, 'data-dsh-version': host.version},
        'Qask ', host.plugin, ' · DSH ', host.version || '版本未知'),
      h('ul', {'data-qask-host-check': host === undefined ? 'loading' : 'done'},
        status('原生工作台', host ? host.workbench === true && typeof ctx.sessions?.retain === 'function' : host, '缺少会话创建或加载接口'),
        status('模型选择', picker, '缺少模型菜单或输入控制接口'),
        status('侧栏组合', projectWorkbenchSidebar?.isMounted() ?? false, '侧栏尚未挂载'),
        status('代码评审', collaboration.hasReview(), '改动读取服务未连接'),
        status('会话删除', host ? host.deletion : host, '缺少安全删除所需的存储或索引接口'),
        status('打开目录', nativeWorkspaceActions.canOpenWorkspaceDirectory(), '目录服务未连接')))
  }
  const ComparisonWorkbench = createComparisonWorkbench(React, { HostDiagnostics, request: requestComparison, NativeConversation, BroadcastComposer,
    localizeLabel: translateMessage, showGroupTitleInHeader: false,
    paneActions: (run, sessionId) => collaboration.paneActions(run, sessionId),
    worktreeReviewOnly: true, broadcastAnalysisOnly: true,
    policy: dshWorkbenchPolicy, explicitWorkbenchActions: true, reviewBeforeAdoption: true,
    openSessionMenu, canOpenGroupMenu, openGroupMenu, openPaneMenu, dissolveGroup: sessionDelete ? openDissolveGroup : undefined,
    onWorkbenchArchived: notifyWorkbenchArchived, onWorkbenchForgotten, hasWebDraft: webPanels.hasDraft,
    MarkdownText: ResultMarkdownText, Modal, Button, fileUpload: ctx.fileUpload, ...nativeDraftActions, directoryPicker, ...nativeWorkspaceActions })
  ctx.effect?.(() => {
    if (!G.AbortController || !G.fetch) return
    const controller = new G.AbortController()
    void callHost('comparison.workbench.retired', {}, controller.signal).then(reply => {
      if (controller.signal.aborted || !reply.ok || !Array.isArray(reply.value)) return
      for (const id of reply.value) if (typeof id === 'string' && id) ComparisonWorkbench.forgetLocal(id)
    })
    return () => controller.abort()
  }, 'qask: reconcile removed workbenches after restart')
  let workbenchIntent: ComparisonOpenIntent | undefined
  let intentId = 0
  type WebRoute = {origin: ComparisonOpenIntent; material?: WebProjectMaterial} | {origin?: undefined; previousPanel: string | null}
  let webRoute: WebRoute | undefined
  const webListeners = new Set<(route: WebRoute) => void>()
  let explicitWorkbenchSelection = false
  let releaseNativeMain: (() => void) | undefined
  let nativeMainOrigin: string | undefined
  let stopNavigationWatch: (() => void) | undefined
  let internalNativeNavigation = false
  let visibleWorkbenchSession: string | undefined
  const visibleRuns = new Map<number, string>()
  let updateVisibility = () => {}
  const workbenchListeners = new Set<(intent: ComparisonOpenIntent | undefined) => void>()
  const handledNotifications = new Set<string>()
  const knownComparisonSources = new Set<string>()
  installStyles(ctx)

  function activeSession(fallback?: string, trustPersisted = false): string | undefined {
    try {
      const selection: NativeSessionSelectionStore | undefined = ctx.get?.('uiWorkspace')?.selection
      const sessions = ctx.sessions
      const byId: SessionList['byId'] = sessions?.list?.getSnapshot()?.byId
      if (typeof selection?.getSnapshot === 'function') {
        // DSH retains the new view before publishing selection and releasing the old one.
        const {sessionId} = selection.getSnapshot() ?? {}
        if (!sessionId) return
        const retention = sessions?.retainInfo?.(sessionId)?.getSnapshot()?.retainedBy ?? byId?.[sessionId]?.retainedBy
        if ((retention?.mainView ?? 0) > 0) return sessionId
        // The persisted selection can be published before the view retains it at
        // startup. Only the origin capture may trust it, and only while the
        // conversation truly owns the main panel; visibility keeps requiring a
        // mounted view so polling never targets an unretained session.
        return trustPersisted && !releaseNativeMain && ctx.layout?.panelInfo?.getSnapshot?.()?.activePanelId === null
          ? sessionId : undefined
      }
      const retained = Object.entries(byId ?? {}).filter(([, row]) => (row?.retainedBy?.mainView ?? 0) > 0)
      return retained.length === 1 ? retained[0][0] : fallback
    } catch {
      // A private host field or a mid-teardown service must not break open/close.
      return fallback
    }
  }

  function setWorkbenchIntent(intent?: ComparisonOpenIntent): void {
    if (workbenchIntent === intent) return
    nativeLinks.cancel()
    workbenchIntent = intent
    visibleWorkbenchSession = undefined
    for (const listener of workbenchListeners) listener(intent)
    updateVisibility()
    projectWorkbenchSidebar?.refreshSessionPresentation()
  }

  // The stock sidebar is available only beside the `conversation` main cell.
  // Keep one root-scoped Workbench there so selecting a child never remounts its panes.
  function isWorkbenchVisible(panel = ctx.layout.panelInfo?.getSnapshot()?.activePanelId): boolean {
    return panel === PANEL_ID || (panel === null && Boolean(releaseNativeMain))
  }

  function releaseNativeWorkbench(): string | undefined {
    stopNavigationWatch?.()
    stopNavigationWatch = undefined
    const release = releaseNativeMain
    releaseNativeMain = undefined
    const origin = nativeMainOrigin
    nativeMainOrigin = undefined
    nativeLinks.cancel()
    release?.()
    return origin
  }

  function watchNativeNavigation(): void {
    stopNavigationWatch?.()
    const signal: AbortSignal = ctx.layout.beginNavigation()
    const onNavigation = () => {
      if (internalNativeNavigation) return
      // Native navigation can move to the same Session without changing panelInfo.
      const release = releaseNativeMain
      queueMicrotask(() => {
        if (releaseNativeMain !== release || stopNavigationWatch !== stop) return
        releaseNativeWorkbench()
        setWorkbenchIntent()
      })
    }
    const stop = () => signal.removeEventListener('abort', onNavigation)
    stopNavigationWatch = stop
    signal.addEventListener('abort', onNavigation, { once: true })
  }

  function selectSessionForSidebar(sessionId: string): boolean {
    if (!releaseNativeMain || !isWorkbenchVisible()) return false
    if (ctx.get?.('sidebarRight')?.mounted?.getSnapshot() === sessionId) return true
    internalNativeNavigation = true
    try {
      const opened = openNativeSession(sessionId)
      watchNativeNavigation()
      return opened
    }
    finally {
      internalNativeNavigation = false
    }
  }

  function mountNativeWorkbench(): boolean {
    if (releaseNativeMain) return true
    const sidebar = ctx.get?.('sidebarRight')
    if (typeof ctx.layout?.beginNavigation !== 'function' || !ctx.layout.panelInfo?.getSnapshot ||
        !sidebar?.mounted || !canOpenSession() ||
        typeof ctx.slots?.entriesOfSlot !== 'function') return false
    const priority = -100
    const origin = activeSession(undefined, true)
    let release: (() => void) | undefined
    try {
      release = ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, key: 'conversation', priority,
        children: { 'multipane.native-session-anchor': { kind: 'single', scope: 'session' } },
      }, Workbench))
      const entry = ctx.slots.entriesOfSlot(SLOT).find((candidate: any) => candidate.options?.key === 'conversation')
      if (typeof release !== 'function' || entry?.options?.priority !== priority) { release?.(); return false }
    } catch { release?.(); return false }
    releaseNativeMain = release
    nativeMainOrigin = origin
    return true
  }

  function setVisibleComparisonSession(key: number, sessionId?: string): void {
    if (workbenchIntent?.key !== key) return
    visibleWorkbenchSession = sessionId
    updateVisibility()
    refreshWorkbenchCompletionStatus()
  }

  function foregroundGroup() {
    if (!visibleWorkbenchSession || !workbenchIntent || !isWorkbenchVisible() ||
        !workbenchCompletionForeground?.isActive()) return
    const runId = visibleRuns.get(workbenchIntent.key)
    const group = runId && projectWorkbenchSidebar?.group(runId)
    if (group && !group.archivedAt && !group.deletionPending) return group
  }

  // Recheck the current run at paint. Focus identifies the active pane for
  // commands, but every visible transcript can display a completed reply.
  function markRenderedCompletion(): void {
    readFrame = undefined
    const group = foregroundGroup()
    const store = sessionStatus
    const sidebar = projectWorkbenchSidebar
    if (!group || !store || !sidebar) return
    const panes = (G.document as Document).querySelectorAll<HTMLElement>('[data-multipane-native-conversation]')
    for (const pane of Array.from(panes)) {
      const id = pane.dataset.multipaneNativeConversation
      if (!id || markingSessions.has(id) || pane.closest('[hidden], [inert], [data-multipane-history-only]') ||
          pane.closest<HTMLElement>('[data-comparison-run][data-view="conversation"]')?.dataset.comparisonRun !== group.id ||
          !pane.getClientRects().length) continue
      const member = group.members.find(item => item.sessionId === id)
      if (!member || member.archived || member.unavailable || member.retainedChat) continue
      const state = sessionPresentation(id, group.id)
      if (!state.completionUnread || state.running) continue
      if (!sidebar.ownsSession(group.id, id)) {
        // Source, pinned and shared sessions keep their independent DSH unread state.
        let seen = localReads.get(group.id)
        if (!seen) localReads.set(group.id, seen = new Map())
        seen.set(id, state.updatedAt)
        sidebar.refreshSessionPresentation()
        continue
      }
      if (store.readingReady?.getSnapshot() === false || typeof store.mark !== 'function') continue
      markingSessions.add(id)
      void store.mark(id, false).catch(() => {
        // Leave the reminder intact until the next status or foreground event.
      }).finally(() => markingSessions.delete(id))
    }
  }

  function refreshWorkbenchCompletionStatus(): void {
    const group = foregroundGroup()
    if (group && sessionStatus && group.members.some(({sessionId}) =>
        !markingSessions.has(sessionId) && sessionPresentation(sessionId, group.id).completionUnread)) {
      readFrame ??= G.requestAnimationFrame(markRenderedCompletion)
    }
    projectWorkbenchSidebar?.refreshSessionPresentation()
  }

  function setVisibleRun(key: number, runId?: string): void {
    if (runId) visibleRuns.set(key, runId)
    else visibleRuns.delete(key)
    if (workbenchIntent?.key === key) {
      refreshWorkbenchCompletionStatus()
      if (runId && workbenchIntent.entry === 'task') knownComparisonSources.add(workbenchIntent.sourceSessionId)
      updateVisibility()
    }
  }

  function closeNativeWorkbench(restoreOrigin = true): void {
    const origin = releaseNativeWorkbench()
    ctx.layout.selectPanel(null)
    if (workbenchIntent) setWorkbenchIntent()
    if (restoreOrigin && origin && origin !== activeSession(undefined, true)) openNativeSession(origin)
  }

  function exitTaskWorkbench(sourceSessionId: string): void {
    closeNativeWorkbench(false)
    openNativeSession(sourceSessionId)
  }

  function closeDeletedWorkbench(runId: string): void {
    const intent = isWorkbenchVisible() ? workbenchIntent : undefined
    if (!intent || visibleRuns.get(intent.key) !== runId) return
    if (intent.entry === 'task') exitTaskWorkbench(intent.sourceSessionId)
    else closeNativeWorkbench()
  }

  function defaultWorkbenchIntent(contextSessionId?: string): ComparisonOpenIntent {
    return { entry: 'standalone', nativeWorkbench: true, key: ++intentId,
      contextSessionId: activeSession(contextSessionId, true) }
  }

  function openNativeWorkbench(intent: ComparisonOpenIntent): void {
    setWorkbenchIntent(intent)
    explicitWorkbenchSelection = true
    try {
      if (mountNativeWorkbench()) {
        if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null) ctx.layout.selectPanel(null)
        watchNativeNavigation()
      } else ctx.layout.selectPanel(PANEL_ID)
    }
    finally { explicitWorkbenchSelection = false }
  }

  function openStandalone(cwd: string, fresh = false): void {
    openNativeWorkbench({ entry: 'standalone', cwd, fresh, nativeWorkbench: true, key: ++intentId })
  }

  function openWeb(route: WebRoute): void {
    if (!webBrowser()) return
    webRoute = route
    if (ctx.layout.panelInfo?.getSnapshot()?.activePanelId === WEB_PANEL_ID) {
      for (const listener of webListeners) listener(route)
    } else ctx.layout.selectPanel(WEB_PANEL_ID)
  }

  function openIndependentWeb(): void {
    const current = ctx.layout.panelInfo?.getSnapshot()?.activePanelId ?? null
    if (current === WEB_PANEL_ID && !webRoute?.origin) return
    openWeb({previousPanel: current === WEB_PANEL_ID || isWorkbenchVisible(current) ? null : current})
  }

  function backFromWeb(route?: WebRoute): void {
    if (route !== webRoute) return
    webRoute = undefined
    if (route?.origin) openNativeWorkbench({...route.origin, key: ++intentId})
    else ctx.layout.selectPanel(route?.previousPanel ?? null)
  }

  function openComparison(sourceSessionId: string, runId?: string, continueRoute = false,
    options: {freshLaunch?: true; startInResults?: boolean} = {}): void {
    if (!sourceSessionId) return
    if (runId) {
      knownComparisonSources.add(sourceSessionId)
      handledNotifications.add(runId)
    }
    openNativeWorkbench({ entry: 'task', sourceSessionId, runId, continueRoute, ...options, nativeWorkbench: true, key: ++intentId })
  }

  function openWorkbenchGroup(group: WorkbenchGroup): void {
    const startInResults = Boolean(group.dismissedAt)
    if (group.entry === 'task') {
      openComparison(group.sourceSessionId, group.id, false, {startInResults})
      return
    }
    openNativeWorkbench({ entry: 'standalone', cwd: group.sourceCwd, runId: group.id, startInResults, nativeWorkbench: true, key: ++intentId })
  }

  function openSessionMenu(sessionId: string, displayTitle: string, point: { x: number; y: number }): boolean {
    const menus = ctx.get?.('contextMenus')
    if (typeof menus?.open !== 'function') return false
    menus.open({ kind: 'session', value: { sessionId, displayTitle } }, point)
    return true
  }

  function canOpenGroupMenu(): boolean {
    const menus = ctx.get?.('contextMenus')
    return typeof menus?.open === 'function' && typeof menus?.register === 'function'
  }

  function openGroupMenu(...[group, point, actions]: Parameters<OpenWorkbenchGroupMenu>): boolean {
    if (!canOpenGroupMenu()) return false
    const value = { runId: group.id, displayTitle: group.title }
    // The host owns the target while the menu is open.
    workbenchMenus.set(value, { group, actions })
    ctx.get('contextMenus').open({ kind: WORKBENCH_MENU_TARGET, value }, point)
    return true
  }

  function openPaneMenu(actions: PaneMenuAction[], point: { x: number; y: number }): boolean {
    if (!actions.length || !canOpenGroupMenu()) return false
    ctx.get('contextMenus').open({ kind: PANE_MENU_TARGET, value: { actions } }, point)
    return true
  }

  function openDissolveGroup(group: WorkbenchGroup): void {
    if (!group.deletionPending) sessionDelete?.open(group.id, 'dissolve', group.title)
  }

  function notifyWorkbenchArchived(group: WorkbenchGroup, archivedAt: string): void {
    ctx.get?.('contextMenus')?.notify?.(`已归档「${group.title}」`, true, {
      label: '撤销',
      failureLabel: '无法撤销归档，请从工作台列表恢复。',
      async run() {
        const result = await pickerRequest('comparison.workbench.unarchive', { runId: group.id, archivedAt })
        if (result?.id !== group.id || result.archivedAt !== undefined) throw new Error('未能确认工作台已恢复，请重试。')
        G.dispatchEvent?.(new G.Event(WORKBENCHES_CHANGED_EVENT))
      },
    })
  }

  function SessionWorkbenchMenu({ sessionId, useMenuOpenState }: {
    sessionId: string
    useMenuOpenState(): [boolean, (open: boolean) => void]
  }): any {
    const [open, setOpen] = useMenuOpenState()
    const [target, setTarget] = React.useState<{ sessionId: string; group: WorkbenchGroup } | undefined>(undefined)
    React.useEffect(() => {
      setTarget(undefined)
      if (!open || !sessionId || storageRecovery) return
      const controller = new G.AbortController()
      void callHost('comparison.workbenches', { sessionId, includePending: true }, controller.signal).then(reply => {
        if (controller.signal.aborted || !reply.ok || !Array.isArray(reply.value)) return
        const groups = (reply.value as WorkbenchGroup[]).filter(group => !group.deletionPending && group.members?.some(
          member => member.sessionId === sessionId && !member.archived && !member.unavailable))
        const group = groups.find(group => group.pendingPreparation)
          ?? groups.find(group => lastViewedWorkbench(group.sourceCwd) === group.id) ?? groups[0]
        setTarget(group ? { sessionId, group } : undefined)
      })
      return () => controller.abort()
    }, [open, sessionId])
    if (!open || target?.sessionId !== sessionId) return null
    const openGroup = () => {
      setOpen(false)
      openWorkbenchGroup(target.group)
    }
    const label = target.group.pendingPreparation ? '继续准备请外援' : '打开所属工作台'
    return MenuItemButton ? h(MenuItemButton, { separatorBefore: true, onSelect: openGroup }, label)
      : h('button', { type: 'button', role: 'menuitem', className: 'dsh-multipane__button', onClick: openGroup }, label)
  }

  function SessionDeleteMenu({ sessionId, useMenuOpenState }: {
    sessionId: string
    useMenuOpenState(): [boolean, (open: boolean) => void]
  }): any {
    const [open, setOpen] = useMenuOpenState()
    if (!open || !sessionId || !sessionDelete) return null
    const remove = () => {
      setOpen(false)
      sessionDelete.open(sessionId)
    }
    return MenuItemButton ? h(MenuItemButton, { separatorBefore: true, onSelect: remove }, '永久删除')
      : h('button', { type: 'button', role: 'menuitem', className: 'dsh-multipane__button', onClick: remove }, '永久删除')
  }

  ctx.inject?.(['commandUi'], (scope: any) => {
    const commandUi = scope.get('commandUi')
    scope.effect(() => commandUi.register({
      name: 'solution-compare', label: () => translateMessage(BRAND_NAME),
      available: (session: any) => Boolean(session?.sessionId),
      ui: { kind: 'action', run: (session: any) => openComparison(session?.sessionId) },
    }), 'qask: solution comparison action')
  })
  function sessionPresentation(sessionId: string, runId?: string) {
    const list: SessionList | undefined = sessionList?.getSnapshot()
    const statuses = sessionStatus?.getSnapshot()
    const summary = list?.byId?.[sessionId]
    if (summary?.blank) return { title: summary.displayTitle || summary.title }
    const status = statuses?.get(sessionId)
    const seen = runId ? localReads.get(runId) : undefined
    const locallyRead = seen?.has(sessionId) && seen.get(sessionId) === summary?.updatedAt
    const subagents = list?.projectionsBySession?.[sessionId]?.values?.subagentCatalog ?? []
    return {
      title: summary?.displayTitle || summary?.title,
      updatedAt: summary?.updatedAt,
      running: status?.running ?? summary?.running,
      completionUnread: status?.completionUnread && !locallyRead,
      completionFailed: status?.completionFailed,
      pendingInteraction: status?.pendingInteraction?.kind,
      runningSubagentIds: subagents.filter(child => statuses?.get(child.id)?.running ?? list?.byId?.[child.id]?.running)
        .map(child => child.id),
    }
  }

  const collaboration = installNativeCollaboration(ctx, React, primitives, {
    request: pickerRequest, status: () => sessionStatus, sessionPresentation,
    sidebar: nativeLinks, useLanguage: useWorkbenchLanguage,
    openGroup: openWorkbenchGroup, openSession: openNativeSession,
    current() {
      if (!workbenchIntent || !isWorkbenchVisible() || !visibleWorkbenchSession) return
      const runId = visibleRuns.get(workbenchIntent.key)
      return runId ? {sessionId: visibleWorkbenchSession, runId} : undefined
    },
    openReview(created) {
      openNativeWorkbench({entry: 'standalone', cwd: created.sourceCwd, runId: created.id,
        nativeWorkbench: true, key: ++intentId})
    },
  })

  ctx.inject?.(['contextMenus'], (scope: any) => {
    const menus = scope.get('contextMenus')
    scope.effect(() => {
      const dispose = menus.register({
        id: 'multipane.tools', target: TOOLS_MENU_TARGET, order: 100,
        resolve: ({ actions }: { actions: ToolsMenuAction[] }) => actions.map((action, index) => ({ id: String(index), label: action.label,
          run: action.run, disabled: action.disabled })),
      })
      nativeToolsMenu = true
      return () => { nativeToolsMenu = false; dispose?.() }
    }, 'qask: workbench tools menu')
    scope.effect(() => menus.register({
      id: 'multipane.window.actions', target: PANE_MENU_TARGET, order: 100,
      resolve: ({ actions }: { actions: PaneMenuAction[] }) => actions.map((action, index) => ({ id: String(index), ...action })),
    }), 'qask: window actions')
    scope.effect(() => menus.register({
      id: 'multipane.workspace.assist', target: 'workspace', order: 85,
      resolve: ({ path }: { path?: string }) => [
        ...(path ? [{id: 'assist', label: translateMessage(BRAND_NAME), run: () => openStandalone(path)}] : []),
        ...(path ? [{id: 'readonly-chat', label: translateMessage('只读多窗对话'), run: () =>
          openNativeWorkbench({entry: 'standalone', cwd: path, fresh: true, chatOnly: true, nativeWorkbench: true, key: ++intentId})}] : []),
        ...(path ? [{id: 'workbench-list', label: '工作台列表', run: () => {
          openNativeWorkbench({entry: 'standalone', cwd: path, nativeWorkbench: true, startInHistory: true, key: ++intentId})
        }}] : []),
        ...(webBrowser() ? [{id: 'web', label: translateMessage('网页对话'), run: openIndependentWeb}] : []),
        ...(webBrowser() && nativeWebWindow ? [{id: 'web-window', label: translateMessage('独立网页窗口（保留登录）'),
          run: () => openWebWindow().catch(error => menus.notify?.(error.message))}] : []),
        ...(path ? [{id: 'cleanup', label: '清理工作树', run: () => {
          openNativeWorkbench({entry: 'standalone', cwd: path, nativeWorkbench: true, cleanupOnly: true, key: ++intentId})
        }}] : []),
      ],
    }), 'qask: workspace assist action')
    scope.effect(() => {
      const unregister = menus.register({
        id: 'multipane.workbench.actions', target: WORKBENCH_MENU_TARGET, order: 100,
        resolve: (value: { runId: string }) => {
          const { runId } = value
          const entry = workbenchMenus.get(value)
          const group = entry?.group
          if (!group) return []
          const rename = entry.actions?.rename
          const changeArchive = entry?.actions?.setArchived
          const actions = group.deletionPending ? [] : [
            ...(rename ? [{ id: 'rename', label: '重命名', icon: { key: 'workspace.rename' }, run: rename }] : []),
            ...(changeArchive ? [{
              id: group.archivedAt ? 'unarchive' : 'archive', label: group.archivedAt ? '恢复' : '归档', icon: { key: 'workspace.archive' },
              failureLabel: group.archivedAt ? '无法恢复组合会话，请重试。' : '无法归档组合会话，请重试。', run: async () => {
                try {
                  await changeArchive(!group.archivedAt)
                }
                catch (error) {
                  if (!(error instanceof Error) || !menus.notify) throw error
                  menus.notify(error.message)
                }
              },
            }] : []),
            ...(sessionDelete ? [{
              id: 'dissolve', label: '解散组合，保留会话', separatorBefore: true, run: () => openDissolveGroup(group),
            }] : []),
          ]
          return sessionDelete ? [...actions, {
            id: 'delete', label: '永久删除组合会话', danger: true, separatorBefore: actions.length > 0,
            run: () => sessionDelete.open(runId, 'group'),
          }] : actions
        },
      })
      return () => {
        unregister()
        clearWorkbenchMenus()
      }
    }, 'qask: workbench actions')
  })

  const panelInfo = ctx.layout?.panelInfo
  const sessionList = ctx.sessions?.list
  if (typeof ctx.effect === 'function') {
    ctx.inject?.(['uiWorkspace'], (scope: any) => {
      scope.effect(() => {
        const selection: NativeSessionSelectionStore | undefined = scope.get('uiWorkspace')?.selection
        function onSelection(): void {
          updateVisibility()
          projectWorkbenchSidebar?.refreshSessionPresentation()
        }
        const unsubscribe = selection?.subscribe?.(onSelection)
        onSelection()
        return unsubscribe
      }, 'qask: native session selection')
    })
    ctx.inject?.(['uiSession', 'uiSession.sessionStatus'], (scope: any) => {
      scope.effect(() => {
        const status: SessionStatusStore = scope.get('uiSession').sessionStatus
        sessionStatus = status
        function onSessionStatus(): void {
          const snapshot = status.getSnapshot()
          for (const [runId, seen] of localReads) {
            for (const id of seen.keys()) {
              const state = snapshot.get(id)
              if (!state?.completionUnread || state.running) seen.delete(id)
            }
            if (!seen.size) localReads.delete(runId)
          }
          updateVisibility()
          refreshWorkbenchCompletionStatus()
        }
        const unsubscribe = status.subscribe(onSessionStatus)
        const stopReady = status.readingReady?.subscribe(onSessionStatus)
        onSessionStatus()
        return () => {
          unsubscribe()
          stopReady?.()
          localReads.clear()
          if (readFrame !== undefined) G.cancelAnimationFrame(readFrame)
          readFrame = undefined
          sessionStatus = undefined
          onSessionStatus()
        }
      }, 'qask: native session status')
    })
  }
  if (G.document?.body && typeof G.MutationObserver === 'function' && typeof G.document.querySelector === 'function' && typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const workspaceList = ctx.get?.('workspaces')?.list
      const statusDots = sidebarStatusDots(React, primitives.StateDot)
      // On cold start DSH begins restoring its previous main view when both
      // catalogs first become ready. Publishing clickable rows before this point
      // lets that navigation cancel a user's first workbench selection.
      async function waitForCatalogs(signal: AbortSignal) {
        const pending = () => [workspaceList, sessionList].filter(list =>
          list?.getSnapshot?.()?.phase === 'pending' && typeof list.subscribe === 'function')
        const lists = pending()
        if (!lists.length) return
        await new Promise<void>(resolve => {
          const stops: (() => void)[] = []
          const finish = () => {
            clearTimeout(timeout)
            signal.removeEventListener('abort', finish)
            for (const stop of stops.splice(0)) stop()
            resolve()
          }
          const check = () => { if (!pending().length) finish() }
          // A disconnected host should not hide the local workbench list.
          const timeout = setTimeout(finish, 3000)
          signal.addEventListener('abort', finish, {once:true})
          for (const list of lists) stops.push(list.subscribe(check))
          if (signal.aborted) finish()
          else check()
        })
      }
      const sidebar = mountProjectWorkbenchSidebar({
        onGroupsLoaded: refreshWorkbenchCompletionStatus,
        async loadGroups(signal) {
          if (storageRecovery) return []
          const reply = await callHost('comparison.workbenches', { archiveFilter: 'all' }, signal)
          if (!reply.ok) {
            if (reply.error.code === 'state-recovery-required') {
              storageRecovery = true
              return []
            }
            throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
          }
          if (!Array.isArray(reply.value)) throw new Error('无法读取工作台列表。')
          if (reply.value.length) await waitForCatalogs(signal)
          return reply.value as WorkbenchGroup[]
        },
        openGroup: openWorkbenchGroup,
        openSession: openNativeSession,
        canOpenSession,
        openSessionMenu,
        canOpenSessionMenu: () => typeof ctx.get?.('contextMenus')?.open === 'function',
        canOpenGroupMenu,
        openGroupMenu(group, point) {
          return openGroupMenu(group, point, {
            rename: () => sidebar.rename(group.id),
            setArchived: async archived => { if (archived) await sidebar.archive(group.id) },
          })
        },
        dissolveGroup: sessionDelete ? openDissolveGroup : undefined,
        pinnedSessionIds: () => workspaceList?.getSnapshot()?.pinnedSessionIds,
        relativeTime: typeof primitives.relativeTime === 'function' ? primitives.relativeTime : undefined,
        translateWorkspace: locale?.bind?.('workspace'),
        renderStatusDots: statusDots?.render,
        language: activeLanguage,
        workbenchVisible: isWorkbenchVisible,
        activeRunId() {
          if (isWorkbenchVisible() && workbenchIntent) {
            return visibleRuns.get(workbenchIntent.key)
          }
        },
        activeSessionId: () => !isWorkbenchVisible() && panelInfo?.getSnapshot()?.activePanelId === null
          ? activeSession() : undefined,
        sessionPresentation,
        deleteSession: sessionDelete ? (sessionId) => sessionDelete.open(sessionId) : undefined,
        deleteGroup: sessionDelete ? (runId) => sessionDelete.open(runId, 'group') : undefined,
        async archiveGroup(runId) {
          const result = await pickerRequest('comparison.workbench.archive', { runId })
          if (result?.id !== runId || typeof result.archivedAt !== 'string' || !result.archivedAt) {
            throw new Error('宿主未确认组合会话归档。')
          }
          G.dispatchEvent?.(new G.Event(WORKBENCHES_CHANGED_EVENT))
          const group = sidebar.group(runId)
          if (group) notifyWorkbenchArchived(group, result.archivedAt)
          return { archivedAt: result.archivedAt }
        },
        reportArchiveFailure: message => ctx.get?.('contextMenus')?.notify?.(message),
        async renameGroup(runId, title) {
          const reply = await requestComparison('comparison.workbench.rename', { runId, title })
          if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
          if (reply.value?.id !== runId) throw new Error('宿主返回了不同的工作台。')
          return reply.value as WorkbenchGroup
        },
        workspacePath: (id) => {
          const items = workspaceList?.getSnapshot()?.items
          return Array.isArray(items) ? items.find(item => item.workspaceId === id)?.path : undefined
        },
      })
      projectWorkbenchSidebar = sidebar
      const refresh = () => sidebar.refresh()
      G.addEventListener?.(WORKBENCHES_CHANGED_EVENT, refresh)
      const foreground = subscribeToForeground(refreshWorkbenchCompletionStatus)
      workbenchCompletionForeground = foreground
      refreshWorkbenchCompletionStatus()
      const sessionStructure = () => new Map(Object.entries((sessionList?.getSnapshot() as SessionList | undefined)?.byId ?? {})
        .map(([id, session]) => [id, { blank: session.blank, title: session.displayTitle || session.title }]))
      let sessions = sessionStructure()
      const unsubscribeSessions = sessionList?.subscribe?.(() => {
        refreshWorkbenchCompletionStatus()
        const next = sessionStructure()
        const changed = next.size !== sessions.size || [...next].some(([id, session]) => {
          const before = sessions.get(id)
          return !before || before.blank !== session.blank || before.title !== session.title
        })
        sessions = next
        if (changed) refresh()
      })
      const unsubscribeLanguage = locale?.subscribe?.(sidebar.refreshSessionPresentation)
      const workspaceStructure = () => {
        const snapshot = workspaceList?.getSnapshot()
        return {
          archived: new Set<string>(snapshot?.archivedSessionIds),
          paths: new Map<string, string>(Array.isArray(snapshot?.items)
            ? snapshot.items.map(({workspaceId, path}: {workspaceId: string; path: string}) => [workspaceId, path]) : []),
        }
      }
      let workspaces = workspaceStructure()
      const unsubscribeWorkspaces = workspaceList?.subscribe?.(() => {
        sidebar.refreshSessionPresentation()
        const next = workspaceStructure()
        const changed = next.archived.size !== workspaces.archived.size || [...next.archived].some(id => !workspaces.archived.has(id)) ||
          next.paths.size !== workspaces.paths.size || [...next.paths].some(([id, path]) => workspaces.paths.get(id) !== path)
        workspaces = next
        if (changed) G.dispatchEvent?.(new G.Event(WORKBENCHES_CHANGED_EVENT))
      })
      return () => {
        G.removeEventListener?.(WORKBENCHES_CHANGED_EVENT, refresh)
        foreground.dispose()
        if (workbenchCompletionForeground === foreground) workbenchCompletionForeground = undefined
        unsubscribeSessions?.()
        unsubscribeLanguage?.()
        unsubscribeWorkspaces?.()
        statusDots?.dispose()
        sidebar.dispose()
        if (projectWorkbenchSidebar === sidebar) projectWorkbenchSidebar = undefined
      }
    }, 'qask: project workbench rows')
  }
  if (panelInfo?.subscribe && typeof ctx.effect === 'function') {
    ctx.effect(() => {
      let previousPanel = panelInfo.getSnapshot().activePanelId
      const unsubscribe = panelInfo.subscribe(() => {
        const panel = panelInfo.getSnapshot().activePanelId
        const previous = previousPanel
        previousPanel = panel
        if (panel === WEB_PANEL_ID && previous !== WEB_PANEL_ID) {
          webRoute ??= {previousPanel: isWorkbenchVisible(previous) ? null : previous}
        } else if (previous === WEB_PANEL_ID && panel !== WEB_PANEL_ID) {
          webRoute = undefined
        }
        if (panel === PANEL_ID && previous !== PANEL_ID && !explicitWorkbenchSelection) {
          openNativeWorkbench(releaseNativeMain && workbenchIntent ? workbenchIntent : defaultWorkbenchIntent())
        } else if (panel !== null && panel !== PANEL_ID && releaseNativeMain) {
          releaseNativeWorkbench()
          setWorkbenchIntent()
        } else if (previous === PANEL_ID && panel !== PANEL_ID && !releaseNativeMain) setWorkbenchIntent()
        updateVisibility()
        refreshWorkbenchCompletionStatus()
      })
      return () => { unsubscribe(); releaseNativeWorkbench() }
    }, 'qask: panel selection')
  }

  // Only open an automatic comparison while its source is still visible.
  if (panelInfo?.getSnapshot && sessionList?.getSnapshot && typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const controller = new G.AbortController()
      const cursors = new Map<string, string>()
      let activeRead: AbortController | undefined
      let activeReadSource: string | undefined
      let openingNotice: { source: string; runId: string } | undefined
      let requested = false
      let requestedSource: string | undefined
      let wakeScheduled = false
      let visible: string | undefined
      let visibleSince = Date.now()
      let visibilityVersion = 0
      let waitingForSource = false
      let observation = new Map<string, { running?: boolean; completionUnread?: boolean }>()
      let unknownSince: number | undefined
      let unknownTimer: ReturnType<typeof setTimeout> | undefined
      let interval: ReturnType<typeof setInterval> | undefined
      let intervalDelay: number | undefined

      function visibleSource(): string | undefined {
        if (G.document?.visibilityState === 'hidden') return undefined
        const panel = panelInfo.getSnapshot().activePanelId
        if (isWorkbenchVisible(panel)) return visibleWorkbenchSession
        if (panel === null) return activeSession()
      }

      function schedulePoll(): void {
        if (storageRecovery) {
          G.clearInterval(interval)
          interval = undefined
          intervalDelay = undefined
          return
        }
        const inForeground = Boolean(visible) && foreground.isActive()
        const statuses = [...observation.values()]
        const active = waitingForSource || statuses.some(status => status.running === true)
        const now = Date.now()
        const tracked = Boolean(visible && knownComparisonSources.has(visible)) ||
          (isWorkbenchVisible() && Boolean(workbenchIntent &&
            (workbenchIntent.runId || visibleRuns.has(workbenchIntent.key))))
        const unknown = tracked && !active && statuses.some(status => status.running === undefined)
        unknownSince = unknown ? unknownSince ?? now : undefined
        const remainingGrace = unknownSince === undefined ? 0 : UNKNOWN_NOTIFICATION_GRACE_MS - (now - unknownSince)
        if (inForeground && remainingGrace > 0) {
          unknownTimer ??= G.setTimeout(() => {
            unknownTimer = undefined
            schedulePoll()
          }, remainingGrace)
        } else if (unknownTimer !== undefined) {
          G.clearTimeout(unknownTimer)
          unknownTimer = undefined
        }
        const fast = active || remainingGrace > 0
        const cadence = fast ? ACTIVE_NOTIFICATION_REFRESH_MS
          : tracked ? TRACKED_NOTIFICATION_REFRESH_MS : IDLE_NOTIFICATION_REFRESH_MS
        const delay = inForeground ? cadence : undefined
        if (delay === intervalDelay) return
        G.clearInterval(interval)
        interval = delay === undefined ? undefined : G.setInterval(pollNotifications, delay)
        intervalDelay = delay
      }

      function trackVisibility(): boolean {
        const source = visibleSource()
        const sameSource = source === visible
        const followsNotice = !sameSource && openingNotice && openingNotice.source === source &&
          isWorkbenchVisible() && workbenchIntent?.runId === openingNotice.runId
        if (!sameSource && source) openingNotice = undefined
        if (!sameSource) {
          visible = source
          visibleSince = Date.now()
          visibilityVersion++
          waitingForSource = false
          unknownSince = undefined
          G.clearTimeout(unknownTimer)
          unknownTimer = undefined
          requested = false
          requestedSource = undefined
          activeRead?.abort()
          activeReadSource = undefined
        }
        const previous = observation
        observation = new Map()
        if (source) {
          const list: SessionList = sessionList.getSnapshot()
          const statuses = sessionStatus?.getSnapshot()
          const children = list.projectionsBySession?.[source]?.values?.subagentCatalog ?? []
          for (const id of [source, ...children.map(child => child.id)]) {
            const status = statuses?.get(id)
            const running = status?.running ?? list.byId?.[id]?.running
            observation.set(id, {
              running: running === false && id === source && nativeDraftActions.readNativeDraft(id) === 'busy' ? true : running,
              completionUnread: status?.completionUnread,
            })
          }
        }
        schedulePoll()
        return (!sameSource && !followsNotice) || [...observation].some(([id, status]) => {
          const before = previous.get(id)
          return Boolean(before && (before.running !== status.running ||
            (!before.completionUnread && status.completionUnread)))
        })
      }

      function requestPoll(queueAfterRead = false): void {
        if (storageRecovery || !visible || !foreground.isActive() || controller.signal.aborted) return
        if (!queueAfterRead && activeRead && activeReadSource === visible) return
        requested = true
        requestedSource = visible
        if (wakeScheduled || activeRead) return
        wakeScheduled = true
        void Promise.resolve().then(() => {
          wakeScheduled = false
          if (!requested) return
          if (requestedSource !== visible) {
            requested = false
            requestedSource = undefined
            return
          }
          return pollNotifications()
        })
      }

      async function pollNotifications(): Promise<void> {
        if (activeRead || !foreground.isActive() || controller.signal.aborted) return
        trackVisibility()
        const sourceSessionId = visible
        if (!sourceSessionId) return
        requested = false
        requestedSource = undefined
        const since = visibleSince
        const version = visibilityVersion
        const panel = panelInfo.getSnapshot().activePanelId
        const priorIntentKey = workbenchIntent?.key
        const read = new G.AbortController()
        activeRead = read
        activeReadSource = sourceSessionId
        try {
          const signal = G.AbortSignal?.any
            ? G.AbortSignal.any([read.signal, G.AbortSignal.timeout(10_000)]) : read.signal
          const reply = await callHost('comparison.notifications', { sourceSessionId, since: cursors.get(sourceSessionId), summaryOnly: true }, signal)
          const stillVisible = foreground.isActive() && visibleSource() === sourceSessionId && visibilityVersion === version &&
            panelInfo.getSnapshot().activePanelId === panel && workbenchIntent?.key === priorIntentKey
          if (!reply.ok) {
            if (reply.error.code === 'state-recovery-required') {
              storageRecovery = true
              schedulePoll()
            }
            return
          }
          if (signal.aborted || !stillVisible) return
          const notice = reply.value?.run
          const knownNotice = notice?.sourceSessionId === sourceSessionId && typeof notice.id === 'string'
          if (knownNotice) knownComparisonSources.add(sourceSessionId)
          const canOpen = knownNotice && notice.phase !== 'cancelled' &&
            Date.parse(notice.createdAt) >= since && !handledNotifications.has(notice.id)
          // The source composer can still restore its panel while the tool turn ends.
          // Wait for the source boundary unless there is already a choice or error the user can act on.
          const waitsForBoundary = notice && !notice.gitSetupRequired && (notice.phase === 'waiting_source' ||
            (notice.phase !== 'waiting_layout' && notice.phase !== 'needs_attention' && notice.phase !== 'cancelled'
              && !Number.isSafeInteger(notice.sourceAtSeq)))
          waitingForSource = Boolean(canOpen && waitsForBoundary)
          schedulePoll()
          if (waitsForBoundary) return
          if (typeof reply.value?.cursor === 'string') cursors.set(sourceSessionId, reply.value.cursor)
          if (canOpen) {
            // The source can briefly disappear as this same conversation mounts in the workbench.
            openingNotice = { source: sourceSessionId, runId: notice.id }
            openComparison(sourceSessionId, notice.id, false, {freshLaunch: true})
          }
        } finally {
          activeRead = undefined
          activeReadSource = undefined
          if (requested) requestPoll()
        }
      }

      const foreground = subscribeToForeground(() => {
        requestPoll(trackVisibility())
      }, () => {
        visibilityVersion++
        openingNotice = undefined
        requested = false
        requestedSource = undefined
        activeRead?.abort()
        activeReadSource = undefined
        trackVisibility()
      })
      updateVisibility = () => { if (trackVisibility()) requestPoll(true) }
      function onWorkbenchActivity(): void {
        trackVisibility()
        requestPoll(true)
      }
      G.addEventListener?.(WORKBENCHES_CHANGED_EVENT, onWorkbenchActivity)
      const unsubscribeSessions = sessionList.subscribe?.(updateVisibility)
      trackVisibility()
      void pollNotifications()
      return () => {
        controller.abort()
        activeRead?.abort()
        G.clearTimeout(unknownTimer)
        G.clearInterval(interval)
        unsubscribeSessions?.()
        G.removeEventListener?.(WORKBENCHES_CHANGED_EVENT, onWorkbenchActivity)
        foreground.dispose()
        updateVisibility = () => {}
      }
    }, 'qask: comparison notifications')
  }

  function SidebarGlyph({ size = 16 }: { size?: number }): any {
    return h('img', { src: BRAND_ICON_URL, alt: '', 'aria-hidden': true, width: size, height: size,
      draggable: false, style: { display: 'block', flexShrink: 0 } })
  }

  function RecoveredWorkbenches({openBackups}: {openBackups(): void}): any {
    const [result, setResult] = React.useState<{ groups?: RecoveredWorkbench[]; error?: string } | undefined>(undefined)
    const [error, setError] = React.useState('')
    const [revision, setRevision] = React.useState(0)
    const [sessions, setSessions] = React.useState<SessionList | undefined>(() => sessionList?.getSnapshot())
    React.useEffect(() => sessionList?.subscribe?.(() => setSessions(sessionList.getSnapshot())), [sessionList])
    React.useEffect(() => {
      const refresh = () => setRevision(value => value + 1)
      G.addEventListener?.(WORKBENCHES_CHANGED_EVENT, refresh)
      return () => G.removeEventListener?.(WORKBENCHES_CHANGED_EVENT, refresh)
    }, [])
    React.useEffect(() => {
      const controller = new G.AbortController()
      const signal = G.AbortSignal?.any && G.AbortSignal?.timeout
        ? G.AbortSignal.any([controller.signal, G.AbortSignal.timeout(35_000)]) : controller.signal
      setResult(undefined)
      setError('')
      void callHost('comparison.workbench.recovered', {}, signal).then(reply => {
        if (controller.signal.aborted) return
        if (reply.ok && Array.isArray(reply.value)) setResult({ groups: reply.value })
        else if (!reply.ok && reply.error.code !== 'not-found') setResult({ error: reply.error.message })
      })
      return () => controller.abort()
    }, [revision])
    if (!result?.groups?.length && !result?.error) return null

    const title = '从原生会话恢复'
    return h('section', { className: 'dsh-workbench-groups', 'aria-label': title },
      h('h3', null, title),
      result.error ? h('div', null,
        h('p', {role: 'alert'}, result.error),
        h('button', {type: 'button', className: 'dsh-multipane__button', onClick: () => setRevision(value => value + 1)}, '重试')) :
        h('div', null,
          h('p', null, '原工作台记录缺失。可打开已核对的原生会话。'),
          h('button', {type: 'button', className: 'dsh-multipane__button', onClick: openBackups}, '查看数据备份')),
      error && h('p', {role: 'alert'}, error),
      result.groups && h('ul', {className: 'dsh-workbench-groups__list'}, ...result.groups.map(group => {
        const first = group.members[0]
        const created = first && new Date(first.createdAt)
        return h('li', {key: group.id},
          h('details', {open: true},
            h('summary', null, group.sourceCwd ?? '来源目录待核对',
              created && Number.isFinite(created.getTime()) && h('time', {className: 'dsh-workbench-groups__date',
                dateTime: created.toISOString()}, ' · ', created.toLocaleString(activeLanguage()))),
            h('ul', {className: 'dsh-workbench-groups__members'}, ...group.members.map(member => {
              const session = sessions?.byId?.[member.sessionId]
              const label = session?.displayTitle || session?.title || member.sessionId
              return h('li', {key: member.sessionId, className: 'dsh-workbench-groups__row'},
                h('button', {type: 'button', className: 'dsh-multipane__button dsh-workbench-groups__name',
                  title: label, 'aria-label': translateMessage('打开会话 {0}', label), disabled: !canOpenSession(),
                  onClick: () => {
                    if (!openNativeSession(member.sessionId)) setError('无法打开此会话，请在 DSH 会话列表中重试。')
                  }}, h('span', null, label)),
                member.archived && h('span', {className: 'dsh-workbench-groups__archive-status'}, '已归档'))
            }))))
      })))
  }

  function Workbench(props: WorkbenchProps): any {
    useWorkbenchLanguage()
    const [intent, setIntent] = React.useState<ComparisonOpenIntent | undefined>(() => workbenchIntent ?? defaultWorkbenchIntent(props.sessionId))
    React.useEffect(() => {
      if (workbenchIntent) setIntent(workbenchIntent)
      else workbenchIntent = intent
      workbenchListeners.add(setIntent)
      return () => { workbenchListeners.delete(setIntent); clearWorkbenchMenus() }
    }, [])
    if (!intent) return null
    if (intent.entry === 'task' && typeof props.useSessions === 'function') {
      return h(TaskWorkbenchFromSessions, { ...props, intent })
    }
    return renderWorkbench(props, intent)
  }

  function TaskWorkbenchFromSessions(props: WorkbenchProps & { intent: Extract<ComparisonOpenIntent, { entry: 'task' }> }
    & Required<Pick<WorkbenchProps, 'useSessions'>>): any {
    const source = props.useSessions(selectSessions)?.byId?.[props.intent.sourceSessionId]
    return renderWorkbench(props, props.intent, source?.displayTitle || source?.title)
  }

  function renderWorkbench(props: NativeConversationKit, intent: ComparisonOpenIntent, sourceTitle?: string): any {
    return h(ComparisonWorkbench, {
      key: intent.key, intent,
      nativeLinkSidebar: Boolean(releaseNativeMain),
      SessionProvider: props.SessionProvider, renderFactorySlot: props.renderFactorySlot,
      renderToolsTrigger: (actions: ToolsMenuAction[], label: string, fallback: any) => {
        if (!nativeToolsMenu) return undefined
        return props.renderFactorySlot?.('contextMenu.button', {
          target: { kind: TOOLS_MENU_TARGET, value: { actions } }, label, size: 'sm' }, { fallback })
      },
      onOpen: openComparison, onVisibleSession: setVisibleComparisonSession, onVisibleRun: setVisibleRun,
      onOpenGroup: openWorkbenchGroup, onOpenSession: openNativeSession,
      renderRecoveredWorkbenches: (openBackups: () => void) => h(RecoveredWorkbenches, {openBackups}),
      onReadOnlyRun: (cwd: string, runId: string) =>
        openNativeWorkbench({entry: 'standalone', cwd, runId, nativeWorkbench: true, key: ++intentId}),
      onReturnReview: (origin: ComparisonRun, reviewFeedback: ReviewFeedback) => {
        if (workbenchIntent?.key !== intent.key) return
        const shared = {runId: origin.id, reviewFeedback, nativeWorkbench: true as const, key: ++intentId}
        openNativeWorkbench(origin.entry === 'standalone'
          ? {...shared, entry: 'standalone', cwd: origin.sourceCwd}
          : {...shared, entry: 'task', sourceSessionId: origin.sourceSessionId})
      },
      onStandalone: (cwd: string) => openStandalone(cwd, true),
      sourceTitle,
      onStandaloneRun: (runId: string) => {
        if (workbenchIntent?.entry === 'standalone' && workbenchIntent.key === intent.key) {
          workbenchIntent = { ...workbenchIntent, runId: runId || undefined }
        }
      },
      onWeb: webBrowser() ? (runId: string, view: ComparisonWebReturnView, material?: WebProjectMaterial) => {
        if (workbenchIntent?.key !== intent.key) return
        const visible = visibleRuns.get(intent.key)
        if (visible && visible !== runId) return
        openWeb({origin: {...workbenchIntent, runId: runId || undefined, continueRoute: undefined, webReturnView: view}, material})
      } : undefined,
      onReviewDraftHandled: () => {
        if (workbenchIntent?.key === intent.key) workbenchIntent = { ...workbenchIntent, reviewFeedback: undefined }
      },
      onWebSitesSaved: webPanels.updateSites,
      onExit: () => intent.entry === 'task' ? exitTaskWorkbench(intent.sourceSessionId) : closeNativeWorkbench(),
    })
  }

  function WebEntry(): any {
    useWorkbenchLanguage()
    const [route, setRoute] = React.useState(() => webRoute)
    React.useEffect(() => {
      webListeners.add(setRoute)
      setRoute(webRoute)
      return () => { webListeners.delete(setRoute) }
    }, [])
    const scope = route?.origin?.runId
    return h(webPanels.get(scope), {
      key: scope ?? 'standalone-web',
      onBack: () => backFromWeb(route),
      projectMaterial: route?.origin?.runId ? route.material : undefined,
      standalone: !route?.origin,
    })
  }

  ctx.slots.inject(SLOT, () => ctx.slots.register({
    name: SLOT, key: PANEL_ID, children: NATIVE_SLOT_CHILDREN,
  }, Workbench))
  ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, key: WEB_PANEL_ID }, WebEntry))
  ctx.slots.inject(SIDEBAR_SLOT, () => ctx.slots.register({
    name: SIDEBAR_SLOT, id: PANEL_ID, order: 30, label: () => translateMessage(BRAND_NAME),
  }, SidebarGlyph))
  ctx.slots.inject(SESSION_MENU_SLOT, () => ctx.slots.register({
    name: SESSION_MENU_SLOT, id: 'multipane.open-workbench', order: 550,
  }, SessionWorkbenchMenu))
  ctx.slots.inject(SESSION_MENU_SLOT, () => ctx.slots.register({
    name: SESSION_MENU_SLOT, id: 'multipane.delete-session', order: 900,
  }, SessionDeleteMenu))
}
