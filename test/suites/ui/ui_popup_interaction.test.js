/**
 * test/suites/ui/ui_popup_interaction.test.js
 * 
 * 包含 Popup 弹出页 (popup.js) 的真实 UI 交互行为测试
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createMockDocument } = require('../../helpers/browser_env.js');

function loadPopupInSandbox({ mockStorage = {}, mockChrome = {}, initialConfirm = true, mockUrl = null } = {}) {
  const elementIds = [
    'open-btn', 'home-btn', 'file-input', 'recent-list', 'empty-state'
  ];
  const { document, elements } = createMockDocument(elementIds);

  const openBtn = elements.get('open-btn');
  const homeBtn = elements.get('home-btn');
  const fileInput = elements.get('file-input');
  const recentList = elements.get('recent-list');
  const emptyState = elements.get('empty-state');

  // 构建默认 chrome mock
  const createdTabs = [];
  let windowClosed = false;
  const chrome = {
    runtime: {
      getURL: (path) => `chrome-extension://mock-id/${path}`,
      ...mockChrome.runtime
    },
    tabs: {
      create: (opts) => {
        createdTabs.push(opts);
        return Promise.resolve({ id: 1, ...opts });
      },
      ...mockChrome.tabs
    }
  };

  const defaultStorage = {
    async getRecentBooks() { return []; },
    async getBookMetaBatch() { return {}; },
    async getCover() { return null; },
    async importBookFile() { return { bookId: 'test-book-id' }; },
    async removeBook() {},
    ...mockStorage
  };
  if (typeof defaultStorage.getShelfSnapshot !== 'function') {
    defaultStorage.getShelfSnapshot = async () => {
      const books = await defaultStorage.getRecentBooks();
      const metaMap = books.length > 0 && typeof defaultStorage.getBookMetaBatch === 'function'
        ? await defaultStorage.getBookMetaBatch(books.map((b) => b.id)).catch(() => ({}))
        : {};
      return books.map((b) => ({ ...b, ...(metaMap[b.id] || {}) }));
    };
  }

  const windowMock = {
    document,
    chrome,
    EpubStorage: defaultStorage,
    Utils: {
      ...(global.Utils || {}),
      formatDate: (ts) => (ts ? '刚刚' : ''),
      normalizePercent: (p) => (Number.isFinite(p) ? p : 0)
    },
    URL: mockUrl || {
      createObjectURL: () => 'blob:mock-cover',
      revokeObjectURL: () => {}
    },
    confirm: () => initialConfirm,
    alert: () => {},
    close: () => { windowClosed = true; },
    addEventListener(type, handler) {
      document.addEventListener(type, handler);
    }
  };

  const popupCode = fs.readFileSync('src/popup/popup.js', 'utf8');
  const context = vm.createContext({
    ...windowMock,
    window: windowMock,
    global: windowMock,
    console
  });

  // 执行 popup.js 脚本
  vm.runInContext(popupCode, context, { filename: 'src/popup/popup.js' });

  return {
    document,
    elements,
    openBtn,
    homeBtn,
    fileInput,
    recentList,
    emptyState,
    createdTabs,
    getWindowClosed: () => windowClosed,
    dispatchReady: async () => {
      document.dispatchEvent('DOMContentLoaded');
      // 等待宏任务与微任务队列结算
      await new Promise((r) => setTimeout(r, 10));
    }
  };
}

test.describe('Popup 弹出页 UI 交互行为测试', () => {

  test.it('点击 openBtn 打开 reader 标签页并关闭窗口（popup 内无法完成文件选择）', async () => {
    const { openBtn, createdTabs, getWindowClosed, dispatchReady } = loadPopupInSandbox();

    await dispatchReady();

    openBtn.click();
    assert.equal(createdTabs.length, 1, '应调用 chrome.tabs.create');
    assert.ok(createdTabs[0].url.includes('reader/reader.html'), '应打开 reader 页面');
    assert.equal(getWindowClosed(), true, '应关闭 popup 窗口');
  });

  test.it('点击 homeBtn 触发 chrome.tabs.create 打开书架页并关闭弹窗', async () => {
    const { homeBtn, createdTabs, getWindowClosed, dispatchReady } = loadPopupInSandbox();

    await dispatchReady();
    homeBtn.click();

    assert.equal(createdTabs.length, 1);
    assert.ok(createdTabs[0].url.includes('home/home.html'));
    assert.equal(getWindowClosed(), true);
  });

  test.it('最近书籍为空时正确展示 emptyState', async () => {
    const mockStorage = {
      async getRecentBooks() { return []; }
    };
    const { emptyState, dispatchReady } = loadPopupInSandbox({ mockStorage });

    await dispatchReady();

    assert.equal(emptyState.classList.contains('is-hidden'), false, '无书籍时 emptyState 应展示（无 is-hidden）');
  });

  test.it('最近书籍有内容时渲染书籍卡片，点击卡片打开 reader', async () => {
    const mockStorage = {
      async getRecentBooks() {
        return [
          { id: 'book-a', title: '百年孤独', author: '马尔克斯', lastOpened: Date.now() }
        ];
      },
      async getBookMetaBatch() {
        return {
          'book-a': { pos: { percentage: 42.5 } }
        };
      }
    };
    const { recentList, emptyState, createdTabs, getWindowClosed, dispatchReady } = loadPopupInSandbox({ mockStorage });

    await dispatchReady();

    assert.equal(emptyState.classList.contains('is-hidden'), true, '有书籍时 emptyState 应隐藏（有 is-hidden）');

    const item = recentList.querySelector('.recent-item');
    assert.ok(item, '应渲染出 .recent-item 卡片');
    assert.ok(item.textContent.includes('百年孤独'));
    assert.ok(item.textContent.includes('马尔克斯'));
    assert.ok(item.textContent.includes('42.5%'));

    // 点击卡片主体
    item.click();
    assert.equal(createdTabs.length, 1);
    assert.ok(createdTabs[0].url.includes('reader/reader.html?bookId=book-a'));
    assert.equal(getWindowClosed(), true);
  });

  test.it('点击书籍移除按钮阻止冒泡并触发 removeBook 与列表刷新', async () => {
    let removedBookId = null;
    let books = [
      { id: 'book-del', title: '待删除书籍', author: '测试作者', lastOpened: Date.now() }
    ];
    const mockStorage = {
      async getRecentBooks() {
        return [...books];
      },
      async getBookMetaBatch() { return {}; },
      async removeBook(id) {
        removedBookId = id;
        books = [];
      }
    };
    const { recentList, emptyState, createdTabs, dispatchReady } = loadPopupInSandbox({
      mockStorage,
      initialConfirm: true
    });

    await dispatchReady();

    const removeBtn = recentList.querySelector('.recent-item-remove');
    assert.ok(removeBtn, '卡片应包含 .recent-item-remove 按钮');

    // 点击删除按钮
    removeBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(removedBookId, 'book-del', '确认删除应调用 EpubStorage.removeBook(id)');
    assert.equal(createdTabs.length, 0, '删除操作阻止冒泡，不得误触发卡片打开 reader');
    assert.equal(emptyState.classList.contains('is-hidden'), false, '删除最后单本后应刷新并展示空状态');
  });

  test.it('LRU 淘汰书籍 (hasFile=false) 在 Popup 列表展示 is-evicted 与 需重导 标识', async () => {
    const mockStorage = {
      async getShelfSnapshot() {
        return [{ id: 'ev-pop', title: 'Evicted Novel', author: 'Author', hasFile: false, lastOpened: Date.now() }];
      }
    };
    const { recentList, dispatchReady } = loadPopupInSandbox({ mockStorage });
    await dispatchReady();

    const item = recentList.querySelector('.recent-item');
    assert.ok(item);
    assert.equal(item.classList.contains('is-evicted'), true);
    assert.equal(item.dataset.evicted, 'true');
    assert.ok(item.textContent.includes('需重导'));
  });

  test.it('单本封面损坏隔离与删除按钮防双击重入锁', async () => {
    let confirmCalls = 0;
    let removeCalls = 0;
    let releaseRemove;
    const mockStorage = {
      async getShelfSnapshot() {
        return [
          { id: 'b-bad-cover', title: 'BadCover', hasFile: true, lastOpened: 200 },
          { id: 'b-good-cover', title: 'GoodCover', hasFile: true, lastOpened: 100 }
        ];
      },
      async getCover(id) {
        return id === 'b-bad-cover' ? { invalid: true } : { valid: true };
      },
      async removeBook() {
        removeCalls++;
        await new Promise((r) => { releaseRemove = r; });
      }
    };
    const { recentList, dispatchReady } = loadPopupInSandbox({
      mockStorage,
      initialConfirm: true,
      mockUrl: {
        createObjectURL(blob) {
          if (blob?.invalid) throw new TypeError('Invalid blob');
          confirmCalls;
          return 'blob:good-cover';
        },
        revokeObjectURL() {}
      }
    });
    await dispatchReady();

    const items = recentList.querySelectorAll('.recent-item');
    assert.equal(items.length, 2);
    assert.ok(items[1].querySelector('img.cover-img'), '第一本封面异常不得影响第二本正常渲染');

    // 双击快速删除同一个按钮：未完成前第二次点击应被去重拦截
    const removeBtn = items[0].querySelector('.recent-item-remove');
    removeBtn.click();
    removeBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(removeCalls, 1, '并发双击删除应防重入只发起一次 removeBook');
    releaseRemove();
    await new Promise((r) => setTimeout(r, 15));
  });

});
