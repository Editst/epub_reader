'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createMockDocument, createFakeClock, flushAsync, withMutedConsole } = require('../../helpers/browser_env');
const { createWindowMock, createMockRenderer, extractHtmlIds } = require('../../helpers/reader_mocks');

function runReaderEntry(options = {}) {
  const { document } = createMockDocument(extractHtmlIds('src/reader/reader.html'), { strictGetElementById: true });
  const win = createWindowMock();
  win.document = document;
  win.location = { search: options.search || '', href: 'reader.html' };
  win.history = { replaceState() {} };

  const logs = [];
  const errors = [];
  let deletionCb = null;
  let deletionUnsubCalls = 0;
  let deletionSubCalls = 0;
  const loadedBooks = [];
  let discardedId = null;
  let showLoadErrorMsg = null;

  const makeMod = (name, extra = {}) => ({
    ...extra,
    init() { logs.push(`${name}:init`); },
    mount(ctx) { logs.push(`${name}:mount`); if (extra.mount) return extra.mount(ctx); },
    unmount() { logs.push(`${name}:unmount`); if (extra.unmount) return extra.unmount(); }
  });

  const uiMock = {
    bindRuntime() { logs.push('ui:bindRuntime'); },
    mount() { logs.push('ui:mount'); },
    syncPrefsToControls() { logs.push('ui:syncPrefs'); },
    showLoadError(msg) { showLoadErrorMsg = msg; }
  };
  const persistenceMock = {
    mount() { logs.push('persistence:mount'); }
  };
  const stateMock = { prefs: { theme: 'light' }, isBookLoaded: false };
  let capturedLifecycle = null;
  let capturedFeatureHooks = null;

  const sandbox = {
    console: {
      log() {},
      warn() {},
      error(...args) { errors.push(args.map(String).join(' ')); }
    },
    document,
    window: win,
    URLSearchParams,
    Promise,
    ImageViewer: makeMod('ImageViewer', options.ImageViewer),
    Annotations: makeMod('Annotations', options.Annotations),
    TOC: makeMod('TOC', options.TOC),
    Search: makeMod('Search', options.Search),
    Bookmarks: makeMod('Bookmarks', options.Bookmarks),
    Highlights: makeMod('Highlights', options.Highlights),
    EpubStorage: {
      async getPreferences() {
        logs.push('storage:getPreferences');
        if (options.pendingPrefs) return options.pendingPrefs;
        if (options.failPrefs) throw new Error('prefs load error');
        return options.prefs || { theme: 'sepia', fontSize: 20 };
      },
      subscribeBookDeletion(cb) {
        deletionSubCalls++;
        deletionCb = cb;
        return () => { deletionUnsubCalls++; };
      }
    },
    ReaderUi: {
      createReaderUi({ state, featureHooks }) {
      capturedFeatureHooks = featureHooks || capturedFeatureHooks;
        logs.push(`ui:create:${state.prefs.theme}`);
        return uiMock;
      }
    },
    ReaderPersistence: {
      createReaderPersistence() {
        logs.push('persistence:create');
        return persistenceMock;
      }
    },
    ReaderRuntime: {
      createReaderState() {
        logs.push('runtime:createState');
        return stateMock;
      },
      createReaderRuntime({ moduleLifecycle }) {
        capturedLifecycle = moduleLifecycle;
        logs.push('runtime:create');
        return {
          async mount() { logs.push('runtime:mount'); },
          async loadFileByBookId(bookId, opts) { loadedBooks.push({ bookId, opts }); },
          hasPendingOpen() { return false; },
          discardDeletedBook(id) {
            discardedId = id;
            return id === 'book-active';
          }
        };
      }
    }
  };
  win.window = win;
  sandbox.globalThis = win;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync('src/reader/reader.js', 'utf8'), sandbox, { filename: path.resolve('src/reader/reader.js') });

  return {
    document,
    win,
    logs,
    errors,
    loadedBooks,
    stateMock,
    getLifecycle: () => capturedLifecycle,
    getFeatureHooks: () => capturedFeatureHooks,
    getDeletionSubCalls: () => deletionSubCalls,
    getDeletionUnsubCalls: () => deletionUnsubCalls,
    emitDeletion: (id) => deletionCb && deletionCb(id),
    getDiscardedId: () => discardedId,
    getShowLoadErrorMsg: () => showLoadErrorMsg
  };
}

test.describe('Reader 入口装配与生命周期集成', () => {
  test.it('bootstrap 按序初始化模块、装配三层并消费 URL ?bookId=&target=（单事务冷启动跳过独立 getPreferences）', async () => {
    const env = runReaderEntry({
      search: '?bookId=book-42&target=p%3A2%3A100'
    });
    env.document.dispatchEvent('DOMContentLoaded');
    await flushAsync();

    assert.deepEqual(env.logs.slice(0, 14), [
      'ImageViewer:init',
      'Annotations:init',
      'TOC:init',
      'Search:init',
      'Bookmarks:init',
      'Highlights:init',
      'runtime:createState',
      'ui:create:light',
      'persistence:create',
      'runtime:create',
      'ui:bindRuntime',
      'ui:mount',
      'persistence:mount',
      'runtime:mount'
    ]);
    assert.ok(env.logs.includes('persistence:mount'));
    assert.ok(env.logs.includes('runtime:mount'));
    assert.equal(env.logs.includes('storage:getPreferences'), false, '携带 ?bookId= 时由 loadFileByBookId 单事务加载偏好');
    assert.equal(env.loadedBooks.length, 1);
    assert.equal(env.loadedBooks[0].bookId, 'book-42');
    assert.equal(env.loadedBooks[0].opts.targetCfi, 'p:2:100');
    assert.equal(env.errors.length, 0);
  });

  test.it('欢迎页偏好读取挂起时先完成交互绑定，返回后再同步偏好控件', async () => {
    let resolvePrefs;
    const pendingPrefs = new Promise((resolve) => { resolvePrefs = resolve; });
    const env = runReaderEntry({
      search: '',
      pendingPrefs
    });
    env.document.dispatchEvent('DOMContentLoaded');
    await flushAsync();

    assert.ok(env.logs.includes('ui:bindRuntime'), '偏好返回前必须已绑定按钮与拖放');
    assert.ok(env.logs.includes('ui:mount'));
    assert.ok(env.logs.includes('persistence:mount'));
    assert.ok(env.logs.includes('runtime:mount'));
    assert.equal(env.logs.includes('ui:syncPrefs'), false, '偏好未返回前不提前同步');

    resolvePrefs({ theme: 'dark' });
    await flushAsync();

    assert.ok(env.logs.includes('ui:syncPrefs'));
    assert.equal(env.stateMock.prefs.theme, 'dark');
    assert.equal(env.loadedBooks.length, 0);
    assert.equal(env.errors.length, 0);
  });

  test.it('createModuleLifecycle 对单模块同步/异步异常进行隔离，不阻断兄弟模块挂载', async () => {
    const env = runReaderEntry({
      Annotations: { mount() { throw new Error('sync mount boom'); } },
      Bookmarks: { async mount() { throw new Error('async mount boom'); } }
    });
    env.document.dispatchEvent('DOMContentLoaded');
    await flushAsync();

    const lifecycle = env.getLifecycle();
    assert.ok(lifecycle);
    lifecycle.mount({ book: {} });
    await flushAsync();

    assert.ok(env.logs.includes('ImageViewer:mount'));
    assert.ok(env.logs.includes('TOC:mount'));
    assert.ok(env.logs.includes('Search:mount'));
    assert.ok(env.logs.includes('Highlights:mount'));
    assert.equal(env.errors.length, 2, '同步与异步模块异常均应被捕获并记录日志');

    lifecycle.unmount();
    assert.ok(env.logs.includes('Highlights:unmount'));
  });

  test.it('subscribeBookDeletion 拦截删书通知，pagehide 解绑与 pageshow(persisted) 自动重挂', async () => {
    const env = runReaderEntry({ failPrefs: true });
    env.document.dispatchEvent('DOMContentLoaded');
    await flushAsync();

    assert.equal(env.getDeletionSubCalls(), 1);
    env.emitDeletion('other-book');
    assert.equal(env.getDiscardedId(), 'other-book');
    assert.equal(env.getShowLoadErrorMsg(), null);

    env.emitDeletion('book-active');
    assert.match(env.getShowLoadErrorMsg(), /已从书架删除/);

    env.win.dispatchEvent('pagehide');
    assert.equal(env.getDeletionUnsubCalls(), 1);

    // 非 bfcache 恢复不重挂，persisted=true 时重挂
    env.win.dispatchEvent('pageshow', { persisted: false });
    assert.equal(env.getDeletionSubCalls(), 1);
    env.win.dispatchEvent('pageshow', { persisted: true });
    assert.equal(env.getDeletionSubCalls(), 2);
  });

  test.it('featureHooks 完整桥接 TOC / Bookmarks / Search / Highlights / Annotations 回调', async () => {
    const called = [];
    const env = runReaderEntry({
      TOC: {
        setActive: (h) => called.push(`toc:active:${h}`),
        toggle: () => called.push('toc:toggle'),
        close: () => called.push('toc:close')
      },
      Bookmarks: {
        isBookmarked: (a) => { called.push(`bm:check:${a}`); return true; },
        toggle: (a) => called.push(`bm:toggle:${a}`),
        closePanel: () => called.push('bm:close')
      },
      Search: {
        togglePanel: () => called.push('search:toggle'),
        closePanel: () => called.push('search:close')
      },
      Highlights: {
        closePanels: () => called.push('hl:close')
      },
      Annotations: {
        tryHandleLinkClick: (p) => { called.push(`anno:${p.href}`); return true; }
      }
    });
    env.document.dispatchEvent('DOMContentLoaded');
    await flushAsync();

    const hooks = env.getFeatureHooks();
    assert.ok(hooks, '应向三层注入 featureHooks');
    hooks.onChapterChange('ch1.xhtml');
    assert.equal(hooks.isBookmarked('p:0:1', 'Ch1', 0.1), true);
    hooks.toggleBookmark('p:0:1', 'Ch1', 0.1);
    hooks.toggleToc();
    hooks.closeToc();
    hooks.toggleSearch();
    hooks.closeSearch();
    hooks.closeBookmarks();
    hooks.closeFloatingPanels();
    assert.equal(hooks.tryHandleLinkClick({ href: '#fn1' }), true);
    assert.deepEqual(called, [
      'toc:active:ch1.xhtml',
      'bm:check:p:0:1',
      'bm:toggle:p:0:1',
      'toc:toggle',
      'toc:close',
      'search:toggle',
      'search:close',
      'bm:close',
      'hl:close',
      'anno:#fn1'
    ]);
  });

  test.it('真实三层联调：ReaderUi + ReaderPersistence + ReaderRuntime 协同重排保速与开书失败零覆写', async () => {
    const { document } = createMockDocument(extractHtmlIds('src/reader/reader.html'), { strictGetElementById: true });
    const clock = createFakeClock();
    const win = createWindowMock(clock);
    win.document = document;
    win.location = { search: '', href: 'reader.html', pathname: '/reader/reader.html', hash: '' };
    win.history = { replaceState() {} };

    const savedBundles = [];
    const storageStub = {
      getPreferences: async () => ({ theme: 'light', fontSize: 18, lineHeight: 1.8, layout: 'paginated' }),
      savePreferences: async () => {},
      getBookOpenBundle: async (bookId) => ({
        prefs: { theme: 'light', fontSize: 18, lineHeight: 1.8, layout: 'paginated' },
        meta: bookId === 'book-real'
          ? {
            epoch: 'ep-real',
            pos: { anchor: 'p:0:100', percentage: 10 },
            time: 120,
            speed: { contentUnitCount: 20000, contentUnitVersion: 1, chapterUnits: [10000, 10000], samples: [{ units: 300, seconds: 30 }] }
          }
          : { epoch: 'ep-fail', pos: { anchor: 'p:1:500', percentage: 60 }, time: 300 },
        highlights: [],
        bookmarks: []
      }),
      recordBookOpened: async (_id, _ident, epoch) => ({ epoch: epoch || 'ep-real' }),
      getBookMeta: async () => null,
      getCover: async () => 'existing',
      saveCover: async () => {},
      savePosition: async () => {},
      saveReadingSpeed: async () => {},
      flushSessionBundle: async (bookId, bundle) => { savedBundles.push({ bookId, bundle }); },
      savePendingFlushSync: () => 'tok-1',
      clearPendingFlushSync: () => {},
      subscribeSync: () => () => {}
    };

    const renderer = createMockRenderer({
      currentLocation: { anchor: 'p:0:100', spineIndex: 0, offset: 100, href: 'ch1.xhtml', percentage: 10, page: 1, total: 5 }
    });
    renderer.setTypography = (patch) => {
      renderer.typographyCalls.push(patch);
      // 模拟真实 EpubRenderer 同步重排并携带 turnType: 'reflow'
      renderer.emit('relocated', {
        anchor: 'p:0:120',
        spineIndex: 0,
        offset: 120,
        href: 'ch1.xhtml',
        percentage: 15,
        page: 2,
        total: 6,
        turnType: 'reflow'
      });
    };

    const sandbox = {
      console,
      document,
      window: win,
      navigator: {},
      chrome: global.chrome,
      Promise,
      Blob,
      URL,
      URLSearchParams,
      AbortController,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      Date: { now: clock.DateNow },
      Utils: global.Utils,
      EpubAnchor: global.EpubAnchor,
      EpubStorage: storageStub,
      EpubBook: {
        async open(data) {
          return {
            metadata: { title: data === 'fail' ? 'Bad Book' : 'Real Book', author: 'Tester' },
            spine: [{ index: 0, zipPath: 'ch1.xhtml' }, { index: 1, zipPath: 'ch2.xhtml' }],
            toc: [{ label: 'Ch 1', href: 'ch1.xhtml' }],
            hydrateCachedUnits: () => true,
            getCoverBlob: async () => null,
            destroy() {}
          };
        }
      },
      EpubRenderer: { create: () => renderer }
    };
    win.window = win;
    sandbox.globalThis = win;
    vm.createContext(sandbox);
    for (const file of ['src/reader/reader-runtime.js', 'src/reader/reader-ui.js', 'src/reader/reader-persistence.js']) {
      vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: path.resolve(file) });
    }
    sandbox.ReaderRuntime = win.ReaderRuntime;
    sandbox.ReaderUi = win.ReaderUi;
    sandbox.ReaderPersistence = win.ReaderPersistence;

    const state = win.ReaderRuntime.createReaderState();
    const ui = win.ReaderUi.createReaderUi({ state, featureHooks: {} });
    const persistence = win.ReaderPersistence.createReaderPersistence({ state, ui, featureHooks: {} });
    const runtime = win.ReaderRuntime.createReaderRuntime({
      state,
      ui,
      persistence,
      moduleLifecycle: { mount() {}, unmount() {} },
      featureHooks: {}
    });
    ui.bindRuntime(runtime, persistence);
    ui.mount();
    persistence.mount();
    await runtime.mount();

    // 1. 正常开书 -> 拖动字号滑块触发同步 reflow -> 验证重排不污染测速样本
    await runtime.openBook(new Uint8Array([1, 2]), 'book-real', 'real.epub');
    assert.equal(state.isBookLoaded, true);
    const samplesBefore = (state.cachedSpeed.samples || []).length;
    const fsSlider = document.getElementById('font-size-slider');
    fsSlider.value = '24';
    fsSlider.dispatch('input', { target: fsSlider });
    fsSlider.dispatch('change', { target: fsSlider });
    await flushAsync();
    assert.equal(renderer.typographyCalls.length, 1);
    assert.equal((state.cachedSpeed.samples || []).length, samplesBefore, '字号重排（turnType=reflow）不得污染阅读测速基线');

    // 2. 切书时若 display() 抛错，不得置 isBookLoaded=true 或向新书刷入空进度 p:0:0
    renderer.display = async () => { throw new Error('corrupt chapter dom'); };
    savedBundles.length = 0;
    await withMutedConsole(async () => {
      await assert.rejects(() => runtime.openBook('fail', 'book-fail', 'fail.epub'), /corrupt chapter dom/);
    });
    assert.equal(state.isBookLoaded, false);
    assert.equal(savedBundles.some((b) => b.bookId === 'book-fail'), false, '开书失败绝不可覆写失败书籍的持久化进度');

    runtime.unmount();
    persistence.unmount();
    ui.unmount();
  });

  test.it('T12: bootstrap with ?bookId= skips redundant getPreferences and delegates directly to loadFileByBookId, while welcome screen still loads prefs', async () => {
    const withBook = runReaderEntry({
      search: '?bookId=book-cold-1&target=p%3A1%3A20'
    });
    withBook.document.dispatchEvent('DOMContentLoaded');
    await flushAsync();

    assert.equal(withBook.logs.includes('storage:getPreferences'), false, '携带 ?bookId= 冷启动不得重复调用独立 getPreferences');
    assert.equal(withBook.loadedBooks.length, 1);
    assert.equal(withBook.loadedBooks[0].bookId, 'book-cold-1');
    assert.equal(withBook.loadedBooks[0].opts.targetCfi, 'p:1:20');

    const welcome = runReaderEntry({ search: '' });
    welcome.document.dispatchEvent('DOMContentLoaded');
    await flushAsync();
    assert.equal(welcome.logs.includes('storage:getPreferences'), true, '无 ?bookId= 欢迎页仍应加载偏好');
    assert.equal(welcome.logs.includes('ui:syncPrefs'), true);
    assert.equal(welcome.stateMock.prefs.theme, 'sepia');
  });
});
