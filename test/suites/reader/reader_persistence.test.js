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

  const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui,
      featureHooks: {
        onChapterChange: (href) => global.TOC?.setActive?.(href),
        isBookmarked: (a, c, pr) => global.Bookmarks?.isBookmarked ? global.Bookmarks.isBookmarked(a, c, pr) : false
      }
    });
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
    EpubStorage.savePosition = async (bookId, anchor, percent, observedAt, expectedEpoch) => {
      writes.push({ bookId, anchor, percent, observedAt, expectedEpoch });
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
    EpubStorage.savePosition = async (bookId, anchor, percent, observedAt, epoch) => {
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

    // 模拟已正常聚焦阅读 2% 达 40s（仅 activeSeconds 代表真实阅读时长）后突然跳跃 13%
    state.sessionStart.timestamp = Date.now() - 40_000;
    state.sessionStart.activeSeconds = 40;
    persistence.onRelocated({ anchor: 'p:0:120', spineIndex: 0, offset: 120, href: 'ch1.xhtml', percentage: 12 });
    persistence.onRelocated({ anchor: 'p:2:100', spineIndex: 2, offset: 100, href: 'ch2.xhtml', percentage: 25 });
    await new Promise((r) => setImmediate(r));

    assert.equal(speedWrites.length, 1);
    assert.equal(speedWrites[0].epoch, 'epoch-1');
    assert.equal(state.sessionStart.progress, 0.25);
  });

  test.it('挂机 300s 但 activeSeconds 仍为 0 时不产出速度样本', async () => {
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
    state.sessionStart.timestamp = Date.now() - 300_000;
    state.sessionStart.activeSeconds = 0;
    persistence.onRelocated({ anchor: 'p:1:120', spineIndex: 1, offset: 120, href: 'ch2.xhtml', percentage: 30 });
    await new Promise((r) => setImmediate(r));

    assert.equal(speedWrites.length, 0, '未聚焦挂钟时间不得污染阅读速度样本');
    assert.equal(state.sessionStart.progress, 0.3);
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

  test.it('字数统计失败后阅读速度显示 -- 而非永久估算中', () => {
    const { document, state, uiCalls, persistence } = createHarness();
    global.document = document;

    state.activeReadingSeconds = 600;
    state.cachedSpeed = {
      sampledSeconds: 300,
      sampledProgress: 0.2,
      contentUnitCount: 50000,
      contentUnitVersion: 1
    };
    state.contentUnitStatus = 'failed';
    state._mockLocation = { anchor: 'p:1:500', spineIndex: 1, offset: 500, href: 'ch2.xhtml', percentage: 50 };

    persistence.updateReadingStats();

    assert.equal(uiCalls.statsTexts.length, 1);
    assert.match(uiCalls.statsTexts[0], /阅读速度: --/);
    assert.doesNotMatch(uiCalls.statsTexts[0], /估算中/);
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

  test.it('阅读计时仅在页面可见且聚焦时累加活跃秒数，unmount 与 pagehide 均执行原子刷盘', async () => {
    let focused = true;
    const { document, state, persistence } = createHarness({ hidden: false });
    document.hasFocus = () => focused;
    global.document = document;
    const winHandlers = {};
    global.window = {
      addEventListener(ev, fn) { winHandlers[ev] = fn; },
      removeEventListener(ev) { delete winHandlers[ev]; }
    };

    const intervalFns = [];
    global.setInterval = (fn) => { intervalFns.push(fn); return intervalFns.length; };
    global.clearInterval = () => {};

    const bundles = [];
    EpubStorage.flushSessionBundle = async (bookId, bundle, epoch) => {
      bundles.push({ bookId, bundle, epoch });
      return {};
    };

    persistence.mount();
    persistence.startReadingTimer();
    assert.equal(intervalFns.length, 1);

    // 1. 可见且聚焦 -> 累加 2 秒
    intervalFns[0]();
    intervalFns[0]();
    assert.equal(state.pendingReadingSeconds, 2);

    // 2. 窗口失焦挂机 -> 不累加
    focused = false;
    intervalFns[0]();
    intervalFns[0]();
    assert.equal(state.pendingReadingSeconds, 2);

    // 3. pagehide 与 unmount 刷盘
    state.currentStableAnchor = 'p:0:5';
    state.bookEpoch = '';
    winHandlers.pagehide();
    await state.lastPositionSave;
    assert.equal(bundles.length, 1);
    assert.equal(bundles[0].epoch, undefined, '空 epoch 应规范化为 undefined');

    state.pendingReadingSeconds = 3;
    persistence.unmount();
    await state.lastPositionSave;
    assert.equal(bundles.length, 2);
  });

  test.it('totalUnits === 0 的纯图无字书在 updateReadingStats 显示速度 -- 而非永久估算中', () => {
    const { state, uiCalls, persistence } = createHarness();
    state.cachedTime = 60;
    state.cachedSpeed = {
      sampledSeconds: 60,
      sampledProgress: 0.2,
      contentUnitCount: 0,
      contentUnitVersion: 1
    };
    state.lastProgress = 0.2;
    persistence.updateReadingStats();
    assert.equal(uiCalls.statsTexts.length, 1);
    assert.match(uiCalls.statsTexts[0], /阅读速度:\s*--/);
  });

  test.it('flushPositionSave 在锚点为空时安全跳过不写库', async () => {
    const { state, persistence } = createHarness();
    state.currentStableAnchor = '';
    let writes = 0;
    EpubStorage.savePosition = async () => { writes++; };
    await persistence.flushPositionSave();
    assert.equal(writes, 0);
  });

  test.it('clearAnchorCache 与 ReaderRuntime.resetReadingSession 重置会话状态防止串书', () => {
    const { state, persistence } = createHarness();
    state.pendingReadingSeconds = 99;
    state.sessionStart = { progress: 0.5, timestamp: Date.now() };
    state.currentStableAnchor = 'p:3:9';
    persistence.clearAnchorCache();
    ReaderRuntime.resetReadingSession(state);
    assert.equal(state.pendingReadingSeconds, 0);
    assert.equal(state.sessionStart, null);
    assert.equal(state.currentStableAnchor, null);
  });

  test.it('updateReadingStats 在有正字速与总进度时格式输出预计剩余时间', () => {
    const { state, uiCalls, persistence } = createHarness();
    state.cachedTime = 300;
    state.lastProgress = 0.5;
    state.cachedSpeed = {
      sampledSeconds: 300,
      sampledProgress: 0.5,
      contentUnitCount: 3000,
      contentUnitVersion: 1
    };
    persistence.updateReadingStats();
    assert.equal(uiCalls.statsTexts.length, 1);
    assert.match(uiCalls.statsTexts[0], /预计剩余:/);
  });

  test.it('visibilitychange(hidden) 后紧邻 pagehide/beforeunload 触发时短窗去重仅刷盘一次', async () => {
    const { document } = require('../../helpers/browser_env.js').createMockDocument([]);
    const winListeners = new Map();
    const mockWin = {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!winListeners.has(type)) return;
        winListeners.set(type, winListeners.get(type).filter((f) => f !== fn));
      },
      dispatchEvent(type) {
        (winListeners.get(type) || []).forEach((fn) => fn());
      }
    };
    const origDoc = global.document;
    const origWin = global.window;
    global.document = document;
    global.window = mockWin;
    try {
      const { state, persistence } = createHarness();
      state.currentStableAnchor = 'p:2:15';
      state.lastPercent = 30;
      state.pendingReadingSeconds = 12;
      let bundleFlushes = 0;
      EpubStorage.flushSessionBundle = async () => {
        bundleFlushes++;
        return { time: 12 };
      };
      persistence.mount();
      document.hidden = true;
      document.dispatchEvent('visibilitychange');
      mockWin.dispatchEvent('pagehide');
      mockWin.dispatchEvent('beforeunload');
      await new Promise((r) => setImmediate(r));
      assert.equal(bundleFlushes, 1, '隐藏与退页紧邻触发不应重复 flushSessionBundle');
      persistence.unmount();
    } finally {
      global.document = origDoc;
      global.window = origWin;
    }
  });

  test.it('isRestoringPosition 期间不替换 currentStableAnchor 且仅更新内存百分比，避免关闭时落盘过渡锚点', async () => {
    const { state, uiCalls, persistence } = createHarness();
    state.currentBookId = 'book-restore-flush';
    state.currentStableAnchor = 'p:4:800';
    state.book = { toc: [{ label: '第三章', href: 'chapter3.xhtml' }] };
    state.isBookLoaded = true;
    state.isRestoringPosition = true;
    global.TOC = { setActiveCalls: [], setActive(h) { this.setActiveCalls.push(h); } };
    global.Bookmarks = { async isBookmarked() { return true; } };

    const savedArgs = [];
    EpubStorage.savePosition = async (bookId, anchor, percent) => {
      savedArgs.push({ bookId, anchor, percent });
    };

    persistence.onRelocated({
      anchor: 'p:3:10',
      spineIndex: 3,
      offset: 10,
      href: 'chapter3.xhtml',
      percentage: 42.0
    });

    assert.equal(state.currentStableAnchor, 'p:4:800', '位置恢复期不得覆写已有稳定锚点');
    assert.equal(state.lastPercent, 42.0);
    assert.equal(state.lastProgress, 0.42);
    assert.equal(uiCalls.progress.at(-1), 42.0);
    await new Promise((r) => setImmediate(r));
    assert.equal(savedArgs.length, 0);
    assert.equal(uiCalls.chapterTitles.at(-1), '第三章');
    assert.equal(uiCalls.bookmarkStates.at(-1), true);

    state.isRestoringPosition = false;
    await persistence.flushPositionSave();
    assert.deepEqual(savedArgs, [{
      bookId: 'book-restore-flush',
      anchor: 'p:4:800',
      percent: 42
    }]);
  });

  test.it('30s 定期刷盘：进度不足 0.1% 保留 sessionStart 继续累计，达标后产出速度样本且失败回滚不丢秒数', async () => {
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    let tickFn = null;
    global.setInterval = (fn) => { tickFn = fn; return 1; };
    global.clearInterval = () => {};

    const flushedBundles = [];
    let shouldRejectNext = false;
    const { document, state, persistence } = createHarness();
    global.document = document;
    state.lastProgress = 0.1;
    state.sessionStart = { progress: 0.1, timestamp: Date.now(), activeSeconds: 0 };
    EpubStorage.flushSessionBundle = async (bookId, bundle) => {
      flushedBundles.push({ bookId, bundle });
      if (shouldRejectNext) {
        shouldRejectNext = false;
        throw new Error('tx boom');
      }
      return { time: state.activeReadingSeconds, speed: state.cachedSpeed };
    };

    try {
      persistence.startReadingTimer();
      assert.equal(typeof tickFn, 'function');

      // 前 30s 慢读仅推进 0.0006（< 0.001）：刷盘时长但不得重置 sessionStart
      state.lastProgress = 0.1006;
      for (let i = 0; i < 30; i++) tickFn();
      await Promise.resolve();
      assert.equal(flushedBundles.length, 1);
      assert.equal(flushedBundles[0].bundle.readingSeconds, 30);
      assert.equal(flushedBundles[0].bundle.speedSample, null);
      assert.equal(state.sessionStart.progress, 0.1, '未达标时应保留原起点');
      assert.equal(state.sessionStart.activeSeconds, 30, '未达标时应保留已累计活跃秒');

      // 再读 30s 累计推进 0.002（> 0.001）且累计 60s（>= 30s）：正常产出速度样本并续期起点
      state.lastProgress = 0.102;
      for (let i = 0; i < 30; i++) tickFn();
      await Promise.resolve();
      assert.equal(flushedBundles.length, 2);
      assert.ok(flushedBundles[1].bundle.speedSample, '累计达标后应产出速度样本');
      assert.equal(flushedBundles[1].bundle.speedSample.sampledSeconds, 60);
      assert.ok(Math.abs(flushedBundles[1].bundle.speedSample.sampledProgress - 0.002) < 1e-9);
      assert.equal(state.sessionStart.progress, 0.102);
      assert.equal(state.sessionStart.activeSeconds, 0);

      // 下一轮恰好 30s 且推进 0.003（>= 30s && > 0.001），模拟写失败应恢复原会话并合并新增活跃秒
      shouldRejectNext = true;
      state.lastProgress = 0.105;
      for (let i = 0; i < 30; i++) tickFn();
      tickFn(); // 写盘异步拒绝前又多读了 1s
      await new Promise((r) => setImmediate(r));
      assert.equal(flushedBundles.length, 3);
      assert.ok(flushedBundles[2].bundle.speedSample, '恰好 30s 且进度达标应产出样本');
      assert.equal(state.sessionStart.progress, 0.102, '失败后应恢复原起点');
      assert.equal(state.sessionStart.activeSeconds, 31, '失败后应合并原 30s 与期间新增 1s');
    } finally {
      persistence.unmount();
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('navigator.locks 单 Leader 锁防双标签重复计时，区分 iframe 失焦与真切出，且重入不丢失锁', async () => {
    const { document } = require('../../helpers/browser_env.js').createMockDocument([]);
    document.hidden = false;
    let docFocused = true;
    document.hasFocus = () => docFocused;
    const winListeners = new Map();
    const mockWin = {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!winListeners.has(type)) return;
        winListeners.set(type, winListeners.get(type).filter((f) => f !== fn));
      },
      dispatchEvent(type) { (winListeners.get(type) || []).forEach((fn) => fn()); }
    };
    const origDoc = global.document;
    const origWin = global.window;
    const origNav = global.navigator;
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    let tickFn = null;
    let cleared = 0;
    global.document = document;
    global.window = mockWin;
    global.setInterval = (fn) => { tickFn = fn; return 42; };
    global.clearInterval = () => { tickFn = null; cleared++; };
    let lockGranted = false;
    let releaseLock = null;
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: {
        locks: {
          request(_name, opts, cb) {
            if (opts && opts.ifAvailable && lockGranted) return Promise.resolve(cb(null));
            lockGranted = true;
            return new Promise((resolve) => {
              releaseLock = resolve;
              Promise.resolve(cb({ name: _name })).then(() => {
                lockGranted = false;
                resolve();
              });
            });
          }
        }
      }
    });
    try {
      const { state, persistence } = createHarness();
      persistence.mount();
      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));
      assert.ok(tickFn, 'Leader 标签应启动计时器');
      tickFn();
      assert.equal(state.activeReadingSeconds, 1);

      // 1. 同一 bookId 重复调用 startReadingTimer 应幂等复用锁，不因微任务释放竞态丢失计时器
      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));
      assert.ok(tickFn, '重复 startReadingTimer 不得丢失 Web Lock');

      // 2. 点击子 iframe 时父窗口触发 blur 但 document.hasFocus() 仍为 true -> 不得停表
      mockWin.dispatchEvent('blur');
      await new Promise((r) => setTimeout(r, 1));
      assert.ok(tickFn, '焦点切入子 iframe 时不得停止阅读计时');

      // 3. 真切出浏览器（document.hasFocus() === false）-> 立即暂停并释放锁；切回后恢复计时
      docFocused = false;
      mockWin.dispatchEvent('blur');
      await new Promise((r) => setImmediate(r));
      assert.equal(tickFn, null, '真失焦后应停止计时器避免后台空转');
      assert.ok(cleared >= 1);

      docFocused = true;
      mockWin.dispatchEvent('focus');
      await new Promise((r) => setImmediate(r));
      assert.ok(tickFn, 'focus 后应重新恢复计时');

      // 另一标签在锁被占用时不应启动计时
      const h2 = createHarness();
      let tick2 = null;
      global.setInterval = (fn) => { tick2 = fn; return 99; };
      h2.persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));
      assert.equal(tick2, null, '非 Leader 标签不得启动重复计时');

      persistence.unmount();
      if (releaseLock) releaseLock();
    } finally {
      global.document = origDoc;
      global.window = origWin;
      Object.defineProperty(global, 'navigator', { configurable: true, value: origNav });
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('anchorDeferred 翻页不跳过进度更新，未满 500ms 立即刷盘时通过 anchorDirty 同步补采精确锚点', async () => {
    const { state, uiCalls, persistence } = createHarness();
    state.currentStableAnchor = 'p:1:0';
    state.renderer.getCurrentLocation = () => ({ anchor: 'p:1:420', href: 'ch1.xhtml', percentage: 22.5, page: 3, total: 10 });
    const saved = [];
    EpubStorage.savePosition = async (_id, anchor, percent) => { saved.push({ anchor, percent }); };

    persistence.onRelocated({
      anchor: null,
      anchorDeferred: true,
      spineIndex: 1,
      offset: 400,
      href: 'ch1.xhtml',
      percentage: 22.5,
      page: 3,
      total: 10
    });
    assert.equal(uiCalls.progress.at(-1), 22.5, '延迟锚点翻页仍须立即更新进度条');
    assert.equal(saved.length, 0, '防抖期尚未到期不应写盘');

    await persistence.flushPositionSave();
    assert.deepEqual(saved, [{ anchor: 'p:1:420', percent: 22.5 }], 'anchorDirty 须强制同步补采精确锚点落盘');
  });

  test.it('flushSessionBundle / flushSpeedSession 落盘后立即刷新底部统计文案，前 60 秒每 10 秒刷新', async () => {
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    let tickFn = null;
    global.setInterval = (fn) => { tickFn = fn; return 77; };
    global.clearInterval = () => { tickFn = null; };
    const { document, state, uiCalls, persistence } = createHarness();
    global.document = document;
    try {
      state.activeReadingSeconds = 0;
      state.lastProgress = 0.0;
      state.cachedSpeed = { sampledSeconds: 115, sampledProgress: 0.02, contentUnitCount: 6000, contentUnitVersion: 1 };
      state.contentUnitStatus = 'ready';
      state.sessionStart = { progress: 0.0, timestamp: Date.now(), activeSeconds: 0 };
      EpubStorage.flushSessionBundle = async (_id, bundle) => ({
        time: bundle.readingSeconds,
        speed: {
          sampledSeconds: 115 + (bundle.speedSample ? bundle.speedSample.sampledSeconds : 0),
          sampledProgress: 0.02 + (bundle.speedSample ? bundle.speedSample.sampledProgress : 0),
          contentUnitCount: 6000,
          contentUnitVersion: 1
        }
      });

      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));
      assert.equal(typeof tickFn, 'function', '计时器回调应已注册');
      for (let i = 0; i < 10; i++) tickFn();
      assert.ok(uiCalls.statsTexts.some((t) => /10秒/.test(t)), '前 60 秒应每 10 秒刷新一次时长展示');

      state.lastProgress = 0.005;
      for (let i = 0; i < 20; i++) tickFn();
      await new Promise((r) => setImmediate(r));
      assert.ok(uiCalls.statsTexts.at(-1).includes('字/分钟'), '30s 刷盘拿到新速度样本后应立即刷新统计展示');

      // 跳跃触发 flushSpeedSession 后也立即刷新统计
      EpubStorage.addReadingSpeedSample = async () => ({
        sampledSeconds: 180,
        sampledProgress: 0.3,
        contentUnitCount: 6000,
        contentUnitVersion: 1
      });
      state.sessionStart = { progress: 0.05, timestamp: Date.now(), activeSeconds: 30 };
      state.lastProgress = 0.10;
      const beforeCount = uiCalls.statsTexts.length;
      await persistence.flushSpeedSession(0.10);
      assert.ok(uiCalls.statsTexts.length > beforeCount, 'flushSpeedSession 完成后应刷新统计');
      assert.match(uiCalls.statsTexts.at(-1), /600字\/分钟/);
    } finally {
      persistence.unmount();
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('已挂载且可见状态下翻页或交互自动拉起已停止的计时器', async () => {
    const { document } = require('../../helpers/browser_env.js').createMockDocument([]);
    document.hidden = false;
    document.hasFocus = () => true;
    const origDoc = global.document;
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    let intervalCount = 0;
    global.document = document;
    global.setInterval = () => ++intervalCount;
    global.clearInterval = () => {};
    const { state, persistence } = createHarness();
    try {
      persistence.mount();
      assert.equal(state.readingTimer, null);
      persistence.onRelocated({ anchor: 'p:0:10', spineIndex: 0, offset: 10, href: 'ch1.xhtml', percentage: 10 });
      await new Promise((r) => setImmediate(r));
      assert.ok(state.readingTimer, 'onRelocated 应自动拉起已停止的计时器');
    } finally {
      persistence.unmount();
      global.document = origDoc;
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('非 Leader 标签页收到同书 shelf 同步广播时刷新阅读时长、速度与底部统计文案', async () => {
    const { document } = require('../../helpers/browser_env.js').createMockDocument([]);
    document.hidden = false;
    const origDoc = global.document;
    const origSub = EpubStorage.subscribeSync;
    const origGetMeta = EpubStorage.getBookMeta;
    global.document = document;
    let syncCb = null;
    try {
      const { state, uiCalls, persistence } = createHarness();
      state.activeReadingSeconds = 10;
      state.lastProgress = 0.2;
      state.contentUnitStatus = 'ready';
      state.cachedSpeed = { sampledSeconds: 0, sampledProgress: 0, contentUnitCount: 6000, contentUnitVersion: 1 };
      EpubStorage.subscribeSync = (cb) => { syncCb = cb; return () => { syncCb = null; }; };
      EpubStorage.getBookMeta = async () => ({
        time: 185,
        speed: { sampledSeconds: 180, sampledProgress: 0.3, contentUnitCount: 6000, contentUnitVersion: 1 }
      });

      persistence.mount();
      assert.equal(state.readingTimer, null, '非 Leader 标签无活跃计时器');
      assert.equal(typeof syncCb, 'function');

      syncCb({ type: 'shelf', bookId: state.currentBookId });
      await new Promise((r) => setImmediate(r));

      assert.equal(state.activeReadingSeconds, 185);
      assert.ok(uiCalls.statsTexts.length >= 1, '应刷新底部统计文案');
      assert.match(uiCalls.statsTexts.at(-1), /阅读时长: 3分钟/);
      assert.match(uiCalls.statsTexts.at(-1), /600字\/分钟/);
      persistence.unmount();
    } finally {
      global.document = origDoc;
      EpubStorage.subscribeSync = origSub;
      EpubStorage.getBookMeta = origGetMeta;
    }
  });

  test.it('P1-3: 空闲 3 分钟暂停累加、回翻重读重置会话起点、失焦可见窗不被 timer-released 唤醒', async () => {
    const origNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    const origDoc = global.document;
    const origSub = EpubStorage.subscribeSync;
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    let tickFn = null;
    let syncCb = null;
    const { document, state, persistence } = createHarness();
    let focused = true;
    document.hidden = false;
    document.hasFocus = () => focused;
    global.document = document;
    global.setInterval = (fn) => { tickFn = fn; return 88; };
    global.clearInterval = () => { tickFn = null; };
    EpubStorage.subscribeSync = (cb) => { syncCb = cb; return () => { syncCb = null; }; };

    try {
      persistence.mount();
      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));
      assert.equal(typeof tickFn, 'function');

      tickFn();
      assert.equal(state.activeReadingSeconds, 1);

      fakeNow += 181_000;
      tickFn();
      tickFn();
      assert.equal(state.activeReadingSeconds, 1, '空闲超过 3 分钟应暂停累加阅读时长');

      state.sessionStart = { progress: 0.25, timestamp: fakeNow, activeSeconds: 29 };
      state.lastProgress = 0.23;
      state.pendingReadingSeconds = 29;
      fakeNow += 1000;
      persistence.onRelocated({ anchor: 'p:1:10', spineIndex: 1, offset: 10, href: 'ch1.xhtml', percentage: 23 });
      EpubStorage.flushSessionBundle = async () => ({ time: state.activeReadingSeconds });
      tickFn();
      await new Promise((r) => setImmediate(r));
      assert.ok(Math.abs(state.sessionStart.progress - 0.23) < 1e-6, '回翻重读定期刷盘应重置起点至当前进度');
      assert.equal(state.sessionStart.activeSeconds, 0);

      persistence.stopReadingTimer(false);
      assert.equal(tickFn, null);
      focused = false;
      syncCb({ type: 'timer-released', bookId: 'book-1' });
      await new Promise((r) => setImmediate(r));
      assert.equal(tickFn, null, '失焦可见窗口不得被 timer-released 唤醒');
    } finally {
      persistence.unmount();
      Date.now = origNow;
      global.document = origDoc;
      EpubStorage.subscribeSync = origSub;
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });
});
