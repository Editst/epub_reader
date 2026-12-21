/**
 * src/engine/epub-renderer.js
 * 单持久化沙箱 <iframe sandbox="allow-same-origin">（禁 allow-scripts）双布局渲染器：
 *   - iframe.contentWindow.CSSStyleSheet + @layer epub-author + @scope
 *   - 分级清洗（iframe 内剥离危险布局/脚本元素，放行 MathML；宿主严格清洗）
 *   - 分页（CSS Multi-Column + 奇页补白 + s±1 预热）↔ 滚动（1-3 章滑动窗口 + 增量高度补偿）
 *   - 6 桶 CSS.highlights + caretRangeFromPoint/comparePoint 命中 + 竖排/固定版式兼容
 */
(function () {
  'use strict';

  const HIGHLIGHT_BUCKETS = Object.freeze({
    '#ffeb3b': 'hl-yellow',
    '#a5d6a7': 'hl-green',
    '#90caf9': 'hl-blue',
    '#ef9a9a': 'hl-red',
    'transparent': 'hl-note'
  });
  const TWO_COLUMN_MIN_WIDTH = 900;
  const COLUMN_GAP_PX = 48;
  const STAGE_PADDING_X = 40;
  const STAGE_PADDING_Y = 24;
  const SCROLL_PREFETCH_THRESHOLD_PX = 360;
  const MAX_SCROLLED_CHAPTERS = 3;
  const RELOCATED_DEBOUNCE_MS = 90;
  const IMAGE_LAYOUT_WAIT_MS = 400;

  function _normalizeColorKey(color) {
    const lower = String(color || '').trim().toLowerCase();
    return HIGHLIGHT_BUCKETS[lower] ? lower : '#ffeb3b';
  }

  function _isRemoteUrl(raw) {
    if (typeof Utils !== 'undefined' && typeof Utils.isRemoteResourceUrl === 'function') {
      return Utils.isRemoteResourceUrl(raw);
    }
    return /^(?:(?:https?|ftp|wss?):|\/\/)/i.test(String(raw || '').trim());
  }

  function _balanceCssBraces(cssText) {
    const s = String(cssText || '');
    let out = '';
    let depth = 0;
    let inStr = '';
    let inComment = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      const next = s[i + 1];
      if (inComment) {
        out += ch;
        if (ch === '*' && next === '/') {
          out += next;
          i++;
          inComment = false;
        }
        continue;
      }
      if (inStr) {
        out += ch;
        if (ch === '\\' && next !== undefined) {
          out += next;
          i++;
        } else if (ch === inStr) {
          inStr = '';
        }
        continue;
      }
      if (ch === '/' && next === '*') {
        out += '/*';
        i++;
        inComment = true;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        out += ch;
        continue;
      }
      if (ch === '{') {
        depth++;
        out += ch;
      } else if (ch === '}') {
        if (depth > 0) {
          depth--;
          out += ch;
        }
      } else {
        out += ch;
      }
    }
    if (depth > 0) out += '}'.repeat(depth);
    return out;
  }

  function _sanitizeInlineStyleUrls(el, chapterZipPath, book, pendingTasks) {
    const rawStyle = el.getAttribute('style');
    if (!rawStyle) return;
    if (/expression\s*\(|javascript:/i.test(rawStyle)) {
      el.removeAttribute('style');
      return;
    }
    if (!/url\s*\(|image-set\s*\(/i.test(rawStyle)) return;

    let hasLocalUrl = false;
    let syncSanitized = rawStyle.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, (full, u1, u2, u3) => {
      const rawRef = (u1 || u2 || u3 || '').trim();
      if (!rawRef) return full;
      if (_isRemoteUrl(rawRef)) return 'none';
      if (!/^(data:|blob:|#)/i.test(rawRef)) hasLocalUrl = true;
      return full;
    });
    if (/image-set\s*\(/i.test(syncSanitized) && typeof Utils !== 'undefined' && typeof Utils.stripRemoteCssResources === 'function') {
      syncSanitized = Utils.stripRemoteCssResources(syncSanitized);
    }
    if (syncSanitized !== rawStyle) {
      el.setAttribute('style', syncSanitized);
    }
    if (!hasLocalUrl) return;

    pendingTasks.push((async () => {
      let nextStyle = syncSanitized;
      const matches = [...syncSanitized.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi)];
      for (const m of matches) {
        const rawRef = (m[1] || m[2] || m[3] || '').trim();
        if (!rawRef || /^(data:|blob:|#)/i.test(rawRef) || _isRemoteUrl(rawRef)) continue;
        const resolved = book.resolveHref(chapterZipPath, rawRef);
        const blobUrl = resolved.zipPath ? await book.getAssetBlobUrl(resolved.zipPath) : '';
        if (blobUrl) {
          const outUrl = resolved.fragment ? `${blobUrl}#${resolved.fragment}` : blobUrl;
          nextStyle = nextStyle.replace(m[0], `url("${outUrl}")`);
        }
      }
      el.setAttribute('style', nextStyle);
    })());
  }

  function _sanitizeAuthorCss(cssText) {
    if (!cssText) return '';
    const cleaned = _balanceCssBraces(
      String(cssText)
        .replace(/@charset\s+[^;]+;/gi, '')
        .replace(/<!\[CDATA\[|\]\]>/g, '')
        .replace(/\s*!important\b/gi, '')
    );
    if (typeof Utils !== 'undefined' && typeof Utils.stripRemoteCssResources === 'function') {
      return Utils.stripRemoteCssResources(cleaned);
    }
    return cleaned;
  }

  function _extractHoistedCssRules(cssText) {
    const namespaces = [];
    const fontFaces = [];
    const scoped = String(cssText || '')
      .replace(/@namespace\s+[^;]+;/gi, (m) => {
        namespaces.push(m);
        return '';
      })
      .replace(/@font-face\s*\{[^}]*\}/gi, (m) => {
        fontFaces.push(m);
        return '';
      });
    return {
      namespaces,
      fontFaces,
      body: scoped.trim()
    };
  }

  function _isDarkBackground(hex) {
    const s = String(hex || '').trim().replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(s)) return false;
    const r = Number.parseInt(s.slice(0, 2), 16);
    const g = Number.parseInt(s.slice(2, 4), 16);
    const b = Number.parseInt(s.slice(4, 6), 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.25;
  }

  function _rewriteUrlAttribute(el, attrName, chapterZipPath, book, pendingTasks) {
    const raw = el.getAttribute(attrName);
    if (!raw) return;
    if (_isRemoteUrl(raw)) {
      el.removeAttribute(attrName);
      return;
    }
    if (/^(data:|blob:|#)/i.test(raw)) return;
    const resPath = book.resolveHref(chapterZipPath, raw).zipPath;
    if (!resPath) return;
    pendingTasks.push((async () => {
      const url = await book.getAssetBlobUrl(resPath);
      if (url) el.setAttribute(attrName, url);
    })());
  }

  function _rewriteSrcsetAttribute(el, chapterZipPath, book, pendingTasks) {
    const raw = el.getAttribute('srcset');
    if (!raw) return;
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;

    const keptParts = [];
    let removedRemote = false;
    let hasLocalUrl = false;
    for (const part of parts) {
      const spaceIdx = part.search(/\s/);
      const urlPart = spaceIdx >= 0 ? part.slice(0, spaceIdx) : part;
      if (!urlPart) continue;
      if (_isRemoteUrl(urlPart)) {
        removedRemote = true;
        continue;
      }
      if (!/^(data:|blob:|#)/i.test(urlPart)) hasLocalUrl = true;
      keptParts.push(part);
    }

    if (keptParts.length === 0) {
      el.removeAttribute('srcset');
      return;
    }
    if (removedRemote) {
      el.setAttribute('srcset', keptParts.join(', '));
    }
    if (!hasLocalUrl) return;

    pendingTasks.push((async () => {
      const resolvedParts = await Promise.all(keptParts.map(async (part) => {
        const spaceIdx = part.search(/\s/);
        const urlPart = spaceIdx >= 0 ? part.slice(0, spaceIdx) : part;
        const descriptor = spaceIdx >= 0 ? part.slice(spaceIdx) : '';
        if (!urlPart || /^(data:|blob:|#)/i.test(urlPart)) return part;
        const resPath = book.resolveHref(chapterZipPath, urlPart).zipPath;
        const blobUrl = resPath ? await book.getAssetBlobUrl(resPath) : '';
        return (blobUrl || urlPart) + descriptor;
      }));
      el.setAttribute('srcset', resolvedParts.join(', '));
    })());
  }

  function _sanitizeAndRewriteChapter(rawHtml, chapterZipPath, book, opts = {}) {
    const parser = new DOMParser();
    let srcDoc = parser.parseFromString(rawHtml || '', 'application/xhtml+xml');
    if (srcDoc.querySelector('parsererror')) {
      const stripped = String(rawHtml || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
      const fallbackHtml = typeof Utils !== 'undefined' && typeof Utils.expandSelfClosingNonVoidTags === 'function'
        ? Utils.expandSelfClosingNonVoidTags(stripped)
        : stripped;
      srcDoc = parser.parseFromString(fallbackHtml, 'text/html');
    }

    // 统一经由 Utils.sanitizeSubtree('chapter') 剥离脚本/逃逸标签与危险属性（保留 MathML 命名空间）
    if (typeof Utils !== 'undefined' && typeof Utils.sanitizeSubtree === 'function') {
      Utils.sanitizeSubtree(srcDoc, 'chapter');
    }
    const urlTasks = [];
    if (!opts.skipMediaUrls) {
      for (const el of srcDoc.querySelectorAll('[style]')) {
        _sanitizeInlineStyleUrls(el, chapterZipPath, book, urlTasks);
      }
    }

    const cssUrls = [];
    for (const link of Array.from(srcDoc.querySelectorAll('link'))) {
      const rel = String(link.getAttribute('rel') || '').toLowerCase();
      const href = link.getAttribute('href');
      if (
        href &&
        (rel === 'stylesheet' || /\.css(?:$|[?#])/i.test(href)) &&
        !_isRemoteUrl(href) &&
        !/^(data:|blob:)/i.test(href)
      ) {
        cssUrls.push(book.resolveHref(chapterZipPath, href).zipPath);
      }
      link.remove();
    }
    const inlineStyles = [];
    for (const st of Array.from(srcDoc.querySelectorAll('style'))) {
      if (st.textContent) inlineStyles.push(st.textContent);
      st.remove();
    }

    if (!opts.skipMediaUrls) {
      _rewriteChapterMediaUrls(srcDoc, chapterZipPath, book, urlTasks, false);
    }

    return { srcDoc, cssUrls, inlineStyles, urlTasks };
  }

  function _rewriteChapterMediaUrls(srcDoc, chapterZipPath, book, urlTasks, includeInlineStyle = true) {
    if (includeInlineStyle) {
      for (const el of srcDoc.querySelectorAll('[style]')) {
        _sanitizeInlineStyleUrls(el, chapterZipPath, book, urlTasks);
      }
    }
    for (const img of Array.from(srcDoc.querySelectorAll('img[src]'))) {
      _rewriteUrlAttribute(img, 'src', chapterZipPath, book, urlTasks);
    }
    for (const srcEl of Array.from(srcDoc.querySelectorAll('img[srcset], source[srcset]'))) {
      _rewriteSrcsetAttribute(srcEl, chapterZipPath, book, urlTasks);
    }
    for (const mediaEl of Array.from(srcDoc.querySelectorAll('audio[src], video[src], source[src], input[src], track[src]'))) {
      _rewriteUrlAttribute(mediaEl, 'src', chapterZipPath, book, urlTasks);
    }
    for (const videoEl of Array.from(srcDoc.querySelectorAll('video[poster]'))) {
      _rewriteUrlAttribute(videoEl, 'poster', chapterZipPath, book, urlTasks);
    }

    const _stripSvgHref = (el, keepHref = false) => {
      if (!keepHref) el.removeAttribute('href');
      el.removeAttribute('xlink:href');
      if (typeof el.removeAttributeNS === 'function') {
        el.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
      }
    };
    const _rewriteSvgRef = (el, skipFragment) => {
      const href = el.getAttribute('href') || el.getAttribute('xlink:href') || el.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') || '';
      if (!href || (skipFragment && href.trim().startsWith('#'))) return;
      if (_isRemoteUrl(href)) { _stripSvgHref(el, false); return; }
      if (/^(data:|blob:)/i.test(href)) return;
      const resolved = book.resolveHref(chapterZipPath, href);
      const resPath = resolved.zipPath;
      urlTasks.push((async () => {
        const url = await book.getAssetBlobUrl(resPath);
        if (url) {
          const outUrl = resolved.fragment ? `${url}#${resolved.fragment}` : url;
          el.setAttribute('href', outUrl);
          _stripSvgHref(el, true);
        }
      })());
    };
    for (const svgImg of Array.from(srcDoc.querySelectorAll('image'))) _rewriteSvgRef(svgImg, false);
    // SVG 外联引用：<use> / <feImage> 的 href 同样可发起远程请求或泄露本地信息。
    for (const svgRef of Array.from(srcDoc.querySelectorAll('use, feImage'))) _rewriteSvgRef(svgRef, true);
  }

  function _parseFixedViewportMeta(srcDoc) {
    const vp = srcDoc.querySelector('meta[name="viewport"]')?.getAttribute('content') || '';
    const wm = /width\s*=\s*(\d+)/i.exec(vp);
    const hm = /height\s*=\s*(\d+)/i.exec(vp);
    if (wm && hm) return { width: Number(wm[1]), height: Number(hm[1]) };
    return null;
  }

  const EpubRenderer = {
    create(containerEl) {
      if (!containerEl) throw new Error('EpubRenderer requires containerEl');

      const existingFrame = typeof containerEl.querySelector === 'function'
        ? containerEl.querySelector('iframe#epub-frame.epub-native-frame')
        : null;
      const reusedStaticFrame = Boolean(existingFrame && existingFrame.getAttribute('sandbox') === 'allow-same-origin');
      const iframe = reusedStaticFrame ? existingFrame : document.createElement('iframe');
      if (!reusedStaticFrame) {
        iframe.setAttribute('sandbox', 'allow-same-origin');
        iframe.className = 'epub-native-frame';
      }
      iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:transparent;';
      const iframeAbort = typeof AbortController === 'function' ? new AbortController() : null;

      const listeners = new Map();
      let doc = null;
      let win = null;
      let stage = null;
      let baseSheet = null;
      let authorSheet = null;
      let lastAuthorCssText = '';
      let lastBaseCssText = '';
      let lastUserSheetFixed = null;
      let userSheet = null;

      let book = null;
      let layout = 'paginated';
      let spread = 'auto';
      let typography = { fontSize: 18, lineHeight: 1.8, fontFamily: '', paragraphIndent: true };
      let themeVars = { bg: '#ffffff', color: '#2d2d2d', accent: '#e94560' };

      let currentSpineIndex = 0;
      let currentPage = 1;
      let totalPages = 1;
      let columnStepPx = 800;
      let columnsPerView = 1;
      let chapterIndices = new Map(); // spineIndex -> { sectionEl, textIndex }
      const sanitizedCssCache = new Map(); // cssPath -> sanitized CSS text
      let activeHighlights = [];
      let renderedHighlightRanges = []; // { hl, range }
      let searchHighlightSpec = null;

      let scrollAdjusting = false;
      let scrollTimer = null;
      let selectionTimer = null;
      let isDraggingSelection = false;
      let renderSeq = 0;
      let destroyed = false;
      let pendingMountPromise = null;
      let rejectPendingMount = null;
      let activeChapterTarget = null;
      let cancelImageWait = null;
      let imageReflowTimer = null;
      let prefetchedChapter = null; // single-slot: { bookRef, spineIndex, srcDoc, cssChunks }
      let prefetchDelayTimer = null;
      let prefetchIdleId = null;

      function _cancelPrefetch(clearSlot = true) {
        if (prefetchDelayTimer !== null) {
          clearTimeout(prefetchDelayTimer);
          prefetchDelayTimer = null;
        }
        if (prefetchIdleId !== null) {
          if (typeof cancelIdleCallback === 'function') cancelIdleCallback(prefetchIdleId);
          else clearTimeout(prefetchIdleId);
          prefetchIdleId = null;
        }
        if (clearSlot) prefetchedChapter = null;
      }

      function _scheduleNextChapterPrefetch(nextIndex, seq) {
        _cancelPrefetch(false);
        if (destroyed || !book || layout === 'scrolled' || nextIndex < 0 || nextIndex >= book.spine.length) return;
        if (prefetchedChapter && prefetchedChapter.bookRef === book && prefetchedChapter.spineIndex === nextIndex) return;
        const activeBook = book;
        const runPrefetch = async () => {
          prefetchIdleId = null;
          if (destroyed || seq !== renderSeq || book !== activeBook || layout === 'scrolled') return;
          try {
            const spineItem = activeBook.spine[nextIndex];
            if (!spineItem) return;
            const rawHtml = await activeBook.getSectionRawHtml(nextIndex);
            if (destroyed || seq !== renderSeq || book !== activeBook || layout === 'scrolled') return;
            const { srcDoc, cssUrls, inlineStyles } = _sanitizeAndRewriteChapter(rawHtml, spineItem.zipPath, activeBook, { skipMediaUrls: true });
            const cssChunks = [];
            for (const cssPath of cssUrls) {
              let cleanCss = sanitizedCssCache.get(cssPath);
              if (cleanCss === undefined) {
                const txt = await activeBook.getRewrittenCss(cssPath);
                cleanCss = txt ? _sanitizeAuthorCss(txt) : '';
                sanitizedCssCache.set(cssPath, cleanCss);
              }
              if (destroyed || seq !== renderSeq || book !== activeBook) return;
              if (cleanCss) cssChunks.push(cleanCss);
            }
            for (const st of inlineStyles) {
              const txt = typeof activeBook.rewriteCssText === 'function'
                ? await activeBook.rewriteCssText(st, spineItem.zipPath)
                : st;
              if (destroyed || seq !== renderSeq || book !== activeBook) return;
              if (txt) cssChunks.push(_sanitizeAuthorCss(txt));
            }
            prefetchedChapter = { bookRef: activeBook, spineIndex: nextIndex, srcDoc, cssChunks };
          } catch (err) {
            console.warn('[EpubRenderer] idle prefetch next chapter failed:', err);
          }
        };
        prefetchDelayTimer = setTimeout(() => {
          prefetchDelayTimer = null;
          if (destroyed || seq !== renderSeq || book !== activeBook || layout === 'scrolled') return;
          if (typeof requestIdleCallback === 'function') {
            prefetchIdleId = requestIdleCallback(() => { runPrefetch(); }, { timeout: 500 });
          } else {
            prefetchIdleId = setTimeout(() => { runPrefetch(); }, 0);
          }
        }, 150);
      }

      function emit(ev, payload) {
        const list = listeners.get(ev);
        if (!list) return;
        for (const fn of list) {
          try {
            fn(payload);
          } catch (err) {
            console.warn(`[EpubRenderer] listener error for "${ev}":`, err);
          }
        }
      }

      function on(ev, fn, opts = null) {
        if (typeof fn !== 'function') return () => {};
        const signal = opts && opts.signal;
        if (signal && signal.aborted) return () => {};
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
        const off = () => {
          listeners.get(ev)?.delete(fn);
          if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', off);
          }
        };
        if (signal && typeof signal.addEventListener === 'function') {
          signal.addEventListener('abort', off, { once: true });
        }
        return off;
      }

      function _buildBaseCss() {
        const isPaginated = layout !== 'scrolled';
        const isVertical = book?.metadata?.writingMode === 'vertical-rl';
        const isFixed = book?.metadata?.layout === 'pre-paginated';
        const vw = Math.max(320, containerEl.clientWidth || window.innerWidth || 800);
        const vh = Math.max(240, containerEl.clientHeight || window.innerHeight || 600);

        columnsPerView = isPaginated && !isFixed && !isVertical && spread !== 'none' && vw >= TWO_COLUMN_MIN_WIDTH ? 2 : 1;
        const innerWidth = Math.max(240, vw - STAGE_PADDING_X * 2);
        const colWidth = columnsPerView === 2
          ? Math.floor((innerWidth - COLUMN_GAP_PX) / 2)
          : innerWidth;
        const stageContentWidth = columnsPerView === 2 ? (colWidth * 2 + COLUMN_GAP_PX) : colWidth;
        const stageBoxWidth = stageContentWidth + STAGE_PADDING_X * 2;
        columnStepPx = columnsPerView === 2 ? (colWidth * 2 + COLUMN_GAP_PX * 2) : (colWidth + COLUMN_GAP_PX);

        const stageLayoutCss = isPaginated
          ? (isFixed
            ? `display:flex;align-items:center;justify-content:center;overflow:hidden;width:100%;height:100%;padding:0;`
            : (isVertical
              ? `width:100%;height:100%;box-sizing:border-box;padding:${STAGE_PADDING_Y}px ${STAGE_PADDING_X}px;overflow-x:hidden;overflow-y:hidden;`
              : `width:${stageBoxWidth}px;margin:0 auto;height:100%;box-sizing:border-box;padding:${STAGE_PADDING_Y}px ${STAGE_PADDING_X}px;` +
                `overflow-x:hidden;overflow-y:hidden;column-width:${colWidth}px;column-gap:${COLUMN_GAP_PX}px;column-fill:auto;`))
          : `width:100%;height:100%;box-sizing:border-box;padding:${STAGE_PADDING_Y}px ${STAGE_PADDING_X}px;` +
            `overflow-x:${isVertical ? 'auto' : 'hidden'};overflow-y:${isVertical ? 'hidden' : 'auto'};`;

        const scrolledVisCss = isPaginated ? '' : 'content-visibility: auto; contain-intrinsic-size: auto 900px;';
        const reflowMediaCss = isFixed
          ? ''
          : `img, svg, video { max-width: 100%; max-height: calc(${vh - STAGE_PADDING_Y * 2}px); height: auto; object-fit: contain; break-inside: avoid; }`;
        return `
          html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
          #epub-stage { ${stageLayoutCss} ${isVertical ? 'writing-mode: vertical-rl;' : ''} }
          .epub-chapter { margin-block-end: ${isPaginated ? '0' : '48px'}; ${scrolledVisCss} }
          #epub-stage.has-odd-tail::after { content: ''; display: block; break-before: column; height: 1px; width: 1px; visibility: hidden; }
          #epub-stage.is-positioning { visibility: hidden; }
          ${reflowMediaCss}
          a.__epub-fn-ref, a[role="doc-noteref"], a[epub\\:type~="noteref"] { cursor: pointer; text-decoration: none; border-bottom: 1px dotted currentColor; }
          ::highlight(hl-yellow) { background-color: rgba(255, 235, 59, 0.45); }
          ::highlight(hl-green) { background-color: rgba(165, 214, 167, 0.45); }
          ::highlight(hl-blue) { background-color: rgba(144, 202, 249, 0.45); }
          ::highlight(hl-red) { background-color: rgba(239, 154, 154, 0.45); }
          ::highlight(hl-note) { text-decoration: underline wavy #64748b 2px; background-color: rgba(148, 163, 184, 0.14); }
          ::highlight(search-hit) { background-color: rgba(255, 193, 7, 0.85); color: #111827; }
        `;
      }

      function _buildUserCss(isFixed) {
        if (isFixed) {
          return `html, body { background-color: var(--r-bg); color: var(--r-color); }`;
        }
        // Author CSS is isolated inside @layer epub-author; unlayered userSheet naturally wins without excessive !important
        return `
          html, body {
            color-scheme: var(--r-color-scheme);
            background-color: var(--r-bg);
            color: var(--r-color);
            font-size: var(--r-font-size);
            line-height: var(--r-line-height);
            font-family: var(--r-font-family);
            -webkit-font-smoothing: antialiased;
          }
          body, p, div, span, li, td, th, dd, dt, blockquote, section, article, aside, figcaption, pre, code, kbd, samp, table, tr {
            color: var(--r-color);
            background-color: transparent;
          }
          pre, code, kbd, samp {
            background-color: var(--r-code-bg);
            max-width: 100%;
            box-sizing: border-box;
          }
          pre {
            white-space: pre-wrap;
            overflow-x: auto;
          }
          table, tr {
            max-width: 100%;
            box-sizing: border-box;
          }
          body, p, div, li, blockquote, dd, dt {
            font-size: var(--r-font-size);
            line-height: var(--r-line-height);
            font-family: var(--r-font-family);
          }
          h1, h2, h3, h4, h5, h6 {
            color: var(--r-color);
            font-family: var(--r-font-family);
            line-height: inherit;
          }
          p { text-indent: var(--r-indent); text-align: justify; margin-block-end: 0.5em; }
          svg { color: var(--r-color); }
          a { color: var(--r-accent); }
        `;
      }

      function _syncUserCssVars() {
        const rootStyle = doc?.documentElement?.style;
        if (!rootStyle || typeof rootStyle.setProperty !== 'function') return;
        const font = typography.fontFamily || "'Noto Serif SC', 'Source Han Serif CN', 'SimSun', serif";
        const indent = typography.paragraphIndent !== false ? '2em' : '0';
        const isDark = _isDarkBackground(themeVars.bg);
        rootStyle.setProperty('--r-bg', themeVars.bg || '#ffffff');
        rootStyle.setProperty('--r-color', themeVars.color || '#222222');
        rootStyle.setProperty('--r-accent', themeVars.accent || '#c82342');
        rootStyle.setProperty('--r-font-size', `${typography.fontSize}px`);
        rootStyle.setProperty('--r-line-height', String(typography.lineHeight));
        rootStyle.setProperty('--r-font-family', font);
        rootStyle.setProperty('--r-indent', indent);
        rootStyle.setProperty('--r-code-bg', isDark ? 'rgba(255, 255, 255, 0.06)' : 'transparent');
        rootStyle.setProperty('--r-color-scheme', isDark ? 'dark' : 'light');
      }

      function _refreshBaseAndUserSheets() {
        if (!baseSheet || !userSheet) return;
        const nextBase = _buildBaseCss();
        if (nextBase !== lastBaseCssText) {
          baseSheet.replaceSync(nextBase);
          lastBaseCssText = nextBase;
        }
        const isFixed = book?.metadata?.layout === 'pre-paginated';
        if (lastUserSheetFixed !== isFixed) {
          userSheet.replaceSync(_buildUserCss(isFixed));
          lastUserSheetFixed = isFixed;
        }
        _syncUserCssVars();
      }

      function _getRenderedOffsetFromRange(range) {
        for (const [s, entry] of chapterIndices.entries()) {
          if (entry.sectionEl.contains(range.startContainer)) {
            const off = EpubAnchor.rangeToOffset(entry.textIndex, range);
            if (off) return { s, ...off, textIndex: entry.textIndex };
          }
        }
        return null;
      }

      function _reapplyHighlights() {
        if (!win || !win.CSS || !win.CSS.highlights) return;
        for (const bucketName of Object.values(HIGHLIGHT_BUCKETS)) {
          win.CSS.highlights.delete(bucketName);
        }
        renderedHighlightRanges = [];

        const bucketSets = new Map();
        const repairedList = [];
        for (const hl of activeHighlights) {
          const s = Number(hl.s);
          const entry = chapterIndices.get(s);
          if (!entry) continue;
          const resolved = EpubAnchor.resolveWithQuote(entry.textIndex, {
            o: hl.o,
            e: hl.e,
            text: hl.text,
            prefix: hl.prefix,
            suffix: hl.suffix
          });
          if (!resolved) continue;
          if (resolved.repaired) {
            const oldId = hl.id;
            hl.o = resolved.o;
            hl.e = resolved.e;
            repairedList.push({
              oldId,
              newId: EpubAnchor.encodeRange(s, resolved.o, resolved.e),
              s,
              o: resolved.o,
              e: resolved.e
            });
          }
          const range = EpubAnchor.offsetToRange(doc, entry.textIndex, resolved.o, resolved.e);
          if (!range) continue;

          const colorKey = _normalizeColorKey(hl.color);
          const bucketName = HIGHLIGHT_BUCKETS[colorKey];
          if (!bucketSets.has(bucketName)) {
            const hlInstance = new win.Highlight();
            hlInstance.priority = colorKey === 'transparent' ? 1 : 5;
            bucketSets.set(bucketName, hlInstance);
          }
          bucketSets.get(bucketName).add(range);
          renderedHighlightRanges.push({ hl, range });
        }

        for (const [bucketName, hlObj] of bucketSets.entries()) {
          win.CSS.highlights.set(bucketName, hlObj);
        }
        _reapplySearchHighlight();
        if (repairedList.length > 0) emit('highlights-repaired', repairedList);
      }

      function _reapplySearchHighlight() {
        if (!win || !win.CSS || !win.CSS.highlights) return;
        win.CSS.highlights.delete('search-hit');
        if (!searchHighlightSpec) return;
        const entry = chapterIndices.get(searchHighlightSpec.s);
        if (!entry) return;
        const range = EpubAnchor.offsetToRange(doc, entry.textIndex, searchHighlightSpec.o, searchHighlightSpec.e);
        if (!range) return;
        const hl = new win.Highlight();
        hl.priority = 10;
        hl.add(range);
        win.CSS.highlights.set('search-hit', hl);
      }

      function _isVerticalMode() {
        return book?.metadata?.writingMode === 'vertical-rl';
      }

      function _verticalPageStep() {
        const vw = stage?.clientWidth || containerEl.clientWidth || 800;
        return Math.max(240, vw - STAGE_PADDING_X * 2);
      }

      function _recalcPagination() {
        if (!stage || layout === 'scrolled' || book?.metadata?.layout === 'pre-paginated') {
          currentPage = 1;
          totalPages = 1;
          return;
        }
        if (_isVerticalMode()) {
          const step = _verticalPageStep();
          const contentW = Math.max(0, (stage.scrollWidth || 0) - STAGE_PADDING_X * 2);
          totalPages = Math.max(1, Math.ceil(contentW / step));
          currentPage = Math.max(1, Math.min(totalPages, Math.floor(Math.abs(stage.scrollLeft) / step) + 1));
          return;
        }
        const hadTail = stage.classList?.contains?.('has-odd-tail');
        if (hadTail) stage.classList.remove('has-odd-tail');
        const step = Math.max(1, columnStepPx);
        const colStride = Math.max(1, step / columnsPerView);
        const contentScrollWidth = Math.max(0, stage.scrollWidth - STAGE_PADDING_X * 2);
        let rawTotalCols = Math.max(1, Math.round((contentScrollWidth + COLUMN_GAP_PX) / colStride));
        if (columnsPerView === 2 && rawTotalCols % 2 === 1) {
          stage.classList?.add?.('has-odd-tail');
          rawTotalCols++;
        }
        totalPages = Math.max(1, Math.ceil(rawTotalCols / columnsPerView));
        currentPage = Math.max(1, Math.min(totalPages, Math.floor(stage.scrollLeft / step) + 1));
      }

      function _scrollToRectInChapter(rect) {
        if (!rect || !stage) return;
        const stageRect = stage.getBoundingClientRect();
        if (layout === 'scrolled') {
          if (_isVerticalMode()) {
            stage.scrollLeft += (rect.right - stageRect.right) + STAGE_PADDING_X;
          } else {
            stage.scrollTop += (rect.top - stageRect.top) - STAGE_PADDING_Y;
          }
        } else if (_isVerticalMode()) {
          const step = _verticalPageStep();
          const distFromStart = Math.max(0, (stageRect.right - STAGE_PADDING_X - rect.right) + Math.abs(stage.scrollLeft));
          const targetPageIdx = Math.max(0, Math.min(totalPages - 1, Math.floor(distFromStart / step)));
          stage.scrollLeft = -(targetPageIdx * step);
          currentPage = Math.min(totalPages, targetPageIdx + 1);
        } else {
          const relLeft = Math.max(0, (rect.left - stageRect.left) - STAGE_PADDING_X + stage.scrollLeft);
          const targetPageIdx = Math.max(0, Math.min(Math.max(0, totalPages - 1), Math.floor(relLeft / Math.max(1, columnStepPx))));
          stage.scrollLeft = targetPageIdx * columnStepPx;
          currentPage = Math.min(totalPages, targetPageIdx + 1);
        }
      }

      function _scrollToOffsetInChapter(s, o) {
        const entry = chapterIndices.get(s);
        if (!entry || !stage) return;
        let targetO = Math.max(0, Math.min(entry.textIndex.totalLength, Number(o) || 0));
        let range = EpubAnchor.offsetToRange(doc, entry.textIndex, targetO, Math.min(entry.textIndex.totalLength, targetO + 1));
        if (!range) return;
        let rect = range.getBoundingClientRect();
        if (rect && rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.top === 0) {
          const visibleO = typeof EpubAnchor.findFirstVisibleOffset === 'function'
            ? EpubAnchor.findFirstVisibleOffset(entry.textIndex, targetO)
            : targetO;
          if (visibleO !== targetO) {
            targetO = visibleO;
            range = EpubAnchor.offsetToRange(doc, entry.textIndex, targetO, Math.min(entry.textIndex.totalLength, targetO + 1));
            if (range) rect = range.getBoundingClientRect();
          }
        }
        _scrollToRectInChapter(rect);
      }

      function getCurrentLocation() {
        if (!book || !stage || chapterIndices.size === 0) return null;
        let activeSpine = currentSpineIndex;
        let offset = 0;

        if (layout === 'scrolled') {
          const stageRect = stage.getBoundingClientRect();
          const orderedEntries = Array.from(chapterIndices.entries()).sort((a, b) => a[0] - b[0]);
          if (_isVerticalMode()) {
            const stageRight = stageRect.right;
            for (const [s, entry] of orderedEntries) {
              const r = entry.sectionEl.getBoundingClientRect();
              if (r.left < stageRight - 20) {
                activeSpine = s;
                break;
              }
            }
          } else {
            const stageTop = stageRect.top;
            for (const [s, entry] of orderedEntries) {
              const r = entry.sectionEl.getBoundingClientRect();
              if (r.bottom > stageTop + 20) {
                activeSpine = s;
                break;
              }
            }
          }
        }
        currentSpineIndex = activeSpine;
        const entry = chapterIndices.get(activeSpine);
        if (entry) {
          offset = EpubAnchor.capturePageStart(doc, stage, entry.textIndex, layout, { isVertical: _isVerticalMode() });
        }
        const chapterLen = entry ? entry.textIndex.totalLength : 0;
        const progress = book.progressFromAnchor(activeSpine, offset, chapterLen);
        const spineItem = book.spine[activeSpine];
        let href = spineItem ? spineItem.zipPath : '';
        if (href && entry && Array.isArray(book.toc) && book.toc.length > 0 && typeof doc?.createRange === 'function') {
          const frags = [];
          const collectFrags = (items) => {
            for (const it of (items || [])) {
              const rawH = String(it?.href || '');
              const hashIdx = rawH.indexOf('#');
              const zKey = it?.zipPath || (hashIdx >= 0 ? rawH.slice(0, hashIdx) : rawH);
              if (hashIdx >= 0 && zKey === href) {
                const f = rawH.slice(hashIdx + 1);
                if (f) frags.push(f);
              }
              if (it?.subitems?.length) collectFrags(it.subitems);
            }
          };
          collectFrags(book.toc);
          if (frags.length > 1 && entry.sectionEl?.querySelector) {
            let bestFrag = '';
            let bestOff = -1;
            for (const frag of frags) {
              try {
                const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(frag) : frag.replace(/["\\]/g, '\\$&');
                const el = entry.sectionEl.querySelector(`[id="${esc}"], [name="${esc}"]`);
                if (!el) continue;
                const rg = doc.createRange();
                rg.selectNodeContents(el);
                const offRes = EpubAnchor.rangeToOffset(entry.textIndex, rg);
                if (offRes && offRes.o <= offset && offRes.o >= bestOff) {
                  bestOff = offRes.o;
                  bestFrag = frag;
                }
              } catch (_fragErr) { /* ignore malformed selector */ }
            }
            if (bestFrag) href = `${href}#${bestFrag}`;
          }
        }
        return {
          anchor: EpubAnchor.encodePoint(activeSpine, offset),
          spineIndex: activeSpine,
          offset,
          href,
          percentage: Math.round(progress * 1000) / 10,
          page: currentPage,
          total: totalPages
        };
      }

      function countUnitsInRange(spineIndex, startOffset, endOffset) {
        const info = chapterIndices.get(spineIndex);
        const text = info?.textIndex?.text;
        if (typeof text !== 'string') return null;
        const totalLen = text.length;
        const s = Math.max(0, Math.min(totalLen, Math.floor(Number(startOffset) || 0)));
        const rawEnd = endOffset === undefined || endOffset === null ? totalLen : Number(endOffset);
        const e = Math.max(s, Math.min(totalLen, Math.floor(Number.isFinite(rawEnd) ? rawEnd : totalLen)));
        if (e <= s) return 0;
        const slice = text.slice(s, e);
        return (typeof Utils !== 'undefined' && typeof Utils.countReadingUnits === 'function')
          ? Utils.countReadingUnits(slice)
          : slice.length;
      }

      function _emitRelocated(precomputedLoc = null, meta = null) {
        const loc = precomputedLoc || getCurrentLocation();
        if (!loc) return;
        const payload = meta ? { ...loc, ...meta } : loc;
        emit('relocated', payload);
      }

      function _applyFixedSectionScale(sectionEl, vpWidth, vpHeight) {
        if (!sectionEl || !vpWidth || !vpHeight) return;
        const cw = Math.max(320, containerEl.clientWidth || 800);
        const ch = Math.max(240, containerEl.clientHeight || 600);
        const scale = Math.min(cw / vpWidth, ch / vpHeight, 1.5);
        sectionEl.style.width = `${vpWidth}px`;
        sectionEl.style.height = `${vpHeight}px`;
        if (layout === 'scrolled') {
          sectionEl.style.transformOrigin = 'top center';
          sectionEl.style.transform = `scale(${scale.toFixed(4)})`;
          sectionEl.style.marginInline = 'auto';
          const excessH = Math.round(vpHeight * (1 - scale));
          sectionEl.style.marginBlockEnd = `${Math.max(-vpHeight + 48, 48 - excessH)}px`;
        } else {
          sectionEl.style.transformOrigin = 'center center';
          sectionEl.style.transform = `scale(${scale.toFixed(4)})`;
          sectionEl.style.marginBlockEnd = '';
        }
      }

      async function _buildChapterSection(s) {
        const spineItem = book.spine[s];
        let srcDoc;
        let cssChunks;
        const urlTasks = [];
        if (prefetchedChapter && prefetchedChapter.bookRef === book && prefetchedChapter.spineIndex === s) {
          srcDoc = prefetchedChapter.srcDoc;
          cssChunks = prefetchedChapter.cssChunks;
          prefetchedChapter = null;
          _rewriteChapterMediaUrls(srcDoc, spineItem.zipPath, book, urlTasks, true);
        } else {
          const rawHtml = await book.getSectionRawHtml(s);
          const parsed = _sanitizeAndRewriteChapter(rawHtml, spineItem.zipPath, book);
          srcDoc = parsed.srcDoc;
          urlTasks.push(...parsed.urlTasks);
          cssChunks = [];
          for (const cssPath of parsed.cssUrls) {
            let cleanCss = sanitizedCssCache.get(cssPath);
            if (cleanCss === undefined) {
              const txt = await book.getRewrittenCss(cssPath);
              cleanCss = txt ? _sanitizeAuthorCss(txt) : '';
              sanitizedCssCache.set(cssPath, cleanCss);
            }
            if (cleanCss) cssChunks.push(cleanCss);
          }
          for (const st of parsed.inlineStyles) {
            const txt = typeof book.rewriteCssText === 'function'
              ? await book.rewriteCssText(st, spineItem.zipPath)
              : st;
            if (txt) cssChunks.push(_sanitizeAuthorCss(txt));
          }
        }
        await Promise.all(urlTasks);

        const sectionEl = doc.createElement('section');
        sectionEl.className = 'epub-chapter';
        sectionEl.dataset.spineIndex = String(s);

        if (srcDoc.body) {
          const bodyName = srcDoc.body.getAttribute('name');
          const bodyClass = srcDoc.body.getAttribute('class');
          const bodyId = srcDoc.body.getAttribute('id');
          const bodyEpubType = srcDoc.body.getAttribute('epub:type') || srcDoc.body.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type');
          const bodyRole = srcDoc.body.getAttribute('role');
          if (bodyName) sectionEl.dataset.bodyName = bodyName;
          if (bodyClass) {
            sectionEl.dataset.bodyClass = bodyClass;
            for (const cls of bodyClass.trim().split(/\s+/)) {
              if (cls && cls !== 'epub-chapter') sectionEl.classList.add(cls);
            }
          }
          if (bodyId && !sectionEl.id) sectionEl.id = bodyId;
          if (bodyEpubType) sectionEl.setAttribute('epub:type', bodyEpubType);
          if (bodyRole) sectionEl.setAttribute('role', bodyRole);
        }

        const bodyChildren = Array.from(srcDoc.body ? srcDoc.body.childNodes : srcDoc.documentElement?.childNodes || []);
        for (const node of bodyChildren) {
          sectionEl.appendChild(doc.adoptNode(node));
        }

        // 固定版式按视口等比居中缩放
        if (book.metadata.layout === 'pre-paginated') {
          const vp = _parseFixedViewportMeta(srcDoc);
          if (vp && vp.width > 0 && vp.height > 0) {
            sectionEl.dataset.vpWidth = String(vp.width);
            sectionEl.dataset.vpHeight = String(vp.height);
            _applyFixedSectionScale(sectionEl, vp.width, vp.height);
          }
        }

        const combinedCss = cssChunks.join('\n');
        return { sectionEl, combinedCss };
      }

      function _applyChapterTarget(s, sectionEl, textIndex, targetOffset = 0, targetFragment = '', searchSpec = null, targetRatio = null) {
        if (searchSpec) {
          let found = EpubAnchor.findNthOccurrence(textIndex, searchSpec.query, searchSpec.occurrenceIndex || 0);
          if (!found && (searchSpec.text || searchSpec.prefix || searchSpec.suffix)) {
            const healed = EpubAnchor.resolveWithQuote(textIndex, {
              text: searchSpec.text || searchSpec.query,
              prefix: searchSpec.prefix || '',
              suffix: searchSpec.suffix || ''
            });
            if (healed) found = { o: healed.o, e: healed.e };
          }
          if (found) {
            searchHighlightSpec = { s, o: found.o, e: found.e };
            _scrollToOffsetInChapter(s, found.o);
          }
          return;
        }
        if (targetFragment) {
          let decodedFrag = targetFragment;
          try {
            if (targetFragment.includes('%')) decodedFrag = decodeURIComponent(targetFragment);
          } catch (err) {
            console.warn('[EpubRenderer] decodeURIComponent fragment failed:', targetFragment, err);
          }
          const escRaw = CSS.escape(targetFragment);
          let fragEl = (sectionEl.id === targetFragment ? sectionEl : null) ||
            sectionEl.querySelector(`[id="${escRaw}"], [name="${escRaw}"]`) ||
            (layout !== 'scrolled' ? doc.getElementById(targetFragment) : null);
          if (!fragEl && decodedFrag !== targetFragment) {
            const escDec = CSS.escape(decodedFrag);
            fragEl = (sectionEl.id === decodedFrag ? sectionEl : null) ||
              sectionEl.querySelector(`[id="${escDec}"], [name="${escDec}"]`) ||
              (layout !== 'scrolled' ? doc.getElementById(decodedFrag) : null);
          }
          if (fragEl) {
            const range = doc.createRange();
            range.selectNodeContents(fragEl);
            const off = EpubAnchor.rangeToOffset(textIndex, range);
            if (off) {
              const visibleOff = typeof EpubAnchor.findFirstVisibleOffset === 'function'
                ? EpubAnchor.findFirstVisibleOffset(textIndex, off.o, off.e)
                : off.o;
              _scrollToOffsetInChapter(s, visibleOff);
            } else if (layout === 'scrolled' && typeof fragEl.scrollIntoView === 'function') {
              fragEl.scrollIntoView({ block: 'start' });
            } else if (layout !== 'scrolled' && typeof fragEl.getBoundingClientRect === 'function') {
              _scrollToRectInChapter(fragEl.getBoundingClientRect());
            }
          }
          return;
        }
        const effectiveOffset = (targetRatio !== null && Number.isFinite(targetRatio) && targetOffset === 0)
          ? Math.floor(textIndex.totalLength * Math.max(0, Math.min(1, targetRatio)))
          : targetOffset;
        if (effectiveOffset > 0) {
          _scrollToOffsetInChapter(s, effectiveOffset);
        }
      }

      function _getPendingChapterImages(sectionEl) {
        if (!sectionEl || typeof sectionEl.querySelectorAll !== 'function') return [];
        const imgs = sectionEl.querySelectorAll('img');
        const pending = [];
        for (const img of imgs) {
          if (typeof img.complete === 'boolean' && !img.complete && Boolean(img.getAttribute('src') || img.getAttribute('srcset'))) {
            pending.push(img);
          }
        }
        return pending;
      }

      function _waitForChapterImages(sectionEl, seq, timeoutMs = IMAGE_LAYOUT_WAIT_MS) {
        if (typeof cancelImageWait === 'function') {
          cancelImageWait();
          cancelImageWait = null;
        }
        if (destroyed || seq !== renderSeq) return Promise.resolve();
        const pending = _getPendingChapterImages(sectionEl);
        if (!pending.length) return Promise.resolve();

        return new Promise((resolve) => {
          let settled = false;
          let remaining = pending.length;
          let timer = null;
          const cleanups = [];

          const finish = () => {
            if (settled) return;
            settled = true;
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            for (const fn of cleanups) fn();
            if (cancelImageWait === finish) cancelImageWait = null;
            resolve();
          };

          const onDone = () => {
            remaining--;
            if (remaining <= 0) finish();
          };

          cancelImageWait = finish;
          for (const img of pending) {
            if (typeof img.addEventListener !== 'function') {
              onDone();
              continue;
            }
            img.addEventListener('load', onDone, { once: true });
            img.addEventListener('error', onDone, { once: true });
            if (typeof img.removeEventListener === 'function') {
              cleanups.push(() => {
                img.removeEventListener('load', onDone);
                img.removeEventListener('error', onDone);
              });
            }
          }
          if (!settled) {
            timer = setTimeout(finish, timeoutMs);
          }
        });
      }

      function _watchAsyncChapterImages(sectionEl, seq, textIndex) {
        if (!sectionEl || layout === 'scrolled') return;
        const pending = _getPendingChapterImages(sectionEl);
        if (!pending.length) return;
        const scheduleReflow = () => {
          if (destroyed || seq !== renderSeq || layout === 'scrolled') return;
          clearTimeout(imageReflowTimer);
          imageReflowTimer = setTimeout(() => {
            imageReflowTimer = null;
            if (destroyed || seq !== renderSeq || layout === 'scrolled') return;
            const target = activeChapterTarget && activeChapterTarget.seq === seq ? activeChapterTarget : null;
            if (target && target.userNavigated && target.stableOffset === null) {
              target.stableOffset = getCurrentLocation()?.offset || 0;
            }
            _recalcPagination();
            if (target) {
              if (!target.userNavigated) {
                if (target.toEnd) {
                  currentPage = totalPages;
                  _applyPageScroll(totalPages);
                } else if (
                  target.targetFragment ||
                  target.searchSpec ||
                  target.targetOffset > 0 ||
                  (target.targetRatio !== null && Number.isFinite(target.targetRatio) && target.targetRatio > 0)
                ) {
                  _applyChapterTarget(
                    target.spineIndex,
                    sectionEl,
                    textIndex,
                    target.targetOffset,
                    target.targetFragment,
                    target.searchSpec,
                    target.targetRatio
                  );
                }
                target.stableOffset = getCurrentLocation()?.offset || 0;
              } else {
                _scrollToOffsetInChapter(target.spineIndex, target.stableOffset);
              }
            }
            _emitRelocated(null, { turnType: 'reflow' });
          }, 0);
        };
        for (const img of pending) {
          img.addEventListener('load', scheduleReflow, { once: true });
          img.addEventListener('error', scheduleReflow, { once: true });
        }
      }

      async function _renderSingleChapter(s, targetOffset = 0, targetFragment = '', searchSpec = null, targetRatio = null, toEnd = false, navMeta = null) {
        if (!book || s < 0 || s >= book.spine.length) return;
        clearTimeout(imageReflowTimer);
        imageReflowTimer = null;
        if (typeof cancelImageWait === 'function') {
          cancelImageWait();
          cancelImageWait = null;
        }
        const seq = ++renderSeq;
        currentSpineIndex = s;
        _cancelPrefetch(!(prefetchedChapter && prefetchedChapter.bookRef === book && prefetchedChapter.spineIndex === s));
        chapterIndices.clear();
        activeChapterTarget = null;
        const needsReposition = Boolean(
          toEnd ||
          targetOffset > 0 ||
          targetFragment ||
          searchSpec ||
          (targetRatio !== null && Number.isFinite(targetRatio) && targetRatio > 0)
        );
        const { sectionEl, combinedCss } = await _buildChapterSection(s);
        if (destroyed || seq !== renderSeq) return;

        const hoisted = _extractHoistedCssRules(combinedCss);
        const sheetParts = [];
        if (hoisted.namespaces.length) sheetParts.push(hoisted.namespaces.join('\n'));
        if (hoisted.fontFaces.length) sheetParts.push(hoisted.fontFaces.join('\n'));
        if (hoisted.body) sheetParts.push(`@layer epub-author {\n${hoisted.body}\n}`);
        const nextAuthorCss = sheetParts.join('\n');
        if (nextAuthorCss !== lastAuthorCssText) {
          authorSheet.replaceSync(nextAuthorCss);
          lastAuthorCssText = nextAuthorCss;
        }
        if (stage?.classList) {
          if (needsReposition) stage.classList.add('is-positioning');
          else stage.classList.remove('is-positioning');
        }
        try {
          stage.replaceChildren(sectionEl);
          stage.scrollLeft = 0;
          stage.scrollTop = 0;

          const textIndex = EpubAnchor.buildTextIndex(sectionEl);
          chapterIndices.set(s, { sectionEl, textIndex });
          _refreshBaseAndUserSheets();

          // Chapter-start renders (needsReposition === false) paint text immediately without blocking on image decode
          if (needsReposition) {
            await _waitForChapterImages(sectionEl, seq);
            if (destroyed || seq !== renderSeq) return;
          }

          if (layout !== 'scrolled') {
            _recalcPagination();
          }

          activeChapterTarget = {
            seq,
            spineIndex: s,
            targetOffset,
            targetFragment,
            searchSpec,
            targetRatio,
            toEnd: Boolean(toEnd),
            userNavigated: false,
            stableOffset: 0
          };
          if (toEnd && layout !== 'scrolled') {
            currentPage = totalPages;
            _applyPageScroll(totalPages);
          } else {
            _applyChapterTarget(s, sectionEl, textIndex, targetOffset, targetFragment, searchSpec, targetRatio);
          }
          const initialLoc = getCurrentLocation();
          activeChapterTarget.stableOffset = initialLoc?.offset || 0;
          _watchAsyncChapterImages(sectionEl, seq, textIndex);
          _pruneChapterAssets();

          _reapplyHighlights();
          emit('chapter-rendered', { spineIndex: s, doc, sectionEl, window: win });
          _emitRelocated(initialLoc, navMeta || { turnType: toEnd ? 'backward' : 'jump' });
        } finally {
          if (seq === renderSeq && stage?.classList) {
            stage.classList.remove('is-positioning');
          }
        }

        // 单槽空闲预取下一章 HTML/CSS（不预分配图片 Blob URL）
        if (s + 1 < book.spine.length) _scheduleNextChapterPrefetch(s + 1, seq);
      }

      function _pruneChapterAssets() {
        if (typeof book?.releaseChapterAssets !== 'function') return;
        const keepUrls = new Set();
        const blobUrlRe = /blob:[^\s"'(),]+/g;
        for (const info of chapterIndices.values()) {
          const sec = info?.sectionEl;
          if (!sec?.querySelectorAll) continue;
          for (const media of sec.querySelectorAll('img[src^="blob:"], source[src^="blob:"], audio[src^="blob:"], video[src^="blob:"], video[poster^="blob:"], image[href^="blob:"], use[href^="blob:"], feImage[href^="blob:"], input[src^="blob:"], track[src^="blob:"]')) {
            for (const attr of ['src', 'poster', 'href']) {
              const u = media.getAttribute(attr);
              if (u && u.startsWith('blob:')) keepUrls.add(u.split('#')[0]);
            }
          }
          for (const el of sec.querySelectorAll('img[srcset*="blob:"], source[srcset*="blob:"], [style*="blob:"]')) {
            const raw = `${el.getAttribute('srcset') || ''} ${el.getAttribute('style') || ''}`;
            const found = raw.match(blobUrlRe);
            if (found) found.forEach((u) => keepUrls.add(u.split('#')[0]));
          }
        }
        book.releaseChapterAssets(keepUrls);
      }

      function _findNextLinearSpine(fromIndex, delta) {
        if (!book || !Array.isArray(book.spine) || !book.spine.length) return -1;
        let idx = fromIndex + delta;
        while (idx >= 0 && idx < book.spine.length) {
          if (book.spine[idx]?.linear !== false) return idx;
          idx += delta;
        }
        return -1;
      }

      function _rebuildScrolledAuthorSheet(scopeCssMap) {
        const allNamespaces = [];
        const allFontFaces = [];
        const blocks = [];
        for (const [s, cssText] of scopeCssMap.entries()) {
          if (!cssText) continue;
          const hoisted = _extractHoistedCssRules(cssText);
          allNamespaces.push(...hoisted.namespaces);
          allFontFaces.push(...hoisted.fontFaces);
          if (hoisted.body) {
            blocks.push(`@scope (.epub-chapter[data-spine-index="${s}"]) {\n${hoisted.body}\n}`);
          }
        }
        const sheetParts = [];
        if (allNamespaces.length) sheetParts.push(allNamespaces.join('\n'));
        if (allFontFaces.length) sheetParts.push(allFontFaces.join('\n'));
        if (blocks.length) sheetParts.push(`@layer epub-author {\n${blocks.join('\n')}\n}`);
        const nextAuthorCss = sheetParts.join('\n');
        if (nextAuthorCss !== lastAuthorCssText) {
          authorSheet.replaceSync(nextAuthorCss);
          lastAuthorCssText = nextAuthorCss;
        }
      }

      const scrolledCssMap = new Map();

      async function _fillScrolledViewportIfNeeded(seq) {
        if (destroyed || seq !== renderSeq || layout !== 'scrolled' || !stage || !book) return;
        while (!destroyed && seq === renderSeq && layout === 'scrolled' && chapterIndices.size < MAX_SCROLLED_CHAPTERS) {
          const isVertical = _isVerticalMode();
          const hasOverflow = isVertical
            ? stage.scrollWidth > stage.clientWidth + SCROLL_PREFETCH_THRESHOLD_PX
            : stage.scrollHeight > stage.clientHeight + SCROLL_PREFETCH_THRESHOLD_PX;
          if (hasOverflow) break;
          const loaded = Array.from(chapterIndices.keys()).sort((a, b) => a - b);
          if (!loaded.length || loaded[loaded.length - 1] + 1 >= book.spine.length) break;
          await _extendScrolledWindow('next');
        }
      }

      async function _ensureScrolledWindow(centerSpine, targetOffset = 0, targetFragment = '', searchSpec = null, targetRatio = null) {
        if (!book || centerSpine < 0 || centerSpine >= book.spine.length) return;
        clearTimeout(imageReflowTimer);
        imageReflowTimer = null;
        if (typeof cancelImageWait === 'function') {
          cancelImageWait();
          cancelImageWait = null;
        }
        const seq = ++renderSeq;
        currentSpineIndex = centerSpine;
        chapterIndices.clear();
        scrolledCssMap.clear();
        activeChapterTarget = null;
        const needsReposition = Boolean(
          targetOffset > 0 ||
          targetFragment ||
          searchSpec ||
          (targetRatio !== null && Number.isFinite(targetRatio) && targetRatio > 0)
        );
        const { sectionEl, combinedCss } = await _buildChapterSection(centerSpine);
        if (destroyed || seq !== renderSeq) return;
        scrolledCssMap.set(centerSpine, combinedCss);
        const textIndex = EpubAnchor.buildTextIndex(sectionEl);
        chapterIndices.set(centerSpine, { sectionEl, textIndex });
        _rebuildScrolledAuthorSheet(scrolledCssMap);
        if (stage?.classList) {
          if (needsReposition) stage.classList.add('is-positioning');
          else stage.classList.remove('is-positioning');
        }
        try {
          stage.replaceChildren(sectionEl);
          stage.scrollTop = 0;
          stage.scrollLeft = 0;
          _refreshBaseAndUserSheets();
          if (needsReposition) {
            await _waitForChapterImages(sectionEl, seq);
            if (destroyed || seq !== renderSeq) return;
          }
          _applyChapterTarget(centerSpine, sectionEl, textIndex, targetOffset, targetFragment, searchSpec, targetRatio);
          _pruneChapterAssets();
          _reapplyHighlights();
          emit('chapter-rendered', { spineIndex: centerSpine, doc, sectionEl, window: win });
          _emitRelocated(null, { turnType: 'jump' });
        } finally {
          if (seq === renderSeq && stage?.classList) {
            stage.classList.remove('is-positioning');
          }
        }

        // 下一帧再异步挂载邻接后续章节（短章时补齐视口），保证滚动布局切换首帧耗时极低
        if (centerSpine + 1 < book.spine.length) {
          setTimeout(() => {
            if (!destroyed && seq === renderSeq && layout === 'scrolled' && book && chapterIndices.has(centerSpine)) {
              _fillScrolledViewportIfNeeded(seq).catch((err) => console.warn('[EpubRenderer] preload scrolled next failed:', err));
            }
          }, 0);
        }
      }

      async function _extendScrolledWindow(direction) {
        if (scrollAdjusting || layout !== 'scrolled' || !book) return;
        const seq = renderSeq;
        const loaded = Array.from(chapterIndices.keys()).sort((a, b) => a - b);
        if (!loaded.length) return;

        scrollAdjusting = true;
        try {
          if (direction === 'next') {
            const nextS = _findNextLinearSpine(loaded[loaded.length - 1], 1);
            if (nextS < 0) return;
            const { sectionEl, combinedCss } = await _buildChapterSection(nextS);
            if (destroyed || seq !== renderSeq) return;
            scrolledCssMap.set(nextS, combinedCss);
            stage.appendChild(sectionEl);
            chapterIndices.set(nextS, { sectionEl, textIndex: EpubAnchor.buildTextIndex(sectionEl) });
            emit('chapter-rendered', { spineIndex: nextS, doc, sectionEl, window: win });
            if (chapterIndices.size > MAX_SCROLLED_CHAPTERS) {
              const oldestS = loaded[0];
              const oldEl = chapterIndices.get(oldestS)?.sectionEl;
              let removedH = 0;
              if (oldEl) {
                if (_isVerticalMode()) {
                  const ml = win?.getComputedStyle ? parseFloat(win.getComputedStyle(oldEl).marginLeft || '0') : 0;
                  removedH = oldEl.offsetWidth + (Number.isFinite(ml) ? ml : 0);
                } else {
                  const mb = win?.getComputedStyle ? parseFloat(win.getComputedStyle(oldEl).marginBottom || '48') : 48;
                  removedH = oldEl.offsetHeight + (Number.isFinite(mb) ? mb : 48);
                }
              }
              oldEl?.remove();
              chapterIndices.delete(oldestS);
              scrolledCssMap.delete(oldestS);
              if (removedH > 0) {
                if (_isVerticalMode()) stage.scrollLeft = Math.min(0, stage.scrollLeft + removedH);
                else stage.scrollTop = Math.max(0, stage.scrollTop - removedH);
              }
            }
            _rebuildScrolledAuthorSheet(scrolledCssMap);
            _pruneChapterAssets();
          } else {
            const prevS = _findNextLinearSpine(loaded[0], -1);
            if (prevS < 0) return;
            const { sectionEl, combinedCss } = await _buildChapterSection(prevS);
            if (destroyed || seq !== renderSeq) return;
            scrolledCssMap.set(prevS, combinedCss);
            const anchorEl = chapterIndices.get(loaded[0])?.sectionEl || null;
            const anchorBeforeRect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
              ? anchorEl.getBoundingClientRect()
              : null;
            const prevSpan = _isVerticalMode() ? stage.scrollWidth : stage.scrollHeight;
            stage.prepend(sectionEl);
            chapterIndices.set(prevS, { sectionEl, textIndex: EpubAnchor.buildTextIndex(sectionEl) });
            if (chapterIndices.size > MAX_SCROLLED_CHAPTERS) {
              const tailS = loaded[loaded.length - 1];
              chapterIndices.get(tailS)?.sectionEl?.remove();
              chapterIndices.delete(tailS);
              scrolledCssMap.delete(tailS);
            }
            // 先注入新章 @scope CSS 并等待图片解码后再按原首章锚点坐标差补偿，避免删尾章扣减差值引起剧烈跳动
            _rebuildScrolledAuthorSheet(scrolledCssMap);
            await _waitForChapterImages(sectionEl, seq);
            if (destroyed || seq !== renderSeq) return;
            emit('chapter-rendered', { spineIndex: prevS, doc, sectionEl, window: win });
            const anchorAfterRect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
              ? anchorEl.getBoundingClientRect()
              : null;
            let shift = 0;
            if (anchorBeforeRect && anchorAfterRect) {
              shift = _isVerticalMode()
                ? (anchorBeforeRect.right - anchorAfterRect.right)
                : (anchorAfterRect.top - anchorBeforeRect.top);
            }
            if (!(shift > 0)) {
              const deltaSpan = (_isVerticalMode() ? stage.scrollWidth : stage.scrollHeight) - prevSpan;
              if (deltaSpan > 0) shift = deltaSpan;
              else if (_isVerticalMode() && sectionEl.offsetWidth > 0) shift = sectionEl.offsetWidth;
              else if (!_isVerticalMode() && sectionEl.offsetHeight > 0) shift = sectionEl.offsetHeight;
            }
            if (shift > 0) {
              if (_isVerticalMode()) stage.scrollLeft -= shift;
              else stage.scrollTop += shift;
            }
            _pruneChapterAssets();
          }
          _reapplyHighlights();
        } finally {
          scrollAdjusting = false;
        }
      }

      function _findHitRangeRect(range, clientX, clientY) {
        const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
        const list = rects.length > 0 ? rects : (range.getBoundingClientRect ? [range.getBoundingClientRect()] : []);
        const tol = 2;
        return list.find((r) =>
          r && r.width > 0 && r.height > 0 &&
          clientX >= r.left - tol && clientX <= r.right + tol &&
          clientY >= r.top - tol && clientY <= r.bottom + tol
        ) || null;
      }

      function _pickSelectionRect(range) {
        const rects = typeof range.getClientRects === 'function'
          ? Array.from(range.getClientRects()).filter((r) => r && r.width >= 1 && r.height >= 1)
          : [];
        if (rects.length === 0) return range.getBoundingClientRect();
        if (rects.length === 1) return rects[0];
        // 优先取首行有效非碎片矩形，避免选区含上标/单字时工具条锚到极小碎片遮挡正文
        return rects.find((r) => r.width >= 4 && r.height >= 4) || rects[0];
      }

      function _bindIframeEvents() {
        const sigOpt = iframeAbort ? { signal: iframeAbort.signal } : undefined;
        doc.addEventListener('click', (e) => {
          const linkEl = e.target?.closest?.('a');
          if (linkEl) {
            const href = linkEl.getAttribute('href') ||
              linkEl.getAttribute('xlink:href') ||
              linkEl.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') ||
              linkEl.getAttribute('data-footnote-href');
            if (href) {
              e.preventDefault();
              if (/^(https?:|mailto:|tel:)/i.test(href)) {
                emit('external-link-click', { href, element: linkEl, originalEvent: e });
                return;
              }
              const chapterEl = linkEl.closest?.('.epub-chapter');
              const rawSpine = chapterEl?.dataset?.spineIndex;
              const sourceSpineIndex = rawSpine !== undefined ? Number(rawSpine) : undefined;
              emit('link-click', {
                href,
                element: linkEl,
                sourceSpineIndex: Number.isInteger(sourceSpineIndex) ? sourceSpineIndex : undefined,
                originalEvent: e
              });
              return;
            }
          }

          const imgEl = e.target?.closest?.('img, image');
          if (imgEl) {
            e.preventDefault();
            e.stopPropagation();
            const src = imgEl.tagName.toLowerCase() === 'img'
              ? (imgEl.currentSrc || imgEl.src)
              : (imgEl.getAttribute('href') || imgEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '');
            if (src) emit('image-click', { src, element: imgEl });
            return;
          }

          const sel = win.getSelection();
          if (sel && !sel.isCollapsed) return;

          // 高亮命中检测：优先命中内层最短区间，同长度后建优先
          if (renderedHighlightRanges.length > 0 && typeof doc.caretRangeFromPoint === 'function') {
            try {
              const caret = doc.caretRangeFromPoint(e.clientX, e.clientY);
              if (caret && caret.startContainer) {
                const hits = [];
                for (let idx = 0; idx < renderedHighlightRanges.length; idx++) {
                  const { hl, range } = renderedHighlightRanges[idx];
                  const hitRect = range.comparePoint(caret.startContainer, caret.startOffset) === 0
                    ? _findHitRangeRect(range, e.clientX, e.clientY)
                    : null;
                  if (hitRect) {
                    const spanLen = Math.max(0, (Number(hl.e) || 0) - (Number(hl.o) || 0));
                    hits.push({ hl, hitRect, spanLen, idx });
                  }
                }
                if (hits.length > 0) {
                  hits.sort((a, b) => (a.spanLen - b.spanLen) || (b.idx - a.idx));
                  const best = hits[0];
                  const iframeRect = iframe.getBoundingClientRect();
                  emit('highlight-click', {
                    highlight: best.hl,
                    rect: {
                      top: iframeRect.top + best.hitRect.top,
                      bottom: iframeRect.top + best.hitRect.bottom,
                      left: iframeRect.left + best.hitRect.left,
                      width: best.hitRect.width,
                      height: best.hitRect.height
                    }
                  });
                  return;
                }
              }
            } catch (err) {
              console.warn('[EpubRenderer] highlight hit test failed:', err);
            }
          }

          emit('blank-click', { originalEvent: e });
        }, sigOpt);

        doc.addEventListener('keydown', (e) => {
          emit('keydown', e);
        }, sigOpt);

        const checkSelection = () => {
          if (isDraggingSelection) return;
          clearTimeout(selectionTimer);
          selectionTimer = setTimeout(() => {
            if (destroyed || !win || isDraggingSelection) return;
            const sel = win.getSelection();
            if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
            const range = sel.getRangeAt(0);
            const pos = _getRenderedOffsetFromRange(range);
            if (!pos) return;
            const quote = EpubAnchor.extractQuote(pos.textIndex, pos.o, pos.e);
            if (!quote.text.trim()) return;
            const rect = _pickSelectionRect(range);
            const iframeRect = iframe.getBoundingClientRect();
            emit('selected', {
              anchor: EpubAnchor.encodeRange(pos.s, pos.o, pos.e),
              s: pos.s,
              o: pos.o,
              e: pos.e,
              ...quote,
              rect: {
                top: iframeRect.top + rect.top,
                bottom: iframeRect.top + rect.bottom,
                left: iframeRect.left + rect.left,
                width: rect.width,
                height: rect.height
              }
            });
          }, 30);
        };

        doc.addEventListener('mousedown', () => { isDraggingSelection = true; }, sigOpt);
        const endDragSelection = () => {
          if (!isDraggingSelection) return;
          isDraggingSelection = false;
          checkSelection();
        };
        doc.addEventListener('mouseup', endDragSelection, sigOpt);
        doc.addEventListener('dragend', () => { isDraggingSelection = false; }, sigOpt);
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('mouseup', endDragSelection, sigOpt);
          window.addEventListener('blur', () => { isDraggingSelection = false; }, sigOpt);
        }
        doc.addEventListener('selectionchange', checkSelection, sigOpt);
        doc.addEventListener('wheel', (e) => {
          if (layout === 'scrolled') {
            if (!stage) return;
            const isVert = _isVerticalMode();
            if (isVert && Math.abs(e.deltaY || 0) > Math.abs(e.deltaX || 0) && e.deltaY) {
              e.preventDefault();
              stage.scrollLeft -= e.deltaY;
            }
            const atStartEdge = isVert
              ? (Math.abs(stage.scrollLeft) <= 2 && ((e.deltaX || 0) > 0 || (e.deltaY || 0) < 0))
              : (stage.scrollTop <= 2 && (e.deltaY || 0) < 0);
            if (atStartEdge) {
              _extendScrolledWindow('prev').catch((err) => console.warn('[EpubRenderer] extend scrolled prev on wheel failed:', err));
            }
            return;
          }
          e.preventDefault();
          emit('wheel', { deltaX: e.deltaX, deltaY: e.deltaY });
        }, iframeAbort ? { passive: false, signal: iframeAbort.signal } : { passive: false });
      }

      function _bindStageScroll() {
        const safeExtend = (dir) => {
          _extendScrolledWindow(dir).catch((err) => {
            console.warn(`[EpubRenderer] extend scrolled ${dir} failed:`, err);
          });
        };
        stage.addEventListener('scroll', () => {
          if (layout !== 'scrolled' || scrollAdjusting) return;
          emit('scroll-activity', {});
          if (_isVerticalMode()) {
            const scrolledDist = Math.abs(stage.scrollLeft);
            const maxDist = Math.max(0, stage.scrollWidth - stage.clientWidth);
            if (scrolledDist >= maxDist - SCROLL_PREFETCH_THRESHOLD_PX) {
              safeExtend('next');
            } else if (scrolledDist <= SCROLL_PREFETCH_THRESHOLD_PX) {
              safeExtend('prev');
            }
          } else {
            if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - SCROLL_PREFETCH_THRESHOLD_PX) {
              safeExtend('next');
            } else if (stage.scrollTop <= SCROLL_PREFETCH_THRESHOLD_PX) {
              safeExtend('prev');
            }
          }
          clearTimeout(scrollTimer);
          scrollTimer = setTimeout(() => _emitRelocated(null, { turnType: 'sequential' }), RELOCATED_DEBOUNCE_MS);
        }, iframeAbort ? { passive: true, signal: iframeAbort.signal } : { passive: true });
      }

      function _resetHostDocument() {
        _cancelPrefetch(true);
        if (stage) {
          stage.replaceChildren();
          stage.className = '';
          if (typeof stage.removeAttribute === 'function') stage.removeAttribute('style');
          stage.scrollLeft = 0;
          stage.scrollTop = 0;
        }
        if (doc) {
          if (typeof doc.documentElement?.removeAttribute === 'function') {
            doc.documentElement.removeAttribute('style');
            doc.documentElement.removeAttribute('dir');
          }
          if (typeof doc.body?.removeAttribute === 'function') {
            doc.body.removeAttribute('style');
          }
        }
        try {
          win?.CSS?.highlights?.clear?.();
        } catch (err) {
          console.warn('[EpubRenderer] CSS.highlights.clear failed:', err);
        }
        lastAuthorCssText = '';
        lastBaseCssText = '';
        lastUserSheetFixed = null;
        try { authorSheet?.replaceSync?.(''); } catch (err) { console.warn('[EpubRenderer] reset authorSheet failed:', err); }
        chapterIndices.clear();
        sanitizedCssCache.clear();
        scrolledCssMap.clear();
        renderedHighlightRanges = [];
      }

      async function mount() {
        if (destroyed) {
          throw new DOMException('Renderer already destroyed', 'AbortError');
        }
        if (doc) return;
        if (pendingMountPromise) return pendingMountPromise;
        pendingMountPromise = (async () => {
          const alreadyLoaded = reusedStaticFrame &&
            iframe.contentDocument &&
            iframe.contentDocument.readyState !== 'loading' &&
            Boolean(iframe.contentDocument.getElementById('epub-stage'));
          if (!alreadyLoaded) {
            if (!reusedStaticFrame) {
              containerEl.replaceChildren(iframe);
            }
            await new Promise((resolve, reject) => {
              rejectPendingMount = reject;
              iframe.onload = () => {
                rejectPendingMount = null;
                resolve();
              };
              iframe.srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><div id="epub-stage"></div></body></html>';
            });
          }
          if (destroyed) {
            throw new DOMException('Renderer destroyed during mount', 'AbortError');
          }
          doc = iframe.contentDocument;
          win = iframe.contentWindow;
          stage = doc.getElementById('epub-stage');
          baseSheet = new win.CSSStyleSheet();
          authorSheet = new win.CSSStyleSheet();
          userSheet = new win.CSSStyleSheet();
          doc.adoptedStyleSheets = [baseSheet, authorSheet, userSheet];
          if (reusedStaticFrame) _resetHostDocument();
          _bindIframeEvents();
          _bindStageScroll();
        })().finally(() => {
          pendingMountPromise = null;
          rejectPendingMount = null;
        });
        return pendingMountPromise;
      }

      async function loadBook(nextBook, opts = {}) {
        await mount();
        _resetHostDocument();
        book = nextBook;
        layout = opts.layout || layout;
        spread = opts.spread || spread;
        if (opts.typography) typography = { ...typography, ...opts.typography };
        if (opts.themeVars) themeVars = { ...themeVars, ...opts.themeVars };
        searchHighlightSpec = null;
        _refreshBaseAndUserSheets();
      }

      async function display(target) {
        if (!book) return;
        await mount();

        let s = _findNextLinearSpine(-1, 1);
        if (s < 0) s = 0;
        let offset = 0;
        let ratio = null;
        let fragment = '';
        let searchSpec = null;

        if (target && typeof target === 'object') {
          if (Number.isInteger(target.spineIndex)) s = target.spineIndex;
          if (Number.isFinite(target.offset)) offset = target.offset;
          if (Number.isFinite(target.ratio)) ratio = target.ratio;
          if (typeof target.fragment === 'string') fragment = target.fragment;
          if (target.searchQuery) {
            searchSpec = {
              query: target.searchQuery,
              occurrenceIndex: target.occurrenceIndex || 0,
              text: target.text || '',
              prefix: target.prefix || '',
              suffix: target.suffix || ''
            };
          }
        } else if (typeof target === 'string' && target.trim()) {
          const parsed = EpubAnchor.parse(target);
          if (parsed) {
            s = parsed.s;
            offset = parsed.o;
          } else {
            const baseZip = book.spine[currentSpineIndex]?.zipPath || book.opfPath;
            const resolved = book.resolveHref(baseZip, target);
            if (resolved.spineIndex < 0) {
              console.warn('[EpubRenderer] unresolved display target:', target);
              return false;
            }
            s = resolved.spineIndex;
            fragment = resolved.fragment;
          }
        }

        s = Math.max(0, Math.min(book.spine.length - 1, s));
        if (layout === 'scrolled') {
          await _ensureScrolledWindow(s, offset, fragment, searchSpec, ratio);
        } else {
          await _renderSingleChapter(s, offset, fragment, searchSpec, ratio);
        }
        return true;
      }

      function _getLightLocation() {
        if (!book) return null;
        const spineItem = book.spine[currentSpineIndex];
        const total = Math.max(1, totalPages);
        const page = Math.max(1, Math.min(total, currentPage));
        const ratio = total > 1 ? (page - 1) / total : 0;
        const chapterLen = chapterIndices.get(currentSpineIndex)?.textIndex?.totalLength || 0;
        const approxOffset = Math.floor(ratio * chapterLen);
        const pct = book.progressFromAnchor(currentSpineIndex, approxOffset, chapterLen) * 100;
        return {
          anchor: null,
          anchorDeferred: true,
          spineIndex: currentSpineIndex,
          offset: approxOffset,
          href: spineItem?.zipPath || spineItem?.href || '',
          percentage: Math.round(pct * 10) / 10,
          page,
          total
        };
      }

      function _applyPageScroll(pageNum) {
        if (_isVerticalMode()) {
          const step = _verticalPageStep();
          stage.scrollLeft = -((pageNum - 1) * step);
        } else {
          stage.scrollLeft = (pageNum - 1) * columnStepPx;
        }
      }

      async function next() {
        if (!book || !stage) return false;
        if (layout === 'scrolled') {
          if (_isVerticalMode()) {
            const step = Math.max(200, stage.clientWidth * 0.85);
            const atEnd = Math.abs(stage.scrollLeft) + stage.clientWidth >= stage.scrollWidth - 8;
            if (atEnd) await _extendScrolledWindow('next');
            stage.scrollBy({ left: -step, behavior: 'auto' });
          } else {
            const step = Math.max(200, stage.clientHeight * 0.85);
            const atEnd = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 8;
            if (atEnd) await _extendScrolledWindow('next');
            stage.scrollBy({ top: step, behavior: 'auto' });
          }
          _emitRelocated(null, { turnType: 'sequential' });
          return true;
        }
        if (currentPage < totalPages) {
          currentPage++;
          _applyPageScroll(currentPage);
          const loc = _getLightLocation();
          _markManualStableOffset(loc);
          _emitRelocated(loc, { turnType: 'sequential' });
          return true;
        }
        const nextSpine = _findNextLinearSpine(currentSpineIndex, 1);
        if (nextSpine >= 0) {
          const prevInfo = chapterIndices.get(currentSpineIndex);
          const prevLen = prevInfo?.textIndex?.totalLength || 0;
          const prevLight = _getLightLocation();
          const prevOffset = Number.isFinite(prevLight?.offset) ? prevLight.offset : 0;
          const prevTurnTailUnits = prevLen > prevOffset
            ? countUnitsInRange(currentSpineIndex, prevOffset, prevLen)
            : 0;
          await _renderSingleChapter(nextSpine, 0, '', null, null, false, {
            turnType: 'sequential',
            prevSpineIndex: currentSpineIndex,
            prevTurnTailUnits: Number.isFinite(prevTurnTailUnits) ? prevTurnTailUnits : 0
          });
          return true;
        }
        return false;
      }

      function _markManualStableOffset(loc) {
        if (activeChapterTarget && activeChapterTarget.seq === renderSeq && loc) {
          activeChapterTarget.userNavigated = true;
          activeChapterTarget.stableOffset = loc.anchorDeferred ? null : (loc.offset || 0);
        }
      }

      async function prev() {
        if (!book || !stage) return false;
        if (layout === 'scrolled') {
          if (_isVerticalMode()) {
            const step = Math.max(200, stage.clientWidth * 0.85);
            if (Math.abs(stage.scrollLeft) <= 8) await _extendScrolledWindow('prev');
            stage.scrollBy({ left: step, behavior: 'auto' });
          } else {
            const step = Math.max(200, stage.clientHeight * 0.85);
            if (stage.scrollTop <= 8) await _extendScrolledWindow('prev');
            stage.scrollBy({ top: -step, behavior: 'auto' });
          }
          _emitRelocated(null, { turnType: 'backward' });
          return true;
        }
        if (currentPage > 1) {
          currentPage--;
          _applyPageScroll(currentPage);
          const loc = _getLightLocation();
          _markManualStableOffset(loc);
          _emitRelocated(loc, { turnType: 'backward' });
          return true;
        }
        const prevSpine = _findNextLinearSpine(currentSpineIndex, -1);
        if (prevSpine >= 0) {
          await _renderSingleChapter(prevSpine, 0, '', null, null, true, { turnType: 'backward' });
          return true;
        }
        return false;
      }

      async function setLayout(nextLayout) {
        const loc = getCurrentLocation();
        layout = nextLayout === 'scrolled' ? 'scrolled' : 'paginated';
        _refreshBaseAndUserSheets();
        if (book && loc) {
          await display(loc.anchor);
        }
      }

      async function setSpread(nextSpread) {
        const loc = getCurrentLocation();
        spread = nextSpread === 'none' ? 'none' : 'auto';
        _refreshBaseAndUserSheets();
        if (book && layout !== 'scrolled' && loc) {
          _recalcPagination();
          _scrollToOffsetInChapter(loc.spineIndex, loc.offset);
          _markManualStableOffset(loc);
          _emitRelocated(null, { turnType: 'reflow' });
        }
      }

      function setTypography(patch) {
        const loc = getCurrentLocation();
        typography = { ...typography, ...patch };
        _refreshBaseAndUserSheets();
        if (book) {
          if (layout !== 'scrolled') _recalcPagination();
          if (loc) _scrollToOffsetInChapter(loc.spineIndex, loc.offset);
          _markManualStableOffset(loc);
          _emitRelocated(null, { turnType: 'reflow' });
        }
      }

      function setThemeVars(vars) {
        themeVars = { ...themeVars, ...vars };
        _syncUserCssVars();
      }

      function resize() {
        const loc = getCurrentLocation();
        _refreshBaseAndUserSheets();
        if (book) {
          if (book.metadata?.layout === 'pre-paginated' && stage) {
            for (const sec of stage.querySelectorAll('.epub-chapter[data-vp-width]')) {
              const vpW = Number(sec.dataset.vpWidth);
              const vpH = Number(sec.dataset.vpHeight);
              _applyFixedSectionScale(sec, vpW, vpH);
            }
          }
          if (layout !== 'scrolled') _recalcPagination();
          if (loc) _scrollToOffsetInChapter(loc.spineIndex, loc.offset);
          _markManualStableOffset(loc);
          _emitRelocated(null, { turnType: 'reflow' });
        }
      }

      function setHighlights(list) {
        activeHighlights = Array.isArray(list) ? list : [];
        _reapplyHighlights();
      }

      function setSearchHighlight(spec) {
        searchHighlightSpec = spec || null;
        _reapplySearchHighlight();
      }

      function clearNativeSelection() {
        try {
          win?.getSelection?.()?.removeAllRanges?.();
        } catch (err) {
          console.warn('[EpubRenderer] clearNativeSelection failed:', err);
        }
      }

      function destroy() {
        destroyed = true;
        renderSeq++;
        clearTimeout(scrollTimer);
        clearTimeout(selectionTimer);
        clearTimeout(imageReflowTimer);
        scrollTimer = null;
        selectionTimer = null;
        imageReflowTimer = null;
        if (typeof cancelImageWait === 'function') {
          cancelImageWait();
          cancelImageWait = null;
        }
        activeChapterTarget = null;
        iframe.onload = null;
        if (typeof rejectPendingMount === 'function') {
          const reject = rejectPendingMount;
          rejectPendingMount = null;
          const err = typeof DOMException === 'function'
            ? new DOMException('Renderer destroyed during mount', 'AbortError')
            : Object.assign(new Error('Renderer destroyed during mount'), { name: 'AbortError' });
          reject(err);
        }
        if (iframeAbort) {
          try { iframeAbort.abort(); } catch (err) { console.warn('[EpubRenderer] iframeAbort failed:', err); }
        }
        _resetHostDocument();
        if (doc) {
          try { doc.adoptedStyleSheets = []; } catch (err) { console.warn('[EpubRenderer] clear adoptedStyleSheets failed:', err); }
        }
        listeners.clear();
        book = null;
        doc = null;
        win = null;
        stage = null;
        if (!reusedStaticFrame) {
          iframe.remove();
        }
      }

      return {
        iframe,
        mount,
        loadBook,
        display,
        next,
        prev,
        setLayout,
        setSpread,
        setTypography,
        setThemeVars,
        resize,
        setHighlights,
        setSearchHighlight,
        clearNativeSelection,
        getCurrentLocation,
        countUnitsInRange,
        isAtChapterStart: () => layout !== 'scrolled' && currentSpineIndex > 0 && currentPage <= 1,
        on,
        destroy
      };
    }
  };

  window.EpubRenderer = EpubRenderer;
})();
