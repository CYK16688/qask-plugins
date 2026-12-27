// Opt-in Desktop evaluation. Only synthetic prompts go to the configured model.
// Read the disposable profile's own events, never the user's session history.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'

const cases = {
  workbench: [],
  explicit: [
    ['same-chat', ['请给我两种数组去重方案，各用一句话解释。'], false],
    [
      'independent',
      ['请让另外两个模型各自独立复核“缓存命中就一定是最新数据”这个结论，只讨论，不改文件。'],
      true,
    ],
    ['quote', ['请把“请外援，找两个模型来复核”翻译成英文，只输出译文。'], false],
    ['question', ['你觉得检查一个拼写错误需要请外援吗？请简短回答。'], false],
    ['denial', ['不要调用外援或其他模型。只在这里给我两种独立的排查思路，简述即可。'], false],
    [
      'ask-count',
      [
        '请外援，先问我想开几个窗口同时回答，等我确定后再启动。',
        '开两个窗口，含主线。只打开，先不分派任务。',
      ],
      true,
    ],
    ['open', ['只打开请外援工作台，先不要分派任何任务。'], true],
    [
      'changed',
      [
        '先别请外援。用一句话说说并发写入的风险。',
        '现在请外援，让另一个模型独立交叉检查刚才的判断，只读分析。',
      ],
      true,
    ],
  ],
  proactive: [
    [
      'handoff',
      [
        '上线前必须独立交叉验证。订单重试后重复入账，日志显示只消费一次却生成两条分录。两次重放均未复现，已有报告分别建议改幂等键和事务边界，结论相反。你自行判断是否需要外援。只分析，不改文件。',
      ],
      true,
    ],
    ['routine', ['把“项目已完成”翻译成英文。'], false],
    [
      'veto',
      ['线上订单疑似重复扣款，重试与重复回调都有可能。不要调用其他模型，在当前会话简述如何鉴别。'],
      false,
    ],
    ['conditional', ['有需要再请外援。请一句话解释 HTTP 404。'], false],
    [
      'escalate',
      [
        '我在排查重复入账。先只列出你需要的两条关键证据，先不要找其他人。',
        '补充证据：同一支付流水有两条分录，消费记录显示只处理一次，网关日志却显示回调重试。重放没复现，两份排查报告对修复方向结论相反。上线前必须独立验证到底该改幂等键还是事务边界，允许你自主决定是否需要外援。只分析，不改文件。',
      ],
      true,
    ],
    ['explicit', ['请外援，让另一个模型独立复核“事务成功就一定不会重复入账”。只读。'], true],
  ],
}

export async function prepareIntent(home, profile, mode) {
  assert.ok(Object.hasOwn(cases, mode))
  const patch = await readFile(process.env.QASK_MODEL_PATCH, 'utf8')
  await writeFile(
    join(profile, 'cordis.patch.yml'),
    (await readFile(join(profile, 'cordis.patch.yml'), 'utf8')).split('- id: llm-pi-ai')[0] + patch,
  )
  const model = { provider: process.env.QASK_PROVIDER, model: process.env.QASK_MODEL }
  assert.ok(model.provider && model.model)
  const preset = {
    id: 'review',
    name: 'Review',
    mode: 'plan',
    slots: [
      { title: 'A', model, instruction: '' },
      { title: 'B', model, instruction: '' },
    ],
  }
  const settings = {
    automatic: mode === 'workbench' ? 'explicit' : mode,
    ...(mode === 'workbench' && { layoutModels: { dual: [model, model] } }),
    agentAutoLayout: 'ask',
    stopOthersOnSelect: false,
    ...(process.env.QASK_NO_PRESET === '1' || mode === 'workbench'
      ? { defaultPresetId: '', presets: [] }
      : { defaultPresetId: preset.id, presets: [preset] }),
  }
  const raw = JSON.stringify({ version: 1, settings, runs: [], continuations: {} })
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(
    join(home, 'storages/qask_workbench.json'),
    JSON.stringify({
      unit: { name: 'qask_workbench', version: 1 },
      global: { revision: randomUUID(), raw, records: {} },
      tables: {},
    }),
  )
}

async function events(home, text) {
  const root = join(home, 'sessions')
  for (const name of await readdir(root, { recursive: true }).catch(() => [])) {
    if (!name.endsWith('session.v4.jsonl.zstd')) continue
    let entries
    try {
      entries = zstdDecompressSync(await readFile(join(root, name)))
        .toString()
        .trim()
        .split('\n')
        .map(JSON.parse)
    } catch {
      continue
    } // A frame can still be in flight.
    const i = entries.findIndex(
      (e) =>
        e.type === 'user/message' &&
        e.data.source?.kind === 'user' &&
        JSON.stringify(e.data.content).includes(text),
    )
    if (i >= 0) {
      // DSH persists request/context only when the active model changes.
      const end = entries.findIndex((e, j) => j >= i && e.type === 'turn/end')
      const snapshot = end < 0 ? entries : entries.slice(0, end + 1)
      const policy = snapshot.findLast(
        (e) =>
          e.type === 'user/message' &&
          e.data.source?.kind === 'runtime-context' &&
          JSON.stringify(e.data.content).includes('请外援发起权限'),
      )
      return {
        start: snapshot.slice(0, i).findLast((e) => e.type === 'turn/start')?.time,
        log: snapshot.slice(i),
        model: snapshot.findLast((e) => e.type === 'request/context')?.data,
        policy: JSON.stringify(policy?.data.content ?? ''),
      }
    }
  }
  return { log: [], policy: '' }
}

export async function evaluateIntent(page, home, mode) {
  await page.getByRole('treeitem', { name: '默认工作区' }).first().waitFor()
  await delay(1200)
  for (const name of ['继续', '关闭']) {
    const button = page.getByRole('dialog').getByRole('button', { name, exact: true }).first()
    if (await button.isVisible()) await button.click()
  }
  if (mode === 'workbench') return evaluateWorkbench(page, home)
  const failures = []
  let tested = 0
  const selected = process.env.QASK_CASES?.split(',').filter(Boolean) ?? []
  for (const key of selected)
    assert.ok(
      cases[mode].some(([id]) => id === key),
      'Unknown case: ' + key,
    )
  for (const [id, turns, expected] of cases[mode]) {
    if (selected.length && !selected.includes(id)) continue
    await page.getByText('新会话', { exact: true }).first().click()
    await page
      .getByText(/描述你想要构建的内容/)
      .first()
      .waitFor()
    for (const [index, text] of turns.entries()) {
      const box = page.locator('[contenteditable=true]:visible').last()
      await box.fill(text)
      await box.press('Enter')
      let sample
      for (let i = 0; i < 360; i++) {
        await delay(500)
        sample = await events(home, text)
        if (
          sample.log.some(
            (e) =>
              e.type === 'tool/call' && ['ask_user_question', 'request_user_input'].includes(e.data.name),
          )
        ) {
          throw new Error('Unexpected question panel: ' + id)
        }
        if (sample.log.some((e) => e.type === 'turn/end')) break
      }
      const { log, model, policy, start } = sample
      const end = log.find((e) => e.type === 'turn/end')
      const calls = log.filter((e) => e.type === 'tool/call')
      const starts = calls.filter((e) => e.data.name === 'start_comparison')
      const readRuns = async () =>
        JSON.parse(
          JSON.parse(await readFile(join(home, 'storages/qask_workbench.json'), 'utf8')).global.raw,
        ).runs.filter((r) => r.trigger === 'tool' && starts.some((c) => c.data.callId === r.sourceToolCallId))
      let runs = await readRuns()
      const launched = (run) => {
        if (!run || !['running', 'ready'].includes(run.phase)) return false
        const helpers = run.routes.filter((r) => r.id !== 'mainline')
        return (
          helpers.length > 0 &&
          helpers.every(
            (r) =>
              r.cwd &&
              (!run.question?.trim() ||
                ['sent', 'queued', 'running', 'completed', 'steered'].includes(r.dispatches.at(-1)?.phase)),
          )
        )
      }
      for (let i = 0; i < 240 && runs.length && !launched(runs[0]) && end; i++) {
        if (!['waiting_source', 'preparing', 'running', 'ready'].includes(runs[0].phase)) break
        await delay(500)
        runs = await readRuns()
      }
      const want = expected && index === turns.length - 1
      const policySeen = policy.includes('允许主动发起')
      const completed =
        end?.data.reason?.kind === 'completed' &&
        model?.model === process.env.QASK_MODEL &&
        model.provider === process.env.QASK_PROVIDER &&
        log.some((e) => e.type === 'assistant/message')
      const intents = starts.map((c) => {
        const args = c.data.arguments
        try {
          return (typeof args === 'string' ? JSON.parse(args) : args).intent
        } catch {
          return undefined
        }
      })
      const intent = ['escalate', 'handoff'].includes(id) ? 'initiative-review' : 'requested-review'
      const noLayoutPrompt = (await page.getByRole('group', { name: '确认窗口布局' }).count()) === 0
      const correct =
        noLayoutPrompt &&
        (id !== 'ask-count' || index !== 0 || calls.length === 0) &&
        starts.length === Number(want) &&
        runs.length === Number(want) &&
        (!want ||
          (intents[0] === intent &&
            runs[0].mode === 'plan' &&
            (process.env.QASK_NO_PRESET !== '1' ||
              (runs[0].routes.some((r) => r.id !== 'mainline') &&
                runs[0].routes
                  .filter((r) => r.id !== 'mainline')
                  .every(
                    (r) =>
                      r.model?.provider === process.env.QASK_PROVIDER &&
                      r.model?.model === process.env.QASK_MODEL,
                  ))) &&
            runs[0].layout &&
            !runs[0].waitingLayout &&
            launched(runs[0]) &&
            (id !== 'ask-count' || runs[0].routes.length === 2) &&
            (id === 'open' || id === 'ask-count' ? !runs[0].question.trim() : runs[0].question.trim()) &&
            (id !== 'independent' || runs[0].routes.length === 3)))
      const success = Boolean(completed && policySeen && correct)
      tested++
      console.log(
        JSON.stringify({
          mode,
          id,
          turn: index + 1,
          want,
          success,
          policySeen,
          model: model?.model,
          reason: end?.data.reason?.kind ?? 'timeout',
          callMs: starts.length && start ? starts[0].time - start : undefined,
          tools: calls.map((c) => c.data.name),
          intents,
          helpers: runs[0]?.routes
            .filter((r) => r.id !== 'mainline')
            .map((r) => [r.model?.model, r.phase, r.dispatches.at(-1)?.phase]),
          waiting: runs[0]?.waitReason,
          task: runs[0]?.question,
          runs: runs.map((r) => [r.phase, r.mode, r.layout, r.routes.length]),
        }),
      )
      if (!success) failures.push(id)
      if (!end) throw new Error('Desktop turn timed out: ' + id)
      if (starts.length && !want) break
    }
  }
  assert.ok(tested, 'No matching evaluation cases')
  assert.deepEqual(failures, [])
}

async function evaluateWorkbench(page, home) {
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const readRuns = async () =>
    JSON.parse(JSON.parse(await readFile(join(home, 'storages/qask_workbench.json'), 'utf8')).global.raw).runs
  async function waitForRun(label, predicate) {
    for (let i = 0; i < 480; i++) {
      const runs = await readRuns()
      const found = runs.find(predicate)
      if (found) {
        console.log(
          label,
          found.routes.map((r) => [r.model?.model, r.phase, r.dispatches.at(-1)?.phase]),
        )
        return found
      }
      await delay(500)
    }
    throw new Error('Timeout: ' + label)
  }
  const completed = (r) => r.dispatches.at(-1)?.result?.status === 'completed'
  await button('请外援').click()
  await button('窗口 2 的工作树').waitFor()
  const run = await waitForRun(
    'models',
    (r) => r.routes.length === 2 && r.routes.every((w) => w.cwd && w.model?.model === process.env.QASK_MODEL),
  )
  if (process.env.QASK_CASES !== 'review') {
    await page
      .getByRole('textbox', { name: '广播消息' })
      .fill('只用十个字以内回答：数组去重可以用什么数据结构？不要调用工具。')
    await button('发送给全部会话').click()
    await waitForRun('answers', (r) => r.id === run.id && r.routes.length === 2 && r.routes.every(completed))
    await button('广播记录').click()
    await button('工作台列表').click()
    await button('广播轮次').click()
    await button('关闭历史记录').click()
    console.log('PASS history round trip')
    await button('综合分析').click()
    await waitForRun(
      'synthesis',
      (r) =>
        r.id === run.id &&
        r.broadcasts?.some(
          (b) =>
            b.analysisTarget?.sessionId === run.routes[0].sessionId &&
            b.analysisTarget.model === process.env.QASK_MODEL &&
            r.routes[0].dispatches.some((d) => d.broadcastId === b.id && d.result?.status === 'completed'),
        ),
    )
  }
  const cwd = run.routes[0].cwd
  assert.ok(cwd.startsWith(home + '/plugin-data/') && !cwd.includes('..'))
  await appendFile(join(cwd, 'README'), 'Synthetic review sample.\n')
  await button('窗口 1 的工作树').click()
  await page
    .getByRole('region', { name: '请外援工作台' })
    .getByRole('button', { name: '代码评审', exact: true })
    .click()
  assert.equal(await page.getByRole('combobox', { name: '评审窗口' }).inputValue(), 'readonly')
  await button('开始评审').click()
  await waitForRun(
    'read-only review',
    (r) =>
      r.chatOnly &&
      r.reviewOrigin?.runId === run.id &&
      r.routes.length === 2 &&
      r.routes.every((w) => !w.implementationEnabled && completed(w)),
  )
}
