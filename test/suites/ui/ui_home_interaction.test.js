/**
 * test/suites/ui/ui_home_interaction.test.js
 * 
 * 包含 Home 书架页 (home.js) 的真实 UI 交互行为测试
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createMockDocument, createMockElement } = require('../../helpers/browser_env.js');

function loadHomeInSandbox({ mockStorage = {}, mockPrefs = {} } = {}) {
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

  // 构建导航 tab 与 pane
  const tabBooks = createMockElement('tab-books', 'BUTTON');
  tabBooks.classList.add('nav-btn', 'active');
  tabBooks.setAttribute('data-tab', 'shelf');
  const tabAnnotations = createMockElement('tab-annotations', 'BUTTON');
  tabAnnotations.classList.add('nav-btn');
  tabAnnotations.setAttribute('data-tab', 'annotations');

  const paneBooks = createMockElement('pane-shelf', 'DIV');
  paneBooks.classList.add('tab-pane', 'active');
  paneBooks.id = 'pane-shelf';
  const paneAnnotations = createMockElement('pane-annotations', 'DIV');
  paneAnnotations.classList.add('tab-pane');
  paneAnnotations.id = 'pane-annotations';

  // 构建筛选按钮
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
  const defaultStorage = {
    async getPreferences() {
      return { theme: 'light', homeView: 'grid', ...mockPrefs };
    },
    async savePreferences(p) {
      savedPreferences.push(p);
    },
    async getRecentBooks() { return []; },
    async getBookMeta() { return null; },
    async getCover() { return null; },
    async getAllHighlights() { return {}; },
    async importBookFile() { return { bookId: 'mock-book-1' }; },
    async removeBook() {},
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

  const storageListeners = [];
  const windowMock = {
    document,
    EpubStorage: defaultStorage,
    Utils: {
      ...(global.Utils || {}),
      formatDate: (ts) => (ts ? '2026-09-03' : ''),
      formatDateTime: (ts) => (ts ? '2026-09-03 01:00' : ''),
      normalizePercent: (p) => (Number.isFinite(p) ? p : 0),
      estimateReadingSpeed: () => ({ unitsPerMinute: null, isEstimating: true }),
      resolveDisplayColor: (c) => c || '#ffeb3b',
      releaseElementCoverUrl: () => {},
      formatDuration: (s) => (s ? '1 小时' : ''),
      renderList(container, items, renderItem) {
        if (!container) return;
        container.innerHTML = '';
        for (let i = 0; i < (items || []).length; i++) {
          const node = renderItem(items[i], i);
          if (node) container.appendChild(node);
        }
      }
    },
    URL: {
      createObjectURL: () => 'blob:mock-cover',
      revokeObjectURL: () => {}
    },
    location: { href: '' },
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://mock-id/${p}`
      },
      storage: {
        onChanged: {
          addListener(fn) { storageListeners.push(fn); }
        }
      }
    },
    confirm: () => true,
    alert: (msg) => { if (typeof windowMock._alertHandler === 'function') windowMock._alertHandler(msg); },
    addEventListener(type, handler) {
      document.addEventListener(type, handler);
    }
  };

  const syncListeners = [];
  if (typeof defaultStorage.subscribeSync !== 'function') {
    defaultStorage.subscribeSync = (fn) => {
      syncListeners.push(fn);
      return () => {};
    };
  }
  const homeCode = fs.readFileSync('src/home/home.js', 'utf8');
  const context = vm.createContext({
    ...windowMock,
    window: windowMock,
    global: windowMock,
    console,
    Blob: global.Blob,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    setTimeout,
    clearTimeout
  });

  vm.runInContext(homeCode, context, { filename: 'src/home/home.js' });

  return {
    document,
    elements,
    btnTheme,
    btnView,
    btnUpload,
    fileInput,
    booksContainer,
    annotationsContainer,
    dragOverlay,
    filterBtns: { filterAll, filterHighlight, filterNote },
    btnSortTime,
    savedPreferences,
    windowMock,
    triggerStorageChanged: (msg) => {
      const payload = msg && msg.type ? msg : { type: 'shelf' };
      syncListeners.forEach((fn) => fn(payload));
    },
    dispatchReady: async () => {
      document.dispatchEvent('DOMContentLoaded');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
}

test.describe('Home 书架页 UI 交互行为测试', () => {

  test.it('点击 btnTheme 切换主题并在 light/dark 之间切换且持久化偏好', async () => {
    const { document, btnTheme, savedPreferences, dispatchReady } = loadHomeInSandbox({
      mockPrefs: { theme: 'light' }
    });

    await dispatchReady();
    assert.equal(document.documentElement.attrs['data-theme'], 'light');

    // 点击切换为 dark
    btnTheme.click();
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    assert.equal(savedPreferences[savedPreferences.length - 1]?.homeTheme, 'dark');

    // 再次点击切回 light
    btnTheme.click();
    assert.equal(document.documentElement.attrs['data-theme'], 'light');
    assert.equal(savedPreferences[savedPreferences.length - 1]?.homeTheme, 'light');
  });

  test.it('Home 主题切换仅更新 homeTheme，不覆盖阅读器的 sepia/green/custom 主题', async () => {
    const { document, btnTheme, savedPreferences, dispatchReady } = loadHomeInSandbox({
      mockPrefs: { theme: 'sepia' }
    });

    await dispatchReady();
    assert.equal(document.documentElement.attrs['data-theme'], 'light');

    btnTheme.click();
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    assert.equal(savedPreferences[savedPreferences.length - 1]?.homeTheme, 'dark');
    assert.equal(savedPreferences[savedPreferences.length - 1]?.theme, undefined, '不得覆写阅读器 theme');
  });

  test.it('点击 btnView 切换网格与列表视图并持久化偏好', async () => {
    const { booksContainer, btnView, savedPreferences, dispatchReady } = loadHomeInSandbox({
      mockPrefs: { homeView: 'grid' }
    });

    await dispatchReady();
    assert.equal(booksContainer.classList.contains('list-view'), false, '默认网格视图无 list-view 类');

    // 点击切换为 list
    btnView.click();
    assert.equal(booksContainer.classList.contains('list-view'), true, '切换列表视图应添加 list-view 类');
    assert.equal(savedPreferences[savedPreferences.length - 1]?.homeView, 'list');

    // 再次点击切换为 grid
    btnView.click();
    assert.equal(booksContainer.classList.contains('list-view'), false, '切回网格视图应移除 list-view 类');
    assert.equal(savedPreferences[savedPreferences.length - 1]?.homeView, 'grid');
  });

  test.it('点击标注筛选按钮切换激活状态与过滤参数', async () => {
    let capturedFilter = null;
    const { filterBtns, dispatchReady } = loadHomeInSandbox();

    await dispatchReady();

    // 点击笔记筛选按钮
    filterBtns.filterNote.click();
    await new Promise((r) => setTimeout(r, 10));

    assert.ok(!filterBtns.filterAll.classList.contains('active'), '旧按钮应移除 active');
    assert.ok(filterBtns.filterNote.classList.contains('active'), '当前按钮应添加 active');

    // 点击高亮筛选按钮
    filterBtns.filterHighlight.click();
    await new Promise((r) => setTimeout(r, 10));

    assert.ok(!filterBtns.filterNote.classList.contains('active'), '旧按钮应移除 active');
    assert.ok(filterBtns.filterHighlight.classList.contains('active'), '当前按钮应添加 active');
  });

  test.it('点击时间排序按钮切换升序与降序文案', async () => {
    const { btnSortTime, dispatchReady } = loadHomeInSandbox();

    await dispatchReady();

    // 初始降序，点击切换为升序
    btnSortTime.click();
    assert.equal(btnSortTime.textContent, '⬆️ 最早时间');

    // 再次点击切回降序
    btnSortTime.click();
    assert.equal(btnSortTime.textContent, '⬇️ 最新时间');
  });

  test.it('全局拖放交互：dragover 显示遮罩，dragleave 隐藏，drop 触发导入', async () => {
    let importedFile = null;
    const mockStorage = {
      async importBookFile(file) {
        importedFile = file;
        return { bookId: 'drag-imported-book' };
      }
    };
    const { document, dragOverlay, dispatchReady } = loadHomeInSandbox({ mockStorage });

    await dispatchReady();
    assert.ok(dragOverlay.classList.contains('is-hidden'), '初始状态遮罩应隐藏');

    // 1. 拖入：dragover
    document.dispatchEvent('dragover', {
      preventDefault() {},
      dataTransfer: { types: ['Files'] }
    });
    assert.ok(!dragOverlay.classList.contains('is-hidden'), 'dragover 应显示遮罩');

    // 2. 移出：dragleave (光标移出窗口边界)
    document.dispatchEvent('dragleave', {
      relatedTarget: null
    });
    assert.ok(dragOverlay.classList.contains('is-hidden'), 'dragleave 应隐藏遮罩');

    // 3. 释放文件：drop
    const dropFile = { name: 'dropped.epub', size: 2048 };
    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: {
        files: [dropFile]
      }
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.ok(dragOverlay.classList.contains('is-hidden'), 'drop 后遮罩必须重新隐藏');
    assert.equal(importedFile, dropFile, 'drop 事件应将文件送交 EpubStorage.importBookFile');
  });

  test.it('Home 书架卡片点击与删除通过容器事件委托触发', async () => {
    let removedBookId = null;
    const mockStorage = {
      async getRecentBooks() {
        return [{ id: 'b1', title: 'Book One', filename: 'book1.epub' }];
      },
      async removeBook(id) {
        removedBookId = id;
      }
    };
    const { booksContainer, windowMock, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();
    await new Promise((r) => setTimeout(r, 60));

    const card = booksContainer.querySelector('.book-card:not(.skeleton-card)') ||
      Array.from(booksContainer.querySelectorAll('.book-card')).find((c) => !c.classList.contains('skeleton-card'));
    assert.ok(card, '应渲染出 book-card');

    // 1. 点击卡片正文（触发阅读器跳转）
    const titleEl = card.querySelector('.book-title');
    titleEl.click();
    assert.ok(windowMock.location.href.includes('reader.html?bookId=b1'));

    // 2. 点击删除按钮（触发删除委托）
    const deleteBtn = card.querySelector('.book-delete');
    deleteBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(removedBookId, 'b1', '应通过委托触发 removeBook(b1)');
  });

  test.it('Home 页面 visibilitychange 仅在存储变更为脏时才重新加载', async () => {
    let storageReadCount = 0;
    const mockStorage = {
      async getRecentBooks() {
        storageReadCount++;
        return [];
      }
    };
    const { document, triggerStorageChanged, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();
    const initialCount = storageReadCount;
    assert.ok(initialCount >= 1, '初始化时已完成首屏加载');

    // 1. 未触发任何 storage onChanged 时，切到 visible 不应触发重新加载
    document.visibilityState = 'visible';
    document.dispatchEvent('visibilitychange');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(storageReadCount, initialCount, '存储未变脏时不应重复加载');

    // 2. 模拟切到后台后接收同步事件标记为脏
    document.visibilityState = 'hidden';
    triggerStorageChanged({ type: 'shelf' });

    // 3. 再次切到 visible 时应触发重新加载
    document.visibilityState = 'visible';
    document.dispatchEvent('visibilitychange');
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(storageReadCount > initialCount, '存储变脏后切到 visible 应重新加载');
  });

  test.it('导入书籍后默认留在书架页并更新列表，支持多文件导入', async () => {
    const importedBooks = [];
    const mockStorage = {
      async importBookFile(file) {
        importedBooks.push(file);
        return { bookId: 'imported-' + file.name };
      },
      async getRecentBooks() {
        return importedBooks.map((f, i) => ({ id: 'imported-' + f.name, title: f.name, filename: f.name }));
      }
    };
    const { fileInput, windowMock, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();

    // 模拟多文件上传
    const file1 = { name: 'book1.epub', size: 1024 };
    const file2 = { name: 'book2.epub', size: 2048 };
    fileInput.files = [file1, file2];
    fileInput.dispatch('change', { target: fileInput });

    await new Promise((r) => setTimeout(r, 40));

    assert.equal(importedBooks.length, 2, '两本书都应被导入');
    assert.equal(windowMock.location.href, '', '导入后不应强制跳转到 reader.html');
  });

  test.it('书架卡片在文件缓存已被驱逐时显示需重新导入标识，点击时拦截直接导航并提示', async () => {
    let fileInputClicked = false;
    const mockStorage = {
      async getRecentBooks() {
        return [{ id: 'evicted-book', title: 'Evicted Book', filename: 'evicted.epub' }];
      },
      async hasFile(bookId) {
        return bookId !== 'evicted-book';
      }
    };
    const { booksContainer, fileInput, windowMock, document, dispatchReady } = loadHomeInSandbox({ mockStorage });
    fileInput.click = () => { fileInputClicked = true; };

    await dispatchReady();
    await new Promise((r) => setTimeout(r, 60));

    const card = Array.from(booksContainer.querySelectorAll('.book-card')).find((c) => !c.classList.contains('skeleton-card'));
    assert.ok(card, '应渲染出卡片');
    assert.equal(card.classList.contains('is-evicted'), true, '已驱逐卡片应添加 is-evicted 类');
    assert.equal(card.dataset.evicted, 'true', '已驱逐卡片 dataset.evicted 应为 true');

    // 点击已驱逐卡片
    card.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(windowMock.location.href, '', '已驱逐卡片点击时不应导航到 reader.html');
    const toastText = document.getElementById('toast-container')?.textContent || '';
    assert.ok(toastText.includes('重新导入'), '应展示非阻塞重新导入 Toast 提示');
    assert.equal(fileInputClicked, true, '应触发文件选择器重新导入');
  });

  test.it('M-E1 & M-E2: 全局拖入非 .epub 文件或全失败时给出友好 alert，部分失败展示统计 Toast', async () => {
    let alertMsg = '';
    let toastMsg = '';
    const mockStorage = {
      async importBookFile(file) {
        if (file.name === 'corrupt.epub') throw new Error('Invalid EPUB archive');
        return { bookId: 'valid-book' };
      },
      async enforceFileLRU() {},
      async getRecentBooks() { return []; },
      async hasFile() { return true; }
    };
    const { document, windowMock, dispatchReady } = loadHomeInSandbox({ mockStorage });
    windowMock._alertHandler = (msg) => { alertMsg = msg; };

    // 拦截 document.createElement 创建的 toast 元素
    const origCreateElement = document.createElement.bind(document);
    document.createElement = (tag) => {
      const el = origCreateElement(tag);
      if (tag === 'div') {
        const origAdd = el.classList.add.bind(el.classList);
        el.classList.add = (c) => {
          origAdd(c);
          if (c === 'show' && el.textContent) {
            toastMsg = el.textContent;
          }
        };
      }
      return el;
    };

    await dispatchReady();

    // 1. 拖入非 epub 文件
    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: { files: [{ name: 'test.pdf', size: 100 }] }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(alertMsg.includes('非 .epub 格式'), '拖入非 epub 文件应弹出格式提示');

    // 2. 拖入全失败的 epub 文件
    alertMsg = '';
    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: { files: [{ name: 'corrupt.epub', size: 100 }] }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(alertMsg.includes('无法导入所选文件'), '全失败时应提示检查文件');

    // 3. 部分成功、部分失败
    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: {
        files: [
          { name: 'valid.epub', size: 100 },
          { name: 'corrupt.epub', size: 100 }
        ]
      }
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(toastMsg.includes('成功导入 1 本，1 本失败'), `应展示部分成功 Toast，实际: ${toastMsg}`);
  });

  test.it('M-E7: 删除单书后处于标注面板时自动刷新标注 DOM', async () => {
    let annotationsLoadedCount = 0;
    const mockStorage = {
      async getRecentBooks() {
        return [{ id: 'b1', title: 'Book One', filename: 'book1.epub' }];
      },
      async removeBook() {},
      async hasFile() { return true; },
      async getAllHighlights() {
        annotationsLoadedCount++;
        return { b1: [{ cfi: 'epubcfi(/6/2!/4/2)', text: 'note', color: '#ff0' }] };
      }
    };
    const { booksContainer, document, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();
    await new Promise((r) => setTimeout(r, 30));

    // 激活标注 pane
    const paneAnnotations = document.getElementById('pane-annotations');
    paneAnnotations.classList.add('active');

    const initialLoadCount = annotationsLoadedCount;

    // 触发单书删除
    const deleteBtn = booksContainer.querySelector('.book-delete');
    assert.ok(deleteBtn, '卡片应有删除按钮');
    deleteBtn.click();

    await new Promise((r) => setTimeout(r, 60));
    assert.ok(annotationsLoadedCount > initialLoadCount, '删除书籍后处于标注面板应重新拉取标注数据');
  });

  test.it('导入锁防止并发拖放覆写导入态，混合文件保留跳过非 EPUB 提示', async () => {
    let releaseImport;
    let importCalls = 0;
    const mockStorage = {
      async getShelfSnapshot() { return []; },
      async importEpubFiles(files) {
        importCalls++;
        if (importCalls === 1) {
          await new Promise((r) => { releaseImport = r; });
        }
        return { imported: files.map((f) => ({ filename: f.name })), failed: [] };
      }
    };
    const { document, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();

    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: { files: [{ name: 'first.epub', size: 10 }, { name: 'readme.txt', size: 5 }] }
    });
    await new Promise((r) => setTimeout(r, 15));
    // 导入进行中再拖入一批，应被 _isImporting 拦截并弹出等待提示
    document.dispatchEvent('drop', {
      preventDefault() {},
      dataTransfer: { files: [{ name: 'second.epub', size: 10 }] }
    });
    assert.equal(importCalls, 1);
    assert.ok((document.getElementById('toast-container')?.textContent || '').includes('正在导入'));

    releaseImport();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok((document.getElementById('toast-container')?.textContent || '').includes('已跳过 1 个非 EPUB 文件'));
  });

  test.it('Home 标注卡片对已淘汰书籍展示 需重导 徽章并使用语义高亮胶囊类', async () => {
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'ev1', title: 'Old Book', filename: 'old.epub', hasFile: false }];
      },
      async getAllHighlights() {
        return {
          ev1: [{ id: 'r:0:1:5', cfi: 'r:0:1:5', text: 'quoted', color: '#a5d6a7', note: '', timestamp: 1700000000000 }]
        };
      }
    };
    const { document, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();
    document.querySelector('.nav-btn[data-tab="annotations"]')?.click();
    await new Promise((r) => setTimeout(r, 40));

    const item = document.getElementById('annotations-container').querySelector('.annotation-item');
    assert.ok(item);
    assert.ok(item.innerHTML.includes('annotation-evicted-badge'));
    assert.ok(item.innerHTML.includes('badge-green'));
  });

  test.it('书架页期间同步/删书重置 _annotationsLoaded；删标注保持分页与字符串时间戳；淘汰书标注点击不跳转', async () => {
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
    const { document, windowMock, triggerStorageChanged, dispatchReady } = loadHomeInSandbox({ mockStorage });
    await dispatchReady();

    // 切去标注页加载首 50 条，再加载第 2 页到 60 条
    const tabAnnotations = document.querySelector('.nav-btn[data-tab="annotations"]');
    const tabShelf = document.querySelector('.nav-btn[data-tab="shelf"]');
    tabAnnotations.click();
    await new Promise((r) => setTimeout(r, 30));
    const loadMoreBtn = document.getElementById('annotations-container').querySelector('#btn-load-more-annotations');
    assert.ok(loadMoreBtn);
    loadMoreBtn.click();
    assert.equal(document.getElementById('annotations-container').querySelectorAll('.annotation-item').length, 60);

    // 删除 1 条标注（dataset.timestamp 为字符串）后仍保持 >= 59 条已展开分页，不坍缩回 50
    const firstDelBtn = document.getElementById('annotations-container').querySelector('.annotation-delete-btn');
    firstDelBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(updatedMutations[0].len, 59);
    assert.equal(document.getElementById('annotations-container').querySelectorAll('.annotation-item').length, 59);

    // 点击已淘汰书籍的标注标题 -> 提示需重导且不跳转 reader.html
    const bookLink = document.getElementById('annotations-container').querySelector('.annotation-book');
    bookLink.click();
    assert.equal(windowMock.location.href, '', '已淘汰书籍标注不得跳转坏链');
    assert.ok((document.getElementById('toast-container')?.textContent || '').includes('重新导入'));

    // 切回书架后触发同步事件，再切回标注页必须重新拉取
    tabShelf.click();
    const beforeSyncFetch = highlightFetchCount;
    triggerStorageChanged({ type: 'highlights', bookId: 'ev-book' });
    await new Promise((r) => setTimeout(r, 140));
    tabAnnotations.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(highlightFetchCount > beforeSyncFetch, '跨页同步后切回标注页应强制刷新');
  });

  test.it('导出 Markdown/备份延迟 revokeObjectURL，规范换行/空笔记/本地日期并拦截 QuotaExceededError', async () => {
    const revokedUrls = [];
    const downloaded = [];
    let quotaErrMode = false;
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'b-md', title: '测试书', author: '作者', filename: 'md.epub', hasFile: true }];
      },
      async getAllHighlights() {
        return {
          'b-md': [{
            id: 'r:0:1:8',
            text: 'Line1\r\nLine2',
            note: '   ',
            color: '#ffeb3b',
            timestamp: 100
          }]
        };
      },
      async exportBackupJson() {
        return '{"schema":"epub-reader-backup-v5","books":[],"highlights":[],"bookmarks":[]}';
      },
      async importBackupJson(raw) {
        return { booksRestored: JSON.parse(raw).books.length };
      },
      async importEpubFiles() {
        if (quotaErrMode) {
          const e = new Error('Storage full');
          e.name = 'QuotaExceededError';
          throw e;
        }
        return { imported: [], failed: [], invalidCount: 0 };
      }
    };
    const { document, elements, windowMock, dispatchReady } = loadHomeInSandbox({ mockStorage });
    windowMock.URL.createObjectURL = (blob) => {
      downloaded.push(blob);
      return `blob:dl-${downloaded.length}`;
    };
    windowMock.URL.revokeObjectURL = (u) => revokedUrls.push(u);

    const origCreateEl = document.createElement.bind(document);
    let lastAnchorDownload = '';
    document.createElement = (tag) => {
      const el = origCreateEl(tag);
      if (String(tag).toLowerCase() === 'a') {
        el.click = () => { lastAnchorDownload = el.download; };
      }
      return el;
    };

    const alerts = [];
    windowMock._alertHandler = (m) => alerts.push(m);

    await dispatchReady();

    // 1. 导出 Markdown：不立即同步 revokeObjectURL
    elements.get('btn-export-all').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(revokedUrls.length, 0, '下载刚触发时不得同步立即 revokeObjectURL');
    const mdText = await downloaded[0].text();
    assert.ok(mdText.includes('> Line1\n> Line2'), 'CRLF 换行应归一化为 Markdown 引用块');
    assert.equal(mdText.includes('**✏️ 笔记**'), false, '纯空白笔记不应写入 Markdown');
    const now = new Date();
    const expectedDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    assert.ok(lastAnchorDownload.includes(expectedDate), '文件名应使用本地日期而非 UTC 日期');

    // 2. 导出备份同样延迟 revoke
    elements.get('btn-export-backup').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(revokedUrls.length, 0);

    // 3. 恢复备份
    const backupInput = elements.get('backup-file-input');
    backupInput.dispatch('change', {
      target: {
        files: [{ text: async () => '{"schema":"epub-reader-backup-v5","books":[{"id":"b1"}]}' }],
        value: 'bak.json'
      }
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok((document.getElementById('toast-container')?.textContent || '').includes('备份恢复'));

    // 4. QuotaExceededError 友好提示
    quotaErrMode = true;
    const fileInput = elements.get('file-input');
    fileInput.dispatch('change', {
      target: {
        files: [{ name: 'huge.epub', size: 999 }],
        value: 'huge.epub'
      }
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(alerts.some((m) => m.includes('存储空间不足')));

    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(revokedUrls.length, 2, '延迟后应自动释放全部导出的 ObjectURL');
  });

});


