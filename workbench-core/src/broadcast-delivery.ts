import {ComparisonError, selectedSession, selectionKey} from './comparison-helpers.js'
import type {ComparisonBroadcast, ComparisonDispatch, ComparisonRoute, ComparisonRun} from './comparison-types.js'

export type BroadcastTarget = {route: ComparisonRoute; dispatch: ComparisonDispatch; roundDecisionId?: string}

export function broadcastReceipts(value: unknown): string[] {
  const receipts = value ?? []
  if (!Array.isArray(receipts) || receipts.length > 16 ||
    receipts.some(receipt => typeof receipt !== 'string' || !/^[0-9a-f-]{36}$/i.test(receipt))) {
    throw new ComparisonError('bad-request', '广播附件凭据无效。')
  }
  return receipts
}

export function broadcastTarget(run: ComparisonRun, broadcastId: string, routeId: string, explicitRetry = false): BroadcastTarget | undefined {
  const route = run.routes.find(candidate => candidate.id === routeId)
  const dispatch = route && [...route.dispatches].reverse().find(candidate => candidate.broadcastId === broadcastId)
  if (!route?.cwd || route.cleanedAt || route.releasedWorktree || !dispatch) return
  const batch = run.broadcasts?.find(candidate => candidate.id === broadcastId)
  if (run.selection && !explicitRetry) {
    if (run.selection.routeId === route.id ? selectedSession(run, run.selection) !== route.sessionId
      : batch?.selectionDecisionId !== selectionKey(run.selection)) return
  }
  // Batches saved before roundDecisionId was added already carry the selection they were reserved under.
  const roundDecisionId = batch?.roundDecisionId ??
    (batch?.selectionDecisionId === run.adoptionRound?.decisionId ? batch?.selectionDecisionId : undefined)
  return {route, dispatch, roundDecisionId}
}

export function broadcastContent(batch: ComparisonBroadcast | undefined, dispatch: ComparisonDispatch, rawReceipts: unknown, uploadError: unknown) {
  const receipts = broadcastReceipts(rawReceipts)
  const expected = batch?.attachments?.length
  const needsAttachments = expected === undefined ? dispatch.hasAttachments && !receipts.length : receipts.length !== expected
  const note = typeof uploadError === 'string' && uploadError.trim() ? uploadError.trim().slice(0, 1000)
    : needsAttachments ? '请上传本次广播的原附件。' : undefined
  return {receipts: receipts.length ? receipts : undefined, note}
}
