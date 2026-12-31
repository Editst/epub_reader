'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROME_BINARY,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('Chrome binary not found; set CHROME_PATH or CHROME_BINARY');
}

async function waitUntil(fn, timeoutMs = 45000, pollMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error(`Timeout waiting for condition (${timeoutMs}ms)`);
}


class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    this.events = [];
    this.eventListeners = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
        const listeners = this.eventListeners.get(msg.method);
        if (listeners && listeners.size > 0) {
          for (const fn of [...listeners]) fn(msg.params, msg);
        }
      }
    });
  }

  on(method, fn) {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  static async connect(wsUrl) {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('CDPClient requires Node >= 22 with globalThis.WebSocket');
    }
    const ws = new globalThis.WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = (e) => reject(new Error('CDP error: ' + (e?.error?.message || e?.message || 'WebSocket connection error')));
    });
    return new CDPClient(ws);
  }

  send(method, params = {}) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  resetEvents() {
    this.events.length = 0;
  }

  assertCleanRuntime(label = 'Chrome session', opts = {}) {
    const exceptions = this.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    assert.equal(
      exceptions.length,
      0,
      `${label}: unexpected Runtime.exceptionThrown: ${JSON.stringify(exceptions)}`
    );
    const ignoreUrls = opts.ignoreNetworkUrls || [];
    const cspOrConsoleErrors = this.events.filter((e) => {
      if (e.method === 'Log.entryAdded') {
        const entry = e.params?.entry;
        if (
          entry?.source === 'network' &&
          ignoreUrls.some((re) => (typeof re === 'string' ? entry.url === re : re.test(entry.url || '')))
        ) {
          return false;
        }
        return entry && (
          entry.source === 'security' ||
          entry.level === 'error' ||
          /Content Security Policy/i.test(entry.text || '')
        );
      }
      if (e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error') {
        return true;
      }
      return false;
    });
    assert.equal(
      cspOrConsoleErrors.length,
      0,
      `${label}: unexpected CSP/console errors: ${JSON.stringify(cspOrConsoleErrors)}`
    );
  }

  close() {
    try { this.ws.close(); } catch (err) { console.warn('[CDP] close error:', err); }
  }
}

async function waitReaderSettled(pClient, timeoutMs = 25000) {
  await waitUntil(() => pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
    const overlay = document.getElementById('loading-overlay');
    const rm = document.getElementById('reader-main');
    return !!sec && !!rm?.classList.contains('is-visible') && (!overlay || overlay.classList.contains('is-hidden'));
  })()`), timeoutMs, 25);
}

async function resetExtensionState(pClient, urls) {
  const ready = await pClient.eval(`typeof EpubStorage !== 'undefined' && location.protocol === 'chrome-extension:'`).catch(() => false);
  if (!ready) {
    await pClient.send('Page.navigate', { url: urls.home });
    await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && document.readyState === 'complete'`), 10000, 25);
  }
  await pClient.eval(`(async () => {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('epub_pf_') || k === 'epub_ui_theme_cache') localStorage.removeItem(k);
    }
    await EpubStorage.removeAllBooks();
    await EpubStorage.savePreferences({
      theme: 'light',
      homeTheme: 'dark',
      layout: 'paginated',
      spread: 'auto',
      fontSize: 18,
      lineHeight: 1.8,
      readingWidth: 'medium'
    });
  })()`);
}

async function importFixturesInPage(pClient, urls, fixtureList) {
  const ready = await pClient.eval(`typeof EpubStorage !== 'undefined' && location.protocol === 'chrome-extension:'`).catch(() => false);
  if (!ready) {
    await pClient.send('Page.navigate', { url: urls.home });
    await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && document.readyState === 'complete'`), 10000, 25);
  }
  return pClient.eval(`(async () => {
    const toFile = (b64, name) => {
      const raw = atob(b64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return new File([bytes], name, { type: 'application/epub+zip' });
    };
    const ids = {};
    for (const item of ${JSON.stringify(fixtureList)}) {
      const res = await EpubStorage.importBookFile(toFile(item.base64, item.name), { skipLRU: true });
      ids[item.key] = res.bookId;
    }
    return ids;
  })()`);
}

async function launchExtensionSession(options = {}) {
  const chromeBin = findChromeBinary();
  const prefix = options.prefix || 'epub-cdp-';
  const windowSize = options.windowSize || '1280,900';
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const proc = childProcess.spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    `--window-size=${windowSize}`,
    '--enable-unsafe-extension-debugging',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let bClient = null;
  let pClient = null;
  try {
    let cdpPort = 0;
    let browserWsUrl = null;
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    await waitUntil(async () => {
      try {
        if (!fs.existsSync(portFile)) return false;
        const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        const parsedPort = Number(lines[0]);
        if (!Number.isInteger(parsedPort) || parsedPort <= 0) return false;
        cdpPort = parsedPort;
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) {
          browserWsUrl = (await r.json()).webSocketDebuggerUrl;
          return true;
        }
      } catch (err) { void err; }
      return false;
    }, 15000, 25);

    bClient = await CDPClient.connect(browserWsUrl);
    const { id: extId } = await bClient.send('Extensions.loadUnpacked', { path: SRC_DIR });
    const urls = {
      home: `chrome-extension://${extId}/home/home.html`,
      popup: `chrome-extension://${extId}/popup/popup.html`,
      reader: `chrome-extension://${extId}/reader/reader.html`
    };

    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    pClient = await CDPClient.connect(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await pClient.send('Page.enable');
    await pClient.send('Runtime.enable');
    await pClient.send('Log.enable');
    if (options.enableDOM) await pClient.send('DOM.enable');
    if (options.enablePerformance) await pClient.send('Performance.enable');
    if (options.addScriptOnNewDoc) {
      await pClient.send('Page.addScriptToEvaluateOnNewDocument', { source: options.addScriptOnNewDoc });
    }

    const extraClients = [];
    async function openTab(url) {
      const { targetId } = await bClient.send('Target.createTarget', { url });
      let tabTarget = null;
      await waitUntil(async () => {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        tabTarget = list.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
        return !!tabTarget;
      }, 10000, 40);
      const client = await CDPClient.connect(tabTarget.webSocketDebuggerUrl);
      extraClients.push(client);
      await client.send('Page.enable');
      await client.send('Runtime.enable');
      await client.send('Log.enable');
      return {
        targetId,
        client,
        async closeTab() {
          client.close();
          try { await bClient.send('Target.closeTarget', { targetId }); } catch (_) { /* ignore */ }
        }
      };
    }

    return {
      extId,
      urls,
      bClient,
      pClient,
      openTab,
      assertCleanRuntime(label, opts) {
        pClient.assertCleanRuntime(label, opts);
        extraClients.forEach((client, idx) => {
          client.assertCleanRuntime(`${label} (extraTab#${idx + 1})`, opts);
        });
      },
      async close() {
        for (const c of extraClients) { try { c.close(); } catch (_) { /* ignore */ } }
        if (pClient) pClient.close();
        if (bClient) bClient.close();
        try { proc.kill(); } catch (err) { console.warn('[CDP] kill error:', err); }
        await delay(150);
        try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (err) {
          await delay(150);
          try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (err2) {
            console.warn('[CDP] profile cleanup error:', err2);
          }
        }
      }
    };
  } catch (err) {
    if (pClient) pClient.close();
    if (bClient) bClient.close();
    try { proc.kill(); } catch (killErr) { void killErr; }
    await delay(200);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
    throw err;
  }
}

module.exports = {
  REPO_ROOT,
  SRC_DIR,
  delay,
  findChromeBinary,
  waitUntil,
  waitReaderSettled,
  resetExtensionState,
  importFixturesInPage,
  CDPClient,
  launchExtensionSession
};
