import { unfinishedComparisonPhases, type ComparisonRun } from '../../workbench-core/src/comparison-types.js'
import { G } from './comparison-client-helpers.js'
import { subscribeToForeground } from './foreground.js'

export const ACTIVE_REFRESH_MS = 2_000
export const IDLE_REFRESH_MS = 10_000
export const GIT_REFRESH_MS = 12_000
export const REFRESH_TIMEOUT_MS = 12_000
export const UNCERTAIN_FAST_REFRESH_MS = 90_000
const PREPARING_REFRESH_MS = 300
export const PREPARING_FAST_REFRESH_MS = 8_000

// Polls decode fresh JSON objects even when the workbench has not changed.
export function sameSnapshotValue(previous: unknown, next: unknown): boolean {
  if (Object.is(previous, next)) return true
  if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object' ||
      Array.isArray(previous) !== Array.isArray(next)) return false
  const before = previous as Record<string, unknown>
  const after = next as Record<string, unknown>
  const keys = Object.keys(before)
  return keys.length === Object.keys(after).length &&
    keys.every(key => Object.hasOwn(after, key) && sameSnapshotValue(before[key], after[key]))
}

export function createVisibleRefresh(read: (signal: AbortSignal) => Promise<void>, blocked: () => boolean,
  intervalMs: number, fastIntervalMs = intervalMs) {
  const controller = new AbortController()
  let reading = false
  let requested = false
  let initialRead = false
  let fastUntil = 0
  let preparingUntil = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let downgrade: ReturnType<typeof setTimeout> | undefined

  async function poll(): Promise<void> {
    if (controller.signal.aborted || reading || blocked() || (!initialRead && !foreground.isActive())) return
    reading = true
    initialRead = false
    requested = false
    const signal = withRequestDeadline(controller.signal, REFRESH_TIMEOUT_MS)
    try { await read(signal) }
    finally { reading = false; resume() }
  }

  function resume(): void {
    if (requested) void poll()
  }

  function request(initial = false): void {
    // Keep one explicit refresh if a read or a mutation is already in progress.
    initialRead ||= initial
    requested = true
    resume()
  }

  function stopTimers(): void {
    if (timer !== undefined) G.clearInterval(timer)
    if (downgrade !== undefined) G.clearTimeout(downgrade)
    timer = undefined
    downgrade = undefined
  }

  function schedule(): void {
    stopTimers()
    if (controller.signal.aborted || !foreground.isActive()) return
    const time = Date.now()
    const preparing = preparingUntil > time
    const remaining = (preparing ? preparingUntil : fastUntil) - time
    timer = G.setInterval(poll, preparing ? PREPARING_REFRESH_MS : remaining > 0 ? fastIntervalMs : intervalMs)
    if (remaining > 0 && Number.isFinite(remaining)) {
      downgrade = G.setTimeout(schedule, Math.min(remaining, UNCERTAIN_FAST_REFRESH_MS))
    }
  }

  const foreground = subscribeToForeground(() => {
    schedule()
    request()
  }, stopTimers)
  schedule()
  return {
    request, resume, signal: controller.signal,
    setFastUntil(deadline: number, preparationDeadline = 0) {
      if (deadline === fastUntil && preparationDeadline === preparingUntil) return
      fastUntil = deadline
      preparingUntil = preparationDeadline
      schedule()
    },
    dispose() {
      controller.abort()
      foreground.dispose()
      stopTimers()
    },
  }
}

export function workbenchFastRefreshUntil(run: ComparisonRun, unconfirmedRoutes: Map<string, number>): number {
  if (run.archivedAt || run.dismissedAt || run.phase === 'cancelled') {
    unconfirmedRoutes.clear()
    return 0
  }
  const mainline = run.mainline
  let active = Boolean((!run.gitSetupRequired && (run.phase === 'preparing' || run.phase === 'waiting_source')) ||
    mainline?.phase === 'running' || mainline?.phase === 'queued' || mainline?.children.some(child => child.active))
  const observedRoutes = new Set<string>()
  let deadline = 0
  for (const route of run.routes) {
    if (route.cleanedAt || route.releasedWorktree) continue
    if (!route.detachedAt && route.phase !== 'uncertain' && route.phase !== 'needs-attachments' &&
        unfinishedComparisonPhases.has(route.phase)) active = true
    let hasUnconfirmedDispatch = false
    for (const dispatch of route.dispatches) {
      if (dispatch.result || !unfinishedComparisonPhases.has(dispatch.phase) || dispatch.phase === 'needs-attachments') continue
      if (dispatch.phase === 'uncertain') {
        hasUnconfirmedDispatch = true
        const since = Date.parse(dispatch.uncertainSince ?? dispatch.createdAt)
        if (Number.isFinite(since)) deadline = Math.max(deadline, since + UNCERTAIN_FAST_REFRESH_MS)
      } else active = true
    }
    if (!route.detachedAt && route.phase === 'uncertain' && !hasUnconfirmedDispatch) {
      // An incomplete record gets one bounded window to recover its dispatch.
      const key = JSON.stringify([run.id, route.id, route.sessionId, route.attempt])
      const since = unconfirmedRoutes.get(key) ?? Date.now()
      observedRoutes.add(key)
      unconfirmedRoutes.set(key, since)
      deadline = Math.max(deadline, since + UNCERTAIN_FAST_REFRESH_MS)
    }
  }
  for (const key of unconfirmedRoutes.keys()) {
    if (!observedRoutes.has(key)) unconfirmedRoutes.delete(key)
  }
  return active ? Infinity : deadline
}

export function withRequestDeadline(signal: AbortSignal, timeout: number): AbortSignal {
  return typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : signal
}
