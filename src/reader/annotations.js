/**
 * Annotations Module — EPUB Reader Chrome Extension
 * Click-time footnote/endnote detection & popup display (Kindle/Calibre style).
 *
 * - Detection: tryHandleLinkClick() builds per-chapter context once (WeakMap),
 *   runs isBackLink() + 4-stage isFootnoteLink() in O(depth) with zero full-chapter scans.
 * - Resolution: direct resolveHref → Step 2.5 directory-proximity basename disambiguation
 *   → namespaced _targetIdIndex → Method 4 reverse scan (24 sections / 180ms budget).
 * - Rendering: <template> DOM backlink stripping + EpubSanitizer.sanitizeSubtree('footnote')
 *   (fail-closed plain-text degradation when sanitizer unavailable) into native <dialog>.
 */

(function () {
'use strict';

const _RE = Object.freeze({
  noteSemanticPos : /\bnoteref\b|\bdoc-noteref\b|\bannoref\b/i,
  noteContainer   : /\b(footnote|endnote|rearnote)\b/i,
  noteCls         : /\b(fn|ft|note|footnote|endnote|annotation|ann)([-_]?(ref|link|mark))?\d*\b/i,
  noteFragPos     : /^(fn|ft|note|endnote|footnote|annotation|en|n|ref)\d+/i,
  noteTextMarker  : /^[\[(【]?(\d{1,3}|[ivxlcdmIVXLCDM]{1,6})[\])】]?$|^[*†‡§‖¶]{1,3}$|^[\u00B9\u00B2\u00B3\u2070-\u2079]+$/,
  filepos         : /#filepos\d+/i,
  navCls          : /\b(toc|nav|contents?|chapter[-_]?link|catalog|index[-_]?entry)\b/i,
  chapterText     : /^(chapter|part|section|preface|appendix|附录|第.+[章节]|Part\s+[IVXLCDM]+)/i,
  structFragNeg   : /^(ch(ap(ter)?)?|sec(tion)?|part|fig(ure)?|tbl|table|img|image)\d*/i,
  backlinkSemantic: /\bbacklink\b|\bdoc-backlink\b/i,
  backlinkCls     : /\b(backlink|footnote-backref|back[-_]?ref|noteref[-_]?back|fn[-_]?back|return[-_]?link)\b/i,
  backlinkFrag    : /#(backref|back_ref|fnref|noteref|src_|return)/i,
  backlinkGlyph   : /^[↩←⏎↲↑\u21A9\u2190^][\uFE0E\uFE0F]?$/,
  backlinkWord    : /^(\[back\]|返回|回到正文|跳回|back|return)$/i
});

const _EPUB_OPS_NS = 'http://www.idpf.org/2007/ops';
const _BLOCK_TAGS = new Set([
  'p', 'div', 'li', 'aside', 'section', 'blockquote',
  'dd', 'dt', 'figure', 'figcaption', 'article'
]);
const _EMPTY_ANCHOR_BOUNDARY_TAGS = new Set(['hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const _SUPLIKE_VERTICAL_ALIGN_VALUES = new Set(['super']);
const _FB2_NOTES_SEL = 'body[name="notes"], body[name="comments"], [data-body-name="notes"], [data-body-name="comments"]';
const _FOOTNOTE_CONTAINER_SEL = `.footnotes, .endnotes, [role="doc-footnote"], [role="doc-endnotes"], ${_FB2_NOTES_SEL}`;
const _TARGET_NOTE_CONTAINER_SEL = `.footnotes, .endnotes, ${_FB2_NOTES_SEL}, section[data-body-name="notes"], section[data-body-name="comments"]`;

const _TOC_MIN_ITEMS = 3;
const _TOC_LINK_TEXT_MIN_LENGTH = 10;
const _TOC_LONG_LINK_RATIO = 0.6;
const _ISOLATED_LINK_MIN_LENGTH = 6;
const _ISOLATED_LINK_PARENT_RATIO = 0.8;
const _MAX_FOOTNOTE_TEXT = 2000;
const _FOOTNOTE_TRUNCATION_HINT = '… [内容过长，请点击原文]';
const _FOOTNOTE_SECTION_CACHE_LIMIT = 5;
const _DOCUMENT_POSITION_DISCONNECTED = 1;
const _DOCUMENT_POSITION_PRECEDING = 2;

const _docContextCache = new WeakMap();

function _hasSup(link) {
  if (!link) return false;
  return (typeof link.closest === 'function' && link.closest('sup') !== null) ||
    (typeof link.querySelector === 'function' && link.querySelector('sup') !== null);
}

function _parseHref(href) {
  const raw = String(href || '');
  const hashIndex = raw.indexOf('#');
  if (hashIndex < 0) return { sectionHref: raw, fragmentId: '' };
  return { sectionHref: raw.slice(0, hashIndex), fragmentId: raw.slice(hashIndex + 1) };
}

function _normalizeInlineText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function _isFourDigitNumberMarker(text) {
  return /^[\[(【]?\d{4}[\])】]?$/.test(_normalizeInlineText(text));
}

function _asSpineIndex(value) {
  const index = Number(value);
  return Number.isFinite(index) && index >= 0 ? index : -1;
}

function _normalizeZipPath(href) {
  let raw = _parseHref(href).sectionHref.replace(/\\/g, '/').trim();
  if (!raw) return '';
  try {
    raw = decodeURIComponent(raw);
  } catch (err) {
    console.warn('[Annotations] _normalizeZipPath decode failed:', raw, err);
  }
  return raw.replace(/^\/+/, '').replace(/^(\.\/)+/, '');
}

function _getBasename(pathStr) {
  const norm = _normalizeZipPath(pathStr).toLowerCase();
  if (!norm) return '';
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function _getDirPath(pathStr) {
  const norm = _normalizeZipPath(pathStr).toLowerCase();
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

function _sharedDirPrefixLen(pathA, pathB) {
  const dirA = _getDirPath(pathA);
  const dirB = _getDirPath(pathB);
  if (!dirA || !dirB) return 0;
  const segA = dirA.split('/');
  const segB = dirB.split('/');
  const limit = Math.min(segA.length, segB.length);
  let matched = 0;
  for (let i = 0; i < limit; i++) {
    if (segA[i] !== segB[i]) break;
    matched++;
  }
  return matched;
}

function _hasDuplicateBasename(spine, targetPath) {
  const targetBase = _getBasename(targetPath);
  if (!targetBase || !Array.isArray(spine)) return false;
  let count = 0;
  for (let i = 0; i < spine.length; i++) {
    const it = spine[i];
    if (it && _getBasename(it.zipPath || it.href) === targetBase) {
      count++;
      if (count > 1) return true;
    }
  }
  return false;
}

function _getIdCandidates(targetId) {
  const candidates = [targetId];
  if (typeof targetId === 'string' && targetId.includes('%')) {
    try {
      const decoded = decodeURIComponent(targetId);
      if (decoded && decoded !== targetId) candidates.push(decoded);
    } catch (err) {
      console.warn('[Annotations] _getIdCandidates decode failed:', targetId, err);
    }
  }
  return candidates;
}

function _getElementHtml(el) {
  if (!el) return '';
  if (el.innerHTML) return el.innerHTML;
  if (typeof XMLSerializer !== 'undefined') {
    try {
      return new XMLSerializer().serializeToString(el);
    } catch (err) {
      console.warn('[Annotations] _getElementHtml XMLSerializer failed:', err);
    }
  }
  return el.textContent || '';
}

function _isSameDocumentTargetBeforeSource(link, targetEl) {
  if (!link || !targetEl || typeof link.compareDocumentPosition !== 'function') return false;
  if (link.ownerDocument && targetEl.ownerDocument && link.ownerDocument !== targetEl.ownerDocument) return false;
  try {
    const pos = link.compareDocumentPosition(targetEl);
    if (pos & _DOCUMENT_POSITION_DISCONNECTED) return false;
    return !!(pos & _DOCUMENT_POSITION_PRECEDING);
  } catch (err) {
    console.warn('[Annotations] _isLinkPrecedingTarget failed:', err);
    return false;
  }
}

function _resolveTargetSpine(book, baseZip, href) {
  if (!book || !href) return null;
  if (typeof book.resolveHref === 'function') {
    try {
      const resolved = book.resolveHref(baseZip || book.opfPath || '', href);
      if (resolved && resolved.spineIndex >= 0 && book.spine?.[resolved.spineIndex]) {
        return { item: book.spine[resolved.spineIndex], index: resolved.spineIndex, fragment: resolved.fragment || '' };
      }
    } catch (err) {
      console.warn('[Annotations] book.resolveHref failed:', href, err);
    }
  }
  const targetNorm = _normalizeZipPath(href);
  if (!targetNorm || !Array.isArray(book.spine)) return null;
  const idx = book.spine.findIndex((it) => it && _normalizeZipPath(it.zipPath || it.href) === targetNorm);
  return idx >= 0 ? { item: book.spine[idx], index: idx, fragment: _parseHref(href).fragmentId } : null;
}

function _isCrossDocumentTargetBeforeSource(ctx, sectionHref) {
  const currentIndex = _asSpineIndex(ctx?.currentSpineIndex);
  if (!sectionHref || currentIndex < 0) return false;
  const resolved = _resolveTargetSpine(ctx?.book, ctx?.currentSpineHref, sectionHref);
  return resolved ? resolved.index >= 0 && resolved.index < currentIndex : false;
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
    if (typeof XMLSerializer !== 'undefined') return new XMLSerializer().serializeToString(node);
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
  return !!(node.id || node.name || node.getAttribute?.('id') || node.getAttribute?.('name'));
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
  const getter = view?.getComputedStyle || (typeof window !== 'undefined' ? window.getComputedStyle : null);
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

function _isIsolatedSourceLink(link, text) {
  const linkText = _normalizeInlineText(text);
  if (linkText.length <= _ISOLATED_LINK_MIN_LENGTH) return false;
  const block = link.closest?.('p, li, div, dd, td') || link.parentElement;
  const blockText = _normalizeInlineText(block?.textContent);
  return !!blockText && (linkText.length / blockText.length) >= _ISOLATED_LINK_PARENT_RATIO;
}

function _checkFootnoteTextSignals(link, _ctx, signals) {
  const { href, text, cls, fragment, isTargetBeforeSource } = signals;

  if (_RE.navCls.test(cls)) return false;
  if (text.length > 6 && _RE.chapterText.test(text)) return false;
  if (_RE.structFragNeg.test(fragment)) return false;
  if (_isIsolatedSourceLink(link, text)) return false;
  if (_isFourDigitNumberMarker(text)) return false;

  if (_RE.noteTextMarker.test(text)) {
    if (!_hasSup(link)) {
      const block = link.closest('p, li, div, dd, td') || link.parentElement;
      if (block && block.textContent.trim().startsWith(text)) return false;
      if (!/^[\[(【]|[*†‡§‖¶\u00B9\u00B2\u00B3\u2070-\u2079]/.test(text)) return false;
    }
    return true;
  }

  if (
    _RE.filepos.test(href) &&
    !isTargetBeforeSource &&
    (_hasSup(link) || _hasSupLikeStyle(link) || text.length <= 12 || _RE.noteCls.test(cls))
  ) {
    return true;
  }
  if (!isTargetBeforeSource && (_RE.noteCls.test(cls) || _RE.noteCls.test(link.id || ''))) return true;
  if (!isTargetBeforeSource && _RE.noteFragPos.test(fragment)) return true;
  return null;
}

function _checkFootnoteStructuralSignals(link, _ctx, signals) {
  const { href, sameDocTarget, isTargetBeforeSource } = signals;

  if (link.parentElement?.tagName === 'SUP' || _hasSup(link)) return true;
  if (!isTargetBeforeSource && _hasSupLikeStyle(link)) return true;

  if (href.startsWith('#') && sameDocTarget) {
    if (/^H[1-6]$/.test(sameDocTarget.tagName)) return false;
    if (_RE.noteContainer.test(_getEpubTypeTokens(sameDocTarget))) return true;
    if (_RE.noteCls.test(sameDocTarget.className || '')) return true;
    if (
      _isInEpubTypeContainer(sameDocTarget, /\b(?:footnotes|endnotes)\b/i) ||
      sameDocTarget.closest?.(_TARGET_NOTE_CONTAINER_SEL)
    ) return true;
  }
  return false;
}

function _sanitizePopupHtml(html) {
  const raw = String(html || '');
  const template = document.createElement('template');
  const sanitizer = typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.sanitizeSubtree === 'function'
    ? EpubSanitizer
    : null;
  if (!template || !('innerHTML' in template) || !template.content || !sanitizer) {
    const p = document.createElement('p');
    p.textContent = _stripHtmlToText(raw);
    return p;
  }

  template.innerHTML = raw;
  const root = template.content;
  if (typeof root.querySelectorAll === 'function') {
    const rootText = String(root.textContent || '').trim();
    for (const a of Array.from(root.querySelectorAll('a'))) {
      const cls = a.getAttribute?.('class') || a.className || '';
      const href = a.getAttribute?.('href') || '';
      const aText = String(a.textContent || '').trim();
      const isFragLeadingBacklink = Boolean(
        a.parentNode === root && aText && _RE.noteTextMarker.test(aText) &&
        !_hasSup(a) && rootText.startsWith(aText) && rootText.length > aText.length + 3
      );
      if (/\bfootnote-backref\b/i.test(cls) || /#(fnref|noteref|backref)/i.test(href) || isFragLeadingBacklink || Annotations.isBackLink(a, {})) {
        a.remove?.();
      }
    }
  }
  sanitizer.sanitizeSubtree(root, 'footnote');
  return root;
}

function _parseSectionHtml(rawHtml) {
  if (!rawHtml) return null;
  if (typeof rawHtml === 'object' && typeof rawHtml.querySelector === 'function') return rawHtml;
  if (typeof DOMParser === 'undefined') return null;
  const source = String(rawHtml);
  try {
    const parser = new DOMParser();
    const xhtmlDoc = parser.parseFromString(source, 'application/xhtml+xml');
    if (xhtmlDoc && !xhtmlDoc.querySelector?.('parsererror')) return xhtmlDoc;
    const stripped = source.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    const fallbackHtml = typeof EpubSanitizer !== 'undefined' && typeof EpubSanitizer.expandSelfClosingNonVoidTags === 'function'
      ? EpubSanitizer.expandSelfClosingNonVoidTags(stripped)
      : stripped;
    return parser.parseFromString(fallbackHtml, 'text/html');
  } catch (err) {
    console.warn('[Annotations] _parseSectionHtml failed:', err);
    return null;
  }
}

const Annotations = {
  popup    : null,
  body     : null,
  titleEl  : null,
  book     : null,
  renderer : null,
  _boundDocument: null,
  _contextSeq: 0,
  _lookupSeq: 0,
  _sectionDocCache: new Map(),
  _targetIdIndex: new Map(),

  init() {
    this.popup   = document.getElementById('annotation-popup');
    this.body    = document.getElementById('annotation-body');
    this.titleEl = document.getElementById('annotation-title');

    if (this._boundDocument === document) {
      this._bindGlobalEvents();
      return;
    }
    this._boundDocument = document;

    document.getElementById('annotation-close')?.addEventListener('click', () => this.close());
    this.popup?.addEventListener('click', (e) => { if (e.target === this.popup) this.close(); });
    this.popup?.addEventListener('cancel', (e) => { e.preventDefault(); this.close(); });
    this._onKeyDown = (e) => {
      if (e.key === 'Escape' && this.popup?.classList.contains('is-visible')) this.close();
    };
    this._isKeyDownBound = false;
    this._bindGlobalEvents();
  },

  mount(context) {
    if (!context) return;
    this._lookupSeq++;
    this.navigate = typeof context.navigate === 'function' ? context.navigate : null;
    this._bindGlobalEvents();
    this.setBook(context.book);
    this.renderer = context.renderer || null;
  },

  unmount() {
    this._contextSeq++;
    this._lookupSeq++;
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
      this._lookupSeq++;
      this.close();
      this._clearSectionCache();
      this._targetIdIndex.clear();
    }
    this.book = book;
  },

  _currentContext() {
    return { seq: this._contextSeq, book: this.book, renderer: this.renderer };
  },

  _isCurrentContext(context) {
    return !!context && context.seq === this._contextSeq &&
      context.book === this.book && context.renderer === this.renderer;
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

  _buildDocContext(doc, contents, book = this.book) {
    const root = doc?.body || doc;
    const queryRoot = typeof doc?.querySelectorAll === 'function' ? doc : root;
    const curIdx = _asSpineIndex(contents?.spineIndex ?? contents?.sectionIndex);
    const spineItem = (curIdx >= 0 && Array.isArray(book?.spine)) ? book.spine[curIdx] : null;
    const ctx = {
      doc,
      book,
      isTocContainerRoot: _RE.navCls.test(root?.id || '') || _RE.navCls.test(root?.className || ''),
      hasNavBlocks      : false,
      currentSpineIndex : curIdx,
      currentSpineHref  : _normalizeZipPath(contents?.zipPath ?? contents?.href ?? spineItem?.zipPath ?? spineItem?.href ?? '')
    };
    if (ctx.isTocContainerRoot || !queryRoot) return ctx;

    const allNavs = typeof queryRoot.querySelectorAll === 'function' ? queryRoot.querySelectorAll('nav') : null;
    ctx.hasNavBlocks = (allNavs && allNavs.length > 0) || !!queryRoot.querySelector?.('nav');
    return ctx;
  },

  _isTocList(listEl) {
    const children = listEl?.children;
    if (!children || children.length === undefined || children.length < _TOC_MIN_ITEMS) return false;
    let liCount = 0;
    let longLinked = 0;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child && child.tagName === 'LI') {
        liCount++;
        const a = typeof child.querySelector === 'function' ? child.querySelector('a') : null;
        if (a && a.textContent && a.textContent.trim().length > _TOC_LINK_TEXT_MIN_LENGTH) longLinked++;
      }
    }
    return liCount >= _TOC_MIN_ITEMS && (longLinked / liCount) >= _TOC_LONG_LINK_RATIO;
  },

  isBackLink(link, _ctx) {
    if (_RE.backlinkSemantic.test(_getEpubTypeTokens(link))) return true;
    if (_RE.backlinkSemantic.test(link.getAttribute('role') || '')) return true;
    if (_RE.backlinkCls.test(link.className || '')) return true;
    if (_RE.backlinkFrag.test(link.getAttribute('href') || '')) return true;

    const text = link.textContent.trim();
    if (_RE.backlinkGlyph.test(text) || _RE.backlinkWord.test(text)) return true;

    if (_RE.noteTextMarker.test(text) && !_hasSup(link)) {
      const block = link.closest('p, li, div, dd, td') || link.parentElement;
      if (block) {
        const blockText = String(block.textContent || '').trim();
        if (blockText.startsWith(text) && blockText.length > text.length + 3) return true;
      }
    }
    return false;
  },

  isFootnoteLink(link, ctx) {
    // Stage 0: Hard gates — protocol, TOC root, <nav>, TOC list, footnote container
    if (!link || !ctx) return false;
    const href = link.getAttribute('href') || '';
    if (!href || /^(https?:|mailto:|javascript:|data:|tel:)/i.test(href)) return false;
    if (ctx.isTocContainerRoot || ctx.isGlobalTocDoc) return false;
    if (ctx.hasNavBlocks && link.closest?.('nav')) return false;

    const parentList = typeof link.closest === 'function' ? link.closest('ol, ul') : null;
    if (parentList && this._isTocList(parentList)) return false;
    if (
      _isInEpubTypeContainer(link, /\b(?:footnotes|endnotes|footnote)\b/i) ||
      link.closest?.(_FOOTNOTE_CONTAINER_SEL)
    ) return false;

    // Stage 1: EPUB3 semantics
    if (_RE.noteSemanticPos.test(_getEpubTypeTokens(link)) || _RE.noteSemanticPos.test(link.getAttribute('role') || '')) {
      return true;
    }

    const text = link.textContent.trim();
    if (text.length > 40) return false;
    if (href.indexOf('#') === -1 && !(_hasSup(link) && _RE.noteTextMarker.test(text))) return false;

    // Stage 2: Text / class / fragment heuristics
    const cls = link.className || '';
    const parsedHref = _parseHref(href);
    const fragment = parsedHref.fragmentId;
    const sameDocTarget = href.startsWith('#') && ctx.doc ? this._findTarget(ctx.doc, fragment) : null;
    const isTargetBeforeSource =
      _isSameDocumentTargetBeforeSource(link, sameDocTarget) ||
      _isCrossDocumentTargetBeforeSource(ctx, parsedHref.sectionHref);
    const signals = { href, text, cls, fragment, sameDocTarget, isTargetBeforeSource };
    const textDecision = _checkFootnoteTextSignals(link, ctx, signals);
    if (textDecision !== null) return textDecision;

    // Stage 3: Structural DOM
    return _checkFootnoteStructuralSignals(link, ctx, signals);
  },

  async showFootnote(href, contents, cancelToken, context = this._currentContext()) {
    if (!this._isCurrentContext(context)) return false;
    try {
      const parsedHref = _parseHref(href);
      const curZip = _normalizeZipPath(contents?.zipPath ?? contents?.href ?? '') ||
        _normalizeZipPath(context.renderer?.getCurrentLocation?.()?.href || '');

      if (!parsedHref.sectionHref && parsedHref.fragmentId) {
        const targetId = parsedHref.fragmentId;
        const searchRoot = contents?.sectionEl || contents?.document || contents?.doc;
        const target = this._findTarget(searchRoot, targetId);
        if (!this._isCurrentContext(context) || !target) return false;
        const displayHref = curZip ? `${curZip}#${targetId}` : `#${targetId}`;
        this._displayContent(this._extractContent(target), displayHref, context);
        return true;
      }

      if (cancelToken?.cancelled) return false;
      const { sectionHref, fragmentId: targetId } = parsedHref;
      const result = await this._loadFromBook(sectionHref, targetId, cancelToken, context, curZip);
      if (cancelToken?.cancelled || !this._isCurrentContext(context)) return false;

      if (result?.html) {
        this._displayContent(result.html, targetId ? `${result.href}#${targetId}` : result.href, context);
        return true;
      }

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

  _findTarget(doc, targetId) {
    if (!doc || !targetId) return null;
    const candidates = _getIdCandidates(targetId);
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
        if (typeof doc.querySelector === 'function') {
          const escaped = escapeFn(id);
          const found = doc.querySelector(`[id="${escaped}"]`) || doc.querySelector(`[name="${escaped}"]`);
          if (found) return found;
        }
      } catch (err) {
        console.warn('[Annotations] _findTarget querySelector failed:', id, err);
      }
    }
    return null;
  },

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
          const h = _getElementHtml(sib);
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
    if (tag === 'a' || tag === 'sup' || tag === 'sub' || (el.textContent || '').trim().length < 5) {
      let p = el.parentElement || el.parentNode;
      while (p) {
        const t = p.tagName?.toLowerCase();
        if (!t || t === 'body' || t === 'html' || p.nodeType === 9 || _BLOCK_TAGS.has(t)) break;
        p = p.parentElement || p.parentNode;
      }
      if (p) {
        const t = p.tagName?.toLowerCase();
        if (t === 'dt') {
          const ddContent = extractDtDefinitions(p);
          if (ddContent) return ddContent;
        }
        if (t && _BLOCK_TAGS.has(t)) return _limitFootnoteHtml(_getElementHtml(p), p.textContent);
      }
    }
    return _limitFootnoteHtml(_getElementHtml(el), el.textContent);
  },

  _recordTargetIndex(spine, baseZip, sectionHref, targetId, cacheKey) {
    if (!targetId || !cacheKey) return;
    if (_hasDuplicateBasename(spine, cacheKey)) {
      this._targetIdIndex.set(`${_getDirPath(baseZip)}\0${sectionHref || ''}\0${targetId}`, cacheKey);
    } else {
      this._targetIdIndex.set(targetId, cacheKey);
    }
  },

  async _extractFromMatch(activeBook, match, targetId, cancelToken, context, baseZip = '', sectionHref = '') {
    if (!match?.item) return null;
    const item = { ...match.item, index: match.index };
    const cacheKey = item.zipPath || item.href || '';
    const loaded = await this._loadSectionDocument(activeBook, item, cacheKey, cancelToken, context);
    if (!loaded) return null;
    if (targetId) {
      const el = this._findTarget(loaded, targetId);
      if (!el) return null;
      this._recordTargetIndex(activeBook.spine, baseZip, sectionHref, targetId, cacheKey);
      return { html: this._extractContent(el), href: item.zipPath || item.href || cacheKey };
    }
    const bodyEl = loaded.querySelector?.('body');
    const html = bodyEl ? _limitFootnoteHtml(_getElementHtml(bodyEl), bodyEl.textContent) : '';
    return html ? { html, href: item.zipPath || item.href || cacheKey } : null;
  },

  async _loadFromBook(sectionHref, targetId, cancelToken, context = this._currentContext(), curZipPath = '') {
    if (!this._isCurrentContext(context) || !context.book) return null;
    const activeBook = context.book;
    const baseZip = curZipPath || _normalizeZipPath(context.renderer?.getCurrentLocation?.()?.href || '');
    const spineArr = Array.isArray(activeBook.spine) ? activeBook.spine : [];
    try {
      // Step 1/2: Direct resolveHref / normalized path match
      const match = sectionHref ? _resolveTargetSpine(activeBook, baseZip, sectionHref) : null;
      if (match?.item) {
        const direct = await this._extractFromMatch(activeBook, match, targetId, cancelToken, context, baseZip, sectionHref);
        if (direct) return direct;
      }

      // Step 2.5: Basename fallback with directory-proximity disambiguation for duplicate filenames
      const targetBase = sectionHref ? _getBasename(sectionHref) : '';
      if (targetBase && spineArr.length > 0) {
        const curIdx = baseZip
          ? spineArr.findIndex((it) => it && _normalizeZipPath(it.zipPath || it.href) === baseZip)
          : -1;
        const candidates = [];
        for (let i = 0; i < spineArr.length; i++) {
          if (match && match.index === i) continue;
          const it = spineArr[i];
          if (!it || _getBasename(it.zipPath || it.href) !== targetBase) continue;
          const candZip = it.zipPath || it.href || '';
          const prefixScore = baseZip ? _sharedDirPrefixLen(baseZip, candZip) : 0;
          const forward = curIdx >= 0 && i >= curIdx ? 1 : 0;
          const dist = curIdx >= 0 ? Math.abs(i - curIdx) : i;
          candidates.push({ item: it, index: _asSpineIndex(it.index) >= 0 ? it.index : i, prefixScore, forward, dist });
        }
        if (candidates.length > 1) {
          candidates.sort((a, b) => (b.prefixScore - a.prefixScore) || (b.forward - a.forward) || (a.dist - b.dist));
        }
        for (const cand of candidates) {
          if (cancelToken?.cancelled || !this._isCurrentContext(context)) return null;
          const res = await this._extractFromMatch(activeBook, cand, targetId, cancelToken, context, baseZip, sectionHref);
          if (res) return res;
        }
      }

      // Step 3: Cached targetId index lookup (namespaced first, then bare key)
      if (targetId) {
        const nsKey = `${_getDirPath(baseZip)}\0${sectionHref || ''}\0${targetId}`;
        const hitKey = this._targetIdIndex.has(nsKey) ? nsKey : (this._targetIdIndex.has(targetId) ? targetId : null);
        if (hitKey) {
          const indexedMatch = _resolveTargetSpine(activeBook, baseZip, this._targetIdIndex.get(hitKey));
          if (indexedMatch?.item) {
            const indexedRes = await this._extractFromMatch(activeBook, indexedMatch, targetId, cancelToken, context, baseZip, sectionHref);
            if (indexedRes) return indexedRes;
          }
          this._targetIdIndex.delete(hitKey);
        }
      }

      // Step 4: Reverse-order scan (24 sections / 180ms budget) with attribute-level pre-filter
      if (targetId && sectionHref && typeof activeBook.getSectionRawHtml === 'function') {
        const escapedPattern = _getIdCandidates(targetId)
          .map((s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('|');
        const attrPreFilterRe = new RegExp(`(?:id|name)\\s*=\\s*(?:"(?:${escapedPattern})"|'(?:${escapedPattern})')`);
        const MAX_SCAN_SECTIONS = 24;
        const SCAN_BUDGET_MS = 180;
        const scanStart = Date.now();
        let scanned = 0;
        for (let i = spineArr.length - 1; i >= 0 && scanned < MAX_SCAN_SECTIONS; i--) {
          if (cancelToken?.cancelled || !this._isCurrentContext(context)) return null;
          if (scanned > 0 && (Date.now() - scanStart) >= SCAN_BUDGET_MS) break;
          const item = spineArr[i];
          if (!item) continue;
          scanned++;
          const idx = _asSpineIndex(item.index) >= 0 ? item.index : i;
          try {
            const rawHtml = await activeBook.getSectionRawHtml(idx, { noCache: true });
            if (cancelToken?.cancelled || !this._isCurrentContext(context)) return null;
            if (!rawHtml || (typeof rawHtml === 'string' && !attrPreFilterRe.test(rawHtml))) continue;
            const cacheKey = item.zipPath || item.href || String(idx);
            const loaded = _parseSectionHtml(rawHtml);
            if (!loaded) continue;
            this._rememberSectionDocument(cacheKey, loaded);
            const el = this._findTarget(loaded, targetId);
            if (el) {
              this._recordTargetIndex(spineArr, baseZip, sectionHref, targetId, cacheKey);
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

  _displayContent(html, href, context = this._currentContext(), options = {}) {
    if (!this._isCurrentContext(context) || !this.body || !this.titleEl || !this.popup) return;
    if (options?.isFallbackHint) {
      const hintP = document.createElement('p');
      hintP.className = 'annotation-fallback-hint';
      hintP.textContent = '点击下方链接查看注释内容';
      if (typeof this.body.replaceChildren === 'function') this.body.replaceChildren(hintP);
      else { this.body.innerHTML = ''; this.body.appendChild?.(hintP); }
    } else {
      const sanitizedNode = _sanitizePopupHtml(html);
      if (typeof this.body.replaceChildren === 'function') this.body.replaceChildren(sanitizedNode);
      else { this.body.innerHTML = ''; this.body.appendChild?.(sanitizedNode); }
    }

    this.titleEl.textContent = '注释';
    const jumpWrap = document.createElement('div');
    jumpWrap.className = 'annotation-jump-link';
    const anchor = document.createElement('a');
    anchor.href = '#';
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
          if (base && base !== href) await nav(base);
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

  _getOrBuildDocContext(root, spineIndex, book) {
    if (root && _docContextCache.has(root)) return _docContextCache.get(root);
    const spineItem = (spineIndex >= 0 && Array.isArray(book?.spine)) ? book.spine[spineIndex] : null;
    const ctx = this._buildDocContext(root, {
      doc: root,
      sectionEl: root?.classList?.contains?.('epub-chapter') ? root : null,
      spineIndex,
      zipPath: spineItem?.zipPath || spineItem?.href || ''
    }, book);
    if (root) _docContextCache.set(root, ctx);
    return ctx;
  },

  tryHandleLinkClick(payload, mountCtx = this._currentContext()) {
    const element = payload?.element;
    if (!element || !this._isCurrentContext(mountCtx)) return false;
    const rawHref = payload?.href || element.getAttribute?.('href') || '';
    if (!rawHref) return false;

    const chapterEl = element.closest?.('.epub-chapter');
    const spineIndex = Number.isInteger(payload?.sourceSpineIndex)
      ? payload.sourceSpineIndex
      : _asSpineIndex(chapterEl?.dataset?.spineIndex);
    const activeBook = mountCtx.book || this.book;
    const spineItem = (spineIndex >= 0 && Array.isArray(activeBook?.spine)) ? activeBook.spine[spineIndex] : null;
    const doc = element.ownerDocument;
    const root = chapterEl || doc;

    if (!root) return false;
    const ctx = this._getOrBuildDocContext(root, spineIndex, activeBook);
    if (ctx.isTocContainerRoot || this.isBackLink(element, ctx) || !this.isFootnoteLink(element, ctx)) return false;

    if (payload && typeof payload === 'object') payload._handledByAnnotations = true;
    const seq = ++this._lookupSeq;
    const self = this;
    const cancelToken = { get cancelled() { return seq !== self._lookupSeq; } };

    Promise.resolve(this.showFootnote(
      rawHref,
      { doc, document: doc, sectionEl: chapterEl || null, spineIndex, zipPath: spineItem?.zipPath || spineItem?.href || '' },
      cancelToken,
      mountCtx
    )).then((shown) => {
      if (shown || cancelToken.cancelled || !this._isCurrentContext(mountCtx)) return;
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
  }
};

window.Annotations = Annotations;
})();
