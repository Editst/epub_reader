/**
 * src/utils/utils.js
 * 共享工具模块 — 跨页面通用能力集合（无构建单文件内按三段职责分区）：
 *   1. 纯算法、安全校验、偏好 Schema 与规范色板
 *   2. 混合语言字词统计、滑动窗口测速与 ETA 引擎
 *   3. 跨页面 DOM 列表/委托、封面托管与界面辅助
 */
(function () {
  'use strict';

const READING_SPEED_MIN_UPM = 40;
const READING_SPEED_MAX_UPM = 1500;
const READING_SPEED_WINDOW_SIZE = 25;
const READING_SPEED_MIN_SAMPLE_UNITS = 40;
const READING_SPEED_MIN_SAMPLE_SECONDS = 3;
const READING_CONTENT_UNIT_VERSION = 1;
const CJK_CHAR_TEST_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NON_CJK_WORD_CHAR_PATTERN = /[\p{L}\p{N}\p{M}]/u;
const VALID_THEMES = new Set(['light', 'dark', 'sepia', 'green', 'custom']);
const VALID_LAYOUTS = new Set(['paginated', 'scrolled']);
const VALID_SPREADS = new Set(['auto', 'none']);
const VALID_READING_WIDTHS = new Set(['narrow', 'medium', 'wide']);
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
const UI_THEME_CACHE_KEY = 'epub_ui_theme_cache';
const HTML_ESCAPE_MAP = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });
const HIGHLIGHT_PALETTE = Object.freeze({
  yellow: '#ffeb3b',
  green: '#a5d6a7',
  blue: '#90caf9',
  red: '#ef9a9a',
  note: 'transparent'
});
const HIGHLIGHT_COLOR_ALIASES = Object.freeze({
  '#ffeb3b': '#ffeb3b',
  '#a5d6a7': '#a5d6a7',
  '#8bc34a': '#a5d6a7',
  '#4caf50': '#a5d6a7',
  '#90caf9': '#90caf9',
  '#81d4fa': '#90caf9',
  '#64b5f6': '#90caf9',
  '#3b82f6': '#90caf9',
  '#ef9a9a': '#ef9a9a',
  '#f48fb1': '#ef9a9a',
  '#ff8a80': '#ef9a9a',
  '#e94560': '#ef9a9a',
  transparent: 'transparent'
});

function _normalizeNumber(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

const PREF_SCHEMA = Object.freeze({
  theme:           { default: 'light',            sanitize: (v) => (VALID_THEMES.has(v) ? v : 'light'),                category: 'theme' },
  homeTheme:       { default: null,               sanitize: (v) => (v === 'light' || v === 'dark' ? v : null),         category: 'home' },
  customBg:        { default: DEFAULT_CUSTOM_BG,  sanitize: (v) => Utils.normalizeHexColor(v) || DEFAULT_CUSTOM_BG,    category: 'theme' },
  customText:      { default: DEFAULT_CUSTOM_TEXT, sanitize: (v) => Utils.normalizeHexColor(v) || DEFAULT_CUSTOM_TEXT, category: 'theme' },
  fontFamily:      { default: '',                 sanitize: (v) => (VALID_FONT_FAMILIES.has(v) ? v : ''),              category: 'typography' },
  fontSize:        { default: 18,                 sanitize: (v) => _normalizeNumber(v, 18, 12, 32),                    category: 'typography' },
  lineHeight:      { default: 1.8,                sanitize: (v) => _normalizeNumber(v, 1.8, 1.2, 3),                   category: 'typography' },
  paragraphIndent: { default: true,               sanitize: (v) => (typeof v === 'boolean' ? v : true),                category: 'typography' },
  readingWidth:    { default: 'medium',           sanitize: (v) => (VALID_READING_WIDTHS.has(v) ? v : 'medium'),       category: 'typography' },
  layout:          { default: 'paginated',        sanitize: (v) => (VALID_LAYOUTS.has(v) ? v : 'paginated'),           category: 'layout' },
  spread:          { default: 'auto',             sanitize: (v) => (VALID_SPREADS.has(v) ? v : 'auto'),                category: 'spread' },
  homeView:        { default: 'grid',             sanitize: (v) => (v === 'list' ? 'list' : 'grid'),                   category: 'home' }
});

function normalizePreferences(prefs) {
  const source = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
  const out = {};
  for (const [key, spec] of Object.entries(PREF_SCHEMA)) {
    out[key] = spec.sanitize(source[key]);
  }
  return out;
}

function resolveHomeTheme(prefs) {
  if (prefs?.homeTheme === 'dark' || prefs?.homeTheme === 'light') return prefs.homeTheme;
  return prefs?.theme === 'dark' ? 'dark' : 'light';
}

function _applyDocumentUiTheme(theme) {
  if (theme !== 'light' && theme !== 'dark') return null;
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (root) {
    if (root.dataset) root.dataset.theme = theme;
    if (typeof root.setAttribute === 'function') root.setAttribute('data-theme', theme);
  }
  return theme;
}

// 0 = 分隔/标点, 1 = CJK单字, 2 = 西文词字符, 3 = 词内连接符 (' / ’ / -), 4 = 小数点 (.)
const ASCII_CLASS_TABLE = new Uint8Array(128);
for (let c = 0x30; c <= 0x39; c++) ASCII_CLASS_TABLE[c] = 2; // 0-9
for (let c = 0x41; c <= 0x5A; c++) ASCII_CLASS_TABLE[c] = 2; // A-Z
for (let c = 0x61; c <= 0x7A; c++) ASCII_CLASS_TABLE[c] = 2; // a-z
ASCII_CLASS_TABLE[0x27] = 3; // '
ASCII_CLASS_TABLE[0x2D] = 3; // -
ASCII_CLASS_TABLE[0x2E] = 4; // .

function _classifyNonAsciiCodePoint(cp) {
  if (cp >= 0x4E00 && cp <= 0x9FFF) return 1;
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
    return cp === 0x2019 ? 3 : 0;
  }
  if (
    (cp >= 0x3400 && cp <= 0x4DBF) ||
    (cp >= 0x3041 && cp <= 0x3096) ||
    (cp >= 0x30A1 && cp <= 0x30FA) ||
    (cp >= 0xAC00 && cp <= 0xD7A3)
  ) {
    return 1;
  }
  if (
    (cp >= 0x00C0 && cp <= 0x024F && cp !== 0x00D7 && cp !== 0x00F7) ||
    (cp >= 0x0400 && cp <= 0x04FF && cp !== 0x0482 && (cp < 0x0483 || cp > 0x0489)) ||
    (cp >= 0x1E00 && cp <= 0x1EFF)
  ) {
    return 2;
  }
  const ch = String.fromCodePoint(cp);
  if (CJK_CHAR_TEST_PATTERN.test(ch)) return 1;
  if (NON_CJK_WORD_CHAR_PATTERN.test(ch)) return 2;
  return 0;
}

function _classifyReadingCodePoint(cp) {
  return cp < 0x80 ? ASCII_CLASS_TABLE[cp] : _classifyNonAsciiCodePoint(cp);
}

const Utils = {
  // ── 1. 纯算法与色板（格式化、安全校验、色板归一化、串行队列） ──────────────

  /**
   * HTML 实体转义，防止将用户内容插入 innerHTML 时产生 XSS。
   * 严格转义 &, <, >, ", ' 五种 HTML 元字符。
   *
   * @param {*} text
   * @returns {string}
   */
  escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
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
   * 格式化 ETA 分钟数（>=60 展示 X小时Y分钟）。
   * @param {number} minutes
   * @returns {string}
   */
  formatDuration(seconds, asMinutes = false) {
    if (asMinutes) {
      if (!Number.isFinite(seconds) || seconds <= 0) return '0分钟';
      const m = Math.round(seconds);
      if (m < 60) return `${m}分钟`;
      const h = Math.floor(m / 60);
      const rem = m % 60;
      return rem > 0 ? `${h}小时${rem}分钟` : `${h}小时`;
    }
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
   * 验证并标准化 CSS 颜色值，防止 CSS 注入。
   *
   * @param {string} colorStr
   * @returns {string} 合法的十六进制颜色值或 'transparent'，无效/空值返回默认值 '#ffeb3b'
   */
  sanitizeColor(colorStr) {
    if (typeof colorStr !== 'string') return '#ffeb3b';
    const trimmed = colorStr.trim();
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

  HIGHLIGHT_PALETTE,

  /**
   * 将历史/规范高亮色归一化至 4 色规范色板或 'transparent'；其余色回退规范黄。
   * 仅用于渲染分桶、UI 徽章与按钮选中态比色，不触碰存储数据。
   *
   * @param {*} color
   * @returns {string}
   */
  normalizeHighlightColor(color) {
    if (typeof color !== 'string') return HIGHLIGHT_PALETTE.yellow;
    const lower = color.trim().toLowerCase();
    return HIGHLIGHT_COLOR_ALIASES[lower] || HIGHLIGHT_PALETTE.yellow;
  },

  /**
   * 创建 FIFO 串行异步任务队列：单任务同步/异步抛错透传给调用方并触发可选 onError，但不中断后续任务。
   *
   * @param {{ onError?: (err: unknown) => void }} [options]
   * @returns {{ enqueue: <T>(fn: () => T | Promise<T>) => Promise<T> }}
   */
  createSerialQueue({ onError } = {}) {
    let tail = Promise.resolve();
    const handleError = typeof onError === 'function' ? onError : null;
    return {
      enqueue(fn) {
        const next = tail.then(() => fn());
        tail = next.catch((err) => {
          if (handleError) handleError(err);
        });
        return next;
      }
    };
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

  // ── 2. 测速引擎（混合语言字词统计、滑动窗口测速与 ETA 估算） ───────────────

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
      const code = value.charCodeAt(i);
      // 极热快路径 1：CJK 基本汉字（0x4E00..0x9FFF）直接计数免查表与函数调用
      if (code >= 0x4E00 && code <= 0x9FFF) {
        count++;
        inWord = false;
        i++;
        continue;
      }
      // 极热快路径 2：ASCII 直接查静态表
      if (code < 0x80) {
        const cls = ASCII_CLASS_TABLE[code];
        if (cls === 0) {
          inWord = false;
        } else if (cls === 2) {
          if (!inWord) {
            count++;
            inWord = true;
          }
        } else if (inWord && i + 1 < len) {
          const nextCp = value.codePointAt(i + 1);
          if (cls === 4) {
            const prevCode = i > 0 ? value.charCodeAt(i - 1) : 0;
            inWord = (prevCode >= 0x30 && prevCode <= 0x39) && (nextCp >= 0x30 && nextCp <= 0x39);
          } else {
            inWord = _classifyReadingCodePoint(nextCp) === 2;
          }
        } else {
          inWord = false;
        }
        i++;
        continue;
      }
      let cp = code;
      let step = 1;
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
        const nextCode = value.charCodeAt(i + 1);
        if (nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
          cp = ((code - 0xD800) << 10) + (nextCode - 0xDC00) + 0x10000;
          step = 2;
        }
      }
      const cls = _classifyNonAsciiCodePoint(cp);
      if (cls === 1) {
        count++;
        inWord = false;
      } else if (cls === 0) {
        inWord = false;
      } else if (cls === 2) {
        if (!inWord) {
          count++;
          inWord = true;
        }
      } else if (inWord && i + step < len) {
        inWord = _classifyReadingCodePoint(value.codePointAt(i + step)) === 2;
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
      const sample = {
        units: Math.round(units),
        seconds: Math.round(seconds * 10) / 10
      };
      if (Number.isFinite(item.ts) && item.ts > 0) {
        sample.ts = Math.floor(item.ts);
      }
      cleaned.push(sample);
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
   * 将局部翻页滑动窗口换算为混合语言阅读单位/分钟。
   * 返回 { unitsPerMinute, isEstimating, source }。
   *
   * @param {object|null} cachedSpeed
   * @param {string} [contentStatus]
   */
  estimateReadingSpeed(cachedSpeed, contentStatus = '') {
    const windowUpm = Utils.computeWindowSpeed(cachedSpeed?.samples);
    if (windowUpm !== null) {
      return { unitsPerMinute: windowUpm, isEstimating: false, source: 'window' };
    }
    if (contentStatus === 'failed') {
      return { unitsPerMinute: null, isEstimating: false, source: 'unavailable' };
    }
    if (
      cachedSpeed?.contentUnitVersion === READING_CONTENT_UNIT_VERSION &&
      Number.isFinite(cachedSpeed.contentUnitCount) &&
      cachedSpeed.contentUnitCount <= 0
    ) {
      return { unitsPerMinute: null, isEstimating: false, source: 'unavailable' };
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

    const windowUpm = Utils.computeWindowSpeed(cachedSpeed?.samples);
    if (
      windowUpm !== null &&
      cachedSpeed?.contentUnitVersion === READING_CONTENT_UNIT_VERSION &&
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

  // ── 3. DOM 与界面辅助（列表/委托原语、路径/TOC 匹配、封面托管与 Toast） ──

  /**
   * 安全释放挂载在 DOM 节点 dataset 上的 Blob ObjectURL，防止内存泄漏。
   * @param {HTMLElement|null} element
   * @param {string} [attrName] dataset 属性名，默认为 coverUrl
   */
  releaseElementCoverUrl(element, attrName = 'coverUrl') {
    const objectUrl = element?.dataset?.[attrName];
    if (!objectUrl) return;
    delete element.dataset[attrName];
    if (typeof URL !== 'undefined') URL.revokeObjectURL?.(objectUrl);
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
   * 判断目标元素或当前活动元素是否处于可编辑控件中，用于快捷键焦点抑制。
   * @param {Element|null} [target]
   * @param {Element|null} [activeElement]
   * @returns {boolean}
   */
  isEditableTarget(target, activeElement = null) {
    const el = target || activeElement || (typeof document !== 'undefined' ? document.activeElement : null);
    if (!el) return false;
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || Boolean(el.isContentEditable);
  },

  /**
   * 共享列表渲染原语：使用 DocumentFragment 批量挂载并统一处理空态。
   */
  renderList(container, items, renderItem, emptyCfg = null) {
    if (!container) return;
    container.innerHTML = '';
    const list = Array.isArray(items) ? items : [];
    emptyCfg?.emptyEl?.classList.toggle(emptyCfg.showClass || 'show', list.length === 0);
    if (list.length === 0) {
      if (emptyCfg?.fallbackText && typeof document !== 'undefined') {
        const empty = document.createElement('div');
        empty.className = emptyCfg.fallbackClass || 'empty-state-inline';
        empty.textContent = emptyCfg.fallbackText;
        container.appendChild(empty);
      }
      return;
    }
    const frag = typeof document !== 'undefined' ? document.createDocumentFragment?.() : null;
    const host = frag || container;
    for (let i = 0; i < list.length; i++) {
      const node = renderItem(list[i], i);
      if (node) host.appendChild(node);
    }
    if (frag) container.appendChild(frag);
  },

  /**
   * 共享事件委托原语，返回解绑函数并支持 AbortSignal。
   */
  delegate(root, eventType, selector, handler, options) {
    if (typeof root?.addEventListener !== 'function') return () => {};
    const listener = (e) => {
      const target = e?.target?.closest?.(selector) || null;
      if (target && (typeof root.contains !== 'function' || root.contains(target))) {
        handler(e, target);
      }
    };
    root.addEventListener(eventType, listener, options);
    return () => root.removeEventListener(eventType, listener, options);
  },

  /**
   * 共享激活事件委托（click + Enter/Space 键盘激活），支持 ignoreSelector 双向过滤、
   * keydown 防长按重复与 AbortSignal 自动退订。
   *
   * @param {EventTarget|null} root
   * @param {string} selector
   * @param {(e: Event, target: Element) => void} handler
   * @param {{ ignoreSelector?: string, signal?: AbortSignal }} [options]
   * @returns {() => void}
   */
  delegateActivate(root, selector, handler, options = {}) {
    if (typeof root?.addEventListener !== 'function' || typeof handler !== 'function') return () => {};
    const { ignoreSelector = '', signal } = options || {};
    const listenerOpts = signal ? { signal } : undefined;
    const isIgnored = (e) => Boolean(ignoreSelector && e?.target?.closest?.(ignoreSelector));
    const unsubClick = Utils.delegate(root, 'click', selector, (e, target) => {
      if (isIgnored(e)) return;
      handler(e, target);
    }, listenerOpts);
    const unsubKey = Utils.delegate(root, 'keydown', selector, (e, target) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (isIgnored(e)) return;
      e.preventDefault?.();
      if (e.repeat) return;
      handler(e, target);
    }, listenerOpts);
    return () => {
      unsubClick();
      unsubKey();
    };
  },

  /**
   * 同步读取并首帧预涂缓存的 UI 浅/深色主题（无 localStorage 或非法值安全无操作）。
   *
   * @param {string} [cacheKey]
   * @returns {'light'|'dark'|null}
   */
  applyCachedUiTheme(cacheKey = UI_THEME_CACHE_KEY) {
    try {
      const cached = typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
        ? localStorage.getItem(cacheKey)
        : null;
      return _applyDocumentUiTheme(cached);
    } catch (err) {
      console.warn('[Utils] read ui theme cache failed:', err);
      return null;
    }
  },

  /**
   * 应用并镜像写入 UI 浅/深色主题缓存（仅接受 'light' | 'dark'）。
   * 支持 `syncUiThemeCache(theme, cacheKey, options)` 或 `syncUiThemeCache(theme, options)`。
   *
   * @param {'light'|'dark'} theme
   * @param {string|{ cacheKey?: string, apply?: boolean, persist?: boolean }} [cacheKey]
   * @param {{ cacheKey?: string, apply?: boolean, persist?: boolean }} [options]
   * @returns {'light'|'dark'|null}
   */
  syncUiThemeCache(theme, cacheKey = UI_THEME_CACHE_KEY, options = {}) {
    if (theme !== 'light' && theme !== 'dark') return null;
    const opts = (cacheKey && typeof cacheKey === 'object') ? cacheKey : (options || {});
    const key = typeof cacheKey === 'string' && cacheKey ? cacheKey : (opts.cacheKey || UI_THEME_CACHE_KEY);
    if (opts.apply !== false) _applyDocumentUiTheme(theme);
    if (opts.persist !== false) {
      try {
        if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
          localStorage.setItem(key, theme);
        }
      } catch (err) {
        console.warn('[Utils] write ui theme cache failed:', err);
      }
    }
    return theme;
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

  PREF_SCHEMA,
  normalizePreferences,
  resolveHomeTheme,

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

  findTocItem(toc, currentHref, spine = null) {
    if (!Array.isArray(toc) || !currentHref) return null;
    const findExact = (hrefStr) => {
      const curStr = String(hrefStr || '');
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
    };

    const direct = findExact(currentHref);
    if (direct || !Array.isArray(spine) || spine.length === 0) return direct;

    const normCur = Utils.normalizePath(currentHref);
    if (!normCur) return null;
    let curIdx = -1;
    for (let i = 0; i < spine.length; i++) {
      const spHref = spine[i]?.zipPath || spine[i]?.href || '';
      if (spHref && Utils.isTocHrefMatch(spHref, normCur)) {
        curIdx = i;
        break;
      }
    }
    if (curIdx <= 0) return null;
    for (let i = curIdx - 1; i >= 0; i--) {
      const prevHref = spine[i]?.zipPath || spine[i]?.href || '';
      if (!prevHref) continue;
      const hit = findExact(prevHref);
      if (hit) return hit;
    }
    return null;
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

  /**
   * 为书架卡片/弹窗条目创建封面 <img> 并托管临时 Blob URL，在加载失败或卡片销毁清理时释放。
   * @param {HTMLElement} hostEl  承载 data-cover-url 的宿主元素
   * @param {Blob} coverBlob
   * @returns {HTMLImageElement}
   */
  createCoverImg(hostEl, coverBlob) {
    this.releaseElementCoverUrl(hostEl);
    const objectUrl = URL.createObjectURL(coverBlob);
    if (hostEl?.dataset) hostEl.dataset.coverUrl = objectUrl;
    const img = document.createElement('img');
    img.className = 'cover-img';
    img.alt = 'Cover';
    img.addEventListener('error', () => {
      if (hostEl?.dataset?.coverUrl === objectUrl) {
        this.releaseElementCoverUrl(hostEl);
      } else if (typeof URL !== 'undefined') {
        try { URL.revokeObjectURL?.(objectUrl); } catch (err) { console.warn('[Utils] revoke cover url failed:', err); }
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
    let container = document.getElementById?.('app-toast-container') || null;
    if (!container) {
      container = document.createElement('div');
      container.id = 'app-toast-container';
      container.className = 'app-toast-container';
      container.setAttribute?.('role', 'status');
      container.setAttribute?.('aria-live', 'polite');
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `app-toast app-toast--${safeType}`;
    toast.textContent = text;
    container.appendChild(toast);

    const ttl = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 2600;
    const sched = (typeof window !== 'undefined' && typeof window.setTimeout === 'function')
      ? window.setTimeout.bind(window)
      : (typeof setTimeout === 'function' ? setTimeout : null);
    if (sched) {
      sched(() => {
        toast.classList?.add('is-leaving');
        sched(() => (toast.remove ? toast.remove() : toast.parentNode?.removeChild?.(toast)), 220);
      }, ttl);
    }
    return toast;
  },

  /**
   * 使用 OffscreenCanvas 将大于 minBytes 的光栅封面压缩为 WebP 缩略图。
   * 对 SVG、小图、非浏览器环境或编解码异常无感降级透传原 Blob。
   *
   * @param {Blob} blob
   * @param {{ maxDim?: number, quality?: number, minBytes?: number }} [options]
   * @returns {Promise<Blob>}
   */
  async compressCoverBlob(blob, options = {}) {
    if (!blob || typeof blob !== 'object') return blob;
    const opts = options || {};
    const minBytes = Number.isFinite(opts.minBytes) && opts.minBytes >= 0 ? opts.minBytes : (80 * 1024);
    const mime = String(blob.type || '').toLowerCase();
    if (!/^image\/(?:jpeg|jpg|png|webp|gif)$/.test(mime) || !Number.isFinite(blob.size) || blob.size <= minBytes) return blob;
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return blob;

    const maxDim = Number.isFinite(opts.maxDim) && opts.maxDim > 0 ? Math.floor(opts.maxDim) : 420;
    const quality = Number.isFinite(opts.quality) ? Math.min(1, Math.max(0.1, opts.quality)) : 0.82;
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(blob);
      const srcW = bitmap?.width || 0;
      const srcH = bitmap?.height || 0;
      if (srcW <= 0 || srcH <= 0) return blob;
      const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
      const dstW = Math.max(1, Math.round(srcW * scale));
      const dstH = Math.max(1, Math.round(srcH * scale));
      const canvas = new OffscreenCanvas(dstW, dstH);
      const ctx = canvas.getContext('2d');
      if (!ctx || typeof canvas.convertToBlob !== 'function') return blob;
      ctx.drawImage(bitmap, 0, 0, dstW, dstH);
      const webpBlob = await canvas.convertToBlob({ type: 'image/webp', quality });
      return (webpBlob?.size > 0 && webpBlob.size < blob.size) ? webpBlob : blob;
    } catch (err) {
      console.warn('[Utils] compressCoverBlob fallback to original:', err);
      return blob;
    } finally {
      try { bitmap?.close?.(); } catch (closeErr) { console.warn('[Utils] bitmap.close failed:', closeErr); }
    }
  },

  /**
   * WCAG 2.x 相对亮度（输入 #RRGGBB 或 RRGGBB，非法返回 null）。
   * @param {string} hexColor
   * @returns {number|null}
   */
  relativeLuminance(hexColor) {
    const s = String(hexColor || '').trim().replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(s)) return null;
    const [r, g, b] = [0, 2, 4]
      .map((idx) => Number.parseInt(s.slice(idx, idx + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  },

  /**
   * 判断异常是否由存储配额耗尽引起。
   * @param {*} err
   * @returns {boolean}
   */
  isQuotaError(err) {
    return Boolean(err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || ''))));
  },

  /**
   * 绑定全页文件拖放遮罩（支持传入自定义 listen 托管生命周期）。
   * @param {Element|null} overlayEl
   * @param {(files: FileList|Array) => (void|Promise<void>)} onDropFiles
   * @param {{ listen?: Function, target?: EventTarget }} [options]
   */
  bindFileDropOverlay(overlayEl, onDropFiles, options = {}) {
    const target = options.target || document;
    const listen = typeof options.listen === 'function'
      ? options.listen
      : (el, type, fn) => el?.addEventListener?.(type, fn);
    listen(target, 'dragover', (e) => {
      const types = e.dataTransfer?.types;
      if (types && types.length > 0 && !Array.from(types).includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      overlayEl?.classList.remove('is-hidden');
    });
    listen(target, 'dragleave', (e) => {
      if (e.relatedTarget === null || e.relatedTarget === target.documentElement) {
        overlayEl?.classList.add('is-hidden');
      }
    });
    listen(target, 'drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      overlayEl?.classList.add('is-hidden');
      if (typeof onDropFiles === 'function') {
        await onDropFiles(e.dataTransfer?.files);
      }
    });
  }
};

window.Utils = Utils;
})();
