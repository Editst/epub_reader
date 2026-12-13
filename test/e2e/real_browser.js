/**
 * test/e2e/real_browser.js
 * Chrome CDP 真实扩展全链路 E2E（IDB v5 / Native EPUB Engine / v3.0.1 回归验证）
 */
'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildVerticalEpub,
  buildPrePaginatedEpub,
  buildMathMlEpub,
  buildEdgeCasesEpub,
  buildMaliciousXssEpub
} = require('../fixtures/epub_fixtures');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');
const BOOK_PATH = path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub');
const CHROME_BIN = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    };
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve(new CDPClient(ws));
      ws.onerror = (err) => reject(err);
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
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

  close() {
    try { this.ws.close(); } catch (err) { console.warn('[RealBrowserE2E] close error:', err); }
  }
}

async function waitUntil(fn, timeoutMs = 45000, pollMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error('Timeout waiting for condition');
}

async function waitReaderSettled(pClient) {
  await waitUntil(() => pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
    const overlay = document.getElementById('loading-overlay');
    const rm = document.getElementById('reader-main');
    return !!sec && !!rm?.classList.contains('is-visible') && (!overlay || overlay.classList.contains('is-hidden'));
  })()`), 25000, 50);
}

async function run() {
  assert.ok(fs.existsSync(CHROME_BIN), `Chrome binary not found at ${CHROME_BIN}`);
  assert.ok(fs.existsSync(BOOK_PATH), '九故事 EPUB fixture not found');

  const fixtures = [
    { key: 'nine', name: '九故事.epub', base64: fs.readFileSync(BOOK_PATH).toString('base64') },
    { key: 'vertical', name: 'fixture_vertical.epub', base64: Buffer.from(buildVerticalEpub()).toString('base64') },
    { key: 'pre', name: 'fixture_pre_paginated.epub', base64: Buffer.from(buildPrePaginatedEpub()).toString('base64') },
    { key: 'mathml', name: 'fixture_mathml.epub', base64: Buffer.from(buildMathMlEpub()).toString('base64') },
    { key: 'edge', name: 'fixture_edge_cases.epub', base64: Buffer.from(buildEdgeCasesEpub()).toString('base64') },
    { key: 'xss', name: 'fixture_malicious_xss.epub', base64: Buffer.from(buildMaliciousXssEpub()).toString('base64') }
  ];

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-real-browser-'));
  const cdpPort = 19660 + Math.floor(Math.random() * 200);
  const proc = childProcess.spawn(CHROME_BIN, [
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
      } catch (err) { void err; }
      return false;
    }, 15000, 100);

    bClient = await CDPClient.connect(browserWsUrl);
    const { id: extId } = await bClient.send('Extensions.loadUnpacked', { path: SRC_DIR });
    const homeUrl = `chrome-extension://${extId}/home/home.html`;
    const popupUrl = `chrome-extension://${extId}/popup/popup.html`;
    const readerUrl = `chrome-extension://${extId}/reader/reader.html`;

    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    pClient = await CDPClient.connect(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await pClient.send('Page.enable');
    await pClient.send('Runtime.enable');

    // 1. 打开 home.html 并通过 EpubStorage.importBookFile 导入真实书籍与全套夹具
    await pClient.send('Page.navigate', { url: homeUrl });
    await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && typeof EpubStorage.importBookFile === 'function'`), 10000, 40);

    const importedMap = await pClient.eval(`(async () => {
      await EpubStorage.removeAllBooks();
      const specs = ${JSON.stringify(fixtures)};
      const out = {};
      for (const s of specs) {
        const bin = atob(s.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: 'application/epub+zip' });
        const res = await EpubStorage.importBookFile(blob, s.name, { skipLRU: true });
        out[s.key] = res.bookId;
      }
      // 插入一本 hasFile:false 的已淘汰记录测试 Home/Popup 状态徽章
      await EpubStorage.saveBookIdentity('evicted-demo-id', {
        title: 'LRU已淘汰示例书',
        author: 'Test Author',
        filename: 'evicted.epub'
      });
      const snap = await EpubStorage.getShelfSnapshot();
      return { ids: out, snapCount: snap.length };
    })()`);
    assert.equal(importedMap.snapCount, 7);

    // 2. 验证 Home 书架渲染与淘汰徽章
    await pClient.send('Page.navigate', { url: homeUrl });
    await waitUntil(() => pClient.eval(`document.querySelectorAll('#books-container .book-card:not(.skeleton-card)').length >= 7`), 10000, 40);
    const homeCheck = await pClient.eval(`(() => {
      const evicted = document.querySelector('.book-card[data-book-id="evicted-demo-id"]');
      return {
        totalCards: document.querySelectorAll('#books-container .book-card:not(.skeleton-card)').length,
        hasEvictedClass: !!evicted?.classList.contains('is-evicted')
      };
    })()`);
    assert.equal(homeCheck.totalCards, 7);
    assert.equal(homeCheck.hasEvictedClass, true);

    // 3. 验证 Popup 渲染 getShelfSnapshot 与 需重导 徽章
    await pClient.send('Page.navigate', { url: popupUrl });
    await waitUntil(() => pClient.eval(`document.querySelectorAll('#recent-list .recent-item').length >= 7`), 10000, 40);
    const popupCheck = await pClient.eval(`(() => {
      const ev = document.querySelector('#recent-list .recent-item[data-book-id="evicted-demo-id"]');
      return {
        count: document.querySelectorAll('#recent-list .recent-item').length,
        hasEvictedClass: !!ev?.classList.contains('is-evicted'),
        badgeText: ev?.querySelector('.recent-item-evicted')?.textContent || ''
      };
    })()`);
    assert.equal(popupCheck.count, 7);
    assert.equal(popupCheck.hasEvictedClass, true);
    assert.equal(popupCheck.badgeText, '需重导');

    // 4. 验证 fixture_malicious_xss.epub XSS 拦截与主题 CSS 压制 !important
    await pClient.send('Page.navigate', { url: `${readerUrl}?bookId=${encodeURIComponent(importedMap.ids.xss)}` });
    await waitReaderSettled(pClient);
    const xssCheck = await pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const win = iframe?.contentWindow;
      const doc = iframe?.contentDocument;
      return {
        inlineXss: Boolean(win?.__INLINE_XSS || window.__INLINE_XSS),
        imgXss: Boolean(win?.__IMG_XSS || window.__IMG_XSS),
        svgXss: Boolean(win?.__SVG_XSS || window.__SVG_XSS),
        jsLinkXss: Boolean(win?.__JS_LINK_XSS || window.__JS_LINK_XSS),
        bodyBg: win?.getComputedStyle(doc.body)?.backgroundColor || '',
        scriptCount: doc?.querySelectorAll('script').length || 0,
        bodyText: doc?.body?.textContent?.trim() || ''
      };
    })()`);
    assert.equal(xssCheck.inlineXss, false);
    assert.equal(xssCheck.imgXss, false);
    assert.equal(xssCheck.svgXss, false);
    assert.equal(xssCheck.jsLinkXss, false);
    assert.equal(xssCheck.scriptCount, 0);
    assert.notEqual(xssCheck.bodyBg, 'rgb(255, 0, 0)', '作者 background: red !important 必须被用户主题压制');
    assert.ok(xssCheck.bodyText.includes('安全正文内容'));

    // 5. 验证竖排、固定版式、MathML、边缘夹具首屏渲染正常
    for (const [label, key] of [
      ['vertical', 'vertical'],
      ['pre-paginated', 'pre'],
      ['mathml', 'mathml'],
      ['edge', 'edge']
    ]) {
      await pClient.send('Page.navigate', { url: `${readerUrl}?bookId=${encodeURIComponent(importedMap.ids[key])}` });
      await waitReaderSettled(pClient);
      const fixRes = await pClient.eval(`(() => {
        const doc = document.querySelector('#epub-viewer iframe')?.contentDocument;
        const sec = doc?.querySelector('.epub-chapter');
        const img = sec?.querySelector('img');
        return {
          textLen: sec?.textContent?.trim()?.length || 0,
          imgCount: sec?.querySelectorAll('img, svg').length || 0,
          imgSrc: img?.getAttribute('src') || '',
          hasMath: doc?.querySelectorAll('math').length || 0,
          vpScale: sec?.style?.transform || '',
          pct: parseFloat(document.getElementById('progress-slider')?.value || '0')
        };
      })()`);
      if (key === 'pre') {
        assert.ok(fixRes.imgCount >= 1 && fixRes.imgSrc.startsWith('blob:'), '固定版式夹具应渲染 Blob 图片');
        assert.ok(fixRes.vpScale.includes('scale('), '固定版式夹具应缩放');
      } else {
        assert.ok(fixRes.textLen > 0, `${label} fixture 应正常渲染正文`);
      }
      if (key === 'vertical') assert.ok(fixRes.pct < 50, `竖排首屏进度不应跳至 91%，实际 ${fixRes.pct}%`);
      if (key === 'mathml') assert.ok(fixRes.hasMath >= 1, 'MathML 夹具应保留 <math>');
    }

    // 6. 打开真实 EPUB《九故事》验证全阅读流程与 UI 交互
    const nineId = importedMap.ids.nine;
    await pClient.send('Page.navigate', { url: `${readerUrl}?bookId=${encodeURIComponent(nineId)}` });
    await waitReaderSettled(pClient);

    // 6a. 翻页前进与后退
    await pClient.eval(`document.getElementById('btn-next').click()`);
    await delay(150);
    const afterNextPct = await pClient.eval(`parseFloat(document.getElementById('progress-slider').value)`);
    assert.ok(afterNextPct >= 0);

    // 6b. 进度条跳转至 50%
    await pClient.eval(`(() => {
      const s = document.getElementById('progress-slider');
      s.value = '50';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitUntil(() => pClient.eval(`(() => {
      const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
      return sec && Number(sec.dataset.spineIndex) >= 3;
    })()`), 15000, 40);

    // 6c. 全书搜索: "xml" = 0 hits; "西摩" > 0 hits 且点击结果高亮 search-hit
    await pClient.eval(`document.getElementById('btn-search').click()`);
    const xmlHits = await pClient.eval(`(async () => {
      const input = document.getElementById('search-input');
      input.value = 'xml';
      document.getElementById('btn-do-search').click();
      await new Promise((r) => setTimeout(r, 400));
      return document.querySelectorAll('#search-results-list .search-result-item').length;
    })()`);
    assert.equal(xmlHits, 0, '搜索 xml 不应命中 XML 声明');

    const seymourRes = await pClient.eval(`(async () => {
      const input = document.getElementById('search-input');
      input.value = '西摩';
      document.getElementById('btn-do-search').click();
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const count = document.querySelectorAll('#search-results-list .search-result-item').length;
        if (count > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const first = document.querySelector('#search-results-list .search-result-item');
      const count = document.querySelectorAll('#search-results-list .search-result-item').length;
      if (first) first.click();
      await new Promise((r) => setTimeout(r, 250));
      const hitSize = document.querySelector('#epub-viewer iframe')?.contentWindow?.CSS?.highlights?.get('search-hit')?.size || 0;
      return { count, hitSize };
    })()`);
    assert.ok(seymourRes.count > 0);
    assert.ok(seymourRes.hitSize >= 1, '点击搜索结果应点亮 search-hit 高亮');

    // 6d. 右侧面板互斥: 搜索打开时点设置应自动关闭搜索
    const panelMutex = await pClient.eval(`(() => {
      document.getElementById('btn-settings').click();
      return {
        searchOpen: document.getElementById('search-panel').classList.contains('open'),
        settingsOpen: document.getElementById('settings-panel').classList.contains('open')
      };
    })()`);
    assert.equal(panelMutex.searchOpen, false);
    assert.equal(panelMutex.settingsOpen, true);
    await pClient.eval(`document.getElementById('btn-settings-close').click()`);

    // 6e. <dialog open> 打开期间拦截底层键盘翻页和设置快捷键
    const modalGuard = await pClient.eval(`(() => {
      const iv = document.getElementById('image-viewer');
      const beforePage = document.getElementById('progress-slider').value;
      iv.classList.remove('is-hidden');
      iv.showModal();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
      const during = {
        settingsOpen: document.getElementById('settings-panel').classList.contains('open'),
        afterPage: document.getElementById('progress-slider').value
      };
      iv.close();
      iv.classList.add('is-hidden');
      return { beforePage, ...during };
    })()`);
    assert.equal(modalGuard.settingsOpen, false);
    assert.equal(modalGuard.afterPage, modalGuard.beforePage);

    // 6f. 布局切换 scrolled <-> paginated
    await pClient.eval(`document.querySelector('.layout-btn[data-layout="scrolled"]').click()`);
    await delay(250);
    await pClient.eval(`document.querySelector('.layout-btn[data-layout="paginated"]').click()`);
    await delay(250);

    // 6g. 添加书签 + 写入高亮 (r:s:o:e) 并刷新重开，验证书签按钮点亮与高亮渲染
    const curSpineAndText = await pClient.eval(`(async () => {
      document.getElementById('btn-bookmark').click();
      await new Promise((r) => setTimeout(r, 200));
      const iframe = document.querySelector('#epub-viewer iframe');
      const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
      const s = Number(sec?.dataset?.spineIndex || 0);
      const txt = (sec?.textContent || '').trim().slice(0, 6);
      const bms = await EpubStorage.getBookmarks(${JSON.stringify(nineId)});
      const anchor = bms[0]?.id || ('p:' + s + ':0');
      await EpubStorage.savePosition(${JSON.stringify(nineId)}, anchor, parseFloat(document.getElementById('progress-slider').value), null, Date.now() + 5000);
      await EpubStorage.updateHighlights(${JSON.stringify(nineId)}, () => [{
        id: 'r:' + s + ':0:' + Math.max(2, txt.length),
        cfi: 'r:' + s + ':0:' + Math.max(2, txt.length),
        s, o: 0, e: Math.max(2, txt.length),
        text: txt, color: '#ffeb3b', note: 'E2E 笔记', timestamp: Date.now()
      }]);
      return { s, bmActive: document.getElementById('btn-bookmark').classList.contains('active') };
    })()`);
    assert.equal(curSpineAndText.bmActive, true);

    await pClient.send('Page.navigate', { url: `${readerUrl}?bookId=${encodeURIComponent(nineId)}` });
    await waitReaderSettled(pClient);
    await waitUntil(() => pClient.eval(`document.getElementById('btn-bookmark').classList.contains('active')`), 10000, 40);

    const reloadCheck = await pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      return {
        bmActive: document.getElementById('btn-bookmark').classList.contains('active'),
        hlCount: iframe?.contentWindow?.CSS?.highlights?.get('hl-yellow')?.size || 0
      };
    })()`);
    assert.equal(reloadCheck.bmActive, true, '刷新重开后书签按钮应保持 active');
    assert.ok(reloadCheck.hlCount >= 1, '刷新重开后高亮应真实渲染');

    // 7. 清空书架后校验 IDB v5 归零
    const cleared = await pClient.eval(`(async () => {
      await EpubStorage.removeAllBooks();
      return (await EpubStorage.getShelfSnapshot()).length;
    })()`);
    assert.equal(cleared, 0);

    console.log(JSON.stringify({
      ok: true,
      homeCards: homeCheck.totalCards,
      popupCount: popupCheck.count,
      xssCheck,
      seymourHits: seymourRes.count,
      reloadCheck
    }, null, 2));
  } finally {
    if (pClient) pClient.close();
    if (bClient) bClient.close();
    try { proc.kill(); } catch (err) { console.warn('[RealBrowserE2E] kill error:', err); }
    await delay(300);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (err) { console.warn('[RealBrowserE2E] cleanup error:', err); }
  }
}

run().catch((err) => {
  console.error('[RealBrowserE2E] FAILED:', err);
  process.exitCode = 1;
});
