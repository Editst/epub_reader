/**
 * reader-ui.js — DOM 渲染与交互绑定
 *
 * 职责：
 *   - DOM 元素缓存（一次性查找）
 *   - 显隐 / 进度 / 主题 / 自定义样式更新
 *   - 所有事件监听注册（键盘、鼠标、拖拽、滑块、主题按钮……）
 *   - _withCfiLock：字号/行高/字体变更时保护阅读位置
 *   - setLayout 按钮状态同步
 *   - 书签按钮触发（实际写入由 Bookmarks 模块完成）
 *
 * 本层不持有 book / rendition 引用，所有阅读行为通过 runtime.* 调用。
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
  const DEFAULT_FONT_STACK = "'Noto Serif SC', 'Source Han Serif CN', 'SimSun', 'STSong', serif";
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
    let _reflowSeq = 0;
    let _reflowOwner = null;
    let _openLocalFileQueue = Promise.resolve();
    let _resizeHandler = null;
    let _resizeTimer = null;
    let _preResizeCfi = null;
    let _resizeRendition = null;
    let _resizePersistence = null;
    let _typographyDebounceTimer = null;
    let _navKeyDownHandler = null;
    let _documentClickHandler = null;
    let _dragOverHandler = null;
    let _dragLeaveHandler = null;
    let _dropHandler = null;
    let _storageOnChangedHandler = null;
    let _syncUnsubscribe = null;
    let _visibilityHandler = null;
    let _eventAbortController = null;

    function _getSignal() {
      if (!_eventAbortController && typeof AbortController === 'function') {
        _eventAbortController = new AbortController();
      }
      return _eventAbortController ? _eventAbortController.signal : undefined;
    }

    // ── DOM Cache ─────────────────────────────────────────────────────────────

    const dom = {
      welcomeScreen:      document.getElementById('welcome-screen'),
      loadingOverlay:     document.getElementById('loading-overlay'),
      loadingText:        document.querySelector('#loading-overlay .loading-text'),
      readerMain:         document.getElementById('reader-main'),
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

    function showLoading(show, message = '') {
      dom.loadingOverlay?.classList.toggle('is-hidden', !show);
      if (show && message && dom.loadingText) dom.loadingText.textContent = message;
    }

    function showLoadError(msg) {
      showLoading(false);
      setReaderDimmed(false);
      if (dom.welcomeScreen) dom.welcomeScreen.classList.add('is-hidden');
      const rm = dom.readerMain;
      if (!rm) return;

      // 保留 epub.js 的固定挂载节点，清空残留内容并替换旧错误提示。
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

    function setLocationIndexStatus(status, detail = '') {
      if (!dom.progressLocation) return;
      if (status === 'ready') {
        dom.progressLocation.textContent = '';
        return;
      }
      if (detail) {
        dom.progressLocation.textContent = detail;
        return;
      }
      const fallbackText = {
        idle: '',
        pending: '准备生成阅读定位索引...',
        generating: '后台生成阅读定位索引...',
        ready: '阅读定位索引已就绪',
        failed: '阅读定位索引不可用'
      };
      dom.progressLocation.textContent = fallbackText[status] || '';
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
      if (!state.rendition || !state.isBookLoaded) return;

      if (changed.layout && _runtime && typeof _runtime.setLayout === 'function') {
        Promise.resolve(_runtime.setLayout(state.prefs.layout)).catch((e) => {
          console.warn('[ReaderUi] cross-tab setLayout failed:', e);
        });
        return;
      }
      if (changed.typography || changed.spread) {
        _withCfiLock(() => {
          if (changed.spread && typeof state.rendition.spread === 'function') {
            state.rendition.spread(state.prefs.spread);
          }
          if (changed.theme) applyThemeToRendition(state.prefs.theme);
          updateCustomStyles();
        }, _resizePersistence);
      } else if (changed.theme) {
        applyThemeToRendition(state.prefs.theme);
        updateCustomStyles();
      }
    }

    function _bindVisibilitySync() {
      if (_visibilityHandler) return;
      _visibilityHandler = async () => {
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
      };
      const signal = _getSignal();
      document.addEventListener('visibilitychange', _visibilityHandler, signal ? { signal } : undefined);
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
      if (contrast >= 2.5) return { bg, color: fg };
      const fallback = luminance(bg) > 0.5 ? '#1f2937' : '#f3f4f6';
      return { bg, color: fallback };
    }

    function getActiveThemeColors(theme) {
      const themes = {
        light:  { bg: '#ffffff',  color: '#2d2d2d' },
        dark:   { bg: '#1a1a1a',  color: '#d4d0c8' },
        sepia:  { bg: '#f8f0dc',  color: '#3e2f1c' },
        green:  { bg: '#c7e6c1',  color: '#2b3a2b' },
        custom: {
          bg:    state.prefs.customBg,
          color: state.prefs.customText
        }
      };
      return ensureReadableTheme(themes[theme] || themes.light);
    }

    function applyThemeToRendition(theme) {
      if (!state.rendition) return;
      const t = getActiveThemeColors(theme);
      state.rendition.themes.override('color', t.color);
      state.rendition.themes.override('background', t.bg);
      updateCustomStyles();
    }

    /**
     * 设置主题（body data-theme + 按钮 active + customThemeOptions + rendition）。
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
      applyThemeToRendition(normalizedTheme);
      if (save) _savePreferencesSafely({ theme: normalizedTheme });
    }

    // ── Custom Styles ─────────────────────────────────────────────────────────

    function generateCustomCss() {
      const prefs = normalizePreferences(state.prefs);
      const fontFamily = prefs.fontFamily || DEFAULT_FONT_STACK;
      const activeTheme = getActiveThemeColors(prefs.theme);
      const indentRule = prefs.paragraphIndent !== false ? 'text-indent: 2em !important;' : 'text-indent: 0 !important;';
      return `
        @namespace xmlns "http://www.w3.org/1999/xhtml";
        html, body {
          background-color: ${activeTheme.bg} !important;
          color: ${activeTheme.color} !important;
          font-size: ${prefs.fontSize}px !important;
          font-family: ${fontFamily} !important;
          line-height: ${prefs.lineHeight} !important;
        }
        p, div, li, h1, h2, h3, h4, h5, h6 { font-family: inherit; line-height: inherit !important; text-align: justify; }
        p { ${indentRule} }
        a { color: var(--text-accent, #0078D7) !important; }
      `;
    }

    function injectCustomStyleElement(contents) {
      if (!contents || !contents.document) return;
      const doc = contents.document;
      let styleEl = doc.getElementById('epub-reader-custom-styles');
      if (!styleEl) {
        styleEl = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
        styleEl.setAttribute('id', 'epub-reader-custom-styles');
        const target = doc.head || doc.documentElement || doc.body;
        if (target) target.appendChild(styleEl);
      }
      styleEl.textContent = generateCustomCss();
    }

    function updateCustomStyles() {
      if (!state.rendition || !state.rendition.getContents) return;
      state.rendition.getContents().forEach(contents => injectCustomStyleElement(contents));
    }

    // ── CFI Lock ──────────────────────────────────────────────────────────────

    function _beginReflow(rendition) {
      const operationId = ++_reflowSeq;
      const context = { operationId, rendition };
      _reflowOwner = context;
      state.isResizing = true;
      state.isRestoringPosition = true;
      dom.readerMain?.classList.add('reader-reflowing');
      return context;
    }

    function _isCurrentReflow(context) {
      return context.operationId === _reflowSeq &&
        context.rendition === state.rendition &&
        state.isBookLoaded;
    }

    function _releaseReflow(context) {
      // 只有当前锁持有者可以释放；新重排已接管时不得清掉新锁。
      if (!context || _reflowOwner !== context) return false;
      _reflowOwner = null;
      state.isResizing = false;
      state.isRestoringPosition = false;
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (!state.isResizing) {
            dom.readerMain?.classList.remove('reader-reflowing');
          }
        });
      } else {
        dom.readerMain?.classList.remove('reader-reflowing');
      }
      return true;
    }

    /**
     * 取消所有在途重排。用于 rendition 即将被销毁/替换的场景（如布局切换、
     * 切书），避免旧回调因 rendition 身份不匹配而跳过锁释放。
     */
    function cancelReflow() {
      _reflowSeq++;
      _reflowOwner = null;
      state.isResizing = false;
      state.isRestoringPosition = false;
      dom.readerMain?.classList.remove('reader-reflowing');
      if (_resizeTimer !== null) {
        _safeClearTimeout(_resizeTimer);
        _resizeTimer = null;
      }
      _preResizeCfi = null;
      _resizeRendition = null;
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
      }
    }

    /**
     * 在可能触发 epub.js 重排的同步操作前后保护当前阅读位置。
     *
     * 流程：
     *   1. 记录 loc.start.cfi 作为恢复锚点
     *   2. isResizing = true，阻止 relocated 期间写入 storage
     *   3. 执行 fn()（同步，如 updateCustomStyles）
     *   4. 等两帧让 epub.js 完成重排
     *   5. display(savedCfi) 恢复位置
     *   6. 解锁 isResizing，手动触发 onRelocated
     *
     * @param {Function} fn  同步操作
     */
    function _withCfiLock(fn, persistence) {
      if (!state.rendition || !state.isBookLoaded) {
        fn();
        return;
      }
      const rendition = state.rendition;
      const locator = state.currentStableLocator;
      const hasMatchingRestoreCfi = locator &&
        locator.sourceCfi === state.currentStableCfi &&
        typeof locator.restoreCfi === 'string' &&
        locator.restoreCfi;
      const loc = rendition.currentLocation();
      const savedCfi = hasMatchingRestoreCfi || (loc && loc.start ? loc.start.cfi : state.currentStableCfi);
      const context = _beginReflow(rendition);
      try {
        fn();
      } catch (e) {
        _releaseReflow(context);
        console.warn('[Ui] _withCfiLock update failed:', e);
        return;
      }
      requestAnimationFrame(() => {
        if (!_isCurrentReflow(context)) {
          _releaseReflow(context);
          return;
        }
        requestAnimationFrame(async () => {
          if (!_isCurrentReflow(context)) {
            _releaseReflow(context);
            return;
          }
          try {
            if (savedCfi) await rendition.display(savedCfi);
          } catch (e) {
            console.warn('[Ui] _withCfiLock display failed:', e);
          } finally {
            if (!_isCurrentReflow(context)) {
              _releaseReflow(context);
              return;
            }
            state.isResizing = false;
            // 等待 relocated 事件处理完毕后解除恢复保护
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            if (!_releaseReflow(context)) return;
          }
          const newLoc = rendition.currentLocation();
          if (newLoc && newLoc.start && typeof persistence?.onRelocated === 'function') {
            persistence.onRelocated(newLoc);
          }
        });
      });
    }

    // ── Rendition Hooks ───────────────────────────────────────────────────────

    /**
     * 注册 rendition.hooks.content 内的键盘/滚轮事件（epub iframe 内部）。
     */
    function setupRenditionKeyEvents(rend, persistence, runtime) {
      rend.hooks.content.register((contents) => {
        if (state.rendition !== rend) return;
        const doc = contents.document;
        doc.addEventListener('keydown', (e) => {
          if (state.rendition !== rend) return;
          _handleKeyNav(e, runtime);
        });
        doc.addEventListener('click', (e) => {
          if (state.rendition !== rend) return;
          if (!e.target.closest('a')) {
            if (hasAnyPanelOpen()) {
              closeAllPanels();
            }
          }
        });
        doc.addEventListener('wheel', (e) => {
          if (state.rendition !== rend || !state.isBookLoaded) return;
          if (state.prefs.layout === 'scrolled') return;
          e.preventDefault();
          if (e.deltaY > 0 || e.deltaX > 0) { if (runtime) runtime.next(); }
          else { if (runtime) runtime.prev(); }
        }, { passive: false });
      });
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

    function toggleSettings() { dom.settingsPanel?.classList.toggle('open'); }
    function closeSettings()  { dom.settingsPanel?.classList.remove('open'); }

    function _sharedSidebarPanels() {
      return [dom.tocSidebar, dom.bookmarksPanel, dom.searchPanel].filter(Boolean);
    }

    function openExclusivePanel(panelElement) {
      if (!panelElement) return;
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

    // _runtime 在 bindRuntime 后注入
    function _handleKeyNav(e, runtime) {
      if (!state.isBookLoaded) return;
      const active = document.activeElement;
      if (Utils.isEditableTarget(e.target, active)) {
        if (e.key === 'Escape') (e.target?.blur ? e.target : active)?.blur();
        return;
      }
      if (e.altKey) return;
      switch (e.key) {
        case 'Escape':
          e.preventDefault(); closeAllPanels(); break;
        case 'ArrowLeft': case 'PageUp':
          e.preventDefault(); e.stopImmediatePropagation();
          if (runtime) runtime.prev(); break;
        case 'ArrowRight': case 'PageDown': case ' ':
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
        if (!state.rendition || !state.isBookLoaded) return;
        const location = state.rendition.currentLocation();
        if (!location || !location.start) return;
        const cfi = location.start.cfi;
        const currentSection = location.start.href;
        const tocItem = ReaderState.findTocItem(
          state.book && state.book.navigation ? state.book.navigation.toc : [],
          currentSection
        );
        const chapterName = ReaderState.getTocItemLabel(tocItem);
        const progress = ReaderState.getLocationProgress(
          state.book && state.book.locations,
          cfi
        ) ?? 0;
        await Bookmarks.toggle(cfi, chapterName, progress);
        const isBookmarked = await Bookmarks.isBookmarked(cfi);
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
        if (!state.isBookLoaded || !state.rendition) return;
        if (state.prefs.layout === 'scrolled') return;
        e.preventDefault();
        if (!_runtime) return;
        if (e.deltaY > 0 || e.deltaX > 0) _runtime.next();
        else _runtime.prev();
      }, { passive: false });

      dom.readerMain?.addEventListener('click', () => ensureFocus());

      _navKeyDownHandler = (e) => _handleKeyNav(e, _runtime);
      document.addEventListener('keydown', _navKeyDownHandler);
    }

    function bindProgress() {
      if (!dom.progressSlider) return;
      dom.progressSlider.addEventListener('input', (e) => {
        state.isScrubbing = true;
        if (dom.progressCurrent) {
          dom.progressCurrent.textContent = parseFloat(e.target.value).toFixed(1) + '%';
        }
      });
      dom.progressSlider.addEventListener('change', (e) => {
        state.isScrubbing = false;
        if (!state.book || !ReaderState.hasLocations(state.book.locations)) {
          const resetPercent = state.lastProgress != null ? (state.lastProgress * 100).toFixed(1) : '0.0';
          dom.progressSlider.value = resetPercent;
          if (dom.progressCurrent) {
            dom.progressCurrent.textContent = resetPercent + '%';
          }
          return;
        }
        if (_runtime) _runtime.displayPercentage(parseFloat(e.target.value));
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

    function bindTheme() {
      document.querySelectorAll('.theme-btn').forEach((btn) => {
        btn.addEventListener('click', () => applyTheme(btn.dataset.theme));
      });

      if (dom.customBgColor && dom.customTextColor) {
        dom.customBgColor.addEventListener('input', (e) => {
          state.prefs.customBg = normalizeHexColor(e.target.value) || DEFAULT_CUSTOM_BG;
          if (state.prefs.theme === 'custom') applyThemeToRendition('custom');
        });
        dom.customBgColor.addEventListener('change', (e) => {
          _savePreferencesSafely({ customBg: normalizeHexColor(e.target.value) || DEFAULT_CUSTOM_BG });
        });
        dom.customTextColor.addEventListener('input', (e) => {
          state.prefs.customText = normalizeHexColor(e.target.value) || DEFAULT_CUSTOM_TEXT;
          if (state.prefs.theme === 'custom') applyThemeToRendition('custom');
        });
        dom.customTextColor.addEventListener('change', (e) => {
          _savePreferencesSafely({ customText: normalizeHexColor(e.target.value) || DEFAULT_CUSTOM_TEXT });
        });
      }
    }

    function _beginTypographyAdjustment() {
      if (!state.rendition || !state.isBookLoaded) return;
      state.isResizing = true;
      state.isRestoringPosition = true;
    }

    function _scheduleTypographyReflow(persistence) {
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
      }
      _typographyDebounceTimer = _safeSetTimeout(() => {
        _typographyDebounceTimer = null;
        _withCfiLock(() => updateCustomStyles(), persistence);
      }, TYPOGRAPHY_REFLOW_DEBOUNCE_MS);
    }

    function _flushTypographyReflow(persistence) {
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
        _withCfiLock(() => updateCustomStyles(), persistence);
      }
    }

    function bindTypography(persistence) {
      if (!dom.fontSizeSlider) return;

      dom.fontSizeSlider.addEventListener('input', (e) => {
        const size = normalizeNumber(Number(e.target.value), DEFAULT_FONT_SIZE, 12, 32);
        e.target.value = size;
        if (dom.fontSizeValue) dom.fontSizeValue.textContent = size + 'px';
        state.prefs.fontSize = size;
        _beginTypographyAdjustment();
        _scheduleTypographyReflow(persistence);
      });
      dom.fontSizeSlider.addEventListener('change', (e) => {
        _flushTypographyReflow(persistence);
        _savePreferencesSafely({
          fontSize: normalizeNumber(Number(e.target.value), DEFAULT_FONT_SIZE, 12, 32)
        });
      });

      dom.lineHeightSlider?.addEventListener('input', (e) => {
        const val = normalizeNumber(Number(e.target.value) / 10, DEFAULT_LINE_HEIGHT, 1.2, 3);
        e.target.value = Math.round(val * 10);
        if (dom.lineHeightValue) dom.lineHeightValue.textContent = val.toFixed(1);
        state.prefs.lineHeight = val;
        _beginTypographyAdjustment();
        _scheduleTypographyReflow(persistence);
      });
      dom.lineHeightSlider?.addEventListener('change', (e) => {
        _flushTypographyReflow(persistence);
        _savePreferencesSafely({
          lineHeight: normalizeNumber(Number(e.target.value) / 10, DEFAULT_LINE_HEIGHT, 1.2, 3)
        });
      });

      dom.fontFamilySelect?.addEventListener('change', (e) => {
        const fontFamily = VALID_FONT_FAMILIES.has(e.target.value) ? e.target.value : '';
        state.prefs.fontFamily = fontFamily;
        e.target.value = fontFamily;
        if (_typographyDebounceTimer !== null) {
          _safeClearTimeout(_typographyDebounceTimer);
          _typographyDebounceTimer = null;
        }
        _withCfiLock(() => updateCustomStyles(), persistence);
        _savePreferencesSafely({ fontFamily });
      });

      dom.paragraphIndentCheckbox?.addEventListener('change', (e) => {
        const isChecked = e.target.checked;
        state.prefs.paragraphIndent = isChecked;
        if (_typographyDebounceTimer !== null) {
          _safeClearTimeout(_typographyDebounceTimer);
          _typographyDebounceTimer = null;
        }
        _withCfiLock(() => updateCustomStyles(), persistence);
        _savePreferencesSafely({ paragraphIndent: isChecked });
      });

      dom.spreadSelect?.addEventListener('change', (e) => {
        const spread = VALID_SPREADS.has(e.target.value) ? e.target.value : 'auto';
        state.prefs.spread = spread;
        e.target.value = spread;
        _savePreferencesSafely({ spread });
        if (_runtime && typeof _runtime.setLayout === 'function') {
          Promise.resolve(_runtime.setLayout(state.prefs.layout)).catch((err) => {
            console.warn('[ReaderUi] spreadSelect setLayout failed:', err);
          });
        }
      });
    }

    function bindPanelState() {
      document.getElementById('btn-settings')?.addEventListener('click', () => toggleSettings());
      document.getElementById('btn-settings-close')?.addEventListener('click', () => closeSettings());
      document.getElementById('btn-bookmark')?.addEventListener('click', () => _toggleBookmarkAtCurrent());

      _documentClickHandler = (e) => {
        const isInsidePanel = e.target.closest('#settings-panel') ||
          e.target.closest('#bookmarks-panel') ||
          e.target.closest('#sidebar') ||
          e.target.closest('#search-panel') ||
          e.target.closest('.toolbar-btn') ||
          e.target.closest('.annotation-popup') ||
          e.target.closest('#note-popup') ||
          e.target.closest('#selection-toolbar');
        if (!isInsidePanel) closeAllPanels();
      };
      document.addEventListener('click', _documentClickHandler);
    }

    function bindDragAndDrop() {
      _dragOverHandler = (e) => {
        e.preventDefault();
        e.stopPropagation();
        dom.dragOverlay?.classList.remove('is-hidden');
      };
      document.addEventListener('dragover', _dragOverHandler);

      _dragLeaveHandler = (e) => {
        if (e.relatedTarget === null || e.relatedTarget === document.documentElement) {
          dom.dragOverlay?.classList.add('is-hidden');
        }
      };
      document.addEventListener('dragleave', _dragLeaveHandler);

      _dropHandler = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        dom.dragOverlay?.classList.add('is-hidden');
        const files = e.dataTransfer?.files;
        if (!files || files.length === 0) return;
        if (_runtime) await openLocalFiles(files, _runtime);
      };
      document.addEventListener('drop', _dropHandler);
    }

    function bindResize(persistence) {
      _resizePersistence = persistence;
      if (_resizeHandler) return;

      _resizeHandler = () => {
        if (!state.rendition || !state.isBookLoaded) return;
        const rendition = state.rendition;
        if (_resizeRendition !== rendition) {
          _resizeRendition = rendition;
          _preResizeCfi = null;
        }
        if (!_preResizeCfi) {
          const locator = state.currentStableLocator;
          const hasMatchingRestoreCfi = locator &&
            locator.sourceCfi === state.currentStableCfi &&
            typeof locator.restoreCfi === 'string' &&
            locator.restoreCfi;
          // resize 事件触发时 viewport 已改变，此时 currentLocation() 可能已指向
          // 新布局的错误页。优先使用变化前持久化的可视锚点，再退回主 CFI。
          _preResizeCfi = hasMatchingRestoreCfi || state.currentStableCfi;
          if (!_preResizeCfi) {
            const loc = rendition.currentLocation();
            if (loc && loc.start) _preResizeCfi = loc.start.cfi;
          }
        }
        const targetCfi = _preResizeCfi;
        const resizePersistence = _resizePersistence;
        const context = _beginReflow(rendition);
        if (_resizeTimer !== null) clearTimeout(_resizeTimer);
        const resizeTimer = setTimeout(async () => {
          // timer 状态也有所有权：被其他重排作废时清理自己的旧锚点，
          // 但迟到回调不得清除更新 resize 任务刚写入的状态。
          if (_resizeTimer === resizeTimer) {
            _resizeTimer = null;
            _preResizeCfi = null;
            if (_resizeRendition === rendition) _resizeRendition = null;
          }
          if (!_isCurrentReflow(context)) {
            _releaseReflow(context);
            return;
          }
          let newLoc = null;
          try {
            rendition.resize();
            await new Promise(resolve => requestAnimationFrame(resolve));
            if (!_isCurrentReflow(context)) {
              _releaseReflow(context);
              return;
            }
            if (targetCfi) await rendition.display(targetCfi);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            if (_isCurrentReflow(context)) newLoc = rendition.currentLocation();
          } catch (e) {
            console.warn('[Ui] bindResize display failed:', e);
          } finally {
            if (!_releaseReflow(context)) return;
          }
          if (newLoc && newLoc.start && resizePersistence) resizePersistence.onRelocated(newLoc);
        }, RESIZE_DEBOUNCE_MS);
        _resizeTimer = resizeTimer;
      };
      window.addEventListener('resize', _resizeHandler);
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

      try {
        showLoading(true);
        let firstResult = null;
        if (typeof EpubStorage.importEpubFiles === 'function') {
          const batch = await EpubStorage.importEpubFiles(fileList, { maxCachedFiles: 10 });
          if (batch.imported && batch.imported.length > 0) {
            const first = batch.imported[0];
            firstResult = { res: first, file: first.fileData || fileList[0] };
          }
        } else {
          for (const file of fileList) {
            try {
              const res = await EpubStorage.importBookFile(file, { skipLRU: true });
              if (!firstResult && res) firstResult = { res, file };
            } catch (itemErr) {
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
        } else {
          showLoadError('无法加载所选 EPUB 文件');
        }
      } catch (err) {
        console.error('[ReaderUi] failed to open local files:', err);
        showLoadError('无法加载此 EPUB 文件: ' + err.message);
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
      _resizePersistence = persistence;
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
      bindTypography(persistence);
      bindPanelState();
      bindDragAndDrop();
      bindResize(_resizePersistence);

      if (typeof EpubStorage.subscribeSync === 'function') {
        _syncUnsubscribe = EpubStorage.subscribeSync((msg) => {
          if (msg && msg.type === 'prefs' && msg.prefs) {
            _applyExternalPreferences(msg.prefs);
          }
        });
      }
      _bindVisibilitySync();

      if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
        _storageOnChangedHandler = (changes, area) => {
          if (area !== 'local' || !changes.preferences?.newValue) return;
          _applyExternalPreferences(changes.preferences.newValue);
        };
        chrome.storage.onChanged.addListener(_storageOnChangedHandler);
      }
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    function mount() {
      syncPrefsToControls();
      if (_resizePersistence) bindResize(_resizePersistence);
    }

    function unmount() {
      if (_resizeHandler && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', _resizeHandler);
        _resizeHandler = null;
      }
      if (_resizeTimer !== null) {
        _safeClearTimeout(_resizeTimer);
        _resizeTimer = null;
      }
      if (_typographyDebounceTimer !== null) {
        _safeClearTimeout(_typographyDebounceTimer);
        _typographyDebounceTimer = null;
      }
      if (_navKeyDownHandler) {
        document.removeEventListener('keydown', _navKeyDownHandler);
        _navKeyDownHandler = null;
      }
      if (_documentClickHandler) {
        document.removeEventListener('click', _documentClickHandler);
        _documentClickHandler = null;
      }
      if (_dragOverHandler) {
        document.removeEventListener('dragover', _dragOverHandler);
        _dragOverHandler = null;
      }
      if (_dragLeaveHandler) {
        document.removeEventListener('dragleave', _dragLeaveHandler);
        _dragLeaveHandler = null;
      }
      if (_dropHandler) {
        document.removeEventListener('drop', _dropHandler);
        _dropHandler = null;
      }
      if (_eventAbortController) {
        _eventAbortController.abort();
        _eventAbortController = null;
      }
      if (_syncUnsubscribe) {
        _syncUnsubscribe();
        _syncUnsubscribe = null;
      }
      _visibilityHandler = null;
      if (_storageOnChangedHandler && typeof chrome !== 'undefined' && chrome.storage?.onChanged?.removeListener) {
        try {
          chrome.storage.onChanged.removeListener(_storageOnChangedHandler);
        } catch (e) {
          console.warn('[ReaderUi] remove storage.onChanged listener failed:', e);
        }
        _storageOnChangedHandler = null;
      }
      _preResizeCfi = null;
      _resizeRendition = null;
      _reflowSeq++;
      _reflowOwner = null;
      state.isResizing = false;
      state.isRestoringPosition = false;
    }

    return {
      mount,
      unmount,
      cancelReflow,
      bindRuntime,
      setReaderVisible,
      clearReaderError,
      setBookTitle,
      setReaderDimmed,
      updateChapterTitle,
      updateBookmarkButtonState,
      updateReadingStatsText,
      showLoading,
      showLoadError,
      updateProgress,
      setLocationIndexStatus,
      applyTheme,
      applyThemeToRendition,
      ensureFocus,
      setupRenditionKeyEvents,
      injectCustomStyleElement,
      openExclusivePanel,
      closePanelWithOverlayCheck,
      syncPrefsToControls
    };
  }

  window.ReaderUi = { createReaderUi };
})();
