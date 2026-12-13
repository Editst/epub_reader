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
  const DEFAULT_THEME = 'light';
  const DEFAULT_CUSTOM_BG = '#ffffff';
  const DEFAULT_CUSTOM_TEXT = '#333333';
  const DEFAULT_FONT_SIZE = 18;
  const DEFAULT_LINE_HEIGHT = 1.8;
  const VALID_THEMES = new Set(['light', 'dark', 'sepia', 'green', 'custom']);
  const VALID_LAYOUTS = new Set(['paginated', 'scrolled']);
  const VALID_SPREADS = new Set(['auto', 'none']);
  const VALID_FONT_FAMILIES = new Set([
    '',
    "'Noto Serif SC', 'Source Han Serif CN', serif",
    "'Noto Sans SC', 'Source Han Sans CN', sans-serif",
    "'LXGW WenKai', '楷体', KaiTi, serif",
    'serif',
    'sans-serif'
  ]);

  function normalizeHexColor(input) {
    if (typeof input !== 'string') return null;
    const val = input.trim();
    if (!/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(val)) return null;
    if (val.length === 4) {
      return '#' + val.slice(1).split('').map(ch => ch + ch).join('').toLowerCase();
    }
    return val.toLowerCase();
  }

  function normalizeNumber(value, fallback, min, max) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  }

  const PREF_SCHEMA = Object.freeze({
    theme:           { default: DEFAULT_THEME, sanitize: (v) => (VALID_THEMES.has(v) ? v : DEFAULT_THEME), category: 'theme' },
    customBg:        { default: DEFAULT_CUSTOM_BG, sanitize: (v) => normalizeHexColor(v) || DEFAULT_CUSTOM_BG, category: 'theme' },
    customText:      { default: DEFAULT_CUSTOM_TEXT, sanitize: (v) => normalizeHexColor(v) || DEFAULT_CUSTOM_TEXT, category: 'theme' },
    fontFamily:      { default: '', sanitize: (v) => (VALID_FONT_FAMILIES.has(v) ? v : ''), category: 'typography' },
    fontSize:        { default: DEFAULT_FONT_SIZE, sanitize: (v) => normalizeNumber(v, DEFAULT_FONT_SIZE, 12, 32), category: 'typography' },
    lineHeight:      { default: DEFAULT_LINE_HEIGHT, sanitize: (v) => normalizeNumber(v, DEFAULT_LINE_HEIGHT, 1.2, 3), category: 'typography' },
    paragraphIndent: { default: true, sanitize: (v) => (typeof v === 'boolean' ? v : true), category: 'typography' },
    layout:          { default: 'paginated', sanitize: (v) => (VALID_LAYOUTS.has(v) ? v : 'paginated'), category: 'layout' },
    spread:          { default: 'auto', sanitize: (v) => (VALID_SPREADS.has(v) ? v : 'auto'), category: 'spread' }
  });

  // isolated 测试沙箱可能没有全局定时器；浏览器环境始终走 window.setTimeout。
  function _safeSetTimeout(fn, ms) {
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      return window.setTimeout(fn, ms);
    }
    if (typeof setTimeout === 'function') {
      return setTimeout(fn, ms);
    }
    if (typeof fn === 'function') fn();
    return null;
  }

  function _safeClearTimeout(id) {
    if (id === null || id === undefined) return;
    if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
      window.clearTimeout(id);
      return;
    }
    if (typeof clearTimeout === 'function') {
      clearTimeout(id);
    }
  }

  function createReaderUi({ state }) {
    let _runtime = null;
    let _isRuntimeBound = false;
    let _openLocalFileQueue = Promise.resolve();
    let _resizeTimer = null;
    let _persistence = null;
    let _typographyDebounceTimer = null;
    let _typographyToken = null;
    let _reflowSeq = 0;
    let _reflowOwner = null;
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
      const opts = signal ? { ...(extraOpts || {}), signal } : extraOpts;
      target.addEventListener(type, handler, opts);
      _cleanups.push(() => target.removeEventListener?.(type, handler));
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
      const epubViewer = document.getElementById('epub-viewer');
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
      const prev = normalizePreferences(state.prefs || {});
      const next = normalizePreferences(rawNext);
      const changed = { theme: false, typography: false, layout: false, spread: false };
      for (const [key, spec] of Object.entries(PREF_SCHEMA)) {
        if (next[key] !== prev[key]) changed[spec.category] = true;
      }
      if (!changed.layout && !changed.spread && !changed.typography && !changed.theme) return;

      state.prefs = next;
      syncPrefsToControls();
      if (!state.renderer || !state.isBookLoaded) return;

      if (changed.theme) {
        applyThemeToRenderer(state.prefs.theme);
      }
      if (changed.layout && _runtime && typeof _runtime.setLayout === 'function') {
        Promise.resolve(_runtime.setLayout(state.prefs.layout, { skipSave: true })).then(() => {
          if (changed.theme) applyThemeToRenderer(state.prefs.theme);
          if (changed.typography) _applyTypographyToRenderer();
        }).catch((e) => {
          console.warn('[ReaderUi] cross-tab setLayout failed:', e);
        });
        return;
      }
      if (changed.spread) {
        if (_runtime && typeof _runtime.setSpread === 'function') {
          Promise.resolve(_runtime.setSpread(state.prefs.spread, { skipSave: true })).catch((e) => {
            console.warn('[ReaderUi] cross-tab setSpread failed:', e);
          });
        } else if (typeof state.renderer.setSpread === 'function') {
          state.renderer.setSpread(state.prefs.spread);
        }
      }
      if (changed.typography) {
        _applyTypographyToRenderer();
      }
    }

    let _visibilityBound = false;
    function _bindVisibilitySync() {
      if (_visibilityBound) return;
      _visibilityBound = true;
      _listen(document, 'visibilitychange', async () => {
        if (document.visibilityState !== 'visible') return;
        try {
          const [freshPrefs, freshBook] = await Promise.all([
            EpubStorage.getPreferences().catch(() => null),
            state.currentBookId && state.isBookLoaded
              ? EpubStorage.getBookMeta(state.currentBookId).catch(() => undefined)
              : Promise.resolve(undefined)
          ]);
          if (freshPrefs) _applyExternalPreferences(freshPrefs);
          if (
            state.currentBookId &&
            state.isBookLoaded &&
            freshBook !== undefined &&
            (!freshBook || (state.bookEpoch && freshBook.epoch && freshBook.epoch !== state.bookEpoch))
          ) {
            if (_runtime && typeof _runtime.discardDeletedBook === 'function' && _runtime.discardDeletedBook(state.currentBookId)) {
              showLoadError('这本书已从书架删除。若要继续阅读，请重新导入 EPUB 文件。');
            }
          }
        } catch (err) {
          console.warn('[ReaderUi] visibility recheck failed:', err);
        }
      });
    }

    function normalizePreferences(prefs) {
      const source = prefs && typeof prefs === 'object' ? prefs : {};
      const out = { ...source };
      for (const [key, spec] of Object.entries(PREF_SCHEMA)) {
        out[key] = spec.sanitize(source[key]);
      }
      return out;
    }

    function luminance(hexColor) {
      const [r, g, b] = [1, 3, 5]
        .map((idx) => parseInt(hexColor.slice(idx, idx + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    function contrastRatio(a, b) {
      const l1 = luminance(a);
      const l2 = luminance(b);
      const [bright, dark] = l1 > l2 ? [l1, l2] : [l2, l1];
      return (bright + 0.05) / (dark + 0.05);
    }

    function ensureReadableTheme(themeObj) {
      const bg = normalizeHexColor(themeObj?.bg) || DEFAULT_CUSTOM_BG;
      const fg = normalizeHexColor(themeObj?.color) || DEFAULT_CUSTOM_TEXT;
      const contrast = contrastRatio(bg, fg);
      const accent = normalizeHexColor(themeObj?.accent) || (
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
      if (theme === 'custom') {
        const t = getActiveThemeColors('custom');
        rootStyle.setProperty?.('--reader-bg', t.bg);
        rootStyle.setProperty?.('--reader-text', t.color);
      } else {
        rootStyle.removeProperty?.('--reader-bg');
        rootStyle.removeProperty?.('--reader-text');
      }
    }

    function applyThemeToRenderer(theme) {
      _syncCustomHostThemeVars(theme);
      if (!state.renderer || typeof state.renderer.setThemeVars !== 'function') return;
      const t = getActiveThemeColors(theme);
      state.renderer.setThemeVars(t);
    }

    /**
     * 设置主题（data-theme + 按钮 active + customThemeOptions + renderer）。
     * @param {string}  theme
     * @param {boolean} save   是否持久化到 storage
     */
    function applyTheme(theme, save = true) {
      const normalizedTheme = VALID_THEMES.has(theme) ? theme : DEFAULT_THEME;
      document.documentElement.setAttribute('data-theme', normalizedTheme);
      state.prefs.theme = normalizedTheme;
      document.querySelectorAll('.theme-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.theme === normalizedTheme);
      });
      if (dom.customThemeOptions) {
        dom.customThemeOptions.classList.toggle('is-visible', normalizedTheme === 'custom');
      }
      applyThemeToRenderer(normalizedTheme);
      if (save) _savePreferencesSafely({ theme: normalizedTheme });
    }

    function _applyTypographyToRenderer() {
      if (!state.renderer || typeof state.renderer.setTypography !== 'function' || !state.isBookLoaded) return;
      const prefs = normalizePreferences(state.prefs);
      state.renderer.setTypography({
        fontSize: prefs.fontSize,
        lineHeight: prefs.lineHeight,
        fontFamily: prefs.fontFamily,
        paragraphIndent: prefs.paragraphIndent !== false
      });
    }

    function _beginReflow(owner) {
      if (!state.renderer || !state.isBookLoaded) return null;
      _reflowSeq += 1;
      const token = { owner, seq: _reflowSeq };
      _reflowOwner = owner;
      state.isResizing = true;
      return token;
    }

    function _releaseReflow(token) {
      if (!token) return false;
      if (_reflowSeq !== token.seq || _reflowOwner !== token.owner) return false;
      _reflowOwner = null;
      state.isResizing = false;
      return true;
    }

    function _syncPostReflowLocation() {
      if (!state.renderer || !state.isBookLoaded) return;
      const loc = state.renderer.getCurrentLocation?.();
      if (!loc) return;
      if (typeof loc.percentage === 'number' && Number.isFinite(loc.percentage) && !state.isScrubbing) {
        updateProgress(loc.percentage);
      }
      if (_persistence && typeof _persistence.onRelocated === 'function') {
        _persistence.onRelocated(loc);
      }
    }

    function cancelReflow() {
      _reflowSeq += 1;
      _reflowOwner = null;
      _typographyToken = null;
      state.isResizing = false;
      state.isRestoringPosition = false;
      dom.readerMain?.classList.remove('reader-reflowing');
      if (_resizeTimer !== null) {
        _safeClearTimeout(_resizeTimer);
        _resizeTimer = null;
      }
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
      }
    }

    // ── Panels ────────────────────────────────────────────────────────────────

    function hasAnyPanelOpen() {
      if (dom.settingsPanel?.classList.contains('open')) return true;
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
      if (typeof Highlights !== 'undefined' && Highlights.closePanels) {
        Highlights.closePanels();
      }
      _sharedSidebarPanels().forEach((panel) => {
        if (panel !== panelElement && panel.classList.contains('open')) {
          panel.classList.remove('open');
          if (panel === dom.searchPanel && typeof Search !== 'undefined' && Search.closePanel) {
            Search.closePanel();
          } else if (panel === dom.tocSidebar && typeof TOC !== 'undefined' && TOC.close) {
            TOC.close();
          } else if (panel === dom.bookmarksPanel && typeof Bookmarks !== 'undefined' && Bookmarks.closePanel) {
            Bookmarks.closePanel();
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
      if (typeof TOC !== 'undefined' && TOC.close) TOC.close();
      if (typeof Bookmarks !== 'undefined' && Bookmarks.closePanel) Bookmarks.closePanel();
      if (typeof Search !== 'undefined' && Search.closePanel) Search.closePanel();
      if (typeof Highlights !== 'undefined' && Highlights.closePanels) Highlights.closePanels();
      dom.sidebarOverlay?.classList.remove('visible');
    }

    // ── Keyboard Nav ──────────────────────────────────────────────────────────

    function _hasOpenDialog() {
      return Boolean(document.querySelector?.('dialog[open]'));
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
      if (e.altKey) return;
      const key = e.key;
      const keyLower = String(key || '').toLowerCase();
      switch (keyLower) {
        case 'escape':
          e.preventDefault(); closeAllPanels(); break;
        case 'arrowleft': case 'pageup':
          if (e.shiftKey || e.ctrlKey || e.metaKey) return;
          if (e.repeat) {
            const now = Date.now();
            if (now - _lastRepeatNavAt < 120) return;
            _lastRepeatNavAt = now;
          }
          e.preventDefault(); e.stopImmediatePropagation();
          if (runtime) runtime.prev(); break;
        case 'arrowright': case 'pagedown': case ' ':
          if (e.shiftKey || e.ctrlKey || e.metaKey) return;
          if (e.repeat) {
            const now = Date.now();
            if (now - _lastRepeatNavAt < 120) return;
            _lastRepeatNavAt = now;
          }
          e.preventDefault(); e.stopImmediatePropagation();
          if (runtime) runtime.next(); break;
        case 'o':
          if (!e.ctrlKey && !e.metaKey) dom.fileInput && dom.fileInput.click(); break;
        case 's':
          if (!e.ctrlKey && !e.metaKey) { e.preventDefault(); toggleSettings(); } break;
        case 'b':
          if (!e.ctrlKey && !e.metaKey) { e.preventDefault(); _toggleBookmarkAtCurrent(); }
          break;
        case 'h':
          if (!e.ctrlKey && !e.metaKey) {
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
        const tocItem = ReaderRuntime.findTocItem(state.book?.toc || [], loc.href || '');
        const chapterName = ReaderRuntime.getTocItemLabel(tocItem);
        const progress = Number.isFinite(loc.percentage) ? Math.min(1, Math.max(0, loc.percentage / 100)) : 0;
        await Bookmarks.toggle(loc.anchor, chapterName, progress);
        const isBookmarked = await Bookmarks.isBookmarked(loc.anchor, chapterName, progress);
        updateBookmarkButtonState(isBookmarked);
      } catch (err) {
        console.warn('[ReaderUi] toggle bookmark failed:', err);
      }
    }

    // ── Preferences Load ──────────────────────────────────────────────────────

    /**
     * 将已加载的 state.prefs 同步到 DOM 控件。
     */
    function syncPrefsToControls() {
      state.prefs = normalizePreferences(state.prefs);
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
      applyTheme(state.prefs.theme, false);
    }

    // ── Event Binding ─────────────────────────────────────────────────────────

    function bindNavigation() {
      dom.btnPrev?.addEventListener('click', () => _runtime && _runtime.prev());
      dom.btnNext?.addEventListener('click', () => _runtime && _runtime.next());

      dom.readerMain?.addEventListener('wheel', (e) => {
        if (!state.isBookLoaded || !state.renderer) return;
        if (state.prefs.layout === 'scrolled') return;
        e.preventDefault();
        if (!_runtime) return;
        if (e.deltaY > 0 || e.deltaX > 0) _runtime.next();
        else _runtime.prev();
      }, { passive: false });

      dom.readerMain?.addEventListener('click', () => ensureFocus());

      _listen(document, 'keydown', (e) => _handleKeyNav(e, _runtime));
    }

    function bindProgress() {
      if (!dom.progressSlider) return;
      const clearScrubbing = () => {
        state.isScrubbing = false;
      };
      dom.progressSlider.addEventListener('input', (e) => {
        state.isScrubbing = true;
        if (dom.progressCurrent) {
          dom.progressCurrent.textContent = parseFloat(e.target.value).toFixed(1) + '%';
        }
      });
      dom.progressSlider.addEventListener('pointerup', clearScrubbing);
      dom.progressSlider.addEventListener('keyup', clearScrubbing);
      dom.progressSlider.addEventListener('blur', clearScrubbing);
      dom.progressSlider.addEventListener('change', (e) => {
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
      dom.progressSlider.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!_runtime) return;
          if (e.key === 'ArrowLeft') _runtime.prev(); else _runtime.next();
        }
      });
    }

    function bindLayoutSettings() {
      document.querySelectorAll('.layout-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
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
      inputEl.addEventListener('input', (e) => {
        state.prefs[prefKey] = normalizeHexColor(e.target.value) || fallbackHex;
        if (state.prefs.theme === 'custom') applyThemeToRenderer('custom');
      });
      inputEl.addEventListener('change', (e) => {
        _savePreferencesSafely({ [prefKey]: normalizeHexColor(e.target.value) || fallbackHex });
      });
    }

    function bindTheme() {
      document.querySelectorAll('.theme-btn').forEach((btn) => {
        btn.addEventListener('click', () => applyTheme(btn.dataset.theme));
      });
      if (dom.customBgColor && dom.customTextColor) {
        _bindCustomColor(dom.customBgColor, 'customBg', DEFAULT_CUSTOM_BG);
        _bindCustomColor(dom.customTextColor, 'customText', DEFAULT_CUSTOM_TEXT);
      }
    }

    function _scheduleTypographyReflow(token) {
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
      }
      _typographyDebounceTimer = _safeSetTimeout(() => {
        _typographyDebounceTimer = null;
        if (_typographyToken === token) _typographyToken = null;
        try {
          _applyTypographyToRenderer();
        } finally {
          _releaseReflow(token);
        }
        _syncPostReflowLocation();
      }, TYPOGRAPHY_REFLOW_DEBOUNCE_MS);
    }

    function _flushTypographyReflow() {
      const pendingToken = _typographyToken;
      _typographyToken = null;
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
        try {
          _applyTypographyToRenderer();
        } finally {
          _releaseReflow(pendingToken);
        }
        _syncPostReflowLocation();
      } else if (pendingToken) {
        _releaseReflow(pendingToken);
      }
    }

    function _applyImmediateTypography(owner, key, val) {
      state.prefs[key] = val;
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
      }
      _typographyToken = null;
      const token = _beginReflow(owner);
      try {
        _applyTypographyToRenderer();
      } finally {
        _releaseReflow(token);
      }
      _syncPostReflowLocation();
      _savePreferencesSafely({ [key]: val });
    }

    function bindTypography() {
      if (!dom.fontSizeSlider) return;

      dom.fontSizeSlider.addEventListener('input', (e) => {
        const size = PREF_SCHEMA.fontSize.sanitize(Number(e.target.value));
        e.target.value = size;
        if (dom.fontSizeValue) dom.fontSizeValue.textContent = size + 'px';
        state.prefs.fontSize = size;
        _typographyToken = _beginReflow('typography');
        _scheduleTypographyReflow(_typographyToken);
      });
      dom.fontSizeSlider.addEventListener('change', (e) => {
        _flushTypographyReflow();
        _savePreferencesSafely({ fontSize: PREF_SCHEMA.fontSize.sanitize(Number(e.target.value)) });
      });

      dom.lineHeightSlider?.addEventListener('input', (e) => {
        const val = PREF_SCHEMA.lineHeight.sanitize(Number(e.target.value) / 10);
        e.target.value = Math.round(val * 10);
        if (dom.lineHeightValue) dom.lineHeightValue.textContent = val.toFixed(1);
        state.prefs.lineHeight = val;
        _typographyToken = _beginReflow('typography');
        _scheduleTypographyReflow(_typographyToken);
      });
      dom.lineHeightSlider?.addEventListener('change', (e) => {
        _flushTypographyReflow();
        _savePreferencesSafely({ lineHeight: PREF_SCHEMA.lineHeight.sanitize(Number(e.target.value) / 10) });
      });

      dom.fontFamilySelect?.addEventListener('change', (e) => {
        const fontFamily = PREF_SCHEMA.fontFamily.sanitize(e.target.value);
        e.target.value = fontFamily;
        _applyImmediateTypography('fontFamily', 'fontFamily', fontFamily);
      });

      dom.paragraphIndentCheckbox?.addEventListener('change', (e) => {
        _applyImmediateTypography('paragraphIndent', 'paragraphIndent', Boolean(e.target.checked));
      });

      dom.spreadSelect?.addEventListener('change', (e) => {
        const spread = PREF_SCHEMA.spread.sanitize(e.target.value);
        state.prefs.spread = spread;
        e.target.value = spread;
        _savePreferencesSafely({ spread });
        if (state.isBookLoaded) {
          if (_runtime && typeof _runtime.setSpread === 'function') {
            Promise.resolve(_runtime.setSpread(spread, { skipSave: true })).catch((err) => {
              console.warn('[ReaderUi] spreadSelect setSpread failed:', err);
            });
          } else if (state.renderer && typeof state.renderer.setSpread === 'function') {
            Promise.resolve(state.renderer.setSpread(spread)).catch((err) => {
              console.warn('[ReaderUi] spreadSelect setSpread failed:', err);
            });
          }
        }
      });
    }

    function bindPanelState() {
      document.getElementById('btn-settings')?.addEventListener('click', () => toggleSettings());
      document.getElementById('btn-settings-close')?.addEventListener('click', () => closeSettings());
      document.getElementById('btn-bookmark')?.addEventListener('click', () => _toggleBookmarkAtCurrent());

      _listen(document, 'click', (e) => {
        const isInsidePanel = e.target.closest('#settings-panel') ||
          e.target.closest('#bookmarks-panel') ||
          e.target.closest('#sidebar') ||
          e.target.closest('#search-panel') ||
          e.target.closest('.toolbar-btn') ||
          e.target.closest('.annotation-popup') ||
          e.target.closest('#note-popup') ||
          e.target.closest('#selection-toolbar');
        if (!isInsidePanel) closeAllPanels();
      });
    }

    function bindDragAndDrop() {
      _listen(document, 'dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dom.dragOverlay?.classList.remove('is-hidden');
      });
      _listen(document, 'dragleave', (e) => {
        if (e.relatedTarget === null || e.relatedTarget === document.documentElement) {
          dom.dragOverlay?.classList.add('is-hidden');
        }
      });
      _listen(document, 'drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        dom.dragOverlay?.classList.add('is-hidden');
        const files = e.dataTransfer?.files;
        if (!files || files.length === 0) return;
        if (_runtime) await openLocalFiles(files, _runtime);
      });
    }

    let _resizeBound = false;
    function bindResize() {
      if (_resizeBound) return;
      _resizeBound = true;
      _listen(window, 'resize', () => {
        if (!state.renderer || !state.isBookLoaded) return;
        const token = _beginReflow('resize');
        if (_resizeTimer !== null) _safeClearTimeout(_resizeTimer);
        const resizeTimer = _safeSetTimeout(() => {
          if (_resizeTimer === resizeTimer) _resizeTimer = null;
          try {
            if (state.renderer && state.isBookLoaded && typeof state.renderer.resize === 'function') {
              state.renderer.resize();
            }
          } catch (e) {
            console.warn('[Ui] bindResize failed:', e);
          } finally {
            _releaseReflow(token);
          }
          _syncPostReflowLocation();
        }, RESIZE_DEBOUNCE_MS);
        _resizeTimer = resizeTimer;
      });
    }

    async function _openLocalFiles(files, runtime) {
      const rawList = Array.isArray(files)
        ? files
        : (files && typeof files[Symbol.iterator] === 'function' ? Array.from(files) : [files]);
      const fileList = rawList.filter((f) => f && f.name && f.name.toLowerCase().endsWith('.epub'));
      if (fileList.length === 0) {
        if (rawList.length > 0 && typeof alert === 'function') {
          alert('请选择有效的 .epub 格式电子书文件。');
        }
        return;
      }

      // 用户主动选择本地文件后，作废尚未完成的 URL 缓存书籍加载，
      // 避免旧任务在导入完成后入队并覆盖本次选择。
      if (runtime && typeof runtime.cancelPendingLoad === 'function') {
        runtime.cancelPendingLoad();
      }

      const isQuotaErr = (err) => Boolean(err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || ''))));
      try {
        showLoading(true);
        let firstResult = null;
        let hasQuotaFailure = false;
        if (typeof EpubStorage.importEpubFiles === 'function') {
          const batch = await EpubStorage.importEpubFiles(fileList, { maxCachedFiles: 10, pinFirst: true });
          if (batch.imported && batch.imported.length > 0) {
            const first = batch.imported[0];
            firstResult = { res: first, file: first.fileData || fileList[0] };
          }
          hasQuotaFailure = Array.isArray(batch.failed) && batch.failed.some((f) => isQuotaErr(f?.error));
          const failedCount = (batch.failed?.length || 0) + (batch.invalidCount || 0);
          if (firstResult && failedCount > 0 && typeof alert === 'function') {
            const quotaHint = hasQuotaFailure ? '（存储空间不足）' : '';
            alert(`已打开首本电子书，另有 ${failedCount} 个文件导入失败或格式无效${quotaHint}。`);
          }
        } else {
          for (const file of fileList) {
            try {
              const res = await EpubStorage.importBookFile(file, { skipLRU: true });
              if (!firstResult && res) firstResult = { res, file };
            } catch (itemErr) {
              if (isQuotaErr(itemErr)) hasQuotaFailure = true;
              console.error('[ReaderUi] failed to import file:', file.name, itemErr);
            }
          }
          if (firstResult && typeof EpubStorage.enforceFileLRU === 'function') {
            await EpubStorage.enforceFileLRU(10);
          }
        }
        if (firstResult) {
          const { bookId, fileData } = firstResult.res;
          if (fileList.length > 1 && typeof EpubStorage.addRecentBook === 'function') {
            await EpubStorage.addRecentBook({
              id: bookId,
              title: firstResult.file.name.replace(/\.epub$/i, ''),
              filename: firstResult.file.name
            });
          }
          await runtime.openBook(fileData || firstResult.file, bookId, firstResult.file.name);
          const readerUrl = chrome.runtime.getURL('reader/reader.html') +
            '?bookId=' + encodeURIComponent(bookId);
          window.history?.replaceState?.(null, '', readerUrl);
        } else if (hasQuotaFailure) {
          showLoadError('浏览器存储空间不足，请在书架清理部分书籍缓存或释放磁盘空间后重试');
        } else {
          showLoadError('无法加载所选 EPUB 文件');
        }
      } catch (err) {
        console.error('[ReaderUi] failed to open local files:', err);
        if (isQuotaErr(err)) {
          showLoadError('浏览器存储空间不足，请在书架清理部分书籍缓存或释放磁盘空间后重试');
        } else {
          showLoadError('无法加载此 EPUB 文件: ' + err.message);
        }
      }
    }

    function openLocalFiles(files, runtime) {
      const task = _openLocalFileQueue.then(() => _openLocalFiles(files, runtime));
      _openLocalFileQueue = task.catch((e) => {
        console.warn('[ReaderUi] previous local import failed:', e);
      });
      return task;
    }

    /**
     * 注册所有顶层事件监听，必须在 runtime 实例化后调用。
     */
    function bindRuntime(runtime, persistence) {
      _runtime = runtime;
      _persistence = persistence;
      if (_isRuntimeBound) return;
      _isRuntimeBound = true;

      document.getElementById('welcome-open-btn')?.addEventListener('click', () => {
        dom.fileInput && dom.fileInput.click();
      });
      document.getElementById('btn-open')?.addEventListener('click', () => {
        dom.fileInput && dom.fileInput.click();
      });
      document.getElementById('btn-home')?.addEventListener('click', () => {
        chrome.tabs.create({ url: chrome.runtime.getURL('home/home.html') });
      });

      dom.fileInput?.addEventListener('change', async (e) => {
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

      if (typeof EpubStorage.subscribeSync === 'function') {
        _syncUnsubscribe = EpubStorage.subscribeSync((msg) => {
          if (msg && msg.type === 'prefs' && msg.prefs) {
            _applyExternalPreferences(msg.prefs);
          }
        });
      }
      _bindVisibilitySync();
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    function mount() {
      syncPrefsToControls();
      if (_isRuntimeBound) bindResize();
    }

    function unmount() {
      if (_resizeTimer !== null) {
        _safeClearTimeout(_resizeTimer);
        _resizeTimer = null;
      }
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
      }
      while (_cleanups.length > 0) {
        const off = _cleanups.pop();
        off();
      }
      _resizeBound = false;
      _visibilityBound = false;
      _isRuntimeBound = false;
      if (_eventAbortController) {
        _eventAbortController.abort();
        _eventAbortController = null;
      }
      if (_syncUnsubscribe) {
        _syncUnsubscribe();
        _syncUnsubscribe = null;
      }
      _reflowSeq += 1;
      _reflowOwner = null;
      _typographyToken = null;
      state.isResizing = false;
      state.isRestoringPosition = false;
    }

    return {
      mount,
      unmount,
      cancelReflow,
      bindRuntime,
      openLocalFiles,
      setReaderVisible,
      clearReaderError,
      setBookTitle,
      setReaderDimmed,
      updateChapterTitle,
      updateBookmarkButtonState,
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
      hasAnyPanelOpen,
      closeAllPanels,
      openExclusivePanel,
      closePanelWithOverlayCheck,
      syncPrefsToControls
    };
  }

  window.ReaderUi = { createReaderUi };
})();
