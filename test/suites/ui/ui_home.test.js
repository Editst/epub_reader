/**
 * test/suites/ui/ui_home.test.js
 * Home 书架与标注管理页（src/home/home.js & home.html）契约与真实交互行为测试。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createMockDocument, createMockElement, createFakeClock, flushAsync } = require('../../helpers/browser_env');
const { extractHtmlIds } = require('../../helpers/reader_mocks');

function loadHomeInSandbox({
  mockStorage = {},
  mockPrefs = {},
  confirmImpl = () => true,
  withIntersectionObserver = false
} = {}) {
  const clock = createFakeClock();
  const elementIds = [
    'btn-theme', 'btn-view', 'btn-upload', 'file-input', 'btn-clear-all',
    'btn-export-all', 'btn-export-backup', 'btn-import-backup', 'backup-file-input',
    'books-container', 'shelf-empty', 'book-count',
    'annotations-container', 'annotations-empty', 'drag-overlay', 'btn-sort-time'
  ];
  const { document, elements } = createMockDocument(elementIds);

  const btnTheme = elements.get('btn-theme');
  const btnView = elements.get('btn-view');
  const btnUpload = elements.get('btn-upload');
  const fileInput = elements.get('file-input');
  const btnClearAll = elements.get('btn-clear-all');
  const booksContainer = elements.get('books-container');
  const shelfEmpty = elements.get('shelf-empty');
  const bookCount = elements.get('book-count');
  const annotationsContainer = elements.get('annotations-container');
  const annotationsEmpty = elements.get('annotations-empty');
  const dragOverlay = elements.get('drag-overlay');
  dragOverlay.classList.add('is-hidden');
  const btnSortTime = elements.get('btn-sort-time');

  const tabBooks = createMockElement('tab-books', 'BUTTON');
  tabBooks.classList.add('nav-btn', 'active');
  tabBooks.setAttribute('data-tab', 'shelf');
  const tabAnnotations = createMockElement('tab-annotations', 'BUTTON');
  tabAnnotations.classList.add('nav-btn');
  tabAnnotations.setAttribute('data-tab', 'annotations');

  const paneBooks = createMockElement('pane-shelf', 'DIV');
  paneBooks.classList.add('tab-pane', 'active');
  const paneAnnotations = createMockElement('pane-annotations', 'DIV');
  paneAnnotations.classList.add('tab-pane');

  const filterAll = createMockElement('filter-all', 'BUTTON');
  filterAll.classList.add('filter-btn', 'active');
  filterAll.setAttribute('data-filter', 'all');
  const filterHighlight = createMockElement('filter-highlight', 'BUTTON');
  filterHighlight.classList.add('filter-btn');
  filterHighlight.setAttribute('data-filter', 'highlight');
  const filterNote = createMockElement('filter-note', 'BUTTON');
  filterNote.classList.add('filter-btn');
  filterNote.setAttribute('data-filter', 'note');

  document.body.append(
    tabBooks, tabAnnotations,
    paneBooks, paneAnnotations,
    filterAll, filterHighlight, filterNote
  );

  const savedPreferences = [];
  const syncListeners = [];
  const defaultStorage = {
    async getPreferences() {
      return { theme: 'light', homeView: 'grid', ...mockPrefs };
    },
    async savePreferences(p) {
      savedPreferences.push(p);
    },
    async getRecentBooks() { return []; },
    async getBookMetaBatch() { return {}; },
    async getCover() { return null; },
    async getAllHighlights() { return {}; },
    async importBookFile() { return { bookId: 'mock-book-1' }; },
    async removeBook() {},
    async removeAllBooks() {},
    subscribeSync(fn) {
      syncListeners.push(fn);
      return () => {
        const i = syncListeners.indexOf(fn);
        if (i !== -1) syncListeners.splice(i, 1);
      };
    },
    ...mockStorage
  };
  if (typeof defaultStorage.importEpubFiles !== 'function') {
    defaultStorage.importEpubFiles = async (rawFiles) => {
      const files = Array.from(rawFiles || []);
      const epubFiles = files.filter((f) => f && f.name && f.name.toLowerCase().endsWith('.epub'));
      const imported = [];
      const failed = [];
      for (const file of epubFiles) {
        try {
          const res = await defaultStorage.importBookFile(file, { skipLRU: true });
          if (res) imported.push({ ...res, filename: file.name, fileData: file });
        } catch (err) {
          failed.push({ file, error: err });
        }
      }
      return { imported, failed, invalidCount: files.length - epubFiles.length };
    };
  }
  if (typeof defaultStorage.getShelfSnapshot !== 'function') {
    defaultStorage.getShelfSnapshot = async () => {
      const books = await defaultStorage.getRecentBooks();
      const out = [];
      for (const b of books) {
        const hasFile = typeof defaultStorage.hasFile === 'function'
          ? await defaultStorage.hasFile(b.id)
          : (b.hasFile !== undefined ? b.hasFile : true);
        out.push({ ...b, hasFile });
      }
      return out;
    };
  }

  const createdUrls = [];
  const revokedUrls = [];
  const alerts = [];
  let urlSeq = 0;
  let observerInstances = [];
  const winListeners = new Map();

  class MockIntersectionObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      observerInstances.push(this);
    }
    observe(target) { this.observed.push(target); }
    unobserve(target) {
      const idx = this.observed.indexOf(target);
      if (idx !== -1) this.observed.splice(idx, 1);
    }
    disconnect() {
      this.disconnected = true;
      this.observed = [];
    }
    triggerIntersect(target) {
      this.cb([{ target, isIntersecting: true }], this);
    }
  }

  const windowMock = {
    document,
    EpubStorage: defaultStorage,
    URL: {
      createObjectURL(blob) {
        const u = `blob:mock-${++urlSeq}`;
        createdUrls.push({ url: u, blob });
        return u;
      },
      revokeObjectURL(u) {
        revokedUrls.push(u);
      }
    },
    location: { href: '' },
    chrome: {
      runtime: { getURL: (p) => `chrome-extension://mock-id/${p}` }
    },
    confirm: confirmImpl,
    alert: (msg) => alerts.push(String(msg)),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    requestAnimationFrame: (fn) => clock.setTimeout(fn, 0),
    addEventListener(type, handler) {
      const list = winListeners.get(type) || [];
      list.push(handler);
      winListeners.set(type, list);
    },
    dispatchWindowEvent(type, evt = {}) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(evt);
    }
  };

  const sandboxExtras = {
    ...windowMock,
    window: windowMock,
    global: windowMock,
    console,
    Blob: global.Blob,
    TextDecoder: global.TextDecoder
  };
  if (withIntersectionObserver) {
    sandboxExtras.IntersectionObserver = MockIntersectionObserver;
  }

  const utilsCode = fs.readFileSync('src/utils/utils.js', 'utf8');
  const homeCode = fs.readFileSync('src/home/home.js', 'utf8');
  const context = vm.createContext(sandboxExtras);
  vm.runInContext(utilsCode, context, { filename: 'src/utils/utils.js' });
  windowMock.Utils = context.Utils || windowMock.Utils;
  context.Utils = windowMock.Utils;
  vm.runInContext(homeCode, context, { filename: 'src/home/home.js' });

  return {
    clock,
    document,
    elements,
    btnTheme,
    btnView,
    btnUpload,
    fileInput,
    btnClearAll,
    booksContainer,
    shelfEmpty,
    bookCount,
    annotationsContainer,
    annotationsEmpty,
    dragOverlay,
    filterBtns: { filterAll, filterHighlight, filterNote },
    btnSortTime,
    tabBooks,
    tabAnnotations,
    paneBooks,
    paneAnnotations,
    savedPreferences,
    createdUrls,
    revokedUrls,
    alerts,
    observerInstances,
    windowMock,
    triggerSync: (msg) => {
      const payload = msg && msg.type ? msg : { type: 'shelf' };
      syncListeners.forEach((fn) => fn(payload));
    },
    dispatchReady: async () => {
      document.dispatchEvent('DOMContentLoaded');
      await flushAsync();
    }
  };
}

test.describe('Home 书架与标注页契约及交互行为', () => {
  test.it('HTML DOM ID 契约完整且 drag-overlay 初始隐藏', () => {
    const htmlIds = new Set(extractHtmlIds('src/home/home.html'));
    for (const id of [
      'btn-theme', 'btn-view', 'btn-upload', 'file-input', 'btn-clear-all',
      'btn-export-all', 'btn-export-backup', 'btn-import-backup', 'backup-file-input',
      'books-container', 'shelf-empty', 'book-count', 'pane-shelf', 'pane-annotations',
      'annotations-container', 'annotations-empty', 'drag-overlay', 'btn-sort-time'
    ]) {
      assert.ok(htmlIds.has(id), `home.html 缺少 #${id}`);
    }
    const html = fs.readFileSync('src/home/home.html', 'utf8');
    assert.match(html, /class="drag-overlay is-hidden"\s+id="drag-overlay"/);
  });

  test.it('安全渲染书籍 XSS 载荷、懒加载封面并在 load/error/pagehide 时释放 Object URL', async () => {
    const coverBlob = new Blob(['img-bytes'], { type: 'image/png' });
    const mockStorage = {
      async getShelfSnapshot() {
        return [{
          id: 'xss-1',
          title: '"><img src=x onerror=window.__XSS=1>',
          author: '<script>alert(1)</script>',
          filename: 'evil.epub',
          hasFile: true,
          lastOpened: Date.now()
        }];
      },
      async getCover() { return coverBlob; }
    };
    const {
      booksContainer, observerInstances, createdUrls, revokedUrls, windowMock, dispatchReady
    } = loadHomeInSandbox({ mockStorage, withIntersectionObserver: true });

    await dispatchReady();

    const card = booksContainer.querySelector('.book-card');
    assert.ok(card);
    assert.equal(card.querySelectorAll('img').length, 0, '使用 IntersectionObserver 时首屏不可见前不提前解码');
    assert.equal(card.querySelector('.book-title').textContent, '"><img src=x onerror=window.__XSS=1>');
    assert.equal(card.querySelector('.book-title').title, '"><img src=x onerror=window.__XSS=1>');
    assert.equal(card.querySelector('.book-author').textContent, '<script>alert(1)</script>');
    assert.equal(windowMock.__XSS, undefined);

    // 触发可见懒加载 -> 生成 Object URL -> load 不提前释放防离屏位图回收裂图，error/pagehide 时释放
    observerInstances[0].triggerIntersect(card);
    await flushAsync();
    assert.equal(createdUrls.length, 1);
    const img = card.querySelector('img.cover-img');
    assert.ok(img);
    img.dispatch('load');
    assert.deepEqual(revokedUrls, [], 'load 成功不应立即 revoke，防长列表离屏回收裂图');
    img.dispatch('error');
    assert.deepEqual(revokedUrls, [createdUrls[0].url], '图片加载失败应释放 Object URL');

    // 验证 pagehide 兜底清理未释放封面并断开 Observer
    const mockStorage2 = {
      async getShelfSnapshot() {
        return [{ id: 'c2', title: 'Book2', hasFile: true, lastOpened: 100 }];
      },
      async getCover() { return coverBlob; }
    };
    const ctx2 = loadHomeInSandbox({ mockStorage: mockStorage2, withIntersectionObserver: true });
    await ctx2.dispatchReady();
    const card2 = ctx2.booksContainer.querySelector('.book-card');
    ctx2.observerInstances[0].triggerIntersect(card2);
    await flushAsync();
    assert.equal(ctx2.revokedUrls.length, 0);
    ctx2.windowMock.dispatchWindowEvent('pagehide');
    assert.equal(ctx2.revokedUrls.length, 1);
    assert.equal(ctx2.observerInstances[0].disconnected, true);
  });

  test.it('主题/视图切换持久化且不覆盖阅读器主题，跨标签页 prefs 同步与可见防抖刷新生效', async () => {
    let fetchCount = 0;
    const mockStorage = {
      async getShelfSnapshot() {
        fetchCount++;
        return [];
      }
    };
    const {
      clock, document, btnTheme, btnView, booksContainer, savedPreferences, triggerSync, dispatchReady
    } = loadHomeInSandbox({
      mockStorage,
      mockPrefs: { theme: 'sepia', homeView: 'grid' }
    });

    await dispatchReady();
    assert.equal(document.documentElement.attrs['data-theme'], 'light');

    btnTheme.click();
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    assert.equal(savedPreferences[savedPreferences.length - 1]?.homeTheme, 'dark');
    assert.equal(savedPreferences[savedPreferences.length - 1]?.theme, undefined, '不得覆写阅读器 theme');

    btnView.click();
    assert.equal(booksContainer.classList.contains('list-view'), true);
    assert.equal(savedPreferences[savedPreferences.length - 1]?.homeView, 'list');

    // 跨标签页 prefs 事件即时生效
    triggerSync({ type: 'prefs', prefs: { homeTheme: 'light', homeView: 'grid' } });
    assert.equal(document.documentElement.attrs['data-theme'], 'light');
    assert.equal(booksContainer.classList.contains('list-view'), false);

    // 不可见时不立即刷新，切回可见时触发重新加载
    const baseFetch = fetchCount;
    document.visibilityState = 'visible';
    document.dispatchEvent('visibilitychange');
    await flushAsync();
    assert.equal(fetchCount, baseFetch, '无脏标记切回 visible 不重复刷新');

    document.visibilityState = 'hidden';
    triggerSync({ type: 'shelf' });
    assert.equal(fetchCount, baseFetch);
    document.visibilityState = 'visible';
    document.dispatchEvent('visibilitychange');
    await flushAsync();
    assert.ok(fetchCount > baseFetch);

    // 可见态直接收到 sync 事件走 100ms 防抖
    const beforeDebounce = fetchCount;
    triggerSync({ type: 'shelf' });
    await clock.advance(100);
    await flushAsync();
    assert.ok(fetchCount > beforeDebounce);
  });

  test.it('标注筛选（all/highlight/note）与时间排序（desc/asc）真实过滤并重排列表，支持未淘汰标注定位跳转与单卡同步刷新', async () => {
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'b-active', title: '在库之书', filename: 'active.epub', hasFile: true, lastOpened: 500 }];
      },
      async getAllHighlights() {
        return {
          'b-active': [
            { id: 'hl-early', cfi: 'r:0:1:5', text: '旧高亮文本', color: '#ffeb3b', note: '', timestamp: 100 },
            { id: 'note-mid', cfi: 'r:0:6:9', text: '纯笔记摘录', color: 'transparent', note: '笔记心得', timestamp: 200 }
          ],
          'b-orphan': [
            { id: 'hl-late', cfi: 'r:0:10:15', text: '无元数据兜底高亮', color: '#a5d6a7', note: '', timestamp: 300 }
          ]
        };
      }
    };
    const {
      annotationsContainer, tabAnnotations, filterBtns, btnSortTime, windowMock, dispatchReady
    } = loadHomeInSandbox({ mockStorage });

    await dispatchReady();
    tabAnnotations.click();
    await flushAsync();

    // 默认 all + desc: [300, 200, 100]，已移除冗余 getBookMetaBatch 后 orphan 回退未知书籍
    let items = annotationsContainer.querySelectorAll('.annotation-item');
    assert.equal(items.length, 3);
    assert.equal(items[0].dataset.hlId, 'hl-late');
    assert.ok(items[0].textContent.includes('未知书籍'));
    assert.equal(items[1].dataset.hlId, 'note-mid');
    assert.equal(items[2].dataset.hlId, 'hl-early');

    // 切换仅笔记（transparent）
    filterBtns.filterNote.click();
    await flushAsync();
    items = annotationsContainer.querySelectorAll('.annotation-item');
    assert.equal(items.length, 1);
    assert.equal(items[0].dataset.hlId, 'note-mid');
    assert.equal(filterBtns.filterNote.classList.contains('active'), true);

    // 切换仅高亮（排除 transparent）并改升序
    filterBtns.filterHighlight.click();
    await flushAsync();
    btnSortTime.click();
    await flushAsync();
    assert.equal(btnSortTime.textContent, '⬆️ 最早时间');
    items = annotationsContainer.querySelectorAll('.annotation-item');
    assert.deepEqual(items.map((i) => i.dataset.hlId), ['hl-early', 'hl-late']);

    // 点击未淘汰书标注标题跳转 reader.html?bookId=...&target=...
    items[0].querySelector('.annotation-book').click();
    assert.ok(windowMock.location.href.includes('reader.html?bookId=b-active&target=hl-early'));
  });

  test.it('全局拖放与多文件选择导入更新书架并留在当前页，并发锁保护与错误提示精确', async () => {
    let releaseImport;
    let mode = 'normal';
    let shelf = [];
    const quotaErr = new Error('Quota exceeded');
    quotaErr.name = 'QuotaExceededError';

    const mockStorage = {
      async getShelfSnapshot() { return shelf.slice(); },
      async importEpubFiles(rawFiles) {
        if (mode === 'hold') {
          await new Promise((r) => { releaseImport = r; });
          shelf = [{ id: 'b-hold', title: 'First', filename: 'first.epub', hasFile: true }];
          return { imported: [{ bookId: 'b-hold', filename: 'first.epub' }], failed: [], invalidCount: 1 };
        }
        const files = Array.from(rawFiles || []).filter((f) => f.name.endsWith('.epub'));
        if (mode === 'quota-all') {
          return { imported: [], failed: [{ file: files[0], error: quotaErr }], invalidCount: 0 };
        }
        if (mode === 'quota-partial') {
          shelf = [{ id: 'b-ok', title: 'Valid', filename: 'valid.epub', hasFile: true }];
          return {
            imported: [{ bookId: 'b-ok', filename: 'valid.epub' }],
            failed: [{ file: files[1], error: quotaErr }],
            invalidCount: 0
          };
        }
        if (mode === 'fail-all') {
          return { imported: [], failed: [{ file: files[0], error: new Error('corrupt') }], invalidCount: 0 };
        }
        shelf = files.map((f, i) => ({ id: `b-${i}`, title: f.name.replace('.epub', ''), filename: f.name, hasFile: true }));
        return {
          imported: files.map((f, i) => ({ bookId: `b-${i}`, filename: f.name })),
          failed: [],
          invalidCount: 0
        };
      }
    };
    const {
      document, dragOverlay, fileInput, booksContainer, alerts, windowMock, dispatchReady
    } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();

    // dragover -> dragleave -> drop 并发导入锁
    document.dispatchEvent('dragover', { preventDefault() {}, dataTransfer: { types: ['Files'] } });
    assert.equal(dragOverlay.classList.contains('is-hidden'), false);
    document.dispatchEvent('dragleave', { relatedTarget: null });
    assert.equal(dragOverlay.classList.contains('is-hidden'), true);

    mode = 'hold';
    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: { files: [{ name: 'first.epub', size: 10 }, { name: 'note.txt', size: 5 }] }
    });
    await flushAsync(2);
    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: { files: [{ name: 'second.epub', size: 10 }] }
    });
    assert.ok(document.getElementById('app-toast-container').textContent.includes('正在导入'));
    releaseImport();
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('已跳过 1 个非 EPUB 文件'));

    // 多文件上传真正渲染新卡并留在本页
    mode = 'normal';
    fileInput.files = [{ name: 'book1.epub', size: 100 }, { name: 'book2.epub', size: 200 }];
    fileInput.dispatch('change', { target: fileInput });
    await flushAsync();
    assert.equal(booksContainer.querySelectorAll('.book-card').length, 2);
    assert.equal(windowMock.location.href, '');

    // 非 epub / 全失败 / failed[] 含 QuotaExceededError / 部分 QuotaExceededError
    alerts.length = 0;
    document.dispatchEvent('drop', { preventDefault() {}, dataTransfer: { files: [{ name: 'bad.pdf', size: 10 }] } });
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('非 .epub 格式'));

    mode = 'fail-all';
    alerts.length = 0;
    document.dispatchEvent('drop', { preventDefault() {}, dataTransfer: { files: [{ name: 'corrupt.epub', size: 10 }] } });
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('无法导入所选文件'));

    mode = 'quota-all';
    alerts.length = 0;
    document.dispatchEvent('drop', { preventDefault() {}, dataTransfer: { files: [{ name: 'huge.epub', size: 10 }] } });
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('存储空间不足'));

    mode = 'quota-partial';
    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: { files: [{ name: 'valid.epub', size: 10 }, { name: 'huge2.epub', size: 10 }] }
    });
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('存储空间不足'));
  });

  test.it('偏好读取挂起期间拖放与文件选择事件仍被同步绑定并完成导入', async () => {
    let resolvePrefs;
    const pendingPrefs = new Promise((resolve) => { resolvePrefs = resolve; });
    const importedNames = [];
    const {
      document, fileInput, windowMock, dispatchReady
    } = loadHomeInSandbox({
      mockStorage: {
        async getPreferences() { return pendingPrefs; },
        async importEpubFiles(rawFiles) {
          const files = Array.from(rawFiles || []);
          importedNames.push(...files.map((f) => f.name));
          return {
            imported: files.map((f, i) => ({ bookId: `pending-${i}`, filename: f.name })),
            failed: [],
            invalidCount: 0
          };
        }
      }
    });

    await dispatchReady();
    assert.equal(document.documentElement.attrs['data-theme'], 'light', '偏好未返回前使用默认主题');

    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: { files: [{ name: 'dropped.epub', size: 10 }] }
    });
    await flushAsync();
    assert.deepEqual(importedNames, ['dropped.epub'], '拖放事件在偏好返回前已被接收');
    assert.ok(document.getElementById('app-toast-container').textContent.includes('已成功导入'));

    fileInput.files = [{ name: 'picked.epub', size: 20 }];
    fileInput.dispatch('change', { target: fileInput });
    await flushAsync();
    assert.deepEqual(importedNames, ['dropped.epub', 'picked.epub'], '文件选择事件同样已绑定');
    assert.equal(windowMock.location.href, '', '导入流程不离开当前页');

    resolvePrefs({ theme: 'dark', homeView: 'list' });
    await flushAsync();
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
  });

  test.it('偏好读取挂起期间用户主动切换主题或视图，偏好返回后不覆盖用户选择', async () => {
    let resolvePrefs;
    const pendingPrefs = new Promise((resolve) => { resolvePrefs = resolve; });
    const {
      document, btnTheme, btnView, booksContainer, dispatchReady
    } = loadHomeInSandbox({
      mockStorage: {
        async getPreferences() { return pendingPrefs; }
      }
    });

    await dispatchReady();
    btnTheme.click();
    btnView.click();
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    assert.equal(booksContainer.classList.contains('list-view'), true);

    // 异步返回的旧偏好为 light / grid，不应覆盖用户刚点击的 dark / list
    resolvePrefs({ homeTheme: 'light', theme: 'light', homeView: 'grid' });
    await flushAsync();
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    assert.equal(booksContainer.classList.contains('list-view'), true);
  });

  test.it('单删/清空书架支持确认取消、异常 Toast、刷新活跃标注与淘汰卡拦截', async () => {
    let confirmResult = false;
    let shouldFailClear = false;
    let removeCalls = 0;
    let clearCalls = 0;
    let shelf = [
      { id: 'b-keep', title: 'Book One', filename: 'b1.epub', hasFile: true },
      { id: 'b-ev', title: 'Evicted', filename: 'ev.epub', hasFile: false }
    ];
    let hls = { 'b-keep': [{ id: 'h1', text: 'note', color: '#ff0', timestamp: 1 }] };
    let fileInputClicked = false;

    const mockStorage = {
      async getShelfSnapshot() { return shelf.slice(); },
      async getAllHighlights() { return { ...hls }; },
      async removeBook(id) {
        removeCalls++;
        shelf = shelf.filter((b) => b.id !== id);
      },
      async removeAllBooks() {
        if (shouldFailClear) throw new Error('clear boom');
        clearCalls++;
        shelf = [];
        hls = {};
      }
    };
    const {
      booksContainer, btnClearAll, shelfEmpty, paneAnnotations, fileInput, windowMock, document, dispatchReady
    } = loadHomeInSandbox({
      mockStorage,
      confirmImpl: () => confirmResult
    });
    fileInput.click = () => { fileInputClicked = true; };

    await dispatchReady();

    // 淘汰卡点击拦截跳 reader 并唤醒 fileInput
    const evCard = booksContainer.querySelectorAll('.book-card')[1];
    assert.equal(evCard.classList.contains('is-evicted'), true);
    evCard.click();
    assert.equal(windowMock.location.href, '');
    assert.equal(fileInputClicked, true);

    // 正常卡跳转
    booksContainer.querySelectorAll('.book-card')[0].querySelector('.book-title').click();
    assert.ok(windowMock.location.href.includes('reader.html?bookId=b-keep'));

    // 取消单删不调用 removeBook；取消清空不调用 removeAllBooks
    booksContainer.querySelector('.book-delete').click();
    btnClearAll.click();
    await flushAsync();
    assert.equal(removeCalls, 0);
    assert.equal(clearCalls, 0);

    // 确认单删 + 标注页处于激活态时自动刷新标注
    confirmResult = true;
    paneAnnotations.classList.add('active');
    booksContainer.querySelector('.book-delete').click();
    await flushAsync();
    assert.equal(removeCalls, 1);

    // 清空书架失败提示 Toast，成功后展示空态并隐藏清空按钮
    shouldFailClear = true;
    btnClearAll.click();
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('部分书籍删除失败'));

    shouldFailClear = false;
    btnClearAll.click();
    await flushAsync();
    assert.equal(clearCalls, 1);
    assert.equal(shelfEmpty.classList.contains('show'), true);
    assert.equal(btnClearAll.classList.contains('is-hidden'), true);
  });

  test.it('标注分页保持、字符串时间戳删除、淘汰书标注拦截与同步重置 _annotationsLoaded', async () => {
    let highlightFetchCount = 0;
    const hls = Array.from({ length: 60 }, (_, idx) => ({
      id: `r:0:${idx}:${idx + 5}`,
      cfi: `r:0:${idx}:${idx + 5}`,
      text: `Quote ${idx}`,
      color: '#ffeb3b',
      timestamp: 1700000000000 + idx
    }));
    const updatedMutations = [];
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'ev-book', title: '淘汰之书', filename: 'ev.epub', hasFile: false }];
      },
      async getAllHighlights() {
        highlightFetchCount++;
        return { 'ev-book': hls };
      },
      async updateHighlights(bookId, mutator) {
        const next = mutator(hls.slice());
        updatedMutations.push({ bookId, len: next.length });
        hls.splice(0, hls.length, ...next);
        return next;
      }
    };
    const {
      clock, document, tabAnnotations, tabBooks, windowMock, triggerSync, dispatchReady
    } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();

    tabAnnotations.click();
    await flushAsync();
    document.getElementById('annotations-container').querySelector('#btn-load-more-annotations').click();
    assert.equal(document.getElementById('annotations-container').querySelectorAll('.annotation-item').length, 60);

    document.getElementById('annotations-container').querySelector('.annotation-delete-btn').click();
    await flushAsync();
    assert.equal(updatedMutations[0].len, 59);
    assert.equal(document.getElementById('annotations-container').querySelectorAll('.annotation-item').length, 59);

    document.getElementById('annotations-container').querySelector('.annotation-book').click();
    assert.equal(windowMock.location.href, '');
    assert.ok(document.getElementById('app-toast-container').textContent.includes('重新导入'));

    tabBooks.click();
    const beforeSyncFetch = highlightFetchCount;
    triggerSync({ type: 'highlights', bookId: 'ev-book' });
    await clock.advance(100);
    await flushAsync();
    tabAnnotations.click();
    await flushAsync();
    assert.ok(highlightFetchCount > beforeSyncFetch);
  });

  test.it('导出 Markdown（原始书名不转义/CRLF/空白笔记/本地日期/空库提示）与延迟释放 ObjectURL', async () => {
    let hasHighlights = true;
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'b-md', title: 'Tom & Jerry <Vol.1>', author: 'A & B', filename: 'md.epub', hasFile: true }];
      },
      async getAllHighlights() {
        if (!hasHighlights) return {};
        return {
          'b-md': [{ id: 'r:0:1:8', text: 'Line1\r\nLine2', note: '   ', color: '#ffeb3b', timestamp: 100 }]
        };
      }
    };
    const { clock, document, elements, createdUrls, revokedUrls, alerts, dispatchReady } = loadHomeInSandbox({ mockStorage });
    const origCreateEl = document.createElement.bind(document);
    let lastAnchorDownload = '';
    document.createElement = (tag) => {
      const el = origCreateEl(tag);
      if (String(tag).toLowerCase() === 'a') {
        el.click = () => { lastAnchorDownload = el.download; };
      }
      return el;
    };

    await dispatchReady();
    elements.get('btn-export-all').click();
    await flushAsync();

    assert.equal(revokedUrls.length, 0, '下载刚触发时不得立即 revokeObjectURL');
    assert.equal(createdUrls.length, 1);
    const mdText = await createdUrls[0].blob.text();
    assert.ok(mdText.includes('## 《Tom & Jerry <Vol.1>》'), 'Markdown 书名不得经过 escapeHtml');
    assert.ok(mdText.includes('*作者：A & B*'), 'Markdown 作者不得经过 escapeHtml');
    assert.ok(mdText.includes('> Line1\n> Line2'));
    assert.equal(mdText.includes('**✏️ 笔记**'), false);

    const now = new Date();
    const expectedDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    assert.ok(lastAnchorDownload.includes(expectedDate));

    await clock.advance(1000);
    assert.equal(revokedUrls.length, 1);

    hasHighlights = false;
    elements.get('btn-export-all').click();
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('还没有可以导出的笔记'));
  });

  test.it('备份导出/恢复（同步应用偏好、延迟释放 URL、失败 Toast）', async () => {
    let prefTheme = 'dark';
    const mockStorage = {
      async getPreferences() {
        return { theme: prefTheme, homeTheme: prefTheme, homeView: 'list' };
      },
      async exportBackupJson() {
        return '{"schema":"epub-reader-backup-v5","books":[],"highlights":[],"bookmarks":[]}';
      },
      async importBackupJson(raw) {
        const parsed = JSON.parse(raw);
        if (parsed.fail) throw new Error('格式错误');
        return { booksRestored: parsed.books.length };
      }
    };
    const { clock, document, elements, revokedUrls, dispatchReady } = loadHomeInSandbox({ mockStorage });
    const origCreate = document.createElement.bind(document);
    document.createElement = (tag) => {
      const el = origCreate(tag);
      if (String(tag).toLowerCase() === 'a') el.click = () => {};
      return el;
    };

    await dispatchReady();
    elements.get('btn-export-backup').click();
    await flushAsync();
    assert.equal(revokedUrls.length, 0);
    await clock.advance(1000);
    assert.equal(revokedUrls.length, 1);

    const backupInput = elements.get('backup-file-input');
    backupInput.dispatch('change', {
      target: {
        files: [{ text: async () => '{"schema":"epub-reader-backup-v5","books":[{"id":"b1"}]}' }],
        value: 'ok.json'
      }
    });
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('备份恢复成功'));
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    assert.equal(elements.get('books-container').classList.contains('list-view'), true);

    backupInput.dispatch('change', {
      target: { files: [{ text: async () => '{"fail":true}' }], value: 'bad.json' }
    });
    await flushAsync();
    assert.ok(document.getElementById('app-toast-container').textContent.includes('备份恢复失败'));
  });

  test.it('Cycle 3 回归：{ type: "shelf", bookId } 广播就地刷新单卡不销毁已有书卡与封面', async () => {
    let shelfTime = 60;
    let snapCalls = 0;
    const mockStorage = {
      async getShelfSnapshot() {
        snapCalls++;
        return [
          { id: 'b-keep-1', title: 'Keep1', hasFile: true, lastOpened: 200, time: shelfTime, pos: { percentage: 10 } },
          { id: 'b-keep-2', title: 'Keep2', hasFile: true, lastOpened: 100, time: 30, pos: { percentage: 5 } }
        ];
      },
      async getBookMeta(id) {
        if (id !== 'b-keep-1') return null;
        return { id: 'b-keep-1', title: 'Keep1', hasFile: true, lastOpened: 200, time: shelfTime, pos: { percentage: 25 } };
      },
      async getCover() { return new Blob(['c']); }
    };
    const { clock, booksContainer, triggerSync, dispatchReady, revokedUrls } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();
    const firstCardNode = booksContainer.children[0];
    const snapAfterInit = snapCalls;

    shelfTime = 180;
    triggerSync({ type: 'shelf', bookId: 'b-keep-1' });
    await clock.advance(100);
    await flushAsync();

    assert.equal(booksContainer.children[0], firstCardNode, '单卡刷新应复用原 DOM 节点而非销毁重建');
    assert.equal(snapCalls, snapAfterInit, '单卡 shelf 更新不应重扫整表 getShelfSnapshot');
    assert.equal(revokedUrls.length, 0, '单卡更新不得误撤销既有卡片封面 URL');
    assert.ok(firstCardNode.textContent.includes('3分钟') && firstCardNode.textContent.includes('25.0%'));
  });
});
