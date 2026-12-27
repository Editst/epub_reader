/**
 * test/suites/system/sys_invariants.test.js
 * 全局不变量与混沌模糊套件（固定种子 PRNG，失败时打印 seed 与重放轨迹）：
 *  1. Reader 三层并发时序与时间守恒（120 步）
 *  2. Storage 多端并发 + QuotaExceededError 故障注入（60 步）
 *  3. 构造性畸形 XHTML 正文同源与锚点往返性质（50 组）
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadIsolatedWindowExport,
  createMockDocument,
  createFakeClock,
  createFidelityDOMParser,
  flushAsync,
  withMutedConsole
} = require('../../helpers/browser_env');
const { createWindowMock, createMockRenderer } = require('../../helpers/reader_mocks');
const { mockIndexedDB } = require('../../helpers/mock_indexeddb');
const { buildBasicEpub } = require('../../fixtures/epub_fixtures');

function createPrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createLocalStorageMock() {
  const map = new Map();
  return new Proxy({
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    key: (i) => Array.from(map.keys())[i] ?? null,
    get length() { return map.size; }
  }, {
    ownKeys: () => Array.from(map.keys()),
    getOwnPropertyDescriptor: (t, prop) => (map.has(String(prop))
      ? { enumerable: true, configurable: true, value: map.get(String(prop)) }
      : Object.getOwnPropertyDescriptor(t, prop)),
    get: (t, prop) => (prop in t ? t[prop] : map.get(String(prop)))
  });
}

test.describe('全局不变量与混沌模糊套件', () => {
  test.it('INV-1~4: Reader 三层 120 步并发混沌操作无卡锁、时间守恒、代数隔离与历史栈合法', async () => {
    resetAll();
    const SEED = 20261227;
    const rand = createPrng(SEED);
    const trace = [];
    const clock = createFakeClock(1_700_000_000_000);
    const origLS = global.localStorage;
    const origDoc = global.document;
    const origNav = global.navigator;
    const ls = createLocalStorageMock();
    global.localStorage = ls;

    const { document } = createMockDocument(['epub-viewer', 'btn-nav-back', 'btn-nav-forward']);
    document.hidden = false;
    document.visibilityState = 'visible';
    let focused = true;
    document.hasFocus = () => focused;
    global.document = document;

    const win = createWindowMock(clock);
    win.document = document;
    win.localStorage = ls;
    win.history = { replaceState() {} };
    win.location = { search: '', href: 'reader.html' };

    const activeLocks = new Set();
    const mockNav = {
      locks: {
        request(name, opts, cb) {
          if (typeof opts === 'function') { cb = opts; opts = {}; }
          if (opts?.ifAvailable && activeLocks.has(name)) return Promise.resolve(cb(null));
          activeLocks.add(name);
          return Promise.resolve().then(() => cb({ name })).finally(() => activeLocks.delete(name));
        }
      }
    };
    try { Object.defineProperty(global, 'navigator', { configurable: true, value: mockNav }); } catch (_) {}

    let curSpine = 0;
    let curOff = 0;
    const makeLoc = (s, o, turnType = 'jump') => ({
      anchor: `p:${s}:${o}`, spineIndex: s, offset: o,
      href: `ch${s}.xhtml`, percentage: Math.min(100, Math.round(((s * 1000 + o) / 5000) * 1000) / 10),
      page: 1 + Math.floor(o / 200), total: 5, turnType
    });

    const EpubBookMock = {
      async open(blob) {
        if (blob && blob._corrupt) throw new Error('corrupt epub');
        return {
          metadata: { title: blob._title || 'ChaosBook', author: 'Tester', writingMode: 'horizontal-tb', layout: 'reflowable' },
          spine: Array.from({ length: 5 }, (_, i) => ({ index: i, href: `ch${i}.xhtml`, size: 1000 })),
          toc: Array.from({ length: 5 }, (_, i) => ({ label: `Ch ${i}`, href: `ch${i}.xhtml` })),
          anchorFromProgress: (p) => {
            const total = Math.max(0, Math.min(4999, Math.round(p * 5000)));
            return { s: Math.floor(total / 1000), ratio: (total % 1000) / 1000 };
          },
          progressFromAnchor: (s, o) => Math.min(1, Math.max(0, (s * 1000 + o) / 5000)),
          async getCoverBlob() { return null; },
          async computeReadingUnitsOnly() { return { totalUnits: 5000 }; },
          hydrateCachedUnits() {},
          destroy() {}
        };
      }
    };

    const EpubRendererMock = {
      create() {
        const r = createMockRenderer({
          async display(target) {
            let s = curSpine;
            let o = curOff;
            if (typeof target === 'string' && target.startsWith('p:')) {
              const parts = target.split(':');
              s = Number(parts[1]) || 0;
              o = Number(parts[2]) || 0;
            } else if (target && typeof target === 'object') {
              s = Number(target.spineIndex) || 0;
              o = Math.round((Number(target.ratio) || 0) * 900);
            }
            curSpine = Math.max(0, Math.min(4, s));
            curOff = Math.max(0, Math.min(950, o));
            const loc = makeLoc(curSpine, curOff, 'jump');
            r.setCurrentLocation(loc);
            r.emit('relocated', loc);
            return true;
          },
          async next() {
            curOff = Math.min(950, curOff + 150);
            const loc = makeLoc(curSpine, curOff, 'forward');
            r.setCurrentLocation(loc);
            r.emit('relocated', loc);
            return true;
          },
          async prev() {
            curOff = Math.max(0, curOff - 150);
            const loc = makeLoc(curSpine, curOff, 'backward');
            r.setCurrentLocation(loc);
            r.emit('relocated', loc);
            return true;
          },
          async setLayout() {
            const loc = makeLoc(curSpine, curOff, 'reflow');
            r.setCurrentLocation(loc);
            r.emit('relocated', loc);
          }
        });
        return r;
      }
    };

    const sharedSandbox = {
      document, window: win, localStorage: ls, navigator: mockNav,
      EpubStorage, EpubBook: EpubBookMock, EpubRenderer: EpubRendererMock,
      EpubAnchor: loadIsolatedWindowExport('src/engine/epub-anchor.js', 'EpubAnchor', { document, window: win }),
      Utils,
      setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval, clearInterval: clock.clearInterval,
      requestAnimationFrame: (fn) => clock.setTimeout(fn, 0),
      cancelAnimationFrame: clock.clearTimeout,
      Date: { now: clock.DateNow }
    };
    const ReaderRuntime = loadIsolatedWindowExport('src/reader/reader-runtime.js', 'ReaderRuntime', sharedSandbox);
    const ReaderPersistence = loadIsolatedWindowExport('src/reader/reader-persistence.js', 'ReaderPersistence', sharedSandbox);

    const state = ReaderRuntime.createReaderState();
    const uiStub = {
      setReaderVisible() {}, setReaderDimmed() {}, clearReaderError() {},
      showLoading() {}, hideLoading() {}, showLoadError() {},
      setBookTitle() {}, updateChapterTitle() {}, updateProgress() {}, updateProgressLocation() {},
      updateReadingStats() {}, updateReadingStatsText() {}, updateBookmarkButtonState() {}, updateNavHistoryButtons() {},
      syncPrefsToControls() {}, applyThemeToRenderer() {}, applyTypographyToRenderer() {},
      getActiveThemeColors() { return { bg: '#ffffff', color: '#2d2d2d' }; },
      getViewerContainer() { return { id: 'epub-viewer' }; },
      ensureFocus() {}, handleKeyNav() {}, hasAnyPanelOpen() { return false; }, closeAllPanels() {},
      cancelReflow() { state.isResizing = false; state.resizePromise = null; }
    };

    const persistence = ReaderPersistence.createReaderPersistence({ state, ui: uiStub, featureHooks: {} });
    const runtime = ReaderRuntime.createReaderRuntime({
      state, ui: uiStub, persistence, moduleLifecycle: { mount() {}, unmount() {} }, featureHooks: {}
    });
    persistence.bindRuntime(runtime);
    persistence.mount();
    await runtime.mount();

    const makeBookBlob = (tag, corrupt = false) => {
      const buf = buildBasicEpub({ id: tag, title: tag, chapters: [{ href: 'ch1.xhtml', title: 'Ch1', body: `<p>${tag}</p>` }] });
      const b = new Blob([buf], { type: 'application/epub+zip' });
      b._title = tag;
      b._corrupt = corrupt;
      return b;
    };

    const bookA = makeBookBlob('book-A');
    const bookB = makeBookBlob('book-B');
    const badBook = makeBookBlob('book-BAD', true);

    await withMutedConsole(async () => {
      const impA = await EpubStorage.importBookFile(bookA, { filename: 'bookA.epub', skipLRU: true });
      const impB = await EpubStorage.importBookFile(bookB, { filename: 'bookB.epub', skipLRU: true });
      await runtime.openBook(bookA, impA.bookId, 'bookA.epub');
      const bookAId = state.currentBookId;
      let oracleMs = 0;
      let lastActivityTs = clock.now();
      let activeSince = (!document.hidden && focused) ? clock.now() : null;

      const settleOracle = () => {
        if (activeSince !== null && state.currentBookId === bookAId && state.isBookLoaded) {
          const cap = Math.min(clock.now(), lastActivityTs + 120_000);
          if (cap > activeSince) oracleMs += (cap - activeSince);
          activeSince = clock.now();
        }
      };

      for (let step = 0; step < 120; step++) {
        const r = rand();
        try {
          if (r < 0.14) {
            const dt = (1 + Math.floor(rand() * 8)) * 1000;
            trace.push(`${step}:tick(${dt})`);
            await clock.advance(dt);
          } else if (r < 0.28) {
            const s = Math.floor(rand() * 5);
            const o = Math.floor(rand() * 8) * 100;
            trace.push(`${step}:nav(p:${s}:${o})`);
            lastActivityTs = clock.now();
            await runtime.navigateTo(`p:${s}:${o}`);
          } else if (r < 0.38) {
            const pct = Math.round(rand() * 100);
            trace.push(`${step}:pct(${pct})`);
            lastActivityTs = clock.now();
            await runtime.displayPercentage(pct);
          } else if (r < 0.48) {
            trace.push(`${step}:next`);
            lastActivityTs = clock.now();
            await runtime.next();
          } else if (r < 0.56) {
            trace.push(`${step}:prev`);
            lastActivityTs = clock.now();
            await runtime.prev();
          } else if (r < 0.64) {
            trace.push(`${step}:back`);
            lastActivityTs = clock.now();
            await runtime.goBack();
          } else if (r < 0.70) {
            trace.push(`${step}:fwd`);
            lastActivityTs = clock.now();
            await runtime.goForward();
          } else if (r < 0.77) {
            const lay = state.prefs.layout === 'paginated' ? 'scrolled' : 'paginated';
            trace.push(`${step}:layout(${lay})`);
            await runtime.setLayout(lay, { skipSave: true });
          } else if (r < 0.83) {
            trace.push(`${step}:resize`);
            let doneResize;
            state.isResizing = true;
            state.resizePromise = new Promise((res) => { doneResize = res; });
            clock.setTimeout(() => { state.isResizing = false; state.resizePromise = null; doneResize(); }, 50);
            runtime.navigateTo(`p:${curSpine}:${Math.min(900, curOff + 90)}`);
            await clock.advance(60);
          } else if (r < 0.90) {
            settleOracle();
            document.hidden = !document.hidden;
            document.visibilityState = document.hidden ? 'hidden' : 'visible';
            trace.push(`${step}:vis(${document.visibilityState})`);
            document.dispatchEvent('visibilitychange');
            if (!document.hidden && focused) { lastActivityTs = clock.now(); activeSince = clock.now(); }
            else activeSince = null;
          } else if (r < 0.95) {
            settleOracle();
            focused = !focused;
            trace.push(`${step}:focus(${focused})`);
            win.dispatchEvent(focused ? 'focus' : 'blur');
            if (!document.hidden && focused) { lastActivityTs = clock.now(); activeSince = clock.now(); }
            else activeSince = null;
          } else if (r < 0.98) {
            settleOracle();
            trace.push(`${step}:pagehide+replay`);
            win.dispatchEvent('pagehide');
            await EpubStorage.replayPendingFlushes();
            if (!document.hidden && focused) { lastActivityTs = clock.now(); activeSince = clock.now(); }
          } else {
            trace.push(`${step}:openBad`);
            await runtime.openBook(badBook, 'bad.epub').catch(() => {});
          }
          await flushAsync(4);
          const hist = runtime.getHistoryState();
          assert.equal(typeof hist.canGoBack, 'boolean');
          assert.equal(typeof hist.canGoForward, 'boolean');
        } catch (err) {
          throw new Error(`seed=${SEED} step=${step} trace=${trace.slice(-10).join(' -> ')}: ${err.message}`);
        }
      }

      settleOracle();
      document.hidden = false;
      document.visibilityState = 'visible';
      focused = true;
      await persistence.flushSessionBundle(bookAId, { includePosition: true });
      await EpubStorage.replayPendingFlushes();
      await clock.advance(600);
      await flushAsync(10);

      // INV-1: 无死锁 / 无卡锁
      assert.equal(state.navLock, false, `INV-1 navLock stuck (seed=${SEED}) trace=${trace.slice(-15).join(' -> ')}`);
      assert.equal(state.isResizing, false, `INV-1 isResizing stuck (seed=${SEED})`);
      assert.equal(state.resizePromise, null, `INV-1 resizePromise leaked (seed=${SEED})`);
      assert.equal(state.isRestoringPosition, false, `INV-1 isRestoringPosition stuck (seed=${SEED})`);

      // INV-2: 时间守恒 Oracle（允许 <= 1s 舍入边界）
      const metaA = await EpubStorage.getBookMeta(bookAId);
      const persistedSec = Number(metaA?.time || 0);
      const oracleSec = Math.round(oracleMs / 1000);
      assert.ok(
        Math.abs(persistedSec - oracleSec) <= 1,
        `INV-2 time drift too large (seed=${SEED}): persisted=${persistedSec}s, oracle=${oracleSec}s`
      );

      // INV-4: 历史栈深度 <= 50、无连续重复锚点，且切书清空
      let backSteps = 0;
      let prevAnchor = state.renderer?.getCurrentLocation?.()?.anchor || '';
      while (runtime.getHistoryState().canGoBack && backSteps <= 52) {
        await runtime.goBack();
        const curA = state.renderer?.getCurrentLocation?.()?.anchor || '';
        assert.notEqual(curA, prevAnchor, `INV-4 backStack 含连续重复锚点 ${curA}`);
        prevAnchor = curA;
        backSteps++;
      }
      assert.ok(backSteps <= 50, `INV-4 backStack 超过上限 50: ${backSteps}`);
      let fwdSteps = 0;
      while (runtime.getHistoryState().canGoForward && fwdSteps <= 52) {
        await runtime.goForward();
        const curA = state.renderer?.getCurrentLocation?.()?.anchor || '';
        assert.notEqual(curA, prevAnchor, `INV-4 forwardStack 含连续重复锚点 ${curA}`);
        prevAnchor = curA;
        fwdSteps++;
      }
      assert.ok(fwdSteps <= 50, `INV-4 forwardStack 超过上限 50: ${fwdSteps}`);

      const staleEpoch = state.bookEpoch;
      await runtime.openBook(bookB, impB.bookId, 'bookB.epub');
      const histAfterSwitch = runtime.getHistoryState();
      assert.equal(histAfterSwitch.canGoBack, false, 'INV-4 切书应清空 backStack');
      assert.equal(histAfterSwitch.canGoForward, false, 'INV-4 切书应清空 forwardStack');

      const deletedId = state.currentBookId;
      assert.equal(runtime.discardDeletedBook(deletedId), true);
      await EpubStorage.removeBook(bookAId);
      const reimported = await EpubStorage.importBookFile(bookA, { filename: 'bookA.epub', skipLRU: true });
      assert.equal(reimported.bookId, bookAId, 'INV-3 同文件重导应生成同 bookId');
      assert.notEqual(reimported.epoch, staleEpoch, 'INV-3 删后重导应生成新 epoch');
      await EpubStorage.flushSessionBundle(bookAId, {
        pos: { anchor: 'p:4:900', percentage: 99, observedAt: clock.now() + 99999 },
        readingSeconds: 777
      }, staleEpoch);
      const freshMetaA = await EpubStorage.getBookMeta(bookAId);
      assert.equal(freshMetaA.time || 0, 0, 'INV-3 旧 epoch 异步写不得污染删后重导的新书时长');
      assert.equal(freshMetaA.pos, null, 'INV-3 旧 epoch 异步写不得污染删后重导的新书位置');
      persistence.unmount();
      runtime.unmount();
    });

    global.localStorage = origLS;
    global.document = origDoc;
    try { Object.defineProperty(global, 'navigator', { configurable: true, value: origNav }); } catch (_) {}
  });

  test.it('DB-1~3: Storage 60 步多端并发 + QuotaExceededError 注入保持参照完整、原子性与备份幂等', async () => {
    resetAll();
    const SEED = 20261228;
    const rand = createPrng(SEED);
    const origLS = global.localStorage;
    global.localStorage = createLocalStorageMock();
    const db = await EpubStorage.connect();
    const origTx = db.transaction.bind(db);
    let injectQuotaFail = false;

    db.transaction = function (storeNames, mode) {
      const tx = origTx(storeNames, mode);
      if (injectQuotaFail && mode === 'readwrite') {
        const origOs = tx.objectStore.bind(tx);
        let fired = false;
        tx.objectStore = (name) => {
          const os = origOs(name);
          const origPut = os.put.bind(os);
          os.put = (rec) => {
            if (!fired && (name === 'books' || name === 'highlights')) {
              fired = true;
              const err = new Error('Simulated quota exceeded');
              err.name = 'QuotaExceededError';
              tx._failWithError(err);
              throw err;
            }
            return origPut(rec);
          };
          return os;
        };
      }
      return tx;
    };

    const bookPool = [];
    const epubCache = Array.from({ length: 6 }, (_, k) =>
      new Blob([buildBasicEpub({ id: `seed-${k}`, title: `Book ${k}`, chapters: [{ href: 'c1.xhtml', title: 'C1', body: `<p>${'文'.repeat(400 + k * 50)}</p>` }] })], { type: 'application/epub+zip' })
    );

    await withMutedConsole(async () => {
      for (let step = 0; step < 60; step++) {
        injectQuotaFail = rand() < 0.12;
        const r = rand();
        try {
          if (r < 0.25 || bookPool.length === 0) {
            const contentSeed = Math.floor(rand() * epubCache.length);
            const filename = `book_${contentSeed}_${rand() < 0.35 ? 'renamed' : 'orig'}.epub`;
            const res = await EpubStorage.importBookFile(epubCache[contentSeed], { filename, skipLRU: true });
            if (res?.bookId && !bookPool.includes(res.bookId)) bookPool.push(res.bookId);
          } else {
            const bid = bookPool[Math.floor(rand() * bookPool.length)];
            if (r < 0.42) {
              await EpubStorage.flushSessionBundle(bid, {
                pos: { anchor: `p:0:${step * 10}`, percentage: step % 100, observedAt: 1000 + step },
                readingSeconds: 5
              });
            } else if (r < 0.56) {
              EpubStorage.savePendingFlushSync(bid, {
                pos: { anchor: `p:1:${step}`, percentage: 50, observedAt: 2000 + step },
                readingSeconds: 3
              });
              await EpubStorage.replayPendingFlushes();
            } else if (r < 0.70) {
              await EpubStorage.putHighlight(bid, {
                id: `r:0:${step * 2}:${step * 2 + 4}`, s: 0, o: step * 2, e: step * 2 + 4,
                chapter: 'Ch 1', text: `hl-${step}`, color: '#ffeb3b',
                note: step % 2 === 0 ? `n-${step}` : '', timestamp: 1000 + step
              });
            } else if (r < 0.80) {
              await EpubStorage.putBookmark(bid, {
                id: `p:0:${step * 3}`, s: 0, o: step * 3, chapter: 'Ch 1', progress: 0.2, timestamp: 1000 + step
              });
            } else if (r < 0.88) {
              await EpubStorage.enforceFileLRU({ maxBytes: 1500, minCount: 2, maxCount: 4 });
            } else if (r < 0.94 && bookPool.length > 2) {
              await EpubStorage.removeBook(bid);
              bookPool.splice(bookPool.indexOf(bid), 1);
            } else {
              const snap = await EpubStorage.exportBackupJson();
              await EpubStorage.importBackupJson(snap, { mode: 'merge' });
            }
          }
        } catch (err) {
          if (!injectQuotaFail || err?.name !== 'QuotaExceededError') throw err;
        }
      }
      injectQuotaFail = false;
      await EpubStorage.replayPendingFlushes();

      // DB-1 & DB-2: 参照完整性与零半写入校验
      const rawStores = mockIndexedDB._databases.get('EpubReaderDB').stores;
      const bookIds = new Set(rawStores.get('books').records.keys());
      const fileIds = new Set(rawStores.get('files').records.keys());
      for (const [id, rec] of rawStores.get('books').records.entries()) {
        assert.equal(Boolean(rec.hasFile), fileIds.has(id), `DB-1/DB-2 book(${id}).hasFile 与 files 表不一致`);
      }
      for (const storeName of ['files', 'covers', 'highlights', 'bookmarks']) {
        for (const rec of rawStores.get(storeName).records.values()) {
          assert.ok(bookIds.has(rec.bookId), `DB-1 ${storeName} 存在孤儿记录 bookId=${rec.bookId}`);
        }
      }

      // DB-3: 备份导出 -> merge 恢复幂等性
      const exported1 = await EpubStorage.exportBackupJson();
      await EpubStorage.importBackupJson(exported1, { mode: 'merge' });
      const exported2 = await EpubStorage.exportBackupJson();
      const norm = (json) => {
        const parsed = JSON.parse(json);
        delete parsed.exportedAt;
        return parsed;
      };
      assert.deepEqual(norm(exported2), norm(exported1), 'DB-3 备份导出后 merge 导入必须严格幂等');
    });

    db.transaction = origTx;
    global.localStorage = origLS;
  });

  test.it('TEXT-1: 50 组构造性畸形 XHTML 正文提取与 DOM TextIndex 100% 同源恒等且锚点往返无损', () => {
    const SEED = 20261229;
    const rand = createPrng(SEED);
    const MiniDOMParser = createFidelityDOMParser();
    const EpubAnchor = loadIsolatedWindowExport('src/engine/epub-anchor.js', 'EpubAnchor', {
      NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 }
    });
    const EpubBook = loadIsolatedWindowExport('src/engine/epub-book.js', 'EpubBook', {
      DOMParser: MiniDOMParser, Utils, EpubSanitizer, EpubZip, EpubAnchor
    });

    const frags = [
      () => '<ruby>漢<rt>かん</rt><rp>(</rp>字<rp>)</rp></ruby>',
      () => '<script>var x = "should not appear";</script>',
      () => '<style>.a { color: red; }</style>',
      () => '<template><span>模板隐藏文本</span></template>',
      () => '<span hidden="hidden">隐藏节点</span>',
      () => '<span aria-hidden="true">辅助隐藏</span>',
      () => '<span aria-hidden="false">可见标记</span>',
      () => '<svg><foreignObject><p>SVG外来文本</p></foreignObject></svg>',
      () => '<span>甲&nbsp;乙&amp;丙&lt;丁&#160;戊</span>',
      () => '  多\t重\n空   白   Hello   World!  ',
      () => '<p><em>嵌套<b>加粗<i>斜体文本</i></b>段落</em></p>',
      () => '<div>第一句，第二句。Third sentence 123.</div>'
    ];

    const parser = new MiniDOMParser();
    const makeCreateRange = () => () => ({
      startContainer: null, startOffset: 0, endContainer: null, endOffset: 0, collapsed: true,
      setStart(n, o) { this.startContainer = n; this.startOffset = o; this.collapsed = (n === this.endContainer && o === this.endOffset); },
      setEnd(n, o) { this.endContainer = n; this.endOffset = o; this.collapsed = (this.startContainer === n && this.startOffset === o); }
    });
    for (let i = 0; i < 50; i++) {
      const count = 4 + Math.floor(rand() * 8);
      const bodyInner = Array.from({ length: count }, () => frags[Math.floor(rand() * frags.length)]()).join('\n');
      const html = `<html><head><title>T${i}</title></head><body>${bodyInner}</body></html>`;
      const plain = EpubBook.extractSectionPlainText(html);
      const doc = parser.parseFromString(html, 'text/html');
      doc.createRange = makeCreateRange();
      doc.body.ownerDocument = doc;
      EpubSanitizer.sanitizeSubtree(doc.body, 'chapter');
      const idx = EpubAnchor.buildTextIndex(doc.body);
      assert.equal(plain, idx.text, `case #${i} (seed=${SEED}) extractSectionPlainText 与 buildTextIndex 失配`);

      if (idx.totalLength >= 6) {
        for (let k = 0; k < 3; k++) {
          const o = Math.floor(rand() * (idx.totalLength - 3));
          const e = Math.min(idx.totalLength, o + 2 + Math.floor(rand() * Math.min(18, idx.totalLength - o - 1)));
          const range = EpubAnchor.offsetToRange(doc, idx, o, e);
          assert.ok(range, `case #${i} offsetToRange(${o},${e}) 返回 null`);
          const back = EpubAnchor.rangeToOffset(idx, range);
          assert.equal(back.o, o, `case #${i} rangeToOffset 起点往返失配`);
          assert.equal(back.e, e, `case #${i} rangeToOffset 终点往返失配`);

          const quote = EpubAnchor.extractQuote(idx, o, e);
          const resolved = EpubAnchor.resolveWithQuote(idx, { o, e, ...quote });
          assert.equal(resolved.o, o, `case #${i} resolveWithQuote 起点失配`);
          assert.equal(resolved.e, e, `case #${i} resolveWithQuote 终点失配`);
        }
      }
    }
  });
});
