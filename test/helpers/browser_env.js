const fs = require('node:fs');
const vm = require('node:vm');

function loadWindowScript(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  global.window = global;
  vm.runInThisContext(code, { filename: filePath });
}

function loadIsolatedWindowExport(filePath, exportName, overrides = {}) {
  const code = fs.readFileSync(filePath, 'utf8');
  const sandbox = {
    result: null,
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
  vm.runInContext(`${code}\n;result = window.${exportName};`, sandbox, { filename: filePath });
  return sandbox.result;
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
    timers.set(id, {
      id,
      fn,
      at: now + wait,
      interval: interval ? Math.max(1, wait) : 0
    });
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
        if (nextTimer.interval > 0) {
          nextTimer.at = now + nextTimer.interval;
        } else {
          timers.delete(nextTimer.id);
        }
        if (typeof nextTimer.fn === 'function') {
          await nextTimer.fn();
        }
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
          if (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id)) {
            earliest = t;
          }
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
    setProperty: {
      value(k, v) { bag[k] = String(v ?? ''); },
      enumerable: false
    },
    removeProperty: {
      value(k) { delete bag[k]; },
      enumerable: false
    },
    getPropertyValue: {
      value(k) { return bag[k] || ''; },
      enumerable: false
    }
  });
  return bag;
}

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    _set: set,
    add(...names) {
      names.forEach((name) => set.add(name));
    },
    remove(...names) {
      names.forEach((name) => set.delete(name));
    },
    toggle(name, force) {
      if (force === true) {
        set.add(name);
        return true;
      }
      if (force === false) {
        set.delete(name);
        return false;
      }
      if (set.has(name)) {
        set.delete(name);
        return false;
      }
      set.add(name);
      return true;
    },
    contains(name) {
      return set.has(name);
    },
    toString() {
      return Array.from(set).join(' ');
    }
  };
}

function parseHtmlToMockNodes(html, root) {
  if (!html) return;
  const tagRegex = /<\/?([a-zA-Z0-9]+)([^>]*)>/g;
  const stack = [root];
  let lastIndex = 0;
  let match;

  while ((match = tagRegex.exec(html)) !== null) {
    if (match.index > lastIndex) {
      const textChunk = html.slice(lastIndex, match.index);
      const parent = stack[stack.length - 1];
      if (parent && textChunk) {
        parent._directText = (parent._directText || '') + textChunk;
      }
    }
    lastIndex = tagRegex.lastIndex;

    const fullTag = match[0];
    const tagName = match[1].toLowerCase();
    const attrString = match[2] || '';
    const isClosing = fullTag.startsWith('</');
    const isSelfClosing = fullTag.endsWith('/>') || ['img', 'input', 'br', 'hr'].includes(tagName);

    if (isClosing) {
      if (stack.length > 1 && stack[stack.length - 1].tagName.toLowerCase() === tagName) {
        stack.pop();
      }
    } else {
      const el = createMockElement('', tagName);
      const idMatch = attrString.match(/\bid=["']([^"']+)["']/i);
      if (idMatch) el.id = idMatch[1];
      const classMatch = attrString.match(/\bclass=["']([^"']+)["']/i);
      if (classMatch) {
        el.className = classMatch[1];
        classMatch[1].trim().split(/\s+/).forEach((c) => el.classList.add(c));
      }
      const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrString)) !== null) {
        const aName = am[1];
        if (aName === 'id' || aName === 'class') continue;
        const aVal = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : ''));
        el.setAttribute(aName, aVal);
      }

      const parent = stack[stack.length - 1];
      if (parent) parent.appendChild(el);

      if (!isSelfClosing) {
        stack.push(el);
      }
    }
  }
  if (lastIndex < html.length) {
    const tailText = html.slice(lastIndex);
    const parent = stack[stack.length - 1];
    if (parent && tailText) {
      parent._directText = (parent._directText || '') + tailText;
    }
  }
}

function _expandFragmentOrNodes(nodes) {
  const out = [];
  for (const node of nodes) {
    if (!node) continue;
    if (node.nodeType === 11 && Array.isArray(node.children)) {
      out.push(...node.children);
      node.children = [];
    } else {
      out.push(node);
    }
  }
  return out;
}

function createMockElement(id = '', tagName = 'DIV') {
  let _textContent = '';
  let _innerHTML = '';
  let _src = '';
  let _hasSrc = false;
  const _attrs = new Map();
  if (id) _attrs.set('id', String(id));
  const el = {
    id,
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    _directText: '',
    get attributes() {
      return Array.from(_attrs.entries(), ([name, value]) => ({ name, value }));
    },
    get src() { return _src; },
    set src(val) {
      _src = String(val ?? '');
      _hasSrc = true;
      _attrs.set('src', _src);
    },
    get textContent() {
      if (this.children && this.children.length > 0) {
        return (this._directText || '') + this.children.map((c) => c.textContent).join('');
      }
      return this._directText || _textContent;
    },
    set textContent(val) {
      _textContent = String(val ?? '');
      this._directText = '';
      this.children = [];
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(val) {
      _innerHTML = String(val ?? '');
      this._directText = '';
      this.children = [];
      parseHtmlToMockNodes(_innerHTML, this);
    },
    value: '',
    title: '',
    dataset: {},
    style: _createStyleBag(),
    files: [],
    classList: createClassList(),
    get className() {
      return Array.from(this.classList._set).join(' ');
    },
    set className(val) {
      this.classList._set.clear();
      String(val || '').trim().split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
    },
    children: [],
    get lastElementChild() {
      return this.children && this.children.length > 0 ? this.children[this.children.length - 1] : null;
    },
    get nextElementSibling() {
      if (!this.parentNode || !Array.isArray(this.parentNode.children)) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
    },
    listeners: new Map(),
    focus() {},
    blur() {},
    scrollIntoView() {},
    click() {
      this.dispatch('click');
    },
    insertBefore(newNode, refNode) {
      const list = _expandFragmentOrNodes([newNode]);
      list.forEach((c) => {
        if (c.parentNode && Array.isArray(c.parentNode.children)) {
          c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
        }
        c.parentNode = this;
        if (refNode) {
          const idx = this.children.indexOf(refNode);
          if (idx >= 0) {
            this.children.splice(idx, 0, c);
            return;
          }
        }
        this.children.push(c);
      });
      return newNode;
    },
    appendChild(child) {
      const list = _expandFragmentOrNodes([child]);
      list.forEach((c) => {
        if (c.parentNode && Array.isArray(c.parentNode.children)) {
          c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
        }
        c.parentNode = this;
        this.children.push(c);
      });
      return child;
    },
    append(...children) {
      _expandFragmentOrNodes(children).forEach((child) => {
        child.parentNode = this;
        this.children.push(child);
      });
    },
    prepend(...children) {
      const list = _expandFragmentOrNodes(children);
      for (let i = list.length - 1; i >= 0; i--) {
        list[i].parentNode = this;
        this.children.unshift(list[i]);
      }
    },
    replaceChildren(...children) {
      this.children = [];
      this._directText = '';
      _expandFragmentOrNodes(children).forEach((child) => {
        child.parentNode = this;
        this.children.push(child);
      });
    },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      for (const child of this.children || []) {
        if (child === target || (typeof child.contains === 'function' && child.contains(target))) {
          return true;
        }
      }
      return false;
    },
    remove() {
      if (!this.parentNode || !this.parentNode.children) return;
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    },
    replaceWith(newEl) {
      if (!this.parentNode || !this.parentNode.children) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) {
        this.parentNode.children[idx] = newEl;
        newEl.parentNode = this.parentNode;
      }
    },
    setAttribute(name, value) {
      const strVal = String(value ?? '');
      _attrs.set(name, strVal);
      if (name === 'src') {
        this.src = value;
        return;
      }
      this[name] = value;
      if (name === 'disabled') this.disabled = value !== 'false' && value !== false;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[key] = strVal;
      }
    },
    removeAttribute(name) {
      _attrs.delete(name);
      if (name === 'src') {
        _src = '';
        _hasSrc = false;
        return;
      }
      delete this[name];
      if (name === 'disabled') this.disabled = false;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete this.dataset[key];
      }
    },
    getAttribute(name) {
      if (name === 'src') return _hasSrc ? _src : null;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return this.dataset && this.dataset[key] !== undefined ? this.dataset[key] : null;
      }
      return this[name] !== undefined ? this[name] : null;
    },
    getAttributeNS(_ns, name) {
      return this.getAttribute(name);
    },
    hasAttribute(name) {
      if (name === 'src') return _hasSrc;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return Boolean(this.dataset && this.dataset[key] !== undefined);
      }
      return this[name] !== undefined && this[name] !== false;
    },
    addEventListener(type, handler, opts) {
      if (typeof handler !== 'function') return;
      const options = typeof opts === 'boolean' ? { capture: opts } : (opts || {});
      if (options.signal && options.signal.aborted) return;
      const handlers = this.listeners.get(type) || [];
      if (handlers.some((h) => (h._origHandler || h) === handler)) return;
      const wrapped = options.once
        ? function onceWrapper(evt) {
            el.removeEventListener(type, wrapped);
            return handler.call(this, evt);
          }
        : handler;
      if (options.once) wrapped._origHandler = handler;
      handlers.push(wrapped);
      this.listeners.set(type, handlers);
      if (options.signal && typeof options.signal.addEventListener === 'function') {
        options.signal.addEventListener('abort', () => this.removeEventListener(type, handler), { once: true });
      }
    },
    removeEventListener(type, handler) {
      const handlers = this.listeners.get(type) || [];
      this.listeners.set(type, handlers.filter((item) => item !== handler && item._origHandler !== handler));
    },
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
    },
    closest(selector) {
      let curr = this;
      while (curr) {
        if (matchesSelector(curr, selector)) return curr;
        curr = curr.parentNode || null;
      }
      return null;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const matches = [];
      const visit = (node) => {
        if (!node || !node.children) return;
        node.children.forEach((child) => {
          if (matchesSelector(child, selector)) matches.push(child);
          visit(child);
        });
      };
      visit(this);
      return matches;
    }
  };
  if (el.tagName === 'TEMPLATE') {
    const content = createMockElement('', '#document-fragment');
    content.nodeType = 11;
    el.content = content;
    Object.defineProperty(el, 'innerHTML', {
      configurable: true,
      get() { return _innerHTML; },
      set(val) {
        _innerHTML = String(val ?? '');
        content._directText = '';
        content.children = [];
        parseHtmlToMockNodes(_innerHTML, content);
      }
    });
  }

  return el;
}

function matchesSelector(el, selector) {
  if (!el || !selector) return false;
  selector = selector.trim();
  if (selector === '*') return el.nodeType === 1;
  if (selector.includes(',')) {
    return selector.split(',').some((part) => part.trim() && matchesSelector(el, part));
  }
  if (/\s+/.test(selector)) {
    const parts = selector.trim().split(/\s+/);
    if (!matchesSelector(el, parts[parts.length - 1])) return false;
    let curr = el.parentNode || null;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (curr && !matchesSelector(curr, parts[i])) {
        curr = curr.parentNode || null;
      }
      if (!curr) return false;
      curr = curr.parentNode || null;
    }
    return true;
  }

  // 属性选择器或包含属性选择器的前缀组合，如 [data-filter="note"] 或 .btn[data-filter="note"]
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
      const caseInsensitive = eqMatch[6] && eqMatch[6].toLowerCase() === 'i';
      const actualVal = el.getAttribute ? el.getAttribute(attr) : (el[attr] ?? el.dataset?.[attr.replace('data-', '')]);
      if (actualVal === null || actualVal === undefined) return false;
      const actualStr = caseInsensitive ? String(actualVal).toLowerCase() : String(actualVal);
      const targetStr = caseInsensitive ? rawVal.toLowerCase() : rawVal;
      if (op === '~=') {
        return actualStr.split(/\s+/).includes(targetStr);
      }
      return actualStr === targetStr;
    } else {
      const attr = inner.trim().replace(/\\:/g, ':');
      return el.hasAttribute ? el.hasAttribute(attr) : (attr in el || (el.dataset && attr.replace('data-', '') in el.dataset));
    }
  }

  if (selector.startsWith('.')) {
    const classes = selector.split('.').filter(Boolean);
    return classes.every((cls) => (el.classList && el.classList.contains(cls)) ||
      String(el.className || '').split(/\s+/).includes(cls));
  }
  if (selector.startsWith('#')) {
    return el.id === selector.slice(1);
  }
  if (selector.includes('.')) {
    const [tagPart, ...clsParts] = selector.split('.');
    if (tagPart && (!el.tagName || el.tagName.toLowerCase() !== tagPart.toLowerCase())) return false;
    return clsParts.filter(Boolean).every((cls) => (el.classList && el.classList.contains(cls)) ||
      String(el.className || '').split(/\s+/).includes(cls));
  }
  return el.tagName && el.tagName.toLowerCase() === selector.toLowerCase();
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

  elementIds.forEach((id) => ensureElement(id));

  const document = {
    hidden: false,
    visibilityState: 'visible',
    title: '',
    activeElement: null,
    hasFocus() {
      return true;
    },
    documentElement: {
      attrs: {},
      style: _createStyleBag(),
      setAttribute(name, value) {
        this.attrs[name] = value;
      },
      getAttribute(name) {
        return this.attrs[name] !== undefined ? this.attrs[name] : null;
      }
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
        if (matchesSelector(node, selector)) {
          results.push(node);
        }
        if (node.children) {
          node.children.forEach(visit);
        }
      };
      visit(this.body);
      for (const el of elements.values()) {
        visit(el);
      }
      return results;
    },
    createElement(tag) {
      return createMockElement('', tag);
    },
    createDocumentFragment() {
      const frag = createMockElement('', '#document-fragment');
      frag.nodeType = 11;
      return frag;
    },
    createElementNS(_ns, tag) {
      return createMockElement('', tag);
    },
    createTextNode(text) {
      const node = createMockElement('', '#text');
      node.nodeType = 3;
      node.textContent = String(text);
      return node;
    },
    addEventListener(type, handler, opts) {
      if (typeof handler !== 'function') return;
      const options = typeof opts === 'boolean' ? { capture: opts } : (opts || {});
      if (options.signal && options.signal.aborted) return;
      const handlers = listeners.get(type) || [];
      if (handlers.some((h) => (h._origHandler || h) === handler)) return;
      const wrapped = options.once
        ? function onceWrapper(evt) {
            document.removeEventListener(type, wrapped);
            return handler.call(this, evt);
          }
        : handler;
      if (options.once) wrapped._origHandler = handler;
      handlers.push(wrapped);
      listeners.set(type, handlers);
      if (options.signal && typeof options.signal.addEventListener === 'function') {
        options.signal.addEventListener('abort', () => document.removeEventListener(type, handler), { once: true });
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

  return { document, elements, ensureElement };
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
    Object.keys(patches).forEach((key) => {
      global[key] = originals.get(key);
    });
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return Promise.resolve(res).finally(restore);
    }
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
  const restore = () => {
    for (const m of methods) {
      console[m] = originals[m];
    }
  };
  try {
    const res = fn(captured);
    if (res && typeof res.then === 'function') {
      return Promise.resolve(res).finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

const FIDELITY_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const FIDELITY_ENTITIES = Object.freeze({
  nbsp: '\u00A0', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009',
  lt: '<', gt: '>', quot: '"', apos: "'", amp: '&',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
  copy: '\u00A9', reg: '\u00AE', trade: '\u2122',
  times: '\u00D7', divide: '\u00F7', middot: '\u00B7', bull: '\u2022',
  laquo: '\u00AB', raquo: '\u00BB'
});
const FIDELITY_ENTITY_RE = new RegExp(`&(?:(${Object.keys(FIDELITY_ENTITIES).join('|')})|#(\\d+)|#x([0-9a-fA-F]+));`, 'g');

function _decodeDomEntities(str) {
  if (!str || !String(str).includes('&')) return String(str || '');
  return String(str).replace(FIDELITY_ENTITY_RE, (full, named, dec, hex) => {
    if (named) return FIDELITY_ENTITIES[named];
    const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    return (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) ? String.fromCodePoint(cp) : full;
  });
}

function createFidelityDOMParser() {
  class FidelityNode {
    constructor(nodeType, tagName = '') {
      this.nodeType = nodeType;
      this.tagName = tagName ? String(tagName).toUpperCase() : '';
      this.localName = tagName ? (String(tagName).toLowerCase().includes(':') ? String(tagName).toLowerCase().split(':').pop() : String(tagName).toLowerCase()) : '';
      this.childNodes = [];
      this.parentNode = null;
      this.ownerDocument = null;
      this._attrs = new Map();
      this.dataset = {};
      this.style = _createStyleBag();
      this._text = '';
      this.classList = nodeType === 1 ? createClassList() : null;
    }
    get id() { return this._attrs.get('id') || ''; }
    set id(v) { this._attrs.set('id', String(v ?? '')); }
    get className() { return this.classList ? this.classList.toString() : ''; }
    set className(v) {
      if (!this.classList) return;
      this.classList._set.clear();
      String(v || '').trim().split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
      this._attrs.set('class', this.classList.toString());
    }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get firstChild() { return this.childNodes[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      const idx = list.indexOf(this);
      return idx >= 0 ? (list[idx + 1] || null) : null;
    }
    get nextElementSibling() {
      let cur = this.nextSibling;
      while (cur && cur.nodeType !== 1) cur = cur.nextSibling;
      return cur;
    }
    get data() { return this._text; }
    set data(v) { this._text = String(v ?? ''); }
    get nodeValue() { return this.nodeType === 3 ? this._text : null; }
    set nodeValue(v) { if (this.nodeType === 3) this._text = String(v ?? ''); }
    get textContent() {
      if (this.nodeType === 3) return this._text;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      if (this.nodeType === 3) { this._text = String(v ?? ''); return; }
      this.childNodes = [];
      if (v) this.appendChild(this.ownerDocument ? this.ownerDocument.createTextNode(v) : new FidelityNode(3));
    }
    get attributes() {
      return Array.from(this._attrs.entries(), ([name, value]) => ({
        name,
        localName: name.includes(':') ? name.split(':').pop().toLowerCase() : name.toLowerCase(),
        value
      }));
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && child.parentNode.childNodes) {
        child.parentNode.childNodes = child.parentNode.childNodes.filter((c) => c !== child);
      }
      child.parentNode = this;
      if (this.ownerDocument) child.ownerDocument = this.ownerDocument;
      this.childNodes.push(child);
      return child;
    }
    remove() {
      if (this.parentNode && this.parentNode.childNodes) {
        this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
      }
      this.parentNode = null;
    }
    replaceWith(node) {
      if (!this.parentNode || !this.parentNode.childNodes) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) {
        this.parentNode.childNodes[idx] = node;
        node.parentNode = this.parentNode;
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
    contains(other) {
      if (!other) return false;
      if (other === this) return true;
      for (const c of this.childNodes) {
        if (c === other || c.contains(other)) return true;
      }
      return false;
    }
    setAttribute(name, value) {
      const k = String(name);
      const v = String(value ?? '');
      this._attrs.set(k, v);
      if (k === 'class' && this.classList) {
        this.classList._set.clear();
        v.trim().split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
      } else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[key] = v;
      }
    }
    setAttributeNS(_ns, name, value) { this.setAttribute(name, value); }
    getAttribute(name) {
      if (name === 'class') return this._attrs.has('class') ? this._attrs.get('class') : (this.className || null);
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    getAttributeNS(ns, name) {
      if (this._attrs.has(name)) return this._attrs.get(name);
      for (const [k, v] of this._attrs.entries()) {
        if (k === name || (ns && k.endsWith(':' + name))) return v;
      }
      return null;
    }
    hasAttribute(name) { return this._attrs.has(name); }
    removeAttribute(name) {
      this._attrs.delete(name);
      if (name === 'class' && this.classList) this.classList._set.clear();
    }
    removeAttributeNS(ns, name) {
      this._attrs.delete(name);
      if (ns && String(ns).includes('xlink')) this._attrs.delete(`xlink:${name}`);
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
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const visit = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (matchesSelector(c, sel)) out.push(c);
            visit(c);
          }
        }
      };
      visit(this);
      return out;
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
  }

  return class FidelityDOMParser {
    parseFromString(str, type = 'application/xml') {
      const raw = String(str || '');
      const doc = new FidelityNode(9, '#document');
      doc.ownerDocument = doc;
      doc.createElement = (tag) => {
        const el = new FidelityNode(1, tag);
        el.ownerDocument = doc;
        return el;
      };
      doc.createTextNode = (txt) => {
        const t = new FidelityNode(3);
        t._text = String(txt ?? '');
        t.ownerDocument = doc;
        return t;
      };
      doc.getElementById = (id) => doc.querySelector(`#${id}`);
      doc.createTreeWalker = (root, _whatToShow, filter) => {
        const list = [];
        const walk = (n) => {
          if (n.nodeType === 3) {
            if (!filter || filter.acceptNode(n) === 1) list.push(n);
            return;
          }
          if (n.nodeType === 1 && filter && filter.acceptNode(n) === 2) return;
          for (const c of n.childNodes) walk(c);
        };
        walk(root);
        let idx = -1;
        return { nextNode: () => (++idx < list.length ? list[idx] : null) };
      };

      if (type === 'application/xhtml+xml' || type === 'text/xml' || type === 'application/xml') {
        const strippedCdata = raw.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<!--[\s\S]*?-->/g, '');
        if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/i.test(strippedCdata)) {
          const errEl = doc.createElement('parsererror');
          doc.appendChild(errEl);
          return doc;
        }
      }

      const clean = raw
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, body) => body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
        .replace(/<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->/gi, '');
      const stack = [doc];
      const tokenRe = /<(\/?)([a-zA-Z0-9:_-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g;
      let m;
      while ((m = tokenRe.exec(clean)) !== null) {
        if (m[5] !== undefined) {
          const decoded = _decodeDomEntities(m[5]);
          if (decoded) {
            const top = stack[stack.length - 1];
            const target = top.tagName === 'TEMPLATE' && top.content ? top.content : top;
            target.appendChild(doc.createTextNode(decoded));
          }
          continue;
        }
        const isClose = m[1] === '/';
        const tagName = m[2];
        const lower = tagName.toLowerCase();
        const local = lower.includes(':') ? lower.split(':').pop() : lower;
        const attrStr = m[3] || '';
        const selfClose = m[4] === '/' || (type === 'text/html' && FIDELITY_VOID_TAGS.has(local));
        if (isClose) {
          for (let i = stack.length - 1; i >= 1; i--) {
            if (stack[i].localName === local || stack[i].tagName.toLowerCase() === lower) {
              stack.length = i;
              break;
            }
          }
          continue;
        }
        const el = doc.createElement(tagName);
        if (local === 'template') {
          const frag = new FidelityNode(11, '#document-fragment');
          frag.ownerDocument = doc;
          el.content = frag;
        }
        for (const am of attrStr.matchAll(/([a-zA-Z0-9:_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
          const aName = am[1];
          const aVal = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : ''));
          el.setAttribute(aName, _decodeDomEntities(aVal));
        }
        const top = stack[stack.length - 1];
        const target = top.tagName === 'TEMPLATE' && top.content ? top.content : top;
        target.appendChild(el);
        if (local === 'html' && !doc.documentElement) doc.documentElement = el;
        if (local === 'head' && !doc.head) doc.head = el;
        if (local === 'body' && !doc.body) doc.body = el;
        if (!selfClose) stack.push(el);
      }
      if (!doc.documentElement) doc.documentElement = doc.children[0] || doc;
      if (!doc.body) doc.body = doc.getElementsByTagName('body')[0] || null;
      return doc;
    }
  };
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

module.exports = {
  loadWindowScript,
  loadIsolatedWindowExport,
  flushAsync,
  seedBookRecord,
  createFakeClock,
  createMockDocument,
  createMockElement,
  createClassList,
  createFidelityDOMParser,
  withPatchedGlobals,
  withMutedConsole
};
