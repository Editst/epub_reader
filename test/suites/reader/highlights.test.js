'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');

const { flushAsync } = require('../../helpers/browser_env');
const { createHighlightsHarness, createMockRenderer } = require('../../helpers/reader_mocks');

test.describe('Highlights 高亮与笔记模块', () => {
  test.it('init 重复调用不叠加顶层监听，mount/unmount 正确绑定与清理 sync 订阅及 renderer 监听', async () => {
    const { Highlights, document, window, syncListenerCount, emitSync, EpubStorage } = createHighlightsHarness();
    Highlights.init();
    Highlights.init();
    assert.equal((window.listeners.get('mousedown') || []).length, 1);
    assert.equal((document.getElementById('btn-show-toolbar').listeners.get('click') || []).length, 1);

    const r1 = createMockRenderer();
    const r2 = createMockRenderer();
    EpubStorage._items = [{ id: 'r:0:1:4', cfi: 'r:0:1:4', s: 0, o: 1, e: 4, color: '#ffeb3b', text: 'a' }];
    Highlights.mount({ bookId: 'b-sync', renderer: r1, bookEpoch: 'ep1' });
    await flushAsync();
    assert.equal(syncListenerCount(), 1);
    assert.equal(r1.listenerCount('selected'), 1);
    assert.deepEqual(r1.highlights.map((h) => h.id), ['r:0:1:4']);

    // 跨标签页同步重载（忽略非当前书广播，响应当前书广播）
    EpubStorage._items = [{ id: 'r:0:5:9', cfi: 'r:0:5:9', s: 0, o: 5, e: 9, color: '#a5d6a7', text: 'b' }];
    emitSync({ type: 'highlights', bookId: 'other-book' });
    await flushAsync();
    assert.deepEqual(r1.highlights.map((h) => h.id), ['r:0:1:4']);

    emitSync({ type: 'highlights', bookId: 'b-sync' });
    await flushAsync();
    assert.deepEqual(r1.highlights.map((h) => h.id), ['r:0:5:9']);

    // 切换 mount 清理旧 renderer 监听
    Highlights.mount({ bookId: 'b-sync-2', renderer: r2, bookEpoch: 'ep2' });
    await flushAsync();
    assert.equal(r1.listenerCount('selected'), 0);
    assert.equal(r2.listenerCount('selected'), 1);

    Highlights.unmount();
    assert.equal(syncListenerCount(), 0);
    assert.equal(r2.listenerCount('selected'), 0);
  });

  test.it('切书后忽略上一书延迟返回的高亮列表；加载失败记录告警并按空列表绑定', async () => {
    let resolveFirst;
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      const { Highlights } = createHighlightsHarness({
        EpubStorage: {
          getHighlights(bookId) {
            if (bookId === 'book-1') return new Promise((r) => { resolveFirst = r; });
            if (bookId === 'book-fail') return Promise.reject(new Error('storage down'));
            return Promise.resolve([{ id: 'r:0:10:20', s: 0, o: 10, e: 20, color: '#ffeb3b' }]);
          },
          subscribeSync: () => () => {}
        }
      });
      Highlights.init();
      const r1 = createMockRenderer();
      const r2 = createMockRenderer();
      const first = Highlights.setBookDetails('book-1', r1, 'e1');
      await Highlights.setBookDetails('book-2', r2, 'e2');
      resolveFirst([{ id: 'r:0:0:5', s: 0, o: 0, e: 5, color: '#a5d6a7' }]);
      await first;
      assert.equal(r1.highlights.length, 0);
      assert.deepEqual(r2.highlights.map((h) => h.id), ['r:0:10:20']);

      const rFail = createMockRenderer();
      await Highlights.setBookDetails('book-fail', rFail, 'ef');
      assert.ok(warnings.some((w) => /load highlights failed/i.test(w)));
      assert.equal(rFail.highlights.length, 0);
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('缺失或损坏颜色回退默认可见色，显式 transparent 保留为纯笔记', async () => {
    const { Highlights, EpubStorage } = createHighlightsHarness();
    EpubStorage._items = [
      { id: 'r:0:1:2', s: 0, o: 1, e: 2, color: '' },
      { id: 'r:0:3:4', s: 0, o: 3, e: 4, color: 'javascript:alert(1)' },
      { id: 'r:0:5:6', s: 0, o: 5, e: 6, color: 'transparent', note: 'note' }
    ];
    const renderer = createMockRenderer();
    Highlights.init();
    await Highlights.setBookDetails('book-1', renderer);
    assert.equal(renderer.highlights[0].color, '#ffeb3b');
    assert.equal(renderer.highlights[1].color, '#ffeb3b');
    assert.equal(renderer.highlights[2].color, 'transparent');
  });

  test.it('创建高亮保留 s/o/e/prefix/suffix，支持改色与切书后忽略旧保存；保存失败告警不抛错', async () => {
    let releaseFirstSave;
    const savedByBook = new Map();
    const { Highlights, colorButtons } = createHighlightsHarness({
      EpubStorage: {
        async getHighlights(bookId) { return savedByBook.get(bookId) || []; },
        async putHighlight(bookId, item) {
          if (bookId === 'book-1') await new Promise((r) => { releaseFirstSave = r; });
          const cur = (savedByBook.get(bookId) || []).slice();
          const idx = cur.findIndex((h) => h.id === item.id);
          if (idx >= 0) cur[idx] = { ...item };
          else cur.push({ ...item });
          savedByBook.set(bookId, cur);
          return item;
        },
        async deleteHighlight(bookId, id) {
          savedByBook.set(bookId, (savedByBook.get(bookId) || []).filter((h) => h.id !== id));
          return true;
        },
        subscribeSync: () => () => {}
      }
    });
    Highlights.init();
    const r1 = createMockRenderer();
    const r2 = createMockRenderer();
    await Highlights.setBookDetails('book-1', r1, 'ep-1');
    r1.emit('selected', {
      anchor: 'r:1:10:25',
      s: 1,
      o: 10,
      e: 25,
      text: 'selected phrase',
      prefix: 'before ',
      suffix: ' after',
      rect: { top: 100, bottom: 120, left: 50, width: 80 }
    });
    const savePromise = colorButtons[0].dispatch('click');
    await Promise.resolve();
    await Highlights.setBookDetails('book-2', r2, 'ep-2');
    releaseFirstSave();
    await savePromise;
    assert.equal(savedByBook.has('book-2'), false);
    assert.equal(r1.clearSelectionCalls, 0);

    // 正常新建 -> 改色 -> 清除高亮
    await Highlights.setBookDetails('book-3', r2, 'ep-3');
    r2.emit('selected', {
      anchor: 'r:0:1:6',
      s: 0,
      o: 1,
      e: 6,
      text: 'hello',
      rect: { top: 100, bottom: 120, left: 50, width: 30 }
    });
    await colorButtons[0].dispatch('click');
    await flushAsync();
    assert.equal(savedByBook.get('book-3')[0].color, '#ffeb3b');

    // 点击已有高亮改色
    r2.emit('highlight-click', {
      highlight: savedByBook.get('book-3')[0],
      rect: { top: 120, bottom: 140, left: 60, width: 40 }
    });
    await colorButtons[1].dispatch('click');
    await flushAsync();
    assert.equal(savedByBook.get('book-3')[0].color, '#a5d6a7');
  });

  test.it('高亮写入 reject 或 epoch 失配返回 undefined 时回滚内存与渲染器', async () => {
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      const { Highlights, document, colorButtons, EpubStorage } = createHighlightsHarness();
      EpubStorage._items = [{ id: 'r:0:1:5', cfi: 'r:0:1:5', s: 0, o: 1, e: 5, color: '#ffeb3b', text: 'test' }];
      const renderer = createMockRenderer();
      Highlights.init();
      await Highlights.setBookDetails('book-1', renderer, 'epoch-1');
      assert.equal(renderer.highlights.length, 1);

      // epoch 失配：storage 返回 false/undefined，删除操作必须回滚
      EpubStorage.deleteHighlight = async () => false;
      renderer.emit('highlight-click', {
        highlight: EpubStorage._items[0],
        rect: { top: 100, bottom: 120, left: 50, width: 30 }
      });
      document.getElementById('btn-clear-hl').dispatch('click');
      await flushAsync();
      assert.equal(renderer.highlights.length, 1, '删除失败后应回滚为变更前列表');
      assert.equal(renderer.highlights[0].id, 'r:0:1:5');

      // 写入异常：新建高亮必须回滚
      EpubStorage.putHighlight = async () => { throw new Error('epoch conflict'); };
      renderer.emit('selected', {
        anchor: 'r:0:5:10',
        s: 0,
        o: 5,
        e: 10,
        text: 'hello',
        rect: { top: 80, bottom: 100, left: 40, width: 30 }
      });
      await colorButtons[0].dispatch('click');
      await flushAsync();
      assert.equal(renderer.highlights.length, 1, '写入异常后不得留下幽灵高亮');
      assert.equal(renderer.highlights[0].id, 'r:0:1:5');
      assert.ok(warnings.some((w) => /save highlights failed/i.test(w)));
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('getHighlights 延迟返回期间 selected 事件仍即时弹出划词工具条', async () => {
    let resolveLoad;
    const { Highlights, document } = createHighlightsHarness({
      EpubStorage: {
        getHighlights() {
          return new Promise((resolve) => { resolveLoad = resolve; });
        },
        async updateHighlights() { return []; },
        subscribeSync: () => () => {}
      }
    });
    Highlights.init();
    const renderer = createMockRenderer();
    const loading = Highlights.setBookDetails('book-1', renderer, 'epoch-1');
    assert.equal(renderer.listenerCount('selected'), 1, '加载前必须先绑定订阅');

    renderer.emit('selected', {
      anchor: 'r:0:1:5',
      s: 0,
      o: 1,
      e: 5,
      text: 'early select',
      rect: { top: 200, bottom: 220, left: 60, width: 80 }
    });
    assert.equal(document.getElementById('selection-toolbar').classList.contains('show'), true);

    resolveLoad([]);
    await loading;
  });

  test.it('高亮自愈事件更新内存主键并批量回写存储，保留笔记与颜色', async () => {
    const saved = [
      { id: 'r:0:1:5', cfi: 'r:0:1:5', s: 0, o: 1, e: 5, color: '#ffeb3b', text: 'hello', note: '我的笔记', timestamp: 10 },
      { id: 'r:0:10:15', cfi: 'r:0:10:15', s: 0, o: 10, e: 15, color: '#a5d6a7', text: 'world', note: '', timestamp: 11 }
    ];
    const { Highlights } = createHighlightsHarness({
      EpubStorage: {
        async getHighlights() { return saved.map((x) => ({ ...x })); },
        async updateHighlights(_bookId, mutator) {
          const next = mutator(saved.map((x) => ({ ...x })));
          if (next === false) return saved;
          saved.splice(0, saved.length, ...next);
          return saved;
        },
        subscribeSync: () => () => {}
      }
    });
    Highlights.init();
    const renderer = createMockRenderer();
    await Highlights.setBookDetails('book-1', renderer, 'epoch-1');

    renderer.emit('highlights-repaired', [
      { oldId: 'r:0:1:5', newId: 'r:0:2:6', s: 0, o: 2, e: 6 },
      { oldId: 'r:0:10:15', newId: 'r:0:11:16', s: 0, o: 11, e: 16 }
    ]);
    await flushAsync();

    assert.equal(saved[0].id, 'r:0:2:6');
    assert.equal(saved[0].o, 2);
    assert.equal(saved[0].e, 6);
    assert.equal(saved[0].note, '我的笔记');
    assert.equal(saved[0].color, '#ffeb3b');
    assert.equal(saved[1].id, 'r:0:11:16');
    assert.equal(renderer.highlights[0].id, 'r:0:2:6');
  });

  test.it('高亮自愈 newId 与现有记录冲突时去重且保留非空笔记', async () => {
    const saved = [
      { id: 'r:0:1:5', cfi: 'r:0:1:5', s: 0, o: 1, e: 5, color: '#ffeb3b', text: 'hello', note: '旧位置笔记', timestamp: 10 },
      { id: 'r:0:2:6', cfi: 'r:0:2:6', s: 0, o: 2, e: 6, color: '#a5d6a7', text: 'hello', note: '', timestamp: 20 }
    ];
    const { Highlights } = createHighlightsHarness({
      EpubStorage: {
        async getHighlights() { return saved.map((x) => ({ ...x })); },
        async updateHighlights(_bookId, mutator) {
          const next = mutator(saved.map((x) => ({ ...x })));
          if (next === false) return saved;
          saved.splice(0, saved.length, ...next);
          return saved;
        },
        subscribeSync: () => () => {}
      }
    });
    Highlights.init();
    const renderer = createMockRenderer();
    await Highlights.setBookDetails('book-1', renderer, 'epoch-1');

    renderer.emit('highlights-repaired', [
      { oldId: 'r:0:1:5', newId: 'r:0:2:6', s: 0, o: 2, e: 6 }
    ]);
    await flushAsync();

    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, 'r:0:2:6');
    assert.equal(saved[0].note, '旧位置笔记');
    assert.equal(Highlights.getHighlights().length, 1);
  });

  test.it('连续快速改色时旧写失败不覆盖后一次新颜色乐观更新', async () => {
    const origWarn = console.warn;
    console.warn = () => {};
    const pendingWrites = [];
    const initial = [{ id: 'r:0:1:5', cfi: 'r:0:1:5', s: 0, o: 1, e: 5, color: '#ffeb3b', text: 'hello', note: '', timestamp: 10 }];
    try {
      const { Highlights, colorButtons } = createHighlightsHarness({
        EpubStorage: {
          async getHighlights() { return initial.map((x) => ({ ...x })); },
          putHighlight(_bookId, item) {
            return new Promise((resolve, reject) => {
              pendingWrites.push({ item, resolve, reject });
            });
          },
          subscribeSync: () => () => {}
        }
      });
      Highlights.init();
      const renderer = createMockRenderer();
      await Highlights.setBookDetails('book-1', renderer, 'epoch-1');

      // 选中已有高亮，第一次改绿色（写盘挂起），紧接着改蓝色（第二次写盘）
      renderer.emit('highlight-click', {
        highlight: initial[0],
        rect: { top: 200, bottom: 220, left: 60, width: 80 }
      });
      colorButtons[1].click(); // #a5d6a7
      colorButtons[2].click(); // #90caf9
      await flushAsync();
      assert.equal(pendingWrites.length, 1, '串行写队列应等待首条落盘后再发第二条写入');
      assert.equal(Highlights.getHighlights()[0].color, '#90caf9');

      // 第一次写盘失败，不得把当前已更新的蓝色回滚成初始黄色，且队列继续执行第二条写入
      pendingWrites[0].reject(new Error('first write failed'));
      await flushAsync();
      assert.equal(pendingWrites.length, 2, '首条写入结束后串行队列应启动第二条写入');
      assert.equal(Highlights.getHighlights()[0].color, '#90caf9');
      assert.equal(renderer.highlights[0].color, '#90caf9');

      // 第二次写盘成功提交
      pendingWrites[1].resolve(pendingWrites[1].item);
      await flushAsync();
      assert.equal(Highlights.getHighlights()[0].color, '#90caf9');
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('删除高亮触发重绘；保存失败仅告警不抛未捕获异常', async () => {
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      const { Highlights, document, colorButtons, EpubStorage } = createHighlightsHarness();
      EpubStorage._items = [{ id: 'r:0:1:5', s: 0, o: 1, e: 5, color: '#ffeb3b', text: 'test' }];
      const renderer = createMockRenderer();
      Highlights.init();
      await Highlights.setBookDetails('book-1', renderer);

      renderer.emit('highlight-click', {
        highlight: EpubStorage._items[0],
        rect: { top: 100, bottom: 120, left: 50, width: 30 }
      });
      document.getElementById('btn-clear-hl').dispatch('click');
      await flushAsync();
      assert.equal(EpubStorage._items.length, 0);
      assert.equal(renderer.highlights.length, 0);

      EpubStorage.putHighlight = async () => { throw new Error('disk full'); };
      renderer.emit('selected', {
        anchor: 'r:0:5:10',
        s: 0,
        o: 5,
        e: 10,
        text: 'hello',
        rect: { top: 80, bottom: 100, left: 40, width: 30 }
      });
      colorButtons[0].dispatch('click');
      await flushAsync();
      assert.ok(warnings.some((w) => /save highlights? failed/i.test(w)));
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('blank-click / relocated / scroll-activity 与 mousedown 外部点击关闭浮层；切书旧回调不干扰', async () => {
    const { Highlights, document, window } = createHighlightsHarness();
    const r1 = createMockRenderer();
    const r2 = createMockRenderer();
    Highlights.init();
    await Highlights.setBookDetails('book-1', r1);
    await Highlights.setBookDetails('book-2', r2);

    r2.emit('selected', { anchor: 'r:0:2:8', s: 0, o: 2, e: 8, text: 'b2', rect: { top: 100, bottom: 120, left: 50, width: 30 } });
    const toolbar = document.getElementById('selection-toolbar');
    const notePopup = document.getElementById('note-popup');
    assert.equal(toolbar.classList.contains('show'), true);

    r1.emit('blank-click');
    r1.emit('highlight-click', { highlight: { id: 'r:0:0:1', color: '#a5d6a7' }, rect: { top: 50, bottom: 70, left: 10, width: 20 } });
    assert.equal(toolbar.classList.contains('show'), true);

    // 点击 #toolbar / #note-popup 内部不误关
    window.dispatchEvent('mousedown', { target: { closest: (sel) => (String(sel).includes('#toolbar') ? document.getElementById('toolbar') : null) } });
    assert.equal(toolbar.classList.contains('show'), true);

    document.getElementById('btn-add-note').dispatch('click');
    assert.equal(notePopup.classList.contains('show'), true);
    window.dispatchEvent('mousedown', { target: document.getElementById('note-textarea') });
    assert.equal(notePopup.classList.contains('show'), true);

    window.dispatchEvent('mousedown', { target: { closest: () => null } });
    assert.equal(notePopup.classList.contains('show'), false);

    r2.emit('selected', { anchor: 'r:0:2:8', s: 0, o: 2, e: 8, text: 'b2', rect: { top: 100, bottom: 120, left: 50, width: 30 } });
    r2.emit('scroll-activity', {});
    assert.equal(toolbar.classList.contains('show'), false);

    r2.emit('selected', { anchor: 'r:0:5:9', s: 0, o: 5, e: 9, text: 'def', rect: { top: 200, bottom: 220, left: 100, width: 30 } });
    document.getElementById('btn-add-note').dispatch('click');
    r2.emit('selected', { anchor: 'r:0:10:15', s: 0, o: 10, e: 15, text: 'new', rect: { top: 240, bottom: 260, left: 100, width: 30 } });
    assert.equal(notePopup.classList.contains('show'), false);
    assert.equal(toolbar.classList.contains('show'), true);

    r2.emit('relocated', { spineIndex: 1, offset: 0 });
    assert.equal(toolbar.classList.contains('show'), false);
  });

  test.it('清空纯笔记删除记录，新建空白纯笔记不产生幽灵记录；缺失 activeHighlightId 回退新建', async () => {
    const { Highlights, document, colorButtons, EpubStorage } = createHighlightsHarness();
    EpubStorage._items = [{ id: 'r:0:10:20', s: 0, o: 10, e: 20, color: 'transparent', note: 'initial', text: 'txt' }];
    const renderer = createMockRenderer();
    Highlights.init();
    await Highlights.setBookDetails('book-1', renderer);

    renderer.emit('highlight-click', { highlight: EpubStorage._items[0], rect: { top: 100, bottom: 120, left: 50, width: 20 } });
    document.getElementById('btn-add-note').dispatch('click');
    document.getElementById('note-textarea').value = '   ';
    document.getElementById('btn-save-note').dispatch('click');
    await flushAsync();
    assert.equal(EpubStorage._items.length, 0);

    renderer.emit('selected', { anchor: 'r:0:30:40', s: 0, o: 30, e: 40, text: 'ghost', rect: { top: 140, bottom: 160, left: 50, width: 20 } });
    document.getElementById('btn-add-note').dispatch('click');
    document.getElementById('note-textarea').value = '   ';
    document.getElementById('btn-save-note').dispatch('click');
    await flushAsync();
    assert.equal(EpubStorage._items.length, 0);

    renderer.emit('highlight-click', { highlight: { id: 'missing-id', color: '#ffeb3b' }, rect: { top: 100, bottom: 120, left: 50, width: 20 } });
    renderer.emit('selected', { anchor: 'r:0:40:55', s: 0, o: 40, e: 55, text: 'new hl', rect: { top: 100, bottom: 120, left: 50, width: 30 } });
    colorButtons[1].dispatch('click');
    await flushAsync();
    assert.equal(EpubStorage._items.length, 1);
    assert.equal(EpubStorage._items[0].id, 'r:0:40:55');
    assert.equal(EpubStorage._items[0].color, '#a5d6a7');
  });

  test.it('浮层边缘夹紧 (300px 笔记弹窗) 与 flip 类防顶栏重叠', async () => {
    const { Highlights, document, EpubStorage } = createHighlightsHarness({ innerWidth: 800, innerHeight: 600 });
    EpubStorage._items = [
      { id: 'r:0:0:5', s: 0, o: 0, e: 5, text: 'edge', color: '#ffeb3b', note: 'existing note' },
      { id: 'r:0:10:20', s: 0, o: 10, e: 20, text: 'plain', color: '#ffeb3b', note: '' }
    ];
    const renderer = createMockRenderer();
    Highlights.init();
    await Highlights.setBookDetails('book-1', renderer);

    const toolbar = document.getElementById('selection-toolbar');
    const notePopup = document.getElementById('note-popup');

    renderer.emit('selected', { anchor: 'r:0:0:5', s: 0, o: 0, e: 5, text: 'edge', rect: { top: 40, bottom: 60, left: 10, width: 20 } });
    assert.equal(toolbar.classList.contains('flip'), true);
    assert.ok(parseFloat(toolbar.style.left) >= 122);

    toolbar.getBoundingClientRect = () => ({ top: 60, bottom: 110, left: 10, width: 220 });
    document.getElementById('btn-add-note').dispatch('click');
    assert.ok(parseFloat(notePopup.style.left) >= 162);
    assert.equal(notePopup.classList.contains('flip'), true);

    // 含笔记高亮点击直接打开 note-popup，跳过冗余 toolbar 定位
    toolbar.style.top = '';
    toolbar.classList.remove('flip');
    renderer.emit('highlight-click', { highlight: { id: 'r:0:0:5', color: '#ffeb3b', note: 'existing note' }, rect: { top: 260, bottom: 286, left: 300, width: 80 } });
    assert.equal(notePopup.classList.contains('show'), true);
    assert.equal(toolbar.style.top, '', '含笔记高亮点击不得触发冗余 toolbar 排版');

    // 无笔记高亮点击正常展开 toolbar 并按 preferBelow=true 设 flip 与 top=286
    renderer.emit('highlight-click', { highlight: { id: 'r:0:10:20', color: '#ffeb3b', note: '' }, rect: { top: 260, bottom: 286, left: 300, width: 80 } });
    assert.equal(toolbar.classList.contains('flip'), true);
    assert.equal(parseFloat(toolbar.style.top), 286);
  });

  test.it('mount 透传 initialHighlights 零 IDB 读水合、setBookEpoch 更新代数且单条自愈走 O(1) replaceHighlightId', async () => {
    let getCalls = 0;
    const replaced = [];
    const { Highlights, EpubStorage } = createHighlightsHarness();
    EpubStorage.getHighlights = async () => { getCalls++; return []; };
    EpubStorage.replaceHighlightId = async (bookId, oldId, item, epoch) => {
      replaced.push({ bookId, oldId, newId: item.id, epoch });
      return true;
    };
    const renderer = createMockRenderer();
    Highlights.init();
    await Highlights.mount({
      bookId: 'book-hyd',
      renderer,
      bookEpoch: 'ep-1',
      initialHighlights: [
        { id: 'r:0:10:20', s: 0, o: 10, e: 20, text: 'hello', color: '#ffeb3b', note: 'n1', timestamp: 1 }
      ]
    });
    assert.equal(getCalls, 0, '提供 initialHighlights 时不应重复发 getHighlights IDB 读事务');

    Highlights.setBookEpoch('ep-2', 'book-hyd');
    renderer.emit('highlights-repaired', [
      { oldId: 'r:0:10:20', newId: 'r:0:12:22', s: 0, o: 12, e: 22 }
    ]);
    await flushAsync();
    assert.equal(replaced.length, 1, '单条无冲突自愈应走 O(1) replaceHighlightId');
    assert.deepEqual(replaced[0], { bookId: 'book-hyd', oldId: 'r:0:10:20', newId: 'r:0:12:22', epoch: 'ep-2' });
  });

  test.it('Cycle 3 回归：删除含笔记高亮弹出确认拦截误删，底部定位扣除 40px 底栏高度', async () => {
    const origConfirm = global.confirm;
    let confirmChoice = false;
    let deleteCalls = 0;
    const { Highlights, EpubStorage, document } = createHighlightsHarness({ innerHeight: 900 });
    EpubStorage.deleteHighlight = async () => { deleteCalls++; return true; };
    Highlights.init();
    const renderer = createMockRenderer();
    await Highlights.mount({
      bookId: 'book-del-guard',
      renderer,
      bookEpoch: 'ep-1',
      initialHighlights: [
        { id: 'r:0:1:5', s: 0, o: 1, e: 5, text: '重点句子', color: '#ffeb3b', note: '重要心得', timestamp: 1 }
      ]
    });

    const toolbar = document.getElementById('selection-toolbar');
    const notePopup = document.getElementById('note-popup');

    global.confirm = () => confirmChoice;
    try {
      renderer.emit('highlight-click', {
        highlight: { id: 'r:0:1:5', color: '#ffeb3b', note: '重要心得' },
        rect: { top: 820, bottom: 850, left: 400, width: 80, height: 24 }
      });
      assert.equal(notePopup.classList.contains('show'), true);
      assert.ok(parseFloat(notePopup.style.top) <= 848, 'note-popup 底部定位应扣除 40px 底栏高度');
      assert.equal(toolbar.style.top || '', '', '含笔记高亮点击应跳过冗余 toolbar 排版');

      // 点击 #btn-show-toolbar 切回工具栏，复用 _positionToolbarForRect 避 40px 底栏
      notePopup.getBoundingClientRect = () => ({ top: 875, bottom: 900, left: 400, width: 300 });
      document.getElementById('btn-show-toolbar').dispatch('click');
      assert.equal(toolbar.classList.contains('show'), true);
      assert.ok(parseFloat(toolbar.style.top) <= 855, '_onShowToolbarClick 应复用 _positionToolbarForRect 扣除 40px 底栏');

      // notePopup.getBoundingClientRect 返 null 且无 rect 时不抛错
      notePopup.getBoundingClientRect = () => null;
      assert.doesNotThrow(() => document.getElementById('btn-show-toolbar').dispatch('click'));

      await document.getElementById('btn-clear-hl').dispatch('click');
      await flushAsync();
      assert.equal(deleteCalls, 0, '取消确认后不得删除带笔记高亮');

      confirmChoice = true;
      await document.getElementById('btn-clear-hl').dispatch('click');
      await flushAsync();
      assert.equal(deleteCalls, 1, '确认后执行删除');
    } finally {
      global.confirm = origConfirm;
    }
  });

  test.it('T10: 历史色 (#4caf50/#3b82f6/#e94560) 点击编辑弹窗点亮规范色按钮且不静默覆写 IDB', async () => {
    let writeCalls = 0;
    const { Highlights, EpubStorage, document } = createHighlightsHarness();
    EpubStorage.putHighlight = async () => { writeCalls++; return true; };
    EpubStorage.updateHighlights = async () => { writeCalls++; return []; };
    const renderer = createMockRenderer();
    Highlights.init();
    await Highlights.mount({
      bookId: 'book-legacy-color',
      renderer,
      bookEpoch: 'ep-1',
      initialHighlights: [
        { id: 'r:0:1:5', s: 0, o: 1, e: 5, text: '历史绿', color: '#4CAF50', note: '带笔记', timestamp: 1 },
        { id: 'r:0:6:10', s: 0, o: 6, e: 10, text: '历史蓝', color: '#3b82f6', note: '', timestamp: 2 }
      ]
    });

    const toolbar = document.getElementById('selection-toolbar');
    const colorBtns = toolbar.querySelectorAll('.color-btn');
    const getActiveColors = () => colorBtns.filter((b) => b.classList.contains('active')).map((b) => b.dataset.color);

    // 1. 直接点击无笔记历史蓝高亮：#90caf9 按钮应点亮 active
    renderer.emit('highlight-click', {
      highlight: { id: 'r:0:6:10', color: '#3b82f6' },
      rect: { top: 200, bottom: 224, left: 300, width: 60, height: 24 }
    });
    assert.deepEqual(getActiveColors(), ['#90caf9'], '历史蓝 #3b82f6 应点亮规范蓝 #90caf9 按钮');

    // 2. 点击有笔记历史绿高亮，再点 #btn-show-toolbar：#a5d6a7 按钮应点亮 active
    renderer.emit('highlight-click', {
      highlight: { id: 'r:0:1:5', color: '#4CAF50', note: '带笔记' },
      rect: { top: 260, bottom: 284, left: 300, width: 60, height: 24 }
    });
    assert.deepEqual(getActiveColors(), ['#a5d6a7'], '历史绿 #4CAF50 应点亮规范绿 #a5d6a7 按钮');
    document.getElementById('btn-show-toolbar').dispatch('click');
    assert.deepEqual(getActiveColors(), ['#a5d6a7'], '从笔记弹窗切回工具栏时历史绿仍应点亮规范绿按钮');

    await flushAsync();
    assert.equal(writeCalls, 0, '读/展示历史色高亮绝不得静默覆写 IDB');
  });

  test.it('T11: getBookEpoch() 动态变更时实时优先于初始静态 bookEpoch，写入与自愈均携带最新 epoch', async () => {
    let liveEpoch = 'ep-1';
    const putEpochs = [];
    const repairedEpochs = [];
    const { Highlights, EpubStorage, document } = createHighlightsHarness();
    EpubStorage.putHighlight = async (_bookId, item, epoch) => {
      putEpochs.push({ id: item.id, epoch });
      return item;
    };
    EpubStorage.replaceHighlightId = async (_bookId, _oldId, item, epoch) => {
      repairedEpochs.push({ id: item.id, epoch });
      return true;
    };

    const renderer = createMockRenderer();
    Highlights.init();
    await Highlights.mount({
      bookId: 'book-live-ep',
      renderer,
      bookEpoch: 'ep-1',
      getBookEpoch: () => liveEpoch,
      initialHighlights: [
        { id: 'r:0:10:20', s: 0, o: 10, e: 20, text: 'hello', color: '#ffeb3b', note: '', timestamp: 1 }
      ]
    });

    // 模拟 backup-restored(replace) 刷新 state.bookEpoch，不调 setBookEpoch
    liveEpoch = 'ep-2';

    // 1. 触发高亮改色写入 -> 应读取实时 ep-2
    renderer.emit('highlight-click', {
      highlight: { id: 'r:0:10:20', color: '#ffeb3b' },
      rect: { top: 200, bottom: 224, left: 300, width: 60, height: 24 }
    });
    const greenBtn = document.getElementById('selection-toolbar').querySelectorAll('.color-btn')[1];
    await greenBtn.dispatch('click');
    await flushAsync();
    assert.equal(putEpochs.at(-1)?.epoch, 'ep-2', 'getBookEpoch() 动态更新后 putHighlight 必须携带最新 ep-2');

    // 2. 触发高亮自愈写回 -> 同样应读取实时 ep-2
    renderer.emit('highlights-repaired', [
      { oldId: 'r:0:10:20', newId: 'r:0:12:22', s: 0, o: 12, e: 22 }
    ]);
    await flushAsync();
    assert.equal(repairedEpochs.at(-1)?.epoch, 'ep-2', 'getBookEpoch() 动态更新后 replaceHighlightId 必须携带最新 ep-2');
    Highlights.unmount();
  });
});
