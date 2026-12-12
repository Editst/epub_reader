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

  function _normalizeColorKey(color) {
    const lower = String(color || '').trim().toLowerCase();
    return HIGHLIGHT_BUCKETS[lower] ? lower : '#ffeb3b';
  }

  function _sanitizeInlineStyleUrls(el, chapterZipPath, book, pendingTasks) {
    const rawStyle = el.getAttribute('style');
    if (!rawStyle) return;
    if (/expression\s*\(|javascript:/i.test(rawStyle)) {
      el.removeAttribute('style');
      return;
    }
    if (!rawStyle.includes('url(')) return;
    pendingTasks.push((async () => {
      let nextStyle = rawStyle;
      const matches = [...rawStyle.matchAll(/url\((['"]?)([^)'"]+)\1\)/gi)];
      for (const m of matches) {
        const rawRef = (m[2] || '').trim();
        if (!rawRef || /^(data:|blob:|https?:|#)/i.test(rawRef)) continue;
        const resPath = book.resolveHref(chapterZipPath, rawRef).zipPath;
        const blobUrl = await book.getAssetBlobUrl(resPath);
        if (blobUrl) nextStyle = nextStyle.replace(m[0], `url("${blobUrl}")`);
      }
      el.setAttribute('style', nextStyle);
    })());
  }

  function _sanitizeAndRewriteChapter(rawHtml, chapterZipPath, book) {
    const parser = new DOMParser();
    let srcDoc = parser.parseFromString(rawHtml || '', 'application/xhtml+xml');
    if (srcDoc.querySelector('parsererror')) {
      srcDoc = parser.parseFromString(rawHtml || '', 'text/html');
    }

    // 剥离 iframe 内潜在劫持/逃逸元素（保留 MathML 命名空间）
    srcDoc.querySelectorAll('script, base, meta[http-equiv="refresh"], object, embed, iframe').forEach((el) => el.remove());

    const allEls = srcDoc.querySelectorAll('*');
    const urlTasks = [];
    for (const el of allEls) {
      if (el.hasAttribute('target')) el.removeAttribute('target');
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) {
          el.removeAttribute(attr.name);
        } else if ((name === 'href' || name === 'src' || name === 'xlink:href') && /^\s*javascript:/i.test(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
      _sanitizeInlineStyleUrls(el, chapterZipPath, book, urlTasks);
    }

    const cssUrls = [];
    for (const link of Array.from(srcDoc.querySelectorAll('link[rel="stylesheet"][href], link[href$=".css"]'))) {
      const href = link.getAttribute('href');
      if (href && !/^(data:|blob:|https?:)/i.test(href)) {
        cssUrls.push(book.resolveHref(chapterZipPath, href).zipPath);
      }
      link.remove();
    }
    const inlineStyles = [];
    for (const st of Array.from(srcDoc.querySelectorAll('style'))) {
      if (st.textContent) inlineStyles.push(st.textContent);
      st.remove();
    }

    for (const img of Array.from(srcDoc.querySelectorAll('img[src]'))) {
      const src = img.getAttribute('src');
      if (!src || /^(data:|blob:|https?:)/i.test(src)) continue;
      const resPath = book.resolveHref(chapterZipPath, src).zipPath;
      urlTasks.push((async () => {
        const url = await book.getAssetBlobUrl(resPath);
        if (url) img.setAttribute('src', url);
      })());
    }

    for (const svgImg of Array.from(srcDoc.querySelectorAll('image'))) {
      const href = svgImg.getAttribute('href') || svgImg.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (!href || /^(data:|blob:|https?:)/i.test(href)) continue;
      const resPath = book.resolveHref(chapterZipPath, href).zipPath;
      urlTasks.push((async () => {
        const url = await book.getAssetBlobUrl(resPath);
        if (url) svgImg.setAttribute('href', url);
      })());
    }

    return { srcDoc, cssUrls, inlineStyles, urlTasks };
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
      iframe.setAttribute('sandbox', 'allow-same-origin');
      iframe.className = 'epub-native-frame';
      iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:transparent;';

      const listeners = new Map();
      let doc = null;
      let win = null;
      let stage = null;
      let baseSheet = null;
      let authorSheet = null;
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
      let activeHighlights = [];
      let renderedHighlightRanges = []; // { hl, range }
      let searchHighlightSpec = null;

      let scrollAdjusting = false;
      let scrollTimer = null;
      let selectionTimer = null;
      let destroyed = false;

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

      function on(ev, fn) {
        if (typeof fn !== 'function') return () => {};
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
        return () => listeners.get(ev)?.delete(fn);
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
        columnStepPx = columnsPerView === 2 ? (colWidth * 2 + COLUMN_GAP_PX * 2) : (colWidth + COLUMN_GAP_PX);

        const stageLayoutCss = isPaginated
          ? (isFixed
            ? `display:flex;align-items:center;justify-content:center;overflow:hidden;width:100%;height:100%;padding:0;`
            : (isVertical
              ? `width:100%;height:100%;box-sizing:border-box;padding:${STAGE_PADDING_Y}px ${STAGE_PADDING_X}px;overflow-x:auto;overflow-y:hidden;`
              : `width:100%;height:100%;box-sizing:border-box;padding:${STAGE_PADDING_Y}px ${STAGE_PADDING_X}px;` +
                `overflow-x:hidden;overflow-y:hidden;column-width:${colWidth}px;column-gap:${COLUMN_GAP_PX}px;column-fill:auto;`))
          : `width:100%;height:100%;box-sizing:border-box;padding:${STAGE_PADDING_Y}px ${STAGE_PADDING_X}px;` +
            `overflow-x:${isVertical ? 'auto' : 'hidden'};overflow-y:${isVertical ? 'hidden' : 'auto'};`;

        return `
          html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
          #epub-stage { ${stageLayoutCss} ${isVertical ? 'writing-mode: vertical-rl;' : ''} }
          .epub-chapter { margin-bottom: ${isPaginated ? '0' : '48px'}; }
          .epub-tail-spacer { break-before: column; height: 1px; width: 1px; visibility: hidden; }
          img, svg, video { max-width: 100% !important; max-height: calc(${vh - STAGE_PADDING_Y * 2}px) !important; height: auto !important; break-inside: avoid; }
          a.__epub-fn-ref { cursor: pointer !important; text-decoration: none !important; border-bottom: 1px dotted currentColor !important; }
          ::highlight(hl-yellow) { background-color: rgba(255, 235, 59, 0.45); }
          ::highlight(hl-green) { background-color: rgba(165, 214, 167, 0.45); }
          ::highlight(hl-blue) { background-color: rgba(144, 202, 249, 0.45); }
          ::highlight(hl-red) { background-color: rgba(239, 154, 154, 0.45); }
          ::highlight(hl-note) { text-decoration: underline wavy #64748b 2px; background-color: rgba(148, 163, 184, 0.14); }
          ::highlight(search-hit) { background-color: rgba(255, 193, 7, 0.7); }
        `;
      }

      function _buildUserCss() {
        const font = typography.fontFamily || "'Noto Serif SC', 'Source Han Serif CN', 'SimSun', serif";
        const indent = typography.paragraphIndent !== false ? '2em' : '0';
        const isFixed = book?.metadata?.layout === 'pre-paginated';
        if (isFixed) {
          return `html, body { background-color: ${themeVars.bg}; color: ${themeVars.color}; }`;
        }
        return `
          html, body {
            background-color: ${themeVars.bg} !important;
            color: ${themeVars.color} !important;
            font-size: ${typography.fontSize}px !important;
            line-height: ${typography.lineHeight} !important;
            font-family: ${font} !important;
            -webkit-font-smoothing: antialiased;
          }
          p, div, li, h1, h2, h3, h4, h5, h6 { font-family: inherit; line-height: inherit !important; }
          p { text-indent: ${indent} !important; text-align: justify; margin-bottom: 0.5em; }
          a { color: ${themeVars.accent || '#e94560'} !important; }
        `;
      }

      function _refreshBaseAndUserSheets() {
        if (!baseSheet || !userSheet) return;
        baseSheet.replaceSync(_buildBaseCss());
        userSheet.replaceSync(_buildUserCss());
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
          const range = EpubAnchor.offsetToRange(doc, entry.textIndex, resolved.o, resolved.e);
          if (!range) continue;

          const colorKey = _normalizeColorKey(hl.color);
          const bucketName = HIGHLIGHT_BUCKETS[colorKey];
          if (!bucketSets.has(bucketName)) bucketSets.set(bucketName, new win.Highlight());
          bucketSets.get(bucketName).add(range);
          renderedHighlightRanges.push({ hl, range });
        }

        for (const [bucketName, hlObj] of bucketSets.entries()) {
          win.CSS.highlights.set(bucketName, hlObj);
        }
        _reapplySearchHighlight();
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
        hl.add(range);
        win.CSS.highlights.set('search-hit', hl);
      }

      function _recalcPagination() {
        if (!stage || layout === 'scrolled' || book?.metadata?.writingMode === 'vertical-rl' || book?.metadata?.layout === 'pre-paginated') {
          currentPage = 1;
          totalPages = 1;
          return;
        }
        stage.querySelectorAll('.epub-tail-spacer').forEach((el) => el.remove());
        const step = Math.max(1, columnStepPx);
        const colStride = Math.max(1, step / columnsPerView);
        const contentScrollWidth = Math.max(0, stage.scrollWidth - STAGE_PADDING_X * 2);
        let rawTotalCols = Math.max(1, Math.round((contentScrollWidth + COLUMN_GAP_PX) / colStride));
        if (columnsPerView === 2 && rawTotalCols % 2 === 1) {
          const spacer = doc.createElement('div');
          spacer.className = 'epub-tail-spacer';
          stage.appendChild(spacer);
          rawTotalCols++;
        }
        totalPages = Math.max(1, Math.ceil(rawTotalCols / columnsPerView));
        currentPage = Math.max(1, Math.min(totalPages, Math.floor(stage.scrollLeft / step) + 1));
      }

      function _scrollToOffsetInChapter(s, o) {
        const entry = chapterIndices.get(s);
        if (!entry || !stage) return;
        const range = EpubAnchor.offsetToRange(doc, entry.textIndex, o, Math.min(entry.textIndex.totalLength, o + 1));
        if (!range) return;
        const rect = range.getBoundingClientRect();
        if (layout === 'scrolled') {
          const stageRect = stage.getBoundingClientRect();
          stage.scrollTop += (rect.top - stageRect.top) - 24;
        } else {
          const stageRect = stage.getBoundingClientRect();
          const relLeft = (rect.left - stageRect.left) + stage.scrollLeft;
          const targetPageIdx = Math.max(0, Math.floor(relLeft / Math.max(1, columnStepPx)));
          stage.scrollLeft = targetPageIdx * columnStepPx;
          currentPage = Math.min(totalPages, targetPageIdx + 1);
        }
      }

      function getCurrentLocation() {
        if (!book || !stage || chapterIndices.size === 0) return null;
        let activeSpine = currentSpineIndex;
        let offset = 0;

        if (layout === 'scrolled') {
          const stageTop = stage.getBoundingClientRect().top;
          for (const [s, entry] of chapterIndices.entries()) {
            const r = entry.sectionEl.getBoundingClientRect();
            if (r.bottom > stageTop + 20) {
              activeSpine = s;
              break;
            }
          }
        }
        currentSpineIndex = activeSpine;
        const entry = chapterIndices.get(activeSpine);
        if (entry) {
          offset = EpubAnchor.capturePageStart(doc, stage, entry.textIndex, layout);
        }
        const chapterLen = entry ? entry.textIndex.totalLength : 0;
        const progress = book.progressFromAnchor(activeSpine, offset, chapterLen);
        const spineItem = book.spine[activeSpine];
        const href = spineItem ? spineItem.zipPath : '';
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

      function _emitRelocated() {
        const loc = getCurrentLocation();
        if (loc) emit('relocated', loc);
      }

      async function _buildChapterSection(s) {
        const spineItem = book.spine[s];
        const rawHtml = await book.getSectionRawHtml(s);
        const { srcDoc, cssUrls, inlineStyles, urlTasks } = _sanitizeAndRewriteChapter(rawHtml, spineItem.zipPath, book);

        const cssChunks = [];
        for (const cssPath of cssUrls) {
          const txt = await book.getRewrittenCss(cssPath);
          if (txt) cssChunks.push(txt);
        }
        for (const st of inlineStyles) cssChunks.push(st);
        await Promise.all(urlTasks);

        const sectionEl = doc.createElement('section');
        sectionEl.className = 'epub-chapter';
        sectionEl.dataset.spineIndex = String(s);

        const bodyChildren = Array.from(srcDoc.body ? srcDoc.body.childNodes : srcDoc.documentElement?.childNodes || []);
        for (const node of bodyChildren) {
          sectionEl.appendChild(doc.adoptNode(node));
        }

        // 固定版式按视口等比居中缩放
        if (book.metadata.layout === 'pre-paginated') {
          const vp = _parseFixedViewportMeta(srcDoc);
          if (vp && vp.width > 0 && vp.height > 0) {
            const cw = Math.max(320, containerEl.clientWidth || 800);
            const ch = Math.max(240, containerEl.clientHeight || 600);
            const scale = Math.min(cw / vp.width, ch / vp.height, 1.5);
            sectionEl.style.width = `${vp.width}px`;
            sectionEl.style.height = `${vp.height}px`;
            sectionEl.style.transformOrigin = 'center center';
            sectionEl.style.transform = `scale(${scale.toFixed(4)})`;
          }
        }

        const combinedCss = cssChunks.join('\n');
        return { sectionEl, combinedCss };
      }

      function _applyChapterTarget(s, sectionEl, textIndex, targetOffset = 0, targetFragment = '', searchSpec = null) {
        if (searchSpec) {
          const found = EpubAnchor.findNthOccurrence(textIndex, searchSpec.query, searchSpec.occurrenceIndex || 0);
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
          let fragEl = sectionEl.querySelector(`[id="${CSS.escape(targetFragment)}"]`) ||
            doc.getElementById(targetFragment);
          if (!fragEl && decodedFrag !== targetFragment) {
            fragEl = sectionEl.querySelector(`[id="${CSS.escape(decodedFrag)}"]`) ||
              doc.getElementById(decodedFrag);
          }
          if (fragEl) {
            const range = doc.createRange();
            range.selectNodeContents(fragEl);
            const off = EpubAnchor.rangeToOffset(textIndex, range);
            if (off) _scrollToOffsetInChapter(s, off.o);
            else if (layout === 'scrolled' && typeof fragEl.scrollIntoView === 'function') {
              fragEl.scrollIntoView({ block: 'start' });
            }
          }
          return;
        }
        if (targetOffset > 0) {
          _scrollToOffsetInChapter(s, targetOffset);
        }
      }

      async function _renderSingleChapter(s, targetOffset = 0, targetFragment = '', searchSpec = null) {
        if (!book || s < 0 || s >= book.spine.length) return;
        currentSpineIndex = s;
        chapterIndices.clear();
        const { sectionEl, combinedCss } = await _buildChapterSection(s);
        if (destroyed) return;

        authorSheet.replaceSync(combinedCss ? `@layer epub-author {\n${combinedCss}\n}` : '');
        stage.replaceChildren(sectionEl);
        stage.scrollLeft = 0;
        stage.scrollTop = 0;

        const textIndex = EpubAnchor.buildTextIndex(sectionEl);
        chapterIndices.set(s, { sectionEl, textIndex });
        _refreshBaseAndUserSheets();

        if (layout !== 'scrolled') {
          _recalcPagination();
        }

        _applyChapterTarget(s, sectionEl, textIndex, targetOffset, targetFragment, searchSpec);

        _reapplyHighlights();
        emit('chapter-rendered', { spineIndex: s, doc, sectionEl, window: win });
        _emitRelocated();

        // 异步预热相邻章节 s ± 1
        if (s + 1 < book.spine.length) book.getSectionRawHtml(s + 1).catch((err) => console.warn('[EpubRenderer] preheat next failed:', err));
        if (s - 1 >= 0) book.getSectionRawHtml(s - 1).catch((err) => console.warn('[EpubRenderer] preheat prev failed:', err));
      }

      function _rebuildScrolledAuthorSheet(scopeCssMap) {
        const blocks = [];
        for (const [s, cssText] of scopeCssMap.entries()) {
          if (!cssText) continue;
          blocks.push(`@scope (.epub-chapter[data-spine-index="${s}"]) {\n${cssText}\n}`);
        }
        authorSheet.replaceSync(blocks.length ? `@layer epub-author {\n${blocks.join('\n')}\n}` : '');
      }

      const scrolledCssMap = new Map();

      async function _ensureScrolledWindow(centerSpine, targetOffset = 0, targetFragment = '', searchSpec = null) {
        if (!book || centerSpine < 0 || centerSpine >= book.spine.length) return;
        currentSpineIndex = centerSpine;
        chapterIndices.clear();
        scrolledCssMap.clear();
        const { sectionEl, combinedCss } = await _buildChapterSection(centerSpine);
        if (destroyed) return;
        scrolledCssMap.set(centerSpine, combinedCss);
        const textIndex = EpubAnchor.buildTextIndex(sectionEl);
        chapterIndices.set(centerSpine, { sectionEl, textIndex });
        _rebuildScrolledAuthorSheet(scrolledCssMap);
        stage.replaceChildren(sectionEl);
        stage.scrollTop = 0;
        stage.scrollLeft = 0;
        _refreshBaseAndUserSheets();
        _applyChapterTarget(centerSpine, sectionEl, textIndex, targetOffset, targetFragment, searchSpec);
        _reapplyHighlights();
        emit('chapter-rendered', { spineIndex: centerSpine, doc, sectionEl, window: win });
        _emitRelocated();

        // 下一帧再异步挂载邻接后续章节，保证滚动布局切换首帧耗时极低
        if (centerSpine + 1 < book.spine.length) {
          setTimeout(() => {
            if (!destroyed && layout === 'scrolled' && book && chapterIndices.has(centerSpine) && !chapterIndices.has(centerSpine + 1)) {
              _extendScrolledWindow('next').catch((err) => console.warn('[EpubRenderer] preload scrolled next failed:', err));
            }
          }, 0);
        }
      }

      async function _extendScrolledWindow(direction) {
        if (scrollAdjusting || layout !== 'scrolled' || !book) return;
        const loaded = Array.from(chapterIndices.keys()).sort((a, b) => a - b);
        if (!loaded.length) return;

        scrollAdjusting = true;
        try {
          if (direction === 'next') {
            const nextS = loaded[loaded.length - 1] + 1;
            if (nextS >= book.spine.length) return;
            const { sectionEl, combinedCss } = await _buildChapterSection(nextS);
            if (destroyed) return;
            scrolledCssMap.set(nextS, combinedCss);
            stage.appendChild(sectionEl);
            chapterIndices.set(nextS, { sectionEl, textIndex: EpubAnchor.buildTextIndex(sectionEl) });
            emit('chapter-rendered', { spineIndex: nextS, doc, sectionEl, window: win });
            if (chapterIndices.size > MAX_SCROLLED_CHAPTERS) {
              const oldestS = loaded[0];
              const oldEl = chapterIndices.get(oldestS)?.sectionEl;
              const removedH = oldEl ? oldEl.offsetHeight : 0;
              oldEl?.remove();
              chapterIndices.delete(oldestS);
              scrolledCssMap.delete(oldestS);
              if (removedH > 0) stage.scrollTop = Math.max(0, stage.scrollTop - removedH);
            }
          } else {
            const prevS = loaded[0] - 1;
            if (prevS < 0) return;
            const { sectionEl, combinedCss } = await _buildChapterSection(prevS);
            if (destroyed) return;
            scrolledCssMap.set(prevS, combinedCss);
            const prevHeight = stage.scrollHeight;
            stage.prepend(sectionEl);
            chapterIndices.set(prevS, { sectionEl, textIndex: EpubAnchor.buildTextIndex(sectionEl) });
            emit('chapter-rendered', { spineIndex: prevS, doc, sectionEl, window: win });
            const deltaHeight = stage.scrollHeight - prevHeight;
            if (deltaHeight > 0) stage.scrollTop += deltaHeight;
            if (chapterIndices.size > MAX_SCROLLED_CHAPTERS) {
              const tailS = loaded[loaded.length - 1];
              chapterIndices.get(tailS)?.sectionEl?.remove();
              chapterIndices.delete(tailS);
              scrolledCssMap.delete(tailS);
            }
          }
          _rebuildScrolledAuthorSheet(scrolledCssMap);
          _reapplyHighlights();
        } finally {
          scrollAdjusting = false;
        }
      }

      function _bindIframeEvents() {
        doc.addEventListener('click', (e) => {
          const imgEl = e.target?.closest?.('img, image');
          if (imgEl) {
            e.preventDefault();
            e.stopPropagation();
            const src = imgEl.tagName.toLowerCase() === 'img'
              ? imgEl.src
              : (imgEl.getAttribute('href') || imgEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '');
            if (src) emit('image-click', { src, element: imgEl });
            return;
          }

          const linkEl = e.target?.closest?.('a');
          if (linkEl) {
            const href = linkEl.getAttribute('href') || linkEl.getAttribute('data-footnote-href');
            if (href) {
              e.preventDefault();
              emit('link-click', { href, element: linkEl, originalEvent: e });
              return;
            }
          }

          // 高亮命中检测：caretRangeFromPoint + comparePoint
          if (renderedHighlightRanges.length > 0 && typeof doc.caretRangeFromPoint === 'function') {
            try {
              const caret = doc.caretRangeFromPoint(e.clientX, e.clientY);
              if (caret && caret.startContainer) {
                for (const { hl, range } of renderedHighlightRanges) {
                  if (range.comparePoint(caret.startContainer, caret.startOffset) === 0) {
                    const rect = range.getBoundingClientRect();
                    const iframeRect = iframe.getBoundingClientRect();
                    emit('highlight-click', {
                      highlight: hl,
                      rect: {
                        top: iframeRect.top + rect.top,
                        bottom: iframeRect.top + rect.bottom,
                        left: iframeRect.left + rect.left,
                        width: rect.width,
                        height: rect.height
                      }
                    });
                    return;
                  }
                }
              }
            } catch (err) {
              console.warn('[EpubRenderer] highlight hit test failed:', err);
            }
          }

          const sel = win.getSelection();
          if (!sel || sel.isCollapsed) {
            emit('blank-click', { originalEvent: e });
          }
        });

        doc.addEventListener('keydown', (e) => {
          emit('keydown', e);
        });

        const checkSelection = () => {
          clearTimeout(selectionTimer);
          selectionTimer = setTimeout(() => {
            if (destroyed || !win) return;
            const sel = win.getSelection();
            if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
            const range = sel.getRangeAt(0);
            const pos = _getRenderedOffsetFromRange(range);
            if (!pos) return;
            const quote = EpubAnchor.extractQuote(pos.textIndex, pos.o, pos.e);
            if (!quote.text.trim()) return;
            const rect = range.getBoundingClientRect();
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

        doc.addEventListener('mouseup', checkSelection);
        doc.addEventListener('selectionchange', checkSelection);
        doc.addEventListener('wheel', (e) => {
          if (layout === 'scrolled') return;
          e.preventDefault();
          if (e.deltaY > 0 || e.deltaX > 0) next();
          else prev();
        }, { passive: false });
      }

      function _bindStageScroll() {
        stage.addEventListener('scroll', () => {
          if (layout !== 'scrolled' || scrollAdjusting) return;
          if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - SCROLL_PREFETCH_THRESHOLD_PX) {
            _extendScrolledWindow('next');
          } else if (stage.scrollTop <= SCROLL_PREFETCH_THRESHOLD_PX) {
            _extendScrolledWindow('prev');
          }
          clearTimeout(scrollTimer);
          scrollTimer = setTimeout(() => _emitRelocated(), RELOCATED_DEBOUNCE_MS);
        }, { passive: true });
      }

      async function mount() {
        if (doc) return;
        containerEl.replaceChildren(iframe);
        await new Promise((resolve) => {
          iframe.onload = resolve;
          iframe.srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><div id="epub-stage"></div></body></html>';
        });
        doc = iframe.contentDocument;
        win = iframe.contentWindow;
        stage = doc.getElementById('epub-stage');
        baseSheet = new win.CSSStyleSheet();
        authorSheet = new win.CSSStyleSheet();
        userSheet = new win.CSSStyleSheet();
        doc.adoptedStyleSheets = [baseSheet, authorSheet, userSheet];
        _bindIframeEvents();
        _bindStageScroll();
      }

      async function loadBook(nextBook, opts = {}) {
        await mount();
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

        let s = 0;
        let offset = 0;
        let fragment = '';
        let searchSpec = null;

        if (target && typeof target === 'object') {
          if (Number.isInteger(target.spineIndex)) s = target.spineIndex;
          if (Number.isFinite(target.offset)) offset = target.offset;
          if (target.searchQuery) searchSpec = { query: target.searchQuery, occurrenceIndex: target.occurrenceIndex || 0 };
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
              return;
            }
            s = resolved.spineIndex;
            fragment = resolved.fragment;
          }
        }

        s = Math.max(0, Math.min(book.spine.length - 1, s));
        if (layout === 'scrolled') {
          await _ensureScrolledWindow(s, offset, fragment, searchSpec);
        } else {
          await _renderSingleChapter(s, offset, fragment, searchSpec);
        }
      }

      async function next() {
        if (!book || !stage) return false;
        if (layout === 'scrolled') {
          stage.scrollBy({ top: Math.max(200, stage.clientHeight * 0.85), behavior: 'auto' });
          _emitRelocated();
          return true;
        }
        if (currentPage < totalPages) {
          currentPage++;
          stage.scrollLeft = (currentPage - 1) * columnStepPx;
          _emitRelocated();
          return true;
        }
        if (currentSpineIndex + 1 < book.spine.length) {
          await _renderSingleChapter(currentSpineIndex + 1, 0);
          return true;
        }
        return false;
      }

      async function prev() {
        if (!book || !stage) return false;
        if (layout === 'scrolled') {
          stage.scrollBy({ top: -Math.max(200, stage.clientHeight * 0.85), behavior: 'auto' });
          _emitRelocated();
          return true;
        }
        if (currentPage > 1) {
          currentPage--;
          stage.scrollLeft = (currentPage - 1) * columnStepPx;
          _emitRelocated();
          return true;
        }
        if (currentSpineIndex - 1 >= 0) {
          await _renderSingleChapter(currentSpineIndex - 1, 0);
          if (totalPages > 1) {
            currentPage = totalPages;
            stage.scrollLeft = (totalPages - 1) * columnStepPx;
            _emitRelocated();
          }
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
          _emitRelocated();
        }
      }

      function setTypography(patch) {
        const loc = getCurrentLocation();
        typography = { ...typography, ...patch };
        _refreshBaseAndUserSheets();
        if (book && layout !== 'scrolled') {
          _recalcPagination();
          if (loc) _scrollToOffsetInChapter(loc.spineIndex, loc.offset);
          _emitRelocated();
        }
      }

      function setThemeVars(vars) {
        themeVars = { ...themeVars, ...vars };
        if (userSheet) userSheet.replaceSync(_buildUserCss());
      }

      function resize() {
        const loc = getCurrentLocation();
        _refreshBaseAndUserSheets();
        if (book && layout !== 'scrolled') {
          _recalcPagination();
          if (loc) _scrollToOffsetInChapter(loc.spineIndex, loc.offset);
          _emitRelocated();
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
        clearTimeout(scrollTimer);
        clearTimeout(selectionTimer);
        try {
          win?.CSS?.highlights?.clear?.();
        } catch (err) {
          console.warn('[EpubRenderer] CSS.highlights.clear failed:', err);
        }
        listeners.clear();
        chapterIndices.clear();
        renderedHighlightRanges = [];
        book = null;
        doc = null;
        win = null;
        stage = null;
        iframe.remove();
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
        on,
        destroy
      };
    }
  };

  window.EpubRenderer = EpubRenderer;
})();
