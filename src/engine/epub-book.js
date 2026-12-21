/**
 * src/engine/epub-book.js
 * 零依赖 EPUB2/3 包解析器：OPF/NAV/NCX、4 级封面、懒资源/CSS 改写、CD 字节权重即时进度、单遍语料扫描。
 */
(function () {
  'use strict';

  const SECTION_CACHE_LIMIT = 16;
  const SCAN_FRAME_BUDGET_MS = 16;
  const SKIP_TAGS = new Set(['head', 'script', 'style', 'noscript', 'template', 'rt', 'rp']);
  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
  ]);
  const NAMED_ENTITIES = Object.freeze({
    nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
    lt: '<', gt: '>', quot: '"', apos: "'", amp: '&',
    mdash: '\u2014', ndash: '\u2013', hellip: '\u2026',
    lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
    copy: '\u00A9', reg: '\u00AE', trade: '\u2122',
    times: '\u00D7', divide: '\u00F7', middot: '\u00B7', bull: '\u2022',
    laquo: '\u00AB', raquo: '\u00BB',
    eacute: '\u00E9', egrave: '\u00E8', ecirc: '\u00EA', agrave: '\u00E0',
    uuml: '\u00FC', ouml: '\u00F6', ccedil: '\u00E7', ntilde: '\u00F1',
    euro: '\u20AC', pound: '\u00A3', yen: '\u00A5', cent: '\u00A2',
    deg: '\u00B0', plusmn: '\u00B1', sect: '\u00A7', para: '\u00B6',
    iexcl: '\u00A1', iquest: '\u00BF'
  });

  function _guessMime(path) {
    const ext = String(path || '').split('.').pop().toLowerCase();
    const map = {
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
      gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
      css: 'text/css', xhtml: 'application/xhtml+xml', html: 'text/html',
      mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav',
      mp4: 'video/mp4', webm: 'video/webm',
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

  function _expandHtmlFallback(rawText) {
    const str = String(rawText || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    return typeof Utils !== 'undefined' && typeof Utils.expandSelfClosingNonVoidTags === 'function'
      ? Utils.expandSelfClosingNonVoidTags(str)
      : str;
  }

  function _parseXml(xmlText) {
    const parser = new DOMParser();
    let doc = parser.parseFromString(xmlText || '', 'application/xml');
    if (doc.querySelector('parsererror')) {
      doc = parser.parseFromString(_expandHtmlFallback(xmlText), 'text/html');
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

  const NAMED_ENTITY_RE = new RegExp(`&(?:(${Object.keys(NAMED_ENTITIES).join('|')})|#(\\d+)|#x([0-9a-fA-F]+));`, 'g');

  function _decodeEntities(str) {
    return str.replace(NAMED_ENTITY_RE, (full, named, dec, hex) => {
      if (named) return NAMED_ENTITIES[named];
      const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      return (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) ? String.fromCodePoint(cp) : full;
    });
  }

  /**
   * 无 DOM 单遍流式扫描原始 XHTML 提取正文（与 EpubAnchor.buildTextIndex 同源：跳过 head/script/style/noscript/template/rt/rp 及 hidden/aria-hidden="true"）。
   */
  function extractSectionPlainText(xhtml) {
    if (!xhtml || typeof xhtml !== 'string') return '';
    const cleaned = xhtml
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<\?[\s\S]*?\?>/g, '')
      .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
      .replace(/<![a-zA-Z][\s\S]*?>/g, '');
    const skipStack = [];
    const out = [];
    let pos = 0;
    const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*?)(\/?)>/g;
    let m;

    while ((m = tagRe.exec(cleaned)) !== null) {
      if (m.index > pos && skipStack.length === 0) {
        out.push(_decodeEntities(cleaned.slice(pos, m.index)));
      }
      pos = tagRe.lastIndex;

      const isClose = m[1] === '/';
      const rawTag = m[2].toLowerCase();
      const tag = rawTag.includes(':') ? rawTag.split(':').pop() : rawTag;
      const attrs = m[3] || '';
      const selfClose = m[4] === '/' || VOID_TAGS.has(tag);

      if (isClose) {
        if (skipStack.length > 0) {
          const matchIdx = skipStack.lastIndexOf(tag);
          if (matchIdx >= 0) skipStack.length = matchIdx;
        }
        continue;
      }

      if (skipStack.length > 0) {
        if (!selfClose) skipStack.push(tag);
        continue;
      }

      const attrsWithoutQuotes = attrs.replace(/"[^"]*"|'[^']*'/g, '');
      const isHidden = !selfClose && (
        SKIP_TAGS.has(tag) ||
        /(?:^|\s)hidden(?:\s*=|\s|$)/i.test(attrsWithoutQuotes) ||
        /\baria-hidden\s*=\s*["']true["']/i.test(attrs)
      );
      if (isHidden) {
        skipStack.push(tag);
      }
    }

    if (pos < cleaned.length && skipStack.length === 0) {
      out.push(_decodeEntities(cleaned.slice(pos)));
    }
    return out.join('');
  }

  function _parseNavToc(navHtml, navZipPath, resolveHrefFn) {
    const doc = new DOMParser().parseFromString(navHtml || '', 'application/xhtml+xml');
    const cleanDoc = doc.querySelector('parsererror')
      ? new DOMParser().parseFromString(_expandHtmlFallback(navHtml), 'text/html')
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
        if (!href) {
          const nestedA = _byLocalName(li, 'a').find((a) => {
            const pOl = _byLocalName(li, 'ol')[0];
            return !pOl || !Array.from(pOl.children || []).some((subLi) => _byLocalName(subLi, 'a').includes(a));
          });
          if (nestedA) {
            href = nestedA.getAttribute('href') || '';
            if (!label) label = (nestedA.textContent || '').replace(/\s+/g, ' ').trim();
          }
        }
        if (!label) {
          const nestedSpan = _byLocalName(li, 'span')[0];
          if (nestedSpan) label = (nestedSpan.textContent || '').replace(/\s+/g, ' ').trim();
        }
        if (!subOl) subOl = _byLocalName(li, 'ol')[0] || null;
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

  const DECOMPRESS_CONCURRENCY = 5;

  async function _mapWithConcurrency(count, limit, worker, isCancelled) {
    const results = new Array(count);
    const workers = Math.max(1, Math.min(limit, count));
    let nextIdx = 0;
    let lastYield = typeof performance !== 'undefined' ? performance.now() : Date.now();

    async function runWorker() {
      while (true) {
        if (isCancelled && isCancelled()) return;
        const i = nextIdx++;
        if (i >= count) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - lastYield >= SCAN_FRAME_BUDGET_MS) {
          lastYield = now;
          await new Promise((r) => setTimeout(r, 0));
          if (isCancelled && isCancelled()) return;
        }
        results[i] = await worker(i);
      }
    }

    await Promise.all(Array.from({ length: workers }, () => runWorker()));
    return (isCancelled && isCancelled()) ? null : results;
  }

  const EpubBook = {
    extractSectionPlainText,

    async open(source, cachedMeta = null) {
      const STRUCTURE_SNAPSHOT_VERSION = 1;
      const snap = cachedMeta && cachedMeta.structureSnapshot && typeof cachedMeta.structureSnapshot === 'object'
        ? cachedMeta.structureSnapshot
        : null;
      const snapHashOk = !snap || !cachedMeta.contentHash || !snap.contentHash || snap.contentHash === cachedMeta.contentHash;
      const canUseSnapshot = Boolean(
        snap &&
        snap.schemaVersion === STRUCTURE_SNAPSHOT_VERSION &&
        snapHashOk &&
        Array.isArray(snap.zipEntries) && snap.zipEntries.length > 0 &&
        Array.isArray(snap.spine) && snap.spine.length > 0 &&
        typeof snap.opfPath === 'string' && snap.opfPath.length > 0
      );

      let zip;
      let opfPath = '';
      let title = '';
      let author = '';
      let language = '';
      let identifier = '';
      let layoutMode = 'reflowable';
      let spreadMode = '';
      let coverMetaId = '';
      let guideCoverHref = '';
      let pageProgression = '';
      const manifestById = new Map();
      const manifestByZipPath = new Map();
      const manifestByLower = new Map();
      let navItem = null;
      let ncxItem = null;
      let coverPropItem = null;
      let coverHeuristicItem = null;
      const spine = [];
      const spineIndexByZipPath = new Map();
      const spineIndexByLower = new Map();
      let totalWeight = 0;
      let hydratedFromSnapshot = false;

      if (canUseSnapshot) {
        zip = await EpubZip.open(source, snap.zipEntries);
        opfPath = snap.opfPath;
        title = snap.title || '';
        author = snap.author || '';
        language = snap.language || '';
        identifier = snap.identifier || '';
        layoutMode = snap.layoutMode || 'reflowable';
        spreadMode = snap.spreadMode || '';
        coverMetaId = snap.coverMetaId || '';
        guideCoverHref = snap.guideCoverHref || '';
        pageProgression = snap.pageProgression || '';
        if (Array.isArray(snap.manifest)) {
          for (const m of snap.manifest) {
            if (!m || !m.zipPath) continue;
            manifestById.set(m.id, m);
            manifestByZipPath.set(m.zipPath, m);
            manifestByLower.set(m.zipPath.toLowerCase(), m);
          }
        }
        if (snap.coverPropZipPath) coverPropItem = manifestByZipPath.get(snap.coverPropZipPath) || null;
        if (snap.coverHeuristicZipPath) coverHeuristicItem = manifestByZipPath.get(snap.coverHeuristicZipPath) || null;
        for (let i = 0; i < snap.spine.length; i++) {
          const sp = snap.spine[i];
          const w = Number.isFinite(sp.weight) && sp.weight > 0 ? sp.weight : 1024;
          const item = {
            index: i,
            idref: sp.idref || '',
            href: sp.href || '',
            zipPath: sp.zipPath,
            mediaType: sp.mediaType || 'application/xhtml+xml',
            properties: sp.properties || '',
            linear: sp.linear !== false,
            uncompSize: w,
            byteStart: totalWeight,
            weight: w,
            unitStart: 0,
            unitCount: 0
          };
          totalWeight += w;
          spine.push(item);
          if (!spineIndexByZipPath.has(item.zipPath)) {
            spineIndexByZipPath.set(item.zipPath, i);
            spineIndexByLower.set(item.zipPath.toLowerCase(), i);
          }
        }
        hydratedFromSnapshot = true;
      } else {
      zip = await EpubZip.open(source);
      const containerXml = await zip.readText('META-INF/container.xml');
      if (!containerXml) {
        zip.close();
        throw new Error('Invalid EPUB: missing META-INF/container.xml');
      }
      const containerDoc = _parseXml(containerXml);
      const rootfile = _byLocalName(containerDoc, 'rootfile')[0];
      opfPath = EpubZip.normalizePath(rootfile?.getAttribute('full-path') || '');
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
      title = _firstText(opfDoc, 'title') || '';
      author = _firstText(opfDoc, 'creator') || '';
      language = _firstText(opfDoc, 'language') || '';
      identifier = _firstText(opfDoc, 'identifier') || '';




      for (const meta of _byLocalName(opfDoc, 'meta')) {
        const prop = (meta.getAttribute('property') || '').trim();
        const name = (meta.getAttribute('name') || '').trim();
        const content = (meta.getAttribute('content') || meta.textContent || '').trim();
        if (prop === 'rendition:layout' && content === 'pre-paginated') layoutMode = 'pre-paginated';
        if (prop === 'rendition:spread' && content) spreadMode = content;
        if (name === 'cover' && content) coverMetaId = content;
      }

      const spineEl = _byLocalName(opfDoc, 'spine')[0];
      pageProgression = (spineEl?.getAttribute('page-progression-direction') || '').trim();

      // Manifest 索引








      for (const item of _byLocalName(opfDoc, 'item')) {
        const id = item.getAttribute('id') || '';
        const href = item.getAttribute('href') || '';
        const mediaType = item.getAttribute('media-type') || '';
        const properties = item.getAttribute('properties') || '';
        const rawZipPath = _resolveZipPath(opfPath, href).zipPath;
        const canonical = rawZipPath && typeof zip.resolveCanonicalPath === 'function'
          ? (zip.resolveCanonicalPath(rawZipPath) || rawZipPath)
          : rawZipPath;
        const zipPath = canonical;
        const rec = { id, href, zipPath, mediaType, properties };
        if (id) manifestById.set(id, rec);
        if (zipPath) {
          manifestByZipPath.set(zipPath, rec);
          manifestByLower.set(zipPath.toLowerCase(), rec);
        }

        if (/\bnav\b/i.test(properties)) navItem = rec;
        if (mediaType === 'application/x-dtbncx+xml') ncxItem = rec;
        if (/\bcover-image\b/i.test(properties)) coverPropItem = rec;
        if (!coverHeuristicItem && mediaType.startsWith('image/') && /cover/i.test(`${id} ${href}`)) {
          coverHeuristicItem = rec;
        }
      }

      // OPF2 <guide><reference type="cover" href="..."> 回退
      guideCoverHref = '';
      for (const ref of _byLocalName(opfDoc, 'reference')) {
        const refType = (ref.getAttribute('type') || '').trim().toLowerCase();
        if (refType === 'cover') {
          guideCoverHref = (ref.getAttribute('href') || '').trim();
          if (guideCoverHref) break;
        }
      }

      if (!ncxItem && spineEl) {
        const ncxId = spineEl.getAttribute('toc');
        if (ncxId && manifestById.has(ncxId)) ncxItem = manifestById.get(ncxId);
      }

      // Spine 列表与 t=0 CD 字节权重计算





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
          spineIndexByLower.set(mItem.zipPath.toLowerCase(), index);
        }
      }

      if (spine.length === 0) {
        zip.close();
        throw new Error('EPUB has no readable chapters in spine');
      }

      }

      function _matchExistingZipPath(candidate) {
        if (!candidate) return '';
        const decoded = _tryDecodeUriComponent(candidate);
        const candidates = decoded !== candidate ? [candidate, decoded] : [candidate];
        for (const cand of candidates) {
          if (spineIndexByZipPath.has(cand) || manifestByZipPath.has(cand)) return cand;
          const low = cand.toLowerCase();
          if (spineIndexByLower.has(low)) return spine[spineIndexByLower.get(low)].zipPath;
          if (manifestByLower.has(low)) return manifestByLower.get(low).zipPath;
        }
        for (const cand of candidates) {
          if (typeof zip.resolveCanonicalPath === 'function') {
            const canonical = zip.resolveCanonicalPath(cand);
            if (canonical) return canonical;
          } else if (zip.has(cand)) {
            return cand;
          }
        }
        return '';
      }

      function _getSpineIndex(zipPath) {
        if (!zipPath) return -1;
        if (spineIndexByZipPath.has(zipPath)) return spineIndexByZipPath.get(zipPath);
        const low = zipPath.toLowerCase();
        return spineIndexByLower.has(low) ? spineIndexByLower.get(low) : -1;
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
            spineIndex: _getSpineIndex(relHit)
          };
        }

        if (pathPart) {
          const direct = EpubZip.normalizePath(pathPart.startsWith('/') ? pathPart.slice(1) : pathPart);
          const directHit = _matchExistingZipPath(direct);
          if (directHit) {
            return {
              zipPath: directHit,
              fragment: rel.fragment,
              spineIndex: _getSpineIndex(directHit)
            };
          }

          if (opfPath) {
            const opfRel = _resolveZipPath(opfPath, rawHref);
            const opfHit = _matchExistingZipPath(opfRel.zipPath);
            if (opfHit) {
              return {
                zipPath: opfHit,
                fragment: rel.fragment,
                spineIndex: _getSpineIndex(opfHit)
              };
            }
          }
        }

        return { zipPath: rel.zipPath, fragment: rel.fragment, spineIndex: -1 };
      }

      // TOC 解析（EPUB3 NAV 优先，回退 EPUB2 NCX；快照命中时直接复用）
      let toc = hydratedFromSnapshot && Array.isArray(snap.toc) ? snap.toc : [];
      if (!hydratedFromSnapshot) {
        if (navItem && navItem.zipPath) {
          const navHtml = await zip.readText(navItem.zipPath);
          toc = _parseNavToc(navHtml, navItem.zipPath, resolveHref);
        }
        if (toc.length === 0 && ncxItem && ncxItem.zipPath) {
          const ncxXml = await zip.readText(ncxItem.zipPath);
          toc = _parseNcxToc(ncxXml, ncxItem.zipPath, resolveHref);
        }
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
      const blobUrlMeta = new Map();
      let blobAccessSeq = 0;
      const pendingBlobUrls = new Map();
      const PINNED_ASSET_RE = /\.(?:css|woff2?|ttf|otf|eot)$/i;
      const rewrittenCssCache = new Map();
      const pendingCssMap = new Map();
      let unitsResult = null;
      let unitsPromise = null;
      let corpusResult = null;
      let corpusPromise = null;
      let destroyed = false;

      function _hasRootVerticalWritingMode(cssText) {
        if (!cssText || !/writing-mode\s*:\s*vertical-rl/i.test(cssText)) return false;
        const stripped = String(cssText).replace(/\/\*[\s\S]*?\*\//g, '');
        return /(?:^|[},;<>])\s*(?:html|body|:root)(?:[^{]*)\{[^}]*writing-mode\s*:\s*vertical-rl/i.test(stripped);
      }

      // 检测竖排（vertical-rl）：阿拉伯/希伯来/波斯等横排 RTL 语种不强行旋转为竖排
      const direction = pageProgression === 'rtl' ? 'rtl' : 'ltr';
      const isHorizontalRtlLang = /^(?:ar|he|iw|fa|ur|ps|sd|yi)\b/i.test(String(language || '').trim());
      let writingMode = (hydratedFromSnapshot && (snap.writingMode === 'vertical-rl' || snap.writingMode === 'horizontal-tb'))
        ? snap.writingMode
        : (pageProgression === 'rtl' && !isHorizontalRtlLang ? 'vertical-rl' : 'horizontal-tb');

      async function getSectionPlainText(s) {
        if (destroyed || s < 0 || s >= spine.length) return '';
        const rawHtml = sectionHtmlCache.has(s)
          ? sectionHtmlCache.get(s)
          : await zip.readText(spine[s].zipPath);
        return extractSectionPlainText(rawHtml);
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

      async function getAssetBlobUrl(zipPath, opts = null) {
        if (destroyed || !zipPath) return '';
        const shouldPin = Boolean(opts && opts.pinned);
        const norm = (typeof zip.resolveCanonicalPath === 'function' ? zip.resolveCanonicalPath(zipPath) : '') ||
          EpubZip.normalizePath(zipPath);
        if (blobUrls.has(norm)) {
          const meta = blobUrlMeta.get(norm);
          if (meta) {
            meta.lastUsed = ++blobAccessSeq;
            if (shouldPin) meta.pinned = true;
          }
          return blobUrls.get(norm);
        }
        if (pendingBlobUrls.has(norm)) {
          const url = await pendingBlobUrls.get(norm);
          if (shouldPin) {
            const meta = blobUrlMeta.get(norm);
            if (meta) meta.pinned = true;
          }
          return url;
        }

        const task = (async () => {
          const manifestMeta = manifestByZipPath.get(norm) || manifestByLower.get(norm.toLowerCase());
          const mime = manifestMeta?.mediaType || _guessMime(norm);
          const blob = await zip.readBlob(norm, mime);
          if (!blob || destroyed) return '';
          if (blobUrls.has(norm)) {
            const meta = blobUrlMeta.get(norm);
            if (meta) {
              meta.lastUsed = ++blobAccessSeq;
              if (shouldPin) meta.pinned = true;
            }
            return blobUrls.get(norm);
          }
          const url = URL.createObjectURL(blob);
          if (destroyed) {
            try { URL.revokeObjectURL(url); } catch (err) { console.warn('[EpubBook] revokeObjectURL on destroyed failed:', err); }
            return '';
          }
          blobUrls.set(norm, url);
          blobUrlMeta.set(norm, {
            url,
            bytes: Number.isFinite(blob.size) ? blob.size : 0,
            pinned: shouldPin || PINNED_ASSET_RE.test(norm) || /^font\//i.test(mime) || mime === 'text/css',
            lastUsed: ++blobAccessSeq
          });
          return url;
        })().finally(() => {
          if (pendingBlobUrls.get(norm) === task) pendingBlobUrls.delete(norm);
        });

        pendingBlobUrls.set(norm, task);
        return task;
      }

      async function rewriteCssText(cssText, basePath, seenSet = new Set()) {
        if (destroyed || !cssText) return '';
        const comments = [];
        let result = String(cssText).replace(/\/\*[\s\S]*?\*\//g, (c) => {
          const idx = comments.length;
          comments.push(c);
          return `/*__CSS_CMT_${idx}__*/`;
        });
        const isRemoteUrl = (ref) => (
          typeof Utils !== 'undefined' && typeof Utils.isRemoteResourceUrl === 'function'
            ? Utils.isRemoteResourceUrl(ref)
            : /^(?:(?:https?|ftp|wss?):|\/\/)/i.test(String(ref || '').trim())
        );

        // 递归展开 @import（防循环依赖，跳过已屏蔽注释，并主动剥离远程 @import）
        const importRe = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)|"([^"]+)"|'([^']+)')\s*([^;]*);/gi;
        const imports = [...result.matchAll(importRe)];
        for (const m of imports) {
          const rawTarget = (m[1] || m[2] || m[3] || m[4] || m[5] || '').trim();
          if (!rawTarget) continue;
          if (isRemoteUrl(rawTarget)) {
            result = result.replace(m[0], '');
            continue;
          }
          if (/^(data:|blob:)/i.test(rawTarget)) continue;
          const targetPath = resolveHref(basePath, rawTarget).zipPath;
          const importedCss = await getRewrittenCss(targetPath, seenSet);
          if (destroyed) return '';
          const media = (m[6] || '').trim();
          const replacement = media && importedCss ? `@media ${media} {\n${importedCss}\n}` : importedCss;
          result = result.replace(m[0], () => replacement);
        }

        // 改写 url(...)（支持引号内括号如 fig (1).png，并保留外部片段 #id；跳过远程链接交由后置剥离）
        const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)/gi;
        const matches = [...result.matchAll(urlRe)];
        for (const m of matches) {
          const rawRef = (m[1] || m[2] || m[3] || '').trim();
          if (!rawRef || /^(data:|blob:|#)/i.test(rawRef) || isRemoteUrl(rawRef)) continue;
          const resolvedRef = resolveHref(basePath, rawRef);
          const blobUrl = await getAssetBlobUrl(resolvedRef.zipPath, { pinned: true });
          if (destroyed) return '';
          if (blobUrl) {
            const outUrl = resolvedRef.fragment ? `${blobUrl}#${resolvedRef.fragment}` : blobUrl;
            result = result.replace(m[0], () => `url("${outUrl}")`);
          }
        }

        const restored = result.replace(/\/\*__CSS_CMT_(\d+)__\*\//g, (_, idxStr) => comments[Number(idxStr)] || '');
        if (typeof Utils !== 'undefined' && typeof Utils.stripRemoteCssResources === 'function') {
          return Utils.stripRemoteCssResources(restored);
        }
        return restored;
      }

      async function getRewrittenCss(cssPath, seenSet = null) {
        if (destroyed || !cssPath) return '';
        const norm = (typeof zip.resolveCanonicalPath === 'function' ? zip.resolveCanonicalPath(cssPath) : '') ||
          EpubZip.normalizePath(cssPath);
        const isTopLevel = !seenSet;
        if (isTopLevel) {
          if (rewrittenCssCache.has(norm)) return rewrittenCssCache.get(norm);
          if (pendingCssMap.has(norm)) return pendingCssMap.get(norm);
        }
        const activeSeen = seenSet || new Set();
        if (activeSeen.has(norm)) return '';
        activeSeen.add(norm);

        const run = (async () => {
          const cssText = await zip.readText(norm);
          if (!cssText || destroyed) return '';
          const rewritten = await rewriteCssText(cssText, norm, activeSeen);
          if (isTopLevel && !destroyed) rewrittenCssCache.set(norm, rewritten);
          return rewritten;
        })().finally(() => {
          if (isTopLevel && pendingCssMap.get(norm) === run) pendingCssMap.delete(norm);
        });

        if (isTopLevel) pendingCssMap.set(norm, run);
        return run;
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
        // 3.5. OPF2 <guide><reference type="cover" href="...">
        if (guideCoverHref) {
          const guideRes = resolveHref(opfPath, guideCoverHref);
          const guideMeta = guideRes.zipPath
            ? (manifestByZipPath.get(guideRes.zipPath) || manifestByLower.get(guideRes.zipPath.toLowerCase()))
            : null;
          if (guideRes.zipPath) {
            const mime = guideMeta?.mediaType || _guessMime(guideRes.zipPath);
            if (mime.startsWith('image/')) {
              const b = await zip.readBlob(guideRes.zipPath, mime);
              if (b) return b;
            } else {
              const coverHtml = await zip.readText(guideRes.zipPath);
              if (coverHtml) {
                const coverDoc = _parseXml(coverHtml);
                const img = coverDoc.querySelector('img[src], image[href], image');
                const rawSrc = img ? (img.getAttribute('src') || img.getAttribute('href') || img.getAttribute('xlink:href') || '') : '';
                if (rawSrc && !(Utils.isRemoteResourceUrl(rawSrc) || /^(data:|blob:)/i.test(rawSrc))) {
                  const resPath = resolveHref(guideRes.zipPath, rawSrc).zipPath;
                  const b = await zip.readBlob(resPath, _guessMime(resPath));
                  if (b) return b;
                }
              }
            }
          }
        }
        // 4. 首章首张 img / image
        if (spine.length > 0) {
          const firstHtml = await getSectionRawHtml(0);
          const firstDoc = _parseXml(firstHtml);
          const img = firstDoc.querySelector('img[src], image[href], image');
          const rawSrc = img ? (img.getAttribute('src') || img.getAttribute('href') || img.getAttribute('xlink:href') || '') : '';
          if (rawSrc && !(Utils.isRemoteResourceUrl(rawSrc) || /^(data:|blob:)/i.test(rawSrc))) {
            const resPath = resolveHref(spine[0].zipPath, rawSrc).zipPath;
            const b = await zip.readBlob(resPath, _guessMime(resPath));
            if (b) return b;
          }
        }
        return null;
      }

      function hydrateCachedUnits(chapterUnits) {
        if (!Array.isArray(chapterUnits) || chapterUnits.length !== spine.length || spine.length === 0) {
          return false;
        }
        let totalUnits = 0;
        const normalized = new Array(spine.length);
        for (let i = 0; i < spine.length; i++) {
          const u = Number.isFinite(chapterUnits[i]) && chapterUnits[i] >= 0 ? Math.floor(chapterUnits[i]) : 0;
          spine[i].unitStart = totalUnits;
          spine[i].unitCount = u;
          totalUnits += u;
          normalized[i] = u;
        }
        unitsResult = { totalUnits, chapterUnits: normalized };
        return true;
      }

      if (cachedMeta && Array.isArray(cachedMeta.chapterUnits)) {
        hydrateCachedUnits(cachedMeta.chapterUnits);
      }

      function progressFromAnchor(s, o = 0, chapterLen = 0) {
        if (!spine.length) return 0;
        const idx = Math.max(0, Math.min(spine.length - 1, Number(s) || 0));
        const item = spine[idx];
        const useUnits = unitsResult && unitsResult.totalUnits > 0;
        const denom = useUnits ? unitsResult.totalUnits : totalWeight;
        if (denom <= 0) return 0;
        const start = useUnits ? item.unitStart : item.byteStart;
        const span = useUnits ? item.unitCount : item.weight;
        const ratio = chapterLen > 0 ? Math.max(0, Math.min(1, o / chapterLen)) : 0;
        return Math.max(0, Math.min(1, (start + span * ratio) / denom));
      }

      function anchorFromProgress(pct) {
        if (!spine.length) return { s: 0, ratio: 0 };
        const clamped = Math.max(0, Math.min(1, Number(pct) || 0));
        const useUnits = unitsResult && unitsResult.totalUnits > 0;
        const denom = useUnits ? unitsResult.totalUnits : totalWeight;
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

      async function computeReadingUnitsOnly() {
        if (unitsResult) return unitsResult;
        if (unitsPromise) return unitsPromise;

        unitsPromise = (async () => {
          const perChapterUnits = await _mapWithConcurrency(
            spine.length,
            DECOMPRESS_CONCURRENCY,
            async (i) => {
              const rawHtml = sectionHtmlCache.has(i)
                ? sectionHtmlCache.get(i)
                : await zip.readText(spine[i].zipPath);
              const text = extractSectionPlainText(rawHtml);
              return typeof Utils !== 'undefined' && typeof Utils.countReadingUnits === 'function'
                ? Utils.countReadingUnits(text)
                : text.length;
            },
            () => destroyed
          );
          if (!perChapterUnits || destroyed) return null;

          let totalUnits = 0;
          for (let i = 0; i < spine.length; i++) {
            const units = perChapterUnits[i] || 0;
            spine[i].unitStart = totalUnits;
            spine[i].unitCount = units;
            totalUnits += units;
          }

          unitsResult = { totalUnits, chapterUnits: perChapterUnits };
          return unitsResult;
        })().catch((err) => {
          unitsPromise = null;
          throw err;
        });

        const res = await unitsPromise;
        if (!res && unitsPromise) unitsPromise = null;
        return res;
      }

      async function ensureSearchCorpus() {
        if (corpusResult) return { ...(unitsResult || { totalUnits: 0, chapterUnits: [] }), corpus: corpusResult };
        if (corpusPromise) return corpusPromise;

        corpusPromise = (async () => {
          const needUnits = !unitsResult;
          const entries = await _mapWithConcurrency(
            spine.length,
            DECOMPRESS_CONCURRENCY,
            async (i) => {
              const rawHtml = sectionHtmlCache.has(i)
                ? sectionHtmlCache.get(i)
                : await zip.readText(spine[i].zipPath);
              const text = extractSectionPlainText(rawHtml);
              const units = needUnits
                ? (typeof Utils !== 'undefined' && typeof Utils.countReadingUnits === 'function'
                  ? Utils.countReadingUnits(text)
                  : text.length)
                : 0;
              return {
                spineIndex: i,
                href: spine[i].zipPath,
                text,
                lower: text.toLowerCase(),
                units
              };
            },
            () => destroyed
          );
          if (!entries || destroyed) return null;

          const corpus = new Array(spine.length);
          const chapterUnits = needUnits ? new Array(spine.length) : null;
          let totalUnits = 0;
          for (let i = 0; i < spine.length; i++) {
            const entry = entries[i];
            if (needUnits) {
              spine[i].unitStart = totalUnits;
              spine[i].unitCount = entry.units;
              totalUnits += entry.units;
              chapterUnits[i] = entry.units;
            }
            corpus[i] = {
              spineIndex: entry.spineIndex,
              href: entry.href,
              text: entry.text,
              lower: entry.lower
            };
          }

          if (needUnits) {
            unitsResult = { totalUnits, chapterUnits };
          }
          corpusResult = corpus;
          return { ...(unitsResult || { totalUnits: 0, chapterUnits: [] }), corpus: corpusResult };
        })().catch((err) => {
          corpusPromise = null;
          throw err;
        });

        const res = await corpusPromise;
        if (!res && corpusPromise) corpusPromise = null;
        return res;
      }

      function releaseSearchCorpus() {
        corpusResult = null;
        corpusPromise = null;
      }

      async function ensureMetricsAndCorpus() {
        return ensureSearchCorpus();
      }

      // 快速竖排检测：若已持久化 cachedMeta.writingMode 则 0ms 复用；否则仅扫 <head> 正则提取去重 CSS（免 3 次 DOMParser）
      if (hydratedFromSnapshot && (snap.writingMode === 'vertical-rl' || snap.writingMode === 'horizontal-tb')) {
        writingMode = snap.writingMode;
      } else if (cachedMeta && (cachedMeta.writingMode === 'vertical-rl' || cachedMeta.writingMode === 'horizontal-tb')) {
        writingMode = cachedMeta.writingMode;
      } else if (writingMode === 'horizontal-tb' && spine.length > 0) {
        const scanCount = Math.min(3, spine.length);
        const checkedCssPaths = new Set();
        for (let si = 0; si < scanCount && writingMode === 'horizontal-tb'; si++) {
          const htmlSample = await getSectionRawHtml(si);
          const headEnd = htmlSample.search(/<\/head>/i);
          const headSlice = headEnd >= 0 ? htmlSample.slice(0, headEnd + 7) : htmlSample.slice(0, 4096);
          const bodyTagMatch = htmlSample.match(/<(?:html|body)\b[^>]*>/gi);
          const inlineRoot = bodyTagMatch ? bodyTagMatch.join(' ') : '';
          if (
            /writing-mode\s*:\s*vertical-rl/i.test(inlineRoot) ||
            _hasRootVerticalWritingMode(headSlice)
          ) {
            writingMode = 'vertical-rl';
            break;
          }
          const linkRe = /<link\b([^>]*?)>/gi;
          let lm;
          while ((lm = linkRe.exec(headSlice)) !== null) {
            const attrs = lm[1] || '';
            const hrefM = attrs.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
            const href = hrefM ? (hrefM[1] || hrefM[2] || '') : '';
            if (!href) continue;
            const relM = attrs.match(/\brel\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
            const rel = (relM ? (relM[1] || relM[2] || '') : '').toLowerCase();
            if (rel && !rel.includes('stylesheet') && !href.toLowerCase().endsWith('.css')) continue;
            const cssTarget = resolveHref(spine[si].zipPath, href).zipPath;
            if (!cssTarget || checkedCssPaths.has(cssTarget)) continue;
            checkedCssPaths.add(cssTarget);
            const cssSample = await zip.readText(cssTarget);
            if (_hasRootVerticalWritingMode(cssSample)) {
              writingMode = 'vertical-rl';
              break;
            }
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
          writingMode,
          direction
        },
        opfPath,
        spine,
        toc,
        tocByZipPath,
        blobUrls,
        resolveHref,
        getCoverBlob,
        getSectionRawHtml,
        getSectionPlainText,
        getAssetBlobUrl,
        releaseChapterAssets(keepUrls = null, maxBytes = 16 * 1024 * 1024) {
          if (destroyed) return 0;
          const keepSet = keepUrls instanceof Set ? keepUrls : (Array.isArray(keepUrls) ? new Set(keepUrls) : null);
          let totalBytes = 0;
          const evictable = [];
          for (const [norm, meta] of blobUrlMeta.entries()) {
            if (meta.pinned) continue;
            totalBytes += meta.bytes;
            if (keepSet && (keepSet.has(meta.url) || keepSet.has(norm))) continue;
            evictable.push({ norm, meta });
          }
          if (totalBytes <= maxBytes) return 0;
          evictable.sort((a, b) => a.meta.lastUsed - b.meta.lastUsed);
          let revoked = 0;
          for (const item of evictable) {
            if (totalBytes <= maxBytes) break;
            try { URL.revokeObjectURL(item.meta.url); } catch (err) {
              console.warn('[EpubBook] revokeObjectURL LRU failed:', err);
            }
            blobUrls.delete(item.norm);
            blobUrlMeta.delete(item.norm);
            totalBytes -= item.meta.bytes;
            revoked++;
          }
          return revoked;
        },
        rewriteCssText,
        getRewrittenCss,
        progressFromAnchor,
        anchorFromProgress,
        hydrateCachedUnits,
        computeReadingUnitsOnly,
        ensureSearchCorpus,
        releaseSearchCorpus,
        ensureMetricsAndCorpus,
        hydratedFromSnapshot,
        exportStructureSnapshot(contentHash = '') {
          if (destroyed) return null;
          return {
            schemaVersion: STRUCTURE_SNAPSHOT_VERSION,
            contentHash: contentHash || '',
            opfPath,
            title,
            author,
            language,
            identifier,
            layoutMode,
            spreadMode,
            coverMetaId,
          guideCoverHref,
            pageProgression,
            writingMode,
            coverPropZipPath: coverPropItem?.zipPath || '',
            coverHeuristicZipPath: coverHeuristicItem?.zipPath || '',
            manifest: Array.from(manifestByZipPath.values()).map((m) => ({
              id: m.id,
              href: m.href,
              zipPath: m.zipPath,
              mediaType: m.mediaType,
              properties: m.properties
            })),
            spine: spine.map((sp) => ({
              idref: sp.idref,
              href: sp.href,
              zipPath: sp.zipPath,
              mediaType: sp.mediaType,
              properties: sp.properties,
              linear: sp.linear,
              weight: sp.weight
            })),
            toc,
            zipEntries: typeof zip.exportDirectorySnapshot === 'function' ? zip.exportDirectorySnapshot() : []
          };
        },
        destroy() {
          destroyed = true;
          pendingBlobUrls.clear();
          unitsPromise = null;
          unitsResult = null;
          corpusPromise = null;
          corpusResult = null;
          for (const url of blobUrls.values()) {
            try {
              URL.revokeObjectURL(url);
            } catch (err) {
              console.warn('[EpubBook] revokeObjectURL failed:', err);
            }
          }
          blobUrls.clear();
          blobUrlMeta.clear();
          rewrittenCssCache.clear();
          pendingCssMap.clear();
          sectionHtmlCache.clear();
          zip.close();
        }
      };
    }
  };

  window.EpubBook = EpubBook;
})();
