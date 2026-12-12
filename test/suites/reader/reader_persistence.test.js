'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { loadWindowScript, createMockDocument } = require('../../helpers/browser_env');

loadWindowScript('src/reader/reader-runtime.js');
loadWindowScript('src/reader/reader-persistence.js');

function createHarness(overrides = {}) {
  const { document } = createMockDocument(['chapter-title']);
  document.hidden = Boolean(overrides.hidden);
  document.hasFocus = () => overrides.hasFocus !== false;

  const state = ReaderRuntime.createReaderState();
  state.currentBookId = 'book-1';
  state.bookEpoch = 'epoch-1';
  state.isBookLoaded = true;
  state.book = { toc: [] };
  state.renderer = {
    getCurrentLocation() {
      return state._mockLocation || null;
    }
  };

  const uiCalls = {
    progress: [],
    chapterTitles: [],
    bookmarkStates: [],
    statsTexts: []
  };
  const ui = {
    updateProgress(p) { uiCalls.progress.push(p); },
    updateChapterTitle(t) { uiCalls.chapterTitles.push(t); },
    updateBookmarkButtonState(v) { uiCalls.bookmarkStates.push(v); },
    updateReadingStatsText(txt) { uiCalls.statsTexts.push(txt); }
  };

  const persistence = ReaderPersistence.createReaderPersistence({ state, ui });
  return { document, state, ui, uiCalls, persistence };
}

test.describe('ReaderPersistence', () => {
  const originalDocument = global.document;
  const originalWindow = global.window;
  const originalTOC = global.TOC;
  const originalBookmarks = global.Bookmarks;
  const origSavePosition = EpubStorage.savePosition;
  const origAddTime = EpubStorage.addReadingTime;
  const origAddSpeed = EpubStorage.addReadingSpeedSample;
  const origFlushBundle = EpubStorage.flushSessionBundle;
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const origSetInterval = global.setInterval;
  const origClearInterval = global.clearInterval;

  test.afterEach(() => {
    global.document = originalDocument;
    global.window = originalWindow;
    global.TOC = originalTOC;
    global.Bookmarks = originalBookmarks;
    EpubStorage.savePosition = origSavePosition;
    EpubStorage.addReadingTime = origAddTime;
    EpubStorage.addReadingSpeedSample = origAddSpeed;
    EpubStorage.flushSessionBundle = origFlushBundle;
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
  });

  test.it('schedulePositionSave 500ms 尾沿防抖合并连续调用并携带 observedAt 与 expectedEpoch', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;

    const scheduled = [];
    const cleared = [];
    let seq = 100;
    global.setTimeout = (fn, ms) => {
      const id = ++seq;
      scheduled.push({ id, fn, ms });
      return id;
    };
    global.clearTimeout = (id) => {
      cleared.push(id);
    };

    const writes = [];
    EpubStorage.savePosition = async (bookId, anchor, percent, locator, observedAt, expectedEpoch) => {
      writes.push({ bookId, anchor, percent, locator, observedAt, expectedEpoch });
    };

    persistence.schedulePositionSave('book-1', 'p:0:10', 10.0, 1000, 'epoch-1');
    persistence.schedulePositionSave('book-1', 'p:0:20', 20.0, 2000, 'epoch-1');

    assert.equal(cleared.length, 2);
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].ms, 500);
    assert.equal(writes.length, 0);

    scheduled[1].fn();
    await state.lastPositionSave;

    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], {
      bookId: 'book-1',
      anchor: 'p:0:20',
      percent: 20.0,
      locator: undefined,
      observedAt: 2000,
      expectedEpoch: 'epoch-1'
    });
  });

  test.it('schedulePositionSave 切书/换代后忽略旧防抖，flushPositionSave 取消防抖并立即落盘', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;

    let timerFn = null;
    global.setTimeout = (fn) => { timerFn = fn; return 77; };
    global.clearTimeout = () => {};

    const writes = [];
    EpubStorage.savePosition = async (bookId, anchor, percent, _loc, observedAt, epoch) => {
      writes.push({ bookId, anchor, percent, observedAt, epoch });
    };

    state.currentStableAnchor = 'p:1:50';
    state.lastPercent = 30.5;
    state.currentStableObservedAt = 5555;
    persistence.schedulePositionSave('book-1', 'p:1:50', 30.5, 5555, 'epoch-1');

    state.currentBookId = 'book-2';
    state.bookEpoch = 'epoch-2';
    timerFn();
    await Promise.resolve();
    assert.equal(writes.length, 0, '切书后旧防抖回调不得写入');

    state.currentStableAnchor = 'p:2:99';
    state.lastPercent = 66.0;
    persistence.schedulePositionSave('book-2', 'p:2:99', 66.0, 6666, 'epoch-2');
    await persistence.flushPositionSave();

    assert.equal(writes.length, 1);
    assert.equal(writes[0].bookId, 'book-2');
    assert.equal(writes[0].anchor, 'p:2:99');
    assert.equal(writes[0].epoch, 'epoch-2');
  });

  test.it('schedulePositionSave 保存失败只记录告警，不留下 rejected promise', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    EpubStorage.savePosition = async () => { throw new Error('disk failure'); };

    state.currentStableAnchor = 'p:0:1';
    state.lastPercent = 1.0;
    await persistence.flushPositionSave();
    assert.ok(state.lastPositionSave);
  });

  test.it('onRelocated 更新进度、章节标题、TOC 激活、书签状态，并跳过同章重复 TOC 查找', async () => {
    const { document, state, uiCalls, persistence } = createHarness();
    global.document = document;

    const tocActivations = [];
    global.TOC = { setActive(href) { tocActivations.push(href); } };
    global.Bookmarks = {
      async isBookmarked(anchor) { return anchor === 'p:1:200'; }
    };
    state.book = {
      toc: [
        { label: '第一章', href: 'ch1.xhtml', zipPath: 'ch1.xhtml' },
        { label: '第二章', href: 'ch2.xhtml', zipPath: 'ch2.xhtml' }
      ]
    };

    EpubStorage.savePosition = async () => {};

    state._mockLocation = { anchor: 'p:1:200', spineIndex: 1, offset: 200, href: 'ch2.xhtml', percentage: 45.2 };
    persistence.onRelocated(state._mockLocation);
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(uiCalls.progress, [45.2]);
    assert.deepEqual(uiCalls.chapterTitles, ['第二章']);
    assert.deepEqual(tocActivations, ['ch2.xhtml']);
    assert.deepEqual(uiCalls.bookmarkStates, [true]);

    // 同章下一页翻页应跳过冗余 TOC 查找
    state._mockLocation = { anchor: 'p:1:400', spineIndex: 1, offset: 400, href: 'ch2.xhtml', percentage: 48.0 };
    persistence.onRelocated(state._mockLocation);
    assert.equal(tocActivations.length, 1);

    // 切回第一章恢复更新
    state._mockLocation = { anchor: 'p:0:10', spineIndex: 0, offset: 10, href: 'ch1.xhtml', percentage: 5.0 };
    persistence.onRelocated(state._mockLocation);
    assert.deepEqual(tocActivations, ['ch2.xhtml', 'ch1.xhtml']);
    assert.deepEqual(uiCalls.chapterTitles, ['第二章', '第一章']);
  });

  test.it('onRelocated 在 isResizing 为 true 或 isScrubbing 为 true 时遵循保护边界', () => {
    const { document, state, uiCalls, persistence } = createHarness();
    global.document = document;
    global.TOC = { setActive() {} };
    global.Bookmarks = { async isBookmarked() { return false; } };

    state.isResizing = true;
    persistence.onRelocated({ anchor: 'p:0:50', spineIndex: 0, offset: 50, href: 'ch1.xhtml', percentage: 10 });
    assert.equal(uiCalls.progress.length, 0);
    assert.equal(state.currentStableAnchor, null);

    state.isResizing = false;
    state.isScrubbing = true;
    persistence.onRelocated({ anchor: 'p:0:80', spineIndex: 0, offset: 80, href: 'ch1.xhtml', percentage: 22 });
    assert.equal(uiCalls.progress.length, 0, '拖动进度条期间不应回调 updateProgress');
    assert.equal(state.currentStableAnchor, 'p:0:80');
  });

  test.it('onRelocated 惰性建立 sessionStart 并在跳跃 > 5% 时触发 flushSpeedSession', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    global.TOC = { setActive() {} };
    global.Bookmarks = { async isBookmarked() { return false; } };

    const speedWrites = [];
    EpubStorage.addReadingSpeedSample = async (_id, s, p, epoch) => {
      speedWrites.push({ s, p, epoch });
      return { sampledSeconds: s, sampledProgress: p };
    };

    persistence.onRelocated({ anchor: 'p:0:100', spineIndex: 0, offset: 100, href: 'ch1.xhtml', percentage: 10 });
    assert.ok(state.sessionStart);
    assert.equal(state.sessionStart.progress, 0.1);

    // 模拟已正常阅读 2% 达 40s 后突然跳跃 13%
    state.sessionStart.timestamp = Date.now() - 40_000;
    persistence.onRelocated({ anchor: 'p:0:120', spineIndex: 0, offset: 120, href: 'ch1.xhtml', percentage: 12 });
    persistence.onRelocated({ anchor: 'p:2:100', spineIndex: 2, offset: 100, href: 'ch2.xhtml', percentage: 25 });
    await new Promise((r) => setImmediate(r));

    assert.equal(speedWrites.length, 1);
    assert.equal(speedWrites[0].epoch, 'epoch-1');
    assert.equal(state.sessionStart.progress, 0.25);
  });

  test.it('onRelocated 忽略切书后延迟返回的书签查询结果', async () => {
    const { document, state, uiCalls, persistence } = createHarness();
    global.document = document;
    global.TOC = { setActive() {} };
    let resolveStale;
    global.Bookmarks = {
      isBookmarked() {
        return new Promise((r) => { resolveStale = r; });
      }
    };

    state._mockLocation = { anchor: 'p:0:10', spineIndex: 0, offset: 10, href: 'ch1.xhtml', percentage: 5 };
    persistence.onRelocated(state._mockLocation);
    state.currentBookId = 'book-2';
    resolveStale(true);
    await new Promise((r) => setImmediate(r));

    assert.equal(uiCalls.bookmarkStates.length, 0);
  });

  test.it('updateReadingStats 无需 locations 即可直接依据当前百分比展示速度与 ETA', () => {
    const { document, state, uiCalls, persistence } = createHarness();
    global.document = document;

    state.activeReadingSeconds = 600;
    state.cachedSpeed = {
      sampledSeconds: 300,
      sampledProgress: 0.2,
      contentUnitCount: 50000,
      contentUnitVersion: 1
    };
    state.contentUnitStatus = 'ready';
    state._mockLocation = { anchor: 'p:1:500', spineIndex: 1, offset: 500, href: 'ch2.xhtml', percentage: 50 };

    persistence.updateReadingStats();

    assert.equal(uiCalls.statsTexts.length, 1);
    assert.match(uiCalls.statsTexts[0], /阅读时长: /);
    assert.match(uiCalls.statsTexts[0], /阅读速度: .*字\/分钟/);
    assert.match(uiCalls.statsTexts[0], /预计剩余: /);
  });

  test.it('visibilitychange 与 beforeunload 原子刷盘并支持失败回滚', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    const winHandlers = {};
    global.window = {
      addEventListener(ev, fn) { winHandlers[ev] = fn; },
      removeEventListener(ev) { delete winHandlers[ev]; }
    };

    persistence.mount();
    state.currentStableAnchor = 'p:2:42';
    state.lastPercent = 33.3;
    state.pendingReadingSeconds = 12;
    state.lastProgress = 0.333;
    state.sessionStart = { progress: 0.2, timestamp: Date.now() - 40_000 };

    const bundles = [];
    EpubStorage.flushSessionBundle = async (bookId, bundle, epoch) => {
      bundles.push({ bookId, bundle, epoch });
      return { time: 12, speed: state.cachedSpeed };
    };

    document.hidden = true;
    document.dispatchEvent('visibilitychange');
    await state.lastPositionSave;

    assert.equal(bundles.length, 1);
    assert.equal(bundles[0].bundle.pos.anchor, 'p:2:42');
    assert.equal(bundles[0].bundle.readingSeconds, 12);
    assert.equal(bundles[0].epoch, 'epoch-1');
    assert.equal(state.sessionStart, null);

    // 重新可见时重建 sessionStart
    document.hidden = false;
    document.dispatchEvent('visibilitychange');
    assert.equal(state.sessionStart.progress, 0.333);

    // 模拟 flush 失败时保留 pendingReadingSeconds 与 prevSession
    EpubStorage.flushSessionBundle = async () => { throw new Error('tx error'); };
    state.pendingReadingSeconds = 8;
    state.sessionStart.timestamp = Date.now() - 45_000;
    state.lastProgress = 0.40;
    await persistence.flushSessionBundle();
    assert.equal(state.pendingReadingSeconds, 8);
    assert.ok(state.sessionStart);

    // beforeunload 兜底触发
    EpubStorage.flushSessionBundle = async (bookId, bundle, epoch) => {
      bundles.push({ bookId, bundle, epoch });
      return {};
    };
    winHandlers.beforeunload();
    await state.lastPositionSave;
    assert.equal(bundles.length, 2);

    persistence.unmount();
  });

  test.it('reader-persistence.js 不包含直接 DOM 操作或 epub.js locations 残留', () => {
    const src = fs.readFileSync('src/reader/reader-persistence.js', 'utf8');
    assert.ok(!src.includes('document.getElementById'));
    assert.ok(!src.includes('.textContent'));
    assert.ok(!src.includes('.classList'));
    assert.ok(!src.includes('PositionLocator'));
    assert.ok(!src.includes('ANCHOR_PROBE_SEQUENCE'));
    assert.ok(!src.includes('setLocationIndexStatus'));
  });
});
