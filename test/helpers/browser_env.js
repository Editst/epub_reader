/**
 * test/helpers/browser_env.js
 * 统一测试 DOM 基座（单一 MockDomNode 真源：真实 childNodes、TextNode、DocumentFragment、<template>.content、
 * TreeWalker、Range、DOMParser、classList、dataset、事件冒泡与 AbortSignal）及隔离脚本加载器。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadWindowScript(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  global.window = global;
  vm.runInThisContext(code, { filename: path.resolve(filePath) });
}

function loadIsolatedWindowExport(filePath, exportName, overrides = {}) {
  const code = fs.readFileSync(filePath, 'utf8');
  const sandbox = {
    console,
    URL: global.URL,
    Blob: global.Blob,
    TextEncoder: global.TextEncoder,
    TextDecoder: global.TextDecoder,
    DOMException: global.DOMException,
    structuredClone: global.structuredClone,
    AbortController: global.AbortController,
    AbortSignal: global.AbortSignal,
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
    setInterval: global.setInterval,
    clearInterval: global.clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    Utils: global.Utils,
    EpubStorage: global.EpubStorage,
    EpubAnchor: global.EpubAnchor,
    ReaderRuntime: global.ReaderRuntime,
    chrome: global.chrome,
    ...overrides
  };
  sandbox.window = sandbox.window || sandbox;
  sandbox.globalThis = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: path.resolve(filePath) });
  return sandbox.window[exportName];
}

async function flushAsync(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createFakeClock(initialNow = 1000000) {
  let now = initialNow;
  let nextId = 1;
  const timers = new Map();

  function _schedule(fn, delay, interval) {
    const id = nextId++;
    const wait = Math.max(0, Number(delay) || 0);
    timers.set(id, { id, fn, at: now + wait, interval: interval ? Math.max(1, wait) : 0 });
    return id;
  }

  return {
    now: () => now,
    DateNow: () => now,
    setTimeout: (fn, delay) => _schedule(fn, delay, false),
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, delay) => _schedule(fn, delay, true),
    clearInterval: (id) => { timers.delete(id); },
    pendingCount: () => timers.size,
    async advance(ms) {
      const target = now + Math.max(0, Number(ms) || 0);
      while (true) {
        let nextTimer = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!nextTimer || t.at < nextTimer.at || (t.at === nextTimer.at && t.id < nextTimer.id))) {
            nextTimer = t;
          }
        }
        if (!nextTimer) break;
        now = nextTimer.at;
        if (nextTimer.interval > 0) nextTimer.at = now + nextTimer.interval;
        else timers.delete(nextTimer.id);
        if (typeof nextTimer.fn === 'function') await nextTimer.fn();
        await Promise.resolve();
      }
      now = target;
      await Promise.resolve();
    },
    async flushAll(limit = 50) {
      let steps = 0;
      while (timers.size > 0 && steps < limit) {
        let earliest = null;
        for (const t of timers.values()) {
          if (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id)) earliest = t;
        }
        if (!earliest || earliest.interval > 0) break;
        await this.advance(Math.max(0, earliest.at - now));
        steps++;
      }
    }
  };
}

function _createStyleBag() {
  const bag = {};
  Object.defineProperties(bag, {
    setProperty: { value(k, v) { bag[k] = String(v ?? ''); }, enumerable: false },
    removeProperty: { value(k) { delete bag[k]; }, enumerable: false },
    getPropertyValue: { value(k) { return bag[k] || ''; }, enumerable: false }
  });
  return bag;
}

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    _set: set,
    add(...names) { names.forEach((n) => set.add(n)); },
    remove(...names) { names.forEach((n) => set.delete(n)); },
    toggle(name, force) {
      if (force === true) { set.add(name); return true; }
      if (force === false) { set.delete(name); return false; }
      if (set.has(name)) { set.delete(name); return false; }
      set.add(name);
      return true;
    },
    contains(name) { return set.has(name); },
    toString() { return Array.from(set).join(' '); }
  };
}

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const HTML_ENTITIES = Object.freeze({
  nbsp: '\u00A0', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009',
  lt: '<', gt: '>', quot: '"', apos: "'", amp: '&',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
  copy: '\u00A9', reg: '\u00AE', trade: '\u2122',
  times: '\u00D7', divide: '\u00F7', middot: '\u00B7', bull: '\u2022',
  laquo: '\u00AB', raquo: '\u00BB'
});
const HTML_ENTITY_RE = new RegExp(`&(?:(${Object.keys(HTML_ENTITIES).join('|')})|#(\\d+)|#x([0-9a-fA-F]+));`, 'g');

function _decodeDomEntities(str) {
  if (!str || !String(str).includes('&')) return String(str || '');
  return String(str).replace(HTML_ENTITY_RE, (full, named, dec, hex) => {
    if (named) return HTML_ENTITIES[named];
    const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    return (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) ? String.fromCodePoint(cp) : full;
  });
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1 || !selector) return false;
  selector = selector.trim();
  if (selector === '*') return true;
  if (selector.includes(',')) {
    return selector.split(',').some((part) => part.trim() && matchesSelector(el, part));
  }
  if (/\s+/.test(selector)) {
    const parts = selector.trim().split(/\s+/);
    if (!matchesSelector(el, parts[parts.length - 1])) return false;
    let curr = el.parentNode || null;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (curr && !matchesSelector(curr, parts[i])) curr = curr.parentNode || null;
      if (!curr) return false;
      curr = curr.parentNode || null;
    }
    return true;
  }
  if (selector.includes('[') && selector.endsWith(']')) {
    const bracketIdx = selector.indexOf('[');
    const prefix = selector.slice(0, bracketIdx);
    const attrPart = selector.slice(bracketIdx);
    if (prefix && !matchesSelector(el, prefix)) return false;
    const inner = attrPart.slice(1, -1);
    const eqMatch = inner.match(/^([^=~|^$*]+)\s*(~=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))(?:\s+(i|s))?\s*$/i);
    if (eqMatch) {
      const attr = eqMatch[1].trim().replace(/\\:/g, ':');
      const op = eqMatch[2];
      const rawVal = eqMatch[3] !== undefined ? eqMatch[3] : (eqMatch[4] !== undefined ? eqMatch[4] : (eqMatch[5] || ''));
      const ci = eqMatch[6] && eqMatch[6].toLowerCase() === 'i';
      const actualVal = el.getAttribute ? el.getAttribute(attr) : (el[attr] ?? el.dataset?.[attr.replace('data-', '')]);
      if (actualVal === null || actualVal === undefined) return false;
      const aStr = ci ? String(actualVal).toLowerCase() : String(actualVal);
      const tStr = ci ? rawVal.toLowerCase() : rawVal;
      return op === '~=' ? aStr.split(/\s+/).includes(tStr) : aStr === tStr;
    }
    const attr = inner.trim().replace(/\\:/g, ':');
    return el.hasAttribute ? el.hasAttribute(attr) : (attr in el || (el.dataset && attr.replace('data-', '') in el.dataset));
  }
  if (selector.startsWith('.')) {
    const classes = selector.split('.').filter(Boolean);
    return classes.every((cls) => (el.classList && el.classList.contains(cls)) || String(el.className || '').split(/\s+/).includes(cls));
  }
  if (selector.startsWith('#')) return el.id === selector.slice(1);
  if (selector.includes('.')) {
    const [tagPart, ...clsParts] = selector.split('.');
    if (tagPart && (!el.tagName || el.tagName.toLowerCase() !== tagPart.toLowerCase())) return false;
    return clsParts.filter(Boolean).every((cls) => (el.classList && el.classList.contains(cls)) || String(el.className || '').split(/\s+/).includes(cls));
  }
  return Boolean(el.tagName && el.tagName.toLowerCase() === selector.toLowerCase());
}

function _expandFragmentOrNodes(nodes) {
  const out = [];
  for (const node of nodes) {
    if (!node) continue;
    if (node.nodeType === 11 && Array.isArray(node.childNodes)) {
      out.push(...node.childNodes);
      node.childNodes = [];
    } else {
      out.push(node);
    }
  }
  return out;
}

class MockDomNode {
  constructor(nodeType = 1, tagName = 'DIV', id = '') {
    this.nodeType = nodeType;
    this.tagName = nodeType === 1 && tagName ? String(tagName).toUpperCase() : '';
    const lowerTag = tagName ? String(tagName).toLowerCase() : '';
    this.localName = nodeType === 1 ? (lowerTag.includes(':') ? lowerTag.split(':').pop() : lowerTag) : '';
    this.nodeName = this.tagName || (nodeType === 3 ? '#text' : (nodeType === 11 ? '#document-fragment' : '#document'));
    this.parentNode = null;
    this.ownerDocument = null;
    this.childNodes = [];
    this._attrs = new Map();
    this.dataset = {};
    this.style = _createStyleBag();
    this.classList = createClassList();
    this.listeners = new Map();
    this._text = '';
    this._innerHTML = '';
    this.value = '';
    this.title = '';
    this.files = [];
    this._scrollLeft = 0;
    this._scrollTop = 0;
    this.offsetWidth = 0;
    this.offsetHeight = 0;
    this.clientWidth = 0;
    this.clientHeight = 0;
    this.scrollWidth = 0;
    this.scrollHeight = 0;
    if (id) {
      this._id = String(id);
      this._attrs.set('id', String(id));
    } else {
      this._id = '';
    }
    if (this.tagName === 'TEMPLATE') {
      this.content = new MockDomNode(11, '#document-fragment');
    }
  }

  get id() { return this._id; }
  set id(val) {
    this._id = String(val ?? '');
    if (this._id) this._attrs.set('id', this._id);
    else this._attrs.delete('id');
  }

  get src() { return this._attrs.get('src') || ''; }
  set src(val) { this._attrs.set('src', String(val ?? '')); }
  get scrollLeft() { return this._scrollLeft; }
  set scrollLeft(v) { this._scrollLeft = Number(v) || 0; }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(v) { this._scrollTop = Number(v) || 0; }

  get className() { return Array.from(this.classList._set).join(' '); }
  set className(val) {
    this.classList._set.clear();
    const s = String(val || '').trim();
    if (s) s.split(/\s+/).forEach((c) => this.classList.add(c));
    if (s) this._attrs.set('class', this.className);
    else this._attrs.delete('class');
  }

  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  set parentElement(v) { this.parentNode = v || null; }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  set children(arr) {
    this.childNodes = [];
    for (const c of (arr || [])) this.appendChild(c);
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { const ch = this.children; return ch.length > 0 ? ch[ch.length - 1] : null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
  }
  get nextElementSibling() {
    let cur = this.nextSibling;
    while (cur && cur.nodeType !== 1) cur = cur.nextSibling;
    return cur;
  }

  get data() { return this.nodeType === 3 ? this._text : ''; }
  set data(v) { this._text = String(v ?? ''); }
  get nodeValue() { return this.nodeType === 3 ? this._text : null; }
  set nodeValue(v) { if (this.nodeType === 3) this._text = String(v ?? ''); }

  get textContent() {
    if (this.nodeType === 3) return this._text;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    const str = String(v ?? '');
    if (this.nodeType === 3) {
      this._text = str;
      return;
    }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (str) {
      const t = new MockDomNode(3);
      t._text = str;
      t.ownerDocument = this.ownerDocument;
      this.appendChild(t);
    }
  }

  get innerHTML() { return this._innerHTML; }
  set innerHTML(val) {
    this._innerHTML = String(val ?? '');
    const target = this.tagName === 'TEMPLATE' && this.content ? this.content : this;
    for (const c of target.childNodes) c.parentNode = null;
    target.childNodes = [];
    parseHtmlIntoNode(this._innerHTML, target, this.ownerDocument);
  }

  get attributes() {
    return Array.from(this._attrs.entries(), ([name, value]) => ({
      name,
      localName: name.includes(':') ? name.split(':').pop().toLowerCase() : name.toLowerCase(),
      value
    }));
  }

  _detachChild(c) {
    if (c.parentNode && Array.isArray(c.parentNode.childNodes)) {
      const idx = c.parentNode.childNodes.indexOf(c);
      if (idx >= 0) c.parentNode.childNodes.splice(idx, 1);
    }
  }

  appendChild(child) {
    for (const c of _expandFragmentOrNodes([child])) {
      this._detachChild(c);
      c.parentNode = this;
      if (this.ownerDocument) c.ownerDocument = this.ownerDocument;
      this.childNodes.push(c);
    }
    return child;
  }

  append(...children) {
    for (const c of _expandFragmentOrNodes(children)) this.appendChild(c);
  }

  prepend(...children) {
    const list = _expandFragmentOrNodes(children);
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i];
      this._detachChild(c);
      c.parentNode = this;
      if (this.ownerDocument) c.ownerDocument = this.ownerDocument;
      this.childNodes.unshift(c);
    }
  }

  insertBefore(newNode, refNode) {
    for (const c of _expandFragmentOrNodes([newNode])) {
      this._detachChild(c);
      c.parentNode = this;
      if (this.ownerDocument) c.ownerDocument = this.ownerDocument;
      const idx = refNode ? this.childNodes.indexOf(refNode) : -1;
      if (idx >= 0) this.childNodes.splice(idx, 0, c);
      else this.childNodes.push(c);
    }
    return newNode;
  }

  replaceChildren(...children) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...children);
  }

  remove() {
    if (!this.parentNode || !Array.isArray(this.parentNode.childNodes)) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  replaceWith(newEl) {
    if (!this.parentNode || !Array.isArray(this.parentNode.childNodes)) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) {
      this.parentNode.childNodes[idx] = newEl;
      newEl.parentNode = this.parentNode;
      this.parentNode = null;
    }
  }

  replaceChild(newNode, oldNode) {
    const idx = this.childNodes.indexOf(oldNode);
    if (idx >= 0) {
      this.childNodes[idx] = newNode;
      newNode.parentNode = this;
      oldNode.parentNode = null;
    }
    return oldNode;
  }

  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  setAttribute(name, value) {
    const k = String(name);
    const v = String(value ?? '');
    this._attrs.set(k, v);
    if (k === 'id') { this._id = v; return; }
    if (k === 'class') {
      this.classList._set.clear();
      v.trim().split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
      return;
    }
    if (k === 'style') {
      for (const d of v.split(';')) {
        const colon = d.indexOf(':');
        if (colon > 0) {
          const prop = d.slice(0, colon).trim().replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.style[prop] = d.slice(colon + 1).trim();
        }
      }
      return;
    }
    if (k === 'disabled') { this.disabled = value !== 'false' && value !== false; return; }
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = v;
      return;
    }
    if (k !== 'src' && k !== 'style' && k !== 'children' && k !== 'childNodes' && !(k in Object.getPrototypeOf(this))) {
      this[k] = value;
    }
  }

  setAttributeNS(_ns, name, value) { this.setAttribute(name, value); }

  getAttribute(name) {
    if (name === 'id') return this._id || null;
    if (name === 'class') return this._attrs.has('class') ? this._attrs.get('class') : (this.className || null);
    if (this._attrs.has(name)) return this._attrs.get(name);
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      return this.dataset[camel] !== undefined ? String(this.dataset[camel]) : null;
    }
    return null;
  }

  getAttributeNS(ns, name) {
    if (this._attrs.has(name)) return this._attrs.get(name);
    if (ns && String(ns).includes('xlink') && this._attrs.has(`xlink:${name}`)) return this._attrs.get(`xlink:${name}`);
    for (const [k, v] of this._attrs.entries()) {
      if (k === name || (ns && k.endsWith(':' + name))) return v;
    }
    return null;
  }

  hasAttribute(name) {
    if (name === 'id') return Boolean(this._id);
    if (this._attrs.has(name)) return true;
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      return this.dataset[camel] !== undefined;
    }
    return false;
  }

  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === 'id') this._id = '';
    else if (name === 'class') this.classList._set.clear();
    else if (name === 'disabled') this.disabled = false;
    else if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      delete this.dataset[camel];
    } else if (Object.prototype.hasOwnProperty.call(this, name) && !name.startsWith('_')) {
      delete this[name];
    }
  }

  removeAttributeNS(ns, name) {
    if (ns) {
      this._attrs.delete(`${ns}:${name}`);
      if (String(ns).includes('xlink')) this._attrs.delete(`xlink:${name}`);
    } else {
      this._attrs.delete(name);
    }
  }

  focus() {}
  blur() {}
  scrollIntoView() {}
  click() { this.dispatch('click'); }
  scrollBy(opts = {}) {
    if (opts.top) this.scrollTop += opts.top;
    if (opts.left) this.scrollLeft += opts.left;
  }

  addEventListener(type, handler, opts) {
    if (typeof handler !== 'function') return;
    const options = typeof opts === 'boolean' ? { capture: opts } : (opts || {});
    if (options.signal && options.signal.aborted) return;
    const handlers = this.listeners.get(type) || [];
    if (handlers.some((h) => (h._origHandler || h) === handler)) return;
    const wrapped = options.once
      ? (evt) => { this.removeEventListener(type, wrapped); return handler.call(this, evt); }
      : handler;
    if (options.once) wrapped._origHandler = handler;
    handlers.push(wrapped);
    this.listeners.set(type, handlers);
    if (options.signal && typeof options.signal.addEventListener === 'function') {
      options.signal.addEventListener('abort', () => this.removeEventListener(type, handler), { once: true });
    }
  }

  removeEventListener(type, handler) {
    const handlers = this.listeners.get(type) || [];
    this.listeners.set(type, handlers.filter((item) => item !== handler && item._origHandler !== handler));
  }

  dispatch(type, event = {}) {
    let stopped = false;
    let stoppedImmediate = false;
    const evt = {
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stopped = true; stoppedImmediate = true; },
      ...event
    };
    let curr = this;
    let ownerDoc = this.ownerDocument || null;
    while (curr && !stopped) {
      if (!ownerDoc && curr.ownerDocument) ownerDoc = curr.ownerDocument;
      evt.currentTarget = curr;
      const handlers = [...(curr.listeners.get(type) || [])];
      for (const handler of handlers) {
        handler(evt);
        if (stoppedImmediate) break;
      }
      curr = curr.parentNode || null;
    }
    if (!stopped && ownerDoc && typeof ownerDoc.dispatchEvent === 'function' && evt.bubbles !== false) {
      ownerDoc.dispatchEvent(type, evt);
    }
    return evt;
  }

  dispatchEvent(type, event = {}) {
    if (type && typeof type === 'object' && type.type) return this.dispatch(type.type, type);
    return this.dispatch(type, event);
  }

  closest(selector) {
    let curr = this;
    while (curr && curr.nodeType === 1) {
      if (matchesSelector(curr, selector)) return curr;
      curr = curr.parentNode || null;
    }
    return null;
  }

  getElementsByTagName(name) {
    const target = String(name || '').toLowerCase();
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          if (target === '*' || c.localName === target || c.tagName.toLowerCase() === target) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  querySelectorAll(selector) {
    const matches = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (matchesSelector(child, selector)) matches.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return matches;
  }
}

function createMockElement(id = '', tagName = 'DIV') {
  return new MockDomNode(1, tagName, id);
}

function createTreeWalker(root, _whatToShow, filter) {
  const list = [];
  const walk = (n) => {
    if (!n) return;
    if (n.nodeType === 3) {
      if (!filter || filter.acceptNode(n) === 1) list.push(n);
      return;
    }
    if (n.nodeType === 1 && filter && filter.acceptNode(n) === 2) return;
    for (const c of n.childNodes || []) walk(c);
  };
  walk(root);
  let idx = -1;
  return { nextNode: () => (++idx < list.length ? list[idx] : null) };
}

function parseHtmlIntoNode(html, targetRoot, ownerDoc = null, { type = 'text/html', decodeEntities = true } = {}) {
  const raw = String(html || '');
  if (!raw) return;
  const clean = raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, body) => body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
    .replace(/<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->/gi, '');
  const stack = [targetRoot];
  const tokenRe = /<(\/?)([a-zA-Z0-9:_-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(clean)) !== null) {
    if (m[5] !== undefined) {
      const txt = decodeEntities ? _decodeDomEntities(m[5]) : m[5];
      if (txt) {
        const top = stack[stack.length - 1];
        const dest = top.tagName === 'TEMPLATE' && top.content ? top.content : top;
        const tn = new MockDomNode(3);
        tn._text = txt;
        tn.ownerDocument = ownerDoc || dest.ownerDocument || null;
        dest.appendChild(tn);
      }
      continue;
    }
    const isClose = m[1] === '/';
    const tagName = m[2];
    const lower = tagName.toLowerCase();
    const local = lower.includes(':') ? lower.split(':').pop() : lower;
    const attrStr = m[3] || '';
    const selfClose = m[4] === '/' || (type === 'text/html' && VOID_HTML_TAGS.has(local));
    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].localName === local || stack[i].tagName.toLowerCase() === lower) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = new MockDomNode(1, tagName);
    el.ownerDocument = ownerDoc || targetRoot.ownerDocument || null;
    if (el.content) el.content.ownerDocument = el.ownerDocument;
    for (const am of attrStr.matchAll(/([a-zA-Z0-9:_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      const aName = am[1];
      const aVal = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : ''));
      el.setAttribute(aName, decodeEntities ? _decodeDomEntities(aVal) : aVal);
    }
    const top = stack[stack.length - 1];
    const dest = top.tagName === 'TEMPLATE' && top.content ? top.content : top;
    dest.appendChild(el);
    if (!selfClose) stack.push(el);
  }
}

function createMockDocument(elementIds = [], options = {}) {
  const elements = new Map();
  const listeners = new Map();
  const strictGetElementById = Boolean(options.strictGetElementById);

  function ensureElement(id) {
    if (!elements.has(id)) {
      elements.set(id, createMockElement(id));
    }
    return elements.get(id);
  }

  const document = {
    hidden: false,
    visibilityState: 'visible',
    title: '',
    activeElement: null,
    hasFocus() { return true; },
    documentElement: {
      attrs: {},
      style: _createStyleBag(),
      setAttribute(name, value) { this.attrs[name] = value; },
      getAttribute(name) { return this.attrs[name] !== undefined ? this.attrs[name] : null; }
    },
    body: createMockElement('body', 'BODY'),
    getElementById(id) {
      if (strictGetElementById) {
        if (elements.has(id)) return elements.get(id);
        return this.body.querySelector(`#${id}`);
      }
      return ensureElement(id);
    },
    querySelector(selector) {
      if (selector === '#loading-overlay .loading-text' && !strictGetElementById) {
        return ensureElement('loading-text');
      }
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const results = [];
      const visited = new Set();
      const visit = (node) => {
        if (!node || visited.has(node)) return;
        visited.add(node);
        if (matchesSelector(node, selector)) results.push(node);
        for (const c of node.childNodes || []) {
          if (c.nodeType === 1) visit(c);
        }
      };
      visit(this.body);
      for (const el of elements.values()) visit(el);
      return results;
    },
    createElement(tag) {
      const el = createMockElement('', tag);
      el.ownerDocument = document;
      if (el.content) el.content.ownerDocument = document;
      return el;
    },
    createDocumentFragment() {
      const frag = new MockDomNode(11, '#document-fragment');
      frag.ownerDocument = document;
      return frag;
    },
    createElementNS(_ns, tag) { return this.createElement(tag); },
    createTextNode(text) {
      const node = new MockDomNode(3);
      node._text = String(text ?? '');
      node.ownerDocument = document;
      return node;
    },
    createTreeWalker,
    addEventListener(type, handler, opts) {
      if (typeof handler !== 'function') return;
      const optionsObj = typeof opts === 'boolean' ? { capture: opts } : (opts || {});
      if (optionsObj.signal && optionsObj.signal.aborted) return;
      const handlers = listeners.get(type) || [];
      if (handlers.some((h) => (h._origHandler || h) === handler)) return;
      const wrapped = optionsObj.once
        ? function onceWrapper(evt) { document.removeEventListener(type, wrapped); return handler.call(this, evt); }
        : handler;
      if (optionsObj.once) wrapped._origHandler = handler;
      handlers.push(wrapped);
      listeners.set(type, handlers);
      if (optionsObj.signal && typeof optionsObj.signal.addEventListener === 'function') {
        optionsObj.signal.addEventListener('abort', () => document.removeEventListener(type, handler), { once: true });
      }
    },
    removeEventListener(type, handler) {
      const handlers = listeners.get(type) || [];
      listeners.set(type, handlers.filter((item) => item !== handler && item._origHandler !== handler));
    },
    dispatchEvent(type, event = {}) {
      const handlers = [...(listeners.get(type) || [])];
      let stoppedImmediate = false;
      const evt = {
        target: this,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
        stopImmediatePropagation() { stoppedImmediate = true; },
        ...(event || {})
      };
      const origPrevent = evt.preventDefault;
      evt.preventDefault = () => {
        evt.defaultPrevented = true;
        if (typeof origPrevent === 'function' && origPrevent !== evt.preventDefault) origPrevent.call(evt);
      };
      const origStopImm = evt.stopImmediatePropagation;
      evt.stopImmediatePropagation = () => {
        stoppedImmediate = true;
        if (typeof origStopImm === 'function' && origStopImm !== evt.stopImmediatePropagation) origStopImm.call(evt);
      };
      for (const handler of handlers) {
        handler(evt);
        if (stoppedImmediate) break;
      }
      return evt;
    }
  };
  document.body.ownerDocument = document;
  elementIds.forEach((id) => ensureElement(id));
  return { document, elements, ensureElement };
}

function createFidelityDOMParser() {
  return class FidelityDOMParser {
    parseFromString(str, type = 'application/xml') {
      const raw = String(str || '');
      const doc = new MockDomNode(9, '#document');
      doc.ownerDocument = doc;
      doc.createElement = (tag) => {
        const el = new MockDomNode(1, tag);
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
      doc.getElementById = (id) => doc.querySelector(`#${id}`);
      doc.createTreeWalker = createTreeWalker;

      if (type === 'application/xhtml+xml' || type === 'text/xml' || type === 'application/xml') {
        const strippedCdata = raw.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<!--[\s\S]*?-->/g, '');
        if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/i.test(strippedCdata)) {
          doc.appendChild(doc.createElement('parsererror'));
          return doc;
        }
      }

      parseHtmlIntoNode(raw, doc, doc, { type, decodeEntities: true });
      doc.documentElement = doc.getElementsByTagName('html')[0] || doc.children[0] || doc;
      doc.head = doc.getElementsByTagName('head')[0] || null;
      doc.body = doc.getElementsByTagName('body')[0] || null;
      return doc;
    }
  };
}

function withPatchedGlobals(patches, fn) {
  const originals = new Map();
  Object.keys(patches).forEach((key) => {
    originals.set(key, global[key]);
    global[key] = patches[key];
  });
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    Object.keys(patches).forEach((key) => { global[key] = originals.get(key); });
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') return Promise.resolve(res).finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function withMutedConsole(fn, methods = ['warn', 'error']) {
  const captured = {};
  const originals = {};
  for (const m of methods) {
    captured[m] = [];
    originals[m] = console[m];
    console[m] = (...args) => {
      captured[m].push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
    };
  }
  const restore = () => { for (const m of methods) console[m] = originals[m]; };
  try {
    const res = fn(captured);
    if (res && typeof res.then === 'function') return Promise.resolve(res).finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

async function seedBookRecord(storage, book = {}) {
  const id = String(book.id || '').trim();
  if (!id) throw new Error('seedBookRecord requires book.id');
  const db = await storage.connect();
  const rec = {
    title: '未知书名',
    author: '',
    filename: '',
    lastOpened: Date.now(),
    hasFile: true,
    fileTs: Date.now(),
    epoch: 'ep-' + Math.random().toString(36).slice(2, 10),
    pos: null,
    time: 0,
    speed: { sampledSeconds: 0, sampledProgress: 0, contentUnitCount: null, contentUnitVersion: 0 },
    ...book,
    id
  };
  await new Promise((resolve, reject) => {
    const tx = db.transaction('books', 'readwrite');
    tx.objectStore('books').put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
  return rec;
}

function createLocalStorageMock() {
  const map = new Map();
  return new Proxy({
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    key: (i) => Array.from(map.keys())[i] ?? null,
    get length() { return map.size; }
  }, {
    ownKeys: () => Array.from(map.keys()),
    getOwnPropertyDescriptor: (t, prop) => (map.has(String(prop))
      ? { enumerable: true, configurable: true, value: map.get(String(prop)) }
      : Object.getOwnPropertyDescriptor(t, prop)),
    get: (t, prop) => (prop in t ? t[prop] : map.get(String(prop)))
  });
}

module.exports = {
  MockDomNode,
  parseHtmlIntoNode,
  createTreeWalker,
  matchesSelector,
  loadWindowScript,
  loadIsolatedWindowExport,
  flushAsync,
  seedBookRecord,
  createFakeClock,
  createMockDocument,
  createMockElement,
  createClassList,
  createLocalStorageMock,
  createFidelityDOMParser,
  withPatchedGlobals,
  withMutedConsole
};
