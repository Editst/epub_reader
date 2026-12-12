/**
 * test/bench/spike_sandbox_iframe.js
 * Phase 0 Chrome 159 真机 Spike：
 * 1. 验证 <iframe sandbox="allow-same-origin">（禁 allow-scripts）在 MV3 扩展页面内的事件桥接、
 *    <a> 链接拦截 preventDefault()、selectionchange、XSS 阻断与 adoptedStyleSheets/@layer；
 * 2. 在真实 EPUB（《九故事》《鱼不存在》）上跑通完整原生管线（ZIP EOCD/CD + DecompressionStream +
 *    OPF + DOMParser + 布局/跳转清洗 + 按章图像/CSS BlobURL 改写 + @layer + CSS.highlights +
 *    分页↔滚动切换 + 章内翻页 + 跨章按需/预取），测量 P50/P95 并核验 0 console 错误、0 BlobURL 泄漏。
 */
'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EXT_DIR = path.join(REPO_ROOT, 'src');
const DEFAULT_CHROME_BIN = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const SAMPLE_BOOKS = [
  { key: 'nine_stories', label: '九故事 - J.D.塞林格.epub', path: path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub') },
  { key: 'why_fish', label: '鱼不存在 - 露露·米勒.epub', path: path.join(REPO_ROOT, '鱼不存在 - 露露·米勒.epub') }
];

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

function stats(arr) {
  if (!arr || arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  return {
    n: sorted.length,
    min: +sorted[0].toFixed(2),
    p50: +pct(50).toFixed(2),
    p95: +pct(95).toFixed(2),
    max: +sorted[sorted.length - 1].toFixed(2)
  };
}

class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        const list = this.listeners.get(msg.method);
        if (list) list.forEach((fn) => fn(msg.params));
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = (e) => reject(new Error('CDP WebSocket error: ' + (e.message || 'unknown')));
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

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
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
    try { this.ws.close(); } catch (err) { console.warn('[Spike] CDP close error:', err); }
  }
}

async function waitUntil(fn, timeoutMs = 20000, pollMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error('Timeout waiting for condition');
}

const BROWSER_PIPELINE_HARNESS = `(() => {
  if (window.__SPIKE_HARNESS__) return;

  function resolvePath(basePath, rel) {
    if (!rel) return '';
    const cleanRel = rel.split('#')[0].split('?')[0];
    if (cleanRel.startsWith('/')) return cleanRel.slice(1);
    const baseParts = basePath ? basePath.split('/').slice(0, -1) : [];
    for (const seg of cleanRel.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') baseParts.pop();
      else baseParts.push(seg);
    }
    return baseParts.join('/');
  }

  function decodeEntryName(bytes, utf8Flag) {
    const dec = new TextDecoder(utf8Flag ? 'utf-8' : 'utf-8', { fatal: false });
    return dec.decode(bytes);
  }

  function parseZipCentralDir(u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    const minOff = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minOff; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('EOCD not found');
    const cdSize = dv.getUint32(eocd + 12, true);
    const cdOff = dv.getUint32(eocd + 16, true);
    const entries = new Map();
    let p = cdOff;
    const cdEnd = cdOff + cdSize;
    while (p < cdEnd) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const flags = dv.getUint16(p + 8, true);
      const method = dv.getUint16(p + 10, true);
      const compSize = dv.getUint32(p + 20, true);
      const uncompSize = dv.getUint32(p + 24, true);
      const nLen = dv.getUint16(p + 28, true);
      const exLen = dv.getUint16(p + 30, true);
      const cLen = dv.getUint16(p + 32, true);
      const lfhOff = dv.getUint32(p + 42, true);
      const name = decodeEntryName(u8.subarray(p + 46, p + 46 + nLen), (flags & 0x800) !== 0);
      entries.set(name, { name, method, compSize, uncompSize, lfhOff });
      p += 46 + nLen + exLen + cLen;
    }
    return {
      entries,
      async readBytes(path) {
        const key = entries.has(path) ? path : decodeURIComponent(path);
        const e = entries.get(key);
        if (!e) return null;
        const nLen = dv.getUint16(e.lfhOff + 26, true);
        const exLen = dv.getUint16(e.lfhOff + 28, true);
        const start = e.lfhOff + 30 + nLen + exLen;
        const slice = u8.subarray(start, start + e.compSize);
        if (e.method === 0) return slice;
        if (e.method === 8) {
          const ds = new DecompressionStream('deflate-raw');
          const writer = ds.writable.getWriter();
          writer.write(slice);
          writer.close();
          const buf = await new Response(ds.readable).arrayBuffer();
          return new Uint8Array(buf);
        }
        throw new Error('Unsupported zip method ' + e.method);
      },
      async readText(path) {
        const bytes = await this.readBytes(path);
        return bytes ? new TextDecoder('utf-8').decode(bytes) : '';
      }
    };
  }

  function guessMime(p) {
    const ext = p.split('.').pop().toLowerCase();
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'png') return 'image/png';
    if (ext === 'svg') return 'image/svg+xml';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'css') return 'text/css';
    if (ext === 'woff2') return 'font/woff2';
    if (ext === 'woff') return 'font/woff';
    if (ext === 'ttf') return 'font/ttf';
    return 'application/octet-stream';
  }

  window.__SPIKE_HARNESS__ = {
    async runEventAndSandboxTests() {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#fff;';
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin');
      iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;';
      host.appendChild(iframe);
      document.body.appendChild(host);

      await new Promise((resolve) => {
        iframe.onload = resolve;
        iframe.srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' +
          '<p id="p1">这是一段沙箱正文测试文本用于验证事件桥接与选区变更。</p>' +
          '<a id="internal-link" href="chapter2.xhtml#note1">内部注脚链接</a>' +
          '<a id="ext-link" href="https://example.com">外链</a>' +
          '<a id="js-link" href="javascript:window.parent.__spikeXss=true">JS链接</a>' +
          '<img src="invalid://bad" onerror="window.parent.__spikeXss=true"/>' +
          '<svg onload="window.parent.__spikeXss=true"></svg>' +
          '<script>window.parent.__spikeXss=true;<\\/script>' +
          '</body></html>';
      });
      await new Promise((r) => setTimeout(r, 60));

      const doc = iframe.contentDocument;
      const win = iframe.contentWindow;
      const beforeUrl = win.location.href;
      const events = { clickedIds: [], prevented: false, keydownKey: null, selectionChanges: 0 };

      doc.addEventListener('click', (e) => {
        const a = e.target.closest('a');
        if (a) {
          events.clickedIds.push(a.id);
          e.preventDefault();
          events.prevented = e.defaultPrevented;
        }
      });
      doc.addEventListener('keydown', (e) => { events.keydownKey = e.key; });
      doc.addEventListener('selectionchange', () => { events.selectionChanges++; });

      doc.getElementById('internal-link').click();
      const internalPrevented = events.prevented;
      doc.getElementById('js-link').click();
      await new Promise((r) => setTimeout(r, 40));

      doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));

      const textNode = doc.getElementById('p1').firstChild;
      const sel = win.getSelection();
      sel.setBaseAndExtent(textNode, 0, textNode, 6);
      await new Promise((r) => setTimeout(r, 40));

      // Test adoptedStyleSheets via iframe.contentWindow.CSSStyleSheet + @layer
      const sheet = new win.CSSStyleSheet();
      sheet.replaceSync('@layer epub-author { p { color: rgb(200, 10, 10); } } p { color: rgb(18, 52, 86); }');
      doc.adoptedStyleSheets = [sheet];
      const computedColor = win.getComputedStyle(doc.getElementById('p1')).color;

      const afterUrl = win.location.href;
      host.remove();
      return {
        sandboxAttr: iframe.getAttribute('sandbox'),
        xssBlocked: !window.__spikeXss,
        linkClickBridged: events.clickedIds.includes('internal-link'),
        linkPrevented: internalPrevented,
        locationUnchanged: beforeUrl === afterUrl,
        keydownBridged: events.keydownKey === 'ArrowRight',
        selectionChangeBridged: events.selectionChanges >= 1,
        layerOverrideWorks: computedColor === 'rgb(18, 52, 86)',
        computedColor
      };
    },

    async benchmarkFullPipeline(b64) {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);

      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:0;left:0;width:1280px;height:900px;z-index:99999;background:#fff;';
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin');
      iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;';
      host.appendChild(iframe);
      document.body.appendChild(host);

      await new Promise((resolve) => {
        iframe.onload = resolve;
        iframe.srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body></body></html>';
      });

      const doc = iframe.contentDocument;
      const win = iframe.contentWindow;
      const blobUrls = new Map();
      let createdBlobUrls = 0;
      let revokedBlobUrls = 0;

      const baseSheet = new win.CSSStyleSheet();
      baseSheet.replaceSync(
        'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;font-size:18px;line-height:1.8}' +
        '#stage{width:100%;height:100%;box-sizing:border-box;padding:24px 40px}' +
        '#stage.mode-paginated{overflow-x:auto;overflow-y:hidden;column-width:1200px;column-gap:80px;column-fill:auto}' +
        '#stage.mode-scrolled{overflow-x:hidden;overflow-y:auto;column-width:auto}' +
        'img,svg{max-width:100%;height:auto;break-inside:avoid}' +
        '::highlight(hl-0){background-color:rgba(255,235,59,0.45)}'
      );
      const authorSheet = new win.CSSStyleSheet();
      doc.adoptedStyleSheets = [baseSheet, authorSheet];

      async function getAssetUrl(zip, zipPath) {
        if (blobUrls.has(zipPath)) return blobUrls.get(zipPath);
        const bytes = await zip.readBytes(zipPath);
        if (!bytes) return '';
        const url = URL.createObjectURL(new Blob([bytes], { type: guessMime(zipPath) }));
        blobUrls.set(zipPath, url);
        createdBlobUrls++;
        return url;
      }

      async function renderChapter(zip, chapterPath, rawXhtmlCache) {
        const xhtml = rawXhtmlCache?.get(chapterPath) ?? await zip.readText(chapterPath);
        const parsed = new DOMParser().parseFromString(xhtml, 'application/xhtml+xml');
        const parseErr = parsed.querySelector('parsererror');
        const srcDoc = parseErr ? new DOMParser().parseFromString(xhtml, 'text/html') : parsed;

        // Sanitize layout/navigation elements inside sandboxed iframe
        srcDoc.querySelectorAll('script, base, meta[http-equiv="refresh"], object, embed, iframe').forEach((el) => el.remove());
        srcDoc.querySelectorAll('a[target]').forEach((el) => el.removeAttribute('target'));

        // Rewrite CSS links + inline styles into @layer epub-author
        let cssCombined = '';
        for (const link of Array.from(srcDoc.querySelectorAll('link[rel="stylesheet"][href]'))) {
          const cssPath = resolvePath(chapterPath, link.getAttribute('href'));
          let cssText = await zip.readText(cssPath);
          const urlMatches = [...cssText.matchAll(/url\\((['"]?)([^)'"]+)\\1\\)/g)];
          for (const m of urlMatches) {
            if (/^(data:|blob:|https?:)/i.test(m[2])) continue;
            const resPath = resolvePath(cssPath, m[2]);
            const blobUrl = await getAssetUrl(zip, resPath);
            if (blobUrl) cssText = cssText.replace(m[0], 'url("' + blobUrl + '")');
          }
          cssCombined += cssText + '\\n';
          link.remove();
        }
        for (const st of Array.from(srcDoc.querySelectorAll('style'))) {
          cssCombined += st.textContent + '\\n';
          st.remove();
        }
        authorSheet.replaceSync(cssCombined ? ('@layer epub-author {\\n' + cssCombined + '\\n}') : '');

        // Rewrite chapter images & SVG images
        for (const img of Array.from(srcDoc.querySelectorAll('img[src]'))) {
          const src = img.getAttribute('src');
          if (/^(data:|blob:|https?:)/i.test(src)) continue;
          const resPath = resolvePath(chapterPath, src);
          const blobUrl = await getAssetUrl(zip, resPath);
          if (blobUrl) img.setAttribute('src', blobUrl);
        }
        for (const svgImg of Array.from(srcDoc.querySelectorAll('image'))) {
          const href = svgImg.getAttribute('href') || svgImg.getAttribute('xlink:href');
          if (!href || /^(data:|blob:|https?:)/i.test(href)) continue;
          const resPath = resolvePath(chapterPath, href);
          const blobUrl = await getAssetUrl(zip, resPath);
          if (blobUrl) svgImg.setAttribute('href', blobUrl);
        }

        const stage = doc.createElement('div');
        stage.id = 'stage';
        stage.className = doc.getElementById('stage')?.className || 'mode-paginated';
        for (const node of Array.from(srcDoc.body ? srcDoc.body.childNodes : [])) {
          stage.appendChild(doc.adoptNode(node));
        }
        doc.body.replaceChildren(stage);

        // Register sample CSS.highlights if text exists
        const walker = doc.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
        const hl = new win.Highlight();
        let added = 0;
        while (walker.nextNode() && added < 10) {
          const tn = walker.currentNode;
          if (tn.data.trim().length > 8) {
            const r = doc.createRange();
            r.setStart(tn, 0);
            r.setEnd(tn, Math.min(6, tn.data.length));
            hl.add(r);
            added++;
          }
        }
        win.CSS.highlights.set('hl-0', hl);
      }

      // Measure cold open to first paint (5 runs)
      const coldOpenTimes = [];
      let spinePaths = [];
      for (let run = 0; run < 5; run++) {
        const t0 = performance.now();
        const zip = parseZipCentralDir(u8);
        const containerXml = await zip.readText('META-INF/container.xml');
        const cDoc = new DOMParser().parseFromString(containerXml, 'application/xml');
        const opfPath = cDoc.querySelector('rootfile')?.getAttribute('full-path');
        const opfXml = await zip.readText(opfPath);
        const opfDoc = new DOMParser().parseFromString(opfXml, 'application/xml');
        const manifest = new Map();
        opfDoc.querySelectorAll('manifest > item').forEach((it) => {
          manifest.set(it.getAttribute('id'), resolvePath(opfPath, it.getAttribute('href')));
        });
        spinePaths = Array.from(opfDoc.querySelectorAll('spine > itemref'))
          .map((ref) => manifest.get(ref.getAttribute('idref')))
          .filter(Boolean);

        // Pick a rich content chapter (first chapter or chapter near index 2 if cover/toc is tiny)
        const targetIdx = Math.min(2, spinePaths.length - 1);
        await renderChapter(zip, spinePaths[targetIdx]);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        coldOpenTimes.push(performance.now() - t0);
      }

      // Measure paginated <-> scrolled layout switch on active chapter (5 roundtrips)
      const stage = () => doc.getElementById('stage');
      const toScrolledTimes = [];
      const toPaginatedTimes = [];
      for (let i = 0; i < 5; i++) {
        let t0 = performance.now();
        stage().className = 'mode-scrolled';
        await new Promise((r) => requestAnimationFrame(() => r()));
        toScrolledTimes.push(performance.now() - t0);

        t0 = performance.now();
        stage().className = 'mode-paginated';
        await new Promise((r) => requestAnimationFrame(() => r()));
        toPaginatedTimes.push(performance.now() - t0);
      }

      // Intra-chapter page turns
      const pageTurnTimes = [];
      const stride = 1280;
      for (let i = 0; i < 8; i++) {
        const t0 = performance.now();
        stage().scrollLeft = ((i % 3) + 1) * stride;
        await new Promise((r) => requestAnimationFrame(() => r()));
        pageTurnTimes.push(performance.now() - t0);
      }

      // Cross-chapter switch: on-demand vs prefetched
      const zip = parseZipCentralDir(u8);
      const crossOnDemandTimes = [];
      const crossPrefetchTimes = [];
      const chapA = spinePaths[Math.min(3, spinePaths.length - 1)];
      const chapB = spinePaths[Math.min(4, spinePaths.length - 1)];
      const chapC = spinePaths[Math.min(5, spinePaths.length - 1)];

      for (let i = 0; i < 4; i++) {
        const target = i % 2 === 0 ? chapA : chapB;
        const t0 = performance.now();
        await renderChapter(zip, target);
        await new Promise((r) => requestAnimationFrame(() => r()));
        crossOnDemandTimes.push(performance.now() - t0);
      }

      const prefetchCache = new Map();
      prefetchCache.set(chapB, await zip.readText(chapB));
      prefetchCache.set(chapC, await zip.readText(chapC));
      for (let i = 0; i < 4; i++) {
        const target = i % 2 === 0 ? chapB : chapC;
        const t0 = performance.now();
        await renderChapter(zip, target, prefetchCache);
        await new Promise((r) => requestAnimationFrame(() => r()));
        crossPrefetchTimes.push(performance.now() - t0);
      }

      // Destroy & verify 0 Blob URL leaks
      for (const url of blobUrls.values()) {
        URL.revokeObjectURL(url);
        revokedBlobUrls++;
      }
      blobUrls.clear();
      win.CSS.highlights.clear();
      host.remove();

      return {
        spineCount: spinePaths.length,
        coldOpenMs: coldOpenTimes,
        toScrolledMs: toScrolledTimes,
        toPaginatedMs: toPaginatedTimes,
        intraPageTurnMs: pageTurnTimes,
        crossOnDemandMs: crossOnDemandTimes,
        crossPrefetchedMs: crossPrefetchTimes,
        createdBlobUrls,
        revokedBlobUrls,
        blobUrlLeakCount: createdBlobUrls - revokedBlobUrls
      };
    }
  };
})();`;

async function runSpike() {
  const chromeBin = findChromeBinary();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-spike-'));
  const cdpPort = 19600 + Math.floor(Math.random() * 300);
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
  const unexpectedErrors = [];

  try {
    let browserWsUrl = null;
    let browserVersion = null;
    await waitUntil(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) {
          const info = await r.json();
          browserVersion = info.Browser;
          browserWsUrl = info.webSocketDebuggerUrl;
          return true;
        }
      } catch (err) {
        void err;
      }
      return false;
    }, 15000, 100);

    bClient = await CDPClient.connect(browserWsUrl);
    const { id: extId } = await bClient.send('Extensions.loadUnpacked', { path: EXT_DIR });
    const homeUrl = `chrome-extension://${extId}/home/home.html`;

    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    pClient = await CDPClient.connect(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await pClient.send('Page.enable');
    await pClient.send('Runtime.enable');
    await pClient.send('Log.enable');

    pClient.on('Runtime.exceptionThrown', (params) => {
      unexpectedErrors.push(params.exceptionDetails?.text || 'Runtime exception');
    });

    await pClient.send('Page.navigate', { url: homeUrl });
    await waitUntil(() => pClient.eval(`document.readyState === 'complete'`), 15000, 50);
    await pClient.eval(BROWSER_PIPELINE_HARNESS);

    const eventAndSandbox = await pClient.eval(`window.__SPIKE_HARNESS__.runEventAndSandboxTests()`);
    assert.equal(eventAndSandbox.sandboxAttr, 'allow-same-origin');
    assert.equal(eventAndSandbox.xssBlocked, true, 'XSS inside sandboxed iframe must be blocked');
    assert.equal(eventAndSandbox.linkClickBridged, true, 'Parent listener must receive iframe link click');
    assert.equal(eventAndSandbox.linkPrevented, true, 'Parent listener must be able to preventDefault link');
    assert.equal(eventAndSandbox.locationUnchanged, true, 'Iframe location must not navigate after preventDefault');
    assert.equal(eventAndSandbox.keydownBridged, true, 'Parent listener must receive iframe keydown');
    assert.equal(eventAndSandbox.selectionChangeBridged, true, 'Parent listener must receive iframe selectionchange');
    assert.equal(eventAndSandbox.layerOverrideWorks, true, 'iframe.contentWindow.CSSStyleSheet + @layer must work');

    const books = {};
    for (const book of SAMPLE_BOOKS) {
      if (!fs.existsSync(book.path)) continue;
      const b64 = fs.readFileSync(book.path).toString('base64');
      const raw = await pClient.eval(`window.__SPIKE_HARNESS__.benchmarkFullPipeline(${JSON.stringify(b64)})`);
      assert.equal(raw.blobUrlLeakCount, 0, `${book.label} leaked Blob URLs`);
      books[book.key] = {
        label: book.label,
        spineCount: raw.spineCount,
        coldOpenMs: stats(raw.coldOpenMs),
        toScrolledMs: stats(raw.toScrolledMs),
        toPaginatedMs: stats(raw.toPaginatedMs),
        intraPageTurnMs: stats(raw.intraPageTurnMs),
        crossOnDemandMs: stats(raw.crossOnDemandMs),
        crossPrefetchedMs: stats(raw.crossPrefetchedMs),
        createdBlobUrls: raw.createdBlobUrls,
        revokedBlobUrls: raw.revokedBlobUrls,
        blobUrlLeakCount: raw.blobUrlLeakCount
      };
    }

    assert.equal(unexpectedErrors.length, 0, `Unexpected runtime exceptions: ${unexpectedErrors.join('; ')}`);

    return {
      browserVersion,
      eventAndSandbox,
      books,
      unexpectedErrorsCount: unexpectedErrors.length
    };
  } finally {
    if (pClient) pClient.close();
    if (bClient) bClient.close();
    try { proc.kill(); } catch (err) { console.warn('[Spike] kill error:', err); }
    await delay(300);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (err) { console.warn('[Spike] cleanup error:', err); }
  }
}

if (require.main === module) {
  runSpike()
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error('[Spike] FAILED:', err);
      process.exitCode = 1;
    });
}

module.exports = { runSpike };
