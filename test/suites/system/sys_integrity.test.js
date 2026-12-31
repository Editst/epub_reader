/**
 * test/suites/system/sys_integrity.test.js
 * 项目工程不变量、入口 HTML 加载顺序、DOM 隐藏契约与架构边界检查。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { extractHtmlIds, READER_UI_IDS } = require('../../helpers/reader_mocks');

/**
 * 词法级剥离 JS 单行 (//) 与多行 (/* *\/) 注释，保留字符串、模板字面量与正则字面量内部文本不被误删。
 *
 * @param {string} src
 * @returns {string}
 */
function stripJsComments(src) {
  const len = src.length;
  let out = '';
  let i = 0;
  let lastNonWs = '';
  let lastWord = '';
  const REGEX_PRECEDING_KEYWORDS = new Set([
    'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'new', 'else', 'do'
  ]);

  const canStartRegex = () => {
    if (!lastNonWs) return true;
    if (REGEX_PRECEDING_KEYWORDS.has(lastWord)) return true;
    return !/[)\]\w$]/.test(lastNonWs);
  };

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];

    // 字符串字面量 ' 或 "
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = src[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += src[i];
          i++;
        } else if (c === quote) {
          break;
        }
      }
      lastNonWs = quote;
      lastWord = '';
      continue;
    }

    // 模板字面量 `...`（跳过非表达式段；简化处理：保留字面内容并支持反斜杠转义）
    if (ch === '`') {
      out += ch;
      i++;
      while (i < len) {
        const c = src[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += src[i];
          i++;
        } else if (c === '`') {
          break;
        }
      }
      lastNonWs = '`';
      lastWord = '';
      continue;
    }

    // 单行注释 //
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }

    // 多行注释 /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      if (i < len) i += 2;
      out += ' ';
      continue;
    }

    // 正则字面量 /.../flags
    if (ch === '/' && canStartRegex()) {
      out += ch;
      i++;
      let inClass = false;
      while (i < len) {
        const c = src[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += src[i];
          i++;
        } else if (c === '[') {
          inClass = true;
        } else if (c === ']') {
          inClass = false;
        } else if (c === '/' && !inClass) {
          break;
        } else if (c === '\n') {
          break;
        }
      }
      lastNonWs = '/';
      lastWord = '';
      continue;
    }

    out += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord = /[A-Za-z0-9_$]/.test(lastNonWs) ? (lastWord + ch) : ch;
      lastNonWs = ch;
    } else if (!/\s/.test(ch)) {
      lastNonWs = ch;
      lastWord = '';
    }
    i++;
  }
  return out;
}

test.describe('项目工程完整性检查', () => {
  test.it('S-5: reader/home/popup 三入口包含 color-scheme 声明', () => {
    const files = ['src/reader/reader.html', 'src/home/home.html', 'src/popup/popup.html'];
    for (const f of files) {
      const html = fs.readFileSync(f, 'utf8');
      assert.ok(html.includes('<meta name="color-scheme" content="light dark">'), `missing in ${f}`);
    }
  });

  test.it('全入口 HTML 本地脚本使用裸路径并保持依赖加载顺序', () => {
    const expectations = {
      'src/popup/popup.html': [
        '../utils/utils.js',
        '../utils/storage.js',
        'popup.js'
      ],
      'src/home/home.html': [
        '../utils/utils.js',
        '../engine/epub-zip.js',
        '../utils/storage.js',
        'home.js'
      ],
      'src/reader/reader.html': [
        '../utils/utils.js',
        '../engine/epub-sanitizer.js',
        '../engine/epub-zip.js',
        '../utils/storage.js',
        '../engine/epub-anchor.js',
        '../engine/epub-book.js',
        '../engine/epub-renderer.js',
        'image-viewer.js',
        'annotations.js',
        'toc.js',
        'search.js',
        'bookmarks.js',
        'highlights.js',
        'reader-ui.js',
        'reader-persistence.js',
        'reader-runtime.js',
        'reader.js'
      ]
    };

    for (const [file, expectedScripts] of Object.entries(expectations)) {
      const html = fs.readFileSync(file, 'utf8');
      const scripts = Array.from(html.matchAll(/<script src="([^"]+)"><\/script>/g))
        .map((m) => m[1]);

      assert.deepEqual(scripts, expectedScripts, `${file} 脚本加载顺序不符`);
      assert.ok(scripts.every((src) => !src.startsWith('../lib/')), `${file} 不应引用第三方库`);
      assert.ok(scripts.every((src) => !src.includes('?')), `${file} 本地脚本不应使用查询串刷新缓存`);
    }
  });

  test.it('全入口所有 type="file" 输入控件物理隐藏一致性（防 .click() 拦截）', () => {
    const entries = [
      { file: 'src/reader/reader.html', requiredIds: ['file-input'] },
      { file: 'src/home/home.html', requiredIds: ['file-input', 'backup-file-input'] }
    ];

    for (const { file, requiredIds } of entries) {
      const html = fs.readFileSync(file, 'utf8');
      const fileInputs = Array.from(html.matchAll(/<input\b[^>]*\btype=["']file["'][^>]*>/gi)).map((m) => m[0]);
      assert.ok(fileInputs.length >= requiredIds.length, `${file} 缺少预期的 file input`);

      for (const reqId of requiredIds) {
        const tag = fileInputs.find((t) => new RegExp(`\\bid=["']${reqId}["']`).test(t));
        assert.ok(tag, `${file} 缺少 #${reqId}`);
        assert.ok(!/display\s*:\s*none/i.test(tag), `${file} #${reqId} 不得使用 display:none`);
        assert.ok(!/\bclass=["'][^"']*\bis-hidden\b/i.test(tag), `${file} #${reqId} 不得使用 is-hidden`);
        if (reqId === 'file-input') {
          assert.ok(/\bmultiple\b/i.test(tag), `${file} #file-input 应支持 multiple 批量导入`);
        }
      }
    }
  });

  test.it('严格文件禁止直写 style.display / visibility / cssText / cursor', () => {
    const strictFiles = [
      'src/reader/reader.js', 'src/home/home.js',
      'src/reader/search.js', 'src/reader/toc.js',
      'src/reader/bookmarks.js', 'src/reader/annotations.js',
      'src/popup/popup.js'
    ];
    const prohibitedProps = ['style.display', 'style.visibility', 'style.cssText', 'style.cursor'];
    for (const f of strictFiles) {
      const src = stripJsComments(fs.readFileSync(f, 'utf8'));
      for (const prop of prohibitedProps) {
        assert.ok(!src.includes(prop), `${f} 仍有禁止的 ${prop} 直写`);
      }
    }
  });

  test.it('Reader 架构边界：persistence 零直接 DOM 操作、侧栏模块不直查兄弟面板、reader.html 遮罩与关键容器规范', () => {
    const persistenceSrc = stripJsComments(fs.readFileSync('src/reader/reader-persistence.js', 'utf8'));
    assert.ok(!persistenceSrc.includes('document.getElementById'), 'reader-persistence.js 严禁直接查询 DOM');
    assert.ok(!persistenceSrc.includes('.textContent'), 'reader-persistence.js 严禁直接写 textContent');
    assert.ok(!persistenceSrc.includes('.classList'), 'reader-persistence.js 严禁直接操作 classList');

    const panelSiblingChecks = [
      ['src/reader/toc.js', ['settings-panel', 'bookmarks-panel', 'search-panel']],
      ['src/reader/bookmarks.js', ['settings-panel', 'toc-container', 'search-panel']],
      ['src/reader/search.js', ['settings-panel', 'bookmarks-panel', 'toc-container']]
    ];
    for (const [file, forbiddenIds] of panelSiblingChecks) {
      const code = stripJsComments(fs.readFileSync(file, 'utf8'));
      for (const id of forbiddenIds) {
        assert.ok(!code.includes(id), `${file} 不应直接引用兄弟面板 #${id}`);
      }
    }

    const readerHtml = fs.readFileSync('src/reader/reader.html', 'utf8');
    for (const overlayId of ['loading-overlay', 'image-viewer', 'drag-overlay']) {
      const tag = readerHtml.match(new RegExp(`<[^>]*\\bid="${overlayId}"[^>]*>`))?.[0];
      assert.ok(tag && /\bis-hidden\b/.test(tag), `#${overlayId} 初始应包含 is-hidden 类`);
    }
    const mainTag = readerHtml.match(/<[^>]*\bid="reader-main"[^>]*>/)?.[0] || '';
    const bottomTag = readerHtml.match(/<[^>]*\bid="bottom-bar"[^>]*>/)?.[0] || '';
    assert.ok(!/\bstyle=/.test(mainTag), '#reader-main 不得含内联 style=');
    assert.ok(!/\bstyle=/.test(bottomTag), '#bottom-bar 不得含内联 style=');
  });

  test.it('Reader 架构契约：READER_UI_IDS 对齐真实 HTML', () => {
    const realIds = new Set(extractHtmlIds('src/reader/reader.html'));
    for (const id of READER_UI_IDS) {
      assert.ok(realIds.has(id), `READER_UI_IDS 中的 #${id} 在 src/reader/reader.html 中不存在`);
    }
  });

  test.it('ZIP EOCD 解析唯一归属 epub-zip.js，storage.js 不得重复实现', () => {
    const storageSrc = stripJsComments(fs.readFileSync('src/utils/storage.js', 'utf8'));
    assert.ok(!storageSrc.includes('0x06054b50'), 'storage.js 不应包含手写 ZIP EOCD 解析');
  });

  test.it('功能模块不得反向引用 ReaderRuntime', () => {
    for (const file of ['src/reader/toc.js', 'src/reader/search.js', 'src/reader/bookmarks.js', 'src/reader/highlights.js', 'src/reader/annotations.js']) {
      const src = stripJsComments(fs.readFileSync(file, 'utf8'));
      assert.ok(!/\bReaderRuntime\./.test(src), `${file} 不应反向引用 ReaderRuntime`);
    }
  });

  test.it('Home 与 Popup 禁止动态 .innerHTML 拼接或 insertAdjacentHTML（防 DOM XSS），CSS 清洗唯一归属 epub-sanitizer.js', () => {
    for (const file of ['src/home/home.js', 'src/popup/popup.js']) {
      const src = stripJsComments(fs.readFileSync(file, 'utf8'));
      const dynamicTemplate = src.match(/\.innerHTML\s*\+?\=\s*`[^`]*\$\{[^`]*`/g) || [];
      assert.deepEqual(dynamicTemplate, [], `${file} 不得使用含动态插值的 .innerHTML 模板`);
      const concatInnerHtml = src.match(/\.innerHTML\s*\+=|\.innerHTML\s*=[^;\n]*\+/g) || [];
      assert.deepEqual(concatInnerHtml, [], `${file} 不得使用 + 拼接 .innerHTML`);
      const adjHtml = src.match(/\.insertAdjacentHTML\s*\(/g) || [];
      assert.deepEqual(adjHtml, [], `${file} 不得调用 insertAdjacentHTML`);
    }
    const rendererSrc = stripJsComments(fs.readFileSync('src/engine/epub-renderer.js', 'utf8'));
    const utilsSrc = stripJsComments(fs.readFileSync('src/utils/utils.js', 'utf8'));
    assert.ok(!utilsSrc.includes('sanitizeAuthorCss'), 'utils.js 不应混入 EpubSanitizer 接口');
    assert.ok(!rendererSrc.includes('Utils.sanitizeAuthorCss') && !rendererSrc.includes('Utils.sanitizeSubtree'), 'epub-renderer.js 不得经 Utils 转发净化调用');
  });

  test.it('E2E 测速场景禁止手工调用 saveReadingSpeed 绕过真实翻页链路', () => {
    const e2eSpeedSrc = stripJsComments(fs.readFileSync('test/e2e/scenarios/search_timer_and_multitab.js', 'utf8'));
    assert.ok(!e2eSpeedSrc.includes('saveReadingSpeed'), 'E2E 测速场景不得通过 saveReadingSpeed 人工灌数据');
  });

  test.it('能力边界红线：reader 模块禁止绕过 ReaderRuntime 直调渲染导航/布局或直写核心状态标志', () => {
    const readerDir = 'src/reader';
    const files = fs.readdirSync(readerDir)
      .filter((f) => f.endsWith('.js') && f !== 'reader-runtime.js')
      .map((f) => `${readerDir}/${f}`);
    const forbiddenRendererCalls = /\brenderer\.(display|setLayout|setSpread|next|prev)\s*\(/g;
    const forbiddenStateWrites = /\bstate\.(isRestoringPosition|isLayoutStable|isBookLoaded)\s*=(?!=)/g;
    for (const file of files) {
      const src = stripJsComments(fs.readFileSync(file, 'utf8'));
      const rMatches = src.match(forbiddenRendererCalls) || [];
      assert.deepEqual(rMatches, [], `${file} 禁止绕过 ReaderRuntime 直调渲染写操作: ${rMatches.join(', ')}`);
      const sMatches = src.match(forbiddenStateWrites) || [];
      assert.deepEqual(sMatches, [], `${file} 禁止绕过 ReaderRuntime 直写核心状态标志: ${sMatches.join(', ')}`);
    }
  });

  test.it('T11: stripJsComments 精准剥注释且三层内核 (reader-ui/persistence/runtime) 禁止直接引用功能模块全局符号', () => {
    const sample = "const u = 'http://x/*y*/'; // Bookmarks.toggle()\n/* Highlights.init() */\nconst re = /foo\\/bar/; const ok = 1;";
    const stripped = stripJsComments(sample);
    assert.ok(stripped.includes("'http://x/*y*/'"), '字符串内注释符不得被误剥');
    assert.ok(stripped.includes('/foo\\/bar/'), '正则字面量不得被误剥');
    assert.ok(!stripped.includes('Bookmarks.toggle'), '单行注释应被剥离');
    assert.ok(!stripped.includes('Highlights.init'), '多行注释应被剥离');

    const coreFiles = [
      'src/reader/reader-ui.js',
      'src/reader/reader-persistence.js',
      'src/reader/reader-runtime.js'
    ];
    const forbiddenGlobalRefs = /\b(Highlights|Bookmarks|TOC|Search|Annotations|ImageViewer)\s*(?:\.|\[|\()/g;
    for (const file of coreFiles) {
      const src = stripJsComments(fs.readFileSync(file, 'utf8'));
      const matches = src.match(forbiddenGlobalRefs) || [];
      assert.deepEqual(matches, [], `${file} 违反单向 DI 红线，禁止直接引用功能模块: ${matches.join(', ')}`);
    }
  });
});
