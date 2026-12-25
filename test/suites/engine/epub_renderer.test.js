'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWindowScript, createFakeClock, flushAsync, withPatchedGlobals } = require('../../helpers/browser_env');

loadWindowScript('src/utils/utils.js');
loadWindowScript('src/engine/epub-sanitizer.js');
loadWindowScript('src/engine/epub-anchor.js');
loadWindowScript('src/engine/epub-renderer.js');

const VOID_HTML_TAGS = new Set(['img', 'meta', 'link', 'br', 'hr', 'input', 'source', 'base', 'embed']);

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
      this._cssVars = new Map();
      this.style = { setProperty: (k, v) => this._cssVars.set(k, String(v)), getPropertyValue: (k) => this._cssVars.get(k) || '' };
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

    get src() { return this.getAttribute('src') || ''; }
    set src(v) { this.setAttribute('src', String(v ?? '')); }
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

    getAttributeNS(ns, name) {
      if (ns && String(ns).includes('xlink') && this._attrMap.has(`xlink:${name}`)) {
        return this._attrMap.get(`xlink:${name}`);
      }
      return this.getAttribute(name);
    }
    hasAttribute(name) { return this._attrMap.has(name) || (name === 'id' && !!this.id); }
    removeAttribute(name) { this._attrMap.delete(name); }
    removeAttributeNS(ns, name) {
      if (ns) {
        this._attrMap.delete(`${ns}:${name}`);
        if (String(ns).includes('xlink')) this._attrMap.delete(`xlink:${name}`);
      } else {
        this._attrMap.delete(name);
      }
    }

    getBoundingClientRect() {
      if (this.dataset && this.dataset.spineIndex !== undefined) {
        return this._rect;
      }
      return { left: 0, top: 0, width, height, right: width, bottom: height };
    }

    addEventListener(type, fn, opts) {
      if (opts && opts.signal && opts.signal.aborted) return;
      if (!listeners.has(this)) listeners.set(this, new Map());
      const m = listeners.get(this);
      if (!m.has(type)) m.set(type, []);
      const list = m.get(type);
      list.push(fn);
      if (opts && opts.signal && typeof opts.signal.addEventListener === 'function') {
        opts.signal.addEventListener('abort', () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        }, { once: true });
      }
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
        if (rule === '.epub-chapter[data-vp-width]') {
          return el.classList.contains('epub-chapter') && el.dataset.vpWidth !== undefined;
        }
        if (rule.startsWith('.')) return el.classList.contains(rule.slice(1));
        if (rule.startsWith('#')) return el.id === rule.slice(1);
        const tagAttrMatch = /^([a-z0-9]+)\[([^\]=]+)=["']?([^"'\]]*)["']?\]$/i.exec(rule);
        if (tagAttrMatch) {
          return el.tagName === tagAttrMatch[1].toUpperCase() &&
            String(el.getAttribute(tagAttrMatch[2].trim()) || '').toLowerCase() === tagAttrMatch[3].toLowerCase();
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
          return String(el.getAttribute(attr) || '').toLowerCase() === val.toLowerCase();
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
        selectNodeContents(n) {
          this.startContainer = n;
          this.startOffset = 0;
          this.endContainer = n;
          this.endOffset = (n?.childNodes?.length || n?.data?.length || 0);
        },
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

  // 解析嵌套 HTML/XHTML 标签树（保留所有元素层级与属性，免除单测覆写 DOMParser）
  function parseHtmlIntoDoc(html) {
    const d = makeDocument();
    const raw = String(html || '').replace(/<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->/gi, '');
    const stack = [d.body];
    let inHead = false;
    const tokenRe = /<(\/?)([a-zA-Z0-9:_-]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(raw)) !== null) {
      if (m[5] !== undefined) {
        const text = m[5];
        if (!text) continue;
        const parent = stack[stack.length - 1];
        if (parent) parent.appendChild(d.createTextNode(text));
        continue;
      }
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      const selfClose = m[4] === '/' || VOID_HTML_TAGS.has(tag);

      if (tag === 'html') continue;
      if (tag === 'head') {
        inHead = !isClose;
        continue;
      }
      if (tag === 'body') {
        if (!isClose) {
          for (const am of attrStr.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
            d.body.setAttribute(am[1], am[2] !== undefined ? am[2] : am[3]);
          }
          inHead = false;
        }
        continue;
      }
      if (isClose) {
        if (stack.length > 1 && stack[stack.length - 1].tagName.toLowerCase() === tag) {
          stack.pop();
        }
        continue;
      }

      const el = d.createElement(tag);
      for (const am of attrStr.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        el.setAttribute(am[1], am[2] !== undefined ? am[2] : am[3]);
      }
      const targetParent = inHead && stack.length === 1 ? d.head : stack[stack.length - 1];
      targetParent.appendChild(el);
      if (!selfClose) stack.push(el);
    }
    return d;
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
  let curSelection = selection || { isCollapsed: true, rangeCount: 0, removeAllRanges() { this.removed = true; } };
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
      return curSelection;
    },
    setSelection(next) { curSelection = next; },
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
    metadata: { layout: opts.layout || 'reflowable', direction: opts.direction || 'ltr', writingMode: opts.writingMode },
    async getSectionRawHtml(i) { return chapters[i].html; },
    async getRewrittenCss(p) { return opts.cssByPath?.[p] || ''; },
    async rewriteCssText(css) { return css; },
    async getAssetBlobUrl(p) { return `blob:mock/${p}`; },
    resolveHref(_base, href) {
      const [base, frag = ''] = String(href || '').split('#');
      const idx = this.spine.findIndex((s) => s.href === base || s.zipPath === base);
      return { zipPath: idx >= 0 ? this.spine[idx].zipPath : `OEBPS/${base}`, fragment: frag, spineIndex: idx };
    },
    progressFromAnchor(s, offset, chapterLen) {
      const total = Math.max(1, this.spine.length);
      const frac = chapterLen > 0 ? Math.max(0, Math.min(1, offset / chapterLen)) : 0;
      return (s + frac) / total;
    }
  };
}

test.describe('EpubRenderer 沙箱结构契约与运行态行为', () => {
  test.beforeEach(() => {
    global.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
  });

  test.it('分页加载、sandbox="allow-same-origin"、危险标签属性清理、双栏奇宽对齐及外部 link/audio 改写', async () => {
    const sb = createDomSandbox({ width: 901, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const book = createFakeBook([
        {
          href: 'ch0.xhtml',
          html: `<html><head><meta http-equiv="REFRESH" content="0"><base href="https://evil.example/"><link rel="stylesheet" href="book.css"><style>@charset "utf-8"; @namespace epub "http://www.idpf.org/2007/ops"; body { background: red !important; font-size: 9px !important; }</style></head><body name="notes" class="fn-body"><script>evil()</script><object data="x.swf"></object><embed src="x.swf"/><iframe src="https://evil.example"></iframe><audio src="media/clip.mp3"><source src="media/alt.ogg"/></audio><p onclick="evil()">Hello <a href="ch1.xhtml" target="_blank">link</a> World chapter zero</p></body></html>`
        }
      ], {
        cssByPath: { 'OEBPS/book.css': 'p { color: navy !important; }' }
      });

      await renderer.loadBook(book, {
        layout: 'paginated',
        spread: 'auto',
        typography: { fontSize: 20, lineHeight: 1.8, fontFamily: '', paragraphIndent: true },
        themeVars: { bg: '#1a1a1a', color: '#d4d0c8', accent: '#ff6b81' }
      });
      await renderer.display(0);

      assert.equal(sb.iframe.getAttribute('sandbox'), 'allow-same-origin');
      for (const badTag of ['script', 'object', 'embed', 'iframe', 'base']) {
        assert.equal(sb.iframeDoc.body.querySelectorAll(badTag).length, 0);
        assert.equal(sb.iframeDoc.head.querySelectorAll(badTag).length, 0);
      }
      assert.equal(sb.iframeDoc.head.querySelectorAll('[http-equiv="refresh"]').length, 0);

      const sec = sb.iframeDoc.getElementById('epub-stage').querySelector('.epub-chapter');
      assert.equal(sec.dataset.bodyName, 'notes');
      assert.equal(sec.querySelector('p').getAttribute('onclick'), null, '内联 on* 事件必须被剥离');
      assert.equal(sec.querySelector('a').getAttribute('target'), null, '内联 target 属性必须被剥离');
      assert.equal(sec.querySelector('audio').getAttribute('src'), 'blob:mock/OEBPS/media/clip.mp3');
      assert.equal(sec.querySelector('source').getAttribute('src'), 'blob:mock/OEBPS/media/alt.ogg');

      const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
      assert.ok(authorCss.includes('@layer epub-author'));
      assert.ok(authorCss.includes('navy'), '外部 <link rel="stylesheet"> 应经 getRewrittenCss 注入');
      assert.ok(!authorCss.includes('@charset'));
      assert.ok(!authorCss.includes('!important'));
      const nsIdx = authorCss.indexOf('@namespace');
      const layerIdx = authorCss.indexOf('@layer');
      assert.ok(nsIdx >= 0 && nsIdx < layerIdx, '@namespace 必须提到 @layer 之外顶部');

      const userCss = sb.iframeDoc.adoptedStyleSheets[2].text;
      assert.ok(userCss.includes('var(--r-bg)') && userCss.includes('var(--r-font-size)') && userCss.includes('var(--r-accent)'));
      const rootStyle = sb.iframeDoc.documentElement.style;
      assert.equal(rootStyle.getPropertyValue('--r-bg'), '#1a1a1a');
      assert.equal(rootStyle.getPropertyValue('--r-font-size'), '20px');
      assert.equal(rootStyle.getPropertyValue('--r-accent'), '#ff6b81');

      const baseCss = sb.iframeDoc.adoptedStyleSheets[0].text;
      assert.match(baseCss, /@layer reader-defaults,\s*epub-author;/);
      assert.match(baseCss, /padding:\s*24px 40px/);
      assert.match(baseCss, /width:\s*820px/);

      renderer.setTypography({ fontSize: 24, lineHeight: 2.0, fontFamily: 'sans-serif', paragraphIndent: false });
      assert.equal(rootStyle.getPropertyValue('--r-font-size'), '24px');
      assert.ok(sb.iframeDoc.adoptedStyleSheets[2].text.includes('p { text-indent: 0; }'), '关缩进时应在高于 epub-author 层强行清零 p 缩进');
      renderer.setTypography({ fontSize: 24, lineHeight: 2.0, fontFamily: 'sans-serif', paragraphIndent: true });
      assert.ok(sb.iframeDoc.adoptedStyleSheets[2].text.includes('@layer reader-defaults { p { text-indent: 2em;'), '开缩进时应置于 reader-defaults 层尊重作者居中标题');
      renderer.setThemeVars({ bg: '#f8f0dc', color: '#3e2f1c', accent: '#9e3826' });
      assert.equal(rootStyle.getPropertyValue('--r-accent'), '#9e3826');
      await renderer.setSpread('none');
      assert.match(sb.iframeDoc.adoptedStyleSheets[0].text, /column-width:\s*821px/);

      renderer.destroy();
      assert.equal(sb.iframe.onload, null);
    });
  });

  test.it('display 支持 spineIndex+ratio、searchQuery 匹配与并发 display renderSeq 取消', async () => {
    const sb = createDomSandbox({ width: 700, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      let resolveSlowCh0;
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<body><p>Alpha zero chapter text</p></body>' },
        { href: 'ch1.xhtml', html: `<body><p>${'A'.repeat(60)} target phrase here and target phrase there</p></body>` }
      ]);
      const origGetHtml = book.getSectionRawHtml.bind(book);
      let slowOnce = true;
      book.getSectionRawHtml = (i) => {
        if (i === 0 && slowOnce) {
          slowOnce = false;
          return new Promise((r) => { resolveSlowCh0 = () => r('<body><p>Slow ch0</p></body>'); });
        }
        return origGetHtml(i);
      };

      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });

      // 并发 display: 先调慢 ch0，再立刻跳 ch1 带 searchQuery
      const pSlow = renderer.display(0);
      const pFast = renderer.display({ spineIndex: 1, searchQuery: 'target phrase', occurrenceIndex: 1 });
      await pFast;
      resolveSlowCh0();
      await pSlow;

      const loc = renderer.getCurrentLocation();
      assert.equal(loc.spineIndex, 1, '并发取消后应停留在后发的 ch1');
      assert.equal(sb.win.CSS.highlights.get('search-hit')?.size, 1);

      await renderer.display({ spineIndex: 1, ratio: 0.5 });
      assert.equal(renderer.getCurrentLocation().spineIndex, 1);
      renderer.setSearchHighlight(null);
      assert.equal(sb.win.CSS.highlights.get('search-hit'), undefined);
      renderer.destroy();
    });
  });

  test.it('6 桶高亮、优先级与 W3C 自愈回写，及划词选区管线/clearNativeSelection', async () => {
    const clock = createFakeClock();
    const textRange = {
      startContainer: null,
      startOffset: 0,
      endContainer: null,
      endOffset: 9,
      getClientRects: () => [
        { left: 10, top: 20, width: 200, height: 40, right: 210, bottom: 60 },
        { left: 30, top: 25, width: 50, height: 18, right: 80, bottom: 43 }
      ],
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 200, height: 40, right: 210, bottom: 60 })
    };
    const sb = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({
      document: sb.hostDoc,
      DOMParser: sb.MockDOMParser,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const selectedEvents = [];
      const clickEvents = [];
      const repairedEvents = [];
      renderer.on('selected', (e) => selectedEvents.push(e));
      renderer.on('highlight-click', (e) => clickEvents.push(e));
      renderer.on('highlights-repaired', (e) => repairedEvents.push(e));

      const book = createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>Highlight clickable target green blue red note text</p></body>' }]);
      await renderer.loadBook(book, { layout: 'paginated' });
      await renderer.display(0);

      // 测试全部 6 桶 + 错偏移凭 quote 自愈发射 highlights-repaired（不就地篡改入参对象）+ 非法色回退 hl-yellow
      const driftedHl = { id: 'h-y', s: 0, o: 999, e: 1005, text: 'Highlight', prefix: '', suffix: ' clickable', color: '#invalid' };
      renderer.setHighlights([
        driftedHl,
        { id: 'h-g', s: 0, o: 27, e: 32, text: 'green', color: '#a5d6a7' },
        { id: 'h-b', s: 0, o: 33, e: 37, text: 'blue', color: '#90caf9' },
        { id: 'h-r', s: 0, o: 38, e: 41, text: 'red', color: '#ef9a9a' },
        { id: 'h-n', s: 0, o: 42, e: 46, text: 'note', color: 'transparent' }
      ]);

      assert.equal(driftedHl.o, 999, 'renderer 不应就地篡改外部传入高亮对象');
      assert.equal(repairedEvents.length, 1, '自愈后应触发 highlights-repaired 事件交由上层持久化');
      assert.equal(repairedEvents[0][0].o, 0, '自愈事件应携带修正后偏移 o=0');
      assert.equal(repairedEvents[0][0].e, 9, '自愈事件应携带修正后偏移 e=9');
      assert.equal(sb.win.CSS.highlights.get('hl-yellow')?.priority, 5);
      assert.equal(sb.win.CSS.highlights.get('hl-green')?.size, 1);
      assert.equal(sb.win.CSS.highlights.get('hl-blue')?.size, 1);
      assert.equal(sb.win.CSS.highlights.get('hl-red')?.size, 1);
      assert.equal(sb.win.CSS.highlights.get('hl-note')?.priority, 1);

      // 划词管线：拖拽期间 (mousedown) 抑制 selectionchange，mouseup + 30ms 后取最小面积矩形 emit('selected')
      const tn = sb.iframeDoc.createTreeWalker(sb.iframeDoc.body).nextNode();
      textRange.startContainer = tn;
      textRange.endContainer = tn;
      textRange.startOffset = 0;
      textRange.endOffset = 9;
      sb.win.setSelection({ isCollapsed: false, rangeCount: 1, getRangeAt: () => textRange, removeAllRanges() { this.removed = true; } });

      sb.iframeDoc.dispatchEvent('mousedown');
      sb.iframeDoc.dispatchEvent('selectionchange');
      await clock.advance(50);
      assert.equal(selectedEvents.length, 0, 'mousedown 拖拽期间不得触发 selected');

      sb.iframeDoc.dispatchEvent('mouseup');
      await clock.advance(35);
      assert.equal(selectedEvents.length, 1);
      assert.equal(selectedEvents[0].rect.width, 200, '_pickSelectionRect 应优先选中首行有效矩形而非最小碎片');
      assert.equal(selectedEvents[0].text, 'Highlight');

      // 空白选区忽略；clearNativeSelection 调用 removeAllRanges
      textRange.endOffset = 9;
      const spaceText = sb.iframeDoc.createTextNode('   ');
      const emptySelRange = { ...textRange, startContainer: spaceText, endContainer: spaceText, startOffset: 0, endOffset: 3 };
      sb.win.setSelection({ isCollapsed: false, rangeCount: 1, getRangeAt: () => emptySelRange, removeAllRanges() { this.removed = true; } });
      sb.iframeDoc.dispatchEvent('mouseup');
      await clock.advance(35);
      assert.equal(selectedEvents.length, 1);

      renderer.clearNativeSelection();
      assert.equal(sb.win.getSelection().removed, true);

      // highlight-click 校验 collapsed 与最小矩形
      sb.win.setSelection({ isCollapsed: true, rangeCount: 0 });
      sb.iframeDoc.dispatchEvent('click', { clientX: 450, clientY: 50 });
      assert.equal(clickEvents.length, 1);
      assert.equal(clickEvents[0].rect.width, 80);

      // 含换行/多空格但精确坐标 (o, e) 未变的高亮不得触发 highlights-repaired 死循环
      renderer.setHighlights([
        { id: 'r:0:0:9', s: 0, o: 0, e: 9, text: 'High\n  light', color: '#ffeb3b' }
      ]);
      assert.equal(repairedEvents.length, 1, '坐标未变化的高亮不应触发 highlights-repaired 死循环');

      renderer.destroy();
      assert.equal(sb.win.CSS.highlights.size, 0);
    });
  });

  test.it('scrolled 窗口滚动事件、短章补齐、prepend deltaSpan 补偿、顶部回收扣除 scrollTop 与移除 @scope CSS', async () => {
    const clock = createFakeClock();
    const sb = createDomSandbox({ width: 800, height: 600, scrollHeight: 1500 });
    await withPatchedGlobals({
      document: sb.hostDoc,
      DOMParser: sb.MockDOMParser,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const events = { activity: 0, relocated: 0 };
      renderer.on('scroll-activity', () => events.activity++);
      renderer.on('relocated', () => events.relocated++);

      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<html><head><style>.c0 { color: red; }</style></head><body><p>C0</p></body></html>' },
        { href: 'ch1.xhtml', html: '<html><head><style>.c1 { color: blue; }</style></head><body><p>C1</p></body></html>' },
        { href: 'ch2.xhtml', html: '<html><head><style>.c2 { color: green; }</style></head><body><p>C2</p></body></html>' },
        { href: 'ch3.xhtml', html: '<html><head><style>.c3 { color: gold; }</style></head><body><p>C3</p></body></html>' }
      ]);

      await renderer.loadBook(book, { layout: 'scrolled' });
      await renderer.display(0);

      const stage = sb.iframeDoc.getElementById('epub-stage');
      // 初始仅加载 ch0（scrollHeight=1500 >= 600+400 不触发短章补齐），滚动三次依次追加 ch1/ch2/ch3 并触发 ch0 顶部回收
      await clock.advance(0);
      await flushAsync();
      stage.scrollHeight = 1500;
      for (let step = 0; step < 3; step++) {
        stage.scrollTop = 1000;
        stage.dispatchEvent('scroll');
        await flushAsync();
      }
      assert.ok(events.activity >= 3);
      assert.equal(stage.scrollTop, 752, '顶部回收应扣减 offsetHeight(200) + marginBottom(48) 补偿 scrollTop');
      await clock.advance(100);
      assert.ok(events.relocated >= 1);

      await renderer.next();
      await renderer.next();
      const chs = stage.querySelectorAll('.epub-chapter');
      assert.ok(chs.length <= 3, 'scrolled 滑动窗口上限 3 章');
      assert.ok(chs.every((s) => Number(s.dataset.spineIndex) > 0), 'ch0 应已被顶部回收');
      const authorCssAfterEvict = sb.iframeDoc.adoptedStyleSheets[1].text;
      assert.ok(!authorCssAfterEvict.includes('.c0'), '回收 ch0 后其 @scope 样式应同步移出 authorSheet');

      // 向上 prepend 回上一章并验证 deltaSpan 增量补偿
      let dynamicScrollH = 1500;
      Object.defineProperty(stage, 'scrollHeight', {
        configurable: true,
        get() { return dynamicScrollH; }
      });
      const origPrepend = stage.prepend.bind(stage);
      stage.prepend = (el) => {
        dynamicScrollH += 500;
        return origPrepend(el);
      };
      stage.scrollTop = 10;
      stage.dispatchEvent('scroll');
      await flushAsync();
      assert.ok(stage.scrollTop >= 300, 'prepend 新章节后应通过 deltaSpan 向下补偿 scrollTop');

      renderer.destroy();
    });
  });

  test.it('竖排 vertical-rl 翻页与 pre-paginated resize 及边界返回值', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<body><p>竖排文本 第一页 第二页</p></body>' },
        { href: 'ch1.xhtml', html: '<body><p>竖排第二章</p></body>' }
      ], { writingMode: 'vertical-rl' });

      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
      await renderer.display(0);
      const stage = sb.iframeDoc.getElementById('epub-stage');
      stage.clientHeight = 552; // 600 - 24*2
      stage.scrollHeight = 1152; // 2 pages at step=600px (552 + 48)
      renderer.resize();

      assert.ok(sb.iframeDoc.adoptedStyleSheets[0].text.includes('writing-mode: vertical-rl;'));
      assert.ok(sb.iframeDoc.adoptedStyleSheets[0].text.includes('column-width:552px;'));
      assert.equal(await renderer.prev(), false, '首章首页 prev() 应返回 false');
      assert.equal(await renderer.next(), true);
      assert.ok(stage.scrollTop > 0, 'vertical-rl 分页下一页应沿 scrollTop 正向推进');
      assert.equal(await renderer.next(), true); // ch0 末页跨至 ch1 第 1 页
      assert.equal(renderer.getCurrentLocation().spineIndex, 1);
      assert.equal(await renderer.next(), true); // ch1 第 1 页 -> 第 2 页（scrollHeight=1152 共 2 页）
      assert.equal(await renderer.next(), false, '末章末页 next() 应返回 false');

      // 切到 fixed layout 验证 pre-paginated resize
      book.metadata.layout = 'pre-paginated';
      book.metadata.writingMode = 'horizontal-tb';
      sb.container.clientWidth = 400;
      sb.container.clientHeight = 300;
      await renderer.loadBook({
        ...createFakeBook([{ href: 'p1.xhtml', html: '<html><head><meta name="viewport" content="width=400,height=600"></head><body><p>Fixed</p></body></html>' }], { layout: 'pre-paginated' })
      }, { layout: 'paginated' });
      await renderer.display(0);
      renderer.resize();
      assert.ok(String(sb.iframeDoc.getElementById('epub-stage').querySelector('.epub-chapter').style.transform || '').includes('scale(0.5000)'));
      renderer.destroy();
    });
  });

  test.it('XHTML 回退、重叠高亮内层优先、事件路由 (<img>/SVG <image>/<a>/keydown/blank) 与远程子资源剥离', async () => {
    const sb = createDomSandbox({
      width: 800,
      height: 600,
      caretMatch: (doc) => {
        const tn = doc.createTreeWalker(doc.body).nextNode();
        return tn ? { startContainer: tn, startOffset: 6 } : null;
      }
    });
    const parserModes = [];
    const CustomParser = class {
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

    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: CustomParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const events = { clicks: [], links: [], ext: [], imgs: [], keys: [], blank: 0, wheel: 0 };
      renderer.on('highlight-click', (p) => events.clicks.push(p.highlight.id));
      renderer.on('link-click', (p) => events.links.push(p));
      renderer.on('external-link-click', (p) => events.ext.push(p.href));
      renderer.on('image-click', (p) => events.imgs.push(p.src));
      renderer.on('keydown', (e) => events.keys.push(e.key));
      renderer.on('blank-click', () => events.blank++);
      renderer.on('wheel', () => events.wheel++);

      const book = createFakeBook([{
        href: 'ch0.xhtml',
        html: `<html><head><title/><link rel="preload" as="font" href="https://fastly.jsdelivr.net/font.woff2"/><style>@import url("https://cdn.example.com/ext.css"); @font-face { font-family: "RemoteOnly"; src: url("https://fastly.jsdelivr.net/f.woff2"); } @font-face { font-family: CustomF; src: url(f.woff2); } p.scoped { color: green; }</style></head><body><p>Tom & Jerry overlap word test</p><span style="background-image: url(https://tracker.example.com/px.png);">S</span><img id="remote-img" src="https://tracker.example.com/x.png" srcset="https://tracker.example.com/2x.png 2x, local.png 1x"/><img id="local-img" src="fig.png"/><svg><image id="svg-img" href="chart.svg"/><use id="remote-use" href="https://evil.example/x.svg#a"/><use id="local-use" href="#local-symbol"/><feImage id="remote-fe" xlink:href="//evil.example/x.png"/></svg><video poster="//cdn.example.com/p.jpg" src="https://cdn.example.com/v.mp4"></video><a id="wrap-a" href="#sec3"><img id="wrap-img" src="icon.png"/></a><a id="ping-a" href="#sec3" ping="https://evil.example/ping">Ping</a><a id="ext-a" href="https://example.com/ref">Ext</a></body></html>`
      }]);

      await renderer.loadBook(book, {
        layout: 'scrolled',
        themeVars: { bg: '#1a1a1a', color: '#d4d0c8', accent: '#ff6b81' }
      });
      await renderer.display(0);

      assert.equal(parserModes[0].mode, 'application/xhtml+xml');
      assert.equal(parserModes[1].mode, 'text/html');
      assert.ok(parserModes[1].str.includes('<title></title>'));

      const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
      assert.ok(!authorCss.includes('cdn.example.com') && !authorCss.includes('RemoteOnly'));
      assert.ok(authorCss.indexOf('@font-face') < authorCss.indexOf('@scope'));

      const sec = sb.iframeDoc.getElementById('epub-stage').querySelector('.epub-chapter');
      assert.equal(sec.querySelectorAll('link').length, 0);
      assert.ok(!sec.querySelector('span').getAttribute('style').includes('tracker.example.com'));
      assert.equal(sec.querySelector('#remote-img').getAttribute('src'), null);
      assert.equal(sec.querySelector('#remote-img').getAttribute('srcset'), 'blob:mock/OEBPS/local.png 1x');
      assert.equal(sec.querySelector('video').getAttribute('src'), null);
      assert.equal(sec.querySelector('#ping-a').getAttribute('ping'), null, '<a ping> 远程探测必须剥离');
      assert.equal(sec.querySelector('#remote-use').getAttribute('href'), null, '远程 SVG <use> 必须剥离');
      assert.equal(sec.querySelector('#local-use').getAttribute('href'), '#local-symbol', '同文档 <use> 引用必须保留');
      assert.equal(sec.querySelector('#remote-fe').getAttribute('xlink:href'), null, '远程 <feImage> 必须剥离');

      // 重叠高亮内层优先
      renderer.setHighlights([
        { id: 'r:0:0:20', s: 0, o: 0, e: 20, color: '#ffeb3b' },
        { id: 'r:0:5:10', s: 0, o: 5, e: 10, color: 'transparent', note: 'inner' }
      ]);
      sb.iframeDoc.dispatchEvent('click', { clientX: 50, clientY: 50 });
      assert.equal(events.clicks[0], 'r:0:5:10');

      // <a> 包裹 <img> 走 link-click；独立 <img> 与 SVG <image> 走 image-click；外链与 keydown 路由
      sb.iframeDoc.dispatchEvent('click', { target: sec.querySelector('#wrap-img'), clientX: 10, clientY: 10 });
      assert.equal(events.links.length, 1);
      assert.equal(events.links[0].sourceSpineIndex, 0);
      assert.equal(events.imgs.length, 0);

      const localImgEl = sec.querySelector('#local-img');
      const svgImgEl = sec.querySelector('#svg-img');
      assert.ok(svgImgEl, '#svg-img 应存在于渲染章内');
      assert.equal(svgImgEl.getAttribute('href'), 'blob:mock/OEBPS/chart.svg');
      sb.iframeDoc.dispatchEvent('click', { target: localImgEl, clientX: 10, clientY: 10 });
      sb.iframeDoc.dispatchEvent('click', { target: svgImgEl, clientX: 10, clientY: 10 });
      assert.deepEqual(events.imgs, ['blob:mock/OEBPS/fig.png', 'blob:mock/OEBPS/chart.svg']);

      sb.iframeDoc.dispatchEvent('click', { target: sec.querySelector('#ext-a'), clientX: 10, clientY: 10 });
      assert.deepEqual(events.ext, ['https://example.com/ref']);

      sb.iframeDoc.dispatchEvent('click', { target: sb.iframeDoc.body, clientX: 250, clientY: 250 });
      assert.equal(events.blank, 1);

      sb.iframeDoc.dispatchEvent('keydown', { key: 'ArrowRight' });
      assert.deepEqual(events.keys, ['ArrowRight']);
      await renderer.setLayout('paginated');
      sb.iframeDoc.dispatchEvent('wheel', { deltaX: 0, deltaY: 100 });
      assert.equal(events.wheel, 1);
      renderer.destroy();
    });
  });

  test.it('mount() 中途 destroy() 立即 settle 不死锁，无效目标返回 false，补白页与假时钟下的图片解码/慢图重排（含 userNavigated 保护）', async () => {
    const clock = createFakeClock();
    const sb0 = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({
      document: sb0.hostDoc,
      DOMParser: sb0.MockDOMParser,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }, async () => {
      const r0 = EpubRenderer.create(sb0.container);
      Object.defineProperty(sb0.iframe, 'srcdoc', { configurable: true, get() { return ''; }, set() {} });
      const mountPromise = r0.mount();
      r0.destroy();
      const outcome = await Promise.race([
        mountPromise.then(() => 'resolved', (err) => `rejected:${err.name}`),
        flushAsync().then(() => 'hung')
      ]);
      assert.notEqual(outcome, 'hung');

      // 图片解码/慢图重排（width=800 对应单列 step=768px，3104px=4页，3872px=5页）
      const sb = createDomSandbox({ width: 800, height: 600 });
      let stageWidth = 1568;
      let fragRel = 800;
      const wrappedSet = Object.getOwnPropertyDescriptor(sb.iframe, 'srcdoc').set;
      Object.defineProperty(sb.iframe, 'srcdoc', {
        configurable: true,
        get() { return sb.iframe._srcdoc || ''; },
        set(v) {
          wrappedSet.call(sb.iframe, v);
          const st = sb.iframeDoc.getElementById('epub-stage');
          Object.defineProperty(st, 'scrollWidth', { configurable: true, get() { return stageWidth; } });
        }
      });
      const origCreateRange = sb.iframeDoc.createRange.bind(sb.iframeDoc);
      sb.iframeDoc.createRange = () => {
        const r = origCreateRange();
        r.getBoundingClientRect = () => {
          const st = sb.iframeDoc.getElementById('epub-stage');
          const left = 40 + fragRel - (st ? st.scrollLeft : 0);
          return { left, top: 40, width: 100, height: 24, right: left + 100, bottom: 64 };
        };
        return r;
      };

      const ImgParser = class {
        parseFromString(raw) {
          const d = new sb.MockDOMParser().parseFromString(raw);
          for (const img of d.body.querySelectorAll('img')) img.complete = false;
          return d;
        }
      };

      await withPatchedGlobals({
        document: sb.hostDoc,
        DOMParser: ImgParser,
        CSS: { escape: (s) => String(s) }
      }, async () => {
        const renderer = EpubRenderer.create(sb.container);
        const book = createFakeBook([
          { href: 'ch0.xhtml', html: '<body><p>Ch0</p><img id="c0-1" src="a.png"/><img id="c0-2" src="b.png"/></body>' },
          { href: 'ch1.xhtml', html: '<body><p>Ch1</p><img id="c1-1" src="c.png"/><img id="c1-2" src="d.png"/><h2 id="sec006">Target</h2></body>' }
        ]);
        await renderer.loadBook(book, { layout: 'paginated', spread: 'auto' });
        assert.equal(await renderer.display('missing.xhtml'), false);

        // 1. 跨章带 #sec006 跳转：窗口内 img1 解码 + 超时后 img2 晚到重排
        const jumpPromise = renderer.display('ch1.xhtml#sec006');
        await flushAsync();
        const ch1Imgs = sb.iframeDoc.getElementById('epub-stage').querySelectorAll('img');
        stageWidth = 3104;
        fragRel = 2350;
        ch1Imgs[0].complete = true;
        ch1Imgs[0].dispatchEvent('load');
        await clock.advance(410);
        await jumpPromise;

        assert.equal(renderer.getCurrentLocation().page, 4);
        assert.equal(renderer.getCurrentLocation().total, 4);

        stageWidth = 3872;
        fragRel = 3120;
        ch1Imgs[1].complete = true;
        ch1Imgs[1].dispatchEvent('load');
        await clock.advance(20);
        assert.equal(renderer.getCurrentLocation().page, 5, '慢图晚到应重定位到 #sec006 所在第 5 页');

        // 2. prev() 跨章回翻 ch0 追齐末页，同时检验奇数列 spacer 与 userNavigated 后慢图不再跳页
        const resetCh1 = renderer.display({ spineIndex: 1 });
        await flushAsync();
        await clock.advance(410);
        await resetCh1;
        stageWidth = 1568;
        const prevPromise = renderer.prev();
        await flushAsync();
        const ch0Imgs = sb.iframeDoc.getElementById('epub-stage').querySelectorAll('img');
        stageWidth = 3104;
        ch0Imgs[0].complete = true;
        ch0Imgs[0].dispatchEvent('load');
        await clock.advance(410);
        await prevPromise;
        assert.equal(renderer.getCurrentLocation().spineIndex, 0);
        assert.equal(renderer.getCurrentLocation().page, 4);

        // 手动翻回第 3 页 (userNavigated=true) 后 ch0_2 慢图晚到扩页 -> 只重算页数，保持用户停留的第 3 页
        await renderer.prev();
        assert.equal(renderer.getCurrentLocation().page, 3);
        fragRel = 1580; // 第 3 页锚点相对位置 (2 * 768 + 44)
        stageWidth = 3872;
        ch0Imgs[1].complete = true;
        ch0Imgs[1].dispatchEvent('load');
        await clock.advance(20);
        assert.equal(renderer.getCurrentLocation().page, 3, 'userNavigated=true 时慢图晚到不得强制跳回旧目标末页');
        assert.equal(renderer.getCurrentLocation().total, 5);

        renderer.destroy();
      });

      // 双栏奇数列 .epub-tail-spacer 检验 (width=920, two-col, scrollWidth=1350 -> 3 cols -> 插入 1 个 spacer)
      const sbWide = createDomSandbox({ width: 920, height: 600 });
      await withPatchedGlobals({ document: sbWide.hostDoc, DOMParser: sbWide.MockDOMParser }, async () => {
        const rWide = EpubRenderer.create(sbWide.container);
        await rWide.loadBook(createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>Wide</p></body>' }]), { layout: 'paginated', spread: 'auto' });
        await rWide.display(0);
        sbWide.iframeDoc.getElementById('epub-stage').scrollWidth = 1350;
        rWide.resize();
        assert.equal(sbWide.iframeDoc.getElementById('epub-stage').classList.contains('has-odd-tail'), true);
        assert.equal(sbWide.iframeDoc.getElementById('epub-stage').querySelectorAll('.epub-tail-spacer').length, 0);
        rWide.destroy();
      });
    });
  });

  test.it('翻页热路径单次 capturePageStart 去重、isAtChapterStart()、rewrittenCssSanitized 去重与跨章复用', async () => {
    const sb = createDomSandbox({ width: 768, height: 600 });
    let stripCalls = 0;
    const origStrip = global.EpubSanitizer.stripRemoteCssResources;
    let captureCalls = 0;
    const origCapture = global.EpubAnchor.capturePageStart;
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      global.EpubSanitizer.stripRemoteCssResources = (css) => {
        stripCalls++;
        return origStrip(css);
      };
      global.EpubAnchor.capturePageStart = (...args) => {
        captureCalls++;
        return origCapture(...args);
      };
      try {
        const sharedCss = 'body { color: #222; }';
        const book = createFakeBook([
          { href: 'ch0.xhtml', html: '<html><head><link rel="stylesheet" href="common.css"/></head><body><p>Chapter 0</p><img loading="lazy" src="https://example.com/a.png"/></body></html>' },
          { href: 'ch1.xhtml', html: '<html><head><link rel="stylesheet" href="common.css"/></head><body><p>Chapter 1</p></body></html>' }
        ], { cssByPath: { 'OEBPS/common.css': sharedCss } });
        const renderer = EpubRenderer.create(sb.container);
        await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
        await renderer.display(0);
        assert.equal(renderer.isAtChapterStart(), false, '首章第 1 页无前章可回退，isAtChapterStart 应为 false');
        const ch0Img = sb.iframeDoc.querySelector('img');
        assert.equal(ch0Img?.getAttribute('loading'), 'eager', '分页模式应将 img[loading="lazy"] 转为 eager');
        assert.ok(stripCalls >= 1, '首章加载应经 EpubSanitizer 清洗 common.css');

        const stage = sb.iframeDoc.getElementById('epub-stage');
        stage.scrollWidth = 768 * 3;
        renderer.resize();

        await renderer.display({ spineIndex: 1 });
        stage.scrollWidth = 768 * 3;
        renderer.resize();

        assert.equal(renderer.isAtChapterStart(), true, '非首章第 1 页应判定为章首');
        captureCalls = 0;
        await renderer.next();
        assert.equal(captureCalls, 1, '同章 next() 应同步采集精确锚点（不再延迟丢位）');
        assert.equal(renderer.isAtChapterStart(), false, '第 2 页不应判定为章首');

        captureCalls = 0;
        await renderer.prev();
        assert.equal(captureCalls, 1, '同章 prev() 应同步采集精确锚点');
        assert.equal(renderer.isAtChapterStart(), true);

        // 验证滚动模式 @scope 内 body/html 规则通过 processAuthorCss 映射为 :scope
        await renderer.setLayout('scrolled');
        await renderer.display(0);
        const scrolledCss = sb.iframeDoc.adoptedStyleSheets[1].text;
        assert.ok(scrolledCss.includes('@scope (.epub-chapter[data-spine-index="0"])') && scrolledCss.includes(':scope { color: #222; }'),
          `滚动模式顶层 body 规则应映射为 :scope: ${scrolledCss}`);

        renderer.destroy();
      } finally {
        global.EpubSanitizer.stripRemoteCssResources = origStrip;
        global.EpubAnchor.capturePageStart = origCapture;
      }
    });
  });

  test.it('每次 create() 创建隔离 iframe、destroy() 移除且跨书竖排/固定/横排切书零残留', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const verticalBook = createFakeBook([{ href: 'v.xhtml', html: '<body><p>竖排书内容</p></body>' }], { writingMode: 'vertical-rl' });
      const fixedBook = createFakeBook([{ href: 'f.xhtml', html: '<head><meta name="viewport" content="width=600, height=800"/></head><body><p>固定版式</p></body>' }], { layout: 'pre-paginated' });
      const horizBook = createFakeBook([{ href: 'h.xhtml', html: '<body><p>横排书内容</p></body>' }], { writingMode: 'horizontal-tb' });

      const r1 = EpubRenderer.create(sb.container);
      await r1.loadBook(verticalBook, { layout: 'paginated', spread: 'none' });
      await r1.display(0);
      assert.match(sb.iframeDoc.adoptedStyleSheets[0].text, /writing-mode:\s*vertical-rl/);

      // 切换固定版式再切横排
      await r1.loadBook(fixedBook, { layout: 'paginated', spread: 'none' });
      await r1.display(0);
      assert.ok(!sb.iframeDoc.adoptedStyleSheets[0].text.includes('vertical-rl'), '切书后不应残留竖排样式');
      await r1.loadBook(horizBook, { layout: 'paginated', spread: 'none' });
      await r1.display(0);
      const stageEl = sb.iframeDoc.getElementById('epub-stage');
      assert.equal(stageEl.scrollLeft, 0);
      assert.equal(stageEl.scrollTop, 0);

      let keyCalls = 0;
      r1.on('keydown', () => { keyCalls++; });
      r1.destroy();
      assert.equal(r1.iframe.parentNode, null, 'destroy 后应直接移除 iframe 由浏览器回收');

      // 第二次创建新 renderer，旧监听器已被 abort，不应触发
      const r2 = EpubRenderer.create(sb.container);
      await r2.loadBook(horizBook, { layout: 'paginated', spread: 'none' });
      let keyCalls2 = 0;
      r2.on('keydown', () => { keyCalls2++; });
      sb.iframeDoc.dispatchEvent('keydown', { key: 'ArrowRight' });
      assert.equal(keyCalls, 0, '旧 renderer 的 iframe 监听必须已注销');
      assert.equal(keyCalls2, 1, '新 renderer 仅触发一次监听');
      r2.destroy();
    });
  });

  test.it('renderer.on 与 EpubStorage.subscribeSync 支持 AbortSignal 自动退订', async () => {
    const sb = createDomSandbox({ width: 768, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const book = createFakeBook([{ href: 'c0.xhtml', html: '<body><p>Hello</p></body>' }]);
      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
      const ac = new AbortController();
      let calls = 0;
      renderer.on('keydown', () => { calls++; }, { signal: ac.signal });
      sb.iframeDoc.dispatchEvent('keydown', { key: 'a' });
      assert.equal(calls, 1);
      ac.abort();
      sb.iframeDoc.dispatchEvent('keydown', { key: 'b' });
      assert.equal(calls, 1, 'AbortSignal 触发后监听器应自动注销');
      // 已 abort 的 signal 注册应被忽略
      renderer.on('keydown', () => { calls++; }, { signal: ac.signal });
      sb.iframeDoc.dispatchEvent('keydown', { key: 'c' });
      assert.equal(calls, 1);
      renderer.destroy();
    });

    const ac2 = new AbortController();
    const beforeSize = EpubStorage._syncListeners.size;
    EpubStorage.subscribeSync(() => {}, { signal: ac2.signal });
    assert.equal(EpubStorage._syncListeners.size, beforeSize + 1);
    ac2.abort();
    assert.equal(EpubStorage._syncListeners.size, beforeSize, 'EpubStorage.subscribeSync 应在 AbortSignal 触发后自动退订');
    // 已 abort 的 signal 不得再注册
    EpubStorage.subscribeSync(() => {}, { signal: ac2.signal });
    assert.equal(EpubStorage._syncListeners.size, beforeSize);
  });

  test.it('Wave 1: 大小写 URL(/image-set 剥离、作者 CSS 括号配平、baseSheet 双反斜杠 noteref、滚动 releaseChapterAssets 与 linear=no 跳过', async () => {
    const sb = createDomSandbox({ width: 768, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const releasedKeepSets = [];
      const book = createFakeBook([
        {
          href: 'c0.xhtml',
          html: '<head><style>} body { color: red; </style></head><body><div style="background: URL(https://evil.example/a.png); background-image: image-set(\'https://evil.example/b.png\' 1x)"><p>Ch0</p><img src="img/a.png"/></div></body>'
        },
        { href: 'c1.xhtml', html: '<body><p>NonLinear Cover/Notes</p></body>' },
        { href: 'c2.xhtml', html: '<body><p>Ch2</p></body>' }
      ]);
      book.spine[1].linear = false;
      book.releaseChapterAssets = (keepUrls) => { releasedKeepSets.push(keepUrls); return 0; };

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
      await renderer.display(0);

      const baseCss = sb.iframeDoc.adoptedStyleSheets[0].text;
      assert.ok(baseCss.includes('a[epub\\:type~="noteref"]'), `baseSheet 必须输出合法转义选择器: ${baseCss}`);
      const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
      const openBraces = (authorCss.match(/\{/g) || []).length;
      const closeBraces = (authorCss.match(/\}/g) || []).length;
      assert.equal(openBraces, closeBraces, `authorSheet 花括号必须配平: ${authorCss}`);
      const divEl = sb.iframeDoc.body.querySelector('div');
      assert.ok(!String(divEl?.getAttribute('style') || '').includes('evil.example'), '大写 URL() 与 image-set 远程地址应被剥离');

      await renderer.next();
      assert.equal(renderer.getCurrentLocation().spineIndex, 2, 'next() 应跳过 linear=false 章节');
      const beforeReleaseCalls = releasedKeepSets.length;
      await renderer.setLayout('scrolled');
      assert.ok(releasedKeepSets.length > beforeReleaseCalls, '滚动模式渲染也应调用 releaseChapterAssets');
      renderer.destroy();
    });
  });

  test.it('同文件多 #fragment 目录偏移按章节缓存，连续定位零重复 DOM 查询', async () => {
    const sb = createDomSandbox({ width: 768, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        {
          href: 'c0.xhtml',
          html: '<body><h2 id="sec1">第一节</h2><p>第一段正文内容用于拉开偏移距离。</p><h2 id="sec2">第二节</h2><p>第二段正文内容。</p></body>'
        }
      ]);
      book.toc = [
        { label: '第一节', href: 'OEBPS/c0.xhtml#sec1', zipPath: 'OEBPS/c0.xhtml' },
        { label: '第二节', href: 'OEBPS/c0.xhtml#sec2', zipPath: 'OEBPS/c0.xhtml' }
      ];

      const origCapture = global.EpubAnchor.capturePageStart;
      let mockOffset = 0;
      global.EpubAnchor.capturePageStart = () => mockOffset;
      try {
        const renderer = EpubRenderer.create(sb.container);
        let qsCalls = 0;
        await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
        const stage = sb.iframeDoc.getElementById('epub-stage');
        const origAppend = stage.appendChild.bind(stage);
        stage.appendChild = (node) => {
          if (node && node.tagName === 'SECTION' && typeof node.querySelector === 'function') {
            const origQs = node.querySelector.bind(node);
            node.querySelector = (sel) => {
              qsCalls++;
              return origQs(sel);
            };
          }
          return origAppend(node);
        };
        await renderer.display(0);

        mockOffset = 0;
        const loc1 = renderer.getCurrentLocation();
        assert.equal(loc1.href, 'OEBPS/c0.xhtml#sec1');
        const callsAfterFirst = qsCalls;
        assert.ok(callsAfterFirst >= 2, `首次构建 tocFragments 缓存应查询两个片段 DOM，实际 ${callsAfterFirst}`);

        mockOffset = 22;
        const loc2 = renderer.getCurrentLocation();
        assert.equal(loc2.href, 'OEBPS/c0.xhtml#sec2');
        assert.equal(qsCalls, callsAfterFirst, '同章后续定位应直接命中 entry.tocFragments 缓存，不再调用 querySelector');
        renderer.destroy();
      } finally {
        global.EpubAnchor.capturePageStart = origCapture;
      }
    });
  });

  test.it('Cycle 1 回归：滚动模式末尾为 linear="no" 章节且不足一屏时不进入死循环', async () => {
    const sb = createDomSandbox({ width: 800, height: 900 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<html><body><p>Short chapter 0</p></body></html>' },
        { href: 'ch1.xhtml', html: '<html><body><p>Endnotes</p></body></html>' }
      ]);
      book.spine[0].linear = true;
      book.spine[1].linear = false;

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'scrolled', spread: 'none' });
      const stage = sb.iframeDoc.getElementById('epub-stage');
      stage.clientHeight = 900;
      stage.scrollHeight = 200; // 故意小于 clientHeight + 360 触发填充循环
      await renderer.display(0);
      await new Promise((r) => setTimeout(r, 30));
      const loc = renderer.getCurrentLocation();
      assert.equal(loc.spineIndex, 0, '遇到末尾 linear="no" 章节应优雅终止填充循环');
      renderer.destroy();
    });
  });

  test.it('Cycle 1 回归：滚动首章跟踪 usedBlobUrls 且共享 CSS 背景图在活跃章期间不被 LRU 误驱逐', async () => {
    const sb = createDomSandbox({ width: 800, height: 600, scrollHeight: 1500 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const keepSets = [];
      const cssUrl = 'blob:css-bg-1';
      const ch0ImgUrl = 'blob:ch0-img-1';
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<html><head><link rel="stylesheet" href="main.css"/></head><body><p>C0</p><img src="c0.png"/></body></html>' },
        { href: 'ch1.xhtml', html: '<html><body><p>C1</p></body></html>' }
      ]);
      book.getRewrittenCssResult = async () => ({ css: 'body { background: url("' + cssUrl + '"); }', assetUrls: new Set([cssUrl]) });
      book.getAssetBlobUrl = async (p) => (p.includes('c0.png') ? ch0ImgUrl : '');
      book.releaseChapterAssets = (keepUrls) => {
        keepSets.push(new Set(keepUrls));
        return 0;
      };

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'scrolled', spread: 'none' });
      await renderer.display(0);

      assert.ok(keepSets.length >= 1);
      const activeKeep = keepSets.at(-1);
      assert.ok(activeKeep.has(ch0ImgUrl), '_ensureScrolledWindow 首章必须追踪图片 usedBlobUrls');
      assert.ok(activeKeep.has(cssUrl), '活跃章节引用的 CSS 背景图必须纳入 keepUrls 防被 16MB LRU 误淘汰');
      renderer.destroy();
    });
  });
});
