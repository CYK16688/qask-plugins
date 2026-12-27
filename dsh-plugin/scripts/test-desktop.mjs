import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile, appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'

if (process.argv.includes('--release')) {
  const overrides = ['QASK_DESKTOP_PACKAGE', 'QASK_EVALUATE_INTENT', 'QASK_ADOPTION', 'QASK_PERF', 'QASK_CHECK_RETIREMENT']
    .filter(key => process.env[key])
  if (overrides.length) throw new Error('Unset test overrides before validating a release: ' + overrides.join(', '))
}

const binary = process.env.DSH_DESKTOP_BINARY || '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const root = process.env.QASK_DESKTOP_PACKAGE
  ? resolve(process.env.QASK_DESKTOP_PACKAGE)
  : fileURLToPath(new URL('../', import.meta.url))
// The shell may have been launched by a Git hook. Never use its index or worktree.
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key]
const sandbox = await mkdtemp(join(homedir(), '.qask-smoke-'))
const home = join(sandbox, 'profile')
const userData = join(sandbox, 'electron')
const profile = join(home, 'profiles', 'desktop')
const repo = join(sandbox, 'deepseek-harness', 'default-workspace')
const git = (...args) =>
  execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: repo, encoding: 'utf8' }).trim()
const requests = []
const mock = createServer(async (req, res) => {
  let text = ''
  for await (const chunk of req) text += chunk
  if (!text || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
  const { model, messages } = JSON.parse(text)
  requests.push({ model, input: JSON.stringify(messages.filter((m) => m.role === 'user')) })
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const delta of [{ role: 'assistant', content: 'QASK-OK-' + model }, {}]) {
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion.chunk',
          created: 123,
          model,
          choices: [{ index: 0, delta, finish_reason: delta.content ? null : 'stop' }],
        }) +
        '\n\n'
    )
  }
  res.end('data: [DONE]\n\n')
})
let app, browser, page, testedTarget
async function prepare() {
  await Promise.all(['lib/index.js', 'lib/dsh-client.js'].map((file) => access(join(root, file))))
  await mkdir(repo, { recursive: true })
  git('init', '-q', '-b', 'main')
  git('config', 'core.hooksPath', '/dev/null')
  await writeFile(join(repo, 'README'), 'fixture\n')
  git('config', 'user.name', 'Qask Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  git('add', 'README')
  git('commit', '-qm', 'fixture')
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  const bundles = [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@deepseek-ai/dsh-desktop-host',
    '@deepseek-ai/dsh-experimental-forge-bundle',
  ]
  const dependencies = {}
  async function link(name, folder) {
    await symlink(folder, join(profile, 'node_modules', name), 'dir')
    dependencies[name] = 'link:' + folder
    bundles.push(name)
  }
  if (process.env.QASK_BETTER_SIDEBAR) await link('dsh-better-sidebar', resolve(process.env.QASK_BETTER_SIDEBAR))
  await link('dsh-qask', root)
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify({ name: 'dsh-profile-desktop', private: true, dependencies, dsh: { profile: { bundles } } })
  )
  await writeFile(join(profile, 'cordis.yml'), '[]\n')
  await writeFile(
    join(profile, 'cordis.patch.yml'),
    `
- id: workspace-controller
  config:
    documentsDirectory: ${JSON.stringify(sandbox)}
- id: ui-settings-general
  config:
    welcomeNoticeVersion: 2026-09-28.1
- id: llm-pi-ai
  config:
    providers:
      qask-test:
        displayName: QaskTest
        apiKeyEnv: QASK_MOCK_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:${mock.address().port}/v1
        models:
          - {id: alpha, name: Alpha, contextWindow: 65536, maxTokens: 4096}
          - {id: beta, name: Beta, contextWindow: 65536, maxTokens: 4096}
`
  )
}
async function launch() {
  const env = { ...process.env, DSH_HOME: home, QASK_MOCK_KEY: 'local-test', LANG: 'zh_CN.UTF-8' }
  env.GH_CONFIG_DIR = join(sandbox, 'gh')
  env.GLAB_CONFIG_DIR = join(sandbox, 'glab')
  for (const key of ['ELECTRON_RUN_AS_NODE', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GLAB_TOKEN']) delete env[key]
  await access(binary)
  app = spawn(binary, ['--user-data-dir=' + userData, '--remote-debugging-port=0', '--lang=zh-CN'], {
    env,
    cwd: repo,
    stdio: 'ignore',
  })
  await once(app, 'spawn')
  let port
  for (let i = 0; i < 150 && !port; i++) {
    if (app.exitCode !== null) throw new Error('Desktop exited ' + app.exitCode)
    port = await readFile(join(userData, 'DevToolsActivePort'), 'utf8').then(
      (s) => Number(s.split('\n')[0]),
      () => undefined
    )
    if (!port) await delay(200)
  }
  assert.ok(port, 'Isolated Desktop did not start')
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port)
  for (let i = 0; i < 120; i++) {
    for (const tab of browser.contexts().flatMap((c) => c.pages())) {
      if (await tab.getByRole('button', { name: '请外援', exact: true }).count()) return tab
    }
    await delay(500)
  }
  throw new Error('Qask panel missing')
}
// Exercise real host padding, scrolling and button wrapping at both breakpoints.
async function checkDialogLayout(page, name) {
  const modal = page.locator('.dsh-comparison__selection-dialog, .qask-collab-modal').last()
  await modal.waitFor()
  const original = await page.evaluate(() => ({width: innerWidth, height: innerHeight}))
  try {
    for (const width of [1152, 390]) {
      await page.setViewportSize({width, height: width > 500 ? 840 : 620})
      const issues = await modal.evaluate(async el => {
        await Promise.all(el.getAnimations().map(animation => animation.finished))
        const box = el.getBoundingClientRect()
        const problems = []
        if (box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1) problems.push('outside viewport ' + JSON.stringify(box))
        for (const node of [el, ...el.querySelectorAll('.dsh-comparison__dialog-body, footer, button, fieldset, .qask-fields, .qask-files')]) {
          if (node.scrollWidth > node.clientWidth + 1) problems.push('overflow: ' + node.className)
        }
        const footer = el.querySelector('.dsh-comparison__dialog-footer, .qask-collab-actions:not(.qask-fields *)')
        if (!footer || !footer.clientHeight || footer.getBoundingClientRect().bottom > box.bottom + 1 ||
          [...footer.querySelectorAll('button')].some(button => button.getBoundingClientRect().bottom > box.bottom + 1)) {
          problems.push('footer missing or clipped')
        }
        return problems
      })
      if (process.env.QASK_CAPTURE_DIR) await modal.screenshot({path: join(process.env.QASK_CAPTURE_DIR, name + width + '.png')})
      assert.deepEqual(issues, [], name + ' at ' + width + 'px: ' + issues.join(', '))
    }
  } finally { await page.setViewportSize(original) }
}

// Headless DSH modals can still receive the host's compact width and bottom padding.
async function checkAnalysisLayout(page) {
  const frame = page.locator('.dsh-comparison__dialog-frame')
  await frame.waitFor()
  const original = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  try {
    for (const width of [456, 1280]) {
      await page.setViewportSize({ width, height: 640 })
      const layout = await frame.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((a) => a.finished))
        const bounds = element.getBoundingClientRect()
        const fields = [...element.querySelectorAll('label > select')].map((el) => el.getBoundingClientRect())
        return {
          visible: bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight,
          titleWeight: getComputedStyle(element.querySelector('h2')).fontWeight,
          footer: getComputedStyle(element.querySelector('footer')).backgroundColor,
          actions: [...element.querySelectorAll('footer button')].every(button =>
            button.getBoundingClientRect().height >= 36 && button.scrollWidth <= button.clientWidth + 1),
          width: bounds.width,
          inset: getComputedStyle(element.parentElement).paddingBottom,
          aligned: fields.length === 2 && fields.every((rect) =>
            Math.abs(rect.left - fields[0].left) < 1 && Math.abs(rect.right - fields[0].right) < 1 &&
            rect.left >= bounds.left && rect.right <= bounds.right)
        }
      })
      assert.ok(layout.visible && layout.aligned, JSON.stringify(layout))
      assert.equal(layout.titleWeight, '500')
      assert.equal(layout.footer, 'rgba(0, 0, 0, 0)')
      assert.ok(layout.actions, JSON.stringify(layout))
      assert.equal(layout.inset, '0px')
      if (width > 500) assert.ok(layout.width >= 480, 'DSH compact modal width applied to analysis')
    }
  } finally {
    await page.setViewportSize(original)
  }
  console.log('PASS analysis layout at 456px and 1280px')
}

async function checkSettingsLayout(page) {
  const settings = page.locator('.dsh-comparison__settings-modal')
  const original = await page.evaluate(() => ({width:innerWidth, height:innerHeight}))
  try {
    for (const width of [456, 1280]) {
      await page.setViewportSize({width, height:640})
      for (const label of ['窗口与模型', '外援发起与预设', '工作树与分支', '网页对话', '备份与恢复']) {
        const tab = settings.getByRole('button', {name:label, exact:true})
        await tab.click()
        await settings.locator('[aria-current="page"]').filter({hasText:label}).waitFor()
        if (label === '外援发起与预设') {
          const toggle = settings.getByRole('switch', {name:'允许 Agent 自主请外援'})
          assert.equal(await toggle.isChecked(), true)
          await toggle.click()
          assert.equal(await toggle.isChecked(), false)
          await toggle.click()
          assert.equal(await toggle.isChecked(), true)
        }
        if (label === '备份与恢复') {
          const checks = settings.locator('[data-qask-host-check="done"]')
          await checks.waitFor()
          const info = settings.locator('[data-qask-version]')
          const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
          const version = await info.getAttribute('data-dsh-version')
          assert.equal(await info.getAttribute('data-qask-version'), manifest.version)
          assert.ok(version, 'DSH runtime version unavailable: ' + await info.innerText())
          testedTarget = `${process.platform}-${process.arch}@${version}`
          if (width === 456) console.log('Desktop compatibility:', await info.innerText())
          assert.equal(await checks.locator('li').filter({hasText:'已就绪'}).count(), 6, await checks.innerText())
          assert.equal(await checks.locator('li').count(), 6)
        }
        assert.ok(await settings.evaluate(el => {
          const footer = el.querySelector('.dsh-comparison__settings-actions').getBoundingClientRect()
          return footer.bottom <= innerHeight && footer.top >= 0 && footer.height > 0 &&
            [...el.querySelectorAll('.dsh-comparison__settings-fields,.dsh-comparison__settings-actions')]
              .every(section => section.scrollWidth <= section.clientWidth + 1)
        }), label + ' fits at ' + width)
        if (process.env.QASK_CAPTURE_DIR) await settings.screenshot({path: join(process.env.QASK_CAPTURE_DIR, label + width + '.png')})
      }
    }
  } finally { await page.setViewportSize(original) }
  console.log('PASS five settings pages at 456px and 1280px')
}

async function checkRetirement(page, workbench) {
  const runId = await workbench.getAttribute('data-comparison-run')
  assert.ok(runId)
  // Write a neighbouring key as well. Prefix-only cleanup must not pass.
  async function seed() {
    await page.evaluate(async id => {
      for (const suffix of ['', '-keep']) {
        localStorage.setItem('dsh-multipane:web-chat:broadcast:run:' + id + suffix, '{"version":3,"text":"draft"}')
      }
      await new Promise((resolve, reject) => {
        const request = indexedDB.open('dsh-multipane-attachments', 1)
        request.onupgradeneeded = () => request.result.createObjectStore('broadcasts', {keyPath:'id'}).createIndex('createdAt', 'createdAt')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const db = request.result
          const transaction = db.transaction('broadcasts', 'readwrite')
          for (const suffix of ['', ':broadcast:test', '-keep']) {
            transaction.objectStore('broadcasts').put({id:'comparison:' + id + suffix, createdAt:Date.now(), files:[]})
          }
          transaction.oncomplete = () => resolve()
          transaction.onabort = () => reject(transaction.error)
          db.close()
        }
      })
    }, runId)
  }
  async function checkRemoved() {
    await page.waitForFunction(async id => {
      const key = 'dsh-multipane:web-chat:broadcast:run:' + id
      if (localStorage.getItem(key) || !localStorage.getItem(key + '-keep')) return false
      return new Promise((resolve, reject) => {
        const open = indexedDB.open('dsh-multipane-attachments', 1)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const scan = db.transaction('broadcasts').objectStore('broadcasts').getAllKeys()
          scan.onerror = () => reject(scan.error)
          scan.onsuccess = () => {
            const keys = scan.result.filter(k => k.startsWith('comparison:' + id))
            resolve(keys.length === 1 && keys[0] === 'comparison:' + id + '-keep')
          }
          db.close()
        }
      })
    }, runId)
  }
  await seed()
  await page.getByRole('treeitem', {name:'打开工作台 QASK-PING', exact:true}).first().hover()
  await page.getByRole('button', {name:'组合会话操作 QASK-PING', exact:true}).first().click()
  await page.getByText('解散组合，保留会话', {exact:true}).first().click()
  await page.getByRole('dialog').getByRole('button', {name:'解散组合', exact:true}).click()
  await checkRemoved()
  console.log('PASS dissolve clears only its own drafts and attachment records')
  await seed()
  await page.reload()
  await checkRemoved()
  console.log('PASS reload reconciles stale drafts and attachments after confirmed removal')
}

async function smoke() {
  page.setDefaultTimeout(30000)
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const click = (name) => button(name).click()
  const text = (name) => page.getByText(name, { exact: true }).first()
  const workbench = page.getByRole('region', { name: '请外援工作台' })
  async function restoreOrigin() {
    await page.reload()
    await page.getByRole('treeitem', { name: '打开工作台 QASK-PING', exact: true }).first().click()
    await text('QASK-OK-beta').waitFor()
  }
  async function selectReviewModels() {
    for (const [i, model] of ['alpha', 'beta'].entries()) {
      await page
        .getByRole('combobox', { name: '窗口 ' + (i + 1) + ' 评审模型' })
        .selectOption({ label: 'qask-test / ' + model })
    }
  }
  await page.getByRole('treeitem', { name: '默认工作区' }).first().waitFor()
  await page.getByRole('treeitem', { name: '新会话' }).first().waitFor()
  for (const name of ['继续', '关闭'])
    if (await page.getByRole('dialog').getByRole('button', { name, exact: true }).count()) await click(name)
  const openStarted = performance.now()
  await click('请外援')
  const pickers = page.getByRole('button', { name: '请选择模型', exact: true })
  if (process.env.QASK_PERF) {
    // Sample both pickers together. Locator.waitFor backs off on slow opens,
    // which rounds the first usable instant up by several hundred milliseconds.
    let first
    while (performance.now() - openStarted < 30000) {
      const count = await pickers.count()
      const elapsed = Math.round(performance.now() - openStarted)
      if (count) first ??= elapsed
      if (count >= 2) {
        console.log('Model pickers (ms)', {first, both:elapsed})
        break
      }
      await delay(20)
    }
  }
  await button('窗口 2 的工作树').waitFor()
  await pickers.nth(1).waitFor()
  const trees = git('worktree', 'list', '--porcelain')
    .split('\n')
    .filter((x) => x.startsWith('worktree '))
    .map((x) => x.slice(9))
  assert.equal(trees.length, 3)
  assert.ok(trees.every((t) => t.startsWith(sandbox + '/')))
  if (process.env.QASK_PERF === 'open') return
  for (const name of ['Alpha', 'Beta']) {
    await page.getByRole('button', { name: '请选择模型', exact: true }).last().waitFor()
    await click('请选择模型')
    const choice = page.getByText(name, { exact: true }).last()
    await choice.click()
    if (name === 'Alpha') await text('Beta').waitFor({ state: 'hidden' })
    await page
      .getByRole('textbox', { name: /发消息或创建任务/ })
      .nth(name === 'Alpha' ? 0 : 1)
      .waitFor()
    await page
      .locator('[data-slot="multipane.conversation.input.model.label"]')
      .filter({ hasText: name })
      .first()
      .waitFor()
  }
  console.log('PASS two Git worktrees and native model pickers')
  await click('设置')
  await checkSettingsLayout(page)
  await click('关闭设置')
  const composer = page.getByRole('textbox', { name: '广播消息', exact: true })
  await composer.focus()
  const ime = await page.context().newCDPSession(page)
  try {
    for (const text of ['语音', '语音输入']) {
      await ime.send('Input.imeSetComposition', {text, selectionStart: text.length, selectionEnd: text.length})
      assert.equal(await composer.inputValue(), text)
    }
    await ime.send('Input.insertText', {text: '语音输入'})
    await ime.send('Input.insertText', {text: '第二段'})
    await composer.blur()
    assert.equal(await composer.inputValue(), '语音输入第二段')
    console.log('PASS Chromium IME composition and consecutive text commits')
  } finally {
    await ime.detach()
  }
  await composer.fill('QASK-PING')
  await click('发送给全部会话')
  for (const model of ['alpha', 'beta']) await text('QASK-OK-' + model).waitFor()
  if (process.env.QASK_CHECK_RETIREMENT) return checkRetirement(page, workbench)
  await click('广播记录')
  await click('工作台列表')
  await click('广播轮次')
  await page.getByRole('button', {name:'查看本轮 · QASK-PING', exact:true}).click()
  await click('返回对话')
  console.log('PASS workbench history, round results and back')
  await page.getByLabel('分析选项', {exact:true}).first().click()
  await click('选择窗口和模型')
  assert.deepEqual(
    requests
      .filter((x) => x.input.includes('QASK-PING'))
      .map((x) => x.model)
      .sort(),
    ['alpha', 'beta']
  )
  await checkDialogLayout(page, 'analysis')
  await checkAnalysisLayout(page)
  await page.locator('.dsh-comparison__dialog-frame').getByRole('button', {name:'取消',exact:true}).click()
  await click('综合分析')
  await page.getByText('QASK-OK-alpha', { exact: true }).nth(1).waitFor()
  assert.ok(requests.some((x) => x.input.includes('QASK-OK-alpha') && x.input.includes('QASK-OK-beta')))
  console.log('PASS broadcast and synthesis')
  const branch = (await button('窗口 1 的工作树').innerText()).trim().split('\n')[0]
  const tree = trees.find((t) => git('-C', t, 'branch', '--show-current') === branch)
  assert.ok(tree && tree !== repo)
  const unselected = join(tree, 'unselected.txt')
  await writeFile(unselected, 'unselected-file-sentinel')
  await click('窗口 1 的工作树')
  await workbench.getByRole('button', { name: '代码评审', exact: true }).click()
  const selector = page.getByRole('combobox', {name:'评审窗口'})
  assert.equal(await selector.inputValue(), 'readonly')
  await selector.selectOption({index:0})
  await text('请勾选要评审的新文件。').waitFor()
  assert.ok(await button('开始评审').isDisabled())
  const beforeRefresh = requests.length
  await appendFile(join(tree, 'README'), 'sample-change\n')
  await click('刷新改动')
  await page.getByText(/预览材料 ·/).waitFor()
  assert.equal(requests.length, beforeRefresh)
  assert.ok(!(await page.locator('.dsh-comparison__dialog-frame pre').textContent()).includes('unselected-file-sentinel'))
  await rm(unselected)
  await checkDialogLayout(page, 'review')
  console.log('PASS empty review refresh without dispatch')
  await appendFile(join(tree, 'README'), 'after-preview\n')
  await click('开始评审')
  await text('文件改动已更新，请核对后再开始评审。').waitFor()
  assert.ok(!requests.some((x) => x.input.includes('+sample-change')))
  await click('开始评审')
  await page.getByText('QASK-OK-beta', { exact: true }).nth(1).waitFor()
  assert.ok(requests.some((x) => x.model === 'beta' && x.input.includes('+after-preview')))
  console.log('PASS reviewed patch')
  await restoreOrigin()
  await button('窗口 2 的工作树').waitFor()
  assert.ok((await button('窗口 1 的工作树').innerText()).includes(branch))
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 3)
  console.log('PASS sidebar restore')
  if (process.env.QASK_ADOPTION) {
    const dialog = page.getByRole('dialog', {name: '采纳窗口'})
    const adopt = button('采纳 · 窗口 1')
    const merge = dialog.getByRole('checkbox', {name: '合入 main', exact:true})
    const clean = dialog.getByRole('checkbox', {name:'删除其他窗口的本地分支和工作树', exact:true})
    await adopt.click()
    await button('提交并合入').waitFor()
    assert.ok(await merge.isChecked())
    assert.ok(!await clean.isChecked())
    await merge.uncheck()
    await click('取消')
    assert.equal(git('show', 'main:README'), 'fixture')
    assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 3)
    await adopt.click()
    await button('提交并合入').waitFor()
    const keep = process.env.QASK_ADOPTION === 'keep'
    if (keep) await merge.uncheck()
    else await clean.check()
    const original = await page.evaluate(() => ({width:innerWidth, height:innerHeight}))
    for (const width of [456, 1280]) {
      await page.setViewportSize({width, height:640})
      const frame = dialog.locator('.dsh-comparison__dialog-frame')
      assert.ok(await frame.evaluate(el => {
        const rect = el.getBoundingClientRect()
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
          el.scrollWidth <= el.clientWidth + 1 && el.querySelector('.dsh-comparison__dialog-body').scrollWidth <= el.clientWidth + 1
      }), 'adoption fits at ' + width)
      if (process.env.QASK_CAPTURE_DIR) await frame.screenshot({path:join(process.env.QASK_CAPTURE_DIR, 'adoption-' + width + '.png')})
    }
    await page.setViewportSize(original)
    // Hold a real cwd outside DSH. Only this fixture's child may be stopped.
    const busy = ['busy','retain','late','release'].includes(process.env.QASK_ADOPTION)
    const holder = busy ? spawn(process.execPath, ['-e','setInterval(()=>{},1000)'], {cwd:tree}) : undefined
    const stop = async () => {
      if (holder && holder.exitCode === null && holder.signalCode === null) {
        const exited = once(holder, 'exit')
        holder.kill()
        await exited
      }
    }
    try {
      await click(keep ? '确认采纳' : '提交并合入')
      await dialog.waitFor({state:'hidden'})
      await page.getByRole('dialog').waitFor({state:'hidden'})
      assert.equal(git('show', 'main:README'), keep ? 'fixture' : 'fixture\nsample-change\nafter-preview')
      if (busy) {
        await text('原工作树待清理').waitFor()
        assert.equal(await page.getByRole('dialog').count(), 0)
        assert.equal(git('-C',tree,'branch','--show-current'), branch)
        await click('查看原工作树待清理')
        await page.getByText(new RegExp('PID ' + holder.pid)).waitFor()
        if (process.env.QASK_ADOPTION === 'retain') {
          await click('保留工作树')
          await button('查看原工作树待清理').waitFor({state:'hidden'})
          await stop()
          await delay(3000)
          assert.equal(git('-C',tree,'branch','--show-current'), branch)
          console.log('PASS explicit keep after occupation')
          return
        }
        const late = process.env.QASK_ADOPTION === 'late'
        if (late) await writeFile(join(tree, 'late.txt'), 'local change')
        if (process.env.QASK_ADOPTION === 'busy') {
          await page.keyboard.press('Escape')
          await page.getByRole('dialog').waitFor({state:'hidden'})
          await click('查看原工作树待清理')
        }
        await stop()
        await click('立即重试')
        await page.getByRole('dialog').waitFor({state:'hidden'})
        if (late) {
          assert.equal(await readFile(join(tree, 'late.txt'), 'utf8'), 'local change')
          await click('查看原工作树待清理')
          await page.getByText(/未提交|未跟踪|本地文件|本地改动/).first().waitFor()
          console.log('PASS late file protected')
          return
        }
      }
      if (!keep) {
        const deadline = Date.now()+30000
        while (git('branch', '--format=%(refname:short)') !== 'main' && Date.now()<deadline) await delay(300)
        await button('查看原工作树待清理').waitFor({state:'hidden'})
      }
      assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, keep ? 3 : 1)
      if (keep) assert.ok(git('-C', tree, 'status', '--porcelain').includes('README'))
      else assert.equal(git('branch', '--format=%(refname:short)'), 'main')
    } finally { await stop() }
    if (process.env.QASK_ADOPTION === 'round') {
      const worktrees = () => [...git('worktree','list','--porcelain').matchAll(/^worktree (.+)$/gm)].map(match => match[1])
      const original = worktrees()
      const head = git('rev-parse','main')
      await click('双格布局')
      await button('确认继续').waitFor()
      await page.getByRole('dialog').getByText(head.slice(0,10), {exact:true}).waitFor()
      await click('取消')
      assert.deepEqual(worktrees(), original)
      await click('双格布局')
      await click('确认继续')
      await page.locator('[data-multipane-native-conversation]').nth(1).waitFor()
      await page.getByRole('textbox', {name:'广播消息'}).waitFor()
      await button('确认继续').waitFor({state:'hidden'})
      await page.getByText('QASK-OK-alpha', {exact:true}).first().waitFor()
      assert.equal(worktrees().length, 3)
      for (const cwd of worktrees()) assert.equal(git('-C',cwd,'rev-parse','HEAD'), head)
      assert.doesNotMatch(await page.locator('body').innerText(), /下一轮起点|在此分支上继续多窗口对话/)
      console.log('PASS cancel, confirm, two panes at adopted HEAD, retained transcript')
    }
    if (process.env.QASK_ADOPTION === 'reopen') {
      const pane = page.locator('[data-multipane-native-conversation]').filter({hasText:'QASK-OK-alpha'}).first()
      await pane.waitFor()
      const id = await pane.getAttribute('data-multipane-native-conversation')
      assert.ok(id?.endsWith('-2'), 'continued session id')
      const hit = () => page.locator('[data-multipane-native-conversation="' + id + '"]')
      const verify = async () => {
        await page.getByRole('treeitem', { name: '打开工作台 QASK-PING', exact:true }).first().click()
        await hit().getByText('QASK-OK-alpha', {exact:true}).first().waitFor({timeout:10000}).catch(async error => {
          console.error('reopen state', (await page.locator('body').innerText()).slice(-700),await page.locator('.dsh-qask-session-recovery code').allTextContents(), await page.locator('[data-multipane-native-conversation]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-multipane-native-conversation'))))
          throw error
        })
        await hit().getByRole('textbox', {name:/发消息或创建任务/}).waitFor()
        assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm).length, 1)
        assert.equal(git('show','main:README'), 'fixture\nsample-change\nafter-preview')
      }
      const count = requests.length
      await page.reload()
      await verify()
      for (let cold = 0; cold < 3; cold++) {
        await shutdown()
        await rm(join(userData,'DevToolsActivePort'), {force:true})
        page = await launch()
        await verify()
        console.log('PASS cold reopen', cold + 1)
      }
      assert.equal(requests.length, count)
      console.log('PASS continued transcript, same ID and composer after reload and full restart')
    }
    console.log('PASS adoption', process.env.QASK_ADOPTION)
    return
  }
  await click('窗口 1 的工作树')
  await click('查看变更')
  await page.getByRole('button', {name: '代码评审', exact:true}).last().click()
  await page.getByText(/预览完整评审材料/).waitFor()
  await selectReviewModels()
  await checkDialogLayout(page, 'local-review')
  const count = requests.length
  await appendFile(join(tree, 'README'), 'forge-recheck\n')
  await click('开始评审')
  await text('文件改动已更新，请核对后再开始评审。').waitFor()
  assert.equal(requests.length, count)
  console.log('PASS Forge stale preview')
  await page.keyboard.press('Escape')
  await restoreOrigin()
  await click('窗口 1 的工作树')
  await workbench.getByRole('button', { name: '代码评审', exact: true }).click()
  assert.equal(await selector.inputValue(), 'readonly')
  await selectReviewModels()
  const before = requests.length
  await click('开始评审')
  await text('窗口只读 · 共用项目目录').waitFor()
  for (const model of ['alpha', 'beta']) await text('QASK-OK-' + model).waitFor()
  assert.deepEqual(
    requests
      .slice(before)
      .filter((x) => x.input.includes('+forge-recheck'))
      .map((x) => x.model)
      .sort(),
    ['alpha', 'beta']
  )
  console.log('PASS enforced read-only review')
  await click('更多操作')
  await page.getByText('历史记录', {exact:true}).last().click()
  await click('工作台记录')
  await click('带回评审意见')
  const review = page.getByRole('dialog', {name:'带回评审意见'})
  await checkDialogLayout(page, 'return-review')
  await review.getByRole('button', {name:'返回原工作台'}).click()
  await button('填入原窗口草稿').waitFor()
  const deliveries = requests.length
  await click('填入广播草稿')
  assert.match(await page.getByRole('textbox', {name:'广播消息'}).inputValue(), /QASK-OK-/)
  assert.equal(requests.length, deliveries)
  console.log('PASS review returned to original workbench draft')
  await restoreOrigin()
  await click('窗口 1 的工作树')
  await click('选择文件并提交')
  await click('全选文件')
  await page.getByRole('textbox', { name: '提交信息' }).fill('smoke fixture change')
  await checkDialogLayout(page, 'commit')
  await click('提交所选文件')
  await page.getByRole('dialog', { name: '选择文件并提交' }).waitFor({ state: 'hidden' })
  assert.equal(git('-C', tree, 'log', '-1', '--format=%s'), 'smoke fixture change')
  await click('合入代码')
  await page.getByRole('dialog', { name: '合入代码', exact: true }).waitFor()
  await page.getByRole('checkbox', { name: '合入 窗口 1' }).check()
  await checkDialogLayout(page, 'merge')
  await click('确认合入')
  await text('已合入目标分支').waitFor()
  await checkDialogLayout(page, 'merged')
  assert.equal(git('show', 'main:README'), 'fixture\nsample-change\nafter-preview\nforge-recheck')
  assert.equal(git('status', '--porcelain'), '')
  console.log('PASS Git commit and mainline integration')
}
let failed = false
try {
  await prepare()
  const mode = process.env.QASK_EVALUATE_INTENT
  const evaluator = mode && await import('./test-intent.mjs')
  if (evaluator) await evaluator.prepareIntent(home, profile, mode)
  page = await launch()
  if (evaluator) await evaluator.evaluateIntent(page, home, mode)
  else await smoke()
  if (process.argv.includes('--release')) {
    const {recordValidation} = await import('./desktop-validation.mjs')
    await recordValidation(root, testedTarget)
  }
} catch (error) {
  failed = true
  if (page && !page.isClosed()) console.error((await page.getByRole('alert').allTextContents()).join(' '))
  throw error
} finally {
  await shutdown()
  mock.closeAllConnections()
  mock.close()
  // A timed-out worker may flush its session cache after Desktop exits.
  const clean = () => rm(sandbox, { recursive: true, force: true, maxRetries: 3 })
  await clean()
  if (failed || app?.signalCode === 'SIGKILL') {
    await delay(3500)
    await clean()
  }
}

async function shutdown() {
  await browser?.close().catch(() => {})
  if (app?.pid && app.exitCode === null && !app.signalCode) {
    const exited = once(app, 'exit')
    app.kill('SIGTERM')
    const timer = setTimeout(() => app.kill('SIGKILL'), 8000)
    try { await exited } finally { clearTimeout(timer) }
  }
}
