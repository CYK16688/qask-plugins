// Optional integration test. A local Chromium test binary renders seven in-memory webpages.
// Every page request is intercepted. The browser has no account profile or usable network proxy.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWebChatDispatchScript, webChatPresets } from '../lib/web-chat-adapters.js'

const binary = process.argv[2]
if (!binary) throw new Error('Pass the path to the local Chromium test executable')
const profile = await mkdtemp(join(tmpdir(), 'qask-web-fixtures-'))
const client = spawn(binary, ['--headless', '--remote-debugging-pipe', '--disable-background-networking',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-gpu', '--disable-sync',
  '--disable-quic', '--disable-extensions', '--no-first-run', '--proxy-server=http://127.0.0.1:1',
  '--host-resolver-rules=MAP * ~NOTFOUND', '--user-data-dir=' + profile, 'about:blank'],
{ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
const exit = once(client, 'close').catch(() => {})
const reader = client.stdio[4]
const writer = client.stdio[3]
const pending = new Map()
const loads = new Map()
const pages = new Map()
const unexpected = []
function disconnected(error) {
  const packet = {error: {message: 'Local Chromium stopped: ' + error}}
  for (const notify of pending.values()) notify(packet)
  pending.clear()
}
client.once('error', disconnected)
client.once('close', (code, signal) => disconnected(signal || code))
writer.on('error', disconnected)
let id = 0
let buffered = ''
function request(method, params = {}, sessionId) {
  const key = ++id
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(key)
      reject(new Error('Browser test timed out: ' + method))
    }, 15_000)
    pending.set(key, packet => {
      clearTimeout(timer)
      if (packet.error) reject(new Error(packet.error.message))
      else resolve(packet.result)
    })
    writer.write(JSON.stringify({ id: key, method, params, sessionId }) + '\0')
  })
}
const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; connect-src 'none'"
async function receive(packet) {
  if (packet.id) {
    pending.get(packet.id)?.(packet)
    pending.delete(packet.id)
    return
  }
  const session = packet.sessionId
  if (packet.method === 'Page.loadEventFired') loads.get(session)?.()
  if (packet.method !== 'Fetch.requestPaused') return
  const { requestId, request: resource, resourceType } = packet.params
  const page = pages.get(session)
  if (page?.url === resource.url && resource.method === 'GET' && resourceType === 'Document') {
    await request('Fetch.fulfillRequest', { requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' },
        { name: 'Content-Security-Policy', value: csp }],
      body: Buffer.from(page.html).toString('base64') }, session)
  } else {
    unexpected.push([resource.method, resourceType, resource.url])
    await request('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, session)
  }
}
reader.setEncoding('utf8').on('data', chunk => {
  buffered += chunk
  let boundary
  while ((boundary = buffered.indexOf('\0')) >= 0) {
    const raw = buffered.slice(0, boundary)
    buffered = buffered.slice(boundary + 1)
    void receive(JSON.parse(raw)).catch(error => { unexpected.push(error.message) })
  }
})
const forms = {
  ChatGPT: '<form><textarea data-id="prompt-textarea"></textarea><button data-testid="send-button">Send</button></form>',
  Gemini: '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea><div data-test-id="send-button-container"><button class="send-button submit">Send</button></div></input-area-v2>',
  '豆包': '<textarea data-testid="chat_input_input"></textarea><button data-testid="chat_input_send_button">Send</button>',
  Claude: '<div data-testid="composer"><div class="tiptap ProseMirror" contenteditable="true"></div><button aria-label="Enviar mensaje">Send</button></div>',
  Copilot: '<form><textarea id="userInput"></textarea><button aria-label="Submit">Send</button></form>',
  DeepSeek: '<div class="_77cefa5"><textarea name="search"></textarea><button data-testid="send-button">Send</button></div>',
  Kimi: '<div data-testid="chat-editor"><div class="chat-input-editor" contenteditable="true"></div><button data-testid="chat-send">Send</button></div>',
}
const fixture = (form, editorSelector = 'textarea,[contenteditable]') => `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><style>[contenteditable]{display:block;min-height:32px}</style>
  ${form}<output></output><script>
  const editor = document.querySelector(${JSON.stringify(editorSelector)})
  const output = document.querySelector('output')
  window.clicks = 0
  document.addEventListener('click', event => {
    if (!event.target.closest('button')) return
    event.preventDefault(); window.clicks++
    const value = editor.value ?? editor.innerText
    queueMicrotask(() => {
      output.textContent = '本地回执 ' + value
      if ('value' in editor) editor.value = ''
      else editor.textContent = ''
    })
  })
  </script>`

async function page(url, html) {
  const { targetId } = await request('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true })
  await request('Page.enable', {}, sessionId)
  await request('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId)
  pages.set(sessionId, { url, html })
  let timer
  const loaded = new Promise((resolve, reject) => {
    loads.set(sessionId, resolve)
    timer = setTimeout(() => reject(new Error('Fixture page did not load')), 12_000)
  })
  try {
    await Promise.all([loaded, request('Page.navigate', { url }, sessionId)])
  } finally { clearTimeout(timer); loads.delete(sessionId) }
  return async expression => {
    const { result, exceptionDetails } = await request('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    }, sessionId)
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description)
    return result.value
  }
}
try {
  for (const { name, url } of webChatPresets) {
    assert.ok(forms[name], name)
    const run = await page(url, fixture(forms[name]))
    const localPrompt = 'fixture-' + name
    assert.equal((await run(buildWebChatDispatchScript(url, localPrompt, url))).status, 'sent', name)
    assert.deepEqual(await run('[window.clicks,document.querySelector("output").textContent]'),
      [1, '本地回执 ' + localPrompt], name)
    console.log(name + ' · 本地回执 1 次')
  }
  const configured = webChatPresets[0].url
  const rejected = await page(configured, fixture(forms.ChatGPT) +
    '<script>document.addEventListener("click",()=>setTimeout(()=>{' +
    'document.body.insertAdjacentHTML("beforeend","<div>Chat stopped unexpectedly<button>Retry</button></div>")},250))</script>')
  assert.equal((await rejected(buildWebChatDispatchScript(configured, 'fail once', configured))).status,'page-error')
  assert.equal(await rejected('window.clicks'),1)
  const delayed = await page(configured, fixture(forms.ChatGPT) +
    '<script>document.addEventListener("click",()=>{setTimeout(()=>{editor.value="late retry"},200);' +
    'setTimeout(()=>document.body.insertAdjacentHTML("beforeend",\'<button aria-label="Retry">↻</button>\'),5100)})</script>')
  assert.equal((await delayed(buildWebChatDispatchScript(configured,'late retry',configured))).status,'page-error')
  assert.deepEqual(await delayed('[window.clicks,editor.value]'),[1,'late retry'])
  const gemini = webChatPresets.find(site=>site.name==='Gemini').url
  const region = await page(gemini, fixture(forms.Gemini) +
    '<script>document.addEventListener("click",()=>{history.replaceState({}, "", location.href);' +
    'setTimeout(()=>document.body.insertAdjacentHTML("beforeend","<model-response>1060<button>重试</button></model-response>"),250)})</script>')
  assert.equal((await region(buildWebChatDispatchScript(gemini,'region',gemini))).status,'page-error')
  assert.equal(await region('window.clicks'),1)
  const toast = await page(gemini, fixture(forms.Gemini) +
    '<script>document.addEventListener("click",()=>setTimeout(()=>{editor.innerText="region toast";' +
    'document.body.insertAdjacentHTML("beforeend","<mat-snack-bar-container>Gemini 尚未在你所在的地区推出。（1060）</mat-snack-bar-container>")},250))</script>')
  assert.equal((await toast(buildWebChatDispatchScript(gemini,'region toast',gemini))).status,'page-error')
  assert.deepEqual(await toast('[window.clicks,editor.innerText]'),[1,'region toast'])
  const bounced = await page(gemini, fixture(forms.Gemini) + '<div role="status">Gemini 尚未在你所在的地区推出。（1060）</div>' +
    '<script>document.addEventListener("click",()=>setTimeout(()=>{editor.innerText="returned draft"},400))</script>')
  assert.equal((await bounced(buildWebChatDispatchScript(gemini,'returned draft',gemini))).status,'uncertain')
  assert.equal(await bounced('window.clicks'),1)
  const kimi = webChatPresets.find(site=>site.name==='Kimi').url
  const signin = await page(kimi,fixture(forms.Kimi) +
    '<script>document.addEventListener("click",()=>{document.body.insertAdjacentHTML("beforeend","<input type=tel>")})</script>')
  assert.equal((await signin(buildWebChatDispatchScript(kimi,'requires login',kimi))).status,'login-required')
  assert.equal(await signin('window.clicks'),1)
  const lexical = await page(kimi,fixture(forms.Kimi.replace('contenteditable','data-lexical-editor="true" contenteditable')) +
    '<script>editor.addEventListener("input",()=>{const text=editor.innerText;editor.textContent="";' +
    'setTimeout(()=>{editor.innerText=text},120)},{once:true})</script>')
  assert.equal((await lexical(buildWebChatDispatchScript(kimi,'later render',kimi))).status,'sent')
  assert.deepEqual(await lexical('[window.clicks,output.textContent]'),[1,'本地回执 later render'])
  const echo = await page(configured, fixture(forms.ChatGPT) +
    '<script>document.addEventListener("click",()=>{const row=document.createElement("div");' +
    'row.dataset.messageAuthorRole="user";row.textContent=editor.value;document.body.append(row)})</script>')
  assert.equal((await echo(buildWebChatDispatchScript(configured,'visible message',configured))).status,'displayed')
  assert.equal(await echo('window.clicks'),1)
  const formWithFile = forms.ChatGPT.replace('<form>', '<form id="chat">') +
    '<input type="file" hidden form="chat">'
  const existing = await page(configured,fixture(formWithFile))
  await existing(`(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['local only'],'old.txt'))
    document.querySelector('input').files = transfer.files
  })()`)
  assert.equal((await existing(buildWebChatDispatchScript(configured,'text only',configured))).status,'blocked')
  assert.deepEqual(await existing('[window.clicks,editor.value,document.querySelector("input").files[0].name]'),[0,'','old.txt'])
  const ongoing = await page(configured,fixture(forms.ChatGPT.replace('<form>','<form><progress></progress>')))
  assert.equal((await ongoing(buildWebChatDispatchScript(configured,'do not send',configured))).status,'blocked')
  const lateUpload = await page(configured,fixture(forms.ChatGPT))
  await lateUpload(`editor.addEventListener('input',()=>editor.form.insertAdjacentHTML('beforeend','<span data-attachment-id="a">file</span>'))`)
  assert.equal((await lateUpload(buildWebChatDispatchScript(configured,'preserve this draft',configured))).status,'filled')
  assert.deepEqual(await lateUpload('[window.clicks,editor.value]'),[0,'preserve this draft'])
  console.log('网页已有附件、上传中或填写后出现附件均未触发发送')
  const compactChatGPT = await page(configured, fixture(
    '<form><textarea id="mobile-composer-prompt" name="prompt"></textarea><button data-testid="send-button">Send</button></form>'))
  assert.deepEqual(await compactChatGPT(buildWebChatDispatchScript(configured, '', configured)),
    {status: 'unavailable', message: '请输入消息'})
  assert.deepEqual(await compactChatGPT('[window.clicks, document.querySelector("#mobile-composer-prompt").value]'), [0, ''])

  const animatedComposer = await page(configured, fixture(
    '<form><textarea id="mobile-composer-prompt" name="prompt"></textarea>' +
    '<div aria-hidden="true"><button type="submit" aria-label="发送消息">Send</button></div></form>') +
    '<script>editor.addEventListener("input", () => setTimeout(() => {' +
    'document.querySelector("form [aria-hidden]").removeAttribute("aria-hidden")' +
    '}, 1300), {once:true})</script>')
  assert.equal((await animatedComposer(buildWebChatDispatchScript(configured, 'animated composer', configured))).status, 'sent')
  assert.deepEqual(await animatedComposer('[window.clicks,document.querySelector("output").textContent]'),
    [1, '本地回执 animated composer'])

  const login = new URL('/auth/login', configured).href
  const auth = await page(login, fixture(forms.ChatGPT))
  assert.equal((await auth(buildWebChatDispatchScript(configured, 'fixture', login))).status, 'blocked')
  assert.deepEqual(await auth('[window.clicks, document.querySelector("textarea").value]'), [0, ''])
  const draft = 'https://fixture.invalid/'
  const custom = await page(draft, fixture('<textarea aria-label="message"></textarea><button>Send</button>'))
  assert.equal((await custom(buildWebChatDispatchScript(draft, 'draft', draft))).status, 'filled')
  assert.deepEqual(await custom('[window.clicks, document.querySelector("textarea").value]'), [0, 'draft'])
  for (const markup of ['<textarea name="bio" placeholder="输入个人简介"></textarea>',
    '<dialog open><textarea placeholder="message"></textarea></dialog>',
    '<form aria-label="反馈"><textarea aria-label="message"></textarea></form>']) {
    const profile = draft + 'profile'
    const nonChat = await page(profile, fixture(markup))
    assert.equal((await nonChat(buildWebChatDispatchScript(draft, 'private', profile))).status, 'unavailable')
    assert.deepEqual(await nonChat('[window.clicks, document.querySelector("textarea").value]'), [0, ''])
  }
  const feedback = await page(configured, fixture('<form aria-label="反馈"><div role="textbox" aria-label="问题描述" contenteditable="true"></div><button aria-label="发送">提交反馈</button></form>'))
  assert.equal((await feedback(buildWebChatDispatchScript(configured, 'private', configured))).status, 'unavailable')
  assert.deepEqual(await feedback('[window.clicks, document.querySelector("[contenteditable]").innerText]'), [0, ''])
  const fillOnly = await page(configured, fixture(forms.ChatGPT))
  assert.equal((await fillOnly(buildWebChatDispatchScript(configured, 'draft', configured, undefined, true))).status, 'filled')
  assert.equal(await fillOnly('window.clicks'), 0)
  const upload = await page(configured, fixture(forms.ChatGPT.replace('</form>', '<input type="file" accept=".txt" multiple></form>')))
  const file = [{name: 'review.txt', type: 'text/plain', data: Buffer.from('attachment').toString('base64')}]
  assert.equal((await upload(buildWebChatDispatchScript(configured, 'check', configured, undefined, false, file))).status, 'filled')
  assert.deepEqual(await upload('(async()=>[window.clicks,await document.querySelector("input").files[0].text()])()'), [0,'attachment'])
  const unsupported = await page(configured, fixture(forms.ChatGPT))
  assert.equal((await unsupported(buildWebChatDispatchScript(configured, 'check', configured, undefined, false, file))).status,'unavailable')
  assert.deepEqual(await unsupported('[window.clicks,document.querySelector("textarea").value]'),[0,''])
  const split = await page(draft, fixture('<textarea aria-label="Message support"></textarea><textarea placeholder="Message the team"></textarea><button>Send</button>'))
  assert.equal((await split(buildWebChatDispatchScript(draft, 'which chat?', draft))).status, 'unavailable')
  assert.deepEqual(await split('[window.clicks, ...Array.from(document.querySelectorAll("textarea"), editor => editor.value)]'), [0, '', ''])
  const doubao = webChatPresets.find(site => site.name === '豆包').url
  const modal = await page(doubao, fixture('<main aria-hidden="true">' + forms['豆包'] + '</main><div role="dialog">Download</div>'))
  assert.match((await modal(buildWebChatDispatchScript(doubao,'modal',doubao))).message,/弹窗/)
  assert.deepEqual(await modal('[window.clicks, editor.value]'),[0,''])
  const richDoubao = await page(doubao, fixture('<div data-testid="chat_input"><div data-testid="chat_input_input">' +
    '<div class="tiptap ProseMirror" contenteditable="true"><p data-placeholder="发消息..."><br></p></div></div>' +
    '<button data-testid="chat_input_send_button">Send</button></div>'))
  assert.equal((await richDoubao(buildWebChatDispatchScript(doubao, 'rich chat', doubao))).status,'sent')
  assert.deepEqual(await richDoubao('[window.clicks,output.textContent]'),[1,'本地回执 rich chat'])
  const competing = await page(doubao, fixture('<button data-testid="chat_input_send_button">Other conversation</button>' + forms['豆包']))
  assert.equal((await competing(buildWebChatDispatchScript(doubao, 'manual send', doubao))).status, 'filled')
  assert.deepEqual(await competing('[window.clicks, document.querySelector("textarea").value]'), [0, 'manual send'])

  const mixedEditors = await page(doubao, fixture(
    '<textarea id="feedback"></textarea><div id="composer" contenteditable="true" role="textbox"></div>' +
    '<button aria-label="发送">Send feedback</button>', '#composer'))
  assert.equal((await mixedEditors(buildWebChatDispatchScript(doubao, 'chat draft', doubao))).status, 'filled')
  assert.deepEqual(await mixedEditors('[window.clicks, document.querySelector("#feedback").value, document.querySelector("#composer").innerText]'),
    [0, '', 'chat draft'])

  const ambiguousEditors = await page(doubao, fixture(
    '<textarea></textarea><div contenteditable="true"></div><button data-testid="chat_input_send_button">Send</button>'))
  assert.equal((await ambiguousEditors(buildWebChatDispatchScript(doubao, 'which editor?', doubao))).status, 'unavailable')
  assert.deepEqual(await ambiguousEditors('[window.clicks, document.querySelector("textarea").value, document.querySelector("[contenteditable]").innerText]'),
    [0, '', ''])

  const feedbackOnly = await page(doubao, fixture('<form><textarea></textarea><button aria-label="发送">Send feedback</button></form>'))
  assert.equal((await feedbackOnly(buildWebChatDispatchScript(doubao, 'wrong form', doubao))).status, 'unavailable')
  assert.deepEqual(await feedbackOnly('[window.clicks, document.querySelector("textarea").value]'), [0, ''])

  const deepSeek = webChatPresets.find(site => site.name === 'DeepSeek').url
  const outsideEditor = await page(deepSeek, fixture(
    '<textarea></textarea><div class="_77cefa5"><button data-testid="send-button">Send chat</button></div>'))
  assert.equal((await outsideEditor(buildWebChatDispatchScript(deepSeek, 'wrong editor', deepSeek))).status, 'unavailable')
  assert.deepEqual(await outsideEditor('[window.clicks, document.querySelector("textarea").value]'), [0, ''])

  const composerForm = '<form id="chat"><textarea data-testid="chat_input_input"></textarea></form>'
  for (const attributes of ['aria-label="发送"', 'data-testid="chat_input_send_button"']) {
    const outside = await page(doubao, fixture(composerForm + `<button ${attributes}>Other action</button>`))
    assert.equal((await outside(buildWebChatDispatchScript(doubao, 'manual send', doubao))).status, 'filled')
    assert.deepEqual(await outside('[window.clicks, document.querySelector("textarea").value]'), [0, 'manual send'])
  }

  const formAssociated = await page(doubao, fixture(composerForm + '<button form="chat" aria-label="发送">Send chat</button>'))
  assert.equal((await formAssociated(buildWebChatDispatchScript(doubao, 'associated action', doubao))).status, 'sent')
  assert.equal(await formAssociated('window.clicks'), 1)

  const differentForm = await page(doubao, fixture('<form id="feedback"></form>' +
    '<form id="chat"><textarea data-testid="chat_input_input"></textarea>' +
    '<button form="feedback" data-testid="chat_input_send_button">Send feedback</button></form>'))
  assert.equal((await differentForm(buildWebChatDispatchScript(doubao, 'manual send', doubao))).status, 'filled')
  assert.equal(await differentForm('window.clicks'), 0)
  assert.deepEqual(unexpected, [])
  console.log('登录页未填入；自定义站仅填入；编辑框及表单归属检查通过；额外网页请求为零。')
} finally {
  client.kill('SIGKILL')
  await exit
  await rm(profile, { recursive: true, force: true })
}
