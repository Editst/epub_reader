/**
 * test/bench/run_bench.js
 * 统一可复现静态规模 + Node 微基准 + 真实 Chrome 159 CDP E2E 基准运行器。
 * 用法：
 *   node test/bench/run_bench.js
 *   node test/bench/run_bench.js --chrome
 */
'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const zlib = require('node:zlib');

const { loadWindowScript } = require('../helpers/browser_env');
const { runSpike } = require('./spike_sandbox_iframe');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');
const DEFAULT_CHROME_BIN = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const BOOKS = [
  { key: 'nine_stories', label: '九故事 - J.D.塞林格.epub', path: path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub'), hitQuery: '眼睛', expectedHits: 59, missQuery: '不存在的测试关键词xyz999' },
  { key: 'why_fish', label: '鱼不存在 - 露露·米勒.epub', path: path.join(REPO_ROOT, '鱼不存在 - 露露·米勒.epub'), hitQuery: '达尔文', expectedHits: 30, missQuery: '不存在的测试关键词xyz999' }
];

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function countJsSloc(text) {
  let sloc = 0;
  let inBlock = false;
  let inTemplate = false;
  for (const line of text.split(/\r?\n/)) {
    let i = 0;
    let hasCode = false;
    let inSingle = false;
    let inDouble = false;
    while (i < line.length) {
      const ch = line[i];
      const next = line[i + 1];
      if (inBlock) {
        if (ch === '*' && next === '/') { inBlock = false; i += 2; }
        else i++;
        continue;
      }
      if (inSingle) {
        hasCode = true;
        if (ch === '\\') { i += 2; continue; }
        if (ch === '\'') inSingle = false;
        i++;
        continue;
      }
      if (inDouble) {
        hasCode = true;
        if (ch === '\\') { i += 2; continue; }
        if (ch === '"') inDouble = false;
        i++;
        continue;
      }
      if (inTemplate) {
        hasCode = true;
        if (ch === '\\') { i += 2; continue; }
        if (ch === '`') inTemplate = false;
        i++;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { inBlock = true; i += 2; continue; }
      if (ch === '\'') { inSingle = true; hasCode = true; i++; continue; }
      if (ch === '"') { inDouble = true; hasCode = true; i++; continue; }
      if (ch === '`') { inTemplate = true; hasCode = true; i++; continue; }
      hasCode = true;
      i++;
    }
    if (hasCode) sloc++;
  }
  return sloc;
}

function countCssSloc(text) {
  let sloc = 0;
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    let i = 0;
    let hasCode = false;
    while (i < line.length) {
      const ch = line[i];
      const next = line[i + 1];
      if (inBlock) {
        if (ch === '*' && next === '/') { inBlock = false; i += 2; }
        else i++;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
      if (ch === '/' && next === '*') { inBlock = true; i += 2; continue; }
      hasCode = true;
      i++;
    }
    if (hasCode) sloc++;
  }
  return sloc;
}

function countHtmlSloc(text) {
  let sloc = 0;
  let inComment = false;
  for (const line of text.split(/\r?\n/)) {
    let i = 0;
    let hasCode = false;
    while (i < line.length) {
      if (inComment) {
        if (line.startsWith('-->', i)) { inComment = false; i += 3; }
        else i++;
        continue;
      }
      const ch = line[i];
      if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
      if (line.startsWith('<!--', i)) { inComment = true; i += 4; continue; }
      hasCode = true;
      i++;
    }
    if (hasCode) sloc++;
  }
  return sloc;
}

function measureStaticMetrics() {
  const files = walkFiles(SRC_DIR).sort();
  const categories = {
    ownJs: { files: 0, loc: 0, sloc: 0, bytes: 0 },
    html: { files: 0, loc: 0, sloc: 0, bytes: 0 },
    css: { files: 0, loc: 0, sloc: 0, bytes: 0 },
    manifest: { files: 0, loc: 0, sloc: 0, bytes: 0 },
    vendor: { files: 0, loc: 0, sloc: 0, bytes: 0 }
  };
  const emptyCatchViolations = [];

  for (const fullPath of files) {
    const rel = path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/');
    const ext = path.extname(fullPath).toLowerCase();
    const buf = fs.readFileSync(fullPath);
    if (!['.js', '.html', '.css', '.json'].includes(ext)) continue;

    const text = buf.toString('utf8');
    const rawLines = text.length === 0 ? [] : (text.endsWith('\n') ? text.slice(0, -1).split(/\r?\n/) : text.split(/\r?\n/));
    const loc = rawLines.length;
    let sloc = rawLines.filter((l) => l.trim().length > 0).length;
    let bucket = null;

    if (rel.startsWith('src/lib/')) {
      bucket = categories.vendor;
      sloc = ext === '.js' ? (text.trim() ? loc : 0) : sloc;
    } else if (ext === '.js') {
      bucket = categories.ownJs;
      sloc = countJsSloc(text);
      const emptyCatchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
      let m;
      while ((m = emptyCatchRe.exec(text)) !== null) {
        const lineNo = text.slice(0, m.index).split(/\r?\n/).length;
        emptyCatchViolations.push(`${rel}:${lineNo}`);
      }
    } else if (ext === '.html') {
      bucket = categories.html;
      sloc = countHtmlSloc(text);
    } else if (ext === '.css') {
      bucket = categories.css;
      sloc = countCssSloc(text);
    } else if (rel === 'src/manifest.json') {
      bucket = categories.manifest;
    }

    if (bucket) {
      bucket.files++;
      bucket.loc += loc;
      bucket.sloc += sloc;
      bucket.bytes += buf.length;
    }
  }

  const ownTotal = ['ownJs', 'html', 'css', 'manifest'].reduce((acc, k) => ({
    files: acc.files + categories[k].files,
    loc: acc.loc + categories[k].loc,
    sloc: acc.sloc + categories[k].sloc,
    bytes: acc.bytes + categories[k].bytes
  }), { files: 0, loc: 0, sloc: 0, bytes: 0 });

  assert.equal(emptyCatchViolations.length, 0, `Empty catch blocks found: ${emptyCatchViolations.join(', ')}`);

  return {
    categories,
    ownTotal,
    vendorBytes: categories.vendor.bytes,
    srcTotalBytes: ownTotal.bytes + categories.vendor.bytes,
    emptyCatchViolations
  };
}

function extractBookPlainTextFromZip(epubPath) {
  const buf = fs.readFileSync(epubPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('EOCD not found in ' + epubPath);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  const texts = [];
  for (let p = cdOff; p < cdOff + cdSize;) {
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nLen = buf.readUInt16LE(p + 28);
    const exLen = buf.readUInt16LE(p + 30);
    const cLen = buf.readUInt16LE(p + 32);
    const lfhOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nLen).toString('utf8');
    if (/\.(xhtml|html|htm)$/i.test(name) && !/nav\.xhtml$/i.test(name)) {
      const start = lfhOff + 30 + buf.readUInt16LE(lfhOff + 26) + buf.readUInt16LE(lfhOff + 28);
      const slice = buf.subarray(start, start + compSize);
      const raw = (method === 0 ? slice : zlib.inflateRawSync(slice)).toString('utf8');
      const stripped = raw
        .replace(/<(head|script|style|noscript|template|rt|rp)\b[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ');
      texts.push(stripped);
    }
    p += 46 + nLen + exLen + cLen;
  }
  return texts.join('\n');
}

function stats(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const pct = (p) => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  return {
    n: s.length,
    min: +s[0].toFixed(3),
    p50: +pct(50).toFixed(3),
    p95: +pct(95).toFixed(3),
    max: +s[s.length - 1].toFixed(3)
  };
}

function runNodeMicrobenchmarks() {
  loadWindowScript(path.join(REPO_ROOT, 'src/utils/utils.js'));
  const Utils = global.Utils;
  const results = {};

  for (const book of BOOKS) {
    if (!fs.existsSync(book.path)) continue;
    const text = extractBookPlainTextFromZip(book.path);

    // Warmup
    let units = 0;
    for (let i = 0; i < 3; i++) {
      units = Utils.countReadingUnits(text);
    }

    if (typeof global.gc === 'function') global.gc();
    const heapBefore = process.memoryUsage().heapUsed;
    const times = [];
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      units = Utils.countReadingUnits(text);
      times.push(performance.now() - t0);
    }
    const heapAfter = process.memoryUsage().heapUsed;

    results[book.key] = {
      label: book.label,
      textLength: text.length,
      readingUnits: units,
      countReadingUnitsMs: stats(times),
      heapDeltaMB: +((heapAfter - heapBefore) / 1048576).toFixed(2)
    };
  }

  return results;
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BINARY,
    DEFAULT_CHROME_BIN,
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('Chrome binary not found; set CHROME_BINARY env var');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    try { this.ws.close(); } catch (err) { console.warn('[Bench] close error:', err); }
  }
}

async function waitUntil(fn, timeoutMs = 60000, pollMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error('Timeout waiting for condition');
}

const E2E_HOOK_SCRIPT = `(() => {
  if (window.__E2E_BENCH_HOOK__) return;
  window.__E2E_BENCH_HOOK__ = true;
  const B = window.__E2E_BENCH__ = {
    openToFirstRenderLogMs: null,
    contentUnitsReadyAt: null,
    activeBlobUrls: new Set(),
    createdBlobUrlsTotal: 0,
    revokedBlobUrlsTotal: 0,
    book: null,
    renderer: null
  };

  const origCreateObj = URL.createObjectURL.bind(URL);
  const origRevokeObj = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = function (blob) {
    const u = origCreateObj(blob);
    B.activeBlobUrls.add(u);
    B.createdBlobUrlsTotal++;
    return u;
  };
  URL.revokeObjectURL = function (u) {
    B.activeBlobUrls.delete(u);
    B.revokedBlobUrlsTotal++;
    return origRevokeObj(u);
  };

  const origInfo = console.info.bind(console);
  console.info = (...args) => {
    const text = args.map((a) => String(a)).join(' ');
    if (text.includes('open_to_first_render(ms):')) {
      const n = Number(args[1]);
      if (Number.isFinite(n)) B.openToFirstRenderLogMs = n;
    }
    return origInfo(...args);
  };

  let _EpubRenderer;
  Object.defineProperty(window, 'EpubRenderer', {
    configurable: true,
    enumerable: true,
    get() { return _EpubRenderer; },
    set(val) {
      if (!val || typeof val.create !== 'function') { _EpubRenderer = val; return; }
      const origCreate = val.create.bind(val);
      _EpubRenderer = {
        ...val,
        create(...args) {
          const rend = origCreate(...args);
          B.renderer = rend;
          const origLoadBook = rend.loadBook.bind(rend);
          rend.loadBook = async function (book, opts) {
            B.book = book;
            return origLoadBook(book, opts);
          };
          return rend;
        }
      };
    }
  });

  let _EpubStorage;
  Object.defineProperty(window, 'EpubStorage', {
    configurable: true,
    enumerable: true,
    get() { return _EpubStorage; },
    set(val) {
      _EpubStorage = val;
      if (!val || val.__e2eWrapped) return;
      const oSS = val.saveReadingSpeed.bind(val);
      val.saveReadingSpeed = async function (bookId, patch, epoch) {
        const res = await oSS(bookId, patch, epoch);
        if (patch && Number.isFinite(patch.contentUnitCount)) {
          B.contentUnitsReadyAt = performance.now();
        }
        return res;
      };
      val.__e2eWrapped = true;
    }
  });
})();`;

async function benchExtensionInChrome(book) {
  const chromeBin = findChromeBinary();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `epub-bench-${book.key}-`));
  const cdpPort = 19700 + Math.floor(Math.random() * 250);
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
          const info = await r.json();
          browserWsUrl = info.webSocketDebuggerUrl;
          return true;
        }
      } catch (err) {
        void err;
      }
      return false;
    }, 15000, 100);

    bClient = await CDPClient.connect(browserWsUrl);
    const { id: extId } = await bClient.send('Extensions.loadUnpacked', { path: SRC_DIR });
    const readerUrl = `chrome-extension://${extId}/reader/reader.html`;
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    pClient = await CDPClient.connect(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);

    await pClient.send('Page.enable');
    await pClient.send('Runtime.enable');
    await pClient.send('DOM.enable');
    await pClient.send('Performance.enable');
    pClient.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Runtime.exceptionThrown') {
        console.error('[Chrome Page Exception]', m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text);
      }
    });
    await pClient.send('Page.addScriptToEvaluateOnNewDocument', { source: E2E_HOOK_SCRIPT });
    await pClient.send('Page.navigate', { url: readerUrl });

    await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && !!document.getElementById('file-input')`), 15000, 50);
    await delay(200);

    const doc = await pClient.send('DOM.getDocument', { depth: -1 });
    const { nodeId: inputNodeId } = await pClient.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
    const coldT0 = await pClient.eval(`performance.now()`);
    await pClient.send('DOM.setFileInputFiles', { nodeId: inputNodeId, files: [book.path] });

    await waitUntil(() => pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
      const overlay = document.getElementById('loading-overlay');
      return !!sec && (sec.childElementCount > 0 || sec.textContent.trim().length > 0) && (!overlay || overlay.classList.contains('is-hidden')) && window.__E2E_BENCH__.openToFirstRenderLogMs !== null;
    })()`), 60000, 20);
    const coldT1 = await pClient.eval(`performance.now()`);

    await waitUntil(() => pClient.eval(`window.__E2E_BENCH__.contentUnitsReadyAt !== null`), 90000, 40);

    // Jump to ~15% and measure 5 page turns
    await pClient.eval(`(async () => {
      const B = window.__E2E_BENCH__;
      const pos = B.book.anchorFromProgress(0.15);
      await B.renderer.display(pos.anchor);
    })()`);
    await delay(200);

    const turnResult = await pClient.eval(`(async () => {
      const B = window.__E2E_BENCH__;
      const times = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        await B.renderer.next();
        await new Promise((r) => requestAnimationFrame(() => r()));
        times.push(performance.now() - t0);
        await new Promise((r) => setTimeout(r, 30));
      }
      return { times };
    })()`);

    // Measure in-place layout switches (paginated <-> scrolled)
    const layoutSwitchMs = await pClient.eval(`(async () => {
      const B = window.__E2E_BENCH__;
      const t0 = performance.now();
      await B.renderer.setLayout('scrolled');
      const toScrolled = +(performance.now() - t0).toFixed(2);
      const t1 = performance.now();
      await B.renderer.setLayout('paginated');
      const toPaginated = +(performance.now() - t1).toFixed(2);
      return { toScrolled, toPaginated, maxMs: Math.max(toScrolled, toPaginated) };
    })()`);

    // Measure 1,000 highlights first paint via CSS.highlights
    const highlights1kMs = await pClient.eval(`(async () => {
      const B = window.__E2E_BENCH__;
      const loc = B.renderer.getCurrentLocation();
      const s = loc ? loc.spineIndex : 0;
      const list = [];
      for (let i = 0; i < 1000; i++) {
        const start = (i * 2) % 400;
        list.push({ id: 'r:' + s + ':' + start + ':' + (start + 2), s, o: start, e: start + 2, color: '#ffeb3b' });
      }
      const t0 = performance.now();
      B.renderer.setHighlights(list);
      const paintMs = +(performance.now() - t0).toFixed(2);
      B.renderer.setHighlights([]);
      return paintMs;
    })()`);

    // Search cold & hot + click hit navigation
    const runSearch = async (q) => pClient.eval(`(async () => {
      const t0 = performance.now();
      await Search.doSearch(${JSON.stringify(q)});
      const ms = +(performance.now() - t0).toFixed(2);
      const items = document.querySelectorAll('#search-results-list .search-result-item');
      return { ms, count: items.length };
    })()`);

    const searchCold = await runSearch(book.hitQuery);
    const searchHot = await runSearch(book.hitQuery);

    assert.equal(searchCold.count, book.expectedHits, `${book.label} cold search count mismatch`);
    assert.equal(searchHot.count, book.expectedHits, `${book.label} hot search count mismatch`);

    const clickNavOk = await pClient.eval(`(async () => {
      const before = window.__E2E_BENCH__.renderer.getCurrentLocation()?.anchor || '';
      const first = document.querySelector('#search-results-list .search-result-item');
      if (!first) return false;
      first.click();
      const deadline = performance.now() + 3000;
      while (performance.now() < deadline) {
        const after = window.__E2E_BENCH__.renderer.getCurrentLocation()?.anchor || '';
        if (after && after !== before) return true;
        await new Promise((r) => setTimeout(r, 30));
      }
      return false;
    })()`);

    const searchMiss = await runSearch(book.missQuery);

    // Measure 10-round open/destroy Blob URL leak count
    const blobLeakCount = await pClient.eval(`(async () => {
      const B = window.__E2E_BENCH__;
      const fileRec = await EpubStorage.getShelfSnapshot().then((s) => EpubStorage.getFile(s[0].id));
      const blob = fileRec.blob || fileRec.data;
      if (B.renderer) { B.renderer.destroy(); B.renderer = null; }
      if (B.book) { B.book.destroy(); B.book = null; }
      const before = B.activeBlobUrls.size;
      for (let round = 0; round < 10; round++) {
        const bk = await EpubBook.open(blob);
        const container = document.getElementById('epub-viewer');
        const rnd = EpubRenderer.create(container);
        await rnd.loadBook(bk, { layout: round % 2 === 0 ? 'paginated' : 'scrolled', spread: 'auto' });
        await rnd.display(null);
        await bk.getCoverBlob();
        rnd.destroy();
        bk.destroy();
      }
      return B.activeBlobUrls.size - before;
    })()`);

    const { metrics } = await pClient.send('Performance.getMetrics');
    const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));

    const timings = await pClient.eval(`({
      openToFirstRenderMs: window.__E2E_BENCH__.openToFirstRenderLogMs
    })`);

    return {
      book: book.label,
      wallToFirstRenderMs: +(coldT1 - coldT0).toFixed(2),
      openToFirstRenderMs: timings.openToFirstRenderMs,
      layoutSwitchMs,
      highlights1kMs,
      pageTurnMs: stats(turnResult.times),
      searchCold,
      searchHot,
      searchMiss,
      searchResultClickNavigated: clickNavOk,
      blobUrlLeak10Rounds: blobLeakCount,
      jsHeapUsedMB: +((m.JSHeapUsedSize || 0) / 1048576).toFixed(2),
      domNodes: m.Nodes || 0
    };
  } finally {
    if (pClient) pClient.close();
    if (bClient) bClient.close();
    try { proc.kill(); } catch (err) { console.warn('[Bench] kill error:', err); }
    await delay(300);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (err) { console.warn('[Bench] cleanup error:', err); }
  }
}

async function main() {
  const withChrome = process.argv.includes('--chrome');
  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    staticMetrics: measureStaticMetrics(),
    nodeMicrobenchmarks: runNodeMicrobenchmarks()
  };

  if (withChrome) {
    report.chromeExtensionE2E = [];
    for (const book of BOOKS) {
      if (fs.existsSync(book.path)) {
        report.chromeExtensionE2E.push(await benchExtensionInChrome(book));
      }
    }
    report.sandboxIframeSpike = await runSpike();
  }

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error('[Bench] FAILED:', err);
  process.exitCode = 1;
});
