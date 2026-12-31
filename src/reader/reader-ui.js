/**
 * reader-ui.js — DOM 渲染与交互绑定
 *
 * 职责：
 *   - DOM 元素缓存（一次性查找）
 *   - 显隐 / 进度 / 主题 / 自定义样式更新
 *   - 所有事件监听注册（键盘、鼠标、拖拽、滑块、主题按钮……）
 *   - _applyTypographyToRenderer：字号/行高/字体变更时防抖同步给原生渲染器
 *   - setLayout 按钮状态同步
 *   - 书签按钮触发（实际写入由 Bookmarks 模块完成）
 *
 * 本层不直接操作 epub 内容文档 DOM，所有阅读行为通过 runtime.* 与 state.renderer.* 调用。
 * 所有 DOM 显隐必须使用 classList，禁止 style.* 直写。
 */
(function () {
  'use strict';

  const RESIZE_DEBOUNCE_MS = 250;
  const TYPOGRAPHY_REFLOW_DEBOUNCE_MS = 200;
  const DEFAULT_CUSTOM_BG = '#ffffff';
  const DEFAULT_CUSTOM_TEXT = '#333333';
  const PREF_SCHEMA = Utils.PREF_SCHEMA;

  const _setTimer = (fn, ms) => (typeof window !== 'undefined' && typeof window.setTimeout === 'function' ? window.setTimeout(fn, ms) : setTimeout(fn, ms));
  const _clearTimer = (id) => {
    if (id === null || id === undefined) return;
    if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(id);
    else clearTimeout(id);
  };

  function createReaderUi({ state, featureHooks = {} }) {
    const _hooks = featureHooks || {};
    let _runtime = null;
    let _isRuntimeBound = false;
    const _openLocalFileQueue = Utils.createSerialQueue({
      onError: (e) => {
        console.warn('[ReaderUi] previous local import failed:', e);
      }
    });
    let _resizeTimer = null;
    let _typographyDebounceTimer = null;
    let _syncUnsubscribe = null;
    let _eventAbortController = null;
    let _lastRepeatNavAt = 0;
    const _cleanups = [];

    function _getSignal() {
      if (!_eventAbortController && typeof AbortController === 'function') {
        _eventAbortController = new AbortController();
      }
      return _eventAbortController ? _eventAbortController.signal : undefined;
    }

    function _listen(target, type, handler, extraOpts) {
      if (!target || typeof target.addEventListener !== 'function') return;
      const signal = _getSignal();
      if (signal) {
        target.addEventListener(type, handler, { ...(extraOpts || {}), signal });
      } else {
        target.addEventListener(type, handler, extraOpts);
        _cleanups.push(() => target.removeEventListener?.(type, handler));
      }
    }

    // ── DOM Cache ─────────────────────────────────────────────────────────────

    const dom = {
      welcomeScreen:      document.getElementById('welcome-screen'),
      loadingOverlay:     document.getElementById('loading-overlay'),
      loadingText:        document.querySelector('#loading-overlay .loading-text'),
      readerMain:         document.getElementById('reader-main'),
      viewerContainer:    document.getElementById('epub-viewer'),
      bottomBar:          document.getElementById('bottom-bar'),
      toolbar:            document.getElementById('toolbar'),
      fileInput:          document.getElementById('file-input'),
      bookTitleEl:        document.getElementById('book-title'),
      chapterTitleEl:     document.getElementById('chapter-title'),
      btnPrev:            document.getElementById('btn-prev'),
      btnNext:            document.getElementById('btn-next'),
      btnNavBack:         document.getElementById('btn-nav-back'),
      btnNavForward:      document.getElementById('btn-nav-forward'),
      progressSlider:     document.getElementById('progress-slider'),
      progressCurrent:    document.getElementById('progress-current'),
      progressLocation:   document.getElementById('progress-location'),
      progressTime:       document.getElementById('progress-time'),
      fontSizeSlider:     document.getElementById('font-size-slider'),
      fontSizeValue:      document.getElementById('font-size-value'),
      lineHeightSlider:   document.getElementById('line-height-slider'),
      lineHeightValue:    document.getElementById('line-height-value'),
      fontFamilySelect:   document.getElementById('font-family-select'),
      paragraphIndentCheckbox: document.getElementById('paragraph-indent-checkbox'),
      readingWidthSelect: document.getElementById('reading-width-select'),
      spreadSelect:       document.getElementById('spread-select'),
      spreadSettingsGroup: document.getElementById('spread-settings-group'),
      settingsPanel:      document.getElementById('settings-panel'),
      customThemeOptions: document.getElementById('custom-theme-options'),
      customBgColor:      document.getElementById('custom-bg-color'),
      customTextColor:    document.getElementById('custom-text-color'),
      dragOverlay:        document.getElementById('drag-overlay'),
      btnBookmark:        document.getElementById('btn-bookmark'),
      sidebarOverlay:     document.getElementById('sidebar-overlay'),
      tocSidebar:         document.getElementById('sidebar'),
      bookmarksPanel:     document.getElementById('bookmarks-panel'),
      searchPanel:        document.getElementById('search-panel')
    };

    // ── Focus ─────────────────────────────────────────────────────────────────

    function ensureFocus() {
      if (document.activeElement && document.activeElement.tagName === 'IFRAME') {
        document.activeElement.blur();
      }
      window.focus();
    }

    function _savePreferencesSafely(prefs) {
      EpubStorage.savePreferences(prefs).catch((e) => {
        console.warn('[ReaderUi] save preferences failed:', e);
      });
    }

    // ── Visibility ────────────────────────────────────────────────────────────

    /**
     * 切换 reader 主界面可见性（欢迎屏 ↔ 阅读区）。
     * @param {boolean} isVisible  true = 显示阅读区，false = 显示欢迎屏
     */
    function setReaderVisible(isVisible) {
      dom.welcomeScreen?.classList.toggle('is-hidden', isVisible);
      dom.readerMain?.classList.toggle('is-visible', isVisible);
      dom.bottomBar?.classList.toggle('is-visible', isVisible);
    }

    /**
     * 清除 reader-main 的 error 样式（对应 showLoadError 设置的 reader-main-error）。
     */
    function clearReaderError() {
      const readerMain = dom.readerMain;
      if (!readerMain) return;
      readerMain.classList.remove('reader-main-error');
      readerMain.querySelector('.reader-error-wrapper')?.remove();
    }

    /**
     * 设置书名显示（同步 book-title 元素和 document.title）。
     * @param {string} title
     */
    function setBookTitle(title) {
      const bookTitle = title || state.currentFileName;
      if (dom.bookTitleEl) dom.bookTitleEl.textContent = bookTitle;
      document.title = bookTitle + ' - EPUB Reader';
      const rtl = _isRtlBook();
      if (dom.btnPrev) dom.btnPrev.title = rtl ? '下一页 (←)' : '上一页 (←)';
      if (dom.btnNext) dom.btnNext.title = rtl ? '上一页 (→)' : '下一页 (→)';
    }

    /**
     * 设置 reader-main 的 dimmed 状态（用于 prev 翻页章头特效）。
     * @param {boolean} dimmed
     */
    function setReaderDimmed(dimmed) {
      dom.readerMain?.classList.toggle('reader-main-dimmed', dimmed);
    }

    /**
     * 更新章节标题显示。
     * @param {string} title
     */
    function updateChapterTitle(title) {
      if (dom.chapterTitleEl) dom.chapterTitleEl.textContent = title;
    }

    /**
     * 更新书签按钮状态。
     * @param {boolean} isBookmarked
     */
    function updateBookmarkButtonState(isBookmarked) {
      const btn = dom.btnBookmark;
      if (btn) {
        btn.classList.toggle('active', isBookmarked);
        btn.title = isBookmarked ? '移除书签 (B)' : '添加书签 (B)';
      }
    }

    function updateHistoryButtons({ canGoBack = false, canGoForward = false } = {}) {
      if (dom.btnNavBack) dom.btnNavBack.disabled = !canGoBack;
      if (dom.btnNavForward) dom.btnNavForward.disabled = !canGoForward;
    }

    /**
     * 更新阅读统计文本（时长 + 历史平均字速 + ETA）。
     * @param {string} text
     */
    function updateReadingStatsText(text) {
      if (dom.progressTime) dom.progressTime.textContent = text;
    }

    function updateProgressLocation(text) {
      if (dom.progressLocation) dom.progressLocation.textContent = text || '';
    }

    function showLoading(show, message = '') {
      dom.loadingOverlay?.classList.toggle('is-hidden', !show);
      if (show && message && dom.loadingText) dom.loadingText.textContent = message;
    }

    function showLoadError(msg) {
      showLoading(false);
      setReaderDimmed(false);
      if (dom.welcomeScreen) dom.welcomeScreen.classList.add('is-hidden');
      if (dom.bookTitleEl) dom.bookTitleEl.textContent = 'EPUB Reader';
      document.title = 'EPUB Reader';
      if (dom.chapterTitleEl) dom.chapterTitleEl.textContent = '';
      updateProgressLocation('');
      updateBookmarkButtonState(false);
      if (dom.bottomBar) dom.bottomBar.classList.remove('is-visible');
      const rm = dom.readerMain;
      if (!rm) return;

      // 保留固定挂载节点 #epub-viewer，清空残留内容并替换旧错误提示；
      // 用户在错误页重新导入时，runtime 仍需复用同一个 #epub-viewer。
      const epubViewer = dom.viewerContainer || document.getElementById('epub-viewer');
      if (epubViewer) epubViewer.replaceChildren();
      const oldWrapper = rm.querySelector('.reader-error-wrapper');
      if (oldWrapper) oldWrapper.remove();

      const wrapper = document.createElement('div');
      wrapper.className = 'reader-error-wrapper';

      const icon = document.createElement('div');
      icon.className = 'reader-error-icon';
      icon.textContent = '📚';

      const title = document.createElement('h2');
      title.className = 'reader-error-title';
      title.textContent = '书籍加载失败';

      const detail = document.createElement('p');
      detail.className = 'reader-error-detail';
      detail.textContent = msg;

      const btn = document.createElement('button');
      btn.className = 'reader-error-btn';
      btn.textContent = '重新选择文件';
      btn.addEventListener('click', () => dom.fileInput && dom.fileInput.click());

      wrapper.append(icon, title, detail, btn);
      rm.appendChild(wrapper);
      rm.classList.remove('is-hidden');
      rm.classList.add('is-visible');
      rm.classList.add('reader-main-error');
    }

    // ── Progress ──────────────────────────────────────────────────────────────

    /**
     * @param {number} percent  0–100
     */
    function updateProgress(percent) {
      if (dom.progressSlider)  dom.progressSlider.value = percent.toFixed(1);
      if (dom.progressCurrent) dom.progressCurrent.textContent = percent.toFixed(1) + '%';
    }

    function _applyExternalPreferences(rawNext) {
      if (!rawNext || typeof rawNext !== 'object') return;
      const prev = Utils.normalizePreferences(state.prefs || {});
      const next = Utils.normalizePreferences(rawNext);
      const changed = { theme: false, typography: false, layout: false, spread: false };
      for (const [key, spec] of Object.entries(PREF_SCHEMA)) {
        if (next[key] !== prev[key]) changed[spec.category] = true;
      }
      if (!changed.layout && !changed.spread && !changed.typography && !changed.theme) return;

      state.prefs = next;
      syncPrefsToControls({ skipRendererTheme: true });
      if (!state.renderer || !state.isBookLoaded) return;

      if (changed.layout && _runtime && typeof _runtime.setLayout === 'function') {
        Promise.resolve(_runtime.setLayout(state.prefs.layout, { skipSave: true })).then(() => {
          if (changed.spread && typeof _runtime.setSpread === 'function') {
            return _runtime.setSpread(state.prefs.spread, { skipSave: true });
          }
        }).then(() => {
          if (changed.theme) applyThemeToRenderer(state.prefs.theme);
          if (changed.typography) _applyTypographyToRenderer();
        }).catch((e) => {
          console.warn('[ReaderUi] cross-tab setLayout failed:', e);
        });
        return;
      }
      if (changed.theme) {
        applyThemeToRenderer(state.prefs.theme);
      }
      if (changed.spread && _runtime && typeof _runtime.setSpread === 'function') {
        Promise.resolve(_runtime.setSpread(state.prefs.spread, { skipSave: true })).catch((e) => {
          console.warn('[ReaderUi] cross-tab setSpread failed:', e);
        });
      }
      if (changed.typography) {
        _applyTypographyToRenderer();
      }
    }

    function luminance(hexColor) {
      const lum = Utils.relativeLuminance?.(hexColor);
      return lum !== null && lum !== undefined ? lum : 0;
    }

    function contrastRatio(a, b) {
      const l1 = luminance(a);
      const l2 = luminance(b);
      const [bright, dark] = l1 > l2 ? [l1, l2] : [l2, l1];
      return (bright + 0.05) / (dark + 0.05);
    }

    function ensureReadableTheme(themeObj) {
      const bg = Utils.normalizeHexColor(themeObj?.bg) || DEFAULT_CUSTOM_BG;
      const fg = Utils.normalizeHexColor(themeObj?.color) || DEFAULT_CUSTOM_TEXT;
      const contrast = contrastRatio(bg, fg);
      const accent = Utils.normalizeHexColor(themeObj?.accent) || (
        contrastRatio(bg, '#c82342') >= contrastRatio(bg, '#ff6b81') ? '#c82342' : '#ff6b81'
      );
      if (contrast >= 4.5) return { bg, color: fg, accent };
      const darkContrast = contrastRatio(bg, '#1f2937');
      const lightContrast = contrastRatio(bg, '#f3f4f6');
      const fallback = darkContrast >= lightContrast ? '#1f2937' : '#f3f4f6';
      return { bg, color: fallback, accent };
    }

    function getActiveThemeColors(theme) {
      const themes = {
        light:  { bg: '#ffffff',  color: '#2d2d2d', accent: '#c82342' },
        dark:   { bg: '#1a1a1a',  color: '#d4d0c8', accent: '#ff6b81' },
        sepia:  { bg: '#f8f0dc',  color: '#3e2f1c', accent: '#9e3826' },
        green:  { bg: '#c7e6c1',  color: '#2b3a2b', accent: '#235e2c' },
        custom: {
          bg:    state.prefs.customBg,
          color: state.prefs.customText
        }
      };
      return ensureReadableTheme(themes[theme] || themes.light);
    }

    function _syncCustomHostThemeVars(theme) {
      const rootStyle = document.documentElement?.style;
      if (!rootStyle) return;
      const hostKeys = [
        'color-scheme',
        '--bg-primary', '--bg-secondary', '--bg-toolbar', '--bg-sidebar', '--bg-tooltip',
        '--text-primary', '--text-secondary', '--text-muted', '--text-accent', '--accent-btn-bg',
        '--border-color', '--btn-hover-bg', '--progress-bg', '--toc-active-bg', '--toc-hover-bg',
        '--reader-bg', '--reader-text'
      ];
      if (theme === 'custom') {
        const t = getActiveThemeColors('custom');
        const isDark = luminance(t.bg) < 0.25;
        rootStyle.setProperty?.('color-scheme', isDark ? 'dark' : 'light');
        rootStyle.setProperty?.('--reader-bg', t.bg);
        rootStyle.setProperty?.('--reader-text', t.color);
        rootStyle.setProperty?.('--bg-primary', isDark ? '#141414' : '#fafaf9');
        rootStyle.setProperty?.('--bg-secondary', isDark ? '#1f1f1f' : '#f4f4f5');
        rootStyle.setProperty?.('--bg-toolbar', `color-mix(in srgb, ${t.bg} 92%, ${isDark ? '#000000' : '#ffffff'})`);
        rootStyle.setProperty?.('--bg-sidebar', isDark ? '#1a1a1a' : '#ffffff');
        rootStyle.setProperty?.('--bg-tooltip', isDark ? '#262626' : '#ffffff');
        rootStyle.setProperty?.('--text-primary', isDark ? '#e8e6e3' : '#1c1917');
        rootStyle.setProperty?.('--text-secondary', isDark ? '#a39e93' : '#57534e');
        rootStyle.setProperty?.('--text-muted', isDark ? '#9a948e' : '#6e6a66');
        rootStyle.setProperty?.('--text-accent', t.accent);
        rootStyle.setProperty?.('--accent-btn-bg', '#c82342');
        rootStyle.setProperty?.('--border-color', isDark ? 'rgba(232, 230, 227, 0.1)' : 'rgba(28, 25, 23, 0.1)');
        rootStyle.setProperty?.('--btn-hover-bg', isDark ? 'rgba(232, 230, 227, 0.08)' : 'rgba(28, 25, 23, 0.06)');
        rootStyle.setProperty?.('--progress-bg', isDark ? 'rgba(232, 230, 227, 0.1)' : 'rgba(28, 25, 23, 0.08)');
        rootStyle.setProperty?.('--toc-active-bg', isDark ? 'rgba(255, 107, 129, 0.14)' : 'rgba(200, 35, 66, 0.1)');
        rootStyle.setProperty?.('--toc-hover-bg', isDark ? 'rgba(232, 230, 227, 0.06)' : 'rgba(28, 25, 23, 0.04)');
      } else {
        for (const k of hostKeys) rootStyle.removeProperty?.(k);
      }
    }

    function applyThemeToRenderer(theme) {
      _syncCustomHostThemeVars(theme);
      if (!state.renderer || typeof state.renderer.setThemeVars !== 'function') return;
      const t = getActiveThemeColors(theme);
      state.renderer.setThemeVars({ ...t, theme });
    }

    /**
     * 设置主题（data-theme + 按钮 active + customThemeOptions + renderer）。
     * @param {string}  theme
     * @param {boolean} save   是否持久化到 storage
     */
    function applyTheme(theme, save = true, options = null) {
      const normalizedTheme = PREF_SCHEMA.theme.sanitize(theme);
      document.documentElement.setAttribute('data-theme', normalizedTheme);
      state.prefs.theme = normalizedTheme;
      document.querySelectorAll('.theme-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.theme === normalizedTheme);
      });
      if (dom.customThemeOptions) {
        dom.customThemeOptions.classList.toggle('is-visible', normalizedTheme === 'custom');
      }
      if (options?.skipRenderer) _syncCustomHostThemeVars(normalizedTheme);
      else applyThemeToRenderer(normalizedTheme);
      if (save) _savePreferencesSafely({ theme: normalizedTheme });
    }

    function _syncReaderFontSizeVar(fontSize) {
      document.documentElement?.style?.setProperty?.('--reader-font-size', `${fontSize}px`);
    }

    function _applyTypographyToRenderer() {
      const prefs = Utils.normalizePreferences(state.prefs);
      _syncReaderFontSizeVar(prefs.fontSize);
      if (!state.renderer || typeof state.renderer.setTypography !== 'function' || !state.isBookLoaded) return;
      state.renderer.setTypography({
        fontSize: prefs.fontSize,
        lineHeight: prefs.lineHeight,
        fontFamily: prefs.fontFamily,
        paragraphIndent: prefs.paragraphIndent !== false,
        readingWidth: prefs.readingWidth
      });
    }

    function cancelReflow() {
      state.isResizing = false;
      _preResizeAnchor = null;
      if (_resizeTimer !== null) {
        _clearTimer(_resizeTimer);
        _resizeTimer = null;
      }
      if (_typographyDebounceTimer !== null) {
        _clearTimer(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
      }
    }

    function flushReflowBeforeNav() {
      let flushed = false;
      if (_typographyDebounceTimer !== null) {
        _clearTimer(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
        _applyTypographyToRenderer();
        flushed = true;
      }
      const hadPendingResize = _resizeTimer !== null || state.isResizing;
      if (_resizeTimer !== null) {
        _clearTimer(_resizeTimer);
        _resizeTimer = null;
      }
      _preResizeAnchor = null;
      if (hadPendingResize) {
        state.isResizing = false;
        try {
          if (state.renderer && state.isBookLoaded && typeof state.renderer.resize === 'function') {
            state.renderer.resize({ restoreAnchor: false });
          }
        } catch (e) {
          console.warn('[Ui] flushReflowBeforeNav resize failed:', e);
        }
        flushed = true;
      }
      return flushed;
    }

    // ── Panels ────────────────────────────────────────────────────────────────

    function hasAnyPanelOpen() {
      if (dom.sidebarOverlay?.classList.contains('visible')) return true;
      const panels = _sharedSidebarPanels();
      for (let i = 0; i < panels.length; i++) {
        if (panels[i]?.classList.contains('open')) return true;
      }
      return false;
    }

    function toggleSettings() {
      if (!dom.settingsPanel) return;
      if (dom.settingsPanel.classList.contains('open')) {
        closeSettings();
      } else {
        openExclusivePanel(dom.settingsPanel);
      }
    }
    function closeSettings() { closePanelWithOverlayCheck(dom.settingsPanel); }

    function _sharedSidebarPanels() {
      return [dom.tocSidebar, dom.bookmarksPanel, dom.searchPanel, dom.settingsPanel].filter(Boolean);
    }

    function openExclusivePanel(panelElement) {
      if (!panelElement) return;
      _hooks.closeFloatingPanels?.();
      _sharedSidebarPanels().forEach((panel) => {
        if (panel !== panelElement && panel.classList.contains('open')) {
          panel.classList.remove('open');
          if (panel === dom.searchPanel) {
            _hooks.closeSearch?.();
          } else if (panel === dom.tocSidebar) {
            _hooks.closeToc?.();
          } else if (panel === dom.bookmarksPanel) {
            _hooks.closeBookmarks?.();
          }
        }
      });
      panelElement.classList.add('open');
      dom.sidebarOverlay?.classList.add('visible');
    }

    function closePanelWithOverlayCheck(panelElement) {
      panelElement?.classList.remove('open');
      const hasOpenPanel = _sharedSidebarPanels().some((panel) => panel.classList.contains('open'));
      if (!hasOpenPanel) dom.sidebarOverlay?.classList.remove('visible');
    }

    function closeAllPanels() {
      closeSettings();
      _hooks.closeToc?.();
      _hooks.closeBookmarks?.();
      if (dom.searchPanel?.classList.contains('open')) {
        _hooks.closeSearch?.();
      }
      _hooks.closeFloatingPanels?.();
      dom.sidebarOverlay?.classList.remove('visible');
    }

    // ── Keyboard Nav ──────────────────────────────────────────────────────────

    function _hasOpenDialog() {
      return Boolean(document.querySelector?.('dialog[open]'));
    }

    function _hasFloatingPanelOpen() {
      return Boolean(
        document.getElementById('selection-toolbar')?.classList.contains('show') ||
        document.getElementById('note-popup')?.classList.contains('show')
      );
    }

    function _hasSearchNavBarOpen() {
      const navBar = document.getElementById('search-nav-bar');
      return Boolean(navBar && !navBar.classList.contains('is-hidden'));
    }

    // _runtime 在 bindRuntime 后注入
    function _handleKeyNav(e, runtime) {
      if (_hasOpenDialog()) return;
      if (!state.isBookLoaded) return;
      const active = document.activeElement;
      if (Utils.isEditableTarget(e.target, active)) {
        if (e.key === 'Escape') (e.target?.blur ? e.target : active)?.blur();
        return;
      }
      if (e.altKey) {
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat && !hasAnyPanelOpen() && runtime) {
          const altKey = String(e.key || '').toLowerCase();
          if (altKey === 'arrowleft') {
            e.preventDefault();
            e.stopImmediatePropagation();
            runtime.goBack?.();
          } else if (altKey === 'arrowright') {
            e.preventDefault();
            e.stopImmediatePropagation();
            runtime.goForward?.();
          }
        }
        return;
      }
      const key = e.key;
      const keyLower = String(key || '').toLowerCase();
      const isRtlTurn = _isRtlBook();
      switch (keyLower) {
        case 'escape':
          e.preventDefault();
          if (hasAnyPanelOpen() || _hasFloatingPanelOpen()) {
            closeAllPanels();
          } else if (_hasSearchNavBarOpen()) {
            _hooks.closeSearch?.({ navOnly: true });
          } else {
            closeAllPanels();
          }
          break;
        case 'arrowleft': case 'pageup':
          if (e.shiftKey || e.ctrlKey || e.metaKey || hasAnyPanelOpen()) return;
          e.preventDefault(); e.stopImmediatePropagation();
          if (e.repeat) {
            const now = Date.now();
            if (now - _lastRepeatNavAt < 120) return;
            _lastRepeatNavAt = now;
          }
          if (runtime) {
            if (keyLower === 'arrowleft' && isRtlTurn) runtime.next();
            else runtime.prev();
          }
          break;
        case 'arrowright': case 'pagedown':
          if (e.shiftKey || e.ctrlKey || e.metaKey || hasAnyPanelOpen()) return;
          e.preventDefault(); e.stopImmediatePropagation();
          if (e.repeat) {
            const now = Date.now();
            if (now - _lastRepeatNavAt < 120) return;
            _lastRepeatNavAt = now;
          }
          if (runtime) {
            if (keyLower === 'arrowright' && isRtlTurn) runtime.prev();
            else runtime.next();
          }
          break;
        case ' ':
          if (e.ctrlKey || e.metaKey || hasAnyPanelOpen()) return;
          e.preventDefault(); e.stopImmediatePropagation();
          if (e.repeat) {
            const now = Date.now();
            if (now - _lastRepeatNavAt < 120) return;
            _lastRepeatNavAt = now;
          }
          if (runtime) {
            if (e.shiftKey) runtime.prev();
            else runtime.next();
          }
          break;
        case 'arrowdown': case 'arrowup':
          if (e.shiftKey || e.ctrlKey || e.metaKey || hasAnyPanelOpen()) return;
          if (state.prefs.layout === 'scrolled' && runtime && typeof runtime.scrollByStep === 'function') {
            e.preventDefault(); e.stopImmediatePropagation();
            runtime.scrollByStep(keyLower === 'arrowdown' ? 96 : -96);
          }
          break;
        case 'home': case 'end':
          if (e.shiftKey || e.ctrlKey || e.metaKey || hasAnyPanelOpen()) return;
          if (state.prefs.layout === 'scrolled' && runtime && typeof runtime.scrollToEdge === 'function') {
            e.preventDefault(); e.stopImmediatePropagation();
            runtime.scrollToEdge(keyLower === 'home' ? 'start' : 'end');
          }
          break;
        case 't':
          if (!e.repeat && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            _hooks.toggleToc?.();
          }
          break;
        case 'f':
          if (!e.repeat && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            _hooks.toggleSearch?.();
          }
          break;
        case 'f3':
          if (!e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            if (e.shiftKey) _hooks.prevSearchMatch?.();
            else _hooks.nextSearchMatch?.();
          }
          break;
        case 'o':
          if (!e.repeat && !e.ctrlKey && !e.metaKey) dom.fileInput && dom.fileInput.click(); break;
        case 's':
          if (!e.repeat && !e.ctrlKey && !e.metaKey) { e.preventDefault(); toggleSettings(); } break;
        case 'b':
          if (!e.repeat && !e.ctrlKey && !e.metaKey) { e.preventDefault(); _toggleBookmarkAtCurrent(); }
          break;
        case 'h':
          if (!e.repeat && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            chrome.tabs.create({ url: chrome.runtime.getURL('home/home.html') });
          } break;
      }
    }

    async function _toggleBookmarkAtCurrent() {
      try {
        if (!state.renderer || !state.isBookLoaded) return;
        const loc = state.renderer.getCurrentLocation?.();
        if (!loc || !loc.anchor) return;
        const tocItem = Utils.findTocItem(state.book?.toc || [], loc.href || '', state.book?.spine);
        const chapterName = tocItem ? Utils.getTocItemLabel(tocItem) : '';
        const progress = Number.isFinite(loc.percentage) ? Math.min(1, Math.max(0, loc.percentage / 100)) : 0;
        await _hooks.toggleBookmark?.(loc.anchor, chapterName, progress, loc.spineIndex);
        const isBookmarked = await _hooks.isBookmarked?.(loc.anchor, chapterName, progress, loc.spineIndex);
        updateBookmarkButtonState(isBookmarked);
      } catch (err) {
        console.warn('[ReaderUi] toggle bookmark failed:', err);
      }
    }

    // ── Preferences Load ──────────────────────────────────────────────────────

    /**
     * 将已加载的 state.prefs 同步到 DOM 控件。
     */
    function syncPrefsToControls(options = null) {
      state.prefs = Utils.normalizePreferences(state.prefs);
      _syncReaderFontSizeVar(state.prefs.fontSize);
      if (dom.customBgColor)   dom.customBgColor.value   = state.prefs.customBg;
      if (dom.customTextColor) dom.customTextColor.value = state.prefs.customText;
      if (dom.fontSizeSlider) {
        dom.fontSizeSlider.value = state.prefs.fontSize;
        if (dom.fontSizeValue) dom.fontSizeValue.textContent = state.prefs.fontSize + 'px';
      }
      if (dom.lineHeightSlider) {
        dom.lineHeightSlider.value = Math.round(state.prefs.lineHeight * 10);
        if (dom.lineHeightValue) dom.lineHeightValue.textContent = state.prefs.lineHeight.toFixed(1);
      }
      if (dom.fontFamilySelect) dom.fontFamilySelect.value = state.prefs.fontFamily;
      if (dom.paragraphIndentCheckbox) {
        dom.paragraphIndentCheckbox.checked = state.prefs.paragraphIndent !== false;
      }
      if (dom.readingWidthSelect) {
        dom.readingWidthSelect.value = state.prefs.readingWidth || 'medium';
      }
      if (dom.spreadSelect) {
        dom.spreadSelect.value = state.prefs.spread || 'auto';
      }
      if (dom.spreadSettingsGroup) {
        dom.spreadSettingsGroup.classList.toggle('is-hidden', state.prefs.layout === 'scrolled');
      }
      document.querySelectorAll('.layout-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.layout === state.prefs.layout);
      });
      // 主题按钮
      applyTheme(state.prefs.theme, false, options?.skipRendererTheme ? { skipRenderer: true } : null);
    }

    // ── Event Binding ─────────────────────────────────────────────────────────

    let _lastWheelNavAt = 0;
    let _lastWheelEventAt = 0;
    let _lastWheelAbs = 0;
    let _wheelAccum = 0;
    let _wheelDir = 0;
    function _handleWheelNav(e) {
      if (!state.isBookLoaded || !state.renderer) return false;
      if (state.prefs.layout === 'scrolled') return false;
      if (e?.ctrlKey || e?.metaKey) return false;
      e?.preventDefault?.();
      if (!_runtime) return false;
      const rawDeltaX = Number(e?.deltaX) || 0;
      const rawDeltaY = Number(e?.deltaY) || 0;
      const scale = e?.deltaMode === 1 ? 40 : (e?.deltaMode === 2 ? 400 : 1);
      const deltaX = rawDeltaX * scale;
      const deltaY = rawDeltaY * scale;
      const absX = Math.abs(deltaX);
      const absY = Math.abs(deltaY);
      const primaryAbs = Math.max(absX, absY);
      if (primaryAbs < 1) return false;

      const isRtlTurn = _isRtlBook();
      const forward = absY >= absX
        ? deltaY > 0
        : (isRtlTurn ? deltaX < 0 : deltaX > 0);
      const dir = forward ? 1 : -1;
      const now = Date.now();
      const gap = now - _lastWheelEventAt;
      const prevAbs = _lastWheelAbs;
      _lastWheelEventAt = now;
      _lastWheelAbs = primaryAbs;

      // 触控板惯性尾波抑制：翻页后 550ms 内持续衰减的同向连续流忽略，新起手势（间隔 > 140ms 或幅值显著反弹）立即放行
      const inCooldown = (now - _lastWheelNavAt) < 180;
      const isInertiaTail = dir === _wheelDir &&
        (now - _lastWheelNavAt) < 550 &&
        gap < 140 &&
        primaryAbs <= prevAbs + 2 &&
        primaryAbs < 80;
      if (inCooldown || isInertiaTail) {
        _wheelAccum = 0;
        return false;
      }

      if (gap > 160 || dir !== _wheelDir) {
        _wheelAccum = 0;
      }
      _wheelDir = dir;
      _wheelAccum += primaryAbs;
      if (_wheelAccum < 24) return false;

      _wheelAccum = 0;
      _lastWheelNavAt = now;
      if (forward) _runtime.next();
      else _runtime.prev();
      return true;
    }

    function _isRtlBook() {
      return state.book?.metadata?.writingMode === 'vertical-rl' ||
        state.book?.metadata?.direction === 'rtl' ||
        state.book?.writingMode === 'vertical-rl' ||
        state.book?.direction === 'rtl';
    }

    function bindNavigation() {
      _listen(dom.btnPrev, 'click', () => {
        if (!_runtime) return;
        if (_isRtlBook()) _runtime.next();
        else _runtime.prev();
      });
      _listen(dom.btnNext, 'click', () => {
        if (!_runtime) return;
        if (_isRtlBook()) _runtime.prev();
        else _runtime.next();
      });
      _listen(dom.btnNavBack, 'click', () => _runtime && _runtime.goBack?.());
      _listen(dom.btnNavForward, 'click', () => _runtime && _runtime.goForward?.());

      _listen(dom.readerMain, 'wheel', (e) => _handleWheelNav(e), { passive: false });

      _listen(dom.readerMain, 'click', () => ensureFocus());

      _listen(document, 'keydown', (e) => _handleKeyNav(e, _runtime));
    }

    function bindProgress() {
      if (!dom.progressSlider) return;
      const clearScrubbing = () => {
        state.isScrubbing = false;
      };
      _listen(dom.progressSlider, 'input', (e) => {
        state.isScrubbing = true;
        if (dom.progressCurrent) {
          dom.progressCurrent.textContent = parseFloat(e.target.value).toFixed(1) + '%';
        }
      });
      _listen(dom.progressSlider, 'pointerup', () => {
        clearScrubbing();
        dom.progressSlider.blur?.();
      });
      _listen(dom.progressSlider, 'pointercancel', () => {
        clearScrubbing();
        dom.progressSlider.blur?.();
      });
      _listen(dom.progressSlider, 'keyup', clearScrubbing);
      _listen(dom.progressSlider, 'blur', clearScrubbing);
      _listen(dom.progressSlider, 'change', (e) => {
        state.isScrubbing = false;
        if (!state.book) {
          const resetPercent = state.lastProgress != null ? (state.lastProgress * 100).toFixed(1) : '0.0';
          dom.progressSlider.value = resetPercent;
          if (dom.progressCurrent) {
            dom.progressCurrent.textContent = resetPercent + '%';
          }
          dom.progressSlider.blur?.();
          return;
        }
        if (_runtime) _runtime.displayPercentage(parseFloat(e.target.value));
        dom.progressSlider.blur?.();
      });
      _listen(dom.progressSlider, 'keydown', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!_runtime) return;
          const isRtlTurn = _isRtlBook();
          if (e.key === 'ArrowLeft') {
            if (isRtlTurn) _runtime.next(); else _runtime.prev();
          } else {
            if (isRtlTurn) _runtime.prev(); else _runtime.next();
          }
        }
      });
    }

    function bindLayoutSettings() {
      document.querySelectorAll('.layout-btn').forEach((btn) => {
        _listen(btn, 'click', () => {
          if (!_runtime) return;
          const targetLayout = btn.dataset.layout;
          if (dom.spreadSettingsGroup) {
            dom.spreadSettingsGroup.classList.toggle('is-hidden', targetLayout === 'scrolled');
          }
          Promise.resolve(_runtime.setLayout(targetLayout)).catch((e) => {
            console.warn('[ReaderUi] layout switch failed:', e);
          });
        });
      });
    }

    function _bindCustomColor(inputEl, prefKey, fallbackHex) {
      if (!inputEl) return;
      _listen(inputEl, 'input', (e) => {
        state.prefs[prefKey] = Utils.normalizeHexColor(e.target.value) || fallbackHex;
        if (state.prefs.theme === 'custom') applyThemeToRenderer('custom');
      });
      _listen(inputEl, 'change', (e) => {
        _savePreferencesSafely({ [prefKey]: Utils.normalizeHexColor(e.target.value) || fallbackHex });
      });
    }

    function bindTheme() {
      document.querySelectorAll('.theme-btn').forEach((btn) => {
        _listen(btn, 'click', () => applyTheme(btn.dataset.theme));
      });
      if (dom.customBgColor && dom.customTextColor) {
        _bindCustomColor(dom.customBgColor, 'customBg', DEFAULT_CUSTOM_BG);
        _bindCustomColor(dom.customTextColor, 'customText', DEFAULT_CUSTOM_TEXT);
      }
    }

    // 原生 EpubRenderer.setTypography()/resize() 均为同步方法并自带 { turnType: 'reflow' }，
    // 无需过时异步重排锁拦截 relocated 事件，直接透传以保障测速抗重排污染。
    function _scheduleTypographyReflow() {
      if (_typographyDebounceTimer !== null) {
        _clearTimer(_typographyDebounceTimer);
      }
      _typographyDebounceTimer = _setTimer(() => {
        _typographyDebounceTimer = null;
        _applyTypographyToRenderer();
      }, TYPOGRAPHY_REFLOW_DEBOUNCE_MS);
    }

    function _flushTypographyReflow() {
      if (_typographyDebounceTimer !== null) {
        _clearTimer(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
        _applyTypographyToRenderer();
      }
    }

    function _applyImmediateTypography(key, val) {
      state.prefs[key] = val;
      if (_typographyDebounceTimer !== null) {
        _clearTimer(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
      }
      _applyTypographyToRenderer();
      _savePreferencesSafely({ [key]: val });
    }

    function bindTypography() {
      _listen(dom.fontSizeSlider, 'input', (e) => {
        const size = PREF_SCHEMA.fontSize.sanitize(Number(e.target.value));
        e.target.value = size;
        if (dom.fontSizeValue) dom.fontSizeValue.textContent = size + 'px';
        state.prefs.fontSize = size;
        _scheduleTypographyReflow();
      });
      _listen(dom.fontSizeSlider, 'change', (e) => {
        _flushTypographyReflow();
        _savePreferencesSafely({ fontSize: PREF_SCHEMA.fontSize.sanitize(Number(e.target.value)) });
      });

      _listen(dom.lineHeightSlider, 'input', (e) => {
        const val = PREF_SCHEMA.lineHeight.sanitize(Number(e.target.value) / 10);
        e.target.value = Math.round(val * 10);
        if (dom.lineHeightValue) dom.lineHeightValue.textContent = val.toFixed(1);
        state.prefs.lineHeight = val;
        _scheduleTypographyReflow();
      });
      _listen(dom.lineHeightSlider, 'change', (e) => {
        _flushTypographyReflow();
        _savePreferencesSafely({ lineHeight: PREF_SCHEMA.lineHeight.sanitize(Number(e.target.value) / 10) });
      });

      _listen(dom.fontFamilySelect, 'change', (e) => {
        const fontFamily = PREF_SCHEMA.fontFamily.sanitize(e.target.value);
        e.target.value = fontFamily;
        _applyImmediateTypography('fontFamily', fontFamily);
      });

      _listen(dom.paragraphIndentCheckbox, 'change', (e) => {
        _applyImmediateTypography('paragraphIndent', Boolean(e.target.checked));
      });

      _listen(dom.readingWidthSelect, 'change', (e) => {
        const readingWidth = PREF_SCHEMA.readingWidth.sanitize(e.target.value);
        e.target.value = readingWidth;
        _applyImmediateTypography('readingWidth', readingWidth);
      });

      _listen(dom.spreadSelect, 'change', (e) => {
        const spread = PREF_SCHEMA.spread.sanitize(e.target.value);
        state.prefs.spread = spread;
        e.target.value = spread;
        _savePreferencesSafely({ spread });
        if (state.isBookLoaded && _runtime && typeof _runtime.setSpread === 'function') {
          Promise.resolve(_runtime.setSpread(spread, { skipSave: true })).catch((err) => {
            console.warn('[ReaderUi] spreadSelect setSpread failed:', err);
          });
        }
      });
    }

    function bindPanelState() {
      _listen(document.getElementById('btn-settings'), 'click', () => toggleSettings());
      _listen(document.getElementById('btn-settings-close'), 'click', () => closeSettings());
      _listen(document.getElementById('btn-bookmark'), 'click', () => _toggleBookmarkAtCurrent());

      _listen(document, 'click', (e) => {
        if (!hasAnyPanelOpen()) return;
        const isInsidePanel = e.target?.closest?.(
          '#settings-panel, #bookmarks-panel, #sidebar, #search-panel, #search-nav-bar, .toolbar-btn, .annotation-popup, #note-popup, #selection-toolbar'
        );
        if (!isInsidePanel) closeAllPanels();
      });
    }

    function bindDragAndDrop() {
      Utils.bindFileDropOverlay(dom.dragOverlay, async (files) => {
        if (!files || files.length === 0) return;
        if (_runtime) await openLocalFiles(files, _runtime);
      }, { listen: _listen, target: document });
    }

    let _resizeBound = false;
    let _preResizeAnchor = null;
    function bindResize() {
      if (_resizeBound) return;
      _resizeBound = true;
      _listen(window, 'resize', () => {
        if (!state.renderer || !state.isBookLoaded) return;
        if (!state.isResizing) {
          _preResizeAnchor = state.currentStableAnchor || null;
        }
        state.isResizing = true;
        if (_resizeTimer !== null) _clearTimer(_resizeTimer);
        const resizeTimer = _setTimer(() => {
          if (_resizeTimer === resizeTimer) _resizeTimer = null;
          const anchorToRestore = _preResizeAnchor;
          _preResizeAnchor = null;
          state.isResizing = false;
          try {
            if (state.renderer && state.isBookLoaded && typeof state.renderer.resize === 'function') {
              state.renderer.resize(anchorToRestore);
            }
          } catch (e) {
            console.warn('[Ui] bindResize failed:', e);
          }
        }, RESIZE_DEBOUNCE_MS);
        _resizeTimer = resizeTimer;
      });
    }

    async function _openLocalFiles(files, runtime) {
      const rawList = Array.isArray(files)
        ? files
        : (files && typeof files[Symbol.iterator] === 'function' ? Array.from(files) : [files]);
      const fileList = rawList.filter((f) => f && f.name && f.name.toLowerCase().endsWith('.epub'));
      const skippedInvalidCount = Math.max(0, rawList.length - fileList.length);
      if (fileList.length === 0) {
        if (rawList.length > 0) {
          Utils.showToast('请选择有效的 .epub 格式电子书文件。', 'warn');
        }
        return;
      }

      // 用户主动选择本地文件后，作废尚未完成的 URL 缓存书籍加载，
      // 避免旧任务在导入完成后入队并覆盖本次选择。
      if (runtime && typeof runtime.cancelPendingLoad === 'function') {
        runtime.cancelPendingLoad();
      }

      const isQuotaErr = Utils.isQuotaError;
      const reportImportFailure = (message) => {
        showLoading(false);
        if (state.isBookLoaded && state.renderer) {
          Utils.showToast(message, 'error');
          return;
        }
        showLoadError(message);
      };
      try {
        showLoading(true);
        let firstResult = null;
        let hasQuotaFailure = false;
        const batch = await EpubStorage.importEpubFiles(fileList, { pinFirst: true });
        if (batch.imported && batch.imported.length > 0) {
          const first = batch.imported[0];
          firstResult = { res: first, file: first.fileData || fileList[0] };
        }
        hasQuotaFailure = Array.isArray(batch.failed) && batch.failed.some((f) => isQuotaErr(f?.error));
        const failedCount = (batch.failed?.length || 0) + (batch.invalidCount || 0) + skippedInvalidCount;
        if (firstResult && failedCount > 0) {
          const quotaHint = hasQuotaFailure ? '（存储空间不足）' : '';
          Utils.showToast(`已打开首本电子书，另有 ${failedCount} 个文件导入失败或格式无效${quotaHint}。`, 'warn');
        }
        if (firstResult) {
          const { bookId, fileData } = firstResult.res;
          const fileName = firstResult.res.filename || firstResult.file?.name || fileList[0]?.name || '';
          await runtime.openBook(fileData || firstResult.file, bookId, fileName);
          const readerUrl = chrome.runtime.getURL('reader/reader.html') +
            '?bookId=' + encodeURIComponent(bookId);
          window.history?.replaceState?.(null, '', readerUrl);
        } else if (hasQuotaFailure) {
          reportImportFailure('浏览器存储空间不足，请在书架清理部分书籍缓存或释放磁盘空间后重试');
        } else {
          reportImportFailure('无法加载所选 EPUB 文件');
        }
      } catch (err) {
        console.error('[ReaderUi] failed to open local files:', err);
        if (isQuotaErr(err)) {
          reportImportFailure('浏览器存储空间不足，请在书架清理部分书籍缓存或释放磁盘空间后重试');
        } else {
          reportImportFailure('无法加载此 EPUB 文件: ' + err.message);
        }
      }
    }

    function openLocalFiles(files, runtime) {
      return _openLocalFileQueue.enqueue(() => _openLocalFiles(files, runtime));
    }

    /**
     * 注册所有顶层事件监听，必须在 runtime 实例化后调用。
     */
    function bindRuntime(runtime) {
      _runtime = runtime;
      if (_isRuntimeBound) return;
      _isRuntimeBound = true;

      _listen(document.getElementById('welcome-open-btn'), 'click', () => {
        dom.fileInput && dom.fileInput.click();
      });
      _listen(document.getElementById('btn-open'), 'click', () => {
        dom.fileInput && dom.fileInput.click();
      });
      _listen(document.getElementById('btn-home'), 'click', () => {
        chrome.tabs.create({ url: chrome.runtime.getURL('home/home.html') });
      });

      _listen(dom.fileInput, 'change', async (e) => {
        const files = e.target.files;
        if (!files || files.length === 0) return;
        if (_runtime) await openLocalFiles(files, _runtime);
        e.target.value = '';
      });

      bindNavigation();
      bindProgress();
      bindLayoutSettings();
      bindTheme();
      bindTypography();
      bindPanelState();
      bindDragAndDrop();
      bindResize();

      _syncUnsubscribe = EpubStorage.subscribeSync((msg) => {
        if (msg && (msg.type === 'prefs' || msg.type === 'backup-restored') && msg.prefs) {
          _applyExternalPreferences(msg.prefs);
        }
      });
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    function mount() {
      syncPrefsToControls();
      if (_isRuntimeBound) bindResize();
    }

    function unmount() {
      cancelReflow();
      while (_cleanups.length > 0) {
        const off = _cleanups.pop();
        off();
      }
      _resizeBound = false;
      _isRuntimeBound = false;
      if (_eventAbortController) {
        _eventAbortController.abort();
        _eventAbortController = null;
      }
      if (_syncUnsubscribe) {
        _syncUnsubscribe();
        _syncUnsubscribe = null;
      }
    }

    return {
      mount,
      unmount,
      cancelReflow,
      flushReflowBeforeNav,
      bindRuntime,
      openLocalFiles,
      setReaderVisible,
      clearReaderError,
      setBookTitle,
      setReaderDimmed,
      updateChapterTitle,
      updateBookmarkButtonState,
      updateHistoryButtons,
      updateReadingStatsText,
      updateProgressLocation,
      showLoading,
      showLoadError,
      updateProgress,
      applyTheme,
      applyThemeToRenderer,
      getActiveThemeColors,
      getViewerContainer: () => dom.viewerContainer || null,
      ensureFocus,
      handleKeyNav: (e) => _handleKeyNav(e, _runtime),
      handleWheelNav: (e) => _handleWheelNav(e),
      hasAnyPanelOpen,
      closeAllPanels,
      openExclusivePanel,
      closePanelWithOverlayCheck,
      syncPrefsToControls,
      applyExternalPreferences: _applyExternalPreferences
    };
  }

  window.ReaderUi = { createReaderUi };
})();
