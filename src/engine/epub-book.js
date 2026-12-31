/**
 * src/engine/epub-book.js
 * 零依赖 EPUB2/3 包解析器：OPF/NAV/NCX、4 级封面、懒资源/CSS 改写、CD 字节权重即时进度、单遍语料扫描。
 */
(function () {
  'use strict';

  const SECTION_CACHE_LIMIT = 16;
  const MAX_PLAIN_TEXT_CACHE_BYTES = 16 * 1024 * 1024;
  const SCAN_FRAME_BUDGET_MS = 6;
  const SKIP_TAGS = new Set([
    'head', 'script', 'style', 'noscript', 'template', 'rt', 'rp',
    'base', 'object', 'embed', 'iframe', 'frame', 'frameset',
    'applet', 'portal', 'form', 'foreignobject',
    'animate', 'set', 'animatetransform', 'animatemotion'
  ]);
  const PROBEABLE_IMAGE_RE = /^image\/(?:png|jpeg|jpg|gif|webp)$/i;
  const HORIZONTAL_ONLY_LANG_RE = /^(?:en|fr|de|es|it|pt|ru|nl|pl|sv)\b/i;

  /**
   * 二进制头 O(1) 嗅探图片固有尺寸（PNG / GIF / WebP / JPEG，仅扫描前 64KB，< 5μs）。
   * 返回 { width, height } 或 null。
   */
  function probeImageDimensions(bytes, mime = '') {
    if (!bytes || bytes.byteLength < 10) return null;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength);
    const len = u8.length;

    // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR at 16..24 (BE uint32)
    if (len >= 24 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47 &&
        u8[4] === 0x0D && u8[5] === 0x0A && u8[6] === 0x1A && u8[7] === 0x0A) {
      const w = ((u8[16] << 24) | (u8[17] << 16) | (u8[18] << 8) | u8[19]) >>> 0;
      const h = ((u8[20] << 24) | (u8[21] << 16) | (u8[22] << 8) | u8[23]) >>> 0;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }

    // GIF: GIF87a / GIF89a (LE uint16 at 6..10)
    if (len >= 10 && u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38 &&
        (u8[4] === 0x37 || u8[4] === 0x39) && u8[5] === 0x61) {
      const w = u8[6] | (u8[7] << 8);
      const h = u8[8] | (u8[9] << 8);
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }

    // WebP: RIFF....WEBP
    if (len >= 30 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
        u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) {
      const c0 = u8[12], c1 = u8[13], c2 = u8[14], c3 = u8[15];
      // VP8X (extended): 24-bit LE width-1 at 24..26, height-1 at 27..29
      if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
        const w = (u8[24] | (u8[25] << 8) | (u8[26] << 16)) + 1;
        const h = (u8[27] | (u8[28] << 8) | (u8[29] << 16)) + 1;
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      // VP8  (lossy): keyframe 9D 01 2A at 23..25, 14-bit LE width/height at 26..29
      if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20 &&
          u8[23] === 0x9D && u8[24] === 0x01 && u8[25] === 0x2A) {
        const w = (u8[26] | (u8[27] << 8)) & 0x3FFF;
        const h = (u8[28] | (u8[29] << 8)) & 0x3FFF;
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      // VP8L (lossless): signature 0x2F at 20, 14-bit packed width-1 / height-1 at 21..24
      if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4C && u8[20] === 0x2F) {
        const b0 = u8[21], b1 = u8[22], b2 = u8[23], b3 = u8[24];
        const w = (b0 | ((b1 & 0x3F) << 8)) + 1;
        const h = (((b1 & 0xC0) >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10)) + 1;
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
    }

    // JPEG: FF D8 -> 扫描段头，解析 APP1/Exif TIFF IFD0 (0x0112) 并命中 SOF0..SOF15 (排除 C4/C8/CC)
    if (u8[0] === 0xFF && u8[1] === 0xD8 && (!mime || /jpeg|jpg/i.test(mime))) {
      let p = 2;
      let orientation = 1;
      let exifUncertain = false;
      const maxScan = Math.min(len, 65536);
      while (p + 4 < maxScan) {
        while (p < maxScan && u8[p] !== 0xFF) p++;
        while (p < maxScan && u8[p] === 0xFF) p++;
        if (p >= maxScan) break;
        const marker = u8[p++];
        if (marker === 0xD9 || marker === 0xDA) break; // EOI / SOS
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue; // standalone
        if (p + 2 > maxScan) break;
        const segLen = (u8[p] << 8) | u8[p + 1];
        if (segLen < 2) break;
        if (marker === 0xE1 && p + 16 <= maxScan &&
            u8[p + 2] === 0x45 && u8[p + 3] === 0x78 && u8[p + 4] === 0x69 &&
            u8[p + 5] === 0x66 && u8[p + 6] === 0x00 && u8[p + 7] === 0x00) {
          const tiffStart = p + 8;
          const segEnd = Math.min(p + segLen, maxScan);
          const isLe = u8[tiffStart] === 0x49 && u8[tiffStart + 1] === 0x49;
          const isBe = u8[tiffStart] === 0x4D && u8[tiffStart + 1] === 0x4D;
          if (!isLe && !isBe) {
            exifUncertain = true;
          } else {
            const u16 = (o) => (isLe ? (u8[o] | (u8[o + 1] << 8)) : ((u8[o] << 8) | u8[o + 1]));
            const u32 = (o) => (isLe
              ? ((u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16) | (u8[o + 3] << 24)) >>> 0)
              : (((u8[o] << 24) | (u8[o + 1] << 16) | (u8[o + 2] << 8) | u8[o + 3]) >>> 0));
            const ifd = tiffStart + u32(tiffStart + 4);
            if (u16(tiffStart + 2) !== 0x002A || ifd + 2 > segEnd) {
              exifUncertain = true;
            } else {
              const count = u16(ifd);
              for (let k = 0; k < count; k++) {
                const entry = ifd + 2 + k * 12;
                if (entry + 12 > segEnd) { exifUncertain = true; break; }
                if (u16(entry) === 0x0112) {
                  if (u16(entry + 2) === 3 && u32(entry + 4) === 1) orientation = u16(entry + 8);
                  break;
                }
              }
            }
          }
        }
        if (p + segLen > maxScan) break;
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          if (p + 7 <= maxScan) {
            if (exifUncertain) return null;
            const h = (u8[p + 3] << 8) | u8[p + 4];
            const w = (u8[p + 5] << 8) | u8[p + 6];
            if (w <= 0 || h <= 0) return null;
            return (orientation >= 5 && orientation <= 8) ? { width: h, height: w } : { width: w, height: h };
          }
          break;
        }
        p += segLen;
      }
    }
    return null;
  }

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
    return typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.expandSelfClosingNonVoidTags === 'function'
      ? EpubSanitizer.expandSelfClosingNonVoidTags(str)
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

  /**
   * 唯一同源正文提取：DOMParser + EpubAnchor.shouldSkipElement 元素层直接剪枝（免无用属性清洗），
   * 在数学上与渲染后 EpubAnchor.buildTextIndex(sectionEl).text 100% 恒等。
   */
  function extractSectionPlainText(xhtml) {
    if (!xhtml || typeof xhtml !== 'string' || typeof DOMParser !== 'function') return '';
    const parser = new DOMParser();
    let parsed = parser.parseFromString(xhtml, 'application/xhtml+xml');
    if (parsed.querySelector && parsed.querySelector('parsererror')) {
      parsed = parser.parseFromString(_expandHtmlFallback(xhtml), 'text/html');
    }
    const root = parsed.body || parsed.documentElement;
    if (!root) return '';
    const shouldSkip = typeof EpubAnchor !== 'undefined' && typeof EpubAnchor.shouldSkipElement === 'function'
      ? EpubAnchor.shouldSkipElement
      : (el) => {
        const rawTag = String(el.localName || el.tagName || '').toLowerCase();
        const tag = rawTag.includes(':') ? rawTag.split(':').pop() : rawTag;
        return SKIP_TAGS.has(tag) ||
          (tag === 'meta' && typeof el.hasAttribute === 'function' && el.hasAttribute('http-equiv')) ||
          (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) ||
          (typeof el.getAttribute === 'function' && String(el.getAttribute('aria-hidden') || '').toLowerCase() === 'true');
      };
    if (shouldSkip(root)) return '';
    const out = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const val = node.data ?? node.nodeValue ?? '';
        if (val) out.push(val);
        return;
      }
      if (node.nodeType === 1 && shouldSkip(node)) return;
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i++) walk(children[i]);
    };
    walk(root);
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
          if (typeof scheduler !== 'undefined' && typeof scheduler.yield === 'function') {
            await scheduler.yield();
          } else {
            await new Promise((r) => setTimeout(r, 0));
          }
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
    probeImageDimensions,

    async open(source, options = null) {
      const cachedMeta = options;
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
        const chapterWeight = linear ? uncompSize : 0;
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
          weight: chapterWeight,
          unitStart: 0,
          unitCount: 0
        });
        totalWeight += chapterWeight;
        if (!spineIndexByZipPath.has(mItem.zipPath)) {
          spineIndexByZipPath.set(mItem.zipPath, index);
          spineIndexByLower.set(mItem.zipPath.toLowerCase(), index);
        }
      }

      if (spine.length === 0) {
        zip.close();
        throw new Error('EPUB has no readable chapters in spine');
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
      const sectionTextCache = new Map();
      let sectionTextBytes = 0;
      const rawCssPrefetchMap = new Map();
      const pendingRawCssMap = new Map();
      const blobUrls = new Map();
      const blobUrlMeta = new Map();
      const urlToMeta = new Map();
      let blobAccessSeq = 0;
      const pendingBlobUrls = new Map();
      const PINNED_ASSET_RE = /\.(?:css|woff2?|ttf|otf|eot)$/i;
      const FONT_MIME_RE = /^(?:font\/|application\/(?:x-font-|font-|vnd\.ms-opentype))/i;
      const rewrittenCssCache = new Map();
      const pendingCssMap = new Map();
      let cssRevision = 0;
      let unitsResult = null;
      let unitsPromise = null;
      let destroyed = false;

      function _hasRootVerticalWritingMode(cssText) {
        if (!cssText || !/writing-mode\s*:\s*vertical-rl/i.test(cssText)) return false;
        const stripped = String(cssText).replace(/\/\*[\s\S]*?\*\//g, '');
        return /(?:^|[},;<>])\s*(?:html|body|:root)(?:[^{]*)\{[^}]*writing-mode\s*:\s*vertical-rl/i.test(stripped);
      }

      // 检测竖排（vertical-rl）：阿拉伯/希伯来/波斯等横排 RTL 语种不强行旋转为竖排
      const direction = pageProgression === 'rtl' ? 'rtl' : 'ltr';
      const isHorizontalRtlLang = /^(?:ar|he|iw|fa|ur|ps|sd|yi)\b/i.test(String(language || '').trim());
      let writingMode = pageProgression === 'rtl' && !isHorizontalRtlLang ? 'vertical-rl' : 'horizontal-tb';

      function _putSectionTextCache(s, text) {
        if (destroyed || typeof text !== 'string') return;
        const bytes = text.length * 2;
        if (bytes > MAX_PLAIN_TEXT_CACHE_BYTES) return;
        if (sectionTextCache.has(s)) {
          sectionTextBytes -= sectionTextCache.get(s).length * 2;
          sectionTextCache.delete(s);
        }
        while (sectionTextBytes + bytes > MAX_PLAIN_TEXT_CACHE_BYTES && sectionTextCache.size > 0) {
          const oldestKey = sectionTextCache.keys().next().value;
          const oldestVal = sectionTextCache.get(oldestKey);
          sectionTextCache.delete(oldestKey);
          sectionTextBytes -= (oldestVal ? oldestVal.length * 2 : 0);
        }
        sectionTextCache.set(s, text);
        sectionTextBytes += bytes;
      }

      async function getSectionPlainText(s) {
        if (destroyed || s < 0 || s >= spine.length) return '';
        if (sectionTextCache.has(s)) {
          const cached = sectionTextCache.get(s);
          sectionTextCache.delete(s);
          sectionTextCache.set(s, cached);
          return cached;
        }
        const rawHtml = sectionHtmlCache.has(s)
          ? sectionHtmlCache.get(s)
          : await zip.readText(spine[s].zipPath);
        if (destroyed) return '';
        const text = extractSectionPlainText(rawHtml);
        _putSectionTextCache(s, text);
        return text;
      }

      async function getSectionRawHtml(s, options = null) {
        if (destroyed || s < 0 || s >= spine.length) return '';
        const item = spine[s];
        const noCache = Boolean(options && options.noCache);
        if (sectionHtmlCache.has(s)) {
          const cached = sectionHtmlCache.get(s);
          if (!noCache) {
            sectionHtmlCache.delete(s);
            sectionHtmlCache.set(s, cached);
          }
          return cached;
        }
        const text = await zip.readText(item.zipPath);
        if (destroyed || noCache) return text;
        if (sectionHtmlCache.size >= SECTION_CACHE_LIMIT) {
          const oldestKey = sectionHtmlCache.keys().next().value;
          sectionHtmlCache.delete(oldestKey);
        }
        sectionHtmlCache.set(s, text);
        return text;
      }

      async function getAssetInfo(zipPath, opts = null) {
        if (destroyed || !zipPath) return { url: '', width: 0, height: 0 };
        const shouldPin = Boolean(opts && opts.pinned);
        const norm = (typeof zip.resolveCanonicalPath === 'function' ? zip.resolveCanonicalPath(zipPath) : '') ||
          EpubZip.normalizePath(zipPath);
        if (blobUrls.has(norm)) {
          const meta = blobUrlMeta.get(norm);
          if (meta) {
            meta.lastUsed = ++blobAccessSeq;
            if (shouldPin) meta.pinned = true;
            return { url: meta.url, width: meta.width || 0, height: meta.height || 0 };
          }
          return { url: blobUrls.get(norm), width: 0, height: 0 };
        }
        if (pendingBlobUrls.has(norm)) {
          const info = await pendingBlobUrls.get(norm);
          if (shouldPin) {
            const meta = blobUrlMeta.get(norm);
            if (meta) meta.pinned = true;
          }
          return info || { url: '', width: 0, height: 0 };
        }

        const task = (async () => {
          const manifestMeta = manifestByZipPath.get(norm) || manifestByLower.get(norm.toLowerCase());
          const mime = manifestMeta?.mediaType || _guessMime(norm);
          const needProbe = PROBEABLE_IMAGE_RE.test(mime);
          const isJpeg = needProbe && /jpeg|jpg/i.test(mime);
          const firstProbeLen = isJpeg ? 4096 : 64;
          let blob = null;
          let headBytes = null;
          if (needProbe && typeof zip.readBlobWithHead === 'function') {
            const res = await zip.readBlobWithHead(norm, mime, firstProbeLen);
            blob = res ? res.blob : null;
            headBytes = res ? res.headBytes : null;
          } else {
            blob = await zip.readBlob(norm, mime);
          }
          if (!blob || destroyed) return { url: '', width: 0, height: 0 };
          if (blobUrls.has(norm)) {
            const meta = blobUrlMeta.get(norm);
            if (meta) {
              meta.lastUsed = ++blobAccessSeq;
              if (shouldPin) meta.pinned = true;
              return { url: meta.url, width: meta.width || 0, height: meta.height || 0 };
            }
            return { url: blobUrls.get(norm), width: 0, height: 0 };
          }

          let dims = null;
          if (needProbe) {
            try {
              if (headBytes && headBytes.byteLength > 0) {
                dims = probeImageDimensions(headBytes, mime);
                if (!dims && !destroyed && isJpeg && (blob.size || 0) > headBytes.byteLength && typeof blob.slice === 'function') {
                  const wideSlice = blob.slice(0, Math.min(blob.size, 65536));
                  if (typeof wideSlice.arrayBuffer === 'function') {
                    const wideBuf = await wideSlice.arrayBuffer();
                    if (!destroyed) dims = probeImageDimensions(new Uint8Array(wideBuf), mime);
                  }
                }
              } else if (typeof blob.slice === 'function') {
                const firstLen = Math.min(blob.size || 64, firstProbeLen);
                const probeSlice = blob.slice(0, firstLen);
                if (typeof probeSlice.arrayBuffer === 'function') {
                  const headBuf = await probeSlice.arrayBuffer();
                  if (!destroyed) dims = probeImageDimensions(new Uint8Array(headBuf), mime);
                  if (!dims && !destroyed && isJpeg && (blob.size || 0) > firstLen) {
                    const wideSlice = blob.slice(0, Math.min(blob.size, 65536));
                    const wideBuf = await wideSlice.arrayBuffer();
                    if (!destroyed) dims = probeImageDimensions(new Uint8Array(wideBuf), mime);
                  }
                }
              }
            } catch (_probeErr) {
              dims = null;
            }
          }

          const url = URL.createObjectURL(blob);
          if (destroyed) {
            try { URL.revokeObjectURL(url); } catch (err) { console.warn('[EpubBook] revokeObjectURL on destroyed failed:', err); }
            return { url: '', width: 0, height: 0 };
          }
          const width = dims ? dims.width : 0;
          const height = dims ? dims.height : 0;
          const meta = {
            url,
            width,
            height,
            bytes: Number.isFinite(blob.size) ? blob.size : 0,
            pinned: shouldPin || PINNED_ASSET_RE.test(norm) || FONT_MIME_RE.test(mime) || mime === 'text/css',
            lastUsed: ++blobAccessSeq
          };
          blobUrls.set(norm, url);
          blobUrlMeta.set(norm, meta);
          urlToMeta.set(url, meta);
          return { url, width, height };
        })().finally(() => {
          if (pendingBlobUrls.get(norm) === task) pendingBlobUrls.delete(norm);
        });

        pendingBlobUrls.set(norm, task);
        return task;
      }

      async function getAssetBlobUrl(zipPath, opts = null) {
        const info = await getAssetInfo(zipPath, opts);
        return info ? info.url : '';
      }

      function _findBalancedParenEnd(str, openIdx) {
        let depth = 1;
        let quote = '';
        let i = openIdx + 1;
        while (i < str.length && depth > 0) {
          const ch = str[i];
          if (quote) {
            if (ch === '\\') { i += 2; continue; }
            if (ch === quote) quote = '';
          } else if (ch === '"' || ch === "'") quote = ch;
          else if (ch === '(') depth++;
          else if (ch === ')') depth--;
          i++;
        }
        return depth === 0 ? i - 1 : str.length;
      }

      function _parseImportConditions(condRaw) {
        let rest = String(condRaw || '').trim();
        let hasLayer = false;
        let layerName = '';
        let supportsExpr = '';

        const layerFnMatch = /^layer\s*\(/i.exec(rest);
        if (layerFnMatch) {
          const openIdx = rest.indexOf('(');
          const closeIdx = _findBalancedParenEnd(rest, openIdx);
          hasLayer = true;
          layerName = rest.slice(openIdx + 1, closeIdx).trim();
          rest = rest.slice(closeIdx + 1).trim();
        } else if (/^layer(?:\s|$)/i.test(rest)) {
          hasLayer = true;
          rest = rest.slice(5).trim();
        }

        const supFnMatch = /^supports\s*\(/i.exec(rest);
        if (supFnMatch) {
          const openIdx = rest.indexOf('(');
          const closeIdx = _findBalancedParenEnd(rest, openIdx);
          supportsExpr = rest.slice(openIdx + 1, closeIdx).trim();
          rest = rest.slice(closeIdx + 1).trim();
        }

        const mediaQuery = rest.replace(/\bamzn-kf8\b/gi, 'all').trim();
        return { hasLayer, layerName, supportsExpr, mediaQuery };
      }

      function _isNonScreenMedia(mediaQuery) {
        if (!mediaQuery) return false;
        const branches = mediaQuery.split(',').map((b) => b.trim()).filter(Boolean);
        if (!branches.length) return false;
        return branches.every((b) => /^(?:only\s+)?(?:print|speech|aural|braille|embossed|tty|amzn-mobi)\b/i.test(b));
      }

      function _wrapImportConditions(condRaw, importedCss) {
        if (!importedCss) return '';
        const { hasLayer, layerName, supportsExpr, mediaQuery } = _parseImportConditions(condRaw);
        let out = importedCss;
        if (mediaQuery) {
          out = `@media ${mediaQuery} {\n${out}\n}`;
        }
        if (supportsExpr) {
          const supClause = /^(?:not\s|\(|selector\()/i.test(supportsExpr) ? supportsExpr : `(${supportsExpr})`;
          out = `@supports ${supClause} {\n${out}\n}`;
        }
        if (hasLayer) {
          out = layerName ? `@layer ${layerName} {\n${out}\n}` : `@layer {\n${out}\n}`;
        }
        return out;
      }

      function _normalizeCssPath(cssPath) {
        return (typeof zip.resolveCanonicalPath === 'function' ? zip.resolveCanonicalPath(cssPath) : '') ||
          EpubZip.normalizePath(cssPath);
      }

      function _isRemoteCssUrl(ref) {
        return typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.isRemoteResourceUrl === 'function'
          ? EpubSanitizer.isRemoteResourceUrl(ref)
          : /^(?:(?:https?|ftp|wss?):|\/\/)/i.test(String(ref || '').trim());
      }

      async function _fetchRawCss(norm) {
        if (destroyed || !norm) return '';
        if (rawCssPrefetchMap.has(norm)) return rawCssPrefetchMap.get(norm);
        if (pendingRawCssMap.has(norm)) return pendingRawCssMap.get(norm);
        const p = Promise.resolve(zip.readText(norm)).then((txt) => {
          const val = txt || '';
          if (!destroyed && val) rawCssPrefetchMap.set(norm, val);
          return val;
        }).finally(() => {
          if (pendingRawCssMap.get(norm) === p) pendingRawCssMap.delete(norm);
        });
        pendingRawCssMap.set(norm, p);
        return p;
      }

      function _collectCssRefsSafe(cssText) {
        if (typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.collectCssRefs === 'function') {
          return EpubSanitizer.collectCssRefs(cssText);
        }
        return { imports: [], assetUrls: new Set() };
      }

      /**
       * 三段式无死锁 CSS 编译管线：
       * ① 非递归并发拉取所有可达 CSS 原文本并词法收集 @import 与局部 url()；
       * ② 各 CSS 节点按自身 basePath 独立解析资产并编译分段，保留子目录相对路径；
       * ③ 同步 DFS + 祖先栈 ancestors 破环，严格按源序组装并包装 layer/supports/media。
       */
      async function _compileCssGraph(rootSpec, { compile = false, initialAncestors = null } = {}) {
        if (destroyed) return null;
        const nodes = new Map(); // key -> { key, basePath, rawText, imports, assetUrls }
        const queued = new Set();
        let frontier = [];

        const registerNode = (key, basePath, rawText) => {
          const refs = _collectCssRefsSafe(rawText);
          const analyzedImports = [];
          for (const imp of refs.imports) {
            const rawTarget = String(imp.rawTarget || '').trim();
            if (!rawTarget) continue;
            const isRemote = _isRemoteCssUrl(rawTarget);
            const isDataOrBlob = /^(?:data:|blob:)/i.test(rawTarget);
            const parsedCond = _parseImportConditions(imp.cond);
            const skipMedia = _isNonScreenMedia(parsedCond.mediaQuery);
            let targetNorm = '';
            if (!isRemote && !isDataOrBlob && !skipMedia) {
              const resolvedPath = resolveHref(basePath, rawTarget).zipPath;
              targetNorm = resolvedPath ? _normalizeCssPath(resolvedPath) : '';
              if (targetNorm && !nodes.has(targetNorm) && !queued.has(targetNorm)) {
                queued.add(targetNorm);
                frontier.push(targetNorm);
              }
            }
            analyzedImports.push({
              start: imp.start,
              end: imp.end,
              cond: imp.cond,
              rawStmt: rawText.slice(imp.start, imp.end),
              skip: isRemote || skipMedia,
              isDataOrBlob,
              targetNorm
            });
          }
          nodes.set(key, { key, basePath, rawText, imports: analyzedImports, assetUrls: refs.assetUrls });
        };

        // Stage 1: 无递归并发加载全部依赖 CSS 原文本
        let rootKey;
        if (rootSpec.kind === 'inline') {
          rootKey = '__inline__';
          registerNode(rootKey, rootSpec.basePath || '', String(rootSpec.cssText || ''));
        } else {
          rootKey = rootSpec.norm;
          queued.add(rootKey);
          frontier.push(rootKey);
        }

        while (frontier.length > 0 && !destroyed) {
          const batch = frontier;
          frontier = [];
          const texts = await Promise.all(batch.map((norm) => _fetchRawCss(norm)));
          if (destroyed) return null;
          for (let idx = 0; idx < batch.length; idx++) {
            registerNode(batch[idx], batch[idx], texts[idx] || '');
          }
        }
        if (destroyed) return null;

        // Stage 2: 每个 CSS 节点按自身 basePath 独立解析资产并分段编译
        const compiledNodes = new Map();
        const hasSanitizerCompiler = typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.compileAuthorCss === 'function';
        await Promise.all(Array.from(nodes.values()).map(async (node) => {
          const resolvedUrlMap = new Map();
          const nodeAssetUrls = new Set();
          if (node.assetUrls.size > 0) {
            await Promise.all(Array.from(node.assetUrls).map(async (rawRef) => {
              const resolvedRef = resolveHref(node.basePath, rawRef);
              const blobUrl = resolvedRef.zipPath ? await getAssetBlobUrl(resolvedRef.zipPath) : '';
              if (destroyed) return;
              if (blobUrl) {
                nodeAssetUrls.add(blobUrl.split('#')[0]);
                resolvedUrlMap.set(rawRef, resolvedRef.fragment ? `${blobUrl}#${resolvedRef.fragment}` : blobUrl);
              } else {
                resolvedUrlMap.set(rawRef, null);
              }
            }));
          }
          if (destroyed) return;

          const resolveCssUrl = (rawRef) => {
            const trimmed = String(rawRef || '').trim();
            if (!trimmed || /^(?:data:|blob:|#)/i.test(trimmed)) return trimmed;
            if (_isRemoteCssUrl(trimmed)) return null;
            if (resolvedUrlMap.has(trimmed)) return resolvedUrlMap.get(trimmed);
            return null;
          };

          const compileChunk = (chunkText) => {
            if (!chunkText || !chunkText.trim()) return null;
            if (compile && hasSanitizerCompiler) {
              return EpubSanitizer.compileAuthorCss(chunkText, {
                resolveUrl: resolveCssUrl,
                rootSelector: ':scope',
                keepComments: false
              });
            }
            if (hasSanitizerCompiler) {
              const single = EpubSanitizer.compileAuthorCss(chunkText, {
                resolveUrl: resolveCssUrl,
                hoist: false,
                mapRootSelectors: false,
                keepComments: true
              });
              return { namespaces: [], fontFaces: [], keyframes: [], body: single.body };
            }
            const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)/gi;
            const rewritten = chunkText.replace(urlRe, (full, q1, q2, bare) => {
              const rawRef = (q1 || q2 || bare || '').trim();
              const mapped = resolveCssUrl(rawRef);
              if (mapped === null) return 'none';
              return mapped === rawRef ? full : `url("${mapped}")`;
            });
            return { namespaces: [], fontFaces: [], keyframes: [], body: rewritten };
          };

          const segments = [];
          let cursor = 0;
          for (const imp of node.imports) {
            if (imp.start > cursor) {
              const compiledChunk = compileChunk(node.rawText.slice(cursor, imp.start));
              if (compiledChunk) segments.push({ type: 'chunk', compiled: compiledChunk });
            }
            segments.push({ type: 'import', imp });
            cursor = imp.end;
          }
          if (cursor < node.rawText.length) {
            const compiledChunk = compileChunk(node.rawText.slice(cursor));
            if (compiledChunk) segments.push({ type: 'chunk', compiled: compiledChunk });
          }

          compiledNodes.set(node.key, { segments, assetUrls: nodeAssetUrls });
        }));
        if (destroyed) return null;

        // Stage 3: 同步 DFS + 祖先栈 ancestors 破环，按源序组装
        const assemble = (key, ancestors) => {
          if (ancestors.has(key)) {
            return {
              hitCycle: true,
              namespaces: [],
              fontFaces: [],
              keyframes: [],
              body: '',
              assetUrls: new Set()
            };
          }
          const cn = compiledNodes.get(key);
          if (!cn) {
            return {
              hitCycle: false,
              namespaces: [],
              fontFaces: [],
              keyframes: [],
              body: '',
              assetUrls: new Set()
            };
          }

          ancestors.add(key);
          let hitCycle = false;
          const namespaces = [];
          const fontFaces = [];
          const keyframes = [];
          const seenNs = new Set();
          const seenFf = new Set();
          const seenKf = new Set();
          const bodyParts = [];
          const outAssetUrls = new Set(cn.assetUrls);

          const mergeHoisted = (src) => {
            for (const r of (src.namespaces || [])) { if (!seenNs.has(r)) { seenNs.add(r); namespaces.push(r); } }
            for (const r of (src.fontFaces || [])) { if (!seenFf.has(r)) { seenFf.add(r); fontFaces.push(r); } }
            for (const r of (src.keyframes || [])) { if (!seenKf.has(r)) { seenKf.add(r); keyframes.push(r); } }
          };

          for (const seg of cn.segments) {
            if (seg.type === 'chunk') {
              const c = seg.compiled;
              mergeHoisted(c);
              if (c.body) bodyParts.push(c.body);
            } else {
              const imp = seg.imp;
              if (imp.skip) continue;
              if (imp.isDataOrBlob) {
                if (!compile) bodyParts.push(imp.rawStmt);
                continue;
              }
              if (!imp.targetNorm) continue;
              const child = assemble(imp.targetNorm, ancestors);
              if (child.hitCycle) hitCycle = true;
              for (const u of child.assetUrls) outAssetUrls.add(u);
              mergeHoisted(child);
              if (child.body) bodyParts.push(_wrapImportConditions(imp.cond, child.body));
            }
          }

          ancestors.delete(key);

          const body = bodyParts.join('\n').trim();
          const assembled = {
            hitCycle,
            namespaces,
            fontFaces,
            keyframes,
            body,
            assetUrls: outAssetUrls
          };

          // 无环子样式表一并写入 rewrittenCssCache，后续独立读取零重复编译
          if (compile && key !== '__inline__' && !hitCycle && !destroyed && !rewrittenCssCache.has(key)) {
            rewrittenCssCache.set(key, {
              css: [...namespaces, ...fontFaces, ...keyframes, body].filter(Boolean).join('\n'),
              assetUrls: new Set(outAssetUrls),
              compiled: true,
              namespaces: [...namespaces],
              fontFaces: [...fontFaces],
              keyframes: [...keyframes],
              body
            });
          }

          return assembled;
        };

        const ancestors = initialAncestors instanceof Set ? new Set(initialAncestors) : new Set();
        return assemble(rootKey, ancestors);
      }

      async function rewriteCssText(cssText, basePath, seenSet = new Set(), collectedUrls = null, options = null) {
        if (destroyed || !cssText) return '';
        const compile = Boolean(options && options.compile && typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.compileAuthorCss === 'function');
        const assembled = await _compileCssGraph(
          { kind: 'inline', cssText, basePath },
          { compile, initialAncestors: seenSet }
        );
        if (!assembled || destroyed) return '';
        if (collectedUrls && assembled.assetUrls) {
          for (const u of assembled.assetUrls) collectedUrls.add(u);
        }
        if (compile) {
          return {
            namespaces: assembled.namespaces,
            fontFaces: assembled.fontFaces,
            keyframes: assembled.keyframes,
            body: assembled.body
          };
        }
        return assembled.body;
      }

      function _touchCssAssetUrls(assetUrls) {
        if (!assetUrls || !assetUrls.size) return;
        for (const u of assetUrls) {
          const meta = urlToMeta.get(u);
          if (meta) meta.lastUsed = ++blobAccessSeq;
        }
      }

      async function getRewrittenCssResult(cssPath, seenSet = null) {
        if (destroyed || !cssPath) return { css: '', assetUrls: new Set() };
        const norm = _normalizeCssPath(cssPath);
        if (seenSet && seenSet.has(norm)) return { css: '', assetUrls: new Set() };
        if (rewrittenCssCache.has(norm)) {
          const cached = rewrittenCssCache.get(norm);
          _touchCssAssetUrls(cached.assetUrls);
          return cached;
        }
        if (!seenSet && pendingCssMap.has(norm)) return pendingCssMap.get(norm);

        const run = (async () => {
          const canCompile = typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.compileAuthorCss === 'function';
          const assembled = await _compileCssGraph(
            { kind: 'file', norm },
            { compile: canCompile, initialAncestors: seenSet }
          );
          if (!assembled || destroyed) return { css: '', assetUrls: new Set() };
          const entry = canCompile
            ? {
              css: [...assembled.namespaces, ...assembled.fontFaces, ...assembled.keyframes, assembled.body].filter(Boolean).join('\n'),
              assetUrls: assembled.assetUrls,
              compiled: true,
              namespaces: assembled.namespaces,
              fontFaces: assembled.fontFaces,
              keyframes: assembled.keyframes,
              body: assembled.body
            }
            : { css: assembled.body, assetUrls: assembled.assetUrls };
          if (!destroyed && !seenSet) rewrittenCssCache.set(norm, entry);
          return entry;
        })().finally(() => {
          if (pendingCssMap.get(norm) === run) pendingCssMap.delete(norm);
        });

        if (!seenSet) pendingCssMap.set(norm, run);
        return run;
      }

      async function getRewrittenCss(cssPath, seenSet = null) {
        const res = await getRewrittenCssResult(cssPath, seenSet);
        return res ? res.css : '';
      }

      /**
       * 分页模式空闲期 s±1 轻预热：仅解压章节原始 HTML 与外链 CSS 原文入缓存，
       * 严禁预分配任何图片/字体 Blob URL，避免干扰 16MB 资源 LRU。
       */
      async function prefetchChapterLight(s) {
        if (destroyed || s < 0 || s >= spine.length) return false;
        const rawHtml = await getSectionRawHtml(s);
        if (destroyed || !rawHtml) return false;
        const basePath = spine[s]?.zipPath || '';
        const linkRe = /<link\b[^>]*>/gi;
        const cssPaths = [];
        let m;
        while ((m = linkRe.exec(rawHtml)) !== null) {
          const tag = m[0];
          if (!/\brel\s*=\s*(?:"[^"]*\bstylesheet\b[^"]*"|'[^']*\bstylesheet\b[^']*'|stylesheet\b)/i.test(tag)) continue;
          const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(tag);
          const rawHref = (hrefMatch && (hrefMatch[1] || hrefMatch[2] || hrefMatch[3]) || '').trim();
          if (!rawHref || /^(?:https?:|ftp:|data:|blob:|\/\/)/i.test(rawHref)) continue;
          const resolved = resolveHref(basePath, rawHref).zipPath;
          if (!resolved) continue;
          const norm = (typeof zip.resolveCanonicalPath === 'function' ? zip.resolveCanonicalPath(resolved) : '') ||
            EpubZip.normalizePath(resolved);
          if (norm && !rewrittenCssCache.has(norm) && !rawCssPrefetchMap.has(norm) && !cssPaths.includes(norm)) {
            cssPaths.push(norm);
          }
        }
        if (cssPaths.length > 0 && !destroyed) {
          await Promise.all(cssPaths.map(async (cssNorm) => {
            try {
              const txt = await zip.readText(cssNorm);
              if (!destroyed && txt && !rewrittenCssCache.has(cssNorm)) {
                rawCssPrefetchMap.set(cssNorm, txt);
              }
            } catch (_err) {
              // 忽略预热失败，正式翻页时再走标准路径报错或降级
            }
          }));
        }
        return true;
      }

      async function getCoverBlob() {
        if (destroyed) return null;
        const isRemoteCoverUrl = (u) => (
          typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.isRemoteResourceUrl === 'function'
            ? EpubSanitizer.isRemoteResourceUrl(u)
            : /^(?:(?:https?|ftp|wss?):|\/\/)/i.test(String(u || '').trim())
        );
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
                if (rawSrc && !(isRemoteCoverUrl(rawSrc) || /^(data:|blob:)/i.test(rawSrc))) {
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
          if (rawSrc && !(isRemoteCoverUrl(rawSrc) || /^(data:|blob:)/i.test(rawSrc))) {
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
          const u = spine[i].linear === false
            ? 0
            : (Number.isFinite(chapterUnits[i]) && chapterUnits[i] >= 0 ? Math.floor(chapterUnits[i]) : 0);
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
        let lastLinearIdx = -1;
        for (let i = 0; i < spine.length; i++) {
          if (spine[i].linear !== false) lastLinearIdx = i;
        }
        if (lastLinearIdx < 0) lastLinearIdx = spine.length - 1;
        for (let i = 0; i < spine.length; i++) {
          const item = spine[i];
          if (item.linear === false && i < lastLinearIdx) continue;
          const start = useUnits ? item.unitStart : item.byteStart;
          const span = useUnits ? item.unitCount : item.weight;
          if (target <= start + span || i === lastLinearIdx) {
            const ratio = span > 0 ? Math.max(0, Math.min(1, (target - start) / span)) : 0;
            return { s: i, ratio };
          }
        }
        return { s: lastLinearIdx, ratio: 1 };
      }

      async function computeReadingUnitsOnly() {
        if (unitsResult) return unitsResult;
        if (unitsPromise) return unitsPromise;

        unitsPromise = (async () => {
          const perChapterUnits = await _mapWithConcurrency(
            spine.length,
            DECOMPRESS_CONCURRENCY,
            async (i) => {
              if (spine[i].linear === false) return 0;
              const text = await getSectionPlainText(i);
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

      const metadata = {
        title,
        author,
        language,
        identifier,
        layout: layoutMode,
        spread: spreadMode,
        writingMode,
        direction
      };

      // 快速竖排检测：若已持久化 cachedMeta.writingMode 或明确西文横排语种则 0ms 跳过预扫；
      // 否则扫前 3 章 <head> 并将预读 CSS 缓存到 rawCssPrefetchMap 供首章免二次解压
      const isHorizontalOnlyLang = direction !== 'rtl' && HORIZONTAL_ONLY_LANG_RE.test(String(language || '').trim());
      let writingModeDetected = false;

      async function detectWritingMode() {
        if (destroyed) return metadata.writingMode;
        if (writingModeDetected) return metadata.writingMode;
        if (metadata.writingMode === 'horizontal-tb' && !isHorizontalOnlyLang && spine.length > 0) {
          const scanCount = Math.min(3, spine.length);
          const checkedCssPaths = new Set();
          for (let si = 0; si < scanCount && metadata.writingMode === 'horizontal-tb'; si++) {
            const htmlSample = await getSectionRawHtml(si);
            if (destroyed) return metadata.writingMode;
            const headEnd = htmlSample.search(/<\/head>/i);
            const headSlice = headEnd >= 0 ? htmlSample.slice(0, headEnd + 7) : htmlSample.slice(0, 4096);
            const bodyTagMatch = htmlSample.match(/<(?:html|body)\b[^>]*>/gi);
            const inlineRoot = bodyTagMatch ? bodyTagMatch.join(' ') : '';
            if (
              /writing-mode\s*:\s*vertical-rl/i.test(inlineRoot) ||
              _hasRootVerticalWritingMode(headSlice)
            ) {
              writingMode = 'vertical-rl';
              metadata.writingMode = 'vertical-rl';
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
              if (destroyed) return metadata.writingMode;
              if (cssSample) {
                const canonCss = (typeof zip.resolveCanonicalPath === 'function' ? zip.resolveCanonicalPath(cssTarget) : '') ||
                  EpubZip.normalizePath(cssTarget);
                rawCssPrefetchMap.set(canonCss, cssSample);
              }
              if (_hasRootVerticalWritingMode(cssSample)) {
                writingMode = 'vertical-rl';
                metadata.writingMode = 'vertical-rl';
                break;
              }
            }
          }
        }
        if (!destroyed) writingModeDetected = true;
        return metadata.writingMode;
      }

      async function ensureWritingMode(cachedWritingMode) {
        if (cachedWritingMode === 'horizontal-tb' || cachedWritingMode === 'vertical-rl') {
          writingMode = cachedWritingMode;
          metadata.writingMode = cachedWritingMode;
          writingModeDetected = true;
          return metadata.writingMode;
        }
        return detectWritingMode();
      }

      if (cachedMeta && (cachedMeta.writingMode === 'vertical-rl' || cachedMeta.writingMode === 'horizontal-tb')) {
        writingMode = cachedMeta.writingMode;
        metadata.writingMode = writingMode;
        writingModeDetected = true;
      } else if (!(cachedMeta && cachedMeta.deferWritingModeDetect === true)) {
        await detectWritingMode();
      }

      return {
        metadata,
        get writingMode() { return metadata.writingMode; },
        set writingMode(val) {
          writingMode = val;
          metadata.writingMode = val;
        },
        detectWritingMode,
        ensureWritingMode,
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
        getAssetInfo,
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
          const revokedUrls = new Set();
          for (const item of evictable) {
            if (totalBytes <= maxBytes) break;
            try { URL.revokeObjectURL(item.meta.url); } catch (err) {
              console.warn('[EpubBook] revokeObjectURL LRU failed:', err);
            }
            revokedUrls.add(item.meta.url);
            if (urlToMeta.get(item.meta.url) === item.meta) urlToMeta.delete(item.meta.url);
            blobUrls.delete(item.norm);
            blobUrlMeta.delete(item.norm);
            totalBytes -= item.meta.bytes;
            revoked++;
          }
          if (revokedUrls.size > 0) {
            cssRevision++;
            for (const [cssPath, entry] of rewrittenCssCache.entries()) {
              if (entry?.assetUrls) {
                for (const u of entry.assetUrls) {
                  if (revokedUrls.has(u)) {
                    rewrittenCssCache.delete(cssPath);
                    break;
                  }
                }
              }
            }
          }
          return revoked;
        },
        rewriteCssText,
        getRewrittenCss,
        getRewrittenCssResult,
        prefetchChapterLight,
        rewrittenCssSanitized: true,
        get cssRevision() { return cssRevision; },
        getCssRevision() { return cssRevision; },
        progressFromAnchor,
        anchorFromProgress,
        hydrateCachedUnits,
        computeReadingUnitsOnly,
        destroy() {
          destroyed = true;
          pendingBlobUrls.clear();
          unitsPromise = null;
          unitsResult = null;
          for (const url of blobUrls.values()) {
            try {
              URL.revokeObjectURL(url);
            } catch (err) {
              console.warn('[EpubBook] revokeObjectURL failed:', err);
            }
          }
          blobUrls.clear();
          blobUrlMeta.clear();
          urlToMeta.clear();
          rewrittenCssCache.clear();
          pendingCssMap.clear();
          rawCssPrefetchMap.clear();
          pendingRawCssMap.clear();
          sectionHtmlCache.clear();
          sectionTextCache.clear();
          sectionTextBytes = 0;
          zip.close();
        }
      };
    }
  };

  window.EpubBook = EpubBook;
})();
