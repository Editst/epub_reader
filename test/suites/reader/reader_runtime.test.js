'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWindowScript, flushAsync, withMutedConsole } = require('../../helpers/browser_env');
const { createMockRenderer } = require('../../helpers/reader_mocks');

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
  const runtime = ReaderRuntime.createReaderRuntime({
    state,
    ui,
    persistence,
    moduleLifecycle,
    featureHooks: {
      toggleToc: () => global.TOC?.toggle?.(),
      toggleSearch: () => global.Search?.togglePanel?.(),
      ...(overrides.featureHooks || {})
    }
  });
  return { state, ui, persistence, moduleLifecycle, runtime };
}

function createFakeRenderer(options = {}) {
  const base = createMockRenderer({
    currentLocation: { anchor: 'p:0:0', spineIndex: 0, offset: 0, href: 'ch1.xhtml', percentage: 0, page: 1, total: 3 }
  });
  base.layouts = [];
  const origDisplay = base.display.bind(base);
  base.display = async (target) => {
    await origDisplay(target);
    if (options.onDisplay) await options.onDisplay(target);
    return target;
  };
  base.next = async () => {
    if (options.onNext) await options.onNext();
  };
  base.prev = async () => {
    if (options.onPrev) await options.onPrev();
  };
  base.setLayout = async (layout) => {
    base.layouts.push(layout);
    if (options.onSetLayout) await options.onSetLayout(layout);
  };
  return base;
}

test.describe('ReaderRuntime', () => {
  const origEpubBook = global.EpubBook;
  const origEpubRenderer = global.EpubRenderer;
  const origPrefs = EpubStorage.getPreferences;
  const origMeta = EpubStorage.getBookMeta;
  const origGetCover = EpubStorage.getCover;
  const origSaveCover = EpubStorage.saveCover;
  const origSaveSpeed = EpubStorage.saveReadingSpeed;
  const origSavePrefs = EpubStorage.savePreferences;
  const origGetFile = EpubStorage.getFile;
  const origIsDeleted = EpubStorage.isBookDeleted;
  const origGetHighlights = EpubStorage.getHighlights;
  const origGetBookmarks = EpubStorage.getBookmarks;
  const origGetOpenBundle = EpubStorage.getBookOpenBundle;
  const origRecordBookOpened = EpubStorage.recordBookOpened;

  test.beforeEach(() => {
    EpubStorage.getPreferences = async () => ({});
    EpubStorage.getBookMeta = async () => null;
    EpubStorage.getBookOpenBundle = async (bookId, opts = {}) => {
      const prefs = await EpubStorage.getPreferences();
      if (typeof opts?.onPreferences === 'function') opts.onPreferences(prefs);
      return {
        prefs,
        meta: await EpubStorage.getBookMeta(bookId),
        bookmarks: await EpubStorage.getBookmarks(bookId),
        highlights: await EpubStorage.getHighlights(bookId),
        ...(opts?.includeFile ? { file: await EpubStorage.getFile(bookId) } : {})
      };
    };
    EpubStorage.recordBookOpened = async (_id, ident) => ({ epoch: 'ep-init', ...ident });
    EpubStorage.getCover = async () => null;
    EpubStorage.saveCover = async () => {};
    EpubStorage.saveReadingSpeed = async () => {};
    EpubStorage.savePreferences = async () => {};
    EpubStorage.getHighlights = async () => [];
    EpubStorage.getBookmarks = async () => [];
  });

  test.afterEach(() => {
    global.EpubBook = origEpubBook;
    global.EpubRenderer = origEpubRenderer;
    EpubStorage.getPreferences = origPrefs;
    EpubStorage.getBookMeta = origMeta;
    EpubStorage.getCover = origGetCover;
    EpubStorage.saveCover = origSaveCover;
    EpubStorage.saveReadingSpeed = origSaveSpeed;
    EpubStorage.savePreferences = origSavePrefs;
    EpubStorage.getFile = origGetFile;
    EpubStorage.isBookDeleted = origIsDeleted;
    EpubStorage.getHighlights = origGetHighlights;
    EpubStorage.getBookmarks = origGetBookmarks;
    EpubStorage.getBookOpenBundle = origGetOpenBundle;
    EpubStorage.recordBookOpened = origRecordBookOpened;
  });

  test.it('纯辅助函数 Utils.isTocHrefMatch / findTocItem / ReaderRuntime.resolveTargetToNative 准确', () => {
    assert.equal(Utils.isTocHrefMatch('text/ch1.xhtml', 'OEBPS/text/ch1.xhtml#p1'), true);
    assert.equal(Utils.isTocHrefMatch('text/ch1.xhtml', 'OEBPS/text/ch10.xhtml'), false);
    assert.equal(ReaderRuntime.isTocHrefMatch, undefined, 'ReaderRuntime 不再保留重复 TOC 辅助函数');

    const toc = [
      { label: '  Part 1  ', href: 'p1.xhtml', subitems: [{ label: 'Sec 1.1', href: 's1.xhtml' }] }
    ];
    assert.equal(Utils.getTocItemLabel(Utils.findTocItem(toc, 'OEBPS/s1.xhtml#a')), 'Sec 1.1');

    const mockBook = { spine: [{}, {}, {}] };
    assert.equal(ReaderRuntime.resolveTargetToNative(mockBook, 'p:1:42'), 'p:1:42');
    assert.equal(ReaderRuntime.resolveTargetToNative(mockBook, 'r:1:12:20#2'), 'r:1:12:20');
    assert.equal(ReaderRuntime.resolveTargetToNative(mockBook, 'chapter2.xhtml#fn1'), 'chapter2.xhtml#fn1');
  });

  test.it('openBook 先挂载模块再执行首次渲染，并跳过脚注 link-click 默认跳转', async () => {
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
      async computeReadingUnitsOnly() { return { totalUnits: 5000, chapterUnits: [2500, 2500] }; },
      destroy() { order.push('book.destroy'); }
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
      },
      featureHooks: {
        tryHandleLinkClick: (payload) => payload?.href === '#fn1'
      }
    });

    await runtime.openBook(new Uint8Array([1, 2, 3]), 'book-1', 'test.epub');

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
    await withMutedConsole(async (logs) => {
      await assert.rejects(() => runtime.openBook(new Uint8Array([1]), 'bad-book', 'bad.epub'), /render boom/);
      await flushAsync();
      assert.ok(logs.warn.some((m) => /previous open task failed/.test(m)));
    });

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
      async computeReadingUnitsOnly() { return { totalUnits: 100, chapterUnits: [100] }; },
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
          async computeReadingUnitsOnly() { return { totalUnits: 100, chapterUnits: [100] }; },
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
    await withMutedConsole(async (logs) => {
      assert.equal(await runtime.setLayout('scrolled'), false);
      assert.ok(logs.warn.some((m) => /setLayout failed, rolling back/.test(m)));
    });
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
    assert.equal(runtime.discardDeletedBook('*'), false);
    state.currentBookId = 'book-wildcard';
    assert.equal(runtime.discardDeletedBook('*'), true);
  });

  test.it('openBook 并发串行执行、首本失败不阻塞后续打开，且延迟封面写入携带 expectedEpoch', async () => {
    const coverCalls = [];
    const origSaveCover = EpubStorage.saveCover;
    const origGetBookMeta = EpubStorage.getBookMeta;
    const origGetPrefs = EpubStorage.getPreferences;
    EpubStorage.getPreferences = async () => ({ theme: 'light', layout: 'paginated', spread: 'auto' });
    EpubStorage.getBookMeta = async () => ({ epoch: 'epoch-open-1', pos: null });
    EpubStorage.saveCover = async (bookId, blob, epoch) => { coverCalls.push({ bookId, blob, epoch }); };

    let callIdx = 0;
    const renderers = [];
    global.EpubBook = {
      async open() {
        callIdx++;
        if (callIdx === 1) throw new Error('corrupt book 1');
        return {
          metadata: { title: 'Second Book', layout: 'reflowable', direction: 'ltr' },
          spine: [{ index: 0, zipPath: 'c1.xhtml' }],
          async getCoverBlob() { return new Blob(['img']); },
          async computeReadingUnitsOnly() { return { totalUnits: 50, chapterUnits: [50] }; },
          destroy() {}
        };
      }
    };
    global.EpubRenderer = {
      create() {
        const r = createFakeRenderer();
        renderers.push(r);
        return r;
      }
    };

    try {
      const { state, runtime } = createHarness();
      await withMutedConsole(async (logs) => {
        const p1 = runtime.openBook(new Uint8Array([1]), 'bad-book', 'bad.epub');
        const p2 = runtime.openBook(new Uint8Array([2]), 'good-book', 'good.epub');
        await assert.rejects(() => p1, /corrupt book 1/);
        await p2;
        await flushAsync();
        assert.ok(logs.warn.some((m) => /openBook preflight failed/.test(m)));
      });
      assert.equal(state.currentBookId, 'good-book');
      assert.equal(state.isBookLoaded, true);
      assert.ok(coverCalls.some((c) => c.bookId === 'good-book' && c.epoch === 'epoch-open-1'));
      assert.equal(renderers.at(-1).destroyed, false);
    } finally {
      EpubStorage.saveCover = origSaveCover;
      EpubStorage.getBookMeta = origGetBookMeta;
      EpubStorage.getPreferences = origGetPrefs;
    }
  });

  test.it('openBook 首屏在 persistence.onRelocated 前已置 isBookLoaded=true，并转发 iframe T/F 键与 setSpread 串行', async () => {
    let sawLoadedAtInitialRelocate = false;
    const savedPrefs = [];
    let spreadCount = 0;
    const origSavePrefs = EpubStorage.savePreferences;
    const origGetBookMeta = EpubStorage.getBookMeta;
    const origGetPrefs = EpubStorage.getPreferences;
    EpubStorage.savePreferences = async (p) => { savedPrefs.push(p); };
    EpubStorage.getBookMeta = async () => ({ epoch: 'ep', pos: null });
    EpubStorage.getPreferences = async () => ({ theme: 'light', layout: 'paginated', spread: 'auto' });

    const renderer = createFakeRenderer();
    renderer.setSpread = async () => { spreadCount++; };
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'Interactive Book' },
          spine: [{ index: 0, zipPath: 'c1.xhtml' }],
          async getCoverBlob() { return null; },
          async computeReadingUnitsOnly() { return { totalUnits: 0, chapterUnits: [0] }; },
          destroy() {}
        };
      }
    };
    global.EpubRenderer = { create() { return renderer; } };

    const forwardedKeys = [];

    try {
      const { state, runtime } = createHarness({
        ui: {
          handleKeyNav(e) { forwardedKeys.push(e.key); }
        },
        persistence: {
          onRelocated() {
            if (state.isBookLoaded) sawLoadedAtInitialRelocate = true;
          }
        }
      });
      await runtime.openBook(new Uint8Array([1]), 'interactive-book', 'i.epub');
      assert.equal(sawLoadedAtInitialRelocate, true, '首屏 onRelocated 时 isBookLoaded 应已为 true 以点亮书签按钮');

      renderer.emit('keydown', { key: 't', preventDefault() {} });
      renderer.emit('keydown', { key: 'f', preventDefault() {} });
      assert.deepEqual(forwardedKeys, ['t', 'f']);

      await runtime.setSpread('none', { skipSave: true });
      assert.equal(spreadCount, 1);
      assert.equal(savedPrefs.length, 0, 'skipSave=true 不得回写 preference 广播回声');
    } finally {
      EpubStorage.savePreferences = origSavePrefs;
      EpubStorage.getBookMeta = origGetBookMeta;
      EpubStorage.getPreferences = origGetPrefs;
    }
  });

  test.it('loadFileByBookId 对 hasFile=false 秒级短路不空转 1s 重试，Utils.isTocHrefMatch 不误跨目录同名匹配', async () => {
    let getFileCalls = 0;
    const origGetMeta = EpubStorage.getBookMeta;
    const origGetFile = EpubStorage.getFile;
    EpubStorage.getBookMeta = async () => ({ id: 'evicted-id', hasFile: false });
    EpubStorage.getFile = async () => { getFileCalls++; return null; };
    try {
      const { ui, runtime } = createHarness();
      await runtime.loadFileByBookId('evicted-id');
      assert.equal(getFileCalls, 1, '已淘汰书只查 1 次 getFile 后立即按 hasFile=false 短路，不再执行 5 次 200ms 退避重试');
      assert.match(ui.error, /本地缓存已被自动清理/);
      assert.equal(Utils.isTocHrefMatch('part1/intro.xhtml', 'part2/intro.xhtml'), false);
      assert.equal(Utils.isTocHrefMatch('part1/intro.xhtml#s1', 'part1/intro.xhtml#s1'), true);
    } finally {
      EpubStorage.getBookMeta = origGetMeta;
      EpubStorage.getFile = origGetFile;
    }
  });

  test.it('Utils.findTocItem / getTocItemLabel 支持嵌套子目录精准查找与默认标签回退', () => {
    const toc = [
      {
        label: 'Part 1',
        href: 'part1.xhtml',
        subitems: [{ label: '  Chapter 1.1  ', href: 'ch1_1.xhtml#top', zipPath: 'OEBPS/ch1_1.xhtml' }]
      }
    ];
    const hit = Utils.findTocItem(toc, 'OEBPS/ch1_1.xhtml#sec');
    assert.ok(hit);
    assert.equal(Utils.getTocItemLabel(hit), 'Chapter 1.1');
    assert.equal(Utils.getTocItemLabel(null), '');
  });

  test.it('openBook 在 renderer.display 异常时仍通过 finally 重置 isRestoringPosition 并解除 navLock', async () => {
    const origGetMeta = EpubStorage.getBookMeta;
    const origGetPrefs = EpubStorage.getPreferences;
    EpubStorage.getPreferences = async () => ({ theme: 'light', layout: 'paginated', spread: 'auto' });
    EpubStorage.getBookMeta = async () => ({ epoch: 'ep', pos: null });
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'ErrDisplay' },
          spine: [{ index: 0, zipPath: 'c0.xhtml' }],
          destroy() {}
        };
      }
    };
    global.EpubRenderer = {
      create() {
        return createFakeRenderer({
          async onDisplay() { throw new Error('render boom'); }
        });
      }
    };
    try {
      const { state, runtime } = createHarness();
      await withMutedConsole(async (logs) => {
        await assert.rejects(() => runtime.openBook(new Uint8Array([1]), 'b-err', 'b.epub'), /render boom/);
        await flushAsync();
        assert.ok(logs.warn.some((m) => /previous open task failed/.test(m)));
      });
      assert.equal(state.isRestoringPosition, false);
      assert.equal(state.navLock, false);
    } finally {
      EpubStorage.getBookMeta = origGetMeta;
      EpubStorage.getPreferences = origGetPrefs;
    }
  });

  test.it('setLayout 对已生效布局短路不重排，unmount 卸载渲染器并清理模块状态', async () => {
    const origGetMeta = EpubStorage.getBookMeta;
    const origGetPrefs = EpubStorage.getPreferences;
    EpubStorage.getPreferences = async () => ({ theme: 'light', layout: 'paginated', spread: 'auto' });
    EpubStorage.getBookMeta = async () => ({ epoch: 'ep', pos: null });
    const renderer = createFakeRenderer();
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'UnmountBook' },
          spine: [{ index: 0, zipPath: 'c0.xhtml' }],
          async getCoverBlob() { return null; },
          destroy() {}
        };
      }
    };
    global.EpubRenderer = { create() { return renderer; } };
    try {
      const { state, moduleLifecycle, runtime } = createHarness();
      await runtime.openBook(new Uint8Array([1]), 'b-u', 'u.epub');
      assert.equal(await runtime.setLayout('paginated'), true);
      assert.deepEqual(renderer.layouts, []);

      runtime.unmount();
      assert.equal(renderer.destroyed, true);
      assert.equal(state.isBookLoaded, false);
      assert.ok(moduleLifecycle.unmounts >= 1);
    } finally {
      EpubStorage.getBookMeta = origGetMeta;
      EpubStorage.getPreferences = origGetPrefs;
    }
  });

  test.it('display 导航异常时释放 navLock 与 navQueue，不阻塞后续翻页', async () => {
    let shouldFail = true;
    const renderer = createFakeRenderer({
      async onDisplay() {
        if (shouldFail) throw new Error('bad chapter');
      }
    });
    const { state, runtime } = createHarness();
    state.renderer = renderer;
    state.book = { spine: [{ index: 0, zipPath: 'c0.xhtml' }] };
    state.phase = 'ready';

    const rFail = await withMutedConsole(async (logs) => {
      const res = await runtime.navigateTo('bad.xhtml');
      assert.ok(logs.warn.some((m) => /navigation failed/.test(m)));
      return res;
    });
    assert.equal(rFail, false);
    assert.equal(state.navLock, false);

    shouldFail = false;
    const rOk = await runtime.navigateTo('good.xhtml');
    assert.equal(rOk, true);
    assert.equal(state.navLock, false);
    assert.deepEqual(renderer.displays, ['bad.xhtml', 'good.xhtml']);
  });

  test.it('reader-runtime.js createReaderState 默认值符合契约 (navLock=false, layout=paginated)', () => {
    const s = ReaderRuntime.createReaderState();
    assert.equal(s.prefs.layout, 'paginated');
    assert.equal(s.navLock, false);
    assert.equal(s.isLayoutStable, false);
    assert.equal(s.isResizing, false);
  });

  test.it('去重后缀 #2 的 target 可正常解析且 display 返回 false 时自动回退首章避免白屏；首开消费 target 后剥离 URL', async () => {
    assert.equal(ReaderRuntime.resolveTargetToNative({ spine: [{}, {}, {}, {}, {}] }, 'r:4:10:25#2'), 'r:4:10:25');

    const renderer = createFakeRenderer({
      onDisplay(t) {
        // 模拟无效 target 返回 false
        if (t === 'broken-target') return false;
        return true;
      }
    });
    // 覆盖 createFakeRenderer 默认 return target 为支持 false 返回值
    renderer.display = async (target) => {
      renderer.displays.push(target);
      return target !== 'broken-target';
    };

    let bookADestroyed = false;
    const bookA = {
      metadata: { title: 'BookA' },
      spine: [{ index: 0, zipPath: 'a0.xhtml' }],
      async getCoverBlob() { return null; },
      destroy() { bookADestroyed = true; }
    };

    let openCall = 0;
    global.EpubBook = {
      async open() {
        openCall++;
        if (openCall === 2) throw new Error('corrupt book B');
        return bookA;
      }
    };
    global.EpubRenderer = { create() { return renderer; } };

    const origHistory = global.window.history;
    const origLocation = global.window.location;
    const origReplaceState = global.window?.history?.replaceState;
    const origSearch = global.window?.location?.search;
    const replacedUrls = [];
    if (!global.window.history) global.window.history = {};
    global.window.history.replaceState = (_s, _t, u) => replacedUrls.push(u);
    if (!global.window.location) global.window.location = {};
    global.window.location.search = '?bookId=book-a&target=r%3A0%3A1%3A2%232';

    try {
      const { state, runtime } = createHarness();
      EpubStorage.getFile = async () => ({ data: new Uint8Array([1]), filename: 'a.epub' });
      await withMutedConsole(async (logs) => {
        await runtime.loadFileByBookId('book-a', { targetCfi: 'broken-target' });
        assert.ok(logs.warn.some((m) => /initial display target returned false/.test(m)));
      });
      assert.equal(renderer.displays.includes(null), true, 'display(target) 返回 false 时应自动回退 display(null) 防白屏');
      assert.ok(replacedUrls.some((u) => u.includes('bookId=book-a') && !u.includes('target=')), '首开定位后应清除 URL 中的 &target=');

      // 读 A 书期间打开损坏 B 书：B 书预检失败不应销毁 A 书
      await withMutedConsole(async (logs) => {
        await assert.rejects(() => runtime.openBook(new Uint8Array([2]), 'book-b', 'bad.epub'), /corrupt book B/);
        await flushAsync();
        assert.ok(logs.warn.some((m) => /openBook preflight failed/.test(m)));
      });
      assert.equal(bookADestroyed, false, '打开坏书 B 失败时不应提前销毁已打开的 A 书');
      assert.equal(state.book, bookA);
    } finally {
      if (origHistory === undefined) delete global.window.history;
      else if (origReplaceState !== undefined) global.window.history.replaceState = origReplaceState;
      else delete global.window.history.replaceState;
      if (origLocation === undefined) delete global.window.location;
      else if (origSearch !== undefined) global.window.location.search = origSearch;
      else delete global.window.location.search;
    }
  });

  test.it('openBook 中途取消会销毁孤儿 nativeBook；external-link-click 仅安全打开外链；prev() 仅跨章回退变暗', async () => {
    let orphanDestroyed = false;
    let resolveOpenBook;
    const bookOpenPromise = new Promise((res) => { resolveOpenBook = res; });
    const renderer = createFakeRenderer();
    global.EpubBook = {
      open() { return bookOpenPromise; }
    };
    global.EpubRenderer = { create() { return renderer; } };

    const origWindowOpen = global.window.open;
    const openedLinks = [];
    global.window.open = (...args) => openedLinks.push(args);

    try {
      const { ui, runtime, state } = createHarness();
      let dimCalls = [];
      ui.setReaderDimmed = (v) => dimCalls.push(v);

      await withMutedConsole(async (logs) => {
        const p = runtime.openBook(new Uint8Array([1]), 'b-orphan', 'orphan.epub');
        await flushAsync();
        runtime.cancelPendingLoad();
        resolveOpenBook({
          metadata: { title: 'Orphan' },
          spine: [{ index: 0, zipPath: 'c0.xhtml' }],
          destroy() { orphanDestroyed = true; }
        });
        await assert.rejects(() => p, (err) => err?.name === 'AbortError');
        await flushAsync();
        assert.ok(logs.warn.some((m) => /previous open task failed/.test(m)));
      });
      assert.equal(orphanDestroyed, true, '提前取消 openBook 时已异步解析的 nativeBook 应被 destroy() 释放');

      // 测 external-link-click 与 prev() dimmed
      const r2 = createFakeRenderer();
      global.EpubBook = {
        async open() {
          return {
            metadata: { title: 'Live' },
            spine: [{ index: 0, zipPath: 'c0.xhtml' }, { index: 1, zipPath: 'c1.xhtml' }],
            async getCoverBlob() { return null; },
            destroy() {}
          };
        }
      };
      global.EpubRenderer = { create() { return r2; } };
      await runtime.openBook(new Uint8Array([2]), 'b-live', 'live.epub');
      r2.emit('external-link-click', { href: 'https://example.com/ref' });
      r2.emit('external-link-click', { href: 'javascript:alert(1)' });
      assert.deepEqual(openedLinks, [['https://example.com/ref', '_blank', 'noopener,noreferrer']]);

      // 第 0 章第 1 页 prev() 不应变暗；第 1 章第 1 页跨章 prev() 才应先变暗防闪烁
      dimCalls = [];
      r2.setCurrentLocation({ anchor: 'p:0:0', spineIndex: 0, page: 1, total: 2 });
      await runtime.prev();
      assert.equal(dimCalls.includes(true), false, '第 0 章第 1 页不应误闪暗屏');

      await new Promise((r) => setTimeout(r, 0)); // 等待 navLock 帧末释放
      dimCalls = [];
      r2.setCurrentLocation({ anchor: 'p:1:0', spineIndex: 1, page: 1, total: 2 });
      await runtime.prev();
      assert.equal(dimCalls[0], true, '跨章回退上一章末页应先变暗防闪现首页');
      assert.equal(dimCalls.at(-1), false, '跨章回退完成后应恢复显示');
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(state.navLock, false, '翻页帧末结束后应释放 navLock');
    } finally {
      global.window.open = origWindowOpen;
    }
  });

  test.it('Cycle 1 回归：开书 display 异常不误置 isBookLoaded/不覆写旧进度；坏书 preflight 失败不锁死旧书 setLayout', async () => {
    const flushedIds = [];
    const rendererFail = createFakeRenderer({
      async onDisplay() { throw new Error('render fatal'); }
    });
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'FailBook' },
          spine: [{ index: 0, zipPath: 'c0.xhtml' }],
          async getCoverBlob() { return null; },
          destroy() {}
        };
      }
    };
    global.EpubRenderer = { create() { return rendererFail; } };
    const { state, runtime, persistence } = createHarness();
    persistence.flushSessionBundle = async (id) => { flushedIds.push(id); };

    await withMutedConsole(async (logs) => {
      await assert.rejects(() => runtime.openBook(new Uint8Array([1]), 'b-fail', 'fail.epub'), /render fatal/);
      await flushAsync();
      assert.ok(logs.warn.some((m) => /previous open task failed/.test(m)));
    });
    assert.equal(state.isBookLoaded, false);
    assert.deepEqual(flushedIds, [], '开书失败回滚绝不能把失败的 p:0:0 刷盘覆盖原进度');

    // 旧书正在 setLayout 时打开坏书 preflight 失败，旧书 setLayout 必须正常解锁
    let releaseLayout;
    const oldRenderer = createFakeRenderer({
      onSetLayout() { return new Promise((r) => { releaseLayout = r; }); }
    });
    const oldBook = {
      metadata: { title: 'Old' },
      spine: [{ index: 0, zipPath: 'o0.xhtml' }],
      async getCoverBlob() { return null; },
      destroy() {}
    };
    let openStep = 0;
    global.EpubBook = {
      async open() {
        openStep++;
        if (openStep === 1) return oldBook;
        throw new Error('bad zip preflight');
      }
    };
    global.EpubRenderer = { create() { return oldRenderer; } };
    await runtime.openBook(new Uint8Array([2]), 'b-old', 'old.epub');
    assert.equal(state.isLayoutStable, true);

    const layoutPromise = runtime.setLayout('scrolled');
    await flushAsync();
    await withMutedConsole(async (logs) => {
      await assert.rejects(() => runtime.openBook(new Uint8Array([3]), 'b-bad', 'bad.epub'), /bad zip preflight/);
      await flushAsync();
      assert.ok(logs.warn.some((m) => /openBook preflight failed/.test(m)));
    });
    releaseLayout();
    const layoutOk = await layoutPromise;
    assert.equal(layoutOk, true);
    assert.equal(state.isLayoutStable, true, 'preflight 失败后旧书 isLayoutStable 必须正常复位');
    assert.equal(state.isRestoringPosition, false, 'preflight 失败后旧书 isRestoringPosition 必须正常复位');
    assert.equal(state.navLock, false);
  });

  test.it('Cycle 2 回归：重排期 navigateTo (coalesce=true) 尾随排队执行而不被丢弃', async () => {
    let releaseLayout;
    const renderer = createFakeRenderer({
      onSetLayout() { return new Promise((r) => { releaseLayout = r; }); }
    });
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'CoalesceBook' },
          spine: [{ index: 0, zipPath: 'c0.xhtml' }, { index: 1, zipPath: 'c1.xhtml' }],
          async getCoverBlob() { return null; },
          destroy() {}
        };
      }
    };
    global.EpubRenderer = { create() { return renderer; } };
    const { runtime } = createHarness();
    await runtime.openBook(new Uint8Array([1]), 'b-coal', 'c.epub');

    const layoutP = runtime.setLayout('scrolled');
    await flushAsync();
    const navP = runtime.navigateTo('c1.xhtml');
    releaseLayout();
    assert.equal(await layoutP, true);
    assert.equal(await navP, true, '重排期 coalesce=true 跳转应排队在 setLayout 完成后执行');
    assert.ok(renderer.displays.includes('c1.xhtml'));
  });

  test.it('isResizing 期间 navigateTo 同步调用 ui.flushReflowBeforeNav() 完成后再执行 display，不抢跑', async () => {
    const order = [];
    const renderer = createFakeRenderer({
      onDisplay(t) { order.push(`display:${t}`); }
    });
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'ResizeBarrierBook' },
          spine: [{ index: 0, zipPath: 'c0.xhtml' }, { index: 1, zipPath: 'c1.xhtml' }],
          async getCoverBlob() { return null; },
          destroy() {}
        };
      }
    };
    global.EpubRenderer = { create() { return renderer; } };
    const { state, runtime } = createHarness({
      ui: {
        flushReflowBeforeNav() {
          if (!state.isResizing) return false;
          order.push('resize:flushed');
          state.isResizing = false;
          return true;
        }
      }
    });
    await runtime.openBook(new Uint8Array([1]), 'b-resize', 'r.epub');
    order.length = 0;

    state.isResizing = true;
    const navP = runtime.navigateTo('c1.xhtml');
    assert.equal(await navP, true);
    assert.equal(state.isResizing, false);
    assert.deepEqual(order, ['resize:flushed', 'display:c1.xhtml']);
  });

  test.it('跳转历史栈：navigateTo / displayPercentage 入栈、goBack/goForward 往返、2s 突发合并、切书清栈与 syncRemotePosition 串行不入栈', async () => {
    let fakeNow = 10_000;
    const origNow = Date.now;
    Date.now = () => fakeNow;
    try {
      const historyStates = [];
      let curLoc = { anchor: 'p:0:100', spineIndex: 0, offset: 100, percentage: 10 };
      const renderer = createFakeRenderer({
        onDisplay(t) {
          if (typeof t === 'string' && t.startsWith('p:')) {
            const parts = t.split(':');
            curLoc = { anchor: t, spineIndex: Number(parts[1]), offset: Number(parts[2]), percentage: 20 };
          } else if (t && typeof t === 'object' && Number.isInteger(t.spineIndex)) {
            const off = Math.round((t.ratio || 0) * 1000);
            curLoc = { anchor: `p:${t.spineIndex}:${off}`, spineIndex: t.spineIndex, offset: off, percentage: 80 };
          } else if (t === 'c2.xhtml') {
            curLoc = { anchor: 'p:2:0', spineIndex: 2, offset: 0, percentage: 60 };
          } else if (t === 'c3.xhtml') {
            curLoc = { anchor: 'p:3:0', spineIndex: 3, offset: 0, percentage: 90 };
          }
        }
      });
      renderer.getCurrentLocation = () => curLoc;
      global.EpubBook = {
        async open() {
          return {
            metadata: { title: 'HistoryBook' },
            spine: [
              { index: 0, zipPath: 'c0.xhtml' },
              { index: 1, zipPath: 'c1.xhtml' },
              { index: 2, zipPath: 'c2.xhtml' },
              { index: 3, zipPath: 'c3.xhtml' }
            ],
            anchorFromProgress: () => ({ s: 3, ratio: 0.5 }),
            async getCoverBlob() { return null; },
            destroy() {}
          };
        }
      };
      global.EpubRenderer = { create() { return renderer; } };

      const { state, runtime, ui } = createHarness();
      ui.updateHistoryButtons = (hs) => historyStates.push(hs);
      await runtime.openBook(new Uint8Array([1]), 'b-hist', 'hist.epub');
      assert.deepEqual(runtime.getHistoryState(), { canGoBack: false, canGoForward: false });

      // 跳转到 c2 -> 记录原点 p:0:100
      await runtime.navigateTo('c2.xhtml');
      assert.equal(curLoc.anchor, 'p:2:0');
      assert.deepEqual(runtime.getHistoryState(), { canGoBack: true, canGoForward: false });

      // 500ms 内连续再跳到 c3（突发预览）-> 合并突发，栈顶仍保留原阅读位 p:0:100
      fakeNow += 500;
      await runtime.navigateTo('c3.xhtml');
      assert.equal(curLoc.anchor, 'p:3:0');
      await runtime.goBack();
      assert.equal(curLoc.anchor, 'p:0:100', '突发预览跳转后一次返回应直达原阅读位');
      assert.deepEqual(runtime.getHistoryState(), { canGoBack: false, canGoForward: true });

      // 前进回到 c3
      await runtime.goForward();
      assert.equal(curLoc.anchor, 'p:3:0');
      assert.deepEqual(runtime.getHistoryState(), { canGoBack: true, canGoForward: false });

      // 停留 > 2s 后拖进度条跳转，记录新站点并截断 forwardStack
      fakeNow += 5000;
      await runtime.displayPercentage(80);
      assert.equal(curLoc.anchor, 'p:3:500');
      await runtime.goBack();
      assert.equal(curLoc.anchor, 'p:3:0');

      // syncRemotePosition 走串行护栏，执行期间 isRestoringPosition=true 且不污染历史栈
      const beforeSyncHist = runtime.getHistoryState();
      await runtime.syncRemotePosition('p:1:250');
      assert.equal(curLoc.anchor, 'p:1:250');
      assert.equal(state.isRestoringPosition, false);
      assert.deepEqual(runtime.getHistoryState(), beforeSyncHist, '跨端同步位置不得写入跳转历史栈');

      // 删书/卸载清空历史栈
      runtime.discardDeletedBook('b-hist');
      assert.deepEqual(runtime.getHistoryState(), { canGoBack: false, canGoForward: false });
      assert.ok(historyStates.length > 0 && historyStates.at(-1).canGoBack === false);
    } finally {
      Date.now = origNow;
    }
  });

  test.it('Phase 2: state.phase 单一真源 FSM 与单一 reconcileOnVisible() 确定性顺序', async () => {
    const order = [];
    const renderer = createFakeRenderer({
      async onDisplay(target) {
        order.push(`display:${target}`);
      }
    });
    const { state, ui, runtime } = createHarness({
      ui: {
        applyExternalPreferences(p) { order.push(`prefs:${p.theme}`); },
        showLoadError(msg) { order.push(`error:${msg}`); }
      },
      persistence: {
        acceptRemotePosition(meta) {
          order.push(`acceptPos:${meta.pos?.anchor || ''}`);
          return meta.pos?.anchor || null;
        },
        resumeOnVisible() { order.push('resumeTimer'); }
      }
    });

    assert.equal(state.phase, 'idle');
    assert.equal(state.isBookLoaded, false);
    assert.equal(state.isLayoutStable, false);
    assert.throws(() => { state.isBookLoaded = true; }, TypeError);

    state.book = { spine: [{ index: 0, zipPath: 'c0.xhtml' }] };
    state.renderer = renderer;
    state.currentBookId = 'b-vis';
    state.bookEpoch = 'ep-1';
    state.phase = 'ready';
    assert.equal(state.isBookLoaded, true);
    assert.equal(state.isLayoutStable, true);

    const origGetMeta = EpubStorage.getBookMeta;
    const origGetPrefs = EpubStorage.getPreferences;
    let metaCalls = 0;
    try {
      // 1) 正常切回：单次 getBookMeta + getPreferences，顺序为 偏好 -> 远端位置 -> 恢复计时
      EpubStorage.getBookMeta = async () => { metaCalls++; return { id: 'b-vis', epoch: 'ep-1', pos: { anchor: 'p:0:400', observedAt: 9999 } }; };
      EpubStorage.getPreferences = async () => ({ theme: 'sepia' });
      await runtime.reconcileOnVisible();
      assert.equal(metaCalls, 1, 'reconcileOnVisible 仅发 1 次 getBookMeta');
      assert.deepEqual(order, ['prefs:sepia', 'acceptPos:p:0:400', 'display:p:0:400', 'resumeTimer']);

      // 2) 已被删除或 epoch 变更：立即丢弃并提示，不执行偏好/位置/计时恢复
      order.length = 0;
      EpubStorage.getBookMeta = async () => null;
      await runtime.reconcileOnVisible();
      assert.equal(state.phase, 'idle');
      assert.equal(state.isBookLoaded, false);
      assert.equal(order.length, 1);
      assert.match(order[0], /^error:这本书已从书架删除/);
      assert.equal(ui.error, null);
    } finally {
      EpubStorage.getBookMeta = origGetMeta;
      EpubStorage.getPreferences = origGetPrefs;
    }
  });

  test.it('v3.10.0 回归：cancelPendingLoad 之后 visibilitychange 监听仍保持有效', async () => {
    const visListeners = [];
    const origDoc = global.document;
    global.document = {
      visibilityState: 'visible',
      hidden: false,
      addEventListener(type, fn, opts) {
        if (type === 'visibilitychange') visListeners.push({ fn, signal: opts?.signal });
      }
    };
    const origGetMeta = EpubStorage.getBookMeta;
    const origGetPrefs = EpubStorage.getPreferences;
    let metaCalls = 0;
    try {
      EpubStorage.getBookMeta = async () => { metaCalls++; return { id: 'b-keep', epoch: 'e1' }; };
      EpubStorage.getPreferences = async () => ({});
      const { runtime, state } = createHarness();
      await runtime.mount();
      runtime.cancelPendingLoad();
      state.currentBookId = 'b-keep';
      state.bookEpoch = 'e1';
      state.phase = 'ready';

      const active = visListeners.filter((l) => !l.signal?.aborted);
      assert.equal(active.length, 1, 'cancelPendingLoad 后应重绑唯一活跃的 visibilitychange 监听');
      await active[0].fn();
      await flushAsync();
      assert.equal(metaCalls, 1, '触发 visibilitychange 应正常执行 reconcileOnVisible');
      runtime.unmount();
    } finally {
      global.document = origDoc;
      EpubStorage.getBookMeta = origGetMeta;
      EpubStorage.getPreferences = origGetPrefs;
    }
  });

  test.it('T8: openBook preserves savedPos.observedAt instead of overwriting with Date.now()', async () => {
    const origOpen = EpubBook.open;
    const origCreate = EpubRenderer.create;
    const origGetBundle = EpubStorage.getBookOpenBundle;
    const origRecordOpened = EpubStorage.recordBookOpened;
    const origGetCover = EpubStorage.getCover;
    try {
      const fakeBook = {
        metadata: { title: 'Obs Book', author: 'A', writingMode: 'horizontal-tb' },
        spine: [{ index: 0, zipPath: 'ch1.xhtml' }],
        toc: [],
        destroy() {}
      };
      const fakeRenderer = createFakeRenderer();
      fakeRenderer.getCurrentLocation = () => ({
        anchor: 'p:0:120',
        spineIndex: 0,
        offset: 120,
        href: 'ch1.xhtml',
        percentage: 15,
        page: 2,
        total: 10
      });
      EpubBook.open = async () => fakeBook;
      EpubRenderer.create = () => fakeRenderer;
      EpubStorage.recordBookOpened = async () => ({ id: 'b-obs', epoch: 'ep-obs' });
      EpubStorage.getCover = async () => ({ size: 1 });

      // 场景 1：savedPos 带历史 observedAt = 1000
      EpubStorage.getBookOpenBundle = async () => ({
        meta: { id: 'b-obs', epoch: 'ep-obs', pos: { anchor: 'p:0:120', percentage: 15, observedAt: 1000 } },
        prefs: {},
        highlights: [],
        bookmarks: []
      });
      const { state, runtime } = createHarness();
      await runtime.openBook(new ArrayBuffer(8), 'b-obs', 'obs.epub');
      assert.equal(state.currentStableAnchor, 'p:0:120');
      assert.equal(state.currentStableObservedAt, 1000, 'openBook 恢复 savedPos 必须保留原始 observedAt=1000');

      // 场景 2：savedPos 缺 observedAt 与 timestamp，应回退 0 而非 Date.now()
      EpubStorage.getBookOpenBundle = async () => ({
        meta: { id: 'b-obs-zero', epoch: 'ep-zero', pos: { anchor: 'p:0:120', percentage: 15 } },
        prefs: {},
        highlights: [],
        bookmarks: []
      });
      await runtime.openBook(new ArrayBuffer(8), 'b-obs-zero', 'zero.epub');
      assert.equal(state.currentStableObservedAt, 0, 'savedPos 缺少 observedAt 时应回退 0 而非强覆 Date.now()');
      runtime.unmount();
    } finally {
      EpubBook.open = origOpen;
      EpubRenderer.create = origCreate;
      EpubStorage.getBookOpenBundle = origGetBundle;
      EpubStorage.recordBookOpened = origRecordOpened;
      EpubStorage.getCover = origGetCover;
    }
  });

  test.it('T7: concurrent visibilitychange(visible) and pageshow(persisted) execute reconcileOnVisible only once', async () => {
    const origGetMeta = EpubStorage.getBookMeta;
    const origGetPrefs = EpubStorage.getPreferences;
    let metaCalls = 0;
    let resolveMeta;
    try {
      EpubStorage.getBookMeta = () => {
        metaCalls++;
        return new Promise((resolve) => { resolveMeta = resolve; });
      };
      EpubStorage.getPreferences = async () => ({ theme: 'light' });

      const { state, runtime } = createHarness();
      await runtime.mount();
      state.currentBookId = 'b-bfcache';
      state.bookEpoch = 'ep-bf';
      state.phase = 'ready';

      const p1 = runtime.reconcileOnVisible();
      const p2 = runtime.reconcileOnVisible();
      assert.equal(metaCalls, 1, '并发 visibilitychange(visible) + pageshow(persisted) 必须单飞仅调用 1 次 getBookMeta');
      resolveMeta({ id: 'b-bfcache', epoch: 'ep-bf' });
      await Promise.all([p1, p2]);

      // 结束后再次触发应允许发起新一轮对账
      const p3 = runtime.reconcileOnVisible();
      assert.equal(metaCalls, 2, '单飞结束后下一次 reconcileOnVisible 应正常发起新对账');
      resolveMeta({ id: 'b-bfcache', epoch: 'ep-bf' });
      await p3;
      runtime.unmount();
    } finally {
      EpubStorage.getBookMeta = origGetMeta;
      EpubStorage.getPreferences = origGetPrefs;
    }
  });

  test.it('T6: replace backup-restored keeps currently open book alive when still in shelf, refreshes bookEpoch and syncs backup position; unloads only when book removed', async () => {
    const origGetMeta = EpubStorage.getBookMeta;
    const origGetPrefs = EpubStorage.getPreferences;
    const displayed = [];
    const renderer = createFakeRenderer({
      onDisplay(t) { displayed.push(t); }
    });
    const forceSynced = [];
    const { state, ui, runtime } = createHarness({
      persistence: {
        forceSyncPosition(meta) {
          forceSynced.push(meta?.pos?.anchor || null);
          return meta?.pos?.anchor || null;
        }
      }
    });
    await runtime.mount();
    state.book = { spine: [{ index: 0, zipPath: 'c0.xhtml' }] };
    state.renderer = renderer;
    state.currentBookId = 'b-replace';
    state.bookEpoch = 'ep-old';
    state.currentStableAnchor = 'p:2:500';
    state.currentStableObservedAt = 9000;
    state.phase = 'ready';

    try {
      assert.equal(typeof runtime.reconcileAfterBackupReplace, 'function', 'ReaderRuntime 应导出 reconcileAfterBackupReplace');
      EpubStorage.getPreferences = async () => ({ theme: 'light' });

      // 1. 书仍存在（即使 epoch 变了且备份位置更旧）：保活、刷新 bookEpoch 并强制同步备份位置
      EpubStorage.getBookMeta = async () => ({
        id: 'b-replace',
        epoch: 'ep-new',
        time: 42,
        pos: { anchor: 'p:1:100', percentage: 18, observedAt: 3000 }
      });
      const kept = await runtime.reconcileAfterBackupReplace();
      assert.equal(kept, true, '备份中仍存在该书时应保活不卸载');
      assert.equal(state.isBookLoaded, true);
      assert.equal(state.bookEpoch, 'ep-new', 'replace 恢复后必须刷新 state.bookEpoch');
      assert.equal(state.activeReadingSeconds, 42);
      assert.deepEqual(forceSynced, ['p:1:100']);
      assert.deepEqual(displayed, ['p:1:100'], '即使备份 observedAt 更旧也应强制对齐备份位置');

      // 2. 书不存在于新备份中：卸载当前书并提示
      EpubStorage.getBookMeta = async () => null;
      const keptAfterDelete = await runtime.reconcileAfterBackupReplace();
      assert.equal(keptAfterDelete, false);
      assert.equal(state.phase, 'idle');
      assert.equal(state.isBookLoaded, false);
      assert.ok(ui.error, '备份移除当前书时应展示加载错误提示');
      runtime.unmount();
    } finally {
      EpubStorage.getBookMeta = origGetMeta;
      EpubStorage.getPreferences = origGetPrefs;
    }
  });

  test.it('T4: cancelPendingLoad aborts hung loadBook()/display() in openBook and unblocks next openBook(B)', async () => {
    const origOpen = EpubBook.open;
    const origCreate = EpubRenderer.create;
    const origGetBundle = EpubStorage.getBookOpenBundle;
    const origRecordOpened = EpubStorage.recordBookOpened;
    const origGetCover = EpubStorage.getCover;
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const makeBook = (title) => ({
        metadata: { title, author: 'A', writingMode: 'horizontal-tb' },
        spine: [{ index: 0, zipPath: 'ch1.xhtml' }],
        toc: [],
        destroyed: false,
        destroy() { this.destroyed = true; }
      });

      let rejectHungDisplay = null;
      let enteredDisplayA = null;
      const enteredDisplayAPromise = new Promise((r) => { enteredDisplayA = r; });
      const rendererA = createFakeRenderer();
      rendererA.destroyCalls = 0;
      const origDestroyA = rendererA.destroy.bind(rendererA);
      rendererA.destroy = () => { rendererA.destroyCalls++; origDestroyA(); };
      rendererA.display = () => {
        enteredDisplayA();
        return new Promise((_resolve, reject) => { rejectHungDisplay = reject; });
      };

      const rendererB = createFakeRenderer();
      let createCount = 0;
      EpubRenderer.create = () => (++createCount === 1 ? rendererA : rendererB);
      EpubBook.open = async () => makeBook(createCount <= 1 ? 'Book A' : 'Book B');
      EpubStorage.getBookOpenBundle = async (bookId) => ({
        meta: { id: bookId, epoch: `ep-${bookId}`, pos: { anchor: 'p:0:10', percentage: 5, observedAt: 100 } },
        prefs: {},
        highlights: [],
        bookmarks: []
      });
      EpubStorage.recordBookOpened = async (bookId) => ({ id: bookId, epoch: `ep-${bookId}` });
      EpubStorage.getCover = async () => ({ size: 1 });

      const { state, runtime } = createHarness();
      await runtime.mount();

      await withMutedConsole(async () => {
        const openAPromise = runtime.openBook(new ArrayBuffer(8), 'book-A', 'a.epub');
        await enteredDisplayAPromise;

        runtime.cancelPendingLoad();
        const startedB = Date.now();
        const openBPromise = runtime.openBook(new ArrayBuffer(8), 'book-B', 'b.epub');

        // 模拟被抛弃的 display() 稍后产生残余错误：不得触发 unhandledRejection
        if (rejectHungDisplay) rejectHungDisplay(new Error('late cancelled render error'));

        const timeoutRace = Promise.race([
          openBPromise.then(() => 'completed'),
          new Promise((resolve) => setTimeout(() => resolve('timeout'), 300))
        ]);
        const raceResult = await timeoutRace;
        assert.equal(raceResult, 'completed', 'cancelPendingLoad 必须立即打断挂起的 display() 并放行后续 openBook(B)');
        assert.ok(Date.now() - startedB < 300, 'openBook(B) 应在取消 A 后迅速完成');

        await assert.rejects(openAPromise, { name: 'AbortError' });
        assert.ok(rendererA.destroyCalls >= 1, '取消挂起的渲染时应立即销毁旧渲染器');
        assert.equal(state.currentBookId, 'book-B');
        assert.equal(state.phase, 'ready');

        // 同样验证挂起 loadBook() 也可被取消打断
        let enteredLoadC = null;
        const enteredLoadCPromise = new Promise((r) => { enteredLoadC = r; });
        const rendererC = createFakeRenderer();
        rendererC.destroyCalls = 0;
        const origDestroyC = rendererC.destroy.bind(rendererC);
        rendererC.destroy = () => { rendererC.destroyCalls++; origDestroyC(); };
        rendererC.loadBook = () => {
          enteredLoadC();
          return new Promise(() => {});
        };
        EpubRenderer.create = () => rendererC;

        const openCPromise = runtime.openBook(new ArrayBuffer(8), 'book-C', 'c.epub');
        await enteredLoadCPromise;
        runtime.cancelPendingLoad();
        const cancelResult = await Promise.race([
          openCPromise.then(() => 'ok', (err) => err?.name || 'err'),
          new Promise((resolve) => setTimeout(() => resolve('timeout'), 300))
        ]);
        assert.equal(cancelResult, 'AbortError', '挂起的 loadBook() 必须可被 cancelPendingLoad 立即打断');
        assert.ok(rendererC.destroyCalls >= 1, '取消挂起的 loadBook() 应立即销毁渲染器');
        assert.equal(state.phase, 'idle');
      }, ['warn']);

      await flushAsync(4);
      assert.equal(unhandled.length, 0, '取消挂起渲染期间不得产生任何 unhandledRejection');
      runtime.unmount();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      EpubBook.open = origOpen;
      EpubRenderer.create = origCreate;
      EpubStorage.getBookOpenBundle = origGetBundle;
      EpubStorage.recordBookOpened = origRecordOpened;
      EpubStorage.getCover = origGetCover;
    }
  });

  test.it('T11: createReaderState().prefs 与 Utils.normalizePreferences({}) 单一真源一致且不再暴露私有 posTimer/readingTimer', () => {
    const s = ReaderRuntime.createReaderState();
    assert.deepEqual(s.prefs, Utils.normalizePreferences({}), 'createReaderState().prefs 应直接复用 Utils.normalizePreferences({})');
    assert.equal('posTimer' in s, false, 'posTimer 应由 ReaderPersistence 私有托管而非挂在共享 state');
    assert.equal('readingTimer' in s, false, 'readingTimer 应由 ReaderPersistence 私有托管而非挂在共享 state');
  });

  test.it('T12: cold start loadFileByBookId uses single getBookOpenBundle({ includeFile: true, onPreferences }), calls ensureWritingMode before recordBookOpened, and hydrates units once', async () => {
    const order = [];
    let bundleCalls = 0;
    let getFileCalls = 0;
    let getMetaCalls = 0;
    let getPrefsCalls = 0;
    let isDeletedCalls = 0;
    let openOptsSeen = null;
    let ensureModeArg = undefined;
    let hydrateCalls = 0;
    let resolveBundle = null;
    let bundleOptsSeen = null;

    EpubStorage.getFile = async () => { getFileCalls++; return null; };
    EpubStorage.getBookMeta = async () => { getMetaCalls++; return null; };
    EpubStorage.getPreferences = async () => { getPrefsCalls++; return {}; };
    EpubStorage.isBookDeleted = async () => { isDeletedCalls++; return false; };
    EpubStorage.getBookOpenBundle = (bookId, opts) => {
      bundleCalls++;
      bundleOptsSeen = opts;
      return new Promise((resolve) => {
        resolveBundle = () => resolve({
          meta: {
            id: bookId,
            epoch: 'ep-cold',
            writingMode: 'vertical-rl',
            hasFile: true,
            pos: { anchor: 'p:0:10', percentage: 5, observedAt: 500 },
            speed: { contentUnitCount: 200, contentUnitVersion: 1, chapterUnits: [100, 100] }
          },
          prefs: { theme: 'dark', fontSize: 22 },
          highlights: [{ id: 'r:0:1:2', text: 'hi' }],
          bookmarks: [{ id: 'p:0:1', anchor: 'p:0:1' }],
          file: { bookId, filename: 'cold.epub', blob: new Blob(['epub']), data: new Blob(['epub']) }
        });
      });
    };
    EpubStorage.recordBookOpened = async (_id, ident) => {
      order.push(`recordBookOpened:${ident?.writingMode || ''}`);
      return { epoch: 'ep-cold', ...ident };
    };

    const fakeBook = {
      metadata: { title: 'Cold Book', author: 'A', writingMode: 'horizontal-tb' },
      spine: [{ index: 0, zipPath: 'c0.xhtml' }, { index: 1, zipPath: 'c1.xhtml' }],
      toc: [],
      async ensureWritingMode(cached) {
        ensureModeArg = cached;
        this.metadata.writingMode = cached || 'horizontal-tb';
        order.push(`ensureWritingMode:${cached}`);
        return this.metadata.writingMode;
      },
      hydrateCachedUnits(units) {
        hydrateCalls++;
        order.push(`hydrateCachedUnits:${units.length}`);
        return true;
      },
      async getCoverBlob() { return null; },
      destroy() {}
    };
    const fakeRenderer = createFakeRenderer();
    const origLoadBook = fakeRenderer.loadBook.bind(fakeRenderer);
    fakeRenderer.loadBook = async (...args) => {
      order.push('renderer.loadBook');
      return origLoadBook(...args);
    };
    global.EpubBook = {
      async open(_data, opts) {
        openOptsSeen = opts;
        order.push('EpubBook.open');
        return fakeBook;
      }
    };
    global.EpubRenderer = { create: () => fakeRenderer };

    const { state, ui, runtime } = createHarness({
      ui: {
        syncPrefsToControls() { order.push(`syncPrefs:${state.prefs.theme}`); }
      }
    });

    const loadP = runtime.loadFileByBookId('book-cold');
    await flushAsync();
    assert.equal(bundleCalls, 1);
    assert.equal(bundleOptsSeen?.includeFile, true, 'loadFileByBookId 必须以 includeFile: true 调用单事务 getBookOpenBundle');
    assert.equal(typeof bundleOptsSeen?.onPreferences, 'function', 'loadFileByBookId 必须传入 onPreferences 立即应用主题');

    // 在 files Blob 尚未返回前先触发 onPreferences
    bundleOptsSeen.onPreferences({ theme: 'dark', fontSize: 22 });
    assert.equal(state.prefs.theme, 'dark');
    assert.ok(order.includes('syncPrefs:dark'), '主题必须在 file Blob 返回前即同步应用');

    resolveBundle();
    await loadP;

    assert.equal(bundleCalls, 1, '冷启动全程仅调用 1 次 getBookOpenBundle');
    assert.equal(getFileCalls, 0, '冷启动不得额外调用 getFile');
    assert.equal(getMetaCalls, 0, '冷启动不得额外调用 getBookMeta');
    assert.equal(getPrefsCalls, 0, '冷启动不得额外调用 getPreferences');
    assert.equal(isDeletedCalls, 0, '冷启动不得额外调用 isBookDeleted');
    assert.equal(openOptsSeen?.deferWritingModeDetect, true, 'openBook 必须传入 deferWritingModeDetect: true');
    assert.equal(ensureModeArg, 'vertical-rl');
    assert.equal(hydrateCalls, 1, 'hydrateCachedUnits 全程只能执行 1 次');
    assert.ok(
      order.indexOf('ensureWritingMode:vertical-rl') < order.indexOf('recordBookOpened:vertical-rl'),
      'ensureWritingMode 必须在 recordBookOpened 之前完成'
    );
    assert.ok(
      order.indexOf('ensureWritingMode:vertical-rl') < order.indexOf('renderer.loadBook'),
      'ensureWritingMode 必须在 _initializeBook / renderer.loadBook 之前完成'
    );
    runtime.unmount();
  });

  test.it('T12: loadFileByBookId fails fast without 3x200ms retry loop when file record is missing', async () => {
    let bundleCalls = 0;
    let getFileCalls = 0;
    EpubStorage.getFile = async () => { getFileCalls++; return null; };
    EpubStorage.getBookOpenBundle = async () => {
      bundleCalls++;
      return { meta: { id: 'missing-f', hasFile: true }, prefs: {}, highlights: [], bookmarks: [], file: null };
    };
    const { ui, runtime } = createHarness();
    const t0 = Date.now();
    await runtime.loadFileByBookId('missing-f');
    const elapsed = Date.now() - t0;
    assert.equal(bundleCalls, 1);
    assert.equal(getFileCalls, 0);
    assert.ok(elapsed < 150, `缺失文件应立即失败而不执行 3x200ms 空转重试 (elapsed=${elapsed}ms)`);
    assert.match(ui.error, /缓存不存在|重新导入/);
  });

  test.it('T14: navigation during pending resize/typography invokes ui.flushReflowBeforeNav synchronously before renderer.next() and navigateTo() without state.resizePromise', async () => {
    const freshState = ReaderRuntime.createReaderState();
    assert.equal('resizePromise' in freshState, false, 'createReaderState 不再包含 resizePromise');

    const order = [];
    const renderer = createFakeRenderer({
      onNext() { order.push('renderer.next'); },
      onDisplay(t) { order.push(`renderer.display:${t}`); }
    });
    global.EpubBook = {
      async open() {
        return {
          metadata: { title: 'FlushNavBook' },
          spine: [{ index: 0, zipPath: 'c0.xhtml' }, { index: 1, zipPath: 'c1.xhtml' }],
          async getCoverBlob() { return null; },
          destroy() {}
        };
      }
    };
    global.EpubRenderer = { create: () => renderer };

    const { state, runtime } = createHarness({
      ui: {
        flushReflowBeforeNav() {
          if (!state.isResizing) return false;
          order.push('ui.flushReflowBeforeNav');
          state.isResizing = false;
          return true;
        }
      }
    });
    await runtime.openBook(new Uint8Array([1]), 'b-flush-nav', 'f.epub');
    order.length = 0;

    // 1. resize 防抖期间点击下一页（coalesce: false）：先同步 flush 再翻页，不拒翻
    state.isResizing = true;
    const nextRes = await runtime.next();
    assert.equal(nextRes, true, 'pending resize 期间翻页应同步 flush 后立即执行');
    assert.deepEqual(order, ['ui.flushReflowBeforeNav', 'renderer.next']);
    assert.equal(state.isResizing, false);

    // 2. resize 防抖期间显式跳转（coalesce: true）：先同步 flush 再 display
    order.length = 0;
    state.isResizing = true;
    const navRes = await runtime.navigateTo('c1.xhtml');
    assert.equal(navRes, true);
    assert.deepEqual(order, ['ui.flushReflowBeforeNav', 'renderer.display:c1.xhtml']);
    assert.equal(state.isResizing, false);
    runtime.unmount();
  });
});
