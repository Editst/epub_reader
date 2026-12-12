'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadWindowScript, createMockDocument } = require('../../helpers/browser_env');

loadWindowScript('src/reader/reader-persistence.js');

test.describe('ReaderPersistence', () => {
  const originalDocument = global.document;

  test.beforeEach(() => {
    if (global.resetAll) global.resetAll();
    global.document = originalDocument;
  });

  test.afterEach(() => {
    global.document = originalDocument;
  });

  function createNudgedCfiContent(sourceCfi, nudgedCfi) {
    let textNode = null;
    const doc = {
      createRange() {
        return {
          startContainer: null,
          startOffset: 0,
          setStart(node, offset) {
            this.startContainer = node;
            this.startOffset = offset;
          },
          collapse() {}
        };
      }
    };
    textNode = { nodeType: 3, data: 'abcdef', ownerDocument: doc };
    return {
      document: doc,
      range(cfi) {
        if (cfi !== sourceCfi) return null;
        const range = doc.createRange();
        range.setStart(textNode, 0);
        range.collapse(true);
        return range;
      },
      cfiFromRange(range) {
        return range && range.startContainer === textNode && range.startOffset === 1
          ? nudgedCfi
          : null;
      }
    };
  }

  function createVisibleCfiContent(sourceCfi, nudgedCfi, visibleCfi) {
    let sourceNode = null;
    let visibleNode = null;
    const doc = {
      defaultView: { innerWidth: 800, innerHeight: 600 },
      body: {},
      documentElement: {},
      createRange() {
        return {
          startContainer: null,
          startOffset: 0,
          setStart(node, offset) {
            this.startContainer = node;
            this.startOffset = offset;
          },
          collapse() {}
        };
      },
      caretRangeFromPoint(x, y) {
        if (x !== 600 || y !== 270) return null;
        const range = doc.createRange();
        range.setStart(visibleNode, 3);
        range.collapse(true);
        return range;
      }
    };
    sourceNode = { nodeType: 3, data: 'abcdef', ownerDocument: doc };
    visibleNode = { nodeType: 3, data: 'visible text', ownerDocument: doc };
    return {
      document: doc,
      range(cfi) {
        if (cfi !== sourceCfi) return null;
        const range = doc.createRange();
        range.setStart(sourceNode, 0);
        range.collapse(true);
        return range;
      },
      cfiFromRange(range) {
        if (range && range.startContainer === visibleNode && range.startOffset === 3) return visibleCfi;
        if (range && range.startContainer === sourceNode && range.startOffset === 1) return nudgedCfi;
        return null;
      }
    };
  }

  test.it('schedulePositionSave 500ms 尾沿防抖合并连续调用并仅保存最新位置', async () => {
    const state = {
      posTimer: null
    };
    const scheduled = new Map();
    let nextTimerId = 1;
    let lastDelay = null;
    const saves = [];
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const originalSavePosition = EpubStorage.savePosition;

    global.setTimeout = (fn, ms) => {
      const id = nextTimerId++;
      lastDelay = ms;
      scheduled.set(id, fn);
      return id;
    };
    global.clearTimeout = (id) => {
      scheduled.delete(id);
    };
    EpubStorage.savePosition = async (...args) => {
      saves.push(args);
    };

    try {
      const persistence = ReaderPersistence.createReaderPersistence({ state, ui: { updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} } });
      persistence.schedulePositionSave('book-1', 'cfi-1', 10);
      persistence.schedulePositionSave('book-1', 'cfi-2', 20);

      assert.equal(saves.length, 0, '防抖窗口内不得立即写入 storage');
      assert.equal(lastDelay, 500);
      assert.equal(scheduled.size, 1);

      scheduled.values().next().value();
      await Promise.resolve();
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
      EpubStorage.savePosition = originalSavePosition;
    }

    assert.deepEqual(saves, [
      ['book-1', 'cfi-2', 20]
    ]);
  });

  test.it('schedulePositionSave 切书后忽略旧书的待执行防抖定时器，且 flushPositionSave 取消防抖', async () => {
    const state = {
      posTimer: null,
      currentBookId: 'book-1',
      currentStableCfi: 'cfi-latest',
      lastPercent: 55
    };
    const scheduled = new Map();
    let nextTimerId = 1;
    const saves = [];
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const originalSavePosition = EpubStorage.savePosition;

    global.setTimeout = (fn) => {
      const id = nextTimerId++;
      scheduled.set(id, fn);
      return id;
    };
    global.clearTimeout = (id) => {
      scheduled.delete(id);
    };
    EpubStorage.savePosition = async (...args) => {
      saves.push(args);
    };

    try {
      const persistence = ReaderPersistence.createReaderPersistence({ state, ui: { updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} } });
      persistence.schedulePositionSave('book-1', 'cfi-stale', 10);
      state.currentBookId = 'book-2';
      const [staleId, staleFn] = scheduled.entries().next().value;
      scheduled.delete(staleId);
      staleFn();
      await Promise.resolve();
      assert.equal(saves.length, 0, '切书后旧 bookId 定时器应被忽略');

      persistence.schedulePositionSave('book-2', 'cfi-debounced', 50);
      assert.equal(scheduled.size, 1);
      state.currentStableCfi = 'cfi-flushed';
      state.lastPercent = 60;
      await persistence.flushPositionSave();
      assert.equal(scheduled.size, 0, 'flushPositionSave 应清除待执行防抖定时器');
      assert.deepEqual(saves, [['book-2', 'cfi-flushed', 60]]);
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
      EpubStorage.savePosition = originalSavePosition;
    }
  });

  test.it('schedulePositionSave 位置保存失败只记录告警，不留下 rejected promise', async () => {
    const state = {
      posTimer: null,
      lastPositionSave: null
    };
    const originalSavePosition = EpubStorage.savePosition;
    const originalWarn = console.warn;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const warnings = [];
    let scheduledFn = null;

    EpubStorage.savePosition = async () => {
      throw new Error('position failed');
    };
    console.warn = (...args) => warnings.push(args);
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    global.clearTimeout = () => {};

    try {
      const persistence = ReaderPersistence.createReaderPersistence({
        state,
        ui: { updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
      });
      persistence.schedulePositionSave('book-fail-position', 'epubcfi(/6/2)', 12.3);
      scheduledFn();
      await state.lastPositionSave;
    } finally {
      EpubStorage.savePosition = originalSavePosition;
      console.warn = originalWarn;
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    }

    assert.match(String(warnings[0]?.[0] || ''), /save position failed/);
  });

  test.it('flushPositionSave 立即落盘 currentStableCfi 与 lastPercent', async () => {
    const state = {
      posTimer: 9,
      currentBookId: 'book-2',
      currentStableCfi: 'epubcfi(/6/4)',
      lastPercent: 33.3
    };
    const originalClearTimeout = global.clearTimeout;
    const originalSavePosition = EpubStorage.savePosition;
    let clearedTimer = null;
    const saves = [];

    global.clearTimeout = (id) => {
      clearedTimer = id;
    };
    EpubStorage.savePosition = async (...args) => {
      saves.push(args);
    };

    const persistence = ReaderPersistence.createReaderPersistence({ state, ui: { updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} } });
    await persistence.flushPositionSave();

    global.clearTimeout = originalClearTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(clearedTimer, 9);
    assert.deepEqual(saves, [['book-2', 'epubcfi(/6/4)', 33.3]]);
  });

  test.it('onRelocated 更新进度、章节标题、TOC 激活与书签按钮状态', async () => {
    const { document } = createMockDocument(['chapter-title', 'btn-bookmark']);
    global.document = document;
    global.TOC = { setActiveCalls: [], setActive(href) { this.setActiveCalls.push(href); } };
    global.Bookmarks = { async isBookmarked() { return true; } };

    const updates = [];
    let chapterTitle = '';
    let bookmarkState = null;
    const state = {
      isResizing: false,
      currentBookId: 'book-3',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0.1,
      sessionStart: { progress: 0.1, timestamp: Date.now() - 60_000 },
      isBookLoaded: true,
      book: {
        locations: {
          length: () => 1,
          percentageFromCfi: () => 0.23
        },
        navigation: {
          toc: [{ href: 'chapter1.xhtml', label: ' 第一章 ' }]
        }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/2)', href: 'chapter1.xhtml' } };
        }
      }
    };
    const ui = {
      updateProgress(percent) {
        updates.push(percent);
      },
      updateReadingStats() {},
      updateChapterTitle(title) { chapterTitle = title; },
      updateBookmarkButtonState(isBookmarked) { bookmarkState = isBookmarked; },
      updateReadingStatsText() {}
    };
    const persistence = ReaderPersistence.createReaderPersistence({ state, ui });
    persistence.updateReadingStats = () => {};

    persistence.onRelocated({ start: { cfi: 'epubcfi(/6/2)', href: 'chapter1.xhtml' } });
    await Promise.resolve();
    clearTimeout(state.posTimer);

    assert.deepEqual(updates, [23]);
    assert.equal(state.currentStableCfi, 'epubcfi(/6/2)');
    assert.equal(chapterTitle, '第一章');
    assert.deepEqual(global.TOC.setActiveCalls, ['chapter1.xhtml']);
    assert.equal(bookmarkState, true);
  });

  test.it('locations CFI 换算异常时仍保存主 CFI', async () => {
    global.TOC = { setActive() {} };
    global.Bookmarks = { async isBookmarked() { return false; } };
    const originalSavePosition = EpubStorage.savePosition;
    const originalSetTimeout = global.setTimeout;
    let scheduledFn = null;
    let saved = null;
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    EpubStorage.savePosition = async (...args) => { saved = args; };
    const location = { start: { cfi: 'epubcfi(/6/4)', href: 'chapter.xhtml' } };
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      isRestoreAnchorProtected: false,
      currentBookId: 'book-bad-location-index',
      currentStableCfi: null,
      currentStableLocator: null,
      lastPercent: null,
      lastProgress: 0,
      sessionStart: null,
      isBookLoaded: true,
      activeReadingSeconds: 0,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 10,
          percentageFromCfi() { throw new Error('malformed locations lookup'); }
        },
        navigation: { toc: [] }
      },
      rendition: { currentLocation() { return location; } }
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {},
        updateReadingStatsText() {}
      }
    });

    try {
      persistence.onRelocated(location);
      assert.equal(saved, null, '防抖期间不应立即写入');
      scheduledFn();
      await state.lastPositionSave;
    } finally {
      clearTimeout(state.posTimer);
      global.setTimeout = originalSetTimeout;
      EpubStorage.savePosition = originalSavePosition;
    }

    assert.equal(state.currentStableCfi, location.start.cfi);
    assert.equal(state.lastPercent, null);
    assert.equal(saved[0], state.currentBookId);
    assert.equal(saved[1], location.start.cfi);
  });

  test.it('onRelocated 仅在进度跳跃超过阈值时续期速度会话', () => {
    global.TOC = { setActive() {} };
    global.Bookmarks = { async isBookmarked() { return false; } };
    let progress = 0.12;
    const originalSessionStart = { progress: 0.1, timestamp: Date.now() };
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-jump-threshold',
      currentStableCfi: null,
      lastPercent: 10,
      lastProgress: 0.1,
      sessionStart: originalSessionStart,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 1,
          percentageFromCfi: () => progress
        },
        navigation: { toc: [] }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/2)', href: 'chapter.xhtml' } };
        }
      }
    };
    const ui = {
      updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {},
      updateReadingStatsText() {}
    };
    const persistence = ReaderPersistence.createReaderPersistence({ state, ui });

    persistence.onRelocated(state.rendition.currentLocation());
    assert.equal(state.sessionStart, originalSessionStart, '正常翻页不应重启速度会话');

    progress = 0.8;
    persistence.onRelocated(state.rendition.currentLocation());
    clearTimeout(state.posTimer);
    assert.notEqual(state.sessionStart, originalSessionStart);
    assert.equal(state.sessionStart.progress, 0.8, '大幅跳转后应从新进度续期');
  });

  test.it('稀疏 locations 的单步量化变化不误判为跳读', () => {
    global.TOC = { setActive() {} };
    global.Bookmarks = { async isBookmarked() { return false; } };
    const originalSessionStart = { progress: 0, timestamp: Date.now() - 60_000 };
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-sparse-locations',
      currentStableCfi: null,
      lastPercent: 0,
      lastProgress: 0,
      sessionStart: originalSessionStart,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 12,
          percentageFromCfi: () => 1 / 11
        },
        navigation: { toc: [] }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/4)', href: 'chapter.xhtml' } };
        }
      }
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {},
        updateReadingStatsText() {}
      }
    });

    persistence.onRelocated(state.rendition.currentLocation());
    clearTimeout(state.posTimer);

    assert.equal(state.sessionStart, originalSessionStart);
    assert.equal(state.lastProgress, 1 / 11);
  });

  test.it('onRelocated 在 resize 保护期忽略临时位置', () => {
    const state = {
      isResizing: true,
      currentStableCfi: 'epubcfi(/6/2)',
      lastPercent: 10
    };
    let uiUpdates = 0;
    const ui = {
      updateProgress() { uiUpdates++; },
      updateChapterTitle() { uiUpdates++; },
      updateBookmarkButtonState() { uiUpdates++; },
      updateReadingStatsText() { uiUpdates++; }
    };
    const persistence = ReaderPersistence.createReaderPersistence({ state, ui });

    persistence.onRelocated({
      start: { cfi: 'epubcfi(/6/99)', href: 'temporary.xhtml', percentage: 0.9 }
    });

    assert.equal(state.currentStableCfi, 'epubcfi(/6/2)');
    assert.equal(state.lastPercent, 10);
    assert.equal(uiUpdates, 0);
  });

  test.it('onRelocated 忽略过期的书签状态查询结果', async () => {
    const { document } = createMockDocument(['btn-bookmark']);
    global.document = document;
    global.TOC = { setActive() {} };

    let resolveOldBookmark;
    let currentCfi = 'epubcfi(/6/2)';
    global.Bookmarks = {
      async isBookmarked(cfi) {
        if (cfi === 'epubcfi(/6/2)') {
          return new Promise((resolve) => { resolveOldBookmark = resolve; });
        }
        return false;
      }
    };

    const bookmarkStates = [];
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-stale-bookmark',
      currentStableCfi: null,
      lastPercent: null,
      isBookLoaded: true,
      book: {
        locations: {
          length: () => 0
        },
        navigation: { toc: [] }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: currentCfi, href: 'chapter.xhtml' } };
        }
      }
    };
    const ui = {
      updateProgress() {},
      updateReadingStats() {},
      updateChapterTitle() {},
      updateBookmarkButtonState(isBookmarked) { bookmarkStates.push(isBookmarked); },
      updateReadingStatsText() {}
    };
    const persistence = ReaderPersistence.createReaderPersistence({ state, ui });

    persistence.onRelocated({ start: { cfi: 'epubcfi(/6/2)', href: 'chapter.xhtml' } });
    currentCfi = 'epubcfi(/6/4)';
    persistence.onRelocated({ start: { cfi: 'epubcfi(/6/4)', href: 'chapter.xhtml' } });
    clearTimeout(state.posTimer);
    await Promise.resolve();

    resolveOldBookmark(true);
    await Promise.resolve();

    assert.deepEqual(bookmarkStates, [false]);
  });

  test.it('onRelocated 分页模式保存 start.cfi 与 locator，flush 时采样恢复锚点', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    const positionCalls = [];
    const originalSavePosition = EpubStorage.savePosition;
    const originalSetTimeout = global.setTimeout;
    let scheduledFn = null;
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    EpubStorage.savePosition = async (...args) => {
      positionCalls.push(args);
    };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-paginated-anchor',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0.1,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi(cfi) {
            if (cfi === 'epubcfi(/6/8!/4/2)') return 0.30;
            if (cfi === 'epubcfi(/6/8!/4/10)') return 0.90;
            return 0;
          }
        },
        navigation: { toc: [] }
      },
      rendition: {
        getContents() {
          return [createNudgedCfiContent('epubcfi(/6/8!/4/2)', 'epubcfi(/6/8!/4/10)')];
        },
        currentLocation() {
          return {
            start: { cfi: 'epubcfi(/6/8!/4/2)', href: 'chapter.xhtml' },
            end: { cfi: 'epubcfi(/6/8!/4/20)', href: 'chapter.xhtml' }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated({
      start: {
        index: 3,
        cfi: 'epubcfi(/6/8!/4/2)',
        href: 'chapter.xhtml',
        displayed: { page: 5, total: 12 }
      },
      end: {
        index: 3,
        cfi: 'epubcfi(/6/8!/4/20)',
        href: 'chapter.xhtml',
        displayed: { page: 5, total: 12 }
      }
    });
    assert.equal(positionCalls.length, 0, '防抖期内 onRelocated 不应立即写入');
    scheduledFn();
    await Promise.resolve();

    assert.equal(state.currentStableCfi, 'epubcfi(/6/8!/4/2)');
    assert.equal(state.lastPercent, 30);
    assert.equal(state.currentStableLocator.strategy, 'epubjs-displayed-page-v1');
    assert.equal(state.currentStableLocator.index, 3);
    assert.equal(state.currentStableLocator.href, 'chapter.xhtml');
    assert.equal(state.currentStableLocator.page, 5);
    assert.equal(state.currentStableLocator.sourceCfi, 'epubcfi(/6/8!/4/2)');
    assert.equal(state.currentStableLocator.restoreCfi, undefined);
    assert.deepEqual(positionCalls[0], [
      'book-paginated-anchor',
      'epubcfi(/6/8!/4/2)',
      30,
      state.currentStableLocator,
      state.currentStableObservedAt
    ]);

    await persistence.flushPositionSave();
    global.setTimeout = originalSetTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(state.currentStableLocator.restoreCfi, 'epubcfi(/6/8!/4/10)');
  });

  test.it('flushPositionSave 分页模式优先用当前可视区域生成恢复锚点', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    const positionCalls = [];
    const originalSavePosition = EpubStorage.savePosition;
    const originalSetTimeout = global.setTimeout;
    let scheduledFn = null;
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    EpubStorage.savePosition = async (...args) => {
      positionCalls.push(args);
    };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-visible-anchor',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0.1,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.653; }
        },
        navigation: { toc: [] }
      },
      rendition: {
        getContents() {
          return [createVisibleCfiContent(
            'epubcfi(/6/22!/4/180/1:0)',
            'epubcfi(/6/22!/4/180/1:1)',
            'epubcfi(/6/22!/4/188/1:3)'
          )];
        },
        currentLocation() {
          return {
            start: {
              index: 10,
              cfi: 'epubcfi(/6/22!/4/180/1:0)',
              href: 'Text/chapter07.xhtml',
              displayed: { page: 8, total: 10 }
            }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated(state.rendition.currentLocation());
    scheduledFn();
    await Promise.resolve();

    assert.equal(state.currentStableLocator.sourceCfi, 'epubcfi(/6/22!/4/180/1:0)');
    assert.equal(state.currentStableLocator.restoreCfi, undefined);

    await persistence.flushPositionSave();
    global.setTimeout = originalSetTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(state.currentStableLocator.sourceCfi, 'epubcfi(/6/22!/4/180/1:0)');
    assert.equal(state.currentStableLocator.restoreCfi, 'epubcfi(/6/22!/4/188/1:3)');
    assert.equal(positionCalls[1][3].restoreCfi, 'epubcfi(/6/22!/4/188/1:3)');
  });

  test.it('flushPositionSave 关闭/刷新前保存 start.cfi，并重建 locator.restoreCfi', async () => {
    const state = {
      posTimer: null,
      currentBookId: 'book-flush-sample',
      currentStableCfi: 'epubcfi(/6/6!/4/2)',
      lastPercent: 20,
      currentStableLocator: null,
      isRestoringPosition: false,
      isResizing: false,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi(cfi) {
            if (cfi === 'epubcfi(/6/8!/4/2)') return 0.30;
            if (cfi === 'epubcfi(/6/8!/4/10)') return 0.90;
            return 0;
          }
        }
      },
      rendition: {
        getContents() {
          return [createNudgedCfiContent('epubcfi(/6/8!/4/2)', 'epubcfi(/6/8!/4/10)')];
        },
        currentLocation() {
          return {
            start: {
              index: 3,
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'chapter.xhtml',
              displayed: { page: 5, total: 12 }
            },
            end: {
              index: 3,
              cfi: 'epubcfi(/6/8!/4/20)',
              href: 'chapter.xhtml',
              displayed: { page: 5, total: 12 }
            }
          };
        }
      }
    };
    const originalClearTimeout = global.clearTimeout;
    const originalSavePosition = EpubStorage.savePosition;
    const saves = [];

    global.clearTimeout = () => {};
    EpubStorage.savePosition = async (...args) => {
      saves.push(args);
    };

    const persistence = ReaderPersistence.createReaderPersistence({ state, ui: { updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} } });
    await persistence.flushPositionSave();

    global.clearTimeout = originalClearTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(state.currentStableCfi, 'epubcfi(/6/8!/4/2)');
    assert.equal(state.lastPercent, 30);
    assert.equal(state.currentStableLocator.page, 5);
    assert.equal(state.currentStableLocator.sourceCfi, 'epubcfi(/6/8!/4/2)');
    assert.equal(state.currentStableLocator.restoreCfi, 'epubcfi(/6/8!/4/10)');
    assert.deepEqual(saves, [[
      'book-flush-sample',
      'epubcfi(/6/8!/4/2)',
      30,
      state.currentStableLocator,
      state.currentStableObservedAt
    ]]);
  });

  test.it('flushPositionSave 有待写入翻页位置时不重新采样旧 currentLocation 覆盖', async () => {
    const newLocator = {
      strategy: 'epubjs-displayed-page-v1',
      layout: 'paginated',
      href: 'new.xhtml',
      index: 8,
      page: 9,
      total: 12,
      sourceCfi: 'epubcfi(/6/20!/4/2)',
      restoreCfi: 'epubcfi(/6/20!/4/3)',
      prefsSignature: {
        layout: 'paginated',
        fontSize: 18,
        lineHeight: 1.8,
        fontFamily: '',
        paragraphIndent: true,
        spread: 'auto'
      }
    };
    const state = {
      posTimer: 9,
      currentBookId: 'book-flush-pending',
      currentStableCfi: 'epubcfi(/6/20!/4/2)',
      lastPercent: 70,
      currentStableLocator: newLocator,
      isRestoringPosition: false,
      isResizing: false,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi(cfi) {
            return cfi === 'epubcfi(/6/8!/4/2)' ? 30 : 70;
          }
        }
      },
      rendition: {
        getContents() {
          return [createNudgedCfiContent('epubcfi(/6/8!/4/2)', 'epubcfi(/6/8!/4/3)')];
        },
        currentLocation() {
          return {
            start: {
              index: 1,
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'old.xhtml',
              displayed: { page: 3, total: 12 }
            }
          };
        }
      }
    };
    const originalClearTimeout = global.clearTimeout;
    const originalSavePosition = EpubStorage.savePosition;
    const saves = [];

    global.clearTimeout = () => {};
    EpubStorage.savePosition = async (...args) => { saves.push(args); };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });
    await persistence.flushPositionSave();

    global.clearTimeout = originalClearTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(state.currentStableCfi, 'epubcfi(/6/20!/4/2)');
    assert.equal(state.currentStableLocator.href, 'new.xhtml');
    assert.deepEqual(saves, [[
      'book-flush-pending',
      'epubcfi(/6/20!/4/2)',
      70,
      newLocator
    ]]);
  });

  test.it('分页页内锚点不可用时安全降级保存 start.cfi', async () => {
    const state = {
      posTimer: null,
      currentBookId: 'book-inner-anchor-fallback',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0,
      sessionStart: null,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.30; }
        },
        navigation: { toc: [] }
      },
      rendition: {
        getContents() {
          return [{
            document: {
              defaultView: { innerWidth: 800, innerHeight: 600 },
              caretRangeFromPoint() { return null; },
              elementFromPoint() { return null; }
            },
            cfiFromRange() { return ''; },
            cfiFromNode() { return ''; }
          }];
        },
        currentLocation() {
          return {
            start: {
              index: 3,
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'chapter.xhtml',
              displayed: { page: 5, total: 12 }
            }
          };
        }
      }
    };
    const originalSavePosition = EpubStorage.savePosition;
    const originalSetTimeout = global.setTimeout;
    let scheduledFn = null;
    const saves = [];
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    EpubStorage.savePosition = async (...args) => { saves.push(args); };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated(state.rendition.currentLocation());
    scheduledFn();
    await Promise.resolve();

    global.setTimeout = originalSetTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(state.currentStableCfi, 'epubcfi(/6/8!/4/2)');
    assert.equal(saves[0][1], 'epubcfi(/6/8!/4/2)');
  });

  test.it('flushPositionSave 在恢复锚点保护期不使用 currentLocation 漂移 CFI 覆盖', async () => {
    const savedLocator = {
      strategy: 'epubjs-displayed-page-v1',
      layout: 'paginated',
      href: 'chapter.xhtml',
      index: 3,
      page: 5,
      total: 12
    };
    const state = {
      posTimer: 9,
      currentBookId: 'book-restore-refresh',
      currentStableCfi: 'epubcfi(/6/10!/4/20)',
      lastPercent: 42,
      currentStableLocator: savedLocator,
      isRestoreAnchorProtected: true,
      isRestoringPosition: false,
      isResizing: false,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.38; }
        }
      },
      rendition: {
        currentLocation() {
          return {
            start: {
              index: 3,
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'chapter.xhtml',
              displayed: { page: 4, total: 12 }
            }
          };
        }
      }
    };
    const originalClearTimeout = global.clearTimeout;
    const originalSavePosition = EpubStorage.savePosition;
    const saves = [];

    global.clearTimeout = () => {};
    EpubStorage.savePosition = async (...args) => {
      saves.push(args);
    };

    const persistence = ReaderPersistence.createReaderPersistence({ state, ui: {} });
    await persistence.flushPositionSave();

    global.clearTimeout = originalClearTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(state.currentStableCfi, 'epubcfi(/6/10!/4/20)');
    assert.equal(state.lastPercent, 42);
    assert.deepEqual(saves, [[
      'book-restore-refresh',
      'epubcfi(/6/10!/4/20)',
      42,
      savedLocator
    ]]);
  });

  test.it('onRelocated 在恢复锚点保护期只更新 UI，不落盘漂移 CFI', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    const positionCalls = [];
    const progressCalls = [];
    const originalSavePosition = EpubStorage.savePosition;
    EpubStorage.savePosition = async (...args) => { positionCalls.push(args); };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      isRestoreAnchorProtected: true,
      currentBookId: 'book-restore-relocated',
      currentStableCfi: 'epubcfi(/6/10!/4/20)',
      lastPercent: 42,
      lastProgress: 0.42,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.38; }
        },
        navigation: { toc: [] }
      },
      rendition: {
        currentLocation() {
          return {
            start: {
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'chapter.xhtml',
              displayed: { page: 4, total: 12 }
            }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateProgress(percent) { progressCalls.push(percent); },
        updateChapterTitle() {},
        updateBookmarkButtonState() {},
        updateReadingStatsText() {}
      }
    });

    persistence.onRelocated({
      start: {
        cfi: 'epubcfi(/6/8!/4/2)',
        href: 'chapter.xhtml',
        displayed: { page: 4, total: 12 }
      }
    });
    await Promise.resolve();

    EpubStorage.savePosition = originalSavePosition;

    assert.deepEqual(progressCalls, [38]);
    assert.equal(state.currentStableCfi, 'epubcfi(/6/10!/4/20)');
    assert.equal(state.lastPercent, 42);
    assert.deepEqual(positionCalls, []);
  });

  test.it('onRelocated 在 scrolled 模式保存 start.cfi locator 且不依赖 displayed page 校正', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    const positionCalls = [];
    const originalSavePosition = EpubStorage.savePosition;
    const originalSetTimeout = global.setTimeout;
    let scheduledFn = null;
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    EpubStorage.savePosition = async (...args) => { positionCalls.push(args); };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-scrolled-anchor',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0.1,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'scrolled' },
      book: {
        locations: { length: () => 100, percentageFromCfi: () => 0.45 },
        navigation: { toc: [] }
      },
      rendition: { currentLocation() { return null; } }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated({
      start: { index: 4, cfi: 'epubcfi(/6/12!/4/2)', href: 'chapter.xhtml' },
      end: { index: 4, cfi: 'epubcfi(/6/12!/4/80)', href: 'chapter.xhtml' }
    });
    scheduledFn();
    await Promise.resolve();

    global.setTimeout = originalSetTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(state.currentStableCfi, 'epubcfi(/6/12!/4/2)');
    assert.equal(state.currentStableLocator.layout, 'scrolled');
    assert.equal(state.currentStableLocator.page, null);
    assert.deepEqual(positionCalls, [[
      'book-scrolled-anchor',
      'epubcfi(/6/12!/4/2)',
      45,
      state.currentStableLocator,
      state.currentStableObservedAt
    ]]);
  });

  test.it('updateReadingStats 在索引未就绪时显示 ETA 降级文案', () => {
    const { document } = createMockDocument(['progress-time', 'progress-location']);
    global.document = document;

    const locationStatusCalls = [];
    let statsText = '';
    const state = {
      activeReadingSeconds: 45,
      locationsStatus: 'pending',
      book: {
        locations: {
          length: () => 0
        }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/2)' } };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateChapterTitle() {}, updateBookmarkButtonState() {},
        updateReadingStatsText(text) { statsText = text; },
        setLocationIndexStatus(status, detail) {
          locationStatusCalls.push([status, detail]);
        }
      }
    });

    persistence.updateReadingStats();

    assert.match(statsText, /阅读时长: 45秒 \| 阅读速度: 估算中 \| 预计剩余: --/);
    assert.deepEqual(locationStatusCalls, [['pending', '阅读定位索引生成中']]);
  });

  test.it('updateReadingStats 在索引失败时保留阅读并显示失败状态', () => {
    const { document } = createMockDocument(['progress-time', 'progress-location']);
    global.document = document;

    const locationStatusCalls = [];
    const state = {
      activeReadingSeconds: 90,
      locationsStatus: 'failed',
      contentUnitStatus: 'failed',
      book: {
        locations: {
          length: () => 0
        }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/3)' } };
        }
      }
    };

    let statsText = '';
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateChapterTitle() {}, updateBookmarkButtonState() {},
        updateReadingStatsText(text) { statsText = text; },
        setLocationIndexStatus(status, detail) {
          locationStatusCalls.push([status, detail]);
        }
      }
    });

    persistence.updateReadingStats();

    assert.match(statsText, /阅读时长: 1分钟 \| 阅读速度: -- \| 预计剩余: --/);
    assert.deepEqual(locationStatusCalls, [['failed', '阅读定位索引不可用']]);
  });

  test.it('updateReadingStats 展示本书历史平均字速', () => {
    let statsText = '';
    const state = {
      activeReadingSeconds: 600,
      locationsStatus: 'ready',
      contentUnitStatus: 'ready',
      cachedSpeed: {
        sampledSeconds: 600,
        sampledProgress: 0.2,
        contentUnitCount: 10000,
        contentUnitVersion: 1
      },
      sessionStart: null,
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi: () => 0.25
        }
      },
      rendition: {
        currentLocation() { return { start: { cfi: 'epubcfi(/6/5)' } }; }
      }
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateReadingStatsText(text) { statsText = text; }
      }
    });

    persistence.updateReadingStats();

    assert.match(statsText, /阅读速度: 200字\/分钟/);
    assert.match(statsText, /预计剩余: 38分钟/);
  });

  test.it('visibilitychange 在隐藏时 flush 位置、时长和速度会话，在重新可见时重置起点', async () => {
    const { document } = createMockDocument();
    global.document = document;

    const bundleCalls = [];
    const positionCalls = [];
    const originalFlushSessionBundle = EpubStorage.flushSessionBundle;
    const originalSavePosition = EpubStorage.savePosition;
    EpubStorage.flushSessionBundle = async (bId, bundle) => {
      bundleCalls.push([bId, bundle]);
      return { time: 120, speed: { sampledSeconds: 160, sampledProgress: 0.15 } };
    };
    EpubStorage.savePosition = async (...args) => {
      positionCalls.push(args);
    };

    const state = {
      readingTimer: null,
      posTimer: null,
      currentBookId: 'book-4',
      currentStableCfi: 'epubcfi(/6/8)',
      lastPercent: 88.8,
      activeReadingSeconds: 120,
      pendingReadingSeconds: 20,
      sessionStart: { progress: 0.4, timestamp: Date.now() - 60_000 },
      lastProgress: 0.5,
      cachedSpeed: { sampledSeconds: 100, sampledProgress: 0.05 },
      isBookLoaded: true
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateProgress() {},
        updateReadingStats() {}
      }
    });

    persistence.mount();
    document.hidden = true;
    document.dispatchEvent('visibilitychange');
    await state.lastReadingTimeSave;
    document.hidden = false;
    document.dispatchEvent('visibilitychange');
    persistence.unmount();

    EpubStorage.flushSessionBundle = originalFlushSessionBundle;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(bundleCalls.length, 1, '隐藏时应触发一次 flushSessionBundle');
    assert.equal(bundleCalls[0][0], 'book-4');
    assert.equal(bundleCalls[0][1].pos.cfi, 'epubcfi(/6/8)');
    assert.equal(bundleCalls[0][1].readingSeconds, 20);
    assert.ok(bundleCalls[0][1].speedSample.sampledSeconds > 0);
    assert.equal(state.pendingReadingSeconds, 0);
    assert.equal(state.sessionStart.progress, 0.5);
  });

  test.it('页面在 0% 位置重新可见时也会重启速度会话', () => {
    const { document } = createMockDocument();
    global.document = document;

    const state = {
      readingTimer: null,
      posTimer: null,
      currentBookId: 'book-speed-at-start',
      currentStableCfi: null,
      activeReadingSeconds: 5,
      sessionStart: { progress: 0, timestamp: Date.now() - 5_000 },
      lastProgress: 0,
      cachedSpeed: { sampledSeconds: 0, sampledProgress: 0 },
      isBookLoaded: true
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateReadingStatsText() {} }
    });

    persistence.mount();
    document.hidden = true;
    document.dispatchEvent('visibilitychange');
    assert.equal(state.sessionStart, null);

    document.hidden = false;
    document.dispatchEvent('visibilitychange');
    persistence.unmount();

    assert.equal(state.sessionStart.progress, 0);
    assert.ok(Number.isFinite(state.sessionStart.timestamp));
  });

  test.it('迟到的速度保存不得清除页面重新可见后建立的新会话', async () => {
    let releaseSpeedSave;
    const originalAddReadingSpeedSample = EpubStorage.addReadingSpeedSample;
    EpubStorage.addReadingSpeedSample = async () => {
      await new Promise((resolve) => { releaseSpeedSave = resolve; });
      return { sampledSeconds: 60, sampledProgress: 0.1 };
    };

    const state = {
      currentBookId: 'book-speed-race',
      isBookLoaded: true,
      sessionStart: { progress: 0.2, timestamp: Date.now() - 60_000 },
      lastProgress: 0.3,
      cachedSpeed: { sampledSeconds: 0, sampledProgress: 0 }
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateReadingStatsText() {} }
    });

    try {
      const flush = persistence.flushSpeedSession(null);
      await Promise.resolve();
      state.sessionStart = { progress: 0.3, timestamp: Date.now() };
      releaseSpeedSave();
      await flush;
    } finally {
      EpubStorage.addReadingSpeedSample = originalAddReadingSpeedSample;
    }

    assert.equal(state.sessionStart.progress, 0.3);
  });

  test.it('visibilitychange 阅读时长保存失败只记录告警', async () => {
    const { document } = createMockDocument();
    global.document = document;

    const originalFlushSessionBundle = EpubStorage.flushSessionBundle;
    const originalWarn = console.warn;
    const warnings = [];

    EpubStorage.flushSessionBundle = async () => {
      throw new Error('time failed');
    };
    console.warn = (...args) => warnings.push(args);

    const state = {
      readingTimer: null,
      posTimer: null,
      currentBookId: 'book-time-fail',
      currentStableCfi: 'epubcfi(/6/8)',
      lastPercent: 88.8,
      activeReadingSeconds: 120,
      pendingReadingSeconds: 10,
      sessionStart: null,
      lastProgress: 0,
      isBookLoaded: true
    };

    try {
      const persistence = ReaderPersistence.createReaderPersistence({
        state,
        ui: { updateProgress() {}, updateReadingStats() {} }
      });

      persistence.mount();
      document.hidden = true;
      document.dispatchEvent('visibilitychange');
      await state.lastReadingTimeSave;
      persistence.unmount();
    } finally {
      EpubStorage.flushSessionBundle = originalFlushSessionBundle;
      console.warn = originalWarn;
    }

    assert.match(String(warnings[0]?.[0] || ''), /flush session bundle failed/);
    assert.equal(state.pendingReadingSeconds, 10, '失败批次应退回待提交秒数');
  });

  test.it('onRelocated 正常阅读时优先使用 relocated 事件位置，避免 currentLocation 旧值回滚', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    const positionCalls = [];
    const originalSavePosition = EpubStorage.savePosition;
    const originalSetTimeout = global.setTimeout;
    let scheduledFn = null;
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    EpubStorage.savePosition = async (...args) => { positionCalls.push(args); };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-resample',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.50; }
        },
        navigation: { toc: [] }
      },
      rendition: {
        currentLocation() {
          return {
            start: { cfi: 'epubcfi(/6/8)', href: 'ch1.xhtml' },
            end: { cfi: 'epubcfi(/6/10)', href: 'ch1.xhtml' }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    // relocated 事件已经是新页，currentLocation() 在同一 tick 内仍可能返回旧页
    persistence.onRelocated({
      start: {
        cfi: 'epubcfi(/6/10)',
        href: 'ch2.xhtml',
        displayed: { page: 4, total: 12 }
      },
      end: {
        cfi: 'epubcfi(/6/12)',
        href: 'ch2.xhtml',
        displayed: { page: 4, total: 12 }
      }
    });
    scheduledFn();
    await Promise.resolve();

    global.setTimeout = originalSetTimeout;
    EpubStorage.savePosition = originalSavePosition;

    // 应使用 relocated 事件 CFI，而非 currentLocation() 的旧 CFI
    assert.equal(state.currentStableCfi, 'epubcfi(/6/10)');
    assert.equal(state.currentStableLocator.href, 'ch2.xhtml');
    assert.equal(state.currentStableLocator.page, 4);
    assert.equal(positionCalls.length, 1);
    assert.equal(positionCalls[0][1], 'epubcfi(/6/10)');
    assert.equal(positionCalls[0][3].href, 'ch2.xhtml');
  });

  test.it('onRelocated currentLocation 旧值不覆盖 relocated 事件 locator 与恢复锚点', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    const positionCalls = [];
    const originalSavePosition = EpubStorage.savePosition;
    const originalSetTimeout = global.setTimeout;
    let scheduledFn = null;
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    EpubStorage.savePosition = async (...args) => { positionCalls.push(args); };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-resample-inner-anchor',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.50; }
        },
        navigation: { toc: [] }
      },
      rendition: {
        getContents() {
          return [
            createNudgedCfiContent('epubcfi(/6/8!/4/2)', 'epubcfi(/6/8!/4/12)'),
            createNudgedCfiContent('epubcfi(/6/10!/4/2)', 'epubcfi(/6/10!/4/12)')
          ];
        },
        currentLocation() {
          return {
            start: {
              index: 1,
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'ch1.xhtml',
              displayed: { page: 5, total: 12 }
            }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated({
      start: {
        index: 2,
        cfi: 'epubcfi(/6/10!/4/2)',
        href: 'ch2.xhtml',
        displayed: { page: 6, total: 12 }
      }
    });
    await Promise.resolve();

    assert.equal(state.currentStableCfi, 'epubcfi(/6/10!/4/2)');
    assert.equal(state.currentStableLocator.href, 'ch2.xhtml');
    assert.equal(state.currentStableLocator.index, 2);
    assert.equal(state.currentStableLocator.page, 6);
    assert.equal(state.currentStableLocator.restoreCfi, undefined);
    assert.equal(positionCalls.length, 0, '500ms 防抖期内不应立即落盘');

    await persistence.flushPositionSave();
    global.setTimeout = originalSetTimeout;
    EpubStorage.savePosition = originalSavePosition;
    assert.equal(positionCalls[0][1], 'epubcfi(/6/10!/4/2)');
    assert.equal(positionCalls[0][3].href, 'ch2.xhtml');
    assert.equal(state.currentStableLocator.restoreCfi, 'epubcfi(/6/10!/4/12)');
  });

  test.it('onRelocated CFI 未变但 locator 或百分比变化时仍保存最新位置并在 flush 时采样恢复锚点', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    const positionCalls = [];
    const originalSavePosition = EpubStorage.savePosition;
    const originalSetTimeout = global.setTimeout;
    let scheduledFn = null;
    global.setTimeout = (fn) => { scheduledFn = fn; return 1; };
    EpubStorage.savePosition = async (...args) => { positionCalls.push(args); };

    const oldLocator = {
      strategy: 'epubjs-displayed-page-v1',
      layout: 'paginated',
      href: 'ch.xhtml',
      index: 2,
      page: 4,
      total: 12,
      sourceCfi: 'epubcfi(/6/10!/4/2)',
      restoreCfi: 'epubcfi(/6/10!/4/3)',
      prefsSignature: {
        layout: 'paginated',
        fontSize: 18,
        lineHeight: 1.8,
        fontFamily: '',
        paragraphIndent: true,
        spread: 'auto'
      }
    };
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-same-cfi-new-page',
      currentStableCfi: 'epubcfi(/6/10!/4/2)',
      currentStableLocator: oldLocator,
      lastPercent: 29,
      lastProgress: 0.29,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.30; }
        },
        navigation: { toc: [] }
      },
      rendition: {
        getContents() {
          return [createNudgedCfiContent('epubcfi(/6/10!/4/2)', 'epubcfi(/6/10!/4/12)')];
        },
        currentLocation() {
          return {
            start: {
              index: 2,
              cfi: 'epubcfi(/6/10!/4/2)',
              href: 'ch.xhtml',
              displayed: { page: 5, total: 12 }
            }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated(state.rendition.currentLocation());
    scheduledFn();
    await Promise.resolve();

    assert.equal(state.currentStableCfi, 'epubcfi(/6/10!/4/2)');
    assert.equal(state.lastPercent, 30);
    assert.equal(state.currentStableLocator.page, 5);
    assert.equal(state.currentStableLocator.sourceCfi, 'epubcfi(/6/10!/4/2)');
    assert.equal(state.currentStableLocator.restoreCfi, undefined);

    await persistence.flushPositionSave();
    global.setTimeout = originalSetTimeout;
    EpubStorage.savePosition = originalSavePosition;

    assert.equal(state.currentStableLocator.restoreCfi, 'epubcfi(/6/10!/4/12)');
    assert.deepEqual(positionCalls[1], [
      'book-same-cfi-new-page',
      'epubcfi(/6/10!/4/2)',
      30,
      state.currentStableLocator,
      state.currentStableObservedAt
    ]);
  });

  test.it('CFI 未变时不触发 savePosition', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    const positionCalls = [];
    const originalSavePosition = EpubStorage.savePosition;
    EpubStorage.savePosition = async (...args) => { positionCalls.push(args); };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-nodup',
      currentStableCfi: 'epubcfi(/6/10)',
      currentStableLocator: {
        strategy: 'epubjs-displayed-page-v1',
        layout: 'paginated',
        href: 'ch2.xhtml',
        index: null,
        page: null,
        total: null,
        sourceCfi: 'epubcfi(/6/10)',
        prefsSignature: {
          layout: 'paginated',
          fontSize: 18,
          lineHeight: 1.8,
          fontFamily: '',
          paragraphIndent: true,
          spread: 'auto'
        }
      },
      lastPercent: 50,
      lastProgress: 0.5,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.50; }
        },
        navigation: { toc: [] }
      },
      rendition: {
        currentLocation() {
          return {
            start: { cfi: 'epubcfi(/6/10)', href: 'ch2.xhtml' },
            end: { cfi: 'epubcfi(/6/12)', href: 'ch2.xhtml' }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    // relocated 事件参数 CFI 与 currentLocation().start.cfi 相同
    persistence.onRelocated({
      start: { cfi: 'epubcfi(/6/10)', href: 'ch2.xhtml' },
      end: { cfi: 'epubcfi(/6/12)', href: 'ch2.xhtml' }
    });
    await Promise.resolve();

    EpubStorage.savePosition = originalSavePosition;

    // CFI 未变，不应触发 savePosition
    assert.equal(positionCalls.length, 0);
    assert.equal(state.currentStableCfi, 'epubcfi(/6/10)');
  });

  test.it('beforeunload 兜底 flush 位置、时长与速度', async () => {
    const { document } = createMockDocument([]);
    const origDoc = global.document;
    global.document = document;

    // Mock window.addEventListener/removeEventListener
    const origWindowAddEventListener = global.window?.addEventListener;
    const origWindowRemoveEventListener = global.window?.removeEventListener;
    const beforeunloadHandlers = [];
    if (!global.window) global.window = global;
    global.window.addEventListener = (type, handler) => {
      if (type === 'beforeunload') beforeunloadHandlers.push(handler);
    };
    global.window.removeEventListener = (type, handler) => {
      if (type === 'beforeunload') {
        const idx = beforeunloadHandlers.indexOf(handler);
        if (idx >= 0) beforeunloadHandlers.splice(idx, 1);
      }
    };

    // Mock EpubStorage writes to detect lifecycle flush calls
    const bundleCalls = [];
    const origFlushSessionBundle = EpubStorage.flushSessionBundle;
    const origSavePosition = EpubStorage.savePosition;
    EpubStorage.flushSessionBundle = async (bId, bundle) => {
      bundleCalls.push([bId, bundle]);
      return { time: 90, speed: { sampledSeconds: 60, sampledProgress: 0.1 } };
    };
    EpubStorage.savePosition = async () => {};

    const state = {
      isBookLoaded: true,
      currentBookId: 'book-beforeunload',
      currentStableCfi: 'epubcfi(/6/5)',
      lastPercent: 25,
      activeReadingSeconds: 90,
      pendingReadingSeconds: 15,
      sessionStart: { progress: 0.1, timestamp: Date.now() - 60_000 },
      lastProgress: 0.2,
      cachedSpeed: { sampledSeconds: 0, sampledProgress: 0 },
      lastPositionSave: null,
      posTimer: null
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.mount();

    // 模拟 beforeunload 事件
    beforeunloadHandlers.forEach((h) => h());
    await state.lastReadingTimeSave;

    persistence.unmount();
    global.document = origDoc;
    if (origWindowAddEventListener) global.window.addEventListener = origWindowAddEventListener;
    if (origWindowRemoveEventListener) global.window.removeEventListener = origWindowRemoveEventListener;
    EpubStorage.flushSessionBundle = origFlushSessionBundle;
    EpubStorage.savePosition = origSavePosition;

    assert.equal(bundleCalls.length, 1, 'beforeunload 应触发 flushSessionBundle');
    assert.equal(bundleCalls[0][0], 'book-beforeunload');
    assert.equal(bundleCalls[0][1].pos.cfi, 'epubcfi(/6/5)');
    assert.equal(bundleCalls[0][1].readingSeconds, 15);
    assert.ok(bundleCalls[0][1].speedSample.sampledSeconds > 0);
  });

  test.it('mount 只注册生命周期监听，不提前启动阅读计时器', () => {
    const { document } = createMockDocument([]);
    global.document = document;
    const originalSetInterval = global.setInterval;
    const intervalCalls = [];

    global.setInterval = (...args) => {
      intervalCalls.push(args);
      return 1;
    };

    const state = { readingTimer: null, posTimer: null };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.mount();
    persistence.unmount();
    global.setInterval = originalSetInterval;

    assert.equal(intervalCalls.length, 0);
    assert.equal(state.readingTimer, null);
  });

  // ── 架构约束：persistence 层不直接操作 DOM ─────────────────────────────────

  test.it('reader-persistence.js 源码不包含直接 DOM 操作（document.getElementById / textContent / classList）', () => {
    const fs = require('fs');
    const src = fs.readFileSync('src/reader/reader-persistence.js', 'utf8');

    // 不应出现 document.getElementById 或直接 textContent/classList 赋值
    assert.ok(!src.includes('document.getElementById'), 'persistence 不应调用 document.getElementById');
    assert.ok(!src.includes('.textContent'), 'persistence 不应直接操作 .textContent');
    assert.ok(!src.includes('.classList'), 'persistence 不应直接操作 .classList');
    assert.ok(!src.includes('style.display'), 'persistence 不应直接操作 style.display');
  });

  test.it('reader-persistence.js onRelocated 通过 ui 委托章节标题更新', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return false; } };

    let chapterTitleArg = null;
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-ui-delegate',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: { length: () => 0 },
        navigation: { toc: [{ href: 'ch1.xhtml', label: ' 第一章 ' }] }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/2)', href: 'ch1.xhtml' } };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateProgress() {},
        updateReadingStats() {},
        updateChapterTitle(title) { chapterTitleArg = title; },
        updateBookmarkButtonState() {},
        updateReadingStatsText() {}
      }
    });

    persistence.onRelocated({ start: { cfi: 'epubcfi(/6/2)', href: 'ch1.xhtml' } });
    clearTimeout(state.posTimer);
    await Promise.resolve();

    // 章节标题应通过 ui.updateChapterTitle 更新，而非直接操作 DOM
    assert.equal(chapterTitleArg, '第一章');
    // DOM 元素不应被直接修改
    assert.equal(document.getElementById('chapter-title').textContent, '', 'chapter-title 不应被 persistence 直接修改');
  });

  test.it('reader-persistence.js onRelocated 通过 ui 委托书签按钮状态更新', async () => {
    const { document } = createMockDocument(['btn-bookmark']);
    global.document = document;
    global.Bookmarks = { async isBookmarked() { return true; } };

    let bookmarkArg = null;
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-bookmark-delegate',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: { length: () => 0 },
        navigation: { toc: [] }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/2)', href: 'ch.xhtml' } };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateProgress() {},
        updateReadingStats() {},
        updateChapterTitle() {},
        updateBookmarkButtonState(isBookmarked) { bookmarkArg = isBookmarked; },
        updateReadingStatsText() {}
      }
    });

    persistence.onRelocated({ start: { cfi: 'epubcfi(/6/2)', href: 'ch.xhtml' } });
    clearTimeout(state.posTimer);
    await Promise.resolve();

    // 书签状态应通过 ui.updateBookmarkButtonState 更新
    assert.equal(bookmarkArg, true);
    // DOM 的 classList 不应被 persistence 直接修改
    assert.ok(!document.getElementById('btn-bookmark').classList.contains('active'),
      'btn-bookmark 不应被 persistence 直接修改');
  });

  test.it('reader-persistence.js updateReadingStats 通过 ui 委托统计文本更新', () => {
    const { document } = createMockDocument(['progress-time']);
    global.document = document;

    let statsTextArg = null;
    const state = {
      activeReadingSeconds: 120,
      locationsStatus: 'ready',
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi() { return 0.25; }
        }
      },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/5)' } };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateChapterTitle() {},
        updateBookmarkButtonState() {},
        updateReadingStatsText(text) { statsTextArg = text; }
      }
    });

    persistence.updateReadingStats();

    // 统计文本应通过 ui.updateReadingStatsText 更新
    assert.ok(statsTextArg !== null, 'updateReadingStatsText 应被调用');
    assert.ok(statsTextArg.includes('阅读时长'), '统计文本应包含阅读时长');
    // DOM 元素不应被直接修改
    assert.equal(document.getElementById('progress-time').textContent, '',
      'progress-time 不应被 persistence 直接修改');
  });

  test.it('onRelocated 翻页过程中不调用 caretRangeFromPoint 强制重排', async () => {
    let caretCallCount = 0;
    const docMock = {
      defaultView: { innerWidth: 800, innerHeight: 600 },
      body: {},
      documentElement: {},
      caretRangeFromPoint() {
        caretCallCount++;
        return null;
      }
    };
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-no-reflow',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0.1,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: { locations: { length: () => 100, percentageFromCfi() { return 0.5; } }, navigation: { toc: [] } },
      rendition: {
        currentLocation() { return { start: { cfi: 'epubcfi(/6/4!/4/2)' } }; },
        getContents() {
          return [{ document: docMock, cfiFromRange() { return null; } }];
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated({
      start: { index: 1, cfi: 'epubcfi(/6/4!/4/2)', href: 'ch1.xhtml', displayed: { page: 2, total: 5 } }
    });
    clearTimeout(state.posTimer);
    await Promise.resolve();

    assert.equal(caretCallCount, 0, 'onRelocated 不应在翻页热路径上触发 caretRangeFromPoint');
    assert.equal(state.currentStableCfi, 'epubcfi(/6/4!/4/2)');
    assert.equal(state.currentStableLocator.page, 2);
  });

  test.it('flushPositionSave 第二次采样命中 _anchorCfiCache 缓存', async () => {
    let caretCallCount = 0;
    let targetNode = { nodeType: 3, data: 'cached text' };
    const docMock = {
      defaultView: { innerWidth: 800, innerHeight: 600 },
      body: {},
      documentElement: {},
      createRange() {
        return { startContainer: targetNode, startOffset: 0, setStart() {}, collapse() {} };
      },
      caretRangeFromPoint(x, y) {
        caretCallCount++;
        const range = docMock.createRange();
        return range;
      }
    };
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-cache-test',
      currentStableCfi: 'epubcfi(/6/4!/4/2)',
      currentStableLocator: {
        strategy: 'epubjs-displayed-page-v1',
        layout: 'paginated',
        sourceCfi: 'epubcfi(/6/4!/4/2)',
        href: 'ch1.xhtml',
        page: 2,
        total: 5
      },
      lastPercent: 50,
      prefs: { layout: 'paginated' },
      book: { locations: { length: () => 100, percentageFromCfi() { return 0.5; } } },
      rendition: {
        getContents() {
          return [{
            document: docMock,
            cfiFromRange() { return 'epubcfi(/6/4!/4/10)'; }
          }];
        },
        currentLocation() {
          return {
            start: { index: 1, cfi: 'epubcfi(/6/4!/4/2)', href: 'ch1.xhtml', displayed: { page: 2, total: 5 } }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    // 首次 flush：触发采样
    await persistence.flushPositionSave();
    assert.equal(state.currentStableLocator.restoreCfi, 'epubcfi(/6/4!/4/10)');
    const firstCaretCalls = caretCallCount;
    assert.ok(firstCaretCalls > 0, '首次采样应调用 caretRangeFromPoint');

    // 同一位置第二次 flush：命中缓存
    await persistence.flushPositionSave();
    assert.equal(caretCallCount, firstCaretCalls, '第二次采样应直接命中缓存，不增加 caretRangeFromPoint 调用');
  });

  test.it('onRelocated 当 eventPosition.cfi 存在时优先采用 eventPosition.cfi', async () => {
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-lazy-loc',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0.1,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: { locations: { length: () => 100, percentageFromCfi() { return 0.5; } }, navigation: { toc: [] } },
      rendition: {
        currentLocation() {
          return { start: { cfi: 'epubcfi(/6/99-stale)' } };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated({
      start: { index: 1, cfi: 'epubcfi(/6/4!/4/2)', href: 'ch1.xhtml', displayed: { page: 2, total: 5 } }
    });
    clearTimeout(state.posTimer);
    await Promise.resolve();

    assert.equal(state.currentStableCfi, 'epubcfi(/6/4!/4/2)', '应优先采用 eventPosition.cfi 而非 currentLocation 读出的旧 CFI');
  });

  test.it('flushSessionBundle 聚合原子写入位置、阅读秒数与速度样本', async () => {
    const bookId = 'book-bundle-persist-test';
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: bookId,
      currentStableCfi: 'epubcfi(/6/10!/4/2)',
      currentStableLocator: { version: 'epubjs-displayed-page-v1', displayedPage: 1 },
      lastPercent: 25.5,
      lastProgress: 0.255,
      sessionStart: { progress: 0.1, timestamp: Date.now() - 60000 }, // 60s ago, delta=0.155
      isBookLoaded: true,
      pendingReadingSeconds: 40,
      activeReadingSeconds: 100,
      cachedSpeed: { sampledSeconds: 50, sampledProgress: 0.1 },
      prefs: { layout: 'paginated' },
      book: { locations: { length: () => 100 }, navigation: { toc: [] } },
      rendition: { currentLocation() { return { start: { cfi: 'epubcfi(/6/10!/4/2)' } }; } }
    };

    let bundlePayload = null;
    const originalFlush = EpubStorage.flushSessionBundle;
    EpubStorage.flushSessionBundle = async (bId, bundle) => {
      bundlePayload = { bookId: bId, bundle };
      return {
        pos: bundle.pos,
        time: 140,
        speed: { sampledSeconds: 110, sampledProgress: 0.255 }
      };
    };

    try {
      const persistence = ReaderPersistence.createReaderPersistence({
        state,
        ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
      });

      await persistence.flushSessionBundle();

      assert.ok(bundlePayload, 'EpubStorage.flushSessionBundle 应被调用');
      assert.equal(bundlePayload.bookId, bookId);
      assert.equal(bundlePayload.bundle.pos.cfi, 'epubcfi(/6/10!/4/2)');
      assert.equal(bundlePayload.bundle.readingSeconds, 40);
      assert.ok(bundlePayload.bundle.speedSample.sampledSeconds > 0);
      assert.equal(state.pendingReadingSeconds, 0, '未提交秒数应重置为 0');
      assert.equal(state.activeReadingSeconds, 140, 'activeReadingSeconds 应同步自 storage 返回值');
    } finally {
      EpubStorage.flushSessionBundle = originalFlush;
    }
  });

  test.it('书籍 A 生成 visibleAnchor 后切换至书籍 B，B 不复用 A 的缓存 CFI (C2)', async () => {
    const originalSave = EpubStorage.savePosition;
    const saves = [];
    EpubStorage.savePosition = async (...args) => {
      saves.push(args);
    };

    let currentVisibleCfi = 'cfi-visible-A';
    const mockContent = {
      document: {
        defaultView: { innerWidth: 800, innerHeight: 600 },
        body: {},
        elementFromPoint() { return null; },
        caretRangeFromPoint() {
          return { startContainer: {}, startOffset: 0 };
        }
      },
      cfiFromRange() {
        return currentVisibleCfi;
      }
    };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-A',
      currentStableCfi: 'cfi-start-A',
      isBookLoaded: true,
      prefs: { layout: 'paginated', fontSize: 18, lineHeight: 1.8, fontFamily: 'serif', paragraphIndent: true, spread: 'auto' },
      book: { locations: { length: () => 10 }, navigation: { toc: [] } },
      rendition: {
        getContents() { return [mockContent]; },
        currentLocation() {
          return {
            start: { cfi: state.currentStableCfi, href: 'ch1.xhtml', displayed: { page: 1, total: 2 } }
          };
        }
      }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    try {
      // 1. 书籍 A 刷盘，采样生成 anchor 并存入缓存
      await persistence.flushPositionSave();
      assert.equal(saves.length, 1);
      assert.equal(saves[0][0], 'book-A');
      assert.equal(saves[0][3]?.restoreCfi, 'cfi-visible-A');

      // 2. 切书至书籍 B，修改 currentBookId 与 mockVisibleCfi
      state.currentBookId = 'book-B';
      state.currentStableCfi = 'cfi-start-B';
      currentVisibleCfi = 'cfi-visible-B';

      // 3. 书籍 B 刷盘，断言不复用书籍 A 的缓存 CFI
      await persistence.flushPositionSave();
      assert.equal(saves.length, 2);
      assert.equal(saves[1][0], 'book-B');
      assert.equal(saves[1][3]?.restoreCfi, 'cfi-visible-B', '书籍 B 不得复用书籍 A 的缓存 CFI');

      // 4. clearAnchorCache 能手动清空
      assert.equal(typeof persistence.clearAnchorCache, 'function');
      persistence.clearAnchorCache();
    } finally {
      EpubStorage.savePosition = originalSave;
    }
  });

  test.it('flushSessionBundle 写入失败时回滚 state.sessionStart (M-C2)', async () => {
    const origFlush = EpubStorage.flushSessionBundle;
    EpubStorage.flushSessionBundle = async () => {
      throw new Error('simulated disk failure');
    };
    const now = Date.now();
    const state = {
      currentBookId: 'book-rollback-test',
      isBookLoaded: true,
      pendingReadingSeconds: 0,
      activeReadingSeconds: 100,
      sessionStart: { progress: 0.1, timestamp: now - 60000 },
      lastProgress: 0.2,
      prefs: { layout: 'paginated' }
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    try {
      await persistence.flushSessionBundle('book-rollback-test');
      assert.deepEqual(state.sessionStart, { progress: 0.1, timestamp: now - 60000 }, '写入失败时 sessionStart 必须完整回滚');
    } finally {
      EpubStorage.flushSessionBundle = origFlush;
    }
  });

  test.it('onRelocated 获得有效数值进度时惰性补建 sessionStart (M-C4)', () => {
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      isRestoreAnchorProtected: false,
      currentBookId: 'book-mc4',
      isBookLoaded: true,
      lastProgress: null,
      sessionStart: null,
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi: (cfi) => (cfi === 'cfi-start' ? 0.35 : null)
        }
      },
      rendition: {
        currentLocation: () => ({ start: { cfi: 'cfi-start' } })
      }
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated({ start: { cfi: 'cfi-start', href: 'chapter1.xhtml' } });
    clearTimeout(state.posTimer);

    assert.ok(state.sessionStart, 'sessionStart 应被惰性建立');
    assert.equal(state.sessionStart.progress, 0.35);
    assert.ok(typeof state.sessionStart.timestamp === 'number');
  });

  test.it('M-U4: onRelocated 在 state.isScrubbing 为 true 时跳过 ui.updateProgress', () => {
    let updateProgressCalled = false;
    const state = {
      isResizing: false,
      isRestoringPosition: false,
      isRestoreAnchorProtected: false,
      isScrubbing: true,
      currentBookId: 'book-mu4',
      isBookLoaded: true,
      lastProgress: null,
      sessionStart: null,
      book: {
        locations: {
          length: () => 100,
          percentageFromCfi: (cfi) => 0.5
        }
      },
      rendition: {
        currentLocation: () => ({ start: { cfi: 'cfi-start' } })
      }
    };
    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateProgress() { updateProgressCalled = true; },
        updateChapterTitle() {},
        updateBookmarkButtonState() {},
        updateReadingStatsText() {}
      }
    });

    persistence.onRelocated({ start: { cfi: 'cfi-start', href: 'ch1.xhtml' } });
    clearTimeout(state.posTimer);
    assert.strictEqual(updateProgressCalled, false, '拖拽进度条过程中不应调用 ui.updateProgress');
  });

  test.it('onRelocated 同章连续翻页跳过冗余目录更新，切章或切书后恢复更新', () => {
    const titleCalls = [];
    const tocActiveCalls = [];
    global.TOC = { setActive(href) { tocActiveCalls.push(href); } };
    global.Bookmarks = { async isBookmarked() { return false; } };

    const state = {
      isResizing: false,
      isRestoringPosition: false,
      currentBookId: 'book-toc-skip-1',
      currentStableCfi: null,
      lastPercent: null,
      lastProgress: 0,
      sessionStart: null,
      isBookLoaded: true,
      prefs: { layout: 'paginated' },
      book: {
        locations: { length: () => 10, percentageFromCfi: () => 0.2 },
        navigation: {
          toc: [
            { href: 'ch1.xhtml', label: '第一章' },
            { href: 'ch2.xhtml', label: '第二章' }
          ]
        }
      },
      rendition: { currentLocation() { return null; } }
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: {
        updateProgress() {},
        updateChapterTitle(title) { titleCalls.push(title); },
        updateBookmarkButtonState() {},
        updateReadingStatsText() {}
      }
    });

    try {
      persistence.onRelocated({ start: { cfi: 'epubcfi(/6/2!/4/2)', href: 'ch1.xhtml' } });
      persistence.onRelocated({ start: { cfi: 'epubcfi(/6/2!/4/8)', href: 'ch1.xhtml' } });
      assert.deepEqual(titleCalls, ['第一章']);
      assert.deepEqual(tocActiveCalls, ['ch1.xhtml']);

      persistence.onRelocated({ start: { cfi: 'epubcfi(/6/4!/4/2)', href: 'ch2.xhtml' } });
      assert.deepEqual(titleCalls, ['第一章', '第二章']);
      assert.deepEqual(tocActiveCalls, ['ch1.xhtml', 'ch2.xhtml']);

      state.currentBookId = 'book-toc-skip-2';
      persistence.onRelocated({ start: { cfi: 'epubcfi(/6/4!/4/2)', href: 'ch2.xhtml' } });
      assert.deepEqual(titleCalls, ['第一章', '第二章', '第二章']);
      assert.deepEqual(tocActiveCalls, ['ch1.xhtml', 'ch2.xhtml', 'ch2.xhtml']);
    } finally {
      clearTimeout(state.posTimer);
    }
  });
});


