/**
 * test/suites/system/sys_integrity.test.js
 * 项目工程不变量、入口 HTML 加载顺序、DOM 隐藏契约与架构边界检查。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { extractHtmlIds, READER_UI_IDS } = require('../../helpers/reader_mocks');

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
      const src = fs.readFileSync(f, 'utf8');
      for (const prop of prohibitedProps) {
        assert.ok(!src.includes(prop), `${f} 仍有禁止的 ${prop} 直写`);
      }
    }
  });

  test.it('Reader 架构边界：persistence 零直接 DOM 操作、侧栏模块不直查兄弟面板、reader.html 遮罩与关键容器规范', () => {
    const persistenceSrc = fs.readFileSync('src/reader/reader-persistence.js', 'utf8');
    assert.ok(!persistenceSrc.includes('document.getElementById'), 'reader-persistence.js 严禁直接查询 DOM');
    assert.ok(!persistenceSrc.includes('.textContent'), 'reader-persistence.js 严禁直接写 textContent');
    assert.ok(!persistenceSrc.includes('.classList'), 'reader-persistence.js 严禁直接操作 classList');

    const panelSiblingChecks = [
      ['src/reader/toc.js', ['settings-panel', 'bookmarks-panel', 'search-panel']],
      ['src/reader/bookmarks.js', ['settings-panel', 'toc-container', 'search-panel']],
      ['src/reader/search.js', ['settings-panel', 'bookmarks-panel', 'toc-container']]
    ];
    for (const [file, forbiddenIds] of panelSiblingChecks) {
      const code = fs.readFileSync(file, 'utf8');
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

  test.it('Reader 模块导出契约与 READER_UI_IDS 保持一致且无历史工单注释或过期类残留', () => {
    const realIds = new Set(extractHtmlIds('src/reader/reader.html'));
    for (const id of READER_UI_IDS) {
      assert.ok(realIds.has(id), `READER_UI_IDS 中的 #${id} 在 src/reader/reader.html 中不存在`);
    }

    const uiSrc = fs.readFileSync('src/reader/reader-ui.js', 'utf8');
    assert.ok(uiSrc.includes('EpubStorage.subscribeSync'), 'ReaderUi 应订阅跨标签页同步');
    assert.ok(!uiSrc.includes('chrome.storage.onChanged'), '不应保留已废弃的 chrome.storage.onChanged');
    assert.ok(!uiSrc.includes("classList.add('hidden')") && !uiSrc.includes("classList.remove('hidden')"));

    const persistenceSrc = fs.readFileSync('src/reader/reader-persistence.js', 'utf8');
    assert.ok(persistenceSrc.includes('flushSessionBundle'), 'ReaderPersistence 必须导出 flushSessionBundle');
  });

  test.it('ZIP EOCD 解析唯一归属 epub-zip.js，storage.js 不得重复实现', () => {
    const storageSrc = fs.readFileSync('src/utils/storage.js', 'utf8');
    assert.ok(!storageSrc.includes('0x06054b50'), 'storage.js 不应包含手写 ZIP EOCD 解析');
  });

  test.it('功能模块不得反向引用 ReaderRuntime', () => {
    for (const file of ['src/reader/toc.js', 'src/reader/search.js', 'src/reader/bookmarks.js', 'src/reader/highlights.js', 'src/reader/annotations.js']) {
      const src = fs.readFileSync(file, 'utf8');
      assert.ok(!/\bReaderRuntime\./.test(src), `${file} 不应反向引用 ReaderRuntime`);
    }
  });

  test.it('Home 与 Popup 禁止动态 .innerHTML 拼接或 insertAdjacentHTML（防 DOM XSS），CSS 清洗唯一归属 epub-sanitizer.js', () => {
    for (const file of ['src/home/home.js', 'src/popup/popup.js']) {
      const src = fs.readFileSync(file, 'utf8');
      const dynamicTemplate = src.match(/\.innerHTML\s*\+?\=\s*`[^`]*\$\{[^`]*`/g) || [];
      assert.deepEqual(dynamicTemplate, [], `${file} 不得使用含动态插值的 .innerHTML 模板`);
      const concatInnerHtml = src.match(/\.innerHTML\s*\+=|\.innerHTML\s*=[^;\n]*\+/g) || [];
      assert.deepEqual(concatInnerHtml, [], `${file} 不得使用 + 拼接 .innerHTML`);
      const adjHtml = src.match(/\.insertAdjacentHTML\s*\(/g) || [];
      assert.deepEqual(adjHtml, [], `${file} 不得调用 insertAdjacentHTML`);
    }
    const sanitizerSrc = fs.readFileSync('src/engine/epub-sanitizer.js', 'utf8');
    const rendererSrc = fs.readFileSync('src/engine/epub-renderer.js', 'utf8');
    const utilsSrc = fs.readFileSync('src/utils/utils.js', 'utf8');
    assert.ok(sanitizerSrc.includes('balanceCssBraces(cssText)'), 'epub-sanitizer.js 应作为 balanceCssBraces 单一真源');
    assert.ok(sanitizerSrc.includes('sanitizeAuthorCss(cssText)'), 'epub-sanitizer.js 应作为 sanitizeAuthorCss 单一真源');
    assert.ok(sanitizerSrc.includes('processAuthorCss(cssText'), 'epub-sanitizer.js 应提供单遍 processAuthorCss');
    assert.ok(!sanitizerSrc.includes('Object.assign(window.Utils'), 'epub-sanitizer.js 不应动态污染 window.Utils');
    assert.ok(!utilsSrc.includes('sanitizeAuthorCss'), 'utils.js 不应混入 EpubSanitizer 接口');
    assert.ok(rendererSrc.includes('EpubSanitizer.processAuthorCss') && rendererSrc.includes('EpubSanitizer.sanitizeAuthorCss'), 'epub-renderer.js 应显式调用 EpubSanitizer');
    assert.ok(!rendererSrc.includes('Utils.sanitizeAuthorCss') && !rendererSrc.includes('Utils.sanitizeSubtree'), 'epub-renderer.js 不得经 Utils 转发净化调用');
  });

  test.it('E2E 测速场景禁止手工调用 saveReadingSpeed 绕过真实翻页链路', () => {
    const e2eSpeedSrc = fs.readFileSync('test/e2e/scenarios/search_timer_and_multitab.js', 'utf8');
    assert.ok(!e2eSpeedSrc.includes('saveReadingSpeed'), 'E2E 测速场景不得通过 saveReadingSpeed 人工灌数据');
  });

  test.it('备份逻辑内置于 storage.js，不通过外部 Monkey-Patch 脚本暴露内部属性', () => {
    const storageSrc = fs.readFileSync('src/utils/storage.js', 'utf8');
    assert.ok(storageSrc.includes('exportBackupJson'), 'storage.js 应内置 exportBackupJson');
    assert.ok(storageSrc.includes('importBackupJson'), 'storage.js 应内置 importBackupJson');
    assert.equal(fs.existsSync('src/utils/storage-backup.js'), false, '不应保留外部 Monkey-Patch storage-backup.js');
  });

  test.it('已清理的旧版全书语料与权重接口不得重新引入 src/', () => {
    const walkJs = (dir, out = []) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = `${dir}/${ent.name}`;
        if (ent.isDirectory()) walkJs(p, out);
        else if (ent.name.endsWith('.js')) out.push(p);
      }
      return out;
    };
    for (const file of walkJs('src')) {
      const src = fs.readFileSync(file, 'utf8');
      assert.equal(src.includes('ensureSearchCorpus'), false, `${file} 不得重新引入 ensureSearchCorpus`);
      assert.equal(src.includes('ensureMetricsAndCorpus'), false, `${file} 不得重新引入 ensureMetricsAndCorpus`);
      assert.equal(src.includes('computeSessionWeight'), false, `${file} 不得重新引入 computeSessionWeight`);
    }
  });

  test.it('能力边界红线：reader 模块禁止绕过 ReaderRuntime 直调渲染导航/布局或直写核心状态标志', () => {
    const readerDir = 'src/reader';
    const files = fs.readdirSync(readerDir)
      .filter((f) => f.endsWith('.js') && f !== 'reader-runtime.js')
      .map((f) => `${readerDir}/${f}`);
    const forbiddenRendererCalls = /\brenderer\.(display|setLayout|setSpread|next|prev)\s*\(/g;
    const forbiddenStateWrites = /\bstate\.(isRestoringPosition|isLayoutStable|isBookLoaded)\s*=(?!=)/g;
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const rMatches = src.match(forbiddenRendererCalls) || [];
      assert.deepEqual(rMatches, [], `${file} 禁止绕过 ReaderRuntime 直调渲染写操作: ${rMatches.join(', ')}`);
      const sMatches = src.match(forbiddenStateWrites) || [];
      assert.deepEqual(sMatches, [], `${file} 禁止绕过 ReaderRuntime 直写核心状态标志: ${sMatches.join(', ')}`);
    }
  });
});
