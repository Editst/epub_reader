const fs = require('node:fs');
const vm = require('node:vm');

function loadWindowScript(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  global.window = global;
  vm.runInThisContext(code, { filename: filePath });
}

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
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
      const attrRe = /\b([a-zA-Z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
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
  const el = {
    id,
    tagName: tagName.toUpperCase(),
    _directText: '',
    get src() { return _src; },
    set src(val) {
      _src = String(val ?? '');
      _hasSrc = true;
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
    style: {},
    files: [],
    classList: createClassList(),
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
      if (name === 'src') {
        this.src = value;
        return;
      }
      this[name] = value;
      if (name === 'disabled') this.disabled = value !== 'false' && value !== false;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[key] = String(value);
      }
    },
    removeAttribute(name) {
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
      const evt = {
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() { stopped = true; },
        stopImmediatePropagation() { stopped = true; },
        ...event
      };
      let curr = this;
      while (curr && !stopped) {
        evt.currentTarget = curr;
        const handlers = [...(curr.listeners.get(type) || [])];
        for (const handler of handlers) {
          handler(evt);
          if (stopped) break;
        }
        curr = curr.parentNode || null;
      }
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
  return el;
}

function matchesSelector(el, selector) {
  if (!el || !selector) return false;
  selector = selector.trim();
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
    if (inner.includes('=')) {
      const [rawAttr, rawVal] = inner.split('=');
      const attr = rawAttr.trim();
      const val = rawVal.trim().replace(/^['"]|['"]$/g, '');
      const actualVal = el.getAttribute ? el.getAttribute(attr) : (el[attr] ?? el.dataset?.[attr.replace('data-', '')]);
      return actualVal === val;
    } else {
      const attr = inner.trim();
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
    documentElement: {
      attrs: {},
      setAttribute(name, value) {
        this.attrs[name] = value;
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
      const evt = {
        target: this,
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {},
        ...event
      };
      handlers.forEach((handler) => handler(evt));
    }
  };

  return { document, elements, ensureElement };
}

function withPatchedGlobals(patches, fn) {
  const originals = new Map();
  Object.keys(patches).forEach((key) => {
    originals.set(key, global[key]);
    global[key] = patches[key];
  });
  try {
    return fn();
  } finally {
    Object.keys(patches).forEach((key) => {
      global[key] = originals.get(key);
    });
  }
}

module.exports = {
  loadWindowScript,
  createMockDocument,
  createMockElement,
  createClassList,
  withPatchedGlobals
};
