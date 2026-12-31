/**
 * src/reader/bookmarks.js — 书签模块（内存缓存 + (s, o) 坐标邻近匹配）
 */
(function () {
  'use strict';

  const Bookmarks = {
    bookId: '',
    bookEpoch: '',
    _getBookEpoch: null,
    book: null,
    renderer: null,
    navigate: null,
    panelController: null,
    panel: null,
    listEl: null,
    _boundDocument: null,
    _loadSeq: 0,
    _cachedBookId: '',
    _cachedBookmarks: null,
    _syncUnsub: null,
    _writeQueue: Utils.createSerialQueue(),

    _enqueueWrite(task) {
      return this._writeQueue.enqueue(task);
    },

    _resolveBookEpoch() {
      const live = typeof this._getBookEpoch === 'function' ? this._getBookEpoch() : '';
      return live || this.bookEpoch || undefined;
    },

    init() {
      this.panel = document.getElementById('bookmarks-panel');
      this.listEl = document.getElementById('bookmarks-list');

      if (this._boundDocument === document) return;
      this._boundDocument = document;

      document.getElementById('btn-bookmarks')?.addEventListener('click', () => this.togglePanel());
      document.getElementById('btn-bookmarks-close')?.addEventListener('click', () => this.closePanel());

      Utils.delegate(this.listEl, 'click', '.bookmark-item-remove', (e, btn) => {
        e.stopPropagation();
        const item = btn.closest('.bookmark-item');
        const id = item?.dataset?.bmId;
        if (!id || !this.bookId) return;
        const bookId = this.bookId;
        return this._enqueueWrite(async () => {
          if (bookId !== this.bookId) return;
          try {
            const epoch = this._resolveBookEpoch();
            const ok = await EpubStorage.deleteBookmark(bookId, id, epoch);
            if (bookId !== this.bookId || !ok) return;
            const base = (this._cachedBookmarks !== null && this._cachedBookId === bookId)
              ? this._cachedBookmarks
              : (await EpubStorage.getBookmarks(bookId) || []);
            if (bookId !== this.bookId) return;
            const bms = base.filter((b) => b.id !== id);
            this._cachedBookId = bookId;
            this._cachedBookmarks = bms.slice();
            this.renderList(bms);
            const loc = this.renderer?.getCurrentLocation?.();
            if (loc && this.panelController?.updateBookmarkButtonState) {
              const tocItem = typeof Utils !== 'undefined' && Utils.findTocItem
                ? Utils.findTocItem(this.book?.toc || [], loc.href || '', this.book?.spine)
                : null;
              const chapterName = tocItem && typeof Utils !== 'undefined' && Utils.getTocItemLabel ? Utils.getTocItemLabel(tocItem)
                : '';
              const progress = typeof loc.percentage === 'number' ? loc.percentage / 100 : null;
              const active = await this.isBookmarked(loc.anchor, chapterName, progress, loc.spineIndex);
              this.panelController.updateBookmarkButtonState(active);
            }
          } catch (err) {
            console.warn('[Bookmarks] remove bookmark failed:', err);
          }
        });
      });

      const activateBookmarkInfo = (infoEl) => {
        const item = infoEl.closest('.bookmark-item');
        const target = item?.dataset?.bmId;
        if (target && (this.renderer || this.navigate)) {
          this._navigateTo(target);
          this.closePanel();
        }
      };

      Utils.delegate(this.listEl, 'click', '.bookmark-item-info', (_e, infoEl) => {
        activateBookmarkInfo(infoEl);
      });
      Utils.delegate(this.listEl, 'keydown', '.bookmark-item-info', (e, infoEl) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activateBookmarkInfo(infoEl);
        }
      });
    },

    setBookEpoch(bookEpoch = '', bookId = '') {
      if (!bookId || bookId === this.bookId) {
        this.bookEpoch = bookEpoch || '';
      }
    },

    mount(context) {
      this.init();
      if (!context) return;
      this.book = context.book || null;
      this.navigate = typeof context.navigate === 'function' ? context.navigate : null;
      this.panelController = context.panelController || null;
      this._getBookEpoch = typeof context.getBookEpoch === 'function' ? context.getBookEpoch : null;
      this.bookEpoch = context.bookEpoch || this._getBookEpoch?.() || '';
      this.setBook(context.bookId, context.renderer, context.initialBookmarks);
      if (this._syncUnsub) {
        this._syncUnsub();
        this._syncUnsub = null;
      }
      const syncOpts = context.signal ? { signal: context.signal } : undefined;
      this._syncUnsub = EpubStorage.subscribeSync((msg) => {
        if (!msg) return;
        const shouldReload = msg.type === 'backup-restored' ||
          (msg.type === 'bookmarks' && (msg.bookId === '*' || (msg.bookId && msg.bookId === this.bookId)));
        if (shouldReload) {
          this._syncFromStorage().catch((err) => {
            console.warn('[Bookmarks] cross-tab sync failed:', err);
          });
        }
      }, syncOpts);
    },

    async _syncFromStorage() {
      const bookId = this.bookId;
      if (!bookId) return;
      return this._enqueueWrite(async () => {
        if (bookId !== this.bookId) return;
        await this.loadBookmarks();
        if (bookId !== this.bookId) return;
        const loc = this.renderer?.getCurrentLocation?.();
        if (loc && loc.anchor && this.panelController?.updateBookmarkButtonState) {
          const progress = Number.isFinite(loc.percentage) ? Math.min(1, Math.max(0, loc.percentage / 100)) : null;
          const tocItem = typeof Utils !== 'undefined' && Utils.findTocItem
            ? Utils.findTocItem(
              this.book?.toc || this.renderer?.book?.toc || [],
              loc.href || '',
              this.book?.spine || this.renderer?.book?.spine
            )
            : null;
          const chapterName = typeof Utils !== 'undefined' && Utils.getTocItemLabel ? Utils.getTocItemLabel(tocItem) : '';
          const active = await this.isBookmarked(loc.anchor, chapterName, progress, loc.spineIndex);
          if (bookId === this.bookId) {
            this.panelController.updateBookmarkButtonState(active);
          }
        }
      });
    },

    unmount() {
      if (this._syncUnsub) {
        this._syncUnsub();
        this._syncUnsub = null;
      }
      this.reset();
    },

    setBook(bookId, renderer, initialBookmarks = null) {
      this.bookId = bookId || '';
      this.renderer = renderer || null;
      if (this.bookId && Array.isArray(initialBookmarks)) {
        this._loadSeq++;
        this._cachedBookId = this.bookId;
        this._cachedBookmarks = initialBookmarks.slice();
        this.renderList(this._cachedBookmarks);
        return;
      }
      this._cachedBookId = '';
      this._cachedBookmarks = null;
      this._loadBookmarksSafely();
    },

    _OFFSET_TOLERANCE_CHARS: 60,

    _getLazyPageRange(bookmarks, targetSpine) {
      if (targetSpine === null || !Array.isArray(bookmarks) || bookmarks.length === 0) return null;
      if (!this.renderer || typeof this.renderer.getCurrentPageRange !== 'function') return null;
      const hasSameSpineCandidate = bookmarks.some((b) => {
        if (!b) return false;
        if (Number.isInteger(b.s)) return b.s === targetSpine;
        const parsed = b.id && typeof EpubAnchor !== 'undefined' ? EpubAnchor.parse(b.id) : null;
        return parsed ? parsed.s === targetSpine : false;
      });
      if (!hasSameSpineCandidate) return null;
      try {
        const range = this.renderer.getCurrentPageRange();
        if (
          range &&
          range.spineIndex === targetSpine &&
          Number.isFinite(range.start) &&
          Number.isFinite(range.end) &&
          range.end >= range.start
        ) {
          return { start: range.start, end: range.end };
        }
      } catch (err) {
        console.warn('[Bookmarks] getCurrentPageRange failed:', err);
      }
      return null;
    },

    _findBookmarkIndex(bookmarks, anchor, chapterName, percent, spineIndex = null, pageRange = null) {
      if (anchor) {
        const exact = bookmarks.findIndex((b) => b.id === anchor);
        if (exact >= 0) return exact;
      }
      const parsed = anchor && typeof EpubAnchor !== 'undefined' ? EpubAnchor.parse(anchor) : null;
      const targetSpine = Number.isInteger(spineIndex) ? spineIndex : (parsed ? parsed.s : null);
      const targetOffset = parsed && Number.isFinite(parsed.o) ? parsed.o : null;
      const hasPageRange = Boolean(
        pageRange &&
        Number.isFinite(pageRange.start) &&
        Number.isFinite(pageRange.end) &&
        pageRange.end >= pageRange.start
      );
      return bookmarks.findIndex((b) => {
        const bParsed = b.id && typeof EpubAnchor !== 'undefined' ? EpubAnchor.parse(b.id) : null;
        const bSpine = Number.isInteger(b.s) ? b.s : (bParsed ? bParsed.s : null);
        const bOffset = Number.isInteger(b.o) ? b.o : (bParsed ? bParsed.o : null);
        if (targetSpine !== null && bSpine !== null && bSpine !== targetSpine) return false;
        if (targetSpine !== null && bSpine !== null && bOffset !== null) {
          if (hasPageRange) return bOffset >= pageRange.start && bOffset <= pageRange.end;
          if (targetOffset !== null) {
            if (chapterName && b.chapter && b.chapter !== chapterName) return false;
            return Math.abs(bOffset - targetOffset) <= this._OFFSET_TOLERANCE_CHARS;
          }
        }
        if (!Number.isFinite(percent)) return false;
        if (!chapterName && targetSpine === null) return false;
        return b.chapter === chapterName &&
          Number.isFinite(Number(b.progress)) &&
          Math.abs(Number(b.progress) - percent) <= 0.5;
      });
    },

    toggle(anchor, chapterName, progress, spineIndex = null) {
      const bookId = this.bookId;
      if (!bookId || !anchor) return Promise.resolve();
      return this._enqueueWrite(async () => {
        if (bookId !== this.bookId) return;
        const parsed = typeof EpubAnchor !== 'undefined' ? EpubAnchor.parse(anchor) : null;
        const resolvedSpine = Number.isInteger(spineIndex) ? spineIndex : (parsed ? parsed.s : null);
        const progressPercent = Number.isFinite(progress) ? Math.round(progress * 1000) / 10 : null;
        const safeProgress = progressPercent === null ? 0 : progressPercent;
        try {
          const epoch = this._resolveBookEpoch();
          const base = (this._cachedBookmarks !== null && this._cachedBookId === bookId)
            ? this._cachedBookmarks.slice()
            : ((await EpubStorage.getBookmarks(bookId)) || []).slice();
          if (bookId !== this.bookId) return;
          const pageRange = this._getLazyPageRange(base, resolvedSpine);
          const existing = this._findBookmarkIndex(base, anchor, chapterName, progressPercent, resolvedSpine, pageRange);
          if (existing >= 0) {
            const targetId = base[existing].id;
            const ok = await EpubStorage.deleteBookmark(bookId, targetId, epoch);
            if (bookId !== this.bookId || !ok) return;
            base.splice(existing, 1);
          } else {
            const rec = {
              id: anchor,
              s: parsed ? parsed.s : 0,
              o: parsed ? parsed.o : 0,
              chapter: chapterName,
              progress: safeProgress,
              timestamp: Date.now()
            };
            const saved = await EpubStorage.putBookmark(bookId, rec, epoch);
            if (bookId !== this.bookId || !saved) return;
            base.push(typeof saved === 'object' && saved ? saved : rec);
            base.sort((a, b) => a.progress - b.progress);
          }
          this._cachedBookId = bookId;
          this._cachedBookmarks = base.slice();
          this.renderList(base);
        } catch (err) {
          console.warn('[Bookmarks] toggle bookmark failed:', err);
        }
      });
    },

    async isBookmarked(anchor, chapterName, progress, spineIndex = null) {
      const bookId = this.bookId;
      if (!bookId || (!anchor && !Number.isFinite(progress))) return false;
      const progressPercent = Number.isFinite(progress) ? Math.round(progress * 1000) / 10 : null;
      const parsed = anchor && typeof EpubAnchor !== 'undefined' ? EpubAnchor.parse(anchor) : null;
      const resolvedSpine = Number.isInteger(spineIndex) ? spineIndex : (parsed ? parsed.s : null);
      try {
        if (this._cachedBookmarks !== null && this._cachedBookId === bookId) {
          const pageRange = this._getLazyPageRange(this._cachedBookmarks, resolvedSpine);
          return this._findBookmarkIndex(this._cachedBookmarks, anchor, chapterName, progressPercent, resolvedSpine, pageRange) >= 0;
        }
        const bookmarks = await EpubStorage.getBookmarks(bookId);
        if (bookId !== this.bookId || !Array.isArray(bookmarks)) return false;
        this._cachedBookId = bookId;
        this._cachedBookmarks = bookmarks.slice();
        const pageRange = this._getLazyPageRange(bookmarks, resolvedSpine);
        return this._findBookmarkIndex(bookmarks, anchor, chapterName, progressPercent, resolvedSpine, pageRange) >= 0;
      } catch (err) {
        console.warn('[Bookmarks] isBookmarked error:', bookId, anchor, err);
        return false;
      }
    },

    async loadBookmarks() {
      const bookId = this.bookId;
      if (!bookId) return;
      const loadSeq = ++this._loadSeq;
      const bookmarks = await EpubStorage.getBookmarks(bookId);
      if (loadSeq !== this._loadSeq || bookId !== this.bookId) return;
      if (Array.isArray(bookmarks)) {
        this._cachedBookId = bookId;
        this._cachedBookmarks = bookmarks.slice();
      } else {
        this._cachedBookId = '';
        this._cachedBookmarks = null;
      }
      this.renderList(bookmarks);
    },

    _loadBookmarksSafely() {
      this.loadBookmarks().catch((err) => {
        console.warn('[Bookmarks] load bookmarks failed:', err);
      });
    },

    renderList(bookmarks) {
      if (!this.listEl) return;
      const list = Array.isArray(bookmarks) ? bookmarks : [];
      if (list.length === 0) {
        this.listEl.innerHTML = '<div class="bookmarks-empty">暂无书签<br><span>按 B 键或点击书签按钮添加</span></div>';
        return;
      }

      Utils.renderList(this.listEl, list, (bm) => {
        const item = document.createElement('div');
        item.className = 'bookmark-item';
        item.dataset.bmId = bm.id || '';

        const info = document.createElement('div');
        info.className = 'bookmark-item-info';
        info.setAttribute('role', 'button');
        info.setAttribute('tabindex', '0');

        const chapter = document.createElement('div');
        chapter.className = 'bookmark-item-chapter';
        chapter.textContent = bm.chapter || '未知章节';

        const meta = document.createElement('div');
        meta.className = 'bookmark-item-meta';
        meta.textContent = `${bm.progress}% · ${Utils.formatDateTime(bm.timestamp)}`;
        info.append(chapter, meta);

        const removeBtn = document.createElement('button');
        removeBtn.className = 'bookmark-item-remove';
        removeBtn.title = '删除书签';
        removeBtn.textContent = '✕';

        item.append(info, removeBtn);
        return item;
      });
    },

    togglePanel() {
      if (this.panel?.classList.contains('open')) {
        this.closePanel();
      } else {
        if (this.panelController) this.panelController.openExclusivePanel(this.panel);
        else this.panel?.classList.add('open');
        if (this._cachedBookmarks !== null && this._cachedBookId === this.bookId) {
          this.renderList(this._cachedBookmarks);
        } else {
          this._loadBookmarksSafely();
        }
      }
    },

    closePanel() {
      if (this.panelController) {
        this.panelController.closePanelWithOverlayCheck(this.panel);
        return;
      }
      this.panel?.classList.remove('open');
    },

    _navigateTo(target) {
      return Utils.safeNavigate(this.navigate, this.renderer, target, 'Bookmarks');
    },

    reset() {
      this.closePanel();
      this._loadSeq++;
      this._cachedBookId = '';
      this._cachedBookmarks = null;
      this.bookId = '';
      this.bookEpoch = '';
      this._getBookEpoch = null;
      this.book = null;
      this.renderer = null;
      this.navigate = null;
      if (this.listEl) this.listEl.innerHTML = '';
    }
  };

  window.Bookmarks = Bookmarks;
})();
