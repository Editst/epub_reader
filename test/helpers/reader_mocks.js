/**
 * test/helpers/reader_mocks.js
 * Reader 模块共享测试 Mock 与隔离 Harness 工厂（与真实 HTML ID 严格对齐）。
 */
'use strict';

const fs = require('node:fs');
const { loadIsolatedWindowExport, createMockDocument, createClassList } = require('./browser_env');

function extractHtmlIds(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const ids = new Set();
  const re = /\bid=["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    ids.add(m[1]);
  }
  return Array.from(ids);
}

function createMockRenderer(initial = {}) {
  const listeners = new Map();
  let layout = initial.layout || 'paginated';
  let writingMode = initial.writingMode || 'horizontal-tb';
  let spread = initial.spread || 'auto';
  let spineIndex = initial.spineIndex ?? 0;
  let currentLocation = initial.currentLocation !== undefined
    ? initial.currentLocation
    : { anchor: 'p:0:0', spineIndex, offset: 0, href: 'ch1.xhtml', percentage: 0, page: 1, total: 1 };

  return {
    iframe: initial.iframe || null,
    book: initial.book || null,
    highlights: [],
    searchHits: null,
    mountedContainers: [],
    loadedBooks: [],
    displays: [],
    typographyCalls: [],
    themeVarsCalls: [],
    clearSelectionCalls: 0,
    resizeCalls: 0,
    destroyed: false,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => this.off(event, fn);
    },
    off(event, fn) {
      const set = listeners.get(event);
      if (set) set.delete(fn);
    },
    emit(event, payload) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of [...set]) {
        fn(payload);
      }
    },
    listenerCount(event) {
      return listeners.has(event) ? listeners.get(event).size : 0;
    },
    setCurrentLocation(loc) {
      currentLocation = loc;
      if (loc && Number.isFinite(loc.spineIndex)) spineIndex = loc.spineIndex;
    },
    getCurrentLocation() {
      if (typeof initial.getCurrentLocation === 'function') {
        return initial.getCurrentLocation();
      }
      return currentLocation;
    },
    async mount(container) {
      this.mountedContainers.push(container);
      if (typeof initial.mount === 'function') return initial.mount(container);
    },
    async loadBook(book, opts = {}) {
      this.book = book;
      this.loadedBooks.push({ book, opts });
      if (opts.layout) layout = opts.layout;
      if (opts.spread) spread = opts.spread;
      if (book?.metadata?.writingMode) writingMode = book.metadata.writingMode;
      if (typeof initial.loadBook === 'function') return initial.loadBook(book, opts);
    },
    setHighlights(list) {
      this.highlights = Array.isArray(list) ? list : [];
    },
    setSearchHighlight(hit) {
      this.searchHits = hit;
    },
    clearNativeSelection() {
      this.clearSelectionCalls++;
    },
    async display(target) {
      this.displays.push(target);
      if (typeof initial.display === 'function') return initial.display(target);
      return true;
    },
    async next() {
      if (typeof initial.next === 'function') return initial.next();
      return true;
    },
    async prev() {
      if (typeof initial.prev === 'function') return initial.prev();
      return true;
    },
    async setLayout(nextLayout) {
      layout = nextLayout;
      if (typeof initial.setLayout === 'function') return initial.setLayout(nextLayout);
    },
    async setSpread(nextSpread) {
      spread = nextSpread;
      if (typeof initial.setSpread === 'function') return initial.setSpread(nextSpread);
    },
    setTypography(patch) {
      this.typographyCalls.push(patch);
      if (typeof initial.setTypography === 'function') return initial.setTypography(patch);
    },
    setThemeVars(vars) {
      this.themeVarsCalls.push(vars);
      if (typeof initial.setThemeVars === 'function') return initial.setThemeVars(vars);
    },
    resize() {
      this.resizeCalls++;
      if (typeof initial.resize === 'function') return initial.resize();
    },
    destroy() {
      this.destroyed = true;
      if (typeof initial.destroy === 'function') initial.destroy();
    }
  };
}

function createPanelControllerMock() {
  const registered = new Map();
  const openSet = new Set();
  const bookmarkButtonStates = [];
  const calls = [];

  function _closePanel(panelEl) {
    if (!panelEl) return;
    panelEl.classList?.remove('open');
    openSet.delete(panelEl);
    registered.get(panelEl)?.onClose?.();
  }

  return {
    calls,
    registered,
    bookmarkButtonStates,
    registerPanel(panelEl, cfg = {}) {
      if (!panelEl) return;
      registered.set(panelEl, cfg);
      calls.push({ type: 'registerPanel', id: panelEl.id || '' });
    },
    openExclusivePanel(panelEl) {
      calls.push({ type: 'openExclusivePanel', id: panelEl?.id || '' });
      for (const other of [...openSet]) {
        if (other !== panelEl) {
          _closePanel(other);
        }
      }
      if (panelEl) {
        panelEl.classList?.add('open');
        openSet.add(panelEl);
      }
    },
    closePanelWithOverlayCheck(panelEl) {
      calls.push({ type: 'closePanelWithOverlayCheck', id: panelEl?.id || '' });
      if (!panelEl) return;
      panelEl.classList?.remove('open');
      openSet.delete(panelEl);
    },
    closeAllPanels() {
      calls.push({ type: 'closeAllPanels' });
      for (const panelEl of [...openSet]) {
        _closePanel(panelEl);
      }
    },
    updateBookmarkButtonState(isBookmarked) {
      bookmarkButtonStates.push(Boolean(isBookmarked));
      calls.push({ type: 'updateBookmarkButtonState', value: Boolean(isBookmarked) });
    },
    hasAnyPanelOpen: () => openSet.size > 0,
    isOpen: (panelEl) => openSet.has(panelEl)
  };
}

function createWindowMock(clock) {
  const listeners = new Map();
  return {
    innerWidth: 1200,
    innerHeight: 800,
    listeners,
    setTimeout: clock ? clock.setTimeout : global.setTimeout,
    clearTimeout: clock ? clock.clearTimeout : global.clearTimeout,
    setInterval: clock ? clock.setInterval : global.setInterval,
    clearInterval: clock ? clock.clearInterval : global.clearInterval,
    requestAnimationFrame: (fn) => (clock ? clock.setTimeout(fn, 0) : setTimeout(fn, 0)),
    cancelAnimationFrame: (id) => (clock ? clock.clearTimeout(id) : clearTimeout(id)),
    addEventListener(type, fn, opts) {
      if (typeof fn !== 'function') return;
      const options = typeof opts === 'boolean' ? { capture: opts } : (opts || {});
      if (options.signal && options.signal.aborted) return;
      const list = listeners.get(type) || [];
      if (!list.includes(fn)) list.push(fn);
      listeners.set(type, list);
      if (options.signal && typeof options.signal.addEventListener === 'function') {
        options.signal.addEventListener('abort', () => this.removeEventListener(type, fn), { once: true });
      }
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter((item) => item !== fn));
    },
    dispatchEvent(type, evt = {}) {
      const list = [...(listeners.get(type) || [])];
      const payload = { preventDefault() {}, stopPropagation() {}, ...evt };
      list.forEach((fn) => fn(payload));
    }
  };
}

const READER_UI_IDS = [
  'welcome-screen', 'loading-overlay', 'reader-main', 'epub-viewer', 'bottom-bar', 'toolbar',
  'book-title', 'chapter-title', 'btn-prev', 'btn-next', 'progress-slider', 'progress-current',
  'progress-location', 'progress-time', 'btn-toc', 'btn-search', 'btn-home', 'btn-bookmarks',
  'btn-open', 'btn-settings', 'btn-settings-close', 'welcome-open-btn', 'file-input',
  'font-size-slider', 'font-size-value', 'line-height-slider', 'line-height-value',
  'font-family-select', 'paragraph-indent-checkbox', 'spread-select', 'spread-settings-group',
  'settings-panel', 'custom-theme-options', 'custom-bg-color', 'custom-text-color',
  'drag-overlay', 'btn-bookmark', 'sidebar-overlay', 'sidebar', 'btn-toc-close', 'toc-container',
  'bookmarks-panel', 'btn-bookmarks-close', 'bookmarks-list',
  'search-panel', 'btn-search-close', 'search-input', 'btn-do-search', 'search-status', 'search-results-list'
];

function createReaderUiHarness(overrides = {}) {
  const { document, elements, ensureElement } = createMockDocument(
    overrides.elementIds || READER_UI_IDS,
    overrides.docOptions || {}
  );
  if (!overrides.docOptions?.strictGetElementById) {
    ensureElement('loading-text');
  }
  const clock = overrides.clock || null;
  const win = overrides.window || createWindowMock(clock);
  const alerts = [];
  const toasts = [];
  const locationCalls = [];
  const historyCalls = [];
  const storageStub = overrides.EpubStorage || {
    getPreferences: async () => ({ theme: 'light', fontSize: 18, lineHeight: 1.8 }),
    savePreferences: async () => {},
    getBookMeta: async () => null,
    subscribeSync: () => () => {},
    importEpubFiles: async () => ({ imported: [], failed: [] }),
    addRecentBook: async () => {},
    generateBookId: async () => 'book-1',
    importBookFile: async () => ({ bookId: 'book-1' })
  };

  const sandboxExtras = {
    document,
    window: win,
    alert: overrides.alert || ((msg) => alerts.push(String(msg))),
    confirm: overrides.confirm || (() => true),
    location: overrides.location || {
      search: '',
      href: 'reader.html',
      assign(url) { locationCalls.push(url); }
    },
    history: overrides.history || {
      replaceState(_s, _t, url) { historyCalls.push(url); }
    },
    chrome: overrides.chrome || global.chrome,
    EpubStorage: storageStub,
    Utils: overrides.Utils || {
      ...(global.Utils || {}),
      showToast(message, type = 'info') {
        toasts.push({ message: String(message ?? ''), type });
        return null;
      }
    },
    Highlights: overrides.Highlights,
    Annotations: overrides.Annotations,
    Bookmarks: overrides.Bookmarks,
    TOC: overrides.TOC,
    Search: overrides.Search,
    ImageViewer: overrides.ImageViewer,
    ReaderRuntime: overrides.ReaderRuntime,
    requestAnimationFrame: overrides.requestAnimationFrame || (clock ? (fn) => clock.setTimeout(fn, 0) : (fn) => setTimeout(fn, 0)),
    cancelAnimationFrame: overrides.cancelAnimationFrame || (clock ? clock.clearTimeout : clearTimeout)
  };
  if (clock) {
    sandboxExtras.setTimeout = clock.setTimeout;
    sandboxExtras.clearTimeout = clock.clearTimeout;
    sandboxExtras.setInterval = clock.setInterval;
    sandboxExtras.clearInterval = clock.clearInterval;
    sandboxExtras.Date = { now: clock.DateNow };
  }

  const ReaderUi = loadIsolatedWindowExport('src/reader/reader-ui.js', 'ReaderUi', sandboxExtras);
  return {
    ReaderUi,
    document,
    elements,
    ensureElement,
    window: win,
    EpubStorage: storageStub,
    alerts,
    toasts,
    locationCalls,
    historyCalls
  };
}

function createSearchHarness(overrides = {}) {
  const { document, elements, ensureElement } = createMockDocument([
    'search-panel', 'search-input', 'btn-do-search',
    'search-results-list', 'search-status', 'btn-search', 'btn-search-close', 'sidebar-overlay'
  ]);
  const panelController = overrides.panelController || createPanelControllerMock();
  const win = overrides.window || createWindowMock(overrides.clock || null);
  const sandboxExtras = {
    document,
    window: win,
    EpubAnchor: overrides.EpubAnchor || global.EpubAnchor,
    ReaderRuntime: overrides.ReaderRuntime,
    Utils: overrides.Utils || global.Utils
  };
  if (overrides.clock) {
    sandboxExtras.setTimeout = overrides.clock.setTimeout;
    sandboxExtras.clearTimeout = overrides.clock.clearTimeout;
    sandboxExtras.Date = { now: overrides.clock.DateNow };
  }
  const Search = loadIsolatedWindowExport('src/reader/search.js', 'Search', sandboxExtras);
  return { Search, document, elements, ensureElement, window: win, panelController };
}

function createBookmarksHarness(overrides = {}) {
  const { document, elements, ensureElement } = createMockDocument([
    'bookmarks-panel', 'bookmarks-list', 'btn-bookmarks', 'btn-bookmarks-close'
  ]);
  const panelController = overrides.panelController || createPanelControllerMock();
  const win = overrides.window || createWindowMock(overrides.clock || null);
  const alerts = [];
  const syncListeners = new Set();
  const storage = overrides.EpubStorage || {
    _items: [],
    async getBookmarks() { return this._items.map((x) => ({ ...x })); },
    async saveBookmarks(_bookId, list) { this._items = list.map((x) => ({ ...x })); },
    async updateBookmarks(bookId, mutator) {
      const current = await this.getBookmarks(bookId);
      const next = mutator(current.map((x) => ({ ...x })));
      if (next === false) return current;
      const updated = next || current;
      await this.saveBookmarks(bookId, updated);
      return updated;
    },
    subscribeSync(fn) {
      syncListeners.add(fn);
      return () => syncListeners.delete(fn);
    }
  };
  const Bookmarks = loadIsolatedWindowExport('src/reader/bookmarks.js', 'Bookmarks', {
    document,
    window: win,
    alert: overrides.alert || ((m) => alerts.push(String(m))),
    EpubStorage: storage,
    EpubAnchor: overrides.EpubAnchor || global.EpubAnchor,
    ReaderRuntime: overrides.ReaderRuntime,
    Utils: overrides.Utils || global.Utils
  });
  return {
    Bookmarks,
    document,
    elements,
    ensureElement,
    window: win,
    panelController,
    EpubStorage: storage,
    alerts,
    emitSync: (ev) => syncListeners.forEach((fn) => fn(ev)),
    syncListenerCount: () => syncListeners.size
  };
}

function createTocHarness(overrides = {}) {
  const { document, elements, ensureElement } = createMockDocument([
    'toc-container', 'sidebar', 'sidebar-overlay', 'btn-toc', 'btn-toc-close'
  ]);
  const panelController = overrides.panelController || createPanelControllerMock();
  const win = overrides.window || createWindowMock(overrides.clock || null);
  const TOC = loadIsolatedWindowExport('src/reader/toc.js', 'TOC', {
    document,
    window: win,
    ReaderRuntime: overrides.ReaderRuntime,
    Utils: overrides.Utils || global.Utils
  });
  return { TOC, document, elements, ensureElement, window: win, panelController };
}

function createImageViewerHarness(overrides = {}) {
  const { document, elements, ensureElement } = createMockDocument([
    'image-viewer', 'image-viewer-img', 'image-viewer-container',
    'image-viewer-close', 'img-zoom-in', 'img-zoom-out', 'img-zoom-reset'
  ]);
  const win = overrides.window || createWindowMock(overrides.clock || null);
  const viewer = ensureElement('image-viewer');
  if (overrides.withDialogMethods !== false) {
    viewer.open = false;
    viewer.showModal = () => {
      viewer.open = true;
      document.body.classList.add('image-viewer-open');
    };
    viewer.close = () => {
      viewer.open = false;
      viewer.classList.add('is-hidden');
      viewer.classList.remove('is-visible');
      document.body.classList.remove('image-viewer-open');
    };
  }
  const ImageViewer = loadIsolatedWindowExport('src/reader/image-viewer.js', 'ImageViewer', {
    document,
    window: win,
    PointerEvent: overrides.PointerEvent !== undefined ? overrides.PointerEvent : global.PointerEvent,
    ReaderRuntime: overrides.ReaderRuntime,
    Utils: overrides.Utils || global.Utils
  });
  return { ImageViewer, document, elements, ensureElement, window: win };
}

function createHighlightsHarness(overrides = {}) {
  const { document, elements, ensureElement } = createMockDocument([
    'selection-toolbar', 'btn-add-note', 'btn-clear-hl',
    'note-popup', 'note-textarea', 'btn-cancel-note', 'btn-save-note',
    'btn-show-toolbar'
  ]);
  const toolbar = ensureElement('selection-toolbar');
  toolbar.getBoundingClientRect = () => ({ width: 220, height: 40 });
  const notePopup = ensureElement('note-popup');
  notePopup.getBoundingClientRect = () => ({ width: 280, height: 180 });
  notePopup.appendChild(ensureElement('note-textarea'));
  notePopup.appendChild(ensureElement('btn-cancel-note'));
  notePopup.appendChild(ensureElement('btn-save-note'));
  notePopup.appendChild(ensureElement('btn-show-toolbar'));
  const btnClear = ensureElement('btn-clear-hl');
  btnClear.style.display = 'none';
  toolbar.appendChild(ensureElement('btn-add-note'));
  toolbar.appendChild(btnClear);

  const colorButtons = [
    { color: '#ffeb3b', title: '黄色' },
    { color: '#a5d6a7', title: '绿色' },
    { color: '#90caf9', title: '蓝色' },
    { color: '#ef9a9a', title: '红色' }
  ].map(({ color, title }) => {
    const btn = document.createElement('button');
    btn.className = 'color-btn';
    btn.classList.add('color-btn');
    btn.dataset.color = color;
    btn.title = title;
    toolbar.appendChild(btn);
    return btn;
  });

  const syncListeners = new Set();
  const alerts = [];
  const storage = overrides.EpubStorage || {
    _items: [],
    async getHighlights() { return this._items.map((x) => ({ ...x })); },
    async saveHighlights(_bookId, list) { this._items = list.map((x) => ({ ...x })); },
    async updateHighlights(bookId, mutator) {
      const current = await this.getHighlights(bookId);
      const next = mutator(current.map((x) => ({ ...x })));
      if (next === false) return current;
      const updated = next || current;
      await this.saveHighlights(bookId, updated);
      return updated;
    },
    subscribeSync(fn) {
      syncListeners.add(fn);
      return () => syncListeners.delete(fn);
    }
  };
  const win = overrides.window || createWindowMock(overrides.clock || null);
  win.innerWidth = overrides.innerWidth ?? 800;
  win.innerHeight = overrides.innerHeight ?? 600;

  const sandboxExtras = {
    document,
    window: win,
    alert: overrides.alert || ((m) => alerts.push(String(m))),
    EpubStorage: storage,
    EpubAnchor: overrides.EpubAnchor || global.EpubAnchor,
    Utils: overrides.Utils || global.Utils
  };
  if (overrides.clock) {
    sandboxExtras.setTimeout = overrides.clock.setTimeout;
    sandboxExtras.clearTimeout = overrides.clock.clearTimeout;
    sandboxExtras.Date = { now: overrides.clock.DateNow };
  }
  const Highlights = loadIsolatedWindowExport('src/reader/highlights.js', 'Highlights', sandboxExtras);
  return {
    Highlights,
    document,
    elements,
    ensureElement,
    colorButtons,
    window: win,
    EpubStorage: storage,
    alerts,
    emitSync: (ev) => syncListeners.forEach((fn) => fn(ev)),
    syncListenerCount: () => syncListeners.size
  };
}

function createAnnotationsCtx(overrides = {}) {
  const { document, elements, ensureElement } = createMockDocument([
    'annotation-popup', 'annotation-body', 'annotation-title', 'annotation-close'
  ]);
  const popup = ensureElement('annotation-popup');
  popup.open = false;
  popup.showModal = overrides.showModal || (() => { popup.open = true; });
  popup.close = overrides.close || (() => { popup.open = false; });

  const link = overrides.link || {
    href: overrides.href ?? '#note-1',
    attributes: {},
    innerHTML: overrides.linkHtml ?? '<sup>1</sup>',
    textContent: overrides.linkText ?? '1',
    getAttribute(name) { return this.attributes[name] ?? null; },
    getAttributeNS(ns, name) { return this.attributes[`${ns}:${name}`] ?? this.attributes[name] ?? null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
    closest: overrides.closest || (() => null),
    querySelector: overrides.querySelector || (() => null)
  };
  if (overrides.attrs) {
    Object.assign(link.attributes, overrides.attrs);
  }

  const targetEl = overrides.targetEl || null;
  const doc = overrides.sourceDoc || {
    URL: overrides.docUrl || 'https://example.invalid/OEBPS/ch1.xhtml',
    getElementById: (id) => (targetEl && (id === targetEl.id || id === overrides.targetId) ? targetEl : null),
    querySelector: (sel) => {
      if (!targetEl) return null;
      if (sel.includes(targetEl.id || overrides.targetId || '__none__')) return targetEl;
      return null;
    }
  };
  if (!link.ownerDocument) link.ownerDocument = doc;

  const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
    document,
    window: overrides.window || createWindowMock(overrides.clock || null),
    Utils: overrides.Utils || global.Utils,
    ReaderRuntime: overrides.ReaderRuntime
  });

  return {
    Annotations,
    document,
    elements,
    ensureElement,
    link,
    sourceDoc: doc,
    ctx: {
      sourceDoc: doc,
      sectionHref: overrides.sectionHref || 'OEBPS/ch1.xhtml',
      spineIndex: overrides.spineIndex ?? 0
    }
  };
}

function makeSimpleTreeWalker(root, showMask = 0x04) {
  const nodes = [];
  const walk = (node) => {
    if (!node) return;
    if (showMask === 4 ? node.nodeType === 3 : node.nodeType === 1) {
      nodes.push(node);
    }
    const children = (node.childNodes && node.childNodes.length ? node.childNodes : node.children) || [];
    for (const c of children) walk(c);
  };
  walk(root);
  let idx = -1;
  return {
    currentNode: root,
    nextNode() {
      idx++;
      if (idx >= nodes.length) return null;
      this.currentNode = nodes[idx];
      return this.currentNode;
    }
  };
}

function createTreeElement(tagName, attrs = {}) {
  const el = {
    nodeType: 1,
    tagName: String(tagName || 'DIV').toUpperCase(),
    className: attrs.className || '',
    id: attrs.id || '',
    childNodes: [],
    children: [],
    parentNode: null,
    parentElement: null,
    attributes: { ...attrs },
    classList: createClassList((attrs.className || '').split(/\s+/).filter(Boolean)),
    getAttribute(name) {
      if (name === 'class') return this.className || null;
      if (name === 'id') return this.id || null;
      return this.attributes[name] !== undefined ? String(this.attributes[name]) : null;
    },
    hasAttribute(name) {
      if (name === 'id') return Boolean(this.id);
      if (name === 'class') return Boolean(this.className);
      return Object.prototype.hasOwnProperty.call(this.attributes, name);
    },
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      this.childNodes.push(child);
      if (child.nodeType === 1) this.children.push(child);
      return child;
    }
  };
  Object.defineProperty(el, 'textContent', {
    get() {
      return this.childNodes.map((c) => c.textContent || '').join('');
    },
    set(val) {
      this.childNodes = [];
      this.children = [];
      if (val !== null && val !== undefined && String(val) !== '') {
        this.appendChild(createTreeText(String(val)));
      }
    }
  });
  return el;
}

function createTreeText(text) {
  let _val = String(text ?? '');
  return {
    nodeType: 3,
    get data() { return _val; },
    set data(v) { _val = String(v ?? ''); },
    get textContent() { return _val; },
    set textContent(v) { _val = String(v ?? ''); },
    get nodeValue() { return _val; },
    set nodeValue(v) { _val = String(v ?? ''); },
    parentNode: null,
    parentElement: null
  };
}

module.exports = {
  extractHtmlIds,
  createMockRenderer,
  createPanelControllerMock,
  createWindowMock,
  READER_UI_IDS,
  createReaderUiHarness,
  createSearchHarness,
  createBookmarksHarness,
  createTocHarness,
  createImageViewerHarness,
  createHighlightsHarness,
  createAnnotationsCtx,
  makeSimpleTreeWalker,
  createTreeElement,
  createTreeText
};
