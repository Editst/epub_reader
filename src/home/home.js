/**
 * src/home/home.js
 * 主书架与全局标注管理页
 */
const _initialCachedHomeTheme = Utils.applyCachedUiTheme();

document.addEventListener('DOMContentLoaded', async () => {
  const ANNOTATIONS_PAGE_SIZE = 50;
  const ICON_TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2M10 11v6M14 11v6"/></svg>';

  function mkEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  const tabs           = document.querySelectorAll('.nav-btn');
  const panes          = document.querySelectorAll('.tab-pane');
  const btnTheme       = document.getElementById('btn-theme');
  const btnView        = document.getElementById('btn-view');
  const btnUpload      = document.getElementById('btn-upload');
  const fileInput      = document.getElementById('file-input');
  const btnClearAll     = document.getElementById('btn-clear-all');
  const btnExportBackup = document.getElementById('btn-export-backup');
  const btnImportBackup = document.getElementById('btn-import-backup');
  const backupFileInput = document.getElementById('backup-file-input');

  const booksContainer       = document.getElementById('books-container');
  const shelfEmpty           = document.getElementById('shelf-empty');
  const bookCount            = document.getElementById('book-count');
  const annotationsContainer = document.getElementById('annotations-container');
  const annotationsEmpty     = document.getElementById('annotations-empty');
  const dragOverlay          = document.getElementById('drag-overlay');
  const filterBtns           = document.querySelectorAll('.filter-btn');
  const btnSortTime          = document.getElementById('btn-sort-time');

  let currentPrefs = {};
  let currentTheme = _initialCachedHomeTheme || 'light';
  let currentView  = 'grid';
  let _userChangedTheme = false;
  let _userChangedView = false;
  let bookshelfRenderSeq = 0;
  let annotationsRenderSeq = 0;
  let currentSort = 'desc';
  let _cachedRawHighlights = null;
  let _cachedShelfBooks = null;
  let _annotationsLoaded = false;
  let _flatAnnotations = [];
  let _renderedAnnotationCount = 0;
  let _coverObserver = null;
  let _isImporting = false;

  setTheme(currentTheme);
  setView(currentView);
  const evictedNoticeTitle = (typeof window !== 'undefined' && window.location && typeof URLSearchParams === 'function')
    ? new URLSearchParams(window.location.search || '').get('evictedBook')
    : '';
  if (evictedNoticeTitle) {
    Utils.showToast(`《${evictedNoticeTitle}》本地缓存已自动清理，请点击“导入书籍”或拖拽原 EPUB 重新导入即可恢复进度与笔记。`, 'info', 6000);
  }

  function setTheme(theme, { persistCache = false } = {}) {
    Utils.syncUiThemeCache(theme, { apply: true, persist: persistCache });
    btnTheme?.setAttribute?.('aria-pressed', String(theme === 'dark'));
  }

  function setView(view) {
    const isList = view === 'list';
    booksContainer.classList.toggle('list-view', isList);
    btnView?.setAttribute?.('aria-pressed', String(isList));
  }

  function applySyncedPrefs(prefs) {
    if (!prefs || typeof prefs !== 'object') return;
    const nextTheme = Utils.resolveHomeTheme(prefs);
    if (nextTheme !== currentTheme) {
      currentTheme = nextTheme;
      setTheme(currentTheme, { persistCache: true });
    } else {
      Utils.syncUiThemeCache(nextTheme, { apply: false, persist: true });
    }
    const nextView = prefs.homeView === 'list' ? 'list' : 'grid';
    if (nextView !== currentView) {
      currentView = nextView;
      setView(currentView);
    }
  }

  function savePreferencesSafely(prefs) {
    EpubStorage.savePreferences(prefs).catch((err) => {
      console.warn('[Home] save preferences failed:', err);
    });
  }

  function clearRenderedBookCards() {
    if (_coverObserver) {
      _coverObserver.disconnect();
      _coverObserver = null;
    }
    booksContainer.querySelectorAll('[data-cover-url]').forEach((card) => {
      Utils.releaseElementCoverUrl(card);
    });
    booksContainer.innerHTML = '';
  }
  window.addEventListener('pagehide', clearRenderedBookCards);

  const showToast = (message, type = 'info') => Utils.showToast(message, type);
  const getActiveFilter = () => document.querySelector('.filter-btn.active')?.dataset?.filter || 'all';

  // ── Filter & Sort & Tabs ─────────────────────────────────────────────────

  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      filterBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      loadAnnotationsSafely(btn.dataset.filter);
    });
  });

  if (btnSortTime) {
    btnSortTime.addEventListener('click', () => {
      const nextAsc = currentSort === 'desc';
      currentSort = nextAsc ? 'asc' : 'desc';
      btnSortTime.textContent = nextAsc ? '⬆️ 最早时间' : '⬇️ 最新时间';
      btnSortTime.title = nextAsc ? '切换时间排序: 升序' : '切换时间排序: 降序';
      loadAnnotationsSafely(getActiveFilter());
    });
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => t.classList.remove('active'));
      panes.forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById('pane-' + tab.dataset.tab)?.classList.add('active');
      if (tab.dataset.tab === 'annotations' && !_annotationsLoaded) {
        loadAnnotationsSafely(getActiveFilter());
      }
    });
  });

  btnTheme.addEventListener('click', () => {
    _userChangedTheme = true;
    currentTheme = currentTheme === 'light' ? 'dark' : 'light';
    setTheme(currentTheme, { persistCache: true });
    savePreferencesSafely({ homeTheme: currentTheme });
  });

  btnView.addEventListener('click', () => {
    _userChangedView = true;
    currentView = currentView === 'grid' ? 'list' : 'grid';
    setView(currentView);
    savePreferencesSafely({ homeView: currentView });
  });

  // ── Shelf Event Delegation ───────────────────────────────────────────────

  const _removingBookIds = new Set();
  const _removingAnnotationKeys = new Set();
  let _isClearingShelf = false;

  function openShelfCard(card) {
    if (!card?.dataset?.bookId) return;
    if (card.dataset.evicted === 'true') {
      const bookLabel = card.dataset.bookLabel || '该书籍';
      showToast(`《${bookLabel}》文件缓存已清理，请选择原 EPUB 重新导入以恢复阅读进度与笔记`, 'warn');
      fileInput?.click();
      return;
    }
    window.location.href = chrome.runtime.getURL('reader/reader.html') + '?bookId=' + encodeURIComponent(card.dataset.bookId);
  }

  Utils.delegate(booksContainer, 'click', '.book-delete', async (e, deleteBtn) => {
    e.stopPropagation();
    const card = deleteBtn.closest('.book-card');
    const bookId = card?.dataset?.bookId;
    const bookLabel = card?.dataset?.bookLabel || '该书籍';
    if (!bookId || _removingBookIds.has(bookId)) return;
    if (typeof confirm === 'function' && !confirm(Utils.formatRemoveBookConfirm(bookLabel))) {
      return;
    }
    _removingBookIds.add(bookId);
    deleteBtn.disabled = true;
    let removedOk = false;
    try {
      await EpubStorage.removeBook(bookId);
      removedOk = true;
    } catch (err) {
      console.warn('[Home] remove book failed:', err);
      showToast('删除失败，请重试', 'error');
    } finally {
      _removingBookIds.delete(bookId);
      deleteBtn.disabled = false;
    }
    if (removedOk) {
      Utils.releaseElementCoverUrl(card);
      card.remove();
      _syncShelfEmptyAndCountState();
      await _syncAfterBookRemoved(bookId);
    }
  });
  Utils.delegateActivate(booksContainer, '.book-card', (_e, card) => openShelfCard(card), {
    ignoreSelector: '.book-delete'
  });

  // ── Annotations Event Delegation ─────────────────────────────────────────

  function openAnnotationBook(item) {
    const bookId = item?.dataset?.bookId;
    const target = item?.dataset?.hlId || '';
    if (item?.dataset?.evicted === 'true') {
      showToast('文件缓存已清理，请先在书架重新导入原 EPUB 再定位标注');
      return;
    }
    if (bookId) {
      window.location.href = chrome.runtime.getURL('reader/reader.html') +
        '?bookId=' + encodeURIComponent(bookId) +
        '&target=' + encodeURIComponent(target);
    }
  }

  Utils.delegate(annotationsContainer, 'click', '#btn-load-more-annotations', () => renderNextAnnotationsPage());
  Utils.delegate(annotationsContainer, 'click', '.annotation-delete-btn', async (e, deleteBtn) => {
    e.stopPropagation();
    const item = deleteBtn.closest('.annotation-item');
    const bookId = item?.dataset?.bookId;
    const hlKey = item?.dataset?.hlId;
    const lockKey = `${bookId}\0${hlKey}`;
    if (!bookId || !hlKey || _removingAnnotationKeys.has(lockKey)) return;
    if (typeof confirm === 'function' && !confirm('确定要删除这条标注吗？')) return;
    _removingAnnotationKeys.add(lockKey);
    deleteBtn.disabled = true;
    try {
      await EpubStorage.deleteHighlight(bookId, hlKey);
      if (_cachedRawHighlights && Array.isArray(_cachedRawHighlights[bookId])) {
        _cachedRawHighlights[bookId] = _cachedRawHighlights[bookId].filter((h) => h.id !== hlKey);
        if (_cachedRawHighlights[bookId].length === 0) {
          delete _cachedRawHighlights[bookId];
        }
      }
      const flatIdx = _flatAnnotations.findIndex((h) => h._bookId === bookId && h.id === hlKey);
      if (flatIdx !== -1) _flatAnnotations.splice(flatIdx, 1);
      item.remove();
      _renderedAnnotationCount = Math.max(0, _renderedAnnotationCount - 1);
      _syncAnnotationsPaginationAndEmpty();
    } catch (err) {
      console.warn('[Home] remove annotation failed:', err);
      showToast('删除标注失败，请重试', 'error');
    } finally {
      _removingAnnotationKeys.delete(lockKey);
      deleteBtn.disabled = false;
    }
  });
  Utils.delegateActivate(annotationsContainer, '.annotation-book', (_e, bookLink) => {
    openAnnotationBook(bookLink.closest('.annotation-item'));
  });

  // ── Import & Drag-Drop ───────────────────────────────────────────────────

  btnUpload.addEventListener('click', () => fileInput.click());

  async function importEpubFiles(rawFiles, sourceLabel) {
    if (_isImporting) {
      showToast('正在导入书籍，请稍候');
      return;
    }
    const files = Array.from(rawFiles || []);
    const epubFiles = files.filter((f) => f && f.name && f.name.toLowerCase().endsWith('.epub'));
    const skippedCount = files.length - epubFiles.length;
    if (files.length > 0 && epubFiles.length === 0) {
      showToast('所选文件非 .epub 格式，请选择有效的 EPUB 电子书。', 'warn');
      return;
    }
    if (epubFiles.length === 0) return;

    _isImporting = true;
    const originalBtnText = btnUpload.innerHTML;
    btnUpload.disabled = true;
    btnUpload.setAttribute('aria-busy', 'true');
    btnUpload.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> 导入中...';
    btnUpload.classList.add('is-importing');

    const isQuotaError = Utils.isQuotaError;
    try {
      const { imported, failed } = await EpubStorage.importEpubFiles(epubFiles);
      const successCount = imported.length;
      const failCount = failed.length;
      const hasQuotaFailure = failed.some((f) => isQuotaError(f?.error));
      const skippedHint = skippedCount > 0 ? `（已跳过 ${skippedCount} 个非 EPUB 文件）` : '';
      if (successCount > 0) {
        _cachedShelfBooks = null;
        _cachedRawHighlights = null;
        if (!document.getElementById('pane-annotations')?.classList.contains('active')) {
          _annotationsLoaded = false;
        }
        const lastBookLabel = (imported[imported.length - 1].filename || '').replace(/\.epub$/i, '');
        await loadBookshelfSafely();
        if (failCount > 0) {
          const quotaHint = hasQuotaFailure ? '（存储空间不足）' : '';
          showToast(`成功导入 ${successCount} 本，${failCount} 本失败${quotaHint}${skippedHint}`);
        } else {
          const restoredSingle = successCount === 1 && Boolean(imported[0]?.restoredEvicted);
          showToast((restoredSingle ? `已恢复《${lastBookLabel}》本地缓存，进度与笔记已同步恢复` : (successCount === 1 ? `已成功导入《${lastBookLabel}》` : `已成功导入 ${successCount} 本书籍`)) + skippedHint, 'success');
        }
      } else if (hasQuotaFailure) {
        showToast('浏览器存储空间不足，请清理部分书籍缓存或释放磁盘空间后重试。', 'error');
      } else {
        showToast('无法导入所选文件，请检查文件是否损坏或符合 EPUB 规范。', 'error');
      }
    } catch (err) {
      console.error(`[Home] Failed to import files from ${sourceLabel}:`, err);
      if (isQuotaError(err)) {
        showToast('浏览器存储空间不足，请清理部分书籍缓存或释放磁盘空间后重试。', 'error');
      } else {
        showToast('无法导入文件: ' + (err.message || '未知错误'), 'error');
      }
    } finally {
      _isImporting = false;
      btnUpload.disabled = false;
      btnUpload.removeAttribute('aria-busy');
      btnUpload.innerHTML = originalBtnText;
      btnUpload.classList.remove('is-importing');
    }
  }

  fileInput.addEventListener('change', async (e) => {
    const rawFiles = Array.from(e.target.files || []);
    e.target.value = '';
    await importEpubFiles(rawFiles, 'file input');
  });

  Utils.bindFileDropOverlay(dragOverlay, (files) => importEpubFiles(files, 'drag and drop'), { target: document });

  // ── Bookshelf (1 IDB Read Tx + Visible Covers) ───────────────────────────

  async function loadBookshelfSafely() {
    try {
      await loadBookshelf();
    } catch (err) {
      console.warn('[Home] load bookshelf failed:', err);
      showToast('书架加载失败，请刷新重试');
    }
  }

  async function loadCardCoverInto(card, bookId, renderSeq) {
    if (!card || card.dataset.coverLoaded === '1') return;
    card.dataset.coverLoaded = '1';
    let coverObjectUrl = null;
    try {
      const coverBlob = await EpubStorage.getCover(bookId);
      if (renderSeq !== bookshelfRenderSeq || !coverBlob) return;
      const coverEl = card.querySelector('.book-cover');
      if (!coverEl) return;
      const coverImg = Utils.createCoverImg(card, coverBlob);
      coverObjectUrl = card.dataset.coverUrl || '';
      coverEl.querySelectorAll('.placeholder, .cover-img').forEach((node) => node.remove());
      coverEl.prepend(coverImg);
    } catch (err) {
      if (coverObjectUrl) Utils.releaseElementCoverUrl(card);
      console.warn('[Home] get cover failed:', bookId, err);
    }
  }

  function createBookCard(book, renderSeq) {
    const card = mkEl('div', 'book-card');
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'button');

    const coverEl = mkEl('div', 'book-cover');
    coverEl.appendChild(mkEl('div', 'placeholder', '📖'));

    const infoEl = mkEl('div', 'book-info');
    const metaEl = mkEl('div', 'book-meta');

    const timeEl = mkEl('div', 'book-time');
    timeEl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>';
    timeEl.appendChild(mkEl('span', 'book-time-value'));

    const speedEl = mkEl('div', 'book-speed');
    speedEl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19h16"/><path d="M6 16l4-5 3 3 5-7"/></svg>';
    speedEl.appendChild(mkEl('span', 'book-speed-value'));

    metaEl.append(timeEl, speedEl, mkEl('div', 'book-date'));

    const progWrap = mkEl('div', 'progress-bar-container');
    const progHeader = mkEl('div', 'progress-header');
    progHeader.append(mkEl('span', '', '阅读进度'), mkEl('span', 'progress-value'));

    const progBar = mkEl('div', 'progress-bar');
    progBar.appendChild(mkEl('div', 'progress-fill'));
    progWrap.append(progHeader, progBar);

    infoEl.append(mkEl('div', 'book-title'), mkEl('div', 'book-author'), metaEl, progWrap);

    const delBtn = mkEl('button', 'book-delete');
    delBtn.title = '删除书籍及记录';
    delBtn.innerHTML = ICON_TRASH;

    card.append(coverEl, infoEl, delBtn);
    card.dataset.bookId = book.id;
    card.dataset.renderSeq = String(renderSeq);
    _updateBookCardInPlace(card, book);
    return card;
  }

  function _findCardByBookId(bookId) {
    if (!bookId || !booksContainer?.children) return null;
    for (const child of Array.from(booksContainer.children)) {
      if (child?.dataset?.bookId === bookId) return child;
    }
    return null;
  }

  function _updateBookCardInPlace(card, book) {
    if (!card || !book) return;
    const isFileCached = book.hasFile !== undefined ? Boolean(book.hasFile) : true;
    const bookLabel = book.title || book.filename || '未知书名';
    const bookAuthor = book.author || '未知作者';
    const percent = Utils.normalizePercent(book.pos ? book.pos.percentage : 0);
    const percentText = percent.toFixed(1);
    const timeText = Utils.formatDuration(book.time || 0);
    const speedEstimate = Utils.estimateReadingSpeed(book.speed || null);
    const speedText = speedEstimate.unitsPerMinute !== null
      ? `${speedEstimate.unitsPerMinute} 字/分`
      : (speedEstimate.isEstimating ? '速度估算中' : '-- 字/分');

    card.classList.toggle('is-evicted', !isFileCached);
    if (!isFileCached) card.dataset.evicted = 'true';
    else delete card.dataset.evicted;
    card.dataset.bookLabel = bookLabel;
    card.dataset.lastOpened = String(Number(book.lastOpened) || 0);

    const coverEl = card.querySelector('.book-cover');
    const existingBadge = coverEl?.querySelector('.evicted-badge');
    if (!isFileCached && coverEl && !existingBadge) {
      coverEl.appendChild(mkEl('div', 'book-badge evicted-badge', '需重新导入'));
    } else if (isFileCached && existingBadge) {
      existingBadge.remove();
    }

    const titleEl = card.querySelector('.book-title');
    if (titleEl) { titleEl.textContent = bookLabel; titleEl.title = bookLabel; }
    const authorEl = card.querySelector('.book-author');
    if (authorEl) authorEl.textContent = bookAuthor;
    const timeValEl = card.querySelector('.book-time-value');
    if (timeValEl) timeValEl.textContent = timeText;
    const speedValEl = card.querySelector('.book-speed-value');
    if (speedValEl) speedValEl.textContent = speedText;
    const dateEl = card.querySelector('.book-date');
    if (dateEl) dateEl.textContent = Utils.formatDate(book.lastOpened);
    const progVal = card.querySelector('.progress-value') || card.querySelector('.progress-header')?.lastElementChild;
    if (progVal) progVal.textContent = `${percentText}%`;
    const progFill = card.querySelector('.progress-fill');
    if (progFill) progFill.style.setProperty('--progress-width', `${percent}%`);
    const delBtn = card.querySelector('.book-delete');
    if (delBtn) delBtn.setAttribute('aria-label', `删除 ${bookLabel}`);
  }

  function _placeCardSortedByLastOpened(card, lastOpened) {
    if (!booksContainer || !card) return;
    const children = Array.from(booksContainer.children || []).filter((c) => c !== card);
    const targetBefore = children.find((c) => (Number(c?.dataset?.lastOpened) || 0) < (Number(lastOpened) || 0)) || null;
    if (targetBefore) {
      if (card.nextElementSibling !== targetBefore) {
        booksContainer.insertBefore(card, targetBefore);
      }
    } else if (booksContainer.lastElementChild !== card) {
      booksContainer.appendChild(card);
    }
  }

  function _syncShelfEmptyAndCountState() {
    const count = booksContainer?.children?.length || 0;
    bookCount.textContent = `(${count})`;
    shelfEmpty.classList.toggle('show', count === 0);
    btnClearAll.classList.toggle('is-hidden', count === 0);
  }

  async function refreshSingleBookCard(bookId) {
    if (!bookId) return;
    const seq = bookshelfRenderSeq;
    const meta = await EpubStorage.getBookMeta(bookId).catch(() => undefined);
    if (seq !== bookshelfRenderSeq) return;
    if (meta === undefined) {
      await loadBookshelfSafely();
      return;
    }
    const existingCard = _findCardByBookId(bookId);
    if (!meta) {
      if (existingCard) {
        Utils.releaseElementCoverUrl(existingCard);
        existingCard.remove();
        _syncShelfEmptyAndCountState();
      }
      if (Array.isArray(_cachedShelfBooks)) {
        _cachedShelfBooks = _cachedShelfBooks.filter((b) => b.id !== bookId);
      }
      if (_cachedRawHighlights && Object.prototype.hasOwnProperty.call(_cachedRawHighlights, bookId)) {
        delete _cachedRawHighlights[bookId];
      }
      return;
    }
    if (existingCard) {
      _updateBookCardInPlace(existingCard, meta);
      _placeCardSortedByLastOpened(existingCard, meta.lastOpened);
    } else {
      shelfEmpty.classList.remove('show');
      btnClearAll.classList.remove('is-hidden');
      const card = createBookCard(meta, seq);
      _placeCardSortedByLastOpened(card, meta.lastOpened);
      if (_coverObserver) _coverObserver.observe(card);
      else loadCardCoverInto(card, bookId, seq);
      _syncShelfEmptyAndCountState();
    }
  }

  async function loadBookshelf() {
    const renderSeq = ++bookshelfRenderSeq;
    const books = await EpubStorage.getShelfSnapshot();
    if (renderSeq !== bookshelfRenderSeq) return;

    bookCount.textContent = `(${books.length})`;
    if (books.length === 0) {
      clearRenderedBookCards();
      shelfEmpty.classList.add('show');
      btnClearAll.classList.add('is-hidden');
      return;
    }

    shelfEmpty.classList.remove('show');
    btnClearAll.classList.remove('is-hidden');
    clearRenderedBookCards();

    _coverObserver = Utils.createLazyCoverObserver((card) => {
      loadCardCoverInto(card, card.dataset.bookId, Number(card.dataset.renderSeq));
    }, { rootMargin: '200px' });

    Utils.renderList(booksContainer, books, (book) => {
      try {
        const card = createBookCard(book, renderSeq);
        if (_coverObserver) _coverObserver.observe(card);
        else loadCardCoverInto(card, book.id, renderSeq);
        return card;
      } catch (err) {
        console.warn('[Home] render book card failed:', book?.id, err);
        return null;
      }
    });
  }

  btnClearAll.addEventListener('click', async () => {
    if (_isClearingShelf) return;
    const clearMsg = '确定要清空书架吗？所有书籍的阅读进度、时长、笔记标注、书签、封面与本地文件缓存将被永久删除（不可恢复，建议先导出笔记）。';
    if (typeof confirm === 'function' && !confirm(clearMsg)) {
      return;
    }
    _isClearingShelf = true;
    btnClearAll.disabled = true;
    try {
      await EpubStorage.removeAllBooks();
    } catch (err) {
      console.warn('[Home] clear bookshelf failed:', err);
      showToast('部分书籍删除失败，请重试');
    } finally {
      _isClearingShelf = false;
      btnClearAll.disabled = false;
      await invalidateAndRefresh({ shelf: true, annotations: true });
    }
  });

  // ── Annotations Management (Lazy + Paginated) ───────────────────────────

  async function loadAnnotationsSafely(filterType = 'all', forceReload = false, minRenderCount = 0) {
    try {
      await loadAnnotations(filterType, forceReload, minRenderCount);
    } catch (err) {
      console.warn('[Home] load annotations failed:', err);
    }
  }

  function _resolveAnnotationBadgeClass(color, isNoteOnly) {
    if (isNoteOnly) return 'badge-note';
    const c = Utils.normalizeHighlightColor(color);
    if (c === '#a5d6a7') return 'badge-green';
    if (c === '#90caf9') return 'badge-blue';
    if (c === '#ef9a9a') return 'badge-red';
    return 'badge-yellow';
  }

  function buildAnnotationItemNode(hl) {
    const isNoteOnly = hl.color === 'transparent';
    const annotationColor = isNoteOnly ? '#64748b' : Utils.normalizeHighlightColor(hl.color);
    const badgeClass = _resolveAnnotationBadgeClass(annotationColor, isNoteOnly);
    const isEvictedBook = hl._bookContext?.hasFile === false;
    const item = mkEl('div', 'annotation-item');
    item.dataset.bookId = hl._bookId || '';
    item.dataset.hlId = hl.id || '';
    item.dataset.timestamp = String(hl.timestamp || '');
    if (isEvictedBook) item.dataset.evicted = 'true';

    const content = mkEl('div', 'annotation-content');
    const header = mkEl('div', 'annotation-header');

    const bookEl = mkEl('div', 'annotation-book');
    bookEl.setAttribute('tabindex', '0');
    bookEl.setAttribute('role', 'button');
    bookEl.title = '在阅读器中定位';
    bookEl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
    bookEl.appendChild(document.createTextNode(` ${hl._bookContext.title || hl._bookContext.filename || '未知书籍'}`));
    if (isEvictedBook) bookEl.appendChild(mkEl('span', 'annotation-evicted-badge', '需重导'));

    header.append(bookEl, mkEl('div', `annotation-type-badge ${badgeClass}`, isNoteOnly ? '📝 笔记' : '🖍 标注'));

    const quoteEl = mkEl('div', 'annotation-quote', hl.text || '');
    quoteEl.style.borderLeftColor = isNoteOnly ? '#94a3b8' : annotationColor;
    content.append(header, quoteEl);

    if (hl.note) content.appendChild(mkEl('div', 'annotation-note', hl.note));

    const footer = mkEl('div', 'annotation-footer');
    const deleteBtn = mkEl('button', 'annotation-delete-btn');
    deleteBtn.title = '删除标注';
    deleteBtn.setAttribute('aria-label', '删除标注');
    deleteBtn.innerHTML = ICON_TRASH;
    footer.append(mkEl('span', 'annotation-meta', `创建于 ${Utils.formatDate(hl.timestamp)}`), deleteBtn);

    content.appendChild(footer);
    item.appendChild(content);
    return item;
  }

  function _createLoadMoreButton(remaining) {
    const moreBtn = mkEl('button', 'text-btn', `加载更多 (${remaining} 条)`);
    moreBtn.id = 'btn-load-more-annotations';
    return moreBtn;
  }

  function _syncAnnotationsPaginationAndEmpty() {
    if (_renderedAnnotationCount === 0 && _flatAnnotations.length > 0) {
      renderNextAnnotationsPage();
      annotationsEmpty.classList.remove('show');
      return;
    }
    const remaining = Math.max(0, _flatAnnotations.length - _renderedAnnotationCount);
    const existingBtn = annotationsContainer.querySelector('#btn-load-more-annotations');
    if (remaining > 0) {
      if (existingBtn) existingBtn.textContent = `加载更多 (${remaining} 条)`;
      else annotationsContainer.appendChild(_createLoadMoreButton(remaining));
    } else if (existingBtn) {
      existingBtn.remove();
    }
    annotationsEmpty.classList.toggle('show', _flatAnnotations.length === 0);
  }

  async function _syncAfterBookRemoved(bookId) {
    if (Array.isArray(_cachedShelfBooks)) {
      _cachedShelfBooks = _cachedShelfBooks.filter((b) => b.id !== bookId);
    }
    if (_cachedRawHighlights && Object.prototype.hasOwnProperty.call(_cachedRawHighlights, bookId)) {
      delete _cachedRawHighlights[bookId];
    }
    const isAnnotationsActive = Boolean(document.getElementById('pane-annotations')?.classList.contains('active'));
    if (!isAnnotationsActive) {
      _annotationsLoaded = false;
      return;
    }
    if (!_annotationsLoaded) {
      await loadAnnotationsSafely(getActiveFilter(), true);
      return;
    }
    _flatAnnotations = _flatAnnotations.filter((hl) => hl._bookId !== bookId);
    let removedRendered = 0;
    annotationsContainer.querySelectorAll('.annotation-item').forEach((node) => {
      if (node.dataset?.bookId === bookId) {
        node.remove();
        removedRendered++;
      }
    });
    _renderedAnnotationCount = Math.max(0, _renderedAnnotationCount - removedRendered);
    _syncAnnotationsPaginationAndEmpty();
  }

  function renderNextAnnotationsPage(minRenderCount = 0) {
    annotationsContainer.querySelector('#btn-load-more-annotations')?.remove();
    const targetEnd = Math.max(_renderedAnnotationCount + ANNOTATIONS_PAGE_SIZE, minRenderCount);
    const end = Math.min(_flatAnnotations.length, targetEnd);
    const frag = typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null;

    for (let i = _renderedAnnotationCount; i < end; i++) {
      (frag || annotationsContainer).appendChild(buildAnnotationItemNode(_flatAnnotations[i]));
    }
    _renderedAnnotationCount = end;

    if (end < _flatAnnotations.length) {
      (frag || annotationsContainer).appendChild(_createLoadMoreButton(_flatAnnotations.length - end));
    }
    if (frag) annotationsContainer.appendChild(frag);
  }

  async function loadAnnotations(filterType = 'all', forceReload = false, minRenderCount = 0) {
    const renderSeq = ++annotationsRenderSeq;
    _annotationsLoaded = true;
    if (forceReload || !_cachedRawHighlights || !_cachedShelfBooks) {
      const [allHighlights, shelfBooks] = await Promise.all([
        EpubStorage.getAllHighlights() || {},
        EpubStorage.getShelfSnapshot()
      ]);
      if (renderSeq !== annotationsRenderSeq) return;
      _cachedRawHighlights = allHighlights;
      _cachedShelfBooks = shelfBooks;
    }

    const allHighlights = _cachedRawHighlights || {};
    const bookKeys = Object.keys(allHighlights);
    const bookMetaMap = {};
    for (const b of (_cachedShelfBooks || [])) bookMetaMap[b.id] = b;

    const flatAnnotations = [];
    for (const bookId of bookKeys) {
      const highlights = allHighlights[bookId] || [];
      const bookContext = bookMetaMap[bookId] || { title: '未知书籍' };
      for (const hl of highlights) {
        const isNoteOnly = hl.color === 'transparent';
        const hasNote = isNoteOnly || Boolean(hl.note && String(hl.note).trim());
        if (filterType === 'highlight' && isNoteOnly) continue;
        if (filterType === 'note' && !hasNote) continue;
        flatAnnotations.push({ ...hl, _bookId: bookId, _bookContext: bookContext });
      }
    }

    flatAnnotations.sort((a, b) =>
      currentSort === 'desc' ? (b.timestamp || 0) - (a.timestamp || 0) : (a.timestamp || 0) - (b.timestamp || 0)
    );

    _flatAnnotations = flatAnnotations;
    _renderedAnnotationCount = 0;
    annotationsContainer.innerHTML = '';
    annotationsEmpty.classList.toggle('show', flatAnnotations.length === 0);
    if (flatAnnotations.length > 0) renderNextAnnotationsPage(minRenderCount);
  }

  // ── Export Annotations & Backup JSON ─────────────────────────────────────

  function _formatLocalDateYmd() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function _triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    try {
      document.body.appendChild(a);
      a.click();
    } finally {
      a.remove();
      const safeSetTimeout = typeof window !== 'undefined' && typeof window.setTimeout === 'function'
        ? window.setTimeout
        : (typeof setTimeout === 'function' ? setTimeout : (fn) => fn());
      safeSetTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  const btnExportAll = document.getElementById('btn-export-all');
  if (btnExportAll) {
    btnExportAll.addEventListener('click', async () => {
      try {
        const allHighlights = await EpubStorage.getAllHighlights() || {};
        const shelfBooks = await EpubStorage.getShelfSnapshot();
        const bookMetaMap = {};
        for (const b of shelfBooks) bookMetaMap[b.id] = b;

        const orderedEntries = Object.entries(allHighlights)
          .filter(([, hls]) => Array.isArray(hls) && hls.length > 0)
          .sort(([idA], [idB]) => (Number(bookMetaMap[idB]?.lastOpened) || 0) - (Number(bookMetaMap[idA]?.lastOpened) || 0));

        let md = '# 📖 阅读笔记与标注\n\n导出时间：' + new Date().toLocaleString() + '\n\n';
        let hasData = false;

        for (const [bookId, hls] of orderedEntries) {
          hasData = true;
          const bookContext = bookMetaMap[bookId] || { title: '未知书籍', author: '未知' };
            const safeTitle = String(bookContext.title || bookContext.filename || '未知书籍').replace(/[\r\n]+/g, ' ').trim();
            const safeAuthor = String(bookContext.author || '未知').replace(/[\r\n]+/g, ' ').trim();
            md += `## 《${safeTitle || '未知书籍'}》\n\n`;
            md += `*作者：${safeAuthor || '未知'}*\n\n`;
            hls.slice().sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0)).forEach((hl) => {
              const quote = String(hl.text || '').trim().replace(/\r\n?/g, '\n').replace(/\n/g, '\n> ');
              md += `> ${quote}\n\n`;
              const trimmedNote = hl.note ? String(hl.note).trim() : '';
              if (trimmedNote) md += `**✏️ 笔记**：${trimmedNote}\n\n`;
            md += '---\n\n';
          });
          md += '\n\n';
        }
        if (!hasData) { showToast('此时还没有可以导出的笔记！', 'info'); return; }
        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
        _triggerBlobDownload(blob, `epub_notes_${_formatLocalDateYmd()}.md`);
      } catch (err) {
        console.warn('[Home] export annotations failed:', err);
        showToast('导出笔记失败，请重试');
      }
    });
  }

  if (btnExportBackup) {
    btnExportBackup.addEventListener('click', async () => {
      try {
        const json = await EpubStorage.exportBackupJson();
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        _triggerBlobDownload(blob, `epub_reader_backup_${_formatLocalDateYmd()}.json`);
      } catch (err) {
        console.warn('[Home] export backup failed:', err);
        showToast('备份导出失败');
      }
    });
  }

  if (btnImportBackup && backupFileInput) {
    btnImportBackup.addEventListener('click', () => backupFileInput.click());
    backupFileInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const rawText = typeof file.text === 'function'
          ? await file.text()
          : new TextDecoder().decode(await file.arrayBuffer());
        const summary = await EpubStorage.importBackupJson(rawText);
        try {
          applySyncedPrefs(await EpubStorage.getPreferences());
        } catch (prefErr) {
          console.warn('[Home] reload prefs after backup restore failed:', prefErr);
        }
        await invalidateAndRefresh({ shelf: true, annotations: true });
        showToast(`备份恢复成功（${summary?.booksRestored ?? 0} 本书记录）`, 'success');
      } catch (err) {
        console.warn('[Home] import backup failed:', err);
        showToast('备份恢复失败：' + (err?.message || '文件格式无效'));
      }
    });
  }

  // ── Init & Cross-Tab Sync ────────────────────────────────────────────────

  // 交互监听已同步绑定；偏好异步载入仅影响初始主题/视图，不阻塞拖放与导入。
  try {
    currentPrefs = await EpubStorage.getPreferences() || {};
  } catch (err) {
    console.warn('[Home] get preferences failed:', err);
  }
  if (!_userChangedTheme) {
    currentTheme = Utils.resolveHomeTheme(currentPrefs);
    setTheme(currentTheme, { persistCache: true });
  }
  if (!_userChangedView) {
    currentView = currentPrefs.homeView === 'list' ? 'list' : 'grid';
    setView(currentView);
  }
  const releasePreload = () => document.documentElement?.classList?.remove('home-preload');
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(releasePreload);
  else releasePreload();

  let _needsFullShelf = false;
  const _pendingShelfCardIds = new Set();
  const _pendingCoverCardIds = new Set();
  let _needsRefreshAnnotations = false;
  let _syncRefreshTimer = null;
  let _unsubscribeSync = null;

  async function invalidateAndRefresh({ shelf = true, annotations = true } = {}) {
    if (annotations) _cachedRawHighlights = null;
    if (shelf) _cachedShelfBooks = null;
    if (shelf) await loadBookshelfSafely();
    if (annotations) {
      if (document.getElementById('pane-annotations')?.classList.contains('active')) {
        await loadAnnotationsSafely(getActiveFilter(), true);
      } else {
        _annotationsLoaded = false;
      }
    }
  }

  async function _flushScheduledSyncUpdates() {
    const doFullShelf = _needsFullShelf;
    const shelfCardIds = Array.from(_pendingShelfCardIds);
    const coverCardIds = Array.from(_pendingCoverCardIds);
    const doAnno = _needsRefreshAnnotations;
    _needsFullShelf = false;
    _pendingShelfCardIds.clear();
    _pendingCoverCardIds.clear();
    _needsRefreshAnnotations = false;

    if (doFullShelf) {
      _cachedShelfBooks = null;
      await loadBookshelfSafely();
    } else if (shelfCardIds.length > 0 || coverCardIds.length > 0) {
      _cachedShelfBooks = null;
      for (const bid of shelfCardIds) {
        await refreshSingleBookCard(bid);
      }
      for (const bid of coverCardIds) {
        const card = _findCardByBookId(bid);
        if (card) {
          delete card.dataset.coverLoaded;
          loadCardCoverInto(card, bid, bookshelfRenderSeq);
        }
      }
    }
    if (doAnno) {
      await invalidateAndRefresh({ shelf: false, annotations: true });
    }
  }

  await loadBookshelfSafely();
  if (document.getElementById('pane-annotations')?.classList.contains('active')) {
    await loadAnnotationsSafely('all');
  }

  function _scheduleSyncRefresh(opts = {}) {
    if (opts.fullShelf) _needsFullShelf = true;
    if (opts.shelfBookId) _pendingShelfCardIds.add(opts.shelfBookId);
    if (opts.coverBookId) _pendingCoverCardIds.add(opts.coverBookId);
    if (opts.annotations) _needsRefreshAnnotations = true;
    if (document.visibilityState !== 'visible') return;
    if (_syncRefreshTimer !== null) {
      clearTimeout(_syncRefreshTimer);
    }
    _syncRefreshTimer = setTimeout(() => {
      _syncRefreshTimer = null;
      _flushScheduledSyncUpdates();
    }, 100);
  }

  function _attachSyncSubscription() {
    if (_unsubscribeSync) return;
    _unsubscribeSync = EpubStorage.subscribeSync((msg) => {
      if (!msg) return;
      if ((msg.type === 'prefs' || msg.type === 'backup-restored') && msg.prefs) {
        applySyncedPrefs(msg.prefs);
      }
      if (msg.type === 'backup-restored') {
        _scheduleSyncRefresh({ fullShelf: true, annotations: true });
        return;
      }
      // 按广播消息精准单卡就地更新，后台 30s 刷盘不再销毁重绘书架 DOM 或清空标注缓存
      if (msg.type === 'highlights') {
        _scheduleSyncRefresh({ annotations: true });
      } else if (msg.type === 'cover' && msg.bookId) {
        _scheduleSyncRefresh({ coverBookId: msg.bookId });
      } else if (msg.type === 'book-deleted') {
        const isSingle = Boolean(msg.bookId && msg.bookId !== '*');
        _scheduleSyncRefresh(isSingle
          ? { shelfBookId: msg.bookId, annotations: true }
          : { fullShelf: true, annotations: true });
      } else if (msg.type === 'shelf') {
        const isSingle = Boolean(msg.bookId && !msg.cleared && (!Array.isArray(msg.evicted) || msg.evicted.length === 0));
        _scheduleSyncRefresh(isSingle
          ? { shelfBookId: msg.bookId }
          : { fullShelf: true, annotations: Boolean(msg.cleared) });
      }
    });
  }
  _attachSyncSubscription();

  window.addEventListener('pagehide', () => {
    if (_syncRefreshTimer !== null) {
      clearTimeout(_syncRefreshTimer);
      _syncRefreshTimer = null;
    }
    if (typeof _unsubscribeSync === 'function') {
      _unsubscribeSync();
      _unsubscribeSync = null;
    }
  });

  window.addEventListener('pageshow', (e) => {
    if (e?.persisted) {
      _attachSyncSubscription();
      invalidateAndRefresh({ shelf: true, annotations: true });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (EpubStorage.hasPendingFlushes()) _needsFullShelf = true;
    if (document.visibilityState === 'visible') {
      Promise.resolve(EpubStorage.getPreferences()).then(applySyncedPrefs).catch((err) => {
        console.warn('[Home] reconcile preferences on visible failed:', err);
      });
      if (_needsFullShelf || _pendingShelfCardIds.size > 0 || _pendingCoverCardIds.size > 0 || _needsRefreshAnnotations) {
        _flushScheduledSyncUpdates();
      }
    }
  });
});
