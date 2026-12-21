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
    listeners: new Map(),
    focus() {},
    blur() {},
    scrollIntoView() {},
    click() {
      this.dispatch('click');
    },
    appendChild(child) {
      const list = _expandFragmentOrNodes([child]);
      list.forEach((c) => {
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

module.exports = {
  loadWindowScript,
  loadIsolatedWindowExport,
  flushAsync,
  createFakeClock,
  createMockDocument,
  createMockElement,
  createClassList,
  withPatchedGlobals,
  withMutedConsole
};
