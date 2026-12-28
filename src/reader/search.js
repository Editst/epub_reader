/**
 * src/reader/search.js — 全文搜索模块（逐章流式扫描 + 章内第 n 次 DOM 定位 + search-hit 槽位）
 */
(function () {
  'use strict';

  const _SEARCH_MAX_RESULTS = 1000;
  const _SEARCH_FOCUS_DELAY_MS = 100;
  const _SEARCH_TIME_BUDGET_MS = 5;
  const _SEARCH_CONCURRENCY = 4;

  function _yieldToMain() {
    const sched = (typeof scheduler !== 'undefined' && scheduler)
      || (typeof window !== 'undefined' && window.scheduler)
      || (typeof globalThis !== 'undefined' && globalThis.scheduler);
    if (sched && typeof sched.yield === 'function') {
      return sched.yield();
    }
    return new Promise((r) => setTimeout(r, 0));
  }

  let book = null;
  let renderer = null;
  let navigate = null;
  let panelController = null;
  let panel = null;
  let searchInput = null;
  let searchBtn = null;
  let resultsList = null;
  let statusEl = null;
  let navBar = null;
  let navCountEl = null;
  let navPrevBtn = null;
  let navNextBtn = null;
  let navCloseBtn = null;
  let isSearching = false;
  let currentSearchId = 0;
  let focusTimerId = null;
  let focusRequestSeq = 0;
  let _boundDocument = null;
  let _keydownHandler = null;
  let _isKeyDownBound = false;
  let _resultDataMap = new WeakMap();
  let _activeMatches = [];
  let _activeMatchIndex = -1;
  let _activeMatchSearchId = 0;

  function _buildExcerptParts(text, index, matchLen) {
    if (text.length < 150) {
      return { leadingEllipsis: false, body: text, trailingEllipsis: false };
    }
    const start = Math.max(0, index - 75);
    const end = Math.min(text.length, index + matchLen + 75);
    return {
      leadingEllipsis: start > 0,
      body: text.slice(start, end),
      trailingEllipsis: end < text.length
    };
  }

  function cancelPendingFocus() {
    focusRequestSeq++;
    if (focusTimerId !== null) {
      clearTimeout(focusTimerId);
      focusTimerId = null;
    }
  }

  function _bindGlobalEvents() {
    if (!_keydownHandler || _isKeyDownBound) return;
    document.addEventListener('keydown', _keydownHandler);
    _isKeyDownBound = true;
  }

  function _updateNavBar() {
    if (!navBar) return;
    if (_activeMatches.length > 0 && _activeMatchIndex >= 0 && _activeMatchIndex < _activeMatches.length) {
      navBar.classList.remove('is-hidden');
      if (navCountEl) navCountEl.textContent = `${_activeMatchIndex + 1} / ${_activeMatches.length}`;
      const single = _activeMatches.length <= 1;
      if (navPrevBtn) navPrevBtn.disabled = single;
      if (navNextBtn) navNextBtn.disabled = single;
    } else {
      navBar.classList.add('is-hidden');
      if (navCountEl) navCountEl.textContent = '';
    }
  }

  function _hideNavBar() {
    _activeMatchIndex = -1;
    if (navBar) navBar.classList.add('is-hidden');
    if (navCountEl) navCountEl.textContent = '';
  }

  function _selectMatchAt(idx, closeDrawer = false) {
    if (!_activeMatches.length || _activeMatchSearchId <= 0) return false;
    const total = _activeMatches.length;
    const wrapped = ((idx % total) + total) % total;
    const entry = _activeMatches[wrapped];
    if (!entry) return false;
    _activeMatchIndex = wrapped;
    resultsList?.querySelector('.search-result-item.active')?.classList.remove('active');
    entry.el?.classList?.add('active');
    _updateNavBar();
    navigateTo(entry.target);
    if (closeDrawer) {
      if (panelController) panelController.closePanelWithOverlayCheck(panel);
      else if (panel) panel.classList.remove('open');
    }
    return true;
  }

  function nextMatch() {
    if (!_activeMatches.length || _activeMatchSearchId <= 0) return false;
    return _selectMatchAt(_activeMatchIndex < 0 ? 0 : _activeMatchIndex + 1, false);
  }

  function prevMatch() {
    if (!_activeMatches.length || _activeMatchSearchId <= 0) return false;
    return _selectMatchAt(_activeMatchIndex < 0 ? _activeMatches.length - 1 : _activeMatchIndex - 1, false);
  }

  function closeNavBar() {
    _hideNavBar();
    clearSearchHighlight();
  }

  function init() {
    cancelPendingFocus();
    panel = document.getElementById('search-panel');
    searchInput = document.getElementById('search-input');
    searchBtn = document.getElementById('btn-do-search');
    resultsList = document.getElementById('search-results-list');
    statusEl = document.getElementById('search-status');
    navBar = document.getElementById('search-nav-bar');
    navCountEl = document.getElementById('search-nav-count');
    navPrevBtn = document.getElementById('btn-search-nav-prev');
    navNextBtn = document.getElementById('btn-search-nav-next');
    navCloseBtn = document.getElementById('btn-search-nav-close');

    if (_boundDocument === document) {
      _bindGlobalEvents();
      return;
    }
    _boundDocument = document;

    document.getElementById('btn-search')?.addEventListener('click', togglePanel);
    document.getElementById('btn-search-close')?.addEventListener('click', closePanel);
    navPrevBtn?.addEventListener('click', () => prevMatch());
    navNextBtn?.addEventListener('click', () => nextMatch());
    navCloseBtn?.addEventListener('click', () => closeNavBar());

    const activateDelegated = (itemEl) => {
      const payload = _resultDataMap.get(itemEl);
      if (!payload || payload.searchId !== _activeMatchSearchId || payload.activeBook !== book) return;
      _selectMatchAt(payload.matchIndex, true);
    };
    Utils.delegate(resultsList, 'click', '.search-result-item', (_e, itemEl) => activateDelegated(itemEl));
    Utils.delegate(resultsList, 'keydown', '.search-result-item', (e, itemEl) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activateDelegated(itemEl);
      }
    });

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
      searchInput.addEventListener('input', () => {
        if (!searchInput.value.trim()) clearSearchHighlight();
      });
    }
    // 'f' 快捷键已统一收口至 ReaderUi.handleKeyNav
  }

  function clearSearchHighlight() {
    if (renderer && typeof renderer.setSearchHighlight === 'function') {
      renderer.setSearchHighlight(null);
    }
  }

  function setBook(b, r) {
    cancelPendingFocus();
    isSearching = false;
    currentSearchId++;
    _activeMatches = [];
    _activeMatchSearchId = 0;
    _hideNavBar();
    if (searchBtn) searchBtn.disabled = false;
    clearSearchHighlight();

    book = b;
    renderer = r;
    if (resultsList) resultsList.innerHTML = '';
    if (statusEl) {
      statusEl.textContent = '';
      statusEl.classList.remove('search-status-empty');
    }
    if (searchInput) searchInput.value = '';
  }

  function togglePanel() {
    if (!book || !panel) return;
    if (panel.classList.contains('open')) {
      closePanel();
    } else {
      if (panelController) panelController.openExclusivePanel(panel);
      else panel.classList.add('open');
      cancelPendingFocus();
      const reqSeq = focusRequestSeq;
      focusTimerId = setTimeout(() => {
        if (reqSeq !== focusRequestSeq) return;
        focusTimerId = null;
        if (!panel?.classList.contains('open')) return;
        if (searchInput) {
          searchInput.focus();
          if (searchInput.value) searchInput.select();
        }
      }, _SEARCH_FOCUS_DELAY_MS);
    }
  }

  function closePanel() {
    cancelPendingFocus();
    if (panelController) panelController.closePanelWithOverlayCheck(panel);
    else if (panel) panel.classList.remove('open');
    if (statusEl && (isSearching || statusEl.textContent.startsWith('搜索中') || statusEl.textContent.startsWith('准备搜索'))) {
      statusEl.textContent = '';
      statusEl.classList.remove('search-status-empty');
    }
    if (isSearching) {
      isSearching = false;
      currentSearchId++;
    }
    _hideNavBar();
    if (searchBtn) searchBtn.disabled = false;
    clearSearchHighlight();
  }

  function reset() {
    closePanel();
    currentSearchId++;
    _activeMatches = [];
    _activeMatchSearchId = 0;
    if (resultsList) resultsList.innerHTML = '';
    if (statusEl) statusEl.textContent = '';
    if (searchInput) searchInput.value = '';
    book = null;
    renderer = null;
    navigate = null;
  }

  async function doSearch(rawQuery) {
    if (!book || !rawQuery || typeof rawQuery !== 'string') return;
    const query = rawQuery.trim();
    if (!query) return;

    const searchId = ++currentSearchId;
    const activeBook = book;
    isSearching = true;
    _resultDataMap = new WeakMap();
    _activeMatches = [];
    _activeMatchSearchId = searchId;
    _hideNavBar();
    if (resultsList?.children?.length > 0) clearSearchHighlight();
    if (resultsList) resultsList.innerHTML = '';
    if (statusEl) {
      statusEl.textContent = '准备搜索...';
      statusEl.classList.remove('search-status-empty');
    }
    if (searchBtn) searchBtn.disabled = true;

    try {
      if (typeof activeBook.getSectionPlainText !== 'function' || !Array.isArray(activeBook.spine)) return;

      const totalChapters = activeBook.spine.length;
      const buildSearchRe = typeof EpubAnchor !== 'undefined' && typeof EpubAnchor.buildSearchRegex === 'function'
        ? EpubAnchor.buildSearchRegex
        : (q, flags = 'giu') => {
          const tokens = String(q || '').replace(/\u00a0/g, ' ').trim().split(/\s+/).filter(Boolean);
          return tokens.length ? new RegExp(tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), flags) : null;
        };
      const searchRe = buildSearchRe(query, 'giu');
      if (!searchRe) return;
      let results = [];
      let lastYield = typeof performance !== 'undefined' ? performance.now() : Date.now();

      // 4 路并发流水线预解压章节纯文本，同时严格按章序流式扫描与渲染结果
      const inflight = new Map();
      let nextFetch = 0;
      const fillPipeline = () => {
        while (nextFetch < totalChapters && inflight.size < _SEARCH_CONCURRENCY) {
          const idx = nextFetch++;
          let raw;
          try {
            raw = Promise.resolve(activeBook.getSectionPlainText(idx));
          } catch (syncErr) {
            raw = Promise.reject(syncErr);
          }
          const p = raw.then((text) => ({ ok: true, text }), (error) => ({ ok: false, error }));
          inflight.set(idx, p);
        }
      };

      for (let c = 0; c < totalChapters; c++) {
        if (searchId !== currentSearchId || !isSearching || activeBook !== book) break;
        if (results.length >= _SEARCH_MAX_RESULTS) break;
        fillPipeline();

        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - lastYield >= _SEARCH_TIME_BUDGET_MS) {
          if (statusEl) statusEl.textContent = `搜索中... (章节 ${c + 1}/${totalChapters})`;
          await _yieldToMain();
          lastYield = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (searchId !== currentSearchId || !isSearching || activeBook !== book) break;
        }

        const sp = activeBook.spine[c];
        const spineIndex = Number.isInteger(sp?.index) ? sp.index : c;
        const href = sp?.zipPath || sp?.href || '';
        const fetched = await inflight.get(c);
        inflight.delete(c);
        if (!fetched.ok) throw fetched.error;
        const chText = String(fetched.text || '');
        if (searchId !== currentSearchId || !isSearching || activeBook !== book) break;
        if (results.length < _SEARCH_MAX_RESULTS) fillPipeline();

        const hits = [];
        let chapterLabel = null;
        searchRe.lastIndex = 0;
        let match;
        let occ = 0;
        while ((match = searchRe.exec(chText)) !== null) {
          if (chapterLabel === null) {
            const tocMap = activeBook?.tocByZipPath;
            const tocItem = (tocMap && typeof tocMap.get === 'function' ? tocMap.get(href) : null) ||
              (typeof Utils !== 'undefined' && Utils.findTocItem ? Utils.findTocItem(activeBook?.toc || [], href) : null);
            chapterLabel = tocItem && typeof Utils !== 'undefined' && Utils.getTocItemLabel ? Utils.getTocItemLabel(tocItem) : '';
          }
          const pos = match.index;
          const endPos = pos + match[0].length;
          const ex = _buildExcerptParts(chText, pos, match[0].length);
          hits.push({
            spineIndex,
            href,
            chapterLabel,
            occurrenceIndex: occ++,
            query,
            text: match[0],
            prefix: chText.slice(Math.max(0, pos - 32), pos),
            suffix: chText.slice(endPos, Math.min(chText.length, endPos + 32)),
            excerpt: ex.body,
            leadingEllipsis: ex.leadingEllipsis,
            trailingEllipsis: ex.trailingEllipsis
          });
          if (match[0].length === 0) searchRe.lastIndex++;
          if (results.length + hits.length >= _SEARCH_MAX_RESULTS) break;
        }
        if (hits.length > 0) {
          results.push(...hits);
          renderPartialResults(hits, query, searchId, activeBook);
        }
      }

      if (searchId === currentSearchId && statusEl) {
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
        console.error('[Search] error:', err);
        if (statusEl) statusEl.textContent = '搜索出错';
      }
    } finally {
      if (searchId === currentSearchId) {
        isSearching = false;
        if (searchBtn) searchBtn.disabled = false;
      }
    }
  }

  function renderPartialResults(newResults, query, searchId, activeBook = book) {
    if (searchId !== currentSearchId || !resultsList || !Array.isArray(newResults)) return;

    const tokens = String(query || '').replace(/\u00a0/g, ' ').trim().split(/\s+/).filter(Boolean);
    const pattern = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const splitRegex = pattern ? new RegExp(`(${pattern})`, 'giu') : null;
    const testRegex = pattern ? new RegExp(`^(?:${pattern})$`, 'iu') : null;

    const fragment = typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null;

    for (const res of newResults) {
      const itemEl = document.createElement('div');
      itemEl.className = 'bookmark-item search-result-item';
      itemEl.setAttribute('role', 'button');
      itemEl.setAttribute('tabindex', '0');

      if (res.chapterLabel) {
        const chapterEl = document.createElement('div');
        chapterEl.className = 'search-result-chapter';
        chapterEl.textContent = res.chapterLabel;
        itemEl.appendChild(chapterEl);
      }

      const textEl = document.createElement('div');
      textEl.className = 'bookmark-title search-result-text';

      if (res.leadingEllipsis) {
        textEl.appendChild(document.createTextNode('...'));
      }
      const parts = splitRegex
        ? String(res.excerpt || '').replace(/^\s+|\s+$/g, '').split(splitRegex)
        : [String(res.excerpt || '').replace(/^\s+|\s+$/g, '')];
      for (const part of parts) {
        if (testRegex && testRegex.test(part)) {
          const mark = document.createElement('mark');
          mark.className = 'search-highlight';
          mark.textContent = part;
          textEl.appendChild(mark);
        } else if (part) {
          textEl.appendChild(document.createTextNode(part));
        }
      }
      if (res.trailingEllipsis) {
        textEl.appendChild(document.createTextNode('...'));
      }
      itemEl.appendChild(textEl);

      const target = {
        spineIndex: res.spineIndex,
        searchQuery: res.query,
        occurrenceIndex: res.occurrenceIndex,
        text: res.text,
        prefix: res.prefix,
        suffix: res.suffix
      };
      const matchIndex = _activeMatches.length;
      _activeMatches.push({ el: itemEl, target });

      _resultDataMap.set(itemEl, {
        searchId,
        activeBook,
        matchIndex,
        target
      });

      (fragment || resultsList).appendChild(itemEl);
    }

    if (fragment) resultsList.appendChild(fragment);
  }

  function navigateTo(target) {
    return Utils.safeNavigate(navigate, renderer, target, 'Search');
  }

  function mount(context) {
    init();
    if (!context) return;
    navigate = typeof context.navigate === 'function' ? context.navigate : null;
    panelController = context.panelController || null;
    setBook(context.book, context.renderer);
  }

  function unmount() {
    if (_keydownHandler && _isKeyDownBound) {
      document.removeEventListener('keydown', _keydownHandler);
      _isKeyDownBound = false;
    }
    reset();
  }

  const Search = { init, setBook, togglePanel, closePanel, reset, mount, unmount, doSearch, clearSearchHighlight, nextMatch, prevMatch, closeNavBar };
  window.Search = Search;
})();
