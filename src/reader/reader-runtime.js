/**
 * reader-runtime.js — 原生 EPUB 引擎生命周期与核心阅读行为
 *
 * 职责：
 *   - 状态容器（createReaderState / resetReadingSession）与纯辅助函数
 *   - openBook：队列化加载、旧锚点惰性迁移、EpubBook / EpubRenderer 装配、位置恢复
 *   - loadFileByBookId：IndexedDB 缓存读取与代次防复活
 *   - next / prev / navigateTo / displayPercentage：统一 navLock 串行导航
 *   - setLayout：原位切换分页 / 滚动布局，异常自动回滚
 */
(function () {
  'use strict';

  const CONTENT_UNIT_VERSION        = 1;
  const POST_OPEN_FOCUS_DELAY_MS    = 300;
  const NAV_HISTORY_MAX             = 50;
  const NAV_HISTORY_MIN_OFFSET_DELTA = 80;
  const NAV_HISTORY_BURST_MS        = 2000;
  const PHASE_TRANSITIONS = Object.freeze({
    idle: new Set(['idle', 'opening', 'error']),
    opening: new Set(['opening', 'ready', 'idle', 'error']),
    ready: new Set(['ready', 'switching-layout', 'opening', 'idle', 'error']),
    'switching-layout': new Set(['switching-layout', 'ready', 'opening', 'idle', 'error']),
    error: new Set(['error', 'idle', 'opening'])
  });

  // ── State & Pure Helpers (absorbed from former reader-state.js) ──────────

  function createReaderState() {
    const state = {
      book: null,
      renderer: null,
      currentBookId: '',
      currentFileName: '',
      bookEpoch: '',
      phase: 'idle',
      isRestoringPosition: false,
      currentStableAnchor: null,
      currentStableObservedAt: null,
      isResizing: false,
      navLock: false,
      activeReadingSeconds: 0,
      pendingReadingSeconds: 0,
      lastReadingTimeSave: null,
      lastPositionSave: null,
      sessionStart: null,
      lastProgress: 0,
      lastPercent: 0,
      cachedSpeed: null,
      contentUnitStatus: 'idle',
      isScrubbing: false,
      prefs: Utils.normalizePreferences({})
    };
    Object.defineProperties(state, {
      isBookLoaded: {
        get() { return this.phase === 'ready' || this.phase === 'switching-layout'; },
        enumerable: true,
        configurable: true
      },
      isLayoutStable: {
        get() { return this.phase === 'ready'; },
        enumerable: true,
        configurable: true
      }
    });
    return state;
  }

  function resetReadingSession(state) {
    if (!state) return;
    state.bookEpoch = '';
    state.isRestoringPosition = false;
    state.currentStableAnchor = null;
    state.currentStableObservedAt = null;
    state.isResizing = false;
    state.isScrubbing = false;
    state.activeReadingSeconds = 0;
    state.pendingReadingSeconds = 0;
    state.lastReadingTimeSave = null;
    state.lastPositionSave = null;
    state.sessionStart = null;
    state.lastProgress = 0;
    state.lastPercent = 0;
    state.cachedSpeed = null;
    state.contentUnitStatus = 'idle';
  }

  function resolveTargetToNative(_book, target) {
    if (!target) return null;
    const hasAnchorParser = typeof EpubAnchor !== 'undefined' && typeof EpubAnchor.parse === 'function';
    const cleanedAnchorTarget = typeof target === 'string' ? target.replace(/#\d+$/, '') : target;
    if (hasAnchorParser && EpubAnchor.parse(cleanedAnchorTarget)) return cleanedAnchorTarget;
    return target;
  }

  // ── Runtime Factory ───────────────────────────────────────────────────────

  function createReaderRuntime(deps) {
    const { state, ui, persistence, moduleLifecycle, featureHooks = {} } = deps;
    const _hooks = featureHooks || {};
    let navigationSeq = 0;
    let navQueue = Promise.resolve();
    let layoutSeq = 0;
    let openSessionSeq = 0;
    let isMounted = true;
    let openBookQueue = Promise.resolve();
    let openPendingCount = 0;
    let appliedLayout = null;
    let bookAbort = null;
    let lifecycleAbort = new AbortController();
    let backStack = [];
    let forwardStack = [];
    let lastJumpArrivedAt = 0;
    let _reconcilePromise = null;

    function _setPhase(next, reason = '') {
      const prev = state.phase || 'idle';
      const allowed = PHASE_TRANSITIONS[prev];
      if (!allowed || !allowed.has(next)) {
        console.warn(`[Runtime] unexpected phase transition: ${prev} -> ${next}${reason ? ` (${reason})` : ''}`);
      }
      state.phase = next;
    }

    function _notifyHistoryState() {
      ui.updateHistoryButtons?.({
        canGoBack: backStack.length > 0,
        canGoForward: forwardStack.length > 0
      });
    }

    function _resetNavHistory() {
      backStack = [];
      forwardStack = [];
      lastJumpArrivedAt = 0;
      _notifyHistoryState();
    }

    function _captureHistoryPoint() {
      const loc = typeof state.renderer?.getCurrentLocation === 'function'
        ? state.renderer.getCurrentLocation()
        : null;
      if (!loc || !loc.anchor) return null;
      return {
        anchor: loc.anchor,
        spineIndex: Number.isInteger(loc.spineIndex) ? loc.spineIndex : 0,
        offset: Number.isFinite(loc.offset) ? loc.offset : 0
      };
    }

    function _isSignificantMove(fromPt, toPt) {
      if (!fromPt || !toPt || !fromPt.anchor || !toPt.anchor) return false;
      if (fromPt.anchor === toPt.anchor) return false;
      if (fromPt.spineIndex !== toPt.spineIndex) return true;
      return Math.abs(fromPt.offset - toPt.offset) >= NAV_HISTORY_MIN_OFFSET_DELTA;
    }

    function _pushHistoryOrigin(origin) {
      if (!origin || !origin.anchor) return;
      const now = Date.now();
      if (backStack.length > 0 && lastJumpArrivedAt > 0 && (now - lastJumpArrivedAt) < NAV_HISTORY_BURST_MS) {
        forwardStack = [];
        lastJumpArrivedAt = now;
        _notifyHistoryState();
        return;
      }
      if (backStack.length === 0 || backStack[backStack.length - 1].anchor !== origin.anchor) {
        backStack.push(origin);
        if (backStack.length > NAV_HISTORY_MAX) backStack.shift();
      }
      forwardStack = [];
      lastJumpArrivedAt = now;
      _notifyHistoryState();
    }

    function _createAbortError(message) {
      const error = new Error(message);
      error.name = 'AbortError';
      return error;
    }

    function _assertOpenActive(openSignal) {
      if (!isMounted || openSignal?.aborted) {
        throw _createAbortError('Reader runtime lifecycle ended while opening a book');
      }
    }

    function _bumpLifecycle() {
      if (lifecycleAbort && !lifecycleAbort.signal.aborted) {
        try {
          lifecycleAbort.abort(_createAbortError('Reader runtime lifecycle ended while opening a book'));
        } catch (err) {
          console.warn('[Runtime] lifecycle abort failed:', err);
        }
      }
      lifecycleAbort = new AbortController();
    }

    function _runWithLifecycleAbort(promise, openSignal, onAbortCleanup = null) {
      if (!promise || typeof promise.then !== 'function') {
        _assertOpenActive(openSignal);
        return Promise.resolve(promise);
      }
      if (!isMounted || openSignal?.aborted) {
        if (typeof onAbortCleanup === 'function') {
          try { onAbortCleanup(); } catch (err) { console.warn('[Runtime] abort cleanup failed:', err); }
        }
        promise.catch((err) => {
          if (isMounted && !openSignal?.aborted) console.warn('[Runtime] discarded open promise failed:', err);
        });
        return Promise.reject(_createAbortError('Reader runtime lifecycle ended while opening a book'));
      }
      let settled = false;
      let onAbort = null;
      const safePromise = promise.then(
        (val) => { settled = true; return val; },
        (err) => {
          const wasAborted = !isMounted || Boolean(openSignal?.aborted);
          settled = true;
          if (wasAborted) {
            return undefined;
          }
          throw err;
        }
      );
      const abortPromise = new Promise((_resolve, reject) => {
        onAbort = () => {
          if (!settled && typeof onAbortCleanup === 'function') {
            try { onAbortCleanup(); } catch (err) { console.warn('[Runtime] abort cleanup failed:', err); }
          }
          reject(_createAbortError('Reader runtime lifecycle ended while opening a book'));
        };
        openSignal.addEventListener('abort', onAbort, { once: true });
      });
      return Promise.race([safePromise, abortPromise]).finally(() => {
        settled = true;
        if (onAbort && openSignal) openSignal.removeEventListener('abort', onAbort);
      });
    }

    async function _attemptStorage(label, operation, fallback) {
      try {
        return await operation();
      } catch (e) {
        console.warn(`[Runtime] ${label} failed, using fallback:`, e);
        return fallback;
      }
    }

    function normalizeBookData(data) {
      if (!data) return data;
      if (data instanceof ArrayBuffer || data instanceof Blob) return data;
      if (ArrayBuffer.isView(data)) {
        return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      }
      return data;
    }

    function _destroyActiveBookResources() {
      if (typeof ui.cancelReflow === 'function') ui.cancelReflow();
      appliedLayout = null;
      if (bookAbort) {
        try { bookAbort.abort(); } catch (e) { console.warn('[Runtime] bookAbort failed:', e); }
        bookAbort = null;
      }
      try {
        moduleLifecycle.unmount();
      } catch (e) {
        console.warn('[Runtime] module unmount failed:', e);
      }
      if (state.renderer && typeof state.renderer.destroy === 'function') {
        try { state.renderer.destroy(); } catch (e) { console.warn('[Runtime] renderer destroy failed:', e); }
      }
      if (state.book && typeof state.book.destroy === 'function') {
        try { state.book.destroy(); } catch (e) { console.warn('[Runtime] book destroy failed:', e); }
      }
    }

    function _clearActiveBookState() {
      if (persistence && typeof persistence.stopReadingTimer === 'function') {
        persistence.stopReadingTimer(true);
      }
      if (persistence && typeof persistence.clearTimers === 'function') {
        persistence.clearTimers();
      }
      if (persistence && typeof persistence.clearAnchorCache === 'function') {
        persistence.clearAnchorCache();
      }
      _destroyActiveBookResources();

      state.book = null;
      state.renderer = null;
      state.currentBookId = '';
      state.currentFileName = '';
      _setPhase('idle', 'clear-active');
      state.navLock = false;
      _resetNavHistory();
      resetReadingSession(state);
    }

    async function _teardownActiveBookForReplacement() {
      navigationSeq++;
      if (!state.book && !state.renderer) {
        persistence?.clearTimers?.();
        state.currentBookId = '';
        state.currentFileName = '';
        _setPhase('idle', 'teardown-empty');
        state.navLock = false;
        appliedLayout = null;
        _resetNavHistory();
        resetReadingSession(state);
        return;
      }

      const oldBookId = state.currentBookId;
      const shouldFlushSession = !!(oldBookId && state.isBookLoaded);

      if (shouldFlushSession) {
        try {
          if (typeof persistence.flushSessionBundle === 'function') {
            await persistence.flushSessionBundle(oldBookId);
          }
        } catch (e) {
          console.warn('[Runtime] teardown flush failed:', e);
        }
      }

      _clearActiveBookState();
    }

    function _resolveInitialTarget(book, targetArg, savedPos) {
      const rawTarget = targetArg || savedPos?.anchor || null;
      if (!rawTarget) return null;
      return resolveTargetToNative(book, rawTarget);
    }

    async function _initializeBook(fileData, bookId, fileName, targetCfi, openStartedAt, openSignal, preflightData) {
      _assertOpenActive(openSignal);
      if (typeof ui.setReaderVisible === 'function') ui.setReaderVisible(true);
      if (typeof ui.setReaderDimmed === 'function') ui.setReaderDimmed(true);
      if (typeof ui.clearReaderError === 'function') ui.clearReaderError();

      state.currentBookId   = bookId;
      state.currentFileName = fileName || '';
      _setPhase('opening', 'init-book');
      state.navLock         = false;
      appliedLayout         = null;

      const { nativeBook, prefs, meta, renderer: preflightRenderer } = preflightData;
      const container = typeof ui.getViewerContainer === 'function'
        ? ui.getViewerContainer()
        : (typeof document !== 'undefined' ? document.getElementById('epub-viewer') : null);
      const renderer = preflightRenderer || EpubRenderer.create(container);
      state.renderer = renderer;
      const iframeReadyPromise = preflightRenderer
        ? Promise.resolve()
        : (typeof renderer.mount === 'function' ? renderer.mount() : Promise.resolve());
      if (typeof iframeReadyPromise?.catch === 'function') {
        iframeReadyPromise.catch((err) => {
          console.warn('[Runtime] renderer mount failed:', err);
        });
      }

      state.prefs = { ...state.prefs, ...(prefs || {}) };
      ui.syncPrefsToControls();

      state.bookEpoch = (meta && typeof meta.epoch === 'string') ? meta.epoch : '';
      state.activeReadingSeconds = (meta && meta.time) ? meta.time : 0;
      state.pendingReadingSeconds = 0;
      state.lastReadingTimeSave = null;
      state.cachedSpeed = (meta && meta.speed)
        ? meta.speed
        : {
          contentUnitCount: null,
          contentUnitVersion: 0
        };
      state.contentUnitStatus = (
        state.cachedSpeed &&
        state.cachedSpeed.contentUnitVersion === CONTENT_UNIT_VERSION &&
        Number.isFinite(state.cachedSpeed.contentUnitCount) &&
        state.cachedSpeed.contentUnitCount > 0
      ) ? 'ready' : 'idle';

      await _runWithLifecycleAbort(iframeReadyPromise, openSignal);
      _assertOpenActive(openSignal);
      state.book = nativeBook;

      ui.setBookTitle(nativeBook.metadata?.title || state.currentFileName);
      const identity = {
        title: nativeBook.metadata?.title || '',
        author: nativeBook.metadata?.author || '',
        ...(nativeBook.metadata?.writingMode ? { writingMode: nativeBook.metadata.writingMode } : {})
      };
      const recordOpenedPromise = EpubStorage.recordBookOpened(bookId, identity, state.bookEpoch || undefined);
      recordOpenedPromise.then((storedMeta) => {
        if (storedMeta?.epoch && state.currentBookId === bookId && !state.bookEpoch) {
          state.bookEpoch = storedMeta.epoch;
        }
      }).catch((err) => {
        console.warn('[Runtime] store book identity failed:', err);
      });

      const openedLayout = state.prefs.layout === 'scrolled' ? 'scrolled' : 'paginated';
      const themeColors = typeof ui.getActiveThemeColors === 'function'
        ? ui.getActiveThemeColors(state.prefs.theme)
        : { bg: '#ffffff', color: '#2d2d2d' };

      let rendererDestroyedOnAbort = false;
      const destroyRendererOnAbort = () => {
        if (rendererDestroyedOnAbort) return;
        rendererDestroyedOnAbort = true;
        if (renderer && typeof renderer.destroy === 'function') {
          try { renderer.destroy(); } catch (err) { console.warn('[Runtime] abort renderer destroy failed:', err); }
        }
        if (state.renderer === renderer) state.renderer = null;
      };

      await _runWithLifecycleAbort(renderer.loadBook(nativeBook, {
        layout: openedLayout,
        spread: state.prefs.spread || 'auto',
        typography: {
          fontSize: state.prefs.fontSize,
          lineHeight: state.prefs.lineHeight,
          fontFamily: state.prefs.fontFamily,
          paragraphIndent: state.prefs.paragraphIndent !== false,
          readingWidth: state.prefs.readingWidth || 'medium'
        },
        themeVars: themeColors
      }), openSignal, destroyRendererOnAbort);
      _assertOpenActive(openSignal);

      bookAbort = typeof AbortController === 'function' ? new AbortController() : null;
      const bookSigOpt = bookAbort ? { signal: bookAbort.signal } : undefined;

      renderer.on('relocated', (loc) => persistence.onRelocated(loc), bookSigOpt);
      renderer.on('link-click', (payload) => {
        const { href, sourceSpineIndex } = payload || {};
        if (_hooks.tryHandleLinkClick?.(payload)) {
          return;
        }
        if (!href) return;
        const baseZip = Number.isInteger(sourceSpineIndex) && state.book?.spine?.[sourceSpineIndex]?.zipPath
          ? state.book.spine[sourceSpineIndex].zipPath
          : '';
        if (baseZip && typeof state.book?.resolveHref === 'function') {
          const resolved = state.book.resolveHref(baseZip, href);
          if (resolved && resolved.spineIndex >= 0) {
            navigateTo({ spineIndex: resolved.spineIndex, fragment: resolved.fragment });
            return;
          }
        }
        navigateTo(href);
      }, bookSigOpt);
      renderer.on('keydown', (e) => {
        if (typeof persistence.recordUserActivity === 'function') persistence.recordUserActivity();
        else persistence.ensureReadingTimer?.();
        if (typeof ui.handleKeyNav === 'function') ui.handleKeyNav(e);
      }, bookSigOpt);
      renderer.on('wheel', (payload = {}) => {
        if (typeof persistence.recordUserActivity === 'function') persistence.recordUserActivity();
        else persistence.ensureReadingTimer?.();
        if (typeof ui.handleWheelNav === 'function') {
          ui.handleWheelNav(payload);
        } else if (state.prefs.layout !== 'scrolled') {
          const absX = Math.abs(payload.deltaX || 0);
          const absY = Math.abs(payload.deltaY || 0);
          if (Math.max(absX, absY) >= 8) {
            const isVert = state.book?.metadata?.writingMode === 'vertical-rl';
            const forward = absY >= absX ? (payload.deltaY || 0) > 0 : (isVert ? (payload.deltaX || 0) < 0 : (payload.deltaX || 0) > 0);
            if (forward) next(); else prev();
          }
        }
      }, bookSigOpt);
      renderer.on('blank-click', () => {
        if (typeof persistence.recordUserActivity === 'function') persistence.recordUserActivity();
        else persistence.ensureReadingTimer?.();
        if (typeof ui.hasAnyPanelOpen === 'function' && ui.hasAnyPanelOpen()) {
          ui.closeAllPanels?.();
        }
      }, bookSigOpt);
      renderer.on('selected', () => {
        if (typeof persistence.recordUserActivity === 'function') persistence.recordUserActivity();
        else persistence.ensureReadingTimer?.();
      }, bookSigOpt);
      renderer.on('scroll-activity', () => {
        if (typeof persistence.recordUserActivity === 'function') persistence.recordUserActivity();
        else persistence.ensureReadingTimer?.();
      }, bookSigOpt);
      renderer.on('external-link-click', ({ href } = {}) => {
        if (typeof href !== 'string') return;
        const trimmed = href.trim();
        if (/^(?:https?:|mailto:)/i.test(trimmed) && typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(trimmed, '_blank', 'noopener,noreferrer');
        }
      }, bookSigOpt);

      moduleLifecycle.mount({
        book: state.book,
        renderer: state.renderer,
        bookId: state.currentBookId,
        bookEpoch: state.bookEpoch,
        getBookEpoch: () => state.bookEpoch,
        initialHighlights: Array.isArray(preflightData?.initialHighlights) ? preflightData.initialHighlights : null,
        initialBookmarks: Array.isArray(preflightData?.initialBookmarks) ? preflightData.initialBookmarks : null,
        navigate: navigateTo,
        panelController: ui,
        signal: bookAbort ? bookAbort.signal : null
      });

      const savedPos = meta && meta.pos ? meta.pos : null;
      if (savedPos && Number.isFinite(savedPos.percentage)) {
        ui.updateProgress(Math.round(savedPos.percentage * 10) / 10);
      }

      const initialTarget = _resolveInitialTarget(nativeBook, targetCfi, savedPos);
      _assertOpenActive(openSignal);

      let openAborted = false;
      let openFailed = false;
      state.isRestoringPosition = true;
      try {
        let displayed = false;
        try {
          const dispRes = await _runWithLifecycleAbort(renderer.display(initialTarget), openSignal, destroyRendererOnAbort);
          displayed = dispRes !== false;
        } catch (dispErr) {
          if (dispErr?.name === 'AbortError' || openSignal?.aborted || !initialTarget) throw dispErr;
          console.warn('[Runtime] initial display target failed, fallback to start:', initialTarget, dispErr);
          displayed = (await _runWithLifecycleAbort(renderer.display(null), openSignal, destroyRendererOnAbort)) !== false;
        }
        if (!displayed && initialTarget && !openSignal?.aborted) {
          console.warn('[Runtime] initial display target returned false, fallback to start:', initialTarget);
          await _runWithLifecycleAbort(renderer.display(null), openSignal, destroyRendererOnAbort);
        }
        _assertOpenActive(openSignal);
        if (targetCfi && typeof window !== 'undefined' && window.history && typeof window.history.replaceState === 'function' && window.location) {
          try {
            const url = new URL(window.location.search || '', 'http://localhost');
            if (url.searchParams.has('target')) {
              url.searchParams.delete('target');
              const nextSearch = url.searchParams.toString();
              const nextUrl = `${window.location.pathname || ''}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash || ''}`;
              window.history.replaceState(null, '', nextUrl);
            }
          } catch (urlErr) {
            console.warn('[Runtime] strip url target param failed:', urlErr);
          }
        }
      } catch (openErr) {
        if (openErr?.name === 'AbortError') openAborted = true;
        else openFailed = true;
        throw openErr;
      } finally {
        if (!openAborted && !openFailed && isMounted && !openSignal?.aborted) {
          _setPhase('ready', 'open-settled');
          const settledLoc = typeof renderer.getCurrentLocation === 'function'
            ? renderer.getCurrentLocation()
            : null;
          if (settledLoc && settledLoc.anchor) {
            state.currentStableAnchor = settledLoc.anchor;
            const restoredObs = Number(savedPos?.observedAt ?? savedPos?.timestamp);
            state.currentStableObservedAt = (Number.isFinite(restoredObs) && restoredObs >= 0) ? restoredObs : 0;
            const p = Number.isFinite(settledLoc.percentage)
              ? Math.min(1, Math.max(0, settledLoc.percentage / 100))
              : 0;
            state.lastProgress = p;
            state.lastPercent = Math.round(p * 1000) / 10;
            state.sessionStart = {
              spineIndex: Number.isInteger(settledLoc.spineIndex) ? settledLoc.spineIndex : 0,
              offset: Number.isFinite(settledLoc.offset) ? settledLoc.offset : 0,
              progress: p,
              timestamp: Date.now(),
              activeSeconds: 0,
              carriedUnits: 0
            };
            // 在 isRestoringPosition = true 期间同步章节标题、TOC 高亮和书签按钮状态，避免多写一次 storage
            persistence.onRelocated({ ...settledLoc, turnType: 'init' });
          }
        } else if (openFailed) {
          _setPhase('error', 'open-failed');
        } else if (openAborted) {
          _setPhase('idle', 'open-aborted');
        }
        state.isRestoringPosition = false;
      }

      console.info('[Runtime] open_to_first_render(ms):', Date.now() - openStartedAt);

      ui.showLoading(false);
      if (typeof ui.setReaderDimmed === 'function') ui.setReaderDimmed(false);
      appliedLayout = openedLayout;
      persistence.startReadingTimer();

      setTimeout(() => {
        if (!isMounted || state.book !== nativeBook || state.renderer !== renderer) return;
        ui.ensureFocus();
      }, POST_OPEN_FOCUS_DELAY_MS);

      // 延迟封面提取至首屏渲染完成后，避免与首章解压/布局争抢关键路径
      (async () => {
        try {
          if (!isMounted || state.book !== nativeBook || state.currentBookId !== bookId) return;
          if (await EpubStorage.getCover(bookId)) return;
          if (!isMounted || state.book !== nativeBook || state.currentBookId !== bookId) return;
          const blob = await nativeBook.getCoverBlob();
          if (blob && isMounted && state.currentBookId === bookId) {
            const coverToSave = typeof Utils !== 'undefined' && typeof Utils.compressCoverBlob === 'function'
              ? await Utils.compressCoverBlob(blob)
              : blob;
            if (isMounted && state.currentBookId === bookId) {
              await EpubStorage.saveCover(bookId, coverToSave, state.bookEpoch || undefined);
            }
          }
        } catch (err) {
          console.warn('[Runtime] cover extraction failed:', err);
        }
      })();

      if (preflightData.unitsHydrated) {
        state.contentUnitStatus = 'ready';
        persistence.updateReadingStats?.();
      } else {
        const computeUnitsFn = typeof nativeBook.computeReadingUnitsOnly === 'function'
          ? () => nativeBook.computeReadingUnitsOnly()
          : null;
        if (computeUnitsFn) {
          computeUnitsFn().then((res) => {
            if (!isMounted || state.book !== nativeBook || state.currentBookId !== bookId) return;
            if (res && Number.isFinite(res.totalUnits) && res.totalUnits >= 0) {
              state.contentUnitStatus = 'ready';
              const speedPatch = {
                contentUnitCount: res.totalUnits,
                contentUnitVersion: CONTENT_UNIT_VERSION,
                ...(Array.isArray(res.chapterUnits) ? { chapterUnits: res.chapterUnits } : {})
              };
              state.cachedSpeed = {
                ...(state.cachedSpeed || {}),
                ...speedPatch
              };
              EpubStorage.saveReadingSpeed(
                bookId,
                speedPatch,
                state.bookEpoch || undefined
              ).catch((err) => console.warn('[Runtime] saveReadingSpeed failed:', err));
              persistence.updateReadingStats?.();
            }
          }).catch((err) => {
            console.warn('[Runtime] computeReadingUnitsOnly failed:', err);
            if (!isMounted || state.book !== nativeBook || state.currentBookId !== bookId) return;
            state.contentUnitStatus = 'failed';
            persistence.updateReadingStats?.();
          });
        }
      }
    }

    async function _openBook(fileData, bookId, fileName, targetCfi, openSignal, options = null) {
      const openStartedAt = Date.now();
      _assertOpenActive(openSignal);

      const hasActiveBook = Boolean(state.book || state.renderer);
      let preflightRenderer = null;
      let preflightMountPromise = Promise.resolve();
      if (!hasActiveBook && typeof EpubRenderer !== 'undefined' && typeof EpubRenderer.create === 'function') {
        const container = typeof ui.getViewerContainer === 'function'
          ? ui.getViewerContainer()
          : (typeof document !== 'undefined' ? document.getElementById('epub-viewer') : null);
        preflightRenderer = EpubRenderer.create(container);
        preflightMountPromise = typeof preflightRenderer.mount === 'function'
          ? preflightRenderer.mount()
          : Promise.resolve();
        if (typeof preflightMountPromise?.catch === 'function') {
          preflightMountPromise.catch((err) => {
            console.warn('[Runtime] preflight renderer mount failed:', err);
          });
        }
      }

      const prefetchedBundle = options?.prefetchedBundle || null;
      const openBundlePromise = prefetchedBundle
        ? Promise.resolve(prefetchedBundle)
        : _attemptStorage('load book open bundle', () => EpubStorage.getBookOpenBundle(bookId), null);
      const prefsPromise = openBundlePromise.then((b) => (b && b.prefs ? b.prefs : _attemptStorage('load preferences', () => EpubStorage.getPreferences(), null)));
      const metaPromise = openBundlePromise.then((b) => (b ? b.meta : _attemptStorage('load book metadata', () => EpubStorage.getBookMeta(bookId), null)));
      const normalizedData = normalizeBookData(fileData);
      const rawOpenPromise = EpubBook.open(normalizedData, { deferWritingModeDetect: true });
      const bookOpenPromise = Promise.resolve(rawOpenPromise).then((bk) => {
        if (bk && (!isMounted || openSignal?.aborted)) {
          try { bk.destroy?.(); } catch (err) { console.warn('[Runtime] destroy orphaned book failed:', err); }
        }
        return bk;
      });
      bookOpenPromise.catch((err) => {
        console.warn('[Runtime] openBook preflight failed:', err);
      });

      let prefs;
      let meta;
      let nativeBook;
      let openBundle;
      let unitsHydrated = false;
      try {
        [prefs, meta, nativeBook, , openBundle] = await _runWithLifecycleAbort(
          Promise.all([prefsPromise, metaPromise, bookOpenPromise, preflightMountPromise, openBundlePromise]),
          openSignal
        );
        _assertOpenActive(openSignal);
        if (typeof nativeBook?.ensureWritingMode === 'function') {
          await _runWithLifecycleAbort(
            Promise.resolve(nativeBook.ensureWritingMode(meta?.writingMode)),
            openSignal
          );
          _assertOpenActive(openSignal);
        }
        const cachedUnits = meta?.speed?.chapterUnits;
        const hasValidCachedUnits = meta?.speed?.contentUnitVersion === CONTENT_UNIT_VERSION &&
          Array.isArray(cachedUnits) &&
          Array.isArray(nativeBook?.spine) &&
          cachedUnits.length === nativeBook.spine.length &&
          cachedUnits.length > 0;
        if (hasValidCachedUnits && typeof nativeBook?.hydrateCachedUnits === 'function') {
          unitsHydrated = Boolean(nativeBook.hydrateCachedUnits(cachedUnits));
        }
      } catch (preflightErr) {
        if (preflightRenderer) {
          try { preflightRenderer.destroy?.(); } catch (destroyErr) { console.warn('[Runtime] destroy preflight renderer failed:', destroyErr); }
        }
        if (nativeBook && state.book !== nativeBook) {
          try { nativeBook.destroy?.(); } catch (destroyErr) { console.warn('[Runtime] destroy preflight book failed:', destroyErr); }
        }
        throw preflightErr;
      }

      layoutSeq++;
      await _teardownActiveBookForReplacement();
      try {
        _assertOpenActive(openSignal);
        return await _initializeBook(
          fileData,
          bookId,
          fileName,
          targetCfi,
          openStartedAt,
          openSignal,
          {
            nativeBook,
            prefs,
            meta,
            renderer: preflightRenderer,
            unitsHydrated,
            initialHighlights: openBundle?.highlights || null,
            initialBookmarks: openBundle?.bookmarks || null
          }
        );
      } catch (error) {
        if (preflightRenderer && state.renderer !== preflightRenderer) {
          try { preflightRenderer.destroy?.(); } catch (destroyErr) { console.warn('[Runtime] destroy preflight renderer failed:', destroyErr); }
        }
        if (nativeBook && state.book !== nativeBook) {
          try { nativeBook.destroy?.(); } catch (destroyErr) { console.warn('[Runtime] destroy preflight book failed:', destroyErr); }
        }
        layoutSeq++;
        await _teardownActiveBookForReplacement();
        throw error;
      }
    }

    function openBook(fileData, bookId, fileName, targetCfi = null, options = null) {
      const openSignal = lifecycleAbort.signal;
      openPendingCount++;
      const task = openBookQueue.then(() => {
        _assertOpenActive(openSignal);
        return _openBook(fileData, bookId, fileName, targetCfi, openSignal, options);
      });
      openBookQueue = task.catch((e) => {
        console.warn('[Runtime] previous open task failed:', e);
      });
      return task.finally(() => {
        openPendingCount = Math.max(0, openPendingCount - 1);
      });
    }

    function hasPendingOpen() {
      return openPendingCount > 0;
    }

    function cancelPendingLoad() {
      openSessionSeq++;
      _bumpLifecycle();
      if (isMounted) {
        _visBoundSignal = null;
        _bindVisibilityReconcile();
      }
    }

    async function loadFileByBookId(bookId, options = {}) {
      const { targetCfi = null } = options;
      const sessionSeq = ++openSessionSeq;
      const loadSignal = lifecycleAbort.signal;
      try {
        ui.showLoading(true);
        const bundle = await EpubStorage.getBookOpenBundle(bookId, {
          includeFile: true,
          onPreferences(prefs) {
            if (sessionSeq === openSessionSeq && prefs && typeof prefs === 'object') {
              state.prefs = { ...state.prefs, ...prefs };
              if (!state.currentBookId) ui.syncPrefsToControls();
            }
          }
        });
        if (sessionSeq !== openSessionSeq) return;
        _assertOpenActive(loadSignal);
        const record = bundle?.file || null;
        const meta = bundle ? bundle.meta : undefined;
        if (!record || !record.data) {
          ui.showLoading(false);
          if (meta === null) {
            ui.showLoadError('该书籍已从书架移除。如需继续阅读，请重新导入 EPUB 文件。');
          } else if (meta && meta.hasFile === false) {
            ui.showLoadError('该书籍本地缓存已被自动清理，请通过"打开文件"重新导入以恢复进度和笔记。');
          } else {
            ui.showLoadError('该书籍缓存不存在或已被自动清理，请通过"打开文件"重新导入。');
          }
          return;
        }
        const fileName = record.filename || '';
        try {
          await openBook(record.data, bookId, fileName, targetCfi, { prefetchedBundle: bundle });
        } catch (err) {
          if (sessionSeq !== openSessionSeq || err?.name === 'AbortError') return;
          console.error('[Runtime] loadFileByBookId: openBook failed', err);
          ui.showLoadError('无法解析该 EPUB 缓存文件: ' + err.message);
        }
      } catch (e) {
        if (sessionSeq !== openSessionSeq || e?.name === 'AbortError') return;
        console.error('[Runtime] loadFileByBookId error:', e);
        ui.showLoadError('读取缓存数据失败。请重新导入该电子书。');
      }
    }

    // ── Navigation (Unified navLock — M12) ────────────────────────────────────

    function _runSerializedNav(label, options, taskFn) {
      const coalesce = !!options?.coalesce;
      if (!state.renderer) {
        return Promise.resolve(false);
      }
      if (!coalesce && (!state.isLayoutStable || state.navLock)) {
        return Promise.resolve(false);
      }
      if (state.isLayoutStable && typeof ui?.flushReflowBeforeNav === 'function') {
        ui.flushReflowBeforeNav();
      }
      if (!coalesce && state.isResizing) {
        return Promise.resolve(false);
      }

      const navId = ++navigationSeq;
      state.navLock = true;

      const run = navQueue.then(async () => {
        let ranTask = false;
        try {
          if (navId !== navigationSeq || !state.renderer || !state.isLayoutStable) {
            return false;
          }
          if (typeof ui?.flushReflowBeforeNav === 'function') {
            ui.flushReflowBeforeNav();
          }
          ranTask = true;
          await taskFn();
          return true;
        } catch (e) {
          console.warn(`[Runtime] navigation failed (${label}):`, e);
          return false;
        } finally {
          if (navId === navigationSeq) {
            if (coalesce || !ranTask) {
              state.navLock = false;
            } else if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => {
                if (navId === navigationSeq) state.navLock = false;
              });
            } else {
              setTimeout(() => {
                if (navId === navigationSeq) state.navLock = false;
              }, 0);
            }
          }
        }
      });

      navQueue = run.catch((e) => {
        console.warn('[Runtime] navQueue tail error:', e);
        return false;
      });
      return run;
    }

    function navigateTo(target, options = {}) {
      if (!target) return Promise.resolve(false);
      const shouldRecord = options?.recordHistory !== false;
      return _runSerializedNav('display', { coalesce: true }, async () => {
        const origin = shouldRecord && state.isBookLoaded ? _captureHistoryPoint() : null;
        const resolved = resolveTargetToNative(state.book, target);
        const res = await state.renderer.display(resolved || target);
        if (res !== false && origin) {
          const dest = _captureHistoryPoint();
          if (dest && _isSignificantMove(origin, dest)) {
            _pushHistoryOrigin(origin);
          }
        }
        return res;
      });
    }

    function next() {
      lastJumpArrivedAt = 0;
      return _runSerializedNav('next', { coalesce: false }, () => state.renderer.next());
    }

    function prev() {
      lastJumpArrivedAt = 0;
      let dimmed = false;
      return _runSerializedNav('prev', { coalesce: false }, async () => {
        if (typeof state.renderer.isAtChapterStart === 'function') {
          dimmed = state.prefs.layout !== 'scrolled' && state.renderer.isAtChapterStart();
        } else {
          const loc = typeof state.renderer.getCurrentLocation === 'function'
            ? state.renderer.getCurrentLocation()
            : null;
          dimmed = !!loc && loc.spineIndex > 0 && (loc.page || 1) <= 1 && state.prefs.layout !== 'scrolled';
        }
        if (dimmed) ui.setReaderDimmed(true);
        try {
          await state.renderer.prev();
        } finally {
          if (dimmed) ui.setReaderDimmed(false);
        }
      });
    }

    function displayPercentage(percent, options = {}) {
      if (!state.book || !Number.isFinite(percent)) return Promise.resolve(false);
      const shouldRecord = options?.recordHistory !== false;
      return _runSerializedNav('display percentage', { coalesce: true }, async () => {
        const origin = shouldRecord && state.isBookLoaded ? _captureHistoryPoint() : null;
        const clamped = Math.min(100, Math.max(0, percent));
        const res = state.book.anchorFromProgress(clamped / 100);
        let dispRes;
        if (res && Number.isInteger(res.s) && Number.isFinite(res.ratio)) {
          dispRes = await state.renderer.display({ spineIndex: res.s, ratio: res.ratio });
        } else {
          const anchor = (res && res.anchor)
            ? res.anchor
            : (typeof EpubAnchor !== 'undefined' ? EpubAnchor.encodePoint(res?.s || 0, res?.o || 0) : `p:${res?.s || 0}:${res?.o || 0}`);
          dispRes = await state.renderer.display(anchor);
        }
        if (dispRes !== false && origin) {
          const dest = _captureHistoryPoint();
          if (dest && _isSignificantMove(origin, dest)) {
            _pushHistoryOrigin(origin);
          }
        }
        return dispRes;
      });
    }

    function _stepHistory(label, fromStack, toStack) {
      if (!fromStack.length || !state.renderer || !state.isBookLoaded) return Promise.resolve(false);
      return _runSerializedNav(label, { coalesce: true }, async () => {
        if (!fromStack.length) return false;
        const current = _captureHistoryPoint();
        const entry = fromStack.pop();
        const dispRes = await state.renderer.display(entry.anchor);
        if (dispRes === false) {
          fromStack.push(entry);
          _notifyHistoryState();
          return false;
        }
        if (current && current.anchor !== entry.anchor) {
          toStack.push(current);
          if (toStack.length > NAV_HISTORY_MAX) toStack.shift();
        }
        lastJumpArrivedAt = 0;
        _notifyHistoryState();
        return true;
      });
    }

    function goBack() {
      return _stepHistory('history-back', backStack, forwardStack);
    }

    function goForward() {
      return _stepHistory('history-forward', forwardStack, backStack);
    }

    function getHistoryState() {
      return {
        canGoBack: backStack.length > 0,
        canGoForward: forwardStack.length > 0
      };
    }

    function syncRemotePosition(target) {
      if (!target || !state.renderer || !state.isBookLoaded) return Promise.resolve(false);
      const expectedBookId = state.currentBookId;
      const expectedEpoch = state.bookEpoch || undefined;
      return _runSerializedNav('sync-remote', { coalesce: true }, async () => {
        if (state.currentBookId !== expectedBookId || (state.bookEpoch || undefined) !== expectedEpoch) {
          return false;
        }
        const prevRestoring = state.isRestoringPosition;
        state.isRestoringPosition = true;
        try {
          await state.renderer.display(target);
        } finally {
          if (state.currentBookId === expectedBookId && (state.bookEpoch || undefined) === expectedEpoch) {
            state.isRestoringPosition = prevRestoring;
          }
        }
      });
    }

    // ── Layout Switch (in-place) ──────────────────────────────────────────────

    function _saveLayoutPreferenceSafely(layout) {
      EpubStorage.savePreferences({ layout }).catch((e) => {
        console.warn('[Runtime] save layout preference failed:', e);
      });
    }

    async function setLayout(rawLayout, options = {}) {
      const layout = rawLayout === 'scrolled' ? 'scrolled' : 'paginated';
      const skipSave = Boolean(options?.skipSave);
      const activeBook = state.book;
      const activeRenderer = state.renderer;
      if (!activeBook || !activeRenderer || !state.isBookLoaded) {
        state.prefs.layout = layout;
        ui.syncPrefsToControls();
        if (!skipSave) _saveLayoutPreferenceSafely(layout);
        return false;
      }

      if (appliedLayout === layout && state.prefs.layout === layout) {
        return true;
      }

      const previousLayout = appliedLayout || state.prefs.layout || 'paginated';
      const layoutId = ++layoutSeq;
      const navId = ++navigationSeq;
      state.navLock = true;
      state.isRestoringPosition = true;
      _setPhase('switching-layout', 'layout-start');
      state.prefs.layout = layout;
      ui.syncPrefsToControls();

      const run = navQueue.then(async () => {
        if (layoutId !== layoutSeq || state.book !== activeBook || state.renderer !== activeRenderer) {
          if (navId === navigationSeq) state.navLock = false;
          return false;
        }
        let succeeded = false;
        try {
          if (typeof ui.cancelReflow === 'function') ui.cancelReflow();
          state.isRestoringPosition = true;
          await activeRenderer.setLayout(layout);
          if (layoutId !== layoutSeq || state.book !== activeBook || state.renderer !== activeRenderer) {
            return false;
          }
          appliedLayout = layout;
          if (!skipSave) _saveLayoutPreferenceSafely(layout);
          succeeded = true;
          return true;
        } catch (e) {
          console.warn('[Runtime] setLayout failed, rolling back:', e);
          if (layoutId === layoutSeq && state.book === activeBook && state.renderer === activeRenderer) {
            state.prefs.layout = previousLayout;
            appliedLayout = previousLayout;
            ui.syncPrefsToControls();
            try {
              await activeRenderer.setLayout(previousLayout);
            } catch (rbErr) {
              console.warn('[Runtime] setLayout rollback failed:', rbErr);
            }
          }
          return false;
        } finally {
          if (layoutId === layoutSeq && state.book === activeBook && state.renderer === activeRenderer) {
            state.isRestoringPosition = false;
            _setPhase('ready', 'layout-settled');
            if (!succeeded) ui.syncPrefsToControls();
          }
          if (navId === navigationSeq) {
            state.navLock = false;
          }
        }
      });

      navQueue = run.catch((e) => {
        console.warn('[Runtime] setLayout queue tail error:', e);
        return false;
      });
      return run;
    }

    function setSpread(rawSpread, options = {}) {
      const spread = rawSpread === 'none' ? 'none' : 'auto';
      state.prefs.spread = spread;
      if (!options?.skipSave) {
        EpubStorage.savePreferences({ spread }).catch((e) => {
          console.warn('[Runtime] save spread preference failed:', e);
        });
      }
      if (!state.renderer || !state.isBookLoaded) return Promise.resolve(false);
      return _runSerializedNav('setSpread', { coalesce: true }, () => state.renderer.setSpread(spread));
    }

    // ── Lifecycle & Unified Visibility Reconciliation ─────────────────────────

    async function _runReconcileOnVisible() {
      if (!isMounted) return;
      const bookId = state.currentBookId;
      const bookEpoch = state.bookEpoch || '';
      const checkBook = Boolean(bookId && state.isBookLoaded);
      try {
        const [freshMeta, freshPrefs] = await Promise.all([
          checkBook && typeof EpubStorage?.getBookMeta === 'function'
            ? EpubStorage.getBookMeta(bookId).catch(() => undefined)
            : Promise.resolve(undefined),
          typeof EpubStorage?.getPreferences === 'function'
            ? EpubStorage.getPreferences().catch(() => null)
            : Promise.resolve(null)
        ]);
        if (!isMounted) return;

        // 1. 删书 / epoch 校验（已删即中止并提示，不继续同步位置或恢复计时）
        if (
          checkBook &&
          bookId === state.currentBookId &&
          state.isBookLoaded &&
          freshMeta !== undefined &&
          (!freshMeta || (bookEpoch && freshMeta.epoch && freshMeta.epoch !== bookEpoch))
        ) {
          if (discardDeletedBook(bookId)) {
            ui.showLoadError('这本书已从书架删除。若要继续阅读，请重新导入 EPUB 文件。');
          }
          return;
        }

        // 2. 外部偏好同步
        if (freshPrefs && typeof ui.applyExternalPreferences === 'function') {
          ui.applyExternalPreferences(freshPrefs);
        }

        // 3. 远端较新位置经 syncRemotePosition() 串行同步
        if (
          checkBook &&
          freshMeta &&
          bookId === state.currentBookId &&
          bookEpoch === (state.bookEpoch || '') &&
          state.isLayoutStable &&
          !state.isRestoringPosition &&
          !state.isResizing &&
          typeof persistence?.acceptRemotePosition === 'function'
        ) {
          const remoteAnchor = persistence.acceptRemotePosition(freshMeta);
          if (remoteAnchor) {
            await syncRemotePosition(remoteAnchor);
          }
        }

        // 4. 恢复活跃计时
        if (state.currentBookId && state.isBookLoaded) {
          if (typeof persistence?.resumeOnVisible === 'function') {
            persistence.resumeOnVisible();
          } else if (typeof persistence?.startReadingTimer === 'function') {
            persistence.startReadingTimer();
          }
        }
      } catch (err) {
        console.warn('[Runtime] reconcileOnVisible failed:', err);
      }
    }

    function reconcileOnVisible() {
      if (!isMounted) return Promise.resolve();
      if (_reconcilePromise) return _reconcilePromise;
      const run = _runReconcileOnVisible().finally(() => {
        if (_reconcilePromise === run) _reconcilePromise = null;
      });
      _reconcilePromise = run;
      return run;
    }

    async function _runReconcileAfterBackupReplace() {
      if (!isMounted) return false;
      const bookId = state.currentBookId;
      if (!bookId || !state.isBookLoaded) return false;
      try {
        const [freshMeta, freshPrefs] = await Promise.all([
          typeof EpubStorage?.getBookMeta === 'function'
            ? EpubStorage.getBookMeta(bookId).catch(() => undefined)
            : Promise.resolve(undefined),
          typeof EpubStorage?.getPreferences === 'function'
            ? EpubStorage.getPreferences().catch(() => null)
            : Promise.resolve(null)
        ]);
        if (!isMounted || bookId !== state.currentBookId || !state.isBookLoaded) return false;
        if (freshPrefs && typeof ui.applyExternalPreferences === 'function') {
          ui.applyExternalPreferences(freshPrefs);
        }
        if (freshMeta === null) {
          if (discardDeletedBook(bookId)) {
            ui.showLoadError('备份已覆盖书架，当前书籍不在备份中。如需继续阅读，请重新导入 EPUB 文件。');
          }
          return false;
        }
        if (!freshMeta) return false;

        state.bookEpoch = (typeof freshMeta.epoch === 'string') ? freshMeta.epoch : '';
        state.activeReadingSeconds = Number.isFinite(freshMeta.time) ? freshMeta.time : 0;
        state.pendingReadingSeconds = 0;
        if (freshMeta.speed) state.cachedSpeed = { ...(state.cachedSpeed || {}), ...freshMeta.speed };
        persistence?.updateReadingStats?.();

        const targetAnchor = typeof persistence?.forceSyncPosition === 'function'
          ? persistence.forceSyncPosition(freshMeta)
          : null;
        if (targetAnchor && state.isLayoutStable && !state.isResizing) {
          await syncRemotePosition(targetAnchor);
        }
        return true;
      } catch (err) {
        console.warn('[Runtime] reconcileAfterBackupReplace failed:', err);
        return false;
      }
    }

    function reconcileAfterBackupReplace() {
      if (!isMounted) return Promise.resolve(false);
      const prev = _reconcilePromise;
      const run = (prev ? prev.catch(() => undefined) : Promise.resolve())
        .then(() => _runReconcileAfterBackupReplace())
        .finally(() => {
          if (_reconcilePromise === run) _reconcilePromise = null;
        });
      _reconcilePromise = run;
      return run;
    }

    let _visBoundSignal = null;
    function _bindVisibilityReconcile() {
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
      if (_visBoundSignal === lifecycleAbort.signal) return;
      _visBoundSignal = lifecycleAbort.signal;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && !document.hidden) {
          reconcileOnVisible();
        }
      }, { signal: lifecycleAbort.signal });
    }

    async function mount() {
      if (!isMounted || lifecycleAbort.signal.aborted) {
        lifecycleAbort = new AbortController();
      }
      isMounted = true;
      _bindVisibilityReconcile();
    }

    function discardDeletedBook(bookId) {
      if (!bookId || (bookId !== '*' && state.currentBookId !== bookId)) return false;
      if (!state.currentBookId && !state.book && !state.renderer) return false;
      _bumpLifecycle();
      _visBoundSignal = null;
      _bindVisibilityReconcile();
      layoutSeq++;
      navigationSeq++;
      _clearActiveBookState();
      return true;
    }

    function unmount() {
      isMounted = false;
      _visBoundSignal = null;
      _bumpLifecycle();
      layoutSeq++;
      navigationSeq++;
      _clearActiveBookState();
    }

    function scrollByStep(deltaPx) {
      if (!state.renderer || !state.isBookLoaded || typeof state.renderer.scrollByStep !== 'function') return Promise.resolve(false);
      return Promise.resolve(state.renderer.scrollByStep(deltaPx)).catch((err) => {
        console.warn('[Runtime] scrollByStep failed:', err);
        return false;
      });
    }

    function scrollToEdge(edge) {
      if (!state.renderer || !state.isBookLoaded || typeof state.renderer.scrollToEdge !== 'function') return false;
      return state.renderer.scrollToEdge(edge);
    }

    return {
      mount,
      unmount,
      openBook,
      hasPendingOpen,
      cancelPendingLoad,
      loadFileByBookId,
      discardDeletedBook,
      reconcileOnVisible,
      reconcileAfterBackupReplace,
      navigateTo,
      next,
      prev,
      scrollByStep,
      scrollToEdge,
      goBack,
      goForward,
      getHistoryState,
      syncRemotePosition,
      displayPercentage,
      setLayout,
      setSpread
    };
  }

  window.ReaderRuntime = {
    createReaderState,
    resetReadingSession,
    resolveTargetToNative,
    createReaderRuntime
  };
})();
