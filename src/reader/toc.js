/**
 * src/reader/toc.js — 目录导航模块（3 级树 + zipPath O(1) Map）
 */
(function () {
  'use strict';

  const TOC = {
    container: null,
    sidebar: null,
    overlay: null,
    book: null,
    renderer: null,
    navigate: null,
    panelController: null,
    _zipPathItemMap: new Map(),
    _activeEl: null,
    _boundDocument: null,
    _keydownHandler: null,
    _isKeyDownBound: false,

    init() {
      this.container = document.getElementById('toc-container');
      this.sidebar = document.getElementById('sidebar');
      this.overlay = document.getElementById('sidebar-overlay');

      if (this._boundDocument === document) {
        this._bindGlobalEvents();
        return;
      }
      this._boundDocument = document;

      document.getElementById('btn-toc')?.addEventListener('click', () => this.toggle());
      document.getElementById('btn-toc-close')?.addEventListener('click', () => this.close());
      this.overlay?.addEventListener('click', () => this.close());
      Utils.delegate(this.container, 'click', '.toc-item', (_e, itemEl) => {
        const href = itemEl.dataset?.href;
        if (href && (this.renderer || this.navigate)) {
          this._navigateTo(href);
          this.close();
        }
      });
      Utils.delegate(this.container, 'keydown', '.toc-item', (e, itemEl) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          const href = itemEl.dataset?.href;
          if (href && (this.renderer || this.navigate)) {
            this._navigateTo(href);
            this.close();
          }
        }
      });

      this._keydownHandler = (e) => {
        if (document.querySelector?.('dialog[open]')) return;
        if (!this.book) return;
        if (e.key && e.key.toLowerCase() === 't' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
          if (!Utils.isEditableTarget(e.target)) {
            e.preventDefault();
            this.toggle();
          }
        }
      };
      this._bindGlobalEvents();
    },

    _bindGlobalEvents() {
      if (!this._keydownHandler || this._isKeyDownBound) return;
      document.addEventListener('keydown', this._keydownHandler);
      this._isKeyDownBound = true;
    },

    mount(context) {
      this.init();
      if (!context?.book) {
        this.reset();
        return;
      }
      this.book = context.book;
      this.renderer = context.renderer || null;
      this.navigate = typeof context.navigate === 'function' ? context.navigate : null;
      this.panelController = context.panelController || null;
      this.build(context.book.toc || []);
    },

    unmount() {
      if (this._keydownHandler && this._isKeyDownBound) {
        document.removeEventListener('keydown', this._keydownHandler);
        this._isKeyDownBound = false;
      }
      this.reset();
    },

    build(tocItems) {
      if (!this.container) return;
      this._zipPathItemMap.clear();
      const flat = [];
      const flatten = (items, level) => {
        for (const item of (items || [])) {
          flat.push({ item, level: Math.min(level, 3) });
          if (item.subitems && item.subitems.length > 0) flatten(item.subitems, level + 1);
        }
      };
      flatten(tocItems, 1);

      Utils.renderList(
        this.container,
        flat,
        ({ item, level }) => {
          const el = document.createElement('div');
          el.className = `toc-item toc-item-level-${level}`;
          el.setAttribute('role', 'button');
          el.setAttribute('tabindex', '0');
          el.textContent = typeof Utils !== 'undefined' && Utils.getTocItemLabel ? Utils.getTocItemLabel(item)
            : (item?.label || '');
          const rawHref = item.href || '';
          el.dataset.href = rawHref;
          const hashIdx = rawHref.indexOf('#');
          const fragment = hashIdx >= 0 ? rawHref.slice(hashIdx + 1) : '';
          const rawBase = item.zipPath || (hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref);
          const zipKey = typeof Utils !== 'undefined' && typeof Utils.normalizePath === 'function'
            ? Utils.normalizePath(rawBase)
            : rawBase;
          if (zipKey) {
            let list = this._zipPathItemMap.get(zipKey);
            if (!list) {
              list = [];
              this._zipPathItemMap.set(zipKey, list);
            }
            list.push({ href: rawHref, fragment, el });
          }
          return el;
        },
        { fallbackText: '本书没有目录', fallbackClass: 'toc-empty' }
      );
    },

    setActive(href) {
      if (!this.container) return;
      const targetStr = String(href || '');
      const hashIdx = targetStr.indexOf('#');
      const rawBase = hashIdx >= 0 ? targetStr.slice(0, hashIdx) : targetStr;
      const base = typeof Utils !== 'undefined' && typeof Utils.normalizePath === 'function'
        ? Utils.normalizePath(rawBase)
        : rawBase;
      const targetFragment = hashIdx >= 0 ? targetStr.slice(hashIdx + 1) : '';
      let activeItem = null;
      const candidates = base ? this._zipPathItemMap.get(base) : null;
      if (Array.isArray(candidates) && candidates.length > 0) {
        if (targetFragment) {
          const exact = candidates.find((c) => c.fragment === targetFragment || c.href === targetStr);
          activeItem = exact ? exact.el : null;
        }
        if (!activeItem) activeItem = candidates[0].el;
      }
      if (!activeItem) {
        const items = this.container.querySelectorAll('.toc-item');
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (typeof Utils !== 'undefined' && Utils.isTocHrefMatch?.(item.dataset.href, href)) {
            activeItem = item;
            break;
          }
        }
      }
      if (this._activeEl && this._activeEl !== activeItem) {
        this._activeEl.classList.remove('active');
      } else if (!this._activeEl) {
        this.container.querySelector('.toc-item.active')?.classList.remove('active');
      }
      this._activeEl = activeItem || null;
      if (activeItem) {
        activeItem.classList.add('active');
        if (this.sidebar?.classList.contains('open') && typeof activeItem.scrollIntoView === 'function') {
          activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      }
    },

    toggle() {
      if (!this.book) return;
      if (this.sidebar?.classList.contains('open')) this.close();
      else this.open();
    },

    open() {
      if (this.panelController) this.panelController.openExclusivePanel(this.sidebar);
      else {
        this.sidebar?.classList.add('open');
        this.overlay?.classList.add('visible');
      }
      const activeItem = this._activeEl || this.container?.querySelector('.toc-item.active');
      if (activeItem && typeof activeItem.scrollIntoView === 'function') {
        activeItem.scrollIntoView({ block: 'nearest' });
      }
    },

    close() {
      if (this.panelController) {
        this.panelController.closePanelWithOverlayCheck(this.sidebar);
        return;
      }
      this.sidebar?.classList.remove('open');
      this.overlay?.classList.remove('visible');
    },

    _navigateTo(target) {
      if (typeof Utils !== 'undefined' && typeof Utils.safeNavigate === 'function') return Utils.safeNavigate(this.navigate, this.renderer, target, 'TOC');
      const fn = typeof this.navigate === 'function' ? this.navigate : (t) => this.renderer?.display?.(t);
      return typeof fn === 'function' ? Promise.resolve().then(() => fn(target)).catch((err) => console.warn('[TOC] navigate failed:', target, err)) : Promise.resolve();
    },

    reset() {
      this.close();
      this._zipPathItemMap.clear();
      this._activeEl = null;
      if (this.container) this.container.innerHTML = '';
      this.book = null;
      this.renderer = null;
      this.navigate = null;
    }
  };

  window.TOC = TOC;
})();
