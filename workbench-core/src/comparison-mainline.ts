import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { completedTestTurns, lastSourceEvent, mainlineReply, sourceBusy } from './comparison-helpers.js'
import { recordVerification } from './comparison-receipts.js'
import { captureRoundDiff } from './broadcast-results.js'
import {
  isNativeMainline,
  type ComparisonMainline,
  type ComparisonMainlineVerification,
  type ComparisonRun,
} from './comparison-types.js'
import type { ComparisonNative as Native, ComparisonNativeEvent, WorkbenchHostPort } from './host.js'
import type { WorkbenchRuntime } from './workbench-runtime.js'
import type { ComparisonSnapshot } from './comparison-snapshot.js'

const now = () => new Date().toISOString()
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export async function refreshMainlineEvidence(
  run: ComparisonRun,
  native: Native,
  host: WorkbenchHostPort,
  runtime: WorkbenchRuntime,
  save: (change: (saved: ComparisonRun) => void) => Promise<ComparisonRun>,
  evidenceJobs?: Array<() => Promise<void>>
) {
  if (
    run.entry === 'standalone' ||
    run.restoration ||
    (run.nativeWorkbench && !run.routes.some((route) => isNativeMainline(run, route)))
  )
    return
  let source: Awaited<ReturnType<Native['observe']>>
  try {
    source = await native.observe(run.sourceSessionId)
  } catch (error) {
    const note = message(error)
    if (run.mainline?.phase !== 'unavailable' || run.mainline.childrenKnown !== false || run.mainline.note !== note) {
      await save((saved) => {
        saved.mainline = {
          ...(saved.mainline ?? {
            sessionId: run.sourceSessionId,
            title: '原主线',
            generatedTitle: true,
            cwd: run.sourceCwd,
          }),
          phase: 'unavailable',
          children: saved.mainline?.children ?? [],
          childrenKnown: false,
          note,
        }
      })
    }
    return
  }
  const children = source.children ?? []
  const busy = sourceBusy(source)
  const lastEnd = [...source.events].reverse().find((event) => event.type === 'turn/end')
  const completeEvents = lastEnd ? source.events.slice(0, lastEnd.seq + 1) : []
  const { execution, endSeq } = mainlineReply(completeEvents, {
    sessionId: source.sessionId,
    testCommand: run.testCommand,
    initialCwd: source.cwd,
  })
  const turnStart = [...completeEvents].reverse().find((event) => event.type === 'turn/start')?.time
  const evidenceChildren = run.nativeWorkbench
    ? children.filter(
        (child) =>
          (endSeq === run.sourceAtSeq &&
            run.waitingChildren?.some((waiting) => waiting.sessionId === child.sessionId)) ||
          (Number.isFinite(turnStart) && Number.isFinite(child.lastTurnStartAt) && child.lastTurnStartAt! >= turnStart!)
      )
    : children
  const settled = !busy && source.childrenKnown === true
  const treeKey = JSON.stringify(
    evidenceChildren
      .map((child) => [child.sessionId, child.parentSessionId, child.lastEventSeq])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  )
  const key = endSeq === undefined ? undefined : `${run.snapshotId ?? ''}:${endSeq}:${settled ? treeKey : 'pending'}`
  let result = run.mainline?.result
  let evidenceKey = run.mainline?.evidenceKey
  const retrySnapshot = settled && Boolean(run.snapshot) && !result?.snapshotId
  // A running next turn does not rewrite an already fixed previous result.
  const captureResult =
    execution &&
    endSeq !== undefined &&
    (key !== evidenceKey || retrySnapshot) &&
    !(!settled && result?.endSeq === endSeq && result.snapshotId)
  const finish = async () => {
    if (captureResult && execution && endSeq !== undefined) {
      const previousResult = result
      result = {
        id: randomUUID(),
        createdAt: now(),
        status: execution.status === 'running' ? 'interrupted' : execution.status,
        replies: execution.replies,
        tests: execution.tests,
        model: execution.model,
        endSeq,
      }
      let baseline: ComparisonSnapshot | undefined
      try {
        baseline = await runtime.snapshots.readSnapshotReference(run.snapshot)
      } catch (error) {
        if (key === run.mainline?.evidenceKey && previousResult) result = { ...previousResult }
        result.note = `未固定主线代码结果：${message(error)}`
      }
      const root = baseline?.repoRoot
      const shared = run.routes.some(
        (route) => !isNativeMainline(run, route) && (route.cwd === source.cwd || (root && route.repoRoot === root))
      )
      const roundDiff = captureRoundDiff(
        host,
        source.sessionId,
        source.cwd,
        root,
        execution,
        shared,
        evidenceChildren.length > 0
      )
      evidenceKey = key
      if (settled && baseline && run.sourceAtSeq !== undefined) {
        try {
          if (run.nativeWorkbench && source.cwd !== run.sourceCwd) throw new Error('主线目录已变化。')
          for (const child of evidenceChildren) {
            if (child.active) continue
            const childEvents = await native.readOwnEvents(child.sessionId)
            const childEvidence = mainlineReply(childEvents, {
              sessionId: child.sessionId,
              testCommand: run.testCommand,
            }).execution
            if (childEvidence?.status === 'running') throw new Error('子任务已继续执行。')
            if (childEvidence)
              result.tests.push(
                ...childEvidence.tests.map((test) => ({
                  ...test,
                  output: `子任务：${child.title ?? child.sessionId}\n${test.output}`,
                }))
              )
          }
          const snapshot = await runtime.snapshots.captureResultSnapshot(source.cwd, { id: `mainline-${result.id}` })
          const after = await native.observe(run.sourceSessionId)
          if (
            sourceBusy(after) ||
            after.childrenKnown !== true ||
            after.cwd !== source.cwd ||
            lastSourceEvent(after) !== lastSourceEvent(source) ||
            !isDeepStrictEqual(after.children ?? [], children)
          ) {
            throw new Error('捕获期间主线或子任务发生变化。')
          }
          const diff = await runtime.snapshots.compareSnapshots(baseline, snapshot)
          Object.assign(result, {
            snapshot,
            baseCommit: baseline.baseCommit,
            snapshotId: snapshot.id,
            patch: diff.patch,
            truncated: diff.truncated,
            files: diff.files.map((file) => file.path),
            note: run.nativeWorkbench
              ? '主线累计改动相对共同提交，可能包含启动前的未提交改动。'
              : '主线及子任务空闲时的目录快照；差异相对新增窗口启动时的代码。',
          })
        } catch (error) {
          if (key === run.mainline?.evidenceKey && previousResult) result = { ...previousResult }
          result.note = `未固定主线代码结果：${message(error)}`
        }
      } else
        result.note ??= busy
          ? '主线或子任务仍在执行，此处展示最近已结束回合；代码结果尚未固定。'
          : source.childrenKnown !== true
            ? '子任务状态未确认，代码结果尚未固定。'
            : '尚未建立共同代码起点。'
      result.roundDiff = await roundDiff
    }
    const phase: ComparisonMainline['phase'] =
      source.activeTurnStartSeq !== null || source.status === 'running' || children.some((child) => child.active)
        ? 'running'
        : source.queued
          ? 'queued'
          : !source.childrenKnown
            ? 'idle'
            : execution?.status === 'running'
              ? 'idle'
              : (execution?.status ?? 'idle')
    const mainline: ComparisonMainline = {
      sessionId: source.sessionId,
      title: run.nativeWorkbench ? '主线' : '原主线',
      generatedTitle: true,
      cwd: source.cwd,
      model: source.model,
      branch:
        run.mainline?.cwd === source.cwd
          ? run.mainline.branch
          : await runtime.worktrees.gitWorktreeBranch(source.cwd).catch(() => undefined),
      phase,
      children,
      childrenKnown: source.childrenKnown === true,
      result,
      evidenceKey,
      results: run.mainline?.results ?? [],
      note:
        source.childrenKnown !== true
          ? '子任务状态未确认'
          : busy
            ? '主线及其子任务继续运行；新增窗口不会接管这些任务。'
            : undefined,
    }
    if (result && result.id !== run.mainline?.result?.id) mainline.results = [...(run.mainline?.results ?? []), result]
    const verification = settled
      ? await verifyMainlineApplication(native, runtime, run, source, completeEvents)
      : undefined
    const previous = run.mainline
    // Compare metadata as stored, without serializing the result inventories on each poll.
    const changed =
      !previous ||
      !isDeepStrictEqual(previous.result, result) ||
      !isDeepStrictEqual(previous.results, mainline.results) ||
      JSON.stringify({ ...previous, result: undefined, results: undefined }) !==
        JSON.stringify({ ...mainline, result: undefined, results: undefined })
    if (verification || changed)
      await save((saved) => {
        saved.mainline = mainline
        if (verification && saved.appliedResult) saved.appliedResult.verification = verification
      })
  }
  if (captureResult && run.nativeWorkbench && evidenceJobs) {
    // The native mainline is also a pane. Gather pane replies before its cumulative Git capture.
    evidenceJobs.push(finish)
    return source
  }
  await finish()
  return captureResult || run.appliedResult?.verification?.status === 'pending' ? undefined : source
}

export async function verifyMainlineApplication(
  native: Native,
  runtime: WorkbenchRuntime,
  run: ComparisonRun,
  source: Awaited<ReturnType<Native['observe']>>,
  completeEvents: ComparisonNativeEvent[]
): Promise<ComparisonMainlineVerification | undefined> {
  const verification = run.appliedResult?.verification
  const targetSessionId = run.appliedResult?.targetSessionId ?? run.sourceSessionId
  if (!verification?.version || source.sessionId !== targetSessionId || source.cwd !== run.sourceCwd) return
  const end = completeEvents.at(-1)?.seq
  if (end === undefined || end <= (verification.endSeq ?? verification.sourceAtSeq)) return
  const { tests } = completedTestTurns(completeEvents, verification.endSeq ?? verification.sourceAtSeq, {
    testCommand: run.testCommand,
    sessionId: targetSessionId,
    initialCwd: run.sourceCwd,
  })
  const candidates = tests.filter(
    (evidence) =>
      evidence.provenance?.standalone &&
      evidence.provenance.sessionId === targetSessionId &&
      evidence.provenance.cwd === run.sourceCwd &&
      (evidence.provenance.callSeq ?? -1) > verification.sourceAtSeq &&
      typeof evidence.provenance.exitCode === 'number' &&
      (evidence.status === 'passed' || evidence.status === 'failed') &&
      (!run.testCommand || evidence.command.trim() === run.testCommand.trim())
  )
  if (!candidates.length) return

  const version = await runtime.snapshots
    .inspectSnapshotSource(run.sourceCwd, { includeUntracked: 'all' })
    .catch(() => undefined)
  const after = await native.observe(targetSessionId).catch(() => undefined)
  if (
    !after ||
    sourceBusy(after) ||
    after.childrenKnown !== true ||
    after.cwd !== source.cwd ||
    lastSourceEvent(source) !== lastSourceEvent(after)
  )
    return
  if (
    version?.head !== verification.version.head ||
    version.contentFingerprint !== verification.version.contentFingerprint
  ) {
    return verification.status === 'pending'
      ? { ...verification, endSeq: end, note: '目标目录代码已变化，此次测试未计入已应用的版本。' }
      : undefined
  }
  return recordVerification(verification, candidates, end)
}
