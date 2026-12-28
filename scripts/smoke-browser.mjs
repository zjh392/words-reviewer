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
        console.log(`FAIL ${name}\n     ${error.message.split('\n').join('\n     ')}`);
      }
    }

    /* ============ Start ============ */

    await setViewport(1440, 1100);
    await navigate();

    let savedAfterBackup = null;
    let editId = null;

    await record('初始加载：默认不遮、隐藏单词、待复习 748 词 / 1628 句', async () => {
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
      assert.equal(await evaluate('document.title'), '例句横线本');
      await screenshot('desktop-uncovered.png');
    });

    await record('隐藏单词：主视图组头、页签、无障碍名称不出现单词', async () => {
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
          notebookLabel: document.querySelector('#notebook').getAttribute('aria-label'),
        };
      });
      assert.equal(leak.allWordSpansEmpty, true);
      assert.deepEqual(leak.headTexts, ['标为熟练']);
      assert.ok(leak.labels.every((label) => !/abandon/i.test(label)), JSON.stringify(leak.labels));
      assert.ok(!/abandon/i.test(leak.tabsText));
      assert.ok(!/abandon/i.test(leak.notebookLabel));
    });

    await record('显示单词开关 + 遮中文：单词与遮罩同时生效、操作按钮位于遮纸上方', async () => {
      await click('#toggle-word');
      let snap = await pageSnapshot();
      assert.equal(snap.showWord, 'true');
      assert.equal(snap.wordsShown.filter(Boolean).length, 748);
      assert.equal(snap.wordsShown[0], 'abandon');

      await click('[data-cover-value="zh"]');
      snap = await pageSnapshot();
      assert.equal(snap.cover, 'zh');
      assert.equal(snap.zhVisibility, 'hidden');
      assert.equal(snap.enVisibility, 'visible');
      assert.equal(snap.coverHidden, false);
      assert.equal(snap.coverLabel, '中文已遮住');
      assert.ok(Math.abs(snap.sheetLeft - snap.notebookLeft) <= 2, `遮纸 left=${snap.sheetLeft}, notebook left=${snap.notebookLeft}`);
      assert.ok(Math.abs(snap.sheetWidth - snap.notebookWidth / 2) <= 2, `遮纸 width=${snap.sheetWidth}, notebook width=${snap.notebookWidth}`);
      assert.ok(snap.sheetHeight >= snap.notebookHeight - 2, '遮纸应覆盖整页高度');
      assert.equal(snap.wordsShown[0], 'abandon');
      await screenshot('desktop-covered-zh.png');

      await click('#toggle-word');
      snap = await pageSnapshot();
      assert.equal(snap.showWord, 'false');
      assert.equal(snap.wordsShown.every((text) => text === ''), true);
    });

    await record('遮罩下真实鼠标点击“标为熟练”：整组归档且提示不泄露单词，撤销恢复', async () => {
      let snap = await pageSnapshot();
      assert.ok(snap.actionPoint, '找不到第一组操作按钮');
      await clickAt(snap.actionPoint.x, snap.actionPoint.y);
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 747, sentences: 1623 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 1, sentences: 5 });
      assert.equal(snap.toastHidden, false);
      assert.equal(snap.toastText, '已移入熟练');
      assert.equal(snap.toastText.includes('abandon'), false);
      assert.equal(snap.undoHidden, false);
      assert.equal(snap.wordsShown.every((text) => text === ''), true);
      await click('#toast-undo');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 0, sentences: 0 });
      assert.equal(snap.toastHidden, true);
    });

    await record('遮英文与不遮：右侧隐藏/恢复、遮纸位置正确', async () => {
      await click('[data-cover-value="en"]');
      let snap = await pageSnapshot();
      assert.equal(snap.cover, 'en');
      assert.equal(snap.zhVisibility, 'visible');
      assert.equal(snap.enVisibility, 'hidden');
      assert.equal(snap.coverLabel, '英文已遮住');
      assert.ok(Math.abs(snap.sheetLeft - (snap.notebookLeft + snap.notebookWidth / 2)) <= 2, '遮纸应覆盖右半页');
      assert.ok(Math.abs(snap.sheetWidth - snap.notebookWidth / 2) <= 2, '遮纸宽度应为半页');
      const hitClass = await run((x, y) => {
        const hit = document.elementFromPoint(x, y);
        return hit ? hit.className : null;
      }, snap.actionPoint.x, snap.actionPoint.y);
      assert.match(String(hitClass), /group-action/, '遮住英文时组头按钮应在遮纸之上可点击');
      await click('[data-cover-value="none"]');
      snap = await pageSnapshot();
      assert.equal(snap.cover, 'none');
      assert.equal(snap.zhVisibility, 'visible');
      assert.equal(snap.enVisibility, 'visible');
      assert.equal(snap.coverHidden, true);
      await screenshot('desktop-uncovered-word.png');
    });

    await record('熟练流转（显示单词）：标为熟练 → 熟练页签整组显示 → 移回待复习', async () => {
      await click('#toggle-word');
      let snap = await pageSnapshot();
      assert.equal(snap.showWord, 'true');
      await click('.group-action');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 747, sentences: 1623 });
      assert.equal(snap.toastText, '已将「abandon」移入熟练');
      assert.equal(snap.undoHidden, false);

      await click('#tab-proficient');
      snap = await pageSnapshot();
      assert.equal(snap.proficientSelected, 'true');
      assert.equal(snap.groups, 1);
      assert.equal(snap.wordsShown[0], 'abandon');
      assert.equal(snap.rows, 5);
      assert.equal(snap.actionText, '移回待复习');
      assert.equal(snap.zhVisibility, 'visible');
      assert.equal(snap.enVisibility, 'visible');
      await click('.group-action');
      snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.proficientText), { words: 0, sentences: 0 });
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.equal(snap.toastText, '已将「abandon」移回待复习');
      assert.equal(snap.groups, 0);
      await click('#tab-active');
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

    await record('制作闪卡：新增单词、弹窗保持打开、主界面即时更新', async () => {
      await click('#btn-create');
      let snap = await pageSnapshot();
      assert.equal(snap.cardOpen, true);
      assert.equal(await evaluate('document.activeElement && document.activeElement.id'), 'card-word');
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1628 条');

      await fillCardForm('Quokka', '短尾矮袋鼠很友好', 'The quokka is friendly.');
      await click('#card-submit');
      snap = await pageSnapshot();
      assert.equal(snap.cardOpen, true);
      assert.equal(await evaluate('document.querySelector("#card-form-feedback").hidden'), false);
      assert.match(await evaluate('document.querySelector("#card-form-feedback").textContent'), /已加入「Quokka」/);
      assert.equal(await evaluate('document.querySelector("#card-form-error").hidden'), true);
      assert.equal(await evaluate('document.querySelector("#card-word").value'), '');
      assert.equal(await evaluate('document.querySelector("#card-zh").value'), '');
      assert.equal(await evaluate('document.querySelector("#card-en").value'), '');
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1629 条');
      assert.deepEqual(parseCount(snap.activeText), { words: 749, sentences: 1629 });
      const cardMeta = await run(() => {
        const item = [...document.querySelectorAll('#card-list .card-item')].find((entry) => entry.querySelector('.card-word')?.textContent === 'Quokka');
        if (!item) return null;
        return {
          pills: [...item.querySelectorAll('.pill')].map((pill) => pill.textContent),
          zh: item.querySelector('.pair-zh').textContent,
          en: item.querySelector('.pair-en').textContent,
          word: item.querySelector('.card-word').textContent,
        };
      });
      assert.deepEqual(cardMeta, {
        word: 'Quokka',
        pills: ['自制', '待复习'],
        zh: '短尾矮袋鼠很友好',
        en: 'The quokka is friendly.',
      });
    });

    await record('制作闪卡：重复句被拒绝、保留输入、不新增', async () => {
      await fillCardForm('Quokka', ' 短尾矮袋鼠很友好 ', 'The   quokka is friendly.');
      await click('#card-submit');
      assert.equal(await evaluate('document.querySelector("#card-form-error").hidden'), false);
      assert.match(await evaluate('document.querySelector("#card-form-error").textContent'), /重复/);
      assert.equal(await evaluate('document.querySelector("#card-form-feedback").hidden'), true);
      assert.equal(await evaluate('document.querySelector("#card-list").querySelectorAll(".card-item").length'), 1629);
      await fillCardForm('quokka', '短尾矮袋鼠\n喜欢微笑', 'The quokka smiles.\nIt looks happy.');
      await click('#card-submit');
      assert.equal(await evaluate('document.querySelector("#card-form-error").hidden'), true);
      assert.match(await evaluate('document.querySelector("#card-form-feedback").textContent'), /已加入「Quokka」/);
      assert.equal(await evaluate('document.querySelector("#card-list").querySelectorAll(".card-item").length'), 1630);
      const snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 749, sentences: 1630 });
    });

    await record('管理闪卡：按中文搜索并清空，多行例句保留换行', async () => {
      await setField('#card-search', '矮袋鼠');
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1630 条 · 显示 2 条');
      const found = await run(() => [...document.querySelectorAll('#card-list .card-item')].map((item) => ({
        word: item.querySelector('.card-word').textContent,
        zh: item.querySelector('.pair-zh').textContent,
        en: item.querySelector('.pair-en').textContent,
        whiteSpace: getComputedStyle(item.querySelector('.pair-en')).whiteSpace,
      })));
      assert.equal(found.length, 2);
      assert.deepEqual(found.map((entry) => entry.word), ['Quokka', 'Quokka']);
      assert.ok(found.some((entry) => entry.zh === '短尾矮袋鼠\n喜欢微笑' && entry.en === 'The quokka smiles.\nIt looks happy.'));
      assert.equal(found[0].whiteSpace, 'pre-wrap');
      await screenshot('desktop-manage-dialog.png');
      await click('#card-search-clear');
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1630 条');
      assert.equal(await evaluate('document.querySelector("#card-search").value'), '');
    });

    await record('编辑自制闪卡：回填表单、保存修改、列表即时更新', async () => {
      await run(() => {
        const item = [...document.querySelectorAll('#card-list .card-item')].find((entry) => entry.querySelector('.card-word')?.textContent === 'Quokka' && entry.querySelector('.pair-en')?.textContent.includes('friendly'));
        if (!item) throw new Error('找不到 Quokka 自制卡片');
        item.querySelector('.card-actions .btn').click();
        return true;
      });
      await delay(120);
      assert.equal(await evaluate('document.querySelector("#card-form-title").textContent'), '编辑闪卡');
      assert.match(await evaluate('document.querySelector("#card-edit-badge").textContent'), /正在编辑：Quokka · 自制/);
      assert.equal(await evaluate('document.querySelector("#card-submit").textContent'), '保存修改');
      assert.equal(await evaluate('document.querySelector("#card-cancel-edit").hidden'), false);
      assert.equal(await evaluate('document.querySelector("#card-word").value'), 'Quokka');
      assert.equal(await evaluate('document.querySelector("#card-zh").value'), '短尾矮袋鼠很友好');
      await setField('#card-zh', '短尾矮袋鼠很友好（已改）');
      await click('#card-submit');
      assert.match(await evaluate('document.querySelector("#card-form-feedback").textContent'), /已保存修改：「Quokka」/);
      assert.equal(await evaluate('document.querySelector("#card-form-title").textContent'), '新增闪卡');
      assert.equal(await evaluate('document.querySelector("#card-submit").textContent'), '收进本子');
      assert.equal(await evaluate('document.querySelector("#card-cancel-edit").hidden'), true);
      assert.equal(await evaluate('document.querySelector("#card-list").querySelectorAll(".card-item").length'), 1630);
      const edited = await run(() => {
        const item = [...document.querySelectorAll('#card-list .card-item')].find((entry) => entry.querySelector('.card-word')?.textContent === 'Quokka' && entry.querySelector('.pair-en')?.textContent.includes('friendly'));
        return item ? { zh: item.querySelector('.pair-zh').textContent, en: item.querySelector('.pair-en').textContent } : null;
      });
      assert.deepEqual(edited, { zh: '短尾矮袋鼠很友好（已改）', en: 'The quokka is friendly.' });
    });

    await record('编辑导入例句并改单词：移到目标组、重新搜索验证', async () => {
      await setField('#card-search', 'She abandoned hope');
      let countText = await evaluate('document.querySelector("#card-count").textContent');
      assert.equal(countText, '共 1630 条 · 显示 1 条');
      const before = await run(() => {
        const item = document.querySelector('#card-list .card-item');
        return {
          word: item.querySelector('.card-word').textContent,
          pills: [...item.querySelectorAll('.pill')].map((pill) => pill.textContent),
          zh: item.querySelector('.pair-zh').textContent,
          en: item.querySelector('.pair-en').textContent,
        };
      });
      assert.deepEqual(before, {
        word: 'abandon',
        pills: ['导入', '待复习'],
        zh: '她对和解不再抱有希望',
        en: 'She abandoned hope of any reconciliation',
      });
      await run(() => {
        document.querySelector('#card-list .card-item .card-actions .btn').click();
        return true;
      });
      await delay(120);
      assert.match(await evaluate('document.querySelector("#card-edit-badge").textContent'), /正在编辑：abandon · 导入/);
      await fillCardForm('Aboard', '登机带来的希望', 'Aboard hope');
      await click('#card-submit');
      assert.match(await evaluate('document.querySelector("#card-form-feedback").textContent'), /已保存修改：「aboard」/);
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1630 条 · 显示 0 条');
      assert.match(await evaluate('document.querySelector("#card-list .empty-list").textContent'), /没有找到匹配的闪卡/);
      await setField('#card-search', 'Aboard hope');
      countText = await evaluate('document.querySelector("#card-count").textContent');
      assert.equal(countText, '共 1630 条 · 显示 1 条');
      const after = await run(() => {
        const item = document.querySelector('#card-list .card-item');
        return {
          word: item.querySelector('.card-word').textContent,
          pills: [...item.querySelectorAll('.pill')].map((pill) => pill.textContent),
          zh: item.querySelector('.pair-zh').textContent,
          en: item.querySelector('.pair-en').textContent,
        };
      });
      assert.deepEqual(after, { word: 'aboard', pills: ['导入', '待复习'], zh: '登机带来的希望', en: 'Aboard hope' });
    });

    await record('删除导入例句（本机隐藏）并撤销，确认提示明确', async () => {
      const dialogsBefore = dialogLog.length;
      await click('#card-list .card-item .btn-danger');
      assert.equal(dialogLog.length, dialogsBefore + 1);
      assert.match(dialogLog[dialogLog.length - 1].message, /不会改动 Obsidian/);
      assert.equal(await evaluate('document.querySelector("#card-list-notice").hidden'), false);
      assert.match(await evaluate('document.querySelector("#card-list-notice-text").textContent'), /已删除这条例句/);
      assert.equal(await evaluate('document.querySelector("#card-list-undo").hidden'), false);
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1629 条 · 显示 0 条');
      const st = await storageState();
      assert.equal(st.deletedImported.length, 1);
      await click('#card-list-undo');
      assert.equal(await evaluate('document.querySelector("#card-list-notice").hidden'), true);
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1630 条 · 显示 1 条');
      assert.equal(await evaluate('document.querySelector("#card-list").querySelectorAll(".card-item").length'), 1);
      const restored = await storageState();
      assert.equal(restored.deletedImported.length, 0);
      assert.equal(Object.keys(restored.importEdits).length, 1);
    });

    await record('删除自制闪卡与撤销，删除最后一条后整词组消失', async () => {
      await setField('#card-search', 'Quokka');
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1630 条 · 显示 2 条');
      const deleteSecond = () => run(() => {
        const item = [...document.querySelectorAll('#card-list .card-item')].find((entry) => entry.querySelector('.pair-en')?.textContent.includes('It looks happy.'));
        if (!item) throw new Error('找不到第二张 Quokka 卡片');
        item.querySelector('.btn-danger').click();
        return true;
      });
      await deleteSecond();
      await delay(120);
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1629 条 · 显示 1 条');
      assert.match(await evaluate('document.querySelector("#card-list-notice-text").textContent'), /已删除这条例句/);
      await click('#card-list-undo');
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1630 条 · 显示 2 条');
      await deleteSecond();
      await delay(120);
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1629 条 · 显示 1 条');
      await click('#card-list .card-item .btn-danger');
      await delay(120);
      assert.equal(await evaluate('document.querySelector("#card-count").textContent'), '共 1628 条 · 显示 0 条');
      assert.match(await evaluate('document.querySelector("#card-list .empty-list").textContent'), /没有找到匹配的闪卡/);
      let snap = await pageSnapshot();
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      assert.deepEqual(parseCount(snap.proficientText), { words: 0, sentences: 0 });
      await click('#card-search-clear');
      const hasQuokka = await run(() => [...document.querySelectorAll('#card-list .card-item')].some((item) => item.querySelector('.card-word')?.textContent === 'Quokka'));
      assert.equal(hasQuokka, false);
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

    await record('备份导出：下载 JSON 包含熟练、自制、编辑/删除记录与偏好', async () => {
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
      assert.deepEqual(backup.prefs, { cover: 'none', showWord: true, tab: 'active' });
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

    await record('导入备份：整体替换状态、切到熟练页可见、恢复自制卡与修改', async () => {
      const backup = {
        schema: 'words-reviewer-backup',
        version: 1,
        exportedAt: '2026-12-28T00:00:00.000Z',
        proficient: { aboard: '2026-12-28T00:00:00.000Z' },
        customCards: [{ id: 'c-import-1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'The quokka is friendly.', createdAt: '2026-12-28T00:00:00.000Z' }],
        importEdits: { [editId]: { word: 'Aboard', zh: '备份恢复的句子', en: 'Backup restored sentence', updatedAt: '2026-12-28T00:00:00.000Z' } },
        deletedImported: [],
        prefs: { cover: 'zh', showWord: true, tab: 'active' },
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
      assert.deepEqual(savedAfterBackup.prefs, { cover: 'zh', showWord: true, tab: 'active' });
      let snap = await pageSnapshot();
      assert.equal(snap.cover, 'zh');
      assert.equal(snap.showWord, 'true');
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

    await record('localStorage 不可用：显示持续提示、仍可在内存中操作、重载后恢复原状态', async () => {
      const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `Storage.prototype.setItem = function () { throw new DOMException('blocked for test', 'QuotaExceededError'); };`,
      });
      await reload();
      let snap = await pageSnapshot();
      assert.equal(snap.bannerHidden, false);
      assert.match(snap.bannerText, /不会在刷新后保留/);
      assert.deepEqual(parseCount(snap.activeText), { words: 748, sentences: 1628 });
      await click('#btn-create');
      await fillCardForm('Wombat', '袋熊很可爱', 'The wombat is cute.');
      await click('#card-submit');
      const feedback = await evaluate('document.querySelector("#card-form-feedback").textContent');
      assert.match(feedback, /已加入「Wombat」/);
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
      assert.deepEqual(JSON.parse(JSON.stringify(await storageState())), JSON.parse(JSON.stringify(savedAfterBackup)));
    });

    await record('窄屏 390×844：无整页横向溢出、左右两页可读、遮罩仍正确', async () => {
      await click('[data-cover-value="none"]');
      await click('#toggle-word');
      await setViewport(390, 844);
      await reload();
      const metrics = await run(() => {
        const notebook = document.querySelector('#notebook').getBoundingClientRect();
        const tabs = document.querySelector('#tabs').getBoundingClientRect();
        const zh = document.querySelector('.side-zh').getBoundingClientRect();
        const en = document.querySelector('.side-en').getBoundingClientRect();
        const buttons = [...document.querySelectorAll('.action-group .btn')].map((btn) => {
          const rect = btn.getBoundingClientRect();
          return { text: btn.textContent, left: rect.left, right: rect.right, width: rect.width };
        });
        const action = document.querySelector('.group-action').getBoundingClientRect();
        return {
          innerWidth: window.innerWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
          notebook: { left: notebook.left, right: notebook.right, width: notebook.width },
          tabs: { left: tabs.left, right: tabs.right, width: tabs.width },
          zh: { left: zh.left, right: zh.right, width: zh.width },
          en: { left: en.left, right: en.right, width: en.width },
          buttons,
          action: { left: action.left, right: action.right },
          cover: document.querySelector('#notebook').dataset.cover,
          showWord: document.querySelector('#notebook').dataset.showWord,
          zhFontSize: getComputedStyle(document.querySelector('.side-zh')).fontSize,
          enFontSize: getComputedStyle(document.querySelector('.side-en')).fontSize,
        };
      });
      assert.equal(metrics.innerWidth, 390);
      assert.ok(metrics.docScrollWidth <= 391, `documentElement.scrollWidth=${metrics.docScrollWidth}`);
      assert.ok(metrics.bodyScrollWidth <= 391, `body.scrollWidth=${metrics.bodyScrollWidth}`);
      assert.ok(metrics.notebook.left >= 0 && metrics.notebook.right <= 391, JSON.stringify(metrics.notebook));
      assert.ok(metrics.tabs.left >= 0 && metrics.tabs.right <= 391, JSON.stringify(metrics.tabs));
      assert.ok(metrics.zh.left >= metrics.notebook.left && metrics.zh.right <= metrics.notebook.right, '中文列超出本子');
      assert.ok(metrics.en.left >= metrics.notebook.left && metrics.en.right <= metrics.notebook.right, '英文列超出本子');
      assert.ok(metrics.zh.width > 110 && metrics.en.width > 110, `列宽过窄：zh=${metrics.zh.width}, en=${metrics.en.width}`);
      assert.ok(metrics.zh.right <= metrics.en.left + 1, '左右两页应并排');
      assert.equal(metrics.buttons.length, 4);
      assert.ok(metrics.buttons.every((btn) => btn.left >= 0 && btn.right <= 391), JSON.stringify(metrics.buttons));
      assert.ok(metrics.action.left >= 0 && metrics.action.right <= 391, '组头按钮超出屏幕');
      assert.equal(metrics.cover, 'none');
      assert.equal(metrics.showWord, 'false');
      await screenshot('mobile-uncovered.png');
      await click('[data-cover-value="en"]');
      const snap = await pageSnapshot();
      assert.equal(snap.cover, 'en');
      assert.equal(snap.enVisibility, 'hidden');
      assert.equal(snap.zhVisibility, 'visible');
      assert.ok(Math.abs(snap.sheetWidth - snap.notebookWidth / 2) <= 2, '窄屏遮纸宽度应为半页');
      await screenshot('mobile-covered-en.png');
      await click('[data-cover-value="none"]');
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
