'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWindowScript } = require('../../helpers/browser_env');

loadWindowScript('src/engine/epub-anchor.js');
loadWindowScript('src/reader/reader-runtime.js');

function createHarness(overrides = {}) {
  const state = ReaderRuntime.createReaderState();
  const ui = {
    visible: null,
    dimmed: null,
    error: null,
    title: '',
    loading: [],
    progress: [],
    cancelReflowCalls: 0,
    setReaderVisible(v) { this.visible = v; },
    setReaderDimmed(v) { this.dimmed = v; },
    clearReaderError() { this.error = null; },
    syncPrefsToControls() {},
    setBookTitle(t) { this.title = t; },
    updateProgress(p) { this.progress.push(p); },
    showLoading(v) { this.loading.push(v); },
    showLoadError(msg) { this.error = msg; },
    ensureFocus() {},
    cancelReflow() { this.cancelReflowCalls++; },
    getActiveThemeColors() { return { bg: '#ffffff', color: '#2d2d2d' }; },
    getViewerContainer() { return { id: 'epub-viewer' }; },
    handleKeyNav() {},
    hasAnyPanelOpen() { return false; },
    closeAllPanels() {},
    ...(overrides.ui || {})
  };
  const persistence = {
    relocatedEvents: [],
    startReadingTimer() {},
    clearAnchorCache() {},
    onRelocated(loc) { this.relocatedEvents.push(loc); },
    updateReadingStats() {},
    async flushSessionBundle() {},
    ...(overrides.persistence || {})
  };
  const moduleLifecycle = {
    mounts: [],
    unmounts: 0,
    mount(ctx) { this.mounts.push(ctx); },
    unmount() { this.unmounts++; },
    ...(overrides.moduleLifecycle || {})
  };
  const runtime = ReaderRuntime.createReaderRuntime({ state, ui, persistence, moduleLifecycle });
  return { state, ui, persistence, moduleLifecycle, runtime };
}

function createFakeRenderer(options = {}) {
  const listeners = new Map();
  const displays = [];
  const layouts = [];
  let destroyed = false;
  let currentLoc = { anchor: 'p:0:0', spineIndex: 0, offset: 0, href: 'ch1.xhtml', percentage: 0, page: 1, total: 3 };

  return {
    displays,
    layouts,
    get destroyed() { return destroyed; },
    setCurrentLocation(loc) { currentLoc = loc; },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev)?.delete(fn);
    },
    emit(ev, payload) {
      for (const fn of [...(listeners.get(ev) || [])]) fn(payload);
    },
    async loadBook() {},
    async display(target) {
      displays.push(target);
      if (options.onDisplay) await options.onDisplay(target);
      return target;
    },
    async next() {
      if (options.onNext) await options.onNext();
    },
    async prev() {
      if (options.onPrev) await options.onPrev();
    },
    async setLayout(layout) {
      layouts.push(layout);
      if (options.onSetLayout) await options.onSetLayout(layout);
    },
    getCurrentLocation() { return currentLoc; },
    destroy() { destroyed = true; }
  };
}

test.describe('ReaderRuntime', () => {
  const origEpubBook = global.EpubBook;
  const origEpubRenderer = global.EpubRenderer;
  const origLegacyMigration = global.LegacyMigration;
  const origPrefs = EpubStorage.getPreferences;
  const origMeta = EpubStorage.getBookMeta;
  const origSaveMeta = EpubStorage.saveBookIdentity;
  const origGetCover = EpubStorage.getCover;
  const origSaveCover = EpubStorage.saveCover;
  const origSaveSpeed = EpubStorage.saveReadingSpeed;
  const origSavePrefs = EpubStorage.savePreferences;
  const origGetFile = EpubStorage.getFile;
  const origIsDeleted = EpubStorage.isBookDeleted;
  const origGetHighlights = EpubStorage.getHighlights;
  const origGetBookmarks = EpubStorage.getBookmarks;

  test.beforeEach(() => {
    EpubStorage.getPreferences = async () => ({});
    EpubStorage.getBookMeta = async () => null;
    EpubStorage.saveBookIdentity = async (_id, ident) => ({ epoch: 'ep-init', ...ident });
    EpubStorage.getCover = async () => null;
    EpubStorage.saveCover = async () => {};
    EpubStorage.saveReadingSpeed = async () => {};
    EpubStorage.savePreferences = async () => {};
    EpubStorage.getHighlights = async () => [];
    EpubStorage.getBookmarks = async () => [];
    global.LegacyMigration = {
      async migrateAnchorsIfNeeded() { return { skipped: true }; }
    };
  });

  test.afterEach(() => {
    global.EpubBook = origEpubBook;
    global.EpubRenderer = origEpubRenderer;
    global.LegacyMigration = origLegacyMigration;
    EpubStorage.getPreferences = origPrefs;
    EpubStorage.getBookMeta = origMeta;
    EpubStorage.saveBookIdentity = origSaveMeta;
    EpubStorage.getCover = origGetCover;
    EpubStorage.saveCover = origSaveCover;
    EpubStorage.saveReadingSpeed = origSaveSpeed;
    EpubStorage.savePreferences = origSavePrefs;
    EpubStorage.getFile = origGetFile;
    EpubStorage.isBookDeleted = origIsDeleted;
    EpubStorage.getHighlights = origGetHighlights;
    EpubStorage.getBookmarks = origGetBookmarks;
  });

  test.it('纯辅助函数 isTocHrefMatch / findTocItem / parseLegacyCfiApprox / resolveTargetToNative 准确', () => {
    assert.equal(ReaderRuntime.isTocHrefMatch('text/ch1.xhtml', 'OEBPS/text/ch1.xhtml#p1'), true);
    assert.equal(ReaderRuntime.isTocHrefMatch('text/ch1.xhtml', 'OEBPS/text/ch10.xhtml'), false);

    const toc = [
      { label: '  Part 1  ', href: 'p1.xhtml', subitems: [{ label: 'Sec 1.1', href: 's1.xhtml' }] }
    ];
    assert.equal(ReaderRuntime.getTocItemLabel(ReaderRuntime.findTocItem(toc, 'OEBPS/s1.xhtml#a')), 'Sec 1.1');

    assert.deepEqual(ReaderRuntime.parseLegacyCfiApprox('epubcfi(/6/6!/4/2:0)'), { spineIndex: 2, offset: 0 });
    assert.equal(ReaderRuntime.parseLegacyCfiApprox('r:1:5:9'), null);

    const mockBook = { spine: [{}, {}, {}] };
    assert.equal(ReaderRuntime.resolveTargetToNative(mockBook, 'p:1:42'), 'p:1:42');
    assert.equal(
      ReaderRuntime.resolveTargetToNative(mockBook, 'epubcfi(/6/4!/4/2:0)', [
        { legacyCfi: 'epubcfi(/6/4!/4/2:0)', anchor: 'r:1:12:20' }
      ]),
      'r:1:12:20'
    );
    assert.equal(ReaderRuntime.resolveTargetToNative(mockBook, 'epubcfi(/6/6!/4/2:0)', []), 'p:2:0');
    assert.equal(ReaderRuntime.resolveTargetToNative(mockBook, 'chapter2.xhtml#fn1'), 'chapter2.xhtml#fn1');
  });

  test.it('openBook 先挂载模块再执行首次渲染，迁移锚点并跳过脚注 link-click 默认跳转', async () => {
    const order = [];
    const renderer = createFakeRenderer({
      onDisplay: () => { order.push('display'); }
    });
    const fakeBook = {
      metadata: { title: '测试书', author: '作者' },
      spine: [{ index: 0, zipPath: 'ch1.xhtml' }, { index: 1, zipPath: 'ch2.xhtml' }],
      toc: [{ label: '第一章', href: 'ch1.xhtml' }],
      async getCoverBlob() { return null; },
      anchorFromProgress() { return { s: 0, o: 0, anchor: 'p:0:0' }; },
      async ensureMetricsAndCorpus() { return { totalUnits: 5000, corpus: [] }; },
      destroy() { order.push('book.destroy'); }
    };

    global.LegacyMigration = {
      async migrateAnchorsIfNeeded() { order.push('migrate'); return { skipped: false }; }
    };
    global.EpubBook = { async open() { order.push('book.open'); return fakeBook; } };
    global.EpubRenderer = { create() { return renderer; } };

    EpubStorage.getBookMeta = async () => ({
      epoch: 'ep-saved',
      pos: { anchor: 'p:1:88', cfi: 'p:1:88', percentage: 33.0 }
    });

    const { state, runtime, moduleLifecycle } = createHarness({
      moduleLifecycle: {
        mount(ctx) {
          order.push('modules.mount');
          moduleLifecycle.mounts.push(ctx);
        }
      }
    });

    await runtime.openBook(new Uint8Array([1, 2, 3]), 'book-1', 'test.epub');

    assert.equal(order.indexOf('migrate') < order.indexOf('book.open'), true);
    assert.equal(order.indexOf('modules.mount') < order.indexOf('display'), true, '模块必须在首次 display 前挂载以捕获 chapter-rendered');
    assert.deepEqual(renderer.displays, ['p:1:88']);
    assert.equal(state.isBookLoaded, true);
    assert.equal(state.isLayoutStable, true);
    assert.equal(state.bookEpoch, 'ep-saved');

    // 验证脚注链接点击不会触发导航，普通链接才会触发
    const footnoteEl = { hasAttribute: (attr) => attr === 'data-footnote-href' };
    renderer.emit('link-click', { href: '#fn1', element: footnoteEl });
    assert.equal(renderer.displays.length, 1);

    renderer.emit('link-click', { href: 'ch2.xhtml', element: { hasAttribute: () => false } });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(renderer.displays, ['p:1:88', 'ch2.xhtml']);
  });

  test.it('openBook 失败时完整回滚渲染器与半初始化状态', async () => {
    const renderer = createFakeRenderer({
      onDisplay: async () => { throw new Error('render boom'); }
    });
    let bookDestroyed = false;
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'Bad' },
          spine: [],
          async getCoverBlob() { return null; },
          destroy() { bookDestroyed = true; }
        };
      }
    };
    global.EpubRenderer = { create() { return renderer; } };

    const { state, runtime, moduleLifecycle } = createHarness();
    await assert.rejects(() => runtime.openBook(new Uint8Array([1]), 'bad-book', 'bad.epub'), /render boom/);

    assert.equal(renderer.destroyed, true);
    assert.equal(bookDestroyed, true);
    assert.equal(state.book, null);
    assert.equal(state.renderer, null);
    assert.equal(state.currentBookId, '');
    assert.equal(state.isBookLoaded, false);
    assert.equal(moduleLifecycle.unmounts >= 1, true);
  });

  test.it('统一 navLock 序列化 next/prev/navigateTo/displayPercentage，支持快速合并 (M12)', async () => {
    let releaseFirstNav;
    const renderer = createFakeRenderer({
      onDisplay: async (target) => {
        if (target === 'slow-target') {
          await new Promise((r) => { releaseFirstNav = r; });
        }
      }
    });
    const fakeBook = {
      metadata: { title: 'Nav Book' },
      spine: [{ index: 0, zipPath: 'c1.xhtml' }],
      async getCoverBlob() { return null; },
      anchorFromProgress(pct) { return { s: 0, o: Math.round(pct * 100), anchor: `p:0:${Math.round(pct * 100)}` }; },
      async ensureMetricsAndCorpus() { return { totalUnits: 100, corpus: [] }; },
      destroy() {}
    };
    global.EpubBook = { async open() { return fakeBook; } };
    global.EpubRenderer = { create() { return renderer; } };

    const { state, runtime } = createHarness();
    await runtime.openBook(new Uint8Array([1]), 'nav-book', 'nav.epub');
    renderer.displays.length = 0;

    // 1. 触发慢导航，验证 state.navLock 期间 next() 被阻塞
    const p1 = runtime.navigateTo('slow-target');
    assert.equal(state.navLock, true);
    const nextDuringLock = await runtime.next();
    assert.equal(nextDuringLock, false);

    // 2. 连续触发进度条跳转，仅最新一条生效（前一条在排队中若已入队但被新 seq 取代会跳过）
    const p2 = runtime.displayPercentage(40);
    const p3 = runtime.displayPercentage(80);

    await Promise.resolve();
    releaseFirstNav();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    assert.equal(r1, true);
    assert.equal(r2, false, '被后续 displayPercentage(80) 覆盖的旧跳转应跳过');
    assert.equal(r3, true);
    assert.deepEqual(renderer.displays, ['slow-target', 'p:0:80']);
    assert.equal(state.navLock, false);
  });

  test.it('setLayout 原位切换布局并支持失败回滚', async () => {
    let failScrolled = false;
    const renderer = createFakeRenderer({
      onSetLayout: async (layout) => {
        if (layout === 'scrolled' && failScrolled) throw new Error('layout error');
      }
    });
    const savedPrefs = [];
    EpubStorage.savePreferences = async (p) => { savedPrefs.push(p); };
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'Layout Book' },
          spine: [{ index: 0, zipPath: 'c1.xhtml' }],
          async getCoverBlob() { return null; },
          async ensureMetricsAndCorpus() { return { totalUnits: 100, corpus: [] }; },
          destroy() {}
        };
      }
    };
    global.EpubRenderer = { create() { return renderer; } };

    const { state, runtime } = createHarness();
    await runtime.openBook(new Uint8Array([1]), 'layout-book', 'l.epub');

    assert.equal(await runtime.setLayout('scrolled'), true);
    assert.equal(state.prefs.layout, 'scrolled');
    assert.deepEqual(renderer.layouts, ['scrolled']);
    assert.equal(savedPrefs.at(-1).layout, 'scrolled');

    failScrolled = false;
    assert.equal(await runtime.setLayout('paginated'), true);

    failScrolled = true;
    assert.equal(await runtime.setLayout('scrolled'), false);
    assert.equal(state.prefs.layout, 'paginated', '失败后应回滚到上一个生效布局');
    assert.equal(state.isLayoutStable, true);
    assert.equal(state.navLock, false);
  });

  test.it('loadFileByBookId 遵守 cancelPendingLoad 与删除墓碑检查，discardDeletedBook 仅清理当前书', async () => {
    EpubStorage.isBookDeleted = async (id) => id === 'deleted-book';
    EpubStorage.getFile = async () => null;

    const { state, ui, runtime } = createHarness();
    await runtime.loadFileByBookId('deleted-book');
    assert.match(ui.error, /已从书架移除/);

    // cancelPendingLoad 取消缓存读取后的 openBook
    let openCalled = false;
    global.EpubBook = { async open() { openCalled = true; return { metadata: {}, spine: [], destroy() {} }; } };
    EpubStorage.getFile = async () => {
      runtime.cancelPendingLoad();
      return { data: new Uint8Array([1]), filename: 'late.epub' };
    };
    await runtime.loadFileByBookId('book-late');
    assert.equal(openCalled, false);

    // discardDeletedBook 只影响当前正在阅读的书
    state.currentBookId = 'active-book';
    assert.equal(runtime.discardDeletedBook('other-book'), false);
    assert.equal(runtime.discardDeletedBook('active-book'), true);
    assert.equal(state.currentBookId, '');
  });
});
