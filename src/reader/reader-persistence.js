/**
 * reader-persistence.js — 位置/时间/速度写入策略
 *
 * 职责：
 *   - schedulePositionSave：500ms 尾沿防抖写入位置
 *   - flushPositionSave：取消防抖定时器并立即写入
 *   - flushReadingTime：原子提交尚未落盘的阅读秒数
 *   - flushSpeedSession：结束 session，累加 cachedSpeed 写入 storage
 *   - onRelocated：relocated 事件主处理器（更新进度 / 章节 / 速度追踪）
 *   - startReadingTimer：1s 计时器，每 30s 增量写入时长，每 60s 刷新 ETA
 *   - updateReadingStats：更新底部时长 + 历史平均字速 + ETA 展示
 *   - visibilitychange 监听：隐藏时 flush 全部，可见时重置 session 起点
 *
 * 本层不持有 DOM 引用，所有视图操作通过 ui.* 调用。
 */
(function () {
  'use strict';

  // ── 常量 ───────────────────────────────────────────────────────────────────
  const POSITION_SAVE_DEBOUNCE_MS      = 500;
  const SPEED_MIN_PROGRESS_DELTA       = 0.001;
  const SPEED_MAX_PROGRESS_DELTA       = 0.30;
  const SPEED_MIN_SESSION_SECONDS      = 30;
  const JUMP_DETECTION_THRESHOLD       = 0.05;
  const JUMP_DETECTION_LOCATION_STEPS  = 1.5;
  const READING_TIMER_INTERVAL_MS      = 1000;
  const READING_TIME_FLUSH_INTERVAL_S  = 30;
  const READING_STATS_UPDATE_INTERVAL_S = 60;
  const START_CFI_NUDGE_CHARS          = 1;
  const NODE_TYPE_TEXT                 = 3;
  const NODE_FILTER_SHOW_TEXT          = 4;
  const ANCHOR_PROBE_SEQUENCE          = Object.freeze([
    // 中心点（90%+ 页面首点命中）
    [0.50, 0.45],
    // 中心十字扩展
    [0.42, 0.45], [0.58, 0.45], [0.50, 0.35], [0.50, 0.55],
    // 次外围
    [0.35, 0.45], [0.65, 0.45], [0.42, 0.35], [0.58, 0.35],
    [0.42, 0.55], [0.58, 0.55],
    // 外围（仅在中心区域全部失败时才探测）
    [0.35, 0.25], [0.50, 0.25], [0.65, 0.25],
    [0.35, 0.70], [0.50, 0.70], [0.65, 0.70]
  ]);

  function createReaderPersistence({ state, ui }) {
    let _bookmarkStateSeq = 0;
    let _anchorCfiCache = { key: null, cfi: null };
    let _pendingPositionSave = null;
    let _lastTocBookId = '';
    let _lastTocHref = '';

    function _clearAnchorCfiCache() {
      _anchorCfiCache.key = null;
      _anchorCfiCache.cfi = null;
      _lastTocBookId = '';
      _lastTocHref = '';
    }

    // ── Position ─────────────────────────────────────────────────────────────

    function _savePositionSafely(bookId, cfi, percent, locator, observedAt) {
      state.lastPositionSave = Utils.safeWrite(
        () => {
          const args = [bookId, cfi, percent];
          if (locator !== undefined || observedAt !== undefined) args.push(locator);
          if (observedAt !== undefined) args.push(observedAt);
          return EpubStorage.savePosition(...args);
        },
        '[Persistence] save position failed:'
      );
      return state.lastPositionSave;
    }

    function _getPendingReadingSeconds() {
      return Number.isFinite(state.pendingReadingSeconds)
        ? Math.max(0, Math.floor(state.pendingReadingSeconds))
        : 0;
    }

    function _extractFlushReadingTimePayload() {
      const pendingSeconds = _getPendingReadingSeconds();
      if (pendingSeconds > 0) {
        state.pendingReadingSeconds = 0;
        return pendingSeconds;
      }
      return 0;
    }

    function flushReadingTime(bookId = state.currentBookId) {
      const pendingSeconds = _extractFlushReadingTimePayload();
      if (!bookId || pendingSeconds <= 0) {
        return state.lastReadingTimeSave || Promise.resolve();
      }

      // 在 await 前转移本批次所有权；写入期间新产生的秒数留给下一批。
      const write = Promise.resolve()
        .then(() => EpubStorage.addReadingTime(bookId, pendingSeconds))
        .then((storedSeconds) => {
          if (bookId === state.currentBookId && Number.isFinite(storedSeconds)) {
            state.activeReadingSeconds = Math.max(
              Number.isFinite(state.activeReadingSeconds) ? state.activeReadingSeconds : 0,
              storedSeconds + _getPendingReadingSeconds()
            );
          }
          return storedSeconds;
        })
        .catch((e) => {
          if (bookId === state.currentBookId) {
            state.pendingReadingSeconds = _getPendingReadingSeconds() + pendingSeconds;
          }
          console.warn('[Persistence] save reading time failed:', e);
        });
      state.lastReadingTimeSave = write;
      return write;
    }

    /**
     * 比较新旧 CFI，判断位置是否发生了有意义的变化。
     * 字符串精确比较——CFI 不同就视为变化，保证不丢失用户的精确位置。
     *
     * @param {string|null} newCfi
     * @param {string|null} oldCfi
     * @returns {boolean} true 表示位置有变化，应触发写入
     */
    function _isPositionMeaningfullyChanged(newCfi, oldCfi) {
      if (!newCfi && !oldCfi) return false;
      return newCfi !== oldCfi;
    }

    function _isPercentMeaningfullyChanged(newPercent, oldPercent) {
      return newPercent !== null && newPercent !== undefined && newPercent !== oldPercent;
    }

    function _isLocatorMeaningfullyChanged(newLocator, oldLocator) {
      if (!newLocator && !oldLocator) return false;
      if (!newLocator || !oldLocator) return true;

      const fields = ['strategy', 'layout', 'href', 'index', 'page', 'total', 'sourceCfi', 'restoreCfi'];
      for (const field of fields) {
        if (newLocator[field] !== oldLocator[field]) return true;
      }

      const newSig = newLocator.prefsSignature || {};
      const oldSig = oldLocator.prefsSignature || {};
      const sigFields = ['layout', 'fontSize', 'lineHeight', 'fontFamily', 'paragraphIndent', 'spread'];
      for (const field of sigFields) {
        if (newSig[field] !== oldSig[field]) return true;
      }

      return false;
    }

    function schedulePositionSave(bookId, cfi, percent, locator, observedAt) {
      clearTimeout(state.posTimer);
      _pendingPositionSave = { bookId, cfi, percent, locator, observedAt };
      state.posTimer = setTimeout(() => {
        state.posTimer = null;
        const pending = _pendingPositionSave;
        _pendingPositionSave = null;
        if (!pending) return;
        if (state.currentBookId && pending.bookId !== state.currentBookId) return;
        _savePositionSafely(
          pending.bookId,
          pending.cfi,
          pending.percent,
          pending.locator,
          pending.observedAt
        );
      }, POSITION_SAVE_DEBOUNCE_MS);
    }

    function _buildDisplayedPageLocator(location, restoreCfi) {
      if (!location || !location.start) return null;
      const layout = (state.prefs && state.prefs.layout) || 'paginated';
      const displayed = location.start.displayed || {};
      const locator = {
        strategy: 'epubjs-displayed-page-v1',
        layout,
        sourceCfi: location.start.cfi,
        href: location.start.href || '',
        index: location.start.index != null ? location.start.index : null,
        page: layout === 'paginated' && typeof displayed.page === 'number' ? displayed.page : null,
        total: layout === 'paginated' && typeof displayed.total === 'number' ? displayed.total : null,
        prefsSignature: ReaderState.buildPrefsSignature(state.prefs || {})
      };
      if (restoreCfi && restoreCfi !== location.start.cfi) locator.restoreCfi = restoreCfi;
      return locator;
    }

    function _isPaginatedLayout() {
      return ((state.prefs && state.prefs.layout) || 'paginated') !== 'scrolled';
    }

    function _isUsableCfi(cfi) {
      return typeof cfi === 'string' && cfi.length > 0;
    }

    function _cfiFromRange(contents, range) {
      if (!contents || !range || typeof contents.cfiFromRange !== 'function') return null;
      try {
        const cfi = contents.cfiFromRange(range);
        return _isUsableCfi(cfi) ? cfi : null;
      } catch (_) {
        return null;
      }
    }

    function _rangeFromCfi(contents, cfi) {
      if (!contents || !cfi || typeof contents.range !== 'function') return null;
      try {
        return contents.range(cfi) || null;
      } catch (_) {
        return null;
      }
    }

    function _createCollapsedRange(doc, node, offset) {
      if (!doc || !node || typeof doc.createRange !== 'function') return null;
      try {
        const range = doc.createRange();
        range.setStart(node, offset);
        range.collapse(true);
        return range;
      } catch (_) {
        return null;
      }
    }

    function _findNextTextNode(doc, currentNode) {
      const root = doc && (doc.body || doc.documentElement);
      if (!root || !currentNode || typeof doc.createTreeWalker !== 'function') return null;
      try {
        const walker = doc.createTreeWalker(root, NODE_FILTER_SHOW_TEXT);
        let seenCurrent = false;
        let node = walker.nextNode();
        while (node) {
          if (seenCurrent && node.data && node.data.length > 0) return node;
          if (node === currentNode) {
            seenCurrent = true;
          } else if (!seenCurrent && typeof currentNode.compareDocumentPosition === 'function' && typeof Node !== 'undefined') {
            if (currentNode.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) {
              if (node.data && node.data.length > 0) return node;
            }
          }
          node = walker.nextNode();
        }
      } catch (_) {
        return null;
      }
      return null;
    }

    function _findFirstTextNode(doc, rootNode) {
      if (!doc || !rootNode) return null;
      if (rootNode.nodeType === NODE_TYPE_TEXT && rootNode.data && rootNode.data.length > 0) return rootNode;
      if (typeof doc.createTreeWalker !== 'function') return null;
      try {
        const walker = doc.createTreeWalker(rootNode, NODE_FILTER_SHOW_TEXT);
        let node = walker.nextNode();
        while (node) {
          if (node.data && node.data.length > 0) return node;
          node = walker.nextNode();
        }
      } catch (_) {
        return null;
      }
      return null;
    }

    function _nudgeRangeForward(range) {
      if (!range || !range.startContainer) return null;
      const node = range.startContainer;
      const doc = node.ownerDocument || (node.documentElement ? node : null);
      if (!doc) return null;

      if (node.nodeType === NODE_TYPE_TEXT) {
        const textLength = node.data ? node.data.length : 0;
        if (textLength > range.startOffset) {
          const nextOffset = Math.min(textLength, range.startOffset + START_CFI_NUDGE_CHARS);
          return _createCollapsedRange(doc, node, nextOffset);
        }
        const nextText = _findNextTextNode(doc, node);
        return nextText ? _createCollapsedRange(doc, nextText, Math.min(START_CFI_NUDGE_CHARS, nextText.data.length)) : null;
      }

      const child = node.childNodes && node.childNodes[range.startOffset];
      const firstText = _findFirstTextNode(doc, child);
      if (firstText) {
        return _createCollapsedRange(doc, firstText, Math.min(START_CFI_NUDGE_CHARS, firstText.data.length));
      }
      const nextText = _findNextTextNode(doc, node);
      return nextText ? _createCollapsedRange(doc, nextText, Math.min(START_CFI_NUDGE_CHARS, nextText.data.length)) : null;
    }

    function _getContentViewport(contents) {
      const doc = contents && contents.document;
      if (!doc) return null;
      const win = contents.window || doc.defaultView;
      const width = (win && win.innerWidth) ||
        (doc.documentElement && doc.documentElement.clientWidth) ||
        (doc.body && doc.body.clientWidth) ||
        0;
      const height = (win && win.innerHeight) ||
        (doc.documentElement && doc.documentElement.clientHeight) ||
        (doc.body && doc.body.clientHeight) ||
        0;
      if (!width || !height) return null;
      return { width, height };
    }

    function _rangeFromPoint(doc, x, y) {
      if (!doc) return null;
      try {
        if (typeof doc.caretRangeFromPoint === 'function') {
          return doc.caretRangeFromPoint(x, y) || null;
        }
        if (typeof doc.caretPositionFromPoint === 'function') {
          const pos = doc.caretPositionFromPoint(x, y);
          if (!pos) return null;
          const node = pos.offsetNode || pos.anchorNode;
          const offset = pos.offset != null ? pos.offset : pos.anchorOffset;
          return _createCollapsedRange(doc, node, offset || 0);
        }
      } catch (_) {
        return null;
      }
      return null;
    }

    function _buildAnchorCacheKey(bookId, href, page, total, vw, vh) {
      const sig = ReaderState.buildPrefsSignature(state.prefs || {});
      return [
        bookId || '',
        href || '',
        page,
        total,
        vw,
        vh,
        sig.fontSize,
        sig.lineHeight,
        sig.fontFamily,
        sig.paragraphIndent ? 1 : 0,
        sig.spread
      ].join('|');
    }

    function _buildVisiblePageAnchorCfi(location) {
      if (!_isPaginatedLayout()) return null;
      if (!state.rendition || typeof state.rendition.getContents !== 'function') return null;

      let contentsList = [];
      try {
        contentsList = state.rendition.getContents() || [];
      } catch (_) {
        return null;
      }

      for (const contents of contentsList) {
        const doc = contents && contents.document;
        const viewport = _getContentViewport(contents);
        if (!doc || !viewport) continue;

        const displayed = location && location.start && location.start.displayed;
        const page = displayed && typeof displayed.page === 'number' ? displayed.page : 1;
        const total = displayed && typeof displayed.total === 'number' ? displayed.total : 1;
        const href = (location && location.start && location.start.href) || '';
        const cacheKey = _buildAnchorCacheKey(
          state.currentBookId,
          href,
          page,
          total,
          viewport.width,
          viewport.height
        );

        if (_anchorCfiCache.key === cacheKey && _anchorCfiCache.cfi) {
          return _anchorCfiCache.cfi;
        }

        const isMultiColumn = total > 1 && page >= 1 && page <= total;
        const columnWidth = isMultiColumn ? (viewport.width / total) : viewport.width;
        const columnLeft = isMultiColumn ? (columnWidth * (page - 1)) : 0;

        for (const [xRatio, yRatio] of ANCHOR_PROBE_SEQUENCE) {
          const probeX = Math.round(columnLeft + columnWidth * xRatio);
          const probeY = Math.round(viewport.height * yRatio);
          const range = _rangeFromPoint(doc, probeX, probeY);
          const cfi = _cfiFromRange(contents, range);
          if (cfi) {
            _anchorCfiCache.key = cacheKey;
            _anchorCfiCache.cfi = cfi;
            return cfi;
          }
        }
      }

      return null;
    }

    function _buildStartInnerAnchorCfi(sourceCfi) {
      if (!_isPaginatedLayout()) return null;
      if (!sourceCfi) return null;
      if (!state.rendition || typeof state.rendition.getContents !== 'function') return null;

      let contentsList = [];
      try {
        contentsList = state.rendition.getContents() || [];
      } catch (_) {
        return null;
      }

      for (const contents of contentsList) {
        const sourceRange = _rangeFromCfi(contents, sourceCfi);
        const nudgedRange = _nudgeRangeForward(sourceRange);
        const nudgedCfi = _cfiFromRange(contents, nudgedRange);
        if (nudgedCfi && nudgedCfi !== sourceCfi) return nudgedCfi;
      }

      return null;
    }

    function _buildRestoreAnchorCfi(sourceCfi, location) {
      return _buildVisiblePageAnchorCfi(location) || _buildStartInnerAnchorCfi(sourceCfi) || sourceCfi;
    }

    function _buildPositionFromLocation(location, options = {}) {
      if (!location || !location.start || !location.start.cfi) {
        return { cfi: null, percent: null, locator: null };
      }
      const sourceCfi = location.start.cfi;
      const restoreCfi = options.resolveAnchor ? _buildRestoreAnchorCfi(sourceCfi, location) : sourceCfi;
      let percent = null;
      const progress = ReaderState.getLocationProgress(
        state.book && state.book.locations,
        sourceCfi
      );
      if (progress !== null) {
        percent = Math.round(progress * 1000) / 10;
      } else if (typeof location.start.percentage === 'number') {
        const progress = location.start.percentage <= 1 ? location.start.percentage * 100 : location.start.percentage;
        percent = Math.round(progress * 10) / 10;
      }
      return { cfi: sourceCfi, percent, locator: _buildDisplayedPageLocator(location, restoreCfi) };
    }

    function _refreshStablePositionFromRendition() {
      if (state.isRestoringPosition || state.isResizing) return;
      if (state.isRestoreAnchorProtected) return;
      if (!state.rendition || typeof state.rendition.currentLocation !== 'function') return;
      const location = state.rendition.currentLocation();
      const position = _buildPositionFromLocation(location, { resolveAnchor: true });
      if (!position.cfi) return;
      const changed =
        _isPositionMeaningfullyChanged(position.cfi, state.currentStableCfi) ||
        _isLocatorMeaningfullyChanged(position.locator, state.currentStableLocator);
      state.currentStableCfi = position.cfi;
      state.currentStableLocator = position.locator;
      if (changed || !Number.isFinite(state.currentStableObservedAt) || state.currentStableObservedAt <= 0) {
        state.currentStableObservedAt = Date.now();
      }
      if (position.percent !== null) state.lastPercent = position.percent;
    }

    function _extractFlushPositionPayload() {
      const hasPendingPositionSave = !!state.posTimer;
      clearTimeout(state.posTimer);
      state.posTimer = null;
      _pendingPositionSave = null;
      if (!hasPendingPositionSave) {
        _refreshStablePositionFromRendition();
      } else if (
        state.currentStableLocator &&
        !state.currentStableLocator.restoreCfi &&
        state.rendition &&
        typeof state.rendition.currentLocation === 'function'
      ) {
        try {
          const currentLoc = state.rendition.currentLocation();
          const restoreCfi = _buildRestoreAnchorCfi(state.currentStableCfi, currentLoc);
          if (restoreCfi && restoreCfi !== state.currentStableCfi) {
            state.currentStableLocator.restoreCfi = restoreCfi;
          }
        } catch (err) {
          console.warn('[ReaderPersistence] Failed to build restoreCfi anchor:', err);
        }
      }
      if (state.currentStableCfi) {
        return {
          cfi: state.currentStableCfi,
          percentage: state.lastPercent,
          locator: state.currentStableLocator,
          observedAt: state.currentStableObservedAt
        };
      }
      return null;
    }

    function flushPositionSave() {
      const pos = _extractFlushPositionPayload();
      if (state.currentBookId && pos) {
        return _savePositionSafely(
          state.currentBookId,
          pos.cfi,
          pos.percentage,
          pos.locator,
          pos.observedAt
        );
      }
      return state.lastPositionSave || Promise.resolve();
    }

    // ── Speed Session ─────────────────────────────────────────────────────────

    function _extractFlushSpeedPayload(newStartProgress = null) {
      if (!state.sessionStart || !state.currentBookId || !state.isBookLoaded) return null;

      const sessionStart = state.sessionStart;
      const prevSession = { ...sessionStart };
      const now = Date.now();
      const deltaProgress = state.lastProgress - sessionStart.progress;
      const deltaSeconds  = (now - sessionStart.timestamp) / 1000;

      // 在任何 await 前转移会话所有权；迟到的旧写入不得清除后来建立的新会话。
      state.sessionStart = (newStartProgress !== null && Number.isFinite(newStartProgress))
        ? { progress: newStartProgress, timestamp: now }
        : null;

      let sample = null;
      if (deltaProgress > SPEED_MIN_PROGRESS_DELTA && deltaProgress < SPEED_MAX_PROGRESS_DELTA && deltaSeconds > SPEED_MIN_SESSION_SECONDS) {
        const weight = Utils.computeSessionWeight(deltaProgress, deltaSeconds);
        sample = {
          sampledSeconds: deltaSeconds * weight,
          sampledProgress: deltaProgress * weight
        };
      }
      return { sample, prevSession };
    }

    /**
     * 结束当前 speed session，有效样本累加到 cachedSpeed 并写入 storage。
     *
     * 有效条件：
     *   deltaProgress ∈ (0.001, 0.30)  读了 0.1%–30%
     *   deltaSeconds  > 30              持续 30s 以上
     *
     * 使用 Utils.computeSessionWeight 降低跳读样本权重。
     *
     * @param {number|null} newStartProgress  null=session 结束；数字=跳跃后续期
     */
    async function flushSpeedSession(newStartProgress = null) {
      const bookId = state.currentBookId;
      if (!bookId || !state.isBookLoaded) return;
      const speedPayload = _extractFlushSpeedPayload(newStartProgress);
      const sample = speedPayload?.sample;
      if (sample) {
        try {
          if (!state.cachedSpeed) {
            state.cachedSpeed = { sampledSeconds: 0, sampledProgress: 0 };
          }
          const storedSpeed = await EpubStorage.addReadingSpeedSample(
            bookId,
            sample.sampledSeconds,
            sample.sampledProgress
          );
          if (bookId === state.currentBookId && storedSpeed) {
            state.cachedSpeed = { ...state.cachedSpeed, ...storedSpeed };
          }
        } catch (e) {
          if (bookId === state.currentBookId && speedPayload?.prevSession && !state.sessionStart) {
            state.sessionStart = speedPayload.prevSession;
          }
          console.warn('[Persistence] Failed to save speed sample:', e);
        }
      }
    }

    // ── Location / Progress ───────────────────────────────────────────────────

    function _getJumpDetectionThreshold() {
      const locations = state.book && state.book.locations;
      const locationCount = locations && typeof locations.length === 'function'
        ? locations.length()
        : 0;
      if (!Number.isFinite(locationCount) || locationCount <= 1) {
        return JUMP_DETECTION_THRESHOLD;
      }
      return Math.max(
        JUMP_DETECTION_THRESHOLD,
        JUMP_DETECTION_LOCATION_STEPS / (locationCount - 1)
      );
    }

    /**
     * relocated 事件主处理器。
     *
     * @param {object} location  epub.js location 对象
     */
    function onRelocated(location) {
      if (state.isResizing) return;
      if (!location || !location.start) return;

      const startCfi = location.start.cfi;
      let percent = null;
      const progress = ReaderState.getLocationProgress(
        state.book && state.book.locations,
        startCfi
      );
      if (progress !== null) {
        percent = Math.round(progress * 1000) / 10;
        if (!state.isScrubbing) {
          ui.updateProgress(percent);
        }

        // 惰性补建 sessionStart (M-C4)
        if (!state.sessionStart && !(typeof document !== 'undefined' && document.hidden)) {
          state.sessionStart = { progress, timestamp: Date.now() };
        } else if (state.sessionStart && Math.abs(progress - state.lastProgress) > _getJumpDetectionThreshold()) {
          // 跳跃检测：>5% 视为手动跳转，结束当前 session 并以新位置续期
          flushSpeedSession(progress).catch((e) => {
            console.warn('[Persistence] flushSpeedSession failed:', e);
          });
        }
        state.lastProgress = progress;
      }

      updateReadingStats();

      // 事件参数优先用于 UI；持久化快照稍后按 currentLocation/事件源二选一构建。
      const eventPosition = _buildPositionFromLocation(location);

      // 章节标题 + TOC 高亮（同章连续翻页跳过冗余目录递归）
      const currentSection = location.start.href;
      const currentBookId = state.currentBookId || '';
      if (currentSection && (currentSection !== _lastTocHref || currentBookId !== _lastTocBookId)) {
        _lastTocBookId = currentBookId;
        _lastTocHref = currentSection;
        const tocItem = ReaderState.findTocItem(
          state.book && state.book.navigation ? state.book.navigation.toc : [],
          currentSection
        );
        ui.updateChapterTitle(ReaderState.getTocItemLabel(tocItem));
        if (typeof TOC !== 'undefined' && TOC.setActive) TOC.setActive(currentSection);
      }

      // 恢复期间跳过写入，也不替换 currentStableCfi；正常阅读时写入。
      // relocated 事件是 epub.js 对本次导航给出的最新位置；currentLocation()
      // 在同一 tick 内可能仍是上一页，只在事件缺失 CFI 时作为兜底。
      if (!state.isRestoringPosition && !state.isRestoreAnchorProtected) {
        const currentLoc = (!eventPosition.cfi && state.rendition && typeof state.rendition.currentLocation === 'function')
          ? state.rendition.currentLocation()
          : null;
        const currentPosition = currentLoc ? _buildPositionFromLocation(currentLoc) : null;
        const position = eventPosition.cfi ? eventPosition : (currentPosition || eventPosition);
        const cfi = position.cfi || startCfi;
        const nextPercent = position.percent !== null ? position.percent : percent;
        const cfiChanged = _isPositionMeaningfullyChanged(cfi, state.currentStableCfi);
        const locatorChanged = _isLocatorMeaningfullyChanged(position.locator, state.currentStableLocator);
        const percentChanged = _isPercentMeaningfullyChanged(nextPercent, state.lastPercent);

        if (cfiChanged || locatorChanged || percentChanged) {
          state.currentStableCfi = cfi;
          state.currentStableLocator = position.locator;
          state.currentStableObservedAt = Date.now();
          state.lastPercent = nextPercent;
          schedulePositionSave(
            state.currentBookId,
            state.currentStableCfi,
            state.lastPercent,
            state.currentStableLocator,
            state.currentStableObservedAt
          );
        } else {
          // CFI 未变，仅更新百分比（可能因 locations 加载而变化）
          if (nextPercent !== null) state.lastPercent = nextPercent;
          else if (percent !== null) state.lastPercent = percent;
        }
      } else if (state.isRestoringPosition && !state.isRestoreAnchorProtected && percent !== null) {
        state.lastPercent = percent;
      }

      // 书签按钮状态
      _updateBookmarkButtonState();
    }

    async function _updateBookmarkButtonState() {
      if (!state.rendition || !state.isBookLoaded) return;
      const location = state.rendition.currentLocation();
      if (!location || !location.start) return;
      const bookmarkSeq = ++_bookmarkStateSeq;
      const bookId = state.currentBookId;
      const cfi = location.start.cfi;
      const tocItem = ReaderState.findTocItem(
        state.book && state.book.navigation ? state.book.navigation.toc : [],
        location.start.href
      );
      const chapterName = ReaderState.getTocItemLabel(tocItem);
      const progress = ReaderState.getLocationProgress(
        state.book && state.book.locations,
        cfi
      );
      try {
        const isBookmarked = await Bookmarks.isBookmarked(cfi, chapterName, progress);
        if (bookmarkSeq !== _bookmarkStateSeq || bookId !== state.currentBookId) return;
        ui.updateBookmarkButtonState(isBookmarked);
      } catch (e) {
        console.warn('[Persistence] bookmark state check failed:', e);
      }
    }

    // ── Reading Stats ─────────────────────────────────────────────────────────

    /**
     * 更新底部阅读统计栏（时长 + 历史平均字速 + ETA）。
     *
     * ETA 策略（加权版）：
     *   1. 历史累积速度 cachedSpeed（sampledProgress>1%, sampledSeconds>120s）
     *   2. 当前 session 实时速度（deltaSeconds>30, deltaProgress>0.3%）
     *   3. 样本不足时明确显示“估算中”，不使用与 locations break 脱节的伪精确值
     */
    function updateReadingStats() {
      if (!state.rendition || !state.book) return;

      const readStr = Utils.formatDuration(state.activeReadingSeconds);
      const speedEstimate = Utils.estimateReadingSpeed(
        state.cachedSpeed,
        state.contentUnitStatus
      );
      const speedStr = speedEstimate.unitsPerMinute !== null
        ? `${speedEstimate.unitsPerMinute}字/分钟`
        : (speedEstimate.isEstimating ? '估算中' : '--');

      let remainingStr = '--';
      const hasLocations = ReaderState.hasLocations(state.book.locations);
      if (hasLocations) {
        const currentLoc = state.rendition.currentLocation();
        const progress = ReaderState.getLocationProgress(
          state.book.locations,
          currentLoc && currentLoc.start ? currentLoc.start.cfi : null
        );

        if (progress !== null) {
          const remainingProgress = 1 - progress;
          const eta = Utils.estimateRemainingMinutes({
            remainingProgress,
            cachedSpeed: state.cachedSpeed,
            session: state.sessionStart ? {
              startProgress: state.sessionStart.progress,
              lastProgress:  state.lastProgress,
              deltaSeconds:  (Date.now() - state.sessionStart.timestamp) / 1000
            } : null
          });

          if (eta.minutes === null || eta.isEstimating) {
            remainingStr = '估算中';
          } else {
            remainingStr = Utils.formatMinutes(Math.max(0, eta.minutes));
          }
        }
      }

      ui.updateReadingStatsText(
        `阅读时长: ${readStr} | 阅读速度: ${speedStr} | 预计剩余: ${remainingStr}`
      );

      if (typeof ui.setLocationIndexStatus === 'function' && !hasLocations) {
        if (state.locationsStatus === 'pending' || state.locationsStatus === 'generating') {
          ui.setLocationIndexStatus(state.locationsStatus, '阅读定位索引生成中');
        } else if (state.locationsStatus === 'failed') {
          ui.setLocationIndexStatus('failed', '阅读定位索引不可用');
        }
      }
    }

    // ── Reading Timer ─────────────────────────────────────────────────────────

    function startReadingTimer() {
      if (state.readingTimer) clearInterval(state.readingTimer);
      state.readingTimer = setInterval(() => {
        const hasFocus = typeof document.hasFocus !== 'function' || document.hasFocus();
        if (!document.hidden && hasFocus && state.currentBookId && state.isBookLoaded) {
          state.activeReadingSeconds++;
          state.pendingReadingSeconds = _getPendingReadingSeconds() + 1;
          // 每 30s 写入 storage
          if (_getPendingReadingSeconds() >= READING_TIME_FLUSH_INTERVAL_S) {
            flushReadingTime();
          }
          // 每 60s 刷新 ETA 展示
          if (state.activeReadingSeconds % READING_STATS_UPDATE_INTERVAL_S === 0) updateReadingStats();
        }
      }, READING_TIMER_INTERVAL_MS);
    }

    function flushSessionBundle(bookId = state.currentBookId) {
      if (!bookId) return state.lastPositionSave || Promise.resolve();
      const pos = _extractFlushPositionPayload();
      const readingSeconds = _extractFlushReadingTimePayload();
      const speedPayload = _extractFlushSpeedPayload(null);
      const speedSample = speedPayload?.sample || null;

      if (!pos && readingSeconds <= 0 && !speedSample) {
        return state.lastPositionSave || Promise.resolve();
      }

      const write = Promise.resolve()
        .then(() => EpubStorage.flushSessionBundle(bookId, { pos, readingSeconds, speedSample }))
        .then((meta) => {
          if (bookId === state.currentBookId && meta) {
            if (Number.isFinite(meta.time)) {
              state.activeReadingSeconds = Math.max(
                Number.isFinite(state.activeReadingSeconds) ? state.activeReadingSeconds : 0,
                meta.time + _getPendingReadingSeconds()
              );
            }
            if (meta.speed) {
              state.cachedSpeed = { ...(state.cachedSpeed || {}), ...meta.speed };
            }
          }
          return meta;
        })
        .catch((e) => {
          if (bookId === state.currentBookId && readingSeconds > 0) {
            state.pendingReadingSeconds = _getPendingReadingSeconds() + readingSeconds;
          }
          if (bookId === state.currentBookId && speedPayload?.prevSession && !state.sessionStart) {
            state.sessionStart = speedPayload.prevSession;
          }
          console.warn('[Persistence] flush session bundle failed:', e);
        });

      state.lastPositionSave = write;
      state.lastReadingTimeSave = write;
      return write;
    }

    // ── Visibility ────────────────────────────────────────────────────────────

    // 页面重新可见时重置 session 起点，排除后台挂机时间。
    function _onVisibilityChange() {
      if (document.hidden) {
        if (state.currentBookId && state.isBookLoaded) {
          flushSessionBundle();
        }
      } else {
        // 页面重新激活：以当前位置为新 session 起点
        if (
          state.isBookLoaded &&
          Number.isFinite(state.lastProgress) &&
          state.lastProgress >= 0 &&
          state.lastProgress <= 1
        ) {
          state.sessionStart = { progress: state.lastProgress, timestamp: Date.now() };
        }
      }
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    function _onBeforeUnload() {
      if (state.currentBookId && state.isBookLoaded) {
        flushSessionBundle();
      }
    }

    function mount() {
      document.addEventListener('visibilitychange', _onVisibilityChange);
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('beforeunload', _onBeforeUnload);
      }
    }

    function unmount() {
      _bookmarkStateSeq++;
      _clearAnchorCfiCache();
      if (state.readingTimer) {
        clearInterval(state.readingTimer);
        state.readingTimer = null;
      }
      document.removeEventListener('visibilitychange', _onVisibilityChange);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('beforeunload', _onBeforeUnload);
      }
      flushPositionSave();
    }

    return {
      mount,
      unmount,
      onRelocated,
      schedulePositionSave,
      flushPositionSave,
      flushReadingTime,
      flushSpeedSession,
      flushSessionBundle,
      updateReadingStats,
      startReadingTimer,
      clearAnchorCache: _clearAnchorCfiCache
    };
  }

  window.ReaderPersistence = { createReaderPersistence };
})();
