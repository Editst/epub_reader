/**
 * src/engine/epub-sanitizer.js
 * 原生 EPUB 引擎专用内容安全清洗与真单遍 CSS 词法预编译器（仅 reader.html 加载）。
 */
(function () {
  'use strict';

  const HTML5_VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
  ]);
  const REMOTE_URL_PATTERN = /^(?:(?:https?|ftp|wss?):|\/\/)/i;
  const CHAPTER_BLOCKED_TAGS = new Set([
    'script', 'base', 'object', 'embed', 'iframe', 'frame', 'frameset',
    'applet', 'portal', 'form', 'foreignobject',
    'animate', 'set', 'animatetransform', 'animatemotion'
  ]);
  const FOOTNOTE_MEDIA_PLACEHOLDERS = {
    img: '[插图]', picture: '[插图]', svg: '[插图]',
    math: '[公式]', video: '[媒体]', audio: '[媒体]'
  };
  const FOOTNOTE_BLOCKED_TAGS = new Set([
    'script', 'style', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed',
    'applet', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea',
    'select', 'option', 'img', 'picture', 'source', 'video', 'audio', 'track',
    'svg', 'math', 'canvas', 'marquee', 'portal', 'foreignobject',
    'title', 'xmp', 'noembed', 'noframes', 'plaintext', 'noscript'
  ]);

  function _isIdentChar(c) {
    return Boolean(c) && /[a-zA-Z0-9_-]/.test(c);
  }

  function _skipCssComment(str, startIdx, limit = str.length) {
    const end = str.indexOf('*/', startIdx + 2);
    return (end < 0 || end + 2 > limit) ? limit : end + 2;
  }

  function _skipCssString(str, startIdx, limit = str.length) {
    const quote = str[startIdx];
    let i = startIdx + 1;
    while (i < limit) {
      const ch = str[i];
      if (ch === '\n' || ch === '\r') return i;
      if (ch === '\\') {
        if (i + 2 < limit && str[i + 1] === '\r' && str[i + 2] === '\n') i += 3;
        else if (i + 1 < limit) i += 2;
        else i++;
        continue;
      }
      if (ch === quote) return i + 1;
      i++;
    }
    return limit;
  }

  function _splitCssTopLevel(str, delimiter) {
    const parts = [];
    let start = 0;
    let pDepth = 0;
    let bDepth = 0;
    const len = str.length;
    for (let i = 0; i < len; ) {
      const ch = str[i];
      if (ch === '"' || ch === "'") { i = _skipCssString(str, i, len); continue; }
      if (ch === '(') pDepth++;
      else if (ch === ')' && pDepth > 0) pDepth--;
      else if (ch === '[') bDepth++;
      else if (ch === ']' && bDepth > 0) bDepth--;
      else if (pDepth === 0 && bDepth === 0 && ch === delimiter) {
        parts.push(str.slice(start, i));
        start = i + 1;
      }
      i++;
    }
    parts.push(str.slice(start));
    return parts;
  }

  function _findBalancedParen(str, openIdx) {
    let depth = 1;
    let i = openIdx + 1;
    const len = str.length;
    while (i < len && depth > 0) {
      const ch = str[i];
      if (ch === '"' || ch === "'") { i = _skipCssString(str, i, len); continue; }
      if (ch === '\\' && i + 1 < len) { i += 2; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    return depth === 0 ? i - 1 : len;
  }

  function decodeCssEscapes(raw) {
    const str = String(raw || '');
    if (!str.includes('\\')) return str;
    let out = '';
    let i = 0;
    const len = str.length;
    while (i < len) {
      const ch = str[i];
      if (ch !== '\\') {
        out += ch;
        i++;
        continue;
      }
      const next = str[i + 1];
      if (next === undefined) {
        out += '\uFFFD';
        i++;
        continue;
      }
      if (next === '\r' && str[i + 2] === '\n') { i += 3; continue; }
      if (next === '\n' || next === '\r' || next === '\f') { i += 2; continue; }
      if (/[0-9a-fA-F]/.test(next)) {
        let j = i + 1;
        while (j < len && j < i + 7 && /[0-9a-fA-F]/.test(str[j])) j++;
        const cp = parseInt(str.slice(i + 1, j), 16);
        if (j < len) {
          if (str[j] === '\r' && str[j + 1] === '\n') j += 2;
          else if (str[j] === ' ' || str[j] === '\t' || str[j] === '\n' || str[j] === '\r' || str[j] === '\f') j++;
        }
        if (cp === 0 || (cp >= 0xD800 && cp <= 0xDFFF) || cp > 0x10FFFF) {
          out += '\uFFFD';
        } else {
          out += String.fromCodePoint(cp);
        }
        i = j;
        continue;
      }
      out += next;
      i += 2;
    }
    return out;
  }

  function _unquoteCssToken(raw) {
    const t = String(raw || '').trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).trim();
    }
    return t;
  }

  function _transformCssUrlCall(rawInner, resolveUrl, stripRemote) {
    const rawRef = _unquoteCssToken(rawInner);
    if (!rawRef) return `url(${rawInner})`;
    const ref = decodeCssEscapes(rawRef).trim();
    if (!ref) return `url(${rawInner})`;
    if (stripRemote && REMOTE_URL_PATTERN.test(ref)) return 'none';
    if (typeof resolveUrl === 'function') {
      const next = resolveUrl(ref);
      if (next === null || next === '') return 'none';
      if (typeof next === 'string' && next !== ref) return `url("${next}")`;
    }
    return `url(${rawInner})`;
  }

  function _transformCssValueUrls(val, resolveUrl, stripRemote) {
    if (!val || (!/url\s*\(/i.test(val) && !/image-set\s*\(/i.test(val))) return val;
    const len = val.length;
    const out = [];
    let lastEmit = 0;
    let i = 0;
    while (i < len) {
      const ch = val[i];
      if (ch === '"' || ch === "'") { i = _skipCssString(val, i, len); continue; }
      const lowerRest = val.slice(i, i + 18).toLowerCase();
      if (lowerRest.startsWith('url(') && (i === 0 || !_isIdentChar(val[i - 1]))) {
        const closeIdx = _findBalancedParen(val, i + 3);
        if (i > lastEmit) out.push(val.slice(lastEmit, i));
        out.push(_transformCssUrlCall(val.slice(i + 4, closeIdx), resolveUrl, stripRemote));
        i = closeIdx + 1;
        lastEmit = i;
        continue;
      }
      const isPrefixLen = lowerRest.startsWith('-webkit-image-set(') ? 18 : (lowerRest.startsWith('image-set(') ? 10 : 0);
      if (isPrefixLen > 0 && (i === 0 || !_isIdentChar(val[i - 1]))) {
        const prefix = val.slice(i, i + isPrefixLen);
        const closeIdx = _findBalancedParen(val, i + isPrefixLen - 1);
        const inner = val.slice(i + isPrefixLen, closeIdx);
        const kept = [];
        for (const rawCand of _splitCssTopLevel(inner, ',')) {
          const cand = rawCand.trim();
          if (!cand) continue;
          let hasRemote = false;
          const rewrittenCand = _transformCssValueUrls(cand, resolveUrl, stripRemote);
          if (stripRemote) {
            cand.replace(/(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)')/g, (_, q1, q2) => {
              const decoded = decodeCssEscapes(q1 !== undefined ? q1 : q2).trim();
              if (REMOTE_URL_PATTERN.test(decoded)) hasRemote = true;
            });
          }
          if (!hasRemote && !/^none\b/i.test(rewrittenCand.trim())) {
            kept.push(rewrittenCand);
          }
        }
        if (i > lastEmit) out.push(val.slice(lastEmit, i));
        out.push(kept.length > 0 ? `${prefix}${kept.join(', ')})` : 'none');
        i = closeIdx + 1;
        lastEmit = i;
        continue;
      }
      i++;
    }
    if (lastEmit === 0) return val;
    if (lastEmit < len) out.push(val.slice(lastEmit));
    return out.join('');
  }

  function _cleanFontFaceBlock(blockText, resolveUrl, stripRemote) {
    const open = blockText.indexOf('{');
    const close = blockText.lastIndexOf('}');
    if (open < 0 || close <= open) return '';
    const body = blockText.slice(open + 1, close);
    const decls = _splitCssTopLevel(body, ';');
    const keptDecls = [];
    let sawSrc = false;
    let hasValidSrc = false;
    for (const rawDecl of decls) {
      const decl = rawDecl.trim();
      if (!decl) continue;
      const srcMatch = /^src\s*:\s*([\s\S]+)$/i.exec(decl);
      if (!srcMatch) {
        keptDecls.push(_transformCssValueUrls(decl, resolveUrl, stripRemote));
        continue;
      }
      sawSrc = true;
      const keptCands = [];
      for (const rawCand of _splitCssTopLevel(srcMatch[1], ',')) {
        const cand = rawCand.trim();
        if (!cand) continue;
        const rewritten = _transformCssValueUrls(cand, resolveUrl, stripRemote);
        if (!/\bnone\b/i.test(rewritten)) keptCands.push(rewritten);
      }
      if (keptCands.length > 0) {
        hasValidSrc = true;
        keptDecls.push(`src: ${keptCands.join(', ')}`);
      }
    }
    if ((sawSrc && !hasValidSrc) || keptDecls.length === 0) return '';
    return `@font-face { ${keptDecls.join('; ')}; }`;
  }

  function _mapRootSelectors(selectorText, target) {
    const s = String(selectorText || '');
    if (!s.trim()) return s;

    const mapSingle = (rawSel) => {
      let withFn = '';
      for (let i = 0; i < rawSel.length; ) {
        const ch = rawSel[i];
        if (ch === '"' || ch === "'") {
          const end = _skipCssString(rawSel, i);
          withFn += rawSel.slice(i, end);
          i = end;
          continue;
        }
        if (ch === ':') {
          const fnMatch = /^:(is|where)\(/i.exec(rawSel.slice(i));
          if (fnMatch) {
            const closeIdx = _findBalancedParen(rawSel, i + fnMatch[0].length - 1);
            const inner = rawSel.slice(i + fnMatch[0].length, closeIdx);
            withFn += fnMatch[0] + _mapRootSelectors(inner, target) + (closeIdx < rawSel.length ? ')' : '');
            i = closeIdx + 1;
            continue;
          }
        }
        withFn += ch;
        i++;
      }

      const tokens = [];
      let cur = '';
      let bDepth = 0;
      let pDepth = 0;
      const trimmed = withFn.trim();
      for (let i = 0; i < trimmed.length; ) {
        const ch = trimmed[i];
        if (ch === '"' || ch === "'") {
          const end = _skipCssString(trimmed, i);
          cur += trimmed.slice(i, end);
          i = end;
          continue;
        }
        if (ch === '[') { bDepth++; cur += ch; i++; continue; }
        if (ch === ']' && bDepth > 0) { bDepth--; cur += ch; i++; continue; }
        if (ch === '(') { pDepth++; cur += ch; i++; continue; }
        if (ch === ')' && pDepth > 0) { pDepth--; cur += ch; i++; continue; }
        if (bDepth === 0 && pDepth === 0 && /[\s>+~]/.test(ch)) {
          if (cur) { tokens.push({ type: 'compound', text: cur }); cur = ''; }
          let comb = '';
          while (i < trimmed.length && /[\s>+~]/.test(trimmed[i])) comb += trimmed[i++];
          tokens.push({ type: 'comb', text: /[>+~]/.test(comb) ? ` ${comb.trim()} ` : ' ' });
          continue;
        }
        cur += ch;
        i++;
      }
      if (cur) tokens.push({ type: 'compound', text: cur });

      const parseRoot = (compound) => {
        const lower = compound.toLowerCase();
        if (lower.startsWith(':root') && !_isIdentChar(compound[5])) return { kind: 'root', rest: compound.slice(5) };
        if (lower.startsWith('html') && !_isIdentChar(compound[4])) return { kind: 'html', rest: compound.slice(4) };
        if (lower.startsWith('body') && !_isIdentChar(compound[4])) return { kind: 'body', rest: compound.slice(4) };
        if (lower.includes(':root')) {
          return { kind: 'replaced', text: compound.replace(/:root(?![a-zA-Z0-9_-])/gi, target) };
        }
        return null;
      };

      const out = [];
      for (let idx = 0; idx < tokens.length; idx++) {
        const tk = tokens[idx];
        if (tk.type !== 'compound') { out.push(tk.text); continue; }
        const parsed = parseRoot(tk.text);
        if (!parsed) { out.push(tk.text); continue; }
        if (parsed.kind === 'replaced') { out.push(parsed.text); continue; }
        let mergedRest = parsed.rest;
        let curKind = parsed.kind;
        while ((curKind === 'root' || curKind === 'html') && idx + 2 < tokens.length) {
          const combTk = tokens[idx + 1];
          const nextTk = tokens[idx + 2];
          if (combTk.type !== 'comb' || nextTk.type !== 'compound') break;
          const tc = combTk.text.trim();
          if (tc !== '' && tc !== '>') break;
          const np = parseRoot(nextTk.text);
          if (!np) break;
          if ((curKind === 'root' && (np.kind === 'html' || np.kind === 'body')) ||
              (curKind === 'html' && np.kind === 'body')) {
            mergedRest += np.rest;
            curKind = np.kind;
            idx += 2;
            continue;
          }
          break;
        }
        out.push(target + mergedRest);
      }
      return out.join('');
    };

    const leadWs = /^\s*/.exec(s)?.[0] || '';
    const trailWs = /\s*$/.exec(s)?.[0] || '';
    const deduped = [];
    const seen = new Set();
    for (const part of _splitCssTopLevel(s, ',')) {
      const mapped = mapSingle(part);
      if (mapped && !seen.has(mapped)) {
        seen.add(mapped);
        deduped.push(mapped);
      }
    }
    return deduped.length ? `${leadWs}${deduped.join(', ')}${trailWs}` : s;
  }

  /**
   * 真单遍词法 CSS 预编译器：
   * 一次扫描完成注释剥离、字符串换行封口、大括号配平、!important 剥离、远程资源过滤/本地 URL 改写、
   * @namespace/@font-face/@keyframes 提层去重，以及统一 :scope 根选择器链折叠。
   */
  function compileAuthorCss(cssText, options = {}) {
    if (!cssText || typeof cssText !== 'string') {
      return { namespaces: [], fontFaces: [], keyframes: [], body: '' };
    }
    const stripRemote = options.stripRemote !== false;
    const stripImportant = options.stripImportant !== false;
    const hoist = options.hoist !== false;
    const keepComments = Boolean(options.keepComments);
    const mapRoot = options.mapRootSelectors !== false;
    const rootSelector = options.rootSelector || ':scope';
    const resolveUrl = typeof options.resolveUrl === 'function' ? options.resolveUrl : null;

    // 1. 单遍词法净化：丢弃 /*...*/ 注释与 <![CDATA[ ]]>、配平 {}、剥离 !important、规范未闭合字符串
    const raw = cssText.replace(/<!\[CDATA\[|\]\]>/g, '');
    const s = _lexBalanceCss(raw, { stripImportant, keepComments });

    // 2. 结构块扫描：@charset/@import 剥离、@namespace/@font-face/@keyframes 提层、URL 改写与根选择器折叠
    const sLen = s.length;
    const namespaces = [];
    const fontFaces = [];
    const keyframes = [];
    const seenNs = new Set();
    const seenFf = new Set();
    const seenKf = new Set();
    const bodyParts = [];
    const blockStack = []; // 'group' | 'decl' | 'leaf'
    let pos = 0;
    let segStart = 0;

    const readStatementEnd = (fromIdx) => {
      let j = fromIdx;
      while (j < sLen) {
        const c = s[j];
        if (c === '"' || c === "'") { j = _skipCssString(s, j, sLen); continue; }
        if (c === ';') return j + 1;
        if (c === '{' || c === '}') return j;
        j++;
      }
      return j;
    };

    const readBlockEnd = (fromIdx) => {
      let j = fromIdx;
      let d = 0;
      let saw = false;
      while (j < sLen) {
        const c = s[j];
        if (c === '"' || c === "'") { j = _skipCssString(s, j, sLen); continue; }
        if (c === '{') { d++; saw = true; }
        else if (c === '}') {
          d--;
          if (saw && d === 0) return j + 1;
        }
        j++;
      }
      return j;
    };

    while (pos < sLen) {
      const ch = s[pos];
      if (ch === '"' || ch === "'") { pos = _skipCssString(s, pos, sLen); continue; }
      if (keepComments && ch === '/' && s[pos + 1] === '*') {
        pos = _skipCssComment(s, pos, sLen);
        continue;
      }

      const inRuleContainer = blockStack.length === 0 || blockStack[blockStack.length - 1] === 'group';
      if (inRuleContainer && ch === '@') {
        const head = s.slice(pos, pos + 24).toLowerCase();
        if (head.startsWith('@charset') && !_isIdentChar(head[8])) {
          bodyParts.push(s.slice(segStart, pos));
          pos = readStatementEnd(pos);
          segStart = pos;
          continue;
        }
        if (head.startsWith('@import') && !_isIdentChar(head[7])) {
          bodyParts.push(s.slice(segStart, pos));
          const endIdx = readStatementEnd(pos);
          if (!hoist) {
            const stmt = s.slice(pos, endIdx);
            const m = /@import\s+(?:url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|([^)'"]+))\s*\)|"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)')/i.exec(stmt);
            const rawRef = (m && (m[1] || m[2] || m[3] || m[4] || m[5]) || '').trim();
            const ref = decodeCssEscapes(rawRef).trim();
            if (!(stripRemote && REMOTE_URL_PATTERN.test(ref))) {
              bodyParts.push(stmt);
            }
          }
          pos = endIdx;
          segStart = pos;
          continue;
        }
        if (hoist && blockStack.length === 0 && head.startsWith('@namespace') && !_isIdentChar(head[10])) {
          bodyParts.push(s.slice(segStart, pos));
          const endIdx = readStatementEnd(pos);
          const rule = s.slice(pos, endIdx).trim();
          if (rule && !seenNs.has(rule)) { seenNs.add(rule); namespaces.push(rule); }
          pos = endIdx;
          segStart = pos;
          continue;
        }
        if (head.startsWith('@font-face') && !_isIdentChar(head[10])) {
          bodyParts.push(s.slice(segStart, pos));
          const endIdx = readBlockEnd(pos);
          const cleanedFf = _cleanFontFaceBlock(s.slice(pos, endIdx), resolveUrl, stripRemote);
          if (cleanedFf) {
            if (hoist) {
              if (!seenFf.has(cleanedFf)) { seenFf.add(cleanedFf); fontFaces.push(cleanedFf); }
            } else {
              bodyParts.push(cleanedFf);
            }
          }
          pos = endIdx;
          segStart = pos;
          continue;
        }
        if (hoist && (head.startsWith('@keyframes') || head.startsWith('@-webkit-keyframes'))) {
          bodyParts.push(s.slice(segStart, pos));
          const endIdx = readBlockEnd(pos);
          const rule = _transformCssValueUrls(s.slice(pos, endIdx).trim(), resolveUrl, stripRemote);
          if (rule && !seenKf.has(rule)) { seenKf.add(rule); keyframes.push(rule); }
          pos = endIdx;
          segStart = pos;
          continue;
        }
      }

      if (ch === '{') {
        const prelude = s.slice(segStart, pos);
        const trimmed = prelude.trim().toLowerCase();
        const isGroup = /^@(?:media|supports|layer|document|container|starting-style)\b/.test(trimmed);
        if (isGroup) {
          const normalizedPrelude = trimmed.startsWith('@media')
            ? prelude.replace(/\bamzn-kf8\b/gi, 'all')
            : prelude;
          bodyParts.push(normalizedPrelude, '{');
          blockStack.push('group');
        } else {
          if (mapRoot && inRuleContainer && !trimmed.startsWith('@')) {
            bodyParts.push(_mapRootSelectors(prelude, rootSelector));
          } else {
            bodyParts.push(prelude);
          }
          bodyParts.push('{');
          blockStack.push(trimmed.startsWith('@') ? 'leaf' : 'decl');
        }
        segStart = pos + 1;
      } else if (ch === '}') {
        const seg = s.slice(segStart, pos);
        const kind = blockStack.length > 0 ? blockStack.pop() : '';
        const processedSeg = (kind === 'decl' || kind === 'leaf')
          ? _transformCssValueUrls(seg, resolveUrl, stripRemote)
          : seg;
        bodyParts.push(processedSeg, '}');
        segStart = pos + 1;
      }
      pos++;
    }
    if (segStart < sLen) {
      bodyParts.push(_transformCssValueUrls(s.slice(segStart), resolveUrl, stripRemote));
    }

    return {
      namespaces,
      fontFaces,
      keyframes,
      body: bodyParts.join('').trim()
    };
  }

  function _lexBalanceCss(raw, { stripImportant = false, keepComments = true } = {}) {
    const len = raw.length;
    const out = [];
    let lastEmit = 0;
    let depth = 0;
    let i = 0;
    while (i < len) {
      const ch = raw[i];
      if (ch === '"' || ch === "'") {
        i = _skipCssString(raw, i, len);
        continue;
      }
      if (ch === '/' && raw[i + 1] === '*') {
        const cEnd = _skipCssComment(raw, i, len);
        if (!keepComments) {
          if (i > lastEmit) out.push(raw.slice(lastEmit, i));
          lastEmit = cEnd;
        }
        i = cEnd;
        continue;
      }
      if (stripImportant && ch === '!') {
        let j = i + 1;
        while (j < len) {
          const ws = raw.charCodeAt(j);
          if (ws === 32 || ws === 9 || ws === 13 || ws === 10 || ws === 12) j++;
          else break;
        }
        if (j + 9 <= len && raw.slice(j, j + 9).toLowerCase() === 'important' && !_isIdentChar(raw[j + 9])) {
          let trimEnd = i;
          while (trimEnd > lastEmit) {
            const ws = raw.charCodeAt(trimEnd - 1);
            if (ws === 32 || ws === 9 || ws === 13 || ws === 10 || ws === 12) trimEnd--;
            else break;
          }
          if (trimEnd > lastEmit) {
            out.push(raw.slice(lastEmit, trimEnd));
          } else if (trimEnd === lastEmit) {
            while (out.length > 0) {
              const trimmedPrev = out[out.length - 1].replace(/[ \t\r\n\f]+$/, '');
              if (trimmedPrev.length > 0) { out[out.length - 1] = trimmedPrev; break; }
              out.pop();
            }
          }
          lastEmit = j + 9;
          i = j + 9;
          continue;
        }
      }
      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        if (depth > 0) {
          depth--;
        } else {
          if (i > lastEmit) out.push(raw.slice(lastEmit, i));
          lastEmit = i + 1;
        }
      }
      i++;
    }
    if (lastEmit === 0 && depth === 0) return raw;
    if (lastEmit < len) out.push(raw.slice(lastEmit));
    if (depth > 0) out.push('}'.repeat(depth));
    return out.join('');
  }

  /**
   * 词法扫描提取顶层 @import 语句与所有非 @import 的局部 url(...) 资产引用：
   * - 跳过注释与字符串字面量，防止误提取注释或 content 字符串中的伪 @import / url()
   * - 明确排除 @import url(...) 目标，避免 CSS 文件被误当图片/字体资产创建 pinned Blob URL
   */
  function collectCssRefs(cssText) {
    const imports = [];
    const assetUrls = new Set();
    if (!cssText || typeof cssText !== 'string') {
      return { imports, assetUrls };
    }
    const len = cssText.length;
    let i = 0;
    let depth = 0;

    const skipWsAndComments = (from, limit) => {
      let j = from;
      while (j < limit) {
        const c = cssText[j];
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f') { j++; continue; }
        if (c === '/' && cssText[j + 1] === '*') { j = _skipCssComment(cssText, j, limit); continue; }
        break;
      }
      return j;
    };

    const stripCommentsOutsideStrings = (str) => {
      const out = [];
      let lastEmit = 0;
      for (let k = 0; k < str.length; ) {
        const c = str[k];
        if (c === '"' || c === "'") { k = _skipCssString(str, k); continue; }
        if (c === '/' && str[k + 1] === '*') {
          if (k > lastEmit) out.push(str.slice(lastEmit, k));
          out.push(' ');
          k = _skipCssComment(str, k);
          lastEmit = k;
          continue;
        }
        k++;
      }
      if (lastEmit === 0) return str.trim();
      if (lastEmit < str.length) out.push(str.slice(lastEmit));
      return out.join('').trim();
    };

    while (i < len) {
      const ch = cssText[i];
      if (ch === '"' || ch === "'") { i = _skipCssString(cssText, i, len); continue; }
      if (ch === '/' && cssText[i + 1] === '*') { i = _skipCssComment(cssText, i, len); continue; }
      if (ch === '{') { depth++; i++; continue; }
      if (ch === '}') { if (depth > 0) depth--; i++; continue; }

      if (depth === 0 && ch === '@' && cssText.slice(i, i + 7).toLowerCase() === '@import' && !_isIdentChar(cssText[i + 7])) {
        // 扫描整条 @import 语句至顶层分号或块边界
        let j = i + 7;
        let pDepth = 0;
        let stmtEnd = len;
        let contentEnd = len;
        while (j < len) {
          const c = cssText[j];
          if (c === '"' || c === "'") { j = _skipCssString(cssText, j, len); continue; }
          if (c === '/' && cssText[j + 1] === '*') { j = _skipCssComment(cssText, j, len); continue; }
          if (c === '(') { pDepth++; j++; continue; }
          if (c === ')' && pDepth > 0) { pDepth--; j++; continue; }
          if (pDepth === 0 && c === ';') { contentEnd = j; stmtEnd = j + 1; break; }
          if (pDepth === 0 && (c === '{' || c === '}')) { contentEnd = j; stmtEnd = j; break; }
          j++;
        }

        const tStart = skipWsAndComments(i + 7, contentEnd);
        let rawTarget = '';
        let afterTarget = tStart;
        if (tStart < contentEnd) {
          if (cssText.slice(tStart, tStart + 4).toLowerCase() === 'url(') {
            const closeIdx = _findBalancedParen(cssText, tStart + 3);
            if (closeIdx <= contentEnd) {
              rawTarget = _unquoteCssToken(stripCommentsOutsideStrings(cssText.slice(tStart + 4, closeIdx)));
              afterTarget = closeIdx + 1;
            }
          } else if (cssText[tStart] === '"' || cssText[tStart] === "'") {
            const strEnd = _skipCssString(cssText, tStart, contentEnd);
            const hasCloseQuote = strEnd > tStart + 1 && cssText[strEnd - 1] === cssText[tStart];
            rawTarget = cssText.slice(tStart + 1, hasCloseQuote ? strEnd - 1 : strEnd).trim();
            afterTarget = strEnd;
          }
        }
        if (rawTarget) {
          const decodedTarget = decodeCssEscapes(rawTarget).trim();
          const cond = stripCommentsOutsideStrings(cssText.slice(afterTarget, contentEnd));
          if (decodedTarget) imports.push({ rawTarget: decodedTarget, cond, start: i, end: stmtEnd });
        }
        i = stmtEnd;
        continue;
      }

      if ((ch === 'u' || ch === 'U') && cssText.slice(i, i + 4).toLowerCase() === 'url(' && (i === 0 || !_isIdentChar(cssText[i - 1]))) {
        const closeIdx = _findBalancedParen(cssText, i + 3);
        const rawRef = decodeCssEscapes(_unquoteCssToken(cssText.slice(i + 4, closeIdx))).trim();
        if (rawRef && !/^(?:data:|blob:|#)/i.test(rawRef) && !REMOTE_URL_PATTERN.test(rawRef)) {
          assetUrls.add(rawRef);
        }
        i = closeIdx + 1;
        continue;
      }

      i++;
    }

    return { imports, assetUrls };
  }

  const EpubSanitizer = {
    expandSelfClosingNonVoidTags(raw) {
      if (!raw || typeof raw !== 'string' || !raw.includes('/>')) return String(raw || '');
      const len = raw.length;
      const out = [];
      let i = 0;
      let lastEmit = 0;
      const rawTextTags = new Set(['script', 'style', 'textarea', 'title']);
      while (i < len) {
        const lt = raw.indexOf('<', i);
        if (lt < 0) break;
        if (raw.startsWith('<!--', lt)) {
          const end = raw.indexOf('-->', lt + 4);
          i = end < 0 ? len : end + 3;
          continue;
        }
        if (raw.startsWith('<![CDATA[', lt)) {
          const end = raw.indexOf(']]>', lt + 9);
          i = end < 0 ? len : end + 3;
          continue;
        }
        const firstCh = raw.charCodeAt(lt + 1);
        if (!((firstCh >= 65 && firstCh <= 90) || (firstCh >= 97 && firstCh <= 122))) {
          i = lt + 1;
          continue;
        }
        let nameEnd = lt + 2;
        while (nameEnd < len) {
          const c = raw.charCodeAt(nameEnd);
          if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 58 || c === 45)) break;
          nameEnd++;
        }
        const tagName = raw.slice(lt + 1, nameEnd);
        const lower = tagName.toLowerCase();
        const local = lower.includes(':') ? lower.split(':').pop() : lower;
        let j = nameEnd;
        let quote = '';
        while (j < len) {
          const ch = raw[j];
          if (quote) { if (ch === quote) quote = ''; }
          else if (ch === '"' || ch === "'") quote = ch;
          else if (ch === '>') break;
          j++;
        }
        if (j >= len) break;
        let k = j - 1;
        while (k >= nameEnd && /\s/.test(raw[k])) k--;
        if (raw[k] === '/') {
          if (!HTML5_VOID_TAGS.has(local)) {
            let attrEnd = k;
            while (attrEnd > nameEnd && /\s/.test(raw[attrEnd - 1])) attrEnd--;
            out.push(raw.slice(lastEmit, lt), `<${tagName}${raw.slice(nameEnd, attrEnd)}></${tagName}>`);
            lastEmit = j + 1;
          }
          i = j + 1;
          continue;
        }
        i = j + 1;
        if (rawTextTags.has(local)) {
          const closeRe = new RegExp(`<\\/${tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*>`, 'ig');
          closeRe.lastIndex = i;
          const m = closeRe.exec(raw);
          i = m ? m.index + m[0].length : len;
        }
      }
      if (lastEmit === 0) return raw;
      out.push(raw.slice(lastEmit));
      return out.join('');
    },

    isRemoteResourceUrl(rawUrl) {
      return REMOTE_URL_PATTERN.test(String(rawUrl || '').trim());
    },

    stripRemoteCssResources(cssText) {
      if (!cssText || typeof cssText !== 'string') return '';
      return compileAuthorCss(cssText, {
        stripRemote: true,
        stripImportant: false,
        hoist: false,
        keepComments: true,
        mapRootSelectors: false
      }).body;
    },

    compileAuthorCss,
    collectCssRefs,
    decodeCssEscapes,
    _findBalancedParen,

    processAuthorCss(cssText, options = {}) {
      return compileAuthorCss(cssText, { ...(options || {}), stripRemote: true, stripImportant: true, hoist: true });
    },

    sanitizeSubtree(root, profile = 'footnote') {
      if (!root || typeof root.querySelectorAll !== 'function') return root;
      const getLocalTag = (el) => {
        const raw = String(el?.localName || el?.tagName || '').toLowerCase();
        return raw.includes(':') ? raw.split(':').pop() : raw;
      };

      if (profile === 'chapter') {
        const cleanEl = (el) => {
          const local = getLocalTag(el);
          if (CHAPTER_BLOCKED_TAGS.has(local) || (local === 'meta' && typeof el.hasAttribute === 'function' && el.hasAttribute('http-equiv'))) {
            el.remove();
            return false;
          }
          if (local === 'template' && el.content && typeof el.content.querySelectorAll === 'function') {
            this.sanitizeSubtree(el.content, 'chapter');
          }
          if (typeof el.hasAttribute === 'function' && el.hasAttribute('target')) el.removeAttribute('target');
          for (const attr of Array.from(el.attributes || [])) {
            const name = String(attr.name || '').toLowerCase();
            const localAttr = String(attr.localName || (name.includes(':') ? name.split(':').pop() : name)).toLowerCase();
            if (name.startsWith('on') || localAttr === 'ping' || localAttr === 'formaction' || localAttr === 'action' || localAttr === 'srcdoc') {
              el.removeAttribute(attr.name);
            } else if (localAttr === 'href' || localAttr === 'src' || localAttr === 'poster') {
              const compactVal = String(attr.value || '').replace(/[\u0000-\u0020]+/g, '');
              const isImgSvgData = local === 'img' && localAttr === 'src' && /^data:image\/svg\+xml/i.test(compactVal);
              if (!isImgSvgData && /^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)/i.test(compactVal)) {
                el.removeAttribute(attr.name);
              }
            }
          }
          return true;
        };
        if (root.nodeType === 1 && !cleanEl(root)) return root;
        for (const el of Array.from(root.querySelectorAll('*'))) cleanEl(el);
        return root;
      }

      const removedBlocked = new Set();
      const cleanFootnoteEl = (el) => {
        let anc = el.parentNode;
        while (anc && anc !== root) {
          if (removedBlocked.has(anc)) return;
          anc = anc.parentNode;
        }
        const tagName = getLocalTag(el);
        if (FOOTNOTE_BLOCKED_TAGS.has(tagName)) {
          removedBlocked.add(el);
          const placeholder = FOOTNOTE_MEDIA_PLACEHOLDERS[tagName];
          const ownerDoc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
          const textNode = placeholder && ownerDoc && typeof ownerDoc.createTextNode === 'function'
            ? ownerDoc.createTextNode(placeholder)
            : null;
          if (textNode && typeof el.replaceWith === 'function') el.replaceWith(textNode);
          else if (textNode && el.parentNode && typeof el.parentNode.replaceChild === 'function') el.parentNode.replaceChild(textNode, el);
          else el.remove();
          return;
        }
        Array.from(el.attributes || []).forEach((attr) => el.removeAttribute(attr.name));
      };
      if (root.nodeType === 1) cleanFootnoteEl(root);
      Array.from(root.querySelectorAll('*')).forEach(cleanFootnoteEl);
      return root;
    }
  };

  window.EpubSanitizer = EpubSanitizer;
})();
