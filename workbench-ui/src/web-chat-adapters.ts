import { browserLink } from './adapters.js'

export interface WebChatDispatchResult {
  status: 'displayed' | 'sent' | 'filled' | 'blocked' | 'unavailable' | 'uncertain' | 'fill-uncertain' | 'page-error' | 'login-required'
  message?: string
}

interface Provider {
  name: string
  url: string
  aliases?: readonly string[]
  chatPath: RegExp
  aliasChatPaths?: Readonly<Record<string, RegExp>>
  editors: readonly string[]
  sendControls: readonly string[]
  unscopedSendControls?: readonly string[]
  composerScope?: string
}

const sendLabels = [
  ':is(button, [role="button"]):is([aria-label="Send message" i], [aria-label="Send prompt" i], [aria-label="Send" i])',
  ':is(button, [role="button"]):is([aria-label="发送"], [aria-label="发送消息"], [aria-label="发送提示词"])',
]
const chatTextboxes = [
  '[contenteditable="true"][role="textbox"]',
  '[contenteditable="true"][aria-label*="message" i], [contenteditable="true"][aria-label*="消息"]',
]
const genericEditors = 'textarea, [contenteditable="true"]'

const geminiSend = '.send-button.submit:not(.stop, .waiting, .processing-files, .transcription-waiting)'
const geminiSendContainer = '[data-test-id="send-button-container"]:not(.disabled)'
const doubaoSend = ['button[data-testid="chat_input_send_button"], button#flow-end-msg-send', 'button[data-testid="chat-send"]']
// These actions also render stop/loading states.
const deepSeekSend = '._52c986b[role="button"]:has(svg path[d^="M8.3125 0.980206"]):not(.ds-button--disabled, .ds-button--loading)'
const kimiSend = '.send-button-container:not(.disabled, .stop, .loading):has(svg.send-icon:is([name="Send"], [name="Send_b"]))'

// A provider can send only through an identifiable chat control on a recognized chat route.
const providers: readonly Provider[] = [
  {
    name: 'ChatGPT', url: 'https://chatgpt.com/', aliases: ['https://chat.openai.com'],
    chatPath: /^\/(?:$|(?:c|g)(?:\/|$))/,
    editors: ['textarea[data-id="prompt-textarea"]', '#prompt-textarea[contenteditable="true"]',
      '[contenteditable="true"][data-testid="prompt-textarea"]',
      'textarea#mobile-composer-prompt[name="prompt"]', ...chatTextboxes],
    composerScope: 'form',
    sendControls: ['button[data-testid="send-button"]', ...sendLabels],
  },
  {
    name: 'Gemini', url: 'https://gemini.google.com/app',
    chatPath: /^\/(?:u\/\d+\/)?app(?:\/|$)/,
    editors: ['input-area-v2 rich-textarea .ql-editor[contenteditable="true"]', 'rich-textarea [contenteditable="true"]'],
    composerScope: 'input-area-v2',
    sendControls: [
      `${geminiSendContainer} button${geminiSend}`,
      `${geminiSendContainer} gem-icon-button${geminiSend} button[focusable]`,
      'button[data-testid="send-button"]:not(.send-button)', ...sendLabels,
    ],
  },
  {
    name: '豆包', url: 'https://www.doubao.com/chat/',
    chatPath: /^\/chat(?:\/|$)/,
    editors: ['textarea[data-testid="chat_input_input"]',
      '[data-testid="chat_input_input"] .tiptap.ProseMirror[contenteditable="true"]', ...chatTextboxes, genericEditors],
    composerScope: '[data-testid="chat_input"]',
    sendControls: [...doubaoSend, 'button[data-testid="send-button"]', ...sendLabels],
    unscopedSendControls: doubaoSend,
  },
  {
    name: 'Claude', url: 'https://claude.ai/new',
    chatPath: /^\/(?:new|chat|project)(?:\/|$)/,
    editors: ['[data-testid="prompt-textarea"] [contenteditable="true"]',
      '[contenteditable="true"][data-testid="prompt-textarea"], [data-testid="composer"] [contenteditable="true"]',
      '.tiptap.ProseMirror[contenteditable="true"]', '[contenteditable="true"][data-placeholder]', ...chatTextboxes],
    composerScope: '[data-testid="composer"], form',
    sendControls: ['button[data-testid="send-button"]', 'button[aria-label="Enviar mensaje" i]', ...sendLabels],
  },
  {
    name: 'Copilot', url: 'https://copilot.microsoft.com/', aliases: ['https://copilot.com'],
    chatPath: /^\/(?:$|chats?(?:\/|$))/,
    aliasChatPaths: { 'https://copilot.com': /^\/chat(?:\/[^/]+)?\/?$/ },
    editors: ['textarea#userInput, textarea#searchbox',
      'textarea[aria-label*="Copilot" i], textarea[placeholder*="Copilot" i]',
      'textarea[aria-label*="消息"], textarea[placeholder*="消息"]',
      '[contenteditable="true"][aria-label*="Copilot" i]', ...chatTextboxes],
    composerScope: 'form',
    sendControls: ['button[data-testid="send-button"], button[name="send"]', ...sendLabels,
      'button[aria-label="Submit" i], button[title="Submit" i]'],
  },
  {
    name: 'DeepSeek', url: 'https://chat.deepseek.com/',
    chatPath: /^\/(?:$|(?:a\/)?chat(?:\/|$))/,
    editors: ['textarea[name="search"]', 'textarea#chat-input', ...chatTextboxes, '[contenteditable="true"][data-placeholder]', genericEditors],
    composerScope: '._77cefa5',
    sendControls: [deepSeekSend, 'button[data-testid="send-button"], button[class*="SendButton"]', ...sendLabels],
    unscopedSendControls: [deepSeekSend],
  },
  {
    name: 'Kimi', url: 'https://www.kimi.com/', aliases: ['https://kimi.com', 'https://kimi.moonshot.cn'],
    chatPath: /^\/(?:$|(?:en|zh)\/?$|chat(?:\/(?!history(?:\/|$))[^/]+)?\/?$)/,
    editors: ['.chat-input-editor[contenteditable="true"]', ...chatTextboxes, '[contenteditable="true"][aria-label]', genericEditors],
    composerScope: '[data-testid="chat-editor"]',
    sendControls: [kimiSend, 'button[data-testid="chat-send"], button[data-icon="send"]', ...sendLabels],
    unscopedSendControls: [kimiSend, 'button[data-testid="chat-send"]'],
  },
]

export const webChatPresets: readonly { name: string; url: string }[] = providers.map(({ name, url }) => ({ name, url }))

const customEditors = [
  'textarea[aria-label*="message" i], textarea[aria-label*="消息"], textarea[placeholder*="message" i], textarea[placeholder*="消息"]',
  ...chatTextboxes,
  'input[type="text"][aria-label*="message" i], input[type="text"][placeholder*="message" i]',
  'input[type="text"][aria-label*="消息"], input[type="text"][placeholder*="消息"]',
]
const loginPath = /(?:^|\/)(?:auth|authenticate|login|log-in|log_in|logon|oauth2?|register|sign-in|sign_in|signin|sign-up|sign_up|signup|sso)(?:[./]|$)/i

function readUrl(value: string): URL | undefined {
  const url = browserLink(value)
  return url ? new URL(url) : undefined
}

function permitsChatRoute(current: URL, routes: readonly { origin: string; path?: RegExp }[]): boolean {
  return !loginPath.test(current.pathname) && !loginPath.test(current.hash.slice(1).split('?')[0]) &&
    routes.some(({ origin, path }) => current.origin === origin && (!path || path.test(current.pathname)))
}

function destination(url: string) {
  const target = readUrl(url)
  const provider = target && providers.find(site =>
    target.origin === new URL(site.url).origin || site.aliases?.includes(target.origin))
  const origins = provider ? [new URL(provider.url).origin, ...provider.aliases ?? []] : target ? [target.origin] : []
  const routes = origins.map(origin => ({ origin, path: provider?.aliasChatPaths?.[origin] ?? provider?.chatPath }))
  // Navigating to a recognized chat can make filling possible, but cannot grant send permission.
  const autoSend = Boolean(provider?.sendControls.length && target && permitsChatRoute(target, routes))
  return { provider, origins, routes, autoSend }
}

export function getWebChatAdapter(url: string): { origins: readonly string[]; autoSend: boolean } {
  const { origins, autoSend } = destination(url)
  return { origins, autoSend }
}

export function canDispatchWebChat(configuredUrl: string, currentUrl: string): boolean {
  const current = readUrl(currentUrl)
  return Boolean(current && permitsChatRoute(current, destination(configuredUrl).routes))
}

/** Run in the attached top-level guest. Return `sent` only after trying its send control. */
export interface WebAttachment {name: string; type: string; data: string}

export function buildWebChatDispatchScript(url: string, text: string, activeUrl: string, expiresAt = Date.now() + 8_000,
  draftOnly = false, files: readonly WebAttachment[] = []): string {
  const { provider, routes, autoSend } = destination(url)
  const chatRoute = routes.map(({ origin, path }) =>
    '(location.origin === ' + JSON.stringify(origin) + (path ? ' && ' + path + '.test(location.pathname)' : '') + ')',
  ).join(' || ') || 'false'
  return String.raw`(async () => {
    const permitted = () => window.top === window && (${chatRoute}) &&
      !${loginPath}.test(location.pathname) && !${loginPath}.test(location.hash.slice(1).split('?')[0]);
    const expectedUrl = ${JSON.stringify(activeUrl)};
    const expiresAt = ${JSON.stringify(expiresAt)};
    const expired = () => Date.now() >= expiresAt;
    const navigation = window.navigation;
    const entry = navigation?.currentEntry?.key;
    let navigated = false;
    const stillCurrent = () => !navigated && location.href === expectedUrl && navigation?.currentEntry?.key === entry && !expired();
    const blocked = () => ({ status: 'blocked', message: '网页不在可填写的聊天页面' });
    const stopped = () => expired() ? { status: 'unavailable', message: '发送前已超时，请重试。' }
      : { status: 'blocked', message: '网页已切换，请核对当前会话后重试。' };
    const uncertain = () => ({ status: 'fill-uncertain', message: '请在网页内核对消息和草稿。' });
    if (!permitted()) return blocked();
    if (!stillCurrent()) return stopped();

    const text = ${JSON.stringify(text)};
    const visible = node => node.isConnected && node.getClientRects().length > 0 &&
      getComputedStyle(node).visibility === 'visible' && !node.closest('[hidden], [inert], [aria-hidden="true"]');
    const findUnique = (selectors, accepts) => {
      for (const selector of selectors) {
        const matches = Array.from(document.querySelectorAll(selector)).filter(node => accepts(node, selector));
        if (matches.length) return matches.length === 1 ? matches[0] : undefined;
      }
    };
    const formOwner = node => 'form' in node ? node.form : node.closest('form');
    const description = node => ['id', 'name', 'aria-label', 'placeholder', 'data-placeholder', 'data-testid', 'action']
      .map(key => node?.getAttribute?.(key) || '').join(' ');
    const nonChat = /feedback|comment|profile|biograph|support|report|password|search-box|反馈|意见|简介|评论|举报|投诉|问题描述|密码|验证码/i;
    const chatLabel = /chat|message|prompt|composer|ask\b|消息|聊天|提问|对话|问一问/i;
    const identified = node => chatLabel.test(description(node) + ' ' + description(formOwner(node)));
    const writable = node => !node.closest('dialog, [role="dialog"], [inert], [role="search"]') &&
      !nonChat.test(description(node) + ' ' + description(formOwner(node))) && visible(node) && !node.matches(':disabled, [readonly], [aria-disabled="true"]') &&
      !formOwner(node)?.querySelector('input[type="password"], input[autocomplete="one-time-code"]') &&
      (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement || node.isContentEditable);
    const editors = ${JSON.stringify(provider?.editors ?? customEditors)};
    const genericEditorSelector = ${JSON.stringify(genericEditors)};
    const scopeSelector = ${JSON.stringify(provider?.composerScope ?? '')};
    const unscopedSend = ${JSON.stringify(provider?.unscopedSendControls?.join(',') ?? '')};
    const sendControls = ${JSON.stringify(!draftOnly && !files.length && autoSend && provider ? provider.sendControls : [])};
    const matchesGenericEditor = node => {
      if (node.closest('dialog, [role="dialog"]')) return false;
      if (scopeSelector) {
        if (node.closest(scopeSelector)) return true;
        if (Array.from(document.querySelectorAll(scopeSelector)).some(visible)) return false;
      }
      const form = formOwner(node);
      return !form || (unscopedSend && Array.from(document.querySelectorAll(unscopedSend)).some(control => formOwner(control) === form));
    };
    const findEditor = () => {
      if (${Boolean(provider)}) return findUnique(editors, (node, selector) =>
        writable(node) && (selector === genericEditorSelector ? matchesGenericEditor(node) && identified(node)
          : !${JSON.stringify([...chatTextboxes, '[contenteditable="true"][data-placeholder]', '[contenteditable="true"][aria-label]'])}.includes(selector) || identified(node)));
      const candidates = Array.from(document.querySelectorAll(editors.join(','))).filter(visible);
      if (candidates.length === 1 && writable(candidates[0]) && identified(candidates[0])) return candidates[0];
    };
    const target = findEditor();
    if (!target && Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]')).some(visible)) {
      return { status: 'unavailable', message: '网页有弹窗，请先在网页内处理后再试。' };
    }
    if (!target) return { status: 'unavailable', message: '未找到可用的聊天输入框。请进入聊天页面重试，或在网页内手动发送。' };
    const value = node => node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement
      ? node.value : node.innerText ?? node.textContent ?? '';
    if (value(target).trim()) return { status: 'unavailable', message: '网页输入框已有草稿' };
    const attachments = ${JSON.stringify(files)};
    const pendingUpload = editor => {
      const form = formOwner(editor);
      const scope = (scopeSelector && editor.closest(scopeSelector)) || form;
      // Hidden file inputs and controls associated via form= are common.
      // A page without a known composer boundary must be checked conservatively.
      if (Array.from(document.querySelectorAll('input[type="file"]')).some(input =>
          input.files?.length && (!scope || scope.contains(input) || !input.form || (form && form === input.form)))) return true;
      const markers = '[data-uploading="true"],[data-upload-state="uploading"],[data-file-id],[data-attachment-id],' +
        '[data-testid*="attachment-preview" i],[data-testid*="file-preview" i],[data-testid*="remove-file" i],' +
        '[aria-label*="remove attachment" i],[aria-label*="remove file" i],[aria-label*="移除附件"],[aria-label*="删除附件"]';
      const busy = 'progress,[role="progressbar"],[aria-busy="true"]';
      return [scope || document, form].some(area => area &&
        Array.from(area.querySelectorAll(markers + ',' + busy)).some(visible));
    };
    const uploadNotice = '网页已有附件或正在上传，请在网页内核对后手动发送。';
    if (pendingUpload(target)) return {status:'blocked', message:uploadNotice};
    const uploadField = () => {
      const scope = (scopeSelector && target.closest(scopeSelector)) || formOwner(target);
      if (!scope) return;
      const inputs = Array.from(scope.querySelectorAll('input[type="file"]')).filter(input =>
        !input.disabled && !input.files?.length && !input.closest('dialog, [role="dialog"]') &&
        formOwner(input) === formOwner(target) && (input.multiple || attachments.length === 1));
      if (inputs.length !== 1) return;
      const accept = inputs[0].accept.split(',').map(s => s.toLowerCase().trim()).filter(Boolean);
      if (accept.length && attachments.some(file => !accept.some(type => type === '*/*' ||
        (type.startsWith('.') ? file.name.toLowerCase().endsWith(type) :
          type.endsWith('/*') ? file.type.startsWith(type.slice(0, -1)) : file.type === type)))) return;
      return inputs[0];
    };
    const picker = attachments.length && uploadField();
    if (attachments.length && !picker) return {status:'unavailable', message:'无法确认此聊天框支持所选附件，请在网页内手动添加。'};
    if (!attachments.length && !text.trim()) return { status: 'unavailable', message: '请输入消息' };
    if (target instanceof HTMLInputElement && /[\r\n]/.test(text)) {
      return { status: 'unavailable', message: '网页输入框仅支持单行。' };
    }

    const markNavigation = () => { navigated = true; };
    navigation?.addEventListener('navigate', markNavigation);
    try {
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
        const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (!setter) return { status: 'unavailable', message: '无法填写网页输入框' };
        if (!permitted()) return blocked();
        if (!stillCurrent()) return stopped();
        setter.call(target, text);
        target.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        target.focus();
        if (!permitted()) return blocked();
        if (!stillCurrent()) return stopped();
        if (!writable(target) || value(target).trim() || !target.contains(document.activeElement)) {
          return { status: 'unavailable', message: '网页输入框已变化' };
        }
        const selection = window.getSelection();
        if (!selection) return { status: 'unavailable', message: '无法填写网页输入框' };
        const range = document.createRange();
        range.selectNodeContents(target);
        selection.removeAllRanges();
        selection.addRange(range);
        if (!stillCurrent()) return stopped();
        // Lexical can handle beforeinput and commit on the next render. Never insert twice.
        if (!document.execCommand('insertText', false, text) && !target.matches('[data-lexical-editor="true"]')) return uncertain();
      }
      if (!permitted() || !stillCurrent()) return uncertain();

      const normalize = value => value.replace(/\r\n?/g, '\n');
      const expected = normalize(text);
      const containsDraft = node => {
        if (!node) return false;
        if (normalize(value(node)) === expected) return true;
        if (!node.isContentEditable) return false;
        // Chromium's innerText can add blank lines for div/br pairs. The
        // selection string uses the same line breaks as copying the draft.
        const selection = window.getSelection();
        if (!selection) return false;
        const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
        const range = document.createRange();
        range.selectNodeContents(node);
        try {
          selection.removeAllRanges();
          selection.addRange(range);
          return normalize(selection.toString()) === expected;
        } finally {
          selection.removeAllRanges();
          if (anchorNode?.isConnected && focusNode?.isConnected) {
            selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
          }
        }
      };
      const currentEditor = () => writable(target) ? target : findEditor();
      const lexical = target.matches('[data-lexical-editor="true"]');
      if (lexical) {
        // Wait for an empty or partially rendered editor to settle. A different draft
        // can never authorize a click, even if the original insertion reported success.
        for (let attempt = 0; attempt < 12; attempt++) {
          if (!permitted() || !stillCurrent()) return uncertain();
          if (containsDraft(currentEditor())) break;
          await new Promise(resolve => setTimeout(resolve, 60));
        }
      }
      if (!containsDraft(currentEditor()) || !stillCurrent()) return uncertain();
      if (attachments.length) {
        if (!permitted() || !stillCurrent() || !writable(target) || uploadField() !== picker) return uncertain();
        if (pendingUpload(target)) return {status:'fill-uncertain', message:uploadNotice};
        const transfer = new DataTransfer();
        for (const file of attachments) {
          const bytes = Uint8Array.from(atob(file.data), ch => ch.charCodeAt(0));
          transfer.items.add(new File([bytes], file.name, {type: file.type}));
        }
        if (!permitted() || !stillCurrent() || uploadField() !== picker) return uncertain();
        picker.files = transfer.files;
        if (picker.files.length !== attachments.length) return uncertain();
        picker.dispatchEvent(new Event('change', { bubbles: true }));
        return { status: 'filled', message: '已选择附件，请在网页确认上传结果后手动发送。' };
      }
      if (!sendControls.length) return { status: 'filled' };

      // Rendering may create a submit button before its transition makes it actionable.
      // Keep checking its scope while the exact draft and navigation are still current.
      const sendDeadline = Math.min(expiresAt - 400, Date.now() + 4_000);
      while (Date.now() < sendDeadline) {
        await new Promise(resolve => setTimeout(resolve, Math.min(150, sendDeadline - Date.now())));
        if (!permitted() || !stillCurrent()) return uncertain();
        const composer = writable(target) ? target : findEditor();
        if (!containsDraft(composer)) return uncertain();
        const scope = scopeSelector && composer.closest(scopeSelector);
        const form = formOwner(composer);
        // A generic Send label needs a matching form or composer. Only provider-specific controls can be matched without one.
        const selectors = scope || form ? sendControls : unscopedSend ? [unscopedSend] : [];
        if (!selectors.length) break;
        const control = findUnique(selectors, node => visible(node) && !nonChat.test(description(node) + ' ' + (node.textContent || '')) &&
          !node.closest('dialog, [role="dialog"], [aria-disabled="true"]') &&
          !node.matches(':disabled, [data-disabled="true"]') && typeof node.click === 'function' &&
          formOwner(node) === form && (!scope || scope === form || scope.contains(node)));
        if (control) {
          if (!stillCurrent()) return uncertain();
          if (pendingUpload(composer)) return {status:'filled', message:uploadNotice};
          // Confirm only a new matching user bubble. This does not prove server delivery.
          const selector = '[data-message-author-role="user"], [data-testid="user-message"], user-query .query-text';
          const previous = new Set(document.querySelectorAll(selector));
          const checkRecovery = ${JSON.stringify(provider?.name === 'ChatGPT' || provider?.name === 'Gemini' || provider?.name === 'Kimi')};
          const loginVisible = () => Array.from(document.querySelectorAll(
            'input[type="tel"],input[autocomplete="one-time-code"],input[type="password"]'
          )).some(visible);
          const hadLogin = checkRecovery && loginVisible();
          const notices = '[role="alert"],[role="status"],[aria-live="assertive"],[data-testid*="error" i],[data-test-id*="error" i],.error-message,.error-container,button,[role="button"]';
          // Gemini can show its regional restriction in a temporary overlay without a retry button.
          const selectorForErrors = ${JSON.stringify(provider?.name === 'Gemini')}
            ? notices + ',mat-snack-bar-container,.cdk-overlay-pane,[class*="snackbar" i],[class*="snack-bar" i],[class*="toast" i],[aria-live="polite"]'
            : notices;
          const messageArea = '[data-message-author-role],user-query,[contenteditable="true"]';
          const errorNodes = () => Array.from(document.querySelectorAll(selectorForErrors)).filter(node =>
            visible(node) && !node.closest(messageArea) && !node.querySelector(messageArea + ',model-response'));
          const errorText = node => [node.getAttribute('aria-label'), node.innerText].filter(Boolean)
            .map(value => value.trim().slice(0, 400)).join('\n');
          const priorErrors = new Map(checkRecovery ? errorNodes().map(node => [node,errorText(node)]) : []);
          control.click();
          if (typeof MutationObserver !== 'undefined') {
            const normalize = value => value.trim().replace(/\s+/g, ' ');
            const expected = normalize(${JSON.stringify(text)});
            const started = Date.now();
            const until = Math.min(expiresAt - 350, started + (checkRecovery ? 4800 : 1200));
            // An editor may restore the draft before the delayed retry banner appears.
            const recoveryDeadline = Math.min(expiresAt - 350, started + 6900);
            // A provider may replace the history entry for this same URL on submit.
            // Observe only this page afterwards. All writes above use the original entry.
            const observing = () => !expired() && location.href === expectedUrl && permitted();
            let displayed = false;
            let cleared = false;
            while (observing()) {
              if (checkRecovery) {
                if (!hadLogin && loginVisible()) return {status:'login-required',
                  message: '网页弹出登录提示，请在网页内登录并核对草稿，避免重复发送。'};
                const failure = errorNodes().some(node => {
                  const label = errorText(node);
                  return label && priorErrors.get(node) !== label &&
                    /^(retry|try again|重试|再试一次)$|chat stopped unexpectedly|something went wrong|failed to send|network error|couldn't send|发送失败|网络错误|发生错误|出了点问题|Gemini.{0,60}(?:地区推出|not (?:yet )?available|[（(]1060[）)])/im.test(label);
                });
                if (failure) return {status:'page-error', message: '点击发送后网页提示异常，请先在网页内核对，避免重复发送。'};
                const editor = currentEditor();
                if (editor && !value(editor).trim()) cleared = true;
              }
              const messages = Array.from(document.querySelectorAll(selector));
              const last = messages.at(-1);
              displayed = Boolean(messages.length > previous.size && last && !previous.has(last) && visible(last) &&
                  normalize(last.innerText || '') === expected);
              if (displayed && !checkRecovery) return {status:'displayed'};
              if (Date.now() >= until && !(checkRecovery && Date.now() < recoveryDeadline &&
                  (cleared || !displayed) && containsDraft(currentEditor()))) break;
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            if (checkRecovery && observing() && containsDraft(currentEditor()) && (cleared || !displayed)) {
              return {status:'uncertain', message: '点击发送后消息仍在输入框，请在网页中确认是否已发送。'};
            }
            if (displayed && stillCurrent() && permitted()) return {status:'displayed'};
          }
          return { status: 'sent' };
        }
      }
      return { status: 'filled', message: '发送按钮不可用，请在网页内发送' };
    } finally {
      navigation?.removeEventListener('navigate', markNavigation);
    }
  })()`;
}
