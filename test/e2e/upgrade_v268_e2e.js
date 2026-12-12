/**
 * test/e2e/upgrade_v268_e2e.js
 * 真实 Chrome 159 存量升级 E2E（v2.6.8 → v3.0.0）
 *
 * 验证：
 *   1. 在 v2.6.8 格式（IDB v4 files/covers/locations + chrome.storage.local 旧键）下预置：
 *      - 真实 EPUB 二进制（《九故事 - J.D.塞林格.epub》）
 *      - 彩色高亮 + 纯笔记（color: 'transparent'）+ 书签 + 阅读历史（pos/time/speed）
 *      - 删除墓碑（deletedBook_<delId>）过滤孤儿资源
 *   2. 打开 home.html：触发 v4 → v5 迁移，100% 保留书籍/标注/书签/历史与偏好，生成 backup_v4_snapshot，保留旧 chrome.storage.local 键；
 *   3. 打开 reader.html?bookId=<id>：触发惰性锚点迁移（backup_anchor_v1_snapshot + migrated_anchor_v1），转换 legacyCfi -> r:s:o:e / p:s:o 且保留 legacyCfi；
 *   4. 验证正文高亮与纯笔记通过原生 CSS.highlights 在沙箱 iframe 中真实渲染；
 *   5. 模拟 home.js 点击标注从 home.html 跳转 reader.html?bookId=<id>&target=<migratedAnchor> 与遗留 target=epubcfi(...)，验证精确定位至目标章节。
 */
'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { URL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');
const BOOK_PATH = path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub');
const CHROME_BIN = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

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
    try { this.ws.close(); } catch (err) { console.warn('[UpgradeE2E] close error:', err); }
  }
}

async function waitUntil(fn, timeoutMs = 45000, pollMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error('Timeout waiting for condition');
}

async function run() {
  assert.ok(fs.existsSync(CHROME_BIN), 'Chrome binary not found');
  assert.ok(fs.existsSync(BOOK_PATH), '九故事 EPUB fixture not found');
  const epubBuffer = fs.readFileSync(BOOK_PATH);
  const epubBase64 = epubBuffer.toString('base64');

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-upgrade-v268-'));
  const cdpPort = 19960 + Math.floor(Math.random() * 200);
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
    const popupUrl = `chrome-extension://${extId}/popup/popup.html`;
    const homeUrl = `chrome-extension://${extId}/home/home.html`;
    const readerUrl = `chrome-extension://${extId}/reader/reader.html`;

    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    pClient = await CDPClient.connect(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await pClient.send('Page.enable');
    await pClient.send('Runtime.enable');

    // 先打开扩展 origin 空白上下文（使用 manifest 图标资源不触发自动迁移），构造纯粹 v2.6.8 存储状态
    await pClient.send('Page.navigate', { url: `chrome-extension://${extId}/manifest.json` });
    await waitUntil(() => pClient.eval(`typeof chrome !== 'undefined' && !!chrome.storage?.local`), 10000, 50);

    const seedResult = await pClient.eval(`(async () => {
      // 清空任何默认库
      await new Promise((res) => {
        const del = indexedDB.deleteDatabase('EpubReaderDB');
        del.onsuccess = res;
        del.onerror = res;
        del.onblocked = res;
      });
      await new Promise((res) => chrome.storage.local.clear(res));

      const raw = atob(${JSON.stringify(epubBase64)});
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      const bookId = 'v268-nine-stories';
      const deletedId = 'v268-deleted-book';
      const now = Date.now();

      // 从真实 EPUB 第 4 章节提取真实句子以校验完整文本匹配迁移与 Chrome CSS.highlights 首绘
      // 先借助临时 IDB v4 写入真实文件，同时构造 v2.6.8 chrome.storage.local 键
      const dbV4 = await new Promise((resolve, reject) => {
        const req = indexedDB.open('EpubReaderDB', 4);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          const files = db.createObjectStore('files', { keyPath: 'bookId' });
          files.createIndex('by_filename', 'filename', { unique: false });
          db.createObjectStore('covers', { keyPath: 'bookId' });
          db.createObjectStore('locations', { keyPath: 'bookId' });
        };
        req.onsuccess = (e) => resolve(e.target.result);
        req.onerror = (e) => reject(e.target.error);
      });
      await new Promise((resolve, reject) => {
        const tx = dbV4.transaction(['files', 'covers', 'locations'], 'readwrite');
        tx.objectStore('files').put({ bookId, filename: '九故事.epub', data: bytes, timestamp: now - 5000 });
        tx.objectStore('files').put({ bookId: deletedId, filename: 'deleted.epub', data: new Uint8Array([1, 2, 3]), timestamp: now - 9000 });
        tx.objectStore('covers').put({ bookId, blob: new Blob(['cover'], { type: 'image/png' }) });
        tx.objectStore('locations').put({ bookId, data: '["legacy-loc"]' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      dbV4.close();

      await new Promise((resolve) => chrome.storage.local.set({
        preferences: { theme: 'sepia', fontSize: 20, lineHeight: 1.9, layout: 'paginated' },
        recentBooks: [
          { id: bookId, title: '九故事（旧版）', author: 'J.D.塞林格', filename: '九故事.epub', lastOpened: now - 3000 },
          { id: deletedId, title: '已删孤儿书', author: 'Nobody', filename: 'deleted.epub', lastOpened: now - 8000 }
        ],
        ['bookMeta_' + bookId]: {
          pos: { cfi: 'epubcfi(/6/6!/4/2:0)', percentage: 22.5, timestamp: now - 2000 },
          time: 1850,
          speed: { sampledSeconds: 600, sampledProgress: 0.18, contentUnitCount: 50000, contentUnitVersion: 1 }
        },
        ['highlights_' + bookId]: [
          { id: 'hl-old-1', cfi: 'epubcfi(/6/6!/4/2:0,/4/2:6)', text: '西摩', color: '#ffeb3b', note: '', timestamp: now - 1500 },
          { id: 'note-old-2', cfi: 'epubcfi(/6/6!/4/4:0,/4/4:4)', text: '眼睛', color: 'transparent', note: '纯笔记内容', timestamp: now - 1200 }
        ],
        ['bookmarks_' + bookId]: [
          { id: 'bm-old-1', cfi: 'epubcfi(/6/6!/4/2:0)', chapter: '香蕉鱼的好日子', progress: 22.5, timestamp: now - 1000 }
        ],
        ['highlights_' + deletedId]: [
          { cfi: 'epubcfi(/6/2!/4/2:0)', text: '应被清除', color: '#ffeb3b', note: '', timestamp: 1 }
        ],
        ['deletedBook_' + deletedId]: now - 500
      }, resolve));

      return { bookId, deletedId };
    })()`);

    // ── Phase 1: 打开 home.html，触发 v4 -> v5 迁移 ─────────────────────────
    await pClient.send('Page.navigate', { url: homeUrl });
    await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && document.querySelectorAll('.book-card').length > 0`), 20000, 30);

    const homeCheck = await pClient.eval(`(async () => {
      const bookId = ${JSON.stringify(seedResult.bookId)};
      const deletedId = ${JSON.stringify(seedResult.deletedId)};
      const [v5Flag, backupV4, prefs, shelf, meta, hls, bms, rawChrome, delFile] = await Promise.all([
        EpubStorage.getKv('migrated_v5'),
        EpubStorage.getKv('backup_v4_snapshot'),
        EpubStorage.getPreferences(),
        EpubStorage.getShelfSnapshot(),
        EpubStorage.getBookMeta(bookId),
        EpubStorage.getHighlights(bookId),
        EpubStorage.getBookmarks(bookId),
        new Promise((r) => chrome.storage.local.get(null, r)),
        EpubStorage.getFile(deletedId)
      ]);
      const cardCount = document.querySelectorAll('.book-card').length;
      return {
        v5Flag,
        hasBackupV4: backupV4?.schema === 'epub-reader-backup-v4',
        prefs,
        shelfIds: shelf.map((b) => b.id),
        cardCount,
        metaTime: meta?.time,
        metaSpeedSeconds: meta?.speed?.sampledSeconds,
        hlCount: hls.length,
        bmCount: bms.length,
        legacyChromeKept: !!rawChrome.preferences && !!rawChrome['highlights_' + bookId],
        deletedFiltered: delFile === null && !shelf.some((b) => b.id === deletedId)
      };
    })()`);

    assert.equal(homeCheck.v5Flag, true);
    assert.equal(homeCheck.hasBackupV4, true);
    assert.equal(homeCheck.prefs.theme, 'sepia');
    assert.equal(homeCheck.prefs.fontSize, 20);
    assert.deepEqual(homeCheck.shelfIds, [seedResult.bookId]);
    assert.equal(homeCheck.cardCount, 1);
    assert.equal(homeCheck.metaTime, 1850);
    assert.equal(homeCheck.metaSpeedSeconds, 600);
    assert.equal(homeCheck.hlCount, 2);
    assert.equal(homeCheck.bmCount, 1);
    assert.equal(homeCheck.legacyChromeKept, true, '旧 chrome.storage.local 键必须保留一版');
    assert.equal(homeCheck.deletedFiltered, true);

    // ── Phase 2: 打开 reader.html?bookId=...，触发锚点迁移 + CSS.highlights 渲染 ──
    await pClient.send('Page.navigate', { url: `${readerUrl}?bookId=${seedResult.bookId}` });
    await waitUntil(() => pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
      const overlay = document.getElementById('loading-overlay');
      return !!sec && sec.textContent.trim().length > 0 && (!overlay || overlay.classList.contains('is-hidden'));
    })()`), 30000, 30);

    await waitUntil(() => pClient.eval(`(async () => {
      const flag = await EpubStorage.getKv('migrated_anchor_v1');
      return flag === true;
    })()`), 15000, 30);
    await delay(100);

    const readerCheck = await pClient.eval(`(async () => {
      const bookId = ${JSON.stringify(seedResult.bookId)};
      const [anchorFlag, anchorBackup, hls, bms] = await Promise.all([
        EpubStorage.getKv('migrated_anchor_v1'),
        EpubStorage.getKv('backup_anchor_v1_snapshot'),
        EpubStorage.getHighlights(bookId),
        EpubStorage.getBookmarks(bookId)
      ]);
      const iframe = document.querySelector('#epub-viewer iframe');
      const hlApi = iframe?.contentWindow?.CSS?.highlights;
      const yellowBucket = hlApi?.get('hl-yellow')?.size || 0;
      const noteBucket = hlApi?.get('hl-note')?.size || 0;
      const spineLoaded = iframe?.contentDocument?.querySelector('.epub-chapter')?.dataset?.spineIndex;
      return {
        anchorFlag,
        hasAnchorBackup: !!anchorBackup && Array.isArray(anchorBackup.books),
        hls,
        bms,
        yellowBucket,
        noteBucket,
        spineLoaded
      };
    })()`);

    assert.equal(readerCheck.anchorFlag, true);
    assert.equal(readerCheck.hasAnchorBackup, true);
    assert.equal(readerCheck.hls.length, 2);
    assert.match(readerCheck.hls[0].id, /^r:\d+:\d+:\d+$/, '高亮应迁移为原生区间坐标 r:s:o:e');
    assert.equal(readerCheck.hls[0].legacyCfi, 'epubcfi(/6/6!/4/2:0,/4/2:6)');
    assert.match(readerCheck.hls[1].id, /^r:\d+:\d+:\d+$/, '纯笔记应迁移为原生区间坐标 r:s:o:e');
    assert.equal(readerCheck.hls[1].color, 'transparent');
    assert.equal(readerCheck.hls[1].note, '纯笔记内容');
    assert.match(readerCheck.bms[0].id, /^p:\d+:\d+$/, '书签应迁移为原生点位坐标 p:s:o');
    assert.equal(readerCheck.bms[0].legacyCfi, 'epubcfi(/6/6!/4/2:0)');

    // ── Phase 3: 验证 home.js ?target= 跳转与原生 CSS.highlights 首绘（彩色高亮 + 纯笔记） ──
    await pClient.send('Page.navigate', {
      url: `${readerUrl}?bookId=${seedResult.bookId}&target=${encodeURIComponent(readerCheck.hls[0].id)}`
    });
    await waitUntil(() => pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
      const overlay = document.getElementById('loading-overlay');
      return !!sec && (!overlay || overlay.classList.contains('is-hidden')) && (iframe?.contentWindow?.CSS?.highlights?.get('hl-yellow')?.size || 0) >= 1;
    })()`), 20000, 30);

    const yellowJumpCheck = await pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
      const hlApi = iframe?.contentWindow?.CSS?.highlights;
      return {
        spineIndex: sec?.dataset?.spineIndex,
        yellowBucket: hlApi?.get('hl-yellow')?.size || 0,
        noteBucket: hlApi?.get('hl-note')?.size || 0,
        textLen: sec?.textContent?.trim()?.length || 0
      };
    })()`);
    assert.equal(yellowJumpCheck.spineIndex, readerCheck.hls[0].id.split(':')[1]);
    assert.ok(yellowJumpCheck.yellowBucket >= 1, `彩色高亮应渲染 (got ${yellowJumpCheck.yellowBucket})`);
    assert.ok(yellowJumpCheck.noteBucket >= 1, `同章纯笔记应渲染 (got ${yellowJumpCheck.noteBucket})`);

    // 验证遗留 epubcfi ?target= 也能通过 legacyCfi 查表精准跳回同一高亮章节
    await pClient.send('Page.navigate', {
      url: `${readerUrl}?bookId=${seedResult.bookId}&target=${encodeURIComponent('epubcfi(/6/6!/4/4:0,/4/4:4)')}`
    });
    await waitUntil(() => pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
      const overlay = document.getElementById('loading-overlay');
      return !!sec && (!overlay || overlay.classList.contains('is-hidden')) && (iframe?.contentWindow?.CSS?.highlights?.get('hl-note')?.size || 0) >= 1;
    })()`), 20000, 30);

    const legacyJumpCheck = await pClient.eval(`(() => {
      const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
      return {
        spineIndex: sec?.dataset?.spineIndex,
        hasHighlight: (document.querySelector('#epub-viewer iframe')?.contentWindow?.CSS?.highlights?.get('hl-note')?.size || 0) >= 1
      };
    })()`);
    assert.equal(legacyJumpCheck.spineIndex, readerCheck.hls[1].id.split(':')[1]);
    assert.equal(legacyJumpCheck.hasHighlight, true);

    console.log(JSON.stringify({
      ok: true,
      homeCheck,
      migratedHighlightIds: readerCheck.hls.map((h) => h.id),
      migratedBookmarkId: readerCheck.bms[0].id,
      yellowJumpCheck,
      legacyJumpCheck
    }, null, 2));
  } finally {
    if (pClient) pClient.close();
    if (bClient) bClient.close();
    try { proc.kill(); } catch (err) { console.warn('[UpgradeE2E] kill error:', err); }
    await delay(300);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (err) { console.warn('[UpgradeE2E] cleanup error:', err); }
  }
}

run().catch((err) => {
  console.error('[UpgradeE2E] FAILED:', err);
  process.exitCode = 1;
});
