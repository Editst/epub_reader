'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function createElement(id) {
  const listeners = {};
  return {
    id,
    dataset: {},
    style: {},
    value: '',
    classList: {
      _set: new Set(),
      add(name) { this._set.add(name); },
      remove(name) { this._set.delete(name); },
      contains(name) { return this._set.has(name); },
      toggle(name, force) {
        if (force) this.add(name);
        else this.remove(name);
      }
    },
    addEventListener(type, fn) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    dispatch(type, event = {}) {
      const ev = { stopPropagation() {}, preventDefault() {}, ...event };
      const results = (listeners[type] || []).map((fn) => fn(ev));
      return Promise.all(results);
    },
    contains(node) {
      if (this === node) return true;
      if (!node) return false;
      if (typeof node.closest === 'function') {
        return node.closest('#' + this.id) === this;
      }
      return false;
    },
    closest() { return null; },
    focus() {},
    getBoundingClientRect() {
      return { top: 100, left: 100, bottom: 120, width: 20 };
    },
    querySelectorAll(selector) {
      if (selector !== '.color-btn') return [];
      if (!this._colorBtns) {
        this._colorBtns = ['#ffeb3b', '#81c784', '#64b5f6'].map((color) => {
          const btn = createElement(`color-${color}`);
          btn.dataset.color = color;
          return btn;
        });
      }
      return this._colorBtns;
    }
  };
}

function createMockRenderer() {
  const listeners = new Map();
  const painted = [];
  let clearSelectionCount = 0;

  return {
    painted,
    get clearSelectionCount() { return clearSelectionCount; },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, payload) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of [...set]) fn(payload);
    },
    listenerCount(event) {
      return listeners.get(event)?.size || 0;
    },
    setHighlights(list) {
      painted.push(list.map((h) => ({ ...h })));
    },
    clearNativeSelection() {
      clearSelectionCount++;
    }
  };
}

function loadHighlights(storedHighlights, options = {}) {
  const elements = new Map();
  const documentMock = {
    createElement,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, createElement(id));
      return elements.get(id);
    }
  };

  const windowListeners = {};
  const context = {
    window: {
      addEventListener(type, fn) {
        windowListeners[type] = windowListeners[type] || [];
        windowListeners[type].push(fn);
      },
      removeEventListener(type, fn) {
        if (windowListeners[type]) {
          windowListeners[type] = windowListeners[type].filter((f) => f !== fn);
        }
      },
      dispatchEvent(event) {
        (windowListeners[event.type] || []).forEach((fn) => fn(event));
      },
      innerHeight: 800,
      innerWidth: 1200
    },
    setTimeout(fn) { fn(); return 1; },
    clearTimeout() {},
    document: documentMock,
    EpubStorage: {
      async getHighlights() {
        return storedHighlights.map((item) => ({ ...item }));
      },
      async saveHighlights(bookId, highlights) {
        storedHighlights.splice(0, storedHighlights.length, ...highlights.map((item) => ({ ...item })));
      }
    },
    Utils: {
      sanitizeColor(colorStr) {
        if (!colorStr || colorStr === 'transparent') return colorStr || 'transparent';
        return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(colorStr)
          ? colorStr
          : '#ffeb3b';
      },
      resolveDisplayColor(color) {
        const safeColor = this.sanitizeColor(color);
        return safeColor && safeColor !== 'transparent' ? safeColor : '#ffeb3b';
      },
      async safeWrite(fn, label = '[Utils] write failed:') {
        try {
          return await fn();
        } catch (err) {
          context.console.warn(label, err);
          return undefined;
        }
      }
    },
    console
  };
  if (options.EpubStorage) {
    context.EpubStorage = options.EpubStorage;
  }
  if (typeof context.EpubStorage.updateHighlights !== 'function') {
    context.EpubStorage.updateHighlights = async (bookId, mutator) => {
      const current = await context.EpubStorage.getHighlights(bookId);
      const mutated = mutator(current.map((item) => ({ ...item })));
      if (mutated === false) return current;
      const updated = mutated || current;
      await context.EpubStorage.saveHighlights(bookId, updated);
      return updated;
    };
  }
  if (options.console) {
    context.console = options.console;
  }
  context.window.window = context.window;
  const dispatchMouseDown = (target) => context.window.dispatchEvent({ type: 'mousedown', target });
  vm.createContext(context);
  vm.runInContext(fs.readFileSync('src/reader/highlights.js', 'utf8'), context, {
    filename: 'src/reader/highlights.js'
  });
  context.window.Highlights.init();
  return {
    Highlights: context.window.Highlights,
    elements,
    documentMock,
    renderer: createMockRenderer(),
    window: { ...context.window, dispatchMouseDown },
    createMockRenderer
  };
}

test.describe('Highlights 核心行为', () => {
  test.it('切书后忽略上一书延迟返回的高亮列表', async () => {
    let resolveFirst;
    const { Highlights, createMockRenderer } = loadHighlights([], {
      EpubStorage: {
        getHighlights(bookId) {
          if (bookId === 'book-1') {
            return new Promise((resolve) => { resolveFirst = resolve; });
          }
          return Promise.resolve([{ id: 'r:0:10:20', cfi: 'r:0:10:20', s: 0, o: 10, e: 20, color: '#ffeb3b' }]);
        },
        async saveHighlights() {}
      }
    });

    const r1 = createMockRenderer();
    const r2 = createMockRenderer();
    const first = Highlights.setBookDetails('book-1', r1, 'e1');
    await Highlights.setBookDetails('book-2', r2, 'e2');
    resolveFirst([{ id: 'r:0:0:5', cfi: 'r:0:0:5', s: 0, o: 0, e: 5, color: '#81c784' }]);
    await first;

    assert.equal(r1.painted.length, 0);
    assert.deepEqual(r2.painted.at(-1).map((h) => h.id), ['r:0:10:20']);
  });

  test.it('高亮列表加载失败只记录告警并按空列表继续绑定', async () => {
    const warnings = [];
    const { Highlights, renderer } = loadHighlights([], {
      EpubStorage: {
        async getHighlights() { throw new Error('storage down'); },
        async saveHighlights() {}
      },
      console: { warn: (...args) => warnings.push(args.join(' ')), log() {}, error() {} }
    });

    await Highlights.setBookDetails('book-1', renderer);

    assert.equal(warnings.length, 1);
    assert.equal(renderer.painted.length, 1);
    assert.equal(renderer.painted[0].length, 0);
  });

  test.it('缺失或损坏的高亮颜色按默认高亮色渲染，显式 transparent 仍为纯笔记', async () => {
    const { Highlights, renderer } = loadHighlights([
      { id: 'r:0:1:2', cfi: 'r:0:1:2', s: 0, o: 1, e: 2, color: '' },
      { id: 'r:0:3:4', cfi: 'r:0:3:4', s: 0, o: 3, e: 4, color: 'javascript:alert(1)' },
      { id: 'r:0:5:6', cfi: 'r:0:5:6', s: 0, o: 5, e: 6, color: 'transparent', note: 'note' }
    ]);

    await Highlights.setBookDetails('book-1', renderer);

    const list = renderer.painted[0];
    assert.equal(list[0].color, '#ffeb3b');
    assert.equal(list[1].color, '#ffeb3b');
    assert.equal(list[2].color, 'transparent');
  });

  test.it('创建高亮保留 s/o/e/prefix/suffix 并切书后忽略旧书迟到保存', async () => {
    let releaseFirstSave;
    const savedByBook = new Map();
    const { Highlights, elements, createMockRenderer } = loadHighlights([], {
      EpubStorage: {
        async getHighlights(bookId) {
          return savedByBook.get(bookId) || [];
        },
        async saveHighlights(bookId, list) {
          if (bookId === 'book-1') {
            await new Promise((resolve) => { releaseFirstSave = resolve; });
          }
          savedByBook.set(bookId, list);
        }
      }
    });

    const r1 = createMockRenderer();
    const r2 = createMockRenderer();
    await Highlights.setBookDetails('book-1', r1, 'epoch-1');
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

    const toolbar = elements.get('selection-toolbar');
    const colorBtn = toolbar.querySelectorAll('.color-btn')[0];
    const savePromise = colorBtn.dispatch('click');
    await Promise.resolve();

    await Highlights.setBookDetails('book-2', r2, 'epoch-2');
    releaseFirstSave();
    await savePromise;

    assert.equal((savedByBook.get('book-1') || []).length, 1);
    assert.equal(savedByBook.get('book-1')[0].prefix, 'before ');
    assert.equal(savedByBook.get('book-1')[0].suffix, ' after');
    assert.equal(savedByBook.has('book-2'), false);
    assert.equal(r1.clearSelectionCount, 0);
  });

  test.it('高亮保存失败只记录告警且不抛出未捕获异常', async () => {
    const warnings = [];
    const { Highlights, elements, renderer } = loadHighlights([], {
      EpubStorage: {
        async getHighlights() { return []; },
        async saveHighlights() { throw new Error('disk full'); }
      },
      console: { warn: (...args) => warnings.push(args.join(' ')), log() {}, error() {} }
    });

    await Highlights.setBookDetails('book-1', renderer);
    renderer.emit('selected', {
      anchor: 'r:0:5:10',
      s: 0,
      o: 5,
      e: 10,
      text: 'hello',
      prefix: '',
      suffix: '',
      rect: { top: 80, bottom: 100, left: 40, width: 30 }
    });

    const colorBtn = elements.get('selection-toolbar').querySelectorAll('.color-btn')[0];
    await colorBtn.dispatch('click');

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /save highlights? failed/i);
  });

  test.it('重复绑定 renderer 清理旧监听，删除高亮触发重绘并从存储移除', async () => {
    const stored = [
      { id: 'r:0:1:5', cfi: 'r:0:1:5', s: 0, o: 1, e: 5, color: '#ffeb3b', text: 'test' }
    ];
    const { Highlights, elements, renderer } = loadHighlights(stored);

    await Highlights.setBookDetails('book-1', renderer);
    await Highlights.setBookDetails('book-1', renderer);
    assert.equal(renderer.listenerCount('selected'), 1);

    renderer.emit('highlight-click', {
      highlight: stored[0],
      rect: { top: 100, bottom: 120, left: 50, width: 30 }
    });
    await elements.get('btn-clear-hl').dispatch('click');

    assert.equal(stored.length, 0);
    assert.equal(renderer.painted.at(-1).length, 0);
  });

  test.it('blank-click 关闭浮层；切书后旧 renderer 回调不影响新书浮层', async () => {
    const { Highlights, elements, createMockRenderer } = loadHighlights([]);
    const r1 = createMockRenderer();
    const r2 = createMockRenderer();

    await Highlights.setBookDetails('book-1', r1);
    await Highlights.setBookDetails('book-2', r2);

    r2.emit('selected', {
      anchor: 'r:0:2:8',
      s: 0,
      o: 2,
      e: 8,
      text: 'book2',
      rect: { top: 100, bottom: 120, left: 50, width: 30 }
    });
    const toolbar = elements.get('selection-toolbar');
    assert.equal(toolbar.classList.contains('show'), true);

    r1.emit('blank-click');
    r1.emit('highlight-click', {
      highlight: { id: 'r:0:0:1', color: '#81c784' },
      rect: { top: 50, bottom: 70, left: 10, width: 20 }
    });
    assert.equal(toolbar.classList.contains('show'), true);

    r2.emit('blank-click');
    assert.equal(toolbar.classList.contains('show'), false);
  });

  test.it('清空纯笔记内容会删除不可见记录，新建空白纯笔记不会产生幽灵记录', async () => {
    const stored = [
      { id: 'r:0:10:20', cfi: 'r:0:10:20', s: 0, o: 10, e: 20, color: 'transparent', note: 'initial', text: 'txt' }
    ];
    const { Highlights, elements, renderer } = loadHighlights(stored);

    await Highlights.setBookDetails('book-1', renderer);
    renderer.emit('highlight-click', {
      highlight: stored[0],
      rect: { top: 100, bottom: 120, left: 50, width: 20 }
    });
    elements.get('btn-add-note').dispatch('click');
    elements.get('note-textarea').value = '   ';
    await elements.get('btn-save-note').dispatch('click');

    assert.equal(stored.length, 0);

    renderer.emit('selected', {
      anchor: 'r:0:30:40',
      s: 0,
      o: 30,
      e: 40,
      text: 'ghost',
      rect: { top: 140, bottom: 160, left: 50, width: 20 }
    });
    elements.get('btn-add-note').dispatch('click');
    elements.get('note-textarea').value = '   ';
    await elements.get('btn-save-note').dispatch('click');

    assert.equal(stored.length, 0);
  });

  test.it('点击 #toolbar、#settings-panel 或 #note-popup 内部时不误关悬浮层', async () => {
    const { Highlights, elements, documentMock, renderer, window } = loadHighlights([]);
    await Highlights.setBookDetails('book-1', renderer);

    renderer.emit('selected', {
      anchor: 'r:0:2:9',
      s: 0,
      o: 2,
      e: 9,
      text: 'keep',
      rect: { top: 100, bottom: 120, left: 50, width: 30 }
    });

    const toolbar = elements.get('selection-toolbar');
    const notePopup = elements.get('note-popup');
    assert.equal(toolbar.classList.contains('show'), true);

    const toolbarButton = {
      closest: (sel) => (String(sel).includes('#toolbar') ? documentMock.getElementById('toolbar') : null)
    };
    window.dispatchMouseDown(toolbarButton);
    assert.equal(toolbar.classList.contains('show'), true);

    elements.get('btn-add-note').dispatch('click');
    assert.equal(notePopup.classList.contains('show'), true);

    const insideNote = {
      closest: (sel) => (String(sel).includes('#note-popup') ? notePopup : null)
    };
    window.dispatchMouseDown(insideNote);
    assert.equal(notePopup.classList.contains('show'), true);

    const outsideTarget = { closest: () => null };
    window.dispatchMouseDown(outsideTarget);
    assert.equal(notePopup.classList.contains('show'), false);
  });

  test.it('activeHighlightId 指向不存在记录时点击颜色按钮回退到新建高亮', async () => {
    const stored = [];
    const { Highlights, elements, renderer } = loadHighlights(stored);
    await Highlights.setBookDetails('book-1', renderer);

    renderer.emit('highlight-click', {
      highlight: { id: 'missing-id', color: '#ffeb3b' },
      rect: { top: 100, bottom: 120, left: 50, width: 20 }
    });
    renderer.emit('selected', {
      anchor: 'r:0:40:55',
      s: 0,
      o: 40,
      e: 55,
      text: 'new hl',
      rect: { top: 100, bottom: 120, left: 50, width: 30 }
    });

    const colorBtn = elements.get('selection-toolbar').querySelectorAll('.color-btn')[1];
    await colorBtn.dispatch('click');

    assert.equal(stored.length, 1);
    assert.equal(stored[0].id, 'r:0:40:55');
    assert.equal(stored[0].color, '#81c784');
  });

  test.it('笔记弹窗在左侧边缘自动夹紧 (300px 宽)，点击已有高亮工具条加 flip 类避开正文且不重叠顶栏', async () => {
    const { Highlights, elements, renderer } = loadHighlights([
      { id: 'r:0:0:5', cfi: 'r:0:0:5', s: 0, o: 0, e: 5, text: 'edge', color: '#ffeb3b', note: 'existing note' }
    ]);
    await Highlights.setBookDetails('book-1', renderer);

    const toolbar = elements.get('selection-toolbar');
    const notePopup = elements.get('note-popup');

    // 1. 选区位于靠左靠上边缘 (left=10, top=40)
    renderer.emit('selected', {
      anchor: 'r:0:0:5',
      s: 0,
      o: 0,
      e: 5,
      text: 'edge',
      rect: { top: 40, bottom: 60, left: 10, width: 20 }
    });
    assert.equal(toolbar.classList.contains('flip'), true, '顶部空间不足应翻转至选区下方');
    assert.ok(parseFloat(toolbar.style.left) >= 122, '工具条左侧应夹紧避免溢出屏幕');

    // 2. 从工具条点击添加笔记 -> notePopup center left 应 >= 162 (半宽 150 + 12px 边距)
    toolbar.getBoundingClientRect = () => ({ top: 60, bottom: 110, left: 10, width: 220 });
    await elements.get('btn-add-note').dispatch('click');
    assert.ok(parseFloat(notePopup.style.left) >= 162, `笔记弹窗 left=${notePopup.style.left} 不应被左侧裁切`);
    assert.equal(notePopup.classList.contains('flip'), true, '靠顶工具条触发笔记弹窗应向下翻转');

    // 3. 点击已有高亮 -> preferBelow=true 触发 .flip 置于 rect.bottom 下方
    renderer.emit('highlight-click', {
      highlight: { id: 'r:0:0:5', color: '#ffeb3b', note: '' },
      rect: { top: 260, bottom: 286, left: 300, width: 80 }
    });
    assert.equal(toolbar.classList.contains('flip'), true);
    assert.equal(parseFloat(toolbar.style.top), 286);
  });

  test.it('翻页 relocated / scroll-activity 自动关闭浮层；选中新文本时先关闭已打开的笔记弹窗', async () => {
    const { Highlights, elements, renderer } = loadHighlights([]);
    await Highlights.setBookDetails('book-1', renderer);
    const toolbar = elements.get('selection-toolbar');
    const notePopup = elements.get('note-popup');

    renderer.emit('selected', {
      anchor: 'r:0:1:4',
      s: 0,
      o: 1,
      e: 4,
      text: 'abc',
      rect: { top: 200, bottom: 220, left: 100, width: 30 }
    });
    assert.equal(toolbar.classList.contains('show'), true);

    renderer.emit('scroll-activity', {});
    assert.equal(toolbar.classList.contains('show'), false, '滚动后工具栏应自动关闭');

    renderer.emit('selected', {
      anchor: 'r:0:5:9',
      s: 0,
      o: 5,
      e: 9,
      text: 'def',
      rect: { top: 200, bottom: 220, left: 100, width: 30 }
    });
    await elements.get('btn-add-note').dispatch('click');
    assert.equal(notePopup.classList.contains('show'), true);

    renderer.emit('selected', {
      anchor: 'r:0:10:15',
      s: 0,
      o: 10,
      e: 15,
      text: 'new',
      rect: { top: 240, bottom: 260, left: 100, width: 30 }
    });
    assert.equal(notePopup.classList.contains('show'), false, '划选新文本时应关闭已打开的笔记弹窗');
    assert.equal(toolbar.classList.contains('show'), true);

    renderer.emit('relocated', { spineIndex: 1, offset: 0 });
    assert.equal(toolbar.classList.contains('show'), false, '翻页/跳转后工具栏应自动关闭');
  });
});
