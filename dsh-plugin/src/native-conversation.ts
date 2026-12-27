/** Mount the Host's conversation factory inside a controller-owned Session scope. */
import type { SessionModelPicker } from './session-model-picker.js'
import { browserLink } from '../../workbench-ui/src/adapters.js'

export const NATIVE_SLOT_CHILDREN = {
  'multipane.session-anchor': { kind: 'single', scope: 'session' },
} as const

const CONVERSATION_FACTORY = 'conversation.content'
const OPEN_TIMEOUT_MS = 20_000
const MODEL_TIMEOUT_MS = 35_000
const MODEL_UNAVAILABLE = '当前 DSH 无法加载此布局的原生模型选择。'

interface ReactHost {
  createElement(type: any, props: any, ...children: any[]): any
  useState<T>(value: T): [T, (value: T | ((previous: T) => T)) => void]
  useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void
}

interface SessionReference {
  readonly sessionId: string
  readonly ready: Promise<unknown>
  release(): void
}

interface Sessions {
  refresh?(): Promise<void>
  list?: {
    getSnapshot(): {byId?: Record<string, unknown>}
    subscribe(listener: () => void): () => void
  }
  retain(id: string, options: { source: string; facets: { conversation: true } }): SessionReference
}

// DSH may drop a disposed live session from the desktop catalog while
// its persisted log is still available. Only ask DSH to discover it again.
export function unknownSession(error: unknown, id: string): boolean {
  return (error instanceof Error ? error.message : String(error)) === 'sessions.retain: unknown session ' + id
}

export interface NativeConversationKit {
  SessionProvider?: (props: any) => any
  renderFactorySlot?: (name: string, props: object, options?: { fallback: any }) => any
}

interface NativeConversationProps extends NativeConversationKit {
  sessionId: string
  active?: boolean
  fallback?: any
  layoutManaged?: boolean
  modelRestoreFailure?: 'unavailable' | 'temporary'
  taskModelManaged?: boolean
  historyOnly?: boolean
  onReady?(): void
  nativeLinkSidebar?: boolean
}

interface NativeSidebar {
  opensWebInSidebar(): boolean
  select(sessionId: string): boolean
  afterSelection(sessionId: string, run: () => void): void
}

type TaskModel = Awaited<ReturnType<SessionModelPicker['readTaskModel']>>

type Retention =
  | { phase: 'opening' }
  | { phase: 'refreshing' }
  | { phase: 'open'; reference: SessionReference; model: 'history' | 'loading' | 'unavailable' | 'ready'; retryModel?: () => void }
  | { phase: 'failed'; message: string }

const conversationFrame = {
  display: 'flex',
  flex: '1 1 0%',
  flexDirection: 'column',
  minHeight: 0,
  minWidth: 0,
  overflow: 'hidden',
}

function nativeLink(event: MouseEvent | KeyboardEvent): { element: HTMLElement; web: boolean } | undefined {
  if (event.defaultPrevented) return
  const element = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('a[href], button')
  if (!element?.closest('[data-chat-flow]') || !(event.currentTarget as HTMLElement)?.contains(element)) return
  if (element.matches('a[href][target="_blank"]:not([download])') && browserLink(element.getAttribute('href'))) {
    return { element, web: true }
  }
  // DSH marks keyboard-accessible Markdown targets with explicit tab stops.
  // Exclude toolbar, code block and inline reference controls.
  if (element.closest('[data-text-interaction-source]') &&
      element.matches('button[type="button"][tabindex="0"]:not([data-ref-chip]):not([aria-expanded]):not([aria-pressed])') &&
      !element.closest('pre, [role="toolbar"], [role="menu"]')) {
    return { element, web: false }
  }
}

export function createNativeConversation(React: ReactHost, sessions: Sessions | undefined, layoutModels?: SessionModelPicker,
  sidebar?: NativeSidebar, preserveDraft?: (sessionId: string) => boolean, onTranscriptOpen?: (id: string) => void) {
  const h = React.createElement
  const replaying = new WeakSet<HTMLElement>()

  function routeLink(event: MouseEvent, sessionId: string): void {
    if (!sidebar || event.button !== 0) return
    const link = nativeLink(event)
    if (!link || replaying.has(link.element)) return
    if (link.web && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !sidebar.opensWebInSidebar())) return
    event.preventDefault()
    event.stopPropagation()
    sidebar.afterSelection(sessionId, () => {
      if (!link.element.isConnected) return
      // Execute DSH's own Markdown handler after its sidebar belongs to this pane.
      // Its closure carries the original file path, line, attachment and viewer type.
      replaying.add(link.element)
      try { link.element.click() } finally { replaying.delete(link.element) }
    })
  }

  function routeLinkMenu(event: MouseEvent | KeyboardEvent, sessionId: string): void {
    if (event.type === 'keydown') {
      const key = event as KeyboardEvent
      if (key.repeat || key.altKey || key.ctrlKey || key.metaKey ||
          !(key.key === 'ContextMenu' || (key.shiftKey && key.key === 'F10'))) return
    }
    if (nativeLink(event)) sidebar?.select(sessionId)
  }

  function NativeConversation(props: NativeConversationProps): any {
    if (props.active === false) return null
    if (!props.sessionId || typeof sessions?.retain !== 'function'
      || typeof props.SessionProvider !== 'function' || typeof props.renderFactorySlot !== 'function') {
      return props.fallback ?? h('p', { role: 'status' }, '此 DSH 版本无法嵌入原生对话。')
    }
    // A changed session ID remounts the retention effect before a new scope renders.
    return h(RetainedConversation, {
      ...props, key: props.sessionId, sessions,
    })
  }

  function RetainedConversation({
    sessions, sessionId, SessionProvider, renderFactorySlot, fallback, layoutManaged, modelRestoreFailure, taskModelManaged, historyOnly = false, onReady,
    nativeLinkSidebar,
  }: NativeConversationProps & Required<NativeConversationKit> & { sessions: Sessions }): any {
    const [retention, setRetention] = React.useState<Retention>({ phase: 'opening' })
    const [attempt, setAttempt] = React.useState(0)
    React.useEffect(() => {
      let reference: SessionReference | undefined
      let releaseModels: (() => void) | undefined
      let live = true
      let conversationReady = false
      let openTimeout: ReturnType<typeof setTimeout> | undefined
      let modelTimeout: ReturnType<typeof setTimeout> | undefined
      let modelRequest: AbortController | undefined
      let taskModel: TaskModel | 'loading' | undefined
      const release = () => {
        const held = reference
        reference = undefined
        clearTimeout(openTimeout)
        clearTimeout(modelTimeout)
        modelRequest?.abort()
        releaseModels?.()
        releaseModels = undefined
        held?.release()
      }
      const fail = (error: unknown) => {
        if (!live) return
        live = false
        release()
        setRetention({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
      }
      setRetention({ phase: 'opening' })
      openTimeout = setTimeout(() => fail(new Error('打开会话超时。')), OPEN_TIMEOUT_MS)
      function acquire() {
        // Retain the transcript for this view, without claiming DSH mainView focus.
        const retained = sessions.retain(sessionId, { source: 'multipane', facets: { conversation: true } })
        reference = retained
        if (retained.sessionId !== sessionId) throw new Error('宿主返回了不匹配的会话。')
        const open = () => {
          if (!live || !conversationReady) return
          if (historyOnly) {
            setRetention({ phase: 'open', reference: retained, model: 'history' })
            return
          }
          const retryModel = taskModelManaged ? loadTaskModel : undefined
          if (taskModel === 'loading') {
            setRetention({ phase: 'open', reference: retained, model: 'loading' })
            return
          }
          let model: 'ready' | 'unavailable' = 'ready'
          try {
            if (taskModelManaged && typeof taskModel?.managed !== 'boolean') throw new Error(MODEL_UNAVAILABLE)
            if (taskModel?.managed || (layoutManaged && !taskModelManaged)) {
              if (!layoutModels) throw new Error(MODEL_UNAVAILABLE)
              releaseModels = layoutModels.retain(sessionId, taskModel || undefined, modelRestoreFailure)
            }
          } catch {
            model = 'unavailable'
          }
          setRetention({ phase: 'open', reference: retained, model, retryModel })
        }
        function loadTaskModel() {
          if (!live || modelRequest) return
          const request = new AbortController()
          modelRequest = request
          taskModel = 'loading'
          open()
          const complete = (selection?: TaskModel) => {
            if (!live || modelRequest !== request) return
            clearTimeout(modelTimeout)
            modelRequest = undefined
            taskModel = selection
            open()
          }
          modelTimeout = setTimeout(() => {
            complete()
            request.abort()
          }, MODEL_TIMEOUT_MS)
          void Promise.resolve().then(() => {
            request.signal.throwIfAborted()
            return layoutModels?.readTaskModel(sessionId, request.signal)
          }).then(complete, () => complete())
        }
        if (taskModelManaged && !historyOnly) loadTaskModel()
        void retained.ready.then(() => {
          clearTimeout(openTimeout)
          conversationReady = true
          open()
        }, fail)
      }
      try {
        acquire()
      } catch (error) {
        if (!reference && unknownSession(error, sessionId) && typeof sessions.refresh === 'function') {
          setRetention({phase:'refreshing'})
          // The host shares an in-flight refresh across panes. Do not retry a
          // different ID, create a session, or open a scope after unmount.
          void Promise.resolve().then(async () => {
            if (!live) return
            await sessions.refresh!()
            if (live) acquire()
          }).catch(fail)
        } else fail(error)
      }
      return () => {
        live = false
        try {
          if (conversationReady && reference && !historyOnly) preserveDraft?.(sessionId)
        } finally {
          release()
        }
      }
    }, [sessions, sessionId, attempt, layoutManaged, modelRestoreFailure, taskModelManaged, historyOnly])
    React.useEffect(() => {
      if (!historyOnly && retention.phase === 'open' && retention.model === 'ready') onTranscriptOpen?.(sessionId)
    }, [retention, historyOnly, sessionId])
    React.useEffect(() => {
      if (!historyOnly && retention.phase === 'open' && retention.model === 'ready') onReady?.()
    }, [retention, historyOnly, onReady])

    const missing = retention.phase === 'failed' && unknownSession(retention.message, sessionId)
    React.useEffect(() => {
      const list = sessions.list
      if (!missing || !list?.subscribe || !list.getSnapshot) return
      // A late session/created publication can arrive after the baseline read.
      let seen = Boolean(list.getSnapshot().byId?.[sessionId])
      return list.subscribe(() => {
        if (!seen && list.getSnapshot().byId?.[sessionId]) {
          seen = true
          setAttempt(previous => previous + 1)
        }
      })
    }, [missing, sessions, sessionId])
    if (retention.phase === 'opening' || retention.phase === 'refreshing') {
      return h('p', {role:'status',className:'dsh-qask-session-loading'},
        retention.phase === 'refreshing' ? '正在重新连接原会话…' : '正在打开会话…')
    }
    if (retention.phase === 'failed') {
      return h('div', {className:'dsh-qask-session-recovery'},
        h('div', {className:'dsh-qask-session-message', role:'status'},
          h('strong', null, missing ? '原会话暂未连接' : '暂时无法打开会话'),
          h('span', null, '重试会重新连接原会话，不会新建对话。')),
        h('button', {type:'button', className:'dsh-multipane__button dsh-multipane__button--primary',
          onClick: () => setAttempt(previous => previous + 1)}, '重试'),
        fallback,
        h('details', null, h('summary', null, '技术详情'), h('code', null, retention.message)))
    }
    const captureMenu = nativeLinkSidebar ? (event: MouseEvent | KeyboardEvent) => routeLinkMenu(event, sessionId) : undefined
    return h('div', { style: conversationFrame, 'data-multipane-native-conversation': sessionId,
      'data-multipane-history-only': historyOnly || retention.model !== 'ready' || undefined,
      onClickCapture: nativeLinkSidebar ? (event: MouseEvent) => routeLink(event, sessionId) : undefined,
      onContextMenuCapture: captureMenu, onKeyDownCapture: captureMenu,
    },
      h(SessionProvider, { session: retention.reference },
        renderFactorySlot(CONVERSATION_FACTORY, { variant: 'embedded', phase: 'active', hero: false }, {
          fallback: fallback ?? h('p', { role: 'status' }, 'DSH 原生对话暂不可用。'),
        })),
      !historyOnly && retention.model === 'unavailable' && h('div', { role: 'status' },
        h('p', null, MODEL_UNAVAILABLE),
        h('button', { type: 'button', onClick: retention.retryModel ?? (() => setAttempt((previous) => previous + 1)) }, '重试'),
      ),
      !historyOnly && retention.model === 'loading' && h('p', { role: 'status' }, '正在读取窗口模型…'),
    )
  }

  return NativeConversation
}
