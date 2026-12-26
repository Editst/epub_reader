/**
 * src/engine/epub-anchor.js
 * 渲染后 DOM TreeWalker(SHOW_TEXT) 权威坐标、编码解析与 W3C 引用文本自愈引擎。
 */
(function () {
  'use strict';

  const QUOTE_CONTEXT_LEN = 32;
  const SKIP_TEXT_ANCESTOR_TAGS = new Set([
    'head', 'script', 'style', 'noscript', 'template', 'rt', 'rp',
    'base', 'object', 'embed', 'iframe', 'frame', 'frameset',
    'applet', 'portal', 'form', 'foreignobject',
    'animate', 'set', 'animatetransform', 'animatemotion'
  ]);

  function shouldSkipElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const rawTag = String(el.localName || el.tagName || '').toLowerCase();
    const tag = rawTag.includes(':') ? rawTag.split(':').pop() : rawTag;
    if (SKIP_TEXT_ANCESTOR_TAGS.has(tag)) return true;
    if (tag === 'meta' && typeof el.hasAttribute === 'function' && el.hasAttribute('http-equiv')) return true;
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return true;
    if (typeof el.getAttribute === 'function' && String(el.getAttribute('aria-hidden') || '').toLowerCase() === 'true') return true;
    return false;
  }

  function _isSkippedTextNode(node, root) {
    let cur = node?.parentNode || null;
    while (cur && cur !== root) {
      if (shouldSkipElement(cur)) return true;
      cur = cur.parentNode || null;
    }
    return false;
  }

  function buildTextIndex(root) {
    const nodes = [];
    const starts = [];
    const parts = [];
    const nodeToIdx = new Map();
    let totalLength = 0;

    if (!root || shouldSkipElement(root)) return { nodes, starts, nodeToIdx, text: '', totalLength: 0 };
    const doc = root.ownerDocument || (root.nodeType === 9 ? root : null);
    if (!doc || typeof doc.createTreeWalker !== 'function') {
      const txt = root.textContent || '';
      return { nodes: [], starts: [], nodeToIdx, text: txt, totalLength: txt.length };
    }

    const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    let node;
    while ((node = walker.nextNode())) {
      const val = node.data || '';
      if (!val.length || _isSkippedTextNode(node, root)) continue;
      nodeToIdx.set(node, nodes.length);
      nodes.push(node);
      starts.push(totalLength);
      parts.push(val);
      totalLength += val.length;
    }

    return {
      nodes,
      starts,
      nodeToIdx,
      text: parts.join(''),
      totalLength
    };
  }

  function _locateOffset(index, offset) {
    const { nodes, starts, totalLength } = index;
    if (!nodes.length) return null;
    const clamped = Math.max(0, Math.min(totalLength, Number(offset) || 0));

    let lo = 0;
    let hi = nodes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= clamped) lo = mid;
      else hi = mid - 1;
    }
    const node = nodes[lo];
    const localOffset = Math.max(0, Math.min(node.data.length, clamped - starts[lo]));
    return { node, offset: localOffset };
  }

  function offsetToRange(doc, index, startOffset, endOffset = startOffset) {
    if (!doc || typeof doc.createRange !== 'function' || !index || !index.nodes.length) return null;
    const startPos = _locateOffset(index, startOffset);
    const endPos = _locateOffset(index, endOffset);
    if (!startPos || !endPos) return null;
    try {
      const range = doc.createRange();
      range.setStart(startPos.node, startPos.offset);
      range.setEnd(endPos.node, endPos.offset);
      return range;
    } catch (err) {
      console.warn('[EpubAnchor] offsetToRange failed:', err);
      return null;
    }
  }

  function _resolvePointToOffset(index, container, offset) {
    if (!index || !index.nodes.length || !container) return null;
    if (container.nodeType === 3) {
      const idx = index.nodeToIdx ? (index.nodeToIdx.has(container) ? index.nodeToIdx.get(container) : -1) : index.nodes.indexOf(container);
      if (idx >= 0) {
        return index.starts[idx] + Math.max(0, Math.min(container.data.length, offset));
      }
      // 若落在被过滤节点（如 <rt>、aria-hidden="true"）内部，回退至紧邻其后的有效文本起点；游离节点直接返回 null
      if (typeof container.compareDocumentPosition === 'function') {
        let sawConnected = false;
        for (let i = 0; i < index.nodes.length; i++) {
          const rel = container.compareDocumentPosition(index.nodes[i]);
          if (rel & 1 /* DISCONNECTED */) continue;
          sawConnected = true;
          if (rel & 4 /* FOLLOWING */) {
            return index.starts[i];
          }
        }
        if (!sawConnected && index.nodes.length > 0) return null;
      }
      return index.totalLength;
    }
    const targetChild = container.childNodes && container.childNodes[offset];
    const refNode = targetChild || container;
    const allowContained = Boolean(targetChild);
    let sawConnectedEl = false;
    for (let i = 0; i < index.nodes.length; i++) {
      const tn = index.nodes[i];
      if (targetChild && (targetChild === tn || (typeof targetChild.contains === 'function' && targetChild.contains(tn)))) {
        return index.starts[i];
      }
      if (typeof refNode.compareDocumentPosition === 'function') {
        const pos = refNode.compareDocumentPosition(tn);
        if (pos & 1 /* DISCONNECTED */) continue;
        sawConnectedEl = true;
        if ((pos & 4 /* FOLLOWING */) && (allowContained || !(pos & 16 /* CONTAINED_BY */))) {
          return index.starts[i];
        }
      }
    }
    if (!sawConnectedEl && typeof refNode.compareDocumentPosition === 'function' && index.nodes.length > 0) {
      return null;
    }
    return index.totalLength;
  }

  function findFirstVisibleOffset(index, startOffset = 0, endOffset = index?.totalLength) {
    if (!index || typeof index.text !== 'string' || !index.totalLength) return 0;
    const start = Math.max(0, Math.min(index.totalLength, Number(startOffset) || 0));
    const end = Math.max(start, Math.min(index.totalLength, Number(endOffset ?? index.totalLength)));
    for (let i = start; i < end; i++) {
      if (!/\s/.test(index.text[i])) return i;
    }
    return start;
  }

  function rangeToOffset(index, range) {
    if (!index || !range) return null;
    const o = _resolvePointToOffset(index, range.startContainer, range.startOffset);
    const e = _resolvePointToOffset(index, range.endContainer, range.endOffset);
    if (!Number.isFinite(o) || !Number.isFinite(e)) return null;
    return o <= e ? { o, e } : { o: e, e: o };
  }

  function _safeInt(v) {
    const num = Number(v);
    return Number.isFinite(num) ? Math.max(0, Math.floor(num)) : 0;
  }

  function encodePoint(s, o) {
    return `p:${_safeInt(s)}:${_safeInt(o)}`;
  }

  function encodeRange(s, o, e) {
    const start = _safeInt(o);
    const end = Math.max(start, _safeInt(e));
    return `r:${_safeInt(s)}:${start}:${end}`;
  }

  function parse(str) {
    if (typeof str !== 'string') return null;
    const parts = str.trim().replace(/#\d+$/, '').split(':');
    if (parts[0] === 'p' && parts.length === 3) {
      const s = Number(parts[1]);
      const o = Number(parts[2]);
      if (Number.isInteger(s) && s >= 0 && Number.isInteger(o) && o >= 0) {
        return { type: 'point', s, o };
      }
    } else if (parts[0] === 'r' && parts.length === 4) {
      const s = Number(parts[1]);
      const o = Number(parts[2]);
      const e = Number(parts[3]);
      if (Number.isInteger(s) && s >= 0 && Number.isInteger(o) && o >= 0 && Number.isInteger(e) && e >= o) {
        return { type: 'range', s, o, e };
      }
    }
    return null;
  }

  function extractQuote(index, o, e, ctxLen = QUOTE_CONTEXT_LEN) {
    if (!index || typeof index.text !== 'string') return { text: '', prefix: '', suffix: '' };
    const start = Math.max(0, Math.min(index.totalLength, o));
    const end = Math.max(start, Math.min(index.totalLength, e));
    return {
      text: index.text.slice(start, end),
      prefix: index.text.slice(Math.max(0, start - ctxLen), start),
      suffix: index.text.slice(end, Math.min(index.totalLength, end + ctxLen))
    };
  }

  function _scoreContext(fullText, start, end, prefix, suffix) {
    let score = 0;
    if (prefix) {
      const actualPre = fullText.slice(Math.max(0, start - prefix.length), start);
      const len = Math.min(actualPre.length, prefix.length);
      for (let i = 1; i <= len; i++) {
        if (actualPre[actualPre.length - i] === prefix[prefix.length - i]) score++;
        else break;
      }
    }
    if (suffix) {
      const actualSuf = fullText.slice(end, Math.min(fullText.length, end + suffix.length));
      const len = Math.min(actualSuf.length, suffix.length);
      for (let i = 0; i < len; i++) {
        if (actualSuf[i] === suffix[i]) score++;
        else break;
      }
    }
    return score;
  }

  function resolveWithQuote(index, spec) {
    if (!index || !spec) return null;
    const text = String(spec.text || '');
    const full = index.text || '';
    const o = Number(spec.o);
    const e = Number(spec.e);

    if (Number.isInteger(o) && Number.isInteger(e) && o >= 0 && e >= o && e <= full.length) {
      if (!text || full.slice(o, e) === text) {
        return { o, e, repaired: false };
      }
    }
    if (!text) return null;

    let best = null;
    let bestScore = -Infinity;
    let pos = -1;
    while ((pos = full.indexOf(text, pos + 1)) !== -1) {
      const end = pos + text.length;
      const score = _scoreContext(full, pos, end, spec.prefix || '', spec.suffix || '') -
        (Number.isFinite(o) ? Math.abs(pos - o) * 1e-6 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = { o: pos, e: end, repaired: true };
      }
    }
    if (best) return best;

    // 空白归一化兜底匹配（遍历全部候选并按上下文消歧）
    const normQuery = text.replace(/\s+/g, ' ').trim();
    if (!normQuery) return null;
    const esc = normQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
    const re = new RegExp(esc, 'g');
    let match;
    let normBest = null;
    let normBestScore = -Infinity;
    while ((match = re.exec(full)) !== null) {
      const end = match.index + match[0].length;
      const score = _scoreContext(full, match.index, end, spec.prefix || '', spec.suffix || '') -
        (Number.isFinite(o) ? Math.abs(match.index - o) * 1e-6 : 0);
      if (score > normBestScore) {
        normBestScore = score;
        normBest = { o: match.index, e: end, repaired: true };
      }
      if (match[0].length === 0) re.lastIndex++;
    }
    return normBest;
  }

  function buildSearchRegex(query, flags = 'giu') {
    const tokens = String(query || '').replace(/\u00a0/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;
    const pattern = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    return new RegExp(pattern, flags);
  }

  function findNthOccurrence(index, query, n = 0) {
    if (!index || !query) return null;
    const text = index.text || '';
    const re = buildSearchRegex(query, 'giu');
    if (!re) return null;

    let match;
    let count = 0;
    while ((match = re.exec(text)) !== null) {
      if (count === n) {
        return { o: match.index, e: match.index + match[0].length };
      }
      count++;
      if (match[0].length === 0) re.lastIndex++;
    }
    return null;
  }

  function _firstVisibleOffsetInTextNode(doc, node, classifyRect) {
    const len = node.data ? node.data.length : 0;
    if (!len || typeof doc.createRange !== 'function') return 0;
    const str = node.data;
    const probeChar = (idx) => {
      if (idx < 0 || idx >= len) return null;
      range.setStart(node, idx);
      range.setEnd(node, idx + 1);
      const r = range.getBoundingClientRect();
      if (!r || (r.width === 0 && r.height === 0)) return null;
      return r;
    };
    let lo = 0;
    let hi = len - 1;
    let ans = 0;
    let foundVisible = false;
    const range = doc.createRange();
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      let rect = probeChar(mid);
      let probedIdx = mid;
      if (!rect) {
        // 跳过折叠空白（换行/缩进空格的 0×0 盒），就近寻找同节点首个有盒字符避免误判视口前
        for (let step = 1; step <= 8 && !rect; step++) {
          if (mid + step <= hi && !/\s/.test(str[mid + step])) {
            rect = probeChar(mid + step);
            if (rect) probedIdx = mid + step;
          }
          if (!rect && mid - step >= lo && !/\s/.test(str[mid - step])) {
            rect = probeChar(mid - step);
            if (rect) probedIdx = mid - step;
          }
        }
      }
      if (!rect) {
        // 跨越连续空白段，避免长缩进/换行触发盲目右移丢弃左半段可见文本
        let leftIdx = mid - 1;
        while (leftIdx >= lo && /\s/.test(str[leftIdx])) leftIdx--;
        let rightIdx = mid + 1;
        while (rightIdx <= hi && /\s/.test(str[rightIdx])) rightIdx++;
        if (leftIdx >= lo) {
          const leftRect = probeChar(leftIdx);
          if (leftRect) {
            const leftPos = leftRect.width >= 0 && leftRect.height >= 0 ? classifyRect(leftRect) : -1;
            if (leftPos === 0) {
              ans = leftIdx;
              foundVisible = true;
              hi = leftIdx - 1;
              continue;
            }
            if (leftPos > 0) {
              hi = leftIdx - 1;
              continue;
            }
          }
        }
        lo = rightIdx;
        continue;
      }
      const pos = rect.width >= 0 && rect.height >= 0 ? classifyRect(rect) : -1;
      if (pos === 0) {
        ans = probedIdx;
        foundVisible = true;
        hi = Math.min(mid, probedIdx) - 1;
      } else if (pos < 0) {
        lo = Math.max(mid, probedIdx) + 1;
      } else {
        hi = Math.min(mid, probedIdx) - 1;
      }
    }
    return foundVisible ? ans : 0;
  }

  function _lastVisibleOffsetInTextNode(doc, node, classifyRect) {
    const len = node.data ? node.data.length : 0;
    if (!len || typeof doc.createRange !== 'function') return len;
    const str = node.data;
    const range = doc.createRange();
    const probeChar = (idx) => {
      if (idx < 0 || idx >= len) return null;
      range.setStart(node, idx);
      range.setEnd(node, idx + 1);
      const r = range.getBoundingClientRect();
      if (!r || (r.width === 0 && r.height === 0)) return null;
      return r;
    };
    let lo = 0;
    let hi = len - 1;
    let ans = len - 1;
    let foundVisible = false;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      let rect = probeChar(mid);
      let probedIdx = mid;
      if (!rect) {
        for (let step = 1; step <= 8 && !rect; step++) {
          if (mid - step >= lo && !/\s/.test(str[mid - step])) {
            rect = probeChar(mid - step);
            if (rect) probedIdx = mid - step;
          }
          if (!rect && mid + step <= hi && !/\s/.test(str[mid + step])) {
            rect = probeChar(mid + step);
            if (rect) probedIdx = mid + step;
          }
        }
      }
      if (!rect) {
        let rightIdx = mid + 1;
        while (rightIdx <= hi && /\s/.test(str[rightIdx])) rightIdx++;
        let leftIdx = mid - 1;
        while (leftIdx >= lo && /\s/.test(str[leftIdx])) leftIdx--;
        if (rightIdx <= hi) {
          const rightRect = probeChar(rightIdx);
          if (rightRect) {
            const rightPos = rightRect.width >= 0 && rightRect.height >= 0 ? classifyRect(rightRect) : 1;
            if (rightPos === 0) {
              ans = rightIdx;
              foundVisible = true;
              lo = rightIdx + 1;
              continue;
            }
            if (rightPos < 0) {
              lo = rightIdx + 1;
              continue;
            }
          }
        }
        hi = leftIdx;
        continue;
      }
      const pos = rect.width >= 0 && rect.height >= 0 ? classifyRect(rect) : 1;
      if (pos === 0) {
        ans = probedIdx;
        foundVisible = true;
        lo = Math.max(mid, probedIdx) + 1;
      } else if (pos < 0) {
        lo = Math.max(mid, probedIdx) + 1;
      } else {
        hi = Math.min(mid, probedIdx) - 1;
      }
    }
    return foundVisible ? ans + 1 : len;
  }

  function _getViewportBox(doc, containerEl) {
    const rect = containerEl.getBoundingClientRect ? containerEl.getBoundingClientRect() : null;
    const vw = rect ? rect.width : (doc.defaultView?.innerWidth || 0);
    const vh = rect ? rect.height : (doc.defaultView?.innerHeight || 0);
    const baseLeft = rect ? rect.left : 0;
    const baseRight = rect ? rect.right : vw;
    const baseTop = rect ? rect.top : 0;
    const baseBottom = rect ? rect.bottom : vh;
    return { vw, vh, baseLeft, baseRight, baseTop, baseBottom };
  }

  function _makeClassifyRect(box, mode, isVertical) {
    const { baseLeft, baseRight, baseTop, baseBottom } = box;
    return mode === 'scrolled'
      ? (isVertical
        ? (r) => (r.left >= baseRight - 2 ? -1 : (r.right <= baseLeft + 2 ? 1 : 0))
        : (r) => (r.bottom <= baseTop + 2 ? -1 : (r.top >= baseBottom - 2 ? 1 : 0)))
      : (isVertical
        ? (r) => (r.bottom <= baseTop + 2 ? -1 : (r.top >= baseBottom - 2 ? 1 : 0))
        : (r) => (r.right <= baseLeft + 2 ? -1 : (r.left >= baseRight - 2 ? 1 : 0)));
  }

  function _makeNodeProber(doc, index, classifyRect) {
    return (idx) => {
      const node = index.nodes[idx];
      if (!node || !node.data || !node.data.trim()) return null;
      try {
        const nr = doc.createRange();
        nr.selectNodeContents(node);
        const nRect = nr.getBoundingClientRect();
        return nRect ? classifyRect(nRect) : null;
      } catch (err) {
        console.warn('[EpubAnchor] node rect probe failed:', err);
        return null;
      }
    };
  }

  function capturePageStart(doc, containerEl, index, mode = 'paginated', options = {}) {
    if (!doc || !containerEl || !index || !index.nodes.length) return 0;
    if (options?.atChapterStart) return 0;
    const box = _getViewportBox(doc, containerEl);
    const { vw, vh, baseLeft, baseRight, baseTop, baseBottom } = box;
    const isVertical = Boolean(options?.isVertical);

    // 1. 仅在紧贴阅读起角做轻量 caretRangeFromPoint 探测（避免中线/15%深探误命中行中或栏缝遮蔽精确二分查找）
    if (typeof doc.caretRangeFromPoint === 'function' && vw > 0 && vh > 0) {
      const padX = mode === 'scrolled' ? Math.min(48, vw * 0.1) : 8;
      const padY = mode === 'scrolled' ? Math.min(32, vh * 0.1) : 8;
      const probes = isVertical
        ? [
          [baseRight - padX - 8, baseTop + padY + 8],
          [baseRight - padX - 24, baseTop + padY + 24]
        ]
        : [
          [baseLeft + padX + 8, baseTop + padY + 8],
          [baseLeft + padX + 24, baseTop + padY + 24]
        ];
      const maxEdgeX = Math.max(96, vw * 0.15);
      const maxEdgeY = 48;
      let bestOffset = null;
      for (const [px, py] of probes) {
        try {
          const r = doc.caretRangeFromPoint(px, py);
          if (r && r.startContainer && r.startContainer.nodeType === 3) {
            // 滚动多章模式下校验节点归属当前章，防止章末/大留白章首串读到下一章返回 100%
            if (index.nodeToIdx && !index.nodeToIdx.has(r.startContainer)) {
              continue;
            }
            const cr = typeof r.getBoundingClientRect === 'function' ? r.getBoundingClientRect() : null;
            if (cr) {
              if ((cr.width === 0 && cr.height === 0) || cr.right <= baseLeft || cr.left >= baseRight || cr.bottom <= baseTop || cr.top >= baseBottom) {
                continue;
              }
              const nearStartEdge = isVertical
                ? (cr.right >= baseRight - padX - maxEdgeX && cr.top <= baseTop + padY + maxEdgeY)
                : (cr.left <= baseLeft + padX + maxEdgeX && cr.top <= baseTop + padY + maxEdgeY);
              if (!nearStartEdge) continue;
            }
            const off = rangeToOffset(index, r);
            if (off && Number.isFinite(off.o)) {
              if (bestOffset === null || off.o < bestOffset) bestOffset = off.o;
            }
          }
        } catch (err) {
          console.warn('[EpubAnchor] caretRangeFromPoint probe failed:', err);
        }
      }
      if (bestOffset !== null) return bestOffset;
    }

    // 2. 精确 O(log N) 文本节点矩形二分 + 字符二分查找（精确处理居中标题、双栏、段首缩进与长 CJK 节点）
    const classifyRect = _makeClassifyRect(box, mode, isVertical);
    const probeNode = _makeNodeProber(doc, index, classifyRect);

    let lo = 0;
    let hi = index.nodes.length - 1;
    let firstVisibleIdx = -1;
    let lastBeforeIdx = -1;
    while (lo <= hi) {
      let mid = (lo + hi) >> 1;
      let pos = probeNode(mid);
      if (pos === null) {
        let found = -1;
        for (let d = 1; mid - d >= lo || mid + d <= hi; d++) {
          if (mid + d <= hi) {
            const pR = probeNode(mid + d);
            if (pR !== null) { found = mid + d; pos = pR; break; }
          }
          if (mid - d >= lo) {
            const pL = probeNode(mid - d);
            if (pL !== null) { found = mid - d; pos = pL; break; }
          }
        }
        if (found < 0) break;
        mid = found;
      }
      if (pos === 0) {
        firstVisibleIdx = mid;
        hi = mid - 1;
      } else if (pos < 0) {
        lastBeforeIdx = Math.max(lastBeforeIdx, mid);
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (firstVisibleIdx >= 0) {
      const localOff = _firstVisibleOffsetInTextNode(doc, index.nodes[firstVisibleIdx], classifyRect);
      return index.starts[firstVisibleIdx] + localOff;
    }
    // Image-only page fallback: preserve progress at end of last preceding text node
    if (lastBeforeIdx >= 0) {
      const prevNode = index.nodes[lastBeforeIdx];
      return index.starts[lastBeforeIdx] + (prevNode?.data?.length || 0);
    }
    return 0;
  }

  function capturePageEnd(doc, containerEl, index, mode = 'paginated', options = {}) {
    if (!doc || !containerEl || !index || !index.nodes.length) return 0;
    if (options?.atChapterEnd) return index.totalLength;
    const box = _getViewportBox(doc, containerEl);
    const isVertical = Boolean(options?.isVertical);
    const classifyRect = _makeClassifyRect(box, mode, isVertical);
    const probeNode = _makeNodeProber(doc, index, classifyRect);

    let lo = 0;
    let hi = index.nodes.length - 1;
    let lastVisibleIdx = -1;
    let lastBeforeIdx = -1;
    while (lo <= hi) {
      let mid = (lo + hi) >> 1;
      let pos = probeNode(mid);
      if (pos === null) {
        let found = -1;
        for (let d = 1; mid + d <= hi || mid - d >= lo; d++) {
          if (mid + d <= hi) {
            const pR = probeNode(mid + d);
            if (pR !== null) { found = mid + d; pos = pR; break; }
          }
          if (mid - d >= lo) {
            const pL = probeNode(mid - d);
            if (pL !== null) { found = mid - d; pos = pL; break; }
          }
        }
        if (found < 0) break;
        mid = found;
      }
      if (pos === 0) {
        lastVisibleIdx = mid;
        lo = mid + 1;
      } else if (pos < 0) {
        lastBeforeIdx = Math.max(lastBeforeIdx, mid);
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (lastVisibleIdx >= 0) {
      const localEnd = _lastVisibleOffsetInTextNode(doc, index.nodes[lastVisibleIdx], classifyRect);
      return Math.min(index.totalLength, index.starts[lastVisibleIdx] + localEnd);
    }
    if (lastBeforeIdx >= 0) {
      const prevNode = index.nodes[lastBeforeIdx];
      return index.starts[lastBeforeIdx] + (prevNode?.data?.length || 0);
    }
    return 0;
  }

  window.EpubAnchor = {
    shouldSkipElement,
    buildTextIndex,
    buildSearchRegex,
    offsetToRange,
    rangeToOffset,
    findFirstVisibleOffset,
    encodePoint,
    encodeRange,
    parse,
    extractQuote,
    resolveWithQuote,
    findNthOccurrence,
    capturePageStart,
    capturePageEnd
  };
})();
