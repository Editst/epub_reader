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
 *   - visibilitychange / beforeunload 监听：离开时原子 flush 全部，可见时重置 session 起点
 *
 * 本层不持有 DOM 引用，所有视图操作通过 ui.* 调用。
 */
(function () {
  'use strict';

  const POSITION_SAVE_DEBOUNCE_MS       = 500;
  const SPEED_MIN_SAMPLE_UNITS          = 40;
  const SPEED_MIN_SAMPLE_SECONDS        = 3;
  const SPEED_MIN_UPM                   = 40;
  const SPEED_MAX_UPM                   = 1500;
  const JUMP_DETECTION_THRESHOLD        = 0.05;
  const READING_TIMER_TICK_MS           = 10000;
  const READING_TIME_FLUSH_INTERVAL_S   = 30;
  const READING_STATS_FAST_UPDATE_INTERVAL_S = 10;
  const READING_STATS_UPDATE_INTERVAL_S = 60;
  const USER_IDLE_PAUSE_MS              = 180000;

  function createReaderPersistence({ state, ui, featureHooks = {} }) {
    const _hooks = featureHooks || {};
    let _runtime = null;
    let _bookmarkStateSeq = 0;
    let _pendingPositionSave = null;
    let _lastTocBookId = '';
    let _lastTocHref = '';
    let _pendingSpeedSamples = [];
    let _activeSince = null;
    let _activeCarryMs = 0;
    let _lastStatsRefreshAt = 0;
    let _lastPersistedAnchor = '';
    let _lastPersistedPercent = null;
    let _flushTokenSeq = 0;
    const _inFlightFlushes = new Set();

    function bindRuntime(runtime) {
      _runtime = runtime || null;
    }

    function _nextFlushToken() {
      return `${Date.now()}_p${++_flushTokenSeq}_${Math.random().toString(36).slice(2, 6)}`;
    }

    function _resetTocCache() {
      _lastTocBookId = '';
      _lastTocHref = '';
      _pendingSpeedSamples = [];
      _pendingPositionSave = null;
      _activeSince = null;
      _activeCarryMs = 0;
      _lastPersistedAnchor = '';
      _lastPersistedPercent = null;
    }

    // ── Position ─────────────────────────────────────────────────────────────

    function _savePositionSafely(bookId, anchor, percent, observedAt, expectedEpoch = state.bookEpoch || undefined) {
      let writePromise;
      try {
        writePromise = Promise.resolve(EpubStorage.savePosition(bookId, anchor, percent, observedAt, expectedEpoch || undefined))
          .then((res) => {
            if (bookId === state.currentBookId) {
              _lastPersistedAnchor = anchor || '';
              _lastPersistedPercent = percent;
            }
            return res;
          })
          .catch((error) => {
            console.warn('[Persistence] save position failed:', error);
          });
      } catch (error) {
        console.warn('[Persistence] save position failed:', error);
        writePromise = Promise.resolve();
      }
      state.lastPositionSave = writePromise;
      return writePromise;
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

    function _isPositionChanged(newAnchor, oldAnchor) {
      if (!newAnchor && !oldAnchor) return false;
      return newAnchor !== oldAnchor;
    }

    function _isPercentChanged(newPercent, oldPercent) {
      return newPercent !== null && newPercent !== undefined && newPercent !== oldPercent;
    }

    function schedulePositionSave(bookId, anchor, percent, observedAt, expectedEpoch = state.bookEpoch || undefined) {
      clearTimeout(state.posTimer);
      _pendingPositionSave = { bookId, anchor, percent, observedAt, expectedEpoch };
      state.posTimer = setTimeout(() => {
        state.posTimer = null;
        const pending = _pendingPositionSave;
        _pendingPositionSave = null;
        if (!pending) return;
        if (state.currentBookId && pending.bookId !== state.currentBookId) return;
        if ((pending.expectedEpoch || undefined) !== (state.bookEpoch || undefined)) return;
        let anchorToSave = pending.anchor;
        let percentToSave = pending.percent;
        let observedToSave = pending.observedAt;
        if (!anchorToSave) {
          if (state.isRestoringPosition || state.isResizing) {
            schedulePositionSave(pending.bookId, pending.anchor, pending.percent, pending.observedAt);
            return;
          }
          _refreshStablePositionFromRenderer();
          anchorToSave = state.currentStableAnchor;
          percentToSave = state.lastPercent;
          observedToSave = state.currentStableObservedAt || observedToSave;
        }
        if (!anchorToSave) return;
        _savePositionSafely(
          pending.bookId,
          anchorToSave,
          percentToSave,
          observedToSave,
          pending.expectedEpoch
        );
      }, POSITION_SAVE_DEBOUNCE_MS);
    }

    function _refreshStablePositionFromRenderer() {
      if (state.isRestoringPosition || state.isResizing) return;
      if (!state.renderer || typeof state.renderer.getCurrentLocation !== 'function') return;
      const loc = state.renderer.getCurrentLocation();
      if (!loc || !loc.anchor) return;
      const percent = Number.isFinite(loc.percentage) ? Math.round(loc.percentage * 10) / 10 : state.lastPercent;
      const changed = _isPositionChanged(loc.anchor, state.currentStableAnchor);
      state.currentStableAnchor = loc.anchor;
      if (changed || !Number.isFinite(state.currentStableObservedAt) || state.currentStableObservedAt <= 0) {
        state.currentStableObservedAt = Date.now();
      }
      if (percent !== null && percent !== undefined) state.lastPercent = percent;
    }

    function _extractFlushPositionPayload(onlyIfChanged = false) {
      const hasPendingPositionSave = !!state.posTimer;
      clearTimeout(state.posTimer);
      state.posTimer = null;
      _pendingPositionSave = null;
      if (!hasPendingPositionSave || !state.currentStableAnchor) {
        _refreshStablePositionFromRenderer();
      }
      if (!state.currentStableAnchor) return null;
      if (
        onlyIfChanged &&
        !hasPendingPositionSave &&
        !_isPositionChanged(state.currentStableAnchor, _lastPersistedAnchor) &&
        !_isPercentChanged(state.lastPercent, _lastPersistedPercent)
      ) {
        return null;
      }
      return {
        anchor: state.currentStableAnchor,
        percentage: state.lastPercent,
        observedAt: state.currentStableObservedAt
      };
    }

    // ── Speed Session ─────────────────────────────────────────────────────────

    function _getSessionActiveSeconds(sessionStart, now = Date.now()) {
      if (!sessionStart) return 0;
      if (Number.isFinite(sessionStart.activeSeconds)) {
        return Math.max(0, sessionStart.activeSeconds);
      }
      // 仅兼容缺少 activeSeconds 字段的历史夹具；新会话始终初始化 0，
      // 避免标签打开却未聚焦时用挂钟时间污染阅读速度。
      const wallSeconds = (now - sessionStart.timestamp) / 1000;
      return Math.max(0, Math.min(7200, wallSeconds));
    }

    function _createSessionAnchor(location, progress, now = Date.now()) {
      return {
        spineIndex: Number.isInteger(location?.spineIndex) ? location.spineIndex : null,
        offset: Number.isFinite(location?.offset) ? Math.max(0, Math.floor(location.offset)) : 0,
        progress: Number.isFinite(progress) ? progress : (Number.isFinite(state.lastProgress) ? state.lastProgress : 0),
        timestamp: now,
        activeSeconds: 0,
        carriedUnits: 0
      };
    }

    function _recordWindowSample(units, seconds) {
      const roundedUnits = Math.round(units);
      const roundedSeconds = Math.round(seconds * 10) / 10;
      const sample = { units: roundedUnits, seconds: roundedSeconds };
      _pendingSpeedSamples.push(sample);
      const existing = Array.isArray(state.cachedSpeed?.samples) ? state.cachedSpeed.samples : [];
      const merged = Utils.sanitizeSpeedSamples(existing.concat(sample));
      state.cachedSpeed = {
        sampledSeconds: 0,
        sampledProgress: 0,
        ...(state.cachedSpeed || {}),
        samples: merged
      };
    }

    function _updateLocalSpeedOnRelocated(location, progress) {
      const now = Date.now();
      const hidden = typeof document !== 'undefined' && document.hidden;
      const turnType = location?.turnType || null;
      const spineIndex = Number.isInteger(location?.spineIndex) ? location.spineIndex : null;
      const offset = Number.isFinite(location?.offset) ? Math.max(0, Math.floor(location.offset)) : 0;

      if (state.isRestoringPosition || turnType === 'init' || turnType === 'jump' || turnType === 'backward') {
        if (!hidden) {
          state.sessionStart = _createSessionAnchor(location, progress, now);
        } else {
          state.sessionStart = null;
        }
        return;
      }

      if (turnType === 'reflow') {
        if (state.sessionStart) {
          state.sessionStart.spineIndex = spineIndex;
          state.sessionStart.offset = offset;
          if (progress !== null) state.sessionStart.progress = progress;
        }
        return;
      }

      if (!state.sessionStart) {
        if (!hidden) {
          state.sessionStart = _createSessionAnchor(location, progress, now);
        }
        return;
      }

      const prevSpine = Number.isInteger(state.sessionStart.spineIndex) ? state.sessionStart.spineIndex : null;
      const prevOffset = Number.isFinite(state.sessionStart.offset) ? state.sessionStart.offset : 0;

      // 无显式 turnType 时按章节连续性与进度跳变兜底识别跳转
      if (!turnType && progress !== null && Number.isFinite(state.lastProgress) && Math.abs(progress - state.lastProgress) > JUMP_DETECTION_THRESHOLD) {
        state.sessionStart = _createSessionAnchor(location, progress, now);
        return;
      }

      if (prevSpine === null || spineIndex === null) {
        state.sessionStart = _createSessionAnchor(location, progress, now);
        return;
      }

      // 跨章非顺序跳转或同章回翻均立即重置起点，不污染速度窗口
      const isSameSpineForward = spineIndex === prevSpine && offset > prevOffset;
      const isNextSpineSequential = spineIndex === prevSpine + 1 || (
        Number.isInteger(location?.prevSpineIndex) && location.prevSpineIndex === prevSpine && spineIndex > prevSpine
      );
      if (!isSameSpineForward && !isNextSpineSequential) {
        if (spineIndex !== prevSpine || offset !== prevOffset) {
          state.sessionStart = _createSessionAnchor(location, progress, now);
        }
        return;
      }

      let stepUnits = null;
      if (Number.isFinite(location?.deltaUnits) && location.deltaUnits >= 0) {
        stepUnits = location.deltaUnits;
      } else if (isSameSpineForward) {
        if (typeof state.renderer?.countUnitsInRange === 'function') {
          stepUnits = state.renderer.countUnitsInRange(spineIndex, prevOffset, offset);
        }
      } else if (isNextSpineSequential) {
        const tailUnits = Number.isFinite(location?.prevTurnTailUnits) ? Math.max(0, location.prevTurnTailUnits) : 0;
        const headUnits = (offset > 0 && typeof state.renderer?.countUnitsInRange === 'function')
          ? Math.max(0, state.renderer.countUnitsInRange(spineIndex, 0, offset) || 0)
          : 0;
        stepUnits = tailUnits + headUnits;
      }

      if (!Number.isFinite(stepUnits) || stepUnits < 0) {
        state.sessionStart = _createSessionAnchor(location, progress, now);
        return;
      }

      const totalUnits = (Number(state.sessionStart.carriedUnits) || 0) + stepUnits;
      if (totalUnits < SPEED_MIN_SAMPLE_UNITS) {
        state.sessionStart.carriedUnits = totalUnits;
        state.sessionStart.spineIndex = spineIndex;
        state.sessionStart.offset = offset;
        if (progress !== null) state.sessionStart.progress = progress;
        return;
      }

      const deltaSeconds = _getSessionActiveSeconds(state.sessionStart, now);
      if (state.prefs?.layout === 'scrolled' && deltaSeconds < SPEED_MIN_SAMPLE_SECONDS && totalUnits <= 1000) {
        // 滚动模式分步滚轮常在 3 秒内触发，继续累进同一时间窗直到满 3s 再按窗口 UPM 结算
        state.sessionStart.carriedUnits = totalUnits;
        state.sessionStart.spineIndex = spineIndex;
        state.sessionStart.offset = offset;
        if (progress !== null) state.sessionStart.progress = progress;
        return;
      }
      const upm = deltaSeconds > 0 ? (totalUnits * 60) / deltaSeconds : Infinity;
      if (deltaSeconds >= SPEED_MIN_SAMPLE_SECONDS && upm >= SPEED_MIN_UPM && upm <= SPEED_MAX_UPM) {
        _recordWindowSample(totalUnits, deltaSeconds);
      }
      // 无论采样入窗还是极速快翻/长时间静置被丢弃，均重置下一段起点
      state.sessionStart = _createSessionAnchor(location, progress, now);
    }

    function _extractFlushSpeedPayload(newStartProgress = null, options = {}) {
      if (!state.currentBookId || !state.isBookLoaded) return null;
      const preserveUnqualified = Boolean(options?.preserveUnqualified);
      const drainedSamples = _pendingSpeedSamples.length > 0 ? _pendingSpeedSamples.splice(0) : [];
      const prevSession = state.sessionStart ? { ...state.sessionStart } : null;
      let nextSession = state.sessionStart;

      if (!preserveUnqualified) {
        const now = Date.now();
        if (newStartProgress !== null && Number.isFinite(newStartProgress)) {
          nextSession = {
            spineIndex: state.sessionStart?.spineIndex ?? null,
            offset: state.sessionStart?.offset ?? 0,
            progress: newStartProgress,
            timestamp: now,
            activeSeconds: 0,
            carriedUnits: 0
          };
        } else {
          nextSession = null;
        }
        state.sessionStart = nextSession;
      }

      if (drainedSamples.length === 0) {
        return prevSession && !preserveUnqualified
          ? { sample: null, drainedSamples: [], prevSession, nextSession }
          : null;
      }
      return {
        sample: { samples: drainedSamples },
        drainedSamples,
        prevSession,
        nextSession
      };
    }

    // ── Location / Progress ───────────────────────────────────────────────────

    function _extractProgressFromLocation(location) {
      if (Number.isFinite(location?.percentage)) {
        return Math.min(1, Math.max(0, location.percentage / 100));
      }
      if (state.book && typeof state.book.progressFromAnchor === 'function' && Number.isInteger(location?.spineIndex)) {
        const p = state.book.progressFromAnchor(location.spineIndex, location.offset || 0, 0);
        if (Number.isFinite(p)) return Math.min(1, Math.max(0, p));
      }
      return null;
    }

    /**
     * relocated 事件主处理器。
     *
     * @param {object} location  EpubRenderer location 对象 { anchor, spineIndex, offset, href, percentage, page, total }
     */
    function onRelocated(location) {
      if (state.isResizing || !location) return;
      const anchor = location.anchor || null;
      if (!anchor) return;

      const now = Date.now();
      _settleElapsedActiveTime(now);
      _lastActivityAt = now;

      const progress = _extractProgressFromLocation(location);
      let percent = Number.isFinite(location.percentage)
        ? Math.round(location.percentage * 10) / 10
        : (progress !== null ? Math.round(progress * 1000) / 10 : null);

      if (progress !== null) {
        if (!state.isScrubbing && percent !== null) {
          ui.updateProgress(percent);
        }

        _updateLocalSpeedOnRelocated(location, progress);
        state.lastProgress = progress;
      }

      _ensureReadingTimer();
      updateReadingStats(location);

      if (typeof ui.updateProgressLocation === 'function') {
        if (Number.isInteger(location.page) && Number.isInteger(location.total) && location.total > 0) {
          ui.updateProgressLocation(`${location.page} / ${location.total}`);
        } else {
          ui.updateProgressLocation('');
        }
      }

      // 章节标题 + TOC 高亮（同章连续翻页跳过冗余目录递归）
      const currentHref = location.href || '';
      const currentBookId = state.currentBookId || '';
      if (currentHref && (currentHref !== _lastTocHref || currentBookId !== _lastTocBookId)) {
        _lastTocBookId = currentBookId;
        _lastTocHref = currentHref;
        const tocList = state.book?.toc || [];
        const tocItem = Utils.findTocItem(tocList, currentHref);
        const chapterLabel = tocItem ? Utils.getTocItemLabel(tocItem) : '';
        ui.updateChapterTitle(chapterLabel);
        _hooks.onChapterChange?.(currentHref);
      }

      if (!state.isRestoringPosition) {
        const anchorChanged = _isPositionChanged(anchor, state.currentStableAnchor);
        const percentChanged = _isPercentChanged(percent, state.lastPercent);

        if (anchorChanged || percentChanged) {
          state.currentStableAnchor = anchor;
          state.currentStableObservedAt = now;
          if (percent !== null) state.lastPercent = percent;
          schedulePositionSave(
            state.currentBookId,
            state.currentStableAnchor,
            state.lastPercent,
            state.currentStableObservedAt,
            state.bookEpoch || undefined
          );
        } else if (percent !== null) {
          state.lastPercent = percent;
        }
      } else if (percent !== null) {
        state.lastPercent = percent;
      }

      _updateBookmarkButtonState(location);
    }

    async function _updateBookmarkButtonState(locOverride = null) {
      if (!state.renderer || !state.isBookLoaded) return;
      const loc = locOverride || state.renderer.getCurrentLocation?.();
      if (!loc || (!loc.anchor && !loc.anchorDeferred)) return;
      const bookmarkSeq = ++_bookmarkStateSeq;
      const bookId = state.currentBookId;
      const expectedEpoch = state.bookEpoch || undefined;
      const tocItem = Utils.findTocItem(state.book?.toc || [], loc.href || '');
      const chapterName = tocItem ? Utils.getTocItemLabel(tocItem) : '';
      const progress = _extractProgressFromLocation(loc);
      try {
        const isBookmarked = await _hooks.isBookmarked?.(loc.anchor || '', chapterName, progress, loc.spineIndex);
        if (bookmarkSeq !== _bookmarkStateSeq || bookId !== state.currentBookId || expectedEpoch !== (state.bookEpoch || undefined)) return;
        ui.updateBookmarkButtonState(isBookmarked);
      } catch (e) {
        console.warn('[Persistence] bookmark state check failed:', e);
      }
    }

    // ── Reading Stats ─────────────────────────────────────────────────────────

    function updateReadingStats(locOverride = null) {
      if (!state.renderer || !state.book) return;

      const readStr = Utils.formatDuration(state.activeReadingSeconds);
      const speedEstimate = Utils.estimateReadingSpeed(
        state.cachedSpeed,
        state.contentUnitStatus
      );
      const speedStr = speedEstimate.unitsPerMinute !== null
        ? `${speedEstimate.unitsPerMinute}字/分钟`
        : (speedEstimate.isEstimating ? '估算中' : '--');

      let remainingStr = '--';
      const loc = locOverride || (typeof state.renderer.getCurrentLocation === 'function'
        ? state.renderer.getCurrentLocation()
        : null);
      const progress = loc ? _extractProgressFromLocation(loc) : (Number.isFinite(state.lastProgress) ? state.lastProgress : null);

      if (progress !== null) {
        const remainingProgress = 1 - progress;
        const eta = Utils.estimateRemainingMinutes({
          remainingProgress,
          cachedSpeed: state.cachedSpeed,
          session: state.sessionStart ? {
            startProgress: state.sessionStart.progress,
            lastProgress:  state.lastProgress,
            deltaSeconds:  _getSessionActiveSeconds(state.sessionStart)
          } : null
        });

        if (eta.minutes === null || eta.isEstimating) {
          remainingStr = '估算中';
        } else {
          remainingStr = Utils.formatDuration(Math.max(0, eta.minutes), true);
        }
      }

      ui.updateReadingStatsText(
        `阅读时长: ${readStr} | 阅读速度: ${speedStr} | 预计剩余: ${remainingStr}`
      );
    }

    // ── Reading Timer (M6 single-leader lock + background idle pause) ─────────

    let _timerLockRelease = null;
    let _timerLockDonePromise = null;
    let _timerLockBookId = null;
    let _timerLockSeq = 0;
    let _timerSyncUnsub = null;
    let _blurCheckTimer = null;
    let _isMounted = false;
    let _lastActivityAt = Date.now();

    function _hasDocumentFocus() {
      return typeof document === 'undefined' || typeof document.hasFocus !== 'function' || document.hasFocus();
    }

    function _cancelBlurCheck() {
      if (_blurCheckTimer) {
        clearTimeout(_blurCheckTimer);
        _blurCheckTimer = null;
      }
    }

    function _settleElapsedActiveTime(now = Date.now()) {
      if (_activeSince === null) return 0;
      if (!state.currentBookId || !state.isBookLoaded) {
        _activeSince = null;
        return 0;
      }
      const idleCapAt = _lastActivityAt + USER_IDLE_PAUSE_MS;
      const effectiveEnd = Math.min(now, idleCapAt);
      let addedSeconds = 0;
      if (effectiveEnd > _activeSince) {
        _activeCarryMs += (effectiveEnd - _activeSince);
        addedSeconds = Math.floor(_activeCarryMs / 1000);
        if (addedSeconds > 0) {
          _activeCarryMs -= addedSeconds * 1000;
          state.activeReadingSeconds = (Number.isFinite(state.activeReadingSeconds) ? state.activeReadingSeconds : 0) + addedSeconds;
          state.pendingReadingSeconds = _getPendingReadingSeconds() + addedSeconds;
          if (state.sessionStart) {
            state.sessionStart.activeSeconds = (Number(state.sessionStart.activeSeconds) || 0) + addedSeconds;
          }
        }
      }
      _activeSince = (document.hidden || !_hasDocumentFocus()) ? null : now;
      return addedSeconds;
    }

    function _releaseTimerLock(notifyPeers = true) {
      _timerLockSeq++;
      const prevBookId = _timerLockBookId;
      _timerLockBookId = null;
      if (_timerLockRelease) {
        const rel = _timerLockRelease;
        _timerLockRelease = null;
        const done = _timerLockDonePromise;
        try { rel(); } catch (_) { /* ignore */ }
        if (notifyPeers && prevBookId) {
          const broadcast = () => EpubStorage.notifyTimerReleased(prevBookId);
          if (done) done.then(broadcast);
          else broadcast();
        }
      }
    }

    function _stopReadingTimer(notifyPeers = true) {
      _cancelBlurCheck();
      _settleElapsedActiveTime();
      _activeSince = null;
      if (state.readingTimer) {
        clearInterval(state.readingTimer);
        state.readingTimer = null;
      }
      _releaseTimerLock(notifyPeers);
    }

    function _startTimerInterval() {
      if (state.readingTimer) clearInterval(state.readingTimer);
      _activeSince = Date.now();
      _lastStatsRefreshAt = _activeSince;
      // 10s 低频检查（替代 1Hz 常驻轮询，CPU 唤醒降 10x）；失焦/隐藏仅结算至最后一次真实交互时刻，既不把未知后台挂机算入时长，也不丢失失焦前活跃秒
      state.readingTimer = setInterval(() => {
        if (document.hidden || !_hasDocumentFocus() || !state.currentBookId || !state.isBookLoaded) {
          if (_activeSince !== null && state.currentBookId && state.isBookLoaded) {
            const safeEnd = Math.max(_activeSince, _lastActivityAt);
            _settleElapsedActiveTime(safeEnd);
          }
          _activeSince = null;
          _stopReadingTimer(true);
          return;
        }
        const now = Date.now();
        _settleElapsedActiveTime(now);
        if (_getPendingReadingSeconds() >= READING_TIME_FLUSH_INTERVAL_S) {
          flushSessionBundle(undefined, {
            nextStartProgress: state.lastProgress,
            preserveUnqualifiedSession: true,
            includeUnchangedPos: false
          });
        }
        const refreshStepMs = (state.activeReadingSeconds < READING_STATS_UPDATE_INTERVAL_S
          ? READING_STATS_FAST_UPDATE_INTERVAL_S
          : READING_STATS_UPDATE_INTERVAL_S) * 1000;
        if (now - _lastStatsRefreshAt >= refreshStepMs) {
          _lastStatsRefreshAt = now;
          updateReadingStats();
        }
      }, READING_TIMER_TICK_MS);
    }

    function startReadingTimer() {
      _cancelBlurCheck();
      if (document.hidden || !_hasDocumentFocus()) {
        _stopReadingTimer(false);
        return;
      }
      _lastActivityAt = Date.now();

      const bookId = state.currentBookId;
      const hasLocksApi = Boolean(
        bookId &&
        typeof navigator !== 'undefined' &&
        navigator.locks &&
        typeof navigator.locks.request === 'function'
      );

      // 幂等复用：已持有当前书的计时锁时直接确保 interval 存活，避免释放再抢锁的微任务竞态
      if (hasLocksApi && _timerLockBookId === bookId && _timerLockRelease) {
        if (!state.readingTimer) _startTimerInterval();
        return;
      }
      if (!hasLocksApi && state.readingTimer) {
        return;
      }

      const switchingBook = Boolean(_timerLockBookId && _timerLockBookId !== bookId);
      _stopReadingTimer(switchingBook);

      if (hasLocksApi) {
        const prevRelease = _timerLockDonePromise;
        const seq = ++_timerLockSeq;
        const acquire = () => {
          if (seq !== _timerLockSeq || document.hidden || state.currentBookId !== bookId) return;
          const req = navigator.locks.request(`epub-timer-${bookId}`, { ifAvailable: true }, (lock) => {
            if (!lock || seq !== _timerLockSeq || document.hidden || state.currentBookId !== bookId) {
              return;
            }
            _timerLockBookId = bookId;
            _startTimerInterval();
            return new Promise((resolve) => {
              _timerLockRelease = resolve;
            });
          }).catch(() => {
            if (seq === _timerLockSeq && !document.hidden && state.currentBookId === bookId) {
              _startTimerInterval();
            }
          });
          _timerLockDonePromise = req;
        };
        if (prevRelease) {
          prevRelease.then(acquire);
        } else {
          acquire();
        }
        return;
      }
      _startTimerInterval();
    }

    function _ensureReadingTimer() {
      if (_isMounted && !document.hidden && state.currentBookId && state.isBookLoaded && !state.readingTimer) {
        startReadingTimer();
      }
    }

    function flushSessionBundle(bookId = state.currentBookId, options = {}) {
      if (!bookId) return state.lastPositionSave || Promise.resolve();
      _settleElapsedActiveTime();
      const expectedEpoch = state.bookEpoch || undefined;
      const nextStartProgress = Number.isFinite(options?.nextStartProgress)
        ? options.nextStartProgress
        : null;
      const onlyIfChanged = options?.includeUnchangedPos === false;
      const pos = _extractFlushPositionPayload(onlyIfChanged);
      const readingSeconds = _extractFlushReadingTimePayload();
      const speedPayload = _extractFlushSpeedPayload(nextStartProgress, {
        preserveUnqualified: Boolean(options?.preserveUnqualifiedSession)
      });
      const speedSample = speedPayload?.sample || null;

      if (!pos && readingSeconds <= 0 && !speedSample) {
        return state.lastPositionSave || Promise.resolve();
      }
      const posAnchorAttempted = pos?.anchor || '';
      const posPercentAttempted = pos?.percentage;

      const syncFlushToken = options?.syncFallback
        ? EpubStorage.savePendingFlushSync(bookId, { pos, readingSeconds, speedSample }, expectedEpoch)
        : null;

      const hasDeltaPayload = readingSeconds > 0 || Boolean(speedSample);
      const idempotentToken = syncFlushToken || (hasDeltaPayload ? _nextFlushToken() : null);
      const bundlePayload = idempotentToken
        ? { pos, readingSeconds, speedSample, flushToken: idempotentToken }
        : { pos, readingSeconds, speedSample };

      const inFlightEntry = (!syncFlushToken && hasDeltaPayload)
        ? { bookId, expectedEpoch, pos, readingSeconds, speedSample, flushToken: idempotentToken, rescuedToken: null }
        : null;
      if (inFlightEntry) _inFlightFlushes.add(inFlightEntry);

      let idbWritePromise;
      try {
        idbWritePromise = Promise.resolve(EpubStorage.flushSessionBundle(bookId, bundlePayload, expectedEpoch));
      } catch (syncErr) {
        idbWritePromise = Promise.reject(syncErr);
      }
      const write = idbWritePromise
        .then((meta) => {
          if (inFlightEntry) {
            _inFlightFlushes.delete(inFlightEntry);
            if (inFlightEntry.rescuedToken) {
              EpubStorage.clearPendingFlushSync(bookId, inFlightEntry.rescuedToken);
            }
          }
          if (syncFlushToken) {
            EpubStorage.clearPendingFlushSync(bookId, syncFlushToken);
          }
          if (bookId === state.currentBookId && expectedEpoch === (state.bookEpoch || undefined) && meta) {
            if (posAnchorAttempted) {
              _lastPersistedAnchor = posAnchorAttempted;
              _lastPersistedPercent = posPercentAttempted;
            }
            if (Number.isFinite(meta.time)) {
              state.activeReadingSeconds = Math.max(
                Number.isFinite(state.activeReadingSeconds) ? state.activeReadingSeconds : 0,
                meta.time + _getPendingReadingSeconds()
              );
            }
            if (meta.speed) {
              state.cachedSpeed = { ...(state.cachedSpeed || {}), ...meta.speed };
            }
            updateReadingStats();
          }
          return meta;
        })
        .catch((e) => {
          if (inFlightEntry) _inFlightFlushes.delete(inFlightEntry);
          const hasWalBackup = Boolean(syncFlushToken || inFlightEntry?.rescuedToken);
          // 若已成功写入 localStorage syncFallback（含 pagehide 抢救），不再把同一批时长/样本回滚进内存，避免后续刷盘 + 重放造成双倍累计
          if (!hasWalBackup && bookId === state.currentBookId && expectedEpoch === (state.bookEpoch || undefined)) {
            if (readingSeconds > 0) {
              state.pendingReadingSeconds = _getPendingReadingSeconds() + readingSeconds;
            }
            if (Array.isArray(speedPayload?.drainedSamples) && speedPayload.drainedSamples.length > 0) {
              _pendingSpeedSamples = speedPayload.drainedSamples.concat(_pendingSpeedSamples);
            }
            if (speedPayload?.prevSession) {
              if (!state.sessionStart) {
                state.sessionStart = speedPayload.prevSession;
              } else if (speedPayload.nextSession && state.sessionStart === speedPayload.nextSession) {
                const extraActive = Number.isFinite(state.sessionStart.activeSeconds)
                  ? Math.max(0, state.sessionStart.activeSeconds)
                  : 0;
                state.sessionStart = {
                  ...speedPayload.prevSession,
                  activeSeconds: (Number(speedPayload.prevSession.activeSeconds) || 0) + extraActive
                };
              }
            }
            if (pos && pos.anchor && !state.posTimer && state.currentStableAnchor === pos.anchor) {
              schedulePositionSave(bookId, pos.anchor, pos.percentage, pos.observedAt);
            }
          }
          console.warn('[Persistence] flush session bundle failed:', e);
        });

      state.lastPositionSave = write;
      state.lastReadingTimeSave = write;
      return write;
    }

    // ── Visibility & Pagehide ─────────────────────────────────────────────────

    function _onVisibilityChange() {
      if (document.hidden) {
        _stopReadingTimer(true);
        if (state.currentBookId && state.isBookLoaded) {
          flushSessionBundle(undefined, { syncFallback: false });
        }
      } else {
        if (
          state.isBookLoaded &&
          Number.isFinite(state.lastProgress) &&
          state.lastProgress >= 0 &&
          state.lastProgress <= 1
        ) {
          const curLoc = typeof state.renderer?.getCurrentLocation === 'function'
            ? state.renderer.getCurrentLocation()
            : null;
          state.sessionStart = _createSessionAnchor(curLoc, state.lastProgress, Date.now());
        }
        if (state.currentBookId && state.isBookLoaded) {
          startReadingTimer();
          const syncBookId = state.currentBookId;
          const expectedEpoch = state.bookEpoch || undefined;
          Promise.resolve(EpubStorage.getBookMeta(syncBookId)).then((meta) => {
            if (!meta || syncBookId !== state.currentBookId || expectedEpoch !== (state.bookEpoch || undefined)) return;
            if (state.isRestoringPosition) return;
            const remoteObs = Number(meta.pos?.observedAt ?? meta.pos?.timestamp ?? 0);
            const pendingObs = Number(_pendingPositionSave?.observedAt || 0);
            const localObs = Math.max(Number(state.currentStableObservedAt || 0), pendingObs);
            const remoteAnchor = meta.pos?.anchor || '';
            if (
              remoteAnchor &&
              Number.isFinite(remoteObs) &&
              remoteObs > localObs &&
              remoteAnchor !== state.currentStableAnchor &&
              state.isLayoutStable &&
              !state.isResizing &&
              typeof state.renderer?.display === 'function'
            ) {
              state.currentStableAnchor = remoteAnchor;
              state.currentStableObservedAt = remoteObs;
              _lastPersistedAnchor = remoteAnchor;
              if (Number.isFinite(meta.pos.percentage)) {
                state.lastPercent = meta.pos.percentage;
                _lastPersistedPercent = meta.pos.percentage;
                state.lastProgress = Math.min(1, Math.max(0, meta.pos.percentage / 100));
              }
              if (_runtime && typeof _runtime.syncRemotePosition === 'function') {
                Promise.resolve(_runtime.syncRemotePosition(remoteAnchor)).catch((err) => {
                  console.warn('[Persistence] sync remote pos on visible failed:', err);
                });
              } else {
                const prevRestoring = state.isRestoringPosition;
                state.isRestoringPosition = true;
                Promise.resolve(state.renderer.display(remoteAnchor))
                  .catch((err) => {
                    console.warn('[Persistence] sync remote pos on visible failed:', err);
                  })
                  .finally(() => {
                    if (syncBookId === state.currentBookId && expectedEpoch === (state.bookEpoch || undefined)) {
                      state.isRestoringPosition = prevRestoring;
                    }
                  });
              }
            }
          }).catch((err) => {
            console.warn('[Persistence] visibility meta check failed:', err);
          });
        }
      }
    }

    function _onWindowBlur() {
      _cancelBlurCheck();
      // 切出浏览器或切到其他应用时 document.hasFocus() 立即为 false，直接停表省电；
      // 若仍为 true（如点击书页 <iframe id="epub-frame">），延迟一个宏任务复检，
      // 避免把焦点切入子 iframe 误判为窗口失焦。
      if (typeof document.hasFocus === 'function' && !document.hasFocus()) {
        _stopReadingTimer(true);
        return;
      }
      _blurCheckTimer = setTimeout(() => {
        _blurCheckTimer = null;
        if (typeof document.hasFocus === 'function' && document.hasFocus()) return;
        _stopReadingTimer(true);
      }, 0);
    }

    function _onWindowFocus() {
      _cancelBlurCheck();
      const now = Date.now();
      _settleElapsedActiveTime(now);
      _lastActivityAt = now;
      _ensureReadingTimer();
    }

    function _onUserActivity() {
      const now = Date.now();
      _settleElapsedActiveTime(now);
      _lastActivityAt = now;
      _ensureReadingTimer();
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    function _onPageHide() {
      _stopReadingTimer(true);
      if (state.currentBookId && state.isBookLoaded) {
        // 若 visibilitychange(hidden) 刚发起的异步 IDB 刷盘仍在途，沿用同一幂等 flushToken 补写 WAL，
        // 防止进程在 IDB 提交前被杀丢失时长/速度，同时保证 IDB 若成功提交时重放零双计。
        let rescuedAnchor = '';
        for (const entry of _inFlightFlushes) {
          if (entry.bookId !== state.currentBookId || entry.rescuedToken) continue;
          const tok = EpubStorage.savePendingFlushSync(
            entry.bookId,
            {
              pos: entry.pos,
              readingSeconds: entry.readingSeconds,
              speedSample: entry.speedSample,
              flushToken: entry.flushToken
            },
            entry.expectedEpoch
          );
          if (tok) {
            entry.rescuedToken = tok;
            if (entry.pos?.anchor) rescuedAnchor = entry.pos.anchor;
          }
        }
        const hasPendingWork = _getPendingReadingSeconds() > 0 ||
          _pendingSpeedSamples.length > 0 ||
          Boolean(state.posTimer) ||
          !rescuedAnchor ||
          rescuedAnchor !== state.currentStableAnchor;
        if (hasPendingWork) {
          flushSessionBundle(undefined, { syncFallback: true });
        }
      }
    }

    function mount() {
      _isMounted = true;
      document.addEventListener('visibilitychange', _onVisibilityChange);
      document.addEventListener('focusin', _onUserActivity);
      document.addEventListener('pointerdown', _onUserActivity);
      document.addEventListener('keydown', _onUserActivity);
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', _onPageHide);
        window.addEventListener('blur', _onWindowBlur);
        window.addEventListener('focus', _onWindowFocus);
      }
      if (_timerSyncUnsub) _timerSyncUnsub();
      let _shelfSyncSeq = 0;
      _timerSyncUnsub = EpubStorage.subscribeSync((msg) => {
        if (!msg) return;
        if (msg.type === 'backup-restored') {
          if (_isMounted && !document.hidden && state.isBookLoaded && state.currentBookId) {
            const bookId = state.currentBookId;
            const expectedEpoch = state.bookEpoch || undefined;
            const syncSeq = ++_shelfSyncSeq;
            EpubStorage.getBookMeta(bookId).then((meta) => {
              if (!_isMounted || syncSeq !== _shelfSyncSeq || !meta) return;
              if (bookId !== state.currentBookId || expectedEpoch !== (state.bookEpoch || undefined)) return;
              if (Number.isFinite(meta.time)) {
                state.activeReadingSeconds = Math.max(
                  Number.isFinite(state.activeReadingSeconds) ? state.activeReadingSeconds : 0,
                  meta.time + _getPendingReadingSeconds()
                );
              }
              if (meta.speed) state.cachedSpeed = { ...(state.cachedSpeed || {}), ...meta.speed };
              updateReadingStats();
            }).catch((err) => {
              console.warn('[Persistence] backup-restored stats refresh failed:', err);
            });
          }
          return;
        }
        if (!msg.bookId || msg.bookId !== state.currentBookId) return;
        if (msg.type === 'timer-released') {
          if (!document.hidden && _hasDocumentFocus() && !state.readingTimer && state.isBookLoaded) {
            startReadingTimer();
          }
        } else if (msg.type === 'shelf' && _isMounted && !document.hidden && state.isBookLoaded) {
          const bookId = state.currentBookId;
          const expectedEpoch = state.bookEpoch || undefined;
          const syncSeq = ++_shelfSyncSeq;
          EpubStorage.getBookMeta(bookId).then((meta) => {
            if (!_isMounted || syncSeq !== _shelfSyncSeq || !meta) return;
            if (bookId !== state.currentBookId || expectedEpoch !== (state.bookEpoch || undefined)) return;
            if (Number.isFinite(meta.time)) {
              state.activeReadingSeconds = Math.max(
                Number.isFinite(state.activeReadingSeconds) ? state.activeReadingSeconds : 0,
                meta.time + _getPendingReadingSeconds()
              );
            }
            if (meta.speed) {
              state.cachedSpeed = { ...(state.cachedSpeed || {}), ...meta.speed };
            }
            updateReadingStats();
          }).catch((err) => {
            console.warn('[Persistence] shelf sync stats refresh failed:', err);
          });
        }
      });
    }

    function unmount() {
      _isMounted = false;
      _bookmarkStateSeq++;
      _resetTocCache();
      _stopReadingTimer(true);
      if (_timerSyncUnsub) {
        _timerSyncUnsub();
        _timerSyncUnsub = null;
      }
      document.removeEventListener('visibilitychange', _onVisibilityChange);
      document.removeEventListener('focusin', _onUserActivity);
      document.removeEventListener('pointerdown', _onUserActivity);
      document.removeEventListener('keydown', _onUserActivity);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pagehide', _onPageHide);
        window.removeEventListener('blur', _onWindowBlur);
        window.removeEventListener('focus', _onWindowFocus);
      }
      if (state.currentBookId && state.isBookLoaded) {
        flushSessionBundle();
      } else {
        const pos = _extractFlushPositionPayload();
        if (state.currentBookId && pos) {
          _savePositionSafely(state.currentBookId, pos.anchor, pos.percentage, pos.observedAt, state.bookEpoch || undefined);
        }
      }
    }

    return {
      bindRuntime,
      mount,
      unmount,
      onRelocated,
      schedulePositionSave,
      flushSessionBundle,
      updateReadingStats,
      startReadingTimer,
      stopReadingTimer: _stopReadingTimer,
      ensureReadingTimer: _ensureReadingTimer,
      recordUserActivity: _onUserActivity,
      clearAnchorCache: _resetTocCache
    };
  }

  window.ReaderPersistence = { createReaderPersistence };
})();
