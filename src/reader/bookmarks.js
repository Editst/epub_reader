/**
 * Bookmarks Module
 * Allows users to bookmark pages and manage bookmarks
 */
(function () {
  'use strict';

  const Bookmarks = {
  bookId: '',
  rendition: null,
  navigate: null,
  panelController: null,
  panel: null,
  listEl: null,
  _boundDocument: null,
  _loadSeq: 0,
  _cachedBookId: '',
  _cachedBookmarks: null,

  init() {
    this.panel = document.getElementById('bookmarks-panel');
    this.listEl = document.getElementById('bookmarks-list');

    if (this._boundDocument === document) return;
    this._boundDocument = document;

    // Panel toggle
    document.getElementById('btn-bookmarks')?.addEventListener('click', () => this.togglePanel());
    document.getElementById('btn-bookmarks-close')?.addEventListener('click', () => this.closePanel());
  },

  mount(context) {
    if (!context) return;
    this.navigate = typeof context.navigate === 'function' ? context.navigate : null;
    this.panelController = context.panelController || null;
    this.setBook(context.bookId, context.rendition);
  },

  unmount() {
    this.reset();
  },

  setBook(bookId, rendition) {
    this.bookId = bookId;
    this.rendition = rendition;
    this._cachedBookId = '';
    this._cachedBookmarks = null;
    this._loadBookmarksSafely();
  },

  /**
   * 精确 CFI 优先；重排后页首 CFI 会变化，用同章节 + 进度容差兜底。
   * @returns {number} 匹配下标，未命中返回 -1
   */
  _findBookmarkIndex(bookmarks, cfi, chapterName, percent) {
    const exact = bookmarks.findIndex(b => b.cfi === cfi);
    if (exact >= 0) return exact;
    if (!Number.isFinite(percent)) return -1;
    return bookmarks.findIndex(b =>
      b.chapter === chapterName &&
      Number.isFinite(Number(b.progress)) &&
      Math.abs(Number(b.progress) - percent) <= 0.5
    );
  },

  async toggle(cfi, chapterName, progress) {
    const bookId = this.bookId;
    const progressPercent = Number.isFinite(progress) ? Math.round(progress * 1000) / 10 : null;
    const safeProgress = progressPercent === null ? 0 : progressPercent;
    try {
      const bookmarks = await EpubStorage.updateBookmarks(bookId, (current) => {
        if (bookId !== this.bookId) return false;
        const existing = this._findBookmarkIndex(current, cfi, chapterName, progressPercent);
        if (existing >= 0) {
          current.splice(existing, 1);
        } else {
          current.push({
            cfi,
            chapter: chapterName,
            progress: safeProgress,
            timestamp: Date.now()
          });
          current.sort((a, b) => a.progress - b.progress);
        }
        return current;
      });
      if (bookId !== this.bookId) return;
      if (Array.isArray(bookmarks)) {
        this._cachedBookId = bookId;
        this._cachedBookmarks = bookmarks.slice();
        this.renderList(bookmarks);
      }
    } catch (err) {
      console.warn('[Bookmarks] toggle bookmark failed:', err);
    }
  },

  async isBookmarked(cfi, chapterName, progress) {
    const bookId = this.bookId;
    const progressPercent = Number.isFinite(progress) ? Math.round(progress * 1000) / 10 : null;
    try {
      if (this._cachedBookmarks !== null && this._cachedBookId === bookId) {
        return this._findBookmarkIndex(this._cachedBookmarks, cfi, chapterName, progressPercent) >= 0;
      }
      const bookmarks = await EpubStorage.getBookmarks(bookId);
      if (bookId !== this.bookId || !Array.isArray(bookmarks)) return false;
      this._cachedBookId = bookId;
      this._cachedBookmarks = bookmarks.slice();
      return this._findBookmarkIndex(bookmarks, cfi, chapterName, progressPercent) >= 0;
    } catch (err) {
      console.warn('[Bookmarks] isBookmarked error:', bookId, cfi, err);
      return false;
    }
  },

  async loadBookmarks() {
    const bookId = this.bookId;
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
    this.listEl.innerHTML = '';
    const list = Array.isArray(bookmarks) ? bookmarks : [];

    if (list.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'bookmarks-empty';
      emptyEl.innerHTML = '暂无书签<br><span>按 B 键或点击书签按钮添加</span>';
      this.listEl.appendChild(emptyEl);
      return;
    }

    const fragment = typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null;

    list.forEach((bm) => {
      const item = document.createElement('div');
      item.className = 'bookmark-item';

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

      info.addEventListener('click', () => {
        if (this.rendition) {
          this._navigateTo(bm.cfi);
          this.closePanel();
        }
      });

      removeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const bookId = this.bookId;
          const bms = await EpubStorage.updateBookmarks(
            bookId,
            (current) => bookId === this.bookId
              ? current.filter(b => b.cfi !== bm.cfi)
              : false
          );
          if (bookId !== this.bookId) return;
          if (Array.isArray(bms)) {
            this._cachedBookId = bookId;
            this._cachedBookmarks = bms.slice();
            this.renderList(bms);
          }
          if (this.rendition && typeof this.rendition.currentLocation === 'function') {
            const loc = this.rendition.currentLocation();
            if (loc && loc.start && bm.cfi === loc.start.cfi) {
              if (this.panelController && typeof this.panelController.updateBookmarkButtonState === 'function') {
                this.panelController.updateBookmarkButtonState(false);
              }
            }
          }
        } catch (err) {
          console.warn('[Bookmarks] remove bookmark failed:', err);
        }
      });

      (fragment || this.listEl).appendChild(item);
    });

    if (fragment) {
      this.listEl.appendChild(fragment);
    }
  },

  togglePanel() {
    if (this.panel?.classList.contains('open')) {
      this.closePanel();
    } else {
      if (this.panelController) {
        this.panelController.openExclusivePanel(this.panel);
      } else {
        this.panel?.classList.add('open');
      }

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
    return ReaderState.safeNavigate(this.navigate, this.rendition, target, 'Bookmarks');
  },

  reset() {
    this.closePanel();
    this._loadSeq++;
    this._cachedBookId = '';
    this._cachedBookmarks = null;
    this.bookId = '';
    this.rendition = null;
    this.navigate = null;
    if (this.listEl) this.listEl.innerHTML = '';
  }
  };

  window.Bookmarks = Bookmarks;
})();
