/**
 * test/bench/run_bench.js
 * 统一可复现静态规模 + Node 微基准 + 真实 Chrome CDP E2E 基准运行器。
 * 默认 100% 基于合成夹具运行（零外部版权书依赖）；传入 --real-books 可附加本地实书加压对比。
 * 用法：
 *   node test/bench/run_bench.js --assert-budgets
 *   node test/bench/run_bench.js --real-books --assert-budgets
 *   node test/bench/run_bench.js --chrome [--real-books]
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const zlib = require('node:zlib');

const { loadWindowScript } = require('../helpers/browser_env');
const { createDomSandbox } = require('../helpers/renderer_dom_sandbox');
const { buildBenchmarkEpub } = require('../fixtures/epub_fixtures');
const { SRC_DIR, delay, waitUntil, launchExtensionSession } = require('../e2e/cdp_harness');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const BOOKS = [
  { key: 'nine_stories', label: '九故事 - J.D.塞林格.epub', path: path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub'), hitQuery: '眼睛', expectedHits: 59, missQuery: '不存在的测试关键词xyz999' },
  { key: 'why_fish', label: '鱼不存在 - 露露·米勒.epub', path: path.join(REPO_ROOT, '鱼不存在 - 露露·米勒.epub'), hitQuery: '达尔文', expectedHits: 30, missQuery: '不存在的测试关键词xyz999' },
  { key: 'modern_europe', label: '欧洲现代史：从文艺复兴到现在（套装共2册） - 约翰·梅里曼.epub', path: path.join(REPO_ROOT, '欧洲现代史：从文艺复兴到现在（套装共2册） - 约翰·梅里曼.epub'), hitQuery: '文艺复兴', expectedHits: null, missQuery: '不存在的测试关键词xyz999', isHeavy: true }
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

async function extractBookPlainTextFromZip(epubPath, EpubZip) {
  const buf = fs.readFileSync(epubPath);
  const zip = await EpubZip.open(new Uint8Array(buf));
  const chapters = [];
  try {
    for (const name of zip.entries.keys()) {
      if (/\.(xhtml|html|htm)$/i.test(name) && !/nav\.xhtml$/i.test(name)) {
        const raw = await zip.readText(name);
        const stripped = raw
          .replace(/<(head|script|style|noscript|template|rt|rp)\b[\s\S]*?<\/\1>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ');
        chapters.push(stripped);
      }
    }
  } finally {
    zip.close();
  }
  return {
    chapters,
    fullText: chapters.join('\n')
  };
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

function benchSync(fn, runs = 15, warmup = 3) {
  for (let i = 0; i < warmup; i++) fn();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  return stats(times);
}

async function benchAsync(fn, runs = 10, warmup = 2) {
  for (let i = 0; i < warmup; i++) await fn();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  return stats(times);
}

async function runNodeMicrobenchmarks(useRealBooks = false) {
  global.NodeFilter = global.NodeFilter || { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
  loadWindowScript(path.join(REPO_ROOT, 'src/utils/utils.js'));
  loadWindowScript(path.join(REPO_ROOT, 'src/engine/epub-sanitizer.js'));
  loadWindowScript(path.join(REPO_ROOT, 'src/engine/epub-zip.js'));
  loadWindowScript(path.join(REPO_ROOT, 'src/engine/epub-anchor.js'));

  const Utils = global.Utils;
  const { EpubSanitizer, EpubZip, EpubAnchor } = global;
  const results = {};

  if (useRealBooks) {
    for (const book of BOOKS) {
      if (!fs.existsSync(book.path)) continue;
      const { chapters, fullText } = await extractBookPlainTextFromZip(book.path, EpubZip);

      let units = 0;
      for (let i = 0; i < 3; i++) {
        units = Utils.countReadingUnits(fullText);
      }

      if (typeof global.gc === 'function') global.gc();
      const heapBefore = process.memoryUsage().heapUsed;
      const times = [];
      for (let i = 0; i < 15; i++) {
        const t0 = performance.now();
        units = Utils.countReadingUnits(fullText);
        times.push(performance.now() - t0);
      }
      const heapAfter = process.memoryUsage().heapUsed;

      let searchHits = 0;
      const searchTimes = [];
      for (let i = 0; i < 15; i++) {
        const t0 = performance.now();
        const re = EpubAnchor.buildSearchRegex(book.hitQuery, 'giu');
        let hits = 0;
        for (const chText of chapters) {
          re.lastIndex = 0;
          let m;
          while ((m = re.exec(chText)) !== null) {
            hits++;
            if (hits >= 1000) break;
            if (m[0].length === 0) re.lastIndex++;
          }
          if (hits >= 1000) break;
        }
        searchHits = hits;
        searchTimes.push(performance.now() - t0);
      }

      results[book.key] = {
        label: book.label,
        textLength: fullText.length,
        readingUnits: units,
        countReadingUnitsMs: stats(times),
        streamSearchHits: searchHits,
        streamSearchMs: stats(searchTimes),
        heapDeltaMB: +((heapAfter - heapBefore) / 1048576).toFixed(2)
      };
    }
  }

  // 默认及无本地实书环境使用确定性 50 万字合成夹具，确保 --assert-budgets 100% 稳定可复现
  if (!results.modern_europe) {
    const unitChunk = '欧洲现代史文艺复兴宗教改革启蒙运动工业革命与民族国家形成，近代科学方法论与现代社会变迁 The quick brown fox jumps over 12345 lazy dogs. ';
    const synChapters = Array.from({ length: 40 }, () => unitChunk.repeat(125));
    const synFull = synChapters.join('\n');
    const synTimes = benchSync(() => Utils.countReadingUnits(synFull));
    let synHits = 0;
    const synSearch = benchSync(() => {
      const re = /工业革命/giu;
      let h = 0;
      for (const c of synChapters) {
        re.lastIndex = 0;
        while (re.exec(c) !== null && h < 1000) h++;
        if (h >= 1000) break;
      }
      synHits = h;
    });
    results.synthetic_500k = {
      label: 'synthetic-500k-fixture',
      textLength: synFull.length,
      readingUnits: Utils.countReadingUnits(synFull),
      countReadingUnitsMs: synTimes,
      streamSearchHits: synHits,
      streamSearchMs: synSearch
    };
  }

  // 引擎核心链路（ZIP、单遍 CSS 净化、子树清洗、DOM 文本索引）微基准
  const sampleBook = useRealBooks ? BOOKS.find((b) => fs.existsSync(b.path)) : null;
  let zipBytes = sampleBook
    ? new Uint8Array(fs.readFileSync(sampleBook.path))
    : new Uint8Array(buildBenchmarkEpub({ chapterCount: 12, paragraphsPerChapter: 20 }));
  let cssSample = '';
  let xhtmlSample = '';
  {
    const zip = await EpubZip.open(zipBytes);
    const names = Array.from(zip.entries.keys());
    const cssNames = names.filter((n) => /\.css$/i.test(n)).slice(0, 5);
    const htmlNames = names.filter((n) => /\.(xhtml|html|htm)$/i.test(n) && !/nav/i.test(n)).slice(0, 6);
    for (const c of cssNames) cssSample += '\n' + (await zip.readText(c));
    for (const h of htmlNames) xhtmlSample += await zip.readText(h);
    zip.close();
  }
  if (!cssSample.trim()) {
    cssSample = 'body { font-size: 16px; color: #222; background: url("https://evil.example/bg.png"); } ' +
      Array.from({ length: 120 }, (_, i) => `.c${i} > p { margin: 0 0 1em; text-indent: 2em; }`).join('\n');
  }
  if (!xhtmlSample.trim()) {
    xhtmlSample = `<html><body>${Array.from({ length: 180 }, (_, i) => `<p id="p${i}" onclick="evil()">第${i}段测试正文 <b>重点词汇</b> <i>斜体说明</i></p>`).join('')}</body></html>`;
  }

  const sandbox = createDomSandbox();
  global.document = sandbox.iframeDoc;

  const epubZipBenchMs = zipBytes
    ? await benchAsync(async () => {
      const z = await EpubZip.open(zipBytes);
      const htmls = Array.from(z.entries.keys()).filter((n) => /\.(xhtml|html|htm)$/i.test(n)).slice(0, 10);
      for (const h of htmls) await z.readText(h);
      z.close();
    }, 8, 2)
    : null;

  const processCssMs = benchSync(() => {
    EpubSanitizer.processAuthorCss(cssSample, { rootSelector: '.epub-chapter' });
  });

  // 预先解析 18 份独立脏树（3 次预热 + 15 次采样），只度量 sanitizeSubtree 本体，排除解析噪音与原地变异偏差
  const SANITIZE_RUNS = 15;
  const SANITIZE_WARMUP = 3;
  const chapterDocs = Array.from({ length: SANITIZE_WARMUP + SANITIZE_RUNS }, () => sandbox.parseHtmlIntoDoc(xhtmlSample));
  let chDocIdx = 0;
  const sanitizeChapterMs = benchSync(() => {
    EpubSanitizer.sanitizeSubtree(chapterDocs[chDocIdx++].body, 'chapter');
  }, SANITIZE_RUNS, SANITIZE_WARMUP);

  const footnoteDocs = Array.from({ length: SANITIZE_WARMUP + SANITIZE_RUNS }, () => sandbox.parseHtmlIntoDoc(xhtmlSample));
  let fnDocIdx = 0;
  const sanitizeFootnoteMs = benchSync(() => {
    EpubSanitizer.sanitizeSubtree(footnoteDocs[fnDocIdx++].body, 'footnote');
  }, SANITIZE_RUNS, SANITIZE_WARMUP);

  const parsedForIndex = sandbox.parseHtmlIntoDoc(xhtmlSample);
  let textIndexLen = 0;
  const buildTextIndexMs = benchSync(() => {
    textIndexLen = EpubAnchor.buildTextIndex(parsedForIndex.body).totalLength;
  });

  results.enginePipeline = {
    cssBytes: cssSample.length,
    xhtmlBytes: xhtmlSample.length,
    textIndexLen,
    ...(epubZipBenchMs ? { epubZipOpenAndRead10HtmlMs: epubZipBenchMs } : {}),
    processAuthorCssMs: processCssMs,
    sanitizeSubtreeChapterMs: sanitizeChapterMs,
    sanitizeSubtreeFootnoteMs: sanitizeFootnoteMs,
    buildTextIndexMs: buildTextIndexMs
  };

  return results;
}

const E2E_HOOK_SCRIPT = `(() => {
  if (window.__E2E_BENCH_HOOK__) return;
  window.__E2E_BENCH_HOOK__ = true;
  const B = window.__E2E_BENCH__ = {
    openToFirstRenderLogMs: null,
    contentUnitsReadyAt: null,
    bookOpenMs: null,
    idbTxCount: 0,
    cssRewriteMs: 0,
    cssRewriteCalls: 0,
    capturePageStartCalls: 0,
    activeBlobUrls: new Set(),
    createdBlobUrlsTotal: 0,
    revokedBlobUrlsTotal: 0,
    book: null,
    renderer: null
  };

  if (typeof IDBDatabase !== 'undefined' && IDBDatabase.prototype) {
    const origTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      B.idbTxCount++;
      return origTx.apply(this, args);
    };
  }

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

  let _EpubBook;
  Object.defineProperty(window, 'EpubBook', {
    configurable: true,
    enumerable: true,
    get() { return _EpubBook; },
    set(val) {
      if (!val || typeof val.open !== 'function') { _EpubBook = val; return; }
      const origOpen = val.open.bind(val);
      _EpubBook = {
        ...val,
        async open(...args) {
          const t0 = performance.now();
          const bk = await origOpen(...args);
          B.bookOpenMs = +(performance.now() - t0).toFixed(2);
          if (bk && typeof bk.getRewrittenCss === 'function') {
            const origCss = bk.getRewrittenCss.bind(bk);
            bk.getRewrittenCss = async (...cArgs) => {
              const ct0 = performance.now();
              const res = await origCss(...cArgs);
              B.cssRewriteMs += performance.now() - ct0;
              B.cssRewriteCalls++;
              return res;
            };
          }
          return bk;
        }
      };
    }
  });

  let _EpubAnchor;
  Object.defineProperty(window, 'EpubAnchor', {
    configurable: true,
    enumerable: true,
    get() { return _EpubAnchor; },
    set(val) {
      _EpubAnchor = val;
      if (!val || val.__benchWrapped || typeof val.capturePageStart !== 'function') return;
      const origCap = val.capturePageStart.bind(val);
      val.capturePageStart = function (...args) {
        B.capturePageStartCalls++;
        return origCap(...args);
      };
      val.__benchWrapped = true;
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
  const session = await launchExtensionSession({
    prefix: `epub-bench-${book.key}-`,
    windowSize: '1280,900',
    enableDOM: true,
    enablePerformance: true,
    addScriptOnNewDoc: E2E_HOOK_SCRIPT
  });
  const { pClient, urls } = session;

  try {
    await pClient.send('Page.navigate', { url: urls.reader });

    await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && !!document.getElementById('file-input')`), 15000, 50);
    await delay(200);
    await pClient.eval(`window.__E2E_BENCH__.idbTxCount = 0`);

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
    const coldIdbTxCount = await pClient.eval(`window.__E2E_BENCH__.idbTxCount`);

    await waitUntil(() => pClient.eval(`window.__E2E_BENCH__.contentUnitsReadyAt !== null`), 5000, 40).catch(() => {});

    // Jump to ~15% (fix: anchorFromProgress returns { s, ratio }, not .anchor)
    const jumpRes = await pClient.eval(`(async () => {
      const B = window.__E2E_BENCH__;
      const pos = B.book.anchorFromProgress(0.15);
      await B.renderer.display({ spineIndex: pos.s, ratio: pos.ratio });
      const loc = B.renderer.getCurrentLocation();
      return { pos, loc };
    })()`);
    assert.ok(jumpRes.loc && (jumpRes.loc.spineIndex > 0 || jumpRes.loc.percentage >= 5),
      `${book.label}: 15% 跳转未生效: ${JSON.stringify(jumpRes)}`);
    await delay(200);

    const turnResult = await pClient.eval(`(async () => {
      const B = window.__E2E_BENCH__;
      const times = [];
      const capCounts = [];
      for (let i = 0; i < 5; i++) {
        const capBefore = B.capturePageStartCalls;
        const t0 = performance.now();
        await B.renderer.next();
        await new Promise((r) => requestAnimationFrame(() => r()));
        times.push(performance.now() - t0);
        capCounts.push(B.capturePageStartCalls - capBefore);
        await new Promise((r) => setTimeout(r, 30));
      }
      return { times, capPerTurn: Math.max(...capCounts) };
    })()`);

    const walkMetrics = await pClient.eval(`(async () => {
      const B = window.__E2E_BENCH__;
      B.cssRewriteMs = 0;
      B.cssRewriteCalls = 0;
      const count = Math.min(12, B.book.spine.length);
      let maxDispMs = 0;
      for (let i = 0; i < count; i++) {
        const dt0 = performance.now();
        await B.renderer.display({ spineIndex: i, offset: 0 });
        const dt = performance.now() - dt0;
        if (dt > maxDispMs) maxDispMs = dt;
      }
      return {
        walkChapters: count,
        dispHeavyMs: +maxDispMs.toFixed(2),
        walkCssMs: +B.cssRewriteMs.toFixed(2),
        cssRewriteCalls: B.cssRewriteCalls,
        activeBlobUrlsAfterWalk: B.activeBlobUrls.size
      };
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

    if (book.expectedHits !== null) {
      assert.equal(searchCold.count, book.expectedHits, `${book.label} cold search count mismatch`);
      assert.equal(searchHot.count, book.expectedHits, `${book.label} hot search count mismatch`);
    } else {
      assert.ok(searchCold.count > 0 && searchHot.count === searchCold.count, `${book.label} search count mismatch`);
    }

    const hlEditAt200Ms = await pClient.eval(`(async () => {
      const snap = await EpubStorage.getShelfSnapshot();
      const bookId = snap[0].id;
      const seed = Array.from({ length: 200 }, (_, i) => ({
        id: 'r:0:' + (i * 4) + ':' + (i * 4 + 2),
        s: 0, o: i * 4, e: i * 4 + 2,
        color: '#ffeb3b', note: 'n' + i, timestamp: 1000 + i
      }));
      await EpubStorage.updateHighlights(bookId, () => seed);
      const t0 = performance.now();
      await EpubStorage.updateHighlights(bookId, (arr) => {
        arr[100].note = 'updated-note';
        return arr;
      });
      const ms = +(performance.now() - t0).toFixed(2);
      await EpubStorage.updateHighlights(bookId, () => []);
      return ms;
    })()`);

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
      openToFirstRenderMs: window.__E2E_BENCH__.openToFirstRenderLogMs,
      bookOpenMs: window.__E2E_BENCH__.bookOpenMs
    })`);

    session.assertCleanRuntime(`Chrome Bench (${book.label})`, {
      ignoreNetworkUrls: [/\/missing\.png$/]
    });

    return {
      book: book.label,
      wallToFirstRenderMs: +(coldT1 - coldT0).toFixed(2),
      openToFirstRenderMs: timings.openToFirstRenderMs,
      bookOpenMs: timings.bookOpenMs,
      idbTxCount: coldIdbTxCount,
      ...walkMetrics,
      capPerTurn: turnResult.capPerTurn,
      hlEditAt200Ms,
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
    await session.close();
  }
}

function assertBenchBudgets(report, strict = false) {
  const failures = [];
  const staticM = report.staticMetrics;
  if (staticM.emptyCatchViolations.length > 0) {
    failures.push(`emptyCatchViolations=${staticM.emptyCatchViolations.length} (expected 0)`);
  }
  const readerJsLines = fs.readFileSync(path.join(REPO_ROOT, 'src/reader/reader.js'), 'utf8').split(/\r?\n/).length;
  if (readerJsLines >= 160) {
    failures.push(`src/reader/reader.js lines=${readerJsLines} (expected < 160)`);
  }

  const nm = report.nodeMicrobenchmarks || {};
  const scaleFactor = strict ? 1 : 1.5;
  const bigBook = nm.modern_europe || nm.synthetic_500k;
  if (bigBook) {
    const cuLimit = +(5.5 * scaleFactor).toFixed(2);
    const ssLimit = +(2.0 * scaleFactor).toFixed(2);
    if (bigBook.countReadingUnitsMs.p50 > cuLimit) {
      failures.push(`${bigBook.label} countReadingUnitsMs.p50=${bigBook.countReadingUnitsMs.p50}ms > ${cuLimit}ms`);
    }
    if (bigBook.streamSearchMs.p50 > ssLimit) {
      failures.push(`${bigBook.label} streamSearchMs.p50=${bigBook.streamSearchMs.p50}ms > ${ssLimit}ms`);
    }
  }
  if (nm.enginePipeline) {
    const cssLimit = +(1.5 * scaleFactor).toFixed(2);
    const idxLimit = +(1.5 * scaleFactor).toFixed(2);
    if (nm.enginePipeline.processAuthorCssMs.p50 > cssLimit) {
      failures.push(`enginePipeline.processAuthorCssMs.p50=${nm.enginePipeline.processAuthorCssMs.p50}ms > ${cssLimit}ms`);
    }
    if (nm.enginePipeline.buildTextIndexMs.p50 > idxLimit) {
      failures.push(`enginePipeline.buildTextIndexMs.p50=${nm.enginePipeline.buildTextIndexMs.p50}ms > ${idxLimit}ms`);
    }
  }

  report.budgetCheck = {
    mode: strict ? 'strict' : 'default',
    readerJsLines,
    ok: failures.length === 0,
    failures
  };
  if (failures.length > 0) {
    throw new Error('Benchmark budget regression detected:\n  - ' + failures.join('\n  - '));
  }
}

async function main() {
  const withChrome = process.argv.includes('--chrome');
  const strictBudgets = process.argv.includes('--assert-budgets');
  const useRealBooks = process.argv.includes('--real-books');
  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    mode: useRealBooks ? 'real-books' : 'fixtures',
    staticMetrics: measureStaticMetrics(),
    nodeMicrobenchmarks: await runNodeMicrobenchmarks(useRealBooks)
  };

  if (withChrome) {
    report.chromeExtensionE2E = [];
    const availableBooks = useRealBooks ? BOOKS.filter((b) => fs.existsSync(b.path)) : [];
    if (availableBooks.length > 0) {
      for (const book of availableBooks) {
        report.chromeExtensionE2E.push(await benchExtensionInChrome(book));
      }
    } else {
      const os = require('node:os');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-bench-syn-'));
      const synPath = path.join(tmpDir, 'synthetic_bench.epub');
      fs.writeFileSync(synPath, buildBenchmarkEpub({ chapterCount: 20, paragraphsPerChapter: 30 }));
      try {
        report.chromeExtensionE2E.push(await benchExtensionInChrome({
          key: 'synthetic_bench',
          label: 'synthetic_bench.epub',
          path: synPath,
          hitQuery: '眼睛',
          expectedHits: null,
          missQuery: '不存在的测试关键词xyz999'
        }));
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      }
    }
  }

  assertBenchBudgets(report, strictBudgets);
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error('[Bench] FAILED:', err);
  process.exitCode = 1;
});
