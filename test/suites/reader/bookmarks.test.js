'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');

const { flushAsync } = require('../../helpers/browser_env');
const { createBookmarksHarness, createMockRenderer } = require('../../helpers/reader_mocks');

test.describe('Bookmarks 书签模块', () => {
  test.it('init 重复调用不叠加顶层监听，打开/关闭维护 panelController 状态', async () => {
    const { Bookmarks, document, panelController } = createBookmarksHarness();
    const count = (el, type) => (el.listeners.get(type) || []).length;

    Bookmarks.init();
    Bookmarks.init();
    assert.equal(count(document.getElementById('btn-bookmarks'), 'click'), 1);
    assert.equal(count(document.getElementById('btn-bookmarks-close'), 'click'), 1);

    Bookmarks.mount({ bookId: 'book-1', renderer: createMockRenderer(), panelController });
    Bookmarks.togglePanel();
    await flushAsync();
    assert.equal(panelController.isOpen(document.getElementById('bookmarks-panel')), true);

    Bookmarks.closePanel();
    assert.equal(panelController.isOpen(document.getElementById('bookmarks-panel')), false);
  });

  test.it('toggle 按进度排序并支持精确锚点、±60 字容差及无坐标旧书签 ±0.5% 回退识别', async () => {
    const { Bookmarks, EpubStorage } = createBookmarksHarness();
    EpubStorage._items = [
      { id: 'p:1:10', s: 1, o: 10, cfi: 'p:1:10', chapter: '第二章', progress: 50, timestamp: 1 }
    ];
    Bookmarks.init();
    Bookmarks.mount({ bookId: 'book-1', renderer: createMockRenderer(), navigate: () => {} });
    await flushAsync();

    assert.equal(await Bookmarks.isBookmarked('p:1:55', '第二章', 0.502), true, '±60 字以内偏移应命中书签');
    assert.equal(await Bookmarks.isBookmarked('p:1:99', '第二章', 0.502), false, '超出 ±60 字偏移即使进度差 <=0.5% 也不得误合并');
    assert.equal(await Bookmarks.isBookmarked('', '第二章', 0.502, 1), true, '同章 anchorDeferred 空锚点应命中书签');
    assert.equal(await Bookmarks.isBookmarked('p:2:55', '第二章', 0.502, 2), false, '不同 spineIndex 不得被容差跨章误判');
    assert.equal(await Bookmarks.isBookmarked('p:1:55', '第一章', 0.502), false, '不同章节不得被容差误判');

    await Bookmarks.toggle('p:0:5', '第一章', 0.12);
    assert.equal(EpubStorage._items.length, 2);
    assert.equal(EpubStorage._items[0].progress, 12, '新增书签应按 progress 升序排列');
    assert.equal(EpubStorage._items[1].progress, 50);

    await Bookmarks.toggle('p:1:55', '第二章', 0.502);
    assert.equal(EpubStorage._items.length, 1, '容差命中的旧书签应被移除而不是新增重复项');
  });

  test.it('内存缓存命中避免翻页重复 IPC，且随 toggle / remove / setBook / reset 同步与失效', async () => {
    let getCalls = 0;
    let items = [{ id: 'p:0:2', cfi: 'p:0:2', chapter: '第一章', progress: 10, timestamp: 1 }];
    const { Bookmarks, document } = createBookmarksHarness({
      EpubStorage: {
        async getBookmarks() { getCalls++; return items.slice(); },
        async putBookmark(_id, rec) {
          items = [...items.filter((x) => x.id !== rec.id), { ...rec }].sort((a, b) => a.progress - b.progress);
          return rec;
        },
        async deleteBookmark(_id, targetId) {
          items = items.filter((x) => x.id !== targetId);
          return true;
        },
        subscribeSync: () => () => {}
      }
    });

    Bookmarks.init();
    Bookmarks.mount({ bookId: 'b-cache-1', renderer: createMockRenderer(), navigate: () => {} });
    await flushAsync();
    assert.equal(getCalls, 1);

    assert.equal(await Bookmarks.isBookmarked('p:0:2', '第一章', 0.1), true);
    assert.equal(await Bookmarks.isBookmarked('p:1:4', '第二章', 0.5), false);
    assert.equal(getCalls, 1, '重复 isBookmarked 不得再触发 getBookmarks IPC');

    await Bookmarks.toggle('p:1:4', '第二章', 0.5);
    assert.equal(await Bookmarks.isBookmarked('p:1:4', '第二章', 0.5), true);
    assert.equal(getCalls, 1);

    const removeBtn = document.getElementById('bookmarks-list').querySelector('.bookmark-item-remove');
    removeBtn.dispatch('click', { stopPropagation() {} });
    await flushAsync();
    assert.equal(await Bookmarks.isBookmarked('p:0:2', '第一章', 0.1), false);
    assert.equal(getCalls, 1);

    Bookmarks.setBook('b-cache-2', createMockRenderer());
    await flushAsync();
    assert.equal(getCalls, 2);

    Bookmarks.reset();
    Bookmarks.bookId = 'b-cache-2';
    await Bookmarks.isBookmarked('p:0:2', '第一章', 0.1);
    assert.equal(getCalls, 3);
  });

  test.it('切书后忽略上一书延迟加载结果与旧 toggle 写入；加载失败安全兜底', async () => {
    let resolveOldLoad;
    let oldToggleCount = 0;
    let resolveOldToggle;
    const saveCalls = [];
    const warnings = [];

    const { Bookmarks, document } = createBookmarksHarness({
      EpubStorage: {
        async getBookmarks(bookId) {
          if (bookId === 'fail-book') throw new Error('storage down');
          if (bookId === 'old-book') {
            oldToggleCount++;
            if (oldToggleCount === 1) return new Promise((r) => { resolveOldLoad = r; });
            return new Promise((r) => { resolveOldToggle = r; });
          }
          return [{ id: 'new-bm', chapter: '新书章节', progress: 20, timestamp: 1 }];
        },
        async putBookmark(bookId, rec) {
          saveCalls.push({ bookId, rec });
          return rec;
        },
        async deleteBookmark(bookId, targetId) {
          saveCalls.push({ bookId, targetId });
          return true;
        },
        subscribeSync: () => () => {}
      }
    });

    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      Bookmarks.init();
      Bookmarks.setBook('old-book', createMockRenderer());
      Bookmarks.setBook('new-book', createMockRenderer());
      await flushAsync();
      resolveOldLoad([{ id: 'old-bm', chapter: '旧书章节', progress: 10, timestamp: 1 }]);
      await flushAsync();

      const chapters = document.getElementById('bookmarks-list')
        .querySelectorAll('.bookmark-item-chapter')
        .map((el) => el.textContent);
      assert.deepEqual(chapters, ['新书章节']);

      Bookmarks.setBook('old-book', createMockRenderer());
      resolveOldLoad([]);
      await flushAsync();
      const toggleP = Bookmarks.toggle('old-bm', '旧书章节', 0.5);
      await Promise.resolve();
      Bookmarks.setBook('new-book', createMockRenderer());
      resolveOldToggle([]);
      await toggleP;
      assert.deepEqual(saveCalls, []);

      Bookmarks.setBook('fail-book', createMockRenderer());
      await flushAsync();
      assert.ok(warnings.some((w) => /load bookmarks failed/.test(w)));
      Bookmarks.renderList(null);
      assert.equal(await Bookmarks.isBookmarked('x'), false);
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('subscribeSync 跨标签页同步重载书签列表并联动更新工具栏按钮，unmount 退订', async () => {
    const { Bookmarks, EpubStorage, panelController, emitSync, syncListenerCount } = createBookmarksHarness();
    const renderer = createMockRenderer({
      currentLocation: { anchor: 'p:0:99', href: 'ch1.xhtml', percentage: 10.2 }
    });

    Bookmarks.init();
    Bookmarks.mount({
      bookId: 'b-sync',
      book: { toc: [{ href: 'ch1.xhtml', label: '第一章' }] },
      renderer,
      panelController
    });
    await flushAsync();
    assert.equal(syncListenerCount(), 1);

    // 对端新增同章同进度书签后广播
    EpubStorage._items = [{ id: 'p:0:50', chapter: '第一章', progress: 10.1, timestamp: 1 }];
    emitSync({ type: 'bookmarks', bookId: 'other-book' });
    await flushAsync();
    assert.equal(panelController.bookmarkButtonStates.length, 0, '非当前书广播应忽略');

    emitSync({ type: 'bookmarks', bookId: 'b-sync' });
    await flushAsync();
    assert.equal(panelController.bookmarkButtonStates.at(-1), true, '跨标签页同步后应联动点亮工具栏书签按钮');

    Bookmarks.unmount();
    assert.equal(syncListenerCount(), 0, 'unmount 应退订 subscribeSync');
  });

  test.it('点击书签项通过 navigate 跳转并关闭面板，侧栏删书签同步按钮状态', async () => {
    const navigated = [];
    const { Bookmarks, document, EpubStorage, panelController } = createBookmarksHarness();
    EpubStorage._items = [
      { id: 'p:0:10', chapter: '第一章', progress: 10.0, timestamp: 1 },
      { id: 'p:0:20', chapter: '第一章', progress: 10.2, timestamp: 2 }
    ];
    const renderer = createMockRenderer({
      currentLocation: { anchor: 'p:0:50', href: 'ch1.xhtml', percentage: 10.1 }
    });

    Bookmarks.init();
    Bookmarks.mount({
      bookId: 'b1',
      book: { toc: [{ href: 'ch1.xhtml', label: '第一章' }] },
      renderer,
      navigate: (t) => navigated.push(t),
      panelController
    });
    await flushAsync();

    const removeBtns = document.getElementById('bookmarks-list').querySelectorAll('.bookmark-item-remove');
    removeBtns[0].dispatch('click', { stopPropagation() {} });
    await flushAsync();
    assert.equal(panelController.bookmarkButtonStates.at(-1), true, '同章 ±0.5% 内仍有书签时按钮保持点亮');

    document.getElementById('bookmarks-list').querySelector('.bookmark-item-info').click();
    assert.deepEqual(navigated, ['p:0:20']);

    document.getElementById('bookmarks-list').querySelector('.bookmark-item-remove').dispatch('click', { stopPropagation() {} });
    await flushAsync();
    assert.equal(panelController.bookmarkButtonStates.at(-1), false, '清空后按钮应灭灯');
  });

  test.it('mount 透传 initialBookmarks 零 IDB 读水合，setBookEpoch 同步最新代数', async () => {
    let getCalls = 0;
    const putEpochs = [];
    const { Bookmarks, EpubStorage, panelController } = createBookmarksHarness();
    EpubStorage.getBookmarks = async () => { getCalls++; return []; };
    EpubStorage.deleteBookmark = async () => true;
    EpubStorage.putBookmark = async (_bookId, item, epoch) => {
      putEpochs.push({ id: item.id, epoch });
      EpubStorage._items.push(item);
      return true;
    };
    const renderer = createMockRenderer();
    Bookmarks.init();
    Bookmarks.mount({
      bookId: 'b-hyd',
      book: { toc: [] },
      renderer,
      bookEpoch: 'ep-a',
      initialBookmarks: [{ id: 'p:0:5', chapter: '序', progress: 1.0, timestamp: 1 }],
      panelController
    });
    await flushAsync();
    assert.equal(getCalls, 0, '提供 initialBookmarks 时不应重复发 getBookmarks IDB 读事务');
    assert.equal(await Bookmarks.isBookmarked('p:0:5', '序', 0.01), true);

    Bookmarks.setBookEpoch('ep-b', 'b-hyd');
    await Bookmarks.toggle('p:1:20', '一', 0.25, 1, 20);
    assert.equal(putEpochs.at(-1).epoch, 'ep-b');
  });

  test.it('同章按 (spineIndex, offset) ±60 字符精确匹配，不再被大字号邻页误删，支持 visible pageRange', async () => {
    const { Bookmarks, EpubStorage } = createBookmarksHarness();
    EpubStorage._items = [
      { id: 'p:1:100', s: 1, o: 100, chapter: '第二章', progress: 50.0, timestamp: 1 }
    ];
    Bookmarks.init();
    Bookmarks.mount({ bookId: 'book-big', renderer: createMockRenderer(), navigate: () => {} });
    await flushAsync();

    // 大书里进度仅差 0.2%（<=0.5%），且偏移差 90 字（>60）→ 不得误判为同一书签
    assert.equal(await Bookmarks.isBookmarked('p:1:190', '第二章', 0.502), false);
    // 边界 60 字以内命中，61 字不命中
    assert.equal(await Bookmarks.isBookmarked('p:1:160', '第二章', 0.55), true);
    assert.equal(await Bookmarks.isBookmarked('p:1:161', '第二章', 0.55), false);
    // 传入精确 pageRange 时按可见页起止范围匹配
    assert.equal(Bookmarks._findBookmarkIndex(EpubStorage._items, 'p:1:190', '第二章', 50, 1, { start: 80, end: 220 }), 0);
  });

  test.it('惰性 pageRange 匹配：无同章书签时零 DOM 查询，有同章书签时按 renderer.getCurrentPageRange 精确命中与切换', async () => {
    let rangeCalls = 0;
    const renderer = createMockRenderer();
    renderer.getCurrentPageRange = () => {
      rangeCalls++;
      return { spineIndex: 2, start: 100, end: 450 };
    };
    const { Bookmarks, EpubStorage } = createBookmarksHarness();
    EpubStorage._items = [
      { id: 'p:2:320', s: 2, o: 320, chapter: '第三章', progress: 42.0, timestamp: 1 }
    ];
    Bookmarks.init();
    Bookmarks.mount({ bookId: 'book-lazy', renderer, navigate: () => {} });
    await flushAsync();

    // 第 1 章无书签 -> O(1) 短路，绝不调用 renderer.getCurrentPageRange
    assert.equal(await Bookmarks.isBookmarked('p:1:50', '第二章', 0.2, 1), false);
    assert.equal(rangeCalls, 0, '当前章无书签时不得调用 getCurrentPageRange');

    // 第 2 章页首偏移 100，书签在页中 320（差 220 > 60 字）-> 惰性读取 pageRange [100, 450] 精确命中
    assert.equal(await Bookmarks.isBookmarked('p:2:100', '第三章', 0.41, 2), true);
    assert.equal(rangeCalls, 1);

    // toggle 同页应精准移除位于 320 的同页书签而不是重复新增
    await Bookmarks.toggle('p:2:100', '第三章', 0.41, 2);
    assert.equal(EpubStorage._items.length, 0, '同页 toggle 应命中并移除页内已有书签');
  });

  test.it('未直连目录的拆分 spine 子章节同步刷新时按 spine 回退父级章名点亮书签按钮', async () => {
    const { Bookmarks, EpubStorage, panelController, emitSync } = createBookmarksHarness();
    const book = {
      toc: [{ href: 'text/part01.xhtml', label: '第一部' }],
      spine: [
        { index: 0, zipPath: 'text/part01.xhtml', href: 'text/part01.xhtml' },
        { index: 1, zipPath: 'text/part01_split_001.xhtml', href: 'text/part01_split_001.xhtml' }
      ]
    };
    const renderer = createMockRenderer({
      currentLocation: { anchor: 'p:1:50', spineIndex: 1, href: 'text/part01_split_001.xhtml', percentage: 18.0 }
    });
    Bookmarks.init();
    Bookmarks.mount({ bookId: 'b-split', book, renderer, panelController });
    await flushAsync();

    // 遗留无坐标旧书签仅靠 chapterName + ±0.5% 进度匹配，验证 spine 补传后可命中父章名“第一部”
    EpubStorage._items = [{ id: 'legacy-bm', chapter: '第一部', progress: 18.1, timestamp: 1 }];
    emitSync({ type: 'bookmarks', bookId: 'b-split' });
    await flushAsync();
    assert.equal(panelController.bookmarkButtonStates.at(-1), true, '拆分章节应经 spine 匹配父级章名并点亮书签按钮');
    Bookmarks.unmount();
  });

  test.it('T11: getBookEpoch() 动态变更时实时优先于初始静态 bookEpoch，增删书签均携带最新 epoch', async () => {
    let liveEpoch = 'ep-1';
    const putEpochs = [];
    const delEpochs = [];
    const { Bookmarks, EpubStorage, document } = createBookmarksHarness();
    EpubStorage.putBookmark = async (_bookId, rec, epoch) => {
      putEpochs.push({ id: rec.id, epoch });
      EpubStorage._items.push(rec);
      return rec;
    };
    EpubStorage.deleteBookmark = async (_bookId, id, epoch) => {
      delEpochs.push({ id, epoch });
      EpubStorage._items = EpubStorage._items.filter((b) => b.id !== id);
      return true;
    };

    const renderer = createMockRenderer();
    Bookmarks.init();
    Bookmarks.mount({
      bookId: 'bm-live-ep',
      book: { toc: [] },
      renderer,
      bookEpoch: 'ep-1',
      getBookEpoch: () => liveEpoch,
      initialBookmarks: [{ id: 'p:0:10', s: 0, o: 10, chapter: '序', progress: 1, timestamp: 1 }]
    });

    // 模拟 replace 备份恢复刷新 state.bookEpoch，不调 setBookEpoch
    liveEpoch = 'ep-2';

    await Bookmarks.toggle('p:1:50', '第一章', 0.2, 1);
    assert.equal(putEpochs.at(-1)?.epoch, 'ep-2', 'toggle 新增书签必须实时读取最新 getBookEpoch()');

    const removeBtn = document.getElementById('bookmarks-list').querySelector('.bookmark-item-remove');
    removeBtn.dispatch('click');
    await flushAsync();
    assert.equal(delEpochs.at(-1)?.epoch, 'ep-2', '列表删除书签必须实时读取最新 getBookEpoch()');
    Bookmarks.unmount();
  });

  test.it('T17: 精确 pageRange 免 chapterName 否决、无 pageRange 保留 chapterName 并阻断有坐标穿透，列表支持 Enter/Space 键盘操作', async () => {
    const navigated = [];
    const { Bookmarks, document, EpubStorage, panelController } = createBookmarksHarness();
    const renderer = createMockRenderer();
    renderer.getCurrentPageRange = () => ({ spineIndex: 1, start: 80, end: 260 });
    EpubStorage._items = [
      { id: 'p:1:120', s: 1, o: 120, chapter: '第一节', progress: 30.0, timestamp: 1 }
    ];
    Bookmarks.init();
    Bookmarks.mount({
      bookId: 'bm-t17',
      book: { toc: [] },
      renderer,
      navigate: (t) => navigated.push(t),
      panelController
    });
    await flushAsync();

    // 1. hasPageRange=true：书签在当前可见页 [80, 260] 内，即便 chapterName 变化也不得被否决
    assert.equal(
      Bookmarks._findBookmarkIndex(EpubStorage._items, 'p:1:200', '第二节', 30.0, 1, { start: 80, end: 260 }),
      0,
      '精确可见页内书签不应被 chapterName 否决'
    );
    assert.equal(await Bookmarks.isBookmarked('p:1:200', '第二节', 0.3, 1), true);

    // 2. 无 pageRange：保留 chapterName 拦截，且有坐标超容差不得穿透到 ±0.5%
    assert.equal(
      Bookmarks._findBookmarkIndex(EpubStorage._items, 'p:1:140', '第二节', 30.0, 1, null),
      -1,
      '无 pageRange 时不同小节名应继续被 chapterName 拦截'
    );
    assert.equal(
      Bookmarks._findBookmarkIndex(EpubStorage._items, 'p:1:250', '第一节', 30.0, 1, null),
      -1,
      '有坐标偏移超 ±60 字时不得穿透至 ±0.5% 误命中'
    );

    // 3. 列表项支持 role="button" / tabindex="0" 及 Enter / Space 键盘跳转并关闭面板
    Bookmarks.togglePanel();
    const infoEl = document.getElementById('bookmarks-list').querySelector('.bookmark-item-info');
    assert.equal(infoEl.getAttribute('role'), 'button');
    assert.equal(infoEl.getAttribute('tabindex'), '0');

    let prevented = 0;
    infoEl.dispatch('keydown', { key: 'Enter', preventDefault() { prevented++; } });
    assert.equal(prevented, 1);
    assert.deepEqual(navigated, ['p:1:120']);
    assert.equal(panelController.isOpen(document.getElementById('bookmarks-panel')), false);

    Bookmarks.togglePanel();
    const infoEl2 = document.getElementById('bookmarks-list').querySelector('.bookmark-item-info');
    infoEl2.dispatch('keydown', { key: ' ', preventDefault() { prevented++; } });
    assert.equal(prevented, 2);
    assert.deepEqual(navigated, ['p:1:120', 'p:1:120']);
    Bookmarks.unmount();
  });
});
