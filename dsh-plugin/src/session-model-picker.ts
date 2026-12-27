import { translateMessage } from './locale.js'
import type { ComparisonModel } from '../../workbench-core/src/comparison-types.js'

type Stop = () => void
interface Observable<T> {
  getSnapshot(): T
  subscribe(notify: Stop): Stop
}
type ModelState = {
  current: ComparisonModel | null
  routable: boolean | null
  retainedEffort?: string
  groups?: readonly { id: string; models: readonly {id: string}[] }[]
  status?: string
  pending?: ComparisonModel | null
  error?: string | null
}
type Reply = {ok: true; value: undefined} | {ok: false; error: {code: string; message: string}}
type RestoreFailure = 'unavailable' | 'temporary'
type TaskModel = {managed: boolean; model?: ComparisonModel}
type Projection = Observable<{next?: ComparisonModel | null} | undefined>
type Selection = (id: string, selection: ComparisonModel) => Promise<unknown>
export interface ModelActions {
  selectModel: Selection
  selectTaskModel: Selection
  readTaskModel(id: string, signal: AbortSignal): Promise<TaskModel>
}
export interface SessionModelPicker {
  dispose(): void
  retain(id: string, task?: TaskModel, failure?: RestoreFailure): Stop
  readTaskModel: ModelActions['readTaskModel']
}
type Seat = {directory: Observable<ModelState>; select(choice: ComparisonModel): Promise<Reply>}

// Only the native catalog is shared. The visible choice, pending write and
// failure are owned by the mounted workbench Session, never the host store.
export function createSessionModelSeat(id: string, catalog: Observable<ModelState>, projected: Projection,
  write: Selection, task?: TaskModel): Seat {
  const listeners = new Set<Stop>()
  let selected = task?.model
  let lastProjection = projected.getSnapshot()?.next
  function readProjection() {
    const next = projected.getSnapshot()?.next
    // Ignore the inherited cut at mount. Later explicit changes from another
    // DSH view must supersede the last acknowledged workbench selection.
    if (next && (next.provider !== lastProjection?.provider || next.model !== lastProjection?.model ||
        next.reasoningEffort !== lastProjection?.reasoningEffort)) selected = next
    lastProjection = next
    return selected ?? (task ? null : next ?? null)
  }
  let pending: ComparisonModel | undefined
  let failure: string | undefined
  let cached: ModelState | undefined
  function invalidate() {
    cached = undefined
    for (const listener of listeners) listener()
  }
  const directory = {
    subscribe(listener: Stop) {
      listeners.add(listener)
      const offCatalog = catalog.subscribe(listener)
      const offChoice = projected.subscribe(listener)
      return () => { listeners.delete(listener); offCatalog(); offChoice() }
    },
    getSnapshot() {
      const base = catalog.getSnapshot()
      const current = readProjection()
      if (cached && lastBase === base && lastChoice === current) return cached
      lastBase = base
      lastChoice = current
      const {retainedEffort, ...snapshot} = base
      const same = current && current.provider === base.current?.provider && current.model === base.current?.model
      const routable = current === null ? null : same ? base.routable :
        base.groups?.some(g => g.id === current.provider && g.models.some(m => m.id === current.model)) ?? null
      return cached = {...snapshot, current, routable,
        ...(same && retainedEffort && current.reasoningEffort === base.current?.reasoningEffort ? {retainedEffort} : {}),
        ...(pending ? {pending, status: 'selecting'} : failure ? {pending: null, status: 'error', error: failure} : {})}
    },
  }
  let lastBase: ModelState | undefined
  let lastChoice: ComparisonModel | null | undefined
  return {
    directory,
    async select(choice) {
      if (pending) return {ok: false, error: {code: 'busy', message: translateMessage('正在切换模型…')}}
      pending = choice
      failure = undefined
      invalidate()
      try {
        await write(id, choice)
        lastProjection = projected.getSnapshot()?.next
        selected = choice
        return {ok: true, value: undefined}
      } catch (cause) {
        const code = (cause as {code?: unknown})?.code
        const error = {code: typeof code === 'string' ? code : 'selection-failed',
          message: cause instanceof Error ? cause.message : String(cause)}
        failure = error.code + ': ' + error.message
        return {ok: false, error}
      } finally {
        pending = undefined
        invalidate()
      }
    },
  }
}

const modelSlot = 'conversation.input.model'
const localSlot = (key: string) => 'multipane.' + key
type SlotEntry = {
  component: unknown
  locale?: string
  options: {priority?: number; id?: string; key?: string; order?: number}
  inject?: (id: string) => {directory: Observable<ModelState>}
  children?: Record<string, object>
  store?: unknown
}
type Block = {reason: string}
interface ComposerBlocks {
  set(id: string, block: Block | undefined): void
  storeFor(id: string): Observable<Block | undefined>
}

// DSH keeps the native model button live while a composer block prevents
// Enter, click and retry. Do not clear a block owned by another plugin.
function bindComposer(blocks: ComposerBlocks, id: string, directory: Seat['directory'], failure?: RestoreFailure): Stop {
  const store = blocks.storeFor(id)
  const missing = {reason: failure === 'unavailable' ? translateMessage('上次的模型配置不可用，请重新选择')
    : failure === 'temporary' ? translateMessage('未能验证上次的模型，请重新选择')
    : translateMessage('请先在此窗口选择模型')}
  const saving = {reason: translateMessage('正在切换模型…')}
  let owned: Block | undefined
  let writing = false
  const update = () => {
    if (writing) return
    const current = store.getSnapshot()
    if (current && current !== owned) return
    const model = directory.getSnapshot()
    const block = model.pending ? saving : model.current ? undefined : missing
    if (current === block) return
    writing = true
    try {
      blocks.set(id, block)
      owned = block ? store.getSnapshot() : undefined
    } finally { writing = false }
  }
  const offModel = directory.subscribe(update)
  const offBlock = store.subscribe(update)
  const release = () => {
    offModel()
    offBlock()
    if (owned && store.getSnapshot() === owned) blocks.set(id, undefined)
  }
  try { update() } catch (error) { release(); throw error }
  return release
}

interface ModelHost {
  conversation: {blocks: ComposerBlocks}
  slots: {
    entriesOfSlot(key: string): SlotEntry[]
    register(options: object, component: unknown): Stop
    subscribe(key: string, refresh: Stop): Stop
  }
  sessions: {binding(id: string): {session: {projections: {faceOf(key: 'modelSelection'): Projection}}} | undefined}
}
type ReactHost = {
  createElement(component: any, props: any): any
  useSyncExternalStore<T>(subscribe: (listener: Stop) => Stop, snapshot: () => T): T
}

/** Compose DSH's original model control through the public slot registry.
 * The original control and directory remain untouched, including on disposal.
 * The model label, extra options and detail panes keep their own injections. */
export function createSessionModelPicker(React: ReactHost, host: ModelHost, actions: ModelActions): SessionModelPicker {
  const seats = new Map<string, {seat: Seat; task: boolean; users: number; release: Stop}>()
  const changed = new Set<Stop>()
  const subscribe = (fn: Stop) => { changed.add(fn); return () => { changed.delete(fn) } }
  let uninstall: Stop | undefined
  const {slots} = host

  function install(native: SlotEntry) {
    const releases: Stop[] = []
    const release = () => { for (const dispose of releases.splice(0).reverse()) dispose() }
    const children = Object.entries(native.children ?? {})
    try {
      releases.push(slots.register({
        name: modelSlot, priority: (native.options.priority ?? 0) - 1, locale: native.locale,
        inject: native.inject, children: Object.fromEntries(children.map(([key, spec]) => [localSlot(key), spec])),
      }, (props: any) => {
        const scoped = React.useSyncExternalStore(subscribe, () => seats.get(props.sessionId)?.seat)
        return React.createElement(native.component, {...props, ...(scoped ?? {}),
          renderSlot: (key: string, ...args: unknown[]) => props.renderSlot(localSlot(key), ...args)})
      }))
      // A child slot may have only one declaring owner. Use plugin-owned
      // outlets for the native control's label, options and detail content.
      for (const [key] of children) {
        const entries: Stop[] = []
        const clear = () => { for (const stop of entries.splice(0).reverse()) stop() }
        const sync = () => {
          clear()
          for (const entry of slots.entriesOfSlot(key)) {
            entries.push(slots.register({...entry.options, name: localSlot(key),
              locale: entry.locale, store: entry.store, inject: entry.inject}, entry.component))
          }
        }
        releases.push(clear, slots.subscribe(key, sync))
        sync()
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  return {
    readTaskModel: actions.readTaskModel,
    dispose() {
      for (const held of seats.values()) held.release()
      seats.clear()
      uninstall?.()
      uninstall = undefined
      changed.clear()
    },
    retain(id, task, failure) {
      let held = seats.get(id)
      if (held && held.task !== Boolean(task)) throw new Error('Inconsistent Session model ownership')
      if (!held) {
        const native = slots.entriesOfSlot(modelSlot)[0]
        const catalog = native?.inject?.(id).directory
        const projected = host.sessions.binding(id)?.session.projections.faceOf('modelSelection')
        if (!catalog || !projected || !native.component) throw new Error('Missing Session model control')
        const seat = createSessionModelSeat(id, catalog, projected, task ? actions.selectTaskModel : actions.selectModel, task)
        const release = bindComposer(host.conversation.blocks, id, seat.directory, failure)
        try { uninstall ??= install(native) } catch (error) { release(); throw error }
        held = {seat, task: Boolean(task), users: 0, release}
        seats.set(id, held)
        for (const update of changed) update()
      }
      held.users++
      let live = true
      return () => {
        if (!live || seats.get(id) !== held) return
        live = false
        if (--held.users) return
        held.release()
        seats.delete(id)
        if (!seats.size) { uninstall?.(); uninstall = undefined }
        for (const update of changed) update()
      }
    },
  }
}
