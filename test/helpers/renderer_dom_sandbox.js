/**
 * test/helpers/renderer_dom_sandbox.js
 * EpubRenderer 与微基准共享的视口/iframe/Selection/CSS.highlights 几何包装层，
 * 底层节点与 HTML 解析统一复用 test/helpers/browser_env.js 的单一 MockDomNode 真源。
 */
'use strict';

const { MockDomNode, parseHtmlIntoNode, createTreeWalker } = require('./browser_env');

function createDomSandbox({ width = 801, height = 600, scrollHeight = 1200, caretMatch = null, selection = null } = {}) {
  function attachGeometry(node) {
    node._rect = { left: 20, top: 40, width: 120, height: 24, right: 140, bottom: 64 };
    node.offsetWidth = width;
    node.offsetHeight = 200;
    node.clientWidth = width;
    node.clientHeight = height;
    node.scrollWidth = width;
    node.scrollHeight = scrollHeight;
    node.getBoundingClientRect = function getBoundingClientRect() {
      if (this.dataset && this.dataset.spineIndex !== undefined) return this._rect;
      return { left: 0, top: 0, width, height, right: width, bottom: height };
    };
    return node;
  }

  function makeDocument(tagRoot = 'html') {
    const doc = attachGeometry(new MockDomNode(9, '#document'));
    const html = attachGeometry(new MockDomNode(1, tagRoot));
    const head = attachGeometry(new MockDomNode(1, 'head'));
    const body = attachGeometry(new MockDomNode(1, 'body'));
    html.appendChild(head);
    html.appendChild(body);
    doc.appendChild(html);
    doc.documentElement = html;
    doc.head = head;
    doc.body = body;
    doc.adoptedStyleSheets = [];
    doc.createElement = (tag) => {
      const el = attachGeometry(new MockDomNode(1, tag));
      el.ownerDocument = doc;
      if (el.content) el.content.ownerDocument = doc;
      return el;
    };
    doc.createTextNode = (txt) => {
      const t = new MockDomNode(3);
      t._text = String(txt ?? '');
      t.ownerDocument = doc;
      return t;
    };
    doc.adoptNode = (n) => {
      n.parentNode = null;
      const setOwner = (cur) => {
        cur.ownerDocument = doc;
        if (cur.nodeType === 1 && typeof cur.getBoundingClientRect !== 'function') attachGeometry(cur);
        for (const c of cur.childNodes || []) setOwner(c);
      };
      setOwner(n);
      return n;
    };
    doc.getElementById = (id) => doc.querySelector(`#${id}`);
    doc.createTreeWalker = createTreeWalker;
    doc.createRange = () => ({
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
    });
    doc.caretRangeFromPoint = (x, y) => {
      if (typeof caretMatch === 'function') return caretMatch(doc, x, y);
      const firstText = createTreeWalker(body).nextNode();
      return firstText ? { startContainer: firstText, startOffset: 1 } : null;
    };
    return doc;
  }

  function parseHtmlIntoDoc(html) {
    const d = makeDocument();
    const tmp = new MockDomNode(9, '#document');
    tmp.ownerDocument = d;
    parseHtmlIntoNode(html, tmp, d, { type: 'text/html', decodeEntities: false });
    const parsedHtmls = tmp.getElementsByTagName('html');
    const parsedHeads = tmp.getElementsByTagName('head');
    const parsedBodies = tmp.getElementsByTagName('body');
    for (const h of parsedHtmls) {
      for (const attr of h.attributes) d.documentElement.setAttribute(attr.name, attr.value);
    }
    for (const hd of parsedHeads) {
      for (const c of [...hd.childNodes]) d.head.appendChild(d.adoptNode(c));
    }
    if (parsedBodies.length > 0) {
      for (const b of parsedBodies) {
        for (const attr of b.attributes) d.body.setAttribute(attr.name, attr.value);
        for (const c of [...b.childNodes]) d.body.appendChild(d.adoptNode(c));
      }
    } else if (parsedHtmls.length === 0) {
      for (const c of [...tmp.childNodes]) d.body.appendChild(d.adoptNode(c));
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
    getSelection() { return curSelection; },
    setSelection(next) { curSelection = next; },
    addEventListener() {},
    removeEventListener() {}
  };

  const iframe = attachGeometry(new MockDomNode(1, 'iframe'));
  iframe.contentDocument = iframeDoc;
  iframe.contentWindow = win;
  Object.defineProperty(iframe, 'srcdoc', {
    configurable: true,
    get() { return this._srcdoc || ''; },
    set(val) {
      this._srcdoc = String(val || '');
      const st = iframeDoc.createElement('div');
      st.setAttribute('id', 'epub-stage');
      iframeDoc.body.replaceChildren(st);
      queueMicrotask(() => { if (typeof iframe.onload === 'function') iframe.onload(); });
    }
  });

  const container = attachGeometry(new MockDomNode(1, 'div'));
  container._innerWidth = width;
  container._innerHeight = height;

  const hostDoc = makeDocument();
  hostDoc.createElement = (tag) => (String(tag).toLowerCase() === 'iframe' ? iframe : attachGeometry(new MockDomNode(1, tag)));

  return {
    container,
    iframe,
    iframeDoc,
    win,
    hostDoc,
    parseHtmlIntoDoc,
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
    async getRewrittenCssResult(p) {
      const raw = opts.cssByPath?.[p] || '';
      if (!raw) return { css: '', assetUrls: new Set(), compiled: true, namespaces: [], fontFaces: [], keyframes: [], body: '' };
      if (typeof global.EpubSanitizer !== 'undefined' && typeof global.EpubSanitizer.compileAuthorCss === 'function') {
        const compiled = global.EpubSanitizer.compileAuthorCss(raw, { rootSelector: ':scope' });
        return {
          css: [...compiled.namespaces, ...compiled.fontFaces, ...compiled.keyframes, compiled.body].filter(Boolean).join('\n'),
          assetUrls: new Set(),
          compiled: true,
          ...compiled
        };
      }
      return { css: raw, assetUrls: new Set() };
    },
    async rewriteCssText(css, _base, _seen, _urls, rwOpts) {
      if (rwOpts?.compile && typeof global.EpubSanitizer !== 'undefined' && typeof global.EpubSanitizer.compileAuthorCss === 'function') {
        return global.EpubSanitizer.compileAuthorCss(css, { rootSelector: ':scope' });
      }
      return css;
    },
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

module.exports = { createDomSandbox, createFakeBook };
