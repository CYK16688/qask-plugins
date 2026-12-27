import assert from 'node:assert/strict'
import test from 'node:test'
import { installTsLoader, uiModule } from '../../workbench-core/test/support/ts-loader.mjs'

await installTsLoader()
const { createRunView, splitBroadcastText, broadcastBatches, broadcastAnswers, currentWindowRound, formatComparisonForLlm, hasComparableResult, overlappingWorktreeFiles } = await import(uiModule('comparison-client-helpers.ts'))

test('workbench renders reuse only the same run snapshot and refresh late answers', () => {
  const view = createRunView()
  const send = {id: 'send', broadcastId: 'batch', createdAt: '2026-12-17', question: 'hello'}
  const route = {id: 'one', title: '路线 A', dispatches: [send]}
  const run = {id: 'run', routes: [route]}
  const pending = view(run)
  assert.equal(view(run), pending)
  assert.equal(pending.currentRun.routes[0].title, '窗口 1')
  assert.equal(pending.batches[0].comparableCount, 0)
  const reply = {...send, result: {replies: ['world'], tests: []}}
  const updated = view({...run, routes: [{...route, dispatches: [reply]}]})
  assert.equal(updated.batches[0].comparableCount, 1)
  assert.equal(updated.replyRound.dispatches.get('one'), reply)
  assert.equal(pending.batches[0].comparableCount, 0)
})

test('draft chunks prefer line breaks and preserve every character including emoji', () => {
  for (const text of ['x'.repeat(39999)+'🙂'.repeat(60001), ('x'.repeat(27000)+'\r\n').repeat(5), 'x'.repeat(39999)+'\r\nend']) {
    const chunks = splitBroadcastText(text)
    assert.equal(chunks.join(''), text)
    assert.ok(chunks.every(chunk => chunk.length <= 40000 && chunk.isWellFormed() && !chunk.endsWith('\r')))
  }
})

test('a long comparison keeps every candidate, its reply, diff and verified test summary within the limit', () => {
  const entries = Array.from({length: 6}, (_, index) => ({
    title: 'Candidate-' + index,
    model: 'Model-' + index,
    status: 'done',
    question: 'individual-' + index + 'x'.repeat(1200),
    result: {
      replies: ['reply-' + index + '🙂'.repeat(6000), 'conclusion-' + index],
      roundDiff: {patch: '+ delta-' + index + 'x'.repeat(6000), files: ['a.ts']},
      tests: Array.from({length: 13}, () => ({
        command: 'npm test ' + 'x'.repeat(500), status: index ? 'failed' : 'passed',
        provenance: { standalone: true, exitCode: index },
      })),
    },
  }))
  const text = formatComparisonForLlm({ question: 'Q'.repeat(40000), testCommand: 'X'.repeat(10000), entries })
  assert.ok(text.length <= 28000, text.length)
  assert.equal(text.isWellFormed(), true)
  assert.match(text, /已截断/)
  const sections = text.split('## Candidate-').slice(1)
  assert.equal(sections.length, entries.length)
  for (const [index, part] of sections.entries()) {
    for (const prefix of ['Model-', 'individual-', 'reply-', 'conclusion-', 'delta-', 'exit ']) assert.ok(part.includes(prefix + index), prefix + index)
    assert.ok(part.includes(index ? '失败 13' : '通过 13'))
  }
})

test('the model sees changed baselines, shortened replies and the names of excluded patches', () => {
  const text = formatComparisonForLlm({entries:['111111111111','222222222222'].map((baseCommit, i) => ({
    title:'window ' + i, status:'done', result:{baseCommit,tests:[],replies:['start'+'z'.repeat(5000)+'end'],
      patch:'diff --git a/a.ts b/a.ts\n+'+'x'.repeat(6000)+'\ndiff --git a/b.ts b/b.ts\n+omitted',
    },
  }))})
  assert.match(text,/改动基线不同.*window 0 · 1111111111.*window 1 · 2222222222/)
  assert.match(text,/回复共 5008 字/)
  assert.match(text,/未附补丁包括 b\.ts/)
  assert.doesNotMatch(text,/\+omitted/)
})

test('review material distinguishes unverified claims, incomplete evidence, shared turns and cumulative changes', () => {
  const text = formatComparisonForLlm({ review: true, entries: [{
    title: 'Main', status: 'completed',
    result: {replies: [], tests: [
      {command:'npm test', status:'passed'},
      {command:'echo ok', status:'passed', provenance:{standalone:false, exitCode:0}},
      {command:'node --test', status:'failed', provenance:{standalone:true, exitCode:1}},
    ], patch: '+ cumulative-only', files:['unrelated.ts'], sharedTurn:true,
      roundDiff:{note:'round patch unavailable', files:['round.ts'], truncated:true}},
  }] })
  assert.match(text, /独立评审/)
  assert.match(text, /未核实 2/)
  assert.match(text, /失败 \(exit 1\)/)
  assert.match(text, /此回合包含其他排队消息/)
  assert.match(text, /round patch unavailable/)
  assert.match(text, /round.ts/)
  assert.match(text, /差异已截断/)
  assert.doesNotMatch(text, /exit 0|通过|unrelated|cumulative-only/)
  const legacy = formatComparisonForLlm({entries:[{ title:'Old', status:'done', result:{ replies:[], tests:[], patch:'+ old' }}]})
  assert.match(legacy, /累计改动\n\+ old/)
  assert.match(legacy, /无测试记录/)
  const old = {replies:[], tests:[], patch:'+ old'}
  assert.equal(hasComparableResult(old), true)
  assert.equal(hasComparableResult({...old, roundDiff:{files:[], patch:''}}), false)
})

test('overlap warnings require separate active checkouts and count each path once per checkout', () => {
  const routes = ['missing', 'A', 'alias', 'B', 'closed', 'removed', 'released'].map(id =>
    ({id, sessionId:id, title:id, cwd:'/' + id, repoRoot:['missing','A','alias'].includes(id) ? '/a' : '/' + id}))
  routes[4].detachedAt = 'today'
  routes[5].cleanedAt = 'today'
  routes[6].releasedWorktree = {}
  const status = id => id === 'missing' ? { unavailable:true } : {
    files: ['shared.ts','shared.ts',id + '.ts'].map(path => ({path})),
  }
  assert.deepEqual(overlappingWorktreeFiles(routes, status), [{path:'shared.ts', windows:['A', 'B']}])
  assert.deepEqual(overlappingWorktreeFiles(routes.filter(route => route.id !== 'B'), status), [])
})

test('adding a recipient groups separate delivery receipts under the original question without moving later rounds', () => {
  const first = {id:'initial', question:'same question', createdAt:'2026-11-01T00:00:00Z', routeIds:['a']}
  const extension = {...first, id:'extra', extensionOf:first.id, routeIds:['b'], createdAt:'2026-11-01T00:01:00Z'}
  const dispatch = batch => ({id:'sent-' + batch.id, broadcastId:batch.id, createdAt:batch.createdAt,
    question:batch.question, result:{replies:[batch.id], tests:[]}})
  const run = {broadcasts:[first,extension], routes:[{id:'a', dispatches:[dispatch(first)]}, {id:'b', dispatches:[dispatch(extension)]}]}
  const groups = broadcastBatches(run)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].createdAt, first.createdAt)
  assert.equal(groups[0].comparableCount, 2)
  assert.equal(groups[0].dispatches.get('b').broadcastId, 'extra')
  assert.equal(currentWindowRound(run, groups[0]).dispatches.size, 2)
  assert.deepEqual(first.routeIds, ['a'])
  const next = {...first, id:'later', question:'different question', createdAt:'2026-11-01T00:00:30Z'}
  run.broadcasts.push(next)
  run.routes[0].dispatches.push(dispatch(next))
  assert.deepEqual(broadcastBatches(run).map(group => group.id), ['later', 'initial'])
  assert.deepEqual([...currentWindowRound(run,broadcastBatches(run)[0]).dispatches.keys()], ['a'])
})

test('analysis uses one final text answer per window for the same broadcast, including extensions', () => {
  const batch = {id:'one', question:'plan', createdAt:'2026-12-01T00:00:00Z'}
  const extension = {...batch, id:'extra', extensionOf:batch.id}
  const reply = {replies:['answer'], tests:[], status:'completed'}
  const sent = {broadcastId:batch.id, question:'plan', text:'plan', phase:'completed', result:reply}
  const rows = [
    [sent, {...sent, result:{...reply, replies:['retry']}}, {...sent, broadcastId:undefined}],
    [{...sent, broadcastId:extension.id}],
    [{...sent, phase:'running', pendingReply:reply, result:undefined}],
    [{...sent, result:{...reply, status:'interrupted'}}],
    [{...sent, result:{...reply, replies:[' '], patch:'+ change'}}],
    [{...sent, effectiveText:'different task'}],
    [{...sent, assignmentFingerprint:'old'}],
    [{...sent, question:'different task'}],
  ]
  const routes = rows.map((dispatches, i) => ({id:String(i), title:'Window '+i, dispatches}))
  const [group] = broadcastBatches({routes, broadcasts:[batch, extension]})
  const answers = broadcastAnswers(group, routes)
  assert.deepEqual(answers.map(item => item.result.replies[0]), ['retry','answer'])
  const prompt = formatComparisonForLlm({entries:answers, synthesis:true, question:batch.question})
  assert.match(prompt, /共识和分歧.*不要修改文件/)
  assert.doesNotMatch(prompt, /different task/)
})

test('review materials show recorded timestamps and different Git starting points for comparison', () => {
  const entries = ['a','b'].map((id,index) => ({title:id, status:'done', result:{replies:['ok'], tests:[],
    createdAt:'2026-11-01T00:0' + index + ':00Z', baseCommit:id.repeat(40)}}))
  const text = formatComparisonForLlm({round:'2026-11-01T00:00:00Z', entries})
  assert.match(text, /广播轮次 2026-11-01/)
  for (const {result} of entries) {
    assert.ok(text.includes(result.createdAt))
    assert.ok(text.includes(result.baseCommit))
  }
})
