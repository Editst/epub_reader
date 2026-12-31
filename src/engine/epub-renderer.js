/**
 * src/engine/epub-renderer.js
 * 按书隔离的沙箱 <iframe sandbox="allow-same-origin">（禁 allow-scripts + srcdoc 严格 CSP）双布局渲染器：
 *   - iframe.contentWindow.CSSStyleSheet + @layer reader-defaults, epub-author + @scope 单根隔离
 *   - 分级清洗（iframe 内剥离危险布局/脚本与远程子资源，放行 MathML；宿主严格清洗）
 *   - 分页（CSS Multi-Column + 奇页补白 + s±1 轻预热）↔ 滚动（1-3 章滑动窗口 + 增量高度补偿）
 *   - 6 桶 CSS.highlights + EpubAnchor 纯二分定位与 Range 命中 + 竖排/固定版式兼容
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
  const TWO_COLUMN_WIDTH_MAX_PX = Object.freeze({ narrow: 460, medium: 560, wide: 660 });
  const READING_WIDTH_MAX_PX = Object.freeze({ narrow: 640, medium: 760, wide: 920 });
  const COLUMN_GAP_PX = 48;
  const TWO_COLUMN_GAP_PX = 64;
  const STAGE_PADDING_X = 40;
  const STAGE_PADDING_Y = 24;
  const FONT_STACK_MAP = Object.freeze({
    '': "Georgia, 'Noto Serif SC', 'Source Han Serif CN', 'Songti SC', 'STSong', 'PingFang SC', 'Microsoft YaHei', serif",
    "'Noto Serif SC', 'Source Han Serif CN', serif": "Georgia, 'Noto Serif SC', 'Source Han Serif CN', 'Songti SC', 'STSong', 'SimSun', serif",
    "'Noto Sans SC', 'Source Han Sans CN', sans-serif": "'Inter', 'Segoe UI', 'Noto Sans SC', 'Source Han Sans CN', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    "'LXGW WenKai', '楷体', KaiTi, serif": "Georgia, 'LXGW WenKai', 'Kaiti SC', 'STKaiti', '楷体', 'KaiTi', serif",
    serif: "Georgia, 'Songti SC', 'STSong', serif",
    'sans-serif': "system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif"
  });

  function _resolveFontStack(rawFont) {
    const key = String(rawFont || '').trim();
    return FONT_STACK_MAP[key] || key || FONT_STACK_MAP[''];
  }
  const SCROLL_PREFETCH_THRESHOLD_PX = 360;
  const MAX_SCROLLED_CHAPTERS = 3;
  const RELOCATED_DEBOUNCE_MS = 90;
  const IMAGE_LAYOUT_WAIT_MS = 400;

  function _normalizeColorKey(color) {
    if (typeof Utils !== 'undefined' && typeof Utils.normalizeHighlightColor === 'function') {
      return Utils.normalizeHighlightColor(color);
    }
    const lower = String(color || '').trim().toLowerCase();
    return HIGHLIGHT_BUCKETS[lower] ? lower : '#ffeb3b';
  }

  function _isRemoteUrl(raw) {
    if (typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.isRemoteResourceUrl === 'function') {
      return EpubSanitizer.isRemoteResourceUrl(raw);
    }
    return /^(?:(?:https?|ftp|wss?):|\/\/)/i.test(String(raw || '').trim());
  }

  function _decodeCssRef(raw) {
    if (typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.decodeCssEscapes === 'function') {
      return EpubSanitizer.decodeCssEscapes(raw).trim();
    }
    return String(raw || '').trim();
  }

  function _sanitizeInlineStyleUrls(el, chapterZipPath, book, pendingTasks, usedBlobUrls) {
    const rawStyle = el.getAttribute('style');
    if (!rawStyle) return;
    const decodedStyleProbe = _decodeCssRef(rawStyle);
    if (/expression\s*\(|javascript:/i.test(decodedStyleProbe)) {
      el.removeAttribute('style');
      return;
    }
    if (!/url\s*\(|image-set\s*\(/i.test(rawStyle)) return;

    let syncSanitized = rawStyle;
    if (typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.stripRemoteCssResources === 'function') {
      syncSanitized = EpubSanitizer.stripRemoteCssResources(rawStyle);
    } else {
      syncSanitized = rawStyle.replace(/url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|([^)'"]+))\s*\)/gi, (full, u1, u2, u3) => {
        const ref = _decodeCssRef(u1 || u2 || u3 || '');
        if (!ref) return full;
        if (_isRemoteUrl(ref)) return 'none';
        return full;
      });
    }

    let hasLocalUrl = false;
    const inlineUrlRe = /url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|([^)'"]+))\s*\)/gi;
    let scanMatch;
    while ((scanMatch = inlineUrlRe.exec(syncSanitized)) !== null) {
      const ref = _decodeCssRef(scanMatch[1] || scanMatch[2] || scanMatch[3] || '');
      if (ref && !/^(data:|blob:|#)/i.test(ref) && !_isRemoteUrl(ref)) {
        hasLocalUrl = true;
        break;
      }
    }
    if (syncSanitized !== rawStyle) {
      el.setAttribute('style', syncSanitized);
    }
    if (!hasLocalUrl) return;

    pendingTasks.push((async () => {
      const matches = [...syncSanitized.matchAll(/url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|([^)'"]+))\s*\)/gi)];
      const parts = [];
      let cursor = 0;
      for (const m of matches) {
        parts.push(syncSanitized.slice(cursor, m.index));
        cursor = m.index + m[0].length;
        const rawRef = _decodeCssRef(m[1] || m[2] || m[3] || '');
        if (!rawRef || /^(data:|blob:|#)/i.test(rawRef) || _isRemoteUrl(rawRef)) {
          parts.push(m[0]);
          continue;
        }
        const resolved = book.resolveHref(chapterZipPath, rawRef);
        const blobUrl = resolved.zipPath ? await book.getAssetBlobUrl(resolved.zipPath) : '';
        if (blobUrl) {
          usedBlobUrls?.add(blobUrl.split('#')[0]);
          const outUrl = resolved.fragment ? `${blobUrl}#${resolved.fragment}` : blobUrl;
          parts.push(`url("${outUrl}")`);
        } else {
          parts.push('none');
        }
      }
      parts.push(syncSanitized.slice(cursor));
      el.setAttribute('style', parts.join(''));
    })());
  }

  function _escapeCssAttr(val) {
    const s = String(val || '');
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(s)
      : s.replace(/["\\]/g, '\\$&');
  }

  function _isDarkBackground(hex) {
    const lum = typeof Utils !== 'undefined' && typeof Utils.relativeLuminance === 'function'
      ? Utils.relativeLuminance(hex)
      : null;
    if (lum !== null) return lum < 0.25;
    const s = String(hex || '').trim().replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(s)) return false;
    const [r, g, b] = [0, 2, 4]
      .map((idx) => Number.parseInt(s.slice(idx, idx + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.25;
  }

  const CSS_UNIT_DIM_ATTR_RE = /^\d+(?:\.\d+)?(?:em|rem|ex|ch|pt|pc|cm|mm|in)$/i;

  function _normalizeImgUnitDimensionAttrs(el) {
    const styleAdds = [];
    const rawW = (el.getAttribute('width') || '').trim();
    if (rawW && CSS_UNIT_DIM_ATTR_RE.test(rawW)) {
      el.removeAttribute('width');
      el.setAttribute('data-epub-attr-w', '1');
      styleAdds.push(`--epub-attr-w:${rawW}`);
    }
    const rawH = (el.getAttribute('height') || '').trim();
    if (rawH && CSS_UNIT_DIM_ATTR_RE.test(rawH)) {
      el.removeAttribute('height');
      el.setAttribute('data-epub-attr-h', '1');
      styleAdds.push(`--epub-attr-h:${rawH}`);
    }
    if (styleAdds.length > 0) {
      const prevStyle = el.getAttribute('style') || '';
      const sep = prevStyle && !/;\s*$/.test(prevStyle) ? ';' : '';
      el.setAttribute('style', `${prevStyle}${sep}${styleAdds.join(';')}`);
    }
  }

  function _rewriteUrlAttribute(el, attrName, chapterZipPath, book, pendingTasks, usedBlobUrls, isImgSrc = false) {
    if (isImgSrc) {
      el.setAttribute('decoding', 'async');
      _normalizeImgUnitDimensionAttrs(el);
    }
    const raw = el.getAttribute(attrName);
    if (!raw) return;
    if (_isRemoteUrl(raw)) {
      el.removeAttribute(attrName);
      return;
    }
    if (/^(data:|blob:|#)/i.test(raw)) return;
    const resPath = book.resolveHref(chapterZipPath, raw).zipPath;
    if (!resPath) {
      el.removeAttribute(attrName);
      return;
    }
    pendingTasks.push((async () => {
      if (isImgSrc && typeof book.getAssetInfo === 'function') {
        const info = await book.getAssetInfo(resPath);
        if (info && info.url) {
          usedBlobUrls?.add(info.url.split('#')[0]);
          el.setAttribute(attrName, info.url);
          if (info.width > 0 && info.height > 0) {
            const rawW = el.getAttribute('width');
            const rawH = el.getAttribute('height');
            if (!rawW && !rawH) {
              el.setAttribute('width', String(info.width));
              el.setAttribute('height', String(info.height));
              el.setAttribute('data-epub-intrinsic-dims', '1');
            } else if (Number(rawW) === info.width && Number(rawH) === info.height) {
              el.setAttribute('data-epub-intrinsic-dims', '1');
            }
          }
        } else {
          el.removeAttribute(attrName);
        }
        return;
      }
      const url = await book.getAssetBlobUrl(resPath);
      if (url) {
        usedBlobUrls?.add(url.split('#')[0]);
        el.setAttribute(attrName, url);
      } else {
        el.removeAttribute(attrName);
      }
    })());
  }

  function _rewriteSrcsetAttribute(el, chapterZipPath, book, pendingTasks, usedBlobUrls) {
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
      const resolvedParts = (await Promise.all(keptParts.map(async (part) => {
        const spaceIdx = part.search(/\s/);
        const urlPart = spaceIdx >= 0 ? part.slice(0, spaceIdx) : part;
        const descriptor = spaceIdx >= 0 ? part.slice(spaceIdx) : '';
        if (!urlPart || /^(data:|blob:|#)/i.test(urlPart)) return part;
        const resPath = book.resolveHref(chapterZipPath, urlPart).zipPath;
        const blobUrl = resPath ? await book.getAssetBlobUrl(resPath) : '';
        if (!blobUrl) return '';
        usedBlobUrls?.add(blobUrl.split('#')[0]);
        return blobUrl + descriptor;
      }))).filter(Boolean);
      if (resolvedParts.length > 0) el.setAttribute('srcset', resolvedParts.join(', '));
      else el.removeAttribute('srcset');
    })());
  }

  function _sanitizeAndRewriteChapter(rawHtml, chapterZipPath, book, usedBlobUrls = new Set()) {
    const parser = new DOMParser();
    let srcDoc = parser.parseFromString(rawHtml || '', 'application/xhtml+xml');
    if (srcDoc.querySelector('parsererror')) {
      const stripped = String(rawHtml || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
      const fallbackHtml = typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.expandSelfClosingNonVoidTags === 'function'
        ? EpubSanitizer.expandSelfClosingNonVoidTags(stripped)
        : stripped;
      srcDoc = parser.parseFromString(fallbackHtml, 'text/html');
    }

    if (typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.sanitizeSubtree === 'function') {
      EpubSanitizer.sanitizeSubtree(srcDoc, 'chapter');
    } else if (srcDoc.body) {
      // Fail-closed：清洗器缺失时剥离结构仅保留纯文本
      srcDoc.body.textContent = srcDoc.body.textContent || '';
    }

    const urlTasks = [];

    const _NON_SCREEN_MEDIA_RE = /^(?:print|speech|braille|embossed|tty|projection|aural|handheld|amzn-mobi)$/i;
    const _normalizeMediaAttr = (rawMedia) => {
      const m = String(rawMedia || '').trim();
      if (!m) return '';
      if (_NON_SCREEN_MEDIA_RE.test(m)) return null;
      const norm = m.replace(/\bamzn-kf8\b/gi, 'all');
      if (/^(?:all|screen|only\s+screen|only\s+all)$/i.test(norm)) return '';
      return norm;
    };

    const cssUrls = [];
    for (const link of Array.from(srcDoc.querySelectorAll('link'))) {
      const relRaw = String(link.getAttribute('rel') || '').toLowerCase().trim();
      const relTokens = relRaw ? relRaw.split(/\s+/) : [];
      const href = link.getAttribute('href');
      const isAlternate = relTokens.includes('alternate');
      const isStylesheet = relTokens.includes('stylesheet') || (!relRaw && Boolean(href && /\.css(?:$|[?#])/i.test(href)));
      const mediaCond = _normalizeMediaAttr(link.getAttribute('media'));
      if (
        href &&
        isStylesheet &&
        !isAlternate &&
        mediaCond !== null &&
        !_isRemoteUrl(href) &&
        !/^(data:|blob:)/i.test(href)
      ) {
        cssUrls.push({ zipPath: book.resolveHref(chapterZipPath, href).zipPath, media: mediaCond });
      }
      link.remove();
    }
    const inlineStyles = [];
    for (const st of Array.from(srcDoc.querySelectorAll('style'))) {
      const mediaCond = _normalizeMediaAttr(st.getAttribute('media'));
      if (st.textContent && mediaCond !== null) {
        inlineStyles.push({ text: st.textContent, media: mediaCond });
      }
      st.remove();
    }

    if (srcDoc.body) {
      const rawBodyStyle = (srcDoc.body.getAttribute('style') || '').trim();
      if (rawBodyStyle) {
        srcDoc.body.removeAttribute('style');
        if (!/expression\s*\(|javascript:/i.test(_decodeCssRef(rawBodyStyle))) {
          inlineStyles.push({ text: `body { ${rawBodyStyle} }`, media: '' });
        }
      }
    }

    for (const el of srcDoc.querySelectorAll('[style]')) {
      _sanitizeInlineStyleUrls(el, chapterZipPath, book, urlTasks, usedBlobUrls);
    }
    for (const img of Array.from(srcDoc.querySelectorAll('img[src]'))) {
      _rewriteUrlAttribute(img, 'src', chapterZipPath, book, urlTasks, usedBlobUrls, true);
    }
    for (const srcEl of Array.from(srcDoc.querySelectorAll('img[srcset], source[srcset]'))) {
      _rewriteSrcsetAttribute(srcEl, chapterZipPath, book, urlTasks, usedBlobUrls);
    }
    for (const mediaEl of Array.from(srcDoc.querySelectorAll('audio[src], video[src], source[src], input[src], track[src]'))) {
      _rewriteUrlAttribute(mediaEl, 'src', chapterZipPath, book, urlTasks, usedBlobUrls);
    }
    for (const videoEl of Array.from(srcDoc.querySelectorAll('video[poster]'))) {
      _rewriteUrlAttribute(videoEl, 'poster', chapterZipPath, book, urlTasks, usedBlobUrls);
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
        const url = resPath ? await book.getAssetBlobUrl(resPath) : '';
        if (url) {
          usedBlobUrls.add(url.split('#')[0]);
          const outUrl = resolved.fragment ? `${url}#${resolved.fragment}` : url;
          el.setAttribute('href', outUrl);
          _stripSvgHref(el, true);
        } else {
          _stripSvgHref(el, false);
        }
      })());
    };
    for (const svgImg of Array.from(srcDoc.querySelectorAll('image'))) _rewriteSvgRef(svgImg, false);
    for (const svgRef of Array.from(srcDoc.querySelectorAll('use, feImage'))) _rewriteSvgRef(svgRef, true);

    return { srcDoc, cssUrls, inlineStyles, urlTasks, usedBlobUrls };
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

      const iframe = document.createElement('iframe');
      iframe.id = 'epub-frame';
      iframe.setAttribute('sandbox', 'allow-same-origin');
      iframe.className = 'epub-native-frame';
      iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:transparent;';
      const iframeAbort = new AbortController();

      const listeners = new Map();
      let doc = null;
      let win = null;
      let stage = null;
      let baseSheet = null;
      let authorSheet = null;
      let lastAuthorCssText = '';
      let lastAuthorCssSignature = '';
      let lastBaseCssText = '';
      let lastUserSheetKey = null;
      let userSheet = null;

      let book = null;
      let layout = 'paginated';
      let spread = 'auto';
      let typography = { fontSize: 18, lineHeight: 1.8, fontFamily: '', paragraphIndent: true, readingWidth: 'medium' };
      let themeVars = { bg: '#ffffff', color: '#2d2d2d', accent: '#e94560' };

      let currentSpineIndex = 0;
      let currentPage = 1;
      let totalPages = 1;
      let columnStepPx = 800;
      let activeColumnGapPx = COLUMN_GAP_PX;
      let columnsPerView = 1;
      let chapterIndices = new Map(); // spineIndex -> { sectionEl, textIndex }
      const activeBuilds = new Set(); // Set<Set<string>> 保护多章并发在途构建资产不被提前驱逐
      let highlightsBySpine = new Map(); // spineIndex -> HighlightItem[]
      let renderedHighlightRanges = []; // { hl, range }
      let searchHighlightSpec = null;

      let scrollAdjusting = false;
      let isFillingViewport = false;
      let lastProgrammaticScrollAt = 0;
      let scrollTimer = null;
      let selectionTimer = null;
      let isDraggingSelection = false;
      let renderSeq = 0;
      let destroyed = false;
      let pendingMountPromise = null;
      let rejectPendingMount = null;
      let activeChapterTarget = null;
      let cachedLoc = null;
      let cancelImageWait = null;

      function _invalidateLocationCache() {
        cachedLoc = null;
      }
      let imageReflowTimer = null;
      let prefetchTimer = null;
      let prefetchIdleId = null;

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
        const innerHeight = Math.max(180, vh - STAGE_PADDING_Y * 2);
        const maxReadingPx = READING_WIDTH_MAX_PX[typography.readingWidth] || READING_WIDTH_MAX_PX.medium;
        const maxTwoColPx = TWO_COLUMN_WIDTH_MAX_PX[typography.readingWidth] || TWO_COLUMN_WIDTH_MAX_PX.medium;
        activeColumnGapPx = columnsPerView === 2 ? TWO_COLUMN_GAP_PX : COLUMN_GAP_PX;
        const colWidth = columnsPerView === 2
          ? Math.min(maxTwoColPx, Math.floor((innerWidth - activeColumnGapPx) / 2))
          : ((!isFixed && !isVertical) ? Math.min(maxReadingPx, innerWidth) : innerWidth);
        const stageContentWidth = columnsPerView === 2 ? (colWidth * 2 + activeColumnGapPx) : colWidth;
        columnStepPx = columnsPerView === 2 ? (colWidth * 2 + activeColumnGapPx * 2) : (colWidth + activeColumnGapPx);

        const bodyPadCss = isPaginated && !isFixed
          ? `padding: ${STAGE_PADDING_Y}px ${STAGE_PADDING_X}px; box-sizing: border-box;`
          : 'padding: 0;';

        const twoColRuleCss = columnsPerView === 2
          ? 'column-rule:1px solid color-mix(in srgb, var(--r-color) 8%, transparent);'
          : '';
        const stageLayoutCss = isPaginated
          ? (isFixed
            ? `display:flex;align-items:center;justify-content:center;overflow:hidden;width:100%;height:100%;padding:0;`
            : (isVertical
              ? `width:${innerWidth}px;height:${innerHeight}px;margin:0 auto;box-sizing:border-box;padding:0;overflow:hidden;` +
                `column-width:${innerHeight}px;column-gap:${COLUMN_GAP_PX}px;column-fill:auto;`
              : `width:${stageContentWidth}px;margin:0 auto;height:100%;box-sizing:border-box;padding:0;` +
                `overflow:hidden;column-width:${colWidth}px;column-gap:${activeColumnGapPx}px;column-fill:auto;${twoColRuleCss}`))
          : `width:100%;height:100%;box-sizing:border-box;padding:${STAGE_PADDING_Y}px ${STAGE_PADDING_X}px;` +
            `overflow-x:${isVertical ? 'auto' : 'hidden'};overflow-y:${isVertical ? 'hidden' : 'auto'};overflow-anchor:none;`;

        const scrolledWidthCss = (!isPaginated && !isVertical && !isFixed)
          ? `max-width: ${maxReadingPx}px; margin-inline: auto;`
          : '';
        const innerBlockMax = isVertical ? innerWidth : innerHeight;
        const reflowMediaCss = isFixed
          ? ''
          : `@layer reader-defaults { img, svg, video { max-inline-size: 100%; max-block-size: ${innerBlockMax}px; object-fit: contain; break-inside: avoid; } img[data-epub-intrinsic-dims] { inline-size: auto; block-size: auto; } img[width][height]:not([data-epub-intrinsic-dims]):not([width$="%"]):not([height$="%"]), svg[width][height][viewBox]:not([width$="%"]):not([height$="%"]) { block-size: auto; } img[data-epub-attr-w] { width: var(--epub-attr-w); } img[data-epub-attr-h] { height: var(--epub-attr-h); } }\n          img, svg, video { max-width: 100%; max-height: ${innerHeight}px; break-inside: avoid; }`;
        const chapterRootGuardCss = isFixed
          ? ''
          : 'position: static; block-size: auto; max-block-size: none; overflow: visible;';
        return `
          @layer reader-defaults, epub-author;
          html { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
          body { margin: 0; ${bodyPadCss} width: 100%; height: 100%; overflow: hidden; }
          #epub-stage { ${stageLayoutCss} ${isVertical ? 'writing-mode: vertical-rl;' : ''} scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--r-color) 22%, transparent) transparent; }
          #epub-stage::-webkit-scrollbar { width: 6px; height: 6px; }
          #epub-stage::-webkit-scrollbar-track { background: transparent; }
          #epub-stage::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--r-color) 22%, transparent); border-radius: 3px; }
          #epub-stage::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--r-color) 38%, transparent); }
          .epub-chapter { margin-block-end: ${isPaginated ? '0' : '48px'}; ${scrolledWidthCss} ${chapterRootGuardCss} }
          #epub-stage.has-odd-tail::after { content: ''; display: block; break-before: column; height: 1px; width: 1px; visibility: hidden; }
          #epub-stage.is-positioning { visibility: hidden; }
          ${reflowMediaCss}
          a.__epub-fn-ref, a[role="doc-noteref"], a[epub\\:type~="noteref"] { cursor: pointer; text-decoration: none; border-bottom: 1px dotted currentColor; }
          a.__epub-fn-ref:has(> img), a[role="doc-noteref"]:has(> img), a[epub\\:type~="noteref"]:has(> img) { border-bottom: none; }
          ::highlight(hl-yellow) { background-color: var(--r-hl-yellow, rgba(255, 235, 59, 0.45)); }
          ::highlight(hl-green) { background-color: var(--r-hl-green, rgba(165, 214, 167, 0.45)); }
          ::highlight(hl-blue) { background-color: var(--r-hl-blue, rgba(144, 202, 249, 0.45)); }
          ::highlight(hl-red) { background-color: var(--r-hl-red, rgba(239, 154, 154, 0.45)); }
          ::highlight(hl-note) { text-decoration: underline wavy var(--r-hl-note-line, #64748b) 2px; background-color: var(--r-hl-note-bg, rgba(148, 163, 184, 0.14)); }
          ::highlight(search-hit) { background-color: rgba(255, 193, 7, 0.85); color: #111827; }
        `;
      }

      function _buildUserCss(isFixed, indentEnabled = true, themeName = 'light', hasCustomFont = false, isDarkBg = false) {
        if (isFixed) {
          return `html, body { background-color: var(--r-bg); color: var(--r-color); }`;
        }
        const isLightTheme = !themeName || themeName === 'light';
        // 分级控制：字号设于 html,body,.epub-chapter 防止作者 body{font-size:12pt} 锁死滑块同时保持标题/小字按比例缩放；
        // paragraphIndent=true 入 reader-defaults 尊重扉页/列表/单元格居中，false 时强行清零压制 Calibre
        const indentCss = indentEnabled
          ? `@layer reader-defaults { p { text-indent: 2em; margin-block: 0 0.6em; } p[align="center"], p[align="right"], p[style*="text-align: center"], p[style*="text-align:center"], [align="center"] p, [style*="text-align: center"] p, [style*="text-align:center"] p, li p, td p, th p, figcaption, figcaption p { text-indent: 0; } }`
          : `@layer reader-defaults { p { margin-block: 0 0.6em; } }\n          p { text-indent: 0; }`;
        const semanticBgCss = isLightTheme
          ? `@layer reader-defaults { td, th, blockquote, aside, pre, code { background-color: transparent; } }\n          body, p, div, span, li, dd, dt, section, article, figcaption, kbd, samp, table, tr { color: var(--r-color); background-color: transparent; }\n          td, th, blockquote, aside, pre, code { color: var(--r-color); }`
          : `body, p, div, span, li, ul, ol, dd, dt, blockquote, section, article, aside, figure, figcaption, caption, header, footer, table, thead, tbody, tr, td, th, strong, em, b, i, small, sub, sup, ruby, rt, pre, code, kbd, samp, h1, h2, h3, h4, h5, h6 { color: var(--r-color); background-color: transparent; }\n          .epub-chapter [style*="color" i]:not(a) { color: var(--r-color) !important; }\n          .epub-chapter [style*="background" i] { background-color: transparent !important; }`;
        const fontOverrideCss = hasCustomFont
          ? `html, body, p, div, li, blockquote, dd, dt, h1, h2, h3, h4, h5, h6 { font-family: var(--r-font-family); }`
          : `@layer reader-defaults { html, body { font-family: var(--r-font-family); } }`;
        const darkImgDimCss = isDarkBg
          ? `@layer reader-defaults { img { filter: brightness(0.88); transition: filter 0.15s ease; } img:hover { filter: brightness(1); } }`
          : '';
        return `
          html, body {
            color-scheme: var(--r-color-scheme);
            background-color: var(--r-bg);
            color: var(--r-color);
            font-size: var(--r-font-size);
            line-height: var(--r-line-height);
            -webkit-font-smoothing: antialiased;
          }
          .epub-chapter {
            font-size: var(--r-font-size);
          }
          ::selection {
            background-color: color-mix(in srgb, var(--r-accent) 26%, transparent);
          }
          ${semanticBgCss}
          ${fontOverrideCss}
          pre, code, kbd, samp {
            max-width: 100%;
            max-inline-size: 100%;
            box-sizing: border-box;
          }
          pre {
            white-space: pre-wrap;
            overflow-x: auto;
          }
          table, tr {
            max-width: 100%;
            max-inline-size: 100%;
            box-sizing: border-box;
          }
          body, p, div, li, blockquote, dd, dt {
            line-height: var(--r-line-height);
          }
          @layer reader-defaults {
            body, p, div, li, blockquote, dd, dt {
              line-break: strict;
              hanging-punctuation: allow-end;
              overflow-wrap: break-word;
              text-autospace: normal;
            }
            p:not([align]) {
              text-align: justify;
              hyphens: auto;
            }
            .epub-chapter div, .epub-chapter p, .epub-chapter h1, .epub-chapter h2, .epub-chapter h3, .epub-chapter h4, .epub-chapter h5, .epub-chapter h6, .epub-chapter figure, .epub-chapter blockquote, .epub-chapter section, .epub-chapter article, .epub-chapter aside, .epub-chapter pre, .epub-chapter table, .epub-chapter td, .epub-chapter th {
              box-sizing: border-box;
            }
            h1, h2, h3, h4, h5, h6 {
              line-height: 1.35;
              break-after: avoid;
            }
            pre, code, kbd, samp {
              background-color: var(--r-code-bg);
            }
            pre {
              line-height: 1.45;
              padding: 0.75em 1em;
              border-radius: 6px;
            }
            code {
              padding: 0.1em 0.3em;
              border-radius: 3px;
            }
            pre code {
              padding: 0;
              background-color: transparent;
            }
            table {
              border-collapse: collapse;
              margin-block: 1em;
            }
            td, th {
              padding: 0.35em 0.55em;
              overflow-wrap: anywhere;
            }
            blockquote {
              margin-block: 0.9em;
              margin-inline: 1.2em;
              padding-inline-start: 0.9em;
              border-inline-start: 3px solid color-mix(in srgb, var(--r-color) 20%, transparent);
            }
            sup, sub {
              line-height: 0;
              font-size: 0.75em;
            }
            a {
              text-underline-offset: 0.18em;
              text-decoration-thickness: 1px;
            }
            a:has(> img) {
              border-bottom: none;
              text-decoration: none;
            }
            figcaption {
              break-before: avoid;
            }
            tr {
              break-inside: avoid;
            }
            hr {
              border: none;
              border-block-start: 1px solid color-mix(in srgb, var(--r-color) 24%, transparent);
            }
            svg:not([fill]) {
              fill: currentColor;
            }
          }
          ${darkImgDimCss}
          h1, h2, h3, h4, h5, h6 {
            color: var(--r-color);
          }
          ${indentCss}
          svg { color: var(--r-color); }
          a { color: var(--r-accent); }
        `;
      }

      function _syncUserCssVars() {
        const rootStyle = doc?.documentElement?.style;
        if (!rootStyle || typeof rootStyle.setProperty !== 'function') return;
        const font = _resolveFontStack(typography.fontFamily);
        const isDark = _isDarkBackground(themeVars.bg);
        const isGreenTheme = themeVars.theme === 'green';
        rootStyle.setProperty('--r-bg', themeVars.bg || '#ffffff');
        rootStyle.setProperty('--r-color', themeVars.color || '#222222');
        rootStyle.setProperty('--r-accent', themeVars.accent || '#c82342');
        rootStyle.setProperty('--r-font-size', `${typography.fontSize}px`);
        rootStyle.setProperty('--r-line-height', String(typography.lineHeight));
        rootStyle.setProperty('--r-font-family', font);
        rootStyle.setProperty('--r-code-bg', isDark ? 'rgba(255, 255, 255, 0.06)' : 'color-mix(in srgb, var(--r-color) 5%, transparent)');
        rootStyle.setProperty('--r-color-scheme', isDark ? 'dark' : 'light');
        rootStyle.setProperty('--r-hl-yellow', isDark ? 'rgba(250, 204, 21, 0.24)' : 'rgba(255, 235, 59, 0.45)');
        rootStyle.setProperty('--r-hl-green', isDark ? 'rgba(74, 222, 128, 0.22)' : (isGreenTheme ? 'rgba(46, 139, 87, 0.34)' : 'rgba(165, 214, 167, 0.45)'));
        rootStyle.setProperty('--r-hl-blue', isDark ? 'rgba(96, 165, 250, 0.25)' : 'rgba(144, 202, 249, 0.45)');
        rootStyle.setProperty('--r-hl-red', isDark ? 'rgba(248, 113, 113, 0.25)' : 'rgba(239, 154, 154, 0.45)');
        rootStyle.setProperty('--r-hl-note-line', isDark ? '#94a3b8' : '#64748b');
        rootStyle.setProperty('--r-hl-note-bg', isDark ? 'rgba(148, 163, 184, 0.18)' : 'rgba(148, 163, 184, 0.14)');
      }

      function _refreshBaseAndUserSheets() {
        if (!baseSheet || !userSheet) return;
        const nextBase = _buildBaseCss();
        if (nextBase !== lastBaseCssText) {
          baseSheet.replaceSync(nextBase);
          lastBaseCssText = nextBase;
        }
        const isFixed = book?.metadata?.layout === 'pre-paginated';
        const indentEnabled = typography.paragraphIndent !== false;
        const isDarkBg = _isDarkBackground(themeVars.bg);
        const themeName = themeVars.theme || (isDarkBg ? 'dark' : 'light');
        const hasCustomFont = Boolean(String(typography.fontFamily || '').trim());
        const nextUserKey = `${isFixed}:${indentEnabled}:${themeName}:${hasCustomFont}:${isDarkBg}`;
        if (lastUserSheetKey !== nextUserKey) {
          userSheet.replaceSync(_buildUserCss(isFixed, indentEnabled, themeName, hasCustomFont, isDarkBg));
          lastUserSheetKey = nextUserKey;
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
        for (const [s, entry] of chapterIndices.entries()) {
          const list = highlightsBySpine.get(s);
          if (!list || !list.length) continue;
          for (const hl of list) {
            const resolved = EpubAnchor.resolveWithQuote(entry.textIndex, {
              o: hl.o,
              e: hl.e,
              text: hl.text,
              prefix: hl.prefix,
              suffix: hl.suffix
            });
            if (!resolved) continue;
            if (resolved.repaired) {
              const newId = EpubAnchor.encodeRange(s, resolved.o, resolved.e);
              if (resolved.o !== hl.o || resolved.e !== hl.e || newId !== hl.id) {
                repairedList.push({
                  oldId: hl.id,
                  newId,
                  s,
                  o: resolved.o,
                  e: resolved.e,
                  text: entry.textIndex?.text ? entry.textIndex.text.slice(resolved.o, resolved.e) : undefined
                });
              }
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
        const vh = Math.max(240, containerEl.clientHeight || window.innerHeight || 600);
        const innerH = stage?.clientHeight && stage.clientHeight > 0
          ? stage.clientHeight
          : Math.max(180, vh - STAGE_PADDING_Y * 2);
        return innerH + COLUMN_GAP_PX;
      }

      /**
       * 一维逻辑流轴适配器：统一分页/滚动 × 横排/竖排四路坐标。
       */
      function _getAxis() {
        const isVertical = _isVerticalMode();
        if (layout === 'scrolled') {
          return isVertical
            ? { isVertical: true, isScrolled: true, scrollProp: 'scrollLeft', sizeProp: 'scrollWidth', clientProp: 'clientWidth', pad: STAGE_PADDING_X }
            : { isVertical: false, isScrolled: true, scrollProp: 'scrollTop', sizeProp: 'scrollHeight', clientProp: 'clientHeight', pad: STAGE_PADDING_Y };
        }
        return isVertical
          ? { isVertical: true, isScrolled: false, scrollProp: 'scrollTop', sizeProp: 'scrollHeight', clientProp: 'clientHeight', step: Math.max(1, _verticalPageStep()) }
          : { isVertical: false, isScrolled: false, scrollProp: 'scrollLeft', sizeProp: 'scrollWidth', clientProp: 'clientWidth', step: Math.max(1, columnStepPx) };
      }

      function _measurePaginationPlan(deferTailWrite = false) {
        if (!stage || layout === 'scrolled' || book?.metadata?.layout === 'pre-paginated') {
          currentPage = 1;
          totalPages = 1;
          return { needsOddTail: false };
        }
        const ax = _getAxis();
        if (ax.isVertical) {
          const contentH = Math.max(0, stage.scrollHeight || 0);
          totalPages = Math.max(1, Math.round((contentH + COLUMN_GAP_PX) / ax.step));
          currentPage = Math.max(1, Math.min(totalPages, Math.floor((stage.scrollTop + 2) / ax.step) + 1));
          return { needsOddTail: false };
        }
        if (!deferTailWrite && stage.classList?.contains?.('has-odd-tail')) {
          stage.classList.remove('has-odd-tail');
        }
        const colStride = Math.max(1, ax.step / columnsPerView);
        const contentScrollWidth = Math.max(0, stage.scrollWidth || 0);
        let rawTotalCols = Math.max(1, Math.round((contentScrollWidth + activeColumnGapPx) / colStride));
        const needsOddTail = columnsPerView === 2 && rawTotalCols % 2 === 1;
        if (needsOddTail) {
          if (!deferTailWrite) stage.classList?.add?.('has-odd-tail');
          rawTotalCols++;
        }
        totalPages = Math.max(1, Math.ceil(rawTotalCols / columnsPerView));
        currentPage = Math.max(1, Math.min(totalPages, Math.floor((stage.scrollLeft + 2) / ax.step) + 1));
        return { needsOddTail };
      }

      function _recalcPagination() {
        _invalidateLocationCache();
        _measurePaginationPlan(false);
      }

      function _computeTargetPageFromRect(rect) {
        if (!rect || !stage) return null;
        const stageRect = stage.getBoundingClientRect();
        const ax = _getAxis();
        if (ax.isScrolled) return null;
        const rel = ax.isVertical
          ? Math.max(0, (rect.top - stageRect.top) + stage.scrollTop)
          : Math.max(0, (rect.left - stageRect.left) + stage.scrollLeft);
        const targetPageIdx = Math.max(0, Math.min(Math.max(0, totalPages - 1), Math.floor((rel + 2) / ax.step)));
        return Math.min(totalPages, targetPageIdx + 1);
      }

      function _scrollToRectInChapter(rect) {
        if (!rect || !stage) return;
        _invalidateLocationCache();
        const stageRect = stage.getBoundingClientRect();
        const ax = _getAxis();
        if (ax.isScrolled) {
          if (ax.isVertical) stage.scrollLeft += (rect.right - stageRect.right) + ax.pad;
          else stage.scrollTop += (rect.top - stageRect.top) - ax.pad;
          return;
        }
        const nextPage = _computeTargetPageFromRect(rect);
        if (nextPage !== null) {
          currentPage = nextPage;
          _applyPageScroll(nextPage);
        }
      }

      function _measureOffsetRect(s, o) {
        const entry = chapterIndices.get(s);
        if (!entry || !stage) return null;
        let targetO = Math.max(0, Math.min(entry.textIndex.totalLength, Number(o) || 0));
        let range = EpubAnchor.offsetToRange(doc, entry.textIndex, targetO, Math.min(entry.textIndex.totalLength, targetO + 1));
        if (!range) return null;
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
        return rect;
      }

      function _scrollToOffsetInChapter(s, o) {
        const rect = _measureOffsetRect(s, o);
        if (rect) _scrollToRectInChapter(rect);
      }

      function getCurrentChapterInfo() {
        if (!book || chapterIndices.size === 0) return null;
        const spineItem = book.spine[currentSpineIndex];
        if (!spineItem) return null;
        return {
          spineIndex: currentSpineIndex,
          href: spineItem.zipPath || spineItem.href || '',
          zipPath: spineItem.zipPath || ''
        };
      }

      function getCurrentLocation() {
        if (!book || !stage || chapterIndices.size === 0) return null;
        if (cachedLoc) {
          const cachedEntry = chapterIndices.get(cachedLoc.spineIndex);
          const cachedLen = cachedEntry ? cachedEntry.textIndex.totalLength : 0;
          const liveProgress = book.progressFromAnchor(cachedLoc.spineIndex, cachedLoc.offset, cachedLen);
          return {
            ...cachedLoc,
            percentage: Math.round(liveProgress * 1000) / 10
          };
        }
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
          offset = EpubAnchor.capturePageStart(doc, stage, entry.textIndex, layout, {
            isVertical: _isVerticalMode(),
            atChapterStart: layout !== 'scrolled' && currentPage <= 1
          });
        }
        const chapterLen = entry ? entry.textIndex.totalLength : 0;
        const progress = book.progressFromAnchor(activeSpine, offset, chapterLen);
        const spineItem = book.spine[activeSpine];
        let href = spineItem ? spineItem.zipPath : '';
        if (href && entry) {
          if (entry.tocFragments === undefined) {
            let cached = null;
            if (Array.isArray(book.toc) && book.toc.length > 0 && typeof doc?.createRange === 'function' && entry.sectionEl?.querySelector) {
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
              if (frags.length > 0) {
                const resolved = [];
                for (const frag of frags) {
                  try {
                    let decodedFrag = frag;
                    try { decodedFrag = decodeURIComponent(frag); } catch (_d) { /* keep raw */ }
                    const esc = _escapeCssAttr(decodedFrag);
                    const el = entry.sectionEl.querySelector(`[id="${esc}"], [name="${esc}"]`);
                    if (!el) continue;
                    const rg = doc.createRange();
                    rg.selectNodeContents(el);
                    const offRes = EpubAnchor.rangeToOffset(entry.textIndex, rg);
                    if (offRes && Number.isFinite(offRes.o)) {
                      resolved.push({ frag, offset: offRes.o });
                    }
                  } catch (_fragErr) { /* ignore malformed selector */ }
                }
                if (resolved.length > 0) {
                  resolved.sort((a, b) => a.offset - b.offset);
                  cached = resolved;
                }
              }
            }
            entry.tocFragments = cached;
          }
          if (entry.tocFragments) {
            let bestFrag = '';
            const lockedFrag = activeChapterTarget &&
              activeChapterTarget.seq === renderSeq &&
              activeChapterTarget.spineIndex === activeSpine &&
              !activeChapterTarget.userNavigated
              ? activeChapterTarget.targetFragment
              : '';
            if (lockedFrag && entry.tocFragments.some((it) => it.frag === lockedFrag)) {
              bestFrag = lockedFrag;
            } else {
              for (const item of entry.tocFragments) {
                if (item.offset <= offset + 4) bestFrag = item.frag;
                else break;
              }
            }
            if (bestFrag) href = `${href}#${bestFrag}`;
          }
        }
        const isScrolledLayout = layout === 'scrolled';
        const baseLoc = {
          anchor: EpubAnchor.encodePoint(activeSpine, offset),
          spineIndex: activeSpine,
          offset,
          href,
          page: isScrolledLayout ? null : currentPage,
          total: isScrolledLayout ? null : totalPages
        };
        cachedLoc = baseLoc;
        queueMicrotask(() => {
          if (cachedLoc === baseLoc) cachedLoc = null;
        });
        return {
          ...baseLoc,
          percentage: Math.round(progress * 1000) / 10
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
        const availW = layout === 'scrolled' ? Math.max(240, cw - STAGE_PADDING_X * 2) : cw;
        const scale = Math.min(availW / vpWidth, ch / vpHeight, 1.5);
        sectionEl.style.width = `${vpWidth}px`;
        sectionEl.style.height = `${vpHeight}px`;
        sectionEl.style.flexShrink = '0';
        if (layout === 'scrolled') {
          const scaledW = vpWidth * scale;
          const leftOffset = Math.max(0, Math.round((availW - scaledW) / 2));
          sectionEl.style.transformOrigin = 'top left';
          sectionEl.style.transform = `scale(${scale.toFixed(4)})`;
          sectionEl.style.marginInline = '';
          sectionEl.style.marginLeft = `${leftOffset}px`;
          const excessH = Math.round(vpHeight * (1 - scale));
          sectionEl.style.marginBlockEnd = `${Math.max(-vpHeight + 48, 48 - excessH)}px`;
        } else {
          sectionEl.style.transformOrigin = 'center center';
          sectionEl.style.transform = `scale(${scale.toFixed(4)})`;
          sectionEl.style.marginLeft = '';
          sectionEl.style.marginBlockEnd = '';
        }
      }

      function _mergeCompiledCssParts(parts) {
        const namespaces = new Set();
        const fontFaces = new Set();
        const keyframes = new Set();
        const bodies = [];
        for (const p of parts) {
          if (!p) continue;
          for (const ns of (p.namespaces || [])) namespaces.add(ns);
          for (const ff of (p.fontFaces || [])) fontFaces.add(ff);
          for (const kf of (p.keyframes || [])) keyframes.add(kf);
          if (p.body) bodies.push(p.body);
        }
        return {
          namespaces: Array.from(namespaces),
          fontFaces: Array.from(fontFaces),
          keyframes: Array.from(keyframes),
          body: bodies.join('\n')
        };
      }

      async function _buildChapterSection(s, buildBlobUrls = null) {
        const activeBook = book;
        const isAborted = () => destroyed || !doc || book !== activeBook;
        if (isAborted() || !activeBook || !activeBook.spine[s]) return null;
        const spineItem = activeBook.spine[s];
        const rawHtml = await activeBook.getSectionRawHtml(s);
        if (isAborted()) return null;
        const targetBlobUrls = buildBlobUrls instanceof Set ? buildBlobUrls : new Set();
        const { srcDoc, cssUrls, inlineStyles, urlTasks, usedBlobUrls } = _sanitizeAndRewriteChapter(rawHtml, spineItem.zipPath, activeBook, targetBlobUrls);
        const compiledParts = [];
        const sigParts = [];
        const cssRev = typeof activeBook.getCssRevision === 'function'
          ? activeBook.getCssRevision()
          : (Number.isFinite(activeBook.cssRevision) ? activeBook.cssRevision : 0);

        const compileRawCss = (rawTxt) => {
          if (!rawTxt) return;
          if (typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.compileAuthorCss === 'function') {
            compiledParts.push(EpubSanitizer.compileAuthorCss(rawTxt, { rootSelector: ':scope' }));
          }
        };

        const wrapCompiledWithMedia = (part, mediaCond) => {
          if (!part || !mediaCond) return part;
          const b = part.body || '';
          return {
            namespaces: part.namespaces || [],
            fontFaces: part.fontFaces || [],
            keyframes: part.keyframes || [],
            body: b ? `@media ${mediaCond} {\n${b}\n}` : ''
          };
        };

        for (const cssRef of cssUrls) {
          const cssPath = typeof cssRef === 'string' ? cssRef : cssRef.zipPath;
          const mediaCond = typeof cssRef === 'string' ? '' : (cssRef.media || '');
          sigParts.push(mediaCond ? `${cssPath}@${mediaCond}` : cssPath);
          if (typeof activeBook.getRewrittenCssResult === 'function') {
            const res = await activeBook.getRewrittenCssResult(cssPath);
            if (isAborted()) return null;
            if (res?.assetUrls) {
              for (const u of res.assetUrls) usedBlobUrls.add(u);
            }
            if (res?.compiled) {
              compiledParts.push(wrapCompiledWithMedia(res, mediaCond));
            } else if (res?.css) {
              compileRawCss(mediaCond ? `@media ${mediaCond} {\n${res.css}\n}` : res.css);
            }
          } else if (typeof activeBook.getRewrittenCss === 'function') {
            const txt = await activeBook.getRewrittenCss(cssPath);
            if (isAborted()) return null;
            compileRawCss(mediaCond ? `@media ${mediaCond} {\n${txt}\n}` : txt);
          }
        }
        for (const stEntry of inlineStyles) {
          const stText = typeof stEntry === 'string' ? stEntry : (stEntry?.text || '');
          const stMedia = typeof stEntry === 'string' ? '' : (stEntry?.media || '');
          if (!stText) continue;
          sigParts.push(stMedia ? `inline@${stMedia}:${stText}` : `inline:${stText}`);
          const res = typeof activeBook.rewriteCssText === 'function'
            ? await activeBook.rewriteCssText(stText, spineItem.zipPath, undefined, usedBlobUrls, { compile: true })
            : stText;
          if (isAborted()) return null;
          if (res && typeof res === 'object') {
            compiledParts.push(wrapCompiledWithMedia(res, stMedia));
          } else if (typeof res === 'string' && res) {
            compileRawCss(stMedia ? `@media ${stMedia} {\n${res}\n}` : res);
          }
        }
        await Promise.all(urlTasks);
        if (isAborted()) return null;

        const sectionEl = doc.createElement('section');
        sectionEl.className = 'epub-chapter';
        sectionEl.dataset.spineIndex = String(s);

        const htmlEl = srcDoc.documentElement;
        if (htmlEl) {
          const htmlClass = htmlEl.getAttribute?.('class');
          const htmlLang = htmlEl.getAttribute?.('lang') || htmlEl.getAttribute?.('xml:lang');
          const htmlDir = htmlEl.getAttribute?.('dir');
          if (htmlClass) {
            for (const cls of htmlClass.trim().split(/\s+/)) {
              if (cls && cls !== 'epub-chapter') sectionEl.classList.add(cls);
            }
          }
          if (htmlLang) sectionEl.setAttribute('lang', htmlLang);
          if (htmlDir) sectionEl.setAttribute('dir', htmlDir);
        }

        if (srcDoc.body) {
          const bodyName = srcDoc.body.getAttribute('name');
          const bodyClass = srcDoc.body.getAttribute('class');
          const bodyId = srcDoc.body.getAttribute('id');
          const bodyEpubType = srcDoc.body.getAttribute('epub:type') || srcDoc.body.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type');
          const bodyRole = srcDoc.body.getAttribute('role');
          const bodyLang = srcDoc.body.getAttribute('lang') || srcDoc.body.getAttribute('xml:lang');
          const bodyDir = srcDoc.body.getAttribute('dir');
          const bodyAriaHidden = srcDoc.body.getAttribute('aria-hidden');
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
          if (bodyLang) sectionEl.setAttribute('lang', bodyLang);
          if (bodyDir) sectionEl.setAttribute('dir', bodyDir);
          if (srcDoc.body.hasAttribute?.('hidden')) sectionEl.setAttribute('hidden', '');
          if (bodyAriaHidden) sectionEl.setAttribute('aria-hidden', bodyAriaHidden);
        }

        const bodyChildren = Array.from(srcDoc.body ? srcDoc.body.childNodes : srcDoc.documentElement?.childNodes || []);
        for (const node of bodyChildren) {
          sectionEl.appendChild(doc.adoptNode(node));
        }

        // 固定版式按视口等比居中缩放
        if (activeBook.metadata.layout === 'pre-paginated') {
          const vp = _parseFixedViewportMeta(srcDoc);
          if (vp && vp.width > 0 && vp.height > 0) {
            sectionEl.dataset.vpWidth = String(vp.width);
            sectionEl.dataset.vpHeight = String(vp.height);
            _applyFixedSectionScale(sectionEl, vp.width, vp.height);
          }
        }

        const compiledCss = _mergeCompiledCssParts(compiledParts);
        const cssSignature = sigParts.length > 0 ? `v${cssRev}\0${sigParts.join('\0')}` : '';
        return { sectionEl, compiledCss, cssSignature, usedBlobUrls };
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
          const escRaw = _escapeCssAttr(targetFragment);
          let fragEl = (sectionEl.id === targetFragment ? sectionEl : null) ||
            sectionEl.querySelector(`[id="${escRaw}"], [name="${escRaw}"]`) ||
            (layout !== 'scrolled' ? doc.getElementById(targetFragment) : null);
          if (!fragEl && decodedFrag !== targetFragment) {
            const escDec = _escapeCssAttr(decodedFrag);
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
        } else if (layout === 'scrolled' && sectionEl && stage && typeof sectionEl.getBoundingClientRect === 'function' && typeof stage.getBoundingClientRect === 'function') {
          const secRect = sectionEl.getBoundingClientRect();
          const stRect = stage.getBoundingClientRect();
          if (_isVerticalMode()) {
            stage.scrollLeft += (secRect.right - stRect.right + STAGE_PADDING_X);
          } else {
            stage.scrollTop += (secRect.top - stRect.top - STAGE_PADDING_Y);
          }
        }
      }

      function _getUnknownSizePendingImages(sectionEl) {
        if (!sectionEl || typeof sectionEl.querySelectorAll !== 'function') return [];
        const pending = [];
        for (const img of sectionEl.querySelectorAll('img')) {
          const hasIntrinsicSize = Number(img.getAttribute('width')) > 0 && Number(img.getAttribute('height')) > 0;
          if (hasIntrinsicSize) continue;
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
        const pending = _getUnknownSizePendingImages(sectionEl);
        if (!pending.length) return Promise.resolve();

        return new Promise((resolve) => {
          let settled = false;
          let remaining = pending.length;
          let timer = null;
          const cleanups = [];
          const finish = () => {
            if (settled) return;
            settled = true;
            if (timer !== null) { clearTimeout(timer); timer = null; }
            for (const fn of cleanups) fn();
            if (cancelImageWait === finish) cancelImageWait = null;
            resolve();
          };
          const onDone = () => { if (--remaining <= 0) finish(); };
          cancelImageWait = finish;
          for (const img of pending) {
            if (typeof img.addEventListener !== 'function') { onDone(); continue; }
            img.addEventListener('load', onDone, { once: true });
            img.addEventListener('error', onDone, { once: true });
            if (typeof img.removeEventListener === 'function') {
              cleanups.push(() => {
                img.removeEventListener('load', onDone);
                img.removeEventListener('error', onDone);
              });
            }
          }
          if (!settled) timer = setTimeout(finish, timeoutMs);
        });
      }

      function _watchAsyncChapterImages(sectionEl, seq, textIndex) {
        if (!sectionEl || layout === 'scrolled') return;
        const pending = _getUnknownSizePendingImages(sectionEl);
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
                } else if (target.targetFragment || target.searchSpec || target.targetOffset > 0 || (target.targetRatio !== null && target.targetRatio > 0)) {
                  _applyChapterTarget(target.spineIndex, sectionEl, textIndex, target.targetOffset, target.targetFragment, target.searchSpec, target.targetRatio);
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

      function _applyPaginatedAuthorSheet(compiledCss, cssSignature) {
        const paginatedSig = cssSignature ? `paginated:${cssSignature}` : '';
        if (paginatedSig && paginatedSig === lastAuthorCssSignature) return;
        const sheetParts = [];
        if (compiledCss.namespaces.length) sheetParts.push(compiledCss.namespaces.join('\n'));
        if (compiledCss.fontFaces.length) sheetParts.push(compiledCss.fontFaces.join('\n'));
        if (compiledCss.keyframes.length) sheetParts.push(compiledCss.keyframes.join('\n'));
        if (compiledCss.body) sheetParts.push(`@layer epub-author {\n@scope (.epub-chapter) {\n${compiledCss.body}\n}\n}`);
        const nextAuthorCss = sheetParts.join('\n');
        if (nextAuthorCss !== lastAuthorCssText) {
          authorSheet.replaceSync(nextAuthorCss);
          lastAuthorCssText = nextAuthorCss;
        }
        lastAuthorCssSignature = paginatedSig;
      }

      async function _mountChapterView(s, {
        mode = layout === 'scrolled' ? 'scrolled' : 'paginated',
        targetOffset = 0,
        targetFragment = '',
        searchSpec = null,
        targetRatio = null,
        toEnd = false,
        navMeta = null
      } = {}) {
        if (!book || s < 0 || s >= book.spine.length) return;
        clearTimeout(imageReflowTimer);
        imageReflowTimer = null;
        if (typeof cancelImageWait === 'function') {
          cancelImageWait();
          cancelImageWait = null;
        }
        const seq = ++renderSeq;
        _invalidateLocationCache();
        currentSpineIndex = s;
        chapterIndices.clear();
        if (mode === 'scrolled') scrolledCssMap.clear();
        activeChapterTarget = null;

        const needsReposition = Boolean(
          (mode !== 'scrolled' && toEnd) ||
          targetOffset > 0 ||
          targetFragment ||
          searchSpec ||
          (targetRatio !== null && Number.isFinite(targetRatio) && targetRatio > 0)
        );

        const buildBlobUrls = new Set();
        activeBuilds.add(buildBlobUrls);
        let built;
        try {
          built = await _buildChapterSection(s, buildBlobUrls);
          if (!built || destroyed || !doc || !stage || seq !== renderSeq) return;
          const { sectionEl, compiledCss, cssSignature, usedBlobUrls } = built;

          if (mode === 'scrolled') {
            scrolledCssMap.set(s, compiledCss);
            lastAuthorCssSignature = '';
            _rebuildScrolledAuthorSheet(scrolledCssMap);
          } else {
            _applyPaginatedAuthorSheet(compiledCss, cssSignature);
          }

          if (stage?.classList) {
            stage.classList.remove('has-odd-tail');
            if (needsReposition) stage.classList.add('is-positioning');
            else stage.classList.remove('is-positioning');
          }

          try {
            stage.replaceChildren(sectionEl);
            stage.scrollLeft = 0;
            stage.scrollTop = 0;

            const textIndex = EpubAnchor.buildTextIndex(sectionEl);
            chapterIndices.set(s, { sectionEl, textIndex, usedBlobUrls });
            activeBuilds.delete(buildBlobUrls);
            _refreshBaseAndUserSheets();

            // 已知尺寸图片 0ms 直排；仅未知尺寸图片在需精确定位时短超时兜底
            if (needsReposition) {
              await _waitForChapterImages(sectionEl, seq);
              if (destroyed || seq !== renderSeq) return;
            }

            if (mode === 'scrolled') lastProgrammaticScrollAt = Date.now();
            activeChapterTarget = {
              seq,
              spineIndex: s,
              targetOffset,
              targetFragment,
              searchSpec,
              targetRatio,
              toEnd: mode !== 'scrolled' && Boolean(toEnd),
              userNavigated: false,
              stableOffset: 0
            };

            if (mode !== 'scrolled') {
              // 同一次干净布局下连续只读测量（总栏数 + 目标偏移矩形），最后一次性写 has-odd-tail 与 scrollLeft 消除双重重排
              const plan = _measurePaginationPlan(true);
              let pendingPage = null;
              if (toEnd) {
                pendingPage = totalPages;
              } else if (!searchSpec && !targetFragment) {
                const effOff = (targetRatio !== null && Number.isFinite(targetRatio) && targetOffset === 0)
                  ? Math.floor(textIndex.totalLength * Math.max(0, Math.min(1, targetRatio)))
                  : targetOffset;
                if (effOff > 0) {
                  const rect = _measureOffsetRect(s, effOff);
                  pendingPage = _computeTargetPageFromRect(rect);
                }
              }
              if (plan.needsOddTail) stage.classList?.add?.('has-odd-tail');
              if (pendingPage !== null) {
                currentPage = pendingPage;
                _applyPageScroll(pendingPage);
              } else if (searchSpec || targetFragment) {
                _applyChapterTarget(s, sectionEl, textIndex, targetOffset, targetFragment, searchSpec, targetRatio);
              }
            } else {
              _applyChapterTarget(s, sectionEl, textIndex, targetOffset, targetFragment, searchSpec, targetRatio);
            }

            const initialLoc = mode !== 'scrolled' ? getCurrentLocation() : null;
            if (initialLoc) activeChapterTarget.stableOffset = initialLoc.offset || 0;
            if (mode !== 'scrolled') _watchAsyncChapterImages(sectionEl, seq, textIndex);
            _pruneChapterAssets();
            _reapplyHighlights();
            emit('chapter-rendered', { spineIndex: s, doc, sectionEl, window: win });
            _emitRelocated(initialLoc, navMeta || { turnType: (mode !== 'scrolled' && toEnd) ? 'backward' : 'jump' });
          } finally {
            if (seq === renderSeq && stage?.classList) {
              stage.classList.remove('is-positioning');
            }
          }
        } finally {
          activeBuilds.delete(buildBlobUrls);
        }

        if (mode === 'scrolled' && s + 1 < book.spine.length) {
          setTimeout(() => {
            if (!destroyed && seq === renderSeq && layout === 'scrolled' && book && chapterIndices.has(s)) {
              _fillScrolledViewportIfNeeded(seq).catch((err) => console.warn('[EpubRenderer] preload scrolled next failed:', err));
            }
          }, 0);
        } else if (mode !== 'scrolled' && typeof book.prefetchChapterLight === 'function') {
          _schedulePaginatedAdjacentPrefetch(s, seq);
        }
      }

      function _cancelAdjacentPrefetch() {
        if (prefetchTimer !== null) {
          clearTimeout(prefetchTimer);
          prefetchTimer = null;
        }
        if (prefetchIdleId !== null && typeof cancelIdleCallback === 'function') {
          cancelIdleCallback(prefetchIdleId);
          prefetchIdleId = null;
        }
      }

      function _schedulePaginatedAdjacentPrefetch(s, seq) {
        _cancelAdjacentPrefetch();
        const runPrefetch = () => {
          prefetchTimer = null;
          prefetchIdleId = null;
          if (destroyed || seq !== renderSeq || layout === 'scrolled' || !book || typeof book.prefetchChapterLight !== 'function') return;
          const nextS = _findNextLinearSpine(s, 1);
          const prevS = _findNextLinearSpine(s, -1);
          const targets = [];
          if (nextS >= 0) targets.push(nextS);
          if (prevS >= 0) targets.push(prevS);
          if (!targets.length) return;
          Promise.all(targets.map((idx) => book.prefetchChapterLight(idx))).catch((err) => {
            console.warn('[EpubRenderer] paginated adjacent prefetch failed:', err);
          });
        };
        if (typeof requestIdleCallback === 'function') {
          prefetchIdleId = requestIdleCallback(runPrefetch, { timeout: 300 });
        } else {
          prefetchTimer = setTimeout(runPrefetch, 80);
        }
      }

      async function _renderSingleChapter(s, targetOffset = 0, targetFragment = '', searchSpec = null, targetRatio = null, toEnd = false, navMeta = null) {
        return _mountChapterView(s, { mode: 'paginated', targetOffset, targetFragment, searchSpec, targetRatio, toEnd, navMeta });
      }

      function _pruneChapterAssets() {
        if (typeof book?.releaseChapterAssets !== 'function') return;
        const keepUrls = new Set();
        for (const info of chapterIndices.values()) {
          if (info?.usedBlobUrls) {
            for (const u of info.usedBlobUrls) keepUrls.add(u);
          }
        }
        for (const buildSet of activeBuilds) {
          for (const u of buildSet) keepUrls.add(u);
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
        const allNamespaces = new Set();
        const allFontFaces = new Set();
        const allKeyframes = new Set();
        const blocks = [];
        for (const [s, compiled] of scopeCssMap.entries()) {
          if (!compiled || typeof compiled !== 'object') continue;
          for (const ns of (compiled.namespaces || [])) allNamespaces.add(ns);
          for (const ff of (compiled.fontFaces || [])) allFontFaces.add(ff);
          for (const kf of (compiled.keyframes || [])) allKeyframes.add(kf);
          const body = compiled.body || '';
          if (body) {
            blocks.push(`@scope (.epub-chapter[data-spine-index="${s}"]) {\n${body}\n}`);
          }
        }
        const sheetParts = [];
        if (allNamespaces.size) sheetParts.push(Array.from(allNamespaces).join('\n'));
        if (allFontFaces.size) sheetParts.push(Array.from(allFontFaces).join('\n'));
        if (allKeyframes.size) sheetParts.push(Array.from(allKeyframes).join('\n'));
        if (blocks.length) sheetParts.push(`@layer epub-author {\n${blocks.join('\n')}\n}`);
        const nextAuthorCss = sheetParts.join('\n');
        if (nextAuthorCss !== lastAuthorCssText) {
          authorSheet.replaceSync(nextAuthorCss);
          lastAuthorCssText = nextAuthorCss;
        }
      }

      const scrolledCssMap = new Map();

      async function _fillScrolledViewportIfNeeded(seq) {
        if (destroyed || seq !== renderSeq || layout !== 'scrolled' || !stage || !book || isFillingViewport) return;
        isFillingViewport = true;
        try {
          const ax = _getAxis();
          while (!destroyed && seq === renderSeq && layout === 'scrolled' && chapterIndices.size < MAX_SCROLLED_CHAPTERS) {
            if (stage[ax.sizeProp] > stage[ax.clientProp] + SCROLL_PREFETCH_THRESHOLD_PX) break;
            const loaded = Array.from(chapterIndices.keys()).sort((a, b) => a - b);
            if (!loaded.length || loaded[loaded.length - 1] + 1 >= book.spine.length) break;
            const extended = await _extendScrolledWindow('next');
            if (!extended) break;
          }
        } finally {
          isFillingViewport = false;
        }
      }

      async function _ensureScrolledWindow(centerSpine, targetOffset = 0, targetFragment = '', searchSpec = null, targetRatio = null) {
        return _mountChapterView(centerSpine, { mode: 'scrolled', targetOffset, targetFragment, searchSpec, targetRatio });
      }

      async function _extendScrolledWindow(direction) {
        if (scrollAdjusting || layout !== 'scrolled' || !book) return false;
        const seq = renderSeq;
        const loaded = Array.from(chapterIndices.keys()).sort((a, b) => a - b);
        if (!loaded.length) return false;

        scrollAdjusting = true;
        let didExtend = false;
        const buildBlobUrls = new Set();
        activeBuilds.add(buildBlobUrls);
        try {
          if (direction === 'next') {
            const nextS = _findNextLinearSpine(loaded[loaded.length - 1], 1);
            if (nextS < 0) return false;
            const built = await _buildChapterSection(nextS, buildBlobUrls);
            if (!built || destroyed || !doc || !stage || seq !== renderSeq) return false;
            const { sectionEl, compiledCss, usedBlobUrls } = built;
            scrolledCssMap.set(nextS, compiledCss);
            stage.appendChild(sectionEl);
            chapterIndices.set(nextS, { sectionEl, textIndex: EpubAnchor.buildTextIndex(sectionEl), usedBlobUrls });
            activeBuilds.delete(buildBlobUrls);
            didExtend = true;
            emit('chapter-rendered', { spineIndex: nextS, doc, sectionEl, window: win });
            if (chapterIndices.size > MAX_SCROLLED_CHAPTERS) {
              const oldestS = loaded[0];
              const oldEl = chapterIndices.get(oldestS)?.sectionEl;
              const anchorS = loaded[1];
              const anchorEl = anchorS !== undefined ? chapterIndices.get(anchorS)?.sectionEl : null;
              const isVert = _isVerticalMode();
              const scrollBefore = isVert ? stage.scrollLeft : stage.scrollTop;
              const anchorBeforeRect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
                ? anchorEl.getBoundingClientRect()
                : null;
              let fallbackRemoved = 0;
              if (oldEl) {
                if (isVert) {
                  const ml = win?.getComputedStyle ? parseFloat(win.getComputedStyle(oldEl).marginLeft || '0') : 0;
                  fallbackRemoved = oldEl.offsetWidth + (Number.isFinite(ml) ? ml : 0);
                } else {
                  const mb = win?.getComputedStyle ? parseFloat(win.getComputedStyle(oldEl).marginBottom || '48') : 48;
                  fallbackRemoved = oldEl.offsetHeight + (Number.isFinite(mb) ? mb : 48);
                }
              }
              oldEl?.remove();
              chapterIndices.delete(oldestS);
              scrolledCssMap.delete(oldestS);
              _rebuildScrolledAuthorSheet(scrolledCssMap);
              const anchorAfterRect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
                ? anchorEl.getBoundingClientRect()
                : null;
              const scrollAfter = isVert ? stage.scrollLeft : stage.scrollTop;
              const browserAutoShifted = Math.abs(scrollAfter - scrollBefore) > 1;
              let delta = 0;
              if (anchorBeforeRect && anchorAfterRect) {
                delta = isVert
                  ? (anchorAfterRect.right - anchorBeforeRect.right)
                  : (anchorAfterRect.top - anchorBeforeRect.top);
              }
              if (Math.abs(delta) > 0.5) {
                if (isVert) stage.scrollLeft = Math.min(0, stage.scrollLeft + delta);
                else stage.scrollTop = Math.max(0, stage.scrollTop + delta);
              } else if (!browserAutoShifted && fallbackRemoved > 0) {
                if (isVert) stage.scrollLeft = Math.min(0, stage.scrollLeft + fallbackRemoved);
                else stage.scrollTop = Math.max(0, stage.scrollTop - fallbackRemoved);
              }
            } else {
              _rebuildScrolledAuthorSheet(scrolledCssMap);
            }
            _invalidateLocationCache();
            _pruneChapterAssets();
          } else {
            const prevS = _findNextLinearSpine(loaded[0], -1);
            if (prevS < 0) return false;
            const built = await _buildChapterSection(prevS, buildBlobUrls);
            if (!built || destroyed || !doc || !stage || seq !== renderSeq) return false;
            const { sectionEl, compiledCss, usedBlobUrls } = built;
            scrolledCssMap.set(prevS, compiledCss);
            const anchorEl = chapterIndices.get(loaded[0])?.sectionEl || null;
            const anchorBeforeRect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
              ? anchorEl.getBoundingClientRect()
              : null;
            const isVert = _isVerticalMode();
            const scrollBefore = isVert ? stage.scrollLeft : stage.scrollTop;
            const prevSpan = isVert ? stage.scrollWidth : stage.scrollHeight;
            stage.prepend(sectionEl);
            chapterIndices.set(prevS, { sectionEl, textIndex: EpubAnchor.buildTextIndex(sectionEl), usedBlobUrls });
            activeBuilds.delete(buildBlobUrls);
            didExtend = true;
            if (chapterIndices.size > MAX_SCROLLED_CHAPTERS) {
              const tailS = loaded[loaded.length - 1];
              chapterIndices.get(tailS)?.sectionEl?.remove();
              chapterIndices.delete(tailS);
              scrolledCssMap.delete(tailS);
            }
            // 先注入新章 @scope CSS 并立即同步补偿首轮位移（消除 400ms 闪跳至章首），待图片解码后再按增量微调
            _rebuildScrolledAuthorSheet(scrolledCssMap);
            const anchorMidRect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
              ? anchorEl.getBoundingClientRect()
              : null;
            const scrollMid = isVert ? stage.scrollLeft : stage.scrollTop;
            const browserAutoShifted = Math.abs(scrollMid - scrollBefore) > 1;
            let initialShift = 0;
            if (anchorBeforeRect && anchorMidRect) {
              initialShift = isVert
                ? (anchorBeforeRect.right - anchorMidRect.right)
                : (anchorMidRect.top - anchorBeforeRect.top);
            }
            if (!(initialShift > 0) && !browserAutoShifted) {
              const deltaSpan = (isVert ? stage.scrollWidth : stage.scrollHeight) - prevSpan;
              if (deltaSpan > 0) initialShift = deltaSpan;
              else if (isVert && sectionEl.offsetWidth > 0) initialShift = sectionEl.offsetWidth;
              else if (!isVert && sectionEl.offsetHeight > 0) initialShift = sectionEl.offsetHeight;
            }
            if (initialShift > 0) {
              if (isVert) stage.scrollLeft -= initialShift;
              else stage.scrollTop += initialShift;
            }
            const anchorAfterSyncRect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
              ? anchorEl.getBoundingClientRect()
              : null;
            await _waitForChapterImages(sectionEl, seq);
            if (destroyed || seq !== renderSeq) return false;
            emit('chapter-rendered', { spineIndex: prevS, doc, sectionEl, window: win });
            const anchorAfterImgRect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
              ? anchorEl.getBoundingClientRect()
              : null;
            if (anchorAfterSyncRect && anchorAfterImgRect) {
              const imgDelta = isVert
                ? (anchorAfterSyncRect.right - anchorAfterImgRect.right)
                : (anchorAfterImgRect.top - anchorAfterSyncRect.top);
              if (Math.abs(imgDelta) > 0.5) {
                if (isVert) stage.scrollLeft -= imgDelta;
                else stage.scrollTop += imgDelta;
              }
            }
            _invalidateLocationCache();
            _pruneChapterAssets();
          }
          _reapplyHighlights();
          return didExtend;
        } finally {
          activeBuilds.delete(buildBlobUrls);
          scrollAdjusting = false;
          if (didExtend && !isFillingViewport && !destroyed && seq === renderSeq && layout === 'scrolled') {
            setTimeout(() => {
              _fillScrolledViewportIfNeeded(seq).catch((err) => console.warn('[EpubRenderer] refill scrolled viewport failed:', err));
            }, 0);
          }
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
        let minLeft = Infinity;
        let maxRight = -Infinity;
        let minTop = Infinity;
        let maxBottom = -Infinity;
        for (const r of rects) {
          if (r.left < minLeft) minLeft = r.left;
          if (r.right > maxRight) maxRight = r.right;
          if (r.top < minTop) minTop = r.top;
          if (r.bottom > maxBottom) maxBottom = r.bottom;
        }
        return {
          top: minTop,
          bottom: maxBottom,
          left: minLeft,
          right: maxRight,
          width: Math.max(1, maxRight - minLeft),
          height: Math.max(1, maxBottom - minTop)
        };
      }

      function _bindIframeEvents() {
        const sigOpt = iframeAbort ? { signal: iframeAbort.signal } : undefined;
        doc.addEventListener('click', (e) => {
          const linkEl = e.target?.closest?.('a');
          if (linkEl) {
            const href = linkEl.getAttribute('href') ||
              linkEl.getAttribute('xlink:href') ||
              linkEl.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href');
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
          if (e.ctrlKey || e.metaKey) return;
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
          emit('wheel', { deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode || 0, ctrlKey: false, metaKey: false });
        }, iframeAbort ? { passive: false, signal: iframeAbort.signal } : { passive: false });
      }

      function _bindStageScroll() {
        let lastScrollDist = null;
        const safeExtend = (dir) => {
          _extendScrolledWindow(dir).catch((err) => {
            console.warn(`[EpubRenderer] extend scrolled ${dir} failed:`, err);
          });
        };
        stage.addEventListener('scroll', () => {
          _invalidateLocationCache();
          if (layout !== 'scrolled' || scrollAdjusting) {
            lastScrollDist = null;
            return;
          }
          if (activeChapterTarget && Date.now() - lastProgrammaticScrollAt > 120) {
            activeChapterTarget.userNavigated = true;
          }
          emit('scroll-activity', {});
          const loaded = Array.from(chapterIndices.keys()).sort((a, b) => a - b);
          const hasNext = loaded.length > 0 && _findNextLinearSpine(loaded[loaded.length - 1], 1) >= 0;
          const hasPrev = loaded.length > 0 && _findNextLinearSpine(loaded[0], -1) >= 0;
          if (_isVerticalMode()) {
            const scrolledDist = Math.abs(stage.scrollLeft);
            const movingTowardStart = lastScrollDist !== null && scrolledDist < lastScrollDist - 1;
            lastScrollDist = scrolledDist;
            const maxDist = Math.max(0, stage.scrollWidth - stage.clientWidth);
            if (hasNext && scrolledDist >= maxDist - SCROLL_PREFETCH_THRESHOLD_PX) {
              safeExtend('next');
            } else if (hasPrev && movingTowardStart && scrolledDist <= SCROLL_PREFETCH_THRESHOLD_PX) {
              safeExtend('prev');
            }
          } else {
            const curTop = stage.scrollTop;
            const movingUp = lastScrollDist !== null && curTop < lastScrollDist - 1;
            lastScrollDist = curTop;
            if (hasNext && curTop + stage.clientHeight >= stage.scrollHeight - SCROLL_PREFETCH_THRESHOLD_PX) {
              safeExtend('next');
            } else if (hasPrev && movingUp && curTop <= SCROLL_PREFETCH_THRESHOLD_PX) {
              safeExtend('prev');
            }
          }
          clearTimeout(scrollTimer);
          scrollTimer = setTimeout(() => _emitRelocated(null, { turnType: 'sequential' }), RELOCATED_DEBOUNCE_MS);
        }, iframeAbort ? { passive: true, signal: iframeAbort.signal } : { passive: true });
      }

      function _clearBookView() {
        renderSeq++;
        _invalidateLocationCache();
        clearTimeout(scrollTimer);
        clearTimeout(selectionTimer);
        clearTimeout(imageReflowTimer);
        _cancelAdjacentPrefetch();
        scrollTimer = null;
        selectionTimer = null;
        imageReflowTimer = null;
        if (typeof cancelImageWait === 'function') {
          cancelImageWait();
          cancelImageWait = null;
        }
        activeChapterTarget = null;
        if (stage) {
          stage.replaceChildren();
          stage.className = '';
          stage.scrollLeft = 0;
          stage.scrollTop = 0;
        }
        try { win?.CSS?.highlights?.clear?.(); } catch (_err) { /* ignore */ }
        lastAuthorCssText = '';
        lastAuthorCssSignature = '';
        lastBaseCssText = '';
        lastUserSheetKey = null;
        try { authorSheet?.replaceSync?.(''); } catch (_err) { /* ignore */ }
        chapterIndices.clear();
        activeBuilds.clear();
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
          containerEl.replaceChildren(iframe);
          await new Promise((resolve, reject) => {
            rejectPendingMount = reject;
            iframe.onload = () => {
              rejectPendingMount = null;
              resolve();
            };
            iframe.srcdoc = '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src blob: data:; font-src blob: data:; media-src blob: data:; style-src \'unsafe-inline\' blob:;"><meta charset="utf-8"></head><body><div id="epub-stage"></div></body></html>';
          });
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
          _bindIframeEvents();
          _bindStageScroll();
        })().finally(() => {
          pendingMountPromise = null;
          rejectPendingMount = null;
        });
        return pendingMountPromise;
      }

      async function loadBook(nextBook, opts = {}) {
        if (destroyed) return;
        await mount();
        if (destroyed || !doc) return;
        _clearBookView();
        book = nextBook;
        layout = opts.layout || layout;
        spread = opts.spread || spread;
        if (opts.typography) typography = { ...typography, ...opts.typography };
        if (opts.themeVars) themeVars = { ...themeVars, ...opts.themeVars };
        searchHighlightSpec = null;
        _refreshBaseAndUserSheets();
      }

      async function display(target) {
        if (destroyed || !book) return false;
        await mount();
        if (destroyed || !book || !doc) return false;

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
          if (chapterIndices.has(s)) {
            const entry = chapterIndices.get(s);
            _invalidateLocationCache();
            currentSpineIndex = s;
            lastProgrammaticScrollAt = Date.now();
            activeChapterTarget = {
              seq: renderSeq,
              spineIndex: s,
              targetOffset: offset,
              targetFragment: fragment,
              searchSpec,
              targetRatio: ratio,
              toEnd: false,
              userNavigated: false,
              stableOffset: 0
            };
            _applyChapterTarget(s, entry.sectionEl, entry.textIndex, offset, fragment, searchSpec, ratio);
            if (searchSpec) _reapplySearchHighlight();
            _emitRelocated(null, { turnType: 'jump' });
            return true;
          }
          await _ensureScrolledWindow(s, offset, fragment, searchSpec, ratio);
        } else {
          await _renderSingleChapter(s, offset, fragment, searchSpec, ratio);
        }
        return !destroyed;
      }

      function _applyPageScroll(pageNum) {
        _invalidateLocationCache();
        const ax = _getAxis();
        stage[ax.scrollProp] = (pageNum - 1) * ax.step;
      }

      async function next() {
        if (!book || !stage) return false;
        if (layout === 'scrolled') {
          const ax = _getAxis();
          return scrollByStep(Math.max(200, stage[ax.clientProp] * 0.85), 'sequential');
        }
        if (currentPage < totalPages) {
          currentPage++;
          _applyPageScroll(currentPage);
          const loc = getCurrentLocation();
          _markManualStableOffset(loc);
          _emitRelocated(loc, { turnType: 'sequential' });
          return true;
        }
        const nextSpine = _findNextLinearSpine(currentSpineIndex, 1);
        if (nextSpine >= 0) {
          const prevInfo = chapterIndices.get(currentSpineIndex);
          const prevLen = prevInfo?.textIndex?.totalLength || 0;
          const prevLoc = getCurrentLocation();
          const prevOffset = Number.isFinite(prevLoc?.offset) ? prevLoc.offset : 0;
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
          activeChapterTarget.stableOffset = loc.offset || 0;
          _invalidateLocationCache();
        }
      }

      async function prev() {
        if (!book || !stage) return false;
        if (layout === 'scrolled') {
          const ax = _getAxis();
          return scrollByStep(-Math.max(200, stage[ax.clientProp] * 0.85), 'backward');
        }
        if (currentPage > 1) {
          currentPage--;
          _applyPageScroll(currentPage);
          const loc = getCurrentLocation();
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
        const fallbackSpine = currentSpineIndex;
        layout = nextLayout === 'scrolled' ? 'scrolled' : 'paginated';
        _clearBookView();
        _refreshBaseAndUserSheets();
        if (book) {
          await display(loc ? loc.anchor : { spineIndex: fallbackSpine });
        }
      }

      function _reflowCurrentView({ preferredAnchor = null, skipWhenScrolled = false, beforeRecalc = null, restoreAnchor = true } = {}) {
        const isPositioning = Boolean(stage?.classList?.contains?.('is-positioning'));
        let loc = null;
        if (restoreAnchor && !isPositioning && preferredAnchor && typeof preferredAnchor === 'string') {
          const parsed = EpubAnchor.parse(preferredAnchor);
          if (parsed && chapterIndices.has(parsed.s)) {
            loc = { spineIndex: parsed.s, offset: parsed.o };
          }
        }
        if (restoreAnchor && !isPositioning && !loc) loc = getCurrentLocation();
        _invalidateLocationCache();
        _refreshBaseAndUserSheets();
        if (!book || (skipWhenScrolled && layout === 'scrolled')) return;
        if (typeof beforeRecalc === 'function') beforeRecalc();
        if (layout !== 'scrolled') _recalcPagination();
        if (restoreAnchor && !isPositioning && loc) {
          _scrollToOffsetInChapter(loc.spineIndex, loc.offset);
          _markManualStableOffset(loc);
          _invalidateLocationCache();
          _emitRelocated(null, { turnType: 'reflow' });
        }
      }

      async function setSpread(nextSpread) {
        spread = nextSpread === 'none' ? 'none' : 'auto';
        _reflowCurrentView({ skipWhenScrolled: true });
      }

      function setTypography(patch, opts = null) {
        typography = { ...typography, ...patch };
        _reflowCurrentView({ restoreAnchor: opts?.restoreAnchor !== false });
      }

      function setThemeVars(vars) {
        themeVars = { ...themeVars, ...vars };
        _refreshBaseAndUserSheets();
      }

      function resize(preferredAnchorOrOpts = null) {
        const isOptsObj = preferredAnchorOrOpts && typeof preferredAnchorOrOpts === 'object';
        const preferredAnchor = isOptsObj ? (preferredAnchorOrOpts.preferredAnchor || null) : preferredAnchorOrOpts;
        const restoreAnchor = isOptsObj ? preferredAnchorOrOpts.restoreAnchor !== false : true;
        _reflowCurrentView({
          preferredAnchor,
          restoreAnchor,
          beforeRecalc: () => {
            if (book.metadata?.layout === 'pre-paginated' && stage) {
              for (const sec of stage.querySelectorAll('.epub-chapter[data-vp-width]')) {
                const vpW = Number(sec.dataset.vpWidth);
                const vpH = Number(sec.dataset.vpHeight);
                _applyFixedSectionScale(sec, vpW, vpH);
              }
            }
          }
        });
      }

      async function scrollByStep(deltaPx, turnType = 'sequential') {
        if (!book || !stage || layout !== 'scrolled') return false;
        const step = Number(deltaPx) || 0;
        if (!step) return false;
        const ax = _getAxis();
        if (step > 0) {
          const atEnd = Math.abs(stage[ax.scrollProp]) + stage[ax.clientProp] >= stage[ax.sizeProp] - 8;
          if (atEnd) await _extendScrolledWindow('next');
        } else {
          const atStart = Math.abs(stage[ax.scrollProp]) <= 8;
          if (atStart) await _extendScrolledWindow('prev');
        }
        if (typeof stage.scrollBy === 'function') {
          stage.scrollBy(ax.isVertical ? { left: -step, behavior: 'auto' } : { top: step, behavior: 'auto' });
        } else {
          stage[ax.scrollProp] += ax.isVertical ? -step : step;
        }
        _invalidateLocationCache();
        _emitRelocated(null, { turnType });
        return true;
      }

      function scrollToEdge(edge) {
        if (!book || !stage || layout !== 'scrolled') return false;
        const ax = _getAxis();
        if (edge === 'start') {
          stage[ax.scrollProp] = 0;
        } else if (edge === 'end') {
          const maxScroll = Math.max(0, stage[ax.sizeProp] - stage[ax.clientProp]);
          stage[ax.scrollProp] = ax.isVertical ? -maxScroll : maxScroll;
        } else {
          return false;
        }
        _invalidateLocationCache();
        _emitRelocated(null, { turnType: 'jump' });
        return true;
      }

      function setHighlights(list) {
        const items = Array.isArray(list) ? list : [];
        highlightsBySpine = new Map();
        for (const hl of items) {
          const s = Number(hl?.s);
          if (!Number.isInteger(s) || s < 0) continue;
          let bucket = highlightsBySpine.get(s);
          if (!bucket) {
            bucket = [];
            highlightsBySpine.set(s, bucket);
          }
          bucket.push(hl);
        }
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
        _clearBookView();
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
        listeners.clear();
        book = null;
        doc = null;
        win = null;
        stage = null;
        iframe.remove();
      }

      function getCurrentPageRange() {
        if (!book || !stage || chapterIndices.size === 0) return null;
        const entry = chapterIndices.get(currentSpineIndex);
        if (!entry || !entry.textIndex) return null;
        const isVert = _isVerticalMode();
        const isPaginated = layout !== 'scrolled';
        const start = (cachedLoc && cachedLoc.spineIndex === currentSpineIndex)
          ? cachedLoc.offset
          : EpubAnchor.capturePageStart(doc, stage, entry.textIndex, layout, {
            isVertical: isVert,
            atChapterStart: isPaginated && currentPage <= 1
          });
        const atChapterEnd = isPaginated && currentPage >= totalPages;
        const end = atChapterEnd
          ? entry.textIndex.totalLength
          : (typeof EpubAnchor.capturePageEnd === 'function'
            ? EpubAnchor.capturePageEnd(doc, stage, entry.textIndex, layout, { isVertical: isVert })
            : entry.textIndex.totalLength);
        return {
          spineIndex: currentSpineIndex,
          start,
          end: Math.max(start, end)
        };
      }

      return {
        iframe,
        mount,
        loadBook,
        display,
        next,
        prev,
        scrollByStep,
        scrollToEdge,
        setLayout,
        setSpread,
        setTypography,
        setThemeVars,
        resize,
        setHighlights,
        setSearchHighlight,
        clearNativeSelection,
        getCurrentLocation,
        getCurrentChapterInfo,
        getCurrentPageRange,
        countUnitsInRange,
        isAtChapterStart: () => layout !== 'scrolled' && currentPage <= 1 && _findNextLinearSpine(currentSpineIndex, -1) >= 0,
        on,
        destroy
      };
    }
  };

  window.EpubRenderer = EpubRenderer;
})();
