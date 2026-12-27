import { lastSourceEvent, completedTestTurns, sourceBusy } from './comparison-helpers.js'
import type { ComparisonIntegrationRecord, ComparisonMainlineVerification, ComparisonMergeRecord, ComparisonRun } from './comparison-types.js'
import { within } from './comparison-validation.js'
import type { ComparisonNative, ComparisonNativeObservation, WorkbenchHostPort } from './host.js'
import { testCommand } from './broadcast-results.js'
import { filterSkippedChecks, verifiedTestStatus, type TestEvidence } from './test-evidence.js'
import type { WorkbenchRuntime } from './workbench-runtime.js'

/** Unconfigured checks are independent. Only rerunning a failed command can clear its failure. */
export function recordVerification(verification: ComparisonMainlineVerification,
  tests: TestEvidence[], endSeq?: number): ComparisonMainlineVerification {
  const checks = new Map((verification.checks ?? []).map(check => [check.command, check.exitCode]))
  for (const test of tests) checks.set(test.command.trim(), test.provenance!.exitCode!)
  const evidence = tests.at(-1)!
  const failed = [...checks.values()].some(exit => exit !== 0)
  return {...verification, command: evidence.command, checks: Array.from(checks, ([command, exitCode]) => ({command, exitCode})),
    status: failed ? 'failed' : 'passed', evidence, endSeq: endSeq ?? evidence.provenance?.resultSeq,
    verifiedAt: now(), note: undefined}
}

// Older unconfigured receipts copied the last observed command into the filter.
// Retain that outcome, but allow independent commands on the same version.
function restoreVerification(run: ComparisonRun, verification: ComparisonMainlineVerification): ComparisonMainlineVerification {
  verification = filterSkippedChecks(verification, run.testCommand)
  const prior = verification.evidence
  if (run.testCommand || !prior || verification.checks || verification.command !== prior.command) return verification
  if (!testCommand({name: 'bash', arguments: {command: prior.command}})?.standalone) {
    return {...verification, command: undefined, status: 'pending', evidence: undefined, verifiedAt: undefined}
  }
  return verification.status !== 'pending' && prior.provenance?.exitCode !== undefined
    ? {...verification, checks: [{command: prior.command.trim(), exitCode: prior.provenance.exitCode}]} : verification
}

const INTEGRATION_FINGERPRINT_REFRESH_MS = 30_000
const now = () => new Date().toISOString()

/** Checks Git and native test evidence before the caller publishes a receipt update. */
export class IntegrationReceiptVerifier {
  private integrationVersionChecks = new Map<string, {receiptId: string; identity: string; contentFingerprint: string; at: number}>()

  constructor(private readonly native: Pick<ComparisonNative, 'observe' | 'readOwnEvents' | 'readSessionReferences' | 'readTestCheckoutWitnesses'>,
    private readonly runtime: Pick<WorkbenchRuntime, 'git' | 'snapshots' | 'worktrees'>,
    private readonly host: Pick<WorkbenchHostPort, 'archivedSessionIds'>) {}

  async refreshMerge(run: ComparisonRun, record: ComparisonMergeRecord): Promise<ComparisonMergeRecord> {
    const [head, branch, identity] = await Promise.all([
      this.runtime.worktrees.gitWorktreeHead(record.target.cwd).catch(() => undefined),
      this.runtime.worktrees.gitWorktreeBranch(record.target.cwd).catch(() => undefined),
      this.runtime.snapshots.readComparisonRepositoryIdentity(record.target.cwd).catch(() => undefined),
    ])
    const current = head === record.target.head && branch === record.target.branch && identity === run.mergeTarget?.repositoryIdentity
      ? await this.runtime.snapshots.inspectSnapshotSource(record.target.cwd, {includeUntracked: 'all'}).catch(() => undefined) : undefined
    const sameVersion = Boolean(current && current.head === record.target.head && !current.dirty &&
      current.contentFingerprint === record.verification?.version?.contentFingerprint &&
      await this.runtime.worktrees.gitWorktreeBranch(record.target.cwd).catch(() => undefined) === record.target.branch)
    const updated = structuredClone(record)
    if (updated.verification) updated.verification = restoreVerification(run, updated.verification)
    updated.targetChanged = !sameVersion
    // The merge definitely landed if its result commit is now on the target branch, even when later commits (or an
    // uncommitted edit) put the checkout past the exact merged version. This recovers a receipt whose write was lost.
    const landed = !sameVersion && identity && identity === run.mergeTarget?.repositoryIdentity
      ? await this.runtime.git.integrationBranchContains(record.target, identity).catch(() => false) : false
    if (record.status !== 'applied' && (sameVersion || landed)) {
      const observed = record.targetSessionId ? await this.native.observe(record.targetSessionId).catch(() => undefined) : undefined
      updated.status = 'applied'
      updated.appliedAt = now()
      if (updated.verification) updated.verification = {...updated.verification, status: 'pending', evidence: undefined, checks: undefined,
        endSeq: undefined, verifiedAt: undefined, sourceAtSeq: observed ? lastSourceEvent(observed) ?? -1 : -1,
        ...(landed && !sameVersion ? { note: '合入已落到目标分支，但目录已有新提交或未提交改动；请在目标分支复测。' } : {})}
      if (!observed) updated.targetSessionId = undefined
    }
    if (updated.status === 'applied' && sameVersion && identity && updated.verification) {
      const references = record.targetSessionId ? [{sessionId: record.targetSessionId, archived: false}]
        : await this.native.readSessionReferences(record.target.cwd).catch(() => [])
      for (const ref of references) {
        const selectedSessionId = run.routes.find(route => route.id === record.routeId)?.sessionId
        if (ref.archived || (ref.sessionId === selectedSessionId && !record.continuation?.completedAt)) continue
        const source = await this.native.observe(ref.sessionId).catch(() => undefined)
        if (!source || !within(record.target.cwd, source.cwd)) continue
        // A newly discovered target conversation must contain evidence after the actual merge.
        const afterTime = updated.targetSessionId ? undefined : Date.parse(updated.appliedAt ?? record.startedAt)
        const verification = await this.verifyMergeReceipt(record.target, identity, source, updated.verification, run.testCommand, afterTime)
        if (!verification) continue
        if (verification === 'target-changed') {
          updated.targetChanged = true
          break
        }
        updated.targetSessionId = ref.sessionId
        updated.verification = verification
        break
      }
    }
    return updated
  }

  private async readIntegrationTargetVersion({cwd, branch, head}: ComparisonIntegrationRecord['target']) {
    const [currentHead, currentBranch] = await Promise.all([
      this.runtime.worktrees.gitWorktreeHead(cwd).catch(() => undefined),
      this.runtime.worktrees.gitWorktreeBranch(cwd).catch(() => undefined),
    ])
    if (!branch || currentHead !== head || currentBranch !== branch) return
    const current = await this.runtime.snapshots.inspectSnapshotSource(cwd, {includeUntracked: 'all'}).catch(() => undefined)
    if (current?.repoRoot === cwd && current.head === head && !current.dirty && !current.untracked.length &&
        await this.runtime.worktrees.gitWorktreeBranch(cwd).catch(() => undefined) === branch) {
      return {head, contentFingerprint: current.contentFingerprint}
    }
  }

  async refreshIntegration(run: ComparisonRun, record: ComparisonIntegrationRecord,
    allowRecentIntegrationCheck: boolean): Promise<ComparisonIntegrationRecord> {
    const {cwd, head} = record.target
    const expectedIdentity = run.mergeTarget?.repositoryIdentity
    let verification = record.verification ? restoreVerification(run, record.verification) : {status: 'pending' as const, command: run.testCommand, sourceAtSeq: -1}
    const checked = this.integrationVersionChecks.get(run.id)
    // Git status catches normal edits immediately. Re-read raw bytes periodically because
    // a Git-clean checkout can still change in ways Git normalizes, such as line endings.
    const checkedAt = Date.now()
    const currentInGit = allowRecentIntegrationCheck && expectedIdentity && record.targetChanged === false && checked?.receiptId === record.id &&
      checked.identity === expectedIdentity && verification.version?.head === head &&
      verification.version.contentFingerprint === checked.contentFingerprint &&
      checkedAt >= checked.at && checkedAt - checked.at < INTEGRATION_FINGERPRINT_REFRESH_MS &&
      await this.runtime.git.isExactMergeTarget(expectedIdentity, record.target)
    const identity = currentInGit ? expectedIdentity : await this.runtime.snapshots.readComparisonRepositoryIdentity(cwd).catch(() => undefined)
    if (!identity || identity !== expectedIdentity) {
      this.integrationVersionChecks.delete(run.id)
      return {...record, targetSessionId: undefined, verification, targetChanged: true}
    }
    const observeTarget = async (sessionId: string) => {
      if (this.host.archivedSessionIds?.()?.includes(sessionId)) return
      const observed = await this.native.observe(sessionId).catch(() => undefined)
      if (observed?.sessionId === sessionId && await this.runtime.worktrees.gitWorktreeRoot(observed.cwd).catch(() => undefined) === cwd) return observed
    }
    const candidates = new Set([record.targetSessionId, run.entry === 'task' ? run.sourceSessionId : undefined,
      ...run.routes.filter(route => !route.cleanedAt && (route.repoRoot ?? route.cwd) === cwd).map(route => route.sessionId)])
    let session: Awaited<ReturnType<typeof observeTarget>>
    for (const sessionId of candidates) {
      if (sessionId && (session = await observeTarget(sessionId))) break
    }
    if (!session) {
      for (const ref of await this.native.readSessionReferences(cwd).catch(() => [])) {
        if (!ref.archived && !candidates.has(ref.sessionId) && (session = await observeTarget(ref.sessionId))) break
      }
    }
    const cleanVersion = currentInGit ? verification.version : await this.readIntegrationTargetVersion(record.target)
    const hadVersion = Boolean(verification.version)
    if (cleanVersion && !verification.version) verification = {...verification, version: cleanVersion}
    let targetChanged = !cleanVersion || cleanVersion.contentFingerprint !== verification.version?.contentFingerprint
    if (!currentInGit) {
      for (const [id, check] of this.integrationVersionChecks) {
        if (checkedAt - check.at >= INTEGRATION_FINGERPRINT_REFRESH_MS) this.integrationVersionChecks.delete(id)
      }
      if (cleanVersion && !targetChanged) {
        this.integrationVersionChecks.set(run.id, {receiptId: record.id, identity, contentFingerprint: cleanVersion.contentFingerprint, at: checkedAt})
      } else this.integrationVersionChecks.delete(run.id)
    }
    if (targetChanged && record.continuation?.targetHead && record.continuation.targetHead !== head) {
      return {...record, verification, targetChanged}
    }
    // A standalone target may have no conversation until the user opens it
    // for testing. Keep the time boundary from the verified checkout so the
    // first test is not lost when it finishes between workbench refreshes.
    if (!session) {
      if (targetChanged) verification = {...verification, unboundSince: undefined}
      else if (!verification.unboundSince || record.targetChanged) verification = {...verification, unboundSince: Date.now()}
    } else {
      const since = verification.unboundSince
      const bindAtCurrentEvent = () => ({...verification, unboundSince: undefined,
        sourceAtSeq: lastSourceEvent(session!) ?? -1, endSeq: undefined})
      if (!hadVersion || targetChanged || record.targetChanged || (session.sessionId !== record.targetSessionId && !since)) {
        verification = bindAtCurrentEvent()
      } else {
        const result = await this.verifyMergeReceipt(record.target, identity, session, verification, run.testCommand, since)
        if (result === 'target-changed') {
          this.integrationVersionChecks.delete(run.id)
          targetChanged = true
          verification = bindAtCurrentEvent()
        } else if (result) verification = {...result, unboundSince: undefined}
        else if (since && !sourceBusy(session) && session.childrenKnown === true) verification = bindAtCurrentEvent()
      }
    }
    return {...record, targetSessionId: session?.sessionId, verification, targetChanged}
  }

  private async verifyMergeReceipt(target: ComparisonMergeRecord['target'], identity: string, source: ComparisonNativeObservation,
    verification: ComparisonMainlineVerification, expected?: string, afterTime?: number): Promise<ComparisonMainlineVerification | 'target-changed' | undefined> {
    if (!verification.version || sourceBusy(source) || source.childrenKnown !== true) return
    const boundary = afterTime === undefined ? Math.max(verification.sourceAtSeq, verification.endSeq ?? -1) : -1
    if (afterTime === undefined && (lastSourceEvent(source) ?? -1) <= boundary) return
    const events = await this.native.readOwnEvents(source.sessionId).catch(() => [])
    const eligible = afterTime === undefined ? events : events.filter(event => event.time >= afterTime)
    const checkoutWitnesses = await this.native.readTestCheckoutWitnesses?.(source.sessionId).catch(() => undefined)
    const {tests, endSeq} = completedTestTurns(eligible, boundary, {sessionId: source.sessionId, initialCwd: source.cwd,
      testCommand: expected, checkoutWitnesses})
    const candidates = tests.filter(test => test.provenance?.standalone &&
      test.provenance.sessionId === source.sessionId && test.provenance.cwd === source.cwd &&
      (test.provenance.callSeq ?? -1) > boundary && ['passed', 'failed'].includes(verifiedTestStatus(test)) &&
      (!expected || test.command.trim() === expected.trim()))
    const test = candidates.at(-1)
    if (!test) return
    const [after, version, branch, observedIdentity] = await Promise.all([
      this.native.observe(source.sessionId).catch(() => undefined),
      this.runtime.snapshots.inspectSnapshotSource(target.cwd, {includeUntracked: 'all'}).catch(() => undefined),
      this.runtime.worktrees.gitWorktreeBranch(target.cwd).catch(() => undefined),
      this.runtime.snapshots.readComparisonRepositoryIdentity(target.cwd).catch(() => undefined),
    ])
    if (!after || sourceBusy(after) || after.childrenKnown !== true || lastSourceEvent(after) !== lastSourceEvent(source) ||
        after.cwd !== source.cwd) return
    // An unavailable read cannot establish drift or consume the test's event.
    if (!version || !branch || !observedIdentity) return
    if (version.repoRoot !== target.cwd || version.dirty || version.head !== verification.version.head ||
        version.contentFingerprint !== verification.version.contentFingerprint || branch !== target.branch || observedIdentity !== identity) {
      return 'target-changed'
    }
    const verified = candidates.filter(item => {
      const checkout = item.provenance?.checkout
      return checkout?.root === target.cwd && checkout.repositoryIdentity === identity && checkout.branch === target.branch &&
        checkout.head === version.head && checkout.contentFingerprint === version.contentFingerprint
    })
    const updated = verified.length ? recordVerification(verification, verified, endSeq) : verification
    if (verified.at(-1) !== test) {
      const checkout = test.provenance?.checkout
      const outcome = verifiedTestStatus(test) === 'passed' ? '命令成功' : '命令失败'
      return {...updated, status: updated.status === 'failed' ? 'failed' : 'pending', evidence: updated.status === 'failed' ? updated.evidence : test, verifiedAt: undefined, endSeq: endSeq ?? test.provenance?.resultSeq,
        note: outcome + (checkout ? '，执行版本与目标不符，请在目标分支复测' : '，目标版本待核验')}
    }
    return updated
  }
}
