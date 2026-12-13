'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadWindowScript } = require('../../helpers/browser_env');

loadWindowScript('src/utils/utils.js');
loadWindowScript('src/engine/epub-anchor.js');
loadWindowScript('src/engine/epub-renderer.js');

function createDomSandbox({ width = 801, height = 600, scrollHeight = 1200, caretMatch = null, selection = null } = {}) {
  const listeners = new WeakMap();

  class MockNode {
    constructor(nodeType, tagName = '') {
      this.nodeType = nodeType;
      this.tagName = tagName ? tagName.toUpperCase() : '';
      this.nodeName = this.tagName || (nodeType === 3 ? '#text' : '#document');
      this.parentNode = null;
      this.childNodes = [];
      this.dataset = {};
      this._attrMap = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => { cls.forEach((c) => this.classList._set.add(c)); },
        remove: (...cls) => { cls.forEach((c) => this.classList._set.delete(c)); },
        contains: (c) => this.classList._set.has(c)
      };
      this.style = {};
      this.id = '';
      this._rect = { left: 20, top: 40, width: 120, height: 24, right: 140, bottom: 64 };
      this._scrollLeft = 0;
      this._scrollTop = 0;
      this.offsetWidth = width;
      this.offsetHeight = 200;
      this.clientWidth = width;
      this.clientHeight = height;
      this.scrollWidth = width;
      this.scrollHeight = scrollHeight;
    }

    get className() {
      return Array.from(this.classList._set).join(' ');
    }
    set className(val) {
      this.classList._set = new Set(String(val || '').trim().split(/\s+/).filter(Boolean));
    }

    get scrollLeft() { return this._scrollLeft; }
    set scrollLeft(v) { this._scrollLeft = Number(v) || 0; }
    get scrollTop() { return this._scrollTop; }
    set scrollTop(v) { this._scrollTop = Number(v) || 0; }

    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }

    get data() {
      return this.nodeType === 3 ? (this._text || '') : '';
    }

    get textContent() {
      if (this.nodeType === 3) return this._text || '';
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      if (this.nodeType === 3) {
        this._text = String(v ?? '');
      } else {
        this.childNodes = [];
        if (v !== '' && v !== null && v !== undefined) {
          this.appendChild(createTextNode(String(v)));
        }
      }
    }

    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
    }

    get firstChild() { return this.childNodes[0] || null; }

    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }

    prepend(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.unshift(child);
      return child;
    }

    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }

    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    get attributes() {
      return Array.from(this._attrMap.entries(), ([name, value]) => ({ name, value }));
    }

    setAttribute(name, value) {
      const val = String(value);
      this._attrMap.set(name, val);
      if (name === 'id') this.id = val;
      if (name === 'style') {
        const decls = val.split(';');
        for (const d of decls) {
          const [k, v] = d.split(':');
          if (k && v) {
            const prop = k.trim().replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            this.style[prop] = v.trim();
          }
        }
      }
      if (name === 'class') this.className = val;
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = val;
      }
    }

    setAttributeNS(_ns, name, value) { this.setAttribute(name, value); }

    getAttribute(name) {
      if (name === 'id' && this.id) return this.id;
      if (name === 'class') return this.className || null;
      if (this._attrMap.has(name)) return this._attrMap.get(name);
      return null;
    }

    getAttributeNS(_ns, name) { return this.getAttribute(name); }
    hasAttribute(name) { return this._attrMap.has(name) || (name === 'id' && !!this.id); }
    removeAttribute(name) { this._attrMap.delete(name); }
    removeAttributeNS(_ns, name) { this._attrMap.delete(name); }

    getBoundingClientRect() {
      if (this.dataset && this.dataset.spineIndex !== undefined) {
        return this._rect;
      }
      return { left: 0, top: 0, width, height, right: width, bottom: height };
    }

    addEventListener(type, fn) {
      if (!listeners.has(this)) listeners.set(this, new Map());
      const m = listeners.get(this);
      if (!m.has(type)) m.set(type, []);
      m.get(type).push(fn);
    }

    dispatchEvent(type, ev = {}) {
      const m = listeners.get(this);
      const list = m?.get(type) || [];
      const event = {
        preventDefault() {},
        stopPropagation() {},
        target: this,
        ...ev
      };
      for (const fn of [...list]) fn(event);
    }

    scrollBy(opts = {}) {
      if (opts.top) this.scrollTop += opts.top;
      if (opts.left) this.scrollLeft += opts.left;
    }

    scrollIntoView() {}

    closest(sel) {
      const wanted = String(sel || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      let cur = this;
      while (cur && cur.nodeType === 1) {
        const matched = wanted.some((w) => {
          if (w.startsWith('.')) return cur.classList.contains(w.slice(1));
          if (w.startsWith('#')) return cur.id.toLowerCase() === w.slice(1);
          return cur.tagName.toLowerCase() === w;
        });
        if (matched) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }

    querySelectorAll(sel) {
      const out = [];
      const rawParts = String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
      const matchOne = (el, rule) => {
        if (rule === '*') return true;
        if (rule === 'style') return el.tagName === 'STYLE';
        if (rule === 'a') return el.tagName === 'A';
        if (rule === 'img' || rule === 'img, image') return el.tagName === 'IMG' || el.tagName === 'IMAGE';
        if (rule === '.epub-chapter') return el.classList.contains('epub-chapter');
        if (rule === '.epub-chapter[data-vp-width]') {
          return el.classList.contains('epub-chapter') && el.dataset.vpWidth !== undefined;
        }
        if (rule.startsWith('.')) return el.classList.contains(rule.slice(1));
        if (rule.startsWith('#')) return el.id === rule.slice(1);
        const tagAttrMatch = /^([a-z0-9]+)\[([^\]=]+)="([^"]*)"\]$/i.exec(rule);
        if (tagAttrMatch) {
          return el.tagName === tagAttrMatch[1].toUpperCase() && el.getAttribute(tagAttrMatch[2].trim()) === tagAttrMatch[3];
        }
        const tagHasAttrMatch = /^([a-z0-9]+)\[([^\]=]+)\]$/i.exec(rule);
        if (tagHasAttrMatch) {
          return el.tagName === tagHasAttrMatch[1].toUpperCase() && el.hasAttribute(tagHasAttrMatch[2].trim());
        }
        if (rule.startsWith('[') && rule.endsWith(']')) {
          const inner = rule.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq < 0) return el.hasAttribute(inner);
          const attr = inner.slice(0, eq).trim();
          const val = inner.slice(eq + 1).replace(/^['"]|['"]$/g, '').trim();
          return el.getAttribute(attr) === val;
        }
        return el.tagName === rule.toUpperCase();
      };
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.nodeType === 1) {
            if (rawParts.some((r) => matchOne(c, r))) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
  }

  function createTextNode(text) {
    const t = new MockNode(3);
    t._text = String(text || '');
    return t;
  }

  function makeDocument(tagRoot = 'html') {
    const doc = new MockNode(9);
    const html = new MockNode(1, tagRoot);
    const head = new MockNode(1, 'head');
    const body = new MockNode(1, 'body');
    html.appendChild(head);
    html.appendChild(body);
    doc.appendChild(html);
    doc.documentElement = html;
    doc.head = head;
    doc.body = body;
    doc.adoptedStyleSheets = [];
    doc.createElement = (tag) => {
      const el = new MockNode(1, tag);
      el.ownerDocument = doc;
      return el;
    };
    doc.createTextNode = (txt) => {
      const t = createTextNode(txt);
      t.ownerDocument = doc;
      return t;
    };
    doc.adoptNode = (n) => {
      n.parentNode = null;
      const setOwner = (cur) => {
        cur.ownerDocument = doc;
        for (const c of cur.childNodes || []) setOwner(c);
      };
      setOwner(n);
      return n;
    };
    doc.getElementById = (id) => doc.querySelector(`#${id}`);
    doc.createRange = () => {
      const r = {
        startContainer: null,
        startOffset: 0,
        endContainer: null,
        endOffset: 0,
        setStart(n, o) { this.startContainer = n; this.startOffset = o; },
        setEnd(n, o) { this.endContainer = n; this.endOffset = o; },
        selectNodeContents(n) { this.startContainer = n; this.startOffset = 0; this.endContainer = n; this.endOffset = (n?.childNodes?.length || n?.data?.length || 0); },
        comparePoint(node, offset) {
          if (node !== this.startContainer) return -1;
          if (offset < this.startOffset) return -1;
          if (offset > this.endOffset) return 1;
          return 0;
        },
        getClientRects() {
          return this._clientRects || [
            { left: 20, top: 40, width: 100, height: 20, right: 120, bottom: 60 },
            { left: 420, top: 40, width: 80, height: 20, right: 500, bottom: 60 }
          ];
        },
        getBoundingClientRect() {
          return { left: 20, top: 40, width: 480, height: 20, right: 500, bottom: 60 };
        }
      };
      return r;
    };
    doc.createTreeWalker = (root, _whatToShow, filter) => {
      const list = [];
      const walk = (n) => {
        if (n.nodeType === 3) {
          const accepted = !filter || filter.acceptNode(n) === 1;
          if (accepted) list.push(n);
          return;
        }
        if (n.nodeType === 1 && filter) {
          const res = filter.acceptNode(n);
          if (res === 2) return;
        }
        for (const c of n.childNodes) walk(c);
      };
      walk(root);
      let idx = -1;
      return {
        nextNode() {
          idx += 1;
          return idx < list.length ? list[idx] : null;
        }
      };
    };
    doc.caretRangeFromPoint = (x, y) => {
      if (typeof caretMatch === 'function') return caretMatch(doc, x, y);
      const firstText = doc.createTreeWalker(body).nextNode();
      return firstText ? { startContainer: firstText, startOffset: 1 } : null;
    };
    return doc;
  }

  class MockCSSStyleSheet {
    constructor() { this.text = ''; }
    replaceSync(t) { this.text = String(t || ''); }
  }

  class MockHighlight {
    constructor(...ranges) { this.ranges = ranges; this.size = ranges.length; }
    add(r) { this.ranges.push(r); this.size = this.ranges.length; }
  }

  const iframeDoc = makeDocument();
  const win = {
    CSSStyleSheet: MockCSSStyleSheet,
    Highlight: MockHighlight,
    CSS: { highlights: new Map() },
    getComputedStyle(el) {
      return {
        marginBottom: el?.style?.marginBottom || '48px',
        writingMode: el?.style?.writingMode || 'horizontal-tb'
      };
    },
    getSelection() {
      return selection || { isCollapsed: true, rangeCount: 0 };
    },
    addEventListener() {},
    removeEventListener() {}
  };

  const iframe = new MockNode(1, 'iframe');
  iframe.contentDocument = iframeDoc;
  iframe.contentWindow = win;
  iframe.clientWidth = width;
  iframe.clientHeight = height;
  Object.defineProperty(iframe, 'srcdoc', {
    configurable: true,
    get() { return this._srcdoc || ''; },
    set(val) {
      this._srcdoc = String(val || '');
      const st = iframeDoc.createElement('div');
      st.setAttribute('id', 'epub-stage');
      st.clientWidth = width;
      st.clientHeight = height;
      st.scrollWidth = width;
      st.scrollHeight = scrollHeight;
      iframeDoc.body.replaceChildren(st);
      queueMicrotask(() => {
        if (typeof iframe.onload === 'function') iframe.onload();
      });
    }
  });

  const container = new MockNode(1, 'div');
  container.clientWidth = width;
  container.clientHeight = height;
  container._innerWidth = width;
  container._innerHeight = height;

  const hostDoc = makeDocument();
  hostDoc.createElement = (tag) => {
    if (String(tag).toLowerCase() === 'iframe') return iframe;
    return new MockNode(1, tag);
  };

  function parseHtmlIntoDoc(html) {
    const d = makeDocument();
    const styleMatch = /<style[^>]*>([\s\S]*?)<\/style>/gi;
    let m;
    while ((m = styleMatch.exec(html)) !== null) {
      const st = d.createElement('style');
      st.textContent = m[1];
      d.head.appendChild(st);
    }
    const bodyAttrsMatch = /<body([^>]*)>/i.exec(html);
    if (bodyAttrsMatch) {
      for (const am of bodyAttrsMatch[1].matchAll(/([a-zA-Z:_-]+)\s*=\s*"([^"]*)"/g)) {
        d.body.setAttribute(am[1], am[2]);
      }
    }
    const vpMatch = /<meta[^>]+name="viewport"[^>]+content="([^"]*)"/i.exec(html);
    if (vpMatch) {
      const meta = d.createElement('meta');
      meta.setAttribute('name', 'viewport');
      meta.setAttribute('content', vpMatch[1]);
      d.head.appendChild(meta);
    }
    const bodyContent = (/<body[^>]*>([\s\S]*?)<\/body>/i.exec(html)?.[1] || html)
      .replace(/<script[\s\S]*?<\/script>/gi, (s) => {
        const sc = d.createElement('script');
        sc.textContent = s;
        return '';
      });
    const stripped = bodyContent
      .replace(/<\/?(?:p|div|section|aside|span|script|img|meta|link|a)[^>]*>/gi, '\n')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const p = d.createElement('p');
    p.textContent = stripped.join(' ');
    d.body.appendChild(p);
    if (/<script/i.test(html)) d.body.appendChild(d.createElement('script'));
    if (/<meta[^>]+http-equiv="refresh"/i.test(html)) {
      const mr = d.createElement('meta');
      mr.setAttribute('http-equiv', 'refresh');
      d.head.appendChild(mr);
    }
    return d;
  }

  return {
    container,
    iframe,
    iframeDoc,
    win,
    hostDoc,
    MockDOMParser: class {
      parseFromString(str) { return parseHtmlIntoDoc(str); }
    }
  };
}

function createFakeBook(chapters, opts = {}) {
  return {
    spine: chapters.map((ch, index) => ({
      index,
      href: ch.href || `ch${index}.xhtml`,
      zipPath: `OEBPS/${ch.href || `ch${index}.xhtml`}`
    })),
    metadata: { layout: opts.layout || 'reflowable', direction: opts.direction || 'ltr' },
    async getSectionRawHtml(i) { return chapters[i].html; },
    async getRewrittenCss(path) { return opts.cssByPath?.[path] || ''; },
    async rewriteCssText(css) { return css; },
    async getAssetBlobUrl(path) { return `blob:mock/${path}`; },
    resolveHref(_base, href) {
      const [base, frag = ''] = String(href || '').split('#');
      const idx = this.spine.findIndex((s) => s.href === base || s.zipPath === base);
      return { zipPath: idx >= 0 ? this.spine[idx].zipPath : '', fragment: frag, spineIndex: idx };
    },
    progressFromAnchor(s, offset, chapterLen) {
      const total = Math.max(1, this.spine.length);
      const frac = chapterLen > 0 ? Math.max(0, Math.min(1, offset / chapterLen)) : 0;
      return (s + frac) / total;
    }
  };
}

test.describe('EpubRenderer 沙箱结构契约与运行态行为', () => {
  const origDoc = global.document;
  const origWin = global.window;
  const origDOMParser = global.DOMParser;
  const origNodeFilter = global.NodeFilter;

  test.beforeEach(() => {
    global.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
  });

  test.afterEach(() => {
    global.document = origDoc;
    global.window = origWin;
    global.DOMParser = origDOMParser;
    global.NodeFilter = origNodeFilter;
  });

  test.it('强制使用 sandbox="allow-same-origin" 且严禁 allow-scripts，图片弹窗全屏规则就位', () => {
    const src = fs.readFileSync(path.resolve('src/engine/epub-renderer.js'), 'utf8');
    const sandboxMatches = Array.from(src.matchAll(/setAttribute\(\s*['"]sandbox['"]\s*,\s*['"]([^'"]*)['"]\s*\)/g));
    assert.equal(sandboxMatches.length, 1);
    assert.equal(sandboxMatches[0][1], 'allow-same-origin');
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert.ok(!codeOnly.includes('allow-scripts'));

    const cssSrc = fs.readFileSync(path.resolve('src/reader/reader.css'), 'utf8');
    const blockMatch = cssSrc.match(/\.image-viewer-overlay\s*\{[\s\S]*?\}/);
    assert.ok(blockMatch);
    assert.ok(blockMatch[0].includes('width: 100vw'));
    assert.ok(blockMatch[0].includes('max-width: none'));
    assert.ok(cssSrc.includes('.image-viewer-overlay::backdrop'));
  });

  test.it('运行态: 分页加载剥离危险标签/作者 !important，userSheet 含主题/字号/accent 且双栏对齐偶数宽度', async () => {
    const sb = createDomSandbox({ width: 901, height: 600 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);
    const book = createFakeBook([
      {
        href: 'ch0.xhtml',
        html: `<html><head><meta http-equiv="REFRESH" content="0"><style>@charset "utf-8"; body { background: red !important; font-size: 9px !important; }</style></head><body name="notes" class="fn-body"><script>evil()</script><p>Hello World chapter zero text content</p></body></html>`
      }
    ]);

    await renderer.loadBook(book, {
      layout: 'paginated',
      spread: 'auto',
      typography: { fontSize: 20, lineHeight: 1.8, fontFamily: '', paragraphIndent: true },
      themeVars: { bg: '#1a1a1a', color: '#d4d0c8', accent: '#ff6b81' }
    });
    await renderer.display(0);

    assert.equal(sb.iframe.getAttribute('sandbox'), 'allow-same-origin');
    assert.equal(sb.iframeDoc.body.querySelectorAll('script').length, 0);
    assert.equal(sb.iframeDoc.head.querySelectorAll('[http-equiv="refresh"]').length, 0);
    const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
    assert.ok(authorCss.includes('@layer epub-author'));
    assert.ok(!authorCss.includes('@charset'));
    assert.ok(!authorCss.includes('!important'));

    const userCss = sb.iframeDoc.adoptedStyleSheets[2].text;
    assert.ok(userCss.includes('#1a1a1a !important'));
    assert.ok(userCss.includes('20px !important'));
    assert.ok(userCss.includes('#ff6b81 !important'));

    const baseCss = sb.iframeDoc.adoptedStyleSheets[0].text;
    assert.ok(baseCss.includes('width:900px'), '901px 奇宽双栏容器应对齐为 900px 偶数舞台防劈字');
    const sec = sb.iframeDoc.getElementById('epub-stage').querySelector('.epub-chapter');
    assert.equal(sec.dataset.bodyName, 'notes');

    // 验证运行态排版与主题实时切换
    renderer.setTypography({ fontSize: 24, lineHeight: 2.0, fontFamily: 'sans-serif', paragraphIndent: false });
    assert.ok(sb.iframeDoc.adoptedStyleSheets[2].text.includes('24px !important'));
    renderer.setThemeVars({ bg: '#f8f0dc', color: '#3e2f1c', accent: '#9e3826' });
    assert.ok(sb.iframeDoc.adoptedStyleSheets[2].text.includes('#9e3826 !important'));
    await renderer.setSpread('none');
    assert.ok(sb.iframeDoc.adoptedStyleSheets[0].text.includes('column-width:821px'));

    renderer.destroy();
    assert.equal(sb.iframe.onload, null);
  });

  test.it('运行态: display({ spineIndex, ratio }) 按章内字符比例精准定位', async () => {
    const sb = createDomSandbox({ width: 700, height: 600 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);
    const book = createFakeBook([
      { href: 'ch0.xhtml', html: '<body><p>Alpha zero chapter text</p></body>' },
      { href: 'ch1.xhtml', html: '<body><p>' + 'A'.repeat(100) + '</p></body>' }
    ]);
    await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
    await renderer.display({ spineIndex: 1, ratio: 0.5 });

    const loc = renderer.getCurrentLocation();
    assert.equal(loc.spineIndex, 1);
    assert.ok(loc.anchor.startsWith('p:1:'));
    renderer.destroy();
  });

  test.it('运行态: 滚动模式切换、prepend 升序定位、短章自动补齐、resize 固定版式重缩放及 wheel 事件转发', async () => {
    const sb = createDomSandbox({ width: 800, height: 600, scrollHeight: 400 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);
    const wheelEvents = [];
    renderer.on('wheel', (ev) => wheelEvents.push(ev));

    const book = createFakeBook([
      { href: 'ch0.xhtml', html: '<html><head><meta name="viewport" content="width=400,height=600"></head><body><p>Ch0 content</p></body></html>' },
      { href: 'ch1.xhtml', html: '<body><p>Ch1 short content</p></body>' },
      { href: 'ch2.xhtml', html: '<body><p>Ch2 short content</p></body>' }
    ], { layout: 'pre-paginated' });

    await renderer.loadBook(book, { layout: 'paginated' });
    await renderer.display(1);

    // wheel 转发而非绕锁直接翻页
    sb.iframeDoc.dispatchEvent('wheel', { deltaX: 0, deltaY: 120 });
    assert.equal(wheelEvents.length, 1);

    await renderer.setLayout('scrolled');
    const stage = sb.iframeDoc.getElementById('epub-stage');
    stage.scrollHeight = 400; // 短于视口 600 + 400
    await new Promise((r) => setTimeout(r, 20));
    const chaptersAfterFill = stage.querySelectorAll('.epub-chapter');
    assert.ok(chaptersAfterFill.length >= 2, '短章应自动预加载续章填满视口');

    // prepend 上一章后 getCurrentLocation 仍按 spineIndex 升序判定可视章
    stage.scrollTop = 0;
    await renderer.prev();
    const loc = renderer.getCurrentLocation();
    assert.equal(loc.spineIndex, 0);

    // pre-paginated resize 重算缩放
    sb.container.clientWidth = 400;
    sb.container.clientHeight = 300;
    await renderer.display(0);
    renderer.resize();
    const fixedSec = stage.querySelector('.epub-chapter');
    assert.ok(String(fixedSec.style.transform || '').includes('scale(0.5000)'));

    renderer.destroy();
    assert.equal(sb.container.childNodes.length, 0);
  });

  test.it('运行态: highlight-click 校验 collapsed 与命中最小矩形，非命中与划词不误弹', async () => {
    let fakeSelection = { isCollapsed: true, rangeCount: 0 };
    const sb = createDomSandbox({
      width: 800,
      height: 600,
      selection: fakeSelection
    });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;

    const renderer = EpubRenderer.create(sb.container);
    const clicks = [];
    renderer.on('highlight-click', (p) => clicks.push(p));

    const book = createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>Highlight clickable target</p></body>' }]);
    await renderer.loadBook(book, { layout: 'paginated' });
    await renderer.display(0);

    renderer.setHighlights([{ id: 'r:0:0:9', cfi: 'r:0:0:9', s: 0, o: 0, e: 9, text: 'Highlight', color: '#ffeb3b' }]);
    assert.equal(sb.win.CSS.highlights.get('hl-yellow')?.size, 1);

    // 点击第二栏命中的小矩形 (x=450, y=50)
    sb.iframeDoc.dispatchEvent('click', { clientX: 450, clientY: 50 });
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].rect.width, 80, '多栏跨栏高亮应取实际点击命中的单栏矩形');

    // 点击空白处不触发 highlight-click
    sb.iframeDoc.dispatchEvent('click', { clientX: 300, clientY: 300 });
    assert.equal(clicks.length, 1);

    // 选区未折叠时不触发 highlight-click
    fakeSelection.isCollapsed = false;
    sb.iframeDoc.dispatchEvent('click', { clientX: 450, clientY: 50 });
    assert.equal(clicks.length, 1);

    renderer.destroy();
    assert.equal(sb.win.CSS.highlights.size, 0);
  });

  test.it('运行态: display 未命中目标时告警安全返回，blank-click / link-click / external-link-click 路由清晰', async () => {
    const sb = createDomSandbox({ width: 700, height: 600 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);
    const events = { blank: 0, link: [], external: [] };
    renderer.on('blank-click', () => { events.blank++; });
    renderer.on('link-click', (p) => events.link.push(p.href));
    renderer.on('external-link-click', (p) => events.external.push(p.href));

    const book = createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>Link routing chapter</p></body>' }]);
    await renderer.loadBook(book, { layout: 'paginated' });
    await renderer.display(0);
    await renderer.display('nonexistent.xhtml');

    const intLink = sb.iframeDoc.createElement('a');
    intLink.setAttribute('href', 'ch1.xhtml#n1');
    sb.iframeDoc.dispatchEvent('click', { target: intLink, clientX: 10, clientY: 10 });
    assert.deepEqual(events.link, ['ch1.xhtml#n1']);

    const extLink = sb.iframeDoc.createElement('a');
    extLink.setAttribute('href', 'https://example.com');
    sb.iframeDoc.dispatchEvent('click', { target: extLink, clientX: 10, clientY: 10 });
    assert.deepEqual(events.external, ['https://example.com']);

    sb.iframeDoc.dispatchEvent('click', { target: sb.iframeDoc.body, clientX: 250, clientY: 250 });
    assert.equal(events.blank, 1);
    renderer.destroy();
  });

  test.it('运行态: 双栏奇数列自动插入 .epub-tail-spacer 补白页并支持 next/prev 跨章与 setLayout(paginated) 切回', async () => {
    const sb = createDomSandbox({ width: 920, height: 600 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);
    const book = createFakeBook([
      { href: 'ch0.xhtml', html: '<body><p>Chapter zero content</p></body>' },
      { href: 'ch1.xhtml', html: '<body><p>Chapter one content</p></body>' }
    ]);
    await renderer.loadBook(book, { layout: 'paginated', spread: 'auto' });
    await renderer.display(0);

    const stage = sb.iframeDoc.getElementById('epub-stage');
    stage.scrollWidth = 1350; // odd columns (3 cols in 2-col view)
    renderer.resize();
    assert.equal(stage.querySelectorAll('.epub-tail-spacer').length, 1);

    assert.equal(await renderer.next(), true);
    assert.equal(await renderer.prev(), true);
    await renderer.setLayout('scrolled');
    await renderer.setLayout('paginated');
    assert.equal(renderer.getCurrentLocation().spineIndex, 0);
    renderer.destroy();
  });

  test.it('运行态: 内联 <style> 经 rewriteCssText 改写且 scrolled 窗口顶部回收计算 marginBottom 偏移', async () => {
    const rewrittenCalls = [];
    const sb = createDomSandbox({ width: 800, height: 600, scrollHeight: 1500 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);
    const book = createFakeBook([
      { href: 'ch0.xhtml', html: '<html><head><style>body { background-image: url(../Images/bg.png); }</style></head><body><p>C0</p></body></html>' },
      { href: 'ch1.xhtml', html: '<body><p>C1</p></body>' },
      { href: 'ch2.xhtml', html: '<body><p>C2</p></body>' },
      { href: 'ch3.xhtml', html: '<body><p>C3</p></body>' }
    ]);
    book.rewriteCssText = async (css) => {
      rewrittenCalls.push(css);
      return css.replace('../Images/bg.png', 'blob:bg');
    };
    await renderer.loadBook(book, { layout: 'scrolled' });
    await renderer.display(0);
    assert.equal(rewrittenCalls.length, 1);
    assert.ok(sb.iframeDoc.adoptedStyleSheets[1].text.includes('blob:bg'));

    const stage = sb.iframeDoc.getElementById('epub-stage');
    stage.scrollTop = 1000;
    await renderer.next();
    await renderer.next();
    await renderer.next();
    assert.ok(stage.querySelectorAll('.epub-chapter').length <= 3, 'scrolled 滑动窗口最多保留 3 章');
    renderer.destroy();
  });

  test.it('运行态: setSearchHighlight 渲染 search-hit 高亮桶并在传 null 时清除', async () => {
    const sb = createDomSandbox({ width: 700, height: 600 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);
    const book = createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>Find target phrase in text</p></body>' }]);
    await renderer.loadBook(book, { layout: 'paginated' });
    await renderer.display(0);

    renderer.setSearchHighlight({ s: 0, o: 5, e: 11 });
    assert.equal(sb.win.CSS.highlights.get('search-hit')?.size, 1);

    renderer.setSearchHighlight(null);
    assert.equal(sb.win.CSS.highlights.get('search-hit'), undefined);
    renderer.destroy();
  });

  test.it('运行态: 竖排书籍 (writingMode=vertical-rl) 在 baseSheet 注入 writing-mode: vertical-rl 并支持翻页', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);
    const book = createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>竖排文本段落</p></body>' }]);
    book.metadata.writingMode = 'vertical-rl';
    await renderer.loadBook(book, { layout: 'paginated' });
    await renderer.display(0);

    assert.ok(sb.iframeDoc.adoptedStyleSheets[0].text.includes('writing-mode: vertical-rl;'));
    const loc = renderer.getCurrentLocation();
    assert.equal(loc.spineIndex, 0);
    renderer.destroy();
  });

  test.it('运行态: XHTML 回退展开自闭合标签、重叠高亮优先命中内层、@font-face 提层与暗黑代码表格可读性', async () => {
    const sb = createDomSandbox({
      width: 800,
      height: 600,
      caretMatch: (doc) => {
        const tn = doc.createTreeWalker(doc.body).nextNode();
        return tn ? { startContainer: tn, startOffset: 6 } : null;
      }
    });
    global.document = sb.hostDoc;
    const parserModes = [];
    global.DOMParser = class {
      parseFromString(str, mode) {
        parserModes.push({ mode, str });
        if (mode === 'application/xhtml+xml' && str.includes('Tom & Jerry')) {
          const errDoc = sb.hostDoc.createElement('doc');
          errDoc.querySelector = (s) => (s === 'parsererror' ? {} : null);
          return errDoc;
        }
        return new sb.MockDOMParser().parseFromString(str);
      }
    };

    const renderer = EpubRenderer.create(sb.container);
    const clicks = [];
    const links = [];
    const imgs = [];
    renderer.on('highlight-click', (p) => clicks.push(p.highlight.id));
    renderer.on('link-click', (p) => links.push(p));
    renderer.on('image-click', (p) => imgs.push(p));

    const book = createFakeBook([
      {
        href: 'ch0.xhtml',
        html: `<head><title/><style>@font-face { font-family: CustomF; src: url(f.woff2); }</style></head><body><p>Tom & Jerry overlap inner word test</p></body>`
      },
      {
        href: 'ch1.xhtml',
        html: `<body><p>Chapter one</p></body>`
      }
    ]);
    await renderer.loadBook(book, {
      layout: 'scrolled',
      themeVars: { bg: '#1a1a1a', color: '#d4d0c8', accent: '#ff6b81' }
    });
    await renderer.display(0);

    // 1. 回退 text/html 前展开 <title/>
    assert.equal(parserModes[0].mode, 'application/xhtml+xml');
    assert.equal(parserModes[1].mode, 'text/html');
    assert.ok(parserModes[1].str.includes('<title></title>'));

    // 2. @font-face 应提取到 @scope 外层且暗黑样式覆盖 pre/code/table & search-hit 文字色 & 图片宽高比
    const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
    const fontFaceIdx = authorCss.indexOf('@font-face');
    const scopeIdx = authorCss.indexOf('@scope');
    assert.ok(fontFaceIdx >= 0 && (scopeIdx < 0 || fontFaceIdx < scopeIdx), '@font-face 应位于 @scope 之外');

    const baseCss = sb.iframeDoc.adoptedStyleSheets[0].text;
    assert.ok(baseCss.includes('::highlight(search-hit)') && baseCss.includes('color:'), 'search-hit 应显式设定高对比度文字色');
    assert.ok(baseCss.includes('width: auto') && baseCss.includes('object-fit: contain'), '高竖图应保持宽高比防压扁');
    const userCss = sb.iframeDoc.adoptedStyleSheets[2].text;
    assert.ok(userCss.includes('pre') && userCss.includes('code') && userCss.includes('table'), '主题样式应覆盖 pre/code/table');

    // 3. 重叠高亮命中内层最短区间
    renderer.setHighlights([
      { id: 'r:0:0:20', s: 0, o: 0, e: 20, color: '#ffeb3b' },
      { id: 'r:0:5:10', s: 0, o: 5, e: 10, color: 'transparent', note: 'inner' }
    ]);
    sb.iframeDoc.dispatchEvent('click', { clientX: 50, clientY: 50 });
    assert.equal(clicks[0], 'r:0:5:10', '嵌套高亮点击应优先命中内层较短区间');

    // 4. link-click 携带 sourceSpineIndex，且 <a> 内包裹 <img> 时优先触发 link-click 而非 image-click
    const stage = sb.iframeDoc.getElementById('epub-stage');
    const sec0 = stage.querySelector('.epub-chapter');
    const wrappedAnchor = sb.iframeDoc.createElement('a');
    wrappedAnchor.setAttribute('href', '#sec3');
    const innerImg = sb.iframeDoc.createElement('img');
    innerImg.setAttribute('src', 'blob:mock/icon.png');
    wrappedAnchor.appendChild(innerImg);
    sec0.appendChild(wrappedAnchor);
    sb.iframeDoc.dispatchEvent('click', { target: innerImg, clientX: 10, clientY: 10 });
    assert.equal(links.length, 1);
    assert.equal(links[0].sourceSpineIndex, 0);
    assert.equal(imgs.length, 0, '<a> 内包裹的 <img> 点击不应被 ImageViewer 截胡');

    renderer.destroy();
  });

  test.it('运行态: mount() 未完成时调用 destroy() 立即 settle 不死锁，且 display 无效目标返回 false', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    global.document = sb.hostDoc;
    global.DOMParser = sb.MockDOMParser;
    const renderer = EpubRenderer.create(sb.container);

    // 阻止 onload 立即触发，模拟挂载未就绪时即被销毁
    Object.defineProperty(sb.iframe, 'srcdoc', {
      configurable: true,
      get() { return ''; },
      set() {}
    });
    const mountPromise = renderer.mount();
    renderer.destroy();

    const outcome = await Promise.race([
      mountPromise.then(() => 'resolved', (err) => `rejected:${err.name}`),
      new Promise((r) => setTimeout(() => r('hung'), 80))
    ]);
    assert.notEqual(outcome, 'hung', 'mount() 在 destroy() 后绝不得永久挂起');

    // 正常实例 display 无效目标应显式返回 false 而非静默 undefined
    const sb2 = createDomSandbox({ width: 800, height: 600 });
    global.document = sb2.hostDoc;
    const r2 = EpubRenderer.create(sb2.container);
    await r2.loadBook(createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>hi</p></body>' }]));
    assert.equal(await r2.display('missing.xhtml'), false);
    assert.equal(await r2.display(0), true);
    r2.destroy();
  });

  test.it('运行态: 主动剥离书内远程字体/@import/媒体与内联外链，保留本地资源与超链接外跳', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    global.document = sb.hostDoc;

    // 构造支持 link / style / img / video / image / a / span[style] 的 MockDOMParser
    global.DOMParser = class {
      parseFromString() {
        const doc = new sb.MockDOMParser().parseFromString('<body><p>安全正文</p></body>');
        const linkPreload = doc.createElement('link');
        linkPreload.setAttribute('rel', 'preload');
        linkPreload.setAttribute('as', 'font');
        linkPreload.setAttribute('href', 'https://fastly.jsdelivr.net/font.woff2');
        doc.head.appendChild(linkPreload);

        const st = doc.createElement('style');
        st.textContent = [
          '@import url("https://cdn.example.com/ext.css");',
          '@font-face { font-family: "HYQiHei"; src: url("https://fastly.jsdelivr.net/gh/Sec-ant/weread-scraper/public/fonts/HYQiHei_50S.woff2") format("woff2"); }',
          'body { background-image: url("//cdn.example.com/bg.png"); }'
        ].join('\n');
        doc.head.appendChild(st);

        const span = doc.createElement('span');
        span.setAttribute('style', 'background-image: url("https://tracker.example.com/px.png"); color: red;');
        span.textContent = '行内样式';
        doc.body.appendChild(span);

        const imgRemote = doc.createElement('img');
        imgRemote.setAttribute('src', 'https://tracker.example.com/cover.png');
        imgRemote.setAttribute('srcset', 'https://tracker.example.com/2x.png 2x, local.png 1x');
        imgRemote.setAttribute('alt', '封面');
        doc.body.appendChild(imgRemote);

        const videoEl = doc.createElement('video');
        videoEl.setAttribute('poster', '//cdn.example.com/poster.jpg');
        videoEl.setAttribute('src', 'https://cdn.example.com/v.mp4');
        doc.body.appendChild(videoEl);

        const svgImg = doc.createElement('image');
        svgImg.setAttribute('href', 'https://cdn.example.com/svg.png');
        doc.body.appendChild(svgImg);

        const extLink = doc.createElement('a');
        extLink.setAttribute('href', 'https://example.com/ref');
        extLink.textContent = '外部参考';
        doc.body.appendChild(extLink);
        return doc;
      }
    };

    const renderer = EpubRenderer.create(sb.container);
    const fakeBook = createFakeBook([{ href: 'ch0.xhtml', html: 'stub' }]);
    fakeBook.resolveHref = (_base, href) => {
      const [base, frag = ''] = String(href || '').split('#');
      const idx = fakeBook.spine.findIndex((s) => s.href === base || s.zipPath === base);
      return { zipPath: idx >= 0 ? fakeBook.spine[idx].zipPath : `OEBPS/${base}`, fragment: frag, spineIndex: idx };
    };
    await renderer.loadBook(fakeBook);
    await renderer.display(0);

    const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
    assert.ok(!authorCss.includes('fastly.jsdelivr.net') && !authorCss.includes('cdn.example.com'), 'authorSheet 不得残留任何远程 CSS URL');
    assert.ok(!authorCss.includes('HYQiHei'), '纯远程 @font-face 应整块移除');

    const sec = sb.iframeDoc.getElementById('epub-stage').querySelector('.epub-chapter');
    assert.equal(sec.querySelectorAll('link').length, 0, '章节中不得残留 <link preload>');
    const span = sec.querySelectorAll('span')[0];
    assert.ok(!span.getAttribute('style').includes('tracker.example.com') && span.getAttribute('style').includes('none'), '内联 style 远程 url 应替换为 none');
    const img = sec.querySelectorAll('img')[0];
    assert.equal(img.getAttribute('src'), null, '远程 img[src] 应被移除');
    assert.equal(img.getAttribute('srcset'), 'blob:mock/OEBPS/local.png 1x', 'img[srcset] 应仅保留本地候选并转为 blob');
    const video = sec.querySelectorAll('video')[0];
    assert.equal(video.getAttribute('poster'), null, '远程 video[poster] 应被移除');
    assert.equal(video.getAttribute('src'), null, '远程 video[src] 应被移除');
    const svgImg = sec.querySelectorAll('image')[0];
    assert.equal(svgImg.getAttribute('href'), null, '远程 SVG <image href> 应被移除');
    const extAnchor = sec.querySelectorAll('a')[0];
    assert.equal(extAnchor.getAttribute('href'), 'https://example.com/ref', '普通 <a href> 外部跳转链接应完整保留');

    renderer.destroy();
  });

  test.it('运行态: 跨章带 #fragment 跳转与 prev() 跨章回翻在异步图片解码撑开布局后仍精确对齐', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    const origCss = global.CSS;
    global.document = sb.hostDoc;
    global.CSS = { escape: (s) => String(s) };

    // 1. 跨章带 #fragment 跳转：图片先在 400ms 窗口内解码撑开多栏，再由慢图在超时后继续撑开
    let currentImg1 = null;
    let currentImg2 = null;
    let stageWidth = 1568; // 2 页 (columnStepPx = 768)
    let fragRelFromStageContent = 800; // 第 2 页

    const origCreateElement = sb.iframeDoc.createElement.bind(sb.iframeDoc);
    const wrappedSetSrcdoc = Object.getOwnPropertyDescriptor(sb.iframe, 'srcdoc').set;
    Object.defineProperty(sb.iframe, 'srcdoc', {
      configurable: true,
      get() { return sb.iframe._srcdoc || ''; },
      set(val) {
        wrappedSetSrcdoc.call(sb.iframe, val);
        const st = sb.iframeDoc.getElementById('epub-stage');
        Object.defineProperty(st, 'scrollWidth', {
          configurable: true,
          get() { return stageWidth; }
        });
      }
    });

    const origCreateRange = sb.iframeDoc.createRange.bind(sb.iframeDoc);
    sb.iframeDoc.createRange = () => {
      const r = origCreateRange();
      r.getBoundingClientRect = () => {
        const st = sb.iframeDoc.getElementById('epub-stage');
        const left = 40 + fragRelFromStageContent - (st ? st.scrollLeft : 0);
        return { left, top: 40, width: 100, height: 24, right: left + 100, bottom: 64 };
      };
      return r;
    };

    global.DOMParser = class {
      parseFromString(raw) {
        const doc = new sb.MockDOMParser().parseFromString(raw);
        if (String(raw).includes('ch1-body')) {
          const intro = doc.createElement('p');
          intro.textContent = '引子段落';
          doc.body.appendChild(intro);

          const img1 = doc.createElement('img');
          img1.setAttribute('src', 'fig1.png');
          img1.complete = false;
          currentImg1 = img1;
          doc.body.appendChild(img1);

          const img2 = doc.createElement('img');
          img2.setAttribute('src', 'fig2.png');
          img2.complete = false;
          currentImg2 = img2;
          doc.body.appendChild(img2);

          const h2 = doc.createElement('h2');
          const anchor = doc.createElement('a');
          anchor.setAttribute('id', 'sec006');
          h2.appendChild(anchor);
          const titleText = doc.createTextNode('目标小节标题');
          h2.appendChild(titleText);
          doc.body.appendChild(h2);
        }
        return doc;
      }
    };
    void origCreateElement;

    const renderer = EpubRenderer.create(sb.container);
    const fakeBook = createFakeBook([
      { href: 'ch0.xhtml', html: '<body><p>ch0-body</p></body>' },
      { href: 'ch1.xhtml', html: '<body><p>ch1-body</p></body>' }
    ]);
    fakeBook.resolveHref = (_base, href) => {
      const [base, frag = ''] = String(href || '').split('#');
      const idx = fakeBook.spine.findIndex((s) => s.href === base || s.zipPath === base);
      return { zipPath: idx >= 0 ? fakeBook.spine[idx].zipPath : `OEBPS/${base}`, fragment: frag, spineIndex: idx };
    };
    try {
      await renderer.loadBook(fakeBook);
      await renderer.display(0);

      // 启动跨章 #sec006 跳转：20ms 后 img1 解码使布局扩至 4 页，目标移到第 4 页；img2 保持超过 400ms 才晚到
      setTimeout(() => {
        stageWidth = 3104; // 4 页
        fragRelFromStageContent = 2350; // 第 4 页 (3 * 768 = 2304)
        currentImg1.complete = true;
        currentImg1.dispatchEvent('load');
      }, 20);

      await renderer.display('ch1.xhtml#sec006');
      let loc = renderer.getCurrentLocation();
      assert.equal(loc.spineIndex, 1);
      assert.equal(loc.page, 4, '在等待窗口内图片解码后应直接落到目标 #sec006 所在第 4 页');
      assert.equal(loc.total, 4);

      // 模拟超慢 img2 在 400ms 超时后才完成解码，进一步将总页数推至 5 页、#sec006 推至第 5 页
      stageWidth = 3872; // 5 页
      fragRelFromStageContent = 3120; // 第 5 页 (4 * 768 = 3072)
      currentImg2.complete = true;
      currentImg2.dispatchEvent('load');
      await new Promise((r) => setTimeout(r, 20));

      loc = renderer.getCurrentLocation();
      assert.equal(loc.total, 5);
      assert.equal(loc.page, 5, '慢图晚到后应按原 #sec006 意图重定位至第 5 页而非锁定旧 scrollLeft');

      // 2. prev() 跨章回翻：ch1 -> ch0（ch0 含未解码大图，初始 2 页 -> 解码后 4 页 -> 慢图后 5 页）
      let ch0Img1 = null;
      let ch0Img2 = null;
      stageWidth = 1568;
      const prevParse = global.DOMParser;
      global.DOMParser = class {
        parseFromString(raw) {
          if (!String(raw).includes('ch0-body')) return new prevParse().parseFromString(raw);
          const doc = new sb.MockDOMParser().parseFromString('<body><p>第一章长正文</p></body>');
          ch0Img1 = doc.createElement('img');
          ch0Img1.setAttribute('src', 'c0_1.png');
          ch0Img1.complete = false;
          doc.body.appendChild(ch0Img1);
          ch0Img2 = doc.createElement('img');
          ch0Img2.setAttribute('src', 'c0_2.png');
          ch0Img2.complete = false;
          doc.body.appendChild(ch0Img2);
          return doc;
        }
      };

      // 先将当前页置回 ch1 第 1 页，再触发 prev() 跨章回翻 ch0
      await renderer.display({ spineIndex: 1 });
      stageWidth = 1568; // ch0 初始 2 页
      setTimeout(() => {
        stageWidth = 3104; // ch0 图片解码撑开至 4 页
        ch0Img1.complete = true;
        ch0Img1.dispatchEvent('load');
      }, 20);

      await renderer.prev();
      loc = renderer.getCurrentLocation();
      assert.equal(loc.spineIndex, 0);
      assert.equal(loc.page, 4, 'prev() 跨章回翻应等待图片布局后直接落到真实末页 4/4');
      assert.equal(loc.total, 4);

      // 慢图 ch0Img2 晚到扩至 5 页，prev() 意图仍应追齐到末页 5/5
      stageWidth = 3872;
      ch0Img2.complete = true;
      ch0Img2.dispatchEvent('load');
      await new Promise((r) => setTimeout(r, 20));
      loc = renderer.getCurrentLocation();
      assert.equal(loc.total, 5);
      assert.equal(loc.page, 5, '慢图晚到撑大总页数后应追齐到新末页 5/5');
    } finally {
      global.CSS = origCss;
      renderer.destroy();
    }
  });
});
