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
    ReaderState: global.ReaderState,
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
    const item = {
      async load() {
        await loadPromise;
        return {};
      },
      find() {
        return [];
      },
      unload() {}
    };
    const book = {
      load() {},
      spine: {
        length: 1,
        get() {
          return item;
        }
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
    Search.setBook({ spine: { length: 0 } }, {});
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
    const oldItem = {
      async load() {
        await new Promise((resolve) => { resolveOldLoad = resolve; });
      },
      find() {
        return [{ cfi: 'old-cfi', excerpt: '旧书关键词' }];
      },
      unload() {}
    };
    const oldBook = {
      load() {},
      spine: {
        length: 1,
        get() { return oldItem; }
      }
    };
    const newBook = {
      load() {},
      spine: {
        length: 0,
        get() { return null; }
      }
    };

    Search.init();
    Search.setBook(oldBook, { annotations: { remove() {}, highlight() {} }, display() {} });
    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();
    await Promise.resolve();

    assert.equal(document.getElementById('btn-do-search').disabled, true);
    assert.equal(typeof resolveOldLoad, 'function');

    Search.setBook(newBook, { annotations: { remove() {}, highlight() {} }, display() {} });
    resolveOldLoad();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(document.getElementById('btn-do-search').disabled, false);
    assert.equal(document.getElementById('search-results-list').children.length, 0);
    assert.equal(document.getElementById('search-status').textContent, '');
  });

  test.it('Search 切书时清理旧 rendition 上的搜索高亮', async () => {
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
    const removed = [];
    const oldRendition = {
      annotations: {
        highlight() {},
        remove(cfi, type) {
          removed.push({ owner: 'old', cfi, type });
        }
      },
      display() {}
    };
    const newRendition = {
      annotations: {
        highlight() {},
        remove(cfi, type) {
          removed.push({ owner: 'new', cfi, type });
        }
      },
      display() {}
    };
    const oldBook = {
      load() {},
      spine: {
        length: 1,
        get() {
          return {
            async load() {},
            find() {
              return [{ cfi: 'old-cfi', excerpt: '旧书关键词' }];
            },
            unload() {}
          };
        }
      }
    };

    Search.init();
    Search.setBook(oldBook, oldRendition);
    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const resultItem = document.getElementById('search-results-list').children[0];
    assert.ok(resultItem);
    resultItem.click();

    Search.setBook({ load() {}, spine: { length: 0, get() { return null; } } }, newRendition);

    assert.deepEqual(removed, [{ owner: 'old', cfi: 'old-cfi', type: 'highlight' }]);
  });

  test.it('Annotations 切书后仍可用 Escape 关闭弹窗', () => {
    const { document } = createMockDocument([
      'annotation-overlay',
      'annotation-popup',
      'annotation-body',
      'annotation-title',
      'annotation-close'
    ]);
    global.document = document;
    global.window = global;

    const Annotations = loadGlobalConst('src/reader/annotations.js', 'Annotations');
    Annotations.init();
    Annotations.mount({ book: {}, rendition: { hooks: { content: { register() {} } } } });
    Annotations.unmount();
    Annotations.mount({ book: {}, rendition: { hooks: { content: { register() {} } } } });

    const popup = document.getElementById('annotation-popup');
    const overlay = document.getElementById('annotation-overlay');
    popup.classList.add('is-visible');
    overlay.classList.add('is-visible');

    document.dispatchEvent('keydown', { key: 'Escape' });

    assert.equal(popup.classList.contains('is-visible'), false);
    assert.equal(overlay.classList.contains('is-visible'), false);
  });

  test.it('Annotations 同一个 rendition 不会重复注册 content hook', () => {
    const Annotations = loadGlobalConst('src/reader/annotations.js', 'Annotations');
    const callbacks = [];
    const rendition = {
      hooks: {
        content: {
          register(fn) {
            callbacks.push(fn);
          }
        }
      }
    };

    Annotations.hookRendition(rendition);
    Annotations.hookRendition(rendition);

    assert.equal(callbacks.length, 1);
  });

  test.it('Annotations 注释弹窗会移除主动内容、样式与书内属性', () => {
    const { document } = createMockDocument([
      'annotation-overlay',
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
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    let loadCount = 0;
    let unloadCount = 0;
    const loaded = {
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
    const section = {
      href: 'notes.xhtml',
      async load() {
        loadCount++;
        return loaded;
      },
      unload() {
        unloadCount++;
      }
    };
    const book = {
      load() {},
      spine: {
        length: 1,
        get(key) {
          return key === 'notes.xhtml' || key === 0 ? section : null;
        }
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
    assert.equal(unloadCount, 1);
  });

  test.it('Annotations 切书后清空跨文档注释缓存', async () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const loadCalls = [];
    const createBook = (label) => {
      const section = {
        href: 'notes.xhtml',
        async load() {
          loadCalls.push(label);
          return {
            getElementById(id) {
              if (id !== 'fn1') return null;
              return {
                tagName: 'DIV',
                textContent: `${label}注释正文`,
                innerHTML: `<p>${label}注释正文</p>`
              };
            },
            querySelector() {
              return null;
            }
          };
        },
        unload() {}
      };
      return {
        load() {},
        spine: {
          length: 1,
          get(key) {
            return key === 'notes.xhtml' || key === 0 ? section : null;
          }
        }
      };
    };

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
    const oldSection = {
      href: 'notes.xhtml',
      async load() {
        await new Promise((resolve) => { resolveOldLoad = resolve; });
        return {
          getElementById(id) {
            if (id !== 'fn1') return null;
            return {
              tagName: 'DIV',
              textContent: '旧书注释正文',
              innerHTML: '<p>旧书注释正文</p>'
            };
          }
        };
      },
      unload() {}
    };
    const oldBook = {
      load() {},
      spine: {
        length: 1,
        get(key) {
          return key === 'notes.xhtml' || key === 0 ? oldSection : null;
        }
      }
    };
    const newBook = {
      load() {},
      spine: {
        length: 0,
        get() { return null; }
      }
    };
    const createRendition = () => ({
      hooks: { content: { register() {} } },
      currentLocation() {
        return { start: { href: 'chapter.xhtml' } };
      }
    });
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      document,
      setTimeout: global.setTimeout
    });

    Annotations.init();
    Annotations.mount({ book: oldBook, rendition: createRendition() });
    const loadPromise = Annotations.showFootnote(
      'notes.xhtml#fn1',
      { document },
      { cancelled: false }
    );
    await Promise.resolve();
    assert.equal(typeof resolveOldLoad, 'function');

    Annotations.mount({ book: newBook, rendition: createRendition() });
    resolveOldLoad();
    await loadPromise;

    assert.equal(document.getElementById('annotation-popup').classList.contains('is-visible'), false);
    assert.equal(document.getElementById('annotation-body').innerHTML, '');
  });

  test.it('ImageViewer 同一个 rendition 不重复注册 hook，且补绑定当前 iframe 图片', () => {
    const ImageViewer = loadIsolatedConst('src/reader/image-viewer.js', 'ImageViewer');
    const callbacks = [];
    const imageListeners = [];
    const image = {
      tagName: 'IMG',
      src: 'blob:image',
      classList: { add() {} },
      addEventListener(type, fn) {
        if (type === 'click') imageListeners.push(fn);
      }
    };
    const doc = {
      querySelectorAll(selector) {
        return selector === 'img, image, svg image' ? [image] : [];
      }
    };
    const rendition = {
      hooks: {
        content: {
          register(fn) {
            callbacks.push(fn);
          }
        }
      },
      getContents() {
        return [{ document: doc }];
      }
    };

    ImageViewer.hookRendition(rendition);
    ImageViewer.hookRendition(rendition);

    assert.equal(callbacks.length, 1);
    assert.equal(imageListeners.length, 1);
  });

  test.it('ImageViewer 切换 rendition 后旧 iframe 图片点击不会打开查看器', () => {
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
    const imageListeners = [];
    const image = {
      tagName: 'IMG',
      src: 'blob:old-image',
      classList: { add() {} },
      addEventListener(type, fn) {
        if (type === 'click') imageListeners.push(fn);
      }
    };
    const oldDoc = {
      querySelectorAll(selector) {
        return selector === 'img, image, svg image' ? [image] : [];
      }
    };
    const createRendition = (doc) => ({
      hooks: {
        content: {
          register() {}
        }
      },
      getContents() {
        return doc ? [{ document: doc }] : [];
      }
    });
    const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', { document });

    ImageViewer.init();
    ImageViewer.hookRendition(createRendition(oldDoc));
    assert.equal(imageListeners.length, 1);

    imageListeners[0]({ preventDefault() {}, stopPropagation() {} });
    assert.equal(document.getElementById('image-viewer').classList.contains('is-hidden'), false);
    assert.equal(document.getElementById('image-viewer-img').src, 'blob:old-image');

    ImageViewer.close();
    ImageViewer.hookRendition(createRendition(null));
    imageListeners[0]({ preventDefault() {}, stopPropagation() {} });

    assert.equal(document.getElementById('image-viewer').classList.contains('is-hidden'), true);
    assert.equal(document.getElementById('image-viewer-img').src, '');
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
      ReaderState: {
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
    TOC.build({
      toc: [
        { label: '第一章', href: 'text/ch1.xhtml' },
        { label: '第十章', href: 'text/ch10.xhtml' }
      ]
    }, { display() {} });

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
      ReaderState: {
        getTocItemLabel(item) { return item?.label || ''; },
        isTocHrefMatch(cur, target) { return cur === target; }
      }
    };
    const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', context);
    TOC.init();
    TOC.build({
      toc: [
        { label: 'Item 1', href: 'p1.xhtml' },
        { label: 'Item 2', href: 'p2.xhtml' }
      ]
    }, { display() {} });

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
    const createRendition = () => ({
      annotations: { highlight() {}, remove() {} },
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
        book: { navigation: { toc: [{ label: '目录章节', href: 'toc.xhtml' }] } },
        rendition: createRendition(),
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
            return [{ cfi: 'bookmark-cfi', chapter: '书签章节', progress: 20, timestamp: 1 }];
          },
          async saveBookmarks() {}
        }
      });
      Bookmarks.init();
      Bookmarks.mount({ bookId: 'book-1', book: {}, rendition: createRendition(), navigate });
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
          load() {},
          spine: {
            length: 1,
            get() {
              return {
                async load() {},
                find() { return [{ cfi: 'search-cfi', excerpt: '搜索关键词' }]; },
                unload() {}
              };
            }
          }
        },
        rendition: createRendition(),
        navigate
      });
      document.getElementById('search-input').value = '关键词';
      document.getElementById('btn-do-search').click();
      await new Promise((resolve) => setImmediate(resolve));
      document.getElementById('search-results-list').children[0].click();
      await Promise.resolve();
    }

    assert.deepEqual(navigated, ['toc.xhtml', 'bookmark-cfi', 'search-cfi']);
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

    const items = [
      {
        async load() {},
        find() { return [{ cfi: 'epubcfi(/6/2)', excerpt: '第一处关键词' }]; },
        unload() {}
      },
      {
        async load() {},
        find() { return [{ cfi: 'epubcfi(/6/4)', excerpt: '第二处关键词' }]; },
        unload() {}
      }
    ];
    const book = {
      load() {},
      spine: {
        length: items.length,
        get(index) { return items[index]; }
      }
    };

    Search.setBook(book, { annotations: { remove() {}, highlight() {} }, display() {} });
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

    const manyResults = Array.from({ length: 1005 }, (_, index) => ({
      cfi: `epubcfi(/6/${index + 2})`,
      excerpt: `第 ${index + 1} 处关键词`
    }));
    const item = {
      async load() {},
      find() { return manyResults; },
      unload() {}
    };
    const book = {
      load() {},
      spine: {
        length: 1,
        get() { return item; }
      }
    };

    Search.init();
    Search.setBook(book, { annotations: { remove() {}, highlight() {} }, display() {} });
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

  test.it('ReaderUi 字体重排的旧 RAF 回调不会操作新书 rendition', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const frames = [];
    const oldDisplays = [];
    const newDisplays = [];
    const relocated = [];
    const oldRendition = {
      currentLocation() { return { start: { cfi: 'old-cfi' } }; },
      getContents() { return []; },
      display(cfi) { oldDisplays.push(cfi); return Promise.resolve(); }
    };
    const newRendition = {
      currentLocation() { return { start: { cfi: 'new-cfi' } }; },
      getContents() { return []; },
      display(cfi) { newDisplays.push(cfi); return Promise.resolve(); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light' },
      rendition: oldRendition,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false,
      currentStableCfi: 'old-cfi'
    };
    const windowMock = {
      document,
      focus() {},
      addEventListener() {}
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      requestAnimationFrame(fn) {
        frames.push(fn);
        return frames.length;
      },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, { onRelocated(location) { relocated.push(location); } });

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '20';
    fontSizeSlider.dispatch('input');
    assert.equal(state.isResizing, true);
    assert.equal(state.isRestoringPosition, true);

    state.rendition = newRendition;
    state.isResizing = false;
    state.isRestoringPosition = false;

    frames.shift()();
    frames.shift()?.();
    await Promise.resolve();

    assert.deepEqual(oldDisplays, []);
    assert.deepEqual(newDisplays, [], '旧书 CFI 不得显示到新 rendition');
    assert.deepEqual(relocated, []);
    assert.equal(state.isResizing, false);
    assert.equal(state.isRestoringPosition, false);
  });

  test.it('ReaderUi 当前书字体重排完成后恢复 CFI、释放锁并上报位置', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const displays = [];
    const relocated = [];
    const rendition = {
      currentLocation() { return { start: { cfi: 'font-cfi' } }; },
      getContents() { return []; },
      display(cfi) { displays.push(cfi); return Promise.resolve(); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light' },
      rendition,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false,
      currentStableCfi: 'font-cfi'
    };
    const windowMock = {
      document,
      focus() {},
      addEventListener() {}
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      requestAnimationFrame(fn) { fn(); return 1; },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, { onRelocated(location) { relocated.push(location.start.cfi); } });

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '20';
    fontSizeSlider.dispatch('input');
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(displays, ['font-cfi']);
    assert.deepEqual(relocated, ['font-cfi']);
    assert.equal(state.isResizing, false);
    assert.equal(state.isRestoringPosition, false);
  });

  test.it('ReaderUi 旧书 resize timer 不会操作新书 rendition', async () => {
    const { document } = createMockDocument([]);
    const timers = [];
    const resizeHandlers = [];
    const newCalls = [];
    const relocated = [];
    const oldRendition = {
      currentLocation() { return { start: { cfi: 'old-resize-cfi' } }; },
      resize() {},
      display() { return Promise.resolve(); }
    };
    const newRendition = {
      currentLocation() { return { start: { cfi: 'new-cfi' } }; },
      resize() { newCalls.push('resize'); },
      display(cfi) { newCalls.push(['display', cfi]); return Promise.resolve(); }
    };
    const state = {
      prefs: {},
      rendition: oldRendition,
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
      requestAnimationFrame(fn) { fn(); return 1; },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, { onRelocated(location) { relocated.push(location); } });

    resizeHandlers[0]();
    assert.equal(state.isResizing, true);

    state.rendition = newRendition;
    state.isResizing = false;
    await timers.shift()();

    assert.deepEqual(newCalls, []);
    assert.deepEqual(relocated, []);
    assert.equal(state.isResizing, false);
  });

  test.it('ReaderUi 当前书 resize 完成后恢复 CFI、释放锁并上报位置', async () => {
    const { document } = createMockDocument([]);
    const timers = [];
    const resizeHandlers = [];
    const calls = [];
    const relocated = [];
    let currentCfi = 'viewport-shifted-cfi';
    const rendition = {
      currentLocation() { return { start: { cfi: currentCfi } }; },
      resize() { calls.push('resize'); },
      display(cfi) {
        calls.push(['display', cfi]);
        currentCfi = 'restored-cfi';
        return Promise.resolve();
      }
    };
    const state = {
      prefs: {},
      rendition,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false,
      currentStableCfi: 'stable-source-cfi',
      currentStableLocator: {
        sourceCfi: 'stable-source-cfi',
        restoreCfi: 'stable-restore-cfi'
      }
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
      requestAnimationFrame(fn) { fn(); return 1; },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, { onRelocated(location) { relocated.push(location.start.cfi); } });

    resizeHandlers[0]();
    assert.equal(state.isResizing, true);
    assert.equal(state.isRestoringPosition, true);
    await timers.shift()();

    assert.deepEqual(calls, ['resize', ['display', 'stable-restore-cfi']]);
    assert.deepEqual(relocated, ['restored-cfi']);
    assert.equal(state.isResizing, false);
    assert.equal(state.isRestoringPosition, false);
  });

  test.it('ReaderUi 被其他重排作废的 resize timer 不复用旧锚点', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const timers = new Map();
    const resizeHandlers = [];
    const displays = [];
    let nextTimerId = 1;
    const rendition = {
      currentLocation() { return { start: { cfi: state.currentStableCfi } }; },
      resize() {},
      display(cfi) { displays.push(cfi); return Promise.resolve(); },
      getContents() { return []; }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light' },
      rendition,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false,
      currentStableCfi: 'old-resize-cfi',
      currentStableLocator: null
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
      setTimeout(fn) {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
      requestAnimationFrame(fn) { fn(); return 1; },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, { onRelocated() {} });

    resizeHandlers[0]();
    const staleTimer = timers.get(1);

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '20';
    fontSizeSlider.dispatch('input');
    await new Promise((resolve) => setImmediate(resolve));

    state.currentStableCfi = 'new-resize-cfi';
    await staleTimer();
    resizeHandlers[0]();
    await timers.get(2)();

    assert.equal(displays.at(-1), 'new-resize-cfi');
  });

  test.it('ReaderUi unmount 移除 resize 监听、取消迟到任务且 mount 可重新绑定', async () => {
    const { document } = createMockDocument([]);
    const listeners = new Map();
    const timers = new Map();
    const clearedTimers = [];
    const calls = [];
    let nextTimerId = 1;
    let resizeAddCount = 0;
    let resizeRemoveCount = 0;
    const rendition = {
      currentLocation() { return { start: { cfi: 'resize-cfi' } }; },
      resize() { calls.push('resize'); },
      display(cfi) { calls.push(['display', cfi]); return Promise.resolve(); },
      themes: { override() {} },
      getContents() { return []; }
    };
    const state = {
      prefs: {},
      rendition,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false,
      currentStableCfi: 'resize-cfi',
      currentStableLocator: null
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
      }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: windowMock,
      setTimeout(fn) {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id) {
        clearedTimers.push(id);
        timers.delete(id);
      },
      requestAnimationFrame(fn) { fn(); return 1; },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    const persistence = { onRelocated(location) { calls.push(['old-relocated', location.start.cfi]); } };
    await ui.bindRuntime({}, persistence);

    const staleResizeHandler = listeners.get('resize');
    staleResizeHandler();
    const staleTimerId = nextTimerId - 1;
    const staleTimer = timers.get(staleTimerId);
    assert.equal(state.isResizing, true);

    ui.unmount();
    assert.equal(listeners.has('resize'), false);
    assert.deepEqual(clearedTimers, [staleTimerId]);
    assert.equal(state.isResizing, false);
    assert.equal(state.isRestoringPosition, false);
    await staleTimer();
    assert.deepEqual(calls, [], 'unmount 后迟到 timer 不得操作 rendition');

    await ui.bindRuntime({}, {
      onRelocated(location) { calls.push(['relocated', location.start.cfi]); }
    });
    ui.mount();
    assert.equal(resizeAddCount, 2, 'mount 应恢复 resize 监听');
    listeners.get('resize')();
    const activeTimer = timers.get(nextTimerId - 1);
    await activeTimer();
    assert.deepEqual(calls, [
      'resize',
      ['display', 'resize-cfi'],
      ['relocated', 'resize-cfi']
    ]);

    ui.unmount();
    assert.equal(resizeRemoveCount, 2);
  });

  test.it('ReaderUi 旧 iframe 键盘与滚轮事件不会导航新 rendition', () => {
    const { document } = createMockDocument([]);
    const { document: iframeDocument } = createMockDocument([]);
    const contentHooks = [];
    const oldRendition = {
      hooks: { content: { register(fn) { contentHooks.push(fn); } } }
    };
    const state = {
      rendition: oldRendition,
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
    ui.setupRenditionKeyEvents(oldRendition, {}, {
      next() { nextCalls++; },
      prev() {}
    });
    contentHooks[0]({ document: iframeDocument });

    state.rendition = { id: 'new-rendition' };
    iframeDocument.dispatchEvent('keydown', {
      key: 'ArrowRight',
      preventDefault() {},
      stopImmediatePropagation() {}
    });
    iframeDocument.dispatchEvent('wheel', {
      deltaY: 1,
      deltaX: 0,
      preventDefault() {}
    });

    assert.equal(nextCalls, 0);
  });

  test.it('ReaderUi 不拦截 EPUB iframe 输入控件的方向键', () => {
    const { document } = createMockDocument([]);
    const { document: iframeDocument } = createMockDocument([]);
    const contentHooks = [];
    const rendition = {
      hooks: { content: { register(fn) { contentHooks.push(fn); } } }
    };
    const state = {
      rendition,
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
    ui.setupRenditionKeyEvents(rendition, {}, {
      next() { nextCalls++; },
      prev() {}
    });
    contentHooks[0]({ document: iframeDocument });

    iframeDocument.dispatchEvent('keydown', {
      key: 'ArrowRight',
      target: { tagName: 'INPUT', blur() {} },
      preventDefault() { throw new Error('输入框方向键不应被阻止'); },
      stopImmediatePropagation() { throw new Error('输入框方向键不应被截断'); }
    });

    assert.equal(nextCalls, 0);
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
      ReaderState: {
        findTocItem() { return { label: '章节一' }; },
        getTocItemLabel(item) { return item && item.label ? item.label.trim() : ''; },
        getLocationProgress() { return 0; }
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
        rendition: {
          currentLocation() {
            return { start: { cfi: 'epubcfi(/6/2)', href: 'chapter.xhtml' } };
          }
        },
        book: {
          navigation: { toc: [] },
          locations: {
            length() { return 1; },
            percentageFromCfi() { return 0.5; }
          }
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

  test.it('ReaderUi 损坏的持久化外观偏好不会进入控件、epub.js 或 iframe CSS', () => {
    const { document } = createMockDocument([
      'font-size-slider', 'font-size-value', 'line-height-slider', 'line-height-value',
      'font-family-select', 'custom-theme-options', 'custom-bg-color', 'custom-text-color'
    ]);
    const themeOverrides = [];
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
      rendition: {
        themes: {
          override(property, value) { themeOverrides.push([property, value]); }
        },
        getContents() { return []; }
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

    let styleEl = null;
    ui.injectCustomStyleElement({
      document: {
        getElementById() { return styleEl; },
        createElementNS() {
          return { textContent: '', setAttribute() {} };
        },
        head: {
          appendChild(element) { styleEl = element; }
        }
      }
    });

    assert.deepEqual({ ...state.prefs }, {
      theme: 'custom',
      customBg: '#ffffff',
      customText: '#333333',
      fontFamily: '',
      fontSize: 18,
      lineHeight: 1.8,
      layout: 'paginated',
      spread: 'auto',
      paragraphIndent: true
    });
    assert.deepEqual(themeOverrides.slice(0, 2), [
      ['color', '#333333'],
      ['background', '#ffffff']
    ]);
    assert.ok(styleEl.textContent.includes('font-size: 18px'));
    assert.ok(styleEl.textContent.includes('line-height: 1.8'));
    assert.ok(!styleEl.textContent.includes('display:none'));
    assert.ok(!styleEl.textContent.includes('background:url'));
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
        'annotation-overlay',
        'annotation-popup',
        'annotation-body',
        'annotation-title',
        'annotation-close'
      ]);
      const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', { document });

      Annotations.init();
      Annotations.init();

      assert.equal(count(document.getElementById('annotation-close'), 'click'), 1);
      assert.equal(count(document.getElementById('annotation-overlay'), 'click'), 1);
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

  test.it('ReaderUi 字号滑块连续 input 触发时防抖合并为单次重排', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const displays = [];
    const timers = [];
    const rendition = {
      currentLocation() { return { start: { cfi: 'debounce-cfi' } }; },
      getContents() { return []; },
      display(cfi) { displays.push(cfi); return Promise.resolve(); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light' },
      rendition,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false,
      currentStableCfi: 'debounce-cfi'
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
      requestAnimationFrame(fn) { fn(); return 1; },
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

    // 连续触发 input，此时 timer 数组中仅保留最后一次调度的 timer
    assert.equal(timers.length, 1);
    assert.deepEqual(displays, [], '在 timer 触发前不应提前触发 display 重排');

    // 执行防抖 timer
    const lastTimer = timers.pop();
    lastTimer.fn();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(displays, ['debounce-cfi']);
    assert.equal(state.prefs.fontSize, 24);
  });

  test.it('ReaderUi iframe 内点击在有面板打开时高效触发 closeAllPanels', async () => {
    const { document } = createMockDocument([
      'settings-panel',
      'sidebar-overlay',
      'toc-sidebar',
      'bookmarks-panel',
      'search-panel'
    ]);
    const settingsPanel = document.getElementById('settings-panel');
    settingsPanel.classList.add('open');

    let hookRegistered = null;
    const rendition = {
      hooks: {
        content: {
          register(fn) { hookRegistered = fn; }
        }
      }
    };
    const state = {
      rendition,
      isBookLoaded: true,
      prefs: { layout: 'paginated' }
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, addEventListener() {} },
      requestAnimationFrame(fn) { fn(); return 1; },
      EpubStorage: { async savePreferences() {} }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.setupRenditionKeyEvents(rendition, {}, {});

    assert.ok(hookRegistered, 'content hook should be registered');
    const { document: iframeDoc } = createMockDocument();
    const fakeContent = { document: iframeDoc };
    hookRegistered(fakeContent);

    // 点击非 <a> 标签且 settings-panel 打开时，应触发关闭
    iframeDoc.dispatchEvent('click', { target: { closest: () => null } });
    assert.equal(settingsPanel.classList.contains('open'), false, 'settings-panel should be closed');
  });

  test.it('ReaderUi 字号滑块 change 事件立即 flush 待执行的字体重排', async () => {
    const { document } = createMockDocument(['font-size-slider', 'font-size-value']);
    const displays = [];
    const timers = [];
    const savedPrefs = [];
    const rendition = {
      currentLocation() { return { start: { cfi: 'flush-cfi' } }; },
      getContents() { return []; },
      display(cfi) { displays.push(cfi); return Promise.resolve(); }
    };
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light' },
      rendition,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false,
      currentStableCfi: 'flush-cfi'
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
      requestAnimationFrame(fn) { fn(); return 1; },
      EpubStorage: { async savePreferences(prefs) { savedPrefs.push(prefs); } }
    });
    const ui = ReaderUi.createReaderUi({ state });
    await ui.bindRuntime({}, {});

    const fontSizeSlider = document.getElementById('font-size-slider');
    fontSizeSlider.value = '22';
    fontSizeSlider.dispatch('input');
    assert.equal(timers.length, 1);

    // 用户松开滑块触发 change，立即 flush 并保存
    fontSizeSlider.dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(timers.length, 0, 'change 事件后待执行 timer 应被清空');
    assert.deepEqual(displays, ['flush-cfi']);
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

  test.it('Search.doSearch 向 item.find 传入原始字面量查询，不因正则特殊字符抛错', async () => {
    let capturedQuery = null;
    const mockBook = {
      spine: {
        length: 1,
        get() {
          return {
            async load() {},
            unload() {},
            find(query) {
              capturedQuery = query;
              return [{ cfi: 'cfi_res', excerpt: 'found C++' }];
            }
          };
        }
      }
    };
    const { document } = createMockDocument([
      'search-panel', 'search-input', 'search-btn',
      'search-status', 'search-results', 'search-close'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document }
    });
    Search.init();
    Search.setBook(mockBook, {});
    await Search.doSearch('C++ [1] (foo)*?');
    assert.equal(capturedQuery, 'C++ [1] (foo)*?');
  });

  test.it('ReaderState.safeNavigate 优先调用注入 navigate 并能安全捕获异常', async () => {
    let captured = null;
    const mockNavigate = (t) => { captured = t; return Promise.resolve('ok'); };
    const res = await ReaderState.safeNavigate(mockNavigate, null, 'epubcfi(/6/2!)');
    assert.equal(captured, 'epubcfi(/6/2!)');
    assert.equal(res, 'ok');

    // 拒绝与同步异常测试
    const mockFailNav = () => { throw new Error('sync nav error'); };
    const resFail = await ReaderState.safeNavigate(mockFailNav, null, 'bad-cfi', 'TestTag');
    assert.equal(resFail, null);

    const mockRejectNav = () => Promise.reject(new Error('async reject error'));
    const resReject = await ReaderState.safeNavigate(mockRejectNav, null, 'bad-cfi', 'TestTag');
    assert.equal(resReject, null);
  });

  test.it('Annotations._targetIdIndex 缓存 targetId 对应 sectionHref 并在切书/卸载时清空', async () => {
    const { document } = createMockDocument(['annotation-overlay', 'annotation-popup', 'annotation-body', 'annotation-title', 'annotation-close']);
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
      document,
      window: { document }
    });
    Annotations.init();

    const mockSpineSection = {
      href: 'chapter_fn.xhtml',
      async load() {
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
      },
      unload() {}
    };

    const mockBook = {
      spine: {
        length: 1,
        get(key) {
          if (key === 0 || key === 'chapter_fn.xhtml') return mockSpineSection;
          return null;
        }
      }
    };

    Annotations.setBook(mockBook);
    // 模拟命中 targetId
    const res = await Annotations._loadFromBook('nonexistent_ref.xhtml', 'fn1');
    assert.ok(res, '应通过 brute-force 或定位成功找到目标');
    assert.equal(Annotations._targetIdIndex.get('fn1'), 'chapter_fn.xhtml', '命中后应缓存 targetId 对应的 sectionHref');

    // 切书时清空
    Annotations.setBook({ spine: { length: 0, get() { return null; } } });
    assert.equal(Annotations._targetIdIndex.size, 0, 'setBook 应清空 _targetIdIndex');

    // 再次放入缓存并测试 unmount 清空
    Annotations._targetIdIndex.set('fn2', 'chap2.xhtml');
    Annotations.unmount();
    assert.equal(Annotations._targetIdIndex.size, 0, 'unmount 应清空 _targetIdIndex');
  });

  test.it('Annotations._hookContents: 读写分离两阶段扫描准确标记注脚链接', () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const { document: doc } = createMockDocument();
    
    // 创建一个注脚链接 (包含在 <sup> 中，符合常用排版结构)
    const sup = doc.createElement('sup');
    const fnLink = doc.createElement('a');
    fnLink.setAttribute('href', '#note-1');
    fnLink.textContent = '[1]';
    fnLink.onclick = () => 'original';
    sup.appendChild(fnLink);
    fnLink.parentElement = sup;
    
    // 创建普通链接
    const normalLink = doc.createElement('a');
    normalLink.setAttribute('href', 'https://example.com');
    normalLink.textContent = 'Example';

    // 创建回跳链接
    const backLink = doc.createElement('a');
    backLink.setAttribute('href', '#ref-1');
    backLink.textContent = '↩';

    doc.body.children = [sup, normalLink, backLink];

    const contents = {
      document: doc,
      on() {},
      section: { href: 'chapter1.xhtml' }
    };

    Annotations._hookContents(contents);

    // 验证注脚链接被两阶段正确打标且 href 移除，普通链接保留原状
    assert.equal(fnLink.getAttribute('data-footnote-href'), '#note-1');
    assert.equal(fnLink.getAttribute('href'), null);
    assert.equal(fnLink.onclick, null);
    assert.ok(fnLink.classList.contains('__epub-fn-ref'));

    assert.equal(normalLink.getAttribute('href'), 'https://example.com');
    assert.equal(normalLink.getAttribute('data-footnote-href'), null);
  });

  test.it('ReaderUi 自定义主题对比度不足 2.5 时自动降级高对比度前景色', () => {
    const { document } = createMockDocument([
      'font-size-slider', 'font-size-value', 'line-height-slider', 'line-height-value',
      'font-family-select', 'custom-theme-options', 'custom-bg-color', 'custom-text-color'
    ]);
    const themeOverrides = [];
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
      rendition: {
        themes: {
          override(property, value) { themeOverrides.push([property, value]); }
        },
        getContents() { return []; }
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

    const textColorOverride = themeOverrides.find(([prop]) => prop === 'color')?.[1];
    assert.equal(textColorOverride, '#1f2937', '白底浅色文字应降级为高对比度深灰');

    // 测试深底深黑文字降级为浅色
    themeOverrides.length = 0;
    state.prefs.customBg = '#111111';
    state.prefs.customText = '#000000';
    ui.applyTheme('custom');
    const darkTextColorOverride = themeOverrides.find(([prop]) => prop === 'color')?.[1];
    assert.equal(darkTextColorOverride, '#f3f4f6', '深底黑色文字应降级为高对比度浅灰');

    // 测试正常高对比度保留原色
    themeOverrides.length = 0;
    state.prefs.customBg = '#ffffff';
    state.prefs.customText = '#000000';
    ui.applyTheme('custom');
    const normalTextColorOverride = themeOverrides.find(([prop]) => prop === 'color')?.[1];
    assert.equal(normalTextColorOverride, '#000000', '充足对比度应保留原色');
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

  test.it('Search 在空输入或章节加载异常时安全降级不中断整体搜索', async () => {
    const { document } = createMockDocument([
      'search-panel', 'search-input', 'btn-do-search', 'search-results-list',
      'search-status', 'btn-search', 'btn-search-close', 'sidebar-overlay'
    ]);
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document }
    });
    Search.init();

    let spineLoadCalls = 0;
    const items = [
      {
        href: 'chap1.xhtml',
        load: async () => {
          spineLoadCalls++;
          throw new Error('corrupted section');
        },
        find: () => [],
        unload: () => {}
      },
      {
        href: 'chap2.xhtml',
        load: async () => {
          spineLoadCalls++;
        },
        find: () => [{ cfi: 'epubcfi(/6/4)', excerpt: 'found keyword here' }],
        unload: () => {}
      }
    ];
    const mockBook = {
      spine: {
        length: items.length,
        get: (i) => items[i]
      }
    };
    Search.setBook(mockBook, null);

    // 1. 纯空格搜索：安全短路返回
    await Search.doSearch('   ');
    assert.equal(spineLoadCalls, 0, '空白查询不得扫描章节');

    // 2. 正常查询遇单章损坏：安全忽略并继续后续章节
    await Search.doSearch('keyword');
    assert.equal(spineLoadCalls, 2, '第二章应被继续加载搜索');
    const statusText = document.getElementById('search-status').textContent;
    assert.ok(statusText.includes('1'), '应成功找到第 2 章的结果');
  });

  test.it('ReaderUi 同步并响应 paragraphIndent 与 spread 偏好更改', async () => {
    const savedPrefs = [];
    const layoutCalls = [];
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
      isBookLoaded: false
    };
    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, focus() {}, addEventListener() {} },
      EpubStorage: {
        async savePreferences(prefs) { savedPrefs.push(prefs); }
      }
    });

    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({
      setLayout: async (l) => { layoutCalls.push(l); }
    });
    ui.syncPrefsToControls();

    const indentCheck = document.getElementById('paragraph-indent-checkbox');
    const spreadSelect = document.getElementById('spread-select');

    assert.equal(indentCheck.checked, false, 'paragraphIndent 应同步到 checkbox');
    assert.equal(spreadSelect.value, 'none', 'spread 应同步到 select');

    // 触发 indent change
    indentCheck.checked = true;
    indentCheck.dispatch('change', { target: indentCheck });
    assert.equal(state.prefs.paragraphIndent, true);
    assert.deepEqual(Object.assign({}, savedPrefs[savedPrefs.length - 1]), { paragraphIndent: true });

    // 触发 spread change
    spreadSelect.value = 'auto';
    spreadSelect.dispatch('change', { target: spreadSelect });
    assert.equal(state.prefs.spread, 'auto');
    assert.deepEqual(Object.assign({}, savedPrefs[savedPrefs.length - 1]), { spread: 'auto' });
    assert.deepEqual(layoutCalls, ['paginated']);
  });

  test.it('Search 模块向 item.find 传入原始字面量查询，支持含正则元字符词条', async () => {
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

    let passedQuery = null;
    const mockBook = {
      spine: {
        length: 1,
        get: () => ({
          href: 'c1.xhtml',
          load: async () => {},
          find: (q) => {
            passedQuery = q;
            return [{ cfi: 'epubcfi(/6/2)', excerpt: 'Version 1.5 released with C++ support' }];
          },
          unload: () => {}
        })
      }
    };
    Search.setBook(mockBook, null);

    await Search.doSearch('1.5');
    assert.equal(passedQuery, '1.5', 'item.find 应接收原始未转义字面量 1.5');
    const resultsList = document.getElementById('search-results-list');
    const mark1 = resultsList.querySelector('.search-highlight');
    assert.ok(mark1, '结果列表中应高亮匹配词');
    assert.equal(mark1.textContent, '1.5');

    await Search.doSearch('C++');
    assert.equal(passedQuery, 'C++', 'item.find 应接收原始未转义字面量 C++');
    const mark2 = resultsList.querySelector('.search-highlight');
    assert.ok(mark2, '结果列表中应高亮 C++');
    assert.equal(mark2.textContent, 'C++');
  });

  test.it('Search 移除搜索定位高亮时恢复同 CFI 处的用户高亮 (C3)', async () => {
    const { document } = createMockDocument([
      'search-panel', 'sidebar-overlay', 'search-input', 'btn-do-search',
      'search-results-list', 'search-status', 'btn-search', 'btn-search-close',
      'sidebar', 'bookmarks-panel'
    ]);
    const restoredCfis = [];
    const mockHighlights = {
      reRenderCfi(cfi) {
        restoredCfis.push(cfi);
      }
    };
    const annotationsLog = [];
    const mockRendition = {
      annotations: {
        highlight(cfi, data, cb, className, styles) {
          annotationsLog.push({ action: 'highlight', cfi, className });
        },
        remove(cfi, type) {
          annotationsLog.push({ action: 'remove', cfi, type });
        }
      }
    };
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document, focus() {}, addEventListener() {}, Highlights: mockHighlights }
    });
    Search.init();
    Search.mount({ rendition: mockRendition, navigate: async () => {} });

    const mockBook = {
      spine: {
        length: 1,
        get: () => ({
          href: 'c1.xhtml',
          load: async () => {},
          find: () => [{ cfi: 'epubcfi(/6/2[c1]!/4/2/1:0)', excerpt: 'sample match text' }],
          unload: () => {}
        })
      }
    };
    Search.setBook(mockBook, mockRendition);
    await Search.doSearch('sample');

    const resultItem = document.getElementById('search-results-list').querySelector('.search-result-item');
    assert.ok(resultItem, '应渲染搜索结果节点');

    // 点击搜索结果高亮
    resultItem.dispatch('click');
    assert.ok(
      annotationsLog.some((a) => a.action === 'highlight' && a.className === 'epubjs-search-highlight'),
      '应添加 epubjs-search-highlight'
    );

    // 关闭搜索面板应清理并恢复用户高亮
    Search.closePanel();
    assert.ok(
      restoredCfis.includes('epubcfi(/6/2[c1]!/4/2/1:0)'),
      '关闭面板时应调用 Highlights.reRenderCfi 恢复同位置的用户高亮'
    );
  });

  test.it('Search Archive 快路径零 DOM 解析搜索、缓存纯文本并在点击时懒解析单章 CFI', async () => {
    const { document } = createMockDocument([
      'search-panel', 'sidebar-overlay', 'search-input', 'btn-do-search',
      'search-results-list', 'search-status', 'btn-search', 'btn-search-close',
      'sidebar', 'bookmarks-panel'
    ]);
    const navigatedTargets = [];
    const highlightCalls = [];
    const mockRendition = {
      annotations: {
        highlight(cfi) { highlightCalls.push(cfi); },
        remove() {}
      }
    };
    const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', {
      document,
      window: { document, focus() {}, addEventListener() {} }
    });
    Search.init();
    Search.mount({
      rendition: mockRendition,
      navigate: async (t) => navigatedTargets.push(t)
    });

    let archiveCalls = 0;
    let loadCalls = 0;
    let findCalls = 0;
    const chapterHtml = [
      '<html><head><title>C++ [1] 忽略标题</title></head><body><p>学习 <em>C++</em> [1] 语言 &amp; (foo)*? 语法。</p></body></html>',
      '<html><body><p>第二章只有 (foo)*? 没有其它匹配。</p></body></html>'
    ];
    const mockBook = {
      archive: {
        async getText(url) {
          archiveCalls++;
          return url === '/OEBPS/ch1.xhtml' ? chapterHtml[0] : chapterHtml[1];
        }
      },
      resolve(href) { return '/OEBPS/' + href; },
      spine: {
        length: 2,
        get(i) {
          return {
            href: `ch${i + 1}.xhtml`,
            url: `/OEBPS/ch${i + 1}.xhtml`,
            async load() { loadCalls++; },
            find(q) {
              findCalls++;
              return [{ cfi: `epubcfi(/6/${(i + 1) * 2}!/4/2:0)`, excerpt: q }];
            },
            unload() {}
          };
        }
      }
    };

    Search.setBook(mockBook, mockRendition);
    await Search.doSearch('C++ [1]');
    assert.equal(archiveCalls, 2, '首次搜索应通过 archive.getText 读取各章原文');
    assert.equal(loadCalls, 0, '快路径搜索期间不得调用 item.load()');
    assert.equal(findCalls, 0, '快路径搜索期间不得调用 item.find()');

    const items = document.getElementById('search-results-list').querySelectorAll('.search-result-item');
    assert.equal(items.length, 1);

    await Search.doSearch('(foo)*?');
    assert.equal(archiveCalls, 2, '同书二次搜索应命中内存纯文本缓存，不重复解压');
    const items2 = document.getElementById('search-results-list').querySelectorAll('.search-result-item');
    assert.equal(items2.length, 2);

    // 点击第二章的结果：只应懒解析第 2 章（loadCalls=1, findCalls=1）
    items2[1].dispatch('click');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(loadCalls, 1, '点击结果仅懒加载目标章');
    assert.equal(findCalls, 1, '点击结果仅解析目标章 CFI');
    assert.deepEqual(highlightCalls, ['epubcfi(/6/4!/4/2:0)']);
    assert.deepEqual(navigatedTargets, ['epubcfi(/6/4!/4/2:0)']);

    // setBook / reset 清空纯文本缓存
    Search.setBook(mockBook, mockRendition);
    await Search.doSearch('C++ [1]');
    assert.equal(archiveCalls, 4, 'setBook 应清空纯文本缓存');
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
    const storageListeners = [];
    const chromeMock = {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => ({})
        },
        onChanged: {
          addListener(fn) { storageListeners.push(fn); }
        }
      }
    };

    let spreadSet = null;
    const mockRendition = {
      spread(val) { spreadSet = val; },
      themes: { select() {}, fontSize() {}, override() {}, default() {} },
      currentLocation() { return { start: { cfi: 'epubcfi(/6/2)' } }; },
      display: async () => {}
    };

    const state = {
      prefs: { layout: 'paginated', spread: 'auto', fontSize: 18, lineHeight: 1.8, fontFamily: '', theme: 'light', paragraphIndent: true },
      isBookLoaded: true,
      isResizing: false,
      rendition: mockRendition
    };

    const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', {
      document,
      window: { document, focus() {}, addEventListener() {}, requestAnimationFrame(cb) { cb(); } },
      requestAnimationFrame: (cb) => cb(),
      chrome: chromeMock,
      EpubStorage: { async savePreferences() {} }
    });

    const ui = ReaderUi.createReaderUi({ state, persistence: { onRelocated() {} } });
    ui.bindRuntime({
      setLayout: async (l) => { capturedLayout = l; }
    });

    assert.equal(storageListeners.length, 1, '应注册 storage.onChanged 监听');
    const listener = storageListeners[0];

    // 1. 无关字段变更（如仅 homeTheme）：短路返回
    listener({ preferences: { newValue: { ...state.prefs, homeTheme: 'dark' } } }, 'local');
    assert.equal(capturedLayout, null);
    assert.equal(spreadSet, null);

    // 2. 跨标签页修改 layout：应触发 runtime.setLayout
    listener({ preferences: { newValue: { ...state.prefs, layout: 'scrolled' } } }, 'local');
    assert.equal(capturedLayout, 'scrolled', '跨标签页 layout 变化应触发 runtime.setLayout');

    // 3. 跨标签页修改 spread：应在排版重排中调用 rendition.spread
    listener({ preferences: { newValue: { ...state.prefs, spread: 'none' } } }, 'local');
    assert.equal(spreadSet, 'none', '跨标签页 spread 变化应调用 rendition.spread');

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
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    const fakeBook = {
      spine: {
        length: 1,
        get(key) {
          if (key === 'chapter1.xhtml' || key === 0) {
            return {
              href: 'chapter1.xhtml',
              load: async () => ({
                querySelector(sel) {
                  if (sel === 'body') return { innerHTML: '<p>Whole Chapter Body Content</p>', textContent: 'Whole Chapter Body Content' };
                  return null; // 找不到 targetId el
                },
                querySelectorAll() { return []; },
                getElementById() { return null; }
              }),
              unload() {}
            };
          }
          return null;
        }
      }
    };
    Annotations.setBook(fakeBook);

    // 1. 当有 targetId 但章节内不存在时，应返回 null，不将整章 body 作为注释弹出
    const resultWithTarget = await Annotations._loadFromBook('chapter1.xhtml', 'non-existent-fn');
    assert.equal(resultWithTarget, null, '未找到 targetId 时不应降级返回整章正文');

    // 2. 当无 targetId 时（整章尾注），允许读取 body
    const resultWithoutTarget = await Annotations._loadFromBook('chapter1.xhtml', '');
    assert.notEqual(resultWithoutTarget, null);
    assert.ok(resultWithoutTarget.html.includes('Whole Chapter Body Content'));
  });

  test.it('Annotations._compensatePaginationOffset 在目标落在多栏右侧分页时触发 rendition.next() (P1)', async () => {
    const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations');
    let nextCalled = 0;
    const mockTarget = {
      getBoundingClientRect() {
        return { left: 900, top: 100, width: 20, height: 20 };
      }
    };
    const mockDoc = {
      getElementById(id) { return id === 'fn1' ? mockTarget : null; },
      querySelector(sel) { return sel === '#fn1' ? mockTarget : null; },
      documentElement: { clientWidth: 800 }
    };
    const mockRendition = {
      getContents() {
        return [{
          document: mockDoc,
          window: { innerWidth: 800 }
        }];
      },
      async next() { nextCalled++; }
    };
    const context = {
      book: {},
      rendition: mockRendition
    };
    Annotations._currentContext = () => context;
    Annotations._isCurrentContext = () => true;

    await Annotations._compensatePaginationOffset('chapter1.xhtml#fn1', context);
    assert.equal(nextCalled, 1, '目标 left(900) >= viewWidth(800) 时应翻至下一页');
  });
});


