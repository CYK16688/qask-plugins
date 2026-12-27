/**
 * Regression witnesses and bounded exhaustive checks for the invariant audit.
 * Run: node tools/invariants-2026-12-09/check.mjs
 * Exit 0 means the listed regression and bounded checks passed.
 * No business files, user profiles, model providers or external websites are modified.
 */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Worker} from 'node:worker_threads'
import {installTsLoader, coreModule, uiModule, workspaceRoot} from '../../workbench-core/test/support/ts-loader.mjs'

await installTsLoader()
const {ComparisonStore, emptyComparisons, readComparisonState} = await import(coreModule('comparison-store.ts'))
const {ComparisonProcessCoordination} = await import(coreModule('comparison-store-lock.ts'))
const {createWorkbenchDataScope} = await import(coreModule('data-home.ts'))
const {captureCommittedComparisonSnapshot, readComparisonSnapshot} = await import(coreModule('comparison-snapshot.ts'))
const {containsPath} = await import(coreModule('path-utils.ts'))
const {lfFromCrlf} = await import(coreModule('git-checkout.ts'))
const {comparisonAdoptionRoundProgress, orderedWorkbenchWindowIds, canCancelComparisonDispatch,
  comparisonAdoptionEligibility} = await import(coreModule('comparison-types.ts'))
const {verifiedTestStatus} = await import(coreModule('test-evidence.ts'))
const {newerLayoutModel} = await import(coreModule('comparison-validation.ts'))
const {readBroadcastProgress} = await import(coreModule('broadcast-results.ts'))
const {adoptionCleanupChoices} = await import(uiModule('comparison-cleanup-review.ts'))
const {validateBoundary} = await import(coreModule('native-events.ts'))
const {matchesReleasedWorktreeRepository} = await import(coreModule('worktree-identity.ts'))
const observations = []
function record(id, status, details) {
  observations.push({id, status, ...details})
  console.log(JSON.stringify(observations.at(-1)))
}
async function isolated(name, check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qask-invariant-' + name + '-')))
  try { await check(root) } finally { await rm(root, {recursive: true, force: true}) }
}
function scopeAt(root, name = 'state') {
  return createWorkbenchDataScope({stateDirectory: join(root, name), snapshotVault: join(root, 'vault-' + name),
    sessionDeletionDirectory: join(root, 'jobs-' + name)})
}
function run(id, sourceCwd = '/workspace') {
  const time = '2026-12-09T00:00:00.000Z'
  return {id, taskId: id, sourceSessionId: id, sourceCwd, createdAt: time, updatedAt: time,
    phase: 'ready', trigger: 'manual', mode: 'plan', question: '', attachments: [], includeUntracked: [], routes: []}
}

await isolated('backup-gc', async root => {
  const scope = scopeAt(root)
  const repo = join(root, 'repo')
  await mkdir(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {stdio: 'pipe', encoding: 'utf8'}).trim()
  git('init', '-b', 'main', '--template=')
  git('config', 'user.name', 'Invariant audit')
  git('config', 'user.email', 'audit@example.invalid')
  await writeFile(join(repo, 'file.txt'), 'original\n')
  git('add', 'file.txt')
  git('-c', 'commit.gpgSign=false', 'commit', '-qm', 'Initial fixture')
  await scope.run(async () => {
    const store = new ComparisonStore(scope)
    const snapshot = await captureCommittedComparisonSnapshot(repo)
    await store.update(db => db.runs.push({...run('saved', repo), snapshot, snapshotId: snapshot.id}))
    await store.backupState()
    const {backups: [backup]} = await store.stateBackups()
    await store.update(db => { db.runs = [] }, true)
    await store.maintainSnapshots()
    assert.equal((await readComparisonSnapshot(snapshot.id)).id, snapshot.id)
    const {revision} = await store.stateBackups()
    const restored = await store.restoreStateBackup(backup.id, revision, backup.digest)
    assert.equal(restored.runs, 1)
    assert.equal((await store.readRun('saved')).snapshot.id, snapshot.id)
    record('CE01', 'REGRESSION_PASSED', {restoreSucceeded: true, snapshotReadSucceeded: true})
  })
})

await isolated('backup-scope', async root => {
  const a = new ComparisonStore(scopeAt(root, 'a'), {coordinateProcesses: true})
  const b = new ComparisonStore(scopeAt(root, 'b'), {coordinateProcesses: true})
  await a.update(db => db.runs.push(run('A')))
  await a.backupState()
  const own = new Set((await a.stateBackups()).backups.map(item => item.id))
  await b.update(db => db.runs.push(run('B')))
  await b.backupState()
  const {backups: [foreign]} = await b.stateBackups()
  assert.ok(foreign)
  const listed = await a.stateBackups()
  assert.deepEqual(new Set(listed.backups.map(item => item.id)), own)
  await assert.rejects(a.restoreStateBackup(foreign.id, listed.revision, foreign.digest), {code: 'stale-preview'})
  assert.deepEqual((await a.readMetadata()).runs.map(item => item.id), ['A'])
  record('CE02', 'REGRESSION_PASSED', {foreignBackupListed: false, rejectedRestorePreservedRuns: ['A']})
})

await isolated('schema', async root => {
  const empty = emptyComparisons()
  assert.throws(() => readComparisonState(JSON.stringify({...empty, runs: [null]})), /格式无法读取/)
  const duplicate = {...empty, runs: [run('same'), run('same')]}
  assert.throws(() => readComparisonState(JSON.stringify(duplicate)), /标识为空或重复/)
  const missingRoutes = JSON.stringify({...empty, runs: [{...run('broken'), routes: undefined}]})
  const store = new ComparisonStore(scopeAt(root))
  await mkdir(store.directory, {recursive: true})
  const state = join(store.directory, 'state.json')
  await writeFile(state, missingRoutes)
  await store.backupState()
  assert.equal((await store.stateBackups()).backups.length, 0)
  await assert.rejects(store.readWorkbenchView('broken'), /格式无法读取/)
  assert.equal(await readFile(state, 'utf8'), missingRoutes)
  record('CE03', 'REGRESSION_PASSED', {nullAndDuplicateRunsRejected: true, incompleteBackupOffered: false, originalBytesPreserved: true})
})

await isolated('dead-worker', async root => {
  const source = `import {parentPort} from 'node:worker_threads';
    import {installTsLoader} from ${JSON.stringify(new URL('../../workbench-core/test/support/ts-loader.mjs', import.meta.url).href)};
    await installTsLoader();
    const {ComparisonProcessCoordination} = await import(${JSON.stringify(coreModule('comparison-store-lock.ts'))});
    try {
      await new ComparisonProcessCoordination(${JSON.stringify(root)}).withOperation('activity', async () => {
        parentPort.postMessage({heldLease: true});
      });
    } catch (error) { parentPort.postMessage({error: error.message}); }`
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)))
  try {
    const [reply] = await once(worker, 'message', {signal: AbortSignal.timeout(10_000)})
    assert.match(reply.error, /Node main thread/)
    await worker.terminate()
    await assert.rejects(stat(join(root, '.leases')), {code: 'ENOENT'})
    const acquired = await new ComparisonProcessCoordination(root).tryMaintenance(() => true)
    assert.deepEqual(acquired, {value: true})
    record('CE04', 'REGRESSION_PASSED', {workerRejectedBeforeAnnouncement: true, maintenanceAcquired: true})
  } finally { await worker.terminate() }
})

const readyRun = {id: 'run', entry: 'standalone', routes: [{id: 'r', sessionId: 's', dispatches: []}],
  adoptionRound: {decisionId: 'new', routeIds: ['r'], bindings: {r: {sessionId: 's'}}}}
const staleProgress = comparisonAdoptionRoundProgress(readyRun, 'old')
assert.equal(staleProgress.ready, false)
assert.equal(staleProgress.readyCount, 0)
assert.equal(comparisonAdoptionRoundProgress(readyRun, 'new').ready, true)
record('CE05', 'REGRESSION_PASSED', {staleProgress, currentRoundReady: true})
record('CE06', 'REGRESSION_PASSED', {runtime: process.versions.node, typescriptLoaderInstalled: true})

await isolated('async-update', async root => {
  const store = new ComparisonStore(scopeAt(root))
  await store.update(db => { db.lastTaskWindowCount = 2 })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const operation = store.update(async db => {
    db.lastTaskWindowCount = 4
    await gate
    throw new Error('asynchronous callback rejected')
  })
  try {
    await assert.rejects(operation, /synchronous callback required/)
    assert.equal(JSON.parse(await readFile(join(store.directory, 'state.json'), 'utf8')).lastTaskWindowCount, 2)
  } finally { release() }
  assert.equal((await store.readMetadata()).lastTaskWindowCount, 2)
  record('CE07', 'REGRESSION_PASSED', {rejected: true, persistedValue: 2})
})

const job = {jobId: 'job', owner: 'session', kind: 'bash', toolCall: {callId: 'call'}}
const conflictingExitHistory = [
  {seq: 0, time: 1, type: 'turn/start', data: {turn: 1}},
  {seq: 1, time: 2, type: 'user/message', data: {turn: 1, message: {source: {kind: 'user', rpcId: 'request'}}}},
  {seq: 2, time: 3, type: 'tool/call', data: {turn: 1, name: 'bash', callId: 'call', arguments: '{"command":"npm test"}'}},
  {seq: 3, time: 4, type: 'job/registered', data: job},
  {seq: 4, time: 5, type: 'job/settled', data: {...job, cause: 'producer', producerReported: true, detail: 'exit code: 1'}},
  {seq: 5, time: 6, type: 'tool/result', data: {turn: 1, meta: {cwd: '/repo', exitCode: 0},
    message: {toolCallId: 'call', content: [{type: 'text', text: 'done'}]}}},
  {seq: 6, time: 7, type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
]
const reportedTests = readBroadcastProgress(conflictingExitHistory, 'request', undefined, {sessionId: 'session'}).execution.tests
assert.equal(reportedTests.length, 1)
assert.equal(reportedTests[0].status, 'reported')
assert.equal(reportedTests[0].provenance.exitCode, undefined)
record('CE08', 'REGRESSION_PASSED', {generatedTests: reportedTests.length, conflictingExitStatus: reportedTests[0].status})

// Counterexamples to over-broad formulations, not defects in these helpers' intended domains.
assert.ok(containsPath('/repo', '/repo/.') && containsPath('/repo/.', '/repo'))
assert.notEqual('/repo', '/repo/.')
assert.deepEqual(orderedWorkbenchWindowIds(undefined, ['a', 'a']), ['a'])
assert.equal(newerLayoutModel({time: 1, sessionId: 'a'}, {time: 1, sessionId: 'b'}), false)
assert.equal(newerLayoutModel({time: 1, sessionId: 'b'}, {time: 1, sessionId: 'a'}), false)
record('DOMAIN', 'QUALIFIED', {conditions: ['canonical path representation for antisymmetry', 'unique input IDs for list permutation', 'layout revision ordering is partial, not total']})

await isolated('queue-proofs', async root => {
  const store = new ComparisonStore(scopeAt(root))
  await store.update(db => { db.lastTaskWindowCount = 0 })
  await Promise.all(Array.from({length: 24}, () => store.update(db => { db.lastTaskWindowCount++ })))
  assert.equal((await store.readMetadata()).lastTaskWindowCount, 24)
  const before = await readFile(join(store.directory, 'state.json'))
  await assert.rejects(store.update(db => { db.lastTaskWindowCount = 99; throw new Error('synchronous failure') }), /synchronous failure/)
  assert.deepEqual(await readFile(join(store.directory, 'state.json')), before)
  record('P03/P04', 'IMPLEMENTATION_CHECK', {concurrentUpdates: 24, synchronousThrowPublished: false})
})

let queueCases = 0
for (const trace of words(['enqueue-turn', 'enqueue-step', 'remove-turn', 'remove-step', 'noop'], 5)) {
  const queues = {'next-turn': [], 'next-step': []}
  const events = [{type: 'turn/start', data: {turn: 1}}, {type: 'turn/end', data: {turn: 1}}]
  let valid = true
  for (const [index, command] of trace.entries()) {
    if (command === 'noop') continue
    const target = command.endsWith('turn') ? 'next-turn' : 'next-step'
    if (command.startsWith('enqueue')) {
      const message = {id: 'message-' + index}
      events.push({type: 'agent/inbox/spliced', data: {target, start: queues[target].length, removedCount: 0, inserted: [message]}})
      queues[target].push(message)
    } else {
      if (!queues[target].length) { valid = false; break }
      events.push({type: 'agent/inbox/spliced', data: {target, start: 0, removedCount: 1, inserted: []}})
      queues[target].shift()
    }
  }
  if (!valid) continue
  const history = events.map((event, seq) => ({...event, seq, time: seq}))
  if (queues['next-turn'].length || queues['next-step'].length) assert.throws(() => validateBoundary(history, history.length - 1), /待发或引导/)
  else assert.doesNotThrow(() => validateBoundary(history, history.length - 1))
  queueCases++
}
record('P06', 'BOUNDED_IMPLEMENTATION_CHECK', {validTraces: queueCases, maxCommands: 5})

let progressCases = 0
for (let mask = 0; mask < 4096; mask++) {
  const routes = Array.from({length: 3}, (_, index) => ({id: 'r' + index, sessionId: 's' + index, dispatches: [],
    detachedAt: mask & (1 << (index * 4)) ? 'detached' : undefined,
    cleanedAt: mask & (1 << (index * 4 + 1)) ? 'cleaned' : undefined}))
  const round = {decisionId: 'matching', routeIds: routes.map(item => item.id), bindings: {}}
  for (const [index, route] of routes.entries()) if (mask & (1 << (index * 4 + 2))) {
    round.bindings[route.id] = {sessionId: mask & (1 << (index * 4 + 3)) ? route.sessionId : 'different'}
  }
  const progress = comparisonAdoptionRoundProgress({id: 'run', entry: 'standalone', routes, adoptionRound: round}, 'matching')
  assert.ok(progress.readyCount >= 0 && progress.readyCount <= progress.total)
  assert.equal(progress.ready, progress.total > 0 && progress.readyCount === progress.total)
  progressCases++
}
record('P09', 'BOUNDED_IMPLEMENTATION_CHECK', {cases: progressCases, domain: 'matching decisions, 3 routes, detach/clean/bound/session-match flags'})

const revisions = []
for (const time of [-1, 0, 1]) for (const sessionId of [undefined, 'a', 'b']) for (const seq of [undefined, -1, 0, 1]) revisions.push({time, sessionId, seq})
let revisionTriples = 0
for (const a of revisions) {
  assert.equal(newerLayoutModel(a, a), false)
  for (const b of revisions) {
    if (newerLayoutModel(a, b)) assert.equal(newerLayoutModel(b, a), false)
    for (const c of revisions) {
      if (newerLayoutModel(a, b) && newerLayoutModel(b, c)) assert.equal(newerLayoutModel(a, c), true)
      revisionTriples++
    }
  }
}
record('P11', 'BOUNDED_IMPLEMENTATION_CHECK', {revisions: revisions.length, triples: revisionTriples})

let eligibilityCases = 0
for (const status of ['completed', 'running', 'failed', 'interrupted']) for (const replies of [[], [''], ['answer']]) {
  const result = {id: 'result', status, replies}
  const route = {id: 'r', sessionId: 's', dispatches: [], result}
  if (comparisonAdoptionEligibility({}, route, result) === 'eligible') assert.ok(status === 'completed' && replies.some(reply => reply.trim()))
  eligibilityCases++
}
record('P08', 'BOUNDED_IMPLEMENTATION_CHECK', {cases: eligibilityCases, domain: 'present result without previous selection'})
assert.equal(matchesReleasedWorktreeRepository({identity: 'legacy', durableIdentity: 'new'},
  {repositoryIdentity: 'legacy', durableRepositoryIdentity: 'old'}), false)
record('P15', 'IMPLEMENTATION_CHECK', {durableMismatchWithMatchingLegacy: false})

function* words(alphabet, max, prefix = []) {
  yield prefix
  if (prefix.length < max) for (const item of alphabet) yield* words(alphabet, max, [...prefix, item])
}
let cases = 0
for (let mask = 0; mask < 8; mask++) {
  const ids = ['a', 'b', 'c'].filter((_, index) => mask & (1 << index))
  for (const order of words(['a', 'b', 'c', 'ghost'], 5)) {
    const result = orderedWorkbenchWindowIds(order, ids)
    assert.deepEqual([...result].sort(), [...ids].sort())
    assert.equal(new Set(result).size, ids.length)
    cases++
  }
}
record('P10', 'BOUNDED_IMPLEMENTATION_CHECK', {cases, domain: '3 unique IDs, 1 foreign ID, order length <=5'})

cases = 0
for (const bytes of words([0, 9, 10, 13, 31, 32, 65, 127, 255], 5)) {
  const data = Buffer.from(bytes)
  let i = 0, pairs = 0, valid = true
  while (i < data.length) {
    const byte = data[i++]
    if (byte === 13 && data[i] === 10) { pairs++; i++ }
    else if ((byte < 32 && byte !== 9) || byte === 127) { valid = false; break }
  }
  const result = lfFromCrlf(data)
  if (!valid || !pairs) assert.equal(result, undefined)
  else {
    assert.deepEqual(result, Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1'))
    assert.equal(result.length, data.length - pairs)
    assert.equal(lfFromCrlf(result), undefined)
  }
  cases++
}
record('P13', 'BOUNDED_IMPLEMENTATION_CHECK', {cases, domain: '9 representative byte classes, input length <=5'})

cases = 0
for (const status of ['passed', 'failed', 'running', 'reported']) for (const standalone of [false, true]) {
  for (const exitCode of [undefined, null, '0', NaN, Infinity, -1, ...Array.from({length: 257}, (_, i) => i), 1.5]) {
    const result = verifiedTestStatus({command: 'npm test', output: '', status, provenance: {turn: 1, standalone, exitCode}})
    const expected = status === 'passed' ? standalone && exitCode === 0 :
      status === 'failed' ? standalone && Number.isInteger(exitCode) && exitCode > 0 && exitCode <= 255 : true
    assert.equal(result, expected ? status : 'reported')
    cases++
  }
}
record('P12', 'BOUNDED_IMPLEMENTATION_CHECK', {cases})

cases = 0
for (const phase of ['idle', 'pending', 'preparing', 'needs-attachments', 'not-sent', 'queued', 'sent', 'steered', 'running', 'completed', 'failed', 'interrupted', 'cancelled', 'uncertain']) {
  for (const origin of [undefined, 'native']) for (const result of [undefined, {}]) {
    if (canCancelComparisonDispatch({phase, origin, result})) assert.ok(origin !== 'native' && !result && phase !== 'running')
    cases++
  }
}
record('P07', 'BOUNDED_IMPLEMENTATION_CHECK', {cases})

cases = 0
let selectedCases = 0, branchOnlyCases = 0
// Exercise populated paired-selection branches, unlike the pre-existing malformed PBT fixture.
for (let mask = 0; mask < 256; mask++) {
  const bit = n => Boolean(mask & (1 << n))
  const item = {routeId: 'r', canRemove: bit(0), canDeleteBranch: bit(1), directoryRemoved: bit(2),
    branchDeleted: bit(3), fingerprint: bit(4) ? 'fp' : undefined, branchFingerprint: bit(5) ? 'bf' : undefined}
  const review = {items: [item], selections: new Set(bit(6) ? ['r'] : []), branchSelections: new Set(bit(7) ? ['r'] : [])}
  const result = adoptionCleanupChoices(review, true)
  if (result.selections.has('r')) {
    selectedCases++
    assert.ok(!item.directoryRemoved && item.canRemove && item.canDeleteBranch && !item.branchDeleted && item.fingerprint && item.branchFingerprint && review.selections.has('r'))
    assert.ok(result.branchSelections.has('r'))
  }
  if (result.branchSelections.has('r') && !result.selections.has('r')) {
    branchOnlyCases++
    assert.ok(item.directoryRemoved && review.branchSelections.has('r'))
  }
  assert.equal(adoptionCleanupChoices({...review, error: 'unavailable'}, true).selections.size, 0)
  cases++
}
assert.ok(selectedCases > 0 && branchOnlyCases > 0)
record('P16', 'BOUNDED_IMPLEMENTATION_CHECK', {cases, selectedCases, branchOnlyCases})

console.log(JSON.stringify({summary: 'Regression and bounded checks passed.',
  regressions: observations.filter(item => item.status === 'REGRESSION_PASSED').map(item => item.id), workspaceRoot}))
