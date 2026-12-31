/**
 * test/suites/ui/ui_home.test.js
 * Home 书架与标注管理页（src/home/home.js & home.html）契约与真实交互行为测试。
 */
'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createMockDocument, createMockElement, createFakeClock, flushAsync, withMutedConsole } = require('../../helpers/browser_env');
const { createMockStorage, extractHtmlIds } = require('../../helpers/reader_mocks');

function loadHomeInSandbox({
  mockStorage = {},
  mockPrefs = {},
  confirmImpl = () => true,
  withIntersectionObserver = false,
  initialLocalStorage = {}
} = {}) {
  const clock = createFakeClock();
  const elementIds = extractHtmlIds('src/home/home.html');
  const { document, elements } = createMockDocument(elementIds, { strictGetElementById: true });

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

  const paneBooks = elements.get('pane-shelf');
  paneBooks.classList.add('tab-pane', 'active');
  const paneAnnotations = elements.get('pane-annotations');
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
  const defaultStorage = createMockStorage({
    async getPreferences() {
      return { theme: 'light', homeView: 'grid', ...mockPrefs };
    },
    async savePreferences(p) {
      savedPreferences.push(p);
    },
    subscribeSync(fn) {
      syncListeners.push(fn);
      return () => {
        const i = syncListeners.indexOf(fn);
        if (i !== -1) syncListeners.splice(i, 1);
      };
    },
    ...mockStorage
  });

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

  const lsStore = new Map(Object.entries(initialLocalStorage || {}));
  const localStorageMock = {
    getItem(k) { return lsStore.has(k) ? lsStore.get(k) : null; },
    setItem(k, v) { lsStore.set(k, String(v)); },
    removeItem(k) { lsStore.delete(k); }
  };

  const windowMock = {
    document,
    EpubStorage: defaultStorage,
    localStorage: localStorageMock,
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
  vm.runInContext(utilsCode, context, { filename: path.resolve('src/utils/utils.js') });
  windowMock.Utils = context.Utils || windowMock.Utils;
  context.Utils = windowMock.Utils;
  vm.runInContext(homeCode, context, { filename: path.resolve('src/home/home.js') });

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
    localStorageMock,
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
    await withMutedConsole(async (logs) => {
      btnClearAll.click();
      await flushAsync();
      assert.ok(logs.warn.some((m) => /clear bookshelf failed/.test(m)));
    });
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
      async deleteHighlight(bookId, id) {
        const idx = hls.findIndex((h) => h.id === id);
        if (idx >= 0) hls.splice(idx, 1);
        updatedMutations.push({ bookId, len: hls.length });
        return true;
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

    await withMutedConsole(async (logs) => {
      backupInput.dispatch('change', {
        target: { files: [{ text: async () => '{"fail":true}' }], value: 'bad.json' }
      });
      await flushAsync();
      assert.ok(logs.warn.some((m) => /import backup failed/.test(m)));
    });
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

  test.it('T10: Home 标注徽章与左边框色复用 Utils.normalizeHighlightColor 与 Reader 保持一致', async () => {
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'b-col', title: '色板书', hasFile: true, lastOpened: 500 }];
      },
      async getAllHighlights() {
        return {
          'b-col': [
            { id: 'hl-g', text: '绿', color: '#4CAF50', timestamp: 400 },
            { id: 'hl-b', text: '蓝', color: '#3b82f6', timestamp: 300 },
            { id: 'hl-r', text: '红', color: '#e94560', timestamp: 200 },
            { id: 'hl-u', text: '未知色', color: '#123456', timestamp: 100 }
          ]
        };
      }
    };
    const { annotationsContainer, tabAnnotations, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();
    tabAnnotations.click();
    await flushAsync();

    const items = annotationsContainer.querySelectorAll('.annotation-item');
    assert.equal(items.length, 4);
    assert.ok(items[0].querySelector('.annotation-type-badge').classList.contains('badge-green'));
    assert.equal(items[0].querySelector('.annotation-quote').style.borderLeftColor, '#a5d6a7');
    assert.ok(items[1].querySelector('.annotation-type-badge').classList.contains('badge-blue'));
    assert.equal(items[1].querySelector('.annotation-quote').style.borderLeftColor, '#90caf9');
    assert.ok(items[2].querySelector('.annotation-type-badge').classList.contains('badge-red'));
    assert.equal(items[2].querySelector('.annotation-quote').style.borderLeftColor, '#ef9a9a');
    assert.ok(items[3].querySelector('.annotation-type-badge').classList.contains('badge-yellow'));
    assert.equal(items[3].querySelector('.annotation-quote').style.borderLeftColor, '#ffeb3b');
  });

  test.it('T18: 封面广播刷新先清旧 .cover-img 并释放旧 Blob URL，避免破图叠加泄漏', async () => {
    let coverVer = 0;
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'b-cov', title: '封面书', hasFile: true, lastOpened: 500 }];
      },
      async getCover() {
        return new Blob([`cover-v${++coverVer}`], { type: 'image/png' });
      }
    };
    const { clock, booksContainer, createdUrls, revokedUrls, triggerSync, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();

    const card = booksContainer.querySelector('.book-card');
    assert.equal(card.querySelectorAll('img.cover-img').length, 1);
    const firstUrl = createdUrls[0].url;
    assert.equal(revokedUrls.length, 0);

    triggerSync({ type: 'cover', bookId: 'b-cov' });
    await clock.advance(100);
    await flushAsync();

    const imgs = card.querySelectorAll('img.cover-img');
    assert.equal(imgs.length, 1, '封面刷新后必须移除旧 .cover-img，不得叠加两张图片');
    assert.equal(imgs[0].src, createdUrls[1].url, '仅保留最新封面 img');
    assert.ok(revokedUrls.includes(firstUrl), '刷新封面时应释放旧封面 Blob URL');
  });

  test.it('T18: 单书删除失败不提前 revoke 封面；成功后原地删卡并同步清理书架/标注缓存', async () => {
    let shouldFail = true;
    let snapCalls = 0;
    let hlCalls = 0;
    let shelf = [
      { id: 'b-1', title: 'Book 1', hasFile: true, lastOpened: 200 },
      { id: 'b-2', title: 'Book 2', hasFile: true, lastOpened: 100 }
    ];
    let hls = {
      'b-1': [{ id: 'h1', text: 'B1 quote', color: '#ffeb3b', timestamp: 200 }],
      'b-2': [{ id: 'h2', text: 'B2 quote', color: '#a5d6a7', timestamp: 100 }]
    };
    const mockStorage = {
      async getShelfSnapshot() { snapCalls++; return shelf.slice(); },
      async getCover() { return new Blob(['img'], { type: 'image/png' }); },
      async getAllHighlights() {
        hlCalls++;
        return JSON.parse(JSON.stringify(hls));
      },
      async removeBook(id) {
        if (shouldFail) throw new Error('idb remove failed');
        shelf = shelf.filter((b) => b.id !== id);
        delete hls[id];
      }
    };
    const {
      document, booksContainer, bookCount, shelfEmpty, btnClearAll,
      tabAnnotations, paneAnnotations, annotationsContainer, filterBtns,
      createdUrls, revokedUrls, dispatchReady
    } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();

    const card1 = booksContainer.children[0];
    const card2 = booksContainer.children[1];
    const card1Url = createdUrls[0].url;
    const card2Url = createdUrls[1].url;
    const snapBeforeFail = snapCalls;

    // 1. 删除失败不得提前 revoke 封面或破坏 DOM
    await withMutedConsole(async () => {
      card1.querySelector('.book-delete').click();
      await flushAsync();
    });
    assert.equal(revokedUrls.length, 0, 'removeBook 失败时绝不可提前释放封面 URL');
    assert.equal(booksContainer.children.length, 2, '删除失败后卡片必须保留');
    assert.equal(snapCalls, snapBeforeFail, '删除失败不应触发整表重建');
    assert.ok(document.getElementById('app-toast-container').textContent.includes('删除失败'));

    // 2. 加载标注页并保持激活态，随后确认删除 b-1 -> 原地移除 b-1 卡与 b-1 标注，不重拉全表
    tabAnnotations.click();
    await flushAsync();
    assert.equal(annotationsContainer.querySelectorAll('.annotation-item').length, 2);
    const snapBeforeDel = snapCalls;
    const hlBeforeDel = hlCalls;

    shouldFail = false;
    card1.querySelector('.book-delete').click();
    await flushAsync();

    assert.equal(booksContainer.children.length, 1);
    assert.equal(booksContainer.children[0], card2, '剩余书卡应原地复用原 DOM 节点');
    assert.equal(bookCount.textContent, '(1)');
    assert.deepEqual(revokedUrls, [card1Url], '仅释放被删书籍的封面 URL');
    assert.equal(revokedUrls.includes(card2Url), false, '未删书籍封面不得被撤销');
    assert.equal(snapCalls, snapBeforeDel, '单书删除成功应原地更新而非重扫 getShelfSnapshot');
    assert.equal(hlCalls, hlBeforeDel, '标注页已加载且激活时应原地剔除该书标注而非重查 IDB');
    const remainAnnos = annotationsContainer.querySelectorAll('.annotation-item');
    assert.equal(remainAnnos.length, 1);
    assert.equal(remainAnnos[0].dataset.bookId, 'b-2');

    // 切筛选验证 _cachedRawHighlights 中 b-1 已被清除不会死灰复燃
    filterBtns.filterHighlight.click();
    await flushAsync();
    filterBtns.filterAll.click();
    await flushAsync();
    assert.equal(annotationsContainer.querySelectorAll('.annotation-item').length, 1);
    assert.equal(annotationsContainer.querySelectorAll('.annotation-item')[0].dataset.bookId, 'b-2');

    // 3. 标注页未激活时删除最后一本书 -> 更新空态并置 _annotationsLoaded = false
    paneAnnotations.classList.remove('active');
    card2.querySelector('.book-delete').click();
    await flushAsync();
    assert.equal(booksContainer.children.length, 0);
    assert.equal(bookCount.textContent, '(0)');
    assert.equal(shelfEmpty.classList.contains('show'), true);
    assert.equal(btnClearAll.classList.contains('is-hidden'), true);
  });

  test.it('T18: 单标注删除原地同步缓存/分页余量与空态，切换筛选不复活', async () => {
    let hlCalls = 0;
    const list = Array.from({ length: 52 }, (_, i) => ({
      id: `hl-${i}`,
      text: `Quote ${i}`,
      color: '#ffeb3b',
      timestamp: 1000 + i
    }));
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'b-ann', title: '标注书', hasFile: true, lastOpened: 100 }];
      },
      async getAllHighlights() {
        hlCalls++;
        return { 'b-ann': list.slice() };
      },
      async deleteHighlight(_bookId, id) {
        const idx = list.findIndex((h) => h.id === id);
        if (idx >= 0) list.splice(idx, 1);
        return true;
      }
    };
    const {
      tabAnnotations, annotationsContainer, annotationsEmpty, filterBtns, dispatchReady
    } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();

    tabAnnotations.click();
    await flushAsync();
    assert.equal(annotationsContainer.querySelectorAll('.annotation-item').length, 50);
    assert.equal(annotationsContainer.querySelector('#btn-load-more-annotations').textContent, '加载更多 (2 条)');
    const callsAfterLoad = hlCalls;

    // 原地删除首条标注，不重新查 IDB，更新渲染数与余量
    annotationsContainer.querySelector('.annotation-delete-btn').click();
    await flushAsync();
    assert.equal(hlCalls, callsAfterLoad, '单删标注应原地移除而非重查 getAllHighlights');
    assert.equal(annotationsContainer.querySelectorAll('.annotation-item').length, 49);
    assert.equal(annotationsContainer.querySelector('#btn-load-more-annotations').textContent, '加载更多 (2 条)');

    // 切换筛选再切回，确认被删条不从 _cachedRawHighlights 复活
    filterBtns.filterHighlight.click();
    await flushAsync();
    assert.equal(annotationsContainer.querySelectorAll('.annotation-item').length, 50);
    assert.equal(annotationsContainer.querySelector('#btn-load-more-annotations').textContent, '加载更多 (1 条)');

    // 单条标注删光展示 annotationsEmpty 且无加载更多按钮
    const singleCtx = loadHomeInSandbox({
      mockStorage: {
        async getShelfSnapshot() { return [{ id: 'b-one', title: '单条书', hasFile: true }]; },
        async getAllHighlights() { return { 'b-one': [{ id: 'only-1', text: '唯一', color: '#ffeb3b', timestamp: 1 }] }; },
        async deleteHighlight() { return true; }
      }
    });
    await singleCtx.dispatchReady();
    singleCtx.tabAnnotations.click();
    await flushAsync();
    singleCtx.annotationsContainer.querySelector('.annotation-delete-btn').click();
    await flushAsync();
    assert.equal(singleCtx.annotationsContainer.querySelectorAll('.annotation-item').length, 0);
    assert.equal(singleCtx.annotationsEmpty.classList.contains('show'), true);
    assert.equal(singleCtx.annotationsContainer.querySelector('#btn-load-more-annotations'), null);
  });

  test.it('T18: .annotation-book 键盘可达、visibilitychange 校对主题且 localStorage 缓存首行同步预涂', async () => {
    let remoteTheme = 'light';
    let resolvePrefs;
    const pendingPrefs = new Promise((r) => { resolvePrefs = r; });

    // 1. 脚本加载首行（DOMContentLoaded 之前）即按 localStorage 缓存预涂主题
    const preCtx = loadHomeInSandbox({
      initialLocalStorage: { epub_ui_theme_cache: 'dark' },
      mockStorage: {
        async getPreferences() { return pendingPrefs; },
        async getShelfSnapshot() { return []; }
      }
    });
    assert.equal(preCtx.document.documentElement.attrs['data-theme'], 'dark', '脚本启动首行应同步预涂缓存暗色主题');
    await preCtx.dispatchReady();
    assert.equal(preCtx.document.documentElement.attrs['data-theme'], 'dark', '偏好返回前保持缓存暗色不回闪亮色');
    resolvePrefs({ homeTheme: 'light', homeView: 'grid' });
    await flushAsync();
    assert.equal(preCtx.document.documentElement.attrs['data-theme'], 'light');
    assert.equal(preCtx.localStorageMock.getItem('epub_ui_theme_cache'), 'light');

    // 2. .annotation-book tabindex/role + Enter/Space 键盘打开 + visibilitychange(visible) 校对偏好
    const ctx = loadHomeInSandbox({
      mockStorage: {
        async getPreferences() { return { homeTheme: remoteTheme, homeView: 'grid' }; },
        async getShelfSnapshot() { return [{ id: 'b-kb', title: '键盘书', hasFile: true, lastOpened: 100 }]; },
        async getAllHighlights() {
          return { 'b-kb': [{ id: 'hl-kb', text: '文本', color: '#ffeb3b', timestamp: 10 }] };
        }
      }
    });
    await ctx.dispatchReady();
    ctx.tabAnnotations.click();
    await flushAsync();

    const bookEl = ctx.annotationsContainer.querySelector('.annotation-book');
    assert.equal(bookEl.getAttribute('tabindex'), '0');
    assert.equal(bookEl.getAttribute('role'), 'button');
    let prevented = false;
    ctx.annotationsContainer.dispatch('keydown', {
      key: 'Enter',
      target: bookEl,
      preventDefault() { prevented = true; }
    });
    assert.equal(prevented, true);
    assert.ok(ctx.windowMock.location.href.includes('reader.html?bookId=b-kb&target=hl-kb'));

    ctx.windowMock.location.href = '';
    let spacePrevented = false;
    ctx.annotationsContainer.dispatch('keydown', {
      key: ' ',
      target: bookEl,
      preventDefault() { spacePrevented = true; }
    });
    assert.equal(spacePrevented, true);
    assert.ok(ctx.windowMock.location.href.includes('reader.html?bookId=b-kb&target=hl-kb'));

    remoteTheme = 'dark';
    ctx.document.visibilityState = 'visible';
    ctx.document.dispatchEvent('visibilitychange');
    await flushAsync();
    assert.equal(ctx.document.documentElement.attrs['data-theme'], 'dark', 'visibilitychange(visible) 应校对偏好同步主题');
    assert.equal(ctx.localStorageMock.getItem('epub_ui_theme_cache'), 'dark');
  });

  test.it('后台标签页（hidden）收到的同步广播必须先累积脏标记，切回可见时延迟刷盘更新', async () => {
    let metaCalls = 0;
    let coverCalls = 0;
    let hlCalls = 0;
    const bookState = { id: 'b-bg', title: '旧标题', hasFile: true, lastOpened: 100, pos: { percentage: 10 } };
    const ctx = loadHomeInSandbox({
      mockStorage: {
        async getShelfSnapshot() { return [{ ...bookState }]; },
        async getBookMeta(id) {
          metaCalls++;
          return id === 'b-bg' ? { ...bookState } : null;
        },
        async getCover() {
          coverCalls++;
          return new Blob(['c']);
        },
        async getAllHighlights() {
          hlCalls++;
          return { 'b-bg': [{ id: 'h1', text: '高亮', color: '#ffeb3b', timestamp: 10 }] };
        }
      }
    });
    await ctx.dispatchReady();
    ctx.tabAnnotations.click();
    await flushAsync();
    const metaBefore = metaCalls;
    const coverBefore = coverCalls;
    const hlBefore = hlCalls;

    // 切后台后广播到达：不得在 hidden 时触发刷盘，但必须保留脏标记
    ctx.document.visibilityState = 'hidden';
    bookState.title = '后台更新后的标题';
    ctx.triggerSync({ type: 'shelf', bookId: 'b-bg' });
    ctx.triggerSync({ type: 'cover', bookId: 'b-bg' });
    ctx.triggerSync({ type: 'highlights', bookId: 'b-bg' });
    await ctx.clock.advance(200);
    await flushAsync();
    assert.equal(metaCalls, metaBefore, 'hidden 期间不应触发单卡刷盘');
    assert.equal(coverCalls, coverBefore, 'hidden 期间不应重拉封面');
    assert.equal(hlCalls, hlBefore, 'hidden 期间不应重拉标注');

    // 切回可见后一次性消费全部脏标记
    ctx.document.visibilityState = 'visible';
    ctx.document.dispatchEvent('visibilitychange');
    await flushAsync();
    assert.equal(metaCalls, metaBefore + 1, '恢复可见应刷新后台挂起的单卡元数据');
    assert.equal(coverCalls, coverBefore + 1, '恢复可见应刷新后台挂起的封面');
    assert.equal(hlCalls, hlBefore + 1, '恢复可见应刷新后台挂起的标注');
    assert.equal(ctx.booksContainer.querySelector('.book-title').textContent, '后台更新后的标题');
  });
});
