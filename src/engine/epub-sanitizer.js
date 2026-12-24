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

      result = result.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, (full, u1, u2, u3) => {
        const ref = (u1 || u2 || u3 || '').trim();
        return EpubSanitizer.isRemoteResourceUrl(ref) ? 'none' : full;
      });

      result = EpubSanitizer._stripRemoteImageSetCalls(result);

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
            if (ch === '\\' && i + 1 < s.length) {
              i += 2;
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
        let changed = false;
        const cleanedInner = inner.replace(/(?:"([^"]*)"|'([^']*)')/g, (quoted, q1, q2) => {
          const ref = (q1 !== undefined ? q1 : q2).trim();
          if (EpubSanitizer.isRemoteResourceUrl(ref)) {
            changed = true;
            return 'url("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")';
          }
          return quoted;
        });
        out += s.slice(cursor, innerStart) + (changed ? cleanedInner : inner) + (depth === 0 ? ')' : '');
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
            if (name.startsWith('on') || name === 'ping' || name === 'formaction' || name === 'action' || name === 'srcdoc') {
              el.removeAttribute(attr.name);
            } else if (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'poster') {
              const compactVal = String(attr.value || '').replace(/[\u0000-\u0020]+/g, '');
              if (/^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)/i.test(compactVal)) {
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
  if (typeof window.Utils === 'object' && window.Utils) {
    Object.assign(window.Utils, EpubSanitizer);
  }
})();
