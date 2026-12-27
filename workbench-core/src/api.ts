import { type ComparisonService, ComparisonError } from './comparison.js'
import { comparisonLaunchDirty } from './comparison-validation.js'
import type { createSessionDeletion, createWorkbenchSessionDeletion } from './session-deletion.js'
import type { ComparisonBroadcastSubmission, ComparisonMergeIntegration, ComparisonStandaloneStart, ComparisonStart } from './comparison-types.js'

export function requireString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ComparisonError('bad-request', 'missing or invalid "' + key + '"')
  }
  return value
}

export function requireSessionId(payload: Record<string, unknown>, key: string): string {
  const value = requireString(payload, key)
  if (value === '.' || value === '..' || /[\\/:*?"<>|\u0000-\u001f]/.test(value)) {
    throw new ComparisonError('bad-request', 'invalid "' + key + '"')
  }
  return value
}

export function createSessionManagementHandlers(comparisons: ComparisonService,
  sessionDeletion: ReturnType<typeof createSessionDeletion>,
  workbenchDeletion: ReturnType<typeof createWorkbenchSessionDeletion>) {
  const handlers = new Map<string, (payload: Record<string, unknown>) => Promise<unknown>>()
  handlers.set('native.session.delete.preview', p => sessionDeletion.preview(requireSessionId(p, 'sessionId')))
  handlers.set('native.session.delete', p => sessionDeletion.remove(requireSessionId(p, 'sessionId'), requireString(p, 'token')))
  handlers.set('comparison.workbench.delete.preview', p => workbenchDeletion.preview(requireString(p, 'runId')))
  handlers.set('comparison.workbench.delete', p => workbenchDeletion.remove(requireString(p, 'runId'), requireString(p, 'token')))
  handlers.set('comparison.workbench.close', p => comparisons.closeBlankWorkbench(requireString(p, 'runId'), p.sessionIds, p.keep === true))
  return handlers
}

function optionalString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new ComparisonError('bad-request', '"' + key + '" must be a string')
  }
  return value
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalidArgument(key: string): never {
  throw new ComparisonError('bad-request', 'missing or invalid "' + key + '"')
}

function optionalBoolean(payload: Record<string, unknown>, key: string): void {
  if (payload[key] !== undefined && typeof payload[key] !== 'boolean') invalidArgument(key)
}

function optionalStringArray(payload: Record<string, unknown>, key: string, max = 1024): string[] | undefined {
  const value = payload[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > max || value.some(item => typeof item !== 'string')) invalidArgument(key)
  return value as string[]
}

function optionalPlainObjects(payload: Record<string, unknown>, key: string, max = 64): Record<string, unknown>[] | undefined {
  const value = payload[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > max || value.some(item => !isPlainObject(item))) invalidArgument(key)
  return value as Record<string, unknown>[]
}

function optionalSlotList(payload: Record<string, unknown>, key: string): void {
  const slots = optionalPlainObjects(payload, key, 16)
  if (!slots) return
  for (const slot of slots) {
    if (slot.model !== undefined && !isPlainObject(slot.model)) invalidArgument(key + '.model')
    if (slot.workspace !== undefined && !isPlainObject(slot.workspace)) invalidArgument(key + '.workspace')
  }
}

const unsafeRecordKeys = new Set(['__proto__', 'constructor', 'prototype'])

function optionalReceiptMap(payload: Record<string, unknown>, key: string): void {
  const value = payload[key]
  if (value === undefined) return
  if (!isPlainObject(value)) invalidArgument(key)
  for (const [entryKey, entry] of Object.entries(value)) {
    if (unsafeRecordKeys.has(entryKey) || !Array.isArray(entry) || entry.length > 16 ||
        entry.some(item => typeof item !== 'string')) {
      invalidArgument(key)
    }
  }
}

function optionalStringMap(payload: Record<string, unknown>, key: string): void {
  const value = payload[key]
  if (value === undefined) return
  if (!isPlainObject(value)) invalidArgument(key)
  for (const [entryKey, entry] of Object.entries(value)) {
    if (unsafeRecordKeys.has(entryKey) || typeof entry !== 'string') invalidArgument(key)
  }
}

function validateStandalonePayload(p: Record<string, unknown>): ComparisonStandaloneStart {
  requireString(p, 'clientRequestId')
  for (const key of ['cwd', 'presetId', 'contextSessionId', 'reviewFromRunId', 'reviewFromSessionId', 'expectedFingerprint', 'testCommand', 'mode', 'layout']) {
    if (p[key] !== undefined && p[key] !== null && typeof p[key] !== 'string') invalidArgument(key)
  }
  for (const flag of ['nativeWorkbench', 'requireGitChoice', 'requireDirtyChoice', 'chatOnly']) optionalBoolean(p, flag)
  comparisonLaunchDirty(p.launchDirty)
  optionalSlotList(p, 'slots')
  optionalStringArray(p, 'includeUntracked')
  optionalPlainObjects(p, 'reviewModels', 2)
  return p as unknown as ComparisonStandaloneStart
}

function validateStartPayload(p: Record<string, unknown>): ComparisonStart {
  requireString(p, 'sourceSessionId')
  for (const key of ['clientRequestId', 'presetId', 'expectedFingerprint', 'testCommand', 'question', 'mode', 'startFrom']) {
    if (p[key] !== undefined && p[key] !== null && typeof p[key] !== 'string') invalidArgument(key)
  }
  if (p.windowCount !== undefined && (typeof p.windowCount !== 'number' || !Number.isSafeInteger(p.windowCount))) {
    invalidArgument('windowCount')
  }
  for (const flag of ['nativeWorkbench', 'resumeExisting', 'requireGitChoice', 'requireDirtyChoice', 'chatOnly']) {
    optionalBoolean(p, flag)
  }
  comparisonLaunchDirty(p.launchDirty)
  optionalSlotList(p, 'slots')
  optionalPlainObjects(p, 'attachments', 16)
  optionalStringArray(p, 'includeUntracked')
  return p as unknown as ComparisonStart
}

function validateBroadcastSubmission(p: Record<string, unknown>, requireDelivery = false): ComparisonBroadcastSubmission {
  if (typeof p.text !== 'string') invalidArgument('text')
  const routeIds = p.routeIds
  if (!Array.isArray(routeIds) || routeIds.length > 64 || routeIds.some(id => typeof id !== 'string')) {
    invalidArgument('routeIds')
  }
  const review = optionalPlainObjects(p, 'reviewTargets', 2)
  if (review || p.analysisTarget !== undefined) {
    const targets = review ?? [p.analysisTarget]
    if (!targets.length || targets.length !== routeIds.length || (review && p.analysisTarget !== undefined) ||
        p.extensionOf !== undefined || p.assignmentFingerprint !== undefined || p.mode !== 'queue') invalidArgument('analysisTarget')
    for (const target of targets) {
      if (!isPlainObject(target)) invalidArgument('analysisTarget')
      requireString(target, 'sessionId')
      requireString(target, 'cwd')
      requireString(target, 'provider')
      requireString(target, 'model')
    }
  }
  if (p.recipientCwd !== undefined || p.assignmentFingerprint !== undefined) {
    requireString(p, 'assignmentFingerprint')
    requireString(p, 'recipientCwd')
    requireString(p, 'recipientSessionId')
  }
  if (p.extensionOf !== undefined) {
    requireString(p, 'extensionOf')
    requireString(p, 'recipientSessionId')
  }
  if (p.clientRequestId !== undefined && typeof p.clientRequestId !== 'string') invalidArgument('clientRequestId')
  if (p.roundDecisionId !== undefined && typeof p.roundDecisionId !== 'string') invalidArgument('roundDecisionId')
  if (p.mode !== undefined && p.mode !== 'queue' && p.mode !== 'steer') invalidArgument('mode')
  optionalPlainObjects(p, 'attachments', 16)
  optionalReceiptMap(p, 'attachmentReceipts')
  optionalStringMap(p, 'uploadErrors')
  if (requireDelivery || p.delivery !== undefined) {
    if (!isPlainObject(p.delivery)) invalidArgument('delivery')
    requireString(p.delivery, 'routeId')
    requireString(p.delivery, 'sessionId')
    requireString(p.delivery, 'dispatchId')
  }
  return p as unknown as ComparisonBroadcastSubmission
}


function mergeIntegration(payload: Record<string, unknown>): ComparisonMergeIntegration | undefined {
  if (payload.merge === undefined) return
  if (!payload.merge || typeof payload.merge !== 'object' || Array.isArray(payload.merge)) {
    throw new ComparisonError('bad-request', '合入接续需要确认目标分支、目录和采纳记录。')
  }
  const merge = payload.merge as Record<string, unknown>
  return {targetBranch: requireString(merge, 'targetBranch'), targetCwd: requireString(merge, 'targetCwd'),
    decisionId: optionalString(merge, 'decisionId')}
}

export function createComparisonHandlers(comparisons: ComparisonService) {
  const {worktrees, adoption: {isolateNextRound}, archive} = comparisons.policy
  const directWorktreeCleanupOnly = worktrees.cleanup === 'direct'
  const supportsWorkbenchCleanup = worktrees.cleanup !== 'legacy'
  const handlers = new Map<string, (payload: Record<string, unknown>) => Promise<unknown>>()
  handlers.set('comparison.prepare', p => comparisons.prepare(requireString(p, 'sourceSessionId'), p.nativeWorkbench === true))
  handlers.set('comparison.projects', () => comparisons.projects())
  handlers.set('comparison.standalone.prepare', p => comparisons.prepareStandalone(optionalString(p, 'cwd'),
    optionalString(p, 'contextSessionId'), p.layoutManaged === true, p.nativeWorkbench === true))
  handlers.set('comparison.worktree.directory.check', p => comparisons.checkWorktreeDirectory(requireString(p, 'path')))
  handlers.set('comparison.standalone.open', p => comparisons.openStandalone(validateStandalonePayload(p)))
  handlers.set('comparison.layout.model.select', p => comparisons.selectLayoutModel(requireString(p, 'sessionId'), p.selection))
  handlers.set('comparison.task.model.get', p => comparisons.readTaskModel(requireString(p, 'sessionId')))
  handlers.set('comparison.task.model.select', p => comparisons.selectTaskModel(requireString(p, 'sessionId'), p.selection))
  handlers.set('comparison.settings.get', () => comparisons.settings())
  handlers.set('comparison.settings.save', p => comparisons.saveSettings(p.settings, p.layoutModelChanges))
  handlers.set('comparison.state.backups', () => comparisons.stateBackups())
  handlers.set('comparison.state.health', () => comparisons.stateHealth())
  handlers.set('comparison.state.forgetOrphans', p => comparisons.forgetOrphanedState(requireString(p, 'token')))
  handlers.set('comparison.state.restore', p => comparisons.restoreStateBackup(requireString(p, 'backupId'),
    requireString(p, 'expectedRevision'), requireString(p, 'digest'), p.confirmLegacyScope === true))
  handlers.set('comparison.start', p => comparisons.start(validateStartPayload(p)))
  handlers.set('comparison.get', p => comparisons.get(requireString(p, 'runId'), true,
    p.includePreparationProgress === true, p.includeResultProgress === true, p.view === 'workbench' ? 'workbench' : undefined,
    typeof p.knownBoundWindows === 'number' ? p.knownBoundWindows : undefined))
  handlers.set('comparison.git.review', p => comparisons.reviewChanges(requireString(p, 'runId'), requireString(p, 'sessionId'), p.paths))
  handlers.set('comparison.git.status', p => comparisons.gitStatus(requireString(p, 'runId'), optionalString(p, 'routeId'), p.activeOnly === true,
    p.includeTarget !== false))
  handlers.set('comparison.git.commit.preview', p => comparisons.previewCandidateCommit(requireString(p, 'runId'), requireString(p, 'routeId')))
  handlers.set('comparison.git.conflict.ready', p => comparisons.candidateConflictReady(requireString(p, 'runId'),
    requireString(p, 'routeId'), requireString(p, 'sourceHead'), requireString(p, 'targetHead')))
  handlers.set('comparison.git.commit.apply', p => comparisons.commitCandidateFiles(requireString(p, 'runId'), requireString(p, 'routeId'),
    requireString(p, 'fingerprint'), p.paths, requireString(p, 'message')))
  handlers.set('comparison.git.inspect', p => comparisons.inspectGit(requireString(p, 'cwd')))
  handlers.set('comparison.git.launch.preview', p => comparisons.previewLaunchCommit(requireString(p, 'cwd')))
  handlers.set('comparison.git.initial.preview', p => comparisons.previewInitialGit(requireString(p, 'cwd')))
  handlers.set('comparison.git.initial.commit', p => comparisons.commitInitialGit(requireString(p, 'cwd'), requireString(p, 'fingerprint'), p.paths))
  handlers.set('comparison.git.launch', p => comparisons.resumeGitLaunch(requireString(p, 'runId'), p.chatOnly === true))
  handlers.set('comparison.git.integration.checkout', p => comparisons.checkoutIntegrationTarget(requireString(p, 'runId'), requireString(p, 'branch')))
  handlers.set('comparison.git.integration.preview', p => comparisons.previewIntegration(requireString(p, 'runId'),
    p.routeIds, mergeIntegration(p), optionalString(p, 'continuationResultId'), p.continueInTarget === true, p.beforeAdoption === true,
    p.adoptionDecisionId === undefined ? undefined : requireString(p, 'adoptionDecisionId'), p.committedOnly === true))
  handlers.set('comparison.git.integration.apply', p => comparisons.applyIntegration(requireString(p, 'runId'),
    requireString(p, 'fingerprint'), p.routeIds, mergeIntegration(p), optionalString(p, 'continuationResultId'), p.continueInTarget === true,
    p.adoptionDecisionId === undefined ? undefined : requireString(p, 'adoptionDecisionId'), p.committedOnly === true))
  if (supportsWorkbenchCleanup) {
    handlers.set('comparison.git.integration.cleanup', p => p.followup !== undefined
      ? comparisons.manageAdoptionCleanup(requireString(p, 'runId'), requireString(p, 'integrationId'),
        requireString(p, 'followup'), optionalString(p, 'token'), p.deleteSourceBranch === true)
      : comparisons.cleanupAfterIntegration(requireString(p, 'runId'),
      requireString(p, 'integrationId'), p.deleteSourceBranch === true))
    handlers.set('comparison.git.integration.alternatives.preview', p => comparisons.previewIntegrationAlternatives(requireString(p, 'runId'),
      requireString(p, 'routeId'), requireString(p, 'targetHead')))
    handlers.set('comparison.git.integration.alternatives.cleanup', p => comparisons.cleanupIntegrationAlternatives(requireString(p, 'runId'),
      requireString(p, 'integrationId'), p.items, optionalString(p, 'operationId')))
  }
  handlers.set('comparison.git.continuation.preview', p => comparisons.previewMergeContinuation(requireString(p, 'runId'), requireString(p, 'receiptId')))
  handlers.set('comparison.git.merge.continue', p => comparisons.continueAfterMerge(requireString(p, 'runId'), requireString(p, 'mergeId'),
    optionalString(p, 'confirmedHead')))
  handlers.set('comparison.git.integration.continue', p => comparisons.continueAfterIntegration(requireString(p, 'runId'), requireString(p, 'integrationId'),
    optionalString(p, 'confirmedHead')))
  handlers.set('comparison.worktree.list', p => comparisons.worktreeOptions(requireString(p, 'runId')))
  handlers.set('comparison.worktree.create', p => comparisons.createProjectWorktree(requireString(p, 'runId'), p.workspace))
  handlers.set('comparison.worktree.set', p => comparisons.setWorktree(requireString(p, 'runId'), requireString(p, 'routeId'), p.workspace))
  if (supportsWorkbenchCleanup) {
    handlers.set('comparison.worktree.released', () => comparisons.releasedWorktreeSessions())
    handlers.set('comparison.worktree.resume', p => comparisons.resumeReleasedWorktree(requireString(p, 'runId'), requireString(p, 'routeId')))
  }
  handlers.set('comparison.worktree.cancel', p => comparisons.cancelWorktreeTransition(requireString(p, 'runId'), requireString(p, 'routeId')))
  handlers.set('comparison.worktree.branch', p => comparisons.switchWorktreeBranch(requireString(p, 'runId'), requireString(p, 'routeId'), requireString(p, 'branch')))
  handlers.set('comparison.list', p => comparisons.list(p.entry === 'standalone' ? '' : requireString(p, 'sourceSessionId'), p.entry === 'standalone' ? 'standalone' : undefined))
  handlers.set('comparison.workbenches', p => {
    const {archiveFilter} = p
    if (archiveFilter !== undefined && archiveFilter !== 'active' && archiveFilter !== 'archived' && archiveFilter !== 'all') {
      throw new ComparisonError('bad-request', '无效的工作台归档筛选。')
    }
    return comparisons.workbenches(optionalString(p, 'cwd'), optionalString(p, 'sessionId'), p.includePending === true, archiveFilter)
  })
  handlers.set('comparison.workbench.rename', p => comparisons.renameWorkbench(requireString(p, 'runId'), p.title))
  handlers.set('comparison.workbench.dissolve', p => comparisons.dissolveWorkbench(requireString(p, 'runId')))
  if (archive) {
    handlers.set('comparison.workbench.archive', p => comparisons.setWorkbenchArchived(requireString(p, 'runId'), true))
    handlers.set('comparison.workbench.unarchive', p => comparisons.setWorkbenchArchived(requireString(p, 'runId'), false,
      optionalString(p, 'archivedAt')))
    handlers.set('comparison.workbench.archive.recover', p => comparisons.recoverWorkbenchArchive(requireString(p, 'runId')))
  }
  handlers.set('comparison.workbench.window.detach', p => comparisons.setWorkbenchWindowAttached(requireString(p, 'runId'), requireString(p, 'routeId'), false))
  handlers.set('comparison.workbench.window.attach', p => comparisons.setWorkbenchWindowAttached(requireString(p, 'runId'), requireString(p, 'routeId'), true))
  handlers.set('comparison.workbench.window.order', p => comparisons.reorderWorkbenchWindows(requireString(p, 'runId'), p.windowIds, p.expectedWindowIds))
  handlers.set('comparison.workbench.resize.preview', p => comparisons.previewWorkbenchResize(requireString(p, 'runId'), p.layout, p.windowIds))
  handlers.set('comparison.workbench.resize', p => comparisons.resizeWorkbench(requireString(p, 'runId'), p.layout, p.windowIds, p.removeIds,
    p.base, p.launchDirty, p.requireDirtyChoice === true))
  handlers.set('comparison.notifications', p => comparisons.notifications(requireString(p, 'sourceSessionId'), optionalString(p, 'since'), p.summaryOnly === true))
  handlers.set('comparison.dispatch', p => {
    const receipts = optionalStringArray(p, 'receipts', 64)
    if (!receipts) invalidArgument('receipts')
    return comparisons.dispatch(requireString(p, 'runId'), requireString(p, 'routeId'), receipts)
  })
  handlers.set('comparison.retry', p => comparisons.retry(requireString(p, 'runId'), optionalString(p, 'routeId'), p.fromBaseline === true))
  handlers.set('comparison.analysis.model', p => comparisons.analysisModel(requireString(p, 'runId'),
    requireString(p, 'routeId'), requireString(p, 'sessionId')))
  handlers.set('comparison.followup', p => comparisons.followup(requireString(p, 'runId'), validateBroadcastSubmission(p)))
  handlers.set('comparison.followup.deliver', p => comparisons.deliverFollowup(requireString(p, 'runId'), validateBroadcastSubmission(p, true)))
  handlers.set('comparison.assignment.preview', p => comparisons.previewAssignments(requireString(p, 'runId'), p.routeIds))
  handlers.set('comparison.followup.check', p => comparisons.checkFollowup(requireString(p, 'runId'), p.routeIds))
  handlers.set('comparison.followup.reserve', p => comparisons.reserveFollowup(requireString(p, 'runId'), validateBroadcastSubmission(p)))
  if (isolateNextRound) {
    handlers.set('comparison.round.prepare', p => comparisons.prepareAdoptionRound(requireString(p, 'runId'), requireString(p, 'decisionId'), p.routeIds, p.expansion))
    handlers.set('comparison.round.progress', p => comparisons.getAdoptionRoundProgress(requireString(p, 'runId'), requireString(p, 'decisionId')))
  }
  handlers.set('comparison.followup.retry', p => comparisons.retryBroadcastTarget(requireString(p, 'runId'), requireString(p, 'broadcastId'),
    requireString(p, 'routeId'), requireString(p, 'dispatchId'), p.attachmentReceipts, optionalString(p, 'uploadError')))
  handlers.set('comparison.selection.cleanup.preview', p => comparisons.previewSelectionCleanup(requireString(p, 'runId'), requireString(p, 'routeId')))
  if (directWorktreeCleanupOnly || supportsWorkbenchCleanup && isolateNextRound) {
    handlers.set('comparison.adoption.cleanup.preview', p => comparisons.previewAdoptionCleanup(requireString(p, 'runId'),
      requireString(p, 'routeId'), optionalString(p, 'decisionId'), optionalString(p, 'integrationId'), p.routeIds))
    handlers.set('comparison.adoption.cleanup.apply', p => comparisons.cleanupAdoptionAlternatives(requireString(p, 'runId'),
      requireString(p, 'routeId'), requireString(p, 'decisionId'), p.items, optionalString(p, 'integrationId'), p.recheck === true, optionalString(p, 'operationId')))
  }
  handlers.set('comparison.select', p => comparisons.select(requireString(p, 'runId'), requireString(p, 'routeId'), optionalString(p, 'resultId'),
    p.continueCurrent === true, optionalString(p, 'cleanupFingerprint'),
    p.expectedDecisionId === null ? null : optionalString(p, 'expectedDecisionId')))
  handlers.set('comparison.task.adoption.preview', p => comparisons.previewTaskAdoption(requireString(p, 'runId'),
    requireString(p, 'routeId'), requireString(p, 'resultId'), p.includeCleanup !== false))
  handlers.set('comparison.task.adoption.confirm', p => comparisons.confirmTaskAdoption(requireString(p, 'runId'), requireString(p, 'routeId'), requireString(p, 'resultId'), requireString(p, 'fingerprint'), optionalString(p, 'cleanupFingerprint')))
  handlers.set('comparison.task.adoption.recovery.preview', p => comparisons.previewTaskAdoptionRecovery(requireString(p, 'runId')))
  handlers.set('comparison.task.adoption.recovery.resolve', p => comparisons.resolveTaskAdoptionRecovery(requireString(p, 'runId'), requireString(p, 'fingerprint'), p.action))
  handlers.set('comparison.implementation.prepare', p => comparisons.prepareImplementation(requireString(p, 'runId'),
    requireString(p, 'routeId'), requireString(p, 'sessionId'), requireString(p, 'decisionId'), p.initialCommit))
  handlers.set('comparison.cancel', p => comparisons.cancel(requireString(p, 'runId'), optionalString(p, 'routeId'),
    optionalString(p, 'dispatchId'), p.preparationOnly === true))
  handlers.set('comparison.dismiss', p => comparisons.dismiss(requireString(p, 'runId')))
  if (supportsWorkbenchCleanup) {
    handlers.set('comparison.dismiss.preview', p => comparisons.previewDismissCleanup(requireString(p, 'runId')))
    if (directWorktreeCleanupOnly) handlers.set('comparison.cleanup.releaseIdle', p =>
      comparisons.releaseIdleEnvironment(requireString(p, 'runId'), requireString(p, 'routeId'),
        requireString(p, 'sessionId'), requireString(p, 'path'), optionalString(p, 'cleanupToken')))
    handlers.set('comparison.dismiss.cleanup', p => comparisons.cleanupDismissedWorktrees(requireString(p, 'runId'), p.items, undefined, optionalString(p, 'operationId'), p.endComparison === true))
    handlers.set('comparison.cleanup.progress', async p => comparisons.windowCleanupProgress(requireString(p, 'runId'), requireString(p, 'operationId')))
  }
  handlers.set('comparison.forget', p => comparisons.forgetRun(requireString(p, 'runId')).then(() => ({ forgotten: true })))
  handlers.set('comparison.cancelLayout', p => comparisons.cancelLayout(requireString(p, 'runId')))
  handlers.set('comparison.confirmLayout', p => comparisons.confirmLayout(requireString(p, 'runId'), p.layout, p.mode))
  handlers.set('comparison.unselect', p => comparisons.unselect(requireString(p, 'runId')))
  handlers.set('comparison.restore', p => comparisons.restore(requireString(p, 'runId'), requireString(p, 'routeId'), requireString(p, 'resultId'), p.createWorktree === true))
  handlers.set('comparison.application.preview', p => comparisons.previewApplication(requireString(p, 'runId'), requireString(p, 'routeId'), requireString(p, 'resultId'), p.toMainline === true))
  handlers.set('comparison.application.apply', p => comparisons.applyApplication(requireString(p, 'runId'), requireString(p, 'routeId'), requireString(p, 'resultId'), requireString(p, 'fingerprint'), p.toMainline === true))
  handlers.set('comparison.application.recheck', p => comparisons.recheckApplication(requireString(p, 'runId')))
  if (!directWorktreeCleanupOnly) {
    handlers.set('comparison.cleanup.preview', p => comparisons.previewCleanup(requireString(p, 'runId'), optionalString(p, 'worktreeId')))
    handlers.set('comparison.cleanup.apply', p => comparisons.cleanup(requireString(p, 'runId'), requireString(p, 'fingerprint'), optionalString(p, 'worktreeId')))
    handlers.set('comparison.cleanup.detached.preview', p => comparisons.previewDetachedCleanup(requireString(p, 'runId'), p.routeIds))
    handlers.set('comparison.cleanup.detached', p => comparisons.cleanupDetached(requireString(p, 'runId'), p.routeIds, p.items))
    handlers.set('comparison.cleanup.project.preview', p => comparisons.previewProjectCleanup(requireString(p, 'cwd')))
    handlers.set('comparison.cleanup.project.apply', p => comparisons.cleanupProjectWorktrees(requireString(p, 'cwd'), p.items))
    handlers.set('comparison.cleanup.project.restore', p => comparisons.changeProjectWorktree(requireString(p, 'cwd'),
      requireString(p, 'id'), requireString(p, 'fingerprint'), 'restore'))
    handlers.set('comparison.cleanup.restore', p => comparisons.restoreCleaned(requireString(p, 'runId'), requireString(p, 'routeId'),
      optionalString(p, 'fingerprint'), optionalString(p, 'worktreeId')))
  }
  handlers.set('comparison.cleanup.delete.preview', p => comparisons.previewDirectCleanup(requireString(p, 'runId'), p.routeIds))
  handlers.set('comparison.cleanup.delete', p => comparisons.deleteDirectCleanup(requireString(p, 'runId'), p.items, p.routeIds))
  handlers.set('comparison.cleanup.project.delete.preview', p => comparisons.previewDirectProjectCleanup(requireString(p, 'cwd'), optionalString(p, 'id')))
  handlers.set('comparison.cleanup.project.delete', p => comparisons.deleteProjectWorktrees(requireString(p, 'cwd'), p.items,
    p.skipProjectPreview === true))
  handlers.set('comparison.cleanup.project.purge', p => comparisons.changeProjectWorktree(requireString(p, 'cwd'),
    requireString(p, 'id'), requireString(p, 'fingerprint'), 'purge',
    !directWorktreeCleanupOnly && p.deleteBranch === true ? requireString(p, 'branchFingerprint') : undefined, directWorktreeCleanupOnly))
  handlers.set('comparison.cleanup.purge', p => comparisons.purgeCleaned(requireString(p, 'runId'), requireString(p, 'routeId'),
    requireString(p, 'fingerprint'), optionalString(p, 'worktreeId'),
    !directWorktreeCleanupOnly && p.deleteBranch === true ? requireString(p, 'branchFingerprint') : undefined, directWorktreeCleanupOnly))
  return handlers
}
