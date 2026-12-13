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
  const NAV_DEBOUNCE_MS             = 150;
  const FILE_LOAD_RETRY_ATTEMPTS    = 5;
  const FILE_LOAD_RETRY_INTERVAL_MS = 200;

  function _delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ── State & Pure Helpers (absorbed from former reader-state.js) ──────────

  function createReaderState() {
    return {
      book: null,
      renderer: null,
      currentBookId: '',
      currentFileName: '',
      bookEpoch: '',
      isBookLoaded: false,
      isLayoutStable: false,
      isRestoringPosition: false,
      isRestoreAnchorProtected: false,
      currentStableAnchor: null,
      currentStableObservedAt: null,
      isResizing: false,
      navLock: false,
      activeReadingSeconds: 0,
      pendingReadingSeconds: 0,
      readingTimer: null,
      lastReadingTimeSave: null,
      posTimer: null,
      lastPositionSave: null,
      sessionStart: null,
      lastProgress: 0,
      lastPercent: 0,
      cachedSpeed: null,
      contentUnitStatus: 'idle',
      isScrubbing: false,
      prefs: {
        theme: 'light',
        customBg: '#ffffff',
        customText: '#333333',
        layout: 'paginated',
        spread: 'auto',
        fontSize: 18,
        lineHeight: 1.8,
        fontFamily: '',
        paragraphIndent: true
      }
    };
  }

  function resetReadingSession(state) {
    if (!state) return;
    if (state.posTimer) {
      clearTimeout(state.posTimer);
      state.posTimer = null;
    }
    if (state.readingTimer) {
      clearInterval(state.readingTimer);
      state.readingTimer = null;
    }
    state.bookEpoch = '';
    state.isRestoringPosition = false;
    state.isRestoreAnchorProtected = false;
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

  function _normalizePath(href) {
    let raw = String(href || '').split('#')[0].split('?')[0].trim();
    if (!raw) return '';
    try { raw = decodeURIComponent(raw); } catch (e) { console.warn('[Runtime] decodeURIComponent failed:', e); }
    return raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(\.\/)+/, '');
  }

  function isTocHrefMatch(itemHref, currentHref) {
    const a = _normalizePath(itemHref);
    const b = _normalizePath(currentHref);
    if (!a || !b) return false;
    if (a === b) return true;
    return b.endsWith('/' + a) || a.endsWith('/' + b);
  }

  function findTocItem(toc, currentHref) {
    if (!Array.isArray(toc) || !currentHref) return null;
    for (let i = 0; i < toc.length; i++) {
      const item = toc[i];
      if (!item) continue;
      if (isTocHrefMatch(item.zipPath || item.href, currentHref)) return item;
      if (Array.isArray(item.subitems) && item.subitems.length > 0) {
        const nested = findTocItem(item.subitems, currentHref);
        if (nested) return nested;
      }
    }
    return null;
  }

  function getTocItemLabel(tocItem) {
    return typeof tocItem?.label === 'string' ? tocItem.label.trim() : '';
  }

  async function safeNavigate(navigateFn, renderer, target, tag = 'Nav') {
    if (!target) return null;
    try {
      if (typeof navigateFn === 'function') return await navigateFn(target);
      if (renderer && typeof renderer.display === 'function') return await renderer.display(target);
      return null;
    } catch (err) {
      console.warn(`[${tag}] navigation failed:`, err);
      return null;
    }
  }

  function parseLegacyCfiApprox(cfiStr) {
    if (typeof cfiStr !== 'string') return null;
    const m = cfiStr.match(/epubcfi\(\s*\/\d+\/(\d+)/i);
    if (!m) return null;
    const step = Number(m[1]);
    if (!Number.isFinite(step) || step < 2) return null;
    return {
      spineIndex: Math.max(0, Math.floor(step / 2) - 1),
      offset: 0
    };
  }

  function resolveTargetToNative(book, target, savedEntries = []) {
    if (!target) return null;
    const hasAnchorParser = typeof EpubAnchor !== 'undefined' && typeof EpubAnchor.parse === 'function';
    const cleanedAnchorTarget = typeof target === 'string' ? target.replace(/#\d+$/, '') : target;
    if (hasAnchorParser && EpubAnchor.parse(cleanedAnchorTarget)) return cleanedAnchorTarget;

    if (typeof target === 'string' && target.startsWith('epubcfi(')) {
      if (Array.isArray(savedEntries)) {
        for (const entry of savedEntries) {
          if (entry && entry.legacyCfi === target) {
            if (entry.anchor) return entry.anchor;
            if (Number.isInteger(entry.s) && typeof EpubAnchor !== 'undefined') {
              return EpubAnchor.encodePoint(entry.s, entry.o || 0);
            }
          }
        }
      }
      const approx = parseLegacyCfiApprox(target);
      if (approx) {
        const maxIndex = Array.isArray(book?.spine) && book.spine.length > 0 ? book.spine.length - 1 : 0;
        const clamped = Math.min(maxIndex, Math.max(0, approx.spineIndex));
        return typeof EpubAnchor !== 'undefined'
          ? EpubAnchor.encodePoint(clamped, 0)
          : `p:${clamped}:0`;
      }
      return null;
    }

    return target;
  }

  // ── Runtime Factory ───────────────────────────────────────────────────────

  function createReaderRuntime(deps) {
    const { state, ui, persistence, moduleLifecycle } = deps;
    let navigationSeq = 0;
    let navQueue = Promise.resolve();
    let layoutSeq = 0;
    let lifecycleSeq = 0;
    let openSessionSeq = 0;
    let isMounted = true;
    let openBookQueue = Promise.resolve();
    let appliedLayout = null;
    let rendererOffs = [];
    const lifecycleAbortWaiters = new Set();

    function _createAbortError(message) {
      const error = new Error(message);
      error.name = 'AbortError';
      return error;
    }

    function _assertOpenActive(openLifecycleSeq) {
      if (!isMounted || openLifecycleSeq !== lifecycleSeq) {
        throw _createAbortError('Reader runtime lifecycle ended while opening a book');
      }
    }

    function _bumpLifecycle() {
      lifecycleSeq++;
      for (const abortFn of lifecycleAbortWaiters) {
        try {
          abortFn();
        } catch (err) {
          console.warn('[Runtime] lifecycle abort waiter failed:', err);
        }
      }
      lifecycleAbortWaiters.clear();
    }

    function _runWithLifecycleAbort(promise, openLifecycleSeq) {
      if (!promise || typeof promise.then !== 'function') {
        _assertOpenActive(openLifecycleSeq);
        return Promise.resolve(promise);
      }
      if (!isMounted || openLifecycleSeq !== lifecycleSeq) {
        return Promise.reject(_createAbortError('Reader runtime lifecycle ended while opening a book'));
      }
      let onAbort = null;
      const abortPromise = new Promise((_resolve, reject) => {
        onAbort = () => reject(_createAbortError('Reader runtime lifecycle ended while opening a book'));
        lifecycleAbortWaiters.add(onAbort);
      });
      return Promise.race([promise, abortPromise]).finally(() => {
        if (onAbort) lifecycleAbortWaiters.delete(onAbort);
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

    function _clearRendererSubscriptions() {
      while (rendererOffs.length > 0) {
        const off = rendererOffs.pop();
        try {
          if (typeof off === 'function') off();
        } catch (e) {
          console.warn('[Runtime] renderer unsubscribe failed:', e);
        }
      }
    }

    function _destroyActiveBookResources() {
      if (typeof ui.cancelReflow === 'function') ui.cancelReflow();
      appliedLayout = null;
      _clearRendererSubscriptions();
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

    async function _teardownActiveBookForReplacement() {
      navigationSeq++;
      if (!state.book && !state.renderer) {
        state.currentBookId = '';
        state.currentFileName = '';
        state.isBookLoaded = false;
        state.isLayoutStable = false;
        state.navLock = false;
        appliedLayout = null;
        resetReadingSession(state);
        return;
      }

      const oldBookId = state.currentBookId;
      const shouldFlushSession = !!(oldBookId && state.isBookLoaded);

      if (shouldFlushSession) {
        try {
          if (typeof persistence.flushSessionBundle === 'function') {
            await persistence.flushSessionBundle(oldBookId);
          } else {
            const flushTasks = [
              () => typeof persistence.flushPositionSave === 'function' ? persistence.flushPositionSave() : undefined,
              () => typeof persistence.flushReadingTime === 'function' ? persistence.flushReadingTime(oldBookId) : undefined,
              () => typeof persistence.flushSpeedSession === 'function' ? persistence.flushSpeedSession(null) : undefined
            ].map((task) => {
              try { return Promise.resolve(task()); } catch (e) { return Promise.reject(e); }
            });
            await Promise.allSettled(flushTasks);
          }
        } catch (e) {
          console.warn('[Runtime] teardown flush failed:', e);
        }
      }

      if (persistence && typeof persistence.clearAnchorCache === 'function') {
        persistence.clearAnchorCache();
      }

      _destroyActiveBookResources();

      state.book = null;
      state.renderer = null;
      state.currentBookId = '';
      state.currentFileName = '';
      state.isBookLoaded = false;
      state.isLayoutStable = false;
      state.navLock = false;
      resetReadingSession(state);
    }

    async function _resolveInitialTarget(bookId, book, targetArg, savedPos) {
      const rawTarget = targetArg || savedPos?.anchor || savedPos?.cfi || null;
      if (!rawTarget) return null;
      if (typeof rawTarget === 'string' && rawTarget.startsWith('epubcfi(')) {
        const [hls, bms] = await Promise.all([
          _attemptStorage('load highlights for legacy target', () => EpubStorage.getHighlights(bookId), []),
          _attemptStorage('load bookmarks for legacy target', () => EpubStorage.getBookmarks(bookId), [])
        ]);
        const entries = [...(Array.isArray(hls) ? hls : []), ...(Array.isArray(bms) ? bms : [])];
        const resolved = resolveTargetToNative(book, rawTarget, entries);
        if (
          resolved &&
          !targetArg &&
          Number.isFinite(savedPos?.percentage) &&
          savedPos.percentage > 0 &&
          typeof book?.anchorFromProgress === 'function'
        ) {
          const parsed = typeof EpubAnchor !== 'undefined' ? EpubAnchor.parse(resolved) : null;
          if (parsed && parsed.o === 0) {
            const pctTarget = book.anchorFromProgress(savedPos.percentage / 100);
            if (pctTarget && pctTarget.s === parsed.s && Number.isFinite(pctTarget.ratio) && pctTarget.ratio > 0) {
              return { spineIndex: pctTarget.s, ratio: pctTarget.ratio };
            }
          }
        }
        return resolved;
      }
      return resolveTargetToNative(book, rawTarget);
    }

    async function _initializeBook(fileData, bookId, fileName, targetCfi, openStartedAt, openLifecycleSeq, preflightData) {
      _assertOpenActive(openLifecycleSeq);
      if (typeof ui.setReaderVisible === 'function') ui.setReaderVisible(true);
      if (typeof ui.setReaderDimmed === 'function') ui.setReaderDimmed(true);
      if (typeof ui.clearReaderError === 'function') ui.clearReaderError();

      state.currentBookId   = bookId;
      state.currentFileName = fileName || '';
      state.isBookLoaded    = false;
      state.isLayoutStable  = false;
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
          sampledSeconds: 0,
          sampledProgress: 0,
          contentUnitCount: null,
          contentUnitVersion: 0
        };
      state.contentUnitStatus = (
        state.cachedSpeed &&
        state.cachedSpeed.contentUnitVersion === CONTENT_UNIT_VERSION &&
        Number.isFinite(state.cachedSpeed.contentUnitCount) &&
        state.cachedSpeed.contentUnitCount > 0
      ) ? 'ready' : 'idle';

      persistence.startReadingTimer();

      await _runWithLifecycleAbort(iframeReadyPromise, openLifecycleSeq);
      _assertOpenActive(openLifecycleSeq);
      state.book = nativeBook;

      ui.setBookTitle(nativeBook.metadata?.title || state.currentFileName);
      if (typeof EpubStorage.touchBookOpened === 'function') {
        EpubStorage.touchBookOpened(bookId, state.bookEpoch || undefined).catch((err) => {
          console.warn('[Runtime] touchBookOpened failed:', err);
        });
      }
      EpubStorage.saveBookIdentity(
        bookId,
        {
          title: nativeBook.metadata?.title || '',
          author: nativeBook.metadata?.author || ''
        },
        state.bookEpoch || undefined
      ).then((storedMeta) => {
        if (storedMeta?.epoch && state.currentBookId === bookId && !state.bookEpoch) {
          state.bookEpoch = storedMeta.epoch;
          if (typeof Highlights !== 'undefined' && typeof Highlights.setBookEpoch === 'function') {
            Highlights.setBookEpoch(storedMeta.epoch, bookId);
          }
          if (typeof Bookmarks !== 'undefined' && typeof Bookmarks.setBookEpoch === 'function') {
            Bookmarks.setBookEpoch(storedMeta.epoch, bookId);
          }
        }
      }).catch((err) => {
        console.warn('[Runtime] store book identity failed:', err);
      });
      if (typeof LegacyMigration !== 'undefined' && typeof LegacyMigration.migrateBookAnchorsIfNeeded === 'function') {
        await _attemptStorage(
          'migrate single-book legacy anchors',
          () => LegacyMigration.migrateBookAnchorsIfNeeded(EpubStorage, bookId, nativeBook),
          null
        );
        _assertOpenActive(openLifecycleSeq);
      }

      const openedLayout = state.prefs.layout === 'scrolled' ? 'scrolled' : 'paginated';
      const themeColors = typeof ui.getActiveThemeColors === 'function'
        ? ui.getActiveThemeColors(state.prefs.theme)
        : { bg: '#ffffff', color: '#2d2d2d' };

      await renderer.loadBook(nativeBook, {
        layout: openedLayout,
        spread: state.prefs.spread || 'auto',
        typography: {
          fontSize: state.prefs.fontSize,
          lineHeight: state.prefs.lineHeight,
          fontFamily: state.prefs.fontFamily,
          paragraphIndent: state.prefs.paragraphIndent !== false
        },
        themeVars: themeColors
      });
      _assertOpenActive(openLifecycleSeq);

      rendererOffs.push(
        renderer.on('relocated', (loc) => persistence.onRelocated(loc)),
        renderer.on('link-click', ({ href, element, sourceSpineIndex }) => {
          if (element && typeof element.hasAttribute === 'function' && element.hasAttribute('data-footnote-href')) {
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
        }),
        renderer.on('keydown', (e) => {
          if (typeof document.querySelector === 'function' && document.querySelector('dialog[open]')) return;
          const key = String(e?.key || '').toLowerCase();
          if (key === 't' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (typeof Utils === 'undefined' || !Utils.isEditableTarget?.(e.target)) {
              e.preventDefault?.();
              if (typeof TOC !== 'undefined' && TOC.toggle) TOC.toggle();
              return;
            }
          }
          if (key === 'f' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (typeof Utils === 'undefined' || !Utils.isEditableTarget?.(e.target)) {
              e.preventDefault?.();
              if (typeof Search !== 'undefined' && Search.togglePanel) Search.togglePanel();
              return;
            }
          }
          if (typeof ui.handleKeyNav === 'function') ui.handleKeyNav(e);
        }),
        renderer.on('wheel', ({ deltaX = 0, deltaY = 0 } = {}) => {
          if (state.prefs.layout === 'scrolled') return;
          if (deltaY > 0 || deltaX > 0) next();
          else prev();
        }),
        renderer.on('blank-click', () => {
          if (typeof ui.hasAnyPanelOpen === 'function' && ui.hasAnyPanelOpen()) {
            ui.closeAllPanels?.();
          }
        }),
        renderer.on('external-link-click', ({ href } = {}) => {
          if (typeof href !== 'string') return;
          const trimmed = href.trim();
          if (/^(?:https?:|mailto:)/i.test(trimmed) && typeof window !== 'undefined' && typeof window.open === 'function') {
            window.open(trimmed, '_blank', 'noopener,noreferrer');
          }
        })
      );

      moduleLifecycle.mount({
        book: state.book,
        renderer: state.renderer,
        bookId: state.currentBookId,
        bookEpoch: state.bookEpoch,
        getBookEpoch: () => state.bookEpoch,
        navigate: navigateTo,
        panelController: ui
      });

      const savedPos = meta && meta.pos ? meta.pos : null;
      if (savedPos && Number.isFinite(savedPos.percentage)) {
        ui.updateProgress(Math.round(savedPos.percentage * 10) / 10);
      }

      const initialTarget = await _resolveInitialTarget(bookId, nativeBook, targetCfi, savedPos);
      _assertOpenActive(openLifecycleSeq);

      let openAborted = false;
      state.isRestoringPosition = true;
      state.isLayoutStable = false;
      try {
        let displayed = false;
        try {
          const dispRes = await renderer.display(initialTarget);
          displayed = dispRes !== false;
        } catch (dispErr) {
          if (!initialTarget) throw dispErr;
          console.warn('[Runtime] initial display target failed, fallback to start:', initialTarget, dispErr);
          displayed = (await renderer.display(null)) !== false;
        }
        if (!displayed && initialTarget) {
          console.warn('[Runtime] initial display target returned false, fallback to start:', initialTarget);
          await renderer.display(null);
        }
        _assertOpenActive(openLifecycleSeq);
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
        throw openErr;
      } finally {
        if (!openAborted && isMounted && openLifecycleSeq === lifecycleSeq) {
          state.isBookLoaded = true;
          const settledLoc = typeof renderer.getCurrentLocation === 'function'
            ? renderer.getCurrentLocation()
            : null;
          if (settledLoc && settledLoc.anchor) {
            state.currentStableAnchor = settledLoc.anchor;
            state.currentStableObservedAt = Date.now();
            const p = Number.isFinite(settledLoc.percentage)
              ? Math.min(1, Math.max(0, settledLoc.percentage / 100))
              : 0;
            state.lastProgress = p;
            state.lastPercent = Math.round(settledLoc.percentage * 10) / 10;
            state.sessionStart = { progress: p, timestamp: Date.now(), activeSeconds: 0 };
            // 在 isRestoringPosition = true 期间同步章节标题、TOC 高亮和书签按钮状态，避免多写一次 storage
            persistence.onRelocated(settledLoc);
          }
        }
        state.isRestoringPosition = false;
        state.isLayoutStable = true;
      }

      console.info('[Runtime] open_to_first_render(ms):', Date.now() - openStartedAt);

      ui.showLoading(false);
      if (typeof ui.setReaderDimmed === 'function') ui.setReaderDimmed(false);
      state.isBookLoaded = true;
      appliedLayout = openedLayout;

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
            await EpubStorage.saveCover(bookId, blob, state.bookEpoch || undefined);
          }
        } catch (err) {
          console.warn('[Runtime] cover extraction failed:', err);
        }
      })();

      if (typeof nativeBook.ensureMetricsAndCorpus === 'function') {
        nativeBook.ensureMetricsAndCorpus().then((res) => {
          if (!isMounted || state.book !== nativeBook || state.currentBookId !== bookId) return;
          if (res && Number.isFinite(res.totalUnits) && res.totalUnits >= 0) {
            state.contentUnitStatus = 'ready';
            state.cachedSpeed = {
              ...(state.cachedSpeed || {}),
              contentUnitCount: res.totalUnits,
              contentUnitVersion: CONTENT_UNIT_VERSION
            };
            EpubStorage.saveReadingSpeed(
              bookId,
              { contentUnitCount: res.totalUnits, contentUnitVersion: CONTENT_UNIT_VERSION },
              state.bookEpoch || undefined
            ).catch((err) => console.warn('[Runtime] saveReadingSpeed failed:', err));
            persistence.updateReadingStats?.();
          }
        }).catch((err) => console.warn('[Runtime] ensureMetricsAndCorpus failed:', err));
      }
    }

    async function _openBook(fileData, bookId, fileName, targetCfi, openLifecycleSeq) {
      const openStartedAt = Date.now();
      layoutSeq++;
      _assertOpenActive(openLifecycleSeq);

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

      const migPromise = (typeof LegacyMigration !== 'undefined' && typeof LegacyMigration.migrateAnchorsIfNeeded === 'function')
        ? _attemptStorage('migrate legacy anchors', () => LegacyMigration.migrateAnchorsIfNeeded(EpubStorage), null)
        : Promise.resolve(null);
      const prefsPromise = _attemptStorage('load preferences', () => EpubStorage.getPreferences(), null);
      const metaPromise = _attemptStorage('load book metadata', () => EpubStorage.getBookMeta(bookId), null);
      const rawOpenPromise = EpubBook.open(normalizeBookData(fileData));
      const bookOpenPromise = Promise.resolve(rawOpenPromise).then((bk) => {
        if (bk && (!isMounted || openLifecycleSeq !== lifecycleSeq)) {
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
      try {
        [, prefs, meta, nativeBook] = await _runWithLifecycleAbort(
          Promise.all([migPromise, prefsPromise, metaPromise, bookOpenPromise, preflightMountPromise]),
          openLifecycleSeq
        );
        _assertOpenActive(openLifecycleSeq);
      } catch (preflightErr) {
        if (preflightRenderer) {
          try { preflightRenderer.destroy?.(); } catch (destroyErr) { console.warn('[Runtime] destroy preflight renderer failed:', destroyErr); }
        }
        throw preflightErr;
      }

      await _teardownActiveBookForReplacement();
      try {
        _assertOpenActive(openLifecycleSeq);
        return await _initializeBook(
          fileData,
          bookId,
          fileName,
          targetCfi,
          openStartedAt,
          openLifecycleSeq,
          { nativeBook, prefs, meta, renderer: preflightRenderer }
        );
      } catch (error) {
        if (preflightRenderer && state.renderer !== preflightRenderer) {
          try { preflightRenderer.destroy?.(); } catch (destroyErr) { console.warn('[Runtime] destroy preflight renderer failed:', destroyErr); }
        }
        if (nativeBook && state.book !== nativeBook) {
          try { nativeBook.destroy?.(); } catch (destroyErr) { console.warn('[Runtime] destroy preflight book failed:', destroyErr); }
        }
        await _teardownActiveBookForReplacement();
        throw error;
      }
    }

    function openBook(fileData, bookId, fileName, targetCfi = null) {
      const openLifecycleSeq = lifecycleSeq;
      const task = openBookQueue.then(() => {
        _assertOpenActive(openLifecycleSeq);
        return _openBook(fileData, bookId, fileName, targetCfi, openLifecycleSeq);
      });
      openBookQueue = task.catch((e) => {
        console.warn('[Runtime] previous open task failed:', e);
      });
      return task;
    }

    function cancelPendingLoad() {
      openSessionSeq++;
      _bumpLifecycle();
    }

    async function loadFileByBookId(bookId, options = {}) {
      const { targetCfi = null } = options;
      const sessionSeq = ++openSessionSeq;
      const loadLifecycleSeq = lifecycleSeq;
      try {
        ui.showLoading(true);
        let record = await EpubStorage.getFile(bookId);
        if (!record) {
          const meta = typeof EpubStorage.getBookMeta === 'function'
            ? await EpubStorage.getBookMeta(bookId).catch(() => undefined)
            : undefined;
          if (meta === null || (meta === undefined && await EpubStorage.isBookDeleted(bookId))) {
            if (sessionSeq !== openSessionSeq) return;
            ui.showLoading(false);
            ui.showLoadError('该书籍已从书架移除。如需继续阅读，请重新导入 EPUB 文件。');
            return;
          }
          if (meta && meta.hasFile === false) {
            if (sessionSeq !== openSessionSeq) return;
            ui.showLoading(false);
            ui.showLoadError('该书籍本地缓存已被自动清理，请通过"打开文件"重新导入以恢复进度和笔记。');
            return;
          }
          for (let attempt = 0; attempt < FILE_LOAD_RETRY_ATTEMPTS; attempt++) {
            await _delay(FILE_LOAD_RETRY_INTERVAL_MS);
            if (sessionSeq !== openSessionSeq) return;
            _assertOpenActive(loadLifecycleSeq);
            record = await EpubStorage.getFile(bookId);
            if (record) break;
          }
        }
        if (sessionSeq !== openSessionSeq) return;
        _assertOpenActive(loadLifecycleSeq);
        if (record && record.data) {
          const fileName = record.filename || '';
          try {
            await openBook(record.data, bookId, fileName, targetCfi);
          } catch (err) {
            if (sessionSeq !== openSessionSeq || err?.name === 'AbortError') return;
            console.error('[Runtime] loadFileByBookId: openBook failed', err);
            ui.showLoadError('无法解析该 EPUB 缓存文件: ' + err.message);
          }
        } else {
          if (sessionSeq !== openSessionSeq) return;
          ui.showLoadError('该书籍缓存不存在或已被自动清理，请通过"打开文件"重新导入。');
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
      if (!state.renderer || !state.isLayoutStable || state.isResizing) {
        return Promise.resolve(false);
      }
      if (!coalesce && state.navLock) {
        return Promise.resolve(false);
      }

      const navId = ++navigationSeq;
      state.navLock = true;
      state.isRestoreAnchorProtected = false;

      const run = navQueue.then(async () => {
        if (navId !== navigationSeq || !state.renderer || !state.isLayoutStable) {
          return false;
        }
        try {
          await taskFn();
          return true;
        } catch (e) {
          console.warn(`[Runtime] navigation failed (${label}):`, e);
          return false;
        } finally {
          if (navId === navigationSeq) {
            if (coalesce) {
              state.navLock = false;
            } else {
              setTimeout(() => {
                if (navId === navigationSeq) state.navLock = false;
              }, NAV_DEBOUNCE_MS);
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

    function navigateTo(target) {
      if (!target) return Promise.resolve(false);
      return _runSerializedNav('display', { coalesce: true }, () => {
        const resolved = resolveTargetToNative(state.book, target);
        return state.renderer.display(resolved || target);
      });
    }

    function next() {
      return _runSerializedNav('next', { coalesce: false }, () => state.renderer.next());
    }

    function prev() {
      let dimmed = false;
      return _runSerializedNav('prev', { coalesce: false }, async () => {
        const loc = typeof state.renderer.getCurrentLocation === 'function'
          ? state.renderer.getCurrentLocation()
          : null;
        dimmed = !!loc && loc.spineIndex > 0 && (loc.page || 1) <= 1 && state.prefs.layout !== 'scrolled';
        if (dimmed) ui.setReaderDimmed(true);
        try {
          await state.renderer.prev();
        } finally {
          if (dimmed) ui.setReaderDimmed(false);
        }
      });
    }

    function displayPercentage(percent) {
      if (!state.book || !Number.isFinite(percent)) return Promise.resolve(false);
      return _runSerializedNav('display percentage', { coalesce: true }, () => {
        const clamped = Math.min(100, Math.max(0, percent));
        const res = state.book.anchorFromProgress(clamped / 100);
        if (res && Number.isInteger(res.s) && Number.isFinite(res.ratio)) {
          return state.renderer.display({ spineIndex: res.s, ratio: res.ratio });
        }
        const anchor = (res && res.anchor)
          ? res.anchor
          : (typeof EpubAnchor !== 'undefined' ? EpubAnchor.encodePoint(res?.s || 0, res?.o || 0) : `p:${res?.s || 0}:${res?.o || 0}`);
        return state.renderer.display(anchor);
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
      state.isLayoutStable = false;
      state.prefs.layout = layout;
      ui.syncPrefsToControls();

      const run = navQueue.then(async () => {
        if (layoutId !== layoutSeq || state.book !== activeBook || state.renderer !== activeRenderer) {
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
            state.isLayoutStable = true;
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

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    async function mount() {
      if (!isMounted) lifecycleSeq++;
      isMounted = true;
    }

    function discardDeletedBook(bookId) {
      if (!bookId || (bookId !== '*' && state.currentBookId !== bookId)) return false;
      if (!state.currentBookId && !state.book && !state.renderer) return false;
      _bumpLifecycle();
      layoutSeq++;
      navigationSeq++;
      if (persistence && typeof persistence.clearAnchorCache === 'function') {
        persistence.clearAnchorCache();
      }
      _destroyActiveBookResources();

      state.book = null;
      state.renderer = null;
      state.currentBookId = '';
      state.currentFileName = '';
      state.isBookLoaded = false;
      state.isLayoutStable = false;
      state.navLock = false;
      resetReadingSession(state);
      return true;
    }

    function unmount() {
      isMounted = false;
      _bumpLifecycle();
      layoutSeq++;
      navigationSeq++;
      if (persistence && typeof persistence.clearAnchorCache === 'function') {
        persistence.clearAnchorCache();
      }
      _destroyActiveBookResources();

      state.book = null;
      state.renderer = null;
      state.currentBookId = '';
      state.currentFileName = '';
      state.isBookLoaded = false;
      state.isLayoutStable = false;
      state.navLock = false;
      resetReadingSession(state);
    }

    return {
      mount,
      unmount,
      openBook,
      cancelPendingLoad,
      loadFileByBookId,
      discardDeletedBook,
      navigateTo,
      next,
      prev,
      displayPercentage,
      setLayout,
      setSpread
    };
  }

  window.ReaderRuntime = {
    createReaderState,
    resetReadingSession,
    isTocHrefMatch,
    findTocItem,
    getTocItemLabel,
    safeNavigate,
    parseLegacyCfiApprox,
    resolveTargetToNative,
    createReaderRuntime
  };
})();
