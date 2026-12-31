/**
 * src/reader/highlights.js — 划线高亮与笔记模块（CSS.highlights + W3C 引用文本双锚定）
 */
(function () {
  'use strict';

  const FLOATING_UI_GAP_PX = 10;
  const NOTE_POPUP_FLIP_THRESHOLD_PX = 200;
  const NOTE_POPUP_FLIP_OFFSET_PX = 60;
  const TOOLBAR_ESTIMATED_HEIGHT_PX = 50;

  let _renderer = null;
  let _bookId = '';
  let _bookEpoch = '';
  let _getBookEpoch = null;
  let _currentSelection = null;
  let _activeHighlightId = null;
  let _pendingSelection = null;
  let _lastAnchorRect = null;
  let _boundDocument = null;
  let _isMouseDownBound = false;
  let _contextSeq = 0;
  let _mountAbort = null;
  const _itemWriteSeq = new Map();
  const _writeQueue = Utils.createSerialQueue();

  let toolbar = null;
  let btnAddNote = null;
  let btnClearHl = null;
  let colorBtns = [];
  let notePopup = null;
  let noteTextarea = null;
  let btnCancelNote = null;
  let btnSaveNote = null;

  let highlights = [];

  function isCurrentContext(contextSeq, bookId, renderer) {
    return contextSeq === _contextSeq && bookId === _bookId && (!renderer || renderer === _renderer);
  }

  function isNoteOnlyHighlight(hl) {
    return hl && hl.color === 'transparent';
  }

  function _abortMount() {
    if (_mountAbort) {
      _mountAbort.abort();
      _mountAbort = null;
    }
  }

  function _beginItemWrite(hlId) {
    const existing = highlights.find((h) => h.id === hlId);
    const prevRecord = existing ? { ...existing } : null;
    const writeSeq = (_itemWriteSeq.get(hlId) || 0) + 1;
    _itemWriteSeq.set(hlId, writeSeq);
    return { prevRecord, writeSeq };
  }

  function _rollbackItemWrite(hlId, rollbackCtx, contextSeq, bookId, renderer) {
    if (!rollbackCtx || !isCurrentContext(contextSeq, bookId, renderer)) return false;
    // 仅当该条记录没有更新的并发写覆盖时才回滚，避免旧失败覆盖新乐观更新。
    if (_itemWriteSeq.get(hlId) !== rollbackCtx.writeSeq) return false;
    const idx = highlights.findIndex((h) => h.id === hlId);
    if (rollbackCtx.prevRecord) {
      if (idx >= 0) highlights[idx] = { ...rollbackCtx.prevRecord };
      else highlights.push({ ...rollbackCtx.prevRecord });
    } else if (idx >= 0) {
      highlights.splice(idx, 1);
    }
    _repaintRenderer();
    return true;
  }

  function _applyRepairsWithDedup(list, byOldId) {
    const seenIds = new Set();
    const out = [];
    let changed = false;
    for (const raw of list) {
      const rec = { ...raw };
      const curId = rec.id;
      const repair = byOldId.get(curId);
      if (repair) {
        const nextId = repair.newId || curId;
        const nextO = Number.isFinite(repair.o) ? repair.o : rec.o;
        const nextE = Number.isFinite(repair.e) ? repair.e : rec.e;
        const nextText = typeof repair.text === 'string' ? repair.text : rec.text;
        if (nextId !== rec.id || nextO !== rec.o || nextE !== rec.e || nextText !== rec.text) {
          rec.id = nextId;
          rec.o = nextO;
          rec.e = nextE;
          rec.text = nextText;
          changed = true;
        }
      }
      const finalId = rec.id;
      if (finalId && seenIds.has(finalId)) {
        const existing = out.find((item) => item.id === finalId);
        if (existing && !existing.note && rec.note) {
          existing.note = rec.note;
        }
        changed = true;
        continue;
      }
      if (finalId) seenIds.add(finalId);
      out.push(rec);
    }
    return { list: out, changed };
  }

  function _resolveBookEpoch(bookId) {
    const live = (_getBookEpoch && bookId === _bookId) ? _getBookEpoch() : '';
    return live || _bookEpoch || undefined;
  }

  function syncHighlightSafely(bookId, hlId, rollbackCtx = null) {
    const contextSeq = _contextSeq;
    const renderer = _renderer;
    const epoch = _resolveBookEpoch(bookId);

    const run = async () => {
      if (contextSeq !== _contextSeq || bookId !== _bookId) return undefined;
      const desiredRecord = highlights.find((h) => h.id === hlId);
      const desired = desiredRecord ? { ...desiredRecord } : null;
      let updated;
      try {
        if (desired) {
          updated = await EpubStorage.putHighlight(bookId, desired, epoch);
        } else {
          const deleted = await EpubStorage.deleteHighlight(bookId, hlId, epoch);
          updated = deleted ? true : undefined;
        }
      } catch (e) {
        console.warn('[Highlights] save highlights failed:', e);
        _rollbackItemWrite(hlId, rollbackCtx, contextSeq, bookId, renderer);
        return undefined;
      }
      // epoch 失配时 storage 返回 undefined；必须回滚乐观更新，避免 UI 与 IDB 分叉。
      if (updated === undefined) {
        _rollbackItemWrite(hlId, rollbackCtx, contextSeq, bookId, renderer);
        console.warn('[Highlights] highlight write rejected by epoch guard:', bookId, hlId);
        return undefined;
      }
      return updated;
    };

    return _writeQueue.enqueue(run);
  }

  function _bindGlobalEvents() {
    if (_isMouseDownBound) return;
    window.addEventListener('mousedown', _onWindowMouseDown);
    _isMouseDownBound = true;
  }

  function init() {
    toolbar = document.getElementById('selection-toolbar');
    btnAddNote = document.getElementById('btn-add-note');
    btnClearHl = document.getElementById('btn-clear-hl');
    if (toolbar) colorBtns = toolbar.querySelectorAll('.color-btn');
    notePopup = document.getElementById('note-popup');
    noteTextarea = document.getElementById('note-textarea');
    btnCancelNote = document.getElementById('btn-cancel-note');
    btnSaveNote = document.getElementById('btn-save-note');

    if (_boundDocument === document) {
      _bindGlobalEvents();
      return;
    }
    _boundDocument = document;

    bindDomEvents();
    document.getElementById('btn-show-toolbar')?.addEventListener('click', _onShowToolbarClick);
    _bindGlobalEvents();
  }

  function _onWindowMouseDown(e) {
    if (!toolbar?.contains(e.target) && !notePopup?.contains(e.target)) {
      if (e.target.closest?.('#toolbar, #sidebar, .bottom-bar, #settings-panel, .settings-panel, #bookmarks-panel, #search-panel')) {
        return;
      }
      closePanels();
    }
  }

  function _onShowToolbarClick(e) {
    e.stopPropagation();
    if (!toolbar || !notePopup) return;
    const targetId = _activeHighlightId || _pendingSelection?.anchor;
    if (!targetId) return;
    const rect = typeof notePopup.getBoundingClientRect === 'function'
      ? notePopup.getBoundingClientRect()
      : null;
    const anchorRect = rect || _lastAnchorRect;
    if (!anchorRect) return;
    const hl = highlights.find((h) => h.id === targetId);
    if (hl) {
      _activeHighlightId = targetId;
    } else if (_pendingSelection) {
      _currentSelection = _pendingSelection;
      _activeHighlightId = null;
    }
    closeNotePopup();
    if (hl) {
      const normColor = Utils.normalizeHighlightColor(hl.color);
      colorBtns.forEach((b) => b.classList.toggle('active', b.dataset.color.toLowerCase() === normColor));
      btnClearHl?.classList.remove('is-hidden');
    } else {
      colorBtns.forEach((b) => b.classList.remove('active'));
      btnClearHl?.classList.add('is-hidden');
    }
    _positionToolbarForRect(anchorRect, false);
  }

  function _positionToolbarForRect(rect, preferBelow = false) {
    if (!toolbar || !rect) return null;
    const TOOLBAR_WIDTH = 220;
    const TOOLBAR_HEIGHT = 45;
    const HEADER_HEIGHT = 52;
    const BOTTOM_BAR_HEIGHT = 40;
    const vw = window.innerWidth || 1280;
    const vh = (window.innerHeight || 900) - BOTTOM_BAR_HEIGHT;
    const rectTop = Number.isFinite(rect.top) ? rect.top : 0;
    const rectBottom = Number.isFinite(rect.bottom) ? rect.bottom : rectTop;
    const rectLeft = Number.isFinite(rect.left) ? rect.left : 0;
    const rectWidth = Number.isFinite(rect.width) ? rect.width : 0;

    let shouldFlip = Boolean(preferBelow);
    let top = shouldFlip ? rectBottom : rectTop;

    if (!shouldFlip && (top - FLOATING_UI_GAP_PX - TOOLBAR_HEIGHT) < HEADER_HEIGHT) {
      shouldFlip = true;
      top = rectBottom;
    } else if (shouldFlip && (top + FLOATING_UI_GAP_PX + TOOLBAR_ESTIMATED_HEIGHT_PX) > vh) {
      shouldFlip = false;
      top = rectTop;
    }

    if (shouldFlip) {
      top = Math.max(HEADER_HEIGHT + 4, Math.min(vh - TOOLBAR_ESTIMATED_HEIGHT_PX - FLOATING_UI_GAP_PX, top));
    } else {
      top = Math.max(HEADER_HEIGHT + TOOLBAR_HEIGHT + FLOATING_UI_GAP_PX, Math.min(vh - 8, top));
    }

    const left = Math.max(
      TOOLBAR_WIDTH / 2 + 12,
      Math.min(vw - TOOLBAR_WIDTH / 2 - 12, rectLeft + rectWidth / 2)
    );
    toolbar.classList.toggle('flip', shouldFlip);
    toolbar.style.top = `${top}px`;
    toolbar.style.left = `${left}px`;
    toolbar.classList.add('show');
    return {
      top,
      bottom: shouldFlip ? top + FLOATING_UI_GAP_PX + TOOLBAR_ESTIMATED_HEIGHT_PX : top,
      left
    };
  }

  function handleSelection(sel) {
    if (!sel || !sel.anchor || !sel.rect) return;
    closeNotePopup();
    _currentSelection = sel;
    _pendingSelection = sel;
    _activeHighlightId = null;
    _lastAnchorRect = sel.rect;
    colorBtns.forEach((b) => b.classList.remove('active'));
    btnClearHl?.classList.add('is-hidden');
    _positionToolbarForRect(sel.rect, false);
  }

  function handleHighlightClick(payload) {
    if (!payload?.highlight || !payload?.rect) return;
    const id = payload.highlight.id;
    const hl = highlights.find((h) => h.id === id);
    if (!hl) return;

    _activeHighlightId = id;
    _currentSelection = null;
    _lastAnchorRect = payload.rect;
    const normColor = Utils.normalizeHighlightColor(hl.color);
    colorBtns.forEach((b) => b.classList.toggle('active', b.dataset.color.toLowerCase() === normColor));
    btnClearHl?.classList.remove('is-hidden');

    if (hl.note) {
      showNotePopup(hl, {
        top: payload.rect.top,
        bottom: payload.rect.bottom,
        left: payload.rect.left + (payload.rect.width || 0) / 2
      });
      return;
    }
    _positionToolbarForRect(payload.rect, true);
  }

  function showNotePopup(hl, anchorRect) {
    if (!notePopup || !noteTextarea) return;
    const NOTE_POPUP_HALF_WIDTH = 150;
    const HEADER_HEIGHT = 52;
    const BOTTOM_BAR_HEIGHT = 40;
    const vw = window.innerWidth || 1280;
    const vh = (window.innerHeight || 900) - BOTTOM_BAR_HEIGHT;

    noteTextarea.value = hl.note || '';
    const flipThreshold = Math.max(NOTE_POPUP_FLIP_THRESHOLD_PX, HEADER_HEIGHT + 175);
    let top = anchorRect.top;
    if (top < flipThreshold) {
      top = anchorRect.bottom != null ? anchorRect.bottom : anchorRect.top + NOTE_POPUP_FLIP_OFFSET_PX;
      top = Math.max(HEADER_HEIGHT + 4, Math.min(vh - 185, top));
      notePopup.classList.add('flip');
    } else {
      top = Math.min(vh - 12, top);
      notePopup.classList.remove('flip');
    }
    const rawLeft = anchorRect.left != null ? anchorRect.left : vw / 2;
    const left = Math.max(NOTE_POPUP_HALF_WIDTH + 12, Math.min(vw - NOTE_POPUP_HALF_WIDTH - 12, rawLeft));
    notePopup.style.top = `${top}px`;
    notePopup.style.left = `${left}px`;
    toolbar?.classList.remove('show');
    notePopup.classList.add('show');
    noteTextarea.focus();
  }

  function _repaintRenderer() {
    if (_renderer && typeof _renderer.setHighlights === 'function') {
      _renderer.setHighlights(highlights);
    }
  }

  function bindDomEvents() {
    colorBtns.forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const color = Utils.sanitizeColor(btn.dataset.color);
        const contextSeq = _contextSeq;
        const bookId = _bookId;
        const renderer = _renderer;

        const hasActiveRecord = Boolean(_activeHighlightId && highlights.some((h) => h.id === _activeHighlightId));
        if (hasActiveRecord) {
          const targetId = _activeHighlightId;
          const rollbackCtx = _beginItemWrite(targetId);
          const idx = highlights.findIndex((h) => h.id === targetId);
          if (idx >= 0) {
            highlights[idx].color = color;
            highlights[idx].updatedAt = Date.now();
            _repaintRenderer();
            await syncHighlightSafely(bookId, targetId, rollbackCtx);
          }
        } else if (_currentSelection) {
          const sel = _currentSelection;
          const id = sel.anchor;
          const rollbackCtx = _beginItemWrite(id);
          const existingIdx = highlights.findIndex((h) => h.id === id);
          if (existingIdx >= 0) {
            highlights[existingIdx].color = color;
            highlights[existingIdx].updatedAt = Date.now();
          } else {
            highlights.push({
              id,
              s: sel.s,
              o: sel.o,
              e: sel.e,
              text: sel.text || '',
              prefix: sel.prefix || '',
              suffix: sel.suffix || '',
              color,
              note: '',
              timestamp: Date.now()
            });
          }
          _repaintRenderer();
          await syncHighlightSafely(bookId, id, rollbackCtx);
          if (!isCurrentContext(contextSeq, bookId, renderer)) return;
          _renderer?.clearNativeSelection?.();
        }
        if (!isCurrentContext(contextSeq, bookId, renderer)) return;
        _pendingSelection = null;
        closeToolbar();
      });
    });

    btnClearHl?.addEventListener('click', handleClearHighlight);
    btnAddNote?.addEventListener('click', handleAddNote);
    btnSaveNote?.addEventListener('click', handleSaveNote);
    btnCancelNote?.addEventListener('click', closeNotePopup);

    noteTextarea?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeNotePopup();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        handleSaveNote();
      }
    });
  }

  async function handleClearHighlight(e) {
    e?.stopPropagation?.();
    if (_activeHighlightId) {
      const targetHl = highlights.find((h) => h.id === _activeHighlightId);
      if (targetHl?.note && String(targetHl.note).trim() && typeof confirm === 'function') {
        if (!confirm('该高亮包含笔记内容，确定要删除高亮及笔记吗？')) {
          return;
        }
      }
      const contextSeq = _contextSeq;
      const bookId = _bookId;
      const renderer = _renderer;
      const activeId = _activeHighlightId;
      const rollbackCtx = _beginItemWrite(activeId);
      highlights = highlights.filter((h) => h.id !== activeId);
      _repaintRenderer();
      await syncHighlightSafely(bookId, activeId, rollbackCtx);
      if (!isCurrentContext(contextSeq, bookId, renderer)) return;
      _activeHighlightId = null;
      _pendingSelection = null;
    }
    closeToolbar();
  }

  function handleAddNote(e) {
    e?.stopPropagation?.();
    const targetId = _activeHighlightId || _currentSelection?.anchor;
    if (!targetId) return;
    const hl = highlights.find((h) => h.id === targetId);
    const anchor = _lastAnchorRect
      ? {
        top: _lastAnchorRect.top,
        bottom: _lastAnchorRect.bottom,
        left: _lastAnchorRect.left + (_lastAnchorRect.width || 0) / 2
      }
      : (() => {
        const tbRect = toolbar.getBoundingClientRect();
        return { top: tbRect.top, bottom: tbRect.bottom, left: tbRect.left + tbRect.width / 2 };
      })();
    showNotePopup(hl || { note: '' }, anchor);
  }

  async function handleSaveNote() {
    const contextSeq = _contextSeq;
    const bookId = _bookId;
    const renderer = _renderer;
    const noteText = noteTextarea.value.trim();
    const targetId = _activeHighlightId || _pendingSelection?.anchor;
    if (!targetId) {
      closeNotePopup();
      return;
    }

    const existingIdx = highlights.findIndex((h) => h.id === targetId);
    const rollbackCtx = _beginItemWrite(targetId);
    if (existingIdx >= 0) {
      const existing = highlights[existingIdx];
      if (!noteText && isNoteOnlyHighlight(existing)) {
        highlights = highlights.filter((h) => h.id !== targetId);
      } else {
        existing.note = noteText;
        existing.updatedAt = Date.now();
      }
      _repaintRenderer();
      await syncHighlightSafely(bookId, targetId, rollbackCtx);
    } else if (noteText && _pendingSelection) {
      const sel = _pendingSelection;
      highlights.push({
        id: targetId,
        s: sel.s,
        o: sel.o,
        e: sel.e,
        text: sel.text || '',
        prefix: sel.prefix || '',
        suffix: sel.suffix || '',
        color: 'transparent',
        note: noteText,
        timestamp: Date.now()
      });
      _repaintRenderer();
      await syncHighlightSafely(bookId, targetId, rollbackCtx);
    }
    if (!isCurrentContext(contextSeq, bookId, renderer)) return;
    _renderer?.clearNativeSelection?.();
    _pendingSelection = null;
    _activeHighlightId = null;
    closeNotePopup();
  }

  function closeToolbar() {
    toolbar?.classList.remove('show');
    _currentSelection = null;
  }

  function closeNotePopup() {
    notePopup?.classList.remove('show');
    if (noteTextarea && typeof noteTextarea.blur === 'function') {
      noteTextarea.blur();
    }
  }

  function closePanels() {
    closeToolbar();
    closeNotePopup();
    _pendingSelection = null;
    _activeHighlightId = null;
    _lastAnchorRect = null;
  }

  function _persistRepairedHighlights(bookId, repairs) {
    if (!Array.isArray(repairs) || repairs.length === 0) return Promise.resolve();
    const contextSeq = _contextSeq;
    const task = async () => {
      if (contextSeq !== _contextSeq || bookId !== _bookId) return;
      const byOldId = new Map();
      for (const repair of repairs) {
        if (repair && repair.oldId) byOldId.set(repair.oldId, repair);
      }
      if (byOldId.size === 0) return;
      const prevLen = highlights.length;
      const memResult = _applyRepairsWithDedup(highlights, byOldId);
      if (!memResult.changed) return;
      highlights = memResult.list;
      _repaintRenderer();

      const epoch = _resolveBookEpoch(bookId);
      try {
        if (byOldId.size === 1 && memResult.list.length === prevLen) {
          const [[oldId, repair]] = byOldId.entries();
          const repairedId = repair.newId || oldId;
          const repairedItem = highlights.find((h) => h.id === repairedId);
          if (repairedItem) {
            await EpubStorage.replaceHighlightId(bookId, oldId, repairedItem, epoch);
            if (contextSeq !== _contextSeq) return;
            return;
          }
        }
        await EpubStorage.updateHighlights(bookId, (current) => {
          return _applyRepairsWithDedup(current, byOldId).list;
        }, epoch);
      } catch (e) {
        console.warn('[Highlights] persist repaired highlight anchors failed:', e);
      }
    };
    return _writeQueue.enqueue(task);
  }

  async function setBookDetails(bookId, renderer, bookEpoch = '', initialHighlights = null, signal = null) {
    if (!signal) _abortMount();
    _itemWriteSeq.clear();
    const contextSeq = ++_contextSeq;
    _bookId = bookId || '';
    _bookEpoch = bookEpoch || '';
    _renderer = renderer || null;
    _currentSelection = null;
    _pendingSelection = null;
    _activeHighlightId = null;
    highlights = [];

    if (!bookId || !renderer) return;

    // 先绑定选区与弹层订阅，避免 getHighlights 加载空窗期划词无响应。
    if (typeof renderer.on === 'function') {
      let activeSignal = signal;
      if (!activeSignal && typeof AbortController === 'function') {
        _mountAbort = new AbortController();
        activeSignal = _mountAbort.signal;
      }
      const sigOpt = activeSignal ? { signal: activeSignal } : undefined;
      renderer.on('selected', (sel) => {
        if (isCurrentContext(contextSeq, bookId, renderer)) handleSelection(sel);
      }, sigOpt);
      renderer.on('highlight-click', (payload) => {
        if (isCurrentContext(contextSeq, bookId, renderer)) handleHighlightClick(payload);
      }, sigOpt);
      renderer.on('blank-click', () => {
        if (isCurrentContext(contextSeq, bookId, renderer)) closePanels();
      }, sigOpt);
      renderer.on('relocated', () => {
        if (isCurrentContext(contextSeq, bookId, renderer)) closePanels();
      }, sigOpt);
      renderer.on('scroll-activity', () => {
        if (isCurrentContext(contextSeq, bookId, renderer)) closePanels();
      }, sigOpt);
      renderer.on('highlights-repaired', (repairs) => {
        if (isCurrentContext(contextSeq, bookId, renderer)) {
          _persistRepairedHighlights(bookId, repairs).catch((err) => {
            console.warn('[Highlights] repaired highlight sync failed:', err);
          });
        }
      }, sigOpt);
    }

    let loaded = [];
    if (Array.isArray(initialHighlights)) {
      loaded = initialHighlights;
    } else {
      try {
        loaded = await EpubStorage.getHighlights(bookId) || [];
      } catch (e) {
        console.warn('[Highlights] load highlights failed:', e);
      }
    }
    if (!isCurrentContext(contextSeq, bookId, renderer)) return;

    const merged = loaded.map((h) => ({
      ...h,
      color: h.color === 'transparent' ? 'transparent' : Utils.resolveDisplayColor(h.color)
    }));
    // 合并加载期间用户新建的本地高亮，避免异步读取覆盖空窗期操作。
    for (const local of highlights) {
      const localId = local.id;
      if (!merged.some((h) => h.id === localId)) merged.push(local);
    }
    highlights = merged;
    _repaintRenderer();
  }

  function setBookEpoch(bookEpoch = '', bookId = '') {
    if (!bookId || bookId === _bookId) {
      _bookEpoch = bookEpoch || '';
    }
  }

  function mount(context) {
    init();
    _abortMount();
    if (!context) return;
    _getBookEpoch = typeof context.getBookEpoch === 'function' ? context.getBookEpoch : null;
    const initialEpoch = context.bookEpoch || (_getBookEpoch ? _getBookEpoch() : '') || '';
    const activeSignal = context.signal || (typeof AbortController === 'function' ? (_mountAbort = new AbortController()).signal : null);
    setBookDetails(context.bookId, context.renderer, initialEpoch, context.initialHighlights, activeSignal);
    EpubStorage.subscribeSync((msg) => {
      if (!msg) return;
      const shouldReload = msg.type === 'backup-restored' ||
        (msg.type === 'highlights' && (msg.bookId === '*' || (msg.bookId && msg.bookId === _bookId)));
      if (shouldReload) {
        _reloadHighlightsFromStorage().catch((err) => {
          console.warn('[Highlights] cross-tab sync failed:', err);
        });
      }
    }, activeSignal ? { signal: activeSignal } : undefined);
  }

  function _reloadHighlightsFromStorage() {
    const contextSeq = _contextSeq;
    const bookId = _bookId;
    const renderer = _renderer;
    if (!bookId || !renderer) return Promise.resolve();
    const task = async () => {
      if (!isCurrentContext(contextSeq, bookId, renderer)) return;
      const loaded = await EpubStorage.getHighlights(bookId) || [];
      if (!isCurrentContext(contextSeq, bookId, renderer)) return;
      highlights = loaded.map((h) => ({
        ...h,
        color: h.color === 'transparent' ? 'transparent' : Utils.resolveDisplayColor(h.color)
      }));
      _repaintRenderer();
    };
    return _writeQueue.enqueue(task);
  }

  function unmount() {
    _contextSeq++;
    _itemWriteSeq.clear();
    _abortMount();
    _bookId = '';
    _bookEpoch = '';
    _getBookEpoch = null;
    _renderer = null;
    highlights = [];
    closePanels();
    if (_isMouseDownBound) {
      window.removeEventListener('mousedown', _onWindowMouseDown);
      _isMouseDownBound = false;
    }
  }

  const Highlights = {
    init,
    mount,
    unmount,
    setBookDetails,
    setBookEpoch,
    closePanels,
    getHighlights: () => highlights.slice()
  };

  window.Highlights = Highlights;
})();
