/**
 * src/utils/utils.js
 * 共享工具函数 — 跨页面通用函数集合
 * 纯函数集合，不依赖扩展 API 与 DOM。
 */
(function () {
  'use strict';

const READING_SPEED_MIN_SAMPLED_PROGRESS = 0.01;
const READING_SPEED_MIN_SAMPLED_SECONDS = 120;
const READING_SPEED_MIN_UPM = 40;
const READING_SPEED_MAX_UPM = 1500;
const READING_SPEED_WINDOW_SIZE = 25;
const READING_SPEED_MIN_SAMPLE_UNITS = 40;
const READING_SPEED_MIN_SAMPLE_SECONDS = 3;
const READING_CONTENT_UNIT_VERSION = 1;
const CJK_CHAR_TEST_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NON_CJK_WORD_CHAR_PATTERN = /[\p{L}\p{N}\p{M}]/u;
const HTML5_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const REMOTE_URL_PATTERN = /^(?:(?:https?|ftp|wss?):|\/\/)/i;
const VALID_THEMES = new Set(['light', 'dark', 'sepia', 'green', 'custom']);
const VALID_LAYOUTS = new Set(['paginated', 'scrolled']);
const VALID_SPREADS = new Set(['auto', 'none']);
const VALID_FONT_FAMILIES = new Set([
  '',
  "'Noto Serif SC', 'Source Han Serif CN', serif",
  "'Noto Sans SC', 'Source Han Sans CN', sans-serif",
  "'LXGW WenKai', '楷体', KaiTi, serif",
  'serif',
  'sans-serif'
]);
const DEFAULT_CUSTOM_BG = '#ffffff';
const DEFAULT_CUSTOM_TEXT = '#333333';

function _normalizeNumber(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

const PREF_SCHEMA = Object.freeze({
  theme: {
    default: 'light',
    sanitize: (v) => (VALID_THEMES.has(v) ? v : 'light'),
    category: 'theme'
  },
  homeTheme: {
    default: null,
    sanitize: (v) => (v === 'light' || v === 'dark' ? v : null),
    category: 'home'
  },
  customBg: {
    default: DEFAULT_CUSTOM_BG,
    sanitize: (v) => Utils.normalizeHexColor(v) || DEFAULT_CUSTOM_BG,
    category: 'theme'
  },
  customText: {
    default: DEFAULT_CUSTOM_TEXT,
    sanitize: (v) => Utils.normalizeHexColor(v) || DEFAULT_CUSTOM_TEXT,
    category: 'theme'
  },
  fontFamily: {
    default: '',
    sanitize: (v) => (VALID_FONT_FAMILIES.has(v) ? v : ''),
    category: 'typography'
  },
  fontSize: {
    default: 18,
    sanitize: (v) => _normalizeNumber(v, 18, 12, 32),
    category: 'typography'
  },
  lineHeight: {
    default: 1.8,
    sanitize: (v) => _normalizeNumber(v, 1.8, 1.2, 3),
    category: 'typography'
  },
  paragraphIndent: {
    default: true,
    sanitize: (v) => (typeof v === 'boolean' ? v : true),
    category: 'typography'
  },
  layout: {
    default: 'paginated',
    sanitize: (v) => (VALID_LAYOUTS.has(v) ? v : 'paginated'),
    category: 'layout'
  },
  spread: {
    default: 'auto',
    sanitize: (v) => (VALID_SPREADS.has(v) ? v : 'auto'),
    category: 'spread'
  },
  homeView: {
    default: 'grid',
    sanitize: (v) => (v === 'list' ? 'list' : 'grid'),
    category: 'home'
  }
});

function normalizePreferences(prefs) {
  const source = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
  const out = { ...source };
  for (const [key, spec] of Object.entries(PREF_SCHEMA)) {
    out[key] = spec.sanitize(source[key]);
  }
  return out;
}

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

function _classifyReadingCodePoint(cp) {
  // 0 = other, 1 = CJK char, 2 = non-CJK word char, 3 = apostrophe (' or ’)
  if (cp < 0x80) {
    if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A)) return 2;
    if (cp === 0x27) return 3;
    return 0;
  }
  if (
    (cp >= 0x4E00 && cp <= 0x9FFF) ||
    (cp >= 0x3400 && cp <= 0x4DBF) ||
    (cp >= 0x3041 && cp <= 0x3096) ||
    (cp >= 0x30A1 && cp <= 0x30FA) ||
    (cp >= 0xAC00 && cp <= 0xD7A3)
  ) {
    return 1;
  }
  if (cp === 0x2019) return 3;
  if (
    (cp >= 0x2000 && cp <= 0x206F) ||
    (cp >= 0x3000 && cp <= 0x3004) ||
    (cp >= 0x3008 && cp <= 0x3020) ||
    cp === 0x3030 ||
    (cp >= 0xFF01 && cp <= 0xFF0F) ||
    (cp >= 0xFF1A && cp <= 0xFF20) ||
    (cp >= 0xFF3B && cp <= 0xFF40) ||
    (cp >= 0xFF5B && cp <= 0xFF65)
  ) {
    return 0;
  }
  const ch = String.fromCodePoint(cp);
  if (CJK_CHAR_TEST_PATTERN.test(ch)) return 1;
  if (NON_CJK_WORD_CHAR_PATTERN.test(ch)) return 2;
  return 0;
}

const Utils = {

  /**
   * HTML 实体转义，防止将用户内容插入 innerHTML 时产生 XSS。
   * 严格转义 &, <, >, ", ' 五种 HTML 元字符。
   *
   * @param {*} text
   * @returns {string}
   */
  escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  /**
   * 将 Unix 时间戳格式化为相对时间字符串（中文）。
   * 7 天内显示相对时间，否则显示本地日期。
   *
   * @param {number} timestamp  - Unix ms 时间戳
   * @param {string} [fallback] - 时间戳为空时的返回值，默认 '未知时间'
   * @returns {string}
   */
  formatDate(timestamp, fallback = '未知时间') {
    const num = Number(timestamp);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    const diff = Date.now() - num;
    if (diff < 0) return new Date(num).toLocaleDateString('zh-CN');
    if (diff < 60_000)       return '刚刚';
    if (diff < 3_600_000)    return Math.floor(diff / 60_000)    + ' 分钟前';
    if (diff < 86_400_000)   return Math.floor(diff / 3_600_000) + ' 小时前';
    if (diff < 604_800_000)  return Math.floor(diff / 86_400_000) + ' 天前';
    return new Date(num).toLocaleDateString('zh-CN');
  },

  /**
   * 将 Unix 时间戳格式化为绝对日期与分钟时间。
   *
   * @param {number} timestamp Unix ms 时间戳
   * @param {string} [fallback] 时间戳为空时的返回值
   * @returns {string}
   */
  formatDateTime(timestamp, fallback = '') {
    const num = Number(timestamp);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    const date = new Date(num);
    return date.toLocaleDateString('zh-CN') + ' ' +
      date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  },

  /**
   * 将秒数格式化为可读时长字符串（中文）。
   * 不足 1 分钟显示秒，不足 1 小时显示分钟，否则显示小时+分钟。
   *
   * @param {number} seconds
   * @returns {string}
   */
  formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '0秒';
    const s = Math.max(0, Math.floor(seconds));
    if (s < 60)   return `${s}秒`;
    const mins = Math.floor(s / 60);
    if (mins < 60) return `${mins}分钟`;
    const hrs = Math.floor(mins / 60);
    const m   = mins % 60;
    return m > 0 ? `${hrs}小时${m}分` : `${hrs}小时`;
  },

  /**
   * 将分钟数格式化为可读时长字符串（中文）。
   * 供 ETA 估算使用。
   *
   * @param {number} minutes
   * @returns {string}
   */
  formatMinutes(minutes) {
    if (!Number.isFinite(minutes) || minutes <= 0) return '0分钟';
    const m = Math.round(minutes);
    if (m < 60) return `${m}分钟`;
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem > 0 ? `${h}小时${rem}分钟` : `${h}小时`;
  },

  /**
   * 执行持久化写入并统一收口同步异常与 Promise 拒绝。
   *
   * @param {Function} writer
   * @param {string} warningLabel
   * @returns {Promise<*>}
   */
  safeWrite(writer, warningLabel) {
    try {
      return Promise.resolve(writer()).catch((error) => {
        console.warn(warningLabel, error);
      });
    } catch (error) {
      console.warn(warningLabel, error);
      return Promise.resolve();
    }
  },

  /**
   * 验证并标准化 CSS 颜色值，防止 CSS 注入。
   *
   * @param {string} colorStr
   * @returns {string} 合法的十六进制颜色值或 'transparent'，无效/空值返回默认值 '#ffeb3b'
   */
  sanitizeColor(colorStr) {
    if (typeof colorStr !== 'string') return '#ffeb3b';
    const trimmed = colorStr.trim();
    if (!trimmed) return '#ffeb3b';
    if (trimmed === 'transparent') return 'transparent';
    return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)
      ? trimmed
      : '#ffeb3b';
  },

  /**
   * 将高亮颜色归一化为可见颜色；透明、缺失或非法值回退为默认黄色。
   *
   * @param {string} color
   * @returns {string}
   */
  resolveDisplayColor(color) {
    const safeColor = Utils.sanitizeColor(color);
    return safeColor && safeColor !== 'transparent' ? safeColor : '#ffeb3b';
  },

  /**
   * 将任意进度输入归一化为 0-100 的有限数字。
   * 用于从 storage 读取进度后进入 UI 文本或 CSS 自定义属性前的安全边界。
   *
   * @param {*} value
   * @returns {number}
   */
  normalizePercent(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 0;
    return Math.min(100, Math.max(0, num));
  },

  /**
   * 统计混合语言正文的阅读单位。
   * 中日韩字符逐字计数，连续的其他语言字母或数字按一个词计数。
   * 空白与标点不计入。
   *
   * @param {*} text
   * @returns {number}
   */
  countReadingUnits(text) {
    const value = String(text ?? '');
    const len = value.length;
    if (!len) return 0;

    let count = 0;
    let inWord = false;
    for (let i = 0; i < len;) {
      const cp = value.codePointAt(i);
      const step = cp > 0xFFFF ? 2 : 1;
      const cls = _classifyReadingCodePoint(cp);
      if (cls === 1) {
        count++;
        inWord = false;
      } else if (cls === 2) {
        if (!inWord) {
          count++;
          inWord = true;
        }
      } else if (cls === 3) {
        if (inWord && i + step < len) {
          const nextCp = value.codePointAt(i + step);
          inWord = _classifyReadingCodePoint(nextCp) === 2;
        } else {
          inWord = false;
        }
      } else {
        inWord = false;
      }
      i += step;
    }
    return count;
  },

  /**
   * 清洗并裁剪局部翻页测速样本窗口（每条 { units, seconds }，保留最近 25 条合理样本）。
   *
   * @param {Array} rawSamples
   * @returns {Array<{ units: number, seconds: number }>}
   */
  sanitizeSpeedSamples(rawSamples) {
    if (!Array.isArray(rawSamples) || rawSamples.length === 0) return [];
    const cleaned = [];
    for (const item of rawSamples) {
      if (!item || typeof item !== 'object') continue;
      const units = Number(item.units);
      const seconds = Number(item.seconds);
      if (
        !Number.isFinite(units) || units < READING_SPEED_MIN_SAMPLE_UNITS ||
        !Number.isFinite(seconds) || seconds < READING_SPEED_MIN_SAMPLE_SECONDS
      ) {
        continue;
      }
      const upm = (units * 60) / seconds;
      if (!Number.isFinite(upm) || upm < READING_SPEED_MIN_UPM || upm > READING_SPEED_MAX_UPM) {
        continue;
      }
      cleaned.push({
        units: Math.round(units),
        seconds: Math.round(seconds * 10) / 10
      });
    }
    return cleaned.slice(-READING_SPEED_WINDOW_SIZE);
  },

  /**
   * 从滑动窗口样本计算稳健阅读速度（字/分钟）：
   * 1-2 条取均值，3-4 条取中位数，>=5 条取 10% 截尾均值。
   *
   * @param {Array} rawSamples
   * @returns {number|null}
   */
  computeWindowSpeed(rawSamples) {
    const samples = Utils.sanitizeSpeedSamples(rawSamples);
    if (samples.length === 0) return null;
    const upms = samples
      .map((s) => (s.units * 60) / s.seconds)
      .sort((a, b) => a - b);
    const n = upms.length;
    let avg;
    if (n <= 2) {
      avg = upms.reduce((acc, v) => acc + v, 0) / n;
    } else if (n <= 4) {
      const mid = Math.floor(n / 2);
      avg = n % 2 === 1 ? upms[mid] : (upms[mid - 1] + upms[mid]) / 2;
    } else {
      const trim = Math.max(1, Math.floor(n * 0.1));
      const core = upms.slice(trim, n - trim);
      avg = core.reduce((acc, v) => acc + v, 0) / core.length;
    }
    return Math.min(READING_SPEED_MAX_UPM, Math.max(READING_SPEED_MIN_UPM, Math.round(avg)));
  },

  /**
   * 将局部翻页滑动窗口（优先）或历史进度速度换算为混合语言阅读单位/分钟。
   * 返回 { unitsPerMinute, isEstimating, source }。
   *
   * @param {object|null} cachedSpeed
   * @param {string} [contentStatus]
   */
  estimateReadingSpeed(cachedSpeed, contentStatus = '') {
    const windowUpm = cachedSpeed && Array.isArray(cachedSpeed.samples)
      ? Utils.computeWindowSpeed(cachedSpeed.samples)
      : null;
    if (windowUpm !== null) {
      return {
        unitsPerMinute: windowUpm,
        isEstimating: false,
        source: 'window'
      };
    }

    if (contentStatus === 'failed') {
      return { unitsPerMinute: null, isEstimating: false, source: 'unavailable' };
    }

    const hasCurrentCount = cachedSpeed &&
      cachedSpeed.contentUnitVersion === READING_CONTENT_UNIT_VERSION &&
      Number.isFinite(cachedSpeed.contentUnitCount);
    if (!hasCurrentCount) {
      return { unitsPerMinute: null, isEstimating: true, source: 'insufficient' };
    }
    if (cachedSpeed.contentUnitCount <= 0) {
      return { unitsPerMinute: null, isEstimating: false, source: 'unavailable' };
    }
    if (
      cachedSpeed.sampledProgress > READING_SPEED_MIN_SAMPLED_PROGRESS &&
      cachedSpeed.sampledSeconds > READING_SPEED_MIN_SAMPLED_SECONDS
    ) {
      const legacyUpm = Math.round(
        (cachedSpeed.contentUnitCount * cachedSpeed.sampledProgress * 60) /
        cachedSpeed.sampledSeconds
      );
      if (legacyUpm >= READING_SPEED_MIN_UPM && legacyUpm <= READING_SPEED_MAX_UPM) {
        return {
          unitsPerMinute: legacyUpm,
          isEstimating: false,
          source: 'history'
        };
      }
    }
    return { unitsPerMinute: null, isEstimating: true, source: 'insufficient' };
  },

  /**
   * 统一 ETA 估算逻辑。
   * 返回 { minutes, isEstimating, source }
   */
  estimateRemainingMinutes({ remainingProgress, cachedSpeed, session }) {
    if (!Number.isFinite(remainingProgress) || remainingProgress <= 0) {
      return { minutes: 0, isEstimating: false, source: 'done' };
    }

    const windowUpm = cachedSpeed && Array.isArray(cachedSpeed.samples)
      ? Utils.computeWindowSpeed(cachedSpeed.samples)
      : null;
    if (
      windowUpm !== null &&
      cachedSpeed.contentUnitVersion === READING_CONTENT_UNIT_VERSION &&
      Number.isFinite(cachedSpeed.contentUnitCount) &&
      cachedSpeed.contentUnitCount > 0
    ) {
      const remainingUnits = cachedSpeed.contentUnitCount * remainingProgress;
      return {
        minutes: Math.max(0, Math.round(remainingUnits / windowUpm)),
        isEstimating: false,
        source: 'window'
      };
    }

    if (
      cachedSpeed &&
      cachedSpeed.sampledProgress > READING_SPEED_MIN_SAMPLED_PROGRESS &&
      cachedSpeed.sampledSeconds > READING_SPEED_MIN_SAMPLED_SECONDS
    ) {
      const secsPerUnit = cachedSpeed.sampledSeconds / cachedSpeed.sampledProgress;
      return {
        minutes: Math.max(0, Math.round((secsPerUnit * remainingProgress) / 60)),
        isEstimating: false,
        source: 'history'
      };
    }

    if (session && Number.isFinite(session.startProgress) && Number.isFinite(session.lastProgress)) {
      const sessionDeltaProgress = session.lastProgress - session.startProgress;
      const sessionDeltaSeconds = Number(session.deltaSeconds) || 0;
      if (sessionDeltaProgress > 0.003 && sessionDeltaSeconds > 30) {
        const secsPerUnit = sessionDeltaSeconds / sessionDeltaProgress;
        return {
          minutes: Math.max(0, Math.round((secsPerUnit * remainingProgress) / 60)),
          isEstimating: false,
          source: 'session'
        };
      }
    }

    return { minutes: null, isEstimating: true, source: 'insufficient' };
  },

  /**
   * 安全释放挂载在 DOM 节点 dataset 上的 Blob ObjectURL，防止内存泄漏。
   * @param {HTMLElement|null} element
   * @param {string} [attrName] dataset 属性名，默认为 coverUrl
   */
  releaseElementCoverUrl(element, attrName = 'coverUrl') {
    const objectUrl = element?.dataset?.[attrName];
    if (!objectUrl) return;
    delete element.dataset[attrName];
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objectUrl);
    }
  },

  /**
   * 格式化删除单本书籍的确认提示文案。
   * @param {string} [label]
   * @returns {string}
   */
  formatRemoveBookConfirm(label) {
    return `确定要移除《${label || '未命名书籍'}》吗？将永久删除该书的阅读进度、时长、笔记标注、书签、封面与本地文件缓存（不可恢复，建议先导出笔记）。`;
  },

  /**
   * 格式化清空书架的确认提示文案。
   * @returns {string}
   */
  formatClearShelfConfirm() {
    return '确定要清空书架吗？所有书籍的阅读进度、时长、笔记标注、书签、封面与本地文件缓存将被永久删除（不可恢复，建议先导出笔记）。';
  },

  /**
   * 判断目标元素或当前活动元素是否处于可编辑控件中，用于快捷键焦点抑制。
   * @param {Element|null} [target]
   * @param {Element|null} [activeElement]
   * @returns {boolean}
   */
  isEditableTarget(target, activeElement = null) {
    const el = target || activeElement || (typeof document !== 'undefined' ? document.activeElement : null);
    if (!el) return false;
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
    return !!el.isContentEditable;
  },

  /**
   * 共享列表渲染原语：使用 DocumentFragment 批量挂载并统一处理空态。
   */
  renderList(container, items, renderItem, emptyCfg = null) {
    if (!container) return;
    container.innerHTML = '';
    const list = Array.isArray(items) ? items : [];
    if (emptyCfg?.emptyEl) {
      emptyCfg.emptyEl.classList.toggle(emptyCfg.showClass || 'show', list.length === 0);
    }
    if (list.length === 0) {
      if (emptyCfg?.fallbackText && typeof document !== 'undefined') {
        const empty = document.createElement('div');
        empty.className = emptyCfg.fallbackClass || 'empty-state-inline';
        empty.textContent = emptyCfg.fallbackText;
        container.appendChild(empty);
      }
      return;
    }
    const frag = typeof document !== 'undefined' && typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null;
    for (let i = 0; i < list.length; i++) {
      const node = renderItem(list[i], i);
      if (node) (frag || container).appendChild(node);
    }
    if (frag) container.appendChild(frag);
  },

  /**
   * 共享事件委托原语，返回解绑函数并支持 AbortSignal。
   */
  delegate(root, eventType, selector, handler, options) {
    if (!root || typeof root.addEventListener !== 'function') return () => {};
    const listener = (e) => {
      const target = e?.target && typeof e.target.closest === 'function'
        ? e.target.closest(selector)
        : null;
      if (target && (typeof root.contains !== 'function' || root.contains(target))) {
        handler(e, target);
      }
    };
    root.addEventListener(eventType, listener, options);
    return () => root.removeEventListener(eventType, listener, options);
  },

  /**
   * 回退 text/html 解析前，将非 Void 自闭合标签（如 <title/>、<a id="fn1"/>、<content/>）展开为显式闭合标签，避免吞噬后续正文。
   * 使用 O(N) 线性状态机扫描，杜绝嵌套量词正则 ReDoS 并正确跳过注释/CDATA/原始文本标签与引号属性。
   * @param {string} raw
   * @returns {string}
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

      // 扫描至标签结束 `>`，正确跳过单双引号属性值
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

      // 检查是否为自闭合 `/>`（且 `/` 之前不是无引号属性的一部分）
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

  /**
   * 将 3/6 位十六进制颜色归一化为小写 6 位形式，非法输入返回 null。
   * @param {*} input
   * @returns {string|null}
   */
  normalizeHexColor(input) {
    if (typeof input !== 'string') return null;
    const val = input.trim();
    if (!/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(val)) return null;
    if (val.length === 4) {
      return '#' + val.slice(1).split('').map((ch) => ch + ch).join('').toLowerCase();
    }
    return val.toLowerCase();
  },

  /**
   * 判断资源引用是否为会触发网络请求的远程 URL（含协议相对 //）。
   * 单斜杠 ZIP 根路径（/OEBPS/...）、相对路径、blob:、data:、#fragment 均返回 false。
   *
   * @param {*} rawUrl
   * @returns {boolean}
   */
  isRemoteResourceUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    return REMOTE_URL_PATTERN.test(trimmed);
  },

  /**
   * 剥离作者 CSS 中的远程子资源声明（@import、@font-face 远程源、普通 url(...) 降级为 none），
   * 保留注释、local() 系统字体、data: 与 blob: 本地资源。
   *
   * @param {*} cssText
   * @returns {string}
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
        return Utils.isRemoteResourceUrl(target) ? '' : full;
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
            if (Utils.isRemoteResourceUrl(ref)) containsRemote = true;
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
      return Utils.isRemoteResourceUrl(ref) ? 'none' : full;
    });

    result = Utils._stripRemoteImageSetCalls(result);

    return result.replace(/\/\*__REMOTE_CSS_CMT_(\d+)__\*\//g, (_, idxStr) => comments[Number(idxStr)] || '');
  },

  /**
   * 括号计数扫描 (-webkit-)?image-set(...)，防止嵌套 url(...) 导致正则提前截断漏放远程源。
   * @param {string} cssText
   * @returns {string}
   */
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
        if (Utils.isRemoteResourceUrl(ref)) {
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
   * @param {*} cssText
   * @returns {string}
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
        out += ch;
        if (ch === '\\' && next !== undefined) {
          out += next;
          i++;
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

  /**
   * 作者样式表统一净化入口：移除 @charset / CDATA / !important、配平大括号并剥离远程资源。
   * @param {*} cssText
   * @returns {string}
   */
  sanitizeAuthorCss(cssText) {
    if (!cssText) return '';
    const cleaned = this.balanceCssBraces(
      String(cssText)
        .replace(/@charset\s+[^;]+;/gi, '')
        .replace(/<!\[CDATA\[|\]\]>/g, '')
        .replace(/\s*!important\b/gi, '')
    );
    return this.stripRemoteCssResources(cleaned);
  },

  PREF_SCHEMA,
  normalizePreferences,

  normalizePath(rawHref) {
    let clean = String(rawHref || '').trim().split('#')[0].split('?')[0].replace(/\\/g, '/');
    try { clean = decodeURIComponent(clean); } catch (_) { /* keep raw */ }
    const parts = [];
    for (const seg of clean.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return parts.join('/');
  },

  isTocHrefMatch(itemHref, currentHref) {
    if (!itemHref || !currentHref) return false;
    const normItem = Utils.normalizePath(itemHref);
    const normCur = Utils.normalizePath(currentHref);
    if (!normItem || !normCur) return false;
    return normItem === normCur || normCur.endsWith('/' + normItem) || normItem.endsWith('/' + normCur);
  },

  findTocItem(toc, currentHref) {
    if (!Array.isArray(toc) || !currentHref) return null;
    const curStr = String(currentHref);
    const hashIdx = curStr.indexOf('#');
    const curFrag = hashIdx >= 0 ? curStr.slice(hashIdx + 1) : '';
    let baseMatch = null;
    const walk = (items) => {
      for (const item of (items || [])) {
        if (item && item.href && Utils.isTocHrefMatch(item.href, curStr)) {
          const itemHash = String(item.href).indexOf('#');
          const itemFrag = itemHash >= 0 ? String(item.href).slice(itemHash + 1) : '';
          if (curFrag && itemFrag === curFrag) return item;
          if (!baseMatch) baseMatch = item;
        }
        if (item && Array.isArray(item.subitems) && item.subitems.length > 0) {
          const found = walk(item.subitems);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(toc) || baseMatch;
  },

  getTocItemLabel(item) {
    if (!item) return '';
    return String(item.label || '').replace(/\s+/g, ' ').trim();
  },

  safeNavigate(navigateFn, renderer, target, tag = 'Reader') {
    const fn = typeof navigateFn === 'function'
      ? navigateFn
      : (t) => renderer?.display?.(t);
    if (typeof fn !== 'function') return Promise.resolve();
    try {
      return Promise.resolve(fn(target)).catch((err) => {
        console.warn(`[${tag}] navigate failed:`, target, err);
      });
    } catch (err) {
      console.warn(`[${tag}] navigate failed:`, target, err);
      return Promise.resolve();
    }
  },

  safeSetTimeout(fn, ms) {
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      return window.setTimeout(fn, ms);
    }
    if (typeof setTimeout === 'function') return setTimeout(fn, ms);
    return null;
  },

  safeClearTimeout(id) {
    if (id === null || id === undefined) return;
    if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
      window.clearTimeout(id);
    } else if (typeof clearTimeout === 'function') {
      clearTimeout(id);
    }
  },

  /**
   * 为书架卡片/弹窗条目创建封面 <img> 并托管临时 Blob URL，在加载完成或出错后自动释放。
   * @param {HTMLElement} hostEl  承载 data-cover-url 的宿主元素
   * @param {Blob} coverBlob
   * @returns {HTMLImageElement}
   */
  createCoverImg(hostEl, coverBlob) {
    this.releaseElementCoverUrl(hostEl);
    const objectUrl = URL.createObjectURL(coverBlob);
    if (hostEl && hostEl.dataset) hostEl.dataset.coverUrl = objectUrl;
    const img = document.createElement('img');
    img.className = 'cover-img';
    img.alt = 'Cover';
    img.addEventListener('error', () => {
      if (hostEl?.dataset?.coverUrl === objectUrl) {
        this.releaseElementCoverUrl(hostEl);
      } else {
        this.releaseCoverObjectUrl(objectUrl);
      }
    }, { once: true });
    img.src = objectUrl;
    return img;
  },

  createLazyCoverObserver(onVisible, options = {}) {
    if (typeof IntersectionObserver !== 'function' || typeof onVisible !== 'function') return null;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        onVisible(entry.target, observer);
      }
    }, options);
    return observer;
  },

  releaseCoverObjectUrl(url) {
    if (typeof url === 'string' && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
    }
  },

  /**
   * 统一 DOM 子树安全清洗入口（单一安全边界）。
   * - profile='chapter'：用于沙箱 iframe 内正文（保留 MathML/SVG 排版，剥离脚本/逃逸标签、on*、ping、target、javascript: 协议）
   * - profile='footnote'（默认最严格）：用于宿主页注释弹窗（封禁全部媒体/表单/脚本/样式标签并替换为纯文本占位符，剥离全部元素属性）
   * @param {Document|DocumentFragment|Element} root
   * @param {'chapter'|'footnote'} [profile='footnote']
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
  },

  /**
   * 统一非阻塞 Toast 提示（自动复用容器、按时长自动销毁）
   * @param {string} message
   * @param {'info'|'success'|'warn'|'error'} [type='info']
   * @param {number} [durationMs=2600]
   */
  showToast(message, type = 'info', durationMs = 2600) {
    const text = String(message ?? '').trim();
    if (!text || typeof document === 'undefined' || !document.body) return null;
    const safeType = (type === 'success' || type === 'warn' || type === 'error') ? type : 'info';
    let container = typeof document.getElementById === 'function'
      ? document.getElementById('app-toast-container')
      : null;
    if (!container) {
      container = document.createElement('div');
      container.id = 'app-toast-container';
      container.className = 'app-toast-container';
      if (typeof container.setAttribute === 'function') {
        container.setAttribute('role', 'status');
        container.setAttribute('aria-live', 'polite');
      }
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `app-toast app-toast--${safeType}`;
    toast.textContent = text;
    container.appendChild(toast);

    const ttl = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 2600;
    this.safeSetTimeout(() => {
      if (toast.classList && typeof toast.classList.add === 'function') {
        toast.classList.add('is-leaving');
      }
      this.safeSetTimeout(() => {
        if (typeof toast.remove === 'function') toast.remove();
        else if (toast.parentNode && typeof toast.parentNode.removeChild === 'function') {
          toast.parentNode.removeChild(toast);
        }
      }, 220);
    }, ttl);
    return toast;
  }
};

window.Utils = Utils;
})();
