'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const crypto = require('node:crypto');
const net = require('node:net');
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


class MinimalNodeWebSocket {
  constructor(wsUrl) {
    this._listeners = new Map();
    this._buf = Buffer.alloc(0);
    this._upgraded = false;
    this._fragments = [];
    this.onopen = null;
    this.onerror = null;

    const u = new URL(wsUrl);
    const port = Number(u.port || 80);
    const host = u.hostname || '127.0.0.1';
    const key = crypto.randomBytes(16).toString('base64');

    this._socket = net.createConnection({ host, port }, () => {
      const req = [
        `GET ${u.pathname}${u.search} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        ''
      ].join('\r\n');
      this._socket.write(req);
    });

    this._socket.on('error', (err) => {
      if (typeof this.onerror === 'function') this.onerror(err);
    });

    this._socket.on('data', (chunk) => {
      this._buf = Buffer.concat([this._buf, chunk]);
      if (!this._upgraded) {
        const idx = this._buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const header = this._buf.subarray(0, idx).toString('utf8');
        this._buf = this._buf.subarray(idx + 4);
        if (!/^HTTP\/1\.1 101\b/i.test(header)) {
          if (typeof this.onerror === 'function') this.onerror(new Error('WebSocket handshake failed'));
          this._socket.destroy();
          return;
        }
        this._upgraded = true;
        if (typeof this.onopen === 'function') this.onopen();
      }
      this._drainFrames();
    });
  }

  addEventListener(type, fn) {
    const list = this._listeners.get(type) || [];
    list.push(fn);
    this._listeners.set(type, list);
  }

  _emit(type, ev) {
    for (const fn of this._listeners.get(type) || []) fn(ev);
  }

  _drainFrames() {
    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        len = Number(this._buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this._buf.length < offset + maskLen + len) return;
      let payload = this._buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this._buf.subarray(offset, offset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this._buf = this._buf.subarray(offset + maskLen + len);

      if (opcode === 0x8) { // close
        this.close();
        return;
      }
      if (opcode === 0x9) { // ping -> pong
        this._sendFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x0a) continue; // pong
      if (opcode === 0x1 || opcode === 0x2) {
        this._fragments = [payload];
      } else if (opcode === 0x0) {
        this._fragments.push(payload);
      }
      if (fin && this._fragments.length > 0) {
        const full = Buffer.concat(this._fragments);
        this._fragments = [];
        this._emit('message', { data: full.toString('utf8') });
      }
    }
  }

  _sendFrame(opcode, payloadBuf) {
    const len = payloadBuf.length;
    const mask = crypto.randomBytes(4);
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
    this._socket.write(Buffer.concat([header, mask, masked]));
  }

  send(text) {
    this._sendFrame(0x01, Buffer.from(String(text), 'utf8'));
  }

  close() {
    try { this._socket.end(); } catch (_) { /* ignore */ }
    try { this._socket.destroy(); } catch (_) { /* ignore */ }
  }
}

const WebSocketCtor = typeof globalThis.WebSocket === 'function' ? globalThis.WebSocket : MinimalNodeWebSocket;

class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocketCtor(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = (e) => reject(new Error('CDP error: ' + (e.message || 'unknown')));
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
  })()`), timeoutMs, 50);
}

async function launchExtensionSession(options = {}) {
  const chromeBin = findChromeBinary();
  const prefix = options.prefix || 'epub-cdp-';
  const windowSize = options.windowSize || '1280,900';
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cdpPort = 19600 + Math.floor(Math.random() * 350);
  const proc = childProcess.spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    `--window-size=${windowSize}`,
    '--enable-unsafe-extension-debugging',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let bClient = null;
  let pClient = null;
  try {
    let browserWsUrl = null;
    await waitUntil(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) {
          browserWsUrl = (await r.json()).webSocketDebuggerUrl;
          return true;
        }
      } catch (err) { void err; }
      return false;
    }, 15000, 100);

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
        await delay(300);
        try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (err) {
          console.warn('[CDP] profile cleanup error:', err);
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
  CDPClient,
  launchExtensionSession
};
