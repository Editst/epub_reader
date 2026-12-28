/**
 * test/suites/utils/utils.test.js
 * src/utils/utils.js 核心逻辑测试（XSS/CSS/HTML 清洗、列表与事件原语、速度/ETA 模型）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockDocument, withPatchedGlobals } = require('../../helpers/browser_env');

test.describe('Utils 基础工具函数与 DOM 原语', () => {
  test.it('Utils.escapeHtml: 转义 XSS/HTML 特殊字符并兼容 null/undefined/数字', () => {
    assert.equal(Utils.escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
    assert.equal(Utils.escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
    assert.equal(Utils.escapeHtml('"><script>alert(document.cookie)'), '&quot;&gt;&lt;script&gt;alert(document.cookie)');
    assert.equal(Utils.escapeHtml("'OR '1'='1"), '&#39;OR &#39;1&#39;=&#39;1');
    assert.equal(Utils.escapeHtml('&amp;'), '&amp;amp;');
    assert.equal(Utils.escapeHtml('a"b\'c<d>&e'), 'a&quot;b&#39;c&lt;d&gt;&amp;e');
    assert.equal(Utils.escapeHtml(null), '');
    assert.equal(Utils.escapeHtml(undefined), '');
    assert.equal(Utils.escapeHtml(123), '123');
    assert.equal(Utils.escapeHtml('hello'), 'hello');
  });

  test.it('Utils.formatRemoveBookConfirm 文案完整', () => {
    const removeMsg = Utils.formatRemoveBookConfirm('测试书籍');
    assert.ok(removeMsg.includes('测试书籍'));
    assert.ok(removeMsg.includes('永久删除'));
    assert.ok(removeMsg.includes('笔记标注'));
    assert.ok(removeMsg.includes('书签'));
    assert.ok(removeMsg.includes('本地文件缓存'));
    assert.ok(removeMsg.includes('不可恢复，建议先导出笔记'));
    assert.ok(Utils.formatRemoveBookConfirm().includes('未命名书籍'));
  });

  test.it('Utils.formatDate 与 formatDateTime 覆盖相对分钟/小时/天/兜底与绝对日期', () => {
    const now = Date.now();
    assert.equal(Utils.formatDate(null), '未知时间');
    assert.equal(Utils.formatDate(null, 'N/A'), 'N/A');
    assert.equal(Utils.formatDate(0), '未知时间');
    assert.equal(Utils.formatDate(-100), '未知时间');
    assert.equal(Utils.formatDate('invalid'), '未知时间');
    assert.equal(Utils.formatDate(now - 10000), '刚刚');
    assert.equal(Utils.formatDate(now - 5 * 60000), '5 分钟前');
    assert.equal(Utils.formatDate(now - 7200000), '2 小时前');
    assert.equal(Utils.formatDate(now - 3 * 86400000), '3 天前');

    const old = now - 10 * 86400000;
    assert.ok(Utils.formatDate(old).includes('-') || Utils.formatDate(old).split('/').length >= 2);
    const future = now + 86400000;
    assert.ok(Utils.formatDate(future).includes('-') || Utils.formatDate(future).split('/').length >= 2);

    const timestamp = new Date(2024, 0, 2, 3, 4).getTime();
    const expected = new Date(timestamp).toLocaleDateString('zh-CN') + ' ' +
      new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    assert.equal(Utils.formatDateTime(null), '');
    assert.equal(Utils.formatDateTime(null, '--'), '--');
    assert.equal(Utils.formatDateTime('invalid'), '');
    assert.equal(Utils.formatDateTime(timestamp), expected);
  });

  test.it('Utils.formatDuration 秒/分钟双模式格式化与极端脏输入防御', () => {
    assert.equal(Utils.formatDuration(59), '59秒');
    assert.equal(Utils.formatDuration(60), '1分钟');
    assert.equal(Utils.formatDuration(90), '1分钟');
    assert.equal(Utils.formatDuration(3660), '1小时1分');
    assert.equal(Utils.formatDuration(7200), '2小时');
    assert.equal(Utils.formatDuration(45, true), '45分钟');
    assert.equal(Utils.formatDuration(60, true), '1小时');
    assert.equal(Utils.formatDuration(90, true), '1小时30分钟');
    assert.equal(Utils.formatDuration(1.4, true), '1分钟');

    const dirtyInputs = [0, -10, -999, null, undefined, NaN, Infinity, 'not-a-number', {}, [], true, false, Symbol('test')];
    for (const input of dirtyInputs) {
      assert.equal(Utils.formatDuration(input), '0秒');
      assert.equal(Utils.formatDuration(input, true), '0分钟');
    }
  });

  test.it('Utils.isEditableTarget 识别表单/富文本并支持回退 document.activeElement', () => {
    assert.equal(Utils.isEditableTarget(null), false);
    assert.equal(Utils.isEditableTarget({ tagName: 'DIV' }), false);
    assert.equal(Utils.isEditableTarget({ tagName: 'BUTTON' }), false);
    assert.equal(Utils.isEditableTarget({ tagName: 'INPUT' }), true);
    assert.equal(Utils.isEditableTarget({ tagName: 'input' }), true);
    assert.equal(Utils.isEditableTarget({ tagName: 'TEXTAREA' }), true);
    assert.equal(Utils.isEditableTarget({ tagName: 'SELECT' }), true);
    assert.equal(Utils.isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
    assert.equal(Utils.isEditableTarget(null, { tagName: 'INPUT' }), true);

    const { document } = createMockDocument();
    document.activeElement = { tagName: 'TEXTAREA' };
    withPatchedGlobals({ document }, () => {
      assert.equal(Utils.isEditableTarget(), true);
      document.activeElement = { tagName: 'DIV' };
      assert.equal(Utils.isEditableTarget(), false);
    });
  });

  test.it('Utils.releaseElementCoverUrl 释放默认/自定义属性并在空节点安全返回', () => {
    const revoked = [];
    withPatchedGlobals({
      URL: { revokeObjectURL: (u) => revoked.push(u) }
    }, () => {
      Utils.releaseElementCoverUrl(null);
      Utils.releaseElementCoverUrl({ dataset: {} });

      const el1 = { dataset: { coverUrl: 'blob:test/1' } };
      Utils.releaseElementCoverUrl(el1);
      assert.equal(el1.dataset.coverUrl, undefined);

      const el2 = { dataset: { customUrl: 'blob:test/2' } };
      Utils.releaseElementCoverUrl(el2, 'customUrl');
      assert.equal(el2.dataset.customUrl, undefined);
      assert.deepEqual(revoked, ['blob:test/1', 'blob:test/2']);
    });
  });

  test.it('Utils.renderList 使用 DocumentFragment 批量挂载、处理空态并跳过 null 项', () => {
    const { document } = createMockDocument(['list', 'empty']);
    withPatchedGlobals({ document }, () => {
      Utils.renderList(null, [], () => null);

      const container = document.getElementById('list');
      const emptyEl = document.getElementById('empty');

      Utils.renderList(container, 'not-array', () => null, {
        emptyEl,
        showClass: 'visible',
        fallbackText: '暂无记录',
        fallbackClass: 'custom-empty'
      });
      assert.equal(emptyEl.classList.contains('visible'), true);
      assert.equal(container.children.length, 1);
      assert.equal(container.children[0].className, 'custom-empty');
      assert.equal(container.children[0].textContent, '暂无记录');

      Utils.renderList(container, ['A', null, 'B'], (item) => {
        if (!item) return null;
        const node = document.createElement('div');
        node.textContent = item;
        return node;
      }, { emptyEl, showClass: 'visible' });
      assert.equal(emptyEl.classList.contains('visible'), false);
      assert.deepEqual(container.children.map((c) => c.textContent), ['A', 'B']);
    });
  });

  test.it('Utils.delegate 支持 selector 委托、无效 target 防御、解绑与 AbortSignal', () => {
    const { document } = createMockDocument(['root']);
    const root = document.getElementById('root');
    const item = document.createElement('button');
    item.className = 'row-btn';
    item.classList.add('row-btn');
    const span = document.createElement('span');
    item.appendChild(span);
    root.appendChild(item);

    const noopUnsub = Utils.delegate(null, 'click', '.row-btn', () => {});
    assert.equal(typeof noopUnsub, 'function');
    noopUnsub();

    const hits = [];
    const unsub = Utils.delegate(root, 'click', '.row-btn', (_e, target) => hits.push(target));
    span.dispatch('click');
    root.dispatch('click');
    assert.equal(hits.length, 1);
    assert.equal(hits[0], item);

    // target 无 closest 方法时安全跳过
    const handlers = root.listeners.get('click') || [];
    handlers.forEach((h) => h({ target: {} }));
    assert.equal(hits.length, 1);

    unsub();
    span.dispatch('click');
    assert.equal(hits.length, 1);

    const ac = new AbortController();
    Utils.delegate(root, 'click', '.row-btn', (_e, target) => hits.push(target), { signal: ac.signal });
    span.dispatch('click');
    assert.equal(hits.length, 2);
    ac.abort();
    span.dispatch('click');
    assert.equal(hits.length, 2);
  });

  test.it('EpubSanitizer.expandSelfClosingNonVoidTags 展开非 void 标签并保护 void 标签/注释/CDATA/脚本样式/属性值', () => {
    assert.equal(EpubSanitizer.expandSelfClosingNonVoidTags(''), '');
    assert.equal(EpubSanitizer.expandSelfClosingNonVoidTags(null), '');
    assert.equal(EpubSanitizer.expandSelfClosingNonVoidTags('<p>plain</p>'), '<p>plain</p>');

    const input = [
      '<head><title/><meta charset="utf-8"/><link rel="stylesheet" href="a.css"/></head>',
      '<body>',
      '<a id="fn-1" data-label="a/>b"/>',
      '<epub:trigger id="t1"/>',
      '<img src="pic.png"/><br/><hr/><input type="text"/><source src="a.mp3"/><wbr/>',
      '<!-- <div id="in-comment"/> -->',
      '<![CDATA[<span id="in-cdata"/>]]>',
      '<script>var x = "<p/>";</script>',
      '<style>/* <div/> */</style>',
      '</body>'
    ].join('');

    const out = EpubSanitizer.expandSelfClosingNonVoidTags(input);
    assert.ok(out.includes('<title></title>'));
    assert.ok(out.includes('<a id="fn-1" data-label="a/>b"></a>'));
    assert.ok(out.includes('<epub:trigger id="t1"></epub:trigger>'));
    assert.ok(out.includes('<img src="pic.png"/>'));
    assert.ok(out.includes('<br/><hr/><input type="text"/><source src="a.mp3"/><wbr/>'));
    assert.ok(out.includes('<!-- <div id="in-comment"/> -->'));
    assert.ok(out.includes('<![CDATA[<span id="in-cdata"/>]]>'));
    assert.ok(out.includes('<script>var x = "<p/>";</script>'));
    assert.ok(out.includes('<style>/* <div/> */</style>'));
  });

  test.it('EpubSanitizer.sanitizeSubtree 按 chapter 与 footnote 两种安全档位精准清洗子树', () => {
    function makeNode(tagName, attrs = {}) {
      const map = new Map(Object.entries(attrs));
      return {
        tagName: tagName.toUpperCase(),
        parentNode: null,
        children: [],
        get attributes() {
          return Array.from(map.entries()).map(([name, value]) => ({ name, value }));
        },
        hasAttribute(k) { return map.has(k); },
        getAttribute(k) { return map.has(k) ? map.get(k) : null; },
        removeAttribute(k) { map.delete(k); },
        appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
        remove() {
          if (!this.parentNode) return;
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        },
        replaceWith(other) {
          if (!this.parentNode) return;
          const idx = this.parentNode.children.indexOf(this);
          other.parentNode = this.parentNode;
          if (idx >= 0) this.parentNode.children.splice(idx, 1, other);
          this.parentNode = null;
        },
        querySelectorAll(sel) {
          const all = [];
          const walk = (n) => {
            for (const c of n.children || []) {
              if (c.tagName) all.push(c);
              walk(c);
            }
          };
          walk(this);
          if (sel === '*') return all;
          const tags = new Set(sel.split(',').map((s) => s.trim().split('[')[0].toLowerCase()));
          return all.filter((n) => tags.has(n.tagName.toLowerCase()));
        },
        ownerDocument: { createTextNode: (t) => ({ nodeType: 3, textContent: t, children: [] }) }
      };
    }

    const chRoot = makeNode('div');
    const sc = makeNode('script');
    const link = makeNode('a', {
      href: 'javascript:alert(1)',
      target: '_blank',
      onclick: 'evil()',
      ping: 'https://track.example',
      class: 'keep-cls'
    });
    chRoot.appendChild(sc);
    chRoot.appendChild(link);
    EpubSanitizer.sanitizeSubtree(chRoot, 'chapter');
    assert.equal(chRoot.querySelectorAll('script').length, 0);
    assert.equal(link.getAttribute('href'), null);
    assert.equal(link.getAttribute('target'), null);
    assert.equal(link.getAttribute('onclick'), null);
    assert.equal(link.getAttribute('ping'), null);
    assert.equal(link.getAttribute('class'), 'keep-cls');

    const fnRoot = makeNode('div');
    const p = makeNode('p', { class: 'drop-cls', style: 'color:red' });
    const img = makeNode('img', { src: 'x.png' });
    fnRoot.appendChild(p);
    fnRoot.appendChild(img);
    EpubSanitizer.sanitizeSubtree(fnRoot);
    assert.equal(p.getAttribute('class'), null);
    assert.equal(p.getAttribute('style'), null);
    assert.equal(fnRoot.querySelectorAll('img').length, 0);
    assert.equal(fnRoot.children[1].textContent, '[插图]');
  });
});

test.describe('Utils 业务逻辑 (速度模型与 ETA)', () => {
  test.it('countReadingUnits: 按混合语言口径统计正文单位，含拉丁扩展/西里尔快路径与连字符/小数规则', () => {
    assert.equal(Utils.countReadingUnits('中文 ABC 123'), 4);
    assert.equal(Utils.countReadingUnits('日本語かなカナ한글'), 9);
    assert.equal(Utils.countReadingUnits("cafe\u0301 don't"), 2);
    assert.equal(Utils.countReadingUnits('café naïve résumé Привет мир'), 5);
    assert.equal(Utils.countReadingUnits('well-known state-of-the-art 3.14 100.5'), 4);
    assert.equal(Utils.countReadingUnits('，。！？ --'), 0);
    assert.equal(Utils.countReadingUnits(null), 0);
    assert.equal(Utils.countReadingUnits('第1章 核心概念与实践 (Chapter 2: Testing)'), 13);
    assert.equal(Utils.countReadingUnits('The quick brown fox jumps over the lazy dog.'), 9);
    assert.equal(Utils.countReadingUnits('   Hello,   world!   '), 2);
  });

  test.it('countReadingUnits: 与 Unicode 正则参考模型在全 BMP 码点上 100% 一致', () => {
    const cjkRe = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
    const cjkTest = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    const wordRe = /[\p{L}\p{N}\p{M}]+(?:['’][\p{L}\p{N}\p{M}]+)*/gu;
    function refCount(value) {
      if (!value) return 0;
      const cjkMatches = value.match(cjkRe);
      const cjkCount = cjkMatches ? cjkMatches.length : 0;
      if (cjkCount === 0) {
        const words = value.match(wordRe);
        return words ? words.length : 0;
      }
      let wordCount = 0;
      for (const m of value.matchAll(wordRe)) {
        if (!cjkTest.test(m[0])) wordCount++;
        else {
          const sub = m[0].replace(cjkRe, ' ').match(wordRe);
          if (sub) wordCount += sub.length;
        }
      }
      return cjkCount + wordCount;
    }

    const samples = [
      '', "a'b", "don't", "don’t", "a''b", "'hello'", "中文's", "don't中文", "a'中文'b",
      "cafe\u0301’s", '𠮷野家 𠀀𠀁 test', '々〇ー〜・「」『』【】—…',
      'Привет мир 123 Καλημέρα العالم', '日本語のテスト：かな・カナ・漢字・한글！', '1984年12月31日，Chapter 10: A.B.C.'
    ];
    for (const s of samples) {
      assert.equal(Utils.countReadingUnits(s), refCount(s), `Mismatch on sample: ${s}`);
    }

    let chunk = '';
    for (let cp = 0; cp <= 0xFFFF; cp++) {
      if (cp >= 0xD800 && cp <= 0xDFFF) continue;
      chunk += String.fromCodePoint(cp) + ' ';
      if (chunk.length >= 4096 || cp === 0xFFFF) {
        assert.equal(Utils.countReadingUnits(chunk), refCount(chunk), `BMP mismatch ending at U+${cp.toString(16)}`);
        chunk = '';
      }
    }
  });

  test.it('estimateRemainingMinutes: 完成/历史/实时会话/低样本边界与阈值判断', () => {
    const done = Utils.estimateRemainingMinutes({ remainingProgress: 0, cachedSpeed: { sampledSeconds: 100, sampledProgress: 0.1 } });
    assert.deepEqual(done, { minutes: 0, isEstimating: false, source: 'done' });

    const history = Utils.estimateRemainingMinutes({
      remainingProgress: 0.5,
      cachedSpeed: { sampledSeconds: 600, sampledProgress: 0.25 }
    });
    assert.deepEqual(history, { minutes: 20, isEstimating: false, source: 'history' });

    const liveSession = Utils.estimateRemainingMinutes({
      remainingProgress: 0.9,
      cachedSpeed: null,
      session: { startProgress: 0.0, lastProgress: 0.1, deltaSeconds: 120 }
    });
    assert.deepEqual(liveSession, { minutes: 18, isEstimating: false, source: 'session' });

    const tooSmallDelta = Utils.estimateRemainingMinutes({
      remainingProgress: 0.9,
      session: { startProgress: 0.1, lastProgress: 0.102, deltaSeconds: 120 }
    });
    assert.equal(tooSmallDelta.source, 'insufficient');

    const backTurned = Utils.estimateRemainingMinutes({
      remainingProgress: 0.9,
      session: { startProgress: 0.2, lastProgress: 0.1, deltaSeconds: 120 }
    });
    assert.equal(backTurned.source, 'insufficient');

    const low = Utils.estimateRemainingMinutes({
      remainingProgress: 0.8,
      cachedSpeed: { sampledSeconds: 10, sampledProgress: 0.001 }
    });
    assert.deepEqual(low, { minutes: null, isEstimating: true, source: 'insufficient' });
  });

  test.it('estimateReadingSpeed: 使用历史进度与正文量换算字速', () => {
    assert.deepEqual(
      Utils.estimateReadingSpeed({ sampledSeconds: 600, sampledProgress: 0.2, contentUnitCount: 10000, contentUnitVersion: 1 }),
      { unitsPerMinute: 200, isEstimating: false, source: 'history' }
    );
    assert.equal(
      Utils.estimateReadingSpeed({ sampledSeconds: 120, sampledProgress: 0.01, contentUnitCount: 10000, contentUnitVersion: 1 }).isEstimating,
      true
    );
    assert.equal(Utils.estimateReadingSpeed({ sampledSeconds: 600, sampledProgress: 0.2 }).source, 'insufficient');
    assert.equal(
      Utils.estimateReadingSpeed({ sampledSeconds: 600, sampledProgress: 0.2, contentUnitCount: 0, contentUnitVersion: 1 }).source,
      'unavailable'
    );
    assert.equal(Utils.estimateReadingSpeed(null, 'failed').source, 'unavailable');
  });

  test.it('normalizePercent: 归一化脏进度输入', () => {
    assert.equal(Utils.normalizePercent(42.5), 42.5);
    assert.equal(Utils.normalizePercent('88.8'), 88.8);
    assert.equal(Utils.normalizePercent(-12), 0);
    assert.equal(Utils.normalizePercent(130), 100);
    assert.equal(Utils.normalizePercent('12; width:999px'), 0);
    assert.equal(Utils.normalizePercent(null), 0);
    assert.equal(Utils.normalizePercent(Infinity), 0);
  });
});

test.describe('安全与注入防护 (Utils)', () => {
  test.it('sanitizeColor 与 resolveDisplayColor 严格白名单校验与兜底', () => {
    assert.equal(Utils.sanitizeColor('#ABC'), '#ABC');
    assert.equal(Utils.sanitizeColor('#AbCd'), '#AbCd');
    assert.equal(Utils.sanitizeColor('#123456'), '#123456');
    assert.equal(Utils.sanitizeColor('#123456Ff'), '#123456Ff');
    assert.equal(Utils.sanitizeColor('transparent'), 'transparent');

    const rejected = [
      null, '', '#12', '#12345', '#1234567', '#123456789',
      'rgb(255,0,0)', 'rgba(0,0,0,0)', 'hsl(0, 100%, 50%)',
      'red; background: url(//evil.co)', '#ff0000; color: red',
      '-moz-binding:url(http://evil)', 'expression(alert(1))', 'url(javascript:alert(1))'
    ];
    for (const bad of rejected) {
      assert.equal(Utils.sanitizeColor(bad), '#ffeb3b', `Should reject: ${bad}`);
    }

    assert.equal(Utils.resolveDisplayColor('#abc'), '#abc');
    assert.equal(Utils.resolveDisplayColor('transparent'), '#ffeb3b');
    assert.equal(Utils.resolveDisplayColor(null), '#ffeb3b');
    assert.equal(Utils.resolveDisplayColor('red; display:none'), '#ffeb3b');
  });

  test.it('isRemoteResourceUrl 与 stripRemoteCssResources 完整边界（协议/引号/转义/空壳/@import）', () => {
    assert.equal(Utils.sanitizeAuthorCss, undefined, 'EpubSanitizer 不得动态混入 window.Utils');
    assert.equal(EpubSanitizer.isRemoteResourceUrl('HTTPS://cdn.example.com/a.woff2'), true);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('http://cdn.example.com/a.css'), true);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('//cdn.example.com/a.woff2'), true);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('ftp://files.example.com/a.ttf'), true);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('ws://socket.example.com'), true);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('wss://socket.example.com'), true);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('/OEBPS/Styles/main.css'), false);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('../Fonts/font.woff2'), false);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('blob:chrome-extension://id/123'), false);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('data:font/woff2;base64,AAA'), false);
    assert.equal(EpubSanitizer.isRemoteResourceUrl('#frag'), false);

    assert.equal(EpubSanitizer.stripRemoteCssResources(null), '');

    const rawCss = [
      '/* @import "https://example.com/commented.css"; */',
      '@import url("https://cdn.example.com/remote.css");',
      '@import \'http://cdn.example.com/single-quote.css\';',
      '@import "local-chapter.css" screen;',
      '@font-face { font-family: "HYQiHei"; src: url("https://fastly.jsdelivr.net/a.woff2") format("woff2"); }',
      '@font-face { font-family: "EmptySrc"; }',
      '@font-face { font-family: "MixedLocal"; src: local("PingFang SC"), url("https://cdn.example.com/pf.woff2"); }',
      '@font-face { font-family: "MixedData"; src: url("data:font/woff2;base64,AAA;BBB,CCC") format("woff2"), url(//cdn.example.com/x.woff2); }',
      'p::before { content: "a\\"b;c"; background: url(https://cdn.example.com/unquoted.png); border-image: url(\'blob:mock/ok.png\'); }'
    ].join('\n');

    const cleaned = EpubSanitizer.stripRemoteCssResources(rawCss);
    assert.ok(cleaned.includes('/* @import "https://example.com/commented.css"; */'));
    assert.ok(!cleaned.includes('cdn.example.com/remote.css'));
    assert.ok(!cleaned.includes('single-quote.css'));
    assert.ok(cleaned.includes('@import "local-chapter.css" screen;'));
    assert.ok(!cleaned.includes('HYQiHei'));
    assert.ok(cleaned.includes('font-family: "EmptySrc"'));
    assert.ok(cleaned.includes('local("PingFang SC")') && !cleaned.includes('pf.woff2'));
    assert.ok(cleaned.includes('data:font/woff2;base64,AAA;BBB,CCC') && !cleaned.includes('x.woff2'));
    assert.ok(cleaned.includes('background: none'));
    assert.ok(cleaned.includes('blob:mock/ok.png'));
  });
  test.it('sanitizeSubtree: chapter 模式剥离 formaction/srcdoc，footnote 模式封禁 svg/math 与全部属性', () => {
    const makeEl = (tag, attrs = {}) => {
      const attrMap = new Map(Object.entries(attrs));
      return {
        tagName: tag.toUpperCase(),
        parentNode: null,
        removed: false,
        replacedWith: null,
        get attributes() {
          return Array.from(attrMap.entries()).map(([name, value]) => ({ name, value }));
        },
        hasAttribute: (n) => attrMap.has(n),
        removeAttribute: (n) => { attrMap.delete(n); },
        remove() { this.removed = true; },
        replaceWith(node) { this.replacedWith = node; this.removed = true; }
      };
    };

    const formBtn = makeEl('button', { formaction: 'javascript:alert(1)', onclick: 'x()', class: 'ok' });
    const tabJsLink = makeEl('a', { href: 'java\tscript:alert(1)' });
    const smilAnimate = makeEl('animate', { attributeName: 'href', to: 'https://evil.example' });
    const chapterRoot = {
      querySelectorAll: (sel) => (sel === '*' ? [formBtn, tabJsLink, smilAnimate] : (sel.includes('animate') ? [smilAnimate] : []))
    };
    EpubSanitizer.sanitizeSubtree(chapterRoot, 'chapter');
    assert.equal(formBtn.hasAttribute('formaction'), false);
    assert.equal(formBtn.hasAttribute('onclick'), false);
    assert.equal(formBtn.hasAttribute('class'), true);
    assert.equal(tabJsLink.hasAttribute('href'), false, '含控制字符的 java\\tscript: 必须被剥离');
    assert.equal(smilAnimate.removed, true, 'SVG SMIL <animate> 必须被移除');

    const strippedImgSet = EpubSanitizer.stripRemoteCssResources('div { background-image: image-set("https://evil.test/a.png" 1x, "local.png" 2x); }');
    assert.ok(!strippedImgSet.includes('https://evil.test'), 'image-set 远程裸串必须被剥离');
    assert.ok(strippedImgSet.includes('"local.png"'), 'image-set 本地图片应保留');

    const onlyRemoteImgSet = EpubSanitizer.stripRemoteCssResources('div { background-image: image-set("https://evil.test/a.png" 1x); }');
    assert.ok(onlyRemoteImgSet.includes('background-image: none;'), '全部为远程项的 image-set 应整体置为 none');

    const svgEl = makeEl('svg', { onload: 'alert(1)' });
    const mathEl = makeEl('math', {});
    const pEl = makeEl('p', { style: 'background:url(javascript:alert(1))', formaction: 'https://evil.test' });
    const footnoteRoot = {
      ownerDocument: { createTextNode: (t) => ({ nodeType: 3, textContent: t }) },
      querySelectorAll: () => [svgEl, mathEl, pEl]
    };
    EpubSanitizer.sanitizeSubtree(footnoteRoot, 'footnote');
    assert.equal(svgEl.removed, true);
    assert.equal(svgEl.replacedWith?.textContent, '[插图]');
    assert.equal(mathEl.removed, true);
    assert.equal(mathEl.replacedWith?.textContent, '[公式]');
    assert.equal(pEl.attributes.length, 0);
  });


  test.it('sanitizeAuthorCss 与 processAuthorCss 单遍净化、提层并映射 html/body/:root', () => {
    const raw = '@charset "UTF-8"; @namespace epub "http://www.idpf.org/2007/ops"; @font-face { font-family: "F"; src: url("f.woff2"); } <![CDATA[ html, body { text-align: center !important; background: url("https://evil.test/x.png"); } ]]>';
    const cleaned = EpubSanitizer.sanitizeAuthorCss(raw);
    assert.equal(/@charset/i.test(cleaned), false);
    assert.equal(/CDATA/i.test(cleaned), false);
    assert.equal(/!important/i.test(cleaned), false);
    assert.equal(cleaned.includes('evil.test'), false);
    assert.equal(cleaned.trim().endsWith('}'), true);
    assert.equal(EpubSanitizer.sanitizeAuthorCss(''), '');

    const processed = EpubSanitizer.processAuthorCss(raw, { rootSelector: ':scope' });
    assert.equal(processed.namespaces.length, 1);
    assert.equal(processed.fontFaces.length, 1);
    assert.ok(processed.body.includes(':scope {'), `html, body 应映射并去重为 :scope: ${processed.body}`);

    const folded = EpubSanitizer.processAuthorCss(
      'html body p { text-align: right; } html.calibre > body.text > p { margin: 0; } :is(html, body) h1 { font-weight: bold; } @media screen { @font-face { font-family: "M"; src: url("m.woff2"); } @keyframes fade { from { opacity: 0; } to { opacity: 1; } } }',
      { rootSelector: '.epub-chapter' }
    );
    assert.ok(folded.body.includes('.epub-chapter p {'), `html body p 应折叠为单层 .epub-chapter p: ${folded.body}`);
    assert.ok(folded.body.includes('.epub-chapter.calibre.text > p {'), `html.calibre > body.text > p 应折叠合并修饰符: ${folded.body}`);
    assert.ok(folded.body.includes(':is(.epub-chapter) h1 {'), `:is(html, body) 应递归折叠去重: ${folded.body}`);
    assert.equal(folded.fontFaces.length, 1);
    assert.equal(folded.keyframes.length, 1);
    assert.ok(folded.keyframes[0].includes('@keyframes fade'));

    // Kindle KF8 @media 归一化：amzn-kf8 映射为 all 生效，not amzn-kf8 映射为 not all 跳过，amzn-mobi 保持不生效
    const kf8 = EpubSanitizer.processAuthorCss(
      '@media amzn-kf8 { img.ornament { width: 2em; } } @media not amzn-kf8 { img.ornament { width: 100%; } } @media amzn-mobi { img.ornament { width: 90%; } }',
      { rootSelector: '.epub-chapter' }
    );
    assert.ok(kf8.body.includes('@media all { img.ornament { width: 2em; } }'), `amzn-kf8 应归一化为 @media all: ${kf8.body}`);
    assert.ok(kf8.body.includes('@media not all { img.ornament { width: 100%; } }'), `not amzn-kf8 应归一化为 @media not all: ${kf8.body}`);
    assert.ok(kf8.body.includes('@media amzn-mobi {'), `amzn-mobi 应保持不触发: ${kf8.body}`);
  });

  test.it('stripRemoteCssResources 支持嵌套 url() 的 image-set() 与 balanceCssBraces 括号配平', () => {
    const css = 'div { background-image: image-set(url("local.png") 1x, "https://evil.example/2x.png" 2x, -webkit-image-set(url("local2.png") 1x, "http://evil2.example/3x.png" 3x)); }';
    const cleaned = EpubSanitizer.stripRemoteCssResources(css);
    assert.ok(!cleaned.includes('https://evil.example/2x.png'), '嵌套 url() 后的远程 image-set 源必须被剥离');
    assert.ok(!cleaned.includes('http://evil2.example/3x.png'), '嵌套 -webkit-image-set 远程源必须被剥离');
    assert.ok(cleaned.includes('url("local.png")'), '本地 url() 应保留');

    assert.equal(EpubSanitizer.balanceCssBraces('p { color: red; }} /* } */ div { margin: 0;'), 'p { color: red; } /* } */ div { margin: 0;}');
  });

  test.it('computeWindowSpeed 与 estimateReadingSpeed 支持滑动窗口去极值均值并自动拦截异常历史速度', () => {
    assert.equal(Utils.computeWindowSpeed([]), null);
    assert.equal(Utils.computeWindowSpeed([{ units: 10, seconds: 5 }]), null, '<40 字样本应过滤');
    assert.equal(Utils.computeWindowSpeed([{ units: 500, seconds: 1 }]), null, '>1500 字/分钟异常样本应过滤');

    // 7 个样本含 1 个偏低(120)与 1 个偏高(1200)，10% 截尾去掉首尾各 1 条，剩余 5 条均值为 500
    const samples = [
      { units: 60, seconds: 30 },   // 120
      { units: 250, seconds: 30 },  // 500
      { units: 250, seconds: 30 },  // 500
      { units: 250, seconds: 30 },  // 500
      { units: 250, seconds: 30 },  // 500
      { units: 250, seconds: 30 },  // 500
      { units: 600, seconds: 30 }   // 1200
    ];
    assert.equal(Utils.computeWindowSpeed(samples), 500);

    // 历史损坏的 13000 字/分钟应被拦截回退为估算中，而不直接展示
    const corrupted = Utils.estimateReadingSpeed({
      sampledSeconds: 130,
      sampledProgress: 0.28,
      contentUnitCount: 100000,
      contentUnitVersion: 1
    });
    assert.equal(corrupted.unitsPerMinute, null);
    assert.equal(corrupted.isEstimating, true);
  });

  test.it('Cycle 1/2 回归：expandSelfClosingNonVoidTags 防 ReDoS、sanitizeSubtree 放行 SVG 公式图拦截自定义 xl:href 与 delegate 边界限制', () => {
    // 1) 长属性非自闭合标签必须在极短时间内线性完成（防灾难回溯 ReDoS）
    const nasty = '<div ' + 'a="1"   '.repeat(600) + '/>';
    const t0 = performance.now();
    const expanded = EpubSanitizer.expandSelfClosingNonVoidTags(nasty);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 100, `线性状态机耗时应 <100ms，实际 ${elapsed.toFixed(1)}ms`);
    assert.ok(expanded.endsWith('</div>'));
    assert.equal(EpubSanitizer.expandSelfClosingNonVoidTags('<textarea><a/></textarea><br/>'), '<textarea><a/></textarea><br/>');

    // 2) sanitizeSubtree: chapter 递归清洗 <template>.content 并放行 <img src="data:image/svg+xml">, 拦截 a/xl:href="javascript:"；footnote 用 localName 拦截 svg:svg
    const makeEl = (tag, attrs = {}, extra = {}) => {
      const attrMap = new Map(Object.entries(attrs));
      return {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        localName: extra.localName || (tag.includes(':') ? tag.split(':').pop().toLowerCase() : tag.toLowerCase()),
        parentNode: null,
        removed: false,
        replacedWith: null,
        content: extra.content || null,
        get attributes() {
          return Array.from(attrMap.entries()).map(([name, value]) => ({
            name,
            localName: name.includes(':') ? name.split(':').pop().toLowerCase() : name.toLowerCase(),
            value
          }));
        },
        hasAttribute: (n) => attrMap.has(n),
        removeAttribute: (n) => { attrMap.delete(n); },
        remove() { this.removed = true; },
        replaceWith(node) { this.replacedWith = node; this.removed = true; }
      };
    };
    const innerScript = makeEl('script');
    const tplEl = makeEl('template', {}, { content: { querySelectorAll: () => [innerScript] } });
    const formEl = makeEl('form', { action: 'https://evil.test' });
    const svgImg = makeEl('img', { src: 'data:image/svg+xml,<svg/>' });
    const svgAnchor = makeEl('a', { href: 'data:image/svg+xml,<svg onload=1>' });
    const xlLink = makeEl('a', { 'xl:href': 'javascript:alert(1)' });
    EpubSanitizer.sanitizeSubtree({ querySelectorAll: () => [tplEl, formEl, svgImg, svgAnchor, xlLink] }, 'chapter');
    assert.equal(innerScript.removed, true, '<template>.content 内 script 必须被递归移除');
    assert.equal(formEl.removed, true, '<form> 必须被移除');
    assert.equal(svgImg.hasAttribute('src'), true, '<img src="data:image/svg+xml..."> 矢量公式图应被放行');
    assert.equal(svgAnchor.hasAttribute('href'), false, '<a href="data:image/svg+xml..."> 必须被剥离');
    assert.equal(xlLink.hasAttribute('xl:href'), false, '自定义前缀 xl:href="javascript:" 必须按 localName 剥离');

    const nsSvg = makeEl('svg:svg', { onload: 'alert(1)' });
    EpubSanitizer.sanitizeSubtree({
      ownerDocument: { createTextNode: (t) => ({ nodeType: 3, textContent: t }) },
      querySelectorAll: () => [nsSvg]
    }, 'footnote');
    assert.equal(nsSvg.removed, true, '带 XML 前缀的 <svg:svg> 必须按 localName 封禁');

    // 3) delegate 禁止 closest 向上穿越 root 命中外部祖先
    let calls = 0;
    const outer = { id: 'outer' };
    let capturedListener = null;
    const root = {
      addEventListener: (_t, fn) => { capturedListener = fn; },
      removeEventListener: () => {},
      contains: (node) => node !== outer
    };
    Utils.delegate(root, 'click', '.item', () => { calls++; });
    capturedListener({ target: { closest: () => outer } });
    assert.equal(calls, 0, 'delegate 不得响应 root 之外的祖先匹配');

    // 4) 词法 !important 剥离保留字符串正文，balanceCssBraces 正确跳过 \\\r\n 续行
    const cssIn = 'p::before { content: "Note!important { "; } /* keep !important */ body { color: red !important; }';
    const cssOut = EpubSanitizer.sanitizeAuthorCss(cssIn);
    assert.ok(cssOut.includes('"Note!important { "'), '字符串内 !important 与左括号不得被篡改');
    assert.ok(!/color:\s*red\s*!important/i.test(cssOut), '声明级 !important 必须被剥离');
    const crlfCss = 'a { content: "line1\\\r\nline2 { "; color: blue; }';
    assert.equal(EpubSanitizer.balanceCssBraces(crlfCss), crlfCss, 'CRLF 转义续行字符串内左括号不应触发多余补右括号');
  });

  test.it('Phase 3: PREF_SCHEMA readingWidth 校验与 compressCoverBlob WebP 缩略图压缩及降级', async () => {
    assert.equal(Utils.normalizePreferences({ readingWidth: 'narrow' }).readingWidth, 'narrow');
    assert.equal(Utils.normalizePreferences({ readingWidth: 'wide' }).readingWidth, 'wide');
    assert.equal(Utils.normalizePreferences({ readingWidth: 'invalid' }).readingWidth, 'medium');

    // v3.10.0: findTocItem 对未入目拆分 spine 文件按顺序回退至最近前驱章节
    const splitToc = [
      { label: '第一章', href: 'text/part0001.html' },
      { label: '第二章', href: 'text/part0002.html' }
    ];
    const splitSpine = [
      { zipPath: 'text/part0001.html' },
      { zipPath: 'text/part0001_split_001.html' },
      { zipPath: 'text/part0002.html' }
    ];
    assert.equal(Utils.findTocItem(splitToc, 'text/part0001_split_001.html', splitSpine)?.label, '第一章');

    // 小图或 SVG 封面透传原 Blob
    const smallPng = new Blob([new Uint8Array(1024)], { type: 'image/png' });
    assert.equal(await Utils.compressCoverBlob(smallPng), smallPng);
    const bigSvg = new Blob([new Uint8Array(120 * 1024)], { type: 'image/svg+xml' });
    assert.equal(await Utils.compressCoverBlob(bigSvg), bigSvg);

    // 模拟浏览器 createImageBitmap + OffscreenCanvas 压缩大图为更小 WebP
    const bigJpg = new Blob([new Uint8Array(150 * 1024)], { type: 'image/jpeg' });
    const origCIB = global.createImageBitmap;
    const origOC = global.OffscreenCanvas;
    let closedBitmap = false;
    let drawnSize = null;
    try {
      global.createImageBitmap = async () => ({ width: 1200, height: 1600, close() { closedBitmap = true; } });
      global.OffscreenCanvas = class {
        constructor(w, h) { this.width = w; this.height = h; }
        getContext() { return { drawImage: (_bm, _x, _y, w, h) => { drawnSize = [w, h]; } }; }
        async convertToBlob(opts) {
          assert.equal(opts.type, 'image/webp');
          return new Blob([new Uint8Array(18 * 1024)], { type: 'image/webp' });
        }
      };
      const out = await Utils.compressCoverBlob(bigJpg, { maxDim: 420, quality: 0.82 });
      assert.equal(out.type, 'image/webp');
      assert.equal(out.size, 18 * 1024);
      assert.deepEqual(drawnSize, [315, 420], '应按最大边 420 等比缩放');
      assert.equal(closedBitmap, true, '压缩完成后必须关闭 ImageBitmap 释放显存');
    } finally {
      global.createImageBitmap = origCIB;
      global.OffscreenCanvas = origOC;
    }
  });
});
