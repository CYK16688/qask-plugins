import type { BroadcastCatalogs } from '../../workbench-ui/src/broadcast-suggestions.js'

interface SkillCandidate {name: string; description?: string}
interface SkillMenu {
  getSnapshot(): {groups: readonly {source: string; status: string; items: readonly SkillCandidate[]}[]}
  subscribe(listener: () => void): () => void
}

const QUERY_TIMEOUT_MS = 10_000
const NATIVE_SKILL_WAIT_MS = 500
const PREPARATION_TTL_MS = 15_000

function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, {once: true})
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function nativeSkillNames(menu: SkillMenu, signal: AbortSignal): Promise<Set<string>> {
  signal.throwIfAborted()
  const groupOf = () => menu.getSnapshot().groups.find(item => item.source === 'skill')
  const names = (items?: readonly SkillCandidate[]) => new Set(items?.map(item => item.name) ?? [])
  const initial = groupOf()
  if (initial?.status !== 'pending') return Promise.resolve(names(initial?.items))
  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | undefined
    let settled = false
    function finish(items?: readonly SkillCandidate[]): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe?.()
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else resolve(names(items))
    }
    function read(): void {
      const group = groupOf()
      if (group?.status !== 'pending') finish(group?.items)
    }
    const abort = () => finish()
    const timer = setTimeout(() => finish(groupOf()?.items), NATIVE_SKILL_WAIT_MS)
    signal.addEventListener('abort', abort, {once: true})
    unsubscribe = menu.subscribe(read)
    if (settled) unsubscribe()
    else read()
  })
}

/** The native skill source also fetches on scope birth. Only opening its menu
 * should restore a worktree. Fill in any candidates its prewarm missed. */
export function installNativeWorktreeSkills(
  inputTriggers: {
    sessionOf(context: object): {menu: SkillMenu}
    registerSource(source: {
      trigger: '/'; name: string; order: number; showGroupTitle: false
      candidates(session: {sessionId: string}, request: {query: string; signal: AbortSignal}): Promise<SkillCandidate[]>
      onPick(pick: {candidate: SkillCandidate}): {text: string}
    }): () => void
  },
  bindingOf: (sessionId: string) => {ctx: object} | undefined,
  prepare: (sessionId: string, signal: AbortSignal) => Promise<boolean>,
  catalogs: BroadcastCatalogs,
  rankByName?: (skills: SkillCandidate[], query: string) => SkillCandidate[],
): () => void {
  const inFlight = new WeakMap<object, Promise<boolean>>()
  const restored = new WeakSet<object>()
  const preparedUntil = new WeakMap<object, number>()
  const lifetime = new AbortController()
  const unregister = inputTriggers.registerSource({
    trigger: '/', name: 'qask-worktree-skill', order: 3, showGroupTitle: false,
    async candidates({sessionId}, {query, signal}) {
      signal.throwIfAborted()
      const binding = bindingOf(sessionId)
      const skills = catalogs.skills
      if (!binding || !skills || lifetime.signal.aborted) return []
      const key = binding.ctx
      const deadline = new AbortController()
      const request = AbortSignal.any([signal, lifetime.signal, deadline.signal])
      const timeout = setTimeout(() => deadline.abort(), QUERY_TIMEOUT_MS)
      try {
        let opening = inFlight.get(key)
        if (!opening && (preparedUntil.get(key) ?? 0) <= Date.now()) {
          // A new query can share the restoration even after the old query is cancelled.
          const restoreDeadline = new AbortController()
          const preparation = AbortSignal.any([lifetime.signal, restoreDeadline.signal])
          const restoreTimeout = setTimeout(() => restoreDeadline.abort(), QUERY_TIMEOUT_MS)
          opening = waitFor(Promise.resolve().then(() => {
            preparation.throwIfAborted()
            return prepare(sessionId, preparation)
          }), preparation).then((success) => {
            preparation.throwIfAborted()
            if (success) restored.add(key)
            preparedUntil.set(key, Date.now() + PREPARATION_TTL_MS)
            return true
          }).catch(() => {
            preparedUntil.delete(key)
            return false
          }).finally(() => {
            clearTimeout(restoreTimeout)
            inFlight.delete(key)
          })
          inFlight.set(key, opening)
        }
        if (opening && !await waitFor(opening, request)) return []
        request.throwIfAborted()
        if (!restored.has(key) || bindingOf(sessionId)?.ctx !== key) return []
        const [response, existing] = await Promise.all([
          waitFor(skills.list({sessionId, query}, request), request),
          nativeSkillNames(inputTriggers.sessionOf(binding.ctx).menu, request),
        ])
        request.throwIfAborted()
        if (!response.ok) {
          preparedUntil.delete(key)
          return []
        }
        if (bindingOf(sessionId)?.ctx !== key) return []
        const matches = rankByName ? rankByName(response.value.skills, query)
          : response.value.skills.filter(skill => skill.name.toLowerCase().includes(query.toLowerCase()))
        return matches.filter(skill => !existing.has(skill.name))
      } catch (failure) {
        signal.throwIfAborted()
        if (request.aborted) return []
        preparedUntil.delete(key)
        throw failure
      } finally {
        clearTimeout(timeout)
        deadline.abort()
      }
    },
    onPick: ({candidate}) => ({text: `/${candidate.name} `}),
  })
  return () => { lifetime.abort(); unregister() }
}

/** The 0.3 reference source owns formatting, folder traversal and the actual
 * pick. On an explicit @ query, restore a retired checkout and re-run that
 * source once. Reading history never triggers reconstruction. */
export function installNativeWorktreeReferences(
  triggers: {
    sessionOf(ctx: object): {refreshOpenMenu(): void}
    registerSource(source: {
      trigger: '@'; name: string; showGroupTitle: false
      candidates(session: {sessionId: string}, request: {signal: AbortSignal}): Promise<never[]>
      onPick(): never
    }): () => void
  },
  bindingOf: (sessionId: string) => {ctx: object} | undefined,
  prepare: (sessionId: string, signal: AbortSignal) => Promise<boolean>,
): () => void {
  const active = new WeakMap<object, Promise<boolean>>()
  const lifetime = new AbortController()
  const unregister = triggers.registerSource({
    trigger: '@', name: 'qask-worktree-reference', showGroupTitle: false,
    async candidates({sessionId}, {signal}) {
      signal.throwIfAborted()
      const ctx = bindingOf(sessionId)?.ctx
      if (!ctx || lifetime.signal.aborted) return []
      let opening = active.get(ctx)
      if (!opening) {
        const run = AbortSignal.any([lifetime.signal, AbortSignal.timeout(QUERY_TIMEOUT_MS)])
        opening = waitFor(prepare(sessionId, run), run).catch(() => false)
          .finally(() => active.delete(ctx))
        active.set(ctx, opening)
      }
      // A superseded query may finish after a different session was mounted.
      if (await opening && !signal.aborted && !lifetime.signal.aborted && bindingOf(sessionId)?.ctx === ctx) {
        triggers.sessionOf(ctx).refreshOpenMenu()
      }
      return []
    },
    onPick() { throw new Error('Worktree preparation has no selectable rows') },
  })
  return () => { lifetime.abort(); unregister() }
}
