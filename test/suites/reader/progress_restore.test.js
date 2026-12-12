'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadWindowScript, createMockDocument } = require('../../helpers/browser_env');

loadWindowScript('src/reader/reader-runtime.js');
loadWindowScript('src/reader/reader-persistence.js');

/**
 * progress_restore.test.js
 *
 * 验证原生引擎位置恢复期间 isRestoringPosition 的保护契约。
 */
test.describe('Progress Restore — isRestoringPosition 保护', () => {
  const originalDocument = global.document;

  test.afterEach(() => {
    global.document = originalDocument;
  });

  test.it('isRestoringPosition 为 true 时 onRelocated 不调用 schedulePositionSave', () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;

    const state = ReaderRuntime.createReaderState();
    state.currentBookId = 'book-test';
    state.isBookLoaded = true;
    state.isRestoringPosition = true;
    state.book = { toc: [] };

    let savePositionCalls = 0;
    const mockUi = {
      updateProgress() {},
      updateChapterTitle() {},
      updateBookmarkButtonState() {},
      updateReadingStatsText() {}
    };

    const persistence = ReaderPersistence.createReaderPersistence({ state, ui: mockUi });
    const origSavePosition = EpubStorage.savePosition;
    EpubStorage.savePosition = async () => { savePositionCalls++; };

    persistence.onRelocated({
      anchor: 'p:1:120',
      spineIndex: 1,
      offset: 120,
      href: 'chapter1.xhtml',
      percentage: 12.5
    });

    EpubStorage.savePosition = origSavePosition;

    assert.equal(state.currentStableAnchor, null);
    assert.equal(savePositionCalls, 0, '位置恢复期间不应调用 savePosition');
  });

  test.it('isRestoringPosition 为 true 且有百分比时更新内存状态但不写入', () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;

    const state = ReaderRuntime.createReaderState();
    state.currentBookId = 'book-test';
    state.isBookLoaded = true;
    state.isRestoringPosition = true;
    state.book = { toc: [] };

    let savePositionCalls = 0;
    const origSavePosition = EpubStorage.savePosition;
    EpubStorage.savePosition = async () => { savePositionCalls++; };

    const mockUi = {
      progressUpdated: null,
      updateProgress(p) { this.progressUpdated = p; },
      updateChapterTitle() {},
      updateBookmarkButtonState() {},
      updateReadingStatsText() {}
    };

    const persistence = ReaderPersistence.createReaderPersistence({ state, ui: mockUi });

    persistence.onRelocated({
      anchor: 'p:2:500',
      spineIndex: 2,
      offset: 500,
      href: 'chapter3.xhtml',
      percentage: 35.0
    });

    EpubStorage.savePosition = origSavePosition;

    assert.equal(state.currentStableAnchor, null);
    assert.equal(state.lastPercent, 35.0);
    assert.equal(state.lastProgress, 0.35);
    assert.equal(mockUi.progressUpdated, 35.0);
    assert.equal(savePositionCalls, 0, '位置恢复期间不应调用 savePosition');
  });

  test.it('isRestoringPosition 期间不替换 currentStableAnchor，避免关闭时落盘过渡锚点', async () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;

    const state = ReaderRuntime.createReaderState();
    state.currentBookId = 'book-restore-flush';
    state.currentStableAnchor = 'p:4:800';
    state.isBookLoaded = true;
    state.isRestoringPosition = true;
    state.book = { toc: [] };

    const savedArgs = [];
    const origSavePosition = EpubStorage.savePosition;
    EpubStorage.savePosition = async (bookId, anchor, percent) => {
      savedArgs.push({ bookId, anchor, percent });
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    persistence.onRelocated({
      anchor: 'p:3:10',
      spineIndex: 3,
      offset: 10,
      href: 'chapter3.xhtml',
      percentage: 42.0
    });
    state.isRestoringPosition = false;
    await persistence.flushPositionSave();

    EpubStorage.savePosition = origSavePosition;

    assert.equal(state.currentStableAnchor, 'p:4:800');
    assert.deepEqual(savedArgs, [{
      bookId: 'book-restore-flush',
      anchor: 'p:4:800',
      percent: 42
    }]);
  });

  test.it('isRestoringPosition 为 false 时 onRelocated 防抖保存位置', () => {
    const { document } = createMockDocument(['chapter-title']);
    global.document = document;

    const state = ReaderRuntime.createReaderState();
    state.currentBookId = 'book-test';
    state.isBookLoaded = true;
    state.isRestoringPosition = false;
    state.book = { toc: [] };

    let savePositionCalls = 0;
    const origSavePosition = EpubStorage.savePosition;
    EpubStorage.savePosition = async () => { savePositionCalls++; };
    const origSetTimeout = global.setTimeout;
    let scheduledFn = null;
    let scheduledMs = null;
    global.setTimeout = (fn, ms) => { scheduledFn = fn; scheduledMs = ms; return 999; };

    const mockUi = { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} };
    const persistence = ReaderPersistence.createReaderPersistence({ state, ui: mockUi });

    persistence.onRelocated({
      anchor: 'p:5:300',
      spineIndex: 5,
      offset: 300,
      href: 'chapter5.xhtml',
      percentage: 50.0
    });

    assert.equal(savePositionCalls, 0, '防抖窗口内不应立即调用 savePosition');
    assert.equal(scheduledMs, 500, '应使用 500ms 尾沿防抖');
    assert.equal(typeof scheduledFn, 'function');
    scheduledFn();

    EpubStorage.savePosition = origSavePosition;
    global.setTimeout = origSetTimeout;

    assert.equal(savePositionCalls, 1, '防抖定时器触发后应调用 savePosition');
    assert.equal(state.currentStableAnchor, 'p:5:300');
    assert.equal(state.lastPercent, 50.0);
  });

  test.it('flushPositionSave 使用 state.currentStableAnchor 和 state.lastPercent 写入', async () => {
    const state = ReaderRuntime.createReaderState();
    state.currentBookId = 'book-flush';
    state.currentStableAnchor = 'p:8:120';
    state.lastPercent = 75.5;
    state.isRestoringPosition = false;

    const savedArgs = [];
    const origSavePosition = EpubStorage.savePosition;
    EpubStorage.savePosition = async (bookId, anchor, percent) => {
      savedArgs.push({ bookId, anchor, percent });
    };

    const persistence = ReaderPersistence.createReaderPersistence({
      state,
      ui: { updateProgress() {}, updateChapterTitle() {}, updateBookmarkButtonState() {}, updateReadingStatsText() {} }
    });

    await persistence.flushPositionSave();

    EpubStorage.savePosition = origSavePosition;

    assert.equal(savedArgs.length, 1);
    assert.equal(savedArgs[0].bookId, 'book-flush');
    assert.equal(savedArgs[0].anchor, 'p:8:120');
    assert.equal(savedArgs[0].percent, 75.5);
  });

  test.it('createReaderState 初始 isRestoringPosition 为 false', () => {
    const state = ReaderRuntime.createReaderState();
    assert.equal(state.isRestoringPosition, false);
  });

  test.it('resetReadingSession 重置 isRestoringPosition', () => {
    const state = ReaderRuntime.createReaderState();
    state.isRestoringPosition = true;
    ReaderRuntime.resetReadingSession(state);
    assert.equal(state.isRestoringPosition, false);
  });
});
