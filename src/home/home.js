/**
 * src/home/home.js
 * 主书架与全局标注管理页
 */
document.addEventListener('DOMContentLoaded', async () => {
  const ANNOTATIONS_PAGE_SIZE = 50;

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
  let currentTheme = 'light';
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

  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
  }

  function setView(view) {
    booksContainer.classList.toggle('list-view', view === 'list');
  }

  function savePreferencesSafely(prefs) {
    EpubStorage.savePreferences(prefs).catch((err) => {
      console.warn('[Home] save preferences failed:', err);
    });
  }

  function releaseCoverObjectUrl(card) {
    Utils.releaseElementCoverUrl(card);
  }

  function clearRenderedBookCards() {
    if (_coverObserver) {
      _coverObserver.disconnect();
      _coverObserver = null;
    }
    booksContainer.querySelectorAll('[data-cover-url]').forEach((card) => {
      releaseCoverObjectUrl(card);
    });
    booksContainer.innerHTML = '';
  }
  window.addEventListener('pagehide', clearRenderedBookCards);

  function showToast(message, type = 'info') {
    if (typeof Utils !== 'undefined' && typeof Utils.showToast === 'function') {
      return Utils.showToast(message, type);
    }
    return null;
  }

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
      if (currentSort === 'desc') {
        currentSort = 'asc';
        btnSortTime.textContent = '⬆️ 最早时间';
        btnSortTime.title = '切换时间排序: 升序';
      } else {
        currentSort = 'desc';
        btnSortTime.textContent = '⬇️ 最新时间';
        btnSortTime.title = '切换时间排序: 降序';
      }
      const activeFilter = document.querySelector('.filter-btn.active');
      loadAnnotationsSafely(activeFilter ? activeFilter.dataset.filter : 'all');
    });
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => t.classList.remove('active'));
      panes.forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      const targetPane = document.getElementById('pane-' + tab.dataset.tab);
      targetPane?.classList.add('active');
      if (tab.dataset.tab === 'annotations' && !_annotationsLoaded) {
        const activeFilter = document.querySelector('.filter-btn.active');
        loadAnnotationsSafely(activeFilter ? activeFilter.dataset.filter : 'all');
      }
    });
  });

  btnTheme.addEventListener('click', () => {
    _userChangedTheme = true;
    currentTheme = currentTheme === 'light' ? 'dark' : 'light';
    setTheme(currentTheme);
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

  async function onShelfClick(e) {
    const deleteBtn = e.target.closest('.book-delete');
    if (deleteBtn) {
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
      releaseCoverObjectUrl(card);
      try {
        await EpubStorage.removeBook(bookId);
      } catch (err) {
        console.warn('[Home] remove book failed:', err);
        showToast('删除失败，请重试', 'error');
      } finally {
        _removingBookIds.delete(bookId);
        deleteBtn.disabled = false;
        await invalidateAndRefresh();
      }
      return;
    }

    const card = e.target.closest('.book-card');
    if (card && card.dataset?.bookId) {
      openShelfCard(card);
    }
  }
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
  booksContainer?.addEventListener('click', onShelfClick);
  booksContainer?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest?.('.book-delete')) return;
    const card = e.target.closest?.('.book-card');
    if (card && card.dataset?.bookId) {
      e.preventDefault();
      openShelfCard(card);
    }
  });

  // ── Annotations Event Delegation ─────────────────────────────────────────

  async function onAnnotationsClick(e) {
    const loadMoreBtn = e.target.closest('#btn-load-more-annotations');
    if (loadMoreBtn) {
      renderNextAnnotationsPage();
      return;
    }

    const deleteBtn = e.target.closest('.annotation-delete-btn');
    if (deleteBtn) {
      e.stopPropagation();
      const item = deleteBtn.closest('.annotation-item');
      const bookId = item?.dataset?.bookId;
      const hlKey = item?.dataset?.hlId;
      const rawTs = item?.dataset?.timestamp || '';
      const lockKey = `${bookId}\0${hlKey}`;
      if (!bookId || !hlKey || _removingAnnotationKeys.has(lockKey)) return;
      if (typeof confirm === 'function' && !confirm('确定要删除这条标注吗？')) return;
      _removingAnnotationKeys.add(lockKey);
      deleteBtn.disabled = true;
      const prevRenderedCount = Math.max(_renderedAnnotationCount - 1, 0);
      try {
        if (typeof EpubStorage.deleteHighlight === 'function') {
          await EpubStorage.deleteHighlight(bookId, hlKey);
        } else {
          await EpubStorage.updateHighlights(bookId, (highlights) =>
            (highlights || []).filter((h) => !(h.id === hlKey && (rawTs ? String(h.timestamp ?? '') === String(rawTs) : true)))
          );
        }
        _cachedRawHighlights = null;
        const activeFilter = document.querySelector('.filter-btn.active');
        loadAnnotationsSafely(activeFilter ? activeFilter.dataset.filter : 'all', true, prevRenderedCount);
      } catch (err) {
        console.warn('[Home] remove annotation failed:', err);
        showToast('删除标注失败，请重试', 'error');
      } finally {
        _removingAnnotationKeys.delete(lockKey);
        deleteBtn.disabled = false;
      }
      return;
    }

    const bookLink = e.target.closest('.annotation-book');
    if (bookLink) {
      const item = bookLink.closest('.annotation-item');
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
  }
  annotationsContainer?.addEventListener('click', onAnnotationsClick);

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
    btnUpload.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> 导入中...';
    btnUpload.classList.add('is-importing');

    const isQuotaError = (err) => Boolean(err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || ''))));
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
      btnUpload.innerHTML = originalBtnText;
      btnUpload.classList.remove('is-importing');
    }
  }

  fileInput.addEventListener('change', async (e) => {
    const rawFiles = Array.from(e.target.files || []);
    e.target.value = '';
    await importEpubFiles(rawFiles, 'file input');
  });

  document.addEventListener('dragover', (e) => {
    const types = e.dataTransfer?.types;
    if (types && types.length > 0 && !Array.from(types).includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    dragOverlay?.classList.remove('is-hidden');
  });

  document.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null || e.relatedTarget === document.documentElement) {
      dragOverlay?.classList.add('is-hidden');
    }
  });

  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragOverlay?.classList.add('is-hidden');
    await importEpubFiles(e.dataTransfer?.files, 'drag and drop');
  });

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
      coverEl.querySelector('.placeholder')?.remove();
      coverEl.prepend(coverImg);
    } catch (err) {
      if (coverObjectUrl) releaseCoverObjectUrl(card);
      console.warn('[Home] get cover failed:', bookId, err);
    }
  }

  function createBookCard(book, renderSeq) {
    const isFileCached = book.hasFile !== undefined ? Boolean(book.hasFile) : true;
    const card = document.createElement('div');
    card.className = 'book-card';
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'button');
    if (!isFileCached) {
      card.classList.add('is-evicted');
      card.dataset.evicted = 'true';
    }

    const bookLabel = book.title || book.filename || '未知书名';
    const bookAuthor = book.author || '未知作者';
    const percent = Utils.normalizePercent(book.pos ? book.pos.percentage : 0);
    const percentText = percent.toFixed(1);
    const timeText = Utils.formatDuration(book.time || 0);
    const speedEstimate = Utils.estimateReadingSpeed(book.speed || null);
    const speedText = speedEstimate.unitsPerMinute !== null
      ? `${speedEstimate.unitsPerMinute} 字/分`
      : (speedEstimate.isEstimating ? '速度估算中' : '-- 字/分');

    const coverEl = document.createElement('div');
    coverEl.className = 'book-cover';
    const placeholderEl = document.createElement('div');
    placeholderEl.className = 'placeholder';
    placeholderEl.textContent = '📖';
    coverEl.appendChild(placeholderEl);
    if (!isFileCached) {
      const badge = document.createElement('div');
      badge.className = 'book-badge evicted-badge';
      badge.textContent = '需重新导入';
      coverEl.appendChild(badge);
    }

    const infoEl = document.createElement('div');
    infoEl.className = 'book-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'book-title';
    const authorEl = document.createElement('div');
    authorEl.className = 'book-author';

    const metaEl = document.createElement('div');
    metaEl.className = 'book-meta';
    const timeEl = document.createElement('div');
    timeEl.className = 'book-time';
    timeEl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>';
    const timeValEl = document.createElement('span');
    timeValEl.className = 'book-time-value';
    timeValEl.textContent = timeText;
    timeEl.appendChild(timeValEl);

    const speedEl = document.createElement('div');
    speedEl.className = 'book-speed';
    speedEl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19h16"/><path d="M6 16l4-5 3 3 5-7"/></svg>';
    const speedValEl = document.createElement('span');
    speedValEl.className = 'book-speed-value';
    speedEl.appendChild(speedValEl);

    const dateEl = document.createElement('div');
    dateEl.className = 'book-date';
    dateEl.textContent = Utils.formatDate(book.lastOpened);
    metaEl.append(timeEl, speedEl, dateEl);

    const progWrap = document.createElement('div');
    progWrap.className = 'progress-bar-container';
    const progHeader = document.createElement('div');
    progHeader.className = 'progress-header';
    const progLabel = document.createElement('span');
    progLabel.textContent = '阅读进度';
    const progVal = document.createElement('span');
    progVal.className = 'progress-value';
    progVal.textContent = `${percentText}%`;
    progHeader.append(progLabel, progVal);

    const progBar = document.createElement('div');
    progBar.className = 'progress-bar';
    const progFill = document.createElement('div');
    progFill.className = 'progress-fill';
    progFill.style.setProperty('--progress-width', `${percent}%`);
    progBar.appendChild(progFill);
    progWrap.append(progHeader, progBar);

    infoEl.append(titleEl, authorEl, metaEl, progWrap);

    const delBtn = document.createElement('button');
    delBtn.className = 'book-delete';
    delBtn.title = '删除书籍及记录';
    delBtn.setAttribute('aria-label', `删除 ${bookLabel}`);
    delBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:16px;height:16px;"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2M10 11v6M14 11v6"/></svg>';

    card.append(coverEl, infoEl, delBtn);

    titleEl.textContent = bookLabel;
    titleEl.title = bookLabel;
    authorEl.textContent = bookAuthor;
    speedValEl.textContent = speedText;

    card.dataset.bookId = book.id;
    card.dataset.bookLabel = bookLabel;
    card.dataset.lastOpened = String(Number(book.lastOpened) || 0);
    card.dataset.renderSeq = String(renderSeq);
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
      const badge = document.createElement('div');
      badge.className = 'book-badge evicted-badge';
      badge.textContent = '需重新导入';
      coverEl.appendChild(badge);
    } else if (isFileCached && existingBadge) {
      existingBadge.remove();
    }

    const titleEl = card.querySelector('.book-title');
    if (titleEl) { titleEl.textContent = bookLabel; titleEl.title = bookLabel; }
    const authorEl = card.querySelector('.book-author');
    if (authorEl) authorEl.textContent = bookAuthor;
    const timeValEl = card.querySelector('.book-time-value');
    if (timeValEl) {
      timeValEl.textContent = timeText;
    } else {
      const timeEl = card.querySelector('.book-time');
      if (timeEl?.lastChild && timeEl.lastChild.nodeType === 3) {
        timeEl.lastChild.nodeValue = ` ${timeText}`;
      }
    }
    const speedValEl = card.querySelector('.book-speed-value');
    if (speedValEl) speedValEl.textContent = speedText;
    const dateEl = card.querySelector('.book-date');
    if (dateEl) dateEl.textContent = Utils.formatDate(book.lastOpened);
    const progVal = card.querySelector('.progress-value') || card.querySelector('.progress-header')?.lastElementChild;
    if (progVal) progVal.textContent = `${percentText}%`;
    const progFill = card.querySelector('.progress-fill');
    if (progFill) progFill.style.setProperty('--progress-width', `${percent}%`);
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
    const meta = typeof EpubStorage.getBookMeta === 'function'
      ? await EpubStorage.getBookMeta(bookId).catch(() => undefined)
      : undefined;
    if (seq !== bookshelfRenderSeq) return;
    if (meta === undefined) {
      await loadBookshelfSafely();
      return;
    }
    const existingCard = _findCardByBookId(bookId);
    if (!meta) {
      if (existingCard) {
        releaseCoverObjectUrl(existingCard);
        existingCard.remove();
        _syncShelfEmptyAndCountState();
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
    const c = String(color || '').toLowerCase();
    if (c === '#a5d6a7' || c === '#8bc34a' || c === '#4caf50') return 'badge-green';
    if (c === '#90caf9' || c === '#81d4fa' || c === '#64b5f6' || c === '#3b82f6') return 'badge-blue';
    if (c === '#f48fb1' || c === '#ff8a80' || c === '#ef9a9a' || c === '#e94560') return 'badge-red';
    return 'badge-yellow';
  }

  function buildAnnotationItemNode(hl) {
    const isNoteOnly = hl.color === 'transparent';
    const annotationColor = isNoteOnly ? '#64748b' : Utils.resolveDisplayColor(hl.color);
    const annotationBorderColor = isNoteOnly ? '#94a3b8' : annotationColor;
    const badgeClass = _resolveAnnotationBadgeClass(annotationColor, isNoteOnly);
    const isEvictedBook = hl._bookContext?.hasFile === false;
    const item = document.createElement('div');
    item.className = 'annotation-item';
    item.dataset.bookId = hl._bookId || '';
    item.dataset.hlId = hl.id || '';
    item.dataset.timestamp = String(hl.timestamp || '');
    if (isEvictedBook) item.dataset.evicted = 'true';

    const content = document.createElement('div');
    content.className = 'annotation-content';

    const header = document.createElement('div');
    header.className = 'annotation-header';

    const bookEl = document.createElement('div');
    bookEl.className = 'annotation-book';
    bookEl.title = '在阅读器中定位';
    bookEl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:14px;height:14px;"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
    bookEl.appendChild(document.createTextNode(` ${hl._bookContext.title || hl._bookContext.filename || '未知书籍'}`));
    if (isEvictedBook) {
      const evBadge = document.createElement('span');
      evBadge.className = 'annotation-evicted-badge';
      evBadge.textContent = '需重导';
      bookEl.appendChild(evBadge);
    }

    const typeBadge = document.createElement('div');
    typeBadge.className = `annotation-type-badge ${isNoteOnly ? 'type-note' : 'type-hl'} ${badgeClass}`;
    typeBadge.textContent = isNoteOnly ? '📝 笔记' : '🖍 标注';
    header.append(bookEl, typeBadge);

    const quoteEl = document.createElement('div');
    quoteEl.className = 'annotation-quote';
    quoteEl.style.borderLeftColor = annotationBorderColor;
    quoteEl.textContent = hl.text || '';

    content.append(header, quoteEl);

    if (hl.note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'annotation-note';
      noteEl.textContent = hl.note;
      content.appendChild(noteEl);
    }

    const footer = document.createElement('div');
    footer.className = 'annotation-footer';
    const metaSpan = document.createElement('span');
    metaSpan.className = 'annotation-meta';
    metaSpan.textContent = `创建于 ${Utils.formatDate(hl.timestamp)}`;
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'annotation-delete-btn';
    deleteBtn.title = '删除标注';
    deleteBtn.setAttribute('aria-label', '删除标注');
    deleteBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:14px;height:14px;"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2M10 11v6M14 11v6"/></svg>';
    footer.append(metaSpan, deleteBtn);

    content.appendChild(footer);
    item.appendChild(content);
    return item;
  }

  function renderNextAnnotationsPage(minRenderCount = 0) {
    annotationsContainer.querySelector('#btn-load-more-annotations')?.remove();
    const targetEnd = Math.max(_renderedAnnotationCount + ANNOTATIONS_PAGE_SIZE, minRenderCount);
    const end = Math.min(_flatAnnotations.length, targetEnd);
    const frag = typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null;

    for (let i = _renderedAnnotationCount; i < end; i++) {
      const node = buildAnnotationItemNode(_flatAnnotations[i]);
      (frag || annotationsContainer).appendChild(node);
    }
    _renderedAnnotationCount = end;

    if (end < _flatAnnotations.length) {
      const moreBtn = document.createElement('button');
      moreBtn.id = 'btn-load-more-annotations';
      moreBtn.className = 'text-btn';
      moreBtn.textContent = `加载更多 (${_flatAnnotations.length - end} 条)`;
      (frag || annotationsContainer).appendChild(moreBtn);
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
          const nextPrefs = await EpubStorage.getPreferences();
          if (nextPrefs) {
            currentTheme = typeof Utils !== 'undefined' && typeof Utils.resolveHomeTheme === 'function'
              ? Utils.resolveHomeTheme(nextPrefs)
              : (nextPrefs.homeTheme || (nextPrefs.theme === 'dark' ? 'dark' : 'light'));
            currentView = nextPrefs.homeView === 'list' ? 'list' : 'grid';
            setTheme(currentTheme);
            setView(currentView);
          }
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
    currentTheme = typeof Utils !== 'undefined' && typeof Utils.resolveHomeTheme === 'function'
      ? Utils.resolveHomeTheme(currentPrefs)
      : (currentPrefs.homeTheme || (currentPrefs.theme === 'dark' ? 'dark' : 'light'));
    setTheme(currentTheme);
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
        const activeFilter = document.querySelector('.filter-btn.active');
        await loadAnnotationsSafely(activeFilter ? activeFilter.dataset.filter : 'all', true);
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
        if (shelfCardIds.includes(bid)) continue;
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
    if (_syncRefreshTimer !== null) {
      clearTimeout(_syncRefreshTimer);
    }
    _syncRefreshTimer = setTimeout(() => {
      _syncRefreshTimer = null;
      _flushScheduledSyncUpdates();
    }, 100);
  }

  function _attachSyncSubscription() {
    if (_unsubscribeSync || typeof EpubStorage.subscribeSync !== 'function') return;
    _unsubscribeSync = EpubStorage.subscribeSync((msg) => {
      if (!msg) return;
      if (msg.type === 'prefs' && msg.prefs) {
        const nextTheme = typeof Utils !== 'undefined' && typeof Utils.resolveHomeTheme === 'function'
          ? Utils.resolveHomeTheme(msg.prefs)
          : (msg.prefs.homeTheme || (msg.prefs.theme === 'dark' ? 'dark' : 'light'));
        if (nextTheme !== currentTheme) {
          currentTheme = nextTheme;
          setTheme(currentTheme);
        }
        const nextView = msg.prefs.homeView === 'list' ? 'list' : 'grid';
        if (nextView !== currentView) {
          currentView = nextView;
          setView(currentView);
        }
      }
      // 按广播消息精准单卡就地更新，后台 30s 刷盘不再销毁重绘书架 DOM 或清空标注缓存
      if (msg.type === 'highlights') {
        if (document.visibilityState === 'visible') {
          _scheduleSyncRefresh({ annotations: true });
        } else {
          _needsRefreshAnnotations = true;
        }
      } else if (msg.type === 'cover' && msg.bookId) {
        if (document.visibilityState === 'visible') {
          _scheduleSyncRefresh({ coverBookId: msg.bookId });
        } else {
          _pendingCoverCardIds.add(msg.bookId);
        }
      } else if (msg.type === 'book-deleted') {
        const isSingle = Boolean(msg.bookId && msg.bookId !== '*');
        const opts = isSingle
          ? { shelfBookId: msg.bookId, annotations: true }
          : { fullShelf: true, annotations: true };
        if (document.visibilityState === 'visible') {
          _scheduleSyncRefresh(opts);
        } else {
          if (isSingle) _pendingShelfCardIds.add(msg.bookId);
          else _needsFullShelf = true;
          _needsRefreshAnnotations = true;
        }
      } else if (msg.type === 'shelf') {
        const isSingle = Boolean(msg.bookId && !msg.cleared && (!Array.isArray(msg.evicted) || msg.evicted.length === 0));
        const opts = isSingle
          ? { shelfBookId: msg.bookId }
          : { fullShelf: true, annotations: Boolean(msg.cleared) };
        if (document.visibilityState === 'visible') {
          _scheduleSyncRefresh(opts);
        } else {
          if (isSingle) _pendingShelfCardIds.add(msg.bookId);
          else _needsFullShelf = true;
          if (opts.annotations) _needsRefreshAnnotations = true;
        }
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
    const hasPending = typeof EpubStorage.hasPendingFlushes === 'function' && EpubStorage.hasPendingFlushes();
    if (hasPending) _needsFullShelf = true;
    if (document.visibilityState === 'visible' && (_needsFullShelf || _pendingShelfCardIds.size > 0 || _pendingCoverCardIds.size > 0 || _needsRefreshAnnotations)) {
      _flushScheduledSyncUpdates();
    }
  });
});
