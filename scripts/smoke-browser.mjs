import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML_PATH = path.join(ROOT, 'words-reviewer.html');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const options = { screenshots: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--screenshots') {
      options.screenshots = path.resolve(argv[i + 1] || 'screenshots');
      i += 1;
    }
  }
  return options;
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 Chrome 或 Edge，可用环境变量 CHROME_PATH 指定浏览器可执行文件。');
}

async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await delay(80);
  }
  return false;
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${message.error.message} (${message.error.code})`));
        else pending.resolve(message.result);
        return;
      }
      const handlers = this.listeners.get(message.method);
      if (!handlers) return;
      for (const handler of [...handlers]) {
        Promise.resolve(handler(message.params)).catch(() => {});
      }
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  waitForEvent(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`等待事件超时：${method}`));
      }, timeoutMs);
      const off = this.on(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }
}

function parseCount(text) {
  const match = /(\d+)\s*词\s*·\s*(\d+)\s*句/.exec(text || '');
  if (!match) throw new Error(`无法解析计数文本：${text}`);
  return { words: Number(match[1]), sentences: Number(match[2]) };
}

async function main() {
  if (!fs.existsSync(HTML_PATH)) throw new Error(`找不到产物：${HTML_PATH}`);
  const options = parseArgs(process.argv.slice(2));
  const browserPath = findBrowser();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-smoke-'));
  const profileDir = path.join(tempRoot, 'profile');
  const downloadDir = path.join(tempRoot, 'downloads');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  if (options.screenshots) fs.mkdirSync(options.screenshots, { recursive: true });

  const browser = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--window-size=1440,1000',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let browserStderr = '';
  browser.stderr.on('data', (chunk) => { browserStderr += chunk.toString(); });
  const browserExit = new Promise((resolve) => browser.once('exit', resolve));

  let ws = null;
  let cdp = null;
  const results = [];
  const pageProblems = [];
  const dialogLog = [];
  const requests = [];
  let acceptDialogs = true;
  let baselineDialogs = 0;

  async function cleanup() {
    try {
      if (cdp) {
        await Promise.race([cdp.send('Browser.close'), delay(1500)]);
      }
    } catch (error) { /* browser may already be gone */ }
    try { ws?.close(); } catch (error) { /* ignore */ }
    await Promise.race([browserExit, delay(2000)]);
    try { browser.kill(); } catch (error) { /* ignore */ }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
        break;
      } catch (error) {
        await delay(200);
      }
    }
  }

  try {
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    const portReady = await waitForFile(portFile, 15000);
    if (!portReady) throw new Error(`Chrome 没有在 15 秒内就绪。\n${browserStderr.slice(-2000)}`);
    const port = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim();
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const pageTarget = targets.find((target) => target.type === 'page');
    if (!pageTarget) throw new Error('找不到可连接的页面目标。');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('无法连接 Chrome DevTools')), { once: true });
    });
    cdp = new Cdp(ws);

    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      pageProblems.push(`未捕获异常：${details.exception?.description || details.text || 'unknown'}`);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
        pageProblems.push(`console.error：${text}`);
      }
    });
    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      if (entry.level === 'error') pageProblems.push(`浏览器日志错误：${entry.text}`);
    });
    cdp.on('Network.requestWillBeSent', (params) => {
      requests.push(params.request.url);
    });
    cdp.on('Network.webSocketCreated', (params) => {
      pageProblems.push(`意外的 WebSocket 请求：${params.url}`);
    });
    cdp.on('Page.javascriptDialogOpening', async (params) => {
      dialogLog.push({ type: params.type, message: params.message });
      try {
        await cdp.send('Page.handleJavaScriptDialog', { accept: acceptDialogs });
      } catch (error) { /* dialog may have closed */ }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');
    try {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true });
    } catch (error) {
      await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir }).catch(() => {});
    }

    async function evaluate(expression) {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        const details = result.exceptionDetails;
        throw new Error(`页面脚本失败：${details.exception?.description || details.text}`);
      }
      return result.result.value;
    }

    function run(fn, ...args) {
      const serialized = args.map((arg) => JSON.stringify(arg)).join(', ');
      return evaluate(`(${fn.toString()})(${serialized})`);
    }

    async function setViewport(width, height) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: width,
        screenHeight: height,
      });
    }

    async function navigate() {
      const loaded = cdp.waitForEvent('Page.loadEventFired', 20000);
      await cdp.send('Page.navigate', { url: pathToFileURL(HTML_PATH).href });
      await loaded;
      await delay(250);
    }

    async function reload() {
      const loaded = cdp.waitForEvent('Page.loadEventFired', 20000);
      await cdp.send('Page.reload', { ignoreCache: true });
      await loaded;
      await delay(250);
    }

    async function click(selector) {
      await run((sel) => {
        const element = document.querySelector(sel);
        if (!element) throw new Error(`找不到元素：${sel}`);
        element.click();
        return true;
      }, selector);
      await delay(120);
    }

    async function clickAt(x, y) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      await delay(160);
    }

    async function setField(selector, value) {
      return run((sel, val) => {
        const element = document.querySelector(sel);
        if (!element) throw new Error(`找不到输入框：${sel}`);
        element.value = val;
        element.dispatchEvent(new Event('input', { bubbles: true }));
        return element.value;
      }, selector, value);
    }

    async function fillCardForm(word, zh, en) {
      await setField('#card-word', word);
      await setField('#card-zh', zh);
      await setField('#card-en', en);
    }

    async function setBackupFile(text, name) {
      await run((content, filename) => {
        const input = document.getElementById('backup-file');
        const transfer = new DataTransfer();
        transfer.items.add(new File([content], filename, { type: 'application/json' }));
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, text, name);
      await delay(300);
    }

    async function screenshot(name) {
      if (!options.screenshots) return;
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      fs.writeFileSync(path.join(options.screenshots, name), Buffer.from(data, 'base64'));
    }

    async function pageSnapshot() {
      return run(() => {
        const notebook = document.querySelector('#notebook');
        const coverSheet = document.querySelector('#cover-sheet');
        const firstZh = document.querySelector('.side-zh');
        const firstEn = document.querySelector('.side-en');
        const toast = document.querySelector('#toast');
        const cardDialog = document.querySelector('#card-dialog');
        const backupDialog = document.querySelector('#backup-dialog');
        const reportDialog = document.querySelector('#report-dialog');
        const action = document.querySelector('.group-action');
        const actionRect = action ? action.getBoundingClientRect() : null;
        const sheetRect = coverSheet.hidden ? null : coverSheet.getBoundingClientRect();
        const notebookRect = notebook.getBoundingClientRect();
        return {
          activeSelected: document.querySelector('#tab-active').getAttribute('aria-selected'),
          proficientSelected: document.querySelector('#tab-proficient').getAttribute('aria-selected'),
          activeText: document.querySelector('#tab-active-count').textContent,
          proficientText: document.querySelector('#tab-proficient-count').textContent,
          cover: notebook.dataset.cover,
          showWord: notebook.dataset.showWord,
          groups: document.querySelectorAll('#groups .word-group').length,
          rows: document.querySelectorAll('#groups .sentence-row').length,
          wordsShown: [...document.querySelectorAll('.group-word')].map((el) => el.textContent),
          coverHidden: coverSheet.hidden,
          coverLabel: document.querySelector('#cover-label').textContent,
          sheetLeft: sheetRect ? sheetRect.left : null,
          sheetWidth: sheetRect ? sheetRect.width : null,
          sheetTop: sheetRect ? sheetRect.top : null,
          sheetHeight: sheetRect ? sheetRect.height : null,
          notebookLeft: notebookRect.left,
          notebookWidth: notebookRect.width,
          notebookTop: notebookRect.top,
          notebookHeight: notebookRect.height,
          zhVisibility: firstZh ? getComputedStyle(firstZh).visibility : null,
          enVisibility: firstEn ? getComputedStyle(firstEn).visibility : null,
          actionPoint: actionRect ? { x: actionRect.left + actionRect.width / 2, y: actionRect.top + actionRect.height / 2 } : null,
          actionText: action ? action.textContent : null,
          toastHidden: toast.hidden,
          toastText: document.querySelector('#toast-message').textContent,
          undoHidden: document.querySelector('#toast-undo').hidden,
          cardOpen: cardDialog.open,
          backupOpen: backupDialog.open,
          reportOpen: reportDialog.open,
          bannerHidden: document.querySelector('#storage-banner').hidden,
          bannerText: document.querySelector('#storage-banner').textContent,
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
        };
      });
    }

    async function storageState() {
      return evaluate('JSON.parse(window.localStorage.getItem("wordsReviewer.v1") || "null")');
    }

    async function record(name, fn) {
      const problemsBefore = pageProblems.length;
      try {
        await fn();
        if (pageProblems.length > problemsBefore) {
          throw new Error(`步骤期间出现页面错误：${pageProblems.slice(problemsBefore).join('；')}`);
        }
        results.push({ name, ok: true });
        console.log(`PASS ${name}`);
      } catch (error) {
        results.push({ name, ok: false, error: error.message });
        const site = (error.stack || '').split('\n').map((line) => line.trim()).find((line) => line.includes('smoke-browser.mjs'));
        console.log(`FAIL ${name}\n     ${error.message.split('\n').join('\n     ')}${site ? `\n     at ${site}` : ''}`);
      }
    }

    /* ============ Helpers for interaction tests ============ */

    async function pressKey(key, code, options = {}) {
      const vk = options.vk ?? 0;
      const text = options.text ?? '';
      await cdp.send('Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown',
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        ...(text ? { text, unmodifiedText: text } : {}),
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
      });
      await delay(options.wait ?? 140);
    }

    async function liveText() {
      return evaluate('document.querySelector("#sr-status").textContent');
    }

    async function focusBody() {
      await run(() => {
        if (document.activeElement && typeof document.activeElement.blur === 'function') {
          document.activeElement.blur();
        }
        return document.activeElement ? document.activeElement.tagName : '';
      });
      await delay(60);
    }

    async function rectOf(selector) {
      return run((sel) => {
        const element = document.querySelector(sel);
        if (!element) throw new Error(`找不到元素：${sel}`);
        const rect = element.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      }, selector);
    }

    async function waitScrollBelow(limit, timeoutMs = 3500) {
      const deadline = Date.now() + timeoutMs;
      let y = 999999;
      while (Date.now() < deadline) {
        y = await evaluate('window.scrollY || document.documentElement.scrollTop || 0');
        if (y <= limit) return y;
        await delay(80);
      }
      return y;
    }

    async function waitScrollAbove(limit, timeoutMs = 3500) {
      const deadline = Date.now() + timeoutMs;
      let y = 0;
      while (Date.now() < deadline) {
        y = await evaluate('window.scrollY || document.documentElement.scrollTop || 0');
        if (y >= limit) return y;
        await delay(80);
      }
      return y;
    }

    async function countText() {
      return evaluate('document.querySelector("#card-count").textContent');
    }

    async function feedbackText() {
      return evaluate('document.querySelector("#card-form-feedback-text").textContent');
    }

    async function formState() {
      return run(() => ({
        errorHidden: document.querySelector('#card-form-error').hidden,
        errorText: document.querySelector('#card-form-error').textContent,
        feedbackHidden: document.querySelector('#card-form-feedback').hidden,
        feedbackText: document.querySelector('#card-form-feedback-text').textContent,
        feedbackNeutral: document.querySelector('#card-form-feedback').classList.contains('is-neutral'),
        undoHidden: document.querySelector('#card-form-undo').hidden,
        search: document.querySelector('#card-search').value,
        word: document.querySelector('#card-word').value,
        zh: document.querySelector('#card-zh').value,
        en: document.querySelector('#card-en').value,
        title: document.querySelector('#card-form-title').textContent,
        submit: document.querySelector('#card-submit').textContent,
      }));
    }

    /* ============ Start ============ */

    await setViewport(1440, 1100);
    await navigate();

    let savedAfterBackup = null;
    let editId = null;

    await record('初始加载：默认不遮、隐藏单词、标准字号、待复习 748 词 / 1628 句', async () => {
      const snap = await pageSnapshot();
      assert.equal(snap.cover, 'none');
      assert.equal(snap.showWord, 'false');
      assert.equal(snap.activeSelected, 'true');
      assert.equal(snap.proficientSelected, 'false');
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 0, sentences: 0 });
      assert.equal(snap.groups, 748);
      assert.equal(snap.rows, 1628);
      assert.equal(snap.coverHidden, true);
      assert.equal(snap.bannerHidden, true);
      assert.equal(snap.undoHidden, true);
      const extra = await run(() => ({
        title: document.title,
        progress: document.querySelector('#progress-label').textContent,
        progressNow: document.querySelector('#progress-bar').getAttribute('aria-valuenow'),
        fontLevel: document.querySelector('#font-level').textContent,
        fontDecDisabled: document.querySelector('#font-dec').disabled,
        fontIncDisabled: document.querySelector('#font-inc').disabled,
        zhSize: getComputedStyle(document.querySelector('.side-zh')).fontSize,
        enSize: getComputedStyle(document.querySelector('.side-en')).fontSize,
        dataFont: document.querySelector('#notebook').dataset.fontSize,
        cellTextCount: document.querySelectorAll('.cell-text').length,
        activeControls: document.querySelector('#tab-active').getAttribute('aria-controls'),
        proficientControls: document.querySelector('#tab-proficient').getAttribute('aria-controls'),
        groupsRole: document.querySelector('#groups').getAttribute('role'),
        groupsLabelledBy: document.querySelector('#groups').getAttribute('aria-labelledby'),
        tabListRole: document.querySelector('.tab-list').getAttribute('role'),
        notebookTabIndex: document.querySelector('#notebook').tabIndex,
        skipHref: document.querySelector('.skip-link').getAttribute('href'),
        subtitleRemoved: !document.querySelector('.brand-sub')
          && !document.body.innerText.includes('一次只读一句')
          && !document.body.innerText.includes('中文在左，英文在右'),
      }));
      assert.equal(extra.title, '单词本');
      assert.equal(extra.progress, '已熟练 0 / 748 词 · 0%');
      assert.equal(extra.progressNow, '0');
      assert.equal(extra.fontLevel, '标准');
      assert.equal(extra.fontDecDisabled, false);
      assert.equal(extra.fontIncDisabled, false);
      assert.equal(extra.zhSize, '19px');
      assert.equal(extra.enSize, '18.5px');
      assert.equal(extra.dataFont, 'standard');
      assert.equal(extra.cellTextCount, 1628 * 2);
      assert.equal(extra.activeControls, 'groups');
      assert.equal(extra.proficientControls, 'groups');
      assert.equal(extra.groupsRole, 'tabpanel');
      assert.equal(extra.groupsLabelledBy, 'tab-active');
      assert.equal(extra.tabListRole, 'tablist');
      assert.equal(extra.notebookTabIndex, -1);
      assert.equal(extra.skipHref, '#notebook');
      assert.equal(extra.subtitleRemoved, true, '顶栏副标题应已移除');
      await screenshot('desktop-uncovered.png');
    });

    await record('隐藏单词：组头、页签、页脚、控件不出现单词；横线本可聚焦', async () => {
      const leak = await run(() => {
        const heads = [...document.querySelectorAll('.group-head')];
        const wordSpans = [...document.querySelectorAll('.group-word')];
        const labels = heads.flatMap((head) => [
          head.getAttribute('aria-label') || '',
          ...[...head.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label') || ''),
          ...[...head.querySelectorAll('[title]')].map((el) => el.getAttribute('title') || ''),
        ]);
        return {
          allWordSpansEmpty: wordSpans.every((el) => el.textContent === ''),
          headTexts: [...new Set(heads.slice(0, 5).map((head) => head.innerText.replace(/\s+/g, ' ').trim()))],
          labels: [...new Set(labels)],
          tabsText: document.querySelector('#tabs').innerText,
          footerText: document.querySelector('.site-footer').innerText,
          notebookLabel: document.querySelector('#notebook').getAttribute('aria-label'),
        };
      });
      assert.equal(leak.allWordSpansEmpty, true);
      assert.deepEqual(leak.headTexts, ['标为熟练']);
      assert.ok(leak.labels.every((label) => !/abandon/i.test(label)), JSON.stringify(leak.labels));
      assert.ok(!/abandon/i.test(leak.tabsText));
      assert.ok(!/abandon/i.test(leak.footerText));
      assert.ok(!/abandon/i.test(leak.notebookLabel));
      const focused = await run(() => {
        document.querySelector('#notebook').focus();
        return document.activeElement ? document.activeElement.id : '';
      });
      assert.equal(focused, 'notebook');
      await run(() => {
        document.querySelector('#notebook').blur();
        window.scrollTo(0, 0);
        return true;
      });
      await delay(180);
    });

    await record('显示单词 + 遮中文：播报、遮纸几何与层级、单词显示在遮纸上方', async () => {
      await click('#toggle-word');
      assert.match(await liveText(), /已显示单词/);
      let snap = await pageSnapshot();
      assert.equal(snap.showWord, 'true');
      assert.equal(snap.wordsShown.filter(Boolean).length, 748);
      assert.equal(snap.wordsShown[0], 'abandon');

      await click('[data-cover-value="zh"]');
      assert.match(await liveText(), /已遮住中文/);
      snap = await pageSnapshot();
      assert.equal(snap.cover, 'zh');
      assert.equal(snap.zhVisibility, 'hidden');
      assert.equal(snap.enVisibility, 'visible');
      assert.equal(snap.coverHidden, false);
      assert.equal(snap.coverLabel, '中文已遮住');
      assert.ok(Math.abs(snap.sheetLeft - snap.notebookLeft) <= 2, `遮纸 left=${snap.sheetLeft}, notebook left=${snap.notebookLeft}`);
      assert.ok(Math.abs(snap.sheetWidth - snap.notebookWidth / 2) <= 2, `遮纸 width=${snap.sheetWidth}, notebook width=${snap.notebookWidth}`);
      assert.ok(snap.sheetHeight >= snap.notebookHeight - 2, '遮纸应覆盖整页高度');
      const coverMeta = await run(() => ({
        zhHidden: document.querySelector('.side-zh').getAttribute('aria-hidden'),
        enHidden: document.querySelector('.side-en').getAttribute('aria-hidden'),
        wordTop: (() => {
          const word = document.querySelector('.group-word');
          const rect = word.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + Math.min(rect.width / 2, 24), rect.top + rect.height / 2);
          return hit ? hit.className : null;
        })(),
      }));
      assert.equal(coverMeta.zhHidden, 'true');
      assert.equal(coverMeta.enHidden, null);
      assert.match(String(coverMeta.wordTop), /group-word/);
      await screenshot('desktop-covered-zh.png');

      await click('#toggle-word');
      assert.match(await liveText(), /已隐藏单词/);
      snap = await pageSnapshot();
      assert.equal(snap.showWord, 'false');
      assert.equal(snap.wordsShown.every((text) => text === ''), true);
    });

    await record('遮罩下真实鼠标点击“标为熟练”：整组归档、进度更新、提示不泄露单词、撤销恢复', async () => {
      let snap = await pageSnapshot();
      assert.ok(snap.actionPoint, '找不到第一组操作按钮');
      await clickAt(snap.actionPoint.x, snap.actionPoint.y);
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 747, sentences: 1623 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 5 });
      assert.equal(await evaluate('document.querySelector("#progress-label").textContent'), '已熟练 1 / 748 词 · 0%');
      assert.equal(await evaluate('document.querySelector("#progress-bar").getAttribute("aria-valuenow")'), '0');
      assert.equal(snap.toastHidden, false);
      assert.equal(snap.toastText, '已移入熟练');
      assert.equal(snap.toastText.includes('abandon'), false);
      assert.equal(snap.undoHidden, false);
      assert.equal(snap.wordsShown.every((text) => text === ''), true);
      assert.equal((await liveText()).includes('abandon'), false);
      await click('#toast-undo');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 0, sentences: 0 });
      assert.equal(snap.toastHidden, true);
      assert.equal(await evaluate('document.querySelector("#progress-label").textContent'), '已熟练 0 / 748 词 · 0%');
    });

    await record('遮英文、不遮与遮罩下按钮层级；遮罩状态播报', async () => {
      await click('[data-cover-value="en"]');
      assert.match(await liveText(), /已遮住英文/);
      let snap = await pageSnapshot();
      assert.equal(snap.cover, 'en');
      assert.equal(snap.zhVisibility, 'visible');
      assert.equal(snap.enVisibility, 'hidden');
      assert.equal(snap.coverLabel, '英文已遮住');
      assert.ok(Math.abs(snap.sheetLeft - (snap.notebookLeft + snap.notebookWidth / 2)) <= 2, '遮纸应覆盖右半页');
      assert.ok(Math.abs(snap.sheetWidth - snap.notebookWidth / 2) <= 2, '遮纸宽度应为半页');
      const coverMeta = await run((x, y) => {
        const hit = document.elementFromPoint(x, y);
        return {
          hitClass: hit ? hit.className : null,
          zhHidden: document.querySelector('.side-zh').getAttribute('aria-hidden'),
          enHidden: document.querySelector('.side-en').getAttribute('aria-hidden'),
        };
      }, snap.actionPoint.x, snap.actionPoint.y);
      assert.match(String(coverMeta.hitClass), /group-action/, '遮住英文时组头按钮应在遮纸之上可点击');
      assert.equal(coverMeta.zhHidden, null);
      assert.equal(coverMeta.enHidden, 'true');
      await click('[data-cover-value="none"]');
      assert.match(await liveText(), /已取消遮罩/);
      snap = await pageSnapshot();
      assert.equal(snap.cover, 'none');
      assert.equal(snap.zhVisibility, 'visible');
      assert.equal(snap.enVisibility, 'visible');
      assert.equal(snap.coverHidden, true);
      await screenshot('desktop-uncovered-word.png');
    });

    await record('点击被遮住的句卡临时显现，再次点击重新遮住；点可见侧不触发（桌面）', async () => {
      await click('[data-cover-value="zh"]');
      const zhPoint = await run(() => {
        const row = document.querySelector('.sentence-row');
        const rect = row.querySelector('.side-zh').getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 22) };
      });
      await clickAt(zhPoint.x, zhPoint.y);
      const revealed = await run((x, y) => {
        const rows = document.querySelectorAll('.sentence-row');
        const row = rows[0];
        const cell = row.querySelector('.side-zh');
        const hit = document.elementFromPoint(x, y);
        return {
          cellRevealed: cell.classList.contains('is-revealed'),
          rowRevealed: row.classList.contains('has-revealed'),
          cellVisibility: getComputedStyle(cell).visibility,
          textVisibility: getComputedStyle(cell.querySelector('.cell-text')).visibility,
          ariaHidden: cell.getAttribute('aria-hidden'),
          hitInsideCell: cell.contains(hit),
          otherRevealed: rows[1].querySelector('.side-zh').classList.contains('is-revealed'),
          rowZ: getComputedStyle(row).zIndex,
          sheetPointerEvents: getComputedStyle(document.querySelector('#cover-sheet')).pointerEvents,
          live: document.querySelector('#sr-status').textContent,
        };
      }, zhPoint.x, zhPoint.y);
      assert.equal(revealed.cellRevealed, true);
      assert.equal(revealed.rowRevealed, true);
      assert.equal(revealed.cellVisibility, 'visible');
      assert.equal(revealed.textVisibility, 'visible');
      assert.equal(revealed.ariaHidden, null);
      assert.equal(revealed.hitInsideCell, true, '显现的句卡应浮在遮纸之上可点击');
      assert.equal(revealed.otherRevealed, false);
      assert.ok(Number(revealed.rowZ) >= 6, `显现行 z-index=${revealed.rowZ}`);
      assert.equal(revealed.sheetPointerEvents, 'none');
      assert.match(revealed.live, /已临时显示/);
      await screenshot('desktop-revealed-zh.png');

      await clickAt(zhPoint.x, zhPoint.y);
      const hiddenAgain = await run(() => {
        const row = document.querySelector('.sentence-row');
        const cell = row.querySelector('.side-zh');
        return {
          cellRevealed: cell.classList.contains('is-revealed'),
          rowRevealed: row.classList.contains('has-revealed'),
          cellVisibility: getComputedStyle(cell).visibility,
          ariaHidden: cell.getAttribute('aria-hidden'),
          live: document.querySelector('#sr-status').textContent,
        };
      });
      assert.equal(hiddenAgain.cellRevealed, false);
      assert.equal(hiddenAgain.rowRevealed, false);
      assert.equal(hiddenAgain.cellVisibility, 'hidden');
      assert.equal(hiddenAgain.ariaHidden, 'true');
      assert.match(hiddenAgain.live, /已重新遮住/);

      const enPoint = await run(() => {
        const rect = document.querySelector('.sentence-row .side-en').getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 22) };
      });
      await clickAt(enPoint.x, enPoint.y);
      assert.equal(await evaluate('document.querySelectorAll(".side-zh.is-revealed, .side-en.is-revealed").length'), 0, '点可见侧不应触发显现');

      await click('[data-cover-value="en"]');
      const enHiddenPoint = await run(() => {
        const rect = document.querySelector('.sentence-row .side-en').getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 22) };
      });
      await clickAt(enHiddenPoint.x, enHiddenPoint.y);
      const enRevealed = await run(() => {
        const row = document.querySelector('.sentence-row');
        const cell = row.querySelector('.side-en');
        return {
          revealed: cell.classList.contains('is-revealed'),
          textVisibility: getComputedStyle(cell.querySelector('.cell-text')).visibility,
          ariaHidden: cell.getAttribute('aria-hidden'),
        };
      });
      assert.equal(enRevealed.revealed, true);
      assert.equal(enRevealed.textVisibility, 'visible');
      assert.equal(enRevealed.ariaHidden, null);
      await clickAt(enHiddenPoint.x, enHiddenPoint.y);
      const enHiddenAgain = await run(() => {
        const cell = document.querySelector('.sentence-row .side-en');
        return {
          revealed: cell.classList.contains('is-revealed'),
          visibility: getComputedStyle(cell).visibility,
          ariaHidden: cell.getAttribute('aria-hidden'),
        };
      });
      assert.equal(enHiddenAgain.revealed, false);
      assert.equal(enHiddenAgain.visibility, 'hidden');
      assert.equal(enHiddenAgain.ariaHidden, 'true');
      await click('[data-cover-value="none"]');
      assert.equal((await pageSnapshot()).cover, 'none');
    });

    await record('熟练流转（显示单词）：标为熟练 → 熟练页签整组 → 移回待复习；页签播报与 ARIA', async () => {
      await click('#toggle-word');
      assert.match(await liveText(), /已显示单词/);
      let snap = await pageSnapshot();
      assert.equal(snap.showWord, 'true');
      await click('.group-action');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 747, sentences: 1623 });
      assert.equal(snap.toastText, '已将「abandon」移入熟练');
      assert.equal(snap.undoHidden, false);

      await click('#tab-proficient');
      assert.match(await liveText(), /已切换到熟练/);
      snap = await pageSnapshot();
      assert.equal(snap.proficientSelected, 'true');
      assert.equal(snap.groups, 1);
      assert.equal(snap.wordsShown[0], 'abandon');
      assert.equal(snap.rows, 5);
      assert.equal(snap.actionText, '移回待复习');
      assert.equal(snap.zhVisibility, 'visible');
      assert.equal(snap.enVisibility, 'visible');
      assert.equal(await evaluate('document.querySelector("#groups").getAttribute("aria-labelledby")'), 'tab-proficient');
      assert.equal(await evaluate('document.querySelector("#progress-label").textContent'), '已熟练 1 / 748 词 · 0%');
      await click('.group-action');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.proficientText), { words: 0, sentences: 0 });
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.equal(snap.toastText, '已将「abandon」移回待复习');
      assert.equal(snap.groups, 0);
      await click('#tab-active');
      assert.match(await liveText(), /已切换到待复习/);
      assert.equal(await evaluate('document.querySelector("#groups").getAttribute("aria-labelledby")'), 'tab-active');
    });

    await record('刷新后偏好与状态保留（遮英文、显示单词、待复习页签）', async () => {
      await click('[data-cover-value="en"]');
      await reload();
      const snap = await pageSnapshot();
      assert.equal(snap.cover, 'en');
      assert.equal(snap.showWord, 'true');
      assert.equal(snap.activeSelected, 'true');
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.equal(snap.wordsShown[0], 'abandon');
      assert.equal(snap.enVisibility, 'hidden');
      assert.equal(snap.zhVisibility, 'visible');
      assert.equal(await evaluate('document.querySelector("#font-level").textContent'), '标准');
      await click('[data-cover-value="none"]');
    });

    await record('导入报告：统计与告警明细可查看，关闭后状态不变', async () => {
      const before = JSON.stringify(await storageState());
      await click('#btn-report');
      let snap = await pageSnapshot();
      assert.equal(snap.reportOpen, true);
      const report = await run(() => ({
        stats: [...document.querySelectorAll('#report-stats .stat-card')].map((card) => ({
          value: card.querySelector('.stat-value').textContent,
          label: card.querySelector('.stat-label').textContent,
        })),
        warningCount: document.querySelector('#report-warning-count').textContent,
        warningItems: document.querySelectorAll('#report-warnings .warning-item').length,
        warningText: document.querySelector('#report-warnings').innerText,
      }));
      assert.equal(report.stats.length, 7);
      assert.ok(report.stats.some((stat) => stat.value === '7,365' && stat.label.includes('flashcards/English')));
      assert.ok(report.stats.some((stat) => stat.value === '748' && stat.label === '导入单词'));
      assert.ok(report.stats.some((stat) => stat.value === '1,628' && stat.label === '导入例句'));
      assert.equal(report.warningCount, '53 条');
      assert.equal(report.warningItems, 53);
      assert.match(report.warningText, /nip\.md/);
      assert.match(report.warningText, /regime\.md/);
      assert.match(report.warningText, /多行卡片/);
      await screenshot('desktop-report-dialog.png');
      await click('#report-dialog .dialog-foot [data-close-dialog]');
      snap = await pageSnapshot();
      assert.equal(snap.reportOpen, false);
      assert.equal(JSON.stringify(await storageState()), before);
    });

    await record('显示单词 + 遮英文：被遮页上的单词与按钮仍位于遮纸之上', async () => {
      await click('[data-cover-value="en"]');
      const info = await run(() => {
        const word = document.querySelector('.group-word');
        const button = document.querySelector('.group-action');
        const wordRect = word.getBoundingClientRect();
        const buttonRect = button.getBoundingClientRect();
        const topWord = document.elementFromPoint(wordRect.left + Math.min(wordRect.width / 2, 24), wordRect.top + wordRect.height / 2);
        const topButton = document.elementFromPoint(buttonRect.left + buttonRect.width / 2, buttonRect.top + buttonRect.height / 2);
        return {
          wordText: word.textContent,
          topWordClass: topWord ? topWord.className : null,
          topButtonClass: topButton ? topButton.className : null,
        };
      });
      assert.equal(info.wordText, 'abandon');
      assert.match(String(info.topWordClass), /group-word/);
      assert.match(String(info.topButtonClass), /group-action/);
      await screenshot('desktop-covered-en-word.png');
      await click('[data-cover-value="none"]');
    });

    await record('阅读字号三档：切换、边界禁用、计算字号与刷新保留', async () => {
      assert.equal(await evaluate('document.querySelector("#notebook").dataset.fontSize'), 'standard');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-zh")).fontSize'), '19px');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-en")).fontSize'), '18.5px');

      await click('#font-inc');
      assert.equal(await evaluate('document.querySelector("#font-level").textContent'), '大');
      assert.equal(await evaluate('document.querySelector("#notebook").dataset.fontSize'), 'large');
      assert.equal(await evaluate('document.querySelector("#font-inc").disabled'), true);
      assert.equal(await evaluate('document.querySelector("#font-dec").disabled'), false);
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-zh")).fontSize'), '22px');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-en")).fontSize'), '21px');
      assert.match(await liveText(), /字号已切换为大/);

      await click('#font-dec');
      assert.equal(await evaluate('document.querySelector("#font-level").textContent'), '标准');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-zh")).fontSize'), '19px');
      await click('#font-dec');
      assert.equal(await evaluate('document.querySelector("#font-level").textContent'), '小');
      assert.equal(await evaluate('document.querySelector("#font-dec").disabled'), true);
      assert.equal(await evaluate('document.querySelector("#font-inc").disabled'), false);
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-zh")).fontSize'), '17px');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-en")).fontSize'), '16.5px');

      await click('#font-inc');
      assert.equal(await evaluate('document.querySelector("#font-level").textContent'), '标准');
      await reload();
      assert.equal(await evaluate('document.querySelector("#font-level").textContent'), '标准');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-zh")).fontSize'), '19px');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".side-en")).fontSize'), '18.5px');
    });

    await record('跳到单词或例句：回车循环匹配、平滑滚动高亮、无结果与 Esc 清理', async () => {
      await run(() => { window.scrollTo(0, 0); return true; });
      await delay(120);
      await setField('#jump-word', 'hope');
      await run(() => { document.querySelector('#jump-word').focus(); return true; });
      await pressKey('Enter', 'Enter', { vk: 13 });
      let snap = await pageSnapshot();
      assert.equal(await evaluate('document.querySelector("#jump-status").hidden'), false);
      assert.equal(await evaluate('document.querySelector("#jump-status").textContent'), '第 1 / 6 个匹配：abandon');
      assert.equal(await evaluate('Boolean(document.querySelector(".word-group.is-target"))'), true);
      assert.equal(await evaluate('document.querySelector(".word-group.is-target .group-word").textContent'), 'abandon');

      await pressKey('Enter', 'Enter', { vk: 13 });
      await delay(300);
      assert.equal(await evaluate('document.querySelector("#jump-status").textContent'), '第 2 / 6 个匹配：bleak');
      assert.equal(await evaluate('document.querySelector(".word-group.is-target .group-word").textContent'), 'bleak');
      let scrollY = await waitScrollAbove(400, 2000);
      assert.ok(scrollY > 400, `跳转应滚动到目标组，scrollY=${scrollY}`);
      await delay(2300);
      assert.equal(await evaluate('Boolean(document.querySelector(".word-group.is-target"))'), false, '高亮应在约 2 秒后消失');

      await pressKey('Escape', 'Escape', { vk: 27 });
      assert.equal(await evaluate('document.querySelector("#jump-word").value'), '');
      assert.equal(await evaluate('document.querySelector("#jump-status").hidden'), true);

      const beforeY = await evaluate('window.scrollY');
      await setField('#jump-word', 'zzzz-not-found');
      await run(() => { document.querySelector('#jump-word').focus(); return true; });
      await pressKey('Enter', 'Enter', { vk: 13 });
      assert.equal(await evaluate('document.querySelector("#jump-status").textContent'), '没有找到匹配的单词或例句');
      assert.equal(await evaluate('document.querySelector("#jump-status").hidden'), false);
      assert.equal(await evaluate('window.scrollY'), beforeY);
      await pressKey('Escape', 'Escape', { vk: 27 });
      assert.equal(await evaluate('document.querySelector("#jump-word").value'), '');
      assert.equal(await evaluate('document.querySelector("#jump-status").hidden'), true);
    });

    await record('随机一组、空页签提示与回到顶部', async () => {
      await run(() => { window.scrollTo(0, 0); document.activeElement?.blur(); return true; });
      await delay(120);
      await click('#tab-proficient');
      const snapEmpty = await pageSnapshot();
      assert.equal(snapEmpty.groups, 0);
      await click('#btn-random');
      assert.match((await pageSnapshot()).toastText, /熟练页签还没有单词/);
      assert.equal((await pageSnapshot()).undoHidden, true);
      await click('#tab-active');

      await click('#btn-random');
      let target = await run(() => {
        const node = document.querySelector('.word-group.is-target');
        return node ? { word: node.querySelector('.group-word')?.textContent || '', count: document.querySelectorAll('.word-group.is-target').length } : null;
      });
      assert.ok(target && target.count === 1, '随机应高亮恰好一组');
      const firstWord = target.word;
      let snap = await pageSnapshot();
      assert.equal(snap.toastHidden, true);
      assert.equal(snap.activeSelected, 'true');
      assert.ok(await evaluate('window.scrollY') >= 0);
      await click('#btn-random');
      target = await run(() => {
        const node = document.querySelector('.word-group.is-target');
        return node ? { word: node.querySelector('.group-word')?.textContent || '', count: document.querySelectorAll('.word-group.is-target').length } : null;
      });
      assert.ok(target && target.count === 1);
      assert.notEqual(target.word, firstWord, '连续随机不应重复同一组');
      await evaluate('window.scrollTo(0, 900)');
      await delay(260);
      const top = await rectOf('#btn-top');
      assert.equal(await evaluate('document.querySelector("#btn-top").hidden'), false);
      assert.ok(top.right <= 1440 && top.bottom <= 1100);
      await click('#btn-top');
      const y = await waitScrollBelow(5, 2500);
      assert.ok(y <= 5, `回到顶部后 scrollY=${y}`);
      assert.equal(await evaluate('document.querySelector("#btn-top").hidden'), true);
    });

    await record('快捷键：遮罩/单词/随机/跳转，输入框与弹窗内不触发', async () => {
      await run(() => { window.scrollTo(0, 0); document.activeElement?.blur(); return true; });
      await delay(120);
      await click('[data-cover-value="none"]');
      if ((await pageSnapshot()).showWord !== 'true') await click('#toggle-word');
      await focusBody();

      await pressKey('2', 'Digit2', { vk: 50 });
      assert.equal((await pageSnapshot()).cover, 'zh');
      assert.match(await liveText(), /已遮住中文/);
      await pressKey('3', 'Digit3', { vk: 51 });
      assert.equal((await pageSnapshot()).cover, 'en');
      assert.match(await liveText(), /已遮住英文/);
      await pressKey('1', 'Digit1', { vk: 49 });
      assert.equal((await pageSnapshot()).cover, 'none');
      assert.match(await liveText(), /已取消遮罩/);

      await pressKey('w', 'KeyW', { vk: 87 });
      assert.equal((await pageSnapshot()).showWord, 'false');
      await pressKey('w', 'KeyW', { vk: 87 });
      assert.equal((await pageSnapshot()).showWord, 'true');

      await pressKey('r', 'KeyR', { vk: 82 });
      assert.equal(await evaluate('Boolean(document.querySelector(".word-group.is-target"))'), true);
      await run(() => { window.scrollTo(0, 0); return true; });
      await delay(120);

      await pressKey('/', 'Slash', { vk: 191 });
      assert.equal(await evaluate('document.activeElement && document.activeElement.id'), 'jump-word');
      await pressKey('2', 'Digit2', { vk: 50, text: '2' });
      assert.equal((await pageSnapshot()).cover, 'none', '在跳转框内输入 2 不应触发遮罩');
      assert.equal(await evaluate('document.querySelector("#jump-word").value'), '2');
      await pressKey('Escape', 'Escape', { vk: 27 });
      await pressKey('Escape', 'Escape', { vk: 27 });

      await click('#btn-manage');
      assert.equal((await pageSnapshot()).cardOpen, true);
      await run(() => { const input = document.querySelector('#card-word'); input.focus(); input.value = ''; return true; });
      await pressKey('w', 'KeyW', { vk: 87, text: 'w' });
      await pressKey('2', 'Digit2', { vk: 50, text: '2' });
      assert.equal((await pageSnapshot()).showWord, 'true');
      assert.equal((await pageSnapshot()).cover, 'none');
      assert.equal(await evaluate('document.querySelector("#card-word").value'), 'w2');
      await click('#card-dialog [data-close-dialog]');
      await delay(150);
      assert.equal((await pageSnapshot()).cardOpen, false);
    });

    await record('新增单词自动补全：输入实时匹配已有单词、高亮、键盘/点选填入与关闭', async () => {
      await click('#btn-create');
      assert.equal(await evaluate('document.activeElement && document.activeElement.id'), 'card-word');
      await setField('#card-word', 'ab');
      const initial = await run(() => {
        const input = document.querySelector('#card-word');
        const list = document.querySelector('#card-word-suggestions');
        const inputRect = input.getBoundingClientRect();
        const listRect = list.getBoundingClientRect();
        const options = [...list.querySelectorAll('.word-suggestion')];
        return {
          listHidden: list.hidden,
          listDisplay: getComputedStyle(list).display,
          expanded: input.getAttribute('aria-expanded'),
          role: input.getAttribute('role'),
          autocomplete: input.getAttribute('aria-autocomplete'),
          controls: input.getAttribute('aria-controls'),
          inputRect: { left: inputRect.left, right: inputRect.right, bottom: inputRect.bottom },
          listRect: { left: listRect.left, right: listRect.right, top: listRect.top, width: listRect.width, height: listRect.height },
          options: options.map((option) => ({
            word: option.querySelector('.suggestion-word').textContent,
            meta: option.querySelector('.suggestion-meta').textContent,
            mark: option.querySelector('.suggestion-match')?.textContent || '',
            id: option.id,
            selected: option.getAttribute('aria-selected'),
            height: option.getBoundingClientRect().height,
          })),
        };
      });
      assert.equal(initial.listHidden, false);
      assert.notEqual(initial.listDisplay, 'none');
      assert.equal(initial.expanded, 'true');
      assert.equal(initial.role, 'combobox');
      assert.equal(initial.autocomplete, 'list');
      assert.equal(initial.controls, 'card-word-suggestions');
      assert.ok(initial.options.length >= 1 && initial.options.length <= 8, `建议数量=${initial.options.length}`);
      assert.ok(initial.options.every((option) => option.word.toLowerCase().includes('ab')));
      assert.ok(initial.options[0].word.toLowerCase().startsWith('ab'));
      assert.equal(initial.options[0].mark.toLowerCase(), 'ab');
      assert.match(initial.options[0].meta, /句/);
      assert.ok(initial.options.every((option) => option.selected === 'false'));
      assert.ok(initial.options.every((option) => option.height >= 30));
      assert.ok(Math.abs(initial.listRect.left - initial.inputRect.left) <= 1);
      assert.ok(Math.abs(initial.listRect.width - (initial.inputRect.right - initial.inputRect.left)) <= 2);
      assert.ok(initial.listRect.top >= initial.inputRect.bottom, '下拉框应位于输入框下方');
      const clickedWord = initial.options[0].word;
      const firstOptionPoint = await run(() => {
        const rect = document.querySelector('.word-suggestion').getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await clickAt(firstOptionPoint.x, firstOptionPoint.y);
      let state = await run(() => ({
        value: document.querySelector('#card-word').value,
        listHidden: document.querySelector('#card-word-suggestions').hidden,
        expanded: document.querySelector('#card-word').getAttribute('aria-expanded'),
        activeId: document.activeElement && document.activeElement.id,
        live: document.querySelector('#sr-status').textContent,
      }));
      assert.equal(state.value, clickedWord);
      assert.equal(state.listHidden, true);
      assert.equal(state.expanded, 'false');
      assert.equal(state.activeId, 'card-word');
      assert.match(state.live, /已填入已有单词/);
      assert.ok(state.live.includes(clickedWord));

      await setField('#card-word', 'ab');
      const keyboardWords = await run(() => [...document.querySelectorAll('.word-suggestion .suggestion-word')].map((node) => node.textContent));
      assert.ok(keyboardWords.length >= 2);
      assert.equal(keyboardWords[0], clickedWord);
      await pressKey('ArrowDown', 'ArrowDown', { vk: 40 });
      let active = await run(() => {
        const options = [...document.querySelectorAll('.word-suggestion')];
        return {
          activeIndex: options.findIndex((option) => option.classList.contains('is-active')),
          selected: options.map((option) => option.getAttribute('aria-selected')),
          activeDescendant: document.querySelector('#card-word').getAttribute('aria-activedescendant'),
          value: document.querySelector('#card-word').value,
        };
      });
      assert.equal(active.activeIndex, 0);
      assert.equal(active.selected[0], 'true');
      assert.equal(active.activeDescendant, 'card-word-option-0');
      assert.equal(active.value, 'ab', '移动高亮不应改写输入');
      await pressKey('ArrowDown', 'ArrowDown', { vk: 40 });
      await pressKey('ArrowUp', 'ArrowUp', { vk: 38 });
      active = await run(() => ({
        activeIndex: [...document.querySelectorAll('.word-suggestion')].findIndex((option) => option.classList.contains('is-active')),
        activeDescendant: document.querySelector('#card-word').getAttribute('aria-activedescendant'),
      }));
      assert.equal(active.activeIndex, 0);
      assert.equal(active.activeDescendant, 'card-word-option-0');
      await pressKey('Enter', 'Enter', { vk: 13 });
      state = await run(() => ({
        value: document.querySelector('#card-word').value,
        listHidden: document.querySelector('#card-word-suggestions').hidden,
        expanded: document.querySelector('#card-word').getAttribute('aria-expanded'),
        cardOpen: document.querySelector('#card-dialog').open,
      }));
      assert.equal(state.value, keyboardWords[0]);
      assert.equal(state.listHidden, true);
      assert.equal(state.expanded, 'false');
      assert.equal(state.cardOpen, true);

      await setField('#card-word', 'ab');
      assert.equal(await evaluate('document.querySelector("#card-word-suggestions").hidden'), false);
      await pressKey('Escape', 'Escape', { vk: 27 });
      state = await run(() => ({
        value: document.querySelector('#card-word').value,
        listHidden: document.querySelector('#card-word-suggestions').hidden,
        cardOpen: document.querySelector('#card-dialog').open,
      }));
      assert.equal(state.value, 'ab');
      assert.equal(state.listHidden, true);
      assert.equal(state.cardOpen, true, 'Esc 先关闭下拉框，不应关闭闪卡弹窗');

      await setField('#card-word', 'ab');
      const titlePoint = await run(() => {
        const rect = document.querySelector('#card-form-title').getBoundingClientRect();
        return { x: rect.left + Math.min(rect.width / 2, 30), y: rect.top + rect.height / 2 };
      });
      await clickAt(titlePoint.x, titlePoint.y);
      assert.equal(await evaluate('document.querySelector("#card-word-suggestions").hidden'), true, '点击外部应关闭下拉框');
      assert.equal(await evaluate('document.querySelector("#card-dialog").open'), true);

      await setField('#card-word', 'zzzz');
      state = await run(() => ({
        listHidden: document.querySelector('#card-word-suggestions').hidden,
        expanded: document.querySelector('#card-word').getAttribute('aria-expanded'),
      }));
      assert.equal(state.listHidden, true);
      assert.equal(state.expanded, 'false');
      await click('#card-dialog [data-close-dialog]');
      await delay(160);
      assert.equal((await pageSnapshot()).cardOpen, false);
    });

    await record('宽屏吸顶顶栏：滚动后仍可真实点击遮罩、截图、回到顶部', async () => {
      await run(() => { window.scrollTo(0, 0); return true; });
      await delay(150);
      assert.equal(await evaluate('document.querySelector(".topbar").classList.contains("is-stuck")'), false);
      await evaluate('window.scrollTo(0, 900)');
      await delay(300);
      const stuck = await run(() => {
        const bar = document.querySelector('.topbar');
        const rect = bar.getBoundingClientRect();
        const zh = document.querySelector('[data-cover-value="zh"]').getBoundingClientRect();
        const none = document.querySelector('[data-cover-value="none"]').getBoundingClientRect();
        return {
          isStuck: bar.classList.contains('is-stuck'),
          top: rect.top,
          zh: { x: zh.left + zh.width / 2, y: zh.top + zh.height / 2, width: zh.width, height: zh.height },
          none: { x: none.left + none.width / 2, y: none.top + none.height / 2 },
          btnTopHidden: document.querySelector('#btn-top').hidden,
          scrollY: window.scrollY,
        };
      });
      assert.ok(stuck.scrollY > 500, `scrollY=${stuck.scrollY}`);
      assert.equal(stuck.isStuck, true);
      assert.ok(Math.abs(stuck.top) <= 1, `吸顶 top=${stuck.top}`);
      assert.equal(stuck.btnTopHidden, false);
      assert.ok(stuck.zh.y > 0 && stuck.zh.y < 130, '吸顶遮罩按钮应位于视口顶部');
      await screenshot('desktop-sticky-toolbar.png');
      await clickAt(stuck.zh.x, stuck.zh.y);
      assert.equal((await pageSnapshot()).cover, 'zh');
      assert.match(await liveText(), /已遮住中文/);
      const noneRect = await rectOf('[data-cover-value="none"]');
      await clickAt(noneRect.x, noneRect.y);
      assert.equal((await pageSnapshot()).cover, 'none');
      await click('#btn-top');
      const y = await waitScrollBelow(5, 2800);
      assert.ok(y <= 5, `回到顶部后 scrollY=${y}`);
      assert.equal(await evaluate('document.querySelector("#btn-top").hidden'), true);
      assert.equal(await evaluate('document.querySelector(".topbar").classList.contains("is-stuck")'), false);
    });

    await record('悬浮 CRUD 按钮：新增/管理常驻右下、滚动后仍可真实点击、顶部归入同组', async () => {
      await run(() => { window.scrollTo(0, 0); return true; });
      await delay(180);
      const layout = await run(() => {
        const rect = (sel) => {
          const element = document.querySelector(sel);
          if (!element) return null;
          const r = element.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          dock: rect('#fab-dock'),
          add: rect('#fab-add'),
          manage: rect('#fab-manage'),
          topHidden: document.querySelector('#btn-top').hidden,
          addText: document.querySelector('#fab-add')?.textContent.trim(),
          manageText: document.querySelector('#fab-manage')?.textContent.trim(),
          addLabel: document.querySelector('#fab-add')?.getAttribute('aria-label'),
          manageLabel: document.querySelector('#fab-manage')?.getAttribute('aria-label'),
        };
      });
      assert.ok(layout.dock && layout.add && layout.manage, '应存在悬浮快捷按钮组');
      assert.equal(layout.topHidden, true);
      assert.match(layout.addText, /新增/);
      assert.match(layout.manageText, /管理/);
      assert.match(layout.addLabel, /新增闪卡/);
      assert.match(layout.manageLabel, /编辑|删除/);
      for (const rect of [layout.add, layout.manage]) {
        assert.ok(rect.left >= 0 && rect.right <= 1440 && rect.top >= 0 && rect.bottom <= 1100, JSON.stringify(rect));
        assert.ok(rect.height >= 44, JSON.stringify(rect));
      }
      assert.ok(layout.add.right > 1350 && layout.manage.right > 1350, '悬浮按钮应贴近右下角');
      assert.ok(layout.add.top >= layout.manage.bottom, '新增按钮应在管理按钮下方');
      const addPoint = { x: (layout.add.left + layout.add.right) / 2, y: (layout.add.top + layout.add.bottom) / 2 };
      const managePoint = { x: (layout.manage.left + layout.manage.right) / 2, y: (layout.manage.top + layout.manage.bottom) / 2 };

      await clickAt(addPoint.x, addPoint.y);
      assert.equal((await pageSnapshot()).cardOpen, true);
      assert.equal(await evaluate('document.querySelector("#card-form-title").textContent'), '新增闪卡');
      assert.equal(await evaluate('document.activeElement && document.activeElement.id'), 'card-word');
      await click('#card-dialog [data-close-dialog]');
      await delay(160);
      assert.equal((await pageSnapshot()).cardOpen, false);

      await clickAt(managePoint.x, managePoint.y);
      assert.equal((await pageSnapshot()).cardOpen, true);
      assert.equal(await evaluate('document.activeElement && document.activeElement.id'), 'card-search');
      await click('#card-dialog [data-close-dialog]');
      await delay(160);
      assert.equal((await pageSnapshot()).cardOpen, false);

      await evaluate('window.scrollTo(0, 900)');
      await delay(300);
      const scrolled = await run(() => {
        const rect = (sel) => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const add = rect('#fab-add');
        const manage = rect('#fab-manage');
        const top = rect('#btn-top');
        const hit = (r) => {
          const el = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
          return el ? (el.closest('.fab-btn')?.id || el.id || el.className) : '';
        };
        return {
          add,
          manage,
          top,
          topHidden: document.querySelector('#btn-top').hidden,
          addHit: hit(add),
          manageHit: hit(manage),
          topHit: hit(top),
          scrollY: window.scrollY,
          groups: document.querySelectorAll('#groups .word-group').length,
        };
      });
      assert.ok(scrolled.scrollY > 500);
      assert.equal(scrolled.groups, 748);
      assert.equal(scrolled.topHidden, false);
      for (const rect of [scrolled.add, scrolled.manage, scrolled.top]) {
        assert.ok(rect.left >= 0 && rect.right <= 1440 && rect.top >= 0 && rect.bottom <= 1100, JSON.stringify(rect));
      }
      assert.ok(scrolled.top.bottom <= scrolled.manage.top, '顶部按钮应在管理按钮上方');
      assert.equal(scrolled.addHit, 'fab-add');
      assert.equal(scrolled.manageHit, 'fab-manage');
      assert.equal(scrolled.topHit, 'btn-top');
      await screenshot('desktop-floating-actions.png');
      const scrolledAdd = { x: (scrolled.add.left + scrolled.add.right) / 2, y: (scrolled.add.top + scrolled.add.bottom) / 2 };
      await clickAt(scrolledAdd.x, scrolledAdd.y);
      assert.equal((await pageSnapshot()).cardOpen, true);
      assert.equal(await evaluate('document.querySelector("#card-form-title").textContent'), '新增闪卡');
      await click('#card-dialog [data-close-dialog]');
      await delay(160);
      await click('#btn-top');
      const y = await waitScrollBelow(5, 2800);
      assert.ok(y <= 5, `回到顶部后 scrollY=${y}`);
      assert.deepEqual(parseCount((await pageSnapshot()).activeText), { words: 748, sentences: 1628 });
    });

    /* ============ Grouped management + undo ============ */

    await record('管理闪卡：按词分组默认折叠，每条只出现一次组头；展开/收起与全部展开/收起', async () => {
      await click('#btn-create');
      let snap = await pageSnapshot();
      assert.equal(snap.cardOpen, true);
      assert.equal(await evaluate('document.activeElement && document.activeElement.id'), 'card-word');
      assert.equal(await countText(), '共 748 词 · 1628 句');
      const align = await run(() => {
        const rect = (sel) => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, height: r.height };
        };
        return {
          zhLabel: rect('label[for="card-zh"]'),
          enLabel: rect('label[for="card-en"]'),
          zh: rect('#card-zh'),
          en: rect('#card-en'),
        };
      });
      assert.ok(Math.abs(align.zhLabel.top - align.enLabel.top) <= 1, `中英文例句标签上下不齐：${JSON.stringify(align)}`);
      assert.ok(Math.abs(align.zh.top - align.en.top) <= 1, `中英文例句输入框顶部不齐：${JSON.stringify(align)}`);
      assert.ok(Math.abs(align.zh.bottom - align.en.bottom) <= 1, `中英文例句输入框底部不齐：${JSON.stringify(align)}`);
      const initial = await run(() => {
        const first = document.querySelector('#card-list .card-group');
        return {
          groups: document.querySelectorAll('#card-list .card-group').length,
          rows: document.querySelectorAll('#card-list .pair-row').length,
          word: first.querySelector('.card-word').textContent,
          count: first.querySelector('.group-count').textContent,
          pills: [...first.querySelectorAll('.group-pills .pill')].map((pill) => pill.textContent),
          expanded: first.querySelector('.group-toggle').getAttribute('aria-expanded'),
          toggleAll: document.querySelector('#card-toggle-all').textContent,
          toggleAllDisabled: document.querySelector('#card-toggle-all').disabled,
          undoHidden: document.querySelector('#card-form-undo').hidden,
          words: [...document.querySelectorAll('#card-list .card-word')].length,
          wordSetSize: new Set([...document.querySelectorAll('#card-list .card-word')].map((node) => node.textContent)).size,
        };
      });
      assert.equal(initial.groups, 748);
      assert.equal(initial.rows, 0);
      assert.equal(initial.word, 'abandon');
      assert.equal(initial.count, '5 句');
      assert.deepEqual(initial.pills, ['导入', '待复习']);
      assert.equal(initial.expanded, 'false');
      assert.equal(initial.toggleAll, '全部展开');
      assert.equal(initial.toggleAllDisabled, false);
      assert.equal(initial.undoHidden, true);
      assert.equal(initial.words, 748);
      assert.equal(initial.wordSetSize, 748, '每个单词只应出现一次组头');

      await click('.card-group[data-group-key="abandon"] .group-toggle');
      const expanded = await run(() => {
        const group = document.querySelector('.card-group[data-group-key="abandon"]');
        return {
          isExpanded: group.classList.contains('is-expanded'),
          aria: group.querySelector('.group-toggle').getAttribute('aria-expanded'),
          rows: group.querySelectorAll('.pair-row').length,
          sources: group.querySelectorAll('.pair-source').length,
          globalRows: document.querySelectorAll('#card-list .pair-row').length,
        };
      });
      assert.deepEqual(expanded, { isExpanded: true, aria: 'true', rows: 5, sources: 0, globalRows: 5 });
      await click('.card-group[data-group-key="abandon"] .group-toggle');
      assert.equal(await evaluate('document.querySelectorAll("#card-list .pair-row").length'), 0);

      await click('#card-toggle-all');
      assert.equal(await evaluate('document.querySelectorAll("#card-list .pair-row").length'), 1628);
      assert.equal(await evaluate('document.querySelector("#card-toggle-all").textContent'), '全部收起');
      await click('#card-toggle-all');
      assert.equal(await evaluate('document.querySelectorAll("#card-list .pair-row").length'), 0);
      assert.equal(await evaluate('document.querySelector("#card-toggle-all").textContent'), '全部展开');

      await click('.card-group[data-group-key="abandon"] .group-add');
      const addState = await formState();
      assert.equal(addState.word, 'abandon');
      assert.equal(addState.feedbackHidden, false);
      assert.equal(addState.feedbackNeutral, true);
      assert.match(addState.feedbackText, /已为「abandon」预填单词/);
      assert.equal(addState.undoHidden, true);
      assert.equal(await evaluate('document.activeElement && document.activeElement.id'), 'card-zh');
      await click('#card-clear');
      const cleared = await formState();
      assert.equal(cleared.word, '');
      assert.equal(cleared.feedbackHidden, true);
    });

    await record('新增闪卡：保存后展开目标组、清空搜索、反馈可撤销；撤销后再新增', async () => {
      await fillCardForm('Quokka', '短尾矮袋鼠很友好', 'The quokka is friendly.');
      await click('#card-submit');
      let state = await formState();
      assert.equal(state.errorHidden, true);
      assert.equal(state.feedbackHidden, false);
      assert.equal(state.feedbackText, '已加入「Quokka」· 位于待复习');
      assert.equal(state.undoHidden, false);
      assert.equal(state.word, '');
      assert.equal(state.zh, '');
      assert.equal(state.en, '');
      assert.equal(state.search, '');
      assert.equal(await countText(), '共 749 词 · 1629 句');
      const added = await run(() => {
        const group = document.querySelector('.card-group[data-group-key="quokka"]');
        return group ? {
          word: group.querySelector('.card-word').textContent,
          count: group.querySelector('.group-count').textContent,
          pills: [...group.querySelectorAll('.group-pills .pill')].map((pill) => pill.textContent),
          expanded: group.classList.contains('is-expanded'),
          aria: group.querySelector('.group-toggle').getAttribute('aria-expanded'),
          rows: group.querySelectorAll('.pair-row').length,
          zh: group.querySelector('.pair-zh').textContent,
          en: group.querySelector('.pair-en').textContent,
        } : null;
      });
      assert.deepEqual(added, {
        word: 'Quokka', count: '1 句', pills: ['自制', '待复习'], expanded: true, aria: 'true', rows: 1,
        zh: '短尾矮袋鼠很友好', en: 'The quokka is friendly.',
      });
      let snap = await pageSnapshot();
      assert.equal(snap.cardOpen, true);
      assert.deepEqual(parseCount(snap.activeText), { words: 749, sentences: 1629 });
      assert.equal(await evaluate('document.querySelector("#progress-label").textContent'), '已熟练 0 / 749 词 · 0%');

      await click('#card-form-undo');
      state = await formState();
      assert.equal(state.feedbackText, '已撤销上一步操作。');
      assert.equal(state.feedbackNeutral, true);
      assert.equal(state.undoHidden, true);
      assert.equal(await countText(), '共 748 词 · 1628 句');
      assert.equal(await evaluate('Boolean(document.querySelector(".card-group[data-group-key=\\"quokka\\"]"))'), false);
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });

      await fillCardForm('Quokka', '短尾矮袋鼠很友好', 'The quokka is friendly.');
      await click('#card-submit');
      assert.equal(await countText(), '共 749 词 · 1629 句');
      assert.equal((await formState()).undoHidden, false);
    });

    await record('制作闪卡：重复句被拒绝、保留输入；同词多行例句追加到同组', async () => {
      await fillCardForm('Quokka', ' 短尾矮袋鼠很友好 ', 'The   quokka is friendly.');
      await click('#card-submit');
      let state = await formState();
      assert.equal(state.errorHidden, false);
      assert.match(state.errorText, /重复/);
      assert.equal(state.feedbackHidden, true);
      assert.equal(state.undoHidden, true);
      assert.equal(state.zh, ' 短尾矮袋鼠很友好 ');
      assert.equal(await countText(), '共 749 词 · 1629 句');

      await fillCardForm('quokka', '短尾矮袋鼠\n喜欢微笑', 'The quokka smiles.\nIt looks happy.');
      await click('#card-submit');
      state = await formState();
      assert.equal(state.errorHidden, true);
      assert.equal(state.feedbackText, '已加入「Quokka」· 位于待复习');
      assert.equal(state.undoHidden, false);
      assert.equal(await countText(), '共 749 词 · 1630 句');
      const group = await run(() => {
        const node = document.querySelector('.card-group[data-group-key="quokka"]');
        return {
          count: node.querySelector('.group-count').textContent,
          pills: [...node.querySelectorAll('.group-pills .pill')].map((pill) => pill.textContent),
          rows: node.querySelectorAll('.pair-row').length,
          rowPills: node.querySelectorAll('.pair-source').length,
          en: [...node.querySelectorAll('.pair-en')].map((el) => el.textContent),
          zh: [...node.querySelectorAll('.pair-zh')].map((el) => el.textContent),
          whiteSpace: getComputedStyle(node.querySelector('.pair-en')).whiteSpace,
          wordsOnPage: document.querySelectorAll('#card-list .card-word').length,
        };
      });
      assert.equal(group.count, '2 句');
      assert.deepEqual(group.pills, ['自制', '待复习']);
      assert.equal(group.rows, 2);
      assert.equal(group.rowPills, 0, '单一来源组内不应重复标注每句来源');
      assert.deepEqual(group.en, ['The quokka is friendly.', 'The quokka smiles.\nIt looks happy.']);
      assert.deepEqual(group.zh, ['短尾矮袋鼠很友好', '短尾矮袋鼠\n喜欢微笑']);
      assert.equal(group.whiteSpace, 'pre-wrap');
      assert.equal(group.wordsOnPage, 749);
      assert.deepEqual(parseCount((await pageSnapshot()).activeText), { words: 749, sentences: 1630 });
    });

    await record('管理闪卡搜索：中文/英文命中整组自动展开、计数正确、清空恢复', async () => {
      await setField('#card-search', '矮袋鼠');
      assert.equal(await countText(), '共 749 词 · 1630 句 · 找到 1 词 / 2 句');
      let view = await run(() => ({
        groups: document.querySelectorAll('#card-list .card-group').length,
        rows: document.querySelectorAll('#card-list .pair-row').length,
        word: document.querySelector('#card-list .card-group .card-word')?.textContent,
        allInOneGroup: document.querySelectorAll('#card-list .card-group .pair-row').length === 2,
        expanded: document.querySelector('#card-list .card-group')?.classList.contains('is-expanded'),
        toggleAll: document.querySelector('#card-toggle-all').textContent,
      }));
      assert.deepEqual(view, { groups: 1, rows: 2, word: 'Quokka', allInOneGroup: true, expanded: true, toggleAll: '全部收起' });
      await screenshot('desktop-manage-dialog.png');

      await setField('#card-search', 'THE QUOKKA SMILES');
      assert.equal(await countText(), '共 749 词 · 1630 句 · 找到 1 词 / 2 句');
      assert.equal(await evaluate('document.querySelectorAll("#card-list .pair-row").length'), 2);

      await click('#card-search-clear');
      assert.equal(await evaluate('document.querySelector("#card-search").value'), '');
      assert.equal(await countText(), '共 749 词 · 1630 句');
      assert.equal(await evaluate('document.querySelectorAll("#card-list .card-group").length'), 749);
      assert.equal(await evaluate('document.querySelectorAll("#card-list .pair-row").length'), 2);
      assert.equal(await evaluate('Boolean(document.querySelector(".card-group[data-group-key=\\"quokka\\"].is-expanded"))'), true);
    });

    await record('编辑自制闪卡：回填与行高亮、保存后更新、撤销恢复、再次保存', async () => {
      await run(() => {
        const row = [...document.querySelectorAll('.card-group[data-group-key="quokka"] .pair-row')].find((node) => node.querySelector('.pair-en').textContent.includes('friendly'));
        if (!row) throw new Error('找不到 Quokka 自制句对');
        row.querySelector('.pair-edit').click();
        return true;
      });
      await delay(140);
      assert.equal(await evaluate('document.querySelector("#card-form-title").textContent'), '编辑闪卡');
      assert.match(await evaluate('document.querySelector("#card-edit-badge").textContent'), /正在编辑：Quokka · 自制/);
      assert.equal(await evaluate('document.querySelector("#card-submit").textContent'), '保存修改');
      assert.equal(await evaluate('document.querySelector("#card-cancel-edit").hidden'), false);
      assert.equal(await evaluate('document.querySelector("#card-word").value'), 'Quokka');
      assert.equal(await evaluate('document.querySelector("#card-zh").value'), '短尾矮袋鼠很友好');
      assert.equal(await evaluate('document.querySelector("#card-list .pair-row.is-editing").textContent.includes("friendly")'), true);

      await setField('#card-zh', '短尾矮袋鼠很友好（已改）');
      await click('#card-submit');
      let state = await formState();
      assert.equal(state.feedbackText, '已保存修改：「Quokka」');
      assert.equal(state.undoHidden, false);
      assert.equal(state.title, '新增闪卡');
      assert.equal(state.submit, '收进本子');
      let edited = await run(() => {
        const row = [...document.querySelectorAll('.card-group[data-group-key="quokka"] .pair-row')].find((node) => node.querySelector('.pair-en').textContent.includes('friendly'));
        return { zh: row.querySelector('.pair-zh').textContent, en: row.querySelector('.pair-en').textContent };
      });
      assert.deepEqual(edited, { zh: '短尾矮袋鼠很友好（已改）', en: 'The quokka is friendly.' });
      assert.equal(await countText(), '共 749 词 · 1630 句');

      await click('#card-form-undo');
      state = await formState();
      assert.equal(state.feedbackText, '已撤销上一步操作。');
      assert.equal(state.feedbackNeutral, true);
      assert.equal(state.undoHidden, true);
      edited = await run(() => {
        const row = [...document.querySelectorAll('.card-group[data-group-key="quokka"] .pair-row')].find((node) => node.querySelector('.pair-en').textContent.includes('friendly'));
        return { zh: row.querySelector('.pair-zh').textContent, en: row.querySelector('.pair-en').textContent };
      });
      assert.deepEqual(edited, { zh: '短尾矮袋鼠很友好', en: 'The quokka is friendly.' });

      await run(() => {
        const row = [...document.querySelectorAll('.card-group[data-group-key="quokka"] .pair-row')].find((node) => node.querySelector('.pair-en').textContent.includes('friendly'));
        row.querySelector('.pair-edit').click();
        return true;
      });
      await delay(140);
      await setField('#card-zh', '短尾矮袋鼠很友好（已改）');
      await click('#card-submit');
      assert.equal((await formState()).feedbackText, '已保存修改：「Quokka」');
      edited = await run(() => {
        const row = [...document.querySelectorAll('.card-group[data-group-key="quokka"] .pair-row')].find((node) => node.querySelector('.pair-en').textContent.includes('friendly'));
        return row.querySelector('.pair-zh').textContent;
      });
      assert.equal(edited, '短尾矮袋鼠很友好（已改）');
    });

    await record('编辑导入例句并改单词：整组搜索、保存后清空搜索并展开目标组', async () => {
      await setField('#card-search', 'She abandoned hope');
      assert.equal(await countText(), '共 749 词 · 1630 句 · 找到 1 词 / 5 句');
      const before = await run(() => {
        const group = document.querySelector('#card-list .card-group');
        return {
          key: group.dataset.groupKey,
          word: group.querySelector('.card-word').textContent,
          pills: [...group.querySelectorAll('.group-pills .pill')].map((pill) => pill.textContent),
          rows: group.querySelectorAll('.pair-row').length,
          rowPills: group.querySelectorAll('.pair-source').length,
        };
      });
      assert.deepEqual(before, { key: 'abandon', word: 'abandon', pills: ['导入', '待复习'], rows: 5, rowPills: 0 });
      await run(() => {
        const row = [...document.querySelectorAll('#card-list .pair-row')].find((node) => node.querySelector('.pair-en').textContent.includes('She abandoned hope'));
        if (!row) throw new Error('找不到待编辑的导入例句');
        row.querySelector('.pair-edit').click();
        return true;
      });
      await delay(140);
      assert.match(await evaluate('document.querySelector("#card-edit-badge").textContent'), /正在编辑：abandon · 导入/);
      await fillCardForm('Aboard', '登机带来的希望', 'Aboard hope');
      await click('#card-submit');
      let state = await formState();
      assert.equal(state.feedbackText, '已保存修改：「aboard」');
      assert.equal(state.undoHidden, false);
      assert.equal(state.search, '');
      assert.equal(await countText(), '共 749 词 · 1630 句');
      const afterSave = await run(() => {
        const getGroup = (key) => {
          const node = document.querySelector(`.card-group[data-group-key="${key}"]`);
          return node ? {
            expanded: node.classList.contains('is-expanded'),
            count: node.querySelector('.group-count').textContent,
            rows: node.querySelectorAll('.pair-row').length,
            en: [...node.querySelectorAll('.pair-en')].map((el) => el.textContent),
            pills: [...node.querySelectorAll('.group-pills .pill')].map((pill) => pill.textContent),
          } : null;
        };
        return { abandon: getGroup('abandon'), aboard: getGroup('aboard') };
      });
      assert.equal(afterSave.abandon.count, '4 句');
      assert.equal(afterSave.abandon.rows, 4);
      assert.equal(afterSave.abandon.en.includes('She abandoned hope of any reconciliation'), false);
      assert.equal(afterSave.aboard.expanded, true);
      assert.equal(afterSave.aboard.count, '3 句');
      assert.deepEqual(afterSave.aboard.en, ['We went aboard', 'He wass already aboard the plane', 'Aboard hope']);
      assert.deepEqual(afterSave.aboard.pills, ['导入', '待复习']);

      await setField('#card-search', 'Aboard hope');
      assert.equal(await countText(), '共 749 词 · 1630 句 · 找到 1 词 / 3 句');
      const searched = await run(() => {
        const group = document.querySelector('#card-list .card-group');
        return {
          groups: document.querySelectorAll('#card-list .card-group').length,
          key: group.dataset.groupKey,
          word: group.querySelector('.card-word').textContent,
          rows: group.querySelectorAll('.pair-row').length,
          zh: [...group.querySelectorAll('.pair-zh')].map((el) => el.textContent),
          en: [...group.querySelectorAll('.pair-en')].map((el) => el.textContent),
        };
      });
      assert.equal(searched.groups, 1);
      assert.equal(searched.key, 'aboard');
      assert.equal(searched.word, 'aboard');
      assert.equal(searched.rows, 3);
      assert.ok(searched.en.includes('Aboard hope'));
      assert.ok(searched.zh.includes('登机带来的希望'));
      assert.deepEqual(parseCount((await pageSnapshot()).activeText), { words: 749, sentences: 1630 });
    });

    await record('删除导入例句（本机隐藏）与撤销：整组变化、查询保留、确认提示明确', async () => {
      const dialogsBefore = dialogLog.length;
      await run(() => {
        const row = [...document.querySelectorAll('#card-list .pair-row')].find((node) => node.querySelector('.pair-en').textContent === 'Aboard hope');
        if (!row) throw new Error('找不到 Aboard hope 行');
        row.querySelector('.pair-delete').click();
        return true;
      });
      await delay(160);
      assert.equal(dialogLog.length, dialogsBefore + 1);
      assert.match(dialogLog[dialogLog.length - 1].message, /不会改动 Obsidian/);
      let state = await formState();
      assert.equal(await evaluate('document.querySelector("#card-list-notice").hidden'), false);
      assert.match(await evaluate('document.querySelector("#card-list-notice-text").textContent'), /已删除这条例句/);
      assert.equal(await evaluate('document.querySelector("#card-list-undo").hidden'), false);
      assert.equal(state.feedbackHidden, true);
      assert.equal(await countText(), '共 749 词 · 1629 句 · 找到 0 词 / 0 句');
      assert.match(await evaluate('document.querySelector("#card-list .empty-list").textContent'), /没有找到匹配的单词或例句/);
      let stored = await storageState();
      assert.equal(stored.deletedImported.length, 1);

      await click('#card-list-undo');
      assert.equal(await evaluate('document.querySelector("#card-list-notice").hidden'), true);
      state = await formState();
      assert.equal(state.feedbackText, '已撤销删除。');
      assert.equal(state.feedbackNeutral, true);
      assert.equal(await countText(), '共 749 词 · 1630 句 · 找到 1 词 / 3 句');
      assert.equal(await evaluate('document.querySelector("#card-search").value'), 'Aboard hope');
      const restored = await run(() => {
        const group = document.querySelector('#card-list .card-group');
        return {
          key: group.dataset.groupKey,
          rows: group.querySelectorAll('.pair-row').length,
          en: [...group.querySelectorAll('.pair-en')].map((el) => el.textContent),
          expanded: group.classList.contains('is-expanded'),
        };
      });
      assert.equal(restored.key, 'aboard');
      assert.equal(restored.rows, 3);
      assert.ok(restored.en.includes('Aboard hope'));
      assert.equal(restored.expanded, true);
      stored = await storageState();
      assert.equal(stored.deletedImported.length, 0);
      assert.equal(Object.keys(stored.importEdits).length, 1);
    });

    await record('删除自制句与撤销，删完最后一句后整词组消失、主界面同步', async () => {
      await setField('#card-search', 'Quokka');
      assert.equal(await countText(), '共 749 词 · 1630 句 · 找到 1 词 / 2 句');
      const deleteSecond = () => run(() => {
        const row = [...document.querySelectorAll('.card-group[data-group-key="quokka"] .pair-row')].find((node) => node.querySelector('.pair-en').textContent.includes('It looks happy.'));
        if (!row) throw new Error('找不到第二张 Quokka 句对');
        row.querySelector('.pair-delete').click();
        return true;
      });
      await deleteSecond();
      await delay(160);
      assert.equal(await countText(), '共 749 词 · 1629 句 · 找到 1 词 / 1 句');
      assert.match(await evaluate('document.querySelector("#card-list-notice-text").textContent'), /已删除这条例句/);
      await click('#card-list-undo');
      assert.equal(await countText(), '共 749 词 · 1630 句 · 找到 1 词 / 2 句');
      assert.equal(await evaluate('document.querySelectorAll(".card-group[data-group-key=\\"quokka\\"] .pair-row").length'), 2);
      await deleteSecond();
      await delay(160);
      assert.equal(await countText(), '共 749 词 · 1629 句 · 找到 1 词 / 1 句');
      await click('#card-list .card-group[data-group-key="quokka"] .pair-delete');
      await delay(160);
      assert.equal(await countText(), '共 748 词 · 1628 句 · 找到 0 词 / 0 句');
      assert.match(await evaluate('document.querySelector("#card-list .empty-list").textContent'), /没有找到匹配的单词或例句/);
      let snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 0, sentences: 0 });
      assert.equal(await evaluate('document.querySelector("#progress-label").textContent'), '已熟练 0 / 748 词 · 0%');

      await click('#card-search-clear');
      assert.equal(await countText(), '共 748 词 · 1628 句');
      const all = await run(() => ({
        groups: document.querySelectorAll('#card-list .card-group').length,
        hasQuokka: [...document.querySelectorAll('#card-list .card-word')].some((node) => node.textContent === 'Quokka'),
        aboardRows: document.querySelectorAll('.card-group[data-group-key="aboard"] .pair-row').length,
      }));
      assert.deepEqual(all, { groups: 748, hasQuokka: false, aboardRows: 3 });
      await click('#card-dialog .dialog-foot [data-close-dialog]');
      snap = await pageSnapshot();
      assert.equal(snap.cardOpen, false);
      assert.equal(snap.groups, 748);
      const grouped = await run(() => {
        const result = {};
        for (const group of document.querySelectorAll('#groups .word-group')) {
          const word = group.querySelector('.group-word')?.textContent || '';
          if (['abandon', 'aboard', 'Quokka', 'quokka'].includes(word)) {
            result[word] = [...group.querySelectorAll('.side-en')].map((cell) => cell.textContent);
          }
        }
        return result;
      });
      assert.equal('Quokka' in grouped, false);
      assert.equal('quokka' in grouped, false);
      assert.equal(grouped.abandon.length, 4);
      assert.equal(grouped.aboard.length, 3);
      assert.ok(grouped.aboard.includes('Aboard hope'));
      assert.ok(grouped.aboard.includes('We went aboard'));
      assert.equal(grouped.abandon.includes('Aboard hope'), false);
    });

    await record('刷新后 CRUD 与显示单词偏好保留', async () => {
      await reload();
      const snap = await pageSnapshot();
      assert.equal(snap.showWord, 'true');
      assert.equal(snap.cover, 'none');
      assert.equal(await evaluate('document.querySelector("#notebook").dataset.fontSize'), 'standard');
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      const grouped = await run(() => {
        const aboard = [...document.querySelectorAll('#groups .word-group')].find((group) => group.querySelector('.group-word')?.textContent === 'aboard');
        if (!aboard) return null;
        return {
          en: [...aboard.querySelectorAll('.side-en')].map((cell) => cell.textContent),
          zh: [...aboard.querySelectorAll('.side-zh')].map((cell) => cell.textContent),
        };
      });
      assert.deepEqual(grouped.en, ['We went aboard', 'He wass already aboard the plane', 'Aboard hope']);
      assert.deepEqual(grouped.zh, ['我们上船了', '他已经登机了', '登机带来的希望']);
      const st = await storageState();
      assert.equal(st.customCards.length, 0);
      assert.equal(st.deletedImported.length, 0);
      editId = Object.keys(st.importEdits)[0];
      assert.ok(editId, '刷新后应保留导入例句编辑');
    });

    await record('备份导出：JSON 包含熟练、自制、编辑/删除记录与四项偏好', async () => {
      const beforeFiles = new Set(fs.readdirSync(downloadDir));
      await click('#btn-backup');
      let snap = await pageSnapshot();
      assert.equal(snap.backupOpen, true);
      await screenshot('desktop-backup-dialog.png');
      await click('#backup-export');
      const deadline = Date.now() + 5000;
      let file = null;
      while (Date.now() < deadline) {
        const found = fs.readdirSync(downloadDir).find((name) => !beforeFiles.has(name) && /^words-reviewer-backup-\d{4}-\d{2}-\d{2}\.json$/.test(name));
        if (found) { file = found; break; }
        await delay(100);
      }
      assert.ok(file, `没有等到导出的备份文件，目录内容：${fs.readdirSync(downloadDir).join(', ')}`);
      const backup = JSON.parse(fs.readFileSync(path.join(downloadDir, file), 'utf8'));
      assert.equal(backup.schema, 'words-reviewer-backup');
      assert.equal(backup.version, 1);
      assert.deepEqual(Object.keys(backup).sort(), ['customCards', 'deletedImported', 'exportedAt', 'importEdits', 'prefs', 'proficient', 'schema', 'version']);
      assert.deepEqual(backup.prefs, { cover: 'none', showWord: true, tab: 'active', fontSize: 'standard' });
      assert.equal(backup.deletedImported.length, 0);
      assert.ok(backup.importEdits[editId]);
      assert.equal(backup.importEdits[editId].zh, '登机带来的希望');
      assert.match(await evaluate('document.querySelector("#backup-message").textContent'), /备份已导出/);
    });

    await record('导入非法备份：给出错误且不破坏现有状态', async () => {
      const before = JSON.stringify(await storageState());
      await setBackupFile('{ this is not json', 'bad.json');
      assert.equal(await evaluate('document.querySelector("#backup-message").hidden'), false);
      assert.match(await evaluate('document.querySelector("#backup-message").textContent'), /不是有效的 JSON/);
      assert.equal(JSON.stringify(await storageState()), before);
      const snap = await pageSnapshot();
      assert.equal(snap.backupOpen, true);
    });

    await record('导入备份：整体替换状态、大字号生效、熟练页与自制卡恢复', async () => {
      const backup = {
        schema: 'words-reviewer-backup',
        version: 1,
        exportedAt: '2026-12-28T00:00:00.000Z',
        proficient: { aboard: '2026-12-28T00:00:00.000Z' },
        customCards: [{ id: 'c-import-1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'The quokka is friendly.', createdAt: '2026-12-28T00:00:00.000Z' }],
        importEdits: { [editId]: { word: 'Aboard', zh: '备份恢复的句子', en: 'Backup restored sentence', updatedAt: '2026-12-28T00:00:00.000Z' } },
        deletedImported: [],
        prefs: { cover: 'zh', showWord: true, tab: 'active', fontSize: 'large' },
      };
      const dialogsBefore = dialogLog.length;
      await setBackupFile(JSON.stringify(backup), 'good.json');
      assert.equal(dialogLog.length, dialogsBefore + 1);
      assert.match(dialogLog[dialogLog.length - 1].message, /导入备份会替换/);
      const message = await evaluate('document.querySelector("#backup-message").textContent');
      assert.match(message, /备份已导入/);
      assert.equal(await evaluate('document.querySelector("#backup-message").classList.contains("form-feedback")'), true);
      assert.equal(await evaluate('document.querySelector("#backup-warnings").hidden'), true);
      savedAfterBackup = await storageState();
      assert.equal(savedAfterBackup.customCards.length, 1);
      assert.equal(savedAfterBackup.customCards[0].id, 'c-import-1');
      assert.equal(savedAfterBackup.proficient.aboard, '2026-12-28T00:00:00.000Z');
      assert.deepEqual(savedAfterBackup.prefs, { cover: 'zh', showWord: true, tab: 'active', fontSize: 'large' });
      let snap = await pageSnapshot();
      assert.equal(snap.cover, 'zh');
      assert.equal(snap.showWord, 'true');
      assert.equal(await evaluate('document.querySelector("#notebook").dataset.fontSize'), 'large');
      assert.equal(await evaluate('document.querySelector("#font-level").textContent'), '大');
      assert.equal(await evaluate('document.querySelector("#font-inc").disabled'), true);
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1626 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      assert.equal(snap.zhVisibility, 'hidden');
      await click('#backup-dialog .dialog-foot [data-close-dialog]');
      await click('#tab-proficient');
      snap = await pageSnapshot();
      assert.equal(snap.groups, 1);
      assert.equal(snap.wordsShown[0], 'aboard');
      const group = await run(() => {
        const el = document.querySelector('#groups .word-group');
        return { zh: [...el.querySelectorAll('.side-zh')].map((x) => x.textContent), en: [...el.querySelectorAll('.side-en')].map((x) => x.textContent) };
      });
      assert.deepEqual(group.en, ['We went aboard', 'He wass already aboard the plane', 'Backup restored sentence']);
      assert.deepEqual(group.zh, ['我们上船了', '他已经登机了', '备份恢复的句子']);
      await click('#tab-active');
      snap = await pageSnapshot();
      assert.equal(snap.groups, 748);
      const quokka = await run(() => {
        const el = [...document.querySelectorAll('#groups .word-group')].find((g) => g.querySelector('.group-word')?.textContent === 'Quokka');
        return el ? [...el.querySelectorAll('.side-en')].map((x) => x.textContent) : null;
      });
      assert.deepEqual(quokka, ['The quokka is friendly.']);
    });

    await record('localStorage 不可用：持续提示、内存中可操作、重载后恢复原状态', async () => {
      const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `Storage.prototype.setItem = function () { throw new DOMException('blocked for test', 'QuotaExceededError'); };`,
      });
      await reload();
      let snap = await pageSnapshot();
      assert.equal(snap.bannerHidden, false);
      assert.match(snap.bannerText, /不会在刷新后保留/);
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.equal(await evaluate('document.querySelector("#notebook").dataset.fontSize'), 'standard');
      await click('#btn-create');
      assert.equal(await countText(), '共 748 词 · 1628 句');
      await fillCardForm('Wombat', '袋熊很可爱', 'The wombat is cute.');
      await click('#card-submit');
      assert.equal(await feedbackText(), '已加入「Wombat」· 位于待复习');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 749, sentences: 1629 });
      const stored = await storageState();
      assert.equal(stored.customCards.some((card) => card.word === 'Wombat'), false);
      assert.equal(stored.customCards[0].id, 'c-import-1');
      await click('#card-dialog .dialog-foot [data-close-dialog]');
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await reload();
      snap = await pageSnapshot();
      assert.equal(snap.bannerHidden, true);
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1626 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      assert.equal(snap.cover, 'zh');
      assert.equal(snap.showWord, 'true');
      assert.equal(await evaluate('document.querySelector("#notebook").dataset.fontSize'), 'large');
      assert.deepEqual(JSON.parse(JSON.stringify(await storageState())), JSON.parse(JSON.stringify(savedAfterBackup)));
    });

    await record('恢复后进度与 ARIA：进度条数值、页签/面板关联、跳转焦点、切回待复习', async () => {
      const info = await run(() => ({
        progress: document.querySelector('#progress-label').textContent,
        now: document.querySelector('#progress-bar').getAttribute('aria-valuenow'),
        role: document.querySelector('#progress-bar').getAttribute('role'),
        activeControls: document.querySelector('#tab-active').getAttribute('aria-controls'),
        proficientControls: document.querySelector('#tab-proficient').getAttribute('aria-controls'),
        groupsRole: document.querySelector('#groups').getAttribute('role'),
        labelledby: document.querySelector('#groups').getAttribute('aria-labelledby'),
        notebookTabIndex: document.querySelector('#notebook').tabIndex,
        fontLevel: document.querySelector('#font-level').textContent,
        zhSize: getComputedStyle(document.querySelector('.side-zh')).fontSize,
        enSize: getComputedStyle(document.querySelector('.side-en')).fontSize,
      }));
      assert.equal(info.progress, '已熟练 1 / 749 词 · 0%');
      assert.equal(info.now, '0');
      assert.equal(info.role, 'progressbar');
      assert.equal(info.activeControls, 'groups');
      assert.equal(info.proficientControls, 'groups');
      assert.equal(info.groupsRole, 'tabpanel');
      assert.equal(info.labelledby, 'tab-active');
      assert.equal(info.notebookTabIndex, -1);
      assert.equal(info.fontLevel, '大');
      assert.equal(info.zhSize, '22px');
      assert.equal(info.enSize, '21px');
      const focused = await run(() => {
        document.querySelector('#notebook').focus();
        return document.activeElement ? document.activeElement.id : '';
      });
      assert.equal(focused, 'notebook');
      await click('#tab-proficient');
      assert.match(await liveText(), /已切换到熟练/);
      assert.equal(await evaluate('document.querySelector("#groups").getAttribute("aria-labelledby")'), 'tab-proficient');
      await click('#tab-active');
      assert.match(await liveText(), /已切换到待复习/);
      assert.equal(await evaluate('document.querySelector("#groups").getAttribute("aria-labelledby")'), 'tab-active');
    });

    await record('跨页签跳转与随机：熟练组的跳转自动切页签并高亮', async () => {
      await run(() => { window.scrollTo(0, 0); document.activeElement?.blur(); return true; });
      await delay(120);
      assert.equal((await pageSnapshot()).cover, 'zh');
      if ((await pageSnapshot()).activeSelected !== 'true') await click('#tab-active');

      await setField('#jump-word', 'He wass already aboard');
      await run(() => { document.querySelector('#jump-word').focus(); return true; });
      await pressKey('Enter', 'Enter', { vk: 13 });
      await delay(300);
      let snap = await pageSnapshot();
      assert.equal(snap.proficientSelected, 'true', '跳转到熟练组应自动切换到熟练页签');
      assert.equal(snap.activeSelected, 'false');
      assert.equal(snap.groups, 1);
      assert.equal(snap.wordsShown[0], 'aboard');
      assert.equal(snap.rows, 3);
      assert.equal(await evaluate('document.querySelector("#jump-status").textContent'), '第 1 / 1 个匹配：aboard');
      assert.equal(await evaluate('Boolean(document.querySelector(".word-group.is-target"))'), true);
      assert.equal(await evaluate('document.querySelector(".word-group.is-target .group-word").textContent'), 'aboard');
      assert.equal(await evaluate('document.querySelector("#progress-label").textContent'), '已熟练 1 / 749 词 · 0%');
      await pressKey('Escape', 'Escape', { vk: 27 });
      assert.equal(await evaluate('document.querySelector("#jump-word").value'), '');
      assert.equal(await evaluate('document.querySelector("#jump-status").hidden'), true);
      await click('#tab-active');
      assert.equal((await pageSnapshot()).groups, 748);
    });

    /* ============ Mobile vertical notebook ============ */

    await record('手机 390×844：竖排小卡、大字号、顶栏与工具无溢出、触控尺寸', async () => {
      await setViewport(390, 844);
      await reload();
      if ((await pageSnapshot()).showWord === 'true') await click('#toggle-word');
      if ((await pageSnapshot()).cover !== 'none') await click('[data-cover-value="none"]');
      await run(() => { window.scrollTo(0, 0); return true; });
      await delay(120);
      const metrics = await run(() => {
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const selectors = [
          ...document.querySelectorAll('#cover-group .seg-btn'),
          document.querySelector('#toggle-word'),
          document.querySelector('#font-dec'),
          document.querySelector('#font-inc'),
        ].map((el) => ({ id: el.id || el.dataset.coverValue, ...rect(el) }));
        const actions = [...document.querySelectorAll('.action-group .btn')].map((el) => ({ id: el.id, text: el.textContent, ...rect(el) }));
        const tools = ['#jump-word', '#btn-random', '#progress-bar', '#progress-label', '#tab-active', '#tab-proficient'].map((sel) => ({ id: sel, ...rect(document.querySelector(sel)) }));
        const fabs = ['#fab-manage', '#fab-add'].map((sel) => ({ id: sel, ...rect(document.querySelector(sel)) }));
        const notebook = rect(document.querySelector('#notebook'));
        const row = document.querySelector('.sentence-row');
        const rowStyle = getComputedStyle(row);
        const zh = rect(row.querySelector('.side-zh'));
        const en = rect(row.querySelector('.side-en'));
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          docScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
          notebook,
          controls: selectors,
          actions,
          tools,
          fabs,
          actionBtn: rect(document.querySelector('.group-action')),
          rowDisplay: rowStyle.display,
          rowDirection: rowStyle.flexDirection,
          zh,
          en,
          zhFontSize: getComputedStyle(row.querySelector('.side-zh')).fontSize,
          enFontSize: getComputedStyle(row.querySelector('.side-en')).fontSize,
          zhVisibility: getComputedStyle(row.querySelector('.side-zh .cell-text')).visibility,
          enVisibility: getComputedStyle(row.querySelector('.side-en .cell-text')).visibility,
          coverSheetDisplay: getComputedStyle(document.querySelector('#cover-sheet')).display,
          cover: document.querySelector('#notebook').dataset.cover,
          showWord: document.querySelector('#notebook').dataset.showWord,
          font: document.querySelector('#notebook').dataset.fontSize,
        };
      });
      assert.equal(metrics.innerWidth, 390);
      assert.equal(metrics.innerHeight, 844);
      assert.ok(metrics.docScrollWidth <= 391, `documentElement.scrollWidth=${metrics.docScrollWidth}`);
      assert.ok(metrics.bodyScrollWidth <= 391, `body.scrollWidth=${metrics.bodyScrollWidth}`);
      assert.ok(metrics.notebook.left >= 0 && metrics.notebook.right <= 391, JSON.stringify(metrics.notebook));
      for (const entry of [...metrics.controls, ...metrics.actions, ...metrics.tools]) {
        assert.ok(entry.left >= -0.5 && entry.right <= 391.5, `控件超出视口：${JSON.stringify(entry)}`);
        assert.ok(entry.width > 10 && entry.height >= 3, `控件不可见：${JSON.stringify(entry)}`);
      }
      assert.ok(metrics.controls.every((entry) => entry.height >= 34), JSON.stringify(metrics.controls));
      assert.ok(metrics.actions.every((entry) => entry.height >= 40), JSON.stringify(metrics.actions));
      assert.ok(metrics.tools.find((entry) => entry.id === '#jump-word').height >= 40);
      assert.ok(metrics.tools.find((entry) => entry.id === '#btn-random').height >= 40);
      assert.ok(metrics.tools.find((entry) => entry.id === '#tab-active').height >= 44);
      for (const entry of metrics.fabs) {
        assert.ok(entry.left >= 0 && entry.right <= 391 && entry.top >= 0 && entry.bottom <= 844, `悬浮按钮超出视口：${JSON.stringify(entry)}`);
        assert.ok(entry.height >= 44 && entry.width >= 64, `悬浮按钮触控区不足：${JSON.stringify(entry)}`);
      }
      const fabAdd = metrics.fabs.find((entry) => entry.id === '#fab-add');
      const fabManage = metrics.fabs.find((entry) => entry.id === '#fab-manage');
      assert.ok(fabAdd.bottom > fabManage.bottom, '手机上新增按钮应在管理按钮下方');
      assert.ok(fabAdd.right >= 360, '悬浮按钮应贴近右侧');
      assert.ok(metrics.actionBtn.height >= 36 && metrics.actionBtn.left >= 0 && metrics.actionBtn.right <= 391);
      assert.equal(metrics.rowDisplay, 'flex');
      assert.equal(metrics.rowDirection, 'column');
      assert.ok(metrics.zh.top < metrics.en.top, `中文应在上方：zh.top=${metrics.zh.top}, en.top=${metrics.en.top}`);
      assert.ok(metrics.zh.width >= 300 && metrics.en.width >= 300, `句对宽度不足：zh=${metrics.zh.width}, en=${metrics.en.width}`);
      assert.ok(metrics.zh.left >= metrics.notebook.left && metrics.zh.right <= metrics.notebook.right);
      assert.ok(metrics.en.left >= metrics.notebook.left && metrics.en.right <= metrics.notebook.right);
      assert.equal(metrics.zhFontSize, '20.5px');
      assert.equal(metrics.enFontSize, '19px');
      assert.equal(metrics.zhVisibility, 'visible');
      assert.equal(metrics.enVisibility, 'visible');
      assert.equal(metrics.coverSheetDisplay, 'none');
      assert.equal(metrics.cover, 'none');
      assert.equal(metrics.showWord, 'false');
      assert.equal(metrics.font, 'large');
      await screenshot('mobile-uncovered.png');
    });

    await record('手机遮英文：句格遮片不可见但占位、aria-hidden、组头仍可点、撤销恢复', async () => {
      const before = await run(() => {
        const row = document.querySelector('.sentence-row');
        const en = row.querySelector('.side-en');
        return { zhHeight: row.querySelector('.side-zh').getBoundingClientRect().height, enHeight: en.getBoundingClientRect().height };
      });
      await click('[data-cover-value="en"]');
      let snap = await pageSnapshot();
      assert.equal(snap.cover, 'en');
      const masked = await run(() => {
        const row = document.querySelector('.sentence-row');
        const zh = row.querySelector('.side-zh');
        const en = row.querySelector('.side-en');
        const zhText = zh.querySelector('.cell-text');
        const enText = en.querySelector('.cell-text');
        const enStyle = getComputedStyle(en);
        const btn = document.querySelector('.group-action');
        const btnRect = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(btnRect.left + btnRect.width / 2, btnRect.top + btnRect.height / 2);
        const enRect = en.getBoundingClientRect();
        return {
          zhVisibility: getComputedStyle(zhText).visibility,
          enVisibility: getComputedStyle(enText).visibility,
          zhAria: zh.getAttribute('aria-hidden'),
          enAria: en.getAttribute('aria-hidden'),
          enBackground: enStyle.backgroundImage,
          enHeight: enRect.height,
          zhHeight: zh.getBoundingClientRect().height,
          enPoint: { x: enRect.left + enRect.width / 2, y: enRect.top + enRect.height / 2 },
          coverSheetDisplay: getComputedStyle(document.querySelector('#cover-sheet')).display,
          actionHit: hit ? hit.className : null,
          actionPoint: { x: btnRect.left + btnRect.width / 2, y: btnRect.top + btnRect.height / 2 },
        };
      });
      assert.equal(masked.zhVisibility, 'visible');
      assert.equal(masked.enVisibility, 'hidden');
      assert.equal(masked.zhAria, null);
      assert.equal(masked.enAria, 'true');
      assert.notEqual(masked.enBackground, 'none');
      assert.ok(Math.abs(masked.enHeight - before.enHeight) <= 1, `遮片应保留占位高度：${before.enHeight} -> ${masked.enHeight}`);
      assert.ok(Math.abs(masked.zhHeight - before.zhHeight) <= 1);
      assert.equal(masked.coverSheetDisplay, 'none');
      assert.match(String(masked.actionHit), /group-action/);
      await screenshot('mobile-covered-en.png');

      await clickAt(masked.enPoint.x, masked.enPoint.y);
      const mobileRevealed = await run(() => {
        const row = document.querySelector('.sentence-row');
        const en = row.querySelector('.side-en');
        const enText = en.querySelector('.cell-text');
        return {
          cellRevealed: en.classList.contains('is-revealed'),
          rowRevealed: row.classList.contains('has-revealed'),
          textVisibility: getComputedStyle(enText).visibility,
          ariaHidden: en.getAttribute('aria-hidden'),
          backgroundImage: getComputedStyle(en).backgroundImage,
          live: document.querySelector('#sr-status').textContent,
        };
      });
      assert.equal(mobileRevealed.cellRevealed, true);
      assert.equal(mobileRevealed.rowRevealed, true);
      assert.equal(mobileRevealed.textVisibility, 'visible');
      assert.equal(mobileRevealed.ariaHidden, null);
      assert.equal(mobileRevealed.backgroundImage, 'none');
      assert.match(mobileRevealed.live, /已临时显示/);
      await screenshot('mobile-revealed-en.png');

      await clickAt(masked.enPoint.x, masked.enPoint.y);
      const mobileHiddenAgain = await run(() => {
        const row = document.querySelector('.sentence-row');
        const en = row.querySelector('.side-en');
        return {
          cellRevealed: en.classList.contains('is-revealed'),
          textVisibility: getComputedStyle(en.querySelector('.cell-text')).visibility,
          ariaHidden: en.getAttribute('aria-hidden'),
          backgroundImage: getComputedStyle(en).backgroundImage,
          live: document.querySelector('#sr-status').textContent,
        };
      });
      assert.equal(mobileHiddenAgain.cellRevealed, false);
      assert.equal(mobileHiddenAgain.textVisibility, 'hidden');
      assert.equal(mobileHiddenAgain.ariaHidden, 'true');
      assert.notEqual(mobileHiddenAgain.backgroundImage, 'none');
      assert.match(mobileHiddenAgain.live, /已重新遮住/);

      await clickAt(masked.actionPoint.x, masked.actionPoint.y);
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 747, sentences: 1622 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 2, sentences: 7 });
      assert.equal(snap.undoHidden, false);
      await click('#toast-undo');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1626 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      await click('[data-cover-value="none"]');
      const restored = await run(() => {
        const row = document.querySelector('.sentence-row');
        return {
          enVisibility: getComputedStyle(row.querySelector('.side-en .cell-text')).visibility,
          enAria: row.querySelector('.side-en').getAttribute('aria-hidden'),
        };
      });
      assert.equal(restored.enVisibility, 'visible');
      assert.equal(restored.enAria, null);
    });

    await record('手机全屏弹窗：管理与备份弹窗、触控尺寸、搜索整组展开、无横向溢出', async () => {
      await click('#fab-manage');
      const sheet = await run(() => {
        const dialog = document.querySelector('#card-dialog');
        const rect = dialog.getBoundingClientRect();
        const close = dialog.querySelector('.icon-btn').getBoundingClientRect();
        const toggle = dialog.querySelector('.card-group .group-toggle').getBoundingClientRect();
        const add = dialog.querySelector('.card-group .group-add').getBoundingClientRect();
        return {
          open: dialog.open,
          rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          close: { width: close.width, height: close.height },
          toggle: { height: toggle.height },
          add: { height: add.height },
          groups: dialog.querySelectorAll('.card-group').length,
          rows: dialog.querySelectorAll('.pair-row').length,
          docScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
        };
      });
      assert.equal(sheet.open, true);
      assert.ok(sheet.rect.left >= -1 && sheet.rect.top >= -1, JSON.stringify(sheet.rect));
      assert.ok(sheet.rect.width >= 389 && sheet.rect.height >= 842, JSON.stringify(sheet.rect));
      assert.ok(sheet.close.width >= 40 && sheet.close.height >= 40, JSON.stringify(sheet.close));
      assert.ok(sheet.toggle.height >= 40, JSON.stringify(sheet.toggle));
      assert.ok(sheet.add.height >= 36, JSON.stringify(sheet.add));
      assert.equal(sheet.groups, 749);
      assert.equal(sheet.rows, 0);
      assert.ok(sheet.docScrollWidth <= 391 && sheet.bodyScrollWidth <= 391);

      await click('.card-group[data-group-key="abandon"] .group-toggle');
      const expanded = await run(() => {
        const row = document.querySelector('.card-group[data-group-key="abandon"] .pair-row');
        const edit = row.querySelector('.pair-edit').getBoundingClientRect();
        const del = row.querySelector('.pair-delete').getBoundingClientRect();
        const dialog = document.querySelector('#card-dialog').getBoundingClientRect();
        return {
          rows: document.querySelectorAll('.card-group[data-group-key="abandon"] .pair-row').length,
          editHeight: edit.height,
          deleteHeight: del.height,
          editRight: edit.right,
          deleteRight: del.right,
          dialogRight: dialog.right,
          docScrollWidth: document.documentElement.scrollWidth,
        };
      });
      assert.equal(expanded.rows, 4);
      assert.ok(expanded.editHeight >= 36 && expanded.deleteHeight >= 36, JSON.stringify(expanded));
      assert.ok(expanded.editRight <= expanded.dialogRight && expanded.deleteRight <= expanded.dialogRight);
      assert.ok(expanded.docScrollWidth <= 391);
      await screenshot('mobile-dialog.png');

      await setField('#card-search', '矮袋鼠');
      assert.equal(await countText(), '共 749 词 · 1629 句 · 找到 1 词 / 1 句');
      const matched = await run(() => ({
        groups: document.querySelectorAll('#card-list .card-group').length,
        rows: document.querySelectorAll('#card-list .pair-row').length,
        searchHeight: document.querySelector('#card-search').getBoundingClientRect().height,
        searchFont: getComputedStyle(document.querySelector('#card-search')).fontSize,
        submitHeight: document.querySelector('#card-submit').getBoundingClientRect().height,
        docScrollWidth: document.documentElement.scrollWidth,
      }));
      assert.equal(matched.groups, 1);
      assert.equal(matched.rows, 1);
      assert.ok(matched.searchHeight >= 40, `search height=${matched.searchHeight}`);
      assert.equal(matched.searchFont, '16px');
      assert.ok(matched.submitHeight >= 42, `submit height=${matched.submitHeight}`);
      assert.ok(matched.docScrollWidth <= 391);

      await setField('#card-word', 'ab');
      const mobileSuggest = await run(() => {
        const list = document.querySelector('#card-word-suggestions');
        const input = document.querySelector('#card-word');
        const dialog = document.querySelector('#card-dialog');
        const listRect = list.getBoundingClientRect();
        const inputRect = input.getBoundingClientRect();
        const dialogRect = dialog.getBoundingClientRect();
        return {
          hidden: list.hidden,
          listRect: { left: listRect.left, right: listRect.right, top: listRect.top, bottom: listRect.bottom },
          inputRect: { left: inputRect.left, right: inputRect.right, bottom: inputRect.bottom },
          dialogRect: { left: dialogRect.left, right: dialogRect.right },
          optionHeights: [...list.querySelectorAll('.word-suggestion')].map((option) => option.getBoundingClientRect().height),
          docScrollWidth: document.documentElement.scrollWidth,
          firstWord: list.querySelector('.suggestion-word')?.textContent || '',
        };
      });
      assert.equal(mobileSuggest.hidden, false);
      assert.ok(mobileSuggest.listRect.left >= mobileSuggest.dialogRect.left - 1);
      assert.ok(mobileSuggest.listRect.right <= mobileSuggest.dialogRect.right + 1);
      assert.ok(Math.abs(mobileSuggest.listRect.left - mobileSuggest.inputRect.left) <= 1);
      assert.ok(Math.abs(mobileSuggest.listRect.right - mobileSuggest.inputRect.right) <= 1);
      assert.ok(mobileSuggest.listRect.top >= mobileSuggest.inputRect.bottom);
      assert.ok(mobileSuggest.optionHeights.length >= 1);
      assert.ok(mobileSuggest.optionHeights.every((height) => height >= 42), JSON.stringify(mobileSuggest.optionHeights));
      assert.ok(mobileSuggest.docScrollWidth <= 391);
      const mobileOptionPoint = await run(() => {
        const rect = document.querySelector('.word-suggestion').getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await clickAt(mobileOptionPoint.x, mobileOptionPoint.y);
      const mobilePicked = await run(() => ({
        value: document.querySelector('#card-word').value,
        hidden: document.querySelector('#card-word-suggestions').hidden,
      }));
      assert.equal(mobilePicked.value, mobileSuggest.firstWord);
      assert.equal(mobilePicked.hidden, true);

      await click('#card-search-clear');
      await click('#card-dialog .icon-btn[data-close-dialog]');
      await delay(180);
      assert.equal((await pageSnapshot()).cardOpen, false);

      await click('#btn-backup');
      const backup = await run(() => {
        const dialog = document.querySelector('#backup-dialog');
        const rect = dialog.getBoundingClientRect();
        const buttons = [...dialog.querySelectorAll('.backup-actions .btn, .dialog-foot .btn')].map((btn) => {
          const r = btn.getBoundingClientRect();
          return { text: btn.textContent.trim(), left: r.left, right: r.right, height: r.height };
        });
        return { open: dialog.open, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, buttons };
      });
      assert.equal(backup.open, true);
      assert.ok(backup.rect.width >= 389 && backup.rect.height >= 842, JSON.stringify(backup.rect));
      assert.ok(backup.buttons.every((btn) => btn.left >= 0 && btn.right <= 391 && btn.height >= 40), JSON.stringify(backup.buttons));
      await click('#backup-dialog .dialog-foot [data-close-dialog]');
      await delay(160);
      assert.equal((await pageSnapshot()).backupOpen, false);
      assert.equal((await pageSnapshot()).undoHidden, true);
    });

    await record('手机 360×780：大字号竖排仍无溢出、分组与遮罩可读', async () => {
      await setViewport(360, 780);
      await reload();
      await run(() => { window.scrollTo(0, 0); return true; });
      await delay(120);
      const snap = await pageSnapshot();
      assert.equal(snap.cover, 'none');
      assert.equal(snap.showWord, 'false');
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1626 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      const metrics = await run(() => {
        const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
        const controls = [
          ...document.querySelectorAll('#cover-group .seg-btn'),
          document.querySelector('#toggle-word'),
          document.querySelector('#font-dec'),
          document.querySelector('#font-inc'),
          ...document.querySelectorAll('.action-group .btn'),
          document.querySelector('#jump-word'),
          document.querySelector('#btn-random'),
          document.querySelector('#progress-bar'),
          document.querySelector('#tab-active'),
          document.querySelector('#tab-proficient'),
          document.querySelector('#fab-manage'),
          document.querySelector('#fab-add'),
        ].map((el) => rect(el));
        const notebook = rect(document.querySelector('#notebook'));
        const row = document.querySelector('.sentence-row');
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          docScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
          notebook,
          controls,
          zh: rect(row.querySelector('.side-zh')),
          en: rect(row.querySelector('.side-en')),
          zhFont: getComputedStyle(row.querySelector('.side-zh')).fontSize,
          enFont: getComputedStyle(row.querySelector('.side-en')).fontSize,
          action: rect(document.querySelector('.group-action')),
          font: document.querySelector('#notebook').dataset.fontSize,
        };
      });
      assert.equal(metrics.innerWidth, 360);
      assert.equal(metrics.innerHeight, 780);
      assert.ok(metrics.docScrollWidth <= 361, `documentElement.scrollWidth=${metrics.docScrollWidth}`);
      assert.ok(metrics.bodyScrollWidth <= 361, `body.scrollWidth=${metrics.bodyScrollWidth}`);
      assert.ok(metrics.notebook.left >= 0 && metrics.notebook.right <= 361, JSON.stringify(metrics.notebook));
      assert.ok(metrics.controls.every((entry) => entry.left >= -0.5 && entry.right <= 361.5), JSON.stringify(metrics.controls.filter((entry) => entry.left < -0.5 || entry.right > 361.5)));
      assert.ok(metrics.zh.top < metrics.en.top);
      assert.ok(metrics.zh.width >= 280 && metrics.en.width >= 280, `zh=${metrics.zh.width}, en=${metrics.en.width}`);
      assert.equal(metrics.zhFont, '20.5px');
      assert.equal(metrics.enFont, '19px');
      assert.ok(metrics.action.left >= 0 && metrics.action.right <= 361);
      assert.equal(metrics.font, 'large');
      await screenshot('mobile-360.png');
    });


    await record('云同步（模拟 GitHub 私有仓库）：连接合并、自动保存新增词、启动拉取、失败提示与断开', async () => {
      const waitUntil = async (fn, timeoutMs = 6000, interval = 100) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const value = await fn();
          if (value) return value;
          await delay(interval);
        }
        return null;
      };
      const mockSource = `(() => {
        const nativeFetch = window.fetch.bind(window);
        const b64encode = (str) => btoa(unescape(encodeURIComponent(str)));
        const b64decode = (str) => decodeURIComponent(escape(atob(String(str).replace(/\\s+/g, ''))));
        window.fetch = async (input, init = {}) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const matched = /^https:\\/\\/api\\.github\\.com\\/repos\\/mock\\/words-data\\/contents\\/state\\.json$/.exec(url);
          if (!matched) return nativeFetch(input, init);
          const headers = new Headers(init.headers || {});
          if (headers.get('Authorization') !== 'Bearer test-token-123') {
            return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
          }
          const method = String(init.method || 'GET').toUpperCase();
          if (method === 'GET') {
            const raw = localStorage.getItem('__mockCloudFile');
            if (!raw) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
            return new Response(JSON.stringify({ sha: 'sha-' + raw.length, content: b64encode(raw), encoding: 'base64' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          if (method === 'PUT') {
            const body = JSON.parse(init.body || '{}');
            const raw = b64decode(body.content || '');
            localStorage.setItem('__mockCloudFile', raw);
            return new Response(JSON.stringify({ content: { sha: 'sha-' + raw.length }, commit: { sha: 'c1' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response('{}', { status: 405 });
        };
      })();`;

      const remoteInitial = {
        schema: 'words-reviewer-cloud',
        version: 1,
        updatedAt: '2026-12-29T02:00:00.000Z',
        data: {
          proficient: { zebra: '2026-12-29T02:00:00.000Z' },
          customCards: [{ id: 'c-remote-1', word: 'Nebula', zh: '星云', en: 'nebula cloud', createdAt: '2026-12-29T02:00:00.000Z' }],
          importEdits: {},
          deletedImported: [],
        },
      };
      await run((json) => { window.localStorage.setItem('__mockCloudFile', json); return true; }, JSON.stringify(remoteInitial));
      const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: mockSource });
      await setViewport(1440, 1100);
      await reload();

      let snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1626 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      assert.equal((await storageState()).customCards.length, 1);

      await click('#btn-backup');
      const initialCloud = await run(() => ({
        status: document.querySelector('#cloud-status').textContent,
        repo: document.querySelector('#cloud-repo').value,
        path: document.querySelector('#cloud-path').value,
        tokenType: document.querySelector('#cloud-token').type,
        connectHidden: document.querySelector('#cloud-connect').hidden,
        syncHidden: document.querySelector('#cloud-sync').hidden,
        disconnectHidden: document.querySelector('#cloud-disconnect').hidden,
        messageText: document.querySelector('#cloud-message').textContent,
      }));
      assert.equal(initialCloud.status, '未连接');
      assert.equal(initialCloud.repo, 'zjh392/words-reviewer-data');
      assert.equal(initialCloud.path, 'state.json');
      assert.equal(initialCloud.tokenType, 'password');
      assert.equal(initialCloud.connectHidden, false);
      assert.equal(initialCloud.syncHidden, true);
      assert.equal(initialCloud.disconnectHidden, true);
      assert.doesNotMatch(initialCloud.messageText, /test-token/);

      await setField('#cloud-repo', 'mock/words-data');
      await setField('#cloud-path', 'state.json');
      await setField('#cloud-token', 'bad-token');
      await click('#cloud-connect');
      let connectError = await waitUntil(async () => {
        const state = await run(() => ({
          message: document.querySelector('#cloud-message').textContent,
          hidden: document.querySelector('#cloud-message').hidden,
          status: document.querySelector('#cloud-status').textContent,
          config: window.localStorage.getItem('wordsReviewer.cloud.v1'),
        }));
        return !state.hidden && state.message.includes('连接失败') ? state : null;
      });
      assert.ok(connectError, '错误令牌应显示连接失败');
      assert.match(connectError.message, /令牌无效/);
      assert.equal(connectError.status, '同步失败');
      assert.equal(connectError.config, null);
      assert.equal(await evaluate('document.querySelector("#cloud-banner").hidden'), true);
      assert.equal((await storageState()).customCards.length, 1);

      await setField('#cloud-token', 'test-token-123');
      await click('#cloud-connect');
      const connected = await waitUntil(async () => {
        const info = await run(() => ({
          status: document.querySelector('#cloud-status').textContent,
          message: document.querySelector('#cloud-message').textContent,
          messageHidden: document.querySelector('#cloud-message').hidden,
          messageOk: document.querySelector('#cloud-message').classList.contains('form-feedback'),
          repoDisabled: document.querySelector('#cloud-repo').disabled,
          repoValue: document.querySelector('#cloud-repo').value,
          tokenValue: document.querySelector('#cloud-token').value,
          connectHidden: document.querySelector('#cloud-connect').hidden,
          syncHidden: document.querySelector('#cloud-sync').hidden,
          disconnectHidden: document.querySelector('#cloud-disconnect').hidden,
          config: window.localStorage.getItem('wordsReviewer.cloud.v1'),
          remote: JSON.parse(window.localStorage.getItem('__mockCloudFile')),
        }));
        return !info.messageHidden && /^已同步/.test(info.status) && info.message.includes('已连接并同步') ? info : null;
      }, 7000);
      assert.ok(connected, '连接并同步应在超时前完成');
      assert.equal(connected.messageOk, true);
      assert.equal(connected.repoDisabled, true);
      assert.equal(connected.repoValue, 'mock/words-data');
      assert.equal(connected.tokenValue, '');
      assert.equal(connected.connectHidden, true);
      assert.equal(connected.syncHidden, false);
      assert.equal(connected.disconnectHidden, false);
      assert.ok(connected.config && JSON.parse(connected.config).repo === 'mock/words-data');
      assert.ok(!connected.message.includes('test-token-123'));
      assert.equal(connected.remote.schema, 'words-reviewer-cloud');
      assert.deepEqual(connected.remote.data.customCards.map((card) => card.id).sort(), ['c-import-1', 'c-remote-1']);
      assert.ok(connected.remote.data.proficient.aboard);
      assert.ok(connected.remote.data.proficient.zebra);
      assert.equal(Object.keys(connected.remote.data.importEdits).length, 1);
      assert.equal(connected.remote.data.importEdits[editId].en, 'Backup restored sentence');

      snap = await pageSnapshot();
      // zebra is a dormant remote proficiency mark (no zebra group exists in the real snapshot)
      assert.deepEqual(parseCount(snap.activeText), { words: 749, sentences: 1627 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      const mergedStorage = await storageState();
      assert.deepEqual(mergedStorage.customCards.map((card) => card.id).sort(), ['c-import-1', 'c-remote-1']);
      assert.ok(mergedStorage.proficient.aboard && mergedStorage.proficient.zebra);
      await click('#backup-dialog .dialog-foot [data-close-dialog]');
      await delay(160);

      await click('#fab-add');
      await fillCardForm('Nimbus', '雨云', 'rain cloud');
      await click('#card-submit');
      const syncedAdd = await waitUntil(async () => {
        const info = await run(() => ({
          feedback: document.querySelector('#card-form-feedback-text').textContent,
          remote: JSON.parse(window.localStorage.getItem('__mockCloudFile')),
        }));
        const hasWord = info.remote.data.customCards.some((card) => card.word === 'Nimbus');
        return hasWord && info.feedback.includes('已同步云端') ? info : null;
      }, 7000);
      assert.ok(syncedAdd, '新增闪卡后应自动保存到云端并反馈已同步');
      assert.equal(syncedAdd.feedback, '已加入「Nimbus」· 位于待复习 · 已同步云端');
      const nimbusCard = syncedAdd.remote.data.customCards.find((card) => card.word === 'Nimbus');
      assert.equal(nimbusCard.zh, '雨云');
      assert.equal(nimbusCard.en, 'rain cloud');
      assert.equal(syncedAdd.remote.data.customCards.length, 3);
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 750, sentences: 1628 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      await click('#card-dialog .dialog-foot [data-close-dialog]');
      await delay(160);

      await run(() => {
        const envelope = JSON.parse(window.localStorage.getItem('__mockCloudFile'));
        envelope.updatedAt = '2026-12-29T03:00:00.000Z';
        envelope.data.customCards.push({ id: 'c-other-device', word: 'Pulsar', zh: '脉冲星', en: 'pulsar', createdAt: '2026-12-29T03:00:00.000Z' });
        window.localStorage.setItem('__mockCloudFile', JSON.stringify(envelope));
        return true;
      });
      await reload();
      const pulled = await waitUntil(async () => {
        const stored = await storageState();
        return stored && stored.customCards.some((card) => card.id === 'c-other-device') ? stored : null;
      }, 6000);
      assert.ok(pulled, '页面加载后应从云端拉取另一台设备新增的单词');
      assert.equal(pulled.customCards.length, 4);
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 751, sentences: 1629 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      assert.match(await evaluate('document.querySelector("#cloud-status").textContent'), /^已同步/);

      await run(() => {
        const cfg = JSON.parse(window.localStorage.getItem('wordsReviewer.cloud.v1'));
        cfg.token = 'bad-token';
        window.localStorage.setItem('wordsReviewer.cloud.v1', JSON.stringify(cfg));
        return true;
      });
      await reload();
      const failedStartup = await waitUntil(async () => {
        const info = await run(() => ({
          bannerHidden: document.querySelector('#cloud-banner').hidden,
          bannerText: document.querySelector('#cloud-banner').textContent,
          status: document.querySelector('#cloud-status').textContent,
        }));
        return !info.bannerHidden ? info : null;
      }, 6000);
      assert.ok(failedStartup, '启动同步失败应显示云同步提示条');
      assert.match(failedStartup.bannerText, /云同步失败/);
      assert.match(failedStartup.bannerText, /令牌无效/);
      assert.equal(failedStartup.status, '同步失败');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 751, sentences: 1629 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 3 });
      assert.equal((await storageState()).customCards.some((card) => card.id === 'c-other-device'), true);

      await run(() => {
        window.localStorage.removeItem('wordsReviewer.cloud.v1');
        window.localStorage.removeItem('__mockCloudFile');
        return true;
      });
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await reload();
      assert.equal(await evaluate('document.querySelector("#cloud-status").textContent'), '未连接');
      assert.equal(await evaluate('document.querySelector("#cloud-banner").hidden'), true);
    });

    // End-of-run global checks
    const badRequests = requests.filter((url) => /^https?:/i.test(url) || /^wss?:/i.test(url));
    await record('网络：全程无 http(s)/ws(s) 外部请求', async () => {
      assert.deepEqual(badRequests, []);
      const unexpected = requests.filter((url) => !/^(file:|data:|blob:|about:|chrome:|devtools:)/i.test(url));
      assert.deepEqual(unexpected, []);
    });

    await record('控制台：全程无未捕获异常、无 console.error、无浏览器错误日志', async () => {
      assert.deepEqual(pageProblems, []);
    });
  } finally {
    await cleanup();
  }

  const failed = results.filter((result) => !result.ok);
  console.log(`\n冒烟测试完成：${results.length - failed.length}/${results.length} 通过；请求 ${requests.length} 个（${[...new Set(requests.map((url) => url.split(':')[0]))].join(', ')}）`);
  if (options.screenshots) console.log(`截图目录：${options.screenshots}`);
  if (failed.length > 0) {
    console.error(`失败 ${failed.length} 项：${failed.map((result) => result.name).join('；')}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`冒烟测试异常中止：${error.stack || error.message}`);
  process.exit(1);
});
