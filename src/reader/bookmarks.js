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
    _writeQueue: Promise.resolve(),

    _enqueueWrite(task) {
      const next = this._writeQueue.then(task, task);
      this._writeQueue = next.catch(() => {});
      return next;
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
            const epoch = this.bookEpoch || this._getBookEpoch?.() || undefined;
            let bms = null;
            if (typeof EpubStorage.deleteBookmark === 'function') {
              const ok = await EpubStorage.deleteBookmark(bookId, id, epoch);
              if (bookId !== this.bookId || !ok) return;
              const base = (this._cachedBookmarks !== null && this._cachedBookId === bookId)
                ? this._cachedBookmarks
                : (await EpubStorage.getBookmarks(bookId) || []);
              if (bookId !== this.bookId) return;
              bms = base.filter((b) => b.id !== id);
            } else {
              bms = await EpubStorage.updateBookmarks(
                bookId,
                (current) => (bookId === this.bookId ? current.filter((b) => b.id !== id) : false),
                epoch
              );
              if (bookId !== this.bookId || !Array.isArray(bms)) return;
            }
            this._cachedBookId = bookId;
            this._cachedBookmarks = bms.slice();
            this.renderList(bms);
            const loc = this.renderer?.getCurrentLocation?.();
            if (loc && this.panelController?.updateBookmarkButtonState) {
              const tocItem = typeof Utils !== 'undefined' && Utils.findTocItem ? Utils.findTocItem(this.book?.toc || [], loc.href || '')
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

      Utils.delegate(this.listEl, 'click', '.bookmark-item-info', (_e, infoEl) => {
        const item = infoEl.closest('.bookmark-item');
        const target = item?.dataset?.bmId;
        if (target && (this.renderer || this.navigate)) {
          this._navigateTo(target);
          this.closePanel();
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
      if (typeof EpubStorage !== 'undefined' && typeof EpubStorage.subscribeSync === 'function') {
        this._syncUnsub = EpubStorage.subscribeSync((msg) => {
          if (msg && msg.type === 'bookmarks' && (msg.bookId === '*' || (msg.bookId && msg.bookId === this.bookId))) {
            this._syncFromStorage().catch((err) => {
              console.warn('[Bookmarks] cross-tab sync failed:', err);
            });
          }
        });
      }
    },

    async _syncFromStorage() {
      const bookId = this.bookId;
      if (!bookId) return;
      await this.loadBookmarks();
      if (bookId !== this.bookId) return;
      const loc = this.renderer?.getCurrentLocation?.();
      if (loc && loc.anchor && this.panelController?.updateBookmarkButtonState) {
        const progress = Number.isFinite(loc.percentage) ? Math.min(1, Math.max(0, loc.percentage / 100)) : null;
        const tocItem = typeof Utils !== 'undefined' && Utils.findTocItem
          ? Utils.findTocItem(this.book?.toc || this.renderer?.book?.toc || [], loc.href || '')
          : null;
        const chapterName = typeof Utils !== 'undefined' && Utils.getTocItemLabel ? Utils.getTocItemLabel(tocItem) : '';
        const active = await this.isBookmarked(loc.anchor, chapterName, progress);
        if (bookId === this.bookId) {
          this.panelController.updateBookmarkButtonState(active);
        }
      }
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

    _OFFSET_TOLERANCE_CHARS: 200,

    _findBookmarkIndex(bookmarks, anchor, chapterName, percent, spineIndex = null) {
      if (anchor) {
        const exact = bookmarks.findIndex((b) => b.id === anchor);
        if (exact >= 0) return exact;
      }
      const parsed = anchor && typeof EpubAnchor !== 'undefined' ? EpubAnchor.parse(anchor) : null;
      const targetSpine = Number.isInteger(spineIndex) ? spineIndex : (parsed ? parsed.s : null);
      const targetOffset = parsed && Number.isFinite(parsed.o) ? parsed.o : null;
      return bookmarks.findIndex((b) => {
        const bParsed = b.id && typeof EpubAnchor !== 'undefined' ? EpubAnchor.parse(b.id) : null;
        const bSpine = Number.isInteger(b.s) ? b.s : (bParsed ? bParsed.s : null);
        const bOffset = Number.isInteger(b.o) ? b.o : (bParsed ? bParsed.o : null);
        if (targetSpine !== null && bSpine !== null && bSpine !== targetSpine) return false;
        if (targetSpine !== null && targetOffset !== null && bSpine !== null && bOffset !== null) {
          if (chapterName && b.chapter && b.chapter !== chapterName) return false;
          return Math.abs(bOffset - targetOffset) <= this._OFFSET_TOLERANCE_CHARS;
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
          const epoch = this.bookEpoch || this._getBookEpoch?.() || undefined;
          let bookmarks = null;
          if (typeof EpubStorage.putBookmark === 'function' && typeof EpubStorage.deleteBookmark === 'function') {
            const base = (this._cachedBookmarks !== null && this._cachedBookId === bookId)
              ? this._cachedBookmarks.slice()
              : ((await EpubStorage.getBookmarks(bookId)) || []).slice();
            if (bookId !== this.bookId) return;
            const existing = this._findBookmarkIndex(base, anchor, chapterName, progressPercent, resolvedSpine);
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
              base.push(saved);
              base.sort((a, b) => a.progress - b.progress);
            }
            bookmarks = base;
          } else {
            bookmarks = await EpubStorage.updateBookmarks(bookId, (current) => {
              if (bookId !== this.bookId) return false;
              const existing = this._findBookmarkIndex(current, anchor, chapterName, progressPercent, resolvedSpine);
              if (existing >= 0) {
                current.splice(existing, 1);
              } else {
                current.push({
                  id: anchor,
                  s: parsed ? parsed.s : 0,
                  o: parsed ? parsed.o : 0,
                  chapter: chapterName,
                  progress: safeProgress,
                  timestamp: Date.now()
                });
                current.sort((a, b) => a.progress - b.progress);
              }
              return current;
            }, epoch);
            if (bookId !== this.bookId || !Array.isArray(bookmarks)) return;
          }
          this._cachedBookId = bookId;
          this._cachedBookmarks = bookmarks.slice();
          this.renderList(bookmarks);
        } catch (err) {
          console.warn('[Bookmarks] toggle bookmark failed:', err);
        }
      });
    },

    async isBookmarked(anchor, chapterName, progress, spineIndex = null) {
      const bookId = this.bookId;
      if (!bookId || (!anchor && !Number.isFinite(progress))) return false;
      const progressPercent = Number.isFinite(progress) ? Math.round(progress * 1000) / 10 : null;
      try {
        if (this._cachedBookmarks !== null && this._cachedBookId === bookId) {
          return this._findBookmarkIndex(this._cachedBookmarks, anchor, chapterName, progressPercent, spineIndex) >= 0;
        }
        const bookmarks = await EpubStorage.getBookmarks(bookId);
        if (bookId !== this.bookId || !Array.isArray(bookmarks)) return false;
        this._cachedBookId = bookId;
        this._cachedBookmarks = bookmarks.slice();
        return this._findBookmarkIndex(bookmarks, anchor, chapterName, progressPercent, spineIndex) >= 0;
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
        this._loadBookmarksSafely();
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
      if (typeof Utils !== 'undefined' && typeof Utils.safeNavigate === 'function') return Utils.safeNavigate(this.navigate, this.renderer, target, 'Bookmarks');
      const fn = typeof this.navigate === 'function' ? this.navigate : (t) => this.renderer?.display?.(t);
      return typeof fn === 'function' ? Promise.resolve().then(() => fn(target)).catch((err) => console.warn('[Bookmarks] navigate failed:', target, err)) : Promise.resolve();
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
