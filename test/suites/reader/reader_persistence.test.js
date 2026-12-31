'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { loadWindowScript, createMockDocument, withMutedConsole } = require('../../helpers/browser_env');

loadWindowScript('src/reader/reader-runtime.js');
loadWindowScript('src/reader/reader-persistence.js');

function createHarness(overrides = {}) {
  const { document } = createMockDocument(['chapter-title']);
  document.hidden = Boolean(overrides.hidden);
  document.hasFocus = () => overrides.hasFocus !== false;

  const state = ReaderRuntime.createReaderState();
  state.currentBookId = 'book-1';
  state.bookEpoch = 'epoch-1';
  state.phase = 'ready';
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

  test.it('schedulePositionSave 切书/换代后忽略旧防抖，flushSessionBundle 取消防抖并立即落盘', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;

    let timerFn = null;
    global.setTimeout = (fn) => { timerFn = fn; return 77; };
    global.clearTimeout = () => {};

    const writes = [];
    EpubStorage.savePosition = async (bookId, anchor, percent, observedAt, epoch) => {
      writes.push({ bookId, anchor, percent, observedAt, epoch });
    };
    const bundleWrites = [];
    EpubStorage.flushSessionBundle = async (bookId, bundle, epoch) => {
      bundleWrites.push({ bookId, bundle, epoch });
      return {};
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
    await persistence.flushSessionBundle('book-2');

    assert.equal(bundleWrites.length, 1);
    assert.equal(bundleWrites[0].bookId, 'book-2');
    assert.equal(bundleWrites[0].bundle.pos.anchor, 'p:2:99');
    assert.equal(bundleWrites[0].epoch, 'epoch-2');
  });

  test.it('schedulePositionSave 保存失败只记录告警，不留下 rejected promise', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    EpubStorage.flushSessionBundle = async () => { throw new Error('disk failure'); };

    state.currentStableAnchor = 'p:0:1';
    state.lastPercent = 1.0;
    await withMutedConsole(async (logs) => {
      await persistence.flushSessionBundle();
      assert.ok(logs.warn.some((m) => /flush session bundle failed/.test(m)));
    });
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

  test.it('onRelocated 顺序翻页沉淀局部 Δunits/Δt 样本，跳转（含 <=5% 目录跳）立即重置不污染速度', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    global.TOC = { setActive() {} };
    global.Bookmarks = { async isBookmarked() { return false; } };
    state.renderer.countUnitsInRange = (_s, a, b) => Math.max(0, b - a);

    const bundles = [];
    EpubStorage.flushSessionBundle = async (_id, bundle, epoch) => {
      bundles.push({ bundle, epoch });
      return { speed: bundle.speedSample || { samples: [] } };
    };

    persistence.onRelocated({ anchor: 'p:0:100', spineIndex: 0, offset: 100, href: 'ch1.xhtml', percentage: 10, turnType: 'init' });
    assert.ok(state.sessionStart);
    assert.equal(state.sessionStart.progress, 0.1);

    // 正常聚焦阅读 250 字耗时 30s（500 字/分钟）
    state.sessionStart.activeSeconds = 30;
    persistence.onRelocated({ anchor: 'p:0:350', spineIndex: 0, offset: 350, href: 'ch1.xhtml', percentage: 12, turnType: 'sequential' });
    assert.equal(state.cachedSpeed.samples.length, 1);
    assert.equal(state.cachedSpeed.samples[0].units, 250);
    assert.equal(state.cachedSpeed.samples[0].seconds, 30);
    assert.ok(Number.isFinite(state.cachedSpeed.samples[0].ts));

    // 目录跳转（即便进度差仅 3% <= 5% 或跨章大跳）只重置起点，不产生额外样本
    state.sessionStart.activeSeconds = 20;
    persistence.onRelocated({ anchor: 'p:5:500', spineIndex: 5, offset: 500, href: 'ch6.xhtml', percentage: 50, turnType: 'jump' });
    assert.equal(state.cachedSpeed.samples.length, 1, '跳转不得污染速度窗口');
    assert.equal(state.sessionStart.spineIndex, 5);
    assert.equal(state.sessionStart.offset, 500);
    assert.equal(state.sessionStart.activeSeconds, 0);

    await persistence.flushSessionBundle(state.currentBookId, { nextStartProgress: 0.5 });
    assert.equal(bundles.length, 1);
    assert.equal(bundles[0].epoch, 'epoch-1');
    assert.equal(bundles[0].bundle.speedSample.samples.length, 1);
    assert.equal(bundles[0].bundle.speedSample.samples[0].units, 250);
    assert.equal(bundles[0].bundle.speedSample.samples[0].seconds, 30);
    assert.ok(Number.isFinite(bundles[0].bundle.speedSample.samples[0].ts));
  });

  test.it('挂机 300s 但 activeSeconds 仍为 0 时不产出速度样本；有活跃秒数时正常产出', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    global.TOC = { setActive() {} };
    global.Bookmarks = { async isBookmarked() { return false; } };

    const bundles = [];
    EpubStorage.flushSessionBundle = async (_id, bundle) => {
      bundles.push(bundle);
      return {};
    };

    // 负向：绕过跳转与最小字数门槛（sequential + 300 字），但 activeSeconds = 0
    persistence.onRelocated({ anchor: 'p:0:100', spineIndex: 0, offset: 100, href: 'ch1.xhtml', percentage: 10, turnType: 'jump' });
    state.sessionStart.timestamp = Date.now() - 300_000;
    state.sessionStart.activeSeconds = 0;
    persistence.onRelocated({ anchor: 'p:0:400', spineIndex: 0, offset: 400, href: 'ch1.xhtml', percentage: 12, turnType: 'sequential', deltaUnits: 300 });
    await persistence.flushSessionBundle();

    assert.equal(state.cachedSpeed?.samples?.length || 0, 0, '未聚焦挂钟时间不得污染阅读速度样本');
    assert.equal(bundles.some((b) => b.speedSample), false, 'activeSeconds=0 不得落盘 speedSample');

    // 正对照：相同 300 字顺序翻页 + 45s 真实活跃时长必须产出速度样本
    persistence.onRelocated({ anchor: 'p:0:400', spineIndex: 0, offset: 400, href: 'ch1.xhtml', percentage: 12, turnType: 'jump' });
    state.sessionStart.activeSeconds = 45;
    persistence.onRelocated({ anchor: 'p:0:700', spineIndex: 0, offset: 700, href: 'ch1.xhtml', percentage: 14, turnType: 'sequential', deltaUnits: 300 });
    await persistence.flushSessionBundle();

    assert.equal(state.cachedSpeed?.samples?.length, 1, '正对照应沉淀 300 字 / 45s 速度样本');
    assert.equal(state.cachedSpeed.samples[0].units, 300);
    assert.equal(state.cachedSpeed.samples[0].seconds, 45);
    assert.ok(Number.isFinite(state.cachedSpeed.samples[0].ts));
    assert.equal(bundles.at(-1)?.speedSample?.samples?.length, 1);
    assert.equal(bundles.at(-1).speedSample.samples[0].units, 300);
    assert.equal(bundles.at(-1).speedSample.samples[0].seconds, 45);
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
      contentUnitCount: 15000,
      contentUnitVersion: 1,
      samples: [{ units: 300, seconds: 30 }]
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

  test.it('visibilitychange 与 pagehide 原子刷盘并支持失败回滚（移除 beforeunload）', async () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    const winHandlers = {};
    global.window = {
      addEventListener(ev, fn) { winHandlers[ev] = fn; },
      removeEventListener(ev) { delete winHandlers[ev]; }
    };

    persistence.mount();
    assert.equal(winHandlers.beforeunload, undefined, '不应再注册 beforeunload 监听');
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
    await withMutedConsole(async (logs) => {
      await persistence.flushSessionBundle();
      assert.ok(logs.warn.some((m) => /flush session bundle failed/.test(m)));
    });
    assert.equal(state.pendingReadingSeconds, 8);
    assert.ok(state.sessionStart);

    // pagehide 兜底触发
    EpubStorage.flushSessionBundle = async (bookId, bundle, epoch) => {
      bundles.push({ bookId, bundle, epoch });
      return {};
    };
    winHandlers.pagehide();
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

    const origNow = Date.now;
    let fakeNow = 500_000;
    Date.now = () => fakeNow;
    try {
      persistence.mount();
      persistence.startReadingTimer();
      assert.equal(intervalFns.length, 1);

      // 1. 可见且聚焦 -> 推进 2 秒并结算
      fakeNow += 2000;
      intervalFns[0]();
      assert.equal(state.pendingReadingSeconds, 2);

      // 2. 窗口失焦挂机 -> 不累加
      focused = false;
      fakeNow += 5000;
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
    } finally {
      persistence.unmount();
      Date.now = origNow;
    }
  });

  test.it('totalUnits === 0 的纯图无字书在 updateReadingStats 显示速度 -- 而非永久估算中', () => {
    const { state, uiCalls, persistence } = createHarness();
    state.cachedTime = 60;
    state.cachedSpeed = {
      contentUnitCount: 0,
      contentUnitVersion: 1
    };
    state.lastProgress = 0.2;
    persistence.updateReadingStats();
    assert.equal(uiCalls.statsTexts.length, 1);
    assert.match(uiCalls.statsTexts[0], /阅读速度:\s*--/);
  });

  test.it('flushSessionBundle 在锚点与待刷时长/样本均为空时安全跳过不写库', async () => {
    const { state, persistence } = createHarness();
    state.currentStableAnchor = '';
    let writes = 0;
    EpubStorage.flushSessionBundle = async () => { writes++; return {}; };
    await persistence.flushSessionBundle();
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
      contentUnitCount: 3000,
      contentUnitVersion: 1,
      samples: [{ units: 300, seconds: 60 }]
    };
    persistence.updateReadingStats();
    assert.equal(uiCalls.statsTexts.length, 1);
    assert.match(uiCalls.statsTexts[0], /预计剩余: 5分钟/);
  });

  test.it('Cycle 1 回归：visibilitychange(hidden) 仅走 IDB 不写 WAL，1s 内 pagehide 不被节流吞掉且停表必结算失焦前 8.5s 时长', async () => {
    const { document } = require('../../helpers/browser_env.js').createMockDocument([]);
    let focused = true;
    document.hidden = false;
    document.hasFocus = () => focused;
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
    const origNow = Date.now;
    const origSaveSync = EpubStorage.savePendingFlushSync;
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    let fakeNow = 4_000_000;
    Date.now = () => fakeNow;
    global.setInterval = () => 77;
    global.clearInterval = () => {};
    global.document = document;
    global.window = mockWin;
    try {
      const { state, persistence } = createHarness({ hidden: false });
      state.currentStableAnchor = 'p:2:15';
      state.lastPercent = 30;
      const syncCalls = [];
      const bundles = [];
      EpubStorage.savePendingFlushSync = (id, b) => {
        syncCalls.push({ id, b });
        return 'tok-wal';
      };
      EpubStorage.flushSessionBundle = async (_id, b) => {
        bundles.push(b);
        return { time: state.activeReadingSeconds };
      };
      persistence.mount();
      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));

      // 阅读 8.5s 后触发 blur（此时 document.hasFocus() 已为 false）：8s 必须入账
      fakeNow += 8500;
      focused = false;
      mockWin.dispatchEvent('blur');
      assert.equal(state.activeReadingSeconds, 8, 'blur 停表时即使 hasFocus 已为 false 也必须结算 8s 活跃时长');
      assert.equal(state.pendingReadingSeconds, 8);

      // 切回聚焦再读 3s，随后 1s 内连续触发 visibilitychange(hidden) + pagehide
      let resolveHiddenFlush;
      EpubStorage.flushSessionBundle = (_id, b) => {
        bundles.push(b);
        return new Promise((resolve) => {
          resolveHiddenFlush = () => resolve({ time: state.activeReadingSeconds });
        });
      };
      focused = true;
      mockWin.dispatchEvent('focus');
      await new Promise((r) => setImmediate(r));
      fakeNow += 3000;
      document.hidden = true;
      document.dispatchEvent('visibilitychange');
      assert.equal(syncCalls.length, 0, 'visibilitychange(hidden) 不应写 localStorage WAL');
      assert.equal(bundles.length, 1);
      assert.equal(bundles[0].readingSeconds, 11);
      assert.ok(bundles[0].flushToken, 'visibilitychange 异步刷盘应携带幂等 flushToken');

      // 情形 A：IDB 尚未提交时紧跟 pagehide，必须沿用同一幂等 flushToken 抢救在途 11s 进 WAL，防止进程被杀丢时长
      fakeNow += 200;
      mockWin.dispatchEvent('pagehide');
      assert.equal(syncCalls.length, 1, '1s 内紧跟的 pagehide 不得被节流吞掉，必须写入 WAL');
      assert.equal(syncCalls[0].b.readingSeconds, 11, '在途 IDB 未落盘时 pagehide WAL 必须抢救 11s');
      assert.equal(syncCalls[0].b.flushToken, bundles[0].flushToken, '抢救 WAL 必须复用同一幂等 flushToken 防重放双计');

      // 在途 IDB 提交后，再次 pagehide 不得重复写秒数
      resolveHiddenFlush();
      await new Promise((r) => setImmediate(r));
      state.currentStableAnchor = 'p:2:20';
      mockWin.dispatchEvent('pagehide');
      assert.equal(syncCalls.length, 2);
      assert.equal(syncCalls[1].b.readingSeconds, 0, '在途 IDB 已提交后，后续 pagehide WAL 不得双倍计秒');
      persistence.unmount();
    } finally {
      Date.now = origNow;
      global.document = origDoc;
      global.window = origWin;
      EpubStorage.savePendingFlushSync = origSaveSync;
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('isRestoringPosition 期间不替换 currentStableAnchor 且仅更新内存百分比，避免关闭时落盘过渡锚点', async () => {
    const { state, uiCalls, persistence } = createHarness();
    state.currentBookId = 'book-restore-flush';
    state.currentStableAnchor = 'p:4:800';
    state.book = { toc: [{ label: '第三章', href: 'chapter3.xhtml' }] };
    state.phase = 'ready';
    state.isRestoringPosition = true;
    global.TOC = { setActiveCalls: [], setActive(h) { this.setActiveCalls.push(h); } };
    global.Bookmarks = { async isBookmarked() { return true; } };

    const origFlushBundle = EpubStorage.flushSessionBundle;
    const savedBundles = [];
    EpubStorage.flushSessionBundle = async (bookId, bundle, epoch) => {
      savedBundles.push({ bookId, bundle, epoch });
    };

    try {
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
      assert.equal(savedBundles.length, 0);
      assert.equal(uiCalls.chapterTitles.at(-1), '第三章');
      assert.equal(uiCalls.bookmarkStates.at(-1), true);

      state.isRestoringPosition = false;
      await persistence.flushSessionBundle();
      assert.equal(savedBundles.length, 1);
      assert.equal(savedBundles[0].bookId, 'book-restore-flush');
      assert.equal(savedBundles[0].bundle.pos.anchor, 'p:4:800');
      assert.equal(savedBundles[0].bundle.pos.percentage, 42);
    } finally {
      EpubStorage.flushSessionBundle = origFlushBundle;
    }
  });

  test.it('30s 定期刷盘：图文短页(<40字)结转继续累计，达标后沉淀窗口样本且写失败回滚不丢样本与秒数', async () => {
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    const origNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    let tickFn = null;
    global.setInterval = (fn) => { tickFn = fn; return 1; };
    global.clearInterval = () => {};

    const flushedBundles = [];
    let shouldRejectNext = false;
    const { document, state, persistence } = createHarness();
    global.document = document;
    state.renderer.countUnitsInRange = (_s, a, b) => Math.max(0, b - a);
    state.lastProgress = 0.1;
    state.sessionStart = { spineIndex: 0, offset: 0, progress: 0.1, timestamp: fakeNow, activeSeconds: 0, carriedUnits: 0 };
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

      // 前 30s 翻过一页仅 20 字（图文页 < 40 字）：刷盘时长但结转字数与活跃秒
      fakeNow += 30_000;
      tickFn();
      persistence.onRelocated({ anchor: 'p:0:20', spineIndex: 0, offset: 20, href: 'ch1.xhtml', percentage: 10.2, turnType: 'sequential' });
      await Promise.resolve();
      assert.equal(flushedBundles.length, 1);
      assert.equal(flushedBundles[0].bundle.readingSeconds, 30);
      assert.equal(flushedBundles[0].bundle.speedSample, null);
      assert.equal(state.sessionStart.carriedUnits, 20, '不足 40 字应结转字数');
      assert.equal(state.sessionStart.activeSeconds, 30, '未达标时应保留已累计活跃秒');

      // 再读 29s 翻过 280 字（合计 300 字 / 59s），1s 后满 30s 定期刷盘落盘窗口样本
      fakeNow += 29_000;
      persistence.onRelocated({ anchor: 'p:0:300', spineIndex: 0, offset: 300, href: 'ch1.xhtml', percentage: 12, turnType: 'sequential' });
      fakeNow += 1_000;
      tickFn();
      await Promise.resolve();
      assert.equal(flushedBundles.length, 2);
      assert.equal(flushedBundles[1].bundle.speedSample.samples.length, 1);
      assert.equal(flushedBundles[1].bundle.speedSample.samples[0].units, 300);
      assert.equal(flushedBundles[1].bundle.speedSample.samples[0].seconds, 59);
      assert.ok(Number.isFinite(flushedBundles[1].bundle.speedSample.samples[0].ts));
      assert.equal(state.sessionStart.carriedUnits, 0);

      // 下一轮产生样本并模拟写失败：应将待落盘样本与活跃秒回滚保留
      shouldRejectNext = true;
      fakeNow += 29_000;
      persistence.onRelocated({ anchor: 'p:0:600', spineIndex: 0, offset: 600, href: 'ch1.xhtml', percentage: 15, turnType: 'sequential' });
      fakeNow += 1_000;
      await withMutedConsole(async (logs) => {
        tickFn();
        await new Promise((r) => setImmediate(r));
        assert.ok(logs.warn.some((m) => /flush session bundle failed/.test(m)));
      });
      assert.equal(flushedBundles.length, 3);
      assert.equal(flushedBundles[2].bundle.speedSample.samples.length, 1);
      assert.equal(flushedBundles[2].bundle.speedSample.samples[0].units, 300);
      assert.equal(flushedBundles[2].bundle.speedSample.samples[0].seconds, 30);
      assert.equal(state.pendingReadingSeconds, 30, '失败后应回滚待落盘阅读秒数');

      // 再次刷盘应携带回滚的样本重放
      await persistence.flushSessionBundle();
      assert.equal(flushedBundles.length, 4);
      assert.equal(flushedBundles[3].bundle.speedSample.samples.length, 1);
      assert.equal(flushedBundles[3].bundle.speedSample.samples[0].units, 300);
      assert.equal(flushedBundles[3].bundle.speedSample.samples[0].seconds, 30);
    } finally {
      persistence.unmount();
      Date.now = origNow;
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('真实焦点+可见性单活计时：区分 iframe 失焦与真切出，失焦标签不计时且重入幂等', async () => {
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
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    let tickFn = null;
    let setIntervalCount = 0;
    let cleared = 0;
    global.document = document;
    global.window = mockWin;
    global.setInterval = (fn) => { setIntervalCount++; tickFn = fn; return 42; };
    global.clearInterval = () => { tickFn = null; cleared++; };
    const origNow = Date.now;
    let fakeNow = 2_000_000;
    Date.now = () => fakeNow;
    try {
      const { state, persistence } = createHarness();
      persistence.mount();
      persistence.startReadingTimer();
      assert.ok(tickFn, '前台聚焦标签应同步启动计时器');
      fakeNow += 1000;
      tickFn();
      assert.equal(state.activeReadingSeconds, 1);

      // 1. 同一 bookId 重复调用 startReadingTimer 幂等不重建定时器
      const beforeRepeat = setIntervalCount;
      persistence.startReadingTimer();
      assert.equal(setIntervalCount, beforeRepeat, '重复 startReadingTimer 应幂等复用现有计时器');
      assert.ok(tickFn);

      // 2. 点击子 iframe 时父窗口触发 blur 但 document.hasFocus() 仍为 true -> 不得停表
      mockWin.dispatchEvent('blur');
      await new Promise((r) => setTimeout(r, 1));
      assert.ok(tickFn, '焦点切入子 iframe 时不得停止阅读计时');

      // 3. 真切出浏览器（document.hasFocus() === false）-> 立即暂停；切回后恢复计时
      docFocused = false;
      mockWin.dispatchEvent('blur');
      assert.equal(tickFn, null, '真失焦后应停止计时器避免后台空转');
      assert.ok(cleared >= 1);

      // 4. 失焦标签尝试启动或 ensureReadingTimer 不得启动计时
      const h2 = createHarness();
      let tick2 = null;
      global.setInterval = (fn) => { tick2 = fn; return 99; };
      h2.persistence.mount();
      h2.persistence.startReadingTimer();
      h2.persistence.ensureReadingTimer();
      assert.equal(tick2, null, '失焦标签不得启动重复计时');
      h2.persistence.unmount();

      global.setInterval = (fn) => { setIntervalCount++; tickFn = fn; return 43; };
      docFocused = true;
      mockWin.dispatchEvent('focus');
      assert.ok(tickFn, 'focus 后应重新恢复计时');

      persistence.unmount();
    } finally {
      Date.now = origNow;
      global.document = origDoc;
      global.window = origWin;
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('flushSessionBundle / flushSpeedSession 落盘后立即刷新底部统计文案，前 60 秒每 10 秒刷新', async () => {
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    const origNow = Date.now;
    let fakeNow = 3_000_000;
    Date.now = () => fakeNow;
    let tickFn = null;
    global.setInterval = (fn) => { tickFn = fn; return 77; };
    global.clearInterval = () => { tickFn = null; };
    const { document, state, uiCalls, persistence } = createHarness();
    global.document = document;
    try {
      state.activeReadingSeconds = 0;
      state.lastProgress = 0.0;
      state.cachedSpeed = { contentUnitCount: 6000, contentUnitVersion: 1, samples: [] };
      state.contentUnitStatus = 'ready';
      state.renderer.countUnitsInRange = (_s, a, b) => Math.max(0, b - a);
      state.sessionStart = { spineIndex: 0, offset: 0, progress: 0.0, timestamp: fakeNow, activeSeconds: 0, carriedUnits: 0 };
      EpubStorage.flushSessionBundle = async (_id, bundle) => ({
        time: bundle.readingSeconds,
        speed: {
          contentUnitCount: 6000,
          contentUnitVersion: 1,
          samples: bundle.speedSample?.samples || []
        }
      });

      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));
      assert.equal(typeof tickFn, 'function', '计时器回调应已注册');
      fakeNow += 10_000;
      tickFn();
      assert.ok(uiCalls.statsTexts.some((t) => /10秒/.test(t)), '前 60 秒应每 10 秒刷新一次时长展示');

      fakeNow += 19_000;
      persistence.onRelocated({ anchor: 'p:0:290', spineIndex: 0, offset: 290, href: 'ch1.xhtml', percentage: 5, turnType: 'sequential' });
      fakeNow += 1_000;
      tickFn();
      await new Promise((r) => setImmediate(r));
      assert.ok(uiCalls.statsTexts.at(-1).includes('字/分钟'), '30s 刷盘拿到新速度样本后应立即刷新统计展示');

    assert.equal(persistence.flushPositionSave, undefined, '旧单独 flushPositionSave 应下线');
    assert.equal(persistence.flushReadingTime, undefined, '旧单独 flushReadingTime 应下线');
    assert.equal(persistence.flushSpeedSession, undefined, '旧单独 flushSpeedSession 应下线');
    assert.match(uiCalls.statsTexts.at(-1), /600字\/分钟/);

    // 滚动模式下每 1~2s (<3s) 的分步滚轮累计达到 3s 时正确入窗结算，不丢弃后续片段
    state.prefs.layout = 'scrolled';
    state.cachedSpeed = { contentUnitCount: 6000, contentUnitVersion: 1, samples: [] };
    persistence.onRelocated({ anchor: 'p:0:0', spineIndex: 0, offset: 0, href: 'ch1.xhtml', percentage: 0, turnType: 'init' });
    state.sessionStart.activeSeconds = 1.5;
    persistence.onRelocated({ anchor: 'p:0:45', spineIndex: 0, offset: 45, href: 'ch1.xhtml', percentage: 1, turnType: 'sequential' });
    assert.equal(state.cachedSpeed.samples.length, 0, '不足 3s 先累计进 carriedUnits 不急着清算');
    assert.equal(state.sessionStart.carriedUnits, 45);
    state.sessionStart.activeSeconds = 9.0;
    persistence.onRelocated({ anchor: 'p:0:90', spineIndex: 0, offset: 90, href: 'ch1.xhtml', percentage: 2, turnType: 'sequential' });
    assert.equal(state.cachedSpeed.samples.length, 1, '累计达 3s 且速率合理时完整合并入窗');
    assert.equal(state.cachedSpeed.samples[0].units, 90);
    assert.equal(state.cachedSpeed.samples[0].seconds, 9);
    assert.ok(Number.isFinite(state.cachedSpeed.samples[0].ts));
    } finally {
      persistence.unmount();
      Date.now = origNow;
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
      assert.equal(persistence.hasReadingTimer(), false);
      persistence.onRelocated({ anchor: 'p:0:10', spineIndex: 0, offset: 10, href: 'ch1.xhtml', percentage: 10 });
      await new Promise((r) => setImmediate(r));
      assert.equal(persistence.hasReadingTimer(), true, 'onRelocated 应自动拉起已停止的计时器');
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
      state.cachedSpeed = { contentUnitCount: 6000, contentUnitVersion: 1 };
      EpubStorage.subscribeSync = (cb) => { syncCb = cb; return () => { syncCb = null; }; };
      EpubStorage.getBookMeta = async () => ({
        time: 185,
        speed: { contentUnitCount: 6000, contentUnitVersion: 1, samples: [{ units: 300, seconds: 30 }] }
      });

      persistence.mount();
      assert.equal(persistence.hasReadingTimer(), false, '非 Leader 标签无活跃计时器');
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

  test.it('P1-3: 空闲 3 分钟暂停累加、回翻重读重置会话起点、失焦可见窗不被 ensureReadingTimer 唤醒', async () => {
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

      fakeNow += 1000;
      tickFn();
      assert.equal(state.activeReadingSeconds, 1);

      // 无交互超过 3 分钟后：仅结算到 180s 上限，之后彻底停算
      fakeNow += 300_000;
      tickFn();
      const cappedAt = state.activeReadingSeconds;
      assert.equal(cappedAt, 180, '无交互长挂机最多结算至 3 分钟空闲上限');
      fakeNow += 60_000;
      tickFn();
      assert.equal(state.activeReadingSeconds, cappedAt, '超过 3 分钟空闲期后继续挂机不得再累加');

      state.sessionStart = { spineIndex: 1, offset: 200, progress: 0.25, timestamp: fakeNow, activeSeconds: 29, carriedUnits: 0 };
      state.lastProgress = 0.25;
      state.pendingReadingSeconds = 29;
      fakeNow += 1000;
      persistence.onRelocated({ anchor: 'p:1:10', spineIndex: 1, offset: 10, href: 'ch1.xhtml', percentage: 23, turnType: 'backward' });
      assert.ok(Math.abs(state.sessionStart.progress - 0.23) < 1e-6, '回翻重读应立即重置起点至当前进度');
      assert.equal(state.sessionStart.activeSeconds, 0);

      persistence.stopReadingTimer(false);
      assert.equal(tickFn, null);
      focused = false;
      persistence.ensureReadingTimer();
      assert.equal(tickFn, null, '失焦可见窗口不得被 ensureReadingTimer 唤醒');
    } finally {
      persistence.unmount();
      Date.now = origNow;
      global.document = origDoc;
      EpubStorage.subscribeSync = origSub;
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('跨章顺序翻页借助 prevTurnTailUnits 准确计入短章尾页字数，避免 chapterIndices 清空丢失样本', () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    state.renderer.countUnitsInRange = (_s, a, b) => Math.max(0, b - a);

    persistence.onRelocated({ anchor: 'p:0:0', spineIndex: 0, offset: 0, href: 'ch1.xhtml', percentage: 0, turnType: 'init' });
    state.sessionStart.activeSeconds = 25;
    // 跨章 s=0 -> s=1，renderer 在 clear() 前预计算尾页 200 字传入 prevTurnTailUnits
    persistence.onRelocated({
      anchor: 'p:1:0',
      spineIndex: 1,
      offset: 0,
      href: 'ch2.xhtml',
      percentage: 10,
      turnType: 'sequential',
      prevSpineIndex: 0,
      prevTurnTailUnits: 200
    });
    assert.equal(state.cachedSpeed.samples.length, 1);
    assert.equal(state.cachedSpeed.samples[0].units, 200);
    assert.equal(state.cachedSpeed.samples[0].seconds, 25);
    assert.ok(Number.isFinite(state.cachedSpeed.samples[0].ts));
    assert.equal(Utils.computeWindowSpeed(state.cachedSpeed.samples), 480);
  });

  test.it('极速连翻(>1500字/分钟)与权重切换导致全局百分比跳变均不污染阅读速度', () => {
    const { document, state, uiCalls, persistence } = createHarness();
    global.document = document;
    state.renderer.countUnitsInRange = (_s, a, b) => Math.max(0, b - a);

    persistence.onRelocated({ anchor: 'p:0:0', spineIndex: 0, offset: 0, href: 'ch1.xhtml', percentage: 5, turnType: 'init' });
    // 1 秒内狂翻 400 字（24000 字/分钟）：应被直接丢弃
    state.sessionStart.activeSeconds = 1;
    persistence.onRelocated({ anchor: 'p:0:400', spineIndex: 0, offset: 400, href: 'ch1.xhtml', percentage: 8, turnType: 'sequential' });
    assert.equal(state.cachedSpeed?.samples?.length || 0, 0, '极速快翻不得入窗');

    // 正常阅读 300 字耗时 36s（500 字/分钟），即便全局 percentage 因权重切换剧烈跳变（8% -> 28%）也不受影响
    state.sessionStart.activeSeconds = 36;
    persistence.onRelocated({ anchor: 'p:0:700', spineIndex: 0, offset: 700, href: 'ch1.xhtml', percentage: 28, turnType: 'sequential' });
    assert.equal(state.cachedSpeed.samples.length, 1);
    assert.equal(Utils.computeWindowSpeed(state.cachedSpeed.samples), 500);

    // 窗口速度不依赖 contentUnitCount（即使全书字数仍在后台统计中也能立即可见）
    state.contentUnitStatus = 'pending';
    persistence.updateReadingStats();
    assert.match(uiCalls.statsTexts.at(-1), /阅读速度: 500字\/分钟/);
  });

  test.it('Cycle 1 回归：syncFallback 写入 localStorage 后 IDB 失败不重复回滚内存，避免重放双倍累计', async () => {
    const origSaveSync = EpubStorage.savePendingFlushSync;
    const origFlush = EpubStorage.flushSessionBundle;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      EpubStorage.savePendingFlushSync = () => 'tok-1';
      EpubStorage.flushSessionBundle = async () => { throw new Error('idb fail'); };
      const { state, persistence } = createHarness();
      state.pendingReadingSeconds = 45;

      await persistence.flushSessionBundle(state.currentBookId, { syncFallback: true });
      assert.equal(state.pendingReadingSeconds, 0, '已有 syncFallback token 时不应回滚 pendingReadingSeconds 防双倍累计');
    } finally {
      EpubStorage.savePendingFlushSync = origSaveSync;
      EpubStorage.flushSessionBundle = origFlush;
      console.warn = origWarn;
    }
  });

  test.it('v3.8 Wave 1 回归：10s tick 失焦保留最后交互前活跃秒；visibilitychange 校对远端 pos 不覆盖更新中 pendingPos 且设 restoring 保护', async () => {
    const origNow = Date.now;
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    const origGetMeta = EpubStorage.getBookMeta;
    let fakeNow = 5_000_000;
    let tickFn = null;
    Date.now = () => fakeNow;
    global.setInterval = (fn) => { tickFn = fn; return 88; };
    global.clearInterval = () => { tickFn = null; };
    try {
      const { document, state, persistence } = createHarness();
      document.hidden = false;
      let focused = true;
      document.hasFocus = () => focused;
      global.document = document;
      persistence.mount();
      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));
      assert.ok(tickFn);

      // 用户在第 4 秒交互翻页，第 9 秒后台失焦，第 10 秒 tick 触发：应保留 4 秒活跃时长而不算 9 秒
      fakeNow += 4_000;
      persistence.recordUserActivity();
      fakeNow += 5_000;
      focused = false;
      tickFn();
      assert.equal(state.activeReadingSeconds, 4, '失焦前已确认的 4s 活跃阅读不应被抹零，也不应计入失焦后 5s');

      // acceptRemotePosition 校对：若本地存在更新 pendingPos 不应被较旧远端覆盖
      state.phase = 'ready';
      state.currentStableAnchor = 'p:0:100';
      state.currentStableObservedAt = 1000;
      persistence.schedulePositionSave(state.currentBookId, 'p:0:200', 20, 3000);
      assert.equal(
        persistence.acceptRemotePosition({ pos: { anchor: 'p:0:150', percentage: 15, observedAt: 2000 } }),
        null,
        '远端 observedAt <= 本地 pendingPos 时不得倒退跳转'
      );

      // 远端更新于 pendingPos 时返回远端锚点供 ReaderRuntime.reconcileOnVisible 串行同步
      assert.equal(
        persistence.acceptRemotePosition({ pos: { anchor: 'p:0:720', percentage: 72, observedAt: 8000 } }),
        'p:0:720',
        '远端位置更新于本地时应返回目标锚点并更新稳定位置'
      );
      assert.equal(state.currentStableAnchor, 'p:0:720');

      persistence.unmount();
    } finally {
      Date.now = origNow;
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
      EpubStorage.getBookMeta = origGetMeta;
    }
  });

  test.it('T5: unmount settles active reading seconds and pending speed samples before clearing state', async () => {
    const origNow = Date.now;
    let fakeNow = 6_000_000;
    Date.now = () => fakeNow;
    global.setInterval = () => 91;
    global.clearInterval = () => {};
    try {
      const { document, state, persistence } = createHarness();
      global.document = document;
      const flushed = [];
      EpubStorage.flushSessionBundle = async (bookId, bundle) => {
        flushed.push({ bookId, bundle });
        return { time: state.activeReadingSeconds };
      };
      persistence.mount();
      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));

      state.currentStableAnchor = 'p:0:0';
      state.sessionStart = {
        spineIndex: 0,
        offset: 0,
        progress: 0.1,
        timestamp: fakeNow,
        activeSeconds: 0,
        carriedUnits: 0
      };
      fakeNow += 5500;
      persistence.onRelocated({
        anchor: 'p:0:300',
        spineIndex: 0,
        offset: 300,
        href: 'ch1.xhtml',
        percentage: 12,
        deltaUnits: 120,
        turnType: 'forward'
      });
      fakeNow += 5200;

      persistence.unmount();
      assert.equal(flushed.length, 1, 'unmount 应触发 1 次 flushSessionBundle');
      assert.ok(flushed[0].bundle.readingSeconds >= 10, `unmount 应结算活跃阅读秒数 (>=10)，实际 ${flushed[0].bundle.readingSeconds}`);
      assert.equal(flushed[0].bundle.speedSample?.samples?.length, 1, 'unmount 应在清空前刷出待写测速样本');
    } finally {
      Date.now = origNow;
    }
  });

  test.it('T5: failed flush during unmount does not resurrect schedulePositionSave timer', async () => {
    await withMutedConsole(async () => {
      const { document, state, persistence } = createHarness();
      global.document = document;
      state.currentStableAnchor = 'p:1:100';
      state.lastPercent = 25;
      state.pendingReadingSeconds = 12;
      let timerScheduled = false;
      global.setTimeout = (fn, ms) => {
        timerScheduled = true;
        return origSetTimeout(fn, ms);
      };
      EpubStorage.flushSessionBundle = async () => {
        throw new Error('simulated idb failure on unmount');
      };

      persistence.mount();
      const pendingFlush = persistence.unmount();
      if (pendingFlush && typeof pendingFlush.then === 'function') {
        await pendingFlush;
      }
      await new Promise((r) => setImmediate(r));
      assert.equal(persistence.hasPendingPositionTimer(), false, 'unmount 失败回调不得复活 posTimer');
      assert.equal(timerScheduled, false, 'unmount 后不得再调度 schedulePositionSave 定时器');
      assert.equal(state.pendingReadingSeconds, 0, 'unmount 后失败回调不得回滚秒数污染已卸载态');
    }, ['warn']);
  });

  test.it('T8: onRelocated with turnType=reflow updates in-memory anchor without refreshing observedAt, scheduling posTimer, or flushing pos on 30s tick', async () => {
    const origNow = Date.now;
    let fakeNow = 7_000_000;
    Date.now = () => fakeNow;
    let tickFn = null;
    global.setInterval = (fn) => { tickFn = fn; return 92; };
    global.clearInterval = () => { tickFn = null; };
    try {
      const { document, state, persistence } = createHarness();
      global.document = document;
      state.currentStableAnchor = 'p:1:500';
      state.currentStableObservedAt = 1000;
      state.lastPercent = 20;
      state._mockLocation = { anchor: 'p:1:480', percentage: 19.8, spineIndex: 1, offset: 480, href: 'ch2.xhtml' };

      const flushed = [];
      EpubStorage.flushSessionBundle = async (bookId, bundle) => {
        flushed.push({ bookId, bundle });
        return { time: state.activeReadingSeconds };
      };

      persistence.mount();
      persistence.startReadingTimer();
      await new Promise((r) => setImmediate(r));
      assert.equal(typeof tickFn, 'function');

      // 触发 reflow（如调整字号/窗口大小导致页首锚点微移 p:1:500 -> p:1:480）
      persistence.onRelocated({
        anchor: 'p:1:480',
        spineIndex: 1,
        offset: 480,
        href: 'ch2.xhtml',
        percentage: 19.8,
        turnType: 'reflow'
      });

      assert.equal(state.currentStableAnchor, 'p:1:480', 'reflow 应同步更新内存稳定锚点');
      assert.equal(state.currentStableObservedAt, 1000, 'reflow 严禁刷新 currentStableObservedAt');
      assert.equal(persistence.hasPendingPositionTimer(), false, 'reflow 不得调用 schedulePositionSave 调度写盘');

      // 30s 定时刷盘仅提交阅读时长，不得泄漏写入 reflow 后的位置
      fakeNow += 31_000;
      tickFn();
      await new Promise((r) => setImmediate(r));
      assert.equal(flushed.length, 1, '30s 定时刷盘应提交活跃阅读时长');
      assert.equal(flushed[0].bundle.readingSeconds, 31);
      assert.equal(flushed[0].bundle.pos, null, 'reflow 后 30s 定时刷盘不得携带 pos 覆写远端进度');
      assert.equal(state.currentStableObservedAt, 1000, '30s 刷盘后 observedAt 仍保持 1000');

      persistence.unmount();
    } finally {
      Date.now = origNow;
    }
  });

  test.it('T7: pagehide writes sync WAL and skips duplicate async IDB write when localStorage succeeds, while preserving in-flight pos/time/samples from prior visibilitychange(hidden)', async () => {
    const { createLocalStorageMock, withPatchedGlobals } = require('../../helpers/browser_env.js');
    const ls = createLocalStorageMock();
    const winHandlers = {};
    const mockWin = {
      addEventListener(ev, fn) { winHandlers[ev] = fn; },
      removeEventListener(ev) { delete winHandlers[ev]; }
    };

    await withPatchedGlobals({ localStorage: ls, window: mockWin }, async () => {
      const { document, state, persistence } = createHarness();
      global.document = document;
      state.currentStableAnchor = 'p:3:450';
      state.currentStableObservedAt = 9000;
      state.lastPercent = 45;
      state.pendingReadingSeconds = 0;

      const idbCalls = [];
      let resolveInFlight;
      EpubStorage.flushSessionBundle = (bookId, bundle, epoch) => {
        idbCalls.push({ bookId, bundle, epoch });
        return new Promise((resolve) => { resolveInFlight = () => resolve({ time: 0 }); });
      };

      persistence.mount();

      // 场景 1：仅纯 pos 的 visibilitychange(hidden) 仍在途，紧跟 pagehide 必须抢救纯 pos 进 WAL 且不再重发 IDB
      document.hidden = true;
      document.dispatchEvent('visibilitychange');
      assert.equal(idbCalls.length, 1, 'visibilitychange(hidden) 应发起 1 次异步 IDB 刷盘');
      assert.equal(idbCalls[0].bundle.pos?.anchor, 'p:3:450');
      assert.ok(idbCalls[0].bundle.flushToken, '纯 pos 在途刷盘也应携带幂等 flushToken');
      assert.equal(ls.length, 0, 'visibilitychange(hidden) 不写 WAL');

      winHandlers.pagehide();
      assert.equal(idbCalls.length, 1, 'localStorage WAL 成功时 pagehide 不得重复发起异步 IDB 写入');
      const walKeys1 = [];
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k.startsWith('epub_pf_')) walKeys1.push(k);
      }
      assert.equal(walKeys1.length, 1, 'pagehide 应将纯 pos 在途刷盘抢救进 localStorage WAL');
      const rescued = JSON.parse(ls.getItem(walKeys1[0]));
      assert.equal(rescued.item.pos?.anchor, 'p:3:450');
      assert.equal(rescued.token, idbCalls[0].bundle.flushToken, '抢救 WAL 必须复用在途纯 pos 的 flushToken');

      resolveInFlight();
      await new Promise((r) => setImmediate(r));
      assert.equal(ls.length, 0, '在途 IDB 完成后应清理对应的抢救 WAL 键');

      // 场景 2：直接 pagehide 有新位置+时长时，仅写同步 WAL，跳过重复异步 IDB
      state.currentStableAnchor = 'p:4:100';
      state.currentStableObservedAt = 12000;
      state.lastPercent = 55;
      state.pendingReadingSeconds = 17;
      winHandlers.pagehide();
      assert.equal(idbCalls.length, 1, '直接 pagehide 写同步 WAL 成功后不得再发起异步 IDB 写入');
      const walKeys2 = [];
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k.startsWith('epub_pf_')) walKeys2.push(k);
      }
      assert.equal(walKeys2.length, 1, '直接 pagehide 应生成 1 条同步 WAL');
      const directWal = JSON.parse(ls.getItem(walKeys2[0]));
      assert.equal(directWal.item.pos?.anchor, 'p:4:100');
      assert.equal(directWal.item.readingSeconds, 17);

      persistence.unmount();
    });
  });

  test.it('T7: pagehide falls back to async flushSessionBundle when localStorage.setItem throws QuotaExceededError', async () => {
    const { withPatchedGlobals } = require('../../helpers/browser_env.js');
    const brokenLs = {
      length: 0,
      key() { return null; },
      getItem() { return null; },
      setItem() {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      },
      removeItem() {}
    };
    const winHandlers = {};
    const mockWin = {
      addEventListener(ev, fn) { winHandlers[ev] = fn; },
      removeEventListener(ev) { delete winHandlers[ev]; }
    };

    await withPatchedGlobals({ localStorage: brokenLs, window: mockWin }, async () => {
      const { document, state, persistence } = createHarness();
      global.document = document;
      state.currentStableAnchor = 'p:5:80';
      state.lastPercent = 60;
      state.pendingReadingSeconds = 9;

      const idbCalls = [];
      EpubStorage.flushSessionBundle = async (bookId, bundle, epoch) => {
        idbCalls.push({ bookId, bundle, epoch });
        return { time: 9 };
      };

      persistence.mount();
      winHandlers.pagehide();
      await new Promise((r) => setImmediate(r));
      assert.equal(idbCalls.length, 1, 'localStorage 抛 QuotaExceededError 时 pagehide 必须降级发起异步 IDB 刷盘');
      assert.equal(idbCalls[0].bundle.pos?.anchor, 'p:5:80');
      assert.equal(idbCalls[0].bundle.readingSeconds, 9);
      persistence.unmount();
    });
  });

  test.it('T11: posTimer/readingTimer 收回 persistence 私有闭包并暴露 clearTimers() 清理在途定时器', async () => {
    const clearedTimeouts = [];
    const clearedIntervals = [];
    global.setTimeout = () => 701;
    global.clearTimeout = (id) => { if (id) clearedTimeouts.push(id); };
    global.setInterval = () => 801;
    global.clearInterval = (id) => { if (id) clearedIntervals.push(id); };

    const { document, state, persistence } = createHarness();
    global.document = document;
    assert.equal('posTimer' in state, false, 'state 不应暴露 posTimer');
    assert.equal('readingTimer' in state, false, 'state 不应暴露 readingTimer');
    assert.equal(typeof persistence.clearTimers, 'function', 'persistence 必须暴露 clearTimers()');

    persistence.mount();
    persistence.schedulePositionSave(state.currentBookId, 'p:0:50', 10, Date.now());
    persistence.startReadingTimer();
    await new Promise((r) => setImmediate(r));
    assert.equal(persistence.hasPendingPositionTimer(), true);
    assert.equal(persistence.hasReadingTimer(), true);

    persistence.clearTimers();
    assert.equal(persistence.hasPendingPositionTimer(), false);
    assert.equal(persistence.hasReadingTimer(), false);
    assert.ok(clearedTimeouts.includes(701), 'clearTimers 应清理挂起的 posTimer');
    assert.ok(clearedIntervals.includes(801), 'clearTimers 应清理活跃的 readingTimer');
    persistence.unmount();
  });

  test.it('T14: reading timer relies on !hidden && hasFocus without navigator.locks/timer-released, keeps blur-defer guard, and _ensureReadingTimer refuses unfocused start', async () => {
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
    let setIntervalCalls = 0;
    let lockRequestCalls = 0;
    global.document = document;
    global.window = mockWin;
    global.setInterval = (fn) => { setIntervalCalls++; tickFn = fn; return setIntervalCalls; };
    global.clearInterval = () => { tickFn = null; };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: {
        locks: {
          request() {
            lockRequestCalls++;
            throw new Error('navigator.locks must not be called');
          }
        }
      }
    });
    const origNow = Date.now;
    let fakeNow = 9_000_000;
    Date.now = () => fakeNow;

    try {
      assert.equal(EpubStorage.notifyTimerReleased, undefined, 'EpubStorage.notifyTimerReleased 应已删除');
      const { state, persistence } = createHarness();
      persistence.mount();

      // 1. 可见且聚焦：同步启动计时，不触碰 navigator.locks
      persistence.startReadingTimer();
      assert.equal(lockRequestCalls, 0, '不得再调用 navigator.locks.request');
      assert.ok(tickFn, '应同步启动阅读计时器');
      fakeNow += 2000;
      tickFn();
      assert.equal(state.activeReadingSeconds, 2);

      // 2. 点击子 iframe：window blur 但 document.hasFocus() 仍为 true -> 延迟复检保持运行
      mockWin.dispatchEvent('blur');
      await new Promise((r) => setTimeout(r, 1));
      assert.ok(tickFn, '焦点落入沙箱 iframe 时不得停表');

      // 3. 真失焦：停止计时；失焦状态下 _ensureReadingTimer / 用户事件不得重启计时
      docFocused = false;
      mockWin.dispatchEvent('blur');
      assert.equal(tickFn, null, '真失焦应立即停表');
      const callsBefore = setIntervalCalls;
      persistence.ensureReadingTimer();
      persistence.recordUserActivity();
      assert.equal(tickFn, null, '失焦时 _ensureReadingTimer 必须拒绝启动');
      assert.equal(setIntervalCalls, callsBefore);

      // 4. 切回聚焦：恢复计时
      docFocused = true;
      mockWin.dispatchEvent('focus');
      assert.ok(tickFn, '重新获得焦点应立即恢复计时');

      persistence.unmount();
    } finally {
      Date.now = origNow;
      global.document = origDoc;
      global.window = origWin;
      Object.defineProperty(global, 'navigator', { configurable: true, value: origNav });
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('T17: 120s 慢读保留有效测速样本，仅 180s 真实空闲暂停截断时重置 sessionStart 不污染测速', async () => {
    const origNow = Date.now;
    const origDoc = global.document;
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    let fakeNow = 10_000_000;
    let tickFn = null;
    Date.now = () => fakeNow;
    global.setInterval = (fn) => { tickFn = fn; return 99; };
    global.clearInterval = () => { tickFn = null; };
    const { document, state, persistence } = createHarness();
    document.hidden = false;
    document.hasFocus = () => true;
    global.document = document;
    state.renderer.countUnitsInRange = (_s, a, b) => Math.max(0, b - a);
    state.cachedSpeed = { contentUnitCount: 6000, contentUnitVersion: 1, samples: [] };

    try {
      persistence.mount();
      persistence.startReadingTimer();
      persistence.onRelocated({ anchor: 'p:0:0', spineIndex: 0, offset: 0, href: 'ch1.xhtml', percentage: 0, turnType: 'init' });

      // 1. 120s 深度精读（无任何中间交互）后翻页 600 字 (300 UPM)：必须保留样本，不得被 90s 上限误杀
      fakeNow += 120_000;
      persistence.onRelocated({ anchor: 'p:0:600', spineIndex: 0, offset: 600, href: 'ch1.xhtml', percentage: 10, turnType: 'sequential' });
      assert.equal(state.cachedSpeed.samples.length, 1, '120s 慢读必须保留有效速度样本');
      assert.equal(state.cachedSpeed.samples[0].units, 600);
      assert.equal(state.cachedSpeed.samples[0].seconds, 120);

      // 2. 离开挂机 210s (> USER_IDLE_PAUSE_MS=180s) 触发真实空闲截断：重置 sessionStart = null，返回翻页不得产生 AFK 样本
      fakeNow += 210_000;
      tickFn();
      assert.equal(state.sessionStart, null, '触发 180s 真实空闲暂停截断时必须重置 sessionStart = null');

      // 返回后翻页 600 字：因为 sessionStart 已被重置，不得用 180s 挂机时长污染速度样本
      persistence.onRelocated({ anchor: 'p:0:1200', spineIndex: 0, offset: 1200, href: 'ch1.xhtml', percentage: 20, turnType: 'sequential' });
      assert.equal(state.cachedSpeed.samples.length, 1, '180s 空闲截断后翻页不得产出 AFK 污染样本');
      assert.ok(state.sessionStart, '翻页后应建立全新测速会话起点');

      // 3. 若未等 10s tick，挂机 200s 后直接翻页同样触发 180s 截断而不污染测速
      fakeNow += 200_000;
      persistence.onRelocated({ anchor: 'p:0:1800', spineIndex: 0, offset: 1800, href: 'ch1.xhtml', percentage: 30, turnType: 'sequential' });
      assert.equal(state.cachedSpeed.samples.length, 1, '未经过 tick 但超过 180s 空闲直接翻页同样不得污染速度样本');

      persistence.unmount();
    } finally {
      Date.now = origNow;
      global.document = origDoc;
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  test.it('forceSyncPosition 强制同步语义：取消挂起 posTimer、允许旧时间戳回退、同锚点覆写 observedAt/百分比并钳位非法时间戳', () => {
    const { document, state, persistence } = createHarness();
    global.document = document;
    const cleared = [];
    let nextTimer = 500;
    global.setTimeout = () => ++nextTimer;
    global.clearTimeout = (id) => { if (id) cleared.push(id); };

    // 1. 即使处于 restoring/resizing/非稳定态且远端时间戳更旧，也强制同步并取消 posTimer 防反杀
    state.isRestoringPosition = true;
    state.isResizing = true;
    state.phase = 'loading';
    state.currentStableAnchor = 'p:2:300';
    state.currentStableObservedAt = 9000;
    state.lastPercent = 50;
    persistence.schedulePositionSave(state.currentBookId, 'p:2:400', 55, 9500);
    assert.equal(persistence.hasPendingPositionTimer(), true);

    // 未加载书籍时返回 null 且不改状态
    assert.equal(persistence.forceSyncPosition({ pos: { anchor: 'p:0:10', percentage: 1, observedAt: 100 } }), null);

    // 就绪态强制回退到更旧时间戳，即使 restoring/resizing 也生效
    state.phase = 'ready';
    const target = persistence.forceSyncPosition({
      pos: { anchor: 'p:1:50', percentage: 12.5, observedAt: 2000 }
    });
    assert.equal(target, 'p:1:50', '不同锚点应返回目标锚点供强制跳转');
    assert.equal(persistence.hasPendingPositionTimer(), false, 'forceSyncPosition 必须取消挂起的 posTimer');
    assert.ok(cleared.length >= 1);
    assert.equal(state.currentStableAnchor, 'p:1:50');
    assert.equal(state.currentStableObservedAt, 2000, '允许回退至更旧 observedAt');
    assert.equal(state.lastPercent, 12.5);
    assert.ok(Math.abs(state.lastProgress - 0.125) < 1e-6);

    // 2. 同锚点场景：返回 null 免重绘，但必须覆写 observedAt、百分比并清 posTimer
    persistence.schedulePositionSave(state.currentBookId, 'p:1:99', 20, 9999);
    const sameRes = persistence.forceSyncPosition({
      pos: { anchor: 'p:1:50', percentage: 18, observedAt: -42 }
    });
    assert.equal(sameRes, null, '同锚点应返回 null 免重绘');
    assert.equal(persistence.hasPendingPositionTimer(), false, '同锚点也必须清掉 posTimer');
    assert.equal(state.currentStableObservedAt, 0, '非法/负 observedAt 应钳位为 0');
    assert.equal(state.lastPercent, 18, '同锚点仍应更新 lastPercent');
    assert.ok(Math.abs(state.lastProgress - 0.18) < 1e-6);

    // 3. 空锚点仍须取消 posTimer 且返回 null，仅更新有效 percentage
    persistence.schedulePositionSave(state.currentBookId, 'p:1:120', 22, 9999);
    const emptyRes = persistence.forceSyncPosition({ pos: { anchor: '', percentage: 30, observedAt: 500 } });
    assert.equal(emptyRes, null);
    assert.equal(persistence.hasPendingPositionTimer(), false, '空锚点也必须清掉 posTimer');
    assert.equal(state.currentStableAnchor, 'p:1:50', '空锚点不覆盖现有稳定锚点');
    assert.equal(state.lastPercent, 30);

    // 4. 对照验证：acceptRemotePosition 在同锚点或拒绝远端时不得清除 posTimer 或修改状态
    state.isRestoringPosition = false;
    state.isResizing = false;
    state.currentStableObservedAt = 5000;
    persistence.schedulePositionSave(state.currentBookId, 'p:1:200', 35, 6000);
    assert.equal(
      persistence.acceptRemotePosition({ pos: { anchor: 'p:1:50', percentage: 40, observedAt: 8000 } }),
      null,
      'acceptRemotePosition 同锚点返回 null'
    );
    assert.equal(persistence.hasPendingPositionTimer(), true, 'acceptRemotePosition 拒绝/同锚点不得清 posTimer');
    assert.equal(state.currentStableObservedAt, 5000, 'acceptRemotePosition 同锚点不得修改 observedAt');
    persistence.clearTimers();
  });
});
