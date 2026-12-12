/**
 * src/engine/epub-anchor.js
 * 渲染后 DOM TreeWalker(SHOW_TEXT) 权威坐标、编码解析与 W3C 引用文本自愈引擎。
 */
(function () {
  'use strict';

  const QUOTE_CONTEXT_LEN = 32;

  function buildTextIndex(root) {
    const nodes = [];
    const starts = [];
    const parts = [];
    let totalLength = 0;

    if (!root) return { nodes, starts, text: '', totalLength: 0 };
    const doc = root.ownerDocument || (root.nodeType === 9 ? root : null);
    if (!doc || typeof doc.createTreeWalker !== 'function') {
      const txt = root.textContent || '';
      return { nodes: [], starts: [], text: txt, totalLength: txt.length };
    }

    const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    let node;
    while ((node = walker.nextNode())) {
      const val = node.data || '';
      if (!val.length) continue;
      nodes.push(node);
      starts.push(totalLength);
      parts.push(val);
      totalLength += val.length;
    }

    return {
      nodes,
      starts,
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
      const idx = index.nodes.indexOf(container);
      if (idx < 0) return null;
      return index.starts[idx] + Math.max(0, Math.min(container.data.length, offset));
    }
    const targetChild = container.childNodes && container.childNodes[offset];
    for (let i = 0; i < index.nodes.length; i++) {
      const tn = index.nodes[i];
      if (targetChild && typeof targetChild.contains === 'function' && targetChild.contains(tn)) {
        return index.starts[i];
      }
      if (typeof container.compareDocumentPosition === 'function' && (container.compareDocumentPosition(tn) & 4 /* FOLLOWING */)) {
        return index.starts[i];
      }
    }
    return index.totalLength;
  }

  function rangeToOffset(index, range) {
    if (!index || !range) return null;
    const o = _resolvePointToOffset(index, range.startContainer, range.startOffset);
    const e = _resolvePointToOffset(index, range.endContainer, range.endOffset);
    if (!Number.isFinite(o) || !Number.isFinite(e)) return null;
    return o <= e ? { o, e } : { o: e, e: o };
  }

  function encodePoint(s, o) {
    return `p:${Math.max(0, Math.floor(s))}:${Math.max(0, Math.floor(o))}`;
  }

  function encodeRange(s, o, e) {
    return `r:${Math.max(0, Math.floor(s))}:${Math.max(0, Math.floor(o))}:${Math.max(0, Math.floor(e))}`;
  }

  function parse(str) {
    if (typeof str !== 'string') return null;
    const parts = str.trim().split(':');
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
    let bestScore = -1;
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

    // 空白归一化兜底匹配
    const normQuery = text.replace(/\s+/g, ' ').trim();
    if (!normQuery) return null;
    const esc = normQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
    const match = new RegExp(esc).exec(full);
    if (match) {
      return { o: match.index, e: match.index + match[0].length, repaired: true };
    }
    return null;
  }

  function findNthOccurrence(index, query, n = 0) {
    if (!index || !query) return null;
    const lowerText = (index.text || '').toLowerCase();
    const lowerQuery = String(query).toLowerCase();
    if (!lowerQuery) return null;

    let pos = -1;
    let count = 0;
    while ((pos = lowerText.indexOf(lowerQuery, pos + 1)) !== -1) {
      if (count === n) {
        return { o: pos, e: pos + lowerQuery.length };
      }
      count++;
    }
    return null;
  }

  function _firstVisibleOffsetInTextNode(doc, node, isVisibleRect) {
    const len = node.data ? node.data.length : 0;
    if (!len || typeof doc.createRange !== 'function') return 0;
    let lo = 0;
    let hi = len - 1;
    let ans = 0;
    const range = doc.createRange();
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      range.setStart(node, mid);
      range.setEnd(node, Math.min(len, mid + 1));
      const rect = range.getBoundingClientRect();
      if (rect && rect.width >= 0 && rect.height >= 0 && isVisibleRect(rect)) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
  }

  function capturePageStart(doc, containerEl, index, mode = 'paginated') {
    if (!doc || !containerEl || !index || !index.nodes.length) return 0;
    const rect = containerEl.getBoundingClientRect ? containerEl.getBoundingClientRect() : null;
    const vw = rect ? rect.width : (doc.defaultView?.innerWidth || 0);
    const vh = rect ? rect.height : (doc.defaultView?.innerHeight || 0);

    // 1. 尝试 caretRangeFromPoint（左上方多点）
    if (typeof doc.caretRangeFromPoint === 'function' && vw > 0 && vh > 0) {
      const baseLeft = rect ? rect.left : 0;
      const baseTop = rect ? rect.top : 0;
      const probes = [
        [baseLeft + Math.min(80, vw * 0.12), baseTop + Math.min(60, vh * 0.1)],
        [baseLeft + vw * 0.25, baseTop + vh * 0.2],
        [baseLeft + vw * 0.5, baseTop + vh * 0.3]
      ];
      for (const [px, py] of probes) {
        try {
          const r = doc.caretRangeFromPoint(px, py);
          if (r && r.startContainer && r.startContainer.nodeType === 3) {
            const off = rangeToOffset(index, r);
            if (off && Number.isFinite(off.o)) return off.o;
          }
        } catch (err) {
          console.warn('[EpubAnchor] caretRangeFromPoint probe failed:', err);
        }
      }
    }

    // 2. 回退：遍历文本节点矩形 + 字符二分查找（CJK 长节点精准落位）
    const isVisibleRect = mode === 'scrolled'
      ? (r) => r.bottom > (rect ? rect.top + 2 : 2)
      : (r) => r.right > (rect ? rect.left + 2 : 2) && r.left < (rect ? rect.right : vw);

    for (let i = 0; i < index.nodes.length; i++) {
      const node = index.nodes[i];
      if (!node.data || !node.data.trim()) continue;
      try {
        const nr = doc.createRange();
        nr.selectNodeContents(node);
        const nRect = nr.getBoundingClientRect();
        if (nRect && isVisibleRect(nRect)) {
          const localOff = _firstVisibleOffsetInTextNode(doc, node, isVisibleRect);
          return index.starts[i] + localOff;
        }
      } catch (err) {
        console.warn('[EpubAnchor] node rect probe failed:', err);
      }
    }
    return 0;
  }

  window.EpubAnchor = {
    buildTextIndex,
    offsetToRange,
    rangeToOffset,
    encodePoint,
    encodeRange,
    parse,
    extractQuote,
    resolveWithQuote,
    findNthOccurrence,
    capturePageStart
  };
})();
