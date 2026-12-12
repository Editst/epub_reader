/**
 * src/engine/epub-book.js
 * 零依赖 EPUB2/3 包解析器：OPF/NAV/NCX、4 级封面、懒资源/CSS 改写、CD 字节权重即时进度、单遍语料扫描。
 */
(function () {
  'use strict';

  const SECTION_CACHE_LIMIT = 16;
  const SCAN_FRAME_BUDGET_MS = 16;
  const SKIP_TAGS = new Set(['head', 'script', 'style', 'noscript', 'template', 'rt', 'rp']);
  const BLOCK_BREAK_TAGS = new Set([
    'p', 'div', 'li', 'br', 'hr', 'tr', 'td', 'th', 'blockquote',
    'section', 'article', 'dt', 'dd', 'figcaption', 'figure', 'aside',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6'
  ]);
  const NAMED_ENTITIES = Object.freeze({
    nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&'
  });

  function _guessMime(path) {
    const ext = String(path || '').split('.').pop().toLowerCase();
    const map = {
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
      gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
      css: 'text/css', xhtml: 'application/xhtml+xml', html: 'text/html',
      woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf'
    };
    return map[ext] || 'application/octet-stream';
  }

  function _tryDecodeUriComponent(str) {
    if (!str || !String(str).includes('%')) return str;
    try {
      return decodeURIComponent(str);
    } catch (err) {
      console.warn('[EpubBook] decodeURIComponent failed:', str, err);
      return str;
    }
  }

  function _resolveZipPath(baseZipPath, rawHref) {
    if (!rawHref) return { zipPath: '', fragment: '' };
    const str = String(rawHref).trim();
    const hashIdx = str.indexOf('#');
    const pathPart = (hashIdx >= 0 ? str.slice(0, hashIdx) : str).split('?')[0];
    const fragment = hashIdx >= 0 ? str.slice(hashIdx + 1) : '';
    if (!pathPart) return { zipPath: baseZipPath || '', fragment };
    if (pathPart.startsWith('/')) {
      return { zipPath: EpubZip.normalizePath(pathPart.slice(1)), fragment };
    }
    const baseDir = baseZipPath ? baseZipPath.split('/').slice(0, -1).join('/') : '';
    const joined = baseDir ? `${baseDir}/${pathPart}` : pathPart;
    return { zipPath: EpubZip.normalizePath(joined), fragment };
  }

  function _parseXml(xmlText) {
    const parser = new DOMParser();
    let doc = parser.parseFromString(xmlText || '', 'application/xml');
    if (doc.querySelector('parsererror')) {
      doc = parser.parseFromString(xmlText || '', 'text/html');
    }
    return doc;
  }

  function _byLocalName(root, localName) {
    if (!root) return [];
    const target = localName.toLowerCase();
    const out = [];
    const all = root.getElementsByTagName ? root.getElementsByTagName('*') : [];
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      const ln = (el.localName || el.tagName || '').toLowerCase();
      if (ln === target || ln.endsWith(':' + target)) out.push(el);
    }
    return out;
  }

  function _firstText(root, localName) {
    const list = _byLocalName(root, localName);
    return list.length > 0 ? String(list[0].textContent || '').trim() : '';
  }

  function _decodeEntities(str) {
    return str.replace(/&(?:(nbsp|lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g, (full, named, dec, hex) => {
      if (named) return NAMED_ENTITIES[named];
      const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      return (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) ? String.fromCodePoint(cp) : full;
    });
  }

  /**
   * 无 DOM 单遍流式扫描原始 XHTML 提取正文（跳过 head/script/style/noscript/template/rt/rp 及 hidden/aria-hidden="true"）。
   */
  function extractSectionPlainText(xhtml) {
    if (!xhtml || typeof xhtml !== 'string') return '';
    const noComments = xhtml.replace(/<!--[\s\S]*?-->/g, '');
    const skipStack = [];
    const out = [];
    let pos = 0;
    const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*?)(\/?)>/g;
    let m;

    while ((m = tagRe.exec(noComments)) !== null) {
      if (m.index > pos && skipStack.length === 0) {
        out.push(_decodeEntities(noComments.slice(pos, m.index)));
      }
      pos = tagRe.lastIndex;

      const isClose = m[1] === '/';
      const rawTag = m[2].toLowerCase();
      const tag = rawTag.includes(':') ? rawTag.split(':').pop() : rawTag;
      const attrs = m[3] || '';
      const selfClose = m[4] === '/' || tag === 'br' || tag === 'hr' || tag === 'img' || tag === 'meta' || tag === 'link';

      if (isClose) {
        if (skipStack.length > 0 && skipStack[skipStack.length - 1] === tag) {
          skipStack.pop();
        }
        if (skipStack.length === 0 && BLOCK_BREAK_TAGS.has(tag)) out.push(' ');
        continue;
      }

      if (skipStack.length > 0) {
        if (!selfClose && SKIP_TAGS.has(tag)) skipStack.push(tag);
        continue;
      }

      if (BLOCK_BREAK_TAGS.has(tag)) out.push(' ');

      const isHidden = !selfClose && (
        SKIP_TAGS.has(tag) ||
        /\bhidden(?:\s*=|\s|$)/i.test(attrs) ||
        /\baria-hidden\s*=\s*["']true["']/i.test(attrs)
      );
      if (isHidden) {
        skipStack.push(tag);
      }
    }

    if (pos < noComments.length && skipStack.length === 0) {
      out.push(_decodeEntities(noComments.slice(pos)));
    }
    return out.join('');
  }

  function _parseNavToc(navHtml, navZipPath, resolveHrefFn) {
    const doc = new DOMParser().parseFromString(navHtml || '', 'application/xhtml+xml');
    const cleanDoc = doc.querySelector('parsererror')
      ? new DOMParser().parseFromString(navHtml || '', 'text/html')
      : doc;

    const navs = _byLocalName(cleanDoc, 'nav');
    let tocNav = navs.find((n) => {
      const epubType = n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '';
      const role = n.getAttribute('role') || '';
      return /\btoc\b/i.test(epubType) || /\bdoc-toc\b/i.test(role);
    }) || navs[0];
    if (!tocNav) return [];

    function walkOl(olEl) {
      const items = [];
      if (!olEl) return items;
      for (const li of Array.from(olEl.children || [])) {
        if ((li.localName || li.tagName || '').toLowerCase() !== 'li') continue;
        let label = '';
        let href = '';
        let subOl = null;
        for (const child of Array.from(li.children || [])) {
          const tag = (child.localName || child.tagName || '').toLowerCase();
          if (tag === 'a' && !href) {
            href = child.getAttribute('href') || '';
            label = (child.textContent || '').replace(/\s+/g, ' ').trim();
          } else if (tag === 'span' && !label) {
            label = (child.textContent || '').replace(/\s+/g, ' ').trim();
          } else if (tag === 'ol') {
            subOl = child;
          }
        }
        const resolved = href ? resolveHrefFn(navZipPath, href) : { zipPath: '', fragment: '' };
        const subitems = subOl ? walkOl(subOl) : [];
        if (label || subitems.length > 0) {
          items.push({
            label: label || '未命名章节',
            href: resolved.zipPath ? (resolved.fragment ? `${resolved.zipPath}#${resolved.fragment}` : resolved.zipPath) : '',
            zipPath: resolved.zipPath,
            fragment: resolved.fragment,
            subitems
          });
        }
      }
      return items;
    }

    const topOl = _byLocalName(tocNav, 'ol')[0];
    return walkOl(topOl);
  }

  function _parseNcxToc(ncxXml, ncxZipPath, resolveHrefFn) {
    const doc = _parseXml(ncxXml);
    const navMap = _byLocalName(doc, 'navMap')[0];
    if (!navMap) return [];

    function walkNavPoints(parent) {
      const items = [];
      for (const child of Array.from(parent.children || [])) {
        const tag = (child.localName || child.tagName || '').toLowerCase();
        if (tag !== 'navpoint') continue;
        const navLabel = _byLocalName(child, 'navLabel')[0];
        const label = navLabel ? _firstText(navLabel, 'text') : '';
        const contentEl = Array.from(child.children || []).find((c) => (c.localName || c.tagName || '').toLowerCase() === 'content');
        const rawSrc = contentEl ? (contentEl.getAttribute('src') || '') : '';
        const resolved = rawSrc ? resolveHrefFn(ncxZipPath, rawSrc) : { zipPath: '', fragment: '' };
        const subitems = walkNavPoints(child);
        if (label || subitems.length > 0) {
          items.push({
            label: label || '未命名章节',
            href: resolved.zipPath ? (resolved.fragment ? `${resolved.zipPath}#${resolved.fragment}` : resolved.zipPath) : '',
            zipPath: resolved.zipPath,
            fragment: resolved.fragment,
            subitems
          });
        }
      }
      return items;
    }

    return walkNavPoints(navMap);
  }

  const EpubBook = {
    extractSectionPlainText,

    async open(source) {
      const zip = await EpubZip.open(source);
      const containerXml = await zip.readText('META-INF/container.xml');
      if (!containerXml) {
        zip.close();
        throw new Error('Invalid EPUB: missing META-INF/container.xml');
      }
      const containerDoc = _parseXml(containerXml);
      const rootfile = _byLocalName(containerDoc, 'rootfile')[0];
      const opfPath = EpubZip.normalizePath(rootfile?.getAttribute('full-path') || '');
      if (!opfPath) {
        zip.close();
        throw new Error('Invalid EPUB: rootfile full-path missing');
      }
      const opfXml = await zip.readText(opfPath);
      if (!opfXml) {
        zip.close();
        throw new Error('Invalid EPUB: cannot read OPF at ' + opfPath);
      }
      const opfDoc = _parseXml(opfXml);

      // 元数据解析
      const title = _firstText(opfDoc, 'title') || '';
      const author = _firstText(opfDoc, 'creator') || '';
      const language = _firstText(opfDoc, 'language') || '';
      const identifier = _firstText(opfDoc, 'identifier') || '';

      let layoutMode = 'reflowable';
      let spreadMode = '';
      let coverMetaId = '';
      for (const meta of _byLocalName(opfDoc, 'meta')) {
        const prop = (meta.getAttribute('property') || '').trim();
        const name = (meta.getAttribute('name') || '').trim();
        const content = (meta.getAttribute('content') || meta.textContent || '').trim();
        if (prop === 'rendition:layout' && content === 'pre-paginated') layoutMode = 'pre-paginated';
        if (prop === 'rendition:spread' && content) spreadMode = content;
        if (name === 'cover' && content) coverMetaId = content;
      }

      const spineEl = _byLocalName(opfDoc, 'spine')[0];
      const pageProgression = (spineEl?.getAttribute('page-progression-direction') || '').trim();

      // Manifest 索引
      const manifestById = new Map();
      const manifestByZipPath = new Map();
      let navItem = null;
      let ncxItem = null;
      let coverPropItem = null;
      let coverHeuristicItem = null;

      for (const item of _byLocalName(opfDoc, 'item')) {
        const id = item.getAttribute('id') || '';
        const href = item.getAttribute('href') || '';
        const mediaType = item.getAttribute('media-type') || '';
        const properties = item.getAttribute('properties') || '';
        const zipPath = _resolveZipPath(opfPath, href).zipPath;
        const rec = { id, href, zipPath, mediaType, properties };
        if (id) manifestById.set(id, rec);
        if (zipPath) manifestByZipPath.set(zipPath, rec);

        if (/\bnav\b/i.test(properties)) navItem = rec;
        if (mediaType === 'application/x-dtbncx+xml') ncxItem = rec;
        if (/\bcover-image\b/i.test(properties)) coverPropItem = rec;
        if (!coverHeuristicItem && mediaType.startsWith('image/') && /cover/i.test(`${id} ${href}`)) {
          coverHeuristicItem = rec;
        }
      }

      if (!ncxItem && spineEl) {
        const ncxId = spineEl.getAttribute('toc');
        if (ncxId && manifestById.has(ncxId)) ncxItem = manifestById.get(ncxId);
      }

      // Spine 列表与 t=0 CD 字节权重计算
      const spine = [];
      const spineIndexByZipPath = new Map();
      let totalWeight = 0;

      for (const ref of _byLocalName(opfDoc, 'itemref')) {
        const idref = ref.getAttribute('idref') || '';
        const linear = ref.getAttribute('linear') !== 'no';
        const mItem = manifestById.get(idref);
        if (!mItem || !mItem.zipPath) continue;
        const zipEntry = zip.entries.get(mItem.zipPath);
        const uncompSize = Math.max(128, zipEntry ? zipEntry.uncompSize : 1024);
        const index = spine.length;
        spine.push({
          index,
          idref,
          href: mItem.href,
          zipPath: mItem.zipPath,
          mediaType: mItem.mediaType,
          properties: (ref.getAttribute('properties') || mItem.properties || '').trim(),
          linear,
          uncompSize,
          byteStart: totalWeight,
          weight: uncompSize,
          unitStart: 0,
          unitCount: 0
        });
        totalWeight += uncompSize;
        if (!spineIndexByZipPath.has(mItem.zipPath)) {
          spineIndexByZipPath.set(mItem.zipPath, index);
        }
      }

      function _matchExistingZipPath(candidate) {
        if (!candidate) return '';
        const decoded = _tryDecodeUriComponent(candidate);
        for (const cand of decoded !== candidate ? [candidate, decoded] : [candidate]) {
          if (spineIndexByZipPath.has(cand) || manifestByZipPath.has(cand) || zip.has(cand)) {
            return cand;
          }
        }
        return '';
      }

      function resolveHref(baseZipPath, rawHref) {
        const str = String(rawHref || '').trim();
        const hashIdx = str.indexOf('#');
        const pathPart = (hashIdx >= 0 ? str.slice(0, hashIdx) : str).split('?')[0];

        const rel = _resolveZipPath(baseZipPath || opfPath, rawHref);
        const relHit = _matchExistingZipPath(rel.zipPath);
        if (relHit) {
          return {
            zipPath: relHit,
            fragment: rel.fragment,
            spineIndex: spineIndexByZipPath.has(relHit) ? spineIndexByZipPath.get(relHit) : -1
          };
        }

        if (pathPart) {
          const direct = EpubZip.normalizePath(pathPart.startsWith('/') ? pathPart.slice(1) : pathPart);
          const directHit = _matchExistingZipPath(direct);
          if (directHit) {
            return {
              zipPath: directHit,
              fragment: rel.fragment,
              spineIndex: spineIndexByZipPath.has(directHit) ? spineIndexByZipPath.get(directHit) : -1
            };
          }

          if (opfPath) {
            const opfRel = _resolveZipPath(opfPath, rawHref);
            const opfHit = _matchExistingZipPath(opfRel.zipPath);
            if (opfHit) {
              return {
                zipPath: opfHit,
                fragment: rel.fragment,
                spineIndex: spineIndexByZipPath.has(opfHit) ? spineIndexByZipPath.get(opfHit) : -1
              };
            }
          }
        }

        return { zipPath: rel.zipPath, fragment: rel.fragment, spineIndex: -1 };
      }

      // TOC 解析（EPUB3 NAV 优先，回退 EPUB2 NCX）
      let toc = [];
      if (navItem && navItem.zipPath) {
        const navHtml = await zip.readText(navItem.zipPath);
        toc = _parseNavToc(navHtml, navItem.zipPath, resolveHref);
      }
      if (toc.length === 0 && ncxItem && ncxItem.zipPath) {
        const ncxXml = await zip.readText(ncxItem.zipPath);
        toc = _parseNcxToc(ncxXml, ncxItem.zipPath, resolveHref);
      }

      const tocByZipPath = new Map();
      (function indexToc(items) {
        for (const it of items) {
          if (it.zipPath && !tocByZipPath.has(it.zipPath)) tocByZipPath.set(it.zipPath, it);
          if (it.subitems && it.subitems.length) indexToc(it.subitems);
        }
      })(toc);

      // 缓存与资源生命周期
      const sectionHtmlCache = new Map();
      const blobUrls = new Map();
      let metricsResult = null;
      let metricsPromise = null;
      let destroyed = false;

      // 检测竖排（vertical-rl）：检查 OPF 或首章内联/引用样式
      let writingMode = 'horizontal-tb';
      if (pageProgression === 'rtl') {
        writingMode = 'vertical-rl';
      }

      async function getSectionRawHtml(s) {
        if (destroyed || s < 0 || s >= spine.length) return '';
        const item = spine[s];
        if (sectionHtmlCache.has(s)) {
          const cached = sectionHtmlCache.get(s);
          sectionHtmlCache.delete(s);
          sectionHtmlCache.set(s, cached);
          return cached;
        }
        const text = await zip.readText(item.zipPath);
        if (sectionHtmlCache.size >= SECTION_CACHE_LIMIT) {
          const oldestKey = sectionHtmlCache.keys().next().value;
          sectionHtmlCache.delete(oldestKey);
        }
        sectionHtmlCache.set(s, text);
        return text;
      }

      async function getAssetBlobUrl(zipPath) {
        if (destroyed || !zipPath) return '';
        const norm = EpubZip.normalizePath(zipPath);
        if (blobUrls.has(norm)) return blobUrls.get(norm);
        const manifestMeta = manifestByZipPath.get(norm);
        const mime = manifestMeta?.mediaType || _guessMime(norm);
        const blob = await zip.readBlob(norm, mime);
        if (!blob || destroyed) return '';
        const url = URL.createObjectURL(blob);
        blobUrls.set(norm, url);
        return url;
      }

      async function getRewrittenCss(cssPath, seenSet = new Set()) {
        if (destroyed || !cssPath) return '';
        const norm = EpubZip.normalizePath(cssPath);
        if (seenSet.has(norm)) return '';
        seenSet.add(norm);

        let cssText = await zip.readText(norm);
        if (!cssText) return '';

        // 递归展开 @import（防循环依赖）
        const importRe = /@import\s+(?:url\((['"]?)([^)'"]+)\1\)|(['"])([^'"]+)\3)\s*([^;]*);/gi;
        const imports = [...cssText.matchAll(importRe)];
        for (const m of imports) {
          const rawTarget = m[2] || m[4] || '';
          if (!rawTarget || /^(data:|blob:|https?:)/i.test(rawTarget)) continue;
          const targetPath = _resolveZipPath(norm, rawTarget).zipPath;
          const importedCss = await getRewrittenCss(targetPath, seenSet);
          const media = (m[5] || '').trim();
          const replacement = media && importedCss ? `@media ${media} {\n${importedCss}\n}` : importedCss;
          cssText = cssText.replace(m[0], replacement);
        }

        // 改写 url(...)
        const urlRe = /url\((['"]?)([^)'"]+)\1\)/gi;
        const matches = [...cssText.matchAll(urlRe)];
        for (const m of matches) {
          const rawRef = (m[2] || '').trim();
          if (!rawRef || /^(data:|blob:|https?:|#)/i.test(rawRef)) continue;
          const assetPath = _resolveZipPath(norm, rawRef).zipPath;
          const blobUrl = await getAssetBlobUrl(assetPath);
          if (blobUrl) cssText = cssText.replace(m[0], `url("${blobUrl}")`);
        }

        return cssText;
      }

      async function getCoverBlob() {
        if (destroyed) return null;
        // 1. manifest properties="cover-image"
        if (coverPropItem) {
          const b = await zip.readBlob(coverPropItem.zipPath, coverPropItem.mediaType || _guessMime(coverPropItem.zipPath));
          if (b) return b;
        }
        // 2. <meta name="cover" content="id">
        if (coverMetaId && manifestById.has(coverMetaId)) {
          const m = manifestById.get(coverMetaId);
          if (m.mediaType.startsWith('image/')) {
            const b = await zip.readBlob(m.zipPath, m.mediaType);
            if (b) return b;
          }
        }
        // 3. id/href 包含 cover 的图片
        if (coverHeuristicItem) {
          const b = await zip.readBlob(coverHeuristicItem.zipPath, coverHeuristicItem.mediaType);
          if (b) return b;
        }
        // 4. 首章首张 img / image
        if (spine.length > 0) {
          const firstHtml = await getSectionRawHtml(0);
          const firstDoc = _parseXml(firstHtml);
          const img = firstDoc.querySelector('img[src], image[href], image');
          const rawSrc = img ? (img.getAttribute('src') || img.getAttribute('href') || img.getAttribute('xlink:href') || '') : '';
          if (rawSrc && !/^(data:|blob:|https?:)/i.test(rawSrc)) {
            const resPath = _resolveZipPath(spine[0].zipPath, rawSrc).zipPath;
            const b = await zip.readBlob(resPath, _guessMime(resPath));
            if (b) return b;
          }
        }
        return null;
      }

      function progressFromAnchor(s, o = 0, chapterLen = 0) {
        if (!spine.length) return 0;
        const idx = Math.max(0, Math.min(spine.length - 1, Number(s) || 0));
        const item = spine[idx];
        const useUnits = metricsResult && metricsResult.totalUnits > 0;
        const denom = useUnits ? metricsResult.totalUnits : totalWeight;
        if (denom <= 0) return 0;
        const start = useUnits ? item.unitStart : item.byteStart;
        const span = useUnits ? item.unitCount : item.weight;
        const ratio = chapterLen > 0 ? Math.max(0, Math.min(1, o / chapterLen)) : 0;
        return Math.max(0, Math.min(1, (start + span * ratio) / denom));
      }

      function anchorFromProgress(pct) {
        if (!spine.length) return { s: 0, ratio: 0 };
        const clamped = Math.max(0, Math.min(1, Number(pct) || 0));
        const useUnits = metricsResult && metricsResult.totalUnits > 0;
        const denom = useUnits ? metricsResult.totalUnits : totalWeight;
        if (denom <= 0) return { s: 0, ratio: 0 };
        const target = clamped * denom;
        for (let i = 0; i < spine.length; i++) {
          const item = spine[i];
          const start = useUnits ? item.unitStart : item.byteStart;
          const span = useUnits ? item.unitCount : item.weight;
          if (target <= start + span || i === spine.length - 1) {
            const ratio = span > 0 ? Math.max(0, Math.min(1, (target - start) / span)) : 0;
            return { s: i, ratio };
          }
        }
        return { s: spine.length - 1, ratio: 1 };
      }

      async function ensureMetricsAndCorpus() {
        if (metricsResult) return metricsResult;
        if (metricsPromise) return metricsPromise;

        metricsPromise = (async () => {
          const corpus = [];
          const chapterUnits = [];
          let totalUnits = 0;
          let lastYield = typeof performance !== 'undefined' ? performance.now() : Date.now();

          for (let i = 0; i < spine.length; i++) {
            if (destroyed) return null;
            const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
            if (now - lastYield >= SCAN_FRAME_BUDGET_MS) {
              await new Promise((r) => setTimeout(r, 0));
              lastYield = typeof performance !== 'undefined' ? performance.now() : Date.now();
              if (destroyed) return null;
            }
            const rawHtml = await getSectionRawHtml(i);
            const text = extractSectionPlainText(rawHtml);
            const units = typeof Utils !== 'undefined' && typeof Utils.countReadingUnits === 'function'
              ? Utils.countReadingUnits(text)
              : text.length;
            spine[i].unitStart = totalUnits;
            spine[i].unitCount = units;
            totalUnits += units;
            chapterUnits.push(units);
            corpus.push({
              spineIndex: i,
              href: spine[i].zipPath,
              text,
              lower: text.toLowerCase()
            });
          }

          metricsResult = { totalUnits, chapterUnits, corpus };
          return metricsResult;
        })();

        return metricsPromise;
      }

      // 异步检测 CSS 或首章内联样式是否包含 vertical-rl
      if (writingMode === 'horizontal-tb' && spine.length > 0) {
        for (const item of manifestByZipPath.values()) {
          if (item.mediaType === 'text/css') {
            const cssSample = await zip.readText(item.zipPath);
            if (/writing-mode\s*:\s*vertical-rl/i.test(cssSample)) {
              writingMode = 'vertical-rl';
              break;
            }
          }
        }
        if (writingMode === 'horizontal-tb') {
          const firstHtmlSample = await getSectionRawHtml(0);
          if (/writing-mode\s*:\s*vertical-rl/i.test(firstHtmlSample)) {
            writingMode = 'vertical-rl';
          }
        }
      }

      return {
        metadata: {
          title,
          author,
          language,
          identifier,
          layout: layoutMode,
          spread: spreadMode,
          writingMode
        },
        opfPath,
        spine,
        toc,
        tocByZipPath,
        blobUrls,
        resolveHref,
        getCoverBlob,
        getSectionRawHtml,
        getAssetBlobUrl,
        getRewrittenCss,
        progressFromAnchor,
        anchorFromProgress,
        ensureMetricsAndCorpus,
        destroy() {
          destroyed = true;
          for (const url of blobUrls.values()) {
            try {
              URL.revokeObjectURL(url);
            } catch (err) {
              console.warn('[EpubBook] revokeObjectURL failed:', err);
            }
          }
          blobUrls.clear();
          sectionHtmlCache.clear();
          zip.close();
        }
      };
    }
  };

  window.EpubBook = EpubBook;
})();
