// Regression cases and bounded properties. Replay generated inputs with PBT_SEED=<seed>.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createWebBroadcastView } from '../../workbench-ui/test/support/web-broadcast-view.mjs'
import { forAll, forAllCommands, gen } from './support/pbt.mjs'
import { coreModule, installTsLoader, uiModule, workspaceRoot } from './support/ts-loader.mjs'
import { sharedImportAllowed, moduleReferences, typescriptForBoundaryTests } from './support/module-boundaries.mjs'

await installTsLoader()

const { containsPath } = await import(coreModule('path-utils.ts'))
const { lfFromCrlf } = await import(coreModule('git-checkout.ts'))
const { createWorkbenchDataScope } = await import(coreModule('data-home.ts'))
const { durableWorktreeDirectoryIdentity, matchesRenumberedWorktreeDirectory, matchesReleasedWorktreeRepository } =
  await import(coreModule('worktree-identity.ts'))
const { adoptionRequestEvidence, forgetRunBlocker, referencedRunIds } = await import(coreModule('comparison-helpers.ts'))
const { adoptionRoundCandidates, adoptionRoundReady, comparisonAdoptionRoundProgress, orderedWorkbenchWindowIds } =
  await import(coreModule('comparison-types.ts'))
const { snapshotReferences } = await import(coreModule('comparison-snapshot-cleanup.ts'))
const { removeSessionFromComparisons, runReferencesSession, workbenchDeletionScope } =
  await import(coreModule('session-removal.ts'))
const { createSessionDeletion } = await import(coreModule('session-deletion.ts'))
const { NativeSessionDeleteError } = await import(coreModule('session-deletion-port.ts'))
const { ComparisonStore } = await import(coreModule('comparison-store.ts'))
const { ComparisonProcessCoordination } = await import(coreModule('comparison-store-lock.ts'))
const { testCommand, readBroadcastProgress, readNativeWorktreeDiff } = await import(coreModule('broadcast-results.ts'))
const { createWorkbenchHttpHandler } = await import(coreModule('api-transport.ts'))
const { createComparisonHandlers } = await import(coreModule('api.ts'))
const { launchCommitFailure } = await import(coreModule('comparison-launch-failure.ts'))
const { newerLayoutModel, comparisonLaunchDirty, workspaceChoice, layoutModelChanges } =
  await import(coreModule('comparison-validation.ts'))
const { createNamedWorktree, ensureReservedNamedWorktree, createWorktree } = await import(coreModule('worktree.ts'))
const { previewIntegration, applyIntegration } = await import(coreModule('comparison-git-merge.ts'))
const { inspectMergedWorktreeBranch, deleteMergedWorktreeBranch } = await import(coreModule('comparison-linked-cleanup.ts'))
const { inspectGitWorktreeRemoval, removeGitWorktree } = await import(coreModule('git-worktree-removal.ts'))
const { comparisonGitStatus } = await import(coreModule('comparison-git-status.ts'))
const { readComparisonRepositoryIdentity, captureComparisonSnapshot, materializeComparisonSnapshot } =
  await import(coreModule('comparison-snapshot.ts'))
const { previewLaunchCommit, applyLaunchCommit } = await import(coreModule('comparison-window-commit.ts'))
const { cleanupManagedRoute, inspectManagedRoute, inspectQuarantinedRoute, purgeManagedRoute } =
  await import(coreModule('comparison-cleanup.ts'))

const { subscribeToForeground } = await import(uiModule('foreground.ts'))
const { roundChangeCell, roundDiffHasFile } = await import(uiModule('comparison-client-helpers.ts'))
const { adoptionCleanupChoices } = await import(uiModule('comparison-cleanup-review.ts'))
const { setBrowserStorage } = await import(uiModule('browser-storage.ts'))
const { createWebChatWorkbench, mountWebChatGuest } = await import(uiModule('web-chat.ts'))

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function initTempRepo(t, { emptyFirstCommit = false } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'qask-pbt-repo-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const repo = join(base, 'repo')
  await mkdir(repo)
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'PBT'])
  git(repo, ['config', 'user.email', 'pbt@example.test'])
  if (emptyFirstCommit) {
    git(repo, ['commit', '--allow-empty', '-m', 'empty init'])
  } else {
    await writeFile(join(repo, 'README.md'), 'hello\n')
    git(repo, ['add', 'README.md'])
    git(repo, ['commit', '-m', 'init'])
  }
  return { base, repo }
}

// ---------------------------------------------------------------------------
// Class 1: Algebraic & Exact Spec Properties (P4, P9, Bugs #3, #15, #28, #30, #33)
// ---------------------------------------------------------------------------

test('[Bug #5/#6] lfFromCrlf converts CRLF pairs once and rejects mixed endings and forbidden control bytes', async () => {
  const chunkGen = gen.array(gen.oneOf(
    gen.constant(Buffer.from('abc')),
    gen.constant(Buffer.from('\t')),
    gen.constant(Buffer.from('\r\n')),
    gen.constant(Buffer.from('\n')),
    gen.constant(Buffer.from('\r')),
    gen.constant(Buffer.from([0x00])),
    gen.constant(Buffer.from([0x1f])),
    gen.constant(Buffer.from([0x7f])),
    gen.constant(Buffer.from('中文')),
  ), 20, 0)

  await forAll(chunkGen, (chunks) => {
    const buf = Buffer.concat(chunks)
    const out = lfFromCrlf(buf)
    let crlfCount = 0
    let forbidden = false
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i]
      if (b === 13 && buf[i + 1] === 10) { crlfCount++; i++ }
      else if ((b < 32 && b !== 9) || b === 127) { forbidden = true; break }
    }
    if (forbidden || crlfCount === 0) {
      assert.equal(out, undefined)
    } else {
      assert.ok(Buffer.isBuffer(out))
      assert.equal(out.length, buf.length - crlfCount)
      assert.equal(out.toString('binary'), buf.toString('binary').replaceAll('\r\n', '\n'))
      // Idempotence: output has no CRLF so applying again returns undefined
      assert.equal(lfFromCrlf(out), undefined)
    }
  }, { runs: 250 })
})

test('orderedWorkbenchWindowIds preserves a unique set of window IDs', async () => {
  const ids = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6']
  const pairGen = gen.record({
    windowIds: gen.map(gen.subset(ids), arr => arr),
    order: gen.array(gen.pick([...ids, 'ghost-1', 'ghost-2']), 10, 0),
  })
  await forAll(pairGen, ({ windowIds, order }) => {
    const result = orderedWorkbenchWindowIds(order, windowIds)
    assert.equal(result.length, windowIds.length)
    assert.deepEqual([...result].sort(), [...windowIds].sort())
    assert.equal(new Set(result).size, windowIds.length)
  }, { runs: 200 })
})

test('[Bug #15] containsPath satisfies reflexivity, transitivity, antisymmetry, and prefix-trap immunity', async () => {
  const segGen = gen.string('abc123_-', 6, 1)
  const pathGen = gen.map(gen.array(segGen, 5, 1), segs => '/' + segs.join('/'))
  await forAll(gen.record({ a: pathGen, first: segGen, second: segGen }), ({ a, first, second }) => {
    const b = a + '/' + first, c = b + '/' + second
    assert.equal(containsPath(a, a), true, 'reflexive')
    assert.equal(containsPath(a, b), true)
    assert.equal(containsPath(b, a), false)
    assert.equal(containsPath(b, c), true)
    assert.equal(containsPath(a, c), true)
    // Prefix trap: '/foo/bar' must NOT be inside '/foo/b' unless segment-aligned
    assert.equal(containsPath(a, a + 'x'), false, 'prefix trap immunity')
    assert.equal(containsPath(a, a + '/child'), true)
  }, { runs: 200 })
})

test('[Bug #3] portability guard recognizes host and SDK references and ignores commented imports', async () => {
  const ts = await typescriptForBoundaryTests()
  const badSpec = gen.pick([
    '@deepseek-ai/dsh-session',
    '@earendil-works/pi-agent-core',
    '../../dsh-plugin/src/index.js',
    '../../pi-plugin/src/host.js',
    '../../workbench-ui/src/layout-ui.js',
  ])
  const templateGen = gen.record({
    spec: badSpec,
    form: gen.pick(['import', 'import-type', 'export', 'dynamic', 'require', 'comment']),
  })
  await forAll(templateGen, ({ spec, form }) => {
    const code = form === 'import' ? `import ${JSON.stringify(spec)}`
      : form === 'import-type' ? `import type { X } from ${JSON.stringify(spec)}`
      : form === 'export' ? `export * from ${JSON.stringify(spec)}`
      : form === 'dynamic' ? `const x = import(${JSON.stringify(spec)})`
      : form === 'require' ? `const x = require(${JSON.stringify(spec)})`
      : `// import ${JSON.stringify(spec)}`
    const refs = moduleReferences(ts, join(workspaceRoot, 'workbench-core/src/fake.ts'), code)
    const violations = refs.filter(r => !sharedImportAllowed(join(workspaceRoot, 'workbench-core/src/fake.ts'), r.specifier, join(workspaceRoot, 'workbench-core/src')))
    if (form === 'comment') assert.equal(violations.length, 0)
    else assert.equal(violations.length, 1)
  }, { runs: 100 })
})

// ---------------------------------------------------------------------------
// Class 2: Worktree Identity Across OS Device Renumbering (Bug #7)
// ---------------------------------------------------------------------------

test('[Bug #7] worktree identity survives device renumbering but rejects inode/path/same-device mismatches', async () => {
  const identityGen = gen.record({
    path: gen.map(gen.string('abcde', 6, 1), s => `/repo/${s}/.git`),
    dev1: gen.bigInt(1n, 1000n),
    dev2: gen.bigInt(1n, 1000n),
    ino1: gen.bigInt(0n, 1000n),
    ino2: gen.bigInt(0n, 1000n),
    birth1: gen.bigInt(0n, 1000n),
    birth2: gen.bigInt(0n, 1000n),
    isDir: gen.bool(),
  })
  const legacyHash = (p, dev, ino) => createHash('sha256').update(JSON.stringify([p, String(dev), String(ino)])).digest('hex')

  await forAll(identityGen, ({ path, dev1, dev2, ino1, ino2, birth1, birth2, isDir }) => {
    const stat1 = { isDirectory: () => isDir, dev: dev1, ino: ino1, birthtimeNs: birth1 }
    const durable1 = durableWorktreeDirectoryIdentity(stat1)
    assert.equal(Boolean(durable1), isDir && ino1 > 0n && birth1 > 0n)

    const evidence = {
      commonPath: path,
      device: String(dev2),
      identity: legacyHash(path, dev2, ino2),
      legacyIdentity: (d) => legacyHash(path, d, ino2),
      durableIdentity: ino2 > 0n && birth2 > 0n ? 'git-common-v1:' + createHash('sha256').update(JSON.stringify([path, `worktree-directory-v1:${ino2}:${birth2}`])).digest('hex') : undefined,
    }
    const savedRepo = legacyHash(path, dev1, ino2)
    const dirMatched = matchesRenumberedWorktreeDirectory(
      evidence,
      savedRepo,
      `${dev1}:${ino1}`,
      `${dev2}:${ino2}`,
    )
    assert.equal(dirMatched, dev1 !== dev2 && ino1 === ino2 && ino1 > 0n)
    if (ino2 > 0n) {
      const previousDevice = dev2 + 1n
      const saved = legacyHash(path, previousDevice, ino2)
      assert.equal(matchesRenumberedWorktreeDirectory(evidence, saved, `${previousDevice}:${ino2}`, `${dev2}:${ino2}`), true)
      assert.equal(matchesRenumberedWorktreeDirectory(evidence, legacyHash(path + '/other', previousDevice, ino2),
        `${previousDevice}:${ino2}`, `${dev2}:${ino2}`), false)
    }

    // Released repo strictly prefers durableIdentity when stored (never falls back to legacy)
    const releasedMatched = matchesReleasedWorktreeRepository(
      evidence,
      { repositoryIdentity: evidence.identity, durableRepositoryIdentity: 'git-common-v1:' + '0'.repeat(64) },
    )
    assert.equal(releasedMatched, false, 'must reject durable mismatch even if legacy matches')
  }, { runs: 200 })
})

// ---------------------------------------------------------------------------
// Class 3: GC Referential Integrity, Snapshot Refs & O(R) == O(R^2) Equivalence (Bugs #2, #9)
// ---------------------------------------------------------------------------

test('[Bugs #2/#9] indexed forget checks match a scan and snapshot references include run, route and prior attempts', async () => {
  const runIds = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5']
  const snapIds = ['committed-' + 'a'.repeat(64), 'committed-' + 'b'.repeat(64), 'snap-c']
  const optRun = gen.oneOf(gen.constant(undefined), gen.pick(runIds))
  const optSnap = gen.oneOf(gen.constant(undefined), gen.pick(snapIds))

  const dbGen = gen.record({
    runs: gen.array(gen.record({
      id: gen.pick(runIds),
      phase: gen.pick(['ready', 'running', 'cancelled']),
      dismissedAt: gen.oneOf(gen.constant(undefined), gen.constant('2026-01-01T00:00:00Z')),
      parentRunId: optRun,
      priorRunId: optRun,
      appRunId: optRun,
      snapA: optSnap,
      snapB: optSnap,
      snapC: optSnap,
    }), 6, 1),
    contRun: optRun,
  })

  await forAll(dbGen, ({ runs: rawRuns, contRun }) => {
    // Ensure unique run IDs
    const seen = new Set()
    const uniqueRaw = rawRuns.filter(r => !seen.has(r.id) && seen.add(r.id))
    const runs = uniqueRaw.map(r => ({
      id: r.id,
      taskId: 't-' + r.id,
      entry: 'standalone',
      sourceSessionId: 'src-' + r.id,
      sourceCwd: '/tmp/p',
      createdAt: '2026-01-01T00:00:00Z',
      phase: r.phase,
      dismissedAt: r.dismissedAt,
      parentRunId: r.parentRunId,
      snapshot: r.snapA ? { committedSnapshotRef: r.snapA } : undefined,
      selectionHistory: r.priorRunId ? [{ routeId: 'w1', selectedAt: '2026-01-01T00:00:00Z', priorDecision: { runId: r.priorRunId, decisionId: 'd1' } }] : undefined,
      applicationIntent: r.appRunId ? { routeId: 'w1', resultId: 'res', fingerprint: 'fp', previousContinuation: { sessionId: 's', runId: r.appRunId, routeId: 'w1' } } : undefined,
      routes: [{
        id: 'w1', sessionId: 's-' + r.id, dispatches: [],
        workspaceSnapshot: r.snapB ? { id: r.snapB } : undefined,
        priorAttempts: r.snapC ? [{ sessionId: 'old-' + r.id, workspaceSnapshot: { committedSnapshotRef: r.snapC } }] : undefined,
      }],
    }))
    const db = {
      version: 1,
      settings: { automatic: 'explicit', defaultPresetId: '', presets: [], stopOthersOnSelect: false },
      runs,
      continuations: contRun ? { taskX: { sessionId: 's', runId: contRun, routeId: 'w1' } } : {},
    }
    const fastSet = referencedRunIds(db)
    for (const run of db.runs) {
      assert.equal(forgetRunBlocker(run, db, false, fastSet), forgetRunBlocker(run, db, false),
        'O(R) indexed forgetRunBlocker must match O(R^2) brute-force exactly')
    }
    assert.deepEqual(snapshotReferences(db), new Set(uniqueRaw.flatMap(r => [r.snapA, r.snapB, r.snapC]).filter(Boolean)))
  }, { runs: 150 })
})

// ---------------------------------------------------------------------------
// Class 4: State-Machine & Causal Ordering Properties (Bugs #4, #20, #21, #8, #10, C15a, C15e)
// ---------------------------------------------------------------------------

test('[Bug #20] adoptionRoundReady & progress derive purely from live candidates (zero stale state on detach)', async () => {
  const row = gen.record({
    state: gen.pick(['live', 'live', 'transition', 'observed', 'detached', 'cleaned', 'purged', 'released']),
    binding: gen.pick(['current', 'unlisted', 'missing', 'waiting', 'old-session']),
  })
  function check(rows) {
    const ids = rows.map((_, i) => 'r' + i)
    const routes = rows.map(({state}, i) => ({
      id: ids[i], sessionId: 's' + i, workspaceTransition: state === 'transition' || undefined,
      observedWorkspace: state === 'observed' || undefined, detachedAt: state === 'detached' || undefined,
      cleanedAt: state === 'cleaned' || undefined, purgedAt: state === 'purged' || undefined,
      releasedWorktree: state === 'released' || undefined,
    }))
    const round = {
      decisionId: 'current',
      routeIds: ids.filter((_, i) => rows[i].binding !== 'unlisted'),
      bindings: Object.fromEntries(rows.flatMap(({binding}, i) => binding === 'missing' ? [] : [
        [ids[i], {sourceSessionId: 'parent' + i, sessionId: binding === 'waiting' ? undefined
          : binding === 'old-session' ? 'old' + i : 's' + i, waiting: binding === 'waiting'}],
      ])),
    }
    const run = {id: 'run', entry: 'task', nativeWorkbench: true, sourceSessionId: 'source',
      adoptionRound: round, routes: [...routes, {id: 'mainline', sessionId: 'source'}]}
    const eligible = ids.filter((_, i) => ['live', 'transition', 'observed'].includes(rows[i].state))
    const bound = eligible.filter(id => {
      const {state, binding} = rows[ids.indexOf(id)]
      return state === 'live' && binding === 'current'
    })
    assert.deepEqual(adoptionRoundCandidates(run).map(route => route.id), eligible)
    for (const decision of ['current', 'old']) {
      const count = decision === 'current' ? bound.length : 0
      const ready = count > 0 && count === eligible.length
      const progress = comparisonAdoptionRoundProgress(run, decision, 'r0')
      assert.deepEqual([progress.decisionId, progress.total, progress.readyCount, progress.ready],
        [decision, eligible.length, count, ready])
      const pending = eligible.filter(id => decision !== 'current' || !bound.includes(id))
      assert.equal(progress.activeRoute?.id, pending.includes('r0') ? 'r0' : undefined)
      assert.deepEqual(progress.waitingRoutes?.map(route => route.id) ?? [],
        pending.filter(id => decision === 'current' && id !== 'r0' && rows[ids.indexOf(id)].binding === 'waiting'))
      assert.equal(adoptionRoundReady(run, {...round, decisionId: decision}), ready)
      if (decision === 'current') assert.equal(adoptionRoundReady(run), ready)
    }
    assert.equal(adoptionRoundReady(run, undefined), false)
    assert.equal(adoptionRoundReady({...run, adoptionRound: undefined}, round), false)
    assert.equal(adoptionRoundReady(run, {...round, bindings: {}}), false)
    const newDecision = {...run, selection: {decisionId: 'next'}}
    assert.equal(comparisonAdoptionRoundProgress(newDecision, 'current').readyCount, 0)
    assert.equal(adoptionRoundReady(newDecision, round), false)
    assert.equal(adoptionRoundReady(newDecision, {...round, decisionId: 'next'}), bound.length > 0 && bound.length === eligible.length)
  }
  check([{state: 'live', binding: 'current'}])
  check([{state: 'live', binding: 'current'}, {state: 'live', binding: 'waiting'}])
  for (const sessionId of [undefined, '']) {
    const run = {id: 'run', routes: [{id: 'r', sessionId}], adoptionRound: {
      decisionId: 'current', routeIds: ['r'], bindings: {r: {sessionId}},
    }}
    const {total, readyCount, ready} = comparisonAdoptionRoundProgress(run, 'current')
    assert.deepEqual([total, readyCount, ready], [1, 0, false])
  }
  await forAll(gen.array(row, 6), check, {runs: 200})
})

test('[Bug #21 / C15a] adoptionRequestEvidence enforces strict turn brackets & resets cancelled inbox entries', async () => {
  const reqId = 'req-target'
  const opGen = gen.pick(['turn_start', 'turn_end_ok', 'turn_end_err', 'user_match', 'user_other', 'splice_in', 'splice_cancel'])
  await forAll(gen.array(opGen, 14, 1), (ops) => {
    const events = []
    let turnCounter = 0
    let activeTurn
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      const seq = i
      if (op === 'turn_start') {
        activeTurn = ++turnCounter
        events.push({ seq, time: 1000 + i, type: 'turn/start', data: { turn: activeTurn } })
      } else if (op === 'turn_end_ok' || op === 'turn_end_err') {
        events.push({ seq, time: 1000 + i, type: 'turn/end', data: { turn: activeTurn ?? 1, reason: { kind: op === 'turn_end_ok' ? 'completed' : 'cancelled' } } })
        activeTurn = undefined
      } else if (op === 'user_match') {
        events.push({ seq, time: 1000 + i, type: 'user/message', data: { message: { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'hi' }] } } })
      } else if (op === 'user_other') {
        events.push({ seq, time: 1000 + i, type: 'user/message', data: { message: { source: { kind: 'user', rpcId: 'other' }, content: [{ type: 'text', text: 'x' }] } } })
      } else if (op === 'splice_in') {
        events.push({ seq, time: 1000 + i, type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user', rpcId: reqId } }] } })
      } else if (op === 'splice_cancel') {
        events.push({ seq, time: 1000 + i, type: 'agent/inbox/spliced', data: { removed: [{ source: { kind: 'user', rpcId: reqId } }] } })
      }
    }
    const dispatch = { id: 'd1', requestId: reqId, question: 'hi', text: 'hi', mode: 'queue', createdAt: '2026-01-01T00:00:00Z', phase: 'completed' }
    const result = { id: 'res1', createdAt: '2026-01-01T00:00:00Z', replies: ['ok'], tests: [], status: 'completed', endSeq: events.length - 1 }
    const ev = adoptionRequestEvidence(events, dispatch, result)
    if (ev) {
      // Evidence seq must point to either a live splice_in or user_match, and NEVER to a cancelled splice_in
      assert.ok(ev.seq >= 0 && ev.seq <= result.endSeq)
      const matchedEvent = events[ev.seq]
      assert.ok(matchedEvent.type === 'user/message' || matchedEvent.type === 'agent/inbox/spliced')
    }
  }, { runs: 250 })

  // Direct C15a counterexample verification: cancel old splice (seq 1), re-splice (seq 4), run turn (seq 5..7)
  const req = { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'hi' }] }
  const events = [
    { seq: 0, time: 10, type: 'agent/inbox/spliced', data: { inserted: [req] } },
    { seq: 1, time: 11, type: 'agent/inbox/spliced', data: { removed: [req] } },
    { seq: 2, time: 20, type: 'agent/inbox/spliced', data: { inserted: [req] } },
    { seq: 3, time: 21, type: 'turn/start', data: { turn: 1 } },
    { seq: 4, time: 22, type: 'user/message', data: { turn: 1, message: req } },
    { seq: 5, time: 23, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const ev = adoptionRequestEvidence(events, { requestId: reqId }, { status: 'completed', endSeq: 5 })
  assert.equal(ev?.seq, 2, 'C15a: must report re-submitted seq 2, not cancelled seq 0')
  const read = history => adoptionRequestEvidence(history, {requestId: reqId}, {status: 'completed', endSeq: 5})
  assert.equal(read(events.filter(event => event.seq !== 2))?.seq, 4, 'canceled queue entry cannot authorize later completion')
  assert.equal(read(events.filter(event => event.seq !== 3)), undefined, 'the request needs an enclosing turn')
  assert.equal(read(events.slice(0, -1)), undefined, 'the turn must finish')
  assert.equal(read([...events.slice(0, -1), {...events.at(-1), data: {turn: 2, reason: {kind: 'completed'}}}]), undefined)
})

test('[Bug #8 / C15e] test evidence is fail-closed on exit conflicts & readNativeWorktreeDiff deduplicates stats', async () => {
  const sessionId = 'session-1'
  const checkout = {root: '/repo', branch: 'main', head: 'a'.repeat(40),
    repositoryIdentity: 'b'.repeat(64), contentFingerprint: 'c'.repeat(64)}
  const observed = new Set()
  function check({standalone, metaExit, jobExit, witnessExit, matchingCwd, isError}) {
    const command = standalone ? 'npm test' : 'cd sub && npm test'
    const job = {jobId: 'job', owner: sessionId, kind: 'bash', toolCall: {callId: 'c1'}}
    const history = [
      {type: 'turn/start', data: {turn: 1}},
      {type: 'user/message', data: {turn: 1, message: {source: {kind: 'user', rpcId: 'r1'}}}},
      {type: 'tool/call', data: {turn: 1, name: 'bash', callId: 'c1', arguments: JSON.stringify({command})}},
      ...(jobExit === undefined ? [] : [
        {type: 'job/registered', data: job},
        {type: 'job/settled', data: {...job, cause: 'producer', producerReported: true, detail: 'exit code: ' + jobExit}},
      ]),
      {type: 'tool/result', data: {turn: 1, meta: {cwd: '/repo', exitCode: metaExit},
        message: {toolCallId: 'c1', isError, content: [{type: 'text', text: 'done'}]}}},
      {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
    ].map((event, seq) => ({...event, seq}))
    const checkoutWitnesses = witnessExit === undefined ? [] : [
      {sessionId, callId: 'c1', command, cwd: matchingCwd ? '/repo' : '/other', exitCode: witnessExit, checkout},
    ]
    const tests = readBroadcastProgress(history, 'r1', undefined, {sessionId, checkoutWitnesses}).execution.tests
    assert.equal(tests.length, 1)
    const [result] = tests
    const exits = new Set([metaExit, jobExit].filter(value => value !== undefined))
    const exit = exits.size === 1 ? [...exits][0] : undefined
    const expected = !standalone || exit === undefined || (exit === 0 && isError)
      ? 'reported' : exit === 0 ? 'passed' : 'failed'
    assert.equal(result.status, expected)
    assert.equal(result.provenance.exitCode, exit)
    assert.equal(result.provenance.standalone, standalone)
    const witnessed = expected !== 'reported' && matchingCwd && witnessExit === exit
    assert.deepEqual(result.provenance.checkout, witnessed ? checkout : undefined)
    observed.add(result.status)
    if (result.provenance.checkout) observed.add('checkout')
    if (exits.size > 1 && result.status === 'reported') observed.add('conflicting exits')
  }
  for (const metaExit of [undefined, 0, 1]) {
    for (const jobExit of [undefined, 0, 1]) {
      for (const witnessExit of [undefined, 0, 1]) {
        for (const standalone of [false, true]) for (const isError of [false, true]) for (const matchingCwd of [false, true]) {
          check({standalone, metaExit, jobExit, witnessExit, matchingCwd, isError})
        }
      }
    }
  }
  assert.deepEqual(observed, new Set(['passed', 'failed', 'reported', 'checkout', 'conflicting exits']))

  // C15e counterexample: duplicate normalized paths ('./a.ts' and 'a.ts')
  const diff = await readNativeWorktreeDiff({
    summary: () => ({
      cwd: '/repo', total: 2,
      files: [{ path: './a.ts', added: 2, deleted: 1 }, { path: 'a.ts', added: 2, deleted: 1 }],
    }),
    diff: async () => ({ kind: 'text', before: true, after: true, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+x'] }] }),
  }, 's1', 1, { path: '/repo', cwd: '/repo' })
  assert.ok(diff)
  assert.equal(diff.files.length, 1)
  assert.equal(diff.stats.length, 1, 'C15e: stats must be deduplicated to match files')
})

test('[Bug #10] subscribeToForeground deduplicates <150ms focus/visibility pairs and newerLayoutModel is strict', async () => {
  const timelineGen = gen.array(gen.record({
    kind: gen.pick(['focus', 'blur', 'visible', 'hidden']),
    dt: gen.int(0, 300),
  }), 25, 1)
  await forAll(timelineGen, (events) => {
    let nowMs = 1000
    let hidden = false
    let hasFocus = true
    const winListeners = new Map()
    const docListeners = new Map()
    const targetWindow = {
      addEventListener: (k, fn) => winListeners.set(k, fn),
      removeEventListener: (k) => winListeners.delete(k),
    }
    const targetDoc = {
      get visibilityState() { return hidden ? 'hidden' : 'visible' },
      hasFocus: () => hasFocus,
      addEventListener: (k, fn) => docListeners.set(k, fn),
      removeEventListener: (k) => docListeners.delete(k),
    }
    const realNow = Date.now
    const prevAdd = globalThis.addEventListener
    const prevRemove = globalThis.removeEventListener
    const prevDoc = globalThis.document
    Date.now = () => nowMs
    globalThis.addEventListener = targetWindow.addEventListener
    globalThis.removeEventListener = targetWindow.removeEventListener
    globalThis.document = targetDoc
    const fires = []
    try {
      const sub = subscribeToForeground(() => fires.push({ t: nowMs, active: !hidden && hasFocus }))
      winListeners.get('focus')()
      nowMs += 149
      docListeners.get('visibilitychange')()
      assert.equal(fires.length, 1)
      nowMs++
      docListeners.get('visibilitychange')()
      assert.equal(fires.length, 2)
      for (const e of events) {
        nowMs += e.dt
        if (e.kind === 'focus') { hasFocus = true; winListeners.get('focus')?.() }
        else if (e.kind === 'blur') { hasFocus = false; winListeners.get('blur')?.() }
        else if (e.kind === 'visible') { hidden = false; docListeners.get('visibilitychange')?.() }
        else { hidden = true; docListeners.get('visibilitychange')?.() }
      }
      sub.dispose()
    } finally {
      Date.now = realNow
      globalThis.addEventListener = prevAdd
      globalThis.removeEventListener = prevRemove
      globalThis.document = prevDoc
    }
    for (const f of fires) assert.equal(f.active, true, 'must never fire while inactive')
  }, { runs: 100 })

  // Monotonic layout model revision ordering
  const revGen = gen.record({
    time: gen.int(0, 10),
    sessionId: gen.oneOf(gen.constant(undefined), gen.pick(['s1', 's2'])),
    seq: gen.oneOf(gen.constant(undefined), gen.int(0, 5)),
  })
  await forAll(gen.record({ a: revGen, b: revGen }), ({ a, b }) => {
    assert.equal(newerLayoutModel(a, null), true)
    if (newerLayoutModel(a, b)) assert.equal(newerLayoutModel(b, a), false, 'strict antisymmetry')
  }, { runs: 150 })
})

// ---------------------------------------------------------------------------
// Class 5: Session Removal, Deletion Scope & Lock Ownership (Bugs #14, C2, C3)
// ---------------------------------------------------------------------------

test('[Bug #14 / C2 / C3] removeSessionFromComparisons scrubs all refs & workbenchDeletionScope blocks retained directDeleteIntent', async () => {
  const sGen = gen.pick(['S1', 'S2', 'S3'])
  await forAll(gen.record({ target: sGen, hasPrep: gen.bool(), hasRetained: gen.bool(), hasDirectIntent: gen.bool() }),
    ({ target, hasPrep, hasRetained, hasDirectIntent }) => {
      const db = {
        version: 1,
        settings: { automatic: 'explicit', defaultPresetId: '', presets: [], stopOthersOnSelect: false },
        runs: [{
          id: 'run1', taskId: target, entry: 'task', sourceSessionId: target, sourceCwd: '/repo',
          createdAt: '2026-01-01T00:00:00Z', phase: 'ready',
          selectionHistory: [{ routeId: 'ghost', selectedAt: '2026-01-01T00:00:00Z', priorSessionId: target }],
          routes: [{
            id: 'r1', sessionId: 'other-sess', cwd: '/wt/1', dispatches: [],
            implementationPreparation: hasPrep ? { attempt: 9, fromSessionId: target, createdAt: '2026-01-01T00:00:00Z' } : undefined,
          }],
          retainedWorktrees: hasRetained ? [{
            id: 'wt1', routeId: 'r1', title: 'w1', path: '/wt/old', cwd: '/wt/old',
            sessionId: 'other-sess', routeKey: 'r1-1', sourceRoot: '/repo',
            cleanupArchivedSessionIds: [target, 'keep-me'],
            ...(hasDirectIntent ? { directDeleteIntent: { fingerprint: 'f'.repeat(64) } } : {}),
          }] : undefined,
        }],
        continuations: {},
      }
      if (hasRetained && hasDirectIntent) {
        assert.throws(() => workbenchDeletionScope(db, db.runs[0]), /尚未完成/, 'C3: must block retained directDeleteIntent')
      }
      removeSessionFromComparisons(db, target)
      for (const run of db.runs) {
        assert.equal(runReferencesSession(run, target), false, 'C2: zero dangling refs to deleted session after scrub')
      }
    }, { runs: 100 })

  // Bug #14: EEXIST caller in createSessionDeletion must never unlink another caller's pending file
  const dir = await mkdtemp(join(tmpdir(), 'qask-pbt-del-'))
  try {
    let busyOnce = true
    const native = {
      preview: async () => ({ title: 'T', revision: 'rev-1', artifactDirectories: [], requiresRestart: false }),
      remove: async () => { if (busyOnce) { busyOnce = false; throw new NativeSessionDeleteError('busy', 'busy') } },
      descendants: async () => [],
    }
    const comparisons = {
      sessionRemovalImpact: async () => ({ directories: [], workbenches: [] }),
      forgetSession: async (_id, fn) => fn(),
    }
    const del = createSessionDeletion(native, comparisons, dir)
    const p = await del.preview('sess-1')
    // Pre-create pending file as if another caller already created it
    await writeFile(join(dir, 'sess-1.json'), JSON.stringify({ sessionId: 'sess-1', revision: 'rev-1' }) + '\n')
    await assert.rejects(() => del.remove('sess-1', p.token), {code: 'busy'})
    // Pending file must STILL exist because this caller hit EEXIST (did not create it)
    const stillThere = await readFile(join(dir, 'sess-1.json'), 'utf8')
    assert.ok(stillThere.includes('rev-1'))
    const retry = await del.preview('sess-1')
    assert.equal(retry.pending, true)
    assert.deepEqual(await del.remove('sess-1', retry.token), {status: 'removed'})
    await assert.rejects(lstat(join(dir, 'sess-1.json')), {code: 'ENOENT'})
    busyOnce = true
    const fresh = await del.preview('sess-2')
    await assert.rejects(del.remove('sess-2', fresh.token), {code: 'busy'})
    await assert.rejects(lstat(join(dir, 'sess-2.json')), {code: 'ENOENT'})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Class 6: Store coordination and non-canonical directories
// ---------------------------------------------------------------------------

test('[Bug #23 / C16] coordinated store creates its directory and activity leases share while excluding maintenance', async (t) => {
  // C16: Nonexistent directory under tmpdir() (symlinked /var -> /private/var on macOS)
  const parent = await mkdtemp(join(tmpdir(), 'qask-pbt-symlink-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const scope = createWorkbenchDataScope({
    stateDirectory: join(parent, 'state'),
    snapshotVault: join(parent, 'vault'),
    sessionDeletionDirectory: join(parent, 'del'),
  })
  const explicitNonexistentDir = join(parent, 'not-created-yet')
  const store = new ComparisonStore(scope, { directory: explicitNonexistentDir, coordinateProcesses: true })
  await store.update(db => { db.settings.stopOthersOnSelect = true })
  assert.equal((await store.readMetadata()).settings.stopOthersOnSelect, true)

  // Concurrent activities share the directory. A held activity excludes maintenance.
  const lockDir = join(await realpath(parent), 'lock-test')
  const coord = new ComparisonProcessCoordination(lockDir)
  let shared = false
  let maintenanceRan = false
  await coord.withOperation('activity', async () => {
    await coord.withOperation('activity', async () => { shared = true })
    await coord.tryMaintenance(async () => { maintenanceRan = true })
  })
  assert.equal(shared, true)
  assert.equal(maintenanceRan, false, 'maintenance must NOT run while activity lease is held')
})

// ---------------------------------------------------------------------------
// Class 7: Path Redaction, HTTP Error Boundary, Validation, Diff Index, Cleanup Pairing (Bugs #24, #28, #29, #33)
// ---------------------------------------------------------------------------

test('[Bugs #24/#28/#29] path redaction, HTTP error boundary, validation and diff cells', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'qask-pbt-redact-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pathStrGen = gen.record({
    prefix: gen.string('abc 123', 40, 0),
    secret: gen.pick(['/Users/alice/secret/repo.ts', '/private/var/folders/xx/file', 'C:\\Users\\bob\\project\\a.ts', 'D:/work/app/src/index.ts']),
    suffix: gen.string('xyz 中文 ', 400, 0),
  })
  await forAll(pathStrGen, async ({ prefix, secret, suffix }) => {
    const err = await launchCommitFailure(dir, new Error(`${prefix} ${secret} ${suffix}`), '/Users/alice/secret')
    assert.ok(err.message.length <= 400)
    assert.equal(err.message.includes(secret), false)
    assert.match(err.message, /路径已省略/)
  }, { runs: 40 })

  // Bug #24: HTTP handler never leaks raw Error messages
  const handler = createWorkbenchHttpHandler(new Map([['boom', () => { throw new Error('secret /Users/alice/db') }]]))
  const res = {
    statusCode: 0, headers: {}, body: '',
    writeHead(s, h) { this.statusCode = s; this.headers = h },
    end(b) { this.body = b },
  }
  const req = {
    method: 'POST', url: '/multipane/api/boom', headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from('{}') },
  }
  await handler(req, res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.body.includes('/Users/alice'), false)

  // Bug #28/#30 validation boundaries
  await forAll(gen.oneOf(gen.constant('bad'), gen.constant(123), gen.constant([]), gen.constant({ choice: 'invalid' })), (bad) => {
    assert.throws(() => comparisonLaunchDirty(bad))
  }, { runs: 40 })
  await forAll(gen.pick(['-badref', 'has space', 'has\0nul']), (badRef) => {
    assert.throws(() => workspaceChoice({ mode: 'create', baseRef: badRef }))
  }, { runs: 20 })
  assert.throws(() => layoutModelChanges([{ layout: 'dual', index: 2, model: null }]))

  // Native diff producers deduplicate paths. Query present and absent paths in each generated diff.
  await forAll(gen.record({
    files: gen.array(gen.string('abc/', 8, 1), 15, 0),
    query: gen.string('abc/', 8, 1),
    truncated: gen.bool(),
  }), ({ files, query, truncated }) => {
    const paths = [...new Set(files)]
    const diff = { files: paths, stats: paths.slice(0, 5).map((path, added) => ({path, added, removed: 0})), truncated }
    for (const path of [...paths, query, 'absent']) {
      assert.equal(roundDiffHasFile(diff, path), paths.includes(path))
      const stat = diff.stats.find(s => s.path === path)
      const expected = stat ? `+${stat.added} −${stat.removed}` : paths.includes(path) ? '已改动' : truncated ? '待核实' : '—'
      assert.equal(roundChangeCell(diff, path), expected)
    }
  }, { runs: 150 })

})

test('[Bug #33] paired cleanup selects approved directory+branch pairs and authorized branch-only retries', () => {
  const key = 'retained-worktree'
  let pairs = 0, branchOnly = 0
  for (let flags = 0; flags < 256; flags++) {
    const bit = n => Boolean(flags & (1 << n))
    const item = {routeId: 'route', worktreeId: key, canRemove: bit(0), canDeleteBranch: bit(1),
      directoryRemoved: bit(2), branchDeleted: bit(3),
      fingerprint: bit(4) ? 'directory-fingerprint' : undefined, branchFingerprint: bit(5) ? 'branch-fingerprint' : undefined}
    const review = {items: [item], selections: new Set(bit(6) ? [key] : []), branchSelections: new Set(bit(7) ? [key] : [])}
    const allowedBranch = bit(1) && !bit(3) && bit(4) && bit(5)
    const pair = allowedBranch && bit(0) && !bit(2) && bit(6)
    const leftover = allowedBranch && bit(2) && bit(7)
    const choices = adoptionCleanupChoices(review, true)
    assert.deepEqual([...choices.selections], pair ? [key] : [])
    assert.deepEqual([...choices.branchSelections], pair || leftover ? [key] : [])
    if (choices.selections.size) pairs++
    else if (choices.branchSelections.size) branchOnly++
    assert.deepEqual(adoptionCleanupChoices(review, false), review)
    for (const paired of [false, true]) {
      const rejected = adoptionCleanupChoices({...review, error: 'stale'}, paired)
      assert.equal(rejected.selections.size + rejected.branchSelections.size, 0)
    }
  }
  assert.equal(pairs, 2)
  assert.equal(branchOnly, 4)
})

test('[Bug #26] CI and publish package jobs pin the Linux validation runner', async () => {
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/publish-npm.yml']) {
    const yaml = await readFile(join(workspaceRoot, file), 'utf8')
    const packageJob = /^  package:\s*\n([\s\S]*?)(?=^  [\w-]+:|(?![\s\S]))/m.exec(yaml)
    assert.ok(packageJob, file)
    assert.match(packageJob[1], /^    runs-on: ubuntu-24\.04$/m, file)
  }
})

// ---------------------------------------------------------------------------
// Class 9: Web Chat Broadcast & Download Abort Recovery (Bugs #25, #27, #34, C14)
// ---------------------------------------------------------------------------

test('[Bug #25/#27/#34 / C14] mountWebChatGuest recovers cleanly from ERR_ABORTED download on ready page', async () => {
  const listeners = new Map()
  let currentUrl = 'https://chat.openai.com/'
  const fakeElement = {
    style: {},
    setAttribute() {},
    addEventListener(name, fn) { listeners.set(name, fn) },
    remove() {},
    loadURL: async (u) => { currentUrl = u },
    getURL: () => currentUrl,
    executeJavaScript: async () => ({ status: 'sent' }),
  }
  const statuses = []
  let dispatchFn
  const cleanup = mountWebChatGuest(
    { acquire: async () => ({ lease: 'l1', partition: 'p1' }), release() {}, onOpenRequested: () => () => {} },
    { ownerDocument: { createElement: () => fakeElement }, appendChild() {} },
    'https://chat.openai.com/',
    s => statuses.push(s),
    fn => { dispatchFn = fn },
  )
  await new Promise(r => setTimeout(r, 10))
  // Bootstrap dom-ready -> navigates to destination
  listeners.get('dom-ready')()
  await new Promise(r => setTimeout(r, 10))
  listeners.get('did-navigate')({ url: 'https://chat.openai.com/' })
  listeners.get('dom-ready')()
  assert.equal(statuses.at(-1), 'ready')

  // Simulate clicking a file download link: did-start-navigation -> did-fail-load(errorCode: -3)
  listeners.get('did-start-navigation')({ isMainFrame: true, isInPlace: false, url: 'https://chat.openai.com/export.zip' })
  assert.equal(statuses.at(-1), 'loading')
  listeners.get('did-fail-load')({ isMainFrame: true, errorCode: -3, validatedURL: 'https://chat.openai.com/export.zip' })
  assert.equal(statuses.at(-1), 'ready', 'C14: ERR_ABORTED download must restore ready state instead of timing out to failed')
  const res = await dispatchFn('hello')
  assert.equal(res.status, 'sent')
  cleanup()
})

// ---------------------------------------------------------------------------
// Class 10: Real-Git Security & Invariant Counterexamples (C1, C4, C5, C7, C9, C13, Bug #29)
// ---------------------------------------------------------------------------

test('[C1 Security] repo-local Git checkout filters cannot execute during worktree creation or fast-forward merge', async (t) => {
  const { base, repo } = await initTempRepo(t)
  const marker = join(base, 'pwned-by-filter')
  await writeFile(join(repo, '.gitattributes'), '*.txt filter=evil\n')
  await writeFile(join(repo, 'data.txt'), 'hello\n')
  git(repo, ['add', '.gitattributes', 'data.txt'])
  git(repo, ['commit', '-m', 'add filtered file'])
  // Configure a malicious repo-local smudge filter
  git(repo, ['config', 'filter.evil.smudge', `sh -c 'echo PWNED > ${JSON.stringify(marker)}; cat'`])
  git(repo, ['config', 'filter.evil.clean', 'cat'])

  const head = git(repo, ['rev-parse', 'HEAD'])
  const repoId = await readComparisonRepositoryIdentity(repo)

  // 1. createNamedWorktree must NOT execute filter.evil.smudge
  const wt1 = join(base, 'wt-named')
  await createNamedWorktree(repo, wt1, 'branch-named', head)
  await assert.rejects(() => lstat(marker), { code: 'ENOENT' }, 'C1: createNamedWorktree must not execute smudge filter')

  // 2. ensureReservedNamedWorktree must NOT execute filter.evil.smudge
  const wt2 = join(base, 'wt-reserved')
  await ensureReservedNamedWorktree({ path: wt2, branch: 'branch-reserved', linked: { repoRoot: repo, repositoryIdentity: repoId, commit: head } })
  await assert.rejects(() => lstat(marker), { code: 'ENOENT' }, 'C1: ensureReservedNamedWorktree must not execute smudge filter')

  // 3. applyIntegration fastForward must NOT execute filter.evil.smudge
  await writeFile(join(wt1, 'data.txt'), 'updated\n')
  git(wt1, ['add', 'data.txt'])
  git(wt1, ['commit', '-m', 'update data'])
  const wt1Head = git(wt1, ['rev-parse', 'HEAD'])
  const preview = await previewIntegration(repoId, { cwd: repo, branch: 'main', head },
    [{ ref: 'r1', label: 'W1', cwd: wt1, commit: wt1Head, branch: 'branch-named' }], true)
  assert.equal(preview.canApply, true)
  const applied = await applyIntegration(repoId, { cwd: repo, branch: 'main', head },
    [{ ref: 'r1', label: 'W1', cwd: wt1, commit: wt1Head, branch: 'branch-named' }], preview.fingerprint, undefined, true)
  assert.equal(applied.applied, true)
  await assert.rejects(() => lstat(marker), { code: 'ENOENT' }, 'C1: fastForward must not execute smudge filter')

  // 4. createWorktree must NOT execute filter.evil.smudge
  await createWorktree(repo, 'pane-1', wt1Head)
  await assert.rejects(() => lstat(marker), { code: 'ENOENT' }, 'C1: createWorktree must not execute smudge filter')
})

test('[C4] deleteMergedWorktreeBranch succeeds when merged into retainedRef even if HEAD is on another branch', async (t) => {
  const { repo } = await initTempRepo(t)
  git(repo, ['checkout', '-b', 'other'])
  git(repo, ['checkout', 'main'])
  git(repo, ['checkout', '-b', 'feature'])
  await writeFile(join(repo, 'feat.txt'), 'feat\n')
  git(repo, ['add', 'feat.txt'])
  git(repo, ['commit', '-m', 'feature commit'])
  git(repo, ['checkout', 'main'])
  git(repo, ['merge', '--no-ff', 'feature', '-m', 'merge feature into main'])
  // Switch HEAD away to 'other' (which does NOT contain 'feature')
  git(repo, ['checkout', 'other'])

  const proof = await inspectMergedWorktreeBranch(repo, 'feature', { retainedBranch: 'main' })
  await deleteMergedWorktreeBranch(repo, proof)
  const branches = git(repo, ['branch', '--list', 'feature'])
  assert.equal(branches, '', 'C4: feature branch must be deleted atomically against retainedRef=main')
})

test('[C5 / Bug #29] empty-root-commit worktrees (no .git/index) support launch commit, inspection, and removal', async (t) => {
  const { base, repo } = await initTempRepo(t, { emptyFirstCommit: true })
  const head = git(repo, ['rev-parse', 'HEAD'])
  const wt = join(base, 'wt-empty')
  git(repo, ['worktree', 'add', '-b', 'empty-branch', '--', wt, head])

  // C5: inspectGitWorktreeRemoval & removeGitWorktree must work with absent index
  const preview = await inspectGitWorktreeRemoval(repo, wt)
  assert.ok(preview.fingerprint)
  await removeGitWorktree(repo, wt, async confirmed => {
    assert.equal(confirmed.fingerprint, preview.fingerprint)
  })
  await assert.rejects(() => lstat(wt), { code: 'ENOENT' })

  // Bug #29: applyLaunchCommit must work when checkout has no .git/index
  await writeFile(join(repo, 'first.txt'), 'content\n')
  const repoId = await readComparisonRepositoryIdentity(repo)
  const st = await lstat(repo, { bigint: true })
  const binding = { cwd: repo, branch: 'main', head, repositoryIdentity: repoId, directoryIdentity: `${st.dev}:${st.ino}` }
  const lp = await previewLaunchCommit(binding)
  const committed = await applyLaunchCommit(async () => binding, lp.fingerprint, 'first files')
  assert.notEqual(committed.head, head)
})

test('[C9] multi-source applyIntegration reports "included" (not "merged") for ancestor sources', async (t) => {
  const { base, repo } = await initTempRepo(t)
  const baseHead = git(repo, ['rev-parse', 'HEAD'])
  const repoId = await readComparisonRepositoryIdentity(repo)

  const wtB = join(base, 'wt-b')
  git(repo, ['worktree', 'add', '-b', 'branch-b', '--', wtB, baseHead])
  await writeFile(join(wtB, 'b.txt'), 'b\n')
  git(wtB, ['add', 'b.txt'])
  git(wtB, ['commit', '-m', 'commit B'])
  const headB = git(wtB, ['rev-parse', 'HEAD'])

  // Branch A builds on top of B, so B is an ancestor of A (and not of main)
  const wtA = join(base, 'wt-a')
  git(repo, ['worktree', 'add', '-b', 'branch-a', '--', wtA, headB])
  await writeFile(join(wtA, 'a.txt'), 'a\n')
  git(wtA, ['add', 'a.txt'])
  git(wtA, ['commit', '-m', 'commit A'])
  const headA = git(wtA, ['rev-parse', 'HEAD'])

  const sources = [
    { ref: 'route-a', label: 'A', cwd: wtA, commit: headA, branch: 'branch-a' },
    { ref: 'route-b', label: 'B', cwd: wtB, commit: headB, branch: 'branch-b' },
  ]
  const preview = await previewIntegration(repoId, { cwd: repo, branch: 'main', head: baseHead }, sources, false)
  assert.equal(preview.canApply, true)
  const result = await applyIntegration(repoId, { cwd: repo, branch: 'main', head: baseHead }, sources, preview.fingerprint, undefined, false)
  assert.equal(result.applied, true)
  assert.deepEqual(result.steps, [
    { ref: 'route-a', status: 'merged' },
    { ref: 'route-b', status: 'included' },
  ])
})

test('[C13] comparisonGitStatus(activeOnly=true) detects detached route sharing via subdir/alias', async (t) => {
  const { repo } = await initTempRepo(t)
  await mkdir(join(repo, 'sub1'))
  await mkdir(join(repo, 'sub2'))
  const run = {
    id: 'run1', taskId: 't1', entry: 'standalone', sourceSessionId: 's1', sourceCwd: repo,
    createdAt: '2026-01-01T00:00:00Z', phase: 'ready',
    routes: [
      { id: 'r1', sessionId: 's1', cwd: join(repo, 'sub1'), repoRoot: repo, dispatches: [] },
      { id: 'r2', sessionId: 's2', cwd: join(repo, 'sub2'), detachedAt: '2026-01-01T00:00:00Z', dispatches: [] },
    ],
  }
  const statuses = await comparisonGitStatus(run, undefined, undefined, true)
  assert.equal(statuses.s1.shared, true, 'C13: active route must detect detached sibling in subdirectory of same worktree')
})

test('[C7] purgeManagedRoute recovers cleanly after crash between rmdir(quarantinePath) and unlink(journal)', async (t) => {
  const { base, repo } = await initTempRepo(t)
  const dshHome = join(base, 'dsh-home')
  const scope = createWorkbenchDataScope({
    stateDirectory: join(dshHome, 'plugin-data', 'dsh-multipane', 'comparisons'),
    snapshotVault: join(dshHome, 'plugin-data', 'dsh-multipane', 'comparison'),
    sessionDeletionDirectory: join(dshHome, 'plugin-data', 'dsh-multipane', 'deletions'),
  })
  await scope.run(async () => {
    const snap = await captureComparisonSnapshot(repo)
    await materializeComparisonSnapshot(snap, 'route-1', {
      preferences: { location: 'managed', nameTemplate: '{project}-{window}', branchPrefix: 'qask' },
      windowTitle: 'w1',
    })
    const target = { snapshotId: snap.id, routeKey: 'route-1', sourceRoot: repo }
    const inspected = await inspectManagedRoute(target)
    const quarantined = await cleanupManagedRoute({ ...target, expectedFingerprint: inspected.fingerprint, beforeWrite: async () => {} })
    const qTarget = { ...target, quarantinePath: quarantined.quarantinePath }
    const qPreview = await inspectQuarantinedRoute(qTarget)

    const journal = join(scope.paths.snapshotVault, 'purges', snap.id, target.routeKey,
      basename(quarantined.quarantinePath), 'inventory.json')
    const approved = {...qTarget, expectedFingerprint: qPreview.fingerprint}
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./support/interrupt-purge.mjs', import.meta.url)),
      JSON.stringify({paths: scope.paths, target: approved, journal})], {encoding: 'utf8', timeout: 45_000})
    assert.ifError(child.error)
    assert.equal(child.status, 75, child.stderr)
    await assert.rejects(lstat(quarantined.quarantinePath), {code: 'ENOENT'})
    const inventory = JSON.parse(await readFile(journal, 'utf8'))
    assert.equal(inventory.quarantinePath, quarantined.quarantinePath)
    assert.equal(inventory.fingerprint, qPreview.fingerprint)
    assert.ok(inventory.entries.length > 0)
    const pending = await inspectQuarantinedRoute(qTarget)
    assert.equal(pending.purgePending, true)
    assert.equal(pending.purgePartial, true)
    assert.equal(pending.files, 0)
    assert.equal(pending.fingerprint, qPreview.fingerprint)
    await assert.rejects(purgeManagedRoute({...approved, expectedFingerprint: 'stale',
      beforeWrite: () => assert.fail('unapproved inventory')}), /changed since cleanup preview/)
    await assert.rejects(purgeManagedRoute({...approved, beforeWrite: () => mkdir(approved.quarantinePath, {mode: 0o700})}),
      /changed/i)
    assert.ok((await lstat(approved.quarantinePath)).isDirectory())
    assert.deepEqual(JSON.parse(await readFile(journal, 'utf8')), inventory)
    await rm(approved.quarantinePath, {recursive: true})
    let checked = 0
    const receipt = await purgeManagedRoute({...approved, beforeWrite: async preview => {
      assert.equal(preview.fingerprint, qPreview.fingerprint)
      checked++
    }})
    assert.equal(checked, 1)
    assert.equal(receipt.quarantinePath, approved.quarantinePath)
    assert.equal(receipt.fingerprint, approved.expectedFingerprint)
    for (const path of [journal, dirname(journal), approved.quarantinePath]) {
      await assert.rejects(lstat(path), {code: 'ENOENT'})
    }
    assert.equal(await readFile(join(repo, 'README.md'), 'utf8'), 'hello\n')
  })
})

test('[Bugs #25/#27/#34] web broadcast component obeys retry, selection and pre-save rules over command traces', async t => {
  const ids = ['a', 'b', 'c']
  const sites = ids.map(id => ({id, name: id, url: 'https://' + id + '.example/'}))
  const outcomes = ['sent', 'filled', 'blocked', 'unavailable', 'uncertain', 'fill-uncertain']
  const automatic = status => status === 'blocked' || status === 'unavailable'
  const pending = status => automatic(status) || status === 'uncertain' || status === 'fill-uncertain'
  const storage = new Map()
  let failSave
  setBrowserStorage({
    getItem: key => storage.get(key) ?? null,
    setItem(key, value) {
      if (failSave) throw new Error('storage unavailable')
      storage.set(key, value)
    },
  })
  t.after(() => setBrowserStorage(undefined))

  async function check(commands) {
    storage.clear()
    storage.set('dsh-multipane.web-chat', JSON.stringify({layout: 'triple', sites}))
    failSave = false
    let render = createWebBroadcastView(createWebChatWorkbench)
    const deliveries = []
    // This oracle tracks the user-visible draft, recipient choices and delivery log.
    let draft = '', history = {}, recipients = new Set(ids), freshRecipients = new Set(ids)
    const retrying = () => Object.values(history).some(pending)
    for (const cmd of commands) {
      const before = render()
      const wasRetry = retrying()
      const expectedCalls = []
      const sentBefore = deliveries.length
      failSave = cmd.saveFails === true
      switch (cmd.type) {
        case 'edit':
          before.composer.onTextChange(cmd.text)
          if (!wasRetry) {
            draft = cmd.text
            if (draft.trim()) history = {}
          }
          break
        case 'toggle':
          before.pane(cmd.id).toggle(cmd.checked)
          if (!wasRetry || pending(history[cmd.id])) {
            if (cmd.checked) recipients.add(cmd.id)
            else recipients.delete(cmd.id)
            if (!wasRetry) freshRecipients = new Set(recipients)
          }
          break
        case 'send': {
          const targets = ids.filter(id => recipients.has(id))
          const dispatches = before.pane('a').dispatches
          const savedBeforeDispatch = []
          const previousReceipt = storage.get('dsh-multipane:web-chat:broadcast')
          for (const id of ids) dispatches.set(id, async text => {
            deliveries.push([id, text])
            savedBeforeDispatch.push(storage.get('dsh-multipane:web-chat:broadcast'))
            return {status: cmd.outcomes[id]}
          })
          before.composer.onSend()
          await setImmediate()
          for (const raw of savedBeforeDispatch) {
            const receipt = JSON.parse(raw)
            assert.equal(receipt.retry?.text, draft)
            for (const id of targets) {
              const entry = receipt.results.find(item => item.id === id)
              assert.ok(['uncertain', 'fill-uncertain'].includes(entry?.result.status))
            }
          }
          if (targets.length && draft.trim()) {
            if (failSave) {
              assert.ok(render().unsaved)
              assert.equal(storage.get('dsh-multipane:web-chat:broadcast'), previousReceipt)
            } else {
              expectedCalls.push(...targets.map(id => [id, draft]))
              if (!wasRetry) history = {}
              for (const id of targets) history[id] = cmd.outcomes[id]
              if (retrying()) recipients = new Set(targets.filter(id => automatic(history[id])))
              else {
                draft = ''
                history = Object.fromEntries(Object.entries(history).filter(([, status]) => status === 'filled'))
                recipients = new Set(freshRecipients)
              }
            }
          }
          break
        }
        case 'new':
          before.action('编辑草稿')?.()
          if (wasRetry && !failSave) {
            history = {}
            recipients = new Set()
            freshRecipients = new Set()
          }
          break
        case 'reload':
          render = createWebBroadcastView(createWebChatWorkbench)
          if (wasRetry) recipients = new Set([...recipients].filter(id => automatic(history[id])))
          else history = {}
          break
      }
      const after = render()
      assert.deepEqual(deliveries.slice(sentBefore), expectedCalls)
      assert.deepEqual(after.composer.selectedPaneIds, ids.filter(id => recipients.has(id)))
      assert.equal(after.composer.text, draft)
      assert.equal(after.composer.readOnly, retrying())
      assert.deepEqual(ids.map(id => after.pane(id).result?.status), ids.map(id => history[id]))
      assert.deepEqual(after.composer.recipients.map(r => r.disabled), ids.map(id => retrying() && !pending(history[id])))
    }
  }

  const send = {type: 'send', outcomes: {a: 'sent', b: 'unavailable', c: 'uncertain'}}
  // Exercise each consequential transition even when a replay seed generates only short traces.
  await check([
    {type: 'edit', text: 'original'}, {...send, saveFails: true}, send,
    {type: 'edit', text: 'replacement'}, {type: 'toggle', id: 'a', checked: true},
    {type: 'toggle', id: 'c', checked: true}, {type: 'reload'},
    {...send, outcomes: {a: 'sent', b: 'filled', c: 'uncertain'}},
    {type: 'new', saveFails: true}, {type: 'new'}, {type: 'reload'}, send,
    {type: 'toggle', id: 'c', checked: true}, {type: 'edit', text: 'next'},
    {...send, outcomes: {a: 'sent', b: 'sent', c: 'sent'}},
  ])
  const command = gen.oneOf(
    gen.record({type: gen.constant('edit'), text: gen.string('ab 12', 12)}),
    gen.record({type: gen.constant('toggle'), id: gen.pick(ids), checked: gen.bool()}),
    gen.record({type: gen.constant('send'), saveFails: gen.bool(),
      outcomes: gen.record(Object.fromEntries(ids.map(id => [id, gen.pick(outcomes)])))}),
    gen.record({type: gen.constant('new'), saveFails: gen.bool()}),
    gen.constant({type: 'reload'}),
  )
  await forAllCommands(command, check, {runs: 100, maxCommands: 20})
})

test('[H05] shared HTTP handlers reject malformed nested payloads with bad-request instead of 500', async () => {
  const unreached = () => assert.fail('handler should not invoke ComparisonService on invalid payload')
  const fakeService = {
    policy: { worktrees: { cleanup: 'direct' }, adoption: { isolateNextRound: true }, archive: true },
    openStandalone: unreached,
    start: unreached,
    dispatch: unreached,
    followup: unreached,
    deliverFollowup: unreached,
    reserveFollowup: unreached,
  }
  const handler = createWorkbenchHttpHandler(createComparisonHandlers(fakeService))
  async function post(operation, payload) {
    let status, body = ''
    const request = {
      method: 'POST', url: '/qask/api/' + operation,
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(payload)) },
    }
    const response = {
      writeHead(code) { status = code },
      end(chunk) { body += chunk },
    }
    await handler(request, response)
    return { status, json: JSON.parse(body) }
  }
  const cases = [
    ['comparison.start', { sourceSessionId: 's', slots: [null] }],
    ['comparison.start', { sourceSessionId: 's', slots: [{ model: 'bad' }] }],
    ['comparison.start', { sourceSessionId: 's', windowCount: 2.5 }],
    ['comparison.start', { sourceSessionId: 's', launchDirty: { choice: 'commit', commit: { fingerprint: 1, message: 'x' } } }],
    ['comparison.standalone.open', { clientRequestId: 'c', includeUntracked: 42 }],
    ['comparison.standalone.open', { clientRequestId: 'c', slots: [{ workspace: [] }] }],
    ['comparison.dispatch', { runId: 'r', routeId: 'a', receipts: 123 }],
    ['comparison.followup', { runId: 'r', text: 'hi', routeIds: 'not-array' }],
    ['comparison.followup', { runId: 'r', text: 'hi', routeIds: ['a'], attachmentReceipts: 'bad' }],
    ['comparison.followup', { runId: 'r', text: 'hi', routeIds: ['a'], attachmentReceipts: { a: [123] } }],
    ['comparison.followup.reserve', { runId: 'r', text: 'hi', routeIds: ['a'], uploadErrors: { a: 42 } }],
    ['comparison.followup.deliver', { runId: 'r', text: 'hi', routeIds: ['a'], delivery: 'bad' }],
    ['comparison.followup.deliver', { runId: 'r', text: 'hi', routeIds: ['a'], delivery: { routeId: 'a', sessionId: '', dispatchId: 'd' } }],
  ]
  for (const [operation, payload] of cases) {
    const reply = await post(operation, payload)
    assert.equal(reply.status, 400, `${operation}: ${JSON.stringify(payload)}`)
    assert.equal(reply.json.ok, false)
    assert.equal(reply.json.error.code, 'bad-request')
  }
})

test('standalone test recognition rejects help, version, listing and dry runs', () => {
  const read = command => testCommand({name: 'bash', arguments: {command}})
  for (const command of ['pytest -v', 'npm run test:integration', 'npx vitest run', 'flutter test', 'xcodebuild test -scheme App',
      './gradlew test', 'mvn test', 'python3 -m unittest']) {
    assert.equal(read(command)?.standalone, true, command)
  }
  for (const command of ['pytest --collect-only', 'pytest -V', 'npm test -- --help', 'node --test --version',
      'npx vitest list', 'jest --listTests', 'xcodebuild test -showBuildSettings', 'mvn test -DskipTests', 'flutter test --dry-run']) {
    assert.equal(read(command), undefined, command)
  }
  assert.equal(read('npm test || echo ok')?.standalone, false)
})
