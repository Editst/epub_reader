/**
 * src/engine/epub-sanitizer.js
 * 原生 EPUB 引擎专用内容安全清洗与 CSS/XHTML 净化原语（仅 reader.html 加载，解耦 home/popup）。
 * 同时兼容挂载至 window.Utils，避免破坏既有调用点。
 */
(function () {
  'use strict';

  const HTML5_VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
  ]);
  const REMOTE_URL_PATTERN = /^(?:(?:https?|ftp|wss?):|\/\/)/i;

  function _splitCssTopLevel(str, delimiter) {
    const parts = [];
    let start = 0;
    let quote = '';
    let parenDepth = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (quote) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        parenDepth++;
      } else if (ch === ')' && parenDepth > 0) {
        parenDepth--;
      } else if (parenDepth === 0 && ch === delimiter) {
        parts.push(str.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(str.slice(start));
    return parts;
  }

  const EpubSanitizer = {
    /**
     * 回退 text/html 解析前，将非 Void 自闭合标签展开为显式闭合标签，避免吞噬后续正文。
     * 使用 O(N) 线性状态机扫描，杜绝嵌套量词正则 ReDoS 并正确跳过注释/CDATA/原始文本标签与引号属性。
     */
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
        const isAlpha = (firstCh >= 65 && firstCh <= 90) || (firstCh >= 97 && firstCh <= 122);
        if (!isAlpha) {
          i = lt + 1;
          continue;
        }

        let nameEnd = lt + 2;
        while (nameEnd < len) {
          const c = raw.charCodeAt(nameEnd);
          const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 58 || c === 45;
          if (!ok) break;
          nameEnd++;
        }
        const tagName = raw.slice(lt + 1, nameEnd);
        const lower = tagName.toLowerCase();
        const local = lower.includes(':') ? lower.split(':').pop() : lower;

        let j = nameEnd;
        let quote = '';
        while (j < len) {
          const ch = raw[j];
          if (quote) {
            if (ch === quote) quote = '';
          } else if (ch === '"' || ch === '\'') {
            quote = ch;
          } else if (ch === '>') {
            break;
          }
          j++;
        }
        if (j >= len) break;

        let k = j - 1;
        while (k >= nameEnd && (raw[k] === ' ' || raw[k] === '\t' || raw[k] === '\r' || raw[k] === '\n')) k--;
        const isSelfClosing = raw[k] === '/';

        if (isSelfClosing) {
          if (!HTML5_VOID_TAGS.has(local)) {
            let attrEnd = k;
            while (attrEnd > nameEnd && (raw[attrEnd - 1] === ' ' || raw[attrEnd - 1] === '\t' || raw[attrEnd - 1] === '\r' || raw[attrEnd - 1] === '\n')) {
              attrEnd--;
            }
            const attrs = raw.slice(nameEnd, attrEnd);
            out.push(raw.slice(lastEmit, lt), `<${tagName}${attrs}></${tagName}>`);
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
      const trimmed = String(rawUrl || '').trim();
      return REMOTE_URL_PATTERN.test(trimmed);
    },

    /**
     * 剥离作者 CSS 中常见远程子资源声明（配合 manifest.json CSP 硬拦截，避免控制台报错噪音）。
     */
    stripRemoteCssResources(cssText) {
      if (!cssText || typeof cssText !== 'string') return '';
      const comments = [];
      let result = cssText.replace(/\/\*[\s\S]*?\*\//g, (c) => {
        const idx = comments.length;
        comments.push(c);
        return `/*__REMOTE_CSS_CMT_${idx}__*/`;
      });

      result = result.replace(
        /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)|"([^"]*)"|'([^']*)')[^;]*;?/gi,
        (full, u1, u2, u3, s1, s2) => {
          const target = (u1 || u2 || u3 || s1 || s2 || '').trim();
          return EpubSanitizer.isRemoteResourceUrl(target) ? '' : full;
        }
      );

      result = result.replace(/@font-face\s*\{([^}]*)\}/gi, (_full, body) => {
        const decls = _splitCssTopLevel(body, ';');
        const keptDecls = [];
        let sawSrc = false;
        let hasValidSrc = false;

        for (const rawDecl of decls) {
          const decl = rawDecl.trim();
          if (!decl) continue;
          const srcMatch = /^src\s*:\s*([\s\S]+)$/i.exec(decl);
          if (!srcMatch) {
            keptDecls.push(decl);
            continue;
          }
          sawSrc = true;
          const candidates = _splitCssTopLevel(srcMatch[1], ',');
          const keptCandidates = [];
          for (const rawCand of candidates) {
            const cand = rawCand.trim();
            if (!cand) continue;
            let containsRemote = false;
            cand.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, (_, u1, u2, u3) => {
              const ref = (u1 || u2 || u3 || '').trim();
              if (EpubSanitizer.isRemoteResourceUrl(ref)) containsRemote = true;
            });
            if (!containsRemote) keptCandidates.push(cand);
          }
          if (keptCandidates.length > 0) {
            hasValidSrc = true;
            keptDecls.push(`src: ${keptCandidates.join(', ')}`);
          }
        }

        if (sawSrc && !hasValidSrc) return '';
        if (keptDecls.length === 0) return '';
        return `@font-face { ${keptDecls.join('; ')}; }`;
      });

      result = EpubSanitizer._stripRemoteImageSetCalls(result);

      result = result.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, (full, u1, u2, u3) => {
        const ref = (u1 || u2 || u3 || '').trim();
        return EpubSanitizer.isRemoteResourceUrl(ref) ? 'none' : full;
      });

      return result.replace(/\/\*__REMOTE_CSS_CMT_(\d+)__\*\//g, (_, idxStr) => comments[Number(idxStr)] || '');
    },

    _stripRemoteImageSetCalls(cssText) {
      const s = String(cssText || '');
      const re = /(?:-webkit-)?image-set\(/gi;
      let out = '';
      let cursor = 0;
      let match;
      while ((match = re.exec(s)) !== null) {
        const callStart = match.index;
        const innerStart = callStart + match[0].length;
        let depth = 1;
        let inStr = '';
        let i = innerStart;
        while (i < s.length && depth > 0) {
          const ch = s[i];
          if (inStr) {
            if (ch === '\\') {
              if (s[i + 1] === '\r' && s[i + 2] === '\n') i += 3;
              else if (i + 1 < s.length) i += 2;
              else i++;
              continue;
            }
            if (ch === inStr) inStr = '';
          } else if (ch === '"' || ch === "'") {
            inStr = ch;
          } else if (ch === '(') {
            depth++;
          } else if (ch === ')') {
            depth--;
          }
          i++;
        }
        const innerEnd = depth === 0 ? i - 1 : s.length;
        const inner = s.slice(innerStart, innerEnd);
        const candidates = _splitCssTopLevel(inner, ',');
        const kept = [];
        let changed = false;
        for (const rawCand of candidates) {
          const cand = rawCand.trim();
          if (!cand) continue;
          let hasRemote = false;
          cand.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, (_, u1, u2, u3) => {
            if (EpubSanitizer.isRemoteResourceUrl(u1 || u2 || u3 || '')) hasRemote = true;
          });
          if (!hasRemote) {
            cand.replace(/(?:"([^"]*)"|'([^']*)')/g, (_, q1, q2) => {
              if (EpubSanitizer.isRemoteResourceUrl(q1 !== undefined ? q1 : q2)) hasRemote = true;
            });
          }
          if (hasRemote) changed = true;
          else kept.push(cand);
        }
        if (changed) {
          out += s.slice(cursor, callStart) + (kept.length > 0 ? `${match[0]}${kept.join(', ')})` : 'none');
        } else {
          out += s.slice(cursor, i);
        }
        cursor = i;
        re.lastIndex = i;
      }
      return cursor === 0 ? s : out + s.slice(cursor);
    },

    /**
     * 配平作者 CSS 中的未闭合或多余大括号，避免破坏外层 @layer epub-author 作用域。
     * 按 CSS 规范在未转义换行符处强制终止未闭合字符串，防止单引号缺失吞噬整张样式表。
     */
    balanceCssBraces(cssText) {
      const s = String(cssText || '');
      let out = '';
      let depth = 0;
      let inStr = '';
      let inComment = false;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        const next = s[i + 1];
        if (inComment) {
          out += ch;
          if (ch === '*' && next === '/') {
            out += next;
            i++;
            inComment = false;
          }
          continue;
        }
        if (inStr) {
          if (ch === '\n' || ch === '\r') {
            inStr = '';
            out += ch;
            continue;
          }
          out += ch;
          if (ch === '\\') {
            if (next === '\r' && s[i + 2] === '\n') {
              out += '\r\n';
              i += 2;
            } else if (next !== undefined) {
              out += next;
              i++;
            }
          } else if (ch === inStr) {
            inStr = '';
          }
          continue;
        }
        if (ch === '/' && next === '*') {
          out += '/*';
          i++;
          inComment = true;
          continue;
        }
        if (ch === '"' || ch === "'") {
          inStr = ch;
          out += ch;
          continue;
        }
        if (ch === '{') {
          depth++;
          out += ch;
        } else if (ch === '}') {
          if (depth > 0) {
            depth--;
            out += ch;
          }
        } else {
          out += ch;
        }
      }
      if (depth > 0) out += '}'.repeat(depth);
      return out;
    },

    _stripCssImportant(cssText) {
      const s = String(cssText || '');
      let out = '';
      let inStr = '';
      let inComment = false;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        const next = s[i + 1];
        if (inComment) {
          out += ch;
          if (ch === '*' && next === '/') {
            out += next;
            i++;
            inComment = false;
          }
          continue;
        }
        if (inStr) {
          if (ch === '\n' || ch === '\r') {
            inStr = '';
            out += ch;
            continue;
          }
          out += ch;
          if (ch === '\\') {
            if (next === '\r' && s[i + 2] === '\n') {
              out += '\r\n';
              i += 2;
            } else if (next !== undefined) {
              out += next;
              i++;
            }
          } else if (ch === inStr) {
            inStr = '';
          }
          continue;
        }
        if (ch === '/' && next === '*') {
          out += '/*';
          i++;
          inComment = true;
          continue;
        }
        if (ch === '"' || ch === "'") {
          inStr = ch;
          out += ch;
          continue;
        }
        if (ch === '!') {
          let j = i + 1;
          while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\r' || s[j] === '\n' || s[j] === '\f')) {
            j++;
          }
          if (s.slice(j, j + 9).toLowerCase() === 'important') {
            const after = s[j + 9];
            if (!after || !/[a-zA-Z0-9_-]/.test(after)) {
              out = out.replace(/[ \t\r\n\f]+$/, '');
              i = j + 8;
              continue;
            }
          }
        }
        out += ch;
      }
      return out;
    },

    sanitizeAuthorCss(cssText) {
      if (!cssText) return '';
      const noMeta = String(cssText)
        .replace(/@charset\s+[^;]+;/gi, '')
        .replace(/<!\[CDATA\[|\]\]>/g, '');
      const cleaned = this.balanceCssBraces(this._stripCssImportant(noMeta));
      return this.stripRemoteCssResources(cleaned);
    },

    _mapTopLevelRootSelectors(selectorText, rootSelector = '.epub-chapter') {
      const target = rootSelector || '.epub-chapter';
      const s = String(selectorText || '');
      if (!s.trim()) return s;

      const splitTopLevelCommas = (input) => {
        const items = [];
        let start = 0;
        let inStr = '';
        let inCmt = false;
        let bDepth = 0;
        let pDepth = 0;
        for (let i = 0; i < input.length; i++) {
          const ch = input[i];
          const nx = input[i + 1];
          if (inCmt) {
            if (ch === '*' && nx === '/') { inCmt = false; i++; }
            continue;
          }
          if (inStr) {
            if (ch === '\\' && i + 1 < input.length) { i++; continue; }
            if (ch === inStr) inStr = '';
            continue;
          }
          if (ch === '/' && nx === '*') { inCmt = true; i++; continue; }
          if (ch === '"' || ch === "'") { inStr = ch; continue; }
          if (ch === '[') bDepth++;
          else if (ch === ']' && bDepth > 0) bDepth--;
          else if (ch === '(') pDepth++;
          else if (ch === ')' && pDepth > 0) pDepth--;
          else if (ch === ',' && bDepth === 0 && pDepth === 0) {
            items.push(input.slice(start, i));
            start = i + 1;
          }
        }
        items.push(input.slice(start));
        return items;
      };

      const isIdentChar = (c) => Boolean(c) && /[a-zA-Z0-9_-]/.test(c);

      const mapSingleSelector = (rawSel) => {
        let clean = '';
        let inStr = '';
        for (let i = 0; i < rawSel.length; i++) {
          const ch = rawSel[i];
          const nx = rawSel[i + 1];
          if (inStr) {
            clean += ch;
            if (ch === '\\' && i + 1 < rawSel.length) clean += rawSel[++i];
            else if (ch === inStr) inStr = '';
            continue;
          }
          if (ch === '/' && nx === '*') {
            i += 2;
            while (i < rawSel.length && !(rawSel[i] === '*' && rawSel[i + 1] === '/')) i++;
            i++;
            continue;
          }
          if (ch === '"' || ch === "'") { inStr = ch; clean += ch; continue; }
          clean += ch;
        }

        let withFunctional = '';
        inStr = '';
        for (let i = 0; i < clean.length; i++) {
          const ch = clean[i];
          if (inStr) {
            withFunctional += ch;
            if (ch === '\\' && i + 1 < clean.length) withFunctional += clean[++i];
            else if (ch === inStr) inStr = '';
            continue;
          }
          if (ch === '"' || ch === "'") { inStr = ch; withFunctional += ch; continue; }
          if (ch === ':') {
            const sub = clean.slice(i);
            const fnMatch = /^:(is|where)\(/i.exec(sub);
            if (fnMatch) {
              const fnPrefix = fnMatch[0];
              let j = i + fnPrefix.length;
              let depth = 1;
              let q = '';
              while (j < clean.length && depth > 0) {
                const c = clean[j];
                if (q) {
                  if (c === '\\' && j + 1 < clean.length) { j += 2; continue; }
                  if (c === q) q = '';
                } else if (c === '"' || c === "'") {
                  q = c;
                } else if (c === '(') {
                  depth++;
                } else if (c === ')') {
                  depth--;
                  if (depth === 0) break;
                }
                j++;
              }
              const inner = clean.slice(i + fnPrefix.length, j);
              const mappedInner = this._mapTopLevelRootSelectors(inner, target);
              withFunctional += fnPrefix + mappedInner + (j < clean.length ? ')' : '');
              i = j;
              continue;
            }
          }
          withFunctional += ch;
        }

        const tokens = [];
        let cur = '';
        inStr = '';
        let bDepth = 0;
        let pDepth = 0;
        const flushCompound = () => {
          if (cur) { tokens.push({ type: 'compound', text: cur }); cur = ''; }
        };
        const trimmed = withFunctional.trim();
        for (let i = 0; i < trimmed.length; i++) {
          const ch = trimmed[i];
          if (inStr) {
            cur += ch;
            if (ch === '\\' && i + 1 < trimmed.length) cur += trimmed[++i];
            else if (ch === inStr) inStr = '';
            continue;
          }
          if (ch === '"' || ch === "'") { inStr = ch; cur += ch; continue; }
          if (ch === '[') { bDepth++; cur += ch; continue; }
          if (ch === ']' && bDepth > 0) { bDepth--; cur += ch; continue; }
          if (ch === '(') { pDepth++; cur += ch; continue; }
          if (ch === ')' && pDepth > 0) { pDepth--; cur += ch; continue; }
          if (bDepth === 0 && pDepth === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '>' || ch === '+' || ch === '~')) {
            flushCompound();
            let comb = '';
            while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t' || trimmed[i] === '\n' || trimmed[i] === '\r' || trimmed[i] === '>' || trimmed[i] === '+' || trimmed[i] === '~')) {
              comb += trimmed[i++];
            }
            i--;
            const normalizedComb = /[>+~]/.test(comb)
              ? ` ${comb.trim()} `
              : ' ';
            tokens.push({ type: 'comb', text: normalizedComb });
            continue;
          }
          cur += ch;
        }
        flushCompound();

        const parseRootCompound = (compound) => {
          const lower = compound.toLowerCase();
          if (lower.startsWith(':root') && !isIdentChar(compound[5])) {
            return { kind: 'root', rest: compound.slice(5) };
          }
          if (lower.startsWith('html') && !isIdentChar(compound[4])) {
            return { kind: 'html', rest: compound.slice(4) };
          }
          if (lower.startsWith('body') && !isIdentChar(compound[4])) {
            return { kind: 'body', rest: compound.slice(4) };
          }
          let out = '';
          let q = '';
          let bd = 0;
          let pd = 0;
          let replaced = false;
          for (let i = 0; i < compound.length; i++) {
            const c = compound[i];
            if (q) {
              out += c;
              if (c === '\\' && i + 1 < compound.length) out += compound[++i];
              else if (c === q) q = '';
              continue;
            }
            if (c === '"' || c === "'") { q = c; out += c; continue; }
            if (c === '[') { bd++; out += c; continue; }
            if (c === ']' && bd > 0) { bd--; out += c; continue; }
            if (c === '(') { pd++; out += c; continue; }
            if (c === ')' && pd > 0) { pd--; out += c; continue; }
            if (bd === 0 && pd === 0 && c === ':' && compound.slice(i, i + 5).toLowerCase() === ':root' && !isIdentChar(compound[i + 5])) {
              out += target;
              i += 4;
              replaced = true;
              continue;
            }
            out += c;
          }
          return replaced ? { kind: 'replaced', text: out } : null;
        };

        const outTokens = [];
        for (let idx = 0; idx < tokens.length; idx++) {
          const tk = tokens[idx];
          if (tk.type !== 'compound') {
            outTokens.push(tk.text);
            continue;
          }
          const parsed = parseRootCompound(tk.text);
          if (!parsed) {
            outTokens.push(tk.text);
            continue;
          }
          if (parsed.kind === 'replaced') {
            outTokens.push(parsed.text);
            continue;
          }
          let mergedRest = parsed.rest;
          let curKind = parsed.kind;
          while ((curKind === 'root' || curKind === 'html') && idx + 2 < tokens.length) {
            const combTk = tokens[idx + 1];
            const nextTk = tokens[idx + 2];
            if (combTk.type !== 'comb' || nextTk.type !== 'compound') break;
            const trimmedComb = combTk.text.trim();
            if (trimmedComb !== '' && trimmedComb !== '>') break;
            const nextParsed = parseRootCompound(nextTk.text);
            if (!nextParsed) break;
            if ((curKind === 'root' && (nextParsed.kind === 'html' || nextParsed.kind === 'body')) ||
                (curKind === 'html' && nextParsed.kind === 'body')) {
              mergedRest += nextParsed.rest;
              curKind = nextParsed.kind;
              idx += 2;
              continue;
            }
            break;
          }
          outTokens.push(target + mergedRest);
        }
        return outTokens.join('');
      };

      const leadWs = /^\s*/.exec(s)?.[0] || '';
      const trailWs = /\s*$/.exec(s)?.[0] || '';
      const parts = splitTopLevelCommas(s);
      const deduped = [];
      const seen = new Set();
      for (const p of parts) {
        const mapped = mapSingleSelector(p);
        if (!mapped) continue;
        if (!seen.has(mapped)) {
          seen.add(mapped);
          deduped.push(mapped);
        }
      }
      if (!deduped.length) return s;
      return `${leadWs}${deduped.join(', ')}${trailWs}`;
    },

    /**
     * 单遍词法 CSS 处理：跳过字符串/注释完成净化、括号配平、@namespace/@font-face/@keyframes 提层及顶层 html/body/:root 映射。
     */
    processAuthorCss(cssText, options = {}) {
      const sanitized = this.sanitizeAuthorCss(cssText);
      if (!sanitized) return { namespaces: [], fontFaces: [], keyframes: [], body: '' };

      const mapRootSelectors = options?.mapRootSelectors !== false;
      const rootSelector = options?.rootSelector || '.epub-chapter';
      const namespaces = [];
      const fontFaces = [];
      const keyframes = [];
      const seenNamespaces = new Set();
      const seenFontFaces = new Set();
      const seenKeyframes = new Set();
      const bodyParts = [];
      const s = sanitized;
      const len = s.length;
      const blockStack = []; // 'at-rule-group' | 'at-leaf' | 'decl'
      let i = 0;
      let segStart = 0;
      let inStr = '';
      let inComment = false;

      const skipBalancedBlock = (startIdx) => {
        let j = startIdx;
        let q = '';
        let cmt = false;
        let d = 0;
        let sawBrace = false;
        while (j < len) {
          const c = s[j];
          const nc = s[j + 1];
          if (cmt) {
            if (c === '*' && nc === '/') { cmt = false; j += 2; continue; }
            j++;
            continue;
          }
          if (q) {
            if (c === '\\' && j + 1 < len) { j += 2; continue; }
            if (c === q) q = '';
            j++;
            continue;
          }
          if (c === '/' && nc === '*') { cmt = true; j += 2; continue; }
          if (c === '"' || c === "'") { q = c; j++; continue; }
          if (c === '{') { d++; sawBrace = true; }
          else if (c === '}') {
            d--;
            if (sawBrace && d === 0) { j++; break; }
          }
          j++;
        }
        return j;
      };

      const emitSelectorSegment = (rawSeg) => {
        const trimmed = rawSeg.trim();
        if (!trimmed) {
          bodyParts.push(rawSeg);
          return;
        }
        if (trimmed.startsWith('@')) {
          bodyParts.push(rawSeg);
          return;
        }
        const parentKind = blockStack.length > 0 ? blockStack[blockStack.length - 1] : 'at-rule-group';
        if (mapRootSelectors && parentKind === 'at-rule-group') {
          bodyParts.push(this._mapTopLevelRootSelectors(rawSeg, rootSelector));
        } else {
          bodyParts.push(rawSeg);
        }
      };

      while (i < len) {
        const ch = s[i];
        const next = s[i + 1];
        if (inComment) {
          if (ch === '*' && next === '/') {
            i += 2;
            inComment = false;
            continue;
          }
          i++;
          continue;
        }
        if (inStr) {
          if (ch === '\n' || ch === '\r') {
            inStr = '';
          } else if (ch === '\\') {
            if (next === '\r' && s[i + 2] === '\n') i += 2;
            else if (next !== undefined) i++;
          } else if (ch === inStr) {
            inStr = '';
          }
          i++;
          continue;
        }
        if (ch === '/' && next === '*') {
          inComment = true;
          i += 2;
          continue;
        }
        if (ch === '"' || ch === "'") {
          inStr = ch;
          i++;
          continue;
        }

        const inRuleContainer = blockStack.length === 0 || blockStack[blockStack.length - 1] === 'at-rule-group';
        if (inRuleContainer && ch === '@') {
          const rest = s.slice(i);
          if (blockStack.length === 0 && /^@namespace\b/i.test(rest)) {
            bodyParts.push(s.slice(segStart, i));
            let j = i;
            let q = '';
            while (j < len) {
              const c = s[j];
              if (q) {
                if (c === '\\' && j + 1 < len) { j += 2; continue; }
                if (c === q) q = '';
              } else if (c === '"' || c === "'") {
                q = c;
              } else if (c === ';') {
                j++;
                break;
              }
              j++;
            }
            const rule = s.slice(i, j).trim();
            if (rule && !seenNamespaces.has(rule)) {
              seenNamespaces.add(rule);
              namespaces.push(rule);
            }
            i = j;
            segStart = i;
            continue;
          }
          if (/^@font-face\b/i.test(rest)) {
            bodyParts.push(s.slice(segStart, i));
            const j = skipBalancedBlock(i);
            const rule = s.slice(i, j).trim();
            if (rule && !seenFontFaces.has(rule)) {
              seenFontFaces.add(rule);
              fontFaces.push(rule);
            }
            i = j;
            segStart = i;
            continue;
          }
          if (/^@(?:-webkit-)?keyframes\b/i.test(rest)) {
            bodyParts.push(s.slice(segStart, i));
            const j = skipBalancedBlock(i);
            const rule = s.slice(i, j).trim();
            if (rule && !seenKeyframes.has(rule)) {
              seenKeyframes.add(rule);
              keyframes.push(rule);
            }
            i = j;
            segStart = i;
            continue;
          }
        }

        if (ch === '{') {
          const prelude = s.slice(segStart, i);
          const trimmedPrelude = prelude.trim().toLowerCase();
          const isGroupAtRule = /^@(?:media|supports|layer|document|container|starting-style)\b/.test(trimmedPrelude);
          if (isGroupAtRule) {
            bodyParts.push(prelude, '{');
            blockStack.push('at-rule-group');
          } else {
            emitSelectorSegment(prelude);
            bodyParts.push('{');
            blockStack.push(trimmedPrelude.startsWith('@') ? 'at-leaf' : 'decl');
          }
          segStart = i + 1;
        } else if (ch === '}') {
          bodyParts.push(s.slice(segStart, i), '}');
          if (blockStack.length > 0) blockStack.pop();
          segStart = i + 1;
        }
        i++;
      }
      if (segStart < len) {
        bodyParts.push(s.slice(segStart));
      }
      return {
        namespaces,
        fontFaces,
        keyframes,
        body: bodyParts.join('').trim()
      };
    },

    /**
     * 统一 DOM 子树安全清洗入口（单一安全边界）。
     * - profile='chapter'：用于沙箱 iframe 内正文（保留 MathML/SVG 排版，剥离脚本/逃逸标签、on*、ping、formaction、action、srcdoc、javascript:/svg+xml）
     * - profile='footnote'（默认最严格）：用于宿主页注释弹窗（封禁全部媒体/表单/脚本/样式标签并替换为纯文本占位符，剥离全部元素属性）
     */
    sanitizeSubtree(root, profile = 'footnote') {
      if (!root || typeof root.querySelectorAll !== 'function') return root;
      const getLocalTag = (el) => {
        const raw = String(el?.localName || el?.tagName || '').toLowerCase();
        return raw.includes(':') ? raw.split(':').pop() : raw;
      };

      if (profile === 'chapter') {
        const CHAPTER_BLOCKED = new Set([
          'script', 'base', 'object', 'embed', 'iframe', 'frame', 'frameset',
          'applet', 'portal', 'form', 'foreignobject',
          'animate', 'set', 'animatetransform', 'animatemotion'
        ]);
        const cleanChapterElement = (el) => {
          const local = getLocalTag(el);
          if (CHAPTER_BLOCKED.has(local) || (local === 'meta' && typeof el.hasAttribute === 'function' && el.hasAttribute('http-equiv'))) {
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
        if (root.nodeType === 1) {
          if (!cleanChapterElement(root)) return root;
        }
        for (const el of Array.from(root.querySelectorAll('*'))) {
          cleanChapterElement(el);
        }
        return root;
      }

      const FOOTNOTE_MEDIA_PLACEHOLDERS = {
        img: '[插图]',
        picture: '[插图]',
        svg: '[插图]',
        math: '[公式]',
        video: '[媒体]',
        audio: '[媒体]'
      };
      const FOOTNOTE_BLOCKED_TAGS = new Set([
        'script', 'style', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed',
        'applet', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea',
        'select', 'option', 'img', 'picture', 'source', 'video', 'audio', 'track',
        'svg', 'math', 'canvas', 'marquee', 'portal', 'foreignobject',
        'title', 'xmp', 'noembed', 'noframes', 'plaintext', 'noscript'
      ]);
      const removedBlocked = new Set();
      const cleanFootnoteElement = (el) => {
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
          if (textNode && typeof el.replaceWith === 'function') {
            el.replaceWith(textNode);
          } else if (textNode && el.parentNode && typeof el.parentNode.replaceChild === 'function') {
            el.parentNode.replaceChild(textNode, el);
          } else {
            el.remove();
          }
          return;
        }
        Array.from(el.attributes || []).forEach((attr) => {
          el.removeAttribute(attr.name);
        });
      };
      if (root.nodeType === 1) cleanFootnoteElement(root);
      Array.from(root.querySelectorAll('*')).forEach(cleanFootnoteElement);
      return root;
    }
  };

  window.EpubSanitizer = EpubSanitizer;
})();
