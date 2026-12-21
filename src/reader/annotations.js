/**
 * Annotations Module — EPUB Reader Chrome Extension
 * Detects footnote/endnote links and shows them in a popup (Kindle/Calibre style).
 *
 * ── Architecture ──────────────────────────────────────────────────────────────
 *
 *  Per chapter render (renderer 'chapter-rendered' → _hookChapter):
 *    Phase 0  _buildDocContext()  Scan chapter container ONCE; cache into WeakSets.
 *    Phase 1  isBackLink()        Is this link a "return to text" anchor?
 *    Phase 2  isFootnoteLink()    Is this link a forward footnote reference?
 *    Stamp    data-footnote-href / CSS class (href preserved for fallback navigation)
 *    Trigger  renderer 'link-click' → showFootnote() on footnote click
 *    Guard    _contextSeq + cancelToken abort in-flight async lookups on book switch
 *
 *  isBackLink / isFootnoteLink symmetry for numeric markers
 *    Calibre-generated books have no epub:type markup, so pre-indexed footnote
 *    section WeakSets are always empty. Both functions therefore use the same
 *    structural heuristic independently:
 *      no-<sup> + is-block-start  →  backlink (NOT a forward reference)
 *    isBackLink also requires block-has-more-text (strong signal).
 *    isFootnoteLink rejects no-<sup>+block-start regardless of extra-text length
 *    (conservative: prefer false-negative over false-positive).
 *
 * ── Memory model ──────────────────────────────────────────────────────────────
 *
 *  WeakSet for DOM node caches — GC-friendly when iframe is destroyed.
 *  One shared document-level capture handler per section load (not per link).
 *  cancelToken aborts in-flight async lookups when section unloads.
 */

(function () {
'use strict';

// ── Pre-compiled regexes (module-level, parsed once) ─────────────────────────
// /g flag only used with String.replace(), which resets lastIndex — safe.
const _RE = Object.freeze({
  // ── Positive: footnote reference signals ─────────────────────────────────
  noteSemanticPos : /\bnoteref\b|\bdoc-noteref\b|\bannoref\b/i,
  noteContainer   : /\b(footnote|endnote|rearnote)\b/i,
  noteCls         : /\b(fn|ft|note|footnote|endnote|annotation|ann)([-_]?(ref|link|mark))?\d*\b/i,
  noteFragPos     : /^(fn|ft|note|endnote|footnote|annotation|en|n|ref)\d+/i,
  // Classic footnote markers: [1], (iv), *, †, Unicode superscript digits.
  // Numeric markers stay at 1-3 digits; 4-digit values are commonly years.
  noteTextMarker  : /^[\[(【]?(\d{1,3}|[ivxlcdmIVXLCDM]{1,6})[\])】]?$|^[*†‡§‖¶]{1,3}$|^[\u00B9\u00B2\u00B3\u2070-\u2079]+$/,
  // Kindle-style filepos anchors
  filepos         : /#filepos\d+/i,

  // ── Negative: navigation / structural signals ─────────────────────────────
  navCls          : /\b(toc|nav|contents?|chapter[-_]?link|catalog|index[-_]?entry)\b/i,
  chapterText     : /^(chapter|part|section|preface|appendix|附录|第.+[章节]|Part\s+[IVXLCDM]+)/i,
  structFragNeg   : /^(ch(ap(ter)?)?|sec(tion)?|part|fig(ure)?|tbl|table|img|image)\d*/i,

  // ── Negative: back-link signals ───────────────────────────────────────────
  backlinkSemantic: /\bbacklink\b|\bdoc-backlink\b/i,
  backlinkCls     : /\b(backlink|footnote-backref|back[-_]?ref|noteref[-_]?back|fn[-_]?back|return[-_]?link)\b/i,
  backlinkFrag    : /^#(backref|back_ref|fnref|noteref|src_|return)/i,
  backlinkGlyph   : /^[↩←⏎↲↑\u21A9\u2190^]$/,
  backlinkWord    : /^(\[back\]|返回|回到正文|跳回|back|return)$/i,

  // ── Popup content cleanup ─────────────────────────────────────────────────
  cleanBackref    : /<a[^>]*class="[^"]*\bfootnote-backref\b[^"]*"[^>]*>[\s\S]*?<\/a>/gi,
  cleanFnref      : /<a[^>]*href="#(fnref|noteref|backref)[^"]*"[^>]*>[\s\S]*?<\/a>/gi,
});

const _FN_DATA_ATTR = 'data-footnote-href';
const _FN_CSS_CLASS = '__epub-fn-ref';
const _BLOCK_TAGS = new Set([
  'p', 'div', 'li', 'aside', 'section', 'blockquote',
  'dd', 'dt', 'figure', 'figcaption', 'article'
]);
const _TOC_MIN_ITEMS = 3;
const _TOC_LINK_TEXT_MIN_LENGTH = 10;
const _TOC_LONG_LINK_RATIO = 0.6;
const _ISOLATED_LINK_MIN_LENGTH = 6;
const _ISOLATED_LINK_PARENT_RATIO = 0.8;
const _SUPLIKE_VERTICAL_ALIGN_VALUES = new Set(['super', 'sub', 'top', 'bottom']);
const _MAX_FOOTNOTE_TEXT = 2000;
const _FOOTNOTE_TRUNCATION_HINT = '… [内容过长，请点击原文]';
const _EMPTY_ANCHOR_BOUNDARY_TAGS = new Set(['hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const _FOOTNOTE_SECTION_CACHE_LIMIT = 5;
const _DOCUMENT_POSITION_DISCONNECTED = 1;
const _DOCUMENT_POSITION_PRECEDING = 2;

const _hookedSections = new WeakSet();
const _docContextCache = new WeakMap();

function _hasSup(link) {
  if (!link) return false;
  const hasAncestor = typeof link.closest === 'function' && link.closest('sup') !== null;
  const hasDescendant = typeof link.querySelector === 'function' && link.querySelector('sup') !== null;
  return hasAncestor || hasDescendant;
}

function _parseHref(href) {
  const raw = String(href || '');
  const hashIndex = raw.indexOf('#');
  if (hashIndex < 0) return { sectionHref: raw, fragmentId: '' };
  return {
    sectionHref: raw.slice(0, hashIndex),
    fragmentId: raw.slice(hashIndex + 1)
  };
}

function _normalizeInlineText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function _isFourDigitNumberMarker(text) {
  return /^[\[(【]?\d{4}[\])】]?$/.test(_normalizeInlineText(text));
}

function _isSameDocumentTargetBeforeSource(link, targetEl) {
  if (!link || !targetEl || typeof link.compareDocumentPosition !== 'function') return false;
  if (link.ownerDocument && targetEl.ownerDocument && link.ownerDocument !== targetEl.ownerDocument) {
    return false;
  }
  try {
    const position = link.compareDocumentPosition(targetEl);
    if (position & _DOCUMENT_POSITION_DISCONNECTED) return false;
    return !!(position & _DOCUMENT_POSITION_PRECEDING);
  } catch (err) {
    console.warn('[Annotations] _isLinkPrecedingTarget failed:', err);
    return false;
  }
}

function _asSpineIndex(value) {
  const index = Number(value);
  return Number.isFinite(index) && index >= 0 ? index : -1;
}

function _normalizeSectionHref(href) {
  return _parseHref(href).sectionHref
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^(\.\/)+/, '');
}

function _sectionFilename(href) {
  const sectionHref = _normalizeSectionHref(href);
  const slashIndex = sectionHref.lastIndexOf('/');
  return slashIndex >= 0 ? sectionHref.slice(slashIndex + 1) : sectionHref;
}

function _resolveRelativeSectionHref(baseHref, href) {
  const raw = _parseHref(href).sectionHref.replace(/\\/g, '/');
  if (!raw) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('/')) return _normalizeSectionHref(raw);
  const base = _normalizeSectionHref(baseHref);
  if (!base) return _normalizeSectionHref(raw);
  const parts = base.split('/');
  parts.pop();
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

function _lookupSpineIndex(ctx, sectionHref) {
  if (!ctx || !sectionHref) return -1;

  const directHref = _normalizeSectionHref(sectionHref);
  let index = _asSpineIndex(ctx.spineIndexesByHref?.get(directHref));
  if (index >= 0) return index;

  const relativeHref = _resolveRelativeSectionHref(ctx.currentSpineHref, sectionHref);
  index = _asSpineIndex(ctx.spineIndexesByHref?.get(relativeHref));
  if (index >= 0) return index;

  return _asSpineIndex(ctx.spineIndexesByFilename?.get(_sectionFilename(sectionHref)));
}

function _isCrossDocumentTargetBeforeSource(ctx, sectionHref) {
  const currentIndex = _asSpineIndex(ctx?.currentSpineIndex);
  if (!sectionHref || currentIndex < 0) return false;
  const targetIndex = _lookupSpineIndex(ctx, sectionHref);
  return targetIndex >= 0 && targetIndex < currentIndex;
}

const _bookSpineCache = new WeakMap();

function _indexSpineContext(ctx, book, contents) {
  ctx.currentSpineIndex = _asSpineIndex(contents?.spineIndex ?? contents?.sectionIndex);
  ctx.currentSpineHref = _normalizeSectionHref(contents?.zipPath ?? contents?.href ?? '');

  if (!book) return;
  let cached = _bookSpineCache.get(book);
  if (!cached) {
    const spine = book.spine;
    const byHref = new Map();
    const byFilename = new Map();
    const hrefByIndex = new Map();
    const length = Array.isArray(spine) ? spine.length : Number(spine?.length);
    if (spine && Number.isFinite(length) && length > 0) {
      for (let i = 0; i < length; i++) {
        const section = typeof spine.get === 'function' ? spine.get(i) : spine[i];
        const href = _normalizeSectionHref(section?.zipPath || section?.href);
        if (!href) continue;

        const index = _asSpineIndex(section?.index);
        const sectionIndex = index >= 0 ? index : i;
        byHref.set(href, sectionIndex);
        if (!hrefByIndex.has(sectionIndex)) hrefByIndex.set(sectionIndex, href);

        const filename = _sectionFilename(href);
        if (filename) {
          const previous = byFilename.get(filename);
          byFilename.set(filename, previous === undefined || previous === sectionIndex ? sectionIndex : -1);
        }
      }
    }
    cached = { byHref, byFilename, hrefByIndex };
    _bookSpineCache.set(book, cached);
  }

  ctx.spineIndexesByHref = cached.byHref;
  ctx.spineIndexesByFilename = cached.byFilename;

  if (ctx.currentSpineIndex >= 0 && !ctx.currentSpineHref) {
    ctx.currentSpineHref = cached.hrefByIndex.get(ctx.currentSpineIndex) || '';
  }

  if (ctx.currentSpineIndex < 0 && ctx.currentSpineHref) {
    ctx.currentSpineIndex = _lookupSpineIndex(ctx, ctx.currentSpineHref);
  }
}

function _stripHtmlToText(html) {
  return _normalizeInlineText(String(html || '').replace(/<[^>]+>/g, ' '));
}

function _nodeText(node) {
  return String(node?.textContent ?? node?.nodeValue ?? '');
}

function _serializeNode(node) {
  if (!node) return '';
  if (node.nodeType === 3) return Utils.escapeHtml(node.nodeValue ?? node.textContent ?? '');
  if (typeof node.outerHTML === 'string') return node.outerHTML;
  try {
    if (typeof XMLSerializer !== 'undefined') {
      return new XMLSerializer().serializeToString(node);
    }
  } catch (err) {
    console.warn('[Annotations] _serializeNode XMLSerializer failed:', err);
  }
  return Utils.escapeHtml(_nodeText(node));
}

function _limitFootnoteHtml(html, plainText) {
  const text = _normalizeInlineText(plainText || _stripHtmlToText(html));
  if (text.length <= _MAX_FOOTNOTE_TEXT) return html;
  return `<p>${Utils.escapeHtml(text.slice(0, _MAX_FOOTNOTE_TEXT))}${_FOOTNOTE_TRUNCATION_HINT}</p>`;
}

function _isEmptyAnchorBoundary(node) {
  if (!node || node.nodeType === 3) return false;
  const tag = node.tagName?.toLowerCase();
  if (_EMPTY_ANCHOR_BOUNDARY_TAGS.has(tag)) return true;
  if (tag !== 'a') return false;
  return !!(
    node.id ||
    node.name ||
    node.getAttribute?.('id') ||
    node.getAttribute?.('name')
  );
}

function _collectAfterEmptyAnchor(anchor) {
  if (!anchor || _normalizeInlineText(anchor.textContent).length > 0) return '';
  let html = '';
  let text = '';
  let node = anchor.nextSibling;

  while (node) {
    if (_isEmptyAnchorBoundary(node)) break;
    html += _serializeNode(node);
    text += ' ' + _nodeText(node);
    if (_normalizeInlineText(text).length > _MAX_FOOTNOTE_TEXT) break;
    node = node.nextSibling;
  }

  return html ? _limitFootnoteHtml(html, text) : '';
}

function _readVerticalAlign(el) {
  if (!el) return '';
  const inline = el.style?.verticalAlign;
  if (inline) return String(inline).toLowerCase();
  const view = el.ownerDocument?.defaultView;
  const getter = view?.getComputedStyle ||
    (typeof window !== 'undefined' ? window.getComputedStyle : null);
  if (typeof getter !== 'function') return '';
  try {
    return String(getter.call(view || window, el)?.verticalAlign || '').toLowerCase();
  } catch (err) {
    console.warn('[Annotations] _readVerticalAlign failed:', err);
    return '';
  }
}

function _hasSupLikeStyle(link) {
  return _SUPLIKE_VERTICAL_ALIGN_VALUES.has(_readVerticalAlign(link)) ||
    _SUPLIKE_VERTICAL_ALIGN_VALUES.has(_readVerticalAlign(link?.firstElementChild));
}

function _checkFootnoteTextSignals(link, ctx, signals) {
  const { href, text, cls, fragment, isTargetBeforeSource } = signals;

  if (_RE.navCls.test(cls)) return false;
  if (text.length > 6 && _RE.chapterText.test(text)) return false;
  if (_RE.structFragNeg.test(fragment)) return false;
  if (ctx.hasFootnoteSections && ctx.footnoteSectionNodes.has(link)) return false;
  if (_isIsolatedSourceLink(link, text)) return false;
  if (_isFourDigitNumberMarker(text)) return false;

  // Numeric/symbol marker needs the mirror guard used by isBackLink:
  // no <sup> + block-start is almost certainly a return-to-text link.
  // Reject it regardless of trailing block length; otherwise the short marker
  // is a forward reference.
  if (_RE.noteTextMarker.test(text)) {
    if (!_hasSup(link)) {
      const block = link.closest('p, li, div, dd, td') || link.parentElement;
      if (block && block.textContent.trim().startsWith(text)) return false;
      if (!/^[\[(【]|[*†‡§‖¶\u00B9\u00B2\u00B3\u2070-\u2079]/.test(text)) return false;
    }
    return true;
  }

  if (_RE.filepos.test(href)) return true;
  if (!isTargetBeforeSource && (
    _RE.noteCls.test(cls) || _RE.noteCls.test(link.id || '')
  )) return true;
  if (!isTargetBeforeSource && _RE.noteFragPos.test(fragment)) return true;
  return null;
}

const _EPUB_OPS_NS = 'http://www.idpf.org/2007/ops';

function _getEpubTypeTokens(el) {
  if (!el) return '';
  return (el.getAttributeNS?.(_EPUB_OPS_NS, 'type') || el.getAttribute?.('epub:type') || '').trim();
}

function _hasEpubTypeToken(el, tokenRe) {
  const tokens = _getEpubTypeTokens(el);
  return !!tokens && tokenRe.test(tokens);
}

function _isInEpubTypeContainer(el, tokenRe) {
  let cur = el;
  while (cur) {
    if (_hasEpubTypeToken(cur, tokenRe)) return true;
    cur = cur.parentElement || (cur.parentNode?.nodeType === 1 ? cur.parentNode : null);
  }
  return false;
}

function _checkFootnoteStructuralSignals(link, ctx, signals) {
  const { href, sameDocTarget } = signals;

  // Literal <sup> is the strongest structural signal for a forward reference.
  if (link.parentElement?.tagName === 'SUP' || _hasSup(link)) return true;

  // Skip closest() entirely when the document context found no nav blocks.
  if (ctx.hasNavBlocks && link.closest('nav')) return false;

  // computed style 读取只在便宜 gate 与文本规则之后执行。
  if (_hasSupLikeStyle(link)) return true;

  // Same-document target analysis reuses the single lookup performed by the
  // caller; headings are navigation anchors, while note containers are strong.
  if (href.startsWith('#') && sameDocTarget) {
    if (/^H[1-6]$/.test(sameDocTarget.tagName)) return false;
    const targetType = _getEpubTypeTokens(sameDocTarget);
    if (_RE.noteContainer.test(targetType)) return true;
    if (_RE.noteCls.test(sameDocTarget.className || '')) return true;
    if (_isInEpubTypeContainer(sameDocTarget, /\b(?:footnotes|endnotes)\b/i) || sameDocTarget.closest?.(
      '.footnotes, .endnotes, ' +
      'body[name="notes"], body[name="comments"], ' +
      '[data-body-name="notes"], [data-body-name="comments"], ' +
      'section[data-body-name="notes"], section[data-body-name="comments"]'
    )) return true;
  }

  return false;
}

function _isIsolatedSourceLink(link, text) {
  const linkText = _normalizeInlineText(text);
  if (linkText.length <= _ISOLATED_LINK_MIN_LENGTH) return false;
  const block = link.closest?.('p, li, div, dd, td') || link.parentElement;
  const blockText = _normalizeInlineText(block?.textContent);
  return !!blockText && (linkText.length / blockText.length) >= _ISOLATED_LINK_PARENT_RATIO;
}

function _sanitizePopupHtml(html) {
  const stripped = String(html || '')
    .replace(_RE.cleanBackref, '')
    .replace(_RE.cleanFnref, '');

  const template = document.createElement('template');
  if (!template || !('innerHTML' in template) || !template.content) {
    const p = document.createElement('p');
    p.textContent = _stripHtmlToText(stripped);
    return p;
  }

  if (typeof Utils === 'undefined' || typeof Utils.sanitizeSubtree !== 'function') {
    const p = document.createElement('p');
    p.textContent = _stripHtmlToText(stripped);
    return p;
  }

  template.innerHTML = stripped;
  const root = template.content;
  Utils.sanitizeSubtree(root, 'footnote');
  return root.nodeType === 11 ? root : template.innerHTML;
}

function _parseSectionHtml(rawHtml) {
  if (!rawHtml) return null;
  if (typeof rawHtml === 'object' && typeof rawHtml.querySelector === 'function') return rawHtml;
  if (typeof DOMParser === 'undefined') return null;
  const source = String(rawHtml);
  try {
    const parser = new DOMParser();
    const xhtmlDoc = parser.parseFromString(source, 'application/xhtml+xml');
    if (xhtmlDoc && !xhtmlDoc.querySelector?.('parsererror')) {
      return xhtmlDoc;
    }
    const stripped = source.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    const fallbackHtml = typeof Utils !== 'undefined' && typeof Utils.expandSelfClosingNonVoidTags === 'function'
      ? Utils.expandSelfClosingNonVoidTags(stripped)
      : stripped;
    return parser.parseFromString(fallbackHtml, 'text/html');
  } catch (err) {
    console.warn('[Annotations] _parseSectionHtml failed:', err);
    return null;
  }
}

function _getSpineItemCount(book) {
  const spine = book?.spine;
  if (!spine) return 0;
  return Array.isArray(spine) ? spine.length : (Number(spine.length) || 0);
}

function _getSpineItemAt(book, index) {
  const spine = book?.spine;
  if (!spine || index < 0) return null;
  return typeof spine.get === 'function' ? spine.get(index) : (spine[index] || null);
}

function _findSpineItemByPath(book, targetPath) {
  const norm = _normalizeSectionHref(targetPath);
  if (!norm) return null;
  const count = _getSpineItemCount(book);
  for (let i = 0; i < count; i++) {
    const item = _getSpineItemAt(book, i);
    if (!item) continue;
    const itemZip = _normalizeSectionHref(item.zipPath);
    const itemHref = _normalizeSectionHref(item.href);
    if ((itemZip && itemZip === norm) || (itemHref && itemHref === norm)) {
      return { item, index: _asSpineIndex(item.index) >= 0 ? item.index : i };
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────

const Annotations = {
  popup    : null,
  body     : null,
  titleEl  : null,
  book     : null,
  renderer : null,
  _boundDocument: null,
  _contextSeq: 0,
  _sectionDocCache: new Map(),
  _targetIdIndex: new Map(),
  _mountAbort: null,
  _chapterCancelTokens: new WeakMap(),
  _activeSectionTokens: new Map(),

  // ── Initialisation ──────────────────────────────────────────────────────────

  init() {
    this.popup   = document.getElementById('annotation-popup');
    this.body    = document.getElementById('annotation-body');
    this.titleEl = document.getElementById('annotation-title');

    if (this._boundDocument === document) {
      this._bindGlobalEvents();
      return;
    }
    this._boundDocument = document;

    document.getElementById('annotation-close')
      ?.addEventListener('click', () => this.close());
    this.popup?.addEventListener('click', (e) => {
      if (e.target === this.popup) this.close();
    });
    this.popup?.addEventListener('cancel', (e) => {
      e.preventDefault();
      this.close();
    });
    this._onKeyDown = (e) => {
      if (e.key === 'Escape' && this.popup?.classList.contains('is-visible')) this.close();
    };
    this._isKeyDownBound = false;
    this._bindGlobalEvents();
  },

  mount(context) {
    if (!context) return;
    if (this._mountAbort) { this._mountAbort.abort(); this._mountAbort = null; }
    this.navigate = typeof context.navigate === 'function' ? context.navigate : null;
    this._bindGlobalEvents();
    this.setBook(context.book);
    this.renderer = context.renderer || null;

    if (this.renderer && typeof this.renderer.on === 'function') {
      const mountCtx = this._currentContext();
      const activeSignal = context.signal || (typeof AbortController === 'function' ? (this._mountAbort = new AbortController()).signal : null);
      const sigOpt = activeSignal ? { signal: activeSignal } : undefined;
      this.renderer.on('chapter-rendered', (payload) => {
        this._hookChapter(payload, mountCtx);
      }, sigOpt);
    }
  },

  unmount() {
    this._contextSeq++;
    this._cancelAllSectionTokens();
    if (this._mountAbort) { this._mountAbort.abort(); this._mountAbort = null; }
    this.book = null;
    this.renderer = null;
    this.navigate = null;
    this.close();
    this._clearSectionCache();
    this._targetIdIndex.clear();
    if (this._onKeyDown) {
      document.removeEventListener('keydown', this._onKeyDown);
      this._isKeyDownBound = false;
    }
  },

  setBook(book) {
    if (this.book !== book) {
      this._contextSeq++;
      this._cancelAllSectionTokens();
      this.close();
      this._clearSectionCache();
      this._targetIdIndex.clear();
    }
    this.book = book;
  },

  _cancelAllSectionTokens() {
    for (const token of this._activeSectionTokens.values()) {
      token.cancelled = true;
    }
    this._activeSectionTokens.clear();
  },

  _currentContext() {
    return {
      seq: this._contextSeq,
      book: this.book,
      renderer: this.renderer
    };
  },

  _isCurrentContext(context) {
    return !!context &&
      context.seq === this._contextSeq &&
      context.book === this.book &&
      context.renderer === this.renderer;
  },

  _bindGlobalEvents() {
    if (!this._onKeyDown || this._isKeyDownBound) return;
    document.addEventListener('keydown', this._onKeyDown);
    this._isKeyDownBound = true;
  },

  _clearSectionCache() {
    this._sectionDocCache.clear();
  },

  _getCachedSectionDocument(cacheKey) {
    if (!cacheKey || !this._sectionDocCache.has(cacheKey)) return null;
    const loaded = this._sectionDocCache.get(cacheKey);
    this._sectionDocCache.delete(cacheKey);
    this._sectionDocCache.set(cacheKey, loaded);
    return loaded;
  },

  _rememberSectionDocument(cacheKey, loaded) {
    if (!cacheKey || !loaded) return;
    if (this._sectionDocCache.has(cacheKey)) this._sectionDocCache.delete(cacheKey);
    this._sectionDocCache.set(cacheKey, loaded);
    while (this._sectionDocCache.size > _FOOTNOTE_SECTION_CACHE_LIMIT) {
      const firstKey = this._sectionDocCache.keys().next().value;
      this._sectionDocCache.delete(firstKey);
    }
  },

  async _loadSectionDocument(activeBook, spineItem, cacheKey, cancelToken, context) {
    const key = cacheKey || spineItem?.zipPath || spineItem?.href || '';
    const cached = this._getCachedSectionDocument(key);
    if (cached) return cached;

    if (!activeBook || typeof activeBook.getSectionRawHtml !== 'function') return null;
    const rawHtml = await activeBook.getSectionRawHtml(spineItem.index);
    if (cancelToken?.cancelled || !this._isCurrentContext(context)) return null;
    const loaded = _parseSectionHtml(rawHtml);
    if (!loaded) return null;
    this._rememberSectionDocument(key, loaded);
    return loaded;
  },

  // ── Phase 0: Document context (one scan per section) ───────────────────────

  /**
   * Scan the chapter container once and cache costly results.
   * Subsequent per-link checks use O(1) WeakSet lookups instead of DOM queries.
   *
   * @param  {Document|Element} doc
   * @param  {object}           contents
   * @returns {DocContext}
   */
  _buildDocContext(doc, contents, book = this.book) {
    const root = doc?.body || doc;
    const queryRoot = typeof doc?.querySelectorAll === 'function' ? doc : root;
    const ctx = {
      doc,
      isGlobalTocDoc       : false,   // whole spine item is a nav/TOC file
      hasNavBlocks         : false,   // document contains <nav> elements
      tocLinkNodes         : new WeakSet(),
      hasTocLinks          : false,
      footnoteSectionNodes : new WeakSet(),  // links inside epub:type footnote sections
      hasFootnoteSections  : false,
      currentSpineIndex    : -1,
      currentSpineHref     : '',
      spineIndexesByHref   : new Map(),
      spineIndexesByFilename: new Map(),
    };

    _indexSpineContext(ctx, book, contents);
    if (!queryRoot || typeof queryRoot.querySelectorAll !== 'function') return ctx;

    const allNavs = queryRoot.querySelectorAll('nav');
    const hasEpubNavToc = Array.from(allNavs || []).some((nav) => _hasEpubTypeToken(nav, /\b(?:toc|landmarks)\b/i));
    ctx.isGlobalTocDoc =
      hasEpubNavToc ||
      !!queryRoot.querySelector?.('nav[epub\\:type~="toc"], nav[epub\\:type~="landmarks"]') ||
      _RE.navCls.test(root?.id || '') ||
      _RE.navCls.test(root?.className || '');

    if (ctx.isGlobalTocDoc) return ctx;

    ctx.hasNavBlocks = (allNavs && allNavs.length > 0) || !!queryRoot.querySelector?.('nav');

    // Index links inside TOC-like lists so per-link checks are O(1)
    queryRoot.querySelectorAll('ol, ul').forEach((list) => {
      if (!this._isTocList(list)) return;
      const anchors = list.querySelectorAll('a');
      for (let i = 0; i < anchors.length; i++) {
        ctx.tocLinkNodes.add(anchors[i]);
        ctx.hasTocLinks = true;
      }
    });

    // Index links inside semantically-marked footnote/endnote sections.
    // Only present in well-formed EPUB3 books; Calibre books won't populate this.
    // The structural heuristics in isBackLink/isFootnoteLink cover the Calibre case.
    try {
      const fnSectionSel =
        '.footnotes, .endnotes, ' +
        'body[name="notes"], body[name="comments"], ' +
        'body[name="notes"] section, body[name="comments"] section, ' +
        '[data-body-name="notes"], [data-body-name="comments"], ' +
        '[data-body-name="notes"] section, [data-body-name="comments"] section, ' +
        'section[data-body-name="notes"], section[data-body-name="comments"]';
      const fnSectionList = Array.from(queryRoot.querySelectorAll(fnSectionSel) || []);
      const nsTokenRe = /\b(?:footnotes|endnotes|footnote)\b/i;
      // 兼顾 queryRoot 自身（EpubRenderer 会将 <body name="notes"/class="footnotes"/epub:type="endnotes"> 迁移到 sectionEl 自身）
      if (
        (typeof queryRoot.matches === 'function' && queryRoot.matches(fnSectionSel)) ||
        _hasEpubTypeToken(queryRoot, nsTokenRe) ||
        queryRoot.dataset?.bodyName === 'notes' ||
        queryRoot.dataset?.bodyName === 'comments'
      ) {
        fnSectionList.push(queryRoot);
      }
      const allEls = queryRoot.querySelectorAll('*') || [];
      for (let i = 0; i < allEls.length; i++) {
        const el = allEls[i];
        if (_hasEpubTypeToken(el, nsTokenRe)) {
          fnSectionList.push(el);
        }
      }
      for (let i = 0; i < fnSectionList.length; i++) {
        const anchors = fnSectionList[i].querySelectorAll('a[href]');
        for (let j = 0; j < anchors.length; j++) {
          ctx.footnoteSectionNodes.add(anchors[j]);
          ctx.hasFootnoteSections = true;
        }
      }
    } catch (err) {
      console.warn('[Annotations] _buildSectionContext scan error:', err);
    }

    return ctx;
  },

  /**
   * Heuristic: does this list look like a Table of Contents?
   * Thresholds follow the Calibre/KOReader-style "many long chapter links"
   * navigation-list signal and are evaluated once per list, never per link.
   * A list qualifies when >= 60% of its direct <li> children contain an <a>
   * whose text is longer than 10 characters (chapter/section titles).
   */
  _isTocList(listEl) {
    if (!listEl) return false;
    const children = listEl.children;
    if (children && children.length !== undefined) {
      if (children.length < _TOC_MIN_ITEMS) return false;
      let liCount = 0;
      let longLinked = 0;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child && child.tagName === 'LI') {
          liCount++;
          const a = typeof child.querySelector === 'function' ? child.querySelector('a') : null;
          if (a && a.textContent && a.textContent.trim().length > _TOC_LINK_TEXT_MIN_LENGTH) {
            longLinked++;
          }
        }
      }
      if (liCount < _TOC_MIN_ITEMS) return false;
      return (longLinked / liCount) >= _TOC_LONG_LINK_RATIO;
    }
    return false;
  },

  // ── Phase 1: Back-link detection (cheapest signals first) ──────────────────

  /**
   * Returns true if this link is a "return to text" anchor inside a footnote.
   *
   * Stage 0  epub:type / role attrs — O(1), authoritative
   * Stage 1  class / href fragment  — O(1)
   * Stage 2  glyph / keyword text   — O(1)
   * Stage 3  structural DOM         — one closest() call, only when needed
   *
   * @param  {HTMLElement} link
   * @param  {DocContext}  ctx
   * @returns {boolean}
   */
  isBackLink(link, ctx) {
    // Stage 0: Semantic attributes — definitive when present
    const epubType = (typeof link.getAttributeNS === 'function' ? link.getAttributeNS('http://www.idpf.org/2007/ops', 'type') : null) ||
                     link.getAttribute('epub:type') || '';
    if (_RE.backlinkSemantic.test(epubType)) return true;

    const role = link.getAttribute('role') || '';
    if (_RE.backlinkSemantic.test(role)) return true;

    // Stage 1: Class name and href fragment pattern
    if (_RE.backlinkCls.test(link.className || '')) return true;

    const href = link.getAttribute('href') || '';
    if (_RE.backlinkFrag.test(href)) return true;

    // Stage 2: Return glyph or keyword
    const text = link.textContent.trim();
    if (_RE.backlinkGlyph.test(text) || _RE.backlinkWord.test(text)) return true;

    // Stage 3: Structural — numeric/symbol marker at the start of a footnote block.
    //
    // Targets Calibre-generated books, which have no epub:type markup.
    // Typical pattern:
    //   <p><a href="maintext.html#ref2">2</a>This is the footnote text...</p>
    //
    // All four conditions must hold:
    //   (a) text matches noteTextMarker  (short number or symbol)
    //   (b) link has no <sup> ancestor or descendant
    //       -- forward references ALWAYS use superscript; back-links never do
    //   (c) the nearest block's text starts with the link's text
    //       -- link is the first visible content in the block
    //   (d) the block contains more text beyond the link
    //       -- the block is a footnote body, not a lone label
    //
    // Correctly excluded:
    //   <a><sup>[2]</sup></a>   fails (b)
    //   <a>2</a> mid-paragraph  fails (c)
    //   <a>2</a> alone in block fails (d)
    if (_RE.noteTextMarker.test(text)) {
      if (!_hasSup(link)) {
        const block = link.closest('p, li, div, dd, td') || link.parentElement;
        if (block) {
          const blockText = block.textContent.trim();
          if (blockText.startsWith(text) && blockText.length > text.length + 3) return true;
        }
      }
    }

    return false;
  },

  // ── Phase 2: Footnote link detection (four-stage pipeline) ─────────────────

  /**
   * Returns true if this link should open the annotation popup.
   *
   * Stage 0  Hard gates        — pure string ops, zero DOM
   * Stage 1  EPUB3 semantics   — authoritative, O(1) attr reads
   * Stage 2  Text/class/frag   — heuristic, O(1)
   * Stage 3  Structural DOM    — targeted queries, only for ambiguous cases
   *
   * @param  {HTMLElement} link
   * @param  {DocContext}  ctx
   * @returns {boolean}
   */
  isFootnoteLink(link, ctx) {
    // Stage 0: Hard gates — eliminate obviously non-footnote links ────────────
    if (!link || !ctx) return false;
    const href = link.getAttribute('href') || '';
    if (!href) return false;
    if (/^(https?:|mailto:|javascript:|data:|tel:)/i.test(href)) return false;
    if (ctx.isGlobalTocDoc) return false;
    if (ctx.hasTocLinks && ctx.tocLinkNodes.has(link)) return false;

    // Stage 1: EPUB3 semantics — trust epub:type and role when present ─────────
    const epubType = link.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ||
                     link.getAttribute('epub:type') || '';
    const role     = link.getAttribute('role') || '';
    if (_RE.noteSemanticPos.test(epubType) || _RE.noteSemanticPos.test(role)) return true;

    if (href.indexOf('#') === -1) return false;
    const text = link.textContent.trim();
    if (text.length > 40) return false;

    // Stage 2: Text / class / fragment heuristics ─────────────────────────────
    const cls        = link.className || '';
    const parsedHref = _parseHref(href);
    const fragment   = parsedHref.fragmentId;
    const sameDocTarget = href.startsWith('#') && ctx.doc
      ? this._findTarget(ctx.doc, fragment)
      : null;
    const isTargetBeforeSource =
      _isSameDocumentTargetBeforeSource(link, sameDocTarget) ||
      _isCrossDocumentTargetBeforeSource(ctx, parsedHref.sectionHref);
    const signals = { href, text, cls, fragment, sameDocTarget, isTargetBeforeSource };
    const textDecision = _checkFootnoteTextSignals(link, ctx, signals);
    if (textDecision !== null) return textDecision;

    // Stage 3: Structural DOM — only for links that remain ambiguous ──────────
    return _checkFootnoteStructuralSignals(link, ctx, signals);
  },

  // ── Content resolution ─────────────────────────────────────────────────────

  /**
   * Resolve a footnote href, load the content, and open the popup.
   *
   * @param {string}   href         -- raw href from data-footnote-href
   * @param {object}   contents     -- section context for the current section
   * @param {object}   cancelToken  -- { cancelled: boolean }
   * @returns {Promise<boolean>}
   */
  async showFootnote(href, contents, cancelToken, context = this._currentContext()) {
    if (!this._isCurrentContext(context)) return false;
    try {
      let targetId    = '';
      let sectionHref = '';
      let displayHref = href;
      const parsedHref = _parseHref(href);
      const curZip = _normalizeSectionHref(contents?.zipPath ?? contents?.href ?? '') ||
        _normalizeSectionHref(context.renderer?.getCurrentLocation?.()?.href || '');

      if (!parsedHref.sectionHref && parsedHref.fragmentId) {
        // Same-document fragment
        targetId = parsedHref.fragmentId;
        const searchRoot = contents?.sectionEl || contents?.document || contents?.doc;
        const target = this._findTarget(searchRoot, targetId);
        if (!this._isCurrentContext(context)) return false;
        if (target) {
          displayHref = curZip ? `${curZip}#${targetId}` : `#${targetId}`;
          this._displayContent(this._extractContent(target), displayHref, context);
          return true;
        }
        return false;
      } else {
        sectionHref = parsedHref.sectionHref;
        targetId = parsedHref.fragmentId;
      }

      if (cancelToken?.cancelled) return false;

      const result = await this._loadFromBook(sectionHref, targetId, cancelToken, context, curZip);
      if (cancelToken?.cancelled) return false;
      if (!this._isCurrentContext(context)) return false;

      if (result?.html) {
        displayHref = targetId ? `${result.href}#${targetId}` : result.href;
        this._displayContent(result.html, displayHref, context);
        return true;
      }

      // Last resort: popup with only the navigation link
      let resolvedHref = href;
      if (curZip && typeof context.book?.resolveHref === 'function') {
        try {
          const r = context.book.resolveHref(curZip, href);
          if (r?.zipPath) resolvedHref = r.fragment ? `${r.zipPath}#${r.fragment}` : r.zipPath;
        } catch (err) {
          console.warn('[Annotations] Resolved href fallback failed:', err);
        }
      }
      this._displayContent(
        '<p class="annotation-fallback-hint">点击下方链接查看注释内容</p>',
        resolvedHref,
        context,
        { isFallbackHint: true }
      );
      return true;

    } catch (err) {
      if (!cancelToken?.cancelled) console.warn('Annotation: showFootnote failed', href, err);
      return false;
    }
  },

  /**
   * Find an element by id or name, accepting a Document or an XML string.
   *
   * @param  {Document|string} doc
   * @param  {string}          targetId
   * @returns {Element|null}
   */
  _findTarget(doc, targetId) {
    if (!doc || !targetId) return null;
    const candidates = [targetId];
    if (typeof targetId === 'string' && targetId.includes('%')) {
      try {
        const decoded = decodeURIComponent(targetId);
        if (decoded && decoded !== targetId) candidates.push(decoded);
      } catch (_decodeErr) { /* ignore malformed percent encoding */ }
    }
    const escapeFn = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
      ? CSS.escape
      : (s) => String(s).replace(/["\\]/g, '\\$&');
    for (const id of candidates) {
      try {
        if (typeof doc.getElementById === 'function') {
          const el = doc.getElementById(id);
          if (el) return el;
        }
      } catch (err) {
        console.warn('[Annotations] _findTarget getElementById failed:', id, err);
      }
      try {
        const escaped = escapeFn(id);
        if (typeof doc.querySelector === 'function') {
          const found = doc.querySelector(`[id="${escaped}"]`) ||
            doc.querySelector(`[name="${escaped}"]`);
          if (found) return found;
        }
      } catch (err) {
        console.warn('[Annotations] _findTarget querySelector failed:', id, err);
      }
    }
    return null;
  },

  /**
   * Extract meaningful HTML from a target element.
   *
   * If the target is an inline element (<a>, <sup>, <sub>) or contains very
   * little text, walk up to the nearest block ancestor so the popup shows the
   * full footnote sentence rather than just the reference marker.
   *
   * The walk is strictly bounded: stops at <body>, <html>, or the document node.
   *
   * @param  {Element} el
   * @returns {string}
   */
  _extractContent(el) {
    if (!el) return '';
    const tag = el.tagName?.toLowerCase();

    const extractDtDefinitions = (dtEl) => {
      const parts = [];
      const textParts = [];
      let sib = dtEl.nextElementSibling;
      while (sib) {
        const st = sib.tagName?.toLowerCase();
        if (st === 'dt') break;
        if (st === 'dd') {
          const h = sib.innerHTML || (typeof XMLSerializer !== 'undefined' ? new XMLSerializer().serializeToString(sib) : (sib.textContent || ''));
          if (h) parts.push(h);
          if (sib.textContent) textParts.push(sib.textContent);
        }
        sib = sib.nextElementSibling;
      }
      return parts.length > 0 ? _limitFootnoteHtml(parts.join('\n'), textParts.join(' ')) : '';
    };

    if (tag === 'dt') {
      const ddContent = extractDtDefinitions(el);
      if (ddContent) return ddContent;
    }

    if (tag === 'a') {
      const siblingContent = _collectAfterEmptyAnchor(el);
      if (siblingContent) return siblingContent;
    }

    if (tag === 'a' || tag === 'sup' || tag === 'sub' ||
        (el.textContent || '').trim().length < 5) {

      let p = el.parentElement || el.parentNode;
      while (p) {
        const t = p.tagName?.toLowerCase();
        if (!t || t === 'body' || t === 'html' || p.nodeType === 9) break;
        if (_BLOCK_TAGS.has(t)) break;
        p = p.parentElement || p.parentNode;
      }

      if (p) {
        const t = p.tagName?.toLowerCase();
        if (t === 'dt') {
          const ddContent = extractDtDefinitions(p);
          if (ddContent) return ddContent;
        }
        if (t && _BLOCK_TAGS.has(t))
          return _limitFootnoteHtml(
            p.innerHTML || (typeof XMLSerializer !== 'undefined' ? new XMLSerializer().serializeToString(p) : (p.textContent || '')),
            p.textContent
          );
      }
    }

    return _limitFootnoteHtml(
      el.innerHTML || (typeof XMLSerializer !== 'undefined' ? new XMLSerializer().serializeToString(el) : (el.textContent || '')),
      el.textContent
    );
  },

  /**
   * Load footnote content from a spine section (possibly not the current one).
   *
   * Resolution order:
   *   1. Direct spine.get(sectionHref)
   *   2. Relative path resolved against current section's directory
   *   3. Filename match (handles OPF path-prefix differences)
   *   4. Brute-force scan of every spine item for targetId
   *
   * cancelToken is checked before every async step so the scan aborts
   * immediately when the user navigates away.
   *
   * @param  {string} sectionHref
   * @param  {string} targetId
   * @param  {object} cancelToken
   * @returns {Promise<{html:string, href:string}|null>}
   */
  async _extractFromMatch(activeBook, match, targetId, cancelToken, context) {
    if (!match?.item) return null;
    const item = { ...match.item, index: match.index };
    const cacheKey = item.zipPath || item.href || '';
    const loaded = await this._loadSectionDocument(activeBook, item, cacheKey, cancelToken, context);
    if (!loaded) return null;
    if (targetId) {
      const el = this._findTarget(loaded, targetId);
      if (!el) return null;
      this._targetIdIndex.set(targetId, cacheKey);
      return { html: this._extractContent(el), href: item.zipPath || item.href || cacheKey };
    }
    const bodyEl = loaded.querySelector?.('body');
    const html = bodyEl
      ? _limitFootnoteHtml(bodyEl.innerHTML || new XMLSerializer().serializeToString(bodyEl), bodyEl.textContent)
      : '';
    return html ? { html, href: item.zipPath || item.href || cacheKey } : null;
  },

  async _loadFromBook(sectionHref, targetId, cancelToken, context = this._currentContext(), curZipPath = '') {
    if (!this._isCurrentContext(context) || !context.book) return null;
    const activeBook = context.book;
    const baseZip = curZipPath || _normalizeSectionHref(context.renderer?.getCurrentLocation?.()?.href || '');
    try {
      let match = null;
      if (sectionHref) {
        if (baseZip && typeof activeBook.resolveHref === 'function') {
          try {
            const resolved = activeBook.resolveHref(baseZip, sectionHref);
            if (resolved?.zipPath) match = _findSpineItemByPath(activeBook, resolved.zipPath);
          } catch (err) {
            console.warn('[Annotations] book.resolveHref failed:', err);
          }
        }
        match = match ||
          _findSpineItemByPath(activeBook, sectionHref) ||
          (baseZip ? _findSpineItemByPath(activeBook, _resolveRelativeSectionHref(baseZip, sectionHref)) : null);
        if (!match) {
          const filename = _sectionFilename(sectionHref);
          const count = _getSpineItemCount(activeBook);
          for (let i = 0; i < count; i++) {
            const item = _getSpineItemAt(activeBook, i);
            if (filename && _sectionFilename(item?.zipPath || item?.href) === filename) {
              match = { item, index: _asSpineIndex(item?.index) >= 0 ? item.index : i };
              break;
            }
          }
        }
      }

      if (match?.item) {
        const direct = await this._extractFromMatch(activeBook, match, targetId, cancelToken, context);
        if (direct) return direct;
      }

      if (targetId && this._targetIdIndex.has(targetId)) {
        const indexedMatch = _findSpineItemByPath(activeBook, this._targetIdIndex.get(targetId));
        if (indexedMatch?.item) {
          const indexedRes = await this._extractFromMatch(activeBook, indexedMatch, targetId, cancelToken, context);
          if (indexedRes) return indexedRes;
        }
        this._targetIdIndex.delete(targetId);
      }

      // Method 4: reverse-order scan (endnotes typically sit at back of book) with attribute-level pre-filter
      if (targetId && sectionHref && typeof activeBook.getSectionRawHtml === 'function') {
        const idCandidates = [targetId];
        if (typeof targetId === 'string' && targetId.includes('%')) {
          try {
            const dec = decodeURIComponent(targetId);
            if (dec && dec !== targetId) idCandidates.push(dec);
          } catch (_decErr) { /* ignore */ }
        }
        const escapedPattern = idCandidates.map((s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        const attrPreFilterRe = new RegExp(`(?:id|name)\\s*=\\s*(?:"(?:${escapedPattern})"|'(?:${escapedPattern})')`);
        const count = _getSpineItemCount(activeBook);
        const MAX_SCAN_SECTIONS = 24;
        const SCAN_BUDGET_MS = 180;
        const scanStart = Date.now();
        let scanned = 0;
        for (let i = count - 1; i >= 0 && scanned < MAX_SCAN_SECTIONS; i--) {
          if (cancelToken?.cancelled || !this._isCurrentContext(context)) return null;
          if (scanned > 0 && (Date.now() - scanStart) >= SCAN_BUDGET_MS) break;
          const item = _getSpineItemAt(activeBook, i);
          if (!item) continue;
          scanned++;
          const idx = _asSpineIndex(item.index) >= 0 ? item.index : i;
          try {
            const rawHtml = await activeBook.getSectionRawHtml(idx);
            if (cancelToken?.cancelled || !this._isCurrentContext(context)) return null;
            if (!rawHtml || (typeof rawHtml === 'string' && !attrPreFilterRe.test(rawHtml))) continue;
            const cacheKey = item.zipPath || item.href || String(idx);
            const loaded = _parseSectionHtml(rawHtml);
            if (!loaded) continue;
            this._rememberSectionDocument(cacheKey, loaded);
            const el = this._findTarget(loaded, targetId);
            if (el) {
              this._targetIdIndex.set(targetId, cacheKey);
              return { html: this._extractContent(el), href: item.zipPath || item.href || cacheKey };
            }
          } catch (err) {
            console.warn('[Annotations] brute-force section load error:', item.zipPath || item.href, err);
          }
        }
      }
    } catch (err) {
      if (!cancelToken?.cancelled) console.warn('Annotation: _loadFromBook error', err);
    }
    return null;
  },

  // ── Display ────────────────────────────────────────────────────────────────

  /**
   * Render footnote content into the popup and make it visible.
   *
   * @param {string} html  -- footnote body HTML
   * @param {string} href  -- navigation target (anchor or path#fragment)
   */
  _displayContent(html, href, context = this._currentContext(), options = {}) {
    if (!this._isCurrentContext(context) || !this.body || !this.titleEl || !this.popup) return;
    // EPUB 注释内容来自书籍包内，进入宿主扩展页前必须逐属性清洗，并直接挂载清洗后节点避免二次序列化。
    const sanitizedNode = _sanitizePopupHtml(html);
    if (sanitizedNode && typeof sanitizedNode === 'object') {
      if (typeof this.body.replaceChildren === 'function') {
        this.body.replaceChildren(sanitizedNode);
      } else {
        this.body.innerHTML = '';
        this.body.appendChild?.(sanitizedNode);
      }
    } else {
      this.body.innerHTML = String(sanitizedNode || '');
    }
    if (options?.isFallbackHint) {
      const hintP = this.body.querySelector?.('p');
      if (hintP && hintP.classList) hintP.classList.add('annotation-fallback-hint');
    }

    this.titleEl.textContent = '注释';

    const jumpWrap = document.createElement('div');
    jumpWrap.className = 'annotation-jump-link';
    // Build jump link via DOM API — no innerHTML with string interpolation
    const anchor = document.createElement('a');
    anchor.href        = '#';
    anchor.textContent = '跳转到注释位置 →';
    anchor.addEventListener('click', async (e) => {
      e.preventDefault();
      if (!this._isCurrentContext(context)) return;
      this.close();
      if (!href) return;
      const nav = this.navigate || ((t) => context.renderer?.display(t));
      try {
        await nav(href);
      } catch (navErr) {
        console.warn('[Annotations] navigate direct href failed, retrying base:', href, navErr);
        try {
          const base = _parseHref(href).sectionHref;
          if (base && base !== href) {
            await nav(base);
          }
        } catch (baseErr) { console.warn('[Annotations] navigate base href failed:', href, baseErr); }
      }
    });
    jumpWrap.appendChild(anchor);
    this.body.appendChild(jumpWrap);

    this.popup.classList.add('is-visible');
    if (typeof this.popup.showModal === 'function' && !this.popup.open) {
      try {
        this.popup.showModal();
      } catch (err) {
        console.warn('[Annotations] dialog.showModal fallback:', err);
      }
    }
  },

  close() {
    this.popup?.classList.remove('is-visible');
    if (this.popup && typeof this.popup.close === 'function' && this.popup.open) {
      try {
        this.popup.close();
      } catch (err) {
        console.warn('[Annotations] dialog.close fallback:', err);
      }
    }
    if (this.body) this.body.innerHTML = '';
  },

  // ── Chapter render hook ───────────────────────────────────────────────────

  _getOrBuildDocContext(root, spineIndex, book) {
    if (root && _docContextCache.has(root)) return _docContextCache.get(root);
    const spineItem = _getSpineItemAt(book, spineIndex);
    const contents = {
      doc: root,
      sectionEl: root?.classList?.contains?.('epub-chapter') ? root : null,
      spineIndex,
      zipPath: spineItem?.zipPath || spineItem?.href || ''
    };
    const ctx = this._buildDocContext(root, contents, book);
    if (root) _docContextCache.set(root, ctx);
    return ctx;
  },

  /**
   * Click-time footnote detection: preserves native <a href> accessibility
   * and eliminates O(links) chapter-render DOM scans.
   * Returns true if the link was claimed as a footnote reference.
   */
  tryHandleLinkClick(payload, mountCtx = this._currentContext()) {
    const element = payload?.element;
    if (!element || !this._isCurrentContext(mountCtx)) return false;
    const preStampedHref = element.getAttribute?.(_FN_DATA_ATTR);
    const rawHref = preStampedHref || payload?.href || element.getAttribute?.('href') || '';
    if (!rawHref) return false;

    const chapterEl = element.closest?.('.epub-chapter');
    const spineIndex = Number.isInteger(payload?.sourceSpineIndex)
      ? payload.sourceSpineIndex
      : _asSpineIndex(chapterEl?.dataset?.spineIndex);
    const spineItem = _getSpineItemAt(mountCtx.book || this.book, spineIndex);
    const doc = element.ownerDocument;
    const root = chapterEl || doc;

    if (!preStampedHref) {
      if (!root) return false;
      const ctx = this._getOrBuildDocContext(root, spineIndex, mountCtx.book || this.book);
      if (ctx.isGlobalTocDoc) return false;
      if (this.isBackLink(element, ctx)) return false;
      if (!this.isFootnoteLink(element, ctx)) return false;
      element.classList?.add?.(_FN_CSS_CLASS);
    }

    if (payload && typeof payload === 'object') payload._handledByAnnotations = true;

    const sectionKey = chapterEl || doc;
    const cancelToken = (sectionKey && this._chapterCancelTokens.get(sectionKey)) || { cancelled: false };
    Promise.resolve(this.showFootnote(
      rawHref,
      {
        doc,
        document: doc,
        sectionEl: chapterEl || null,
        spineIndex,
        zipPath: spineItem?.zipPath || spineItem?.href || ''
      },
      cancelToken,
      mountCtx
    )).then((shown) => {
      if (shown || cancelToken?.cancelled || !this._isCurrentContext(mountCtx)) return;
      const nav = this.navigate || ((t) => mountCtx.renderer?.display?.(t));
      if (typeof nav !== 'function') return;
      const parsed = _parseHref(rawHref);
      let fallbackTarget = rawHref;
      if (!parsed.sectionHref && parsed.fragmentId && spineIndex >= 0) {
        fallbackTarget = { spineIndex, fragment: parsed.fragmentId };
      } else if (spineItem?.zipPath && typeof this.book?.resolveHref === 'function') {
        const resolved = this.book.resolveHref(spineItem.zipPath, rawHref);
        if (resolved && resolved.spineIndex >= 0) {
          fallbackTarget = { spineIndex: resolved.spineIndex, fragment: resolved.fragment || '' };
        }
      }
      Promise.resolve(nav(fallbackTarget)).catch((err) => {
        console.warn('[Annotations] footnote fallback navigation failed:', rawHref, err);
      });
    }).catch((err) => {
      console.warn('[Annotations] showFootnote click failed:', rawHref, err);
    });
    return true;
  },

  _hookChapter({ spineIndex, doc, sectionEl }, context = this._currentContext()) {
    if (!this._isCurrentContext(context)) return;
    const root = sectionEl || doc;
    if (!root || _hookedSections.has(root)) return;
    _hookedSections.add(root);

    const sectionKey = sectionEl || doc;
    for (const [trackedKey, trackedToken] of this._activeSectionTokens.entries()) {
      if (trackedKey !== sectionKey && (trackedKey?.isConnected === false || trackedKey?.defaultView === null)) {
        trackedToken.cancelled = true;
        this._activeSectionTokens.delete(trackedKey);
      }
    }
    const token = { cancelled: false };
    if (sectionKey) {
      const prevToken = this._activeSectionTokens.get(sectionKey);
      if (prevToken) prevToken.cancelled = true;
      this._chapterCancelTokens.set(sectionKey, token);
      this._activeSectionTokens.set(sectionKey, token);
    }
  },
  };

  window.Annotations = Annotations;
})();
