/**
 * test/helpers/renderer_dom_sandbox.js
 * EpubRenderer 与微基准共享的高保真 DOM / TreeWalker / Selection / iframe 沙箱。
 */
'use strict';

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

      if (tag === 'html') {
        if (!isClose) {
          for (const am of attrStr.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
            d.documentElement.setAttribute(am[1], am[2] !== undefined ? am[2] : am[3]);
          }
        }
        continue;
      }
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

module.exports = {
  createDomSandbox,
  createFakeBook
};
