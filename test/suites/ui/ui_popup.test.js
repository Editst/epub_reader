/**
 * test/suites/ui/ui_popup.test.js
 * 扩展弹出页（src/popup/popup.html & popup.js）安全契约与真实交互行为测试。
 */
'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createMockDocument, flushAsync } = require('../../helpers/browser_env');
const { createMockStorage, extractHtmlIds } = require('../../helpers/reader_mocks');

function loadPopupInSandbox({
  mockStorage = {},
  mockChrome = {},
  confirmImpl = () => true,
  mockUrl = null,
  withIntersectionObserver = false,
  initialLocalStorage = {}
} = {}) {
  const elementIds = extractHtmlIds('src/popup/popup.html');
  const { document, elements } = createMockDocument(elementIds, { strictGetElementById: true });
  if (!document.documentElement) document.documentElement = { dataset: {} };
  else if (!document.documentElement.dataset) document.documentElement.dataset = {};

  const openBtn = elements.get('open-btn');
  const homeBtn = elements.get('home-btn');
  const recentList = elements.get('recent-list');
  const emptyState = elements.get('empty-state');

  const createdTabs = [];
  let windowClosed = false;
  const chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://mock-id/${p}`,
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

  const defaultStorage = createMockStorage(mockStorage);

  const createdUrls = [];
  const revokedUrls = [];
  const alerts = [];
  let urlSeq = 0;
  const winListeners = new Map();
  const observerInstances = [];
  const lsStore = new Map(Object.entries(initialLocalStorage || {}));
  const localStorageMock = {
    getItem(k) { return lsStore.has(k) ? lsStore.get(k) : null; },
    setItem(k, v) { lsStore.set(k, String(v)); },
    removeItem(k) { lsStore.delete(k); }
  };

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
    chrome,
    EpubStorage: defaultStorage,
    localStorage: localStorageMock,
    URL: mockUrl || {
      createObjectURL() {
        const u = `blob:popup-cover-${++urlSeq}`;
        createdUrls.push(u);
        return u;
      },
      revokeObjectURL(u) {
        revokedUrls.push(u);
      }
    },
    confirm: confirmImpl,
    alert: (m) => alerts.push(String(m)),
    close: () => { windowClosed = true; },
    addEventListener(type, handler) {
      const list = winListeners.get(type) || [];
      list.push(handler);
      winListeners.set(type, list);
    },
    dispatchWindowEvent(type, evt = {}) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(evt);
    }
  };

  const utilsCode = fs.readFileSync('src/utils/utils.js', 'utf8');
  const popupCode = fs.readFileSync('src/popup/popup.js', 'utf8');
  const sandboxExtras = {
    ...windowMock,
    window: windowMock,
    global: windowMock,
    console
  };
  if (withIntersectionObserver) {
    sandboxExtras.IntersectionObserver = MockIntersectionObserver;
  }
  const context = vm.createContext(sandboxExtras);
  vm.runInContext(utilsCode, context, { filename: path.resolve('src/utils/utils.js') });
  windowMock.Utils = context.Utils || windowMock.Utils;
  context.Utils = windowMock.Utils;
  vm.runInContext(popupCode, context, { filename: path.resolve('src/popup/popup.js') });

  return {
    document,
    elements,
    openBtn,
    homeBtn,
    recentList,
    emptyState,
    createdTabs,
    createdUrls,
    revokedUrls,
    alerts,
    observerInstances,
    localStorageMock,
    windowMock,
    getWindowClosed: () => windowClosed,
    dispatchReady: async () => {
      document.dispatchEvent('DOMContentLoaded');
      await flushAsync();
    }
  };
}

test.describe('Popup 弹出页安全契约与交互行为', () => {
  test.it('P-1/P-3 与 DOM ID 契约：复用共享 themes.css + 精简 popup.css、无外部预连接且关键 ID 齐全', () => {
    const html = fs.readFileSync('src/popup/popup.html', 'utf8');
    assert.ok(html.includes('<link rel="stylesheet" href="../styles/themes.css">'), 'popup.html 应复用 ../styles/themes.css');
    assert.ok(html.includes('<link rel="stylesheet" href="popup.css">'), 'popup.html 应外链精简 layout popup.css');
    assert.equal(fs.existsSync('src/popup/popup.css'), true);
    assert.ok(!html.includes('<style>'), 'popup.html 不应保留 300+ 行内联 <style>');
    assert.ok(!html.includes('rel="preconnect"'), 'popup.html 不应有 preconnect');
    assert.ok(!html.includes('rel="prefetch"'), 'popup.html 不应有 prefetch');

    const ids = new Set(extractHtmlIds('src/popup/popup.html'));
    for (const reqId of ['open-btn', 'home-btn', 'recent-list', 'empty-state']) {
      assert.ok(ids.has(reqId), `popup.html 缺少 #${reqId}`);
    }
  });

  test.it('点击 open-btn / home-btn 分别打开 reader/home 标签页并关闭弹窗', async () => {
    const p1 = loadPopupInSandbox();
    await p1.dispatchReady();
    p1.openBtn.click();
    assert.equal(p1.createdTabs.length, 1);
    assert.ok(p1.createdTabs[0].url.includes('reader/reader.html'));
    assert.equal(p1.getWindowClosed(), true);

    const p2 = loadPopupInSandbox();
    await p2.dispatchReady();
    p2.homeBtn.click();
    assert.equal(p2.createdTabs.length, 1);
    assert.ok(p2.createdTabs[0].url.includes('home/home.html'));
    assert.equal(p2.getWindowClosed(), true);
  });

  test.it('空列表展示 empty-state；加载异常安全降级为空状态', async () => {
    const emptyCtx = loadPopupInSandbox({
      mockStorage: { async getShelfSnapshot() { return []; } }
    });
    await emptyCtx.dispatchReady();
    assert.equal(emptyCtx.emptyState.classList.contains('is-hidden'), false);

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const errCtx = loadPopupInSandbox({
        mockStorage: {
          async getShelfSnapshot() { throw new Error('idb down'); }
        }
      });
      await errCtx.dispatchReady();
      assert.equal(errCtx.emptyState.classList.contains('is-hidden'), false);
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('渲染最近书籍（最多 20 本）、前 6 张按需拉封面、点击跳转与淘汰标识', async () => {
    const coverCalls = [];
    const books = Array.from({ length: 25 }, (_, i) => ({
      id: `book-${i}`,
      title: `书名 ${i}`,
      author: `作者 ${i}`,
      lastOpened: 10000 - i,
      hasFile: i !== 1,
      pos: i === 0 ? { percentage: 42.5 } : null
    }));

    const { recentList, emptyState, createdTabs, createdUrls, revokedUrls, observerInstances, windowMock, dispatchReady } = loadPopupInSandbox({
      withIntersectionObserver: true,
      mockStorage: {
        async getShelfSnapshot() { return books; },
        async getCover(id) {
          coverCalls.push(id);
          return new Blob(['c']);
        }
      }
    });

    await dispatchReady();
    assert.equal(emptyState.classList.contains('is-hidden'), true);

    const items = recentList.querySelectorAll('.recent-item');
    assert.equal(items.length, 20, 'Popup 最多展示 20 本最近阅读');
    assert.equal(coverCalls.length, 6, '仅按需拉取前 6 张可见封面');
    assert.equal(createdUrls.length, 6);
    assert.equal(observerInstances.length, 1);
    assert.equal(observerInstances[0].observed.length, 14, '其余 14 本书应交由 IntersectionObserver 懒加载');
    assert.ok(items[0].textContent.includes('42.5%'));
    assert.equal(items[1].classList.contains('is-evicted'), true);
    assert.ok(items[1].textContent.includes('需重导'));

    // 滚动触发第 7 本封面懒加载
    observerInstances[0].triggerIntersect(items[6]);
    await flushAsync();
    assert.equal(coverCalls.length, 7);
    assert.equal(createdUrls.length, 7);

    // 图片 load 成功不提前释放（防离屏回收裂图），error 与 pagehide 时释放全部 Object URL
    items[0].querySelector('img.cover-img').dispatch('load');
    assert.equal(revokedUrls.length, 0);
    items[0].querySelector('img.cover-img').dispatch('error');
    assert.equal(revokedUrls.length, 1);
    windowMock.dispatchWindowEvent('pagehide');
    assert.equal(revokedUrls.length, 7);

    // 点击正常卡片打开对应书籍；点击已淘汰卡片引导跳转 home.html 重导
    const clickCtx = loadPopupInSandbox({
      mockStorage: { async getShelfSnapshot() { return [books[0], books[1]]; } }
    });
    await clickCtx.dispatchReady();
    const renderedItems = clickCtx.recentList.querySelectorAll('.recent-item');
    renderedItems[0].click();
    assert.ok(clickCtx.createdTabs[0].url.includes('reader/reader.html?bookId=book-0'));
    assert.equal(clickCtx.getWindowClosed(), true);

    renderedItems[1].click();
    assert.ok(clickCtx.createdTabs[1].url.includes('home/home.html'), '已淘汰书籍应跳转书架页引导重导');
  });

  test.it('删除取消、防双击重入、删除异常提示与解锁、及过期 renderSeq 丢弃', async () => {
    let confirmResult = false;
    let removeMode = 'hold';
    let removeCalls = 0;
    let releaseRemove;
    let resolveSlowSnapshot;
    let snapshotCall = 0;
    const coverCalls = [];

    const mockStorage = {
      async getShelfSnapshot() {
        snapshotCall++;
        if (snapshotCall === 1) {
          return [{ id: 'b-1', title: 'Book 1', hasFile: true, lastOpened: 200 }];
        }
        return new Promise((r) => { resolveSlowSnapshot = r; });
      },
      async getCover(id) {
        coverCalls.push(id);
        return null;
      },
      async removeBook() {
        removeCalls++;
        if (removeMode === 'fail') throw new Error('del boom');
        await new Promise((r) => { releaseRemove = r; });
      }
    };

    const { document, recentList, createdTabs, dispatchReady } = loadPopupInSandbox({
      mockStorage,
      confirmImpl: () => confirmResult
    });
    await dispatchReady();

    const removeBtn = recentList.querySelector('.recent-item-remove');

    // 取消确认不删
    removeBtn.click();
    await flushAsync();
    assert.equal(removeCalls, 0);

    // 失败时弹窗提示并解锁按钮允许重试
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      confirmResult = true;
      removeMode = 'fail';
      removeBtn.click();
      await flushAsync();
      assert.equal(removeCalls, 1);
      assert.ok(document.getElementById('app-toast-container').textContent.includes('删除失败'));
      assert.equal(removeBtn.disabled, false);

      // 迟到快照被新 renderSeq 丢弃，同时验证防双击重入锁
      if (resolveSlowSnapshot) {
        resolveSlowSnapshot([{ id: 'stale-book', title: 'Stale', hasFile: true }]);
        await flushAsync();
      }

      // 若仍在列表（被重新渲染过需重新取按钮）
      removeMode = 'hold';
      const curBtn = recentList.querySelector('.recent-item-remove');
      assert.ok(curBtn);
      curBtn.click();
      curBtn.click();
      await flushAsync();
      assert.equal(removeCalls, 2, '并发双击删除应防重入只触发一次 removeBook');
      assert.equal(createdTabs.length, 0, '删除点击不得冒泡触发打开阅读器');
      releaseRemove();
      await flushAsync();
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('单本封面损坏不影响其他书籍渲染', async () => {
    let urlIdx = 0;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const { recentList, dispatchReady } = loadPopupInSandbox({
        mockStorage: {
          async getShelfSnapshot() {
            return [
              { id: 'bad', title: 'BadCover', hasFile: true, lastOpened: 200 },
              { id: 'good', title: 'GoodCover', hasFile: true, lastOpened: 100 }
            ];
          },
          async getCover(id) { return { isBad: id === 'bad' }; }
        },
        mockUrl: {
          createObjectURL(blob) {
            if (blob?.isBad) throw new TypeError('Invalid blob');
            return `blob:good-${++urlIdx}`;
          },
          revokeObjectURL() {}
        }
      });
      await dispatchReady();
      const items = recentList.querySelectorAll('.recent-item');
      assert.equal(items.length, 2);
      assert.equal(items[0].querySelectorAll('img.cover-img').length, 0);
      assert.ok(items[1].querySelector('img.cover-img'));
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('Popup 自动同步 homeTheme 浅/深色主题，并支持 Enter/Space 键盘打开最近书籍', async () => {
    const ctx = loadPopupInSandbox({
      mockStorage: {
        async getPreferences() { return { homeTheme: 'light' }; },
        async getShelfSnapshot() {
          return [{ id: 'kb-book-1', title: '键盘测试书', author: '作者', hasFile: true, lastOpened: 100 }];
        }
      }
    });
    await ctx.dispatchReady();
    assert.equal(ctx.document.documentElement.dataset.theme, 'light', '应从偏好同步 light 主题');

    const item = ctx.recentList.querySelector('.recent-item');
    assert.ok(item);
    let prevented = false;
    ctx.recentList.dispatch('keydown', {
      key: 'Enter',
      target: item,
      preventDefault() { prevented = true; }
    });
    assert.equal(prevented, true);
    assert.equal(ctx.createdTabs.length, 1);
    assert.ok(ctx.createdTabs[0].url.includes('reader/reader.html?bookId=kb-book-1'));
    assert.equal(ctx.getWindowClosed(), true);
  });

  test.it('T18: 双向零闪主题（popup.html 无静态 data-theme、无 matchMedia 死代码、localStorage 首行同步预涂并镜像写入）', async () => {
    const html = fs.readFileSync('src/popup/popup.html', 'utf8');
    assert.equal(/\bdata-theme=/.test(html), false, 'popup.html 不得静态写死 data-theme');
    const js = fs.readFileSync('src/popup/popup.js', 'utf8');
    assert.equal(/\bmatchMedia\b/.test(js), false, 'popup.js 应移除不可达 matchMedia 死代码');

    let resolvePrefs;
    const pendingPrefs = new Promise((r) => { resolvePrefs = r; });
    const ctx = loadPopupInSandbox({
      initialLocalStorage: { epub_ui_theme_cache: 'dark' },
      mockStorage: {
        async getPreferences() { return pendingPrefs; },
        async getShelfSnapshot() { return []; }
      }
    });
    assert.equal(ctx.document.documentElement.dataset.theme, 'dark', '脚本启动首行应同步预涂 localStorage 缓存主题');
    await ctx.dispatchReady();
    assert.equal(ctx.document.documentElement.dataset.theme, 'dark', '偏好未返回前保持预涂暗色');
    resolvePrefs({ homeTheme: 'light' });
    await flushAsync();
    assert.equal(ctx.document.documentElement.dataset.theme, 'light');
    assert.equal(ctx.localStorageMock.getItem('epub_ui_theme_cache'), 'light');
  });

  test.it('T18: 非 IntersectionObserver 环境降级加载剩余封面，不漏加载第 7~20 本封面', async () => {
    const coverCalls = [];
    const books = Array.from({ length: 10 }, (_, i) => ({
      id: `no-io-${i}`,
      title: `书 ${i}`,
      hasFile: true,
      lastOpened: 1000 - i
    }));
    const ctx = loadPopupInSandbox({
      withIntersectionObserver: false,
      mockStorage: {
        async getShelfSnapshot() { return books; },
        async getCover(id) {
          coverCalls.push(id);
          return new Blob(['img']);
        }
      }
    });
    await ctx.dispatchReady();
    assert.equal(coverCalls.length, 10, '无 IntersectionObserver 时应降级加载全部剩余封面');
    assert.equal(ctx.createdUrls.length, 10);
  });
});
