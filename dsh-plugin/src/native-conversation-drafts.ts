import type { ComparisonRun } from '../../workbench-core/src/comparison-types.js'

const G: any = globalThis
type SemanticDraft = string | {text: string; references: unknown[]; quotes?: unknown[]; command?: unknown}
type RoundDraft = {sourceSessionId: string; draft: SemanticDraft}
type RoundDrafts = {decisionId: string; routes: Record<string, RoundDraft>; delivered: Record<string, string>}

function semanticDraft(value: unknown): value is SemanticDraft {
  return typeof value === 'string' || Boolean(value && typeof value === 'object' &&
    'text' in value && typeof value.text === 'string' && 'references' in value && Array.isArray(value.references))
}

function hasContent(draft: SemanticDraft): boolean {
  return typeof draft === 'string' ? Boolean(draft) : Boolean(draft.text || draft.references.length || draft.quotes?.length || draft.command)
}

function removeStoredDraft(key: string): void {
  try { G.localStorage?.removeItem(key) } catch { /* Storage may be disabled. */ }
}

function readStoredDraft(key: string, removeCorrupt = false): unknown {
  let raw: string | null | undefined
  try { raw = G.localStorage?.getItem(key) } catch { return undefined }
  if (raw === null || raw === undefined) return raw
  try { return JSON.parse(raw) ?? undefined } catch {
    if (removeCorrupt) removeStoredDraft(key)
    return undefined
  }
}

function writeStoredDraft(key: string, value: unknown): boolean {
  try {
    const storage = G.localStorage
    if (!storage) return false
    storage?.setItem(key, JSON.stringify(value))
    return true
  } catch { return false }
}

/** Bridge workbench drafts to DSH's retained conversation bindings. */
export function createNativeConversationDrafts(ctx: any) {
  function nativeInput(sessionId: string): any {
    const binding = ctx.sessions?.binding?.(sessionId)
    return binding && ctx.get?.('conversation')?.input?.for?.(binding.ctx)
  }
  function nativeInputSending(phase: string): boolean {
    return phase === 'adjudicating' || phase === 'sending' || phase === 'submitting'
  }
  const volatileRounds = new Map<string, RoundDrafts>()
  const nativeDraftLeases = new Map<string, () => void>()
  let disposed = false
  ctx.effect?.(() => () => {
    disposed = true
    volatileRounds.clear()
    for (const release of nativeDraftLeases.values()) release()
  }, 'multipane: retained native drafts')
  function preserveNativeDraft(sessionId: string): boolean {
    if (disposed) return false
    if (nativeDraftLeases.has(sessionId)) return true
    try {
      const input = nativeInput(sessionId)
      if (!input) return true // DSH already released this binding and kept its semantic draft.
      input.actions?.persistDraft?.()
      const stillNeedsBinding = () => {
        const snapshot = input.state.getSnapshot()
        return Boolean(snapshot.attachmentIds?.length) || nativeInputSending(snapshot.phase)
      }
      if (!stillNeedsBinding()) return true
      const session = ctx.sessions?.binding?.(sessionId)?.session
      if (typeof input.state.subscribe !== 'function' || typeof ctx.sessions?.retain !== 'function') return false
      const reference = ctx.sessions.retain(sessionId, { source: 'multipane' })
      let unsubscribeInput: (() => void) | undefined
      let unsubscribeSession: (() => void) | undefined
      const release = () => {
        if (nativeDraftLeases.get(sessionId) !== release) return
        nativeDraftLeases.delete(sessionId)
        unsubscribeInput?.()
        unsubscribeSession?.()
        reference.release()
      }
      // DSH releases a draft's browser attachments when its last view goes
      // away. Keep the native scope only while the draft needs those files.
      function checkDraft() {
        queueMicrotask(() => {
          if (nativeDraftLeases.get(sessionId) !== release) return
          if (session?.getSnapshot?.()?.removed || !stillNeedsBinding()) release()
        })
      }
      nativeDraftLeases.set(sessionId, release)
      try {
        unsubscribeInput = input.state.subscribe(checkDraft)
        unsubscribeSession = session?.subscribe?.(checkDraft)
        void reference.ready.then(checkDraft, release)
      } catch {
        release()
        return false
      }
      return true
    } catch { return false }
  }
  // DSH persists the semantic draft for released Session bindings in this
  // per-session Conversation store. Retain unknown versions or unreadable state.
  const nativeDraftKey = (sessionId: string) => 'dsh.conversation.' + sessionId
  function storedNativeDraft(sessionId: string): Record<string, unknown> | null | undefined {
    const saved = readStoredDraft(nativeDraftKey(sessionId))
    if (saved === null) return null
    if (typeof saved === 'object' && saved && 'draft' in saved) return saved as Record<string, unknown>
  }
  function readNativeDraft(sessionId: string): 'empty' | 'present' | 'busy' | 'unknown' {
    try {
      const live = nativeInput(sessionId)?.state?.getSnapshot?.()
      if (live) {
        if (typeof live.draft !== 'string' || !Array.isArray(live.attachmentIds) ||
            typeof live.phase !== 'string' || !Array.isArray(live.queue)) return 'unknown'
        if (live.queue.length || nativeInputSending(live.phase)) return 'busy'
        if (live.phase !== 'plain' && live.phase !== 'claimed') return 'unknown'
        return live.draft || live.attachmentIds.length || live.phase === 'claimed' ? 'present' : 'empty'
      }
      const stored = storedNativeDraft(sessionId)
      if (stored === null) return 'empty'
      const draft = stored?.draft
      if (semanticDraft(draft)) return hasContent(draft) ? 'present' : 'empty'
    } catch { /* Unreadable draft state is kept. */ }
    return 'unknown'
  }

  // Keep the draft only until delivery. The source id also guards a retry
  // from a stale view after the target has already sent or cleared the draft.
  const roundKey = (runId: string) => 'dsh-qask.round-drafts.' + runId
  function pendingRound(runId: string, decisionId: string): RoundDrafts {
    const saved = volatileRounds.get(runId) ?? readStoredDraft(roundKey(runId), true)
    const pending: RoundDrafts = { decisionId, routes: Object.create(null), delivered: Object.create(null) }
    if (!saved || typeof saved !== 'object' || !('decisionId' in saved) || saved.decisionId !== decisionId) return pending
    if ('routes' in saved && saved.routes && typeof saved.routes === 'object') {
      for (const [id, route] of Object.entries(saved.routes)) {
        if (route && typeof route.sourceSessionId === 'string' && semanticDraft(route.draft)) pending.routes[id] = route
      }
    }
    if ('delivered' in saved && saved.delivered && typeof saved.delivered === 'object') {
      for (const [id, source] of Object.entries(saved.delivered)) {
        if (typeof source === 'string') pending.delivered[id] = source
      }
    }
    return pending
  }

  function saveRound(runId: string, round: RoundDrafts): void {
    if (writeStoredDraft(roundKey(runId), round)) volatileRounds.delete(runId)
    else volatileRounds.set(runId, round)
  }

  function captureRoundDrafts(run: ComparisonRun, decisionId: string, routeIds?: readonly string[]): void {
    if (run.chatOnly || run.adoptionRound?.decisionId === decisionId && run.adoptionRound.ready && !run.adoptionRound.baseCommit) return
    const round = run.adoptionRound?.decisionId === decisionId ? run.adoptionRound : undefined
    const pending = pendingRound(run.id, decisionId)
    for (const route of run.routes) {
      if (routeIds && !routeIds.includes(route.id)) continue
      if (route.id === 'mainline' || !route.sessionId || route.detachedAt || route.cleanedAt || route.purgedAt ||
          route.releasedWorktree || round?.bindings[route.id]?.sessionId === route.sessionId ||
          pending.delivered[route.id] === route.sessionId) continue
      const input = nativeInput(route.sessionId)
      const state = input?.state?.getSnapshot?.()
      if (state?.attachmentIds?.length) throw Object.assign(
        new Error(`「${route.title}」有未发送的附件，请先发送或移除附件，再开始新一轮。`), {sessionId: route.sessionId})
      if (state && (state.queue?.length || !['plain', 'claimed'].includes(state.phase))) {
        throw Object.assign(new Error(`「${route.title}」正在处理输入，请稍后再开始新一轮。`), {sessionId: route.sessionId})
      }
      // Persist the semantic document. InputState text alone loses quote data,
      // command chips and file references.
      try { input?.actions?.persistDraft?.() } catch { /* The live semantic snapshot may still be available. */ }
      const stored = storedNativeDraft(route.sessionId)
      const draft = input?.draftSnapshot ?? stored?.draft
      if (draft !== undefined ? !semanticDraft(draft) : state?.draft || stored !== null) {
        throw new Error(`无法读取「${route.title}」的草稿，请保留原窗口后重试。`)
      }
      pending.routes[route.id] = {sourceSessionId: route.sessionId, draft: draft ?? ''}
    }
    if (Object.keys(pending.routes).length) saveRound(run.id, pending)
  }

  function restoreRoundDrafts(run: ComparisonRun, routeIds?: readonly string[]): void {
    const round = run.adoptionRound
    if (!round) return
    const pending = pendingRound(run.id, round.decisionId)
    for (const [routeId, saved] of Object.entries(pending.routes)) {
      if (routeIds && !routeIds.includes(routeId)) continue
      const binding = round.bindings[routeId]
      const target = run.routes.find(route => route.id === routeId)
      if (!binding?.sessionId || binding.sessionId !== target?.sessionId || binding.sourceSessionId !== saved.sourceSessionId) continue
      if (binding.sessionId !== saved.sourceSessionId) {
        // The user may have edited the old composer while Git was preparing.
        // Preserve its latest state if that original binding is still resident.
        const source = nativeInput(saved.sourceSessionId)
        const state = source?.state?.getSnapshot?.()
        if (state?.attachmentIds?.length || state?.queue?.length || (state && nativeInputSending(state.phase))) {
          preserveNativeDraft(saved.sourceSessionId)
          throw Object.assign(new Error(`「${target.title}」在切换时有未发送的附件或正在处理的输入，请打开原会话处理后重试。`),
            {sessionId: saved.sourceSessionId})
        }
        const draft = source?.draftSnapshot ?? storedNativeDraft(saved.sourceSessionId)?.draft ?? saved.draft
        if (!semanticDraft(draft)) throw new Error(`无法读取「${target.title}」的草稿，请保留原窗口后重试。`)
        const input = nativeInput(binding.sessionId)
        const live = input?.state?.getSnapshot?.()
        const stored = storedNativeDraft(binding.sessionId)
        const current = input?.draftSnapshot ?? stored?.draft
        if (current === undefined && stored !== null && !live) continue
        if (current !== undefined && !semanticDraft(current)) throw new Error(`无法读取「${target.title}」的新会话草稿，请重试。`)
        if (hasContent(draft) && !hasContent(current ?? '') && !live?.draft && !live?.attachmentIds?.length && (!live || live.phase === 'plain')) {
          // Update both the resident shell and the value consumed by a later
          // mount. Keep the previous session's document intact.
          if (input && typeof input.setDraft !== 'function') throw new Error(`无法恢复「${target.title}」的草稿，请重试。`)
          const written = writeStoredDraft(nativeDraftKey(binding.sessionId), {...stored, draft})
          if (input) input.setDraft(draft)
          else if (!written) continue
        }
      }
      pending.delivered[routeId] = saved.sourceSessionId
      delete pending.routes[routeId]
      saveRound(run.id, pending)
    }
  }
  /** Drop the pending draft transfer for a run whose record was permanently removed. */
  function clearRoundDrafts(runId: string): void {
    volatileRounds.delete(runId)
    removeStoredDraft(roundKey(runId))
  }
  function discardNativeDraft(sessionId: string): boolean {
    try {
      const state = readNativeDraft(sessionId)
      if (state !== 'present') return state === 'empty'
      const input = nativeInput(sessionId)
      if (input) {
        if (typeof input.setDraft !== 'function' || typeof input.removeAttachment !== 'function') return false
        const attachments = input.state.getSnapshot().attachmentIds
        const conversation = ctx.get?.('conversation')
        if (attachments.length && typeof conversation?.releaseDraftAttachment !== 'function') return false
        for (const id of attachments) {
          if (input.removeAttachment(id) !== true) return false
          conversation.releaseDraftAttachment(id)
        }
        input.setDraft('')
        input.actions?.persistDraft?.()
      } else {
        const stored = storedNativeDraft(sessionId)
        if (!stored) return false
        if (!writeStoredDraft(nativeDraftKey(sessionId), { ...stored, draft: '' })) return false
      }
      return readNativeDraft(sessionId) === 'empty'
    } catch { return false }
  }
  function appendNativeDraft(sessionId: string, prompt: string): boolean {
    const binding = ctx.sessions?.binding?.(sessionId)
    if (!binding) return false
    const input = ctx.get?.('conversation')?.input
    return input?.requestDraftInitialization?.(binding, { prompt, whenDraftExists: 'append' }) === 'applied'
  }

  function submittingSessionIds(): string[] {
    return Object.keys(ctx.sessions.list?.getSnapshot?.()?.byId ?? {}).filter(sessionId => {
      try { return nativeInputSending(nativeInput(sessionId)?.state?.getSnapshot?.()?.phase) }
      catch { return false }
    })
  }

  return { readNativeDraft, preserveNativeDraft, discardNativeDraft, appendNativeDraft, submittingSessionIds, captureRoundDrafts, restoreRoundDrafts, clearRoundDrafts }
}
