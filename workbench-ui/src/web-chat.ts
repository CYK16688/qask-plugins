import type { WebProjectMaterial } from './comparison-client-helpers.js'
import { browserLink } from './adapters.js'
import { createBroadcastComposer, type BroadcastFile } from './broadcast-composer.js'
import { browserStorage } from './browser-storage.js'
import { layoutIcon } from './layout-icons.js'
import { compactLayouts, useHeaderSize } from './workbench-header.js'
import { PRESETS, MULTI_WINDOW_PRESETS } from './layout-ui.js'
import { dialogHeading } from './dialog-heading.js'
import { createSettingsOverlay } from './settings-overlay.js'
import { buildWebChatDispatchScript, canDispatchWebChat, getWebChatAdapter, type WebChatDispatchResult, type WebAttachment } from './web-chat-adapters.js'
import { createWebChatSitesEditor, readWebChatSettings, saveWebChatSettings, type WebChatSite, type WebChatSettings } from './web-chat-settings.js'

const storageIdentity = 'dsh-multipane:web-chat'
export function webBroadcastKey(scope?: string) {
  return storageIdentity + ':broadcast' + (scope ? ':run:' + encodeURIComponent(scope) : '')
}
export function hasWebDraft(runId: string): boolean {
  if (!runId) return false
  try {
    const raw = browserStorage()?.getItem(webBroadcastKey(runId))
    if (!raw) return false
    const saved = JSON.parse(raw)
    return Boolean(saved.text?.trim() || saved.hadFiles || saved.retry || saved.retryIds?.length || saved.results?.some((item: WebBroadcastOutcome) => pendingOutcome(item.result)))
  } catch { return true }
}

const css = (name: string) => 'dsh-multipane__' + name
type GuestState = 'loading' | 'ready' | 'failed'
type GuestDispatch = ((text: string, draftOnly?: boolean, files?: readonly WebAttachment[]) => Promise<WebChatDispatchResult>) & {
  pinPage?(): () => boolean
}
type ReviewedTarget = {site: WebChatSite; dispatch?: GuestDispatch; samePage?: () => boolean}
type WebBroadcastOutcome = { url: string; result: WebChatDispatchResult }
type WebBroadcastState = {
  files?: BroadcastFile[]
  missingFiles?: boolean
  text: string
  excluded: ReadonlySet<string>
  retry?: {text?: string; recipients: ReadonlyMap<string, string>}
  results: ReadonlyMap<string, WebBroadcastOutcome>
  inFlight?: { text: string; targets: readonly WebChatSite[]; recipients: ReadonlyMap<string, string> }
  unsaved?: 'state' | 'dispatch'
}

function unconfirmedDelivery(url: string, fillOnly = false): WebChatDispatchResult {
  return {
    status: !fillOnly && getWebChatAdapter(url).autoSend ? 'uncertain' : 'fill-uncertain',
    message: '请在网页内核对消息和草稿。',
  }
}

// The guest can report a click. Only the webpage can confirm remote delivery.
const resultLabels: Record<WebChatDispatchResult['status'], string> = {
  displayed: '网页已显示消息', 'page-error': '网页报错', 'login-required': '需要登录', sent: '已触发发送', filled: '待手动发送', blocked: '未填入', unavailable: '未填入', uncertain: '发送状态未确认', 'fill-uncertain': '填入状态未确认',
}

function resultForSite(results: WebBroadcastState['results'], site: WebChatSite): WebChatDispatchResult | undefined {
  const outcome = results.get(site.id)
  return outcome?.url === site.url ? outcome.result : undefined
}

function canRetry(result: WebChatDispatchResult): boolean {
  return result.status === 'blocked' || result.status === 'unavailable'
}

function needsReview(result: WebChatDispatchResult): boolean {
  return result.status === 'login-required' || result.status === 'page-error' || result.status === 'uncertain' || result.status === 'fill-uncertain'
}

function pendingOutcome(result: WebChatDispatchResult): boolean {
  return canRetry(result) || needsReview(result)
}

export const webNavigationKey = (scope?: string) => webBroadcastKey(scope) + ':navigation'

function readNavigation(scope?: string): Record<string, {site: string; url: string}> {
  try {
    const saved = JSON.parse(browserStorage()?.getItem(webNavigationKey(scope)) ?? 'null')
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved
  } catch { /* Ignore unavailable or malformed browser storage. */ }
  return {}
}

export function rememberedWebChatUrl(site: WebChatSite, scope?: string): string {
  const saved = readNavigation(scope)[site.id]
  return saved?.site === site.url && typeof saved.url === 'string' && canDispatchWebChat(site.url, saved.url)
    ? saved.url : site.url
}

export function rememberWebChatUrl(site: WebChatSite, url: string, scope?: string): void {
  try {
    const storage = browserStorage()
    if (!storage) return
    const key = webNavigationKey(scope)
    const pages = readNavigation(scope)
    if (url === site.url) {
      if (pages[site.id]?.site !== site.url) return
      delete pages[site.id]
    } else {
      if (!canDispatchWebChat(site.url, url)) return
      const target = new URL(url)
      // Never persist temporary login parameters or fragments.
      if (target.search || target.hash || target.username || target.password) return
      pages[site.id] = {site: site.url, url}
    }
    if (Object.keys(pages).length) storage.setItem(key, JSON.stringify(pages))
    else storage.removeItem?.(key)
  } catch { /* URL memory is optional. */ }
}

function canSelectRecipient(state: WebBroadcastState, site: WebChatSite): boolean {
  if (!state.retry) return true
  const result = resultForSite(state.results, site)
  return Boolean(state.retry.text && result && pendingOutcome(result))
}

function isSelected(state: WebBroadcastState, site: WebChatSite): boolean {
  if (!canSelectRecipient(state, site)) return false
  return state.retry ? state.retry.recipients.get(site.id) === site.url : !state.excluded.has(site.id)
}

function readWebBroadcast(sites: readonly WebChatSite[], key: string): WebBroadcastState {
  const empty: WebBroadcastState = { text: '', excluded: new Set(), results: new Map() }
  try {
    const saved = JSON.parse(browserStorage()?.getItem(key) ?? 'null')
    if (![1, 2, 3].includes(saved?.version) || typeof saved.text !== 'string') return empty
    const results = new Map<string, WebBroadcastOutcome>()
    const excluded = new Set<string>()
    const retryRecipients = new Map<string, string>()
    const retryText = saved.version >= 2 && typeof saved.retry?.text === 'string' && saved.retry.text.trim()
      ? saved.retry.text as string : undefined
    for (const {id, url, draftOnly} of sites) {
      // Older drafts recorded hidden sites as selected. Keep the content, require a fresh choice.
      const modeChanged = saved.version !== 3 || !Array.isArray(saved.draftOnly) || saved.draftOnly.includes(id) !== Boolean(draftOnly)
      if (modeChanged && saved.text.trim()) excluded.add(id)
      if (Array.isArray(saved.excluded) && saved.excluded.includes(id)) excluded.add(id)
      // A draft can outlive its website settings. Reusing a slot does not
      // grant the replacement URL the previous website's recipient choice.
      if (saved.text.trim() && (!Array.isArray(saved.draftRecipients) ||
        !saved.draftRecipients.some((item: any) => item?.id === id && item.url === url))) excluded.add(id)
      const outcome = Array.isArray(saved.results) && saved.results.find((item: any) => item?.id === id && item.url === url)
      if (!outcome || !Object.hasOwn(resultLabels, outcome.result?.status)) continue
      const {status, message} = outcome.result
      const result = typeof message === 'string' ? {status, message} : {status}
      results.set(id, {url, result})
      if (!modeChanged && retryText && canRetry(result) && Array.isArray(saved.retry?.ids) && saved.retry.ids.includes(id)) retryRecipients.set(id, url)
    }
    const hadRetry = saved.version === 1 ? Array.isArray(saved.retryIds) : Boolean(saved.retry)
    const recovery = hadRetry || [...results.values()].some(({result}) => pendingOutcome(result))
    if (!recovery) results.clear()
    // Version 1 allowed editing the same field that held retry text.
    return {text: saved.text, missingFiles: saved.hadFiles === true, excluded, results, ...(recovery && {retry: {text: retryText, recipients: retryRecipients}})}
  } catch { return empty }
}

function retryRecipients(state: WebBroadcastState, results: WebBroadcastState['results']) {
  if (!state.inFlight) return state.retry?.recipients ?? new Map<string, string>()
  return new Map([...state.inFlight.recipients].filter(([id, url]) => {
    const outcome = results.get(id)
    return outcome?.url === url && canRetry(outcome.result)
  }))
}

function saveWebBroadcast(state: WebBroadcastState, siteUrls: ReadonlyMap<string, string>, draftOnlyIds: ReadonlySet<string>, key: string): boolean {
  try {
    const storage = browserStorage()
    if (!storage) return false
    const results = new Map(state.results)
    // During a reload there is no way to know whether an outstanding guest clicked Send.
    for (const {id, url, draftOnly} of state.inFlight?.targets ?? []) {
      const outcome = results.get(id)
      if (!outcome) results.set(id, {url, result: unconfirmedDelivery(url, Boolean(draftOnly || state.files?.length))})
    }
    const recovering = state.inFlight ? [...results.values()].some(({result}) => pendingOutcome(result)) : Boolean(state.retry)
    storage.setItem(key, JSON.stringify({
      draftOnly: [...draftOnlyIds],
      hadFiles: Boolean(state.files?.length || state.missingFiles),
      version: 3,
      text: state.text,
      excluded: [...state.excluded],
      draftRecipients: state.text.trim() ? [...siteUrls].flatMap(([id, url]) =>
        state.excluded.has(id) ? [] : [{id, url}]) : undefined,
      results: (recovering ? [...results] : []).map(([id, outcome]) => ({id, ...outcome})),
      retry: recovering ? {text: state.inFlight?.text ?? state.retry?.text, ids: [...retryRecipients(state, results).keys()]} : undefined,
    }))
    return true
  } catch { return false }
}

export interface BrowserBridge {
  acquire(workspace: string): Promise<{ lease: string; partition: string }>
  release(lease: string): Promise<void>
  onOpenRequested(lease: string, listener: (url: string) => void): () => void
}

interface GuestElement {
  style: { display: string; width: string; height: string }
  setAttribute(name: string, value: string): void
  addEventListener(name: string, listener: (event: {
    isMainFrame?: boolean; isInPlace?: boolean; errorCode?: number; url?: string; validatedURL?: string
  }) => void): void
  loadURL(url: string): Promise<void>
  getURL?(): string
  executeJavaScript?(script: string): Promise<unknown>
  remove(): void
}

interface GuestViewport {
  ownerDocument: { createElement(name: 'webview'): GuestElement }
  appendChild(element: GuestElement): void
}

type Setter<T> = (value: T | ((previous: T) => T)) => void
interface ReactHost {
  createElement(type: any, props: any, ...children: any[]): any
  useState<T>(initial: T | (() => T)): [T, Setter<T>]
  useRef<T>(initial: T): { current: T }
  useEffect(effect: () => void | (() => void), deps: readonly unknown[]): void
}

/** The host owns guest isolation, navigation policy and browser partition lifetime. */
export function mountWebChatGuest(bridge: BrowserBridge, viewport: GuestViewport,
  destination: string, setState: (state: GuestState) => void, bindDispatch?: (dispatch?: GuestDispatch) => void,
  onNavigate?: (url: string) => void, initialUrl?: string): () => void {
  let closed = false
  let lease: string | undefined
  let guest: GuestElement | undefined
  let unsubscribe: (() => void) | undefined
  let attached = false
  let navigation = 0
  let pendingUrl: string | undefined
  let committedUrl: string | undefined
  let lastReadyUrl: string | undefined
  let status: GuestState = 'loading'
  let timeout: ReturnType<typeof setTimeout> | undefined

  function clearLoadingTimeout(): void {
    if (timeout === undefined) return
    clearTimeout(timeout)
    timeout = undefined
  }

  function updateStatus(value: GuestState): void {
    status = value
    if (value === 'loading') {
      timeout ??= setTimeout(() => {
        if (!attached) close()
        updateStatus('failed')
      }, 15_000)
    } else clearLoadingTimeout()
    setState(value)
  }

  function release(key: string): void {
    void Promise.resolve().then(() => bridge.release(key)).catch(() => {})
  }

  function close(): void {
    if (closed) return
    closed = true
    clearLoadingTimeout()
    bindDispatch?.()
    unsubscribe?.()
    guest?.remove()
    if (lease !== undefined) release(lease)
    lease = undefined
  }

  function startNavigation(url?: string): number {
    const request = ++navigation
    if (status === 'ready' && committedUrl) lastReadyUrl = committedUrl
    pendingUrl = url
    committedUrl = undefined
    clearLoadingTimeout()
    updateStatus('loading')
    return request
  }

  function navigate(url: string): void {
    const active = guest
    if (closed || !active) return
    const request = startNavigation(url)
    void Promise.resolve().then(() => closed || request !== navigation ? undefined : active.loadURL(url))
      .catch((error: unknown) => {
        if (closed || request !== navigation) return
        // A newer navigation may have cancelled this request. Main frame
        // events settle the current document, regardless of loadURL's result.
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_ABORTED') return
        updateStatus('failed')
      })
  }

  const url = browserLink(destination)
  if (!url) {
    close()
    updateStatus('failed')
    return close
  }
  updateStatus('loading')
  const dispatch: GuestDispatch = async (text, draftOnly, files) => {
    if (closed || status !== 'ready' || !guest?.getURL || !guest.executeJavaScript) {
      return { status: 'unavailable', message: '请等网页加载完成后重试。' }
    }
    let activeUrl: string
    try { activeUrl = guest.getURL() }
    catch { return { status: 'unavailable', message: '请等网页加载完成后重试。' } }
    if (!canDispatchWebChat(url, activeUrl)) {
      return { status: 'blocked', message: '请回到设置中的聊天网页。' }
    }
    const dispatchTimeout = 8_000
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        guest.executeJavaScript(buildWebChatDispatchScript(url, text, activeUrl, Date.now() + dispatchTimeout, draftOnly, files)),
        new Promise<undefined>(resolve => { deadline = setTimeout(() => resolve(undefined), dispatchTimeout) }),
      ]) as WebChatDispatchResult | undefined
      if (result && typeof result.status === 'string' && Object.hasOwn(resultLabels, result.status)) return result
    } catch { /* The guest may have navigated or closed while the script was running. */ }
    finally { if (deadline) clearTimeout(deadline) }
    return unconfirmedDelivery(url, Boolean(draftOnly || files?.length))
  }
  // Selecting files can take time. Never deliver to a different chat that
  // replaced the intended destination while the files were being read.
  dispatch.pinPage = () => {
    const request = navigation
    const page = () => {
      if (closed || status !== 'ready') return
      try { return guest?.getURL?.() } catch { return }
    }
    const expected = page()
    return () => Boolean(expected && request === navigation && page() === expected)
  }
  bindDispatch?.(dispatch)
  void Promise.resolve().then(() => bridge.acquire(storageIdentity)).then(reservation => {
    if (closed) {
      release(reservation.lease)
      return
    }
    lease = reservation.lease
    const element = viewport.ownerDocument.createElement('webview')
    guest = element
    element.setAttribute('data-sidebar-browser-frame', 'webview')
    element.setAttribute('name', reservation.lease)
    element.setAttribute('partition', reservation.partition)
    element.setAttribute('allowpopups', '')
    element.setAttribute('src', 'about:blank#' + reservation.lease)
    element.style.display = 'flex'
    element.style.width = '100%'
    element.style.height = '100%'
    unsubscribe = bridge.onOpenRequested(reservation.lease, (target) => {
      const next = browserLink(target)
      if (next) navigate(next)
    })
    element.addEventListener('dom-ready', () => {
      if (closed) return
      if (attached) {
        if (committedUrl && committedUrl === pendingUrl) updateStatus('ready')
        return
      }
      attached = true
      // The blank bootstrap page is ready. Give the actual page its own deadline.
      clearLoadingTimeout()
      // Restoring a page must never change the configured delivery policy.
      navigate(initialUrl && canDispatchWebChat(url, initialUrl) ? initialUrl : url)
    })
    element.addEventListener('did-fail-load', (event) => {
      if (closed || !event.isMainFrame || !pendingUrl || event.validatedURL !== pendingUrl) return
      if (event.errorCode === -3) {
        if (attached && status === 'loading' && !committedUrl && lastReadyUrl && guest?.getURL?.() === lastReadyUrl) {
          committedUrl = pendingUrl = lastReadyUrl
          updateStatus('ready')
        }
        return
      }
      updateStatus('failed')
    })
    element.addEventListener('did-start-navigation', (event) => {
      if (!closed && event.isMainFrame && !event.isInPlace) startNavigation(event.url)
    })
    element.addEventListener('did-redirect-navigation', (event) => {
      if (!closed && event.isMainFrame && !event.isInPlace) pendingUrl = event.url
    })
    element.addEventListener('did-navigate', (event) => {
      if (!closed && event.url === pendingUrl) {
        committedUrl = event.url
        if (event.url) onNavigate?.(event.url)
      }
    })
    element.addEventListener('did-navigate-in-page', (event) => {
      if (!closed && event.isMainFrame && committedUrl && committedUrl === pendingUrl) {
        navigation++
        committedUrl = pendingUrl = event.url
        if (event.url) onNavigate?.(event.url)
      }
    })
    element.addEventListener('render-process-gone', () => {
      if (closed) return
      close()
      updateStatus('failed')
    })
    viewport.appendChild(element)
  }).catch(() => {
    if (closed) return
    close()
    updateStatus('failed')
  })

  return close
}

export function createWebChatWorkbench(React: ReactHost, Modal?: any, sessionLabel: string | (() => string) = () => '会话',
  browserBridge?: () => BrowserBridge | undefined, localizeFeedback = (message: string) => message, scope?: string) {
  const storageKey = webBroadcastKey(scope)
  let disposed = false
  const h = React.createElement
  const BroadcastComposer = createBroadcastComposer(React)
  const SettingsOverlay = createSettingsOverlay(React, Modal)
  const WebChatSitesEditor = createWebChatSitesEditor(React)
  const button = (label: string, props: Record<string, unknown>, content: any = label) =>
    h('button', { type: 'button', className: css('button'), ...props }, content)
  const initialSites = readWebChatSettings().sites
  const draftOnlySites = (sites: readonly WebChatSite[]) => new Set(sites.filter(site => site.draftOnly).map(site => site.id))
  let draftOnlyIds = draftOnlySites(initialSites)
  let siteUrls = new Map(initialSites.map(site => [site.id, site.url]))
  let broadcastState = readWebBroadcast(initialSites, storageKey)
  const broadcastListeners = new Set<(state: WebBroadcastState) => void>()
  function publishBroadcast(state: WebBroadcastState): void {
    broadcastState = state
    for (const listener of broadcastListeners) listener(broadcastState)
  }
  function updateBroadcast(change: Partial<WebBroadcastState>): void {
    if (disposed) return
    const next = { ...broadcastState, ...change }
    if (next.results.size && !next.retry && !next.inFlight && (next.text.trim() || next.files?.length)) next.results = new Map()
    publishBroadcast({ ...next, unsaved: saveWebBroadcast(next, siteUrls, draftOnlyIds, storageKey) ? undefined : 'state' })
  }
  function updateSites(sites: readonly WebChatSite[]): void {
    if (disposed) return
    const nextModes = draftOnlySites(sites)
    const previousModes = draftOnlyIds
    const changed = (id: string) => nextModes.has(id) !== previousModes.has(id)
    const nextUrls = new Map(sites.map(site => [site.id, site.url]))
    const excluded = new Set([...broadcastState.excluded].filter(id =>
      nextUrls.has(id) && nextUrls.get(id) === siteUrls.get(id)))
    if (broadcastState.text.trim() || broadcastState.files?.length || broadcastState.missingFiles) {
      for (const [id, url] of nextUrls) if (siteUrls.get(id) !== url || changed(id)) excluded.add(id)
    }
    const retained = (recipients: ReadonlyMap<string, string>) => new Map([...recipients]
      .filter(([id, url]) => nextUrls.get(id) === url && !changed(id)))
    const {retry, inFlight} = broadcastState
    draftOnlyIds = nextModes
    siteUrls = nextUrls
    updateBroadcast({
      excluded,
      results: new Map([...broadcastState.results].filter(([id, {url}]) => siteUrls.get(id) === url)),
      ...(retry && {retry: {...retry, recipients: retained(retry.recipients)}}),
      ...(inFlight && {inFlight: {...inFlight, recipients: retained(inFlight.recipients)}}),
    })
  }

  function WebChatPane({ site, index, visible, dispatches, browser }: {
    site: WebChatSite; index: number; visible: boolean
    dispatches: Map<string, GuestDispatch>; browser: BrowserBridge
  }) {
    const { id, name, url } = site
    const viewport = React.useRef<GuestViewport | null>(null)
    const [attempt, setAttempt] = React.useState(0)
    const [status, setStatus] = React.useState<GuestState>('loading')
    React.useEffect(() => {
      if (!browser || !viewport.current) return
      return mountWebChatGuest(browser, viewport.current, url, setStatus, dispatch => {
        if (dispatch) dispatches.set(id, dispatch)
        else dispatches.delete(id)
      }, nextUrl => {
        if (!disposed && siteUrls.get(id) === url) rememberWebChatUrl(site, nextUrl, scope)
      }, attempt ? undefined : rememberedWebChatUrl(site, scope))
    }, [browser, id, url, attempt, dispatches])

    return h('article', {
      className: css('pane'), 'aria-label': name, hidden: !visible,
      style: { order: index, display: visible ? undefined : 'none' },
    },
    h('div', { className: css('conversation'), style: { minHeight: 0 } },
      (!browser || status === 'failed') && h('div', { className: css('panel'), role: 'status' },
        browser ? '网页加载失败' : '当前环境不支持内嵌浏览器',
        browser && button('重试', { onClick: () => setAttempt(value => value + 1) })),
      browser && status === 'loading' && h('div', { className: css('panel'), role: 'status' }, '正在打开网页…'),
      browser && h('div', { ref: viewport, 'data-multipane-web-guest': index,
        style: { flex: '1 1 0', minHeight: 0, minWidth: 0, position: 'relative', overflow: 'hidden' } })),
    )
  }

  function WebChatWorkbench({ onBack, projectMaterial, standalone }: {
    projectMaterial?: WebProjectMaterial
    onBack(): void; standalone?: boolean
  }) {
    const [settings, setSettings] = React.useState(readWebChatSettings)
    const allSites = settings.allSites === true
    const layout = allSites ? {...PRESETS[4], count: settings.sites.length, rows: 'none'}
      : PRESETS.find(preset => preset.id === settings.layout) ?? PRESETS[1]
    const [mounted, setMounted] = React.useState<ReadonlySet<string>>(() => new Set())
    const [settingsDraft, setSettingsDraft] = React.useState<WebChatSite[] | null>(null)
    const [discardSettings, setDiscardSettings] = React.useState(false)
    const [reviewSiteId, setReviewSiteId] = React.useState<string | undefined>(undefined)
    const [fileReview, setFileReview] = React.useState<{state: WebBroadcastState; targets: ReviewedTarget[]} | null>(null)
    const [clearConfirm, setClearConfirm] = React.useState(false)
    const [state, setBroadcastState] = React.useState(() => broadcastState)
    const {results, inFlight, retry} = state
    const text = retry?.text ?? inFlight?.text ?? state.text
    const sending = Boolean(inFlight)
    const [notice, setNotice] = React.useState('')
    const dispatches = React.useRef(new Map<string, GuestDispatch>())
    const browser = browserBridge?.()
    const header = useHeaderSize(React, Boolean(browser))
    const backLabel = standalone ? '关闭网页对话' : typeof sessionLabel === 'function' ? sessionLabel() : sessionLabel
    const back = () => button(backLabel, { onClick: onBack, title: standalone ? backLabel : `返回 ${backLabel}` })
    const positions = new Map(settings.sites.map((site, index) => [site.id, { site, index }]))
    const ordered = settings.windowOrder?.map(id => positions.get(id)!.site) ?? settings.sites
    const reviewSite = ordered.slice(layout.count).find(site => site.id === reviewSiteId)
    const visible = ordered.slice(0, layout.count)
    if (reviewSite) visible[visible.length - 1] = reviewSite
    const checked = (site: WebChatSite) => inFlight
      ? inFlight.targets.some(target => target.id === site.id && target.url === site.url)
      : isSelected(state, site)
    const selected = visible.filter(checked)
    const visiblePositions = new Map(visible.map((site, index) => [site.id, index]))
    const outcomes = settings.sites.flatMap(site => resultForSite(results, site) ?? [])
    const outcomesForDraft = new Set(settings.sites.filter(site => {
      const outcome = resultForSite(results,site)
      return outcome && pendingOutcome(outcome)
    }).map(site => site.id))
    const hiddenPendingSites = retry && !sending ? settings.sites.filter(site => {
      const result = resultForSite(results, site)
      return !visiblePositions.has(site.id) && result && pendingOutcome(result)
    }) : []
    const emptyTargets = !sending && text.trim() && !selected.length
    const feedback = !sending && retry && (!retry.text
      ? '原消息无法核对，请检查网页后编辑草稿。'
      : outcomes.some(needsReview) ? '原消息只读。确认没有发送后，再勾选网页重试。'
        : '原消息只读。编辑后需重新选择网页。')
    // Moving an attached Electron webview in the DOM detaches its guest.
    const renderOrder = new Set([...mounted, ...visible.map(site => site.id)])

    React.useEffect(() => {
      setMounted(previous => new Set([...previous, ...visible.map(site => site.id)]))
    }, [settings.sites, settings.windowOrder, layout.count, reviewSite])
    React.useEffect(() => {
      broadcastListeners.add(setBroadcastState)
      // Settings are shared. Another project may have edited the sites while this panel was closed.
      if (siteUrls.size !== settings.sites.length || settings.sites.some(site => siteUrls.get(site.id) !== site.url || draftOnlyIds.has(site.id) !== Boolean(site.draftOnly))) {
        updateSites(settings.sites)
      }
      setBroadcastState(broadcastState)
      return () => { broadcastListeners.delete(setBroadcastState) }
    }, [])

    function setRecipient(id: string, checked: boolean): void {
      const site = positions.get(id)?.site
      if (broadcastState.inFlight || !site || !canSelectRecipient(broadcastState, site)) return
      if (broadcastState.retry) {
        const next = new Map(broadcastState.retry.recipients)
        if (checked) next.set(id, site.url)
        else next.delete(id)
        updateBroadcast({retry: {...broadcastState.retry, recipients: next}})
        return
      }
      const excluded = new Set(broadcastState.excluded)
      if (checked) excluded.delete(id)
      else excluded.add(id)
      updateBroadcast({ excluded })
    }

    function openSettings(): void {
      setDiscardSettings(false)
      setSettingsDraft(settings.sites)
    }

    function closeSettings(): void {
      if (JSON.stringify(settingsDraft) !== JSON.stringify(settings.sites)) setDiscardSettings(true)
      else setSettingsDraft(null)
    }

    function draftExclusions(count = visible.length) {
      const excluded = new Set(broadcastState.excluded)
      for (const [index, site] of ordered.entries()) {
        if (index >= count || !visiblePositions.has(site.id)) excluded.add(site.id)
      }
      return excluded
    }

    function selectLayout(id: WebChatSettings['layout'], showAll = false): void {
      if (!retry && (text.trim() || state.files?.length || state.missingFiles)) {
        const count = showAll ? ordered.length : PRESETS.find(preset => preset.id === id)?.count
        updateBroadcast({excluded: draftExclusions(count)})
      }
      setReviewSiteId(undefined)
      setSettings({ ...settings, layout: id, allSites: showAll })
      try { saveWebChatSettings({ layout: id, allSites: showAll }); setNotice('') }
      catch { setNotice('布局已切换，但设置未能保存。') }
    }

    function chooseSite(index: number, id: string): void {
      if (broadcastState.inFlight || fileReview || !visible[index] || visible[index].id === id) return
      const order = ordered.map(site => site.id)
      const other = order.indexOf(id)
      if (other < 0) return
      // A temporary retry preview is not a permanent change to the layout.
      order[other] = order[index]
      order[index] = id
      if (!visiblePositions.has(id) && !retry && (text.trim() || state.files?.length)) setRecipient(id, false)
      setReviewSiteId(undefined)
      setSettings({ ...settings, windowOrder: order })
      try { saveWebChatSettings({ windowOrder: order }); setNotice('') }
      catch { setNotice('布局已切换，但设置未能保存。') }
    }

    function alreadyAppended(draft: string): boolean {
      return Boolean(projectMaterial && (draft === projectMaterial.text || draft.endsWith('\n\n' + projectMaterial.text)))
    }

    function appendProjectMaterial(): void {
      if (!projectMaterial || broadcastState.inFlight || broadcastState.retry) return
      const previous = broadcastState.text
      if (!alreadyAppended(previous)) {
        updateBroadcast({
          text: previous.trim() ? previous + '\n\n' + projectMaterial.text : projectMaterial.text,
          excluded: new Set(siteUrls.keys()),
        })
      }
      setClearConfirm(false)
      setNotice('请检查草稿，移除敏感信息后再选择收件网页。')
    }

    function switchToDraft(site: WebChatSite): void {
      if (broadcastState.inFlight) return
      try {
        const latest = readWebChatSettings()
        if (!latest.sites.some(item => item.id === site.id && item.url === site.url)) {
          setNotice('网站已变化，请重新打开网页对话。')
          return
        }
        const saved = saveWebChatSettings({sites:latest.sites.map(item => item.id === site.id ? {...item, draftOnly:true} : item)})
        setSettings(saved)
        updateSites(saved.sites)
        setNotice('已改为仅填入，请重新勾选此网站。')
      } catch { setNotice('网页设置未能保存，请重试。') }
    }

    async function broadcast(approved?: NonNullable<typeof fileReview>): Promise<void> {
      setClearConfirm(false)
      const original = broadcastState
      const message = original.retry ? original.retry.text : original.text
      if (disposed || !browser || original.inFlight || original.missingFiles || !message?.trim()) return
      const targets = visible.filter(site => siteUrls.get(site.id) === site.url && draftOnlyIds.has(site.id) === Boolean(site.draftOnly) && isSelected(original, site))
      if (!targets.length) return
      const pinned = approved?.targets ?? targets.map(site => {
        const dispatch = dispatches.current.get(site.id)
        return {site, dispatch, samePage: dispatch?.pinPage?.()}
      })
      if (original.files?.length && !approved) {
        setFileReview({state:original, targets:pinned})
        return
      }
      if (approved) {
        setFileReview(null)
        if (approved.state !== original || targets.length !== pinned.length || targets.some((site, index) =>
            site.id !== pinned[index].site.id || site.url !== pinned[index].site.url)) {
          setNotice('收件网页或附件已变化，请重新核对。')
          return
        }
      }
      const previous = new Map<string, WebBroadcastOutcome>(original.retry
        ? [...original.results].filter(([id, {url}]) => positions.get(id)?.site.url === url) : [])
      for (const site of targets) previous.delete(site.id)
      const pending: WebBroadcastState = {
        ...original, text: '', results: previous, unsaved: undefined,
        inFlight: {text: message, targets, recipients: original.retry?.recipients ?? new Map(targets.map(site => [site.id, site.url]))},
      }
      if (!saveWebBroadcast(pending, siteUrls, draftOnlyIds, storageKey)) {
        publishBroadcast({ ...original, unsaved: 'dispatch' })
        return
      }
      publishBroadcast(pending)
      setNotice('')
      // File contents stay in memory. Never resume a text-only retry of a file broadcast.
      let files: WebAttachment[]
      try {
        files = await Promise.all((original.files ?? []).map(async ({file}) => {
          const bytes = new Uint8Array(await file.arrayBuffer())
          let binary = ''
          for (let i = 0; i < bytes.length; i += 0x4000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x4000))
          return {name: file.name, type: file.type, data: globalThis.btoa(binary)}
        }))
      } catch {
        // Recipients may have changed while the File was being read.
        updateBroadcast({text: original.text, inFlight: undefined,
          results: new Map([...original.results].filter(([id, item]) => siteUrls.get(id) === item.url))})
        setNotice('读取附件失败，未向网页投递。')
        return
      }
      const completed = await Promise.all(pinned.map(async ({site, dispatch, samePage}): Promise<[string, WebBroadcastOutcome]> => {
        let result: WebChatDispatchResult
        try {
          const current = !disposed && dispatch === dispatches.current.get(site.id) && (!samePage || samePage()) &&
            siteUrls.get(site.id) === site.url && draftOnlyIds.has(site.id) === Boolean(site.draftOnly)
          result = current && dispatch ? await dispatch(message, site.draftOnly, files) : { status: 'unavailable', message: '请等网页加载完成后重试。' }
        } catch { result = unconfirmedDelivery(site.url, Boolean(site.draftOnly || files.length)) }
        const outcome: WebBroadcastOutcome = { url: site.url, result }
        const results = new Map(broadcastState.results)
        results.set(site.id, outcome)
        updateBroadcast({ results })
        return [site.id, outcome]
      }))
      const results = new Map([...previous, ...completed].filter(([id, {url}]) => siteUrls.get(id) === url))
      const keepDraft = [...results.values()].some(({result}) => pendingOutcome(result))
      // A removed target cannot carry its failure receipt into the new site list.
      if (!keepDraft && completed.some(([, {result}]) => pendingOutcome(result))) {
        updateBroadcast({text: message, files: original.files, excluded: new Set(siteUrls.keys()),
          results: new Map(), inFlight: undefined, retry: undefined})
        return
      }
      const retry = keepDraft ? {text: message, recipients: retryRecipients(broadcastState, results)} : undefined
      // Full receipts are needed only for recovery, to avoid sending twice.
      if (!keepDraft) {
        for (const [id, {result}] of results) if (result.status !== 'filled') results.delete(id)
      }
      updateBroadcast({ results, inFlight: undefined, retry, files: keepDraft ? original.files : undefined })
    }

    function startNewBroadcast(): void {
      if (disposed || broadcastState.inFlight || !broadcastState.retry) return
      setClearConfirm(false)
      const next = {...broadcastState, text: broadcastState.retry.text ?? broadcastState.text,
        results: new Map<string, WebBroadcastOutcome>(), retry: undefined,
        excluded: new Set(settings.sites.map(site => site.id)), unsaved: undefined}
      if (!saveWebBroadcast(next, siteUrls, draftOnlyIds, storageKey)) {
        setNotice('新广播未能保存。原消息和投递状态已保留。')
        return
      }
      setNotice('')
      publishBroadcast(next)
    }

    function windowControl(index: number) {
      const site = visible[index]
      const result = site && resultForSite(results, site)
      const deliveryMessage = result?.message ? localizeFeedback(result.message) : undefined
      const canSend = site && !site.draftOnly && getWebChatAdapter(site.url).autoSend
      const label = `窗口 ${index + 1} 网站`
      return h('div', { key: index, className: 'dsh-web-chat__window', role: 'group', 'aria-label': `窗口 ${index + 1}` },
        h('div', { className: 'dsh-web-chat__picker' },
          h('label', { title: site && `选中 ${site.name} 作为广播对象` },
            h('input', { type: 'checkbox', className: css('checkbox'), checked: Boolean(site && checked(site)),
              disabled: !site || sending || !canSelectRecipient(state, site),
              'aria-label': site ? `选中 ${site.name} 作为广播对象` : `窗口 ${index + 1}`,
              onChange: (event: any) => site && setRecipient(site.id, event.currentTarget.checked) }),
            h('span', { 'aria-hidden': true }, String(index + 1))),
          h('select', { 'aria-label': label, value: site?.id ?? '', title: site?.url, disabled: sending || Boolean(fileReview),
            onChange: (event: any) => site ? chooseSite(index, event.currentTarget.value) : openSettings() },
            ...(site ? settings.sites.map(item => h('option', { key: item.id, value: item.id, title: item.url }, item.name))
              : [h('option', { key: 'empty', value: '', disabled: true }, '选择网站'),
                 h('option', { key: 'add', value: 'add' }, '添加网站')]))),
        result && (!sending || pendingOutcome(result))
          ? h('span', { className: 'dsh-web-chat__pane-status', role: 'status', 'data-status': result.status, title: deliveryMessage || resultLabels[result.status] },
            resultLabels[result.status], deliveryMessage && ` · ${deliveryMessage}`)
          : null,
        !sending && canSend && outcomesForDraft.has(site.id) && button('改为仅填入', {
          onClick: () => switchToDraft(site), 'aria-label': `将 ${site.name} 改为仅填入草稿` }))
    }

    // Keep the selectors together. On smaller screens they occupy a row of their own.
    const controlWidth = layout.count * 120 // 116px per selector plus the gap
    const toolbarWidth = projectMaterial ? 380 : 260
    const stacked = header.width < controlWidth + toolbarWidth
    const compact = header.width < 680 || (!stacked && header.width < controlWidth + toolbarWidth + 190)

    if (!browser) return h('section', { className: 'dsh-multipane', 'aria-label': '网页对话工作台' },
      h('div', { className: css('panel') }, h('p', { role: 'status' }, '当前环境不支持内嵌浏览器'), back()))

    return h('section', { className: 'dsh-multipane', 'aria-label': '网页对话工作台' },
      h('header', { className: css('header') + ' dsh-web-chat__header', ref: header.ref, 'data-narrow': compact || undefined,
        'data-stacked': stacked || undefined },
        h('div', { className: css('header-leading') },
          h('h1', { className: css('title') }, '网页对话'),
          compact ? compactLayouts(h, layout.id, sending, [
            ...MULTI_WINDOW_PRESETS.map(preset => ({label: `${preset.label}布局`, run: () => selectLayout(preset.id)})),
            ...((settings.sites.length > 6 || allSites) ? [{label: '全部网站', run: () => selectLayout(settings.layout, !allSites)}] : []),
          ]) : h('div', { className: css('layout'), role: 'group', 'aria-label': '窗口布局' },
            ...MULTI_WINDOW_PRESETS.map(preset => button(`${preset.label}布局`, {
              key: preset.id, title: preset.label, 'aria-label': `${preset.label}布局`,
              'aria-pressed': !allSites && preset.id === layout.id, disabled: sending,
              onClick: () => selectLayout(preset.id),
            }, layoutIcon(h, preset.id))),
            (settings.sites.length > 6 || allSites) && button('全部网站', {className:css('button')+' dsh-web-chat__all-sites', disabled: sending, 'aria-pressed': allSites,
              onClick: () => selectLayout(settings.layout, !allSites)})),
        ),
        layout.count > 0 && h('div', { className: 'dsh-web-chat__windows', role: 'group', 'aria-label': '网页窗口' },
          ...Array.from({length: layout.count}, (_, index) => windowControl(index))),
        h('div', { className: css('toolbar') },
          projectMaterial && button(projectMaterial.kind === 'results' ? '附上评审材料' : '附上项目草稿', {
            onClick: appendProjectMaterial,
            disabled: sending || Boolean(retry) || alreadyAppended(text),
            title: '仅追加文字到本机网页草稿，请检查内容并重新选择收件网页。',
          }),
          button('设置', { onClick: openSettings, disabled: sending }),
          back()),
      ),
      fileReview && h(SettingsOverlay, {onClose: () => setFileReview(null), title:'核对网页附件', selection:true},
        h('section',{className:'dsh-comparison__dialog-frame'},
          dialogHeading(h,'transfer','核对网页附件',() => setFileReview(null)),
          h('div',{className:'dsh-comparison__dialog-body'},
            h('p',null,'网页可能立即上传文件。消息仍需在各网站手动发送。'),
            h('section',{className:'dsh-comparison__dialog-group'}, h('strong',null,'收件网页'),
              ...fileReview.targets.map(({site}) => h('div',{key:site.id,className:'dsh-web-chat__review-row'},site.name,h('code',null,new URL(site.url).host)))),
            h('section',{className:'dsh-comparison__dialog-group'}, h('strong',null,'将添加的附件'),
              ...fileReview.state.files!.map(({file},i) => h('div',{key:i,className:'dsh-web-chat__review-row'},file.name,h('code',null,Math.ceil(file.size/1024),' KB'))))),
          h('footer',{className:'dsh-comparison__dialog-footer'},
            button('返回编辑',{className:css('button')+' dsh-comparison__dialog-button', onClick:()=>setFileReview(null)}),
            button('确认添加附件',{onClick:()=>{void broadcast(fileReview)},disabled:sending,
              className:css('button')+' '+css('button--primary')+' dsh-comparison__dialog-button'})))),
      settingsDraft && h(SettingsOverlay, { onClose: closeSettings, title: '网页对话设置', compact: true },
        h('section', { className: 'dsh-comparison__settings', 'aria-label': '网页对话设置' },
          h('header', { className: 'dsh-comparison__settings-heading' }, h('h2', null, '网页对话'),
            button('关闭设置', { className: css('button') + ' ' + css('button--icon'),
              'aria-label': '关闭设置', title: '关闭设置', onClick: closeSettings }, '×')),
          h(WebChatSitesEditor, { value: settingsDraft, onChange: setSettingsDraft, onCancel: closeSettings,
            discard: discardSettings ? { onDiscard: () => setSettingsDraft(null), onKeepEditing: () => setDiscardSettings(false) } : undefined,
            onSave: (saved: WebChatSettings) => {
              setSettings(saved)
              setSettingsDraft(null)
              setReviewSiteId(undefined)
              updateSites(saved.sites)
            } }))),
      h('div', {
        className: css('grid') + ' dsh-web-chat__grid', 'data-layout': layout.id,
        style: { '--qask-columns': layout.columns, '--qask-rows': layout.rows },
      }, ...Array.from(renderOrder, id => {
        const position = positions.get(id)
        if (!position) return null
        const { site } = position
        const index = visiblePositions.get(id)
        return h(WebChatPane, { key: id, site, index: index ?? position.index, visible: index !== undefined, browser,
          dispatches: dispatches.current })
      }),
      ...Array.from({ length: layout.count - visible.length }, (_, index) =>
        h('article', { key: `blank-${index}`, className: css('pane'), style: { order: visible.length + index } },
          h('div', { className: css('empty') }, button('添加网站', { onClick: openSettings, disabled: sending }))))),
      h('footer', { className: css('footer') },
        state.missingFiles && h('div', {role: 'alert'}, retry ? '附件需要重新选择。请先核对网页，再点「编辑草稿」。' : '附件未保存在本机。请核对网页后重新添加附件或移除附件。'),
        Boolean(state.files?.length) && h('div', {role: 'status'}, '所选网页可能立即上传附件，请先核对文件和收件网页。消息需在网页内手动发送。'),
        (state.missingFiles || Boolean(state.files?.length)) && !retry && button('移除网页附件', {disabled: sending,
          onClick: () => updateBroadcast({files: undefined, missingFiles: false, excluded: new Set(siteUrls.keys())})}),
        notice && h('div', { className: css('alert'), role: 'status' }, notice),
        state.unsaved && h('div', { className: css('alert'), role: 'status' }, state.unsaved === 'dispatch'
          ? '广播记录未能保存，本次没有投递。草稿已保留，请重试。'
          : '广播状态未能保存。重载前请核对发送情况。'),
        !retry && emptyTargets && h('div', { className: 'dsh-web-chat__feedback', role: 'status' },
          visible.length ? '请选择要发送的网页。' : '请先添加网站。'),
        (reviewSite || hiddenPendingSites.length > 0) && h('div', {
          className: 'dsh-web-chat__recovery-actions' + (hiddenPendingSites.length > 0 ? ' dsh-web-chat__recovery-actions--note' : '') },
          hiddenPendingSites.length > 0 && h('span', null, '布局外还有待处理网页'),
          ...hiddenPendingSites.map(site => button(`查看 ${site.name}`, {key: site.id, onClick: () => setReviewSiteId(site.id)})),
          reviewSite && button('恢复网页布局', {onClick: () => setReviewSiteId(undefined), disabled: sending})),
        !sending && retry && h('div', { className: 'dsh-web-chat__recovery-actions' },
          h('span', {role: 'status'}, clearConfirm ? '放弃原消息和重试记录？' : feedback),
          ...(clearConfirm ? [
            button('取消', {key: 'cancel-clear', onClick: () => setClearConfirm(false)}),
            button('确认清空', {key: 'confirm-clear', className: css('button') + ' dsh-web-chat__clear',
              onClick: () => {
                if (!broadcastState.retry || broadcastState.inFlight) return
                setClearConfirm(false)
                setNotice('')
                updateBroadcast({text: '', results: new Map(), retry: undefined, files: undefined, missingFiles: false})
              }}),
          ] : [
            button('编辑草稿', {key: 'edit', onClick: startNewBroadcast, title: '保留草稿并重新选择收件网页',
              className: css('button') + ' ' + css('button--primary')}),
            button('放弃草稿', {key: 'clear', onClick: () => setClearConfirm(true)}),
          ])),
        h(BroadcastComposer, {
          textOnly: true, allowAttachments: true, audienceLabel: '网页', text, files: state.files ?? [], busy: sending,
          onFilesChange: (files: BroadcastFile[]) => {
            if (broadcastState.inFlight || broadcastState.retry) return
            if (files.reduce((size, item) => size + item.file.size, 0) > 10 * 1024 * 1024) {
              setNotice('网页附件合计最多 10 MB，请减少文件后重试。')
              return
            }
            setNotice('')
            updateBroadcast({files, missingFiles: false, excluded: new Set(siteUrls.keys())})
          },
          readOnly: Boolean(retry), sendLabel: retry ? '重试原消息' : state.files?.length ? '填入并添加附件' : undefined,
          recipients: visible.map(site => ({ id: site.id, title: site.name, disabled: !canSelectRecipient(state, site),
            delivery: !sending && text.trim() && checked(site) &&
              (state.files?.length || site.draftOnly || !getWebChatAdapter(site.url).autoSend) ? '手动发送' : undefined })),
          selectedPaneIds: selected.map(site => site.id), onSelectRecipient: setRecipient,
          sendBlocked: state.missingFiles ? '请重新添加附件' : state.files?.length && !text.trim() ? '请填写附件说明' : retry && !retry.text ? '无法核对原消息' : emptyTargets ? '没有选中的网页' : undefined,
          onTextChange: (text: string) => {
            if (text !== broadcastState.text) { setClearConfirm(false); setNotice('') }
            if (!broadcastState.inFlight && !broadcastState.retry && text !== broadcastState.text) {
              const firstText = !broadcastState.text.trim() && text.trim()
              updateBroadcast(firstText ? {text, excluded: draftExclusions()} : {text})
            }
          },
          onSend: () => { void broadcast() },
        })),
    )
  }
  function dispose() {
    disposed = true
    publishBroadcast({text: '', excluded: new Set(), results: new Map()})
    broadcastListeners.clear()
  }
  function hasDraft() {
    const state = broadcastState
    return Boolean(state.text.trim() || state.files?.length || state.missingFiles || state.retry || state.inFlight)
  }
  return Object.assign(WebChatWorkbench, { updateSites, dispose, hasDraft })
}
