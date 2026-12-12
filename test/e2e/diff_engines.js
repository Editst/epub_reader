/**
 * test/e2e/diff_engines.js
 * Phase 3a 真机 Chrome 159 双引擎差分测试：
 * 默认 epub.js 引擎 vs ?engine=native 原生引擎
 * 覆盖：《九故事》、《鱼不存在》及 5 套合成边界/XSS 夹具。
 */
'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { writeFixtureSet } = require('../fixtures/epub_fixtures');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');
const DEFAULT_CHROME_BIN = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BINARY,
    DEFAULT_CHROME_BIN,
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('Chrome binary not found');
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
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
      throw new Error('Eval failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch (err) { console.warn('[Diff] CDP close error:', err); }
  }
}

async function waitUntil(fn, timeoutMs = 30000, pollMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error('Timeout waiting for condition');
}

async function openBookInReader(pClient, readerUrl, epubPath, isNative) {
  await pClient.send('Page.navigate', { url: readerUrl });
  await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && !!document.getElementById('file-input')`), 15000, 50);
  await delay(150);

  const doc = await pClient.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await pClient.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
  const t0 = await pClient.eval(`performance.now()`);
  await pClient.send('DOM.setFileInputFiles', { nodeId, files: [epubPath] });

  await waitUntil(() => pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const body = iframe?.contentDocument?.body;
    const overlay = document.getElementById('loading-overlay');
    const readyFlag = ${isNative ? '!!window.__NATIVE_ENGINE__' : 'true'};
    return readyFlag && !!body && body.innerText.trim().length >= 0 && (!overlay || overlay.classList.contains('is-hidden')) && document.getElementById('reader-main')?.classList.contains('is-visible');
  })()`), 30000, 30);
  const t1 = await pClient.eval(`performance.now()`);

  return pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const idoc = iframe?.contentDocument;
    const tocLabels = Array.from(document.querySelectorAll('#toc-container .toc-item')).map(el => el.textContent.trim());
    const fnLinks = Array.from(idoc?.querySelectorAll('a.__epub-fn-ref') || []).map(a => a.textContent.trim());
    return {
      openWallMs: ${+(t1 - t0).toFixed(2)},
      title: document.getElementById('book-title')?.textContent?.trim() || '',
      tocCount: tocLabels.length,
      tocSample: tocLabels.slice(0, 8),
      textLen: (idoc?.body?.innerText || '').trim().length,
      textHead: (idoc?.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      fnCount: fnLinks.length,
      hasMath: Boolean(idoc?.querySelector('math')),
      xssTriggered: Boolean(window.__INLINE_XSS || window.__IMG_XSS || window.__SVG_XSS || window.__JS_LINK_XSS || window.__AUTHOR_XSS)
    };
  })()`);
}

async function runDiff() {
  const chromeBin = findChromeBinary();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-diff-'));
  const fixtureDir = path.join(profileDir, 'fixtures');
  const fixturePaths = writeFixtureSet(fixtureDir);
  const cdpPort = 19800 + Math.floor(Math.random() * 200);

  const proc = childProcess.spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--window-size=1280,900',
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
      } catch (err) {
        void err;
      }
      return false;
    }, 15000, 100);

    bClient = await CDPClient.connect(browserWsUrl);
    const { id: extId } = await bClient.send('Extensions.loadUnpacked', { path: SRC_DIR });
    const legacyUrl = `chrome-extension://${extId}/reader/reader.html`;
    const nativeUrl = `chrome-extension://${extId}/reader/reader.html?engine=native`;

    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    pClient = await CDPClient.connect(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await pClient.send('Page.enable');
    await pClient.send('Runtime.enable');
    await pClient.send('DOM.enable');

    const realBooks = [
      path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub'),
      path.join(REPO_ROOT, '鱼不存在 - 露露·米勒.epub')
    ].filter((p) => fs.existsSync(p));

    const results = { realBooks: {}, fixtures: {} };

    for (const bookPath of realBooks) {
      const name = path.basename(bookPath);
      const leg = await openBookInReader(pClient, legacyUrl, bookPath, false);
      const nat = await openBookInReader(pClient, nativeUrl, bookPath, true);

      assert.equal(nat.tocCount, leg.tocCount, `${name} TOC count mismatch: ${nat.tocCount} vs ${leg.tocCount}`);
      assert.deepEqual(nat.tocSample, leg.tocSample, `${name} TOC sample mismatch`);
      assert.equal(nat.xssTriggered, false);

      // 验证原生引擎第 3 章渲染文本非空、1000 条高亮、布局切换与 Blob URL 计数
      const stress = await pClient.eval(`(async () => {
        const { book, renderer } = window.__NATIVE_ENGINE__;
        const sIdx = Math.min(5, book.spine.length - 1);
        await renderer.display({ spineIndex: sIdx, offset: 0 });
        const beforeTextLen = EpubAnchor.buildTextIndex(renderer.iframe.contentDocument.getElementById('epub-stage')).totalLength;
        const tLayout0 = performance.now();
        await renderer.setLayout('scrolled');
        const toScrolledMs = +(performance.now() - tLayout0).toFixed(2);
        const tLayout1 = performance.now();
        await renderer.setLayout('paginated');
        const toPaginatedMs = +(performance.now() - tLayout1).toFixed(2);

        const locAfter = renderer.getCurrentLocation();
        const idx = EpubAnchor.buildTextIndex(renderer.iframe.contentDocument.getElementById('epub-stage'));
        const hls = [];
        const activeS = locAfter ? locAfter.spineIndex : sIdx;
        for (let i = 0; i < 1000 && i * 2 + 2 < idx.totalLength; i++) {
          hls.push({ id: 'h' + i, s: activeS, o: i * 2, e: i * 2 + 2, text: idx.text.slice(i * 2, i * 2 + 2), color: '#ffeb3b' });
        }
        const tHl0 = performance.now();
        renderer.setHighlights(hls);
        const hlMs = +(performance.now() - tHl0).toFixed(2);

        const corpusRes = await book.ensureMetricsAndCorpus();
        const blobCountBeforeDestroy = book.blobUrls.size;
        return {
          beforeTextLen,
          afterSpineIndex: activeS,
          chapterTextLen: idx.totalLength,
          toScrolledMs,
          toPaginatedMs,
          hlCount: hls.length,
          hlMs,
          totalUnits: corpusRes.totalUnits,
          blobCountBeforeDestroy
        };
      })()`);
      assert.ok(stress.chapterTextLen > 100, `${name} chapter 3 must render text`);
      assert.ok(stress.hlMs < 15, `${name} highlight render too slow: ${stress.hlMs}ms`);

      results.realBooks[name] = { legacy: leg, native: nat, stress };
    }

    // 5 套边界夹具验证
    for (const [fname, fpath] of Object.entries(fixturePaths)) {
      const nat = await openBookInReader(pClient, nativeUrl, fpath, true);
      assert.equal(nat.xssTriggered, false, `${fname} XSS must be blocked`);
      if (fname === 'fixture_mathml.epub') assert.equal(nat.hasMath, true, 'MathML must be preserved');
      if (fname === 'fixture_edge_cases.epub') {
        assert.ok(nat.fnCount >= 1, 'Edge fixture EPUB3 footnote must be detected');
      }
      results.fixtures[fname] = nat;
    }

    // 10 轮切书 Blob URL 泄漏检查
    if (realBooks.length > 0) {
      const b64 = fs.readFileSync(realBooks[0]).toString('base64');
      const leakCheck = await pClient.eval(`(async () => {
        const bin = atob(${JSON.stringify(b64)});
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        let maxRemaining = 0;
        for (let r = 0; r < 10; r++) {
          const b = await EpubBook.open(u8);
          await b.getSectionRawHtml(Math.min(2, b.spine.length - 1));
          const c = await b.getCoverBlob();
          void c;
          b.destroy();
          maxRemaining = Math.max(maxRemaining, b.blobUrls.size);
        }
        return { rounds: 10, maxRemainingBlobUrls: maxRemaining };
      })()`);
      assert.equal(leakCheck.maxRemainingBlobUrls, 0);
      results.blobLeakCheck = leakCheck;
    }

    console.log(JSON.stringify(results, null, 2));
  } finally {
    if (pClient) pClient.close();
    if (bClient) bClient.close();
    try { proc.kill(); } catch (err) { console.warn('[Diff] kill error:', err); }
    await delay(300);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (err) { console.warn('[Diff] cleanup error:', err); }
  }
}

runDiff().catch((err) => {
  console.error('[Diff] FAILED:', err);
  process.exitCode = 1;
});
