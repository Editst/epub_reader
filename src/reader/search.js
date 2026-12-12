/**
 * EPUB Reader - Search Module
 */
(function () {
  'use strict';

  const _SEARCH_MAX_RESULTS = 1000;
  const _SEARCH_UI_YIELD_MS = 10;
  const _SEARCH_FOCUS_DELAY_MS = 100;
  const _SEARCH_TIME_BUDGET_MS = 16;
  const _SEARCH_STATUS_THROTTLE_MS = 100;

  let book = null;
  let rendition = null;
  let navigate = null;
  let panelController = null;
  let panel = null;
  let searchInput = null;
  let searchBtn = null;
  let resultsList = null;
  let statusEl = null;
  let isSearching = false;
  let currentSearchId = 0;
  let focusTimerId = null;
  let focusRequestSeq = 0;
  let _lastSearchAlertCfi = null;
  let _chapterTextCache = null;
  let _boundDocument = null;
  let _keydownHandler = null;

  const _NAMED_ENTITIES = Object.freeze({
    nbsp: ' ',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    amp: '&'
  });

  function _extractPlainTextFromHtml(html) {
    if (!html || typeof html !== 'string') return '';
    return html
      .replace(/<(head|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<\/?(?:p|div|li|br|hr|h[1-6]|tr|td|th|blockquote|section|article|dt|dd|figcaption|figure|aside)\b[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&(?:(nbsp|lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g, (full, named, dec, hex) => {
        if (named) return _NAMED_ENTITIES[named];
        const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
        return (Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF) ? String.fromCodePoint(cp) : full;
      });
  }

  function _buildExcerpt(text, index, matchLen) {
    if (text.length < 150) return text;
    const start = Math.max(0, index - 75);
    const end = Math.min(text.length, index + matchLen + 75);
    return '...' + text.slice(start, end) + '...';
  }

  function cancelPendingFocus() {
    focusRequestSeq++;
    if (focusTimerId !== null) {
      clearTimeout(focusTimerId);
      focusTimerId = null;
    }
  }

  let _isKeyDownBound = false;

  function _bindGlobalEvents() {
    if (!_keydownHandler || _isKeyDownBound) return;
    document.addEventListener('keydown', _keydownHandler);
    _isKeyDownBound = true;
  }

  function init() {
    cancelPendingFocus();
    panel = document.getElementById('search-panel');
    searchInput = document.getElementById('search-input');
    searchBtn = document.getElementById('btn-do-search');
    resultsList = document.getElementById('search-results-list');
    statusEl = document.getElementById('search-status');

    if (_boundDocument === document) {
      _bindGlobalEvents();
      return;
    }
    _boundDocument = document;

    const btnSearch = document.getElementById('btn-search');
    if (btnSearch) {
      btnSearch.addEventListener('click', togglePanel);
    }
    
    const btnClose = document.getElementById('btn-search-close');
    if (btnClose) {
      btnClose.addEventListener('click', closePanel);
    }

    if (searchBtn && searchInput) {
      searchBtn.addEventListener('click', () => {
        const query = searchInput.value.trim();
        if (query) doSearch(query);
      });

      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          const query = searchInput.value.trim();
          if (query) doSearch(query);
        }
      });
    }

    // Keyboard shortcut (F)
    _keydownHandler = (e) => {
      if (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!book) return;
        if (!Utils.isEditableTarget(e.target)) {
          e.preventDefault();
          togglePanel();
          if (panel?.classList.contains('open')) {
            searchInput?.focus();
          }
        }
      }
    };
    _isKeyDownBound = false;
    _bindGlobalEvents();
  }

  function setBook(b, r) {
    cancelPendingFocus();
    isSearching = false;
    currentSearchId++;
    _chapterTextCache = null;
    if (searchBtn) searchBtn.disabled = false;
    clearSearchHighlight();

    book = b;
    rendition = r;
    if (resultsList) resultsList.innerHTML = '';
    if (statusEl) {
      statusEl.textContent = '';
      statusEl.classList.remove('search-status-empty');
    }
    if (searchInput) searchInput.value = '';
  }

  function togglePanel() {
    if (!book || !panel) return;
    const isOpen = panel.classList.contains('open');
    if (isOpen) {
      closePanel();
    } else {
      if (panelController) panelController.openExclusivePanel(panel);
      else panel.classList.add('open');
      cancelPendingFocus();
      const requestSeq = focusRequestSeq;
      focusTimerId = setTimeout(() => {
        if (requestSeq !== focusRequestSeq) return;
        focusTimerId = null;
        if (!panel?.classList.contains('open')) return;
        if (searchInput) searchInput.focus();
        // Select all text if exists
        if (searchInput && searchInput.value) searchInput.select();
      }, _SEARCH_FOCUS_DELAY_MS);
    }
  }

  function closePanel() {
    cancelPendingFocus();
    if (panelController) panelController.closePanelWithOverlayCheck(panel);
    else if (panel) panel.classList.remove('open');
    // Cancel any active searches if panel is closed
    if (statusEl && (isSearching || statusEl.textContent.startsWith('搜索中'))) {
      statusEl.textContent = '';
      statusEl.classList.remove('search-status-empty');
    }
    isSearching = false;
    currentSearchId++;
    if (searchBtn) searchBtn.disabled = false;
    clearSearchHighlight();
  }

  function reset() {
    closePanel();
    _chapterTextCache = null;
    if (resultsList) resultsList.innerHTML = '';
    if (statusEl) statusEl.textContent = '';
    if (searchInput) searchInput.value = '';
    book = null;
    rendition = null;
    navigate = null;
  }

  async function _ensureChapterTextCache(activeBook, searchId) {
    if (_chapterTextCache) return _chapterTextCache;
    const spine = activeBook.spine;
    const cache = [];
    let lastYieldTime = (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
    let lastStatusTime = 0;

    for (let i = 0; i < spine.length; i++) {
      if (searchId !== currentSearchId || !isSearching) return null;

      const now = (typeof performance !== 'undefined' && typeof performance.now === 'function')
        ? performance.now()
        : Date.now();

      if (statusEl && (now - lastStatusTime >= _SEARCH_STATUS_THROTTLE_MS || i === 0)) {
        statusEl.textContent = `搜索中... (章节 ${i + 1}/${spine.length})`;
        lastStatusTime = now;
      }

      if (now - lastYieldTime >= _SEARCH_TIME_BUDGET_MS) {
        await new Promise((r) => setTimeout(r, _SEARCH_UI_YIELD_MS));
        lastYieldTime = (typeof performance !== 'undefined' && typeof performance.now === 'function')
          ? performance.now()
          : Date.now();
        if (searchId !== currentSearchId || !isSearching) return null;
      }

      const item = spine.get(i);
      const resolvedUrl = item && (item.url || (typeof activeBook.resolve === 'function' ? activeBook.resolve(item.href) : null));
      let rawHtml = '';
      if (resolvedUrl) {
        try {
          const textPromise = activeBook.archive.getText(resolvedUrl);
          if (textPromise && typeof textPromise.then === 'function') {
            rawHtml = (await textPromise) || '';
          }
        } catch (e) {
          console.warn('Search archive read error in chapter', i, e);
        }
      }
      if (searchId !== currentSearchId || !isSearching) return null;
      const text = _extractPlainTextFromHtml(rawHtml);
      cache.push({
        index: i,
        href: item ? item.href : '',
        text,
        lower: text.toLowerCase()
      });
    }

    if (searchId !== currentSearchId || activeBook !== book) return null;
    _chapterTextCache = cache;
    return cache;
  }

  async function _resolveLazySearchCfi(activeBook, res, searchId) {
    if (res.cfi) return res.cfi;
    const item = activeBook?.spine?.get?.(res.spineIndex);
    if (!item || typeof item.load !== 'function' || typeof item.find !== 'function') return null;

    const activeLoad = typeof activeBook.load === 'function' ? activeBook.load.bind(activeBook) : undefined;
    let loaded = false;
    try {
      await item.load(activeLoad);
      loaded = true;
      if (searchId !== currentSearchId || activeBook !== book) return null;
      const hits = item.find(res.query) || [];
      const picked = hits[res.occurrenceIndex] || hits[0] || null;
      res.cfi = picked && picked.cfi ? picked.cfi : null;
      return res.cfi;
    } catch (e) {
      console.warn('[Search] Lazy CFI resolution failed:', res.spineIndex, e);
      return null;
    } finally {
      if (loaded && typeof item.unload === 'function') {
        try {
          item.unload();
        } catch (e) {
          console.warn('Search unload error in chapter', res.spineIndex, e);
        }
      }
    }
  }

  async function doSearch(query) {
    if (!book || !query || typeof query !== 'string' || !query.trim()) return;

    const searchId = ++currentSearchId;
    const activeBook = book;
    isSearching = true;
    resultsList.innerHTML = '';
    statusEl.textContent = '准备搜索...';
    statusEl.classList.remove('search-status-empty');
    searchBtn.disabled = true;

    try {
      let results = [];
      const canUseArchiveFastPath = Boolean(
        activeBook.archive &&
        typeof activeBook.archive.getText === 'function'
      );

      if (canUseArchiveFastPath) {
        const cache = await _ensureChapterTextCache(activeBook, searchId);
        if (!cache || searchId !== currentSearchId || !isSearching) return;

        const lowerQuery = query.toLowerCase();
        for (let c = 0; c < cache.length; c++) {
          if (searchId !== currentSearchId || !isSearching) break;
          if (results.length >= _SEARCH_MAX_RESULTS) break;

          const ch = cache[c];
          const chapterHits = [];
          let pos = -1;
          let occ = 0;
          while ((pos = ch.lower.indexOf(lowerQuery, pos + 1)) !== -1) {
            chapterHits.push({
              cfi: null,
              spineIndex: ch.index,
              href: ch.href,
              occurrenceIndex: occ++,
              query,
              excerpt: _buildExcerpt(ch.text, pos, query.length)
            });
            if (results.length + chapterHits.length >= _SEARCH_MAX_RESULTS) break;
          }

          if (chapterHits.length > 0) {
            results = results.concat(chapterHits);
            renderPartialResults(chapterHits, query, searchId, activeBook);
          }
        }
      } else {
        const spine = activeBook.spine;
        const activeLoad = typeof activeBook.load === 'function' ? activeBook.load.bind(activeBook) : undefined;

        let lastYieldTime = (typeof performance !== 'undefined' && typeof performance.now === 'function')
          ? performance.now()
          : Date.now();
        let lastStatusTime = 0;

        for (let i = 0; i < spine.length; i++) {
          if (searchId !== currentSearchId || !isSearching) break;
          if (results.length >= _SEARCH_MAX_RESULTS) break;

          const now = (typeof performance !== 'undefined' && typeof performance.now === 'function')
            ? performance.now()
            : Date.now();

          if (now - lastStatusTime >= _SEARCH_STATUS_THROTTLE_MS || i === 0) {
            statusEl.textContent = `搜索中... (章节 ${i + 1}/${spine.length})`;
            lastStatusTime = now;
          }

          // 仅当连续耗时达到帧预算时才让步给 UI 线程
          if (now - lastYieldTime >= _SEARCH_TIME_BUDGET_MS) {
            await new Promise(r => setTimeout(r, _SEARCH_UI_YIELD_MS));
            lastYieldTime = (typeof performance !== 'undefined' && typeof performance.now === 'function')
              ? performance.now()
              : Date.now();
            if (searchId !== currentSearchId || !isSearching) break;
          }

          const item = spine.get(i);

          let itemResults = [];
          let loaded = false;
          try {
            await item.load(activeLoad);
            loaded = true;
            if (searchId !== currentSearchId || !isSearching) {
              break;
            }
            // item.find returns array of { cfi, excerpt } using literal substring search
            itemResults = item.find(query);
          } catch(e) {
            console.warn('Search error in chapter', i, e);
          } finally {
            if (loaded && typeof item.unload === 'function') {
              try {
                item.unload();
              } catch (e) {
                console.warn('Search unload error in chapter', i, e);
              }
            }
          }

          if (itemResults && itemResults.length > 0) {
            const remaining = _SEARCH_MAX_RESULTS - results.length;
            const cappedResults = itemResults.slice(0, remaining);
            results = results.concat(cappedResults);
            renderPartialResults(cappedResults, query, searchId, activeBook);
          }
        }
      }

      if (searchId === currentSearchId) {
        if (results.length === 0) {
          statusEl.textContent = '暂无结果';
          statusEl.classList.add('search-status-empty');
        } else if (results.length >= _SEARCH_MAX_RESULTS) {
          statusEl.textContent = `找到极多结果，仅显示前 ${_SEARCH_MAX_RESULTS} 条以保护性能`;
        } else {
          statusEl.textContent = `搜索完成，共找到 ${results.length} 个结果`;
        }
      }
    } catch (err) {
      if (searchId === currentSearchId) {
        console.error(err);
        statusEl.textContent = '搜索出错';
      }
    } finally {
      if (searchId === currentSearchId) {
        isSearching = false;
        searchBtn.disabled = false;
      }
    }
  }

  function renderPartialResults(newResults, query, searchId, activeBook = book) {
    if (searchId !== currentSearchId || !resultsList || !Array.isArray(newResults)) return;

    const safeQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const splitRegex = new RegExp(`(${safeQuery})`, 'gi');
    const testRegex = new RegExp(`^${safeQuery}$`, 'i');

    const fragment = typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null;

    newResults.forEach(res => {
      const itemEl = document.createElement('div');
      itemEl.className = 'bookmark-item search-result-item';

      const textEl = document.createElement('div');
      textEl.className = 'bookmark-title search-result-text';

      const excerpt = (res.excerpt || '').trim();
      const parts = excerpt.split(splitRegex);
      parts.forEach(part => {
        if (testRegex.test(part)) {
          const mark = document.createElement('mark');
          mark.className = 'search-highlight';
          mark.textContent = part;
          textEl.appendChild(mark);
        } else if (part) {
          textEl.appendChild(document.createTextNode(part));
        }
      });

      itemEl.appendChild(textEl);

      itemEl.addEventListener('click', async () => {
        if (searchId !== currentSearchId) return;
        resultsList.querySelector('.search-result-item.active')?.classList.remove('active');
        itemEl.classList.add('active');

        const targetCfi = res.cfi || await _resolveLazySearchCfi(activeBook, res, searchId);
        if (searchId !== currentSearchId || activeBook !== book) return;

        if (targetCfi) {
          if (rendition && rendition.annotations) {
            clearSearchHighlight();
            rendition.annotations.highlight(targetCfi, {}, () => {}, 'epubjs-search-highlight', { fill: 'yellow', 'fill-opacity': '0.5' });
            _lastSearchAlertCfi = targetCfi;
          }
          navigateTo(targetCfi);
        } else if (res.href) {
          navigateTo(res.href);
        }
      });

      (fragment || resultsList).appendChild(itemEl);
    });

    if (fragment) {
      resultsList.appendChild(fragment);
    }
  }

  // 清理上一次结果定位产生的 rendition annotation，避免跨搜索残留。
  function clearSearchHighlight() {
    if (_lastSearchAlertCfi && rendition && rendition.annotations) {
      const cfiToRestore = _lastSearchAlertCfi;
      _lastSearchAlertCfi = null;
      try {
        rendition.annotations.remove(cfiToRestore, 'highlight');
        if (typeof window !== 'undefined' && window.Highlights && typeof window.Highlights.reRenderCfi === 'function') {
          window.Highlights.reRenderCfi(cfiToRestore);
        }
      } catch (err) {
        console.warn('[Search] Failed to remove search highlight annotation:', cfiToRestore, err);
      }
    }
  }

  function navigateTo(target) {
    return ReaderState.safeNavigate(navigate, rendition, target, 'Search');
  }

  function mount(context) {
    init();
    if (!context) return;
    navigate = typeof context.navigate === 'function' ? context.navigate : null;
    panelController = context.panelController || null;
    setBook(context.book, context.rendition);
  }

  function unmount() {
    if (_keydownHandler && _isKeyDownBound) {
      document.removeEventListener('keydown', _keydownHandler);
      _isKeyDownBound = false;
    }
    reset();
  }

  const Search = { init, setBook, togglePanel, closePanel, reset, mount, unmount, doSearch };

  window.Search = Search;
})();
