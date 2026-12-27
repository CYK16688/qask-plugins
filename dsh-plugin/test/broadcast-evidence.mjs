import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readBroadcastProgress, readNativeWorktreeDiff } from '../lib/broadcast-results.js'
import { TEST_CHECKOUT_RECORD, filterSkippedChecks, verifiedTestStatus } from '../lib/test-evidence.js'

const source = { kind: 'user', rpcId: 'request-1' }
const sessionId = 'session-one'

function recorded(command, options = {}) {
  const { jobOwner = sessionId, jobExit, toolExit, output = 'test command output', isError = false } = options
  const begin = [
    { type: 'working-directory/change', data: { cwd: '/actual/source' } },
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'user/message', data: { turn: 3, message: { source } } },
    { type: 'tool/call', data: { turn: 3, name: 'bash', callId: 'call-one', arguments: JSON.stringify({ command }) } },
  ]
  const job = { jobId: 'bash-one', owner: jobOwner, kind: 'bash', toolCall: { callId: 'call-one' } }
  const exits = jobExit === undefined ? [] : [
    { type: 'job/registered', data: job },
    { type: 'job/settled', data: { ...job, cause: 'producer', producerReported: true, detail: `exit code: ${jobExit}` } },
  ]
  const end = [
    { type: 'tool/result', data: { turn: 3, meta: { cwd: '/actual/execution', exitCode: toolExit },
      message: { toolCallId: 'call-one', isError, content: [{ type: 'text', text: output }] } } },
    { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
  ]
  return [...begin, ...exits, ...end].map((event, seq) => ({ ...event, seq }))
}

const evidence = (events, testCommand, checkoutWitnesses) =>
  readBroadcastProgress(events, source.rpcId, undefined, { sessionId, testCommand, checkoutWitnesses }).execution.tests

test('skip and discovery modes cannot certify a test even with a preset or saved zero exit', () => {
  for (const command of ['npm test -v', 'npm test --versions', 'make test -n', 'make test -sn', 'make test --just-print', 'make test --recon', 'cargo test --no-run', 'go test -c', 'ctest -N', 'ctest --show-only=json-v1']) {
    assert.deepEqual(evidence(recorded(command, {toolExit: 0}), command), [], command)
    assert.equal(verifiedTestStatus({status:'passed', command, provenance:{standalone:true, exitCode:0}}), 'reported')
  }
  const optional = 'npm test --if-present'
  const [failed] = evidence(recorded(optional, {toolExit: 1}), optional)
  assert.equal(failed.status, 'failed')
  assert.equal(verifiedTestStatus(failed),'failed')
  assert.equal(evidence(recorded(optional, {toolExit: 0}), optional)[0].status, 'reported')
  assert.equal(verifiedTestStatus({...failed,status:'passed',provenance:{standalone:true,exitCode:0}}),'reported')
  assert.equal(filterSkippedChecks({status:'failed',evidence:failed,checks:[{command:optional,exitCode:1}]}).status,'failed')
  for (const command of ['make test', 'npm test -- -v', 'pytest -v', 'cargo test -v']) {
    assert.equal(evidence(recorded(command, {toolExit:0}))[0].status,'passed',command)
  }
})

test('old application receipts drop skipped checks while preserving real failures', () => {
  const command = 'npm test -v'
  const receipt = {command, status:'passed', evidence:{command, provenance:{exitCode:0}}, checks:[{command, exitCode:0}]}
  const pending = filterSkippedChecks(receipt)
  assert.equal(pending.status, 'pending')
  assert.equal(pending.evidence, undefined)
  assert.deepEqual(pending.checks, [])
  const failed = filterSkippedChecks({...receipt, checks:[...receipt.checks,{command:'pytest -v',exitCode:2}]})
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.checks, [{command:'pytest -v',exitCode:2}])
})

test('compound and wrapped shell statuses cannot establish a test pass', () => {
  for (const command of ['npm test || true', 'npm test; echo done', 'cd src && npm test', 'echo npm test', 'npm test $(true)', 'sh -c \'npm test; echo done\'']) {
    const [result] = evidence(recorded(command, { toolExit: 0, output: 'passed 0; failed 1' }), command.startsWith('sh ') ? command : undefined)
    assert.equal(result.status, 'reported', command)
    assert.equal(result.provenance.standalone, false)
    assert.match(result.note, /无法单独确认/)
  }
})

test('native job exits verify a direct command and preserve tool cwd and event provenance', () => {
  const [result] = evidence(recorded('npm test', { jobExit: 0 }))
  assert.equal(result.status, 'passed')
  assert.deepEqual(result.provenance, { sessionId, turn: 3, cwd: '/actual/execution', standalone: true, callSeq: 3, resultSeq: 6, exitCode: 0 })
  assert.equal(evidence(recorded('npm test', { jobExit: 1, isError: true }))[0].status, 'failed')
  assert.equal(evidence(recorded('npm test', { jobOwner: 'another-session', jobExit: 0 }))[0].status, 'reported')
  assert.equal(evidence(recorded('npm test', { jobExit: 1, toolExit: 0 }))[0].status, 'reported')
  assert.equal(evidence(recorded('npm test', { output: 'exit code: 0' }))[0].status, 'reported')
})

test('configured standalone commands need explicit exit proof, and legacy green labels are not trusted', () => {
  const command = './scripts/verify.sh --fast'
  assert.deepEqual(evidence(recorded(command, { toolExit: 0 })), [])
  assert.equal(evidence(recorded(command, { toolExit: 0 }), command)[0].status, 'passed')
  assert.equal(evidence(recorded(command), command)[0].status, 'reported')
  assert.equal(verifiedTestStatus({ command: 'npm test || true', output: 'old output', status: 'passed' }), 'reported')
})

test('stored checkout evidence must match the native session, command, completion and exit', () => {
  const command = 'npm test'
  const checkout = {root: '/actual/execution', branch: 'main', head: 'a'.repeat(40),
    repositoryIdentity: 'b'.repeat(64), contentFingerprint: 'c'.repeat(64)}
  const witness = {sessionId, callId: 'call-one', command, cwd: checkout.root, exitCode: 0, checkout}
  const success = recorded(command, {toolExit: 0})
  assert.deepEqual(evidence(success, command, [witness])[0].provenance.checkout, checkout)
  assert.deepEqual(evidence(recorded(command, {jobExit: 0}), command, [witness])[0].provenance.checkout, checkout)
  const [failed] = evidence(recorded(command, {jobExit: 1, isError: true}), command, [{...witness, exitCode: 1}])
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.provenance.checkout, checkout)

  for (const mismatch of [{sessionId: 'elsewhere'}, {callId: 'other-call'}, {command: 'pnpm test'}, {cwd: '/different'}, {exitCode: 2}]) {
    const [result] = evidence(success, command, [{...witness, ...mismatch}])
    assert.equal(result.status, 'passed')
    assert.equal(result.provenance.checkout, undefined)
  }
  const [ambiguous] = evidence(success, command, [witness, {...witness, checkout: {...checkout, branch: 'other'}}])
  assert.equal(ambiguous.provenance.checkout, undefined)
  const [unproven] = evidence(recorded(command), command, [witness])
  assert.equal(unproven.status, 'reported')
  assert.equal(unproven.provenance.checkout, undefined)
  const [conflicting] = evidence(recorded(command, {jobExit: 1, toolExit: 0}), command, [witness])
  assert.equal(conflicting.status, 'reported')
  assert.equal(conflicting.provenance.checkout, undefined)
  const [interrupted] = evidence(success.filter(event => event.type !== 'tool/result'), command, [witness])
  assert.equal(interrupted.status, 'running')
  assert.equal(interrupted.provenance.checkout, undefined)

  // Old receipts remain verifiable from their historical in-turn witness.
  const legacy = recorded(command)
  legacy.splice(4, 0, {type: TEST_CHECKOUT_RECORD, data: witness})
  const [historic] = evidence(legacy, command)
  assert.equal(historic.status, 'passed')
  assert.deepEqual(historic.provenance.checkout, checkout)
})

test('DSH round diff keeps scoped native files even when some hunks are unavailable', async () => {
  let cwd = '/worktree/src'
  const service = {
    summary() { return { cwd, files: [{ path: 'new.ts' }, { path: '../old.ts' }, { path: '../../external' }], total: 3 } },
    async diff(_session, _seq, index) {
      return index === 0 ? { kind: 'text', before: false, after: true,
        hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+code'] }] } : undefined
    },
  }
  const baseline = { cwd, path: '/worktree' }
  const result = await readNativeWorktreeDiff(service, sessionId, 9, baseline)
  assert.deepEqual(result.files, ['src/new.ts', 'old.ts'])
  assert.match(result.patch, /\+code/)
  assert.doesNotMatch(result.patch, /external|old\.ts/)
  assert.equal(result.truncated, true)
  assert.match(result.note, /部分文件差异读取失败/)
  cwd = '/other-worktree'
  const moved = await readNativeWorktreeDiff(service, sessionId, 9, baseline)
  assert.match(moved.note, /工作目录已切换/)
  assert.equal(moved.patch, undefined)
})


test('round statistics use host file counts even after the displayed patch is clipped', async () => {
  const service = {
    summary: () => ({ cwd: '/repo', total: 4, files: [
      { path: 'notes.md' }, { path: 'big', added: 1, deleted: 0 },
      { path: 'more', added: 19, deleted: 7 }, { path: 'image', binary: true, added: 0, deleted: 0 },
    ] }),
    async diff(_id, _seq, index) {
      assert.ok(index < 2)
      const lines = index === 0 ? ['--- old', '+++ new'] : ['+' + 'x'.repeat(65_000)]
      return { kind: 'text', before: true, after: true, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines }] }
    },
  }
  const diff = await readNativeWorktreeDiff(service, sessionId, 9, { cwd: '/repo', path: '/repo' })
  assert.equal(diff.truncated, true)
  assert.deepEqual(diff.stats, [
    { path: 'notes.md', added: 1, removed: 1 }, { path: 'big', added: 1, removed: 0 },
    { path: 'more', added: 19, removed: 7 }, { path: 'image', binary: true },
  ])
})

test('round evidence separates verified empty changes, missing reports and failed reads', async () => {
  const {captureRoundDiff} = await import('../lib/broadcast-results.js')
  const read = (summary, changeSeq = 0) => captureRoundDiff({workspaceChanges: {summary}}, sessionId,
    '/repo', '/repo', {sharedTurn: false, changeSeq}, false, false)
  const empty = await read(() => ({cwd: '/repo', files: [], total: 0}))
  assert.deepEqual(empty.files, [])
  assert.match(empty.note, /已确认本轮没有文件改动/)
  assert.match((await read(() => undefined)).note, /记录已不可用/)
  assert.match((await read(() => {throw new Error('read error')})).note, /读取失败/)
  const missing = await captureRoundDiff({}, sessionId, '/repo', '/repo', {sharedTurn:false}, false, false)
  assert.match(missing.note, /未提供本轮差异记录/)
  assert.equal(missing.files, undefined)
})
