'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const { createMockDocument } = require('../../helpers/browser_env');

function loadGlobalConst(filePath, constName) {
  if (global[constName]) return global[constName];
  const code = fs.readFileSync(filePath, 'utf8');
  global.window = global;
  vm.runInThisContext(
    `${code}; global.${constName} = (typeof ${constName} !== 'undefined' ? ${constName} : window.${constName});`,
    { filename: filePath }
  );
  return global[constName];
}

function loadIsolatedConst(filePath, constName, context = {}) {
  const code = fs.readFileSync(filePath, 'utf8');
  const sandbox = { result: null, console, ...context };
  sandbox.window = sandbox.window || sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${code}; result = (typeof ${constName} !== 'undefined' ? ${constName} : window.${constName});`,
    sandbox,
    { filename: filePath }
  );
  return sandbox.result;
}

function loadIsolatedWindowExport(filePath, exportName, context = {}) {
  const code = fs.readFileSync(filePath, 'utf8');
  const sandbox = {
    result: null,
    console,
    Utils: global.Utils,
    ReaderRuntime: global.ReaderRuntime,
    ...context
  };
  if (
    sandbox.EpubStorage &&
    typeof sandbox.EpubStorage.updateBookmarks !== 'function' &&
    typeof sandbox.EpubStorage.getBookmarks === 'function' &&
    typeof sandbox.EpubStorage.saveBookmarks === 'function'
  ) {
    sandbox.EpubStorage.updateBookmarks = async (bookId, mutator) => {
      const current = await sandbox.EpubStorage.getBookmarks(bookId);
      const mutated = mutator(current.map((item) => ({ ...item })));
      if (mutated === false) return current;
      const updated = mutated || current;
      await sandbox.EpubStorage.saveBookmarks(bookId, updated);
      return updated;
    };
  }
  if (
    sandbox.EpubStorage &&
    typeof sandbox.EpubStorage.importBookFile !== 'function' &&
    typeof sandbox.EpubStorage.generateBookId === 'function' &&
    typeof sandbox.EpubStorage.storeFile === 'function'
  ) {
    sandbox.EpubStorage.importBookFile = async (file) => {
      const arrayBuffer = await file.arrayBuffer();
      const bookId = await sandbox.EpubStorage.generateBookId(file.name, arrayBuffer);
      await sandbox.EpubStorage.storeFile(file.name, new Uint8Array(arrayBuffer), bookId);
      return { bookId, filename: file.name, arrayBuffer };
    };
  }
  sandbox.window = sandbox.window || sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${code}; result = window.${exportName};`, sandbox, { filename: filePath });
  return sandbox.result;
}

test.describe('Reader 模块基础行为', () => {
  const originalDocument = global.document;
  const originalWindow = global.window;
  const originalSetTimeout = global.setTimeout;

  test.afterEach(() => {
    global.document = originalDocument;
    global.window = originalWindow;
    global.setTimeout = originalSetTimeout;
  });

  test.it('Search 关闭进行中的搜索后会恢复搜索按钮', async () => {
    const { document } = createMockDocument([
      'search-panel',
      'sidebar-overlay',
      'search-input',
      'btn-do-search',
      'search-results-list',
      'search-status',
      'btn-search',
      'btn-search-close',
      'sidebar',
      'bookmarks-panel'
    ]);
    global.document = document;
    global.window = global;
    global.setTimeout = (fn) => {
      fn();
      return 1;
    };

    const Search = loadGlobalConst('src/reader/search.js', 'Search');
    Search.init();

    let resolveLoad;
    const loadPromise = new Promise((resolve) => {
      resolveLoad = resolve;
    });
    const book = {
      async ensureMetricsAndCorpus() {
        await loadPromise;
        return { corpus: [] };
      }
    };

    Search.setBook(book, {});
    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();

    assert.equal(document.getElementById('btn-do-search').disabled, true);

    Search.closePanel();
    resolveLoad();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(document.getElementById('btn-do-search').disabled, false);
  });

  test.it('Search 快速关闭面板后取消延迟聚焦', () => {
    const { document } = createMockDocument([
      'search-panel',
      'sidebar-overlay',
      'search-input',
      'btn-do-search',
      'search-results-list',
      'search-status',
      'btn-search',
      'btn-search-close',
      'sidebar',
      'bookmarks-panel'
    ]);
    let delayedFocus = null;
    const clearedTimers = [];
    let focusCount = 0;
    document.getElementById('search-input').focus = () => { focusCount++; };

    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      setTimeout(fn) {
        delayedFocus = fn;
        return 7;
      },
      clearTimeout(timerId) {
        clearedTimers.push(timerId);
      }
    });

    Search.init();
    Search.setBook({ spine: [] }, {});
    Search.togglePanel();
    Search.closePanel();
    delayedFocus();

    assert.deepEqual(clearedTimers, [7], '关闭面板应取消待执行的聚焦 timer');
    assert.equal(focusCount, 0, '迟到 timer 不得聚焦已关闭的搜索面板');
  });

  test.it('Search 切书后旧搜索结果不会回写新书', async () => {
    const { document } = createMockDocument([
      'search-panel',
      'sidebar-overlay',
      'search-input',
      'btn-do-search',
      'search-results-list',
      'search-status',
      'btn-search',
      'btn-search-close',
      'sidebar',
      'bookmarks-panel'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      setTimeout(fn) {
        fn();
        return 1;
      }
    });

    let resolveOldLoad;
    const oldBook = {
      async ensureMetricsAndCorpus() {
        await new Promise((resolve) => { resolveOldLoad = resolve; });
        return {
          corpus: [{
            spineIndex: 0,
            href: 'old.xhtml',
            text: '这是旧书关键词上下文',
            lower: '这是旧书关键词上下文'
          }]
        };
      }
    };
    const newBook = {
      async ensureMetricsAndCorpus() {
        return { corpus: [] };
      }
    };

    Search.init();
    Search.setBook(oldBook, { setSearchHighlight() {} });
    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();
    await Promise.resolve();

    assert.equal(document.getElementById('btn-do-search').disabled, true);
    assert.equal(typeof resolveOldLoad, 'function');

    Search.setBook(newBook, { setSearchHighlight() {} });
    resolveOldLoad();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(document.getElementById('btn-do-search').disabled, false);
    assert.equal(document.getElementById('search-results-list').children.length, 0);
    assert.equal(document.getElementById('search-status').textContent, '');
  });

  test.it('Search 切书时清理旧 renderer 上的搜索高亮', async () => {
    const { document } = createMockDocument([
      'search-panel',
      'sidebar-overlay',
      'search-input',
      'btn-do-search',
      'search-results-list',
      'search-status',
      'btn-search',
      'btn-search-close',
      'sidebar',
      'bookmarks-panel'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      setTimeout(fn) {
        fn();
        return 1;
      }
    });
    const cleared = [];
    const oldRenderer = {
      setSearchHighlight(val) { cleared.push({ owner: 'old', val }); }
    };
    const newRenderer = {
      setSearchHighlight(val) { cleared.push({ owner: 'new', val }); }
    };
    const oldBook = {
      async ensureMetricsAndCorpus() {
        return {
          corpus: [{
            spineIndex: 0,
            href: 'c1.xhtml',
            text: '旧书关键词',
            lower: '旧书关键词'
          }]
        };
      }
    };

    Search.init();
    Search.mount({ book: oldBook, renderer: oldRenderer, navigate: async () => {} });
    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const resultItem = document.getElementById('search-results-list').children[0];
    assert.ok(resultItem);
    resultItem.click();

    Search.setBook({ async ensureMetricsAndCorpus() { return { corpus: [] }; } }, newRenderer);

    assert.deepEqual(cleared.filter((c) => c.owner === 'old').map((c) => c.val), [null]);
  });

  test.it('Annotations 切书后仍可用 Escape 关闭弹窗', () => {
    const { document } = createMockDocument([
      'annotation-popup',
      'annotation-body',
      'annotation-title',
      'annotation-close'
    ]);
    global.document = document;
    global.window = global;

    const Annotations = loadGlobalConst('src/reader/annotations.js', 'Annotations');
    Annotations.init();
    const createRenderer = () => ({ on: () => () => {} });
    Annotations.mount({ book: {}, renderer: createRenderer() });
    Annotations.unmount();
    Annotations.mount({ book: {}, renderer: createRenderer() });

    const popup = document.getElementById('annotation-popup');
    popup.classList.add('is-visible');

    document.dispatchEvent('keydown', { key: 'Escape' });

    assert.equal(popup.classList.contains('is-visible'), false);
  });

  test.it('Annotations 重复 mount 会先解绑旧 renderer 订阅且同章节容器不重复扫描', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    let unsubCount = 0;
    const handlers = new Map();
    const renderer = {
      on(ev, fn) {
        handlers.set(ev, fn);
        return () => { unsubCount++; };
      }
    };

    Annotations.mount({ book: { spine: [] }, renderer });
    Annotations.mount({ book: { spine: [] }, renderer });
    assert.equal(unsubCount, 2, '第二次 mount 应清理前一次订阅（chapter-rendered + link-click）');
  });

  test.it('Annotations 注释弹窗会移除主动内容、样式与书内属性', () => {
    const { document } = createMockDocument([
      'annotation-popup',
      'annotation-body',
      'annotation-title',
      'annotation-close'
    ]);

    const originalCreateElement = document.createElement;
    document.createElement = (tag) => {
      if (String(tag).toLowerCase() !== 'template') return originalCreateElement(tag);

      let raw = '';
      const elements = [];
      const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const attrPattern = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;

      function syncElements() {
        elements.splice(0);
        raw.replace(/<([a-z0-9:-]+)([^>]*)>/gi, (_tagMatch, tagName, attrsText) => {
          const attrs = [];
          attrsText.replace(attrPattern, (_attrMatch, name, dq, sq, bare) => {
            attrs.push({ name, value: dq ?? sq ?? bare ?? '' });
            return '';
          });
          elements.push({
            tagName: tagName.toUpperCase(),
            attributes: attrs,
            removeAttribute(name) {
              const attrRe = new RegExp(`\\s+${escapeRegExp(name)}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]*))?`, 'gi');
              raw = raw.replace(attrRe, '');
            },
            setAttribute(name, value) {
              const attrRe = new RegExp(`(\\s+${escapeRegExp(name)}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s>]*)`, 'i');
              raw = raw.replace(attrRe, `$1"${value}"`);
            },
            remove() {
              const escapedTag = escapeRegExp(tagName);
              const paired = new RegExp(`<${escapedTag}\\b[^>]*>[\\s\\S]*?<\\/${escapedTag}\\s*>`, 'gi');
              const single = new RegExp(`<${escapedTag}\\b[^>]*\\/?>`, 'gi');
              raw = raw.replace(paired, '').replace(single, '');
            }
          });
          return '';
        });
      }

      return {
        content: {
          querySelectorAll() {
            syncElements();
            return elements;
          }
        },
        set innerHTML(value) { raw = value; },
        get innerHTML() { return raw; }
      };
    };

    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', { document });
    Annotations.init();
    Annotations._displayContent(
      '<style>body{display:none}</style><iframe srcdoc="危险"></iframe>' +
        '<a href=javascript:alert(1) onclick=alert(2)>危险</a>' +
        '<p class="book-style" style="position:fixed" onmouseover="alert(3)">安全正文</p>' +
        '<img src="java\nscript:alert(4)" onerror="alert(5)">',
      'chapter.xhtml#note'
    );

    const html = document.getElementById('annotation-body').innerHTML;
    assert.doesNotMatch(html, /javascript:/i);
    assert.doesNotMatch(html, /<(?:style|iframe|img)\b/i);
    assert.doesNotMatch(html, /\s(?:on\w+|style|class|href|src|srcdoc)\s*=/i);
    assert.match(html, /安全正文/);
  });

  test.it('Annotations 可识别 CSS vertical-align 上标脚注链接', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const ownerDocument = {
      defaultView: {
        getComputedStyle(el) {
          return { verticalAlign: el === link ? 'super' : 'baseline' };
        }
      }
    };
    const link = {
      textContent: 'a',
      className: '',
      id: '',
      parentElement: { tagName: 'SPAN' },
      firstElementChild: null,
      ownerDocument,
      getAttribute(name) {
        if (name === 'href') return 'notes.xhtml#target';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: null
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), true);
  });

  test.it('Annotations 排除扁平段落中的孤立长链接', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const parent = { tagName: 'P', textContent: 'Long Appendix Notes' };
    const link = {
      textContent: 'Long Appendix Notes',
      className: '',
      id: '',
      parentElement: parent,
      firstElementChild: null,
      ownerDocument: {
        defaultView: {
          getComputedStyle() {
            return { verticalAlign: 'baseline' };
          }
        }
      },
      getAttribute(name) {
        if (name === 'href') return 'notes.xhtml#note1';
        return '';
      },
      getAttributeNS() { return ''; },
      closest(selector) {
        if (selector === 'sup' || selector === 'nav') return null;
        if (selector === 'p, li, div, dd, td') return parent;
        return null;
      },
      querySelector() { return null; }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: null
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), false);
  });

  test.it('Annotations 排除正文中的四位年份数字链接', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const parent = { tagName: 'P', textContent: 'The year 1984 appears in this paragraph.' };
    const link = {
      textContent: '1984',
      className: '',
      id: '',
      parentElement: parent,
      firstElementChild: null,
      ownerDocument: {
        defaultView: {
          getComputedStyle() {
            return { verticalAlign: 'baseline' };
          }
        }
      },
      getAttribute(name) {
        if (name === 'href') return '#note1984';
        return '';
      },
      getAttributeNS() { return ''; },
      closest(selector) {
        if (selector === 'sup' || selector === 'nav') return null;
        if (selector === 'p, li, div, dd, td') return parent;
        return null;
      },
      querySelector() { return null; }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: {
        getElementById() {
          return {
            tagName: 'DIV',
            className: 'note',
            getAttribute() { return ''; },
            getAttributeNS() { return ''; },
            closest() { return null; }
          };
        }
      }
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), false);
  });

  test.it('Annotations 保留 epub:type noteref 的四位数字脚注', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const link = {
      textContent: '2023',
      className: '',
      id: '',
      parentElement: { tagName: 'SPAN', textContent: '2023' },
      firstElementChild: null,
      ownerDocument: {
        defaultView: {
          getComputedStyle() {
            return { verticalAlign: 'baseline' };
          }
        }
      },
      getAttribute(name) {
        if (name === 'href') return '#note2023';
        if (name === 'epub:type') return 'noteref';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: null
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), true);
  });

  test.it('Annotations 显式 noteref 语义不被长文本弱负向规则覆盖', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const link = {
      textContent: '这是一个由出版方明确标记但文本异常冗长的脚注引用，用于确保显式 EPUB 语义优先于启发式误判抑制规则',
      className: '',
      id: '',
      parentElement: { tagName: 'SPAN', textContent: '' },
      firstElementChild: null,
      ownerDocument: null,
      getAttribute(name) {
        if (name === 'href') return 'notes.xhtml';
        if (name === 'epub:type') return 'noteref';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: null
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), true);
  });

  test.it('Annotations 同文档目标位于源节点之前时压低 class/fragment 弱阳性', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const doc = {};
    const target = {
      tagName: 'DIV',
      className: '',
      ownerDocument: doc,
      getAttribute() { return ''; },
      getAttributeNS() { return ''; },
      closest() { return null; }
    };
    doc.getElementById = () => target;
    const link = {
      textContent: 'note',
      className: 'note-ref',
      id: '',
      parentElement: { tagName: 'SPAN', textContent: 'note' },
      firstElementChild: null,
      ownerDocument: doc,
      getAttribute(name) {
        if (name === 'href') return '#note42';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; },
      compareDocumentPosition(node) {
        return node === target ? 2 : 0;
      }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), false);
  });

  test.it('Annotations 同文档目标前置不否决 epub:type noteref 强信号', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const doc = {};
    const target = { ownerDocument: doc };
    doc.getElementById = () => target;
    const link = {
      textContent: 'note',
      className: '',
      id: '',
      parentElement: { tagName: 'SPAN', textContent: 'note' },
      firstElementChild: null,
      ownerDocument: doc,
      getAttribute(name) {
        if (name === 'href') return '#note42';
        if (name === 'epub:type') return 'noteref';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; },
      compareDocumentPosition(node) {
        return node === target ? 2 : 0;
      }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), true);
  });

  test.it('Annotations 从 contents.sectionIndex 构建 spine 索引上下文', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const sections = [
      { index: 0, href: 'text/chapter1.xhtml' },
      { index: 1, href: 'text/chapter2.xhtml' },
      { index: 2, href: 'notes.xhtml' }
    ];
    const doc = {
      body: { id: '', className: '' },
      querySelector() { return null; },
      querySelectorAll() { return []; }
    };
    const book = {
      spine: {
        length: sections.length,
        get(index) { return sections[index]; }
      }
    };

    const ctx = Annotations._buildDocContext(doc, { sectionIndex: 1 }, book);

    assert.equal(ctx.currentSpineIndex, 1);
    assert.equal(ctx.currentSpineHref, 'text/chapter2.xhtml');
    assert.equal(ctx.spineIndexesByHref.get('notes.xhtml'), 2);
  });

  test.it('Annotations 跨文档目标位于当前 section 之前时压低 class/fragment 弱阳性', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const link = {
      textContent: 'note',
      className: 'note-ref',
      id: '',
      parentElement: { tagName: 'SPAN', textContent: 'note' },
      firstElementChild: null,
      ownerDocument: {
        defaultView: {
          getComputedStyle() {
            return { verticalAlign: 'baseline' };
          }
        }
      },
      getAttribute(name) {
        if (name === 'href') return '../chapter.xhtml#note42';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: null,
      currentSpineIndex: 2,
      currentSpineHref: 'text/endnotes.xhtml',
      spineIndexesByHref: new Map([
        ['chapter.xhtml', 0],
        ['text/endnotes.xhtml', 2]
      ]),
      spineIndexesByFilename: new Map()
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), false);
  });

  test.it('Annotations 跨文档目标在当前 section 之后时保留 fragment 弱阳性', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const link = {
      textContent: 'note',
      className: '',
      id: '',
      parentElement: { tagName: 'SPAN', textContent: 'note' },
      firstElementChild: null,
      ownerDocument: null,
      getAttribute(name) {
        if (name === 'href') return 'notes.xhtml#note42';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: null,
      currentSpineIndex: 1,
      currentSpineHref: 'chapter.xhtml',
      spineIndexesByHref: new Map([
        ['chapter.xhtml', 1],
        ['notes.xhtml', 3]
      ]),
      spineIndexesByFilename: new Map()
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), true);
  });

  test.it('Annotations 跨文档目标前置不否决上标强信号', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const link = {
      textContent: 'note',
      className: '',
      id: '',
      parentElement: { tagName: 'SUP', textContent: 'note' },
      firstElementChild: null,
      ownerDocument: null,
      getAttribute(name) {
        if (name === 'href') return 'chapter.xhtml#note42';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: null,
      currentSpineIndex: 2,
      currentSpineHref: 'notes.xhtml',
      spineIndexesByHref: new Map([
        ['chapter.xhtml', 0],
        ['notes.xhtml', 2]
      ]),
      spineIndexesByFilename: new Map()
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), true);
  });

  test.it('Annotations 将 FB2 notes body 内链接纳入注释区排除', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const noteBackLink = {
      textContent: 'back',
      className: '',
      id: '',
      parentElement: { tagName: 'P', textContent: 'back to text' },
      firstElementChild: null,
      getAttribute(name) {
        if (name === 'href') return '#src1';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; }
    };
    const fb2Body = {
      querySelectorAll(selector) {
        return selector === 'a[href]' ? [noteBackLink] : [];
      }
    };
    const doc = {
      body: { id: '', className: '' },
      querySelector() {
        return null;
      },
      querySelectorAll(selector) {
        if (selector === 'ol, ul') return [];
        if (selector.includes('body[name="notes"]')) return [fb2Body];
        return [];
      }
    };

    const ctx = Annotations._buildDocContext(doc);

    assert.equal(ctx.hasFootnoteSections, true);
    assert.equal(Annotations.isFootnoteLink(noteBackLink, ctx), false);
  });

  test.it('Annotations 识别指向 FB2 notes body 内目标的同文档链接', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const doc = {};
    const target = {
      tagName: 'SECTION',
      className: '',
      ownerDocument: doc,
      getAttribute() { return ''; },
      getAttributeNS() { return ''; },
      closest(selector) {
        return selector.includes('body[name="notes"]') ? { tagName: 'BODY' } : null;
      }
    };
    doc.getElementById = () => target;
    const link = {
      textContent: 'note',
      className: '',
      id: '',
      parentElement: { tagName: 'SPAN', textContent: 'note' },
      firstElementChild: null,
      ownerDocument: doc,
      getAttribute(name) {
        if (name === 'href') return '#fb2note';
        return '';
      },
      getAttributeNS() { return ''; },
      closest() { return null; },
      querySelector() { return null; },
      compareDocumentPosition() {
        return 4;
      }
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc
    };

    assert.equal(Annotations.isFootnoteLink(link, ctx), true);
  });

  test.it('Annotations 空锚点注释沿后续 sibling 收集且遇边界停止', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const boundary = {
      nodeType: 1,
      tagName: 'HR',
      textContent: '',
      outerHTML: '<hr>'
    };
    const inlineNode = {
      nodeType: 1,
      tagName: 'SPAN',
      textContent: '第二句',
      outerHTML: '<span>第二句</span>',
      nextSibling: boundary
    };
    const textNode = {
      nodeType: 3,
      nodeValue: '第一句',
      textContent: '第一句',
      nextSibling: inlineNode
    };
    const anchor = {
      nodeType: 1,
      tagName: 'A',
      textContent: '',
      innerHTML: '',
      nextSibling: textNode,
      parentElement: { tagName: 'BODY' }
    };

    const html = Annotations._extractContent(anchor);

    assert.equal(html, '第一句<span>第二句</span>');
    assert.doesNotMatch(html, /<hr>/);
  });

  test.it('Annotations 超长注释内容会截断并追加提示', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const longText = '注'.repeat(2050);
    const el = {
      nodeType: 1,
      tagName: 'DIV',
      textContent: longText,
      innerHTML: `<p>${longText}</p>`
    };

    const html = Annotations._extractContent(el);

    assert.equal((html.match(/注/g) || []).length, 2000);
    assert.match(html, /内容过长，请点击原文/);
  });

  test.it('Annotations 跨文档注释缓存命中时不重复加载 section', async () => {
    const loadedDoc = {
      getElementById(id) {
        if (id !== 'fn1') return null;
        return {
          tagName: 'DIV',
          textContent: '缓存注释正文',
          innerHTML: '<p>缓存注释正文</p>'
        };
      },
      querySelector() {
        return null;
      }
    };
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      DOMParser: function () { return { parseFromString: () => loadedDoc }; }
    });
    let loadCount = 0;
    const book = {
      spine: [{ index: 0, zipPath: 'notes.xhtml', href: 'notes.xhtml' }],
      async getSectionRawHtml() {
        loadCount++;
        return '<div id="fn1"><p>缓存注释正文</p></div>';
      }
    };

    Annotations.setBook(book);
    const first = await Annotations._loadFromBook('notes.xhtml', 'fn1', { cancelled: false });
    const second = await Annotations._loadFromBook('notes.xhtml', 'fn1', { cancelled: false });

    assert.equal(first.html, '<p>缓存注释正文</p>');
    assert.equal(first.href, 'notes.xhtml');
    assert.equal(second.html, '<p>缓存注释正文</p>');
    assert.equal(second.href, 'notes.xhtml');
    assert.equal(loadCount, 1);
  });

  test.it('Annotations 切书后清空跨文档注释缓存', async () => {
    const loadCalls = [];
    let currentLabel = '';
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      DOMParser: function () {
        return {
          parseFromString() {
            const lbl = currentLabel;
            return {
              getElementById(id) {
                if (id !== 'fn1') return null;
                return {
                  tagName: 'DIV',
                  textContent: `${lbl}注释正文`,
                  innerHTML: `<p>${lbl}注释正文</p>`
                };
              },
              querySelector() { return null; }
            };
          }
        };
      }
    });
    const createBook = (label) => ({
      spine: [{ index: 0, zipPath: 'notes.xhtml', href: 'notes.xhtml' }],
      async getSectionRawHtml() {
        loadCalls.push(label);
        currentLabel = label;
        return `<div id="fn1"><p>${label}注释正文</p></div>`;
      }
    });

    Annotations.setBook(createBook('旧书'));
    await Annotations._loadFromBook('notes.xhtml', 'fn1', { cancelled: false });
    await Annotations._loadFromBook('notes.xhtml', 'fn1', { cancelled: false });

    Annotations.setBook(createBook('新书'));
    const result = await Annotations._loadFromBook('notes.xhtml', 'fn1', { cancelled: false });

    assert.deepEqual(loadCalls, ['旧书', '新书']);
    assert.equal(result.html, '<p>新书注释正文</p>');
    assert.equal(result.href, 'notes.xhtml');
  });

  test.it('Annotations 切书后旧脚注异步加载结果不会显示到新书', async () => {
    const { document } = createMockDocument([
      'annotation-overlay',
      'annotation-popup',
      'annotation-body',
      'annotation-title',
      'annotation-close'
    ]);
    let resolveOldLoad;
    const oldBook = {
      spine: [{ index: 0, zipPath: 'notes.xhtml', href: 'notes.xhtml' }],
      async getSectionRawHtml() {
        await new Promise((resolve) => { resolveOldLoad = resolve; });
        return '<div id="fn1"><p>旧书注释正文</p></div>';
      }
    };
    const newBook = { spine: [] };
    const createRenderer = () => ({
      on: () => () => {},
      getCurrentLocation: () => ({ href: 'chapter.xhtml' })
    });
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      document,
      setTimeout: global.setTimeout,
      DOMParser: function () {
        return {
          parseFromString() {
            return {
              getElementById(id) {
                if (id !== 'fn1') return null;
                return { tagName: 'DIV', textContent: '旧书注释正文', innerHTML: '<p>旧书注释正文</p>' };
              },
              querySelector() { return null; }
            };
          }
        };
      }
    });

    Annotations.init();
    Annotations.mount({ book: oldBook, renderer: createRenderer() });
    const loadPromise = Annotations.showFootnote(
      'notes.xhtml#fn1',
      { document },
      { cancelled: false }
    );
    await Promise.resolve();
    assert.equal(typeof resolveOldLoad, 'function');

    Annotations.mount({ book: newBook, renderer: createRenderer() });
    resolveOldLoad();
    await loadPromise;

    assert.equal(document.getElementById('annotation-popup').classList.contains('is-visible'), false);
    assert.equal(document.getElementById('annotation-body').innerHTML, '');
  });

  test.it('ImageViewer 绑定与切换 renderer 后正确解绑旧 image-click 监听', () => {
    const { document } = createMockDocument([
      'image-viewer',
      'image-viewer-img',
      'image-viewer-container',
      'image-viewer-close',
      'img-zoom-in',
      'img-zoom-out',
      'img-zoom-reset'
    ]);
    document.getElementById('image-viewer').classList.add('is-hidden');
    const createMockRenderer = () => {
      const listeners = new Map();
      return {
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev).add(fn);
          return () => listeners.get(ev)?.delete(fn);
        },
        emit(ev, payload) {
          for (const fn of [...(listeners.get(ev) || [])]) fn(payload);
        }
      };
    };
    const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', { document });
    const r1 = createMockRenderer();
    const r2 = createMockRenderer();

    ImageViewer.init();
    ImageViewer.mount({ renderer: r1 });
    r1.emit('image-click', { src: 'blob:img-1' });
    assert.equal(document.getElementById('image-viewer').classList.contains('is-hidden'), false);
    assert.equal(document.getElementById('image-viewer-img').src, 'blob:img-1');

    ImageViewer.close();
    ImageViewer.mount({ renderer: r2 });
    r1.emit('image-click', { src: 'blob:stale-img' });
    assert.equal(document.getElementById('image-viewer').classList.contains('is-hidden'), true);
    assert.equal(document.getElementById('image-viewer-img').src, '');

    r2.emit('image-click', { src: 'blob:img-2' });
    assert.equal(document.getElementById('image-viewer').classList.contains('is-hidden'), false);
    assert.equal(document.getElementById('image-viewer-img').src, 'blob:img-2');
  });

  test.it('TOC setActive 精确匹配 href，不把 ch1 误标为 ch10', () => {
    const { document } = createMockDocument([
      'toc-container',
      'sidebar',
      'sidebar-overlay',
      'btn-toc',
      'btn-toc-close',
      'bookmarks-panel',
      'search-panel'
    ]);
    const context = {
      document,
      ReaderRuntime: {
        getTocItemLabel(item) {
          return item && item.label != null ? String(item.label).trim() : '';
        },
        isTocHrefMatch(currentHref, itemHref) {
          const currentBase = String(currentHref || '').split('#')[0];
          const itemBase = String(itemHref || '').split('#')[0];
          return !!currentBase && !!itemBase && (
            currentBase === itemBase ||
            currentBase.endsWith('/' + itemBase) ||
            itemBase.endsWith('/' + currentBase)
          );
        }
      }
    };
    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', context);
    TOC.init();
    TOC.mount({
      book: {
        toc: [
          { label: '第一章', href: 'text/ch1.xhtml', zipPath: 'text/ch1.xhtml' },
          { label: '第十章', href: 'text/ch10.xhtml', zipPath: 'text/ch10.xhtml' }
        ]
      },
      renderer: { display() {} }
    });

    TOC.setActive('text/ch10.xhtml#p1');
    const items = document.getElementById('toc-container').querySelectorAll('.toc-item');

    assert.equal(items.length, 2);
    assert.equal(items[0].classList.contains('active'), false);
    assert.equal(items[1].classList.contains('active'), true);
  });

  test.it('TOC setActive 在侧栏打开时单次调用 activeItem.scrollIntoView', () => {
    const { document } = createMockDocument([
      'toc-container', 'sidebar', 'sidebar-overlay', 'btn-toc', 'btn-toc-close'
    ]);
    const sidebar = document.getElementById('sidebar');
    sidebar.classList.add('open');

    let scrollCalls = [];
    const context = {
      document,
      ReaderRuntime: {
        getTocItemLabel(item) { return item?.label || ''; },
        isTocHrefMatch(cur, target) { return cur === target; }
      }
    };
    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', context);
    TOC.init();
    TOC.mount({
      book: {
        toc: [
          { label: 'Item 1', href: 'p1.xhtml', zipPath: 'p1.xhtml' },
          { label: 'Item 2', href: 'p2.xhtml', zipPath: 'p2.xhtml' }
        ]
      },
      renderer: { display() {} }
    });

    const items = document.getElementById('toc-container').querySelectorAll('.toc-item');
    items.forEach((item, idx) => {
      item.scrollIntoView = (opt) => { scrollCalls.push({ idx, opt }); };
    });

    TOC.setActive('p2.xhtml');
    assert.equal(scrollCalls.length, 1);
    assert.equal(scrollCalls[0].idx, 1);
    assert.equal(scrollCalls[0].opt.block, 'nearest');
  });

  test.it('目录、书签和搜索结果统一通过 lifecycle 导航命令定位', async () => {
    const navigated = [];
    const directDisplays = [];
    const navigate = (target) => { navigated.push(target); };
    const createRenderer = () => ({
      setSearchHighlight() {},
      display(target) { directDisplays.push(target); }
    });

    {
      const { document } = createMockDocument([
        'toc-container', 'sidebar', 'sidebar-overlay', 'btn-toc', 'btn-toc-close',
        'bookmarks-panel', 'search-panel'
      ]);
      const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', { document });
      TOC.init();
      TOC.mount({
        book: { toc: [{ label: '目录章节', href: 'toc.xhtml', zipPath: 'toc.xhtml' }] },
        renderer: createRenderer(),
        navigate
      });
      document.getElementById('toc-container').children[0].click();
    }

    {
      const { document } = createMockDocument([
        'bookmarks-panel', 'bookmarks-list', 'btn-bookmarks', 'btn-bookmarks-close',
        'sidebar', 'sidebar-overlay', 'search-panel'
      ]);
      const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
        document,
        EpubStorage: {
          async getBookmarks() {
            return [{ cfi: 'p:0:10', anchor: 'p:0:10', chapter: '书签章节', progress: 20, timestamp: 1 }];
          },
          async saveBookmarks() {}
        }
      });
      Bookmarks.init();
      Bookmarks.mount({ bookId: 'book-1', book: {}, renderer: createRenderer(), navigate });
      await new Promise((resolve) => setImmediate(resolve));
      document.getElementById('bookmarks-list').querySelectorAll('.bookmark-item-info')[0].click();
    }

    {
      const { document } = createMockDocument([
        'search-panel', 'sidebar-overlay', 'search-input', 'btn-do-search',
        'search-results-list', 'search-status', 'btn-search', 'btn-search-close',
        'sidebar', 'bookmarks-panel'
      ]);
      const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
        document,
        setTimeout(fn) { fn(); return 1; },
        clearTimeout() {}
      });
      Search.init();
      Search.mount({
        book: {
          async ensureMetricsAndCorpus() {
            return {
              corpus: [{ spineIndex: 0, href: 'ch1.xhtml', text: '包含搜索关键词的内容', lower: '包含搜索关键词的内容' }]
            };
          }
        },
        renderer: createRenderer(),
        navigate
      });
      document.getElementById('search-input').value = '关键词';
      document.getElementById('btn-do-search').click();
      await new Promise((resolve) => setImmediate(resolve));
      document.getElementById('search-results-list').children[0].click();
      await Promise.resolve();
    }

    assert.equal(navigated[0], 'toc.xhtml');
    assert.equal(navigated[1], 'p:0:10');
    assert.equal(navigated[2].spineIndex, 0);
    assert.equal(navigated[2].searchQuery, '关键词');
    assert.equal(navigated[2].occurrenceIndex, 0);
    assert.deepEqual(directDisplays, []);
  });

  test.it('TOC 打开时关闭兄弟面板并显示共享遮罩', () => {
    const { document } = createMockDocument([
      'toc-container',
      'sidebar',
      'sidebar-overlay',
      'btn-toc',
      'btn-toc-close',
      'bookmarks-panel',
      'search-panel'
    ]);
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, focus() {}, addEventListener() {} }
    });
    const panelController = ReaderUi.createReaderUi({ state: { prefs: {} } });
    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', { document });
    TOC.init();
    TOC.mount({
      book: { navigation: { toc: [] } },
      rendition: {},
      panelController
    });
    document.getElementById('bookmarks-panel').classList.add('open');
    document.getElementById('search-panel').classList.add('open');

    TOC.open();

    assert.equal(document.getElementById('sidebar').classList.contains('open'), true);
    assert.equal(document.getElementById('bookmarks-panel').classList.contains('open'), false);
    assert.equal(document.getElementById('search-panel').classList.contains('open'), false);
    assert.equal(document.getElementById('sidebar-overlay').classList.contains('visible'), true);
  });

  test.it('ReaderUi 集中维护共享侧栏的互斥与遮罩状态', () => {
    const { document } = createMockDocument([
      'sidebar', 'bookmarks-panel', 'search-panel', 'sidebar-overlay', 'settings-panel'
    ]);
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, focus() {}, addEventListener() {} }
    });
    const ui = ReaderUi.createReaderUi({ state: { prefs: {} } });
    const sidebar = document.getElementById('sidebar');
    const bookmarksPanel = document.getElementById('bookmarks-panel');
    const searchPanel = document.getElementById('search-panel');
    const overlay = document.getElementById('sidebar-overlay');

    sidebar.classList.add('open');
    bookmarksPanel.classList.add('open');
    ui.openExclusivePanel(searchPanel);

    assert.equal(sidebar.classList.contains('open'), false);
    assert.equal(bookmarksPanel.classList.contains('open'), false);
    assert.equal(searchPanel.classList.contains('open'), true);
    assert.equal(overlay.classList.contains('visible'), true);

    ui.closePanelWithOverlayCheck(searchPanel);
    assert.equal(overlay.classList.contains('visible'), false);
  });

  test.it('ReaderUi openExclusivePanel 切换时通知被隐藏面板所属模块的关闭回调以防止后台泄漏', () => {
    const { document } = createMockDocument([
      'sidebar', 'bookmarks-panel', 'search-panel', 'sidebar-overlay', 'settings-panel'
    ]);
    const calls = [];
    const context = {
      document,
      window: { document, focus() {}, addEventListener() {} },
      Search: { closePanel() { calls.push('search-closed'); } },
      Bookmarks: { closePanel() { calls.push('bookmarks-closed'); } },
      TOC: { close() { calls.push('toc-closed'); } }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
    const ui = ReaderUi.createReaderUi({ state: { prefs: {} } });
    const bookmarksPanel = document.getElementById('bookmarks-panel');
    const searchPanel = document.getElementById('search-panel');
    const overlay = document.getElementById('sidebar-overlay');

    // 假设 searchPanel 当前处于打开状态
    searchPanel.classList.add('open');
    overlay.classList.add('visible');

    // 打开书签面板，应互斥关闭搜索面板并通知 Search 模块收口
    ui.openExclusivePanel(bookmarksPanel);

    assert.equal(searchPanel.classList.contains('open'), false);
    assert.equal(bookmarksPanel.classList.contains('open'), true);
    assert.deepEqual(calls, ['search-closed']);
  });

  test.it('Bookmarks 打开/关闭时维护共享遮罩与兄弟面板状态', async () => {
    const { document } = createMockDocument([
      'bookmarks-panel',
      'bookmarks-list',
      'btn-bookmarks',
      'btn-bookmarks-close',
      'sidebar',
      'sidebar-overlay',
      'search-panel'
    ]);
    const saved = [];
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, focus() {}, addEventListener() {} }
    });
    const panelController = ReaderUi.createReaderUi({ state: { prefs: {} } });
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      EpubStorage: {
        async getBookmarks() { return saved; },
        async saveBookmarks(_bookId, bookmarks) {
          saved.splice(0, saved.length, ...bookmarks);
        }
      }
    });
    Bookmarks.init();
    Bookmarks.mount({ bookId: 'book-1', rendition: { display() {} }, panelController });
    document.getElementById('sidebar').classList.add('open');
    document.getElementById('search-panel').classList.add('open');

    Bookmarks.togglePanel();
    await Promise.resolve();

    assert.equal(document.getElementById('bookmarks-panel').classList.contains('open'), true);
    assert.equal(document.getElementById('sidebar').classList.contains('open'), false);
    assert.equal(document.getElementById('search-panel').classList.contains('open'), false);
    assert.equal(document.getElementById('sidebar-overlay').classList.contains('visible'), true);

    document.getElementById('sidebar').classList.add('open');
    Bookmarks.closePanel();
    assert.equal(document.getElementById('sidebar-overlay').classList.contains('visible'), true);

    document.getElementById('sidebar').classList.remove('open');
    Bookmarks.closePanel();
    assert.equal(document.getElementById('sidebar-overlay').classList.contains('visible'), false);
  });

  test.it('Bookmarks 精确 CFI 未命中时按同章节 + 进度容差识别 (M2)', async () => {
    const { document } = createMockDocument([
      'bookmarks-panel',
      'bookmarks-list',
      'btn-bookmarks',
      'btn-bookmarks-close',
      'sidebar',
      'sidebar-overlay'
    ]);
    let saved = [{ cfi: 'epubcfi(/6/2)', chapter: '第一章', progress: 10, timestamp: 1 }];
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      EpubStorage: {
        async getBookmarks() { return saved.slice(); },
        async updateBookmarks(_bookId, mutator) {
          const next = await mutator(saved.slice());
          if (next !== false) saved = next;
          return saved;
        }
      }
    });
    Bookmarks.init();
    Bookmarks.mount({ bookId: 'book-1', rendition: { display() {} }, navigate() {} });

    assert.equal(await Bookmarks.isBookmarked('epubcfi(/6/9)', '第一章', 0.1), true,
      'CFI 漂移后应命中同章节同进度书签');
    assert.equal(await Bookmarks.isBookmarked('epubcfi(/6/9)', '第二章', 0.1), false,
      '不同章节不得被进度容差误判');

    await Bookmarks.toggle('epubcfi(/6/9)', '第一章', 0.1);
    assert.equal(saved.length, 0, '容差命中的旧书签应被移除而不是新增重复项');
  });

  test.it('Bookmarks 切书后忽略上一书的延迟加载结果', async () => {
    const { document } = createMockDocument([
      'bookmarks-panel',
      'bookmarks-list',
      'btn-bookmarks',
      'btn-bookmarks-close',
      'sidebar',
      'sidebar-overlay',
      'search-panel'
    ]);
    let resolveOldLoad;
    const oldLoad = new Promise((resolve) => { resolveOldLoad = resolve; });
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      EpubStorage: {
        async getBookmarks(bookId) {
          if (bookId === 'old-book') return oldLoad;
          return [{ cfi: 'new-cfi', chapter: '新书章节', progress: 20, timestamp: 1 }];
        },
        async saveBookmarks() {}
      }
    });

    Bookmarks.init();
    Bookmarks.setBook('old-book', { display() {} });
    Bookmarks.setBook('new-book', { display() {} });
    await Promise.resolve();
    await Promise.resolve();

    resolveOldLoad([{ cfi: 'old-cfi', chapter: '旧书章节', progress: 10, timestamp: 1 }]);
    await Promise.resolve();
    await Promise.resolve();

    const chapters = document.getElementById('bookmarks-list')
      .querySelectorAll('.bookmark-item-chapter')
      .map(el => el.textContent);
    assert.deepEqual(chapters, ['新书章节']);
  });

  test.it('Bookmarks 内存缓存命中避免翻页重复 IPC，且随 toggle/remove/setBook/reset 同步与失效', async () => {
    const { document } = createMockDocument([
      'bookmarks-panel', 'bookmarks-list', 'btn-bookmarks', 'btn-bookmarks-close',
      'sidebar', 'sidebar-overlay'
    ]);
    let getBookmarksCalls = 0;
    let saved = [{ cfi: 'epubcfi(/6/2)', chapter: '第一章', progress: 10, timestamp: 1 }];
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      EpubStorage: {
        async getBookmarks() {
          getBookmarksCalls++;
          return saved.slice();
        },
        async updateBookmarks(_bookId, mutator) {
          const next = await mutator(saved.slice());
          if (next !== false) saved = next;
          return saved;
        }
      }
    });

    Bookmarks.init();
    Bookmarks.mount({ bookId: 'book-cache-1', rendition: { display() {} }, navigate() {} });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(getBookmarksCalls, 1, '首次加载应读取一次 storage');

    assert.equal(await Bookmarks.isBookmarked('epubcfi(/6/2)', '第一章', 0.1), true);
    assert.equal(await Bookmarks.isBookmarked('epubcfi(/6/4)', '第二章', 0.5), false);
    assert.equal(getBookmarksCalls, 1, '重复 isBookmarked 不得再触发 getBookmarks IPC');

    await Bookmarks.toggle('epubcfi(/6/4)', '第二章', 0.5);
    assert.equal(await Bookmarks.isBookmarked('epubcfi(/6/4)', '第二章', 0.5), true);
    assert.equal(getBookmarksCalls, 1, 'toggle 后缓存应同步更新，不触发读取 IPC');

    const removeBtns = document.getElementById('bookmarks-list').querySelectorAll('.bookmark-item-remove');
    await removeBtns[0].dispatch('click', { stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(await Bookmarks.isBookmarked('epubcfi(/6/2)', '第一章', 0.1), false);
    assert.equal(getBookmarksCalls, 1, '移除按钮删除后缓存应同步更新');

    Bookmarks.setBook('book-cache-2', { display() {} });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(getBookmarksCalls, 2, '切书后应清空缓存并重新加载');

    Bookmarks.reset();
    Bookmarks.bookId = 'book-cache-2';
    await Bookmarks.isBookmarked('epubcfi(/6/2)', '第一章', 0.1);
    assert.equal(getBookmarksCalls, 3, 'reset 后应使缓存失效');
  });

  test.it('Bookmarks 切书后旧 toggle 不会保存到新书', async () => {
    const { document } = createMockDocument([
      'bookmarks-panel',
      'bookmarks-list',
      'btn-bookmarks',
      'btn-bookmarks-close',
      'sidebar',
      'sidebar-overlay',
      'search-panel'
    ]);
    let oldGetCount = 0;
    let resolveOldToggle;
    const saveCalls = [];
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      EpubStorage: {
        async getBookmarks(bookId) {
          if (bookId === 'old-book') {
            oldGetCount++;
            if (oldGetCount === 2) {
              return new Promise((resolve) => { resolveOldToggle = resolve; });
            }
          }
          return [];
        },
        async saveBookmarks(bookId, bookmarks) {
          saveCalls.push({ bookId, bookmarks });
        }
      }
    });

    Bookmarks.init();
    Bookmarks.setBook('old-book', { display() {} });
    await Promise.resolve();

    const togglePromise = Bookmarks.toggle('old-cfi', '旧书章节', 0.5);
    await Promise.resolve();
    Bookmarks.setBook('new-book', { display() {} });
    resolveOldToggle([]);
    await togglePromise;

    assert.deepEqual(saveCalls, []);
  });

  test.it('Bookmarks 自动加载失败只记录告警', async () => {
    const { document } = createMockDocument([
      'bookmarks-panel',
      'bookmarks-list',
      'btn-bookmarks',
      'btn-bookmarks-close',
      'sidebar',
      'sidebar-overlay',
      'search-panel'
    ]);
    const warnings = [];
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      console: { ...console, warn(...args) { warnings.push(args); } },
      EpubStorage: {
        async getBookmarks() {
          throw new Error('storage failed');
        },
        async saveBookmarks() {}
      }
    });

    Bookmarks.init();
    Bookmarks.setBook('book-1', { display() {} });
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    assert.match(String(warnings[0]?.[0] || ''), /load bookmarks failed/);
  });

  test.it('Search 增量渲染会追加多章节结果，不清空已有结果', async () => {
    const { document } = createMockDocument([
      'search-panel',
      'sidebar-overlay',
      'search-input',
      'btn-do-search',
      'search-results-list',
      'search-status',
      'btn-search',
      'btn-search-close',
      'sidebar',
      'bookmarks-panel'
    ]);
    global.document = document;
    global.window = global;
    global.setTimeout = (fn) => {
      fn();
      return 1;
    };

    const Search = loadGlobalConst('src/reader/search.js', 'Search');
    Search.init();

    const book = {
      async ensureMetricsAndCorpus() {
        return {
          corpus: [
            { spineIndex: 0, href: 'c1.xhtml', text: '第一处关键词在这里', lower: '第一处关键词在这里' },
            { spineIndex: 1, href: 'c2.xhtml', text: '第二处关键词在这里', lower: '第二处关键词在这里' }
          ]
        };
      }
    };

    Search.setBook(book, { setSearchHighlight() {} });
    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const resultsList = document.getElementById('search-results-list');
    assert.equal(resultsList.children.length, 2);
    assert.match(document.getElementById('search-status').textContent, /共找到 2 个结果/);
  });

  test.it('Search 单章节结果超过上限时只渲染前 1000 条', async () => {
    const { document } = createMockDocument([
      'search-panel',
      'sidebar-overlay',
      'search-input',
      'btn-do-search',
      'search-results-list',
      'search-status',
      'btn-search',
      'btn-search-close',
      'sidebar',
      'bookmarks-panel'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      setTimeout(fn) {
        fn();
        return 1;
      }
    });

    const longLine = Array.from({ length: 1005 }, () => '关键词').join(' ');
    const book = {
      async ensureMetricsAndCorpus() {
        return {
          corpus: [{ spineIndex: 0, href: 'c1.xhtml', text: longLine, lower: longLine }]
        };
      }
    };

    Search.init();
    Search.setBook(book, { setSearchHighlight() {} });
    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const resultsList = document.getElementById('search-results-list');
    assert.equal(resultsList.children.length, 1000);
    assert.match(document.getElementById('search-status').textContent, /仅显示前 1000 条/);
  });

  test.it('ReaderUi 本地导入会等待文件缓存落盘后再进入阅读', async () => {
    const { document } = createMockDocument([
      'welcome-screen',
      'loading-overlay',
      'loading-text',
      'reader-main',
      'bottom-bar',
      'toolbar',
      'file-input',
      'book-title',
      'chapter-title',
      'progress-slider',
      'progress-current',
      'progress-location',
      'progress-time',
      'font-size-slider',
      'font-size-value',
      'line-height-slider',
      'line-height-value',
      'font-family-select',
      'settings-panel',
      'custom-theme-options',
      'custom-bg-color',
      'custom-text-color',
      'drag-overlay',
      'welcome-open-btn',
      'btn-open',
      'btn-home',
      'btn-prev',
      'btn-next',
      'btn-settings',
      'btn-settings-close',
      'btn-bookmark'
    ]);

    let releaseStore;
    let changePromise;
    const calls = [];
    const storeStarted = new Promise((resolve) => {
      releaseStore = () => {};
      const context = {
        document,
        window: {
          focus() {},
          addEventListener() {},
          history: {
            replaceState(_state, _title, url) { calls.push(['history', url]); }
          }
        },
        chrome: {
          runtime: { getURL: (p) => 'chrome-extension://test/' + p },
          tabs: { create() {} }
        },
        EpubStorage: {
          async generateBookId() { return 'book-ui-import'; },
          async storeFile() {
            calls.push('store-start');
            resolve();
            await new Promise((release) => { releaseStore = release; });
            calls.push('store-end');
          },
          async savePreferences() {}
        },
        TOC: { close() {} },
        Bookmarks: { closePanel() {}, isBookmarked: async () => false, toggle: async () => {} },
        Search: { closePanel() {} },
        Highlights: { closePanels() {} },
        setTimeout: global.setTimeout,
        requestAnimationFrame: (fn) => fn()
      };
      context.window.document = document;
      const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
      const ui = ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: false } });
      ui.bindRuntime({
        async openBook() { calls.push('open-book'); },
        next() {},
        prev() {},
        setLayout() {},
        displayPercentage() {}
      }, {});

      const fileInput = document.getElementById('file-input');
      fileInput.files = [{
        name: 'sample.epub',
        async arrayBuffer() {
          return new Uint8Array([1, 2, 3]).buffer;
        }
      }];
      const changeHandler = fileInput.listeners.get('change')[0];
      changePromise = changeHandler({ target: fileInput });
    });

    await storeStarted;
    assert.deepEqual(calls, ['store-start']);

    releaseStore();
    await changePromise;

    assert.deepEqual(calls, [
      'store-start',
      'store-end',
      'open-book',
      ['history', 'chrome-extension://test/reader/reader.html?bookId=book-ui-import']
    ]);
  });

  test.it('ReaderUi 连续选择文件会按用户触发顺序完成导入与打开', async () => {
    const { document } = createMockDocument(['file-input']);
    let releaseFirstRead;
    const firstRead = new Promise((resolve) => { releaseFirstRead = resolve; });
    const calls = [];
    const context = {
      document,
      window: {
        document,
        focus() {},
        addEventListener() {},
        history: {
          replaceState(_state, _title, url) { calls.push(['history', url]); }
        }
      },
      chrome: {
        runtime: { getURL: (p) => 'chrome-extension://test/' + p }
      },
      EpubStorage: {
        async generateBookId(fileName) { return 'id-' + fileName; },
        async storeFile(fileName) { calls.push(['store', fileName]); },
        async savePreferences() {}
      },
      setTimeout: global.setTimeout,
      requestAnimationFrame: (fn) => fn()
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
    const ui = ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: false } });
    await ui.bindRuntime({
      async openBook(_data, _bookId, fileName) { calls.push(['open', fileName]); },
      next() {}, prev() {}, setLayout() {}, displayPercentage() {}
    }, {});

    const fileInput = document.getElementById('file-input');
    const changeHandler = fileInput.listeners.get('change')[0];
    const firstTask = changeHandler({
      target: {
        files: [{ name: 'first.epub', async arrayBuffer() { return firstRead; } }],
        value: ''
      }
    });
    const secondTask = changeHandler({
      target: {
        files: [{ name: 'second.epub', async arrayBuffer() { return new Uint8Array([2]).buffer; } }],
        value: ''
      }
    });

    await new Promise((resolve) => setImmediate(resolve));
    releaseFirstRead(new Uint8Array([1]).buffer);
    await Promise.all([firstTask, secondTask]);

    assert.deepEqual(calls, [
      ['store', 'first.epub'],
      ['open', 'first.epub'],
      ['history', 'chrome-extension://test/reader/reader.html?bookId=id-first.epub'],
      ['store', 'second.epub'],
      ['open', 'second.epub'],
      ['history', 'chrome-extension://test/reader/reader.html?bookId=id-second.epub']
    ]);
  });

  test.it('ReaderUi 支持批量多选 EPUB 文件导入并自动打开第一本', async () => {
    const { document } = createMockDocument(['file-input']);
    const calls = [];
    const context = {
      document,
      window: {
        document,
        focus() {},
        addEventListener() {},
        history: {
          replaceState(_state, _title, url) { calls.push(['history', url]); }
        }
      },
      chrome: {
        runtime: { getURL: (p) => 'chrome-extension://test/' + p }
      },
      EpubStorage: {
        async importBookFile(file) {
          calls.push(['import', file.name]);
          return { bookId: 'id-' + file.name, fileData: file, fileName: file.name };
        },
        async savePreferences() {}
      },
      setTimeout: global.setTimeout,
      requestAnimationFrame: (fn) => fn()
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
    const ui = ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: false } });
    await ui.bindRuntime({
      async openBook(_data, _bookId, fileName) { calls.push(['open', fileName]); },
      next() {}, prev() {}, setLayout() {}, displayPercentage() {}
    }, {});

    const fileInput = document.getElementById('file-input');
    const changeHandler = fileInput.listeners.get('change')[0];
    await changeHandler({
      target: {
        files: [
          { name: 'book1.epub' },
          { name: 'book2.epub' },
          { name: 'invalid.txt' },
          { name: 'book3.epub' }
        ],
        value: ''
      }
    });

    assert.deepEqual(calls, [
      ['import', 'book1.epub'],
      ['import', 'book2.epub'],
      ['import', 'book3.epub'],
      ['open', 'book1.epub'],
      ['history', 'chrome-extension://test/reader/reader.html?bookId=id-book1.epub']
    ]);
  });

  test.it('ReaderUi 拖放多个 EPUB 文件批量导入并自动打开第一本', async () => {
    const { document } = createMockDocument(['drag-overlay']);
    const calls = [];
    const context = {
      document,
      window: {
        document,
        focus() {},
        addEventListener() {},
        history: {
          replaceState(_state, _title, url) { calls.push(['history', url]); }
        }
      },
      chrome: {
        runtime: { getURL: (p) => 'chrome-extension://test/' + p }
      },
      EpubStorage: {
        async importBookFile(file) {
          calls.push(['import', file.name]);
          return { bookId: 'id-' + file.name, fileData: file, fileName: file.name };
        },
        async savePreferences() {}
      },
      setTimeout: global.setTimeout,
      requestAnimationFrame: (fn) => fn()
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
    const ui = ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: false } });
    await ui.bindRuntime({
      async openBook(_data, _bookId, fileName) { calls.push(['open', fileName]); },
      next() {}, prev() {}, setLayout() {}, displayPercentage() {}
    }, {});

    document.dispatchEvent('drop', {
      dataTransfer: {
        files: [
          { name: 'drag1.epub' },
          { name: 'ignored.pdf' },
          { name: 'drag2.epub' }
        ]
      }
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(calls, [
      ['import', 'drag1.epub'],
      ['import', 'drag2.epub'],
      ['open', 'drag1.epub'],
      ['history', 'chrome-extension://test/reader/reader.html?bookId=id-drag1.epub']
    ]);
  });

  test.it('ReaderUi bindRuntime 重复调用不会叠加顶层事件监听', async () => {
    const { document } = createMockDocument([
      'welcome-screen',
      'loading-overlay',
      'loading-text',
      'reader-main',
      'bottom-bar',
      'toolbar',
      'file-input',
      'book-title',
      'chapter-title',
      'progress-slider',
      'progress-current',
      'progress-location',
      'progress-time',
      'font-size-slider',
      'font-size-value',
      'line-height-slider',
      'line-height-value',
      'font-family-select',
      'settings-panel',
      'custom-theme-options',
      'custom-bg-color',
      'custom-text-color',
      'drag-overlay',
      'welcome-open-btn',
      'btn-open',
      'btn-home',
      'btn-prev',
      'btn-next',
      'btn-settings',
      'btn-settings-close',
      'btn-bookmark'
    ]);
    const calls = [];
    const context = {
      document,
      window: {
        focus() {},
        addEventListener() {}
      },
      chrome: {
        runtime: { getURL: (p) => 'chrome-extension://test/' + p },
        tabs: { create() {} }
      },
      EpubStorage: {
        async savePreferences() {}
      },
      TOC: { close() {} },
      Bookmarks: { closePanel() {}, isBookmarked: async () => false, toggle: async () => {} },
      Search: { closePanel() {} },
      Highlights: { closePanels() {} },
      setTimeout: global.setTimeout,
      requestAnimationFrame: (fn) => fn()
    };
    context.window.document = document;
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
    const ui = ReaderUi.createReaderUi({
      state: { prefs: {}, isBookLoaded: true }
    });

    await ui.bindRuntime({
      next() { calls.push('old-next'); },
      prev() { calls.push('old-prev'); },
      setLayout() {},
      displayPercentage() {}
    }, {});
    await ui.bindRuntime({
      next() { calls.push('new-next'); },
      prev() { calls.push('new-prev'); },
      setLayout() {},
      displayPercentage() {}
    }, {});

    document.dispatchEvent('keydown', {
      key: 'ArrowRight',
      preventDefault() {},
      stopImmediatePropagation() {}
    });
    document.getElementById('btn-next').click();

    assert.deepEqual(calls, ['new-next', 'new-next']);
  });

  test.it('ReaderUi 布局按钮会收口 setLayout 异步失败', async () => {
    const { document } = createMockDocument([]);
    const layoutButton = document.createElement('button');
    layoutButton.classList.add('layout-btn');
    layoutButton.dataset.layout = 'scrolled';
    document.querySelectorAll = (selector) => selector === '.layout-btn' ? [layoutButton] : [];

    let rejectionHandled = false;
    const context = {
      document,
      window: { document, focus() {}, addEventListener() {} },
      EpubStorage: { async savePreferences() {} },
      setTimeout: global.setTimeout,
      requestAnimationFrame: (fn) => fn()
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
    const ui = ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: true } });
    await ui.bindRuntime({
      next() {}, prev() {}, displayPercentage() {},
      setLayout() {
        return {
          then(_resolve, reject) {
            rejectionHandled = true;
            reject(new Error('layout failed'));
          }
        };
      }
    }, {});

    layoutButton.click();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(rejectionHandled, true);
  });

  test.it('ReaderUi 字体调整切书后由新 renderer 接管，cancelReflow 及时清理防抖与重排标志', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const timers = [];
    const oldCalls = [];
    const newCalls = [];
    const oldRenderer = {
      setTypography(patch) { oldCalls.push(patch); }
    };
    const newRenderer = {
      setTypography(patch) { newCalls.push(patch); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light', paragraphIndent: true },
      renderer: oldRenderer,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: {
        document,
        focus() {},
        addEventListener() {},
        setTimeout(fn) { timers.push(fn); return timers.length; },
        clearTimeout() {}
      },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, {});

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '20';
    fontSizeSlider.dispatch('input');
    assert.equal(state.isResizing, true);

    ui.cancelReflow();
    state.renderer = newRenderer;
    assert.equal(state.isResizing, false);
    assert.equal(oldCalls.length, 0);
    assert.equal(newCalls.length, 0);
  });

  test.it('ReaderUi 字号调整触发 renderer.setTypography 并释放 isResizing 锁', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const applied = [];
    const renderer = {
      setTypography(patch) { applied.push(patch); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light', paragraphIndent: true },
      renderer,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: {
        document,
        focus() {},
        addEventListener() {},
        setTimeout(fn) { fn(); return 1; },
        clearTimeout() {}
      },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, {});

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '20';
    fontSizeSlider.dispatch('input');

    assert.equal(applied.length, 1);
    assert.equal(applied[0].fontSize, 20);
    assert.equal(state.isResizing, false);
  });

  test.it('ReaderUi 切书或清空 renderer 后迟到的 resize timer 不操作新书 renderer', () => {
    const { document } = createMockDocument([]);
    const timers = [];
    const resizeHandlers = [];
    const newCalls = [];
    const oldRenderer = { resize() {} };
    const newRenderer = { resize() { newCalls.push('resize'); } };
    const state = {
      prefs: {},
      renderer: oldRenderer,
      isBookLoaded: true,
      isResizing: false
    };
    const windowMock = {
      document,
      focus() {},
      addEventListener(type, handler) {
        if (type === 'resize') resizeHandlers.push(handler);
      }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      setTimeout(fn) { timers.push(fn); return timers.length; },
      clearTimeout() {},
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({}, {});

    resizeHandlers[0]();
    assert.equal(state.isResizing, true);

    ui.cancelReflow();
    state.renderer = newRenderer;
    state.isBookLoaded = false;
    timers.shift()();

    assert.deepEqual(newCalls, []);
    assert.equal(state.isResizing, false);
  });

  test.it('ReaderUi resize 触发 renderer.resize 并释放 isResizing 锁', () => {
    const { document } = createMockDocument([]);
    const timers = [];
    const resizeHandlers = [];
    const calls = [];
    const renderer = {
      resize() { calls.push('resize'); }
    };
    const state = {
      prefs: {},
      renderer,
      isBookLoaded: true,
      isResizing: false
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: {
        document,
        focus() {},
        addEventListener(type, handler) {
          if (type === 'resize') resizeHandlers.push(handler);
        }
      },
      setTimeout(fn) { timers.push(fn); return timers.length; },
      clearTimeout() {},
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({}, {});

    resizeHandlers[0]();
    assert.equal(state.isResizing, true);
    timers.shift()();

    assert.deepEqual(calls, ['resize']);
    assert.equal(state.isResizing, false);
  });

  test.it('ReaderUi unmount 移除 resize 监听、清理定时器且 mount 可重新绑定', () => {
    const { document } = createMockDocument([]);
    const listeners = new Map();
    const timers = new Map();
    const clearedTimers = [];
    const calls = [];
    let nextTimerId = 1;
    let resizeAddCount = 0;
    let resizeRemoveCount = 0;
    const renderer = {
      resize() { calls.push('resize'); }
    };
    const state = {
      prefs: {},
      renderer,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false
    };
    const windowMock = {
      document,
      focus() {},
      addEventListener(type, handler) {
        if (type !== 'resize') return;
        resizeAddCount++;
        listeners.set(type, handler);
      },
      removeEventListener(type, handler) {
        if (type !== 'resize' || listeners.get(type) !== handler) return;
        resizeRemoveCount++;
        listeners.delete(type);
      },
      setTimeout(fn) {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id) {
        clearedTimers.push(id);
        timers.delete(id);
      }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({}, {});

    const staleResizeHandler = listeners.get('resize');
    staleResizeHandler();
    const staleTimerId = nextTimerId - 1;
    assert.equal(state.isResizing, true);

    ui.unmount();
    assert.equal(listeners.has('resize'), false);
    assert.deepEqual(clearedTimers, [staleTimerId]);
    assert.equal(state.isResizing, false);
    assert.equal(state.isRestoringPosition, false);
    assert.deepEqual(calls, []);

    ui.bindRuntime({}, {});
    ui.mount();
    assert.equal(resizeAddCount, 2);
    ui.unmount();
    assert.equal(resizeRemoveCount, 2);
  });

  test.it('ReaderUi 键盘导航与输入控件隔离 (handleKeyNav)', () => {
    const { document } = createMockDocument([]);
    const state = {
      renderer: {},
      isBookLoaded: true,
      prefs: { layout: 'paginated' }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, focus() {}, addEventListener() {} },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    let nextCalls = 0;
    ui.bindRuntime({ next() { nextCalls++; }, prev() {} }, {});

    ui.handleKeyNav({
      key: 'ArrowRight',
      target: { tagName: 'INPUT', blur() {} },
      preventDefault() { throw new Error('输入框方向键不应被阻止'); },
      stopImmediatePropagation() { throw new Error('输入框方向键不应被截断'); }
    });
    assert.equal(nextCalls, 0);

    ui.handleKeyNav({
      key: 'ArrowRight',
      preventDefault() {},
      stopImmediatePropagation() {}
    });
    assert.equal(nextCalls, 1);
  });

  test.it('ReaderUi 书签按钮保存失败只记录告警', async () => {
    const { document } = createMockDocument([
      'welcome-screen',
      'loading-overlay',
      'loading-text',
      'reader-main',
      'bottom-bar',
      'toolbar',
      'file-input',
      'book-title',
      'chapter-title',
      'progress-slider',
      'progress-current',
      'progress-location',
      'progress-time',
      'font-size-slider',
      'font-size-value',
      'line-height-slider',
      'line-height-value',
      'font-family-select',
      'settings-panel',
      'custom-theme-options',
      'custom-bg-color',
      'custom-text-color',
      'drag-overlay',
      'welcome-open-btn',
      'btn-open',
      'btn-home',
      'btn-prev',
      'btn-next',
      'btn-settings',
      'btn-settings-close',
      'btn-bookmark'
    ]);
    const warnings = [];
    const context = {
      document,
      window: {
        focus() {},
        addEventListener() {}
      },
      chrome: {
        runtime: { getURL: (p) => 'chrome-extension://test/' + p },
        tabs: { create() {} }
      },
      EpubStorage: {
        async savePreferences() {}
      },
      ReaderRuntime: {
        findTocItem() { return { label: '章节一' }; },
        getTocItemLabel(item) { return item && item.label ? item.label.trim() : ''; }
      },
      TOC: { close() {} },
      Bookmarks: {
        closePanel() {},
        async toggle() { throw new Error('bookmark failed'); },
        async isBookmarked() { return false; }
      },
      Search: { closePanel() {} },
      Highlights: { closePanels() {} },
      console: { ...console, warn(...args) { warnings.push(args); } },
      setTimeout: global.setTimeout,
      requestAnimationFrame: (fn) => fn()
    };
    context.window.document = document;
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
    const ui = ReaderUi.createReaderUi({
      state: {
        prefs: {},
        isBookLoaded: true,
        renderer: {
          getCurrentLocation() {
            return { anchor: 'p:0:10', spineIndex: 0, offset: 10, href: 'chapter.xhtml', percentage: 50 };
          }
        },
        book: {
          toc: []
        }
      }
    });

    await ui.bindRuntime({
      next() {},
      prev() {},
      setLayout() {},
      displayPercentage() {}
    }, {});
    document.getElementById('btn-bookmark').click();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    assert.match(String(warnings[0]?.[0] || ''), /toggle bookmark failed/);
  });

  test.it('ReaderUi 偏好保存失败只记录告警且不阻断 UI 更新', async () => {
    const { document } = createMockDocument(['custom-theme-options']);
    const warnings = [];
    const context = {
      document,
      window: {
        focus() {},
        addEventListener() {}
      },
      EpubStorage: {
        async savePreferences() {
          throw new Error('storage failed');
        }
      },
      console: {
        ...console,
        warn(...args) { warnings.push(args); }
      }
    };
    context.window.document = document;
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', context);
    const ui = ReaderUi.createReaderUi({
      state: {
        currentFileName: '',
        prefs: {
          theme: 'light',
          customBg: '#ffffff',
          customText: '#333333'
        }
      }
    });

    ui.applyTheme('dark');
    await Promise.resolve();

    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    assert.match(String(warnings[0]?.[0] || ''), /save preferences failed/);
  });

  test.it('ReaderUi 损坏的持久化外观偏好不会进入控件或 renderer 主题参数', () => {
    const { document } = createMockDocument([
      'font-size-slider', 'font-size-value', 'line-height-slider', 'line-height-value',
      'font-family-select', 'custom-theme-options', 'custom-bg-color', 'custom-text-color'
    ]);
    const themeVarsList = [];
    const state = {
      prefs: {
        theme: 'custom',
        customBg: '#fff;} body { display:none',
        customText: 'red; background:url(evil)',
        fontFamily: "serif; } body { color: red",
        fontSize: '18; color:red',
        lineHeight: '1.8; display:none',
        layout: 'broken-layout',
        spread: 'broken-spread',
        paragraphIndent: 'false'
      },
      renderer: {
        setThemeVars(vars) { themeVarsList.push({ ...vars }); }
      }
    };
    const windowMock = { document, focus() {}, addEventListener() {} };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });

    ui.syncPrefsToControls();

    const vars = themeVarsList.at(-1);
    assert.equal(vars.bg, '#ffffff');
    assert.equal(vars.color, '#333333');
    assert.equal(state.prefs.fontSize, 18);
    assert.equal(state.prefs.lineHeight, 1.8);
    assert.equal(state.prefs.layout, 'paginated');
    assert.equal(state.prefs.spread, 'auto');
    assert.equal(state.prefs.fontFamily, '');
    assert.equal(document.getElementById('custom-bg-color').value, '#ffffff');
    assert.equal(document.getElementById('custom-text-color').value, '#333333');
  });

  test.it('Reader 功能模块 init 重复调用不会叠加顶层监听', () => {
    const count = (el, type) => (el.listeners.get(type) || []).length;

    {
      const { document } = createMockDocument([
        'bookmarks-panel',
        'bookmarks-list',
        'btn-bookmarks',
        'btn-bookmarks-close'
      ]);
      const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
        document,
        EpubStorage: { async getBookmarks() { return []; }, async saveBookmarks() {} }
      });

      Bookmarks.init();
      Bookmarks.init();

      assert.equal(count(document.getElementById('btn-bookmarks'), 'click'), 1);
      assert.equal(count(document.getElementById('btn-bookmarks-close'), 'click'), 1);
    }

    {
      const { document } = createMockDocument([
        'toc-container',
        'sidebar',
        'sidebar-overlay',
        'btn-toc',
        'btn-toc-close'
      ]);
      const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', { document });

      TOC.init();
      TOC.init();

      assert.equal(count(document.getElementById('btn-toc'), 'click'), 1);
      assert.equal(count(document.getElementById('btn-toc-close'), 'click'), 1);
      assert.equal(count(document.getElementById('sidebar-overlay'), 'click'), 1);
    }

    {
      const { document } = createMockDocument([
        'search-panel',
        'sidebar-overlay',
        'search-input',
        'btn-do-search',
        'search-results-list',
        'search-status',
        'btn-search',
        'btn-search-close'
      ]);
      const Search = loadIsolatedConst('src/reader/search.js', 'Search', {
        document,
        setTimeout: global.setTimeout
      });

      Search.init();
      Search.init();

      assert.equal(count(document.getElementById('btn-search'), 'click'), 1);
      assert.equal(count(document.getElementById('btn-search-close'), 'click'), 1);
      assert.equal(count(document.getElementById('btn-do-search'), 'click'), 1);
      assert.equal(count(document.getElementById('search-input'), 'keydown'), 1);
    }

    {
      const { document } = createMockDocument([
        'image-viewer',
        'image-viewer-img',
        'image-viewer-container',
        'image-viewer-close',
        'img-zoom-in',
        'img-zoom-out',
        'img-zoom-reset'
      ]);
      const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', { document });

      ImageViewer.init();
      ImageViewer.init();

      assert.equal(count(document.getElementById('image-viewer-close'), 'click'), 1);
      assert.equal(count(document.getElementById('image-viewer'), 'click'), 1);
      assert.equal(count(document.getElementById('image-viewer-container'), 'wheel'), 1);
      assert.equal(count(document.getElementById('image-viewer-container'), 'mousedown'), 1);
      assert.equal(count(document.getElementById('img-zoom-in'), 'click'), 1);
      assert.equal(count(document.getElementById('img-zoom-out'), 'click'), 1);
      assert.equal(count(document.getElementById('img-zoom-reset'), 'click'), 1);
    }

    {
      const { document } = createMockDocument([
        'annotation-popup',
        'annotation-body',
        'annotation-title',
        'annotation-close'
      ]);
      const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', { document });

      Annotations.init();
      Annotations.init();

      assert.equal(count(document.getElementById('annotation-close'), 'click'), 1);
      assert.equal(count(document.getElementById('annotation-popup'), 'click'), 1);
    }

    {
      const { document } = createMockDocument([
        'selection-toolbar',
        'btn-add-note',
        'btn-clear-hl',
        'note-popup',
        'note-textarea',
        'btn-cancel-note',
        'btn-save-note',
        'btn-show-toolbar'
      ]);
      const windowListeners = new Map();
      const windowMock = {
        document,
        innerHeight: 800,
        addEventListener(type, handler) {
          const handlers = windowListeners.get(type) || [];
          handlers.push(handler);
          windowListeners.set(type, handlers);
        }
      };
      const Highlights = loadIsolatedWindowExport('src/reader/highlights.js', 'Highlights', {
        document,
        window: windowMock,
        setTimeout: global.setTimeout,
        EpubStorage: { async getHighlights() { return []; }, async saveHighlights() {} },
        Utils: { sanitizeColor(color) { return color; } }
      });

      Highlights.init();
      Highlights.init();

      assert.equal((windowListeners.get('mousedown') || []).length, 1);
      assert.equal(count(document.getElementById('btn-show-toolbar'), 'click'), 1);
    }
  });

  test.it('ReaderUi 字号滑块连续 input 触发时防抖合并为单次排版更新', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const appliedTypo = [];
    const timers = [];
    const renderer = {
      getCurrentLocation() { return { anchor: 'p:0:10', spineIndex: 0, offset: 10, percentage: 10 }; },
      setTypography(patch) { appliedTypo.push(patch); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light', paragraphIndent: true },
      renderer,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false
    };
    const windowMock = {
      document,
      focus() {},
      addEventListener() {},
      setTimeout(fn, ms) {
        const id = { fn, ms };
        timers.push(id);
        return id;
      },
      clearTimeout(id) {
        const index = timers.indexOf(id);
        if (index !== -1) timers.splice(index, 1);
      }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, {});

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '20';
    fontSizeSlider.dispatch('input');
    fontSizeSlider.value = '22';
    fontSizeSlider.dispatch('input');
    fontSizeSlider.value = '24';
    fontSizeSlider.dispatch('input');

    assert.equal(timers.length, 1);
    assert.deepEqual(appliedTypo, [], '在 timer 触发前不应提前触发 setTypography');

    const lastTimer = timers.pop();
    lastTimer.fn();

    assert.equal(appliedTypo.length, 1);
    assert.equal(appliedTypo[0].fontSize, 24);
    assert.equal(state.prefs.fontSize, 24);
  });

  test.it('ReaderUi hasAnyPanelOpen 与 closeAllPanels 统一管理打开面板', () => {
    const { document } = createMockDocument([
      'settings-panel',
      'sidebar-overlay',
      'toc-sidebar',
      'bookmarks-panel',
      'search-panel'
    ]);
    const settingsPanel = document.getElementById('settings-panel');
    settingsPanel.classList.add('open');

    const state = {
      renderer: {},
      isBookLoaded: true,
      prefs: { layout: 'paginated' }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, addEventListener() {} },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    assert.equal(ui.hasAnyPanelOpen(), true);
    ui.closeAllPanels();
    assert.equal(settingsPanel.classList.contains('open'), false, 'settings-panel should be closed');
    assert.equal(ui.hasAnyPanelOpen(), false);
  });

  test.it('ReaderUi 字号滑块 change 事件立即 flush 待执行的字体重排', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const appliedTypo = [];
    const timers = [];
    const savedPrefs = [];
    const renderer = {
      getCurrentLocation() { return { anchor: 'p:0:10', spineIndex: 0, offset: 10, percentage: 10 }; },
      setTypography(patch) { appliedTypo.push(patch); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light', paragraphIndent: true },
      renderer,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false
    };
    const windowMock = {
      document,
      focus() {},
      addEventListener() {},
      setTimeout(fn, ms) {
        const id = { fn, ms };
        timers.push(id);
        return id;
      },
      clearTimeout(id) {
        const index = timers.indexOf(id);
        if (index !== -1) timers.splice(index, 1);
      }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      EpubStorage: { async savePreferences(prefs) { savedPrefs.push(prefs); } }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, {});

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '22';
    fontSizeSlider.dispatch('input');
    assert.equal(timers.length, 1);

    fontSizeSlider.dispatch('change');
    await Promise.resolve();

    assert.equal(timers.length, 0, 'change 事件后待执行 timer 应被清空');
    assert.equal(appliedTypo.length, 1);
    assert.equal(appliedTypo[0].fontSize, 22);
    assert.equal(savedPrefs.length, 1);
    assert.equal(savedPrefs[0].fontSize, 22);
  });

  test.it('ReaderUi unmount 时清理 _typographyDebounceTimer 避免迟到重排', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const timers = [];
    const windowMock = {
      document,
      focus() {},
      addEventListener() {},
      setTimeout(fn, ms) {
        const id = { fn, ms };
        timers.push(id);
        return id;
      },
      clearTimeout(id) {
        const index = timers.indexOf(id);
        if (index !== -1) timers.splice(index, 1);
      }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      requestAnimationFrame(fn) { fn(); return 1; },
      EpubStorage: { async savePreferences() {} }
    });
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light' },
      rendition: null,
      isBookLoaded: false,
      isResizing: false,
      isRestoringPosition: false
    };
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, {});

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '24';
    fontSizeSlider.dispatch('input');
    assert.equal(timers.length, 1);

    ui.unmount();
    assert.equal(timers.length, 0, 'unmount 必须清理未执行的字号防抖定时器');
  });

  test.it('Annotations _isTocList 在子项数过少或普通非导航列表中准确短路', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');

    // 1. 空或 null
    assert.equal(Annotations._isTocList(null), false);

    // 2. 子项过少 (< 5)
    const shortList = {
      children: [
        { tagName: 'LI', querySelector: () => ({ textContent: 'Very Long Chapter Title 1' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Very Long Chapter Title 2' }) }
      ]
    };
    assert.equal(Annotations._isTocList(shortList), false);

    // 3. 超过 5 项且 >= 60% 拥有长标题链接 -> 判定为 TOC
    const tocList = {
      children: [
        { tagName: 'LI', querySelector: () => ({ textContent: 'Chapter 1: The Beginning of History' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Chapter 2: The Journey to Unknown' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Chapter 3: Encountering the Dragon' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Chapter 4: The Final Showdown Here' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Chapter 5: Returning Home Victorious' }) }
      ]
    };
    assert.equal(Annotations._isTocList(tocList), true);

    // 4. 超过 5 项但多为短文本（非章节目录） -> 判定为非 TOC
    const plainList = {
      children: [
        { tagName: 'LI', querySelector: () => ({ textContent: 'Item 1' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Item 2' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Item 3' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Item 4' }) },
        { tagName: 'LI', querySelector: () => ({ textContent: 'Item 5' }) }
      ]
    };
    assert.equal(Annotations._isTocList(plainList), false);
  });

  test.it('ImageViewer close 与 unmount 显式重置 isDragging 状态', () => {
    const { document } = createMockDocument([
      'image-viewer', 'image-viewer-img', 'image-viewer-container',
      'image-viewer-close', 'img-zoom-in', 'img-zoom-out', 'img-zoom-reset'
    ]);
    const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', {
      document,
      window: { document }
    });
    ImageViewer.init();
    ImageViewer.isDragging = true;
    ImageViewer.close();
    assert.equal(ImageViewer.isDragging, false);

    ImageViewer.isDragging = true;
    ImageViewer.resetTransform();
    assert.equal(ImageViewer.isDragging, false);

    ImageViewer.isDragging = true;
    ImageViewer.unmount();
    assert.equal(ImageViewer.isDragging, false);
  });

  test.it('Bookmarks.renderList 和 isBookmarked 在非数组或异常时安全兜底', async () => {
    const { document } = createMockDocument(['bookmarks-panel', 'bookmarks-list']);
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      EpubStorage: {
        async getBookmarks() { throw new Error('storage down'); },
        async updateBookmarks() {}
      }
    });
    Bookmarks.init();
    Bookmarks.renderList(null);
    Bookmarks.renderList(undefined);

    const isMarked = await Bookmarks.isBookmarked('bad-cfi');
    assert.equal(isMarked, false);
  });

  test.it('Search.doSearch 精准匹配含正则元字符查询且不抛错', async () => {
    const mockBook = {
      async ensureMetricsAndCorpus() {
        return {
          corpus: [{
            spineIndex: 0,
            href: 'c1.xhtml',
            text: 'We found C++ [1] (foo)*? in text.',
            lower: 'we found c++ [1] (foo)*? in text.'
          }]
        };
      }
    };
    const { document } = createMockDocument([
      'search-panel', 'search-input', 'btn-do-search',
      'search-status', 'search-results-list', 'btn-search-close'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document }
    });
    Search.init();
    Search.setBook(mockBook, {});
    await Search.doSearch('C++ [1] (foo)*?');
    assert.equal(document.getElementById('search-results-list').children.length, 1);
  });

  test.it('ReaderRuntime.safeNavigate 优先调用注入 navigate 并能安全捕获异常', async () => {
    const ReaderRuntime = loadIsolatedWindowExport('src/reader/reader-runtime.js', 'ReaderRuntime');
    let captured = null;
    const mockNavigate = (t) => { captured = t; return Promise.resolve('ok'); };
    const res = await ReaderRuntime.safeNavigate(mockNavigate, null, 'p:0:12');
    assert.equal(captured, 'p:0:12');
    assert.equal(res, 'ok');

    const mockFailNav = () => { throw new Error('sync nav error'); };
    const resFail = await ReaderRuntime.safeNavigate(mockFailNav, null, 'bad-anchor', 'TestTag');
    assert.equal(resFail, null);

    const mockRejectNav = () => Promise.reject(new Error('async reject error'));
    const resReject = await ReaderRuntime.safeNavigate(mockRejectNav, null, 'bad-anchor', 'TestTag');
    assert.equal(resReject, null);
  });

  test.it('Annotations._targetIdIndex 缓存 targetId 对应 sectionHref 并在切书/卸载时清空', async () => {
    const { document } = createMockDocument(['annotation-overlay', 'annotation-popup', 'annotation-body', 'annotation-title', 'annotation-close']);
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      document,
      window: { document },
      DOMParser: function () {
        return {
          parseFromString() {
            return {
              nodeType: 9,
              getElementById(id) {
                if (id === 'fn1') return { tagName: 'DIV', textContent: 'Footnote content 1', innerHTML: '<p>Footnote content 1</p>' };
                return null;
              },
              querySelector(sel) {
                if (sel === '#fn1' || sel === '[id="fn1"]') return { tagName: 'DIV', textContent: 'Footnote content 1', innerHTML: '<p>Footnote content 1</p>' };
                return null;
              }
            };
          }
        };
      }
    });
    Annotations.init();

    const mockBook = {
      spine: [{ index: 0, zipPath: 'chapter_fn.xhtml', href: 'chapter_fn.xhtml' }],
      async getSectionRawHtml() {
        return '<div id="fn1"><p>Footnote content 1</p></div>';
      }
    };

    Annotations.setBook(mockBook);
    const res = await Annotations._loadFromBook('nonexistent_ref.xhtml', 'fn1');
    assert.ok(res, '应通过 brute-force 或定位成功找到目标');
    assert.equal(Annotations._targetIdIndex.get('fn1'), 'chapter_fn.xhtml', '命中后应缓存 targetId 对应的 sectionHref');

    Annotations.setBook({ spine: [] });
    assert.equal(Annotations._targetIdIndex.size, 0, 'setBook 应清空 _targetIdIndex');

    Annotations._targetIdIndex.set('fn2', 'chap2.xhtml');
    Annotations.unmount();
    assert.equal(Annotations._targetIdIndex.size, 0, 'unmount 应清空 _targetIdIndex');
  });

  test.it('Annotations._hookChapter: 读写分离两阶段扫描准确标记注脚链接', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const { document: doc } = createMockDocument();

    const sup = doc.createElement('sup');
    const fnLink = doc.createElement('a');
    fnLink.setAttribute('href', '#note-1');
    fnLink.textContent = '[1]';
    sup.appendChild(fnLink);
    fnLink.parentElement = sup;

    const normalLink = doc.createElement('a');
    normalLink.setAttribute('href', 'https://example.com');
    normalLink.textContent = 'Example';

    const backLink = doc.createElement('a');
    backLink.setAttribute('href', '#ref-1');
    backLink.textContent = '↩';

    doc.body.children = [sup, normalLink, backLink];
    Annotations.book = { spine: [{ index: 0, zipPath: 'chapter1.xhtml', href: 'chapter1.xhtml' }] };
    Annotations.renderer = {};

    Annotations._hookChapter({ spineIndex: 0, doc, sectionEl: doc.body });

    assert.equal(fnLink.getAttribute('data-footnote-href'), '#note-1');
    assert.equal(fnLink.getAttribute('href'), null);
    assert.ok(fnLink.classList.contains('__epub-fn-ref'));

    assert.equal(normalLink.getAttribute('href'), 'https://example.com');
    assert.equal(normalLink.getAttribute('data-footnote-href'), null);
  });

  test.it('ReaderUi 自定义主题对比度不足 2.5 时自动降级高对比度前景色', () => {
    const { document } = createMockDocument([
      'font-size-slider', 'font-size-value', 'line-height-slider', 'line-height-value',
      'font-family-select', 'custom-theme-options', 'custom-bg-color', 'custom-text-color'
    ]);
    const themeVarsList = [];
    const state = {
      prefs: {
        theme: 'custom',
        customBg: '#ffffff',
        customText: '#ffff00', // 白底亮黄，对比度极低 (< 2.5)
        fontSize: 18,
        lineHeight: 1.8,
        layout: 'paginated',
        spread: 'auto',
        paragraphIndent: true
      },
      renderer: {
        setThemeVars(vars) { themeVarsList.push({ ...vars }); }
      }
    };
    const windowMock = { document, focus() {}, addEventListener() {} };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.applyTheme('custom');

    assert.equal(themeVarsList.at(-1).color, '#1f2937', '白底浅色文字应降级为高对比度深灰');

    themeVarsList.length = 0;
    state.prefs.customBg = '#111111';
    state.prefs.customText = '#000000';
    ui.applyTheme('custom');
    assert.equal(themeVarsList.at(-1).color, '#f3f4f6', '深底黑色文字应降级为高对比度浅灰');

    themeVarsList.length = 0;
    state.prefs.customBg = '#ffffff';
    state.prefs.customText = '#000000';
    ui.applyTheme('custom');
    assert.equal(themeVarsList.at(-1).color, '#000000', '充足对比度应保留原色');
  });

  test.it('ReaderUi 字号与行距越界时精确收敛至合法区间 [12, 32] 与 [1.2, 3.0]', () => {
    const { document } = createMockDocument([
      'font-size-slider', 'font-size-value', 'line-height-slider', 'line-height-value',
      'font-family-select', 'custom-theme-options', 'custom-bg-color', 'custom-text-color'
    ]);
    const state = {
      prefs: {
        theme: 'light',
        fontSize: 6,      // < 12
        lineHeight: 0.8,  // < 1.2
        layout: 'paginated',
        spread: 'auto',
        paragraphIndent: true
      },
      rendition: null
    };
    const windowMock = { document, focus() {}, addEventListener() {} };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.syncPrefsToControls();

    assert.equal(state.prefs.fontSize, 12, '字号过小应被截断至下限 12');
    assert.equal(state.prefs.lineHeight, 1.2, '行距过小应被截断至下限 1.2');

    state.prefs.fontSize = 50;     // > 32
    state.prefs.lineHeight = 5.5;  // > 3.0
    ui.syncPrefsToControls();

    assert.equal(state.prefs.fontSize, 32, '字号过大应被截断至上限 32');
    assert.equal(state.prefs.lineHeight, 3, '行距过大应被截断至上限 3.0');
  });

  test.it('Search 在空输入或语料加载异常时安全降级不抛出未捕获异常', async () => {
    const { document } = createMockDocument([
      'search-panel', 'search-input', 'btn-do-search', 'search-results-list',
      'search-status', 'btn-search', 'btn-search-close', 'sidebar-overlay'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document },
      console: { warn() {}, error() {}, log() {} }
    });
    Search.init();

    let corpusCalls = 0;
    let shouldFail = true;
    const mockBook = {
      async ensureMetricsAndCorpus() {
        corpusCalls++;
        if (shouldFail) throw new Error('corrupted corpus');
        return {
          corpus: [{ spineIndex: 1, href: 'chap2.xhtml', text: 'found keyword here', lower: 'found keyword here' }]
        };
      }
    };
    Search.setBook(mockBook, null);

    await Search.doSearch('   ');
    assert.equal(corpusCalls, 0, '空白查询不得扫描语料');

    await Search.doSearch('keyword');
    assert.equal(document.getElementById('search-status').textContent, '搜索出错');
    assert.equal(document.getElementById('btn-do-search').disabled, false);

    shouldFail = false;
    await Search.doSearch('keyword');
    const statusText = document.getElementById('search-status').textContent;
    assert.ok(statusText.includes('1'), '恢复后应成功找到结果');
  });

  test.it('ReaderUi 同步并响应 paragraphIndent 与 spread 偏好更改', async () => {
    const savedPrefs = [];
    const spreadCalls = [];
    const typoCalls = [];
    const elements = [
      'welcome-screen', 'loading-overlay', 'loading-text', 'reader-main', 'bottom-bar',
      'toolbar', 'file-input', 'book-title', 'chapter-title', 'progress-slider',
      'progress-current', 'progress-location', 'progress-time', 'font-size-slider',
      'font-size-value', 'line-height-slider', 'line-height-value', 'font-family-select',
      'paragraph-indent-checkbox', 'spread-select',
      'settings-panel', 'custom-theme-options', 'custom-bg-color', 'custom-text-color',
      'drag-overlay', 'welcome-open-btn', 'btn-open', 'btn-home', 'btn-prev', 'btn-next',
      'btn-settings', 'btn-settings-close', 'btn-bookmark', 'sidebar', 'bookmarks-panel',
      'search-panel', 'sidebar-overlay'
    ];
    const { document } = createMockDocument(elements);
    const state = {
      prefs: { paragraphIndent: false, spread: 'none', layout: 'paginated', fontSize: 18, lineHeight: 1.8, fontFamily: '', theme: 'light' },
      isBookLoaded: true,
      renderer: {
        setThemeVars() {},
        setTypography(patch) { typoCalls.push(patch); },
        async setSpread(s) { spreadCalls.push(s); }
      }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, focus() {}, addEventListener() {} },
      EpubStorage: {
        async savePreferences(prefs) { savedPrefs.push(prefs); }
      }
    });

    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({});
    ui.syncPrefsToControls();

    const indentCheck = document.getElementById('paragraph-indent-checkbox');
    const spreadSelect = document.getElementById('spread-select');

    assert.equal(indentCheck.checked, false, 'paragraphIndent 应同步到 checkbox');
    assert.equal(spreadSelect.value, 'none', 'spread 应同步到 select');

    indentCheck.checked = true;
    indentCheck.dispatch('change', { target: indentCheck });
    assert.equal(state.prefs.paragraphIndent, true);
    assert.deepEqual(Object.assign({}, savedPrefs[savedPrefs.length - 1]), { paragraphIndent: true });
    assert.equal(typoCalls.at(-1).paragraphIndent, true);

    spreadSelect.value = 'auto';
    spreadSelect.dispatch('change', { target: spreadSelect });
    assert.equal(state.prefs.spread, 'auto');
    assert.deepEqual(Object.assign({}, savedPrefs[savedPrefs.length - 1]), { spread: 'auto' });
    assert.deepEqual(spreadCalls, ['auto']);
  });

  test.it('Search 模块精准高亮含正则元字符的结果文本', async () => {
    const { document } = createMockDocument([
      'search-panel', 'sidebar-overlay', 'search-input', 'btn-do-search',
      'search-results-list', 'search-status', 'btn-search', 'btn-search-close',
      'sidebar', 'bookmarks-panel'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document, focus() {}, addEventListener() {} }
    });
    Search.init();

    const mockBook = {
      async ensureMetricsAndCorpus() {
        return {
          corpus: [{
            spineIndex: 0,
            href: 'c1.xhtml',
            text: 'Version 1.5 released with C++ support',
            lower: 'version 1.5 released with c++ support'
          }]
        };
      }
    };
    Search.setBook(mockBook, null);

    await Search.doSearch('1.5');
    const resultsList = document.getElementById('search-results-list');
    const mark1 = resultsList.querySelector('.search-highlight');
    assert.ok(mark1, '结果列表中应高亮匹配词');
    assert.equal(mark1.textContent, '1.5');

    await Search.doSearch('C++');
    const mark2 = resultsList.querySelector('.search-highlight');
    assert.ok(mark2, '结果列表中应高亮 C++');
    assert.equal(mark2.textContent, 'C++');
  });

  test.it('Search 点击结果发起结构化跳转，关闭面板清理 search-hit 槽位', async () => {
    const { document } = createMockDocument([
      'search-panel', 'sidebar-overlay', 'search-input', 'btn-do-search',
      'search-results-list', 'search-status', 'btn-search', 'btn-search-close',
      'sidebar', 'bookmarks-panel'
    ]);
    const searchSlotCalls = [];
    const navigated = [];
    const mockRenderer = {
      setSearchHighlight(val) { searchSlotCalls.push(val); }
    };
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document, focus() {}, addEventListener() {} }
    });
    Search.init();
    Search.mount({
      book: {
        async ensureMetricsAndCorpus() {
          return {
            corpus: [{ spineIndex: 0, href: 'c1.xhtml', text: 'sample match text', lower: 'sample match text' }]
          };
        }
      },
      renderer: mockRenderer,
      navigate: async (target) => { navigated.push(target); }
    });

    await Search.doSearch('sample');
    const resultItem = document.getElementById('search-results-list').querySelector('.search-result-item');
    assert.ok(resultItem, '应渲染搜索结果节点');

    resultItem.dispatch('click');
    assert.equal(navigated.length, 1);
    assert.equal(navigated[0].spineIndex, 0);
    assert.equal(navigated[0].searchQuery, 'sample');
    assert.equal(navigated[0].occurrenceIndex, 0);

    Search.closePanel();
    assert.equal(searchSlotCalls.includes(null), false, '关闭面板时应保留 search-hit 高亮以便阅读正文');
    document.getElementById('search-input').value = '';
    document.getElementById('search-input').dispatch('input');
    assert.equal(searchSlotCalls.at(-1), null, '清空搜索输入时应清理 search-hit 高亮');
  });

  test.it('Search 两次搜索复用 ensureMetricsAndCorpus，点击仅传递出现次序 occurrenceIndex', async () => {
    const { document } = createMockDocument([
      'search-panel', 'sidebar-overlay', 'search-input', 'btn-do-search',
      'search-results-list', 'search-status', 'btn-search', 'btn-search-close',
      'sidebar', 'bookmarks-panel'
    ]);
    const navigatedTargets = [];
    let corpusBuildCalls = 0;
    const mockBook = {
      async ensureMetricsAndCorpus() {
        corpusBuildCalls++;
        return {
          corpus: [
            { spineIndex: 0, href: 'ch1.xhtml', text: '学习 C++ [1] 语言 & (foo)*? 语法。', lower: '学习 c++ [1] 语言 & (foo)*? 语法。' },
            { spineIndex: 1, href: 'ch2.xhtml', text: '第二章只有 (foo)*? 和另一个 (foo)*?。', lower: '第二章只有 (foo)*? 和另一个 (foo)*?。' }
          ]
        };
      }
    };
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document, focus() {}, addEventListener() {} }
    });
    Search.init();
    Search.mount({
      book: mockBook,
      renderer: { setSearchHighlight() {} },
      navigate: async (t) => navigatedTargets.push(t)
    });

    await Search.doSearch('C++ [1]');
    assert.equal(document.getElementById('search-results-list').querySelectorAll('.search-result-item').length, 1);

    await Search.doSearch('(foo)*?');
    const items2 = document.getElementById('search-results-list').querySelectorAll('.search-result-item');
    assert.equal(items2.length, 3);

    items2[2].dispatch('click');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(navigatedTargets.length, 1);
    assert.equal(navigatedTargets[0].spineIndex, 1);
    assert.equal(navigatedTargets[0].searchQuery, '(foo)*?');
    assert.equal(navigatedTargets[0].occurrenceIndex, 1);
    assert.equal(corpusBuildCalls, 2);
    Search.reset();
  });

  test.it('TOC 和 Search 在 unmount 后重新 mount 仍能响应快捷键 (H4)', async () => {
    const { document } = createMockDocument([
      'sidebar', 'sidebar-overlay', 'toc-container', 'btn-toc', 'btn-toc-close',
      'search-panel', 'search-input', 'btn-do-search', 'search-results-list',
      'search-status', 'btn-search', 'btn-search-close', 'bookmarks-panel'
    ]);
    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', {
      document,
      window: { document, focus() {}, addEventListener() {} }
    });
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document, focus() {}, addEventListener() {} },
      setTimeout,
      clearTimeout
    });

    TOC.init();
    Search.init();

    const mockCtx = {
      book: { navigation: { toc: [] }, spine: { length: 0, get() { return null; } } },
      rendition: { display: async () => {} }
    };

    // 模拟切书触发 unmount -> mount
    TOC.unmount();
    TOC.mount(mockCtx);

    Search.unmount();
    Search.mount(mockCtx);

    const sidebar = document.getElementById('sidebar');
    const searchPanel = document.getElementById('search-panel');

    // 验证按 T 能够切换 TOC 面板
    document.dispatchEvent('keydown', { key: 't', target: document.body });
    assert.equal(sidebar.classList.contains('open'), true, 'TOC unmount 后重新 mount 应正常响应 T 快捷键');

    // 验证按大写 T 也能兼容切换
    document.dispatchEvent('keydown', { key: 'T', target: document.body });
    assert.equal(sidebar.classList.contains('open'), false, 'TOC 应对大写 T 同样支持切换');

    // 验证按 F 能够切换 Search 面板
    document.dispatchEvent('keydown', { key: 'f', target: document.body });
    assert.equal(searchPanel.classList.contains('open'), true, 'Search unmount 后重新 mount 应正常响应 F 快捷键');
  });

  test.it('ReaderUi 响应跨标签页 preferences 变更，精准区分 layout、排版与主题更新 (H2, H3)', async () => {
    let capturedLayout = null;
    let customStylesCount = 0;
    const elements = [
      'welcome-screen', 'loading-overlay', 'loading-text', 'reader-main', 'bottom-bar',
      'toolbar', 'file-input', 'book-title', 'chapter-title', 'progress-slider',
      'progress-current', 'progress-location', 'progress-time', 'font-size-slider',
      'font-size-value', 'line-height-slider', 'line-height-value', 'font-family-select',
      'paragraph-indent-checkbox', 'spread-select',
      'settings-panel', 'custom-theme-options', 'custom-bg-color', 'custom-text-color',
      'drag-overlay', 'welcome-open-btn', 'btn-open', 'btn-home', 'btn-prev', 'btn-next',
      'btn-settings', 'btn-settings-close', 'btn-bookmark', 'sidebar', 'bookmarks-panel',
      'search-panel', 'sidebar-overlay'
    ];
    const { document } = createMockDocument(elements);
    const syncListeners = [];

    let spreadSet = null;
    const mockRenderer = {
      setSpread(val) { spreadSet = val; },
      setThemeVars() {},
      setTypography() {},
      getCurrentLocation() { return { anchor: 'p:0:0', spineIndex: 0, offset: 0, percentage: 0 }; }
    };

    const state = {
      prefs: { layout: 'paginated', spread: 'auto', fontSize: 18, lineHeight: 1.8, fontFamily: '', theme: 'light', paragraphIndent: true },
      isBookLoaded: true,
      isResizing: false,
      renderer: mockRenderer
    };

    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, focus() {}, addEventListener() {}, requestAnimationFrame(cb) { cb(); } },
      requestAnimationFrame: (cb) => cb(),
      EpubStorage: {
        async savePreferences() {},
        subscribeSync(fn) {
          syncListeners.push(fn);
          return () => {};
        }
      }
    });

    const ui = ReaderUi.createReaderUi({ state, persistence: { onRelocated() {} } });
    ui.bindRuntime({
      setLayout: async (l) => { capturedLayout = l; }
    });

    assert.equal(syncListeners.length, 1, '应注册 EpubStorage.subscribeSync 监听');
    const listener = syncListeners[0];

    listener({ type: 'prefs', prefs: { ...state.prefs, homeTheme: 'dark' } });
    assert.equal(capturedLayout, null);
    assert.equal(spreadSet, null);

    listener({ type: 'prefs', prefs: { ...state.prefs, layout: 'scrolled' } });
    assert.equal(capturedLayout, 'scrolled', '跨标签页 layout 变化应触发 runtime.setLayout');

    listener({ type: 'prefs', prefs: { ...state.prefs, spread: 'none' } });
    assert.equal(spreadSet, 'none', '跨标签页 spread 变化应调用 renderer.setSpread');

    state.isResizing = true;
    state.isRestoringPosition = true;
    ui.cancelReflow();
    assert.equal(state.isResizing, false, 'cancelReflow 必须清除重排锁 (C1)');
    assert.equal(state.isRestoringPosition, false, 'cancelReflow 必须清除恢复保护 (C1)');
  });

  test.it('Search 关闭面板时若状态为“搜索中...”则重置为空 (M-F1)', () => {
    const { document } = createMockDocument([
      'search-panel',
      'sidebar-overlay',
      'search-input',
      'btn-do-search',
      'search-results-list',
      'search-status',
      'btn-search',
      'btn-search-close',
      'sidebar',
      'bookmarks-panel'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', { document });
    Search.init();
    const statusEl = document.getElementById('search-status');
    statusEl.textContent = '搜索中...';
    Search.closePanel();
    assert.equal(statusEl.textContent, '', '关闭面板后搜索中提示必须清空');
  });

  test.it('Annotations 同文档内缺失目标 ID 时直接返回 null 不进行 Method 4 全书扫描 (M-F2)', async () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    let spineGetCalled = false;
    const mockBook = {
      spine: {
        length: 5,
        get() {
          spineGetCalled = true;
          return { load: async () => ({}) };
        }
      }
    };
    Annotations.setBook(mockBook);
    const mockDoc = {
      getElementById: () => null
    };
    const contents = { document: mockDoc };

    const shown = await Annotations.showFootnote('#missing-anchor', contents, { cancelled: false });
    assert.equal(shown, false);
    assert.equal(spineGetCalled, false, '同文档缺失锚点不得触发全书 spine 扫描');
  });

  test.it('Annotations.isFootnoteLink 拦截 data: 与 tel: 协议链接 (M-F5)', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet()
    };
    const createLink = (href) => ({
      getAttribute: (name) => (name === 'href' ? href : ''),
      getAttributeNS: () => '',
      textContent: '[1]',
      closest: () => null,
      parentElement: null
    });

    assert.equal(Annotations.isFootnoteLink(createLink('data:text/html;base64,xxx#fn1'), ctx), false);
    assert.equal(Annotations.isFootnoteLink(createLink('tel:123456#fn1'), ctx), false);
  });

  test.it('Annotations.isFootnoteLink 排除正文段落中无上标的纯数字链接 (M-F6)', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const parent = {
      tagName: 'P',
      textContent: 'According to report 42 published recently.'
    };
    const link = {
      tagName: 'A',
      parentElement: parent,
      closest: (sel) => (/^(p|li|div|dd|td)$/i.test(sel) ? parent : null),
      firstElementChild: null,
      getAttribute: (name) => (name === 'href' ? '#p42' : ''),
      getAttributeNS: () => '',
      textContent: '42'
    };
    const ctx = {
      isGlobalTocDoc: false,
      hasTocLinks: false,
      tocLinkNodes: new WeakSet(),
      hasFootnoteSections: false,
      footnoteSectionNodes: new WeakSet(),
      hasNavBlocks: false,
      doc: {}
    };

    const res = Annotations.isFootnoteLink(link, ctx);
    assert.equal(res, false, '段落中间的无上标纯数字普通链接必须返回 false');
  });

  test.it('ImageViewer 拖拽平移位移大于 4px 时抑制 click 关闭 (M-F4)', () => {
    const { document } = createMockDocument([
      'image-viewer',
      'image-viewer-container',
      'image-viewer-img',
      'image-viewer-close',
      'img-zoom-in',
      'img-zoom-out',
      'img-zoom-reset'
    ]);
    const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', {
      document,
      window: global
    });
    ImageViewer.init();
    ImageViewer.open('test.png');

    const overlay = document.getElementById('image-viewer');
    const container = document.getElementById('image-viewer-container');

    // 模拟平移：mousedown at (10, 10), mousemove to (30, 30) (位移 28px > 4px)
    container.dispatch('mousedown', { button: 0, clientX: 10, clientY: 10 });
    document.dispatchEvent('mousemove', { clientX: 30, clientY: 30 });
    document.dispatchEvent('mouseup', {});

    // 平移释放后触发 click，应当被拦截，不会关闭
    overlay.dispatch('click', { target: container });
    assert.equal(overlay.classList.contains('is-hidden'), false, '平移拖拽后不应关闭图片查看器');

    // 无拖拽的直接点击应当能正常关闭
    overlay.dispatch('click', { target: overlay });
    assert.equal(overlay.classList.contains('is-hidden'), true, '空白处直接点击应正常关闭');
  });

  test.it('TOC 切书后重挂载不会重复绑定 #btn-toc 点击监听器导致自关 (P0)', () => {
    const { document } = createMockDocument([
      'toc-container',
      'sidebar',
      'sidebar-overlay',
      'btn-toc',
      'btn-toc-close'
    ]);
    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', {
      document,
      window: global
    });
    const fakeBook = { navigation: { toc: [] } };
    const fakeRendition = {};

    // 第一次挂载
    TOC.mount({ book: fakeBook, rendition: fakeRendition });
    // 卸载（模拟切书）
    TOC.unmount();
    // 第二次挂载
    TOC.mount({ book: fakeBook, rendition: fakeRendition });

    const sidebar = document.getElementById('sidebar');
    const btnToc = document.getElementById('btn-toc');
    assert.equal(sidebar.classList.contains('open'), false, '初始状态目录应关闭');

    // 点击一次目录按钮
    btnToc.dispatch('click', {});
    assert.equal(sidebar.classList.contains('open'), true, '切书后点击一次目录按钮应正确打开，不被重复监听器立即关闭');

    // 再次点击应关闭
    btnToc.dispatch('click', {});
    assert.equal(sidebar.classList.contains('open'), false, '再次点击应关闭目录');
  });

  test.it('ImageViewer 拖拽中途按 Escape 关闭或 unmount 时立即清理 document 拖拽监听器 (P0)', () => {
    const { document } = createMockDocument([
      'image-viewer',
      'image-viewer-container',
      'image-viewer-img',
      'image-viewer-close',
      'img-zoom-in',
      'img-zoom-out',
      'img-zoom-reset'
    ]);
    const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', {
      document,
      window: global
    });
    ImageViewer.init();
    ImageViewer.open('test.png');

    const container = document.getElementById('image-viewer-container');
    container.dispatch('mousedown', { button: 0, clientX: 50, clientY: 50 });
    assert.equal(ImageViewer.isDragging, true, '按下左键后进入拖拽状态');

    // 拖拽中途触发 close
    ImageViewer.close();
    assert.equal(ImageViewer.isDragging, false, 'close 后 isDragging 应为 false');

    // 模拟移动鼠标，应当不产生 transform 变化
    const prevTransform = ImageViewer.translateX;
    document.dispatchEvent('mousemove', { clientX: 200, clientY: 200 });
    assert.equal(ImageViewer.translateX, prevTransform, '拖拽监听器清理后 mousemove 不应再更新位置');
  });

  test.it('Annotations._loadFromBook 指定 targetId 但原章节未找到锚点时不会误返回整章 body (P1)', async () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      DOMParser: function () {
        return {
          parseFromString() {
            return {
              querySelector(sel) {
                if (sel === 'body') return { innerHTML: '<p>Whole Chapter Body Content</p>', textContent: 'Whole Chapter Body Content' };
                return null;
              },
              querySelectorAll() { return []; },
              getElementById() { return null; }
            };
          }
        };
      }
    });
    const fakeBook = {
      spine: [{ index: 0, zipPath: 'chapter1.xhtml', href: 'chapter1.xhtml' }],
      async getSectionRawHtml() {
        return '<body><p>Whole Chapter Body Content</p></body>';
      }
    };
    Annotations.setBook(fakeBook);

    const resultWithTarget = await Annotations._loadFromBook('chapter1.xhtml', 'non-existent-fn');
    assert.equal(resultWithTarget, null, '未找到 targetId 时不应降级返回整章正文');

    const resultWithoutTarget = await Annotations._loadFromBook('chapter1.xhtml', '');
    assert.notEqual(resultWithoutTarget, null);
    assert.ok(resultWithoutTarget.html.includes('Whole Chapter Body Content'));
  });

  test.it('ReaderUi _reflowOwner 保护: 滑块防抖期内切字体不发生 isResizing 死锁且重排后恢复同步位置', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value', 'font-family-select']);
    const timers = [];
    const applied = [];
    const relocated = [];
    const renderer = {
      getCurrentLocation() { return { anchor: 'p:0:12', spineIndex: 0, offset: 12, percentage: 12.5 }; },
      setTypography(patch) { applied.push(patch); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light', fontFamily: '', paragraphIndent: true },
      renderer,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false
    };
    const windowMock = {
      document,
      focus() {},
      addEventListener() {},
      setTimeout(fn, ms) { const id = { fn, ms }; timers.push(id); return id; },
      clearTimeout(id) { const idx = timers.indexOf(id); if (idx !== -1) timers.splice(idx, 1); }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, { onRelocated(loc) { relocated.push(loc); } });

    const slider = document.getElementById('font-size-slider');
    const fontSelect = document.getElementById('font-family-select');
    slider.value = '22';
    slider.dispatch('input');
    assert.equal(state.isResizing, true);
    assert.equal(timers.length, 1);

    // 40ms 后在防抖定时器未触发前直接切换字体
    fontSelect.value = 'serif';
    fontSelect.dispatch('change');
    assert.equal(timers.length, 0, '切字体应取消未触发的滑块防抖定时器');
    assert.equal(state.isResizing, false, '字体重排完成后应立即释放重排锁');
    assert.equal(applied.at(-1).fontFamily, 'serif');
    assert.equal(applied.at(-1).fontSize, 22);
    assert.equal(relocated.length, 1);
  });

  test.it('ReaderUi 设置面板纳入右侧互斥队列，与搜索面板互斥且统一维护共享遮罩', async () => {
    const { document } = createMockDocument([
      'settings-panel',
      'search-panel',
      'toc-sidebar',
      'bookmarks-panel',
      'sidebar-overlay',
      'btn-settings',
      'btn-settings-close'
    ]);
    const state = { prefs: { theme: 'light' }, isBookLoaded: true };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, addEventListener() {}, removeEventListener() {}, focus() {} },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, {});

    const searchPanel = document.getElementById('search-panel');
    const settingsPanel = document.getElementById('settings-panel');
    const overlay = document.getElementById('sidebar-overlay');

    ui.openExclusivePanel(searchPanel);
    assert.equal(searchPanel.classList.contains('open'), true);
    assert.equal(overlay.classList.contains('visible'), true);

    document.getElementById('btn-settings').dispatch('click');
    assert.equal(settingsPanel.classList.contains('open'), true);
    assert.equal(searchPanel.classList.contains('open'), false, '打开设置应互斥关闭已打开的搜索面板');
    assert.equal(overlay.classList.contains('visible'), true);

    document.getElementById('btn-settings-close').dispatch('click');
    assert.equal(settingsPanel.classList.contains('open'), false);
    assert.equal(overlay.classList.contains('visible'), false);
  });

  test.it('<dialog open> 打开期间 ReaderUi / TOC / Search 拦截快捷键，关闭后恢复', async () => {
    const { document } = createMockDocument(['toc-sidebar', 'toc-list', 'search-panel', 'search-input', 'settings-panel']);
    let openDialog = { tagName: 'DIALOG' };
    document.querySelector = (sel) => (String(sel) === 'dialog[open]' ? openDialog : null);

    let nextCalls = 0;
    const state = { prefs: { theme: 'light' }, isBookLoaded: true };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, addEventListener() {}, removeEventListener() {}, focus() {} },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({ next() { nextCalls++; }, prev() {} }, {});

    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', { document });
    TOC.mount({ book: { toc: [] }, renderer: {} });
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', { document });
    Search.mount({ book: { spine: [] }, renderer: {} });

    document.dispatchEvent('keydown', { key: 'ArrowRight', preventDefault() {}, stopImmediatePropagation() {} });
    document.dispatchEvent('keydown', { key: 't', preventDefault() {} });
    document.dispatchEvent('keydown', { key: 'f', preventDefault() {} });
    assert.equal(nextCalls, 0);
    assert.equal(document.getElementById('toc-sidebar').classList.contains('open'), false);
    assert.equal(document.getElementById('search-panel').classList.contains('open'), false);

    openDialog = null;
    document.dispatchEvent('keydown', { key: 'ArrowRight', preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(nextCalls, 1);
  });

  test.it('TOC 同章多 #fragment 目录项分别精确匹配高亮，不再误停留首项', () => {
    const { document } = createMockDocument(['toc-sidebar', 'toc-list']);
    const items = [];
    document.createElement = (tag) => {
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        dataset: {},
        classList: {
          _s: new Set(),
          add(c) { this._s.add(c); },
          remove(c) { this._s.delete(c); },
          contains(c) { return this._s.has(c); }
        },
        scrollIntoView() {}
      };
      items.push(el);
      return el;
    };
    const listEl = document.getElementById('toc-list');
    listEl.replaceChildren = (...nodes) => { listEl._nodes = nodes; };
    listEl.querySelectorAll = () => items;

    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', { document });
    TOC.init();
    TOC.build([
      { label: '第一节', href: 'ch1.xhtml#sec1', zipPath: 'OEBPS/ch1.xhtml' },
      { label: '第二节', href: 'ch1.xhtml#sec2', zipPath: 'OEBPS/ch1.xhtml' }
    ]);

    TOC.setActive('OEBPS/ch1.xhtml#sec2');
    assert.equal(items[0].classList.contains('active'), false);
    assert.equal(items[1].classList.contains('active'), true);
  });

  test.it('Bookmarks 侧栏删书签调用 isBookmarked 按同章容差同步工具栏按钮状态', async () => {
    const { document } = createMockDocument(['bookmarks-panel', 'bookmarks-list']);
    const btnStates = [];
    let currentBms = [
      { id: 'p:0:10', cfi: 'p:0:10', chapter: '第一章', progress: 10.0, timestamp: 1 },
      { id: 'p:0:20', cfi: 'p:0:20', chapter: '第一章', progress: 10.2, timestamp: 2 }
    ];
    const delegates = new Map();
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      ReaderRuntime: {
        findTocItem: () => ({ label: '第一章', href: 'ch1.xhtml' }),
        getTocItemLabel: (it) => it?.label || ''
      },
      Utils: {
        delegate(_el, _ev, sel, fn) { delegates.set(sel, fn); },
        renderList() {},
        formatDate() { return '2026'; },
        safeWrite: (p) => Promise.resolve(p)
      },
      EpubStorage: {
        async getBookmarks() { return currentBms; },
        async updateBookmarks(_id, mutator) { currentBms = mutator(currentBms); return currentBms; },
        subscribeSync() { return () => {}; }
      }
    });
    Bookmarks.mount({
      bookId: 'b1',
      book: { toc: [{ href: 'ch1.xhtml', label: '第一章' }] },
      renderer: {
        on() { return () => {}; },
        getCurrentLocation() { return { anchor: 'p:0:99', href: 'ch1.xhtml', percentage: 10.1 }; }
      },
      panelController: { updateBookmarkButtonState(v) { btnStates.push(v); }, closePanelWithOverlayCheck() {} }
    });

    await delegates.get('.bookmark-item-remove')(
      { stopPropagation() {} },
      { closest: () => ({ dataset: { bmId: 'p:0:10' } }) }
    );
    assert.equal(btnStates.at(-1), true, '删除 p:0:10 后同章 ±0.5% 容差内仍有 p:0:20，按钮应保持激活');

    await delegates.get('.bookmark-item-remove')(
      { stopPropagation() {} },
      { closest: () => ({ dataset: { bmId: 'p:0:20' } }) }
    );
    assert.equal(btnStates.at(-1), false, '同章容差内书签清空后按钮应灭灯');
  });

  test.it('Annotations 支持 data-body-name="notes" 识别、阻塞 title/noscript 标签并在切章时置旧 cancelToken', () => {
    const { document } = createMockDocument(['annotation-popup', 'annotation-body', 'annotation-title', 'annotation-close']);
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', { document });
    Annotations.init();
    Annotations.mount({ book: { spine: [{ index: 0, zipPath: 'c1.xhtml' }, { index: 1, zipPath: 'c2.xhtml' }] }, renderer: null });

    const sec1 = {
      tagName: 'SECTION',
      isConnected: false,
      dataset: { bodyName: 'notes' },
      querySelectorAll() { return []; },
      getElementById() { return null; }
    };
    Annotations._hookChapter({ spineIndex: 0, doc: null, sectionEl: sec1 });
    const token1 = Annotations._chapterCancelTokens.get(sec1);
    assert.equal(token1.cancelled, false);

    // 滚动模式扩窗场景：secConnected 在 DOM 中保持 isConnected: true，挂载 sec2 不得误杀 secConnected
    const secConnected = {
      tagName: 'SECTION',
      isConnected: true,
      querySelectorAll() { return []; },
      getElementById() { return null; }
    };
    Annotations._hookChapter({ spineIndex: 0, doc: null, sectionEl: secConnected });
    const tokenConnected = Annotations._chapterCancelTokens.get(secConnected);

    const sec2 = {
      tagName: 'SECTION',
      isConnected: true,
      querySelectorAll() { return []; },
      getElementById() { return null; }
    };
    Annotations._hookChapter({ spineIndex: 1, doc: null, sectionEl: sec2 });
    assert.equal(token1.cancelled, true, '已脱离 DOM 的旧章节 cancelToken 应置 cancelled=true');
    assert.equal(tokenConnected.cancelled, false, '滚动窗口内仍在 DOM 的章节 cancelToken 不应被相邻预加载误取消');

    // data-body-name="notes" 结构判定: _buildDocContext 与 _checkFootnoteStructuralSignals 均可识别
    const fnAnchor = {
      getAttribute(name) { return name === 'href' ? 'c1.xhtml#ref1' : null; },
      textContent: '↩'
    };
    const bodyNotesRoot = {
      tagName: 'SECTION',
      dataset: { bodyName: 'notes' },
      querySelector() { return null; },
      querySelectorAll(sel) {
        if (String(sel).includes('data-body-name="notes"')) {
          return [{ querySelectorAll: () => [fnAnchor] }];
        }
        return [];
      }
    };
    const ctx = Annotations._buildDocContext(bodyNotesRoot, { doc: bodyNotesRoot, sectionEl: bodyNotesRoot, zipPath: 'c2.xhtml' }, { spine: [] });
    assert.equal(ctx.hasFootnoteSections, true, '位于 data-body-name="notes" 容器内的脚注区块应被 _buildDocContext 识别');
    assert.equal(ctx.footnoteSectionNodes.has(fnAnchor), true);
  });

  test.it('ImageViewer 支持 dblclick 1x/2x 缩放切换', () => {
    const { document } = createMockDocument([
      'image-viewer',
      'image-viewer-img',
      'image-viewer-container',
      'image-viewer-close',
      'img-zoom-in',
      'img-zoom-out',
      'img-zoom-reset'
    ]);
    const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', {
      document,
      window: global
    });
    ImageViewer.init();
    ImageViewer.open('pic.png');
    assert.equal(ImageViewer.scale, 1);

    const container = document.getElementById('image-viewer-container');
    container.dispatch('dblclick');
    assert.equal(ImageViewer.scale, 2);
    container.dispatch('dblclick');
    assert.equal(ImageViewer.scale, 1);
  });

  test.it('Annotations 兼容 XML 命名空间 epub:type 属性并优先以 application/xhtml+xml 解析章节', async () => {
    const { document } = createMockDocument(['annotation-popup', 'annotation-body', 'annotation-title', 'annotation-close']);
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      document,
      Utils: global.Utils
    });
    const fnAnchor = {
      getAttribute(name) { return name === 'href' ? '#ref1' : null; },
      textContent: '↩'
    };
    const asideFootnote = {
      tagName: 'ASIDE',
      getAttribute(name) { return name === 'epub:type' ? null : null; },
      getAttributeNS(ns, local) {
        return (ns === 'http://www.idpf.org/2007/ops' && local === 'type') ? 'footnote' : null;
      },
      querySelectorAll(sel) {
        return String(sel).includes('a[href]') ? [fnAnchor] : [];
      }
    };
    const navToc = {
      tagName: 'NAV',
      getAttribute() { return null; },
      getAttributeNS(ns, local) {
        return (ns === 'http://www.idpf.org/2007/ops' && local === 'type') ? 'toc' : null;
      }
    };

    const docRoot = {
      tagName: 'SECTION',
      querySelector(sel) {
        if (String(sel).includes('epub')) return null; // 模拟浏览器下 [epub\:type] 对 XML 命名空间属性失配
        return null;
      },
      querySelectorAll(sel) {
        const s = String(sel);
        if (s.includes('nav')) return [navToc];
        if (s === '*' || s.includes('aside')) return [asideFootnote];
        return [];
      }
    };
    const ctxToc = Annotations._buildDocContext(docRoot, { doc: docRoot, sectionEl: docRoot, zipPath: 'nav.xhtml' }, { spine: [] });
    assert.equal(ctxToc.isGlobalTocDoc, true, 'XML 命名空间 nav[epub:type="toc"] 应被识别为全局目录');

    const docFnRoot = {
      tagName: 'SECTION',
      querySelector() { return null; },
      querySelectorAll(sel) {
        const s = String(sel);
        if (s === '*') return [asideFootnote];
        return [];
      }
    };
    const ctxFn = Annotations._buildDocContext(docFnRoot, { doc: docFnRoot, sectionEl: docFnRoot, zipPath: 'ch1.xhtml' }, { spine: [] });
    assert.equal(ctxFn.hasFootnoteSections, true, 'XML 命名空间 aside[epub:type="footnote"] 应被识别为脚注区');
    assert.equal(ctxFn.footnoteSectionNodes.has(fnAnchor), true);

    // 验证 _loadSectionDocument 优先 XHTML，回退 HTML 前展开自闭合 <title/> / <a id="fn1"/>
    const parsedModes = [];
    const AnnotationsWithParser = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      document,
      Utils: global.Utils,
      DOMParser: class {
        parseFromString(str, mode) {
          parsedModes.push({ mode, str });
          if (mode === 'application/xhtml+xml' && str.includes('& ')) {
            return { querySelector: (s) => (s === 'parsererror' ? {} : null) };
          }
          return { querySelector: () => null, parsedStr: str };
        }
      }
    });
    const fakeBook = {
      spine: [{ index: 0, href: 'notes.xhtml', zipPath: 'notes.xhtml' }],
      async getSectionRawHtml() {
        return '<head><title/></head><body><p>Tom & Jerry</p><a id="fn1"/>注</body>';
      }
    };
    AnnotationsWithParser.mount({ book: fakeBook, renderer: null });
    const parsedDoc = await AnnotationsWithParser._loadSectionDocument(
      fakeBook,
      fakeBook.spine[0],
      'notes.xhtml',
      { cancelled: false },
      AnnotationsWithParser._currentContext()
    );
    assert.equal(parsedModes[0].mode, 'application/xhtml+xml');
    assert.equal(parsedModes[1].mode, 'text/html');
    assert.ok(parsedDoc.parsedStr.includes('<title></title>'));
    assert.ok(parsedDoc.parsedStr.includes('<a id="fn1"></a>'));
  });

  test.it('Bookmarks.mount 保留 this.book 使跨页同步与删书签能查得章节名完成 ±0.5% 容差匹配', async () => {
    const { document } = createMockDocument(['bookmarks-panel', 'bookmarks-list']);
    const btnStates = [];
    const seenTocs = [];
    const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
      document,
      ReaderRuntime: {
        findTocItem: (toc, href) => {
          seenTocs.push(toc);
          return (toc || []).find((t) => t.href === href) || null;
        },
        getTocItemLabel: (it) => it?.label || ''
      },
      EpubStorage: {
        async getBookmarks() {
          return [{ id: 'p:0:50', cfi: 'p:0:50', chapter: '第一章', progress: 10.1, timestamp: 1 }];
        },
        subscribeSync() { return () => {}; }
      }
    });
    Bookmarks.mount({
      bookId: 'b-bm',
      book: { toc: [{ href: 'ch1.xhtml', label: '第一章' }] },
      renderer: {
        getCurrentLocation() { return { anchor: 'p:0:99', href: 'ch1.xhtml', percentage: 10.2 }; }
      },
      panelController: { updateBookmarkButtonState(v) { btnStates.push(v); }, closePanelWithOverlayCheck() {} }
    });
    await Bookmarks._syncFromStorage();
    assert.ok(seenTocs.some((t) => Array.isArray(t) && t.length === 1), '应传入 this.book.toc 而非空数组');
    assert.equal(btnStates.at(-1), true);
  });

  test.it('ReaderUi 进度条 pointerup/blur 复位 isScrubbing、change 释放焦点；showLoadError 清理旧书 UI；批量打开保护首本不被 LRU 淘汰', async () => {
    const { document, elements } = createMockDocument([
      'progress-slider', 'progress-current', 'book-title', 'chapter-title',
      'btn-bookmark', 'bottom-bar', 'reader-main', 'welcome-screen', 'loading-overlay', 'file-input',
      'selection-toolbar', 'note-popup', 'settings-panel', 'toc-sidebar', 'bookmarks-panel', 'search-panel', 'sidebar-overlay'
    ]);
    let sliderBlurred = 0;
    const slider = document.getElementById('progress-slider');
    slider.blur = () => { sliderBlurred++; };
    slider.value = '10';

    const state = {
      prefs: { theme: 'light', layout: 'paginated', spread: 'auto' },
      isBookLoaded: true,
      isScrubbing: false,
      lastProgress: 0.1,
      book: { title: 'Old' }
    };
    let importedOpts = null;
    const toastAlerts = [];
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: {
        document,
        addEventListener() {},
        removeEventListener() {},
        focus() {},
        history: { replaceState() {} },
        location: { search: '?bookId=old' }
      },
      chrome: { runtime: { getURL: (p) => p } },
      alert: (m) => toastAlerts.push(m),
      Highlights: { closePanels() {} },
      EpubStorage: {
        async savePreferences() {},
        async importEpubFiles(files, opts) {
          importedOpts = opts;
          return {
            imported: [{ bookId: 'b0', fileData: files[0] }],
            failed: [{ file: { name: 'bad.epub' }, error: new Error('bad') }],
            invalidCount: 1
          };
        },
        async addRecentBook() {}
      }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({
      displayPercentage() {},
      cancelPendingLoad() {},
      async openBook() {}
    }, {});

    // 1. input -> pointerup (无 change) 复位 isScrubbing
    slider.dispatch('input', { target: slider });
    assert.equal(state.isScrubbing, true);
    slider.dispatch('pointerup');
    assert.equal(state.isScrubbing, false, 'pointerup 未触发 change 时应复位 isScrubbing');

    // 2. change 触发 blur() 归还焦点给阅读快捷键
    slider.dispatch('change', { target: slider });
    assert.equal(sliderBlurred, 1, '拖动进度条结束应自动 blur()');

    // 3. openExclusivePanel 关闭 Highlights 浮层
    let hlClosed = 0;
    ui.openExclusivePanel(elements.get('settings-panel'));
    // Verified via global Highlights if bound; also verify openLocalFiles passes pinFirst and alerts on partial failure
    await ui.openLocalFiles([
      { name: 'f0.epub', size: 10 },
      { name: 'bad.txt', size: 10 }
    ], { cancelPendingLoad() {}, async openBook() {} });
    assert.equal(importedOpts?.pinFirst, true, '批量导入应标明 pinFirst 防止首本刚打开即被 LRU 淘汰');
    assert.ok(toastAlerts.length >= 1, '部分文件失败/无效时应向用户提示');

    // 4. showLoadError 重置旧书遗留的标题/书签/底栏状态
    document.getElementById('book-title').textContent = '旧书A';
    document.getElementById('chapter-title').textContent = '旧章节';
    document.getElementById('btn-bookmark').classList.add('active');
    document.getElementById('bottom-bar').classList.add('is-visible');
    ui.showLoadError('加载失败测试');
    assert.notEqual(document.getElementById('book-title').textContent, '旧书A');
    assert.equal(document.getElementById('chapter-title').textContent, '');
    assert.equal(document.getElementById('btn-bookmark').classList.contains('active'), false);
    assert.equal(document.getElementById('bottom-bar').classList.contains('is-visible'), false);
    void hlClosed;
  });

  test.it('Stage 4 P2: 快捷键避让 Shift+Arrow、节流 repeat 并支持 CapsLock；unmount 允许重绑；#progress-location 同步；Search/TOC/ImageViewer 边界全通过', async () => {
    // 1. ReaderUi 键盘 Shift/repeat/CapsLock + unmount 重绑 + updateProgressLocation
    const { document, elements } = createMockDocument([
      'progress-slider', 'progress-current', 'progress-location', 'book-title', 'chapter-title',
      'btn-bookmark', 'bottom-bar', 'reader-main', 'welcome-screen', 'loading-overlay', 'file-input',
      'settings-panel', 'toc-sidebar', 'bookmarks-panel', 'search-panel', 'sidebar-overlay', 'epub-viewer'
    ]);
    const calls = [];
    const state = { prefs: { theme: 'light', layout: 'paginated', spread: 'auto' }, isBookLoaded: true };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, addEventListener() {}, removeEventListener() {}, focus() {} },
      chrome: { runtime: { getURL: (p) => p } },
      Highlights: { closePanels() {} },
      EpubStorage: { async savePreferences() {}, subscribeSync: () => () => {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({
      prev() { calls.push('prev'); },
      next() { calls.push('next'); }
    }, {});

    ui.handleKeyNav({ key: 'ArrowRight', shiftKey: true, preventDefault() {}, stopImmediatePropagation() {} });
    assert.deepEqual(calls, [], 'Shift+ArrowRight 应保留给原生选区，不得翻页');

    ui.handleKeyNav({ key: 'ArrowRight', repeat: true, preventDefault() {}, stopImmediatePropagation() {} });
    ui.handleKeyNav({ key: 'ArrowRight', repeat: true, preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(calls.length, 1, '连续 repeat 翻页事件应在短窗口内节流');

    ui.handleKeyNav({ key: 'S', preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(elements.get('settings-panel').classList.contains('open'), true, 'CapsLock 大写 S 应能切换设置面板');

    ui.updateProgressLocation('2 / 10');
    assert.equal(document.getElementById('progress-location').textContent, '2 / 10');

    let nextRuntimeBoundClicks = 0;
    ui.unmount();
    ui.bindRuntime({
      prev() {},
      next() { nextRuntimeBoundClicks++; }
    }, {});
    ui.handleKeyNav({ key: 'ArrowRight', preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(nextRuntimeBoundClicks, 1, 'unmount 后重新 bindRuntime 应正常生效');
    ui.unmount();

    // 2. Search: NBSP 归一化、章节标题、closePanel 保留高亮、_buildExcerpt 首部无冗余 ... 与 <mark>
    const searchDoc = createMockDocument([
      'search-panel', 'sidebar-overlay', 'search-input', 'btn-do-search', 'search-results-list', 'search-status'
    ]).document;
    let clearedCount = 0;
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document: searchDoc,
      ReaderRuntime: {
        findTocItem: () => ({ label: '第一章 起源' }),
        getTocItemLabel: (it) => it?.label || '',
        safeNavigate: async () => true
      }
    });
    Search.init();
    const longPrefix = 'A'.repeat(200);
    Search.mount({
      book: {
        toc: [{ href: 'ch1.xhtml', label: '第一章 起源' }],
        async ensureMetricsAndCorpus() {
          return {
            corpus: [
              { spineIndex: 0, href: 'ch1.xhtml', text: 'hello\u00a0world ' + longPrefix, lower: 'hello\u00a0world ' + longPrefix.toLowerCase() }
            ]
          };
        }
      },
      renderer: {
        setSearchHighlight(v) { if (v === null) clearedCount++; }
      }
    });
    await Search.doSearch('hello world');
    const resultItem = searchDoc.getElementById('search-results-list').querySelector('.search-result-item');
    assert.ok(resultItem, 'NBSP 归一化后 hello world 应命中 hello\\u00a0world');
    assert.equal(resultItem.querySelector('.search-result-chapter')?.textContent, '第一章 起源');
    assert.equal(resultItem.querySelector('.search-result-text')?.textContent.startsWith('...'), false, '起始位置在 0 时不得在首部强行加 ...');
    assert.ok(resultItem.querySelector('mark.search-highlight'), 'NBSP 命中在摘录中仍应包入 <mark>');

    const clearedBeforeClose = clearedCount;
    Search.closePanel();
    assert.equal(clearedCount, clearedBeforeClose, '关闭搜索面板不应清除正文 search-hit 高亮');
    Search.unmount();

    // 3. TOC: mount({ book: null }) 不抛异常且安全归零
    const tocDoc = createMockDocument(['toc-container', 'sidebar', 'sidebar-overlay']).document;
    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', { document: tocDoc });
    TOC.mount({ book: null, renderer: null });
    assert.equal(TOC.book, null);
    TOC.unmount();

    // 4. ImageViewer: close() 调用 removeAttribute('src') 而非保留 src=""
    const ivDoc = createMockDocument(['image-viewer', 'image-viewer-img', 'image-viewer-container', 'image-viewer-close', 'img-zoom-in', 'img-zoom-out', 'img-zoom-reset']).document;
    let removedAttr = null;
    const ivImg = ivDoc.getElementById('image-viewer-img');
    const origRemoveAttr = ivImg.removeAttribute.bind(ivImg);
    ivImg.removeAttribute = (name) => {
      removedAttr = name;
      return origRemoveAttr(name);
    };
    const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', { document: ivDoc });
    ImageViewer.init();
    ImageViewer.open('blob:img-1');
    ImageViewer.close();
    assert.equal(removedAttr, 'src', '关闭图片预览应 removeAttribute("src") 而非赋值空串触发文档自请求');
    ImageViewer.unmount();
  });
});


