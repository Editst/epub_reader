'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWindowScript, createFakeClock, flushAsync, withPatchedGlobals, withMutedConsole } = require('../../helpers/browser_env');
const { createDomSandbox, createFakeBook } = require('../../helpers/renderer_dom_sandbox');

loadWindowScript('src/engine/epub-renderer.js');

test.describe('EpubRenderer 沙箱结构契约与运行态行为', () => {
  test.beforeEach(() => {
    global.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
  });

  test.it('分页加载、sandbox="allow-same-origin"、危险标签属性清理、双栏奇宽对齐及外部 link/audio 改写', async () => {
    const sb = createDomSandbox({ width: 901, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const book = createFakeBook([
        {
          href: 'ch0.xhtml',
          html: `<html><head><meta http-equiv="REFRESH" content="0"><base href="https://evil.example/"><link rel="stylesheet" href="book.css"><style>@charset "utf-8"; @namespace epub "http://www.idpf.org/2007/ops"; body { background: red !important; font-size: 9px !important; }</style></head><body name="notes" class="fn-body"><script>evil()</script><object data="x.swf"></object><embed src="x.swf"/><iframe src="https://evil.example"></iframe><audio src="media/clip.mp3"><source src="media/alt.ogg"/></audio><p onclick="evil()">Hello <a href="ch1.xhtml" target="_blank">link</a> World chapter zero</p></body></html>`
        }
      ], {
        cssByPath: { 'OEBPS/book.css': 'p { color: navy !important; }' }
      });

      await renderer.loadBook(book, {
        layout: 'paginated',
        spread: 'auto',
        typography: { fontSize: 20, lineHeight: 1.8, fontFamily: '', paragraphIndent: true },
        themeVars: { bg: '#1a1a1a', color: '#d4d0c8', accent: '#ff6b81' }
      });
      await renderer.display(0);

      assert.equal(sb.iframe.getAttribute('sandbox'), 'allow-same-origin');
      for (const badTag of ['script', 'object', 'embed', 'iframe', 'base']) {
        assert.equal(sb.iframeDoc.body.querySelectorAll(badTag).length, 0);
        assert.equal(sb.iframeDoc.head.querySelectorAll(badTag).length, 0);
      }
      assert.equal(sb.iframeDoc.head.querySelectorAll('[http-equiv="refresh"]').length, 0);

      const sec = sb.iframeDoc.getElementById('epub-stage').querySelector('.epub-chapter');
      assert.equal(sec.dataset.bodyName, 'notes');
      assert.equal(sec.querySelector('p').getAttribute('onclick'), null, '内联 on* 事件必须被剥离');
      assert.equal(sec.querySelector('a').getAttribute('target'), null, '内联 target 属性必须被剥离');
      assert.equal(sec.querySelector('audio').getAttribute('src'), 'blob:mock/OEBPS/media/clip.mp3');
      assert.equal(sec.querySelector('source').getAttribute('src'), 'blob:mock/OEBPS/media/alt.ogg');

      const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
      assert.ok(authorCss.includes('@layer epub-author'));
      assert.ok(authorCss.includes('navy'), '外部 <link rel="stylesheet"> 应经 getRewrittenCss 注入');
      assert.ok(!authorCss.includes('@charset'));
      assert.ok(!authorCss.includes('!important'));
      const nsIdx = authorCss.indexOf('@namespace');
      const layerIdx = authorCss.indexOf('@layer');
      assert.ok(nsIdx >= 0 && nsIdx < layerIdx, '@namespace 必须提到 @layer 之外顶部');

      const userCss = sb.iframeDoc.adoptedStyleSheets[2].text;
      assert.ok(userCss.includes('var(--r-bg)') && userCss.includes('var(--r-font-size)') && userCss.includes('var(--r-accent)'));
      const rootStyle = sb.iframeDoc.documentElement.style;
      assert.equal(rootStyle.getPropertyValue('--r-bg'), '#1a1a1a');
      assert.equal(rootStyle.getPropertyValue('--r-font-size'), '20px');
      assert.equal(rootStyle.getPropertyValue('--r-accent'), '#ff6b81');

      const baseCss = sb.iframeDoc.adoptedStyleSheets[0].text;
      assert.match(baseCss, /@layer reader-defaults,\s*epub-author;/);
      assert.match(baseCss, /padding:\s*24px 40px/);
      assert.match(baseCss, /width:\s*820px/);

      renderer.setTypography({ fontSize: 24, lineHeight: 2.0, fontFamily: 'sans-serif', paragraphIndent: false });
      assert.equal(rootStyle.getPropertyValue('--r-font-size'), '24px');
      assert.ok(sb.iframeDoc.adoptedStyleSheets[2].text.includes('p { text-indent: 0; }'), '关缩进时应在高于 epub-author 层强行清零 p 缩进');
      renderer.setTypography({ fontSize: 24, lineHeight: 2.0, fontFamily: 'sans-serif', paragraphIndent: true });
      assert.ok(sb.iframeDoc.adoptedStyleSheets[2].text.includes('@layer reader-defaults { p { text-indent: 2em;'), '开缩进时应置于 reader-defaults 层尊重作者居中标题');
      renderer.setThemeVars({ bg: '#f8f0dc', color: '#3e2f1c', accent: '#9e3826' });
      assert.equal(rootStyle.getPropertyValue('--r-accent'), '#9e3826');
      await renderer.setSpread('none');
      assert.match(sb.iframeDoc.adoptedStyleSheets[0].text, /column-width:\s*760px/);

      renderer.destroy();
      assert.equal(sb.iframe.onload, null);
    });
  });

  test.it('display 支持 spineIndex+ratio、searchQuery 匹配与并发 display renderSeq 取消', async () => {
    const sb = createDomSandbox({ width: 700, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      let resolveSlowCh0;
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<body><p>Alpha zero chapter text</p></body>' },
        { href: 'ch1.xhtml', html: `<body><p>${'A'.repeat(60)} target phrase here and target phrase there</p></body>` }
      ]);
      const origGetHtml = book.getSectionRawHtml.bind(book);
      let slowOnce = true;
      book.getSectionRawHtml = (i) => {
        if (i === 0 && slowOnce) {
          slowOnce = false;
          return new Promise((r) => { resolveSlowCh0 = () => r('<body><p>Slow ch0</p></body>'); });
        }
        return origGetHtml(i);
      };

      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });

      // 并发 display: 先调慢 ch0，再立刻跳 ch1 带 searchQuery
      const pSlow = renderer.display(0);
      const pFast = renderer.display({ spineIndex: 1, searchQuery: 'target phrase', occurrenceIndex: 1 });
      await pFast;
      resolveSlowCh0();
      await pSlow;

      const loc = renderer.getCurrentLocation();
      assert.equal(loc.spineIndex, 1, '并发取消后应停留在后发的 ch1');
      assert.equal(sb.win.CSS.highlights.get('search-hit')?.size, 1);

      await renderer.display({ spineIndex: 1, ratio: 0.5 });
      assert.equal(renderer.getCurrentLocation().spineIndex, 1);
      renderer.setSearchHighlight(null);
      assert.equal(sb.win.CSS.highlights.get('search-hit'), undefined);
      renderer.destroy();
    });
  });

  test.it('6 桶高亮、优先级与 W3C 自愈回写，及划词选区管线/clearNativeSelection', async () => {
    const clock = createFakeClock();
    const textRange = {
      startContainer: null,
      startOffset: 0,
      endContainer: null,
      endOffset: 9,
      getClientRects: () => [
        { left: 10, top: 20, width: 200, height: 40, right: 210, bottom: 60 },
        { left: 30, top: 25, width: 50, height: 18, right: 80, bottom: 43 }
      ],
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 200, height: 40, right: 210, bottom: 60 })
    };
    const sb = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({
      document: sb.hostDoc,
      DOMParser: sb.MockDOMParser,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const selectedEvents = [];
      const clickEvents = [];
      const repairedEvents = [];
      renderer.on('selected', (e) => selectedEvents.push(e));
      renderer.on('highlight-click', (e) => clickEvents.push(e));
      renderer.on('highlights-repaired', (e) => repairedEvents.push(e));

      const book = createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>Highlight clickable target green blue red note text</p></body>' }]);
      await renderer.loadBook(book, { layout: 'paginated' });
      await renderer.display(0);

      // 测试全部 6 桶 + 错偏移凭 quote 自愈发射 highlights-repaired（不就地篡改入参对象）+ 非法色回退 hl-yellow
      const driftedHl = { id: 'h-y', s: 0, o: 999, e: 1005, text: 'Highlight', prefix: '', suffix: ' clickable', color: '#invalid' };
      renderer.setHighlights([
        driftedHl,
        { id: 'h-g', s: 0, o: 27, e: 32, text: 'green', color: '#a5d6a7' },
        { id: 'h-b', s: 0, o: 33, e: 37, text: 'blue', color: '#90caf9' },
        { id: 'h-r', s: 0, o: 38, e: 41, text: 'red', color: '#ef9a9a' },
        { id: 'h-n', s: 0, o: 42, e: 46, text: 'note', color: 'transparent' }
      ]);

      assert.equal(driftedHl.o, 999, 'renderer 不应就地篡改外部传入高亮对象');
      assert.equal(repairedEvents.length, 1, '自愈后应触发 highlights-repaired 事件交由上层持久化');
      assert.equal(repairedEvents[0][0].o, 0, '自愈事件应携带修正后偏移 o=0');
      assert.equal(repairedEvents[0][0].e, 9, '自愈事件应携带修正后偏移 e=9');
      assert.equal(sb.win.CSS.highlights.get('hl-yellow')?.priority, 5);
      assert.equal(sb.win.CSS.highlights.get('hl-green')?.size, 1);
      assert.equal(sb.win.CSS.highlights.get('hl-blue')?.size, 1);
      assert.equal(sb.win.CSS.highlights.get('hl-red')?.size, 1);
      assert.equal(sb.win.CSS.highlights.get('hl-note')?.priority, 1);

      // 划词管线：拖拽期间 (mousedown) 抑制 selectionchange，mouseup + 30ms 后取最小面积矩形 emit('selected')
      const tn = sb.iframeDoc.createTreeWalker(sb.iframeDoc.body).nextNode();
      textRange.startContainer = tn;
      textRange.endContainer = tn;
      textRange.startOffset = 0;
      textRange.endOffset = 9;
      sb.win.setSelection({ isCollapsed: false, rangeCount: 1, getRangeAt: () => textRange, removeAllRanges() { this.removed = true; } });

      sb.iframeDoc.dispatchEvent('mousedown');
      sb.iframeDoc.dispatchEvent('selectionchange');
      await clock.advance(50);
      assert.equal(selectedEvents.length, 0, 'mousedown 拖拽期间不得触发 selected');

      sb.iframeDoc.dispatchEvent('mouseup');
      await clock.advance(35);
      assert.equal(selectedEvents.length, 1);
      assert.equal(selectedEvents[0].rect.width, 200, '_pickSelectionRect 应优先选中首行有效矩形而非最小碎片');
      assert.equal(selectedEvents[0].text, 'Highlight');

      // 空白选区忽略；clearNativeSelection 调用 removeAllRanges
      textRange.endOffset = 9;
      const spaceText = sb.iframeDoc.createTextNode('   ');
      const emptySelRange = { ...textRange, startContainer: spaceText, endContainer: spaceText, startOffset: 0, endOffset: 3 };
      sb.win.setSelection({ isCollapsed: false, rangeCount: 1, getRangeAt: () => emptySelRange, removeAllRanges() { this.removed = true; } });
      sb.iframeDoc.dispatchEvent('mouseup');
      await clock.advance(35);
      assert.equal(selectedEvents.length, 1);

      renderer.clearNativeSelection();
      assert.equal(sb.win.getSelection().removed, true);

      // highlight-click 校验 collapsed 与最小矩形
      sb.win.setSelection({ isCollapsed: true, rangeCount: 0 });
      sb.iframeDoc.dispatchEvent('click', { clientX: 450, clientY: 50 });
      assert.equal(clickEvents.length, 1);
      assert.equal(clickEvents[0].rect.width, 80);

      // 含换行/多空格但精确坐标 (o, e) 未变的高亮不得触发 highlights-repaired 死循环
      renderer.setHighlights([
        { id: 'r:0:0:9', s: 0, o: 0, e: 9, text: 'High\n  light', color: '#ffeb3b' }
      ]);
      assert.equal(repairedEvents.length, 1, '坐标未变化的高亮不应触发 highlights-repaired 死循环');

      renderer.destroy();
      assert.equal(sb.win.CSS.highlights.size, 0);
    });
  });

  test.it('scrolled 窗口滚动事件、短章补齐、prepend deltaSpan 补偿、顶部回收扣除 scrollTop 与移除 @scope CSS', async () => {
    const clock = createFakeClock();
    const sb = createDomSandbox({ width: 800, height: 600, scrollHeight: 1500 });
    await withPatchedGlobals({
      document: sb.hostDoc,
      DOMParser: sb.MockDOMParser,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const events = { activity: 0, relocated: 0 };
      renderer.on('scroll-activity', () => events.activity++);
      renderer.on('relocated', () => events.relocated++);

      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<html><head><style>.c0 { color: red; }</style></head><body><p>C0</p></body></html>' },
        { href: 'ch1.xhtml', html: '<html><head><style>.c1 { color: blue; }</style></head><body><p>C1</p></body></html>' },
        { href: 'ch2.xhtml', html: '<html><head><style>.c2 { color: green; }</style></head><body><p>C2</p></body></html>' },
        { href: 'ch3.xhtml', html: '<html><head><style>.c3 { color: gold; }</style></head><body><p>C3</p></body></html>' }
      ]);

      await renderer.loadBook(book, { layout: 'scrolled' });
      await renderer.display(0);

      const stage = sb.iframeDoc.getElementById('epub-stage');
      // 初始仅加载 ch0（scrollHeight=1500 >= 600+400 不触发短章补齐），滚动三次依次追加 ch1/ch2/ch3 并触发 ch0 顶部回收
      await clock.advance(0);
      await flushAsync();
      stage.scrollHeight = 1500;
      for (let step = 0; step < 3; step++) {
        stage.scrollTop = 1000;
        stage.dispatchEvent('scroll');
        await flushAsync();
      }
      assert.ok(events.activity >= 3);
      assert.equal(stage.scrollTop, 752, '顶部回收应扣减 offsetHeight(200) + marginBottom(48) 补偿 scrollTop');
      await clock.advance(100);
      assert.ok(events.relocated >= 1);

      await renderer.next();
      await renderer.next();
      const chs = stage.querySelectorAll('.epub-chapter');
      assert.ok(chs.length <= 3, 'scrolled 滑动窗口上限 3 章');
      assert.ok(chs.every((s) => Number(s.dataset.spineIndex) > 0), 'ch0 应已被顶部回收');
      const authorCssAfterEvict = sb.iframeDoc.adoptedStyleSheets[1].text;
      assert.ok(!authorCssAfterEvict.includes('.c0'), '回收 ch0 后其 @scope 样式应同步移出 authorSheet');

      // 向上 prepend 回上一章并验证 deltaSpan 增量补偿
      let dynamicScrollH = 1500;
      Object.defineProperty(stage, 'scrollHeight', {
        configurable: true,
        get() { return dynamicScrollH; }
      });
      const origPrepend = stage.prepend.bind(stage);
      stage.prepend = (el) => {
        dynamicScrollH += 500;
        return origPrepend(el);
      };
      stage.scrollTop = 10;
      stage.dispatchEvent('scroll');
      await flushAsync();
      assert.ok(stage.scrollTop >= 300, 'prepend 新章节后应通过 deltaSpan 向下补偿 scrollTop');

      renderer.destroy();
    });
  });

  test.it('竖排 vertical-rl 翻页与 pre-paginated resize 及边界返回值', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<body><p>竖排文本 第一页 第二页</p></body>' },
        { href: 'ch1.xhtml', html: '<body><p>竖排第二章</p></body>' }
      ], { writingMode: 'vertical-rl' });

      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
      await renderer.display(0);
      const stage = sb.iframeDoc.getElementById('epub-stage');
      stage.clientHeight = 552; // 600 - 24*2
      stage.scrollHeight = 1152; // 2 pages at step=600px (552 + 48)
      renderer.resize();

      assert.ok(sb.iframeDoc.adoptedStyleSheets[0].text.includes('writing-mode: vertical-rl;'));
      assert.ok(sb.iframeDoc.adoptedStyleSheets[0].text.includes('column-width:552px;'));
      assert.equal(await renderer.prev(), false, '首章首页 prev() 应返回 false');
      assert.equal(await renderer.next(), true);
      assert.ok(stage.scrollTop > 0, 'vertical-rl 分页下一页应沿 scrollTop 正向推进');
      assert.equal(await renderer.next(), true); // ch0 末页跨至 ch1 第 1 页
      assert.equal(renderer.getCurrentLocation().spineIndex, 1);
      assert.equal(await renderer.next(), true); // ch1 第 1 页 -> 第 2 页（scrollHeight=1152 共 2 页）
      assert.equal(await renderer.next(), false, '末章末页 next() 应返回 false');

      // 切到 fixed layout 验证 pre-paginated resize
      book.metadata.layout = 'pre-paginated';
      book.metadata.writingMode = 'horizontal-tb';
      sb.container.clientWidth = 400;
      sb.container.clientHeight = 300;
      await renderer.loadBook({
        ...createFakeBook([{ href: 'p1.xhtml', html: '<html><head><meta name="viewport" content="width=400,height=600"></head><body><p>Fixed</p></body></html>' }], { layout: 'pre-paginated' })
      }, { layout: 'paginated' });
      await renderer.display(0);
      renderer.resize();
      assert.ok(String(sb.iframeDoc.getElementById('epub-stage').querySelector('.epub-chapter').style.transform || '').includes('scale(0.5000)'));
      renderer.destroy();
    });
  });

  test.it('XHTML 回退、重叠高亮内层优先、事件路由 (<img>/SVG <image>/<a>/keydown/blank) 与远程子资源剥离', async () => {
    const sb = createDomSandbox({
      width: 800,
      height: 600,
      caretMatch: (doc) => {
        const tn = doc.createTreeWalker(doc.body).nextNode();
        return tn ? { startContainer: tn, startOffset: 6 } : null;
      }
    });
    const parserModes = [];
    const CustomParser = class {
      parseFromString(str, mode) {
        parserModes.push({ mode, str });
        if (mode === 'application/xhtml+xml' && str.includes('Tom & Jerry')) {
          const errDoc = sb.hostDoc.createElement('doc');
          errDoc.querySelector = (s) => (s === 'parsererror' ? {} : null);
          return errDoc;
        }
        return new sb.MockDOMParser().parseFromString(str);
      }
    };

    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: CustomParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const events = { clicks: [], links: [], ext: [], imgs: [], keys: [], blank: 0, wheel: 0 };
      renderer.on('highlight-click', (p) => events.clicks.push(p.highlight.id));
      renderer.on('link-click', (p) => events.links.push(p));
      renderer.on('external-link-click', (p) => events.ext.push(p.href));
      renderer.on('image-click', (p) => events.imgs.push(p.src));
      renderer.on('keydown', (e) => events.keys.push(e.key));
      renderer.on('blank-click', () => events.blank++);
      renderer.on('wheel', () => events.wheel++);

      const book = createFakeBook([{
        href: 'ch0.xhtml',
        html: `<html><head><title/><link rel="preload" as="font" href="https://fastly.jsdelivr.net/font.woff2"/><style>@import url("https://cdn.example.com/ext.css"); @font-face { font-family: "RemoteOnly"; src: url("https://fastly.jsdelivr.net/f.woff2"); } @font-face { font-family: CustomF; src: url(f.woff2); } p.scoped { color: green; }</style></head><body><p>Tom & Jerry overlap word test</p><span style="background-image: url(https://tracker.example.com/px.png);">S</span><img id="remote-img" src="https://tracker.example.com/x.png" srcset="https://tracker.example.com/2x.png 2x, local.png 1x"/><img id="local-img" src="fig.png"/><svg><image id="svg-img" href="chart.svg"/><use id="remote-use" href="https://evil.example/x.svg#a"/><use id="local-use" href="#local-symbol"/><feImage id="remote-fe" xlink:href="//evil.example/x.png"/></svg><video poster="//cdn.example.com/p.jpg" src="https://cdn.example.com/v.mp4"></video><a id="wrap-a" href="#sec3"><img id="wrap-img" src="icon.png"/></a><a id="ping-a" href="#sec3" ping="https://evil.example/ping">Ping</a><a id="ext-a" href="https://example.com/ref">Ext</a></body></html>`
      }]);

      await renderer.loadBook(book, {
        layout: 'scrolled',
        themeVars: { bg: '#1a1a1a', color: '#d4d0c8', accent: '#ff6b81' }
      });
      await renderer.display(0);

      assert.equal(parserModes[0].mode, 'application/xhtml+xml');
      assert.equal(parserModes[1].mode, 'text/html');
      assert.ok(parserModes[1].str.includes('<title></title>'));

      const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
      assert.ok(!authorCss.includes('cdn.example.com') && !authorCss.includes('RemoteOnly'));
      assert.ok(authorCss.indexOf('@font-face') < authorCss.indexOf('@scope'));

      const sec = sb.iframeDoc.getElementById('epub-stage').querySelector('.epub-chapter');
      assert.equal(sec.querySelectorAll('link').length, 0);
      assert.ok(!sec.querySelector('span').getAttribute('style').includes('tracker.example.com'));
      assert.equal(sec.querySelector('#remote-img').getAttribute('src'), null);
      assert.equal(sec.querySelector('#remote-img').getAttribute('srcset'), 'blob:mock/OEBPS/local.png 1x');
      assert.equal(sec.querySelector('video').getAttribute('src'), null);
      assert.equal(sec.querySelector('#ping-a').getAttribute('ping'), null, '<a ping> 远程探测必须剥离');
      assert.equal(sec.querySelector('#remote-use').getAttribute('href'), null, '远程 SVG <use> 必须剥离');
      assert.equal(sec.querySelector('#local-use').getAttribute('href'), '#local-symbol', '同文档 <use> 引用必须保留');
      assert.equal(sec.querySelector('#remote-fe').getAttribute('xlink:href'), null, '远程 <feImage> 必须剥离');

      // 重叠高亮内层优先
      renderer.setHighlights([
        { id: 'r:0:0:20', s: 0, o: 0, e: 20, color: '#ffeb3b' },
        { id: 'r:0:5:10', s: 0, o: 5, e: 10, color: 'transparent', note: 'inner' }
      ]);
      sb.iframeDoc.dispatchEvent('click', { clientX: 50, clientY: 50 });
      assert.equal(events.clicks[0], 'r:0:5:10');

      // <a> 包裹 <img> 走 link-click；独立 <img> 与 SVG <image> 走 image-click；外链与 keydown 路由
      sb.iframeDoc.dispatchEvent('click', { target: sec.querySelector('#wrap-img'), clientX: 10, clientY: 10 });
      assert.equal(events.links.length, 1);
      assert.equal(events.links[0].sourceSpineIndex, 0);
      assert.equal(events.imgs.length, 0);

      const localImgEl = sec.querySelector('#local-img');
      const svgImgEl = sec.querySelector('#svg-img');
      assert.ok(svgImgEl, '#svg-img 应存在于渲染章内');
      assert.equal(svgImgEl.getAttribute('href'), 'blob:mock/OEBPS/chart.svg');
      sb.iframeDoc.dispatchEvent('click', { target: localImgEl, clientX: 10, clientY: 10 });
      sb.iframeDoc.dispatchEvent('click', { target: svgImgEl, clientX: 10, clientY: 10 });
      assert.deepEqual(events.imgs, ['blob:mock/OEBPS/fig.png', 'blob:mock/OEBPS/chart.svg']);

      sb.iframeDoc.dispatchEvent('click', { target: sec.querySelector('#ext-a'), clientX: 10, clientY: 10 });
      assert.deepEqual(events.ext, ['https://example.com/ref']);

      sb.iframeDoc.dispatchEvent('click', { target: sb.iframeDoc.body, clientX: 250, clientY: 250 });
      assert.equal(events.blank, 1);

      sb.iframeDoc.dispatchEvent('keydown', { key: 'ArrowRight' });
      assert.deepEqual(events.keys, ['ArrowRight']);
      await renderer.setLayout('paginated');
      sb.iframeDoc.dispatchEvent('wheel', { deltaX: 0, deltaY: 100 });
      assert.equal(events.wheel, 1);
      renderer.destroy();
    });
  });

  test.it('mount() 中途 destroy() 立即 settle 不死锁，无效目标返回 false，补白页与假时钟下的图片解码/慢图重排（含 userNavigated 保护）', async () => {
    const clock = createFakeClock();
    const sb0 = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({
      document: sb0.hostDoc,
      DOMParser: sb0.MockDOMParser,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }, async () => {
      const r0 = EpubRenderer.create(sb0.container);
      Object.defineProperty(sb0.iframe, 'srcdoc', { configurable: true, get() { return ''; }, set() {} });
      const mountPromise = r0.mount();
      r0.destroy();
      const outcome = await Promise.race([
        mountPromise.then(() => 'resolved', (err) => `rejected:${err.name}`),
        flushAsync().then(() => 'hung')
      ]);
      assert.notEqual(outcome, 'hung');

      // 图片解码/慢图重排（width=800 对应单列 step=768px，3104px=4页，3872px=5页）
      const sb = createDomSandbox({ width: 800, height: 600 });
      let stageWidth = 1568;
      let fragRel = 800;
      const wrappedSet = Object.getOwnPropertyDescriptor(sb.iframe, 'srcdoc').set;
      Object.defineProperty(sb.iframe, 'srcdoc', {
        configurable: true,
        get() { return sb.iframe._srcdoc || ''; },
        set(v) {
          wrappedSet.call(sb.iframe, v);
          const st = sb.iframeDoc.getElementById('epub-stage');
          Object.defineProperty(st, 'scrollWidth', { configurable: true, get() { return stageWidth; } });
        }
      });
      const origCreateRange = sb.iframeDoc.createRange.bind(sb.iframeDoc);
      sb.iframeDoc.createRange = () => {
        const r = origCreateRange();
        r.getBoundingClientRect = () => {
          const st = sb.iframeDoc.getElementById('epub-stage');
          const left = 40 + fragRel - (st ? st.scrollLeft : 0);
          return { left, top: 40, width: 100, height: 24, right: left + 100, bottom: 64 };
        };
        return r;
      };

      const ImgParser = class {
        parseFromString(raw) {
          const d = new sb.MockDOMParser().parseFromString(raw);
          for (const img of d.body.querySelectorAll('img')) img.complete = false;
          return d;
        }
      };

      await withPatchedGlobals({
        document: sb.hostDoc,
        DOMParser: ImgParser,
        CSS: { escape: (s) => String(s) }
      }, async () => {
        const renderer = EpubRenderer.create(sb.container);
        const book = createFakeBook([
          { href: 'ch0.xhtml', html: '<body><p>Ch0</p><img id="c0-1" src="a.png"/><img id="c0-2" src="b.png"/></body>' },
          { href: 'ch1.xhtml', html: '<body><p>Ch1</p><img id="c1-1" src="c.png"/><img id="c1-2" src="d.png"/><h2 id="sec006">Target</h2></body>' }
        ]);
        await renderer.loadBook(book, { layout: 'paginated', spread: 'auto' });
        await withMutedConsole(async (logs) => {
          assert.equal(await renderer.display('missing.xhtml'), false);
          assert.ok(logs.warn.some((m) => /unresolved display target/.test(m)));
        });

        // 1. 跨章带 #sec006 跳转：窗口内 img1 解码 + 超时后 img2 晚到重排
        const jumpPromise = renderer.display('ch1.xhtml#sec006');
        await flushAsync();
        const ch1Imgs = sb.iframeDoc.getElementById('epub-stage').querySelectorAll('img');
        stageWidth = 3104;
        fragRel = 2350;
        ch1Imgs[0].complete = true;
        ch1Imgs[0].dispatchEvent('load');
        await clock.advance(410);
        await jumpPromise;

        assert.equal(renderer.getCurrentLocation().page, 4);
        assert.equal(renderer.getCurrentLocation().total, 4);

        stageWidth = 3872;
        fragRel = 3120;
        ch1Imgs[1].complete = true;
        ch1Imgs[1].dispatchEvent('load');
        await clock.advance(20);
        assert.equal(renderer.getCurrentLocation().page, 5, '慢图晚到应重定位到 #sec006 所在第 5 页');

        // 2. prev() 跨章回翻 ch0 追齐末页，同时检验奇数列 spacer 与 userNavigated 后慢图不再跳页
        const resetCh1 = renderer.display({ spineIndex: 1 });
        await flushAsync();
        await clock.advance(410);
        await resetCh1;
        stageWidth = 1568;
        const prevPromise = renderer.prev();
        await flushAsync();
        const ch0Imgs = sb.iframeDoc.getElementById('epub-stage').querySelectorAll('img');
        stageWidth = 3104;
        ch0Imgs[0].complete = true;
        ch0Imgs[0].dispatchEvent('load');
        await clock.advance(410);
        await prevPromise;
        assert.equal(renderer.getCurrentLocation().spineIndex, 0);
        assert.equal(renderer.getCurrentLocation().page, 4);

        // 手动翻回第 3 页 (userNavigated=true) 后 ch0_2 慢图晚到扩页 -> 只重算页数，保持用户停留的第 3 页
        await renderer.prev();
        assert.equal(renderer.getCurrentLocation().page, 3);
        fragRel = 1580; // 第 3 页锚点相对位置 (2 * 768 + 44)
        stageWidth = 3872;
        ch0Imgs[1].complete = true;
        ch0Imgs[1].dispatchEvent('load');
        await clock.advance(20);
        assert.equal(renderer.getCurrentLocation().page, 3, 'userNavigated=true 时慢图晚到不得强制跳回旧目标末页');
        assert.equal(renderer.getCurrentLocation().total, 5);

        renderer.destroy();
      });

      // 双栏奇数列 .epub-tail-spacer 检验 (width=920, two-col, scrollWidth=1350 -> 3 cols -> 插入 1 个 spacer)
      const sbWide = createDomSandbox({ width: 920, height: 600 });
      await withPatchedGlobals({ document: sbWide.hostDoc, DOMParser: sbWide.MockDOMParser }, async () => {
        const rWide = EpubRenderer.create(sbWide.container);
        await rWide.loadBook(createFakeBook([{ href: 'ch0.xhtml', html: '<body><p>Wide</p></body>' }]), { layout: 'paginated', spread: 'auto' });
        await rWide.display(0);
        sbWide.iframeDoc.getElementById('epub-stage').scrollWidth = 1350;
        rWide.resize();
        assert.equal(sbWide.iframeDoc.getElementById('epub-stage').classList.contains('has-odd-tail'), true);
        assert.equal(sbWide.iframeDoc.getElementById('epub-stage').querySelectorAll('.epub-tail-spacer').length, 0);
        rWide.destroy();
      });
    });
  });

  test.it('翻页热路径单次 capturePageStart 去重、isAtChapterStart()、rewrittenCssSanitized 去重与跨章复用', async () => {
    const sb = createDomSandbox({ width: 768, height: 600 });
    let stripCalls = 0;
    const origProcess = global.EpubSanitizer.processAuthorCss;
    let captureCalls = 0;
    const origCapture = global.EpubAnchor.capturePageStart;
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      global.EpubSanitizer.processAuthorCss = (css, opts) => {
        stripCalls++;
        return origProcess.call(global.EpubSanitizer, css, opts);
      };
      global.EpubAnchor.capturePageStart = (...args) => {
        captureCalls++;
        return origCapture(...args);
      };
      try {
        const sharedCss = 'body { color: #222; }';
        const book = createFakeBook([
          { href: 'ch0.xhtml', html: '<html><head><link rel="stylesheet" href="common.css"/></head><body><p>Chapter 0</p><img loading="lazy" src="https://example.com/a.png"/></body></html>' },
          { href: 'ch1.xhtml', html: '<html><head><link rel="stylesheet" href="common.css"/></head><body><p>Chapter 1</p></body></html>' }
        ], { cssByPath: { 'OEBPS/common.css': sharedCss } });
        const renderer = EpubRenderer.create(sb.container);
        await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
        await renderer.display(0);
        assert.equal(renderer.isAtChapterStart(), false, '首章第 1 页无前章可回退，isAtChapterStart 应为 false');
        const ch0Img = sb.iframeDoc.querySelector('img');
        assert.equal(ch0Img?.getAttribute('decoding'), 'async', '应统一为图片设置 decoding="async" 而不强改 loading="eager"');
        assert.equal(ch0Img?.getAttribute('loading'), 'lazy', '分页模式不再强改 loading="eager"');
        assert.ok(stripCalls >= 1, '首章加载应经 EpubSanitizer 清洗 common.css');

        const stage = sb.iframeDoc.getElementById('epub-stage');
        stage.scrollWidth = 768 * 3;
        renderer.resize();

        await renderer.display({ spineIndex: 1 });
        stage.scrollWidth = 768 * 3;
        renderer.resize();

        assert.equal(renderer.isAtChapterStart(), true, '非首章第 1 页应判定为章首');
        captureCalls = 0;
        await renderer.next();
        assert.equal(captureCalls, 1, '同章 next() 应同步采集精确锚点（不再延迟丢位）');
        assert.equal(renderer.isAtChapterStart(), false, '第 2 页不应判定为章首');

        captureCalls = 0;
        await renderer.prev();
        assert.equal(captureCalls, 1, '同章 prev() 应同步采集精确锚点');
        assert.equal(renderer.isAtChapterStart(), true);

        // 验证滚动模式 @scope 内 body/html 规则通过 processAuthorCss 映射为 :scope
        await renderer.setLayout('scrolled');
        await renderer.display(0);
        const scrolledCss = sb.iframeDoc.adoptedStyleSheets[1].text;
        assert.ok(scrolledCss.includes('@scope (.epub-chapter[data-spine-index="0"])') && scrolledCss.includes(':scope { color: #222; }'),
          `滚动模式顶层 body 规则应映射为 :scope: ${scrolledCss}`);

        renderer.destroy();
      } finally {
        global.EpubSanitizer.processAuthorCss = origProcess;
        global.EpubAnchor.capturePageStart = origCapture;
      }
    });
  });

  test.it('每次 create() 创建隔离 iframe、destroy() 移除且跨书竖排/固定/横排切书零残留', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const verticalBook = createFakeBook([{ href: 'v.xhtml', html: '<body><p>竖排书内容</p></body>' }], { writingMode: 'vertical-rl' });
      const fixedBook = createFakeBook([{ href: 'f.xhtml', html: '<head><meta name="viewport" content="width=600, height=800"/></head><body><p>固定版式</p></body>' }], { layout: 'pre-paginated' });
      const horizBook = createFakeBook([{ href: 'h.xhtml', html: '<body><p>横排书内容</p></body>' }], { writingMode: 'horizontal-tb' });

      const r1 = EpubRenderer.create(sb.container);
      await r1.loadBook(verticalBook, { layout: 'paginated', spread: 'none' });
      await r1.display(0);
      assert.match(sb.iframeDoc.adoptedStyleSheets[0].text, /writing-mode:\s*vertical-rl/);

      // 切换固定版式再切横排
      await r1.loadBook(fixedBook, { layout: 'paginated', spread: 'none' });
      await r1.display(0);
      assert.ok(!sb.iframeDoc.adoptedStyleSheets[0].text.includes('vertical-rl'), '切书后不应残留竖排样式');
      await r1.loadBook(horizBook, { layout: 'paginated', spread: 'none' });
      await r1.display(0);
      const stageEl = sb.iframeDoc.getElementById('epub-stage');
      assert.equal(stageEl.scrollLeft, 0);
      assert.equal(stageEl.scrollTop, 0);

      let keyCalls = 0;
      r1.on('keydown', () => { keyCalls++; });
      r1.destroy();
      assert.equal(r1.iframe.parentNode, null, 'destroy 后应直接移除 iframe 由浏览器回收');

      // 第二次创建新 renderer，旧监听器已被 abort，不应触发
      const r2 = EpubRenderer.create(sb.container);
      await r2.loadBook(horizBook, { layout: 'paginated', spread: 'none' });
      let keyCalls2 = 0;
      r2.on('keydown', () => { keyCalls2++; });
      sb.iframeDoc.dispatchEvent('keydown', { key: 'ArrowRight' });
      assert.equal(keyCalls, 0, '旧 renderer 的 iframe 监听必须已注销');
      assert.equal(keyCalls2, 1, '新 renderer 仅触发一次监听');
      r2.destroy();
    });
  });

  test.it('renderer.on 与 EpubStorage.subscribeSync 支持 AbortSignal 自动退订', async () => {
    const sb = createDomSandbox({ width: 768, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const renderer = EpubRenderer.create(sb.container);
      const book = createFakeBook([{ href: 'c0.xhtml', html: '<body><p>Hello</p></body>' }]);
      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
      const ac = new AbortController();
      let calls = 0;
      renderer.on('keydown', () => { calls++; }, { signal: ac.signal });
      sb.iframeDoc.dispatchEvent('keydown', { key: 'a' });
      assert.equal(calls, 1);
      ac.abort();
      sb.iframeDoc.dispatchEvent('keydown', { key: 'b' });
      assert.equal(calls, 1, 'AbortSignal 触发后监听器应自动注销');
      // 已 abort 的 signal 注册应被忽略
      renderer.on('keydown', () => { calls++; }, { signal: ac.signal });
      sb.iframeDoc.dispatchEvent('keydown', { key: 'c' });
      assert.equal(calls, 1);
      renderer.destroy();
    });

    const ac2 = new AbortController();
    const beforeSize = EpubStorage._syncListeners.size;
    EpubStorage.subscribeSync(() => {}, { signal: ac2.signal });
    assert.equal(EpubStorage._syncListeners.size, beforeSize + 1);
    ac2.abort();
    assert.equal(EpubStorage._syncListeners.size, beforeSize, 'EpubStorage.subscribeSync 应在 AbortSignal 触发后自动退订');
    // 已 abort 的 signal 不得再注册
    EpubStorage.subscribeSync(() => {}, { signal: ac2.signal });
    assert.equal(EpubStorage._syncListeners.size, beforeSize);
  });

  test.it('Wave 1: 大小写 URL(/image-set 剥离、作者 CSS 括号配平、baseSheet 双反斜杠 noteref、滚动 releaseChapterAssets 与 linear=no 跳过', async () => {
    const sb = createDomSandbox({ width: 768, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const releasedKeepSets = [];
      const book = createFakeBook([
        {
          href: 'c0.xhtml',
          html: '<head><style>} body { color: red; </style></head><body><div style="background: URL(https://evil.example/a.png); background-image: image-set(\'https://evil.example/b.png\' 1x)"><p>Ch0</p><img src="img/a.png"/></div></body>'
        },
        { href: 'c1.xhtml', html: '<body><p>NonLinear Cover/Notes</p></body>' },
        { href: 'c2.xhtml', html: '<body><p>Ch2</p></body>' }
      ]);
      book.spine[1].linear = false;
      book.releaseChapterAssets = (keepUrls) => { releasedKeepSets.push(keepUrls); return 0; };

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
      await renderer.display(0);

      const baseCss = sb.iframeDoc.adoptedStyleSheets[0].text;
      assert.ok(baseCss.includes('a[epub\\:type~="noteref"]'), `baseSheet 必须输出合法转义选择器: ${baseCss}`);
      const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
      const openBraces = (authorCss.match(/\{/g) || []).length;
      const closeBraces = (authorCss.match(/\}/g) || []).length;
      assert.equal(openBraces, closeBraces, `authorSheet 花括号必须配平: ${authorCss}`);
      const divEl = sb.iframeDoc.body.querySelector('div');
      assert.ok(!String(divEl?.getAttribute('style') || '').includes('evil.example'), '大写 URL() 与 image-set 远程地址应被剥离');

      await renderer.next();
      assert.equal(renderer.getCurrentLocation().spineIndex, 2, 'next() 应跳过 linear=false 章节');
      const beforeReleaseCalls = releasedKeepSets.length;
      await renderer.setLayout('scrolled');
      assert.ok(releasedKeepSets.length > beforeReleaseCalls, '滚动模式渲染也应调用 releaseChapterAssets');
      renderer.destroy();
    });
  });

  test.it('同文件多 #fragment 目录偏移按章节缓存，连续定位零重复 DOM 查询', async () => {
    const sb = createDomSandbox({ width: 768, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        {
          href: 'c0.xhtml',
          html: '<body><h2 id="sec1">第一节</h2><p>第一段正文内容用于拉开偏移距离。</p><h2 id="sec2">第二节</h2><p>第二段正文内容。</p></body>'
        }
      ]);
      book.toc = [
        { label: '第一节', href: 'OEBPS/c0.xhtml#sec1', zipPath: 'OEBPS/c0.xhtml' },
        { label: '第二节', href: 'OEBPS/c0.xhtml#sec2', zipPath: 'OEBPS/c0.xhtml' }
      ];

      const origCapture = global.EpubAnchor.capturePageStart;
      let mockOffset = 0;
      global.EpubAnchor.capturePageStart = () => mockOffset;
      try {
        const renderer = EpubRenderer.create(sb.container);
        let qsCalls = 0;
        await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
        const stage = sb.iframeDoc.getElementById('epub-stage');
        const origAppend = stage.appendChild.bind(stage);
        stage.appendChild = (node) => {
          if (node && node.tagName === 'SECTION' && typeof node.querySelector === 'function') {
            const origQs = node.querySelector.bind(node);
            node.querySelector = (sel) => {
              qsCalls++;
              return origQs(sel);
            };
          }
          return origAppend(node);
        };
        await renderer.display(0);

        mockOffset = 0;
        const loc1 = renderer.getCurrentLocation();
        assert.equal(loc1.href, 'OEBPS/c0.xhtml#sec1');
        const callsAfterFirst = qsCalls;
        assert.ok(callsAfterFirst >= 2, `首次构建 tocFragments 缓存应查询两个片段 DOM，实际 ${callsAfterFirst}`);

        mockOffset = 22;
        const loc2 = renderer.getCurrentLocation();
        assert.equal(loc2.href, 'OEBPS/c0.xhtml#sec2');
        assert.equal(qsCalls, callsAfterFirst, '同章后续定位应直接命中 entry.tocFragments 缓存，不再调用 querySelector');
        renderer.destroy();
      } finally {
        global.EpubAnchor.capturePageStart = origCapture;
      }
    });
  });

  test.it('Cycle 1 回归：滚动模式末尾为 linear="no" 章节且不足一屏时不进入死循环', async () => {
    const sb = createDomSandbox({ width: 800, height: 900 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<html><body><p>Short chapter 0</p></body></html>' },
        { href: 'ch1.xhtml', html: '<html><body><p>Endnotes</p></body></html>' }
      ]);
      book.spine[0].linear = true;
      book.spine[1].linear = false;

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'scrolled', spread: 'none' });
      const stage = sb.iframeDoc.getElementById('epub-stage');
      stage.clientHeight = 900;
      stage.scrollHeight = 200; // 故意小于 clientHeight + 360 触发填充循环
      await renderer.display(0);
      await new Promise((r) => setTimeout(r, 30));
      const loc = renderer.getCurrentLocation();
      assert.equal(loc.spineIndex, 0, '遇到末尾 linear="no" 章节应优雅终止填充循环');
      renderer.destroy();
    });
  });

  test.it('Cycle 1 回归：滚动首章跟踪 usedBlobUrls 且共享 CSS 背景图在活跃章期间不被 LRU 误驱逐', async () => {
    const sb = createDomSandbox({ width: 800, height: 600, scrollHeight: 1500 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const keepSets = [];
      const cssUrl = 'blob:css-bg-1';
      const ch0ImgUrl = 'blob:ch0-img-1';
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<html><head><link rel="stylesheet" href="main.css"/></head><body><p>C0</p><img src="c0.png"/></body></html>' },
        { href: 'ch1.xhtml', html: '<html><body><p>C1</p></body></html>' }
      ]);
      book.getRewrittenCssResult = async () => ({ css: 'body { background: url("' + cssUrl + '"); }', assetUrls: new Set([cssUrl]) });
      book.getAssetBlobUrl = async (p) => (p.includes('c0.png') ? ch0ImgUrl : '');
      book.releaseChapterAssets = (keepUrls) => {
        keepSets.push(new Set(keepUrls));
        return 0;
      };

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'scrolled', spread: 'none' });
      await renderer.display(0);

      assert.ok(keepSets.length >= 1);
      const activeKeep = keepSets.at(-1);
      assert.ok(activeKeep.has(ch0ImgUrl), '_ensureScrolledWindow 首章必须追踪图片 usedBlobUrls');
      assert.ok(activeKeep.has(cssUrl), '活跃章节引用的 CSS 背景图必须纳入 keepUrls 防被 16MB LRU 误淘汰');
      renderer.destroy();
    });
  });

  test.it('v3.8 Wave 1 回归：滚动滑窗内跳章首 (offset=0) 精确落位；<html>属性迁移、@layer 媒体分层与竖排整数锁高', async () => {
    const sb = createDomSandbox({ width: 800, height: 600, scrollHeight: 1500 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<html class="calibre" lang="zh" dir="ltr"><head><style>html.calibre > body.main p { text-align: right; } @keyframes fade { from { opacity: 0; } to { opacity: 1; } }</style></head><body class="main"><p>Chapter Zero</p></body></html>' },
        { href: 'ch1.xhtml', html: '<html><body><p>Chapter One</p></body></html>' },
        { href: 'ch2.xhtml', html: '<html><body><p>Chapter Two</p></body></html>' }
      ]);

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'scrolled', spread: 'none' });
      const stage = sb.iframeDoc.getElementById('epub-stage');
      stage.scrollTop = 0;
      stage.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600 });

      await renderer.display(0);
      const sec0 = stage.childNodes[0];
      assert.ok(sec0.classList.contains('calibre') && sec0.classList.contains('main'), '<html> 与 <body> 的 class 均应迁移至 sectionEl');
      assert.equal(sec0.getAttribute('lang'), 'zh');
      assert.equal(sec0.getAttribute('dir'), 'ltr');

      const authorCss = sb.iframeDoc.adoptedStyleSheets[1]?.text || '';
      assert.ok(authorCss.includes(':scope.calibre.main p {'), `滚动模式根选择器链应折叠，实际: ${authorCss}`);
      assert.ok(authorCss.includes('@keyframes fade'), '滚动模式 @keyframes 应提层至 @scope 外');

      const baseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.ok(baseCss.includes('@layer reader-defaults { img, svg, video'), '默认 inline-size/block-size: auto 应置于 @layer reader-defaults');
      assert.ok(!baseCss.includes('height: auto;'), 'unlayered 媒体规则不得写死 height: auto 覆盖行内造字图');

      // 模拟三章滑窗就地跳至 ch0 章首（offset=0）
      await renderer.display(0);
      sec0.getBoundingClientRect = () => ({ top: -420, bottom: 180, left: 0, right: 800, width: 800, height: 600 });
      stage.scrollTop = 500;
      await renderer.display('p:0:0');
      assert.equal(stage.scrollTop, 56, '滑窗内跳往 offset=0 必须按 secRect.top - stRect.top - STAGE_PADDING_Y 精确滚回章首');

      // 竖排分页整数锁高校验
      book.metadata.writingMode = 'vertical-rl';
      await renderer.setLayout('paginated');
      const vBaseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.ok(/width:720px;height:552px;margin:0 auto/.test(vBaseCss), `竖排分页 #epub-stage 必须锁定整数宽高，实际: ${vBaseCss}`);

      // 浅色主题保留语义块底色分层，暗色主题接管底色
      renderer.setThemeVars({ bg: '#ffffff', color: '#222222', accent: '#c82342', theme: 'light' });
      const lightUserCss = sb.iframeDoc.adoptedStyleSheets[2]?.text || '';
      assert.ok(lightUserCss.includes('@layer reader-defaults { td, th, blockquote, aside, pre, code { background-color: transparent; } }'));
      renderer.setThemeVars({ bg: '#1a1a1a', color: '#d4d0c8', accent: '#ff6b81', theme: 'dark' });
      const darkUserCss = sb.iframeDoc.adoptedStyleSheets[2]?.text || '';
      assert.ok(darkUserCss.includes('.epub-chapter [style*="background" i]'));
      renderer.destroy();
    });
  });

  test.it('v3.8 Wave 2 回归：getAssetInfo 注入固有宽高跳过图片等待；相同外部 CSS 跨章零 replaceSync；高亮按章 O(1) 索引', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        { href: 'ch0.xhtml', html: '<html><head><link rel="stylesheet" href="shared.css"/></head><body><p>Alpha</p><img src="pic.png"/></body></html>' },
        { href: 'ch1.xhtml', html: '<html><head><link rel="stylesheet" href="shared.css"/></head><body><p>Beta</p></body></html>' }
      ], { cssByPath: { 'OEBPS/shared.css': 'p { color: #333; }' } });
      book.getAssetInfo = async (p) => (p.includes('pic.png') ? { url: 'blob:pic-1', width: 640, height: 480 } : { url: '', width: 0, height: 0 });

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
      let authorReplaceCalls = 0;
      const authorSheet = sb.iframeDoc.adoptedStyleSheets[1];
      const origReplace = authorSheet.replaceSync.bind(authorSheet);
      authorSheet.replaceSync = (txt) => {
        authorReplaceCalls++;
        return origReplace(txt);
      };

      const t0 = Date.now();
      await renderer.display({ spineIndex: 0, offset: 2 });
      const elapsed = Date.now() - t0;
      const img = sb.iframeDoc.querySelector('img');
      assert.equal(img?.getAttribute('width'), '640');
      assert.equal(img?.getAttribute('height'), '480');
      assert.equal(img?.getAttribute('decoding'), 'async');
      assert.ok(elapsed < 200, `已知尺寸图片应 0ms 跳过 400ms 等待，实际 ${elapsed}ms`);
      const callsAfterCh0 = authorReplaceCalls;

      await renderer.display({ spineIndex: 1 });
      assert.equal(authorReplaceCalls, callsAfterCh0, '共享相同外部 CSS 且无内联样式时切章应通过 cssSignature 跳过 replaceSync');

      // 注入 500 条其他章高亮 + 1 条当前章高亮，确认高亮精准挂载
      const hls = Array.from({ length: 500 }, (_, i) => ({ id: `r:9:${i}:${i + 1}`, s: 9, o: i, e: i + 1, color: '#ffeb3b', text: 'x' }));
      hls.push({ id: 'r:1:0:4', s: 1, o: 0, e: 4, color: '#a5d6a7', text: 'Beta' });
      renderer.setHighlights(hls);
      assert.equal(sb.win.CSS.highlights.get('hl-green')?.size, 1);
      assert.equal(sb.win.CSS.highlights.has('hl-yellow'), false);
      renderer.destroy();
    });
  });

  test.it('滚动 overflow-anchor:none、isAtChapterStart 忽略前置 linear=no、setLayout 空定位回退与 getCurrentPageRange', async () => {
    const sb = createDomSandbox({ width: 800, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        { href: 'cover.xhtml', html: '<html><body><p>Cover</p></body></html>' },
        { href: 'ch1.xhtml', html: '<html><body><p>Hello world chapter one</p></body></html>' },
        { href: 'ch2.xhtml', html: '<html><body><p>Chapter two text</p></body></html>' }
      ]);
      book.spine[0].linear = false;

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'paginated', spread: 'none' });
      await renderer.display(null);
      assert.equal(renderer.getCurrentLocation().spineIndex, 1, '默认应跳过 linear=no 的第 0 章');
      assert.equal(renderer.isAtChapterStart(), false, '前置仅有 linear=no 章节时不应判定存在前章可翻');

      const pageRange = renderer.getCurrentPageRange();
      assert.ok(pageRange && pageRange.spineIndex === 1 && pageRange.start === 0 && pageRange.end === 'Hello world chapter one'.length);

      await renderer.setLayout('scrolled');
      const baseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.ok(baseCss.includes('overflow-anchor:none'), '滚动模式 #epub-stage 必须关闭浏览器原生 overflow-anchor 防止双重补偿');

      // 即使内部 chapterIndices 清空导致 loc === null，setLayout 仍应回退 currentSpineIndex 避免白屏
      await renderer.setLayout('paginated');
      assert.equal(renderer.getCurrentLocation().spineIndex, 1);
      renderer.destroy();
    });
  });

  test.it('Phase 3: 桌面宽屏舒适阅读行宽与 CJK 排版细节仅作用于横排流式书，绝不误伤竖排与固定版式', async () => {
    const sb = createDomSandbox({ width: 1600, height: 900 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const horizBook = createFakeBook([{ href: 'c0.xhtml', html: '<html><body><p>中文排版测试正文。</p></body></html>' }]);
      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(horizBook, { layout: 'paginated', spread: 'none', typography: { readingWidth: 'narrow' } });
      await renderer.display(0);
      let baseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      const userCss = sb.iframeDoc.adoptedStyleSheets[2]?.text || '';
      assert.ok(baseCss.includes('width:640px;margin:0 auto'), `单栏 narrow 应限制 640px 居中: ${baseCss}`);
      assert.ok(userCss.includes('line-break: strict') && userCss.includes('hanging-punctuation: allow-end'), '应包含 CJK 排版细节');

      await renderer.setSpread('auto');
      baseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.ok(baseCss.includes('column-width:460px'), `双栏 narrow 单栏上限应锁定 460px: ${baseCss}`);
      assert.ok(baseCss.includes('column-gap:64px') && baseCss.includes('column-rule:1px solid'), `双栏应有 64px 栏距与中缝线: ${baseCss}`);
      renderer.setTypography({ readingWidth: 'medium' });
      baseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.ok(baseCss.includes('column-width:560px'), `双栏 medium 单栏上限应锁定 560px: ${baseCss}`);
      renderer.setTypography({ readingWidth: 'wide' });
      baseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.ok(baseCss.includes('column-width:660px'), `双栏 wide 单栏上限应锁定 660px: ${baseCss}`);

      await renderer.setLayout('scrolled');
      renderer.setTypography({ readingWidth: 'wide' });
      baseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.ok(baseCss.includes('max-width: 920px; margin-inline: auto;'), `滚动 wide 应居中限宽 920px: ${baseCss}`);
      renderer.destroy();

      // 竖排 vertical-rl 与固定版式 pre-paginated 绝不受 readingWidth 干预
      const vertBook = createFakeBook([{ href: 'v0.xhtml', html: '<html><body><p>縦書き</p></body></html>' }], { writingMode: 'vertical-rl' });
      const sbV = createDomSandbox({ width: 1600, height: 900 });
      const rV = EpubRenderer.create(sbV.container);
      await rV.loadBook(vertBook, { layout: 'scrolled', typography: { readingWidth: 'narrow' } });
      const vertCss = sbV.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.equal(vertCss.includes('max-width: 640px'), false, '竖排不得被注入横排 max-width');
      rV.destroy();

      const fixedBook = createFakeBook([{ href: 'f0.xhtml', html: '<html><body><p>Fixed</p></body></html>' }], { layout: 'pre-paginated' });
      const sbF = createDomSandbox({ width: 1600, height: 900 });
      const rF = EpubRenderer.create(sbF.container);
      await rF.loadBook(fixedBook, { layout: 'paginated', typography: { readingWidth: 'narrow' } });
      const fixedCss = sbF.iframeDoc.adoptedStyleSheets[0]?.text || '';
      assert.equal(fixedCss.includes('width:640px'), false, '固定版式不得被注入流式行宽限制');
      rF.destroy();
    });
  });

  test.it('小节装饰图/行内 SVG 尺寸保真与排版基准层：保留 HTML/SVG 固有属性、识别自然分辨率、归一化 CSS 单位与基准层细节', async () => {
    const sb = createDomSandbox({ width: 1200, height: 800 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([{
        href: 'ch0.xhtml',
        html: '<html><body>' +
          '<img id="author-px" src="ornament.png" width="32" height="32"/>' +
          '<img id="author-natural" src="ornament.png" width="600" height="600"/>' +
          '<img id="author-unit" src="ornament.png" width="2em"/>' +
          '<img id="probed-only" src="photo.png"/>' +
          '<svg id="inline-svg" width="24" height="24" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>' +
          '</body></html>'
      }]);
      book.getAssetInfo = async (p) => (
        p.includes('ornament.png')
          ? { url: 'blob:ornament', width: 600, height: 600 }
          : { url: 'blob:photo', width: 1200, height: 800 }
      );

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'paginated', spread: 'auto' });
      await renderer.display(0);

      const baseCss = sb.iframeDoc.adoptedStyleSheets[0]?.text || '';
      const userCss = sb.iframeDoc.adoptedStyleSheets[2]?.text || '';
      // 不得再对所有 img, svg, video 无差别声明 inline-size: auto; block-size: auto; 覆盖 HTML/SVG width/height
      assert.equal(
        /img,\s*svg,\s*video\s*\{[^}]*inline-size:\s*auto/.test(baseCss),
        false,
        `不得对所有 img/svg/video 声明 inline-size: auto 抹除 HTML/SVG 尺寸属性: ${baseCss}`
      );
      assert.ok(baseCss.includes('img[data-epub-intrinsic-dims] { inline-size: auto; block-size: auto; }'));
      assert.ok(baseCss.includes('img[width][height]:not([data-epub-intrinsic-dims])'));
      assert.ok(baseCss.includes('img[data-epub-attr-w] { width: var(--epub-attr-w); }'));

      // 排版基准层：暗色 SVG 继承色、hr 柔和分割线、分页防断裂、居中段/列表/单元格去缩进、块容器 border-box 与不强覆标题行距
      assert.ok(userCss.includes('svg:not([fill])'));
      assert.ok(userCss.includes('break-after: avoid;'));
      assert.ok(userCss.includes('break-before: avoid;'));
      assert.ok(userCss.includes('break-inside: avoid;'));
      assert.ok(userCss.includes('p[align="center"]') && userCss.includes('li p, td p, th p'));
      assert.ok(userCss.includes('box-sizing: border-box;'));
      assert.ok(userCss.includes('text-align: justify;') && userCss.includes('sup, sub'));
      assert.ok(userCss.includes('@layer reader-defaults { html, body { font-family: var(--r-font-family); } }'), '默认字体空值时应置于 reader-defaults 真正跟随书籍');
      assert.ok(baseCss.includes('block-size: auto; max-block-size: none; overflow: visible;'), '流式章节根容器应防护作者 body height/overflow 裁切');
      assert.equal(userCss.includes('line-height: inherit;'), false, 'unlayered 标题规则不得覆盖作者行距');

      // 显式切换字体后才 unlayered 覆写；切换深色主题自动切换暗色高亮变量与柔和亮度
      renderer.setTypography({ fontFamily: 'sans-serif' });
      const customFontUserCss = sb.iframeDoc.adoptedStyleSheets[2]?.text || '';
      assert.ok(customFontUserCss.includes('html, body, p, div, li, blockquote, dd, dt, h1, h2, h3, h4, h5, h6 { font-family: var(--r-font-family); }'));
      renderer.setThemeVars({ bg: '#1a1a1a', color: '#d4d0c8', accent: '#ff6b81', theme: 'dark' });
      assert.equal(sb.iframeDoc.documentElement.style.getPropertyValue('--r-hl-yellow'), 'rgba(250, 204, 21, 0.24)');
      assert.ok(sb.iframeDoc.adoptedStyleSheets[2].text.includes('filter: brightness(0.88)'));
      renderer.setThemeVars({ bg: '#c7e6c1', color: '#2b3a2b', accent: '#235e2c', theme: 'green' });
      assert.equal(sb.iframeDoc.documentElement.style.getPropertyValue('--r-hl-green'), 'rgba(46, 139, 87, 0.34)');

      const authorPx = sb.iframeDoc.querySelector('#author-px');
      assert.equal(authorPx.getAttribute('width'), '32');
      assert.equal(authorPx.getAttribute('height'), '32');
      assert.equal(authorPx.getAttribute('data-epub-intrinsic-dims'), null, '作者显式缩放 width/height 不得标记为引擎探测尺寸');

      const authorNatural = sb.iframeDoc.querySelector('#author-natural');
      assert.equal(authorNatural.getAttribute('data-epub-intrinsic-dims'), '1', 'HTML width/height 与原图自然分辨率完全一致时应标记以兼容单轴作者 CSS');

      const authorUnit = sb.iframeDoc.querySelector('#author-unit');
      assert.equal(authorUnit.getAttribute('data-epub-attr-w'), '1');
      assert.ok((authorUnit.getAttribute('style') || '').includes('--epub-attr-w:2em'));
      assert.equal(authorUnit.getAttribute('data-epub-intrinsic-dims'), '1', '剥离非 px 单位后可继续补充固有宽高比占位');

      const probedOnly = sb.iframeDoc.querySelector('#probed-only');
      assert.equal(probedOnly.getAttribute('width'), '1200');
      assert.equal(probedOnly.getAttribute('height'), '800');
      assert.equal(probedOnly.getAttribute('data-epub-intrinsic-dims'), '1');

      renderer.destroy();
    });
  });

  test.it('v3.10.0 回归：rel="alternate stylesheet"/media="print" 过滤、滚动快路径搜索高亮与无假页码、resize 复用预存锚点及固定版式 flexShrink', async () => {
    const sb = createDomSandbox({ width: 1000, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        {
          href: 'ch0.xhtml',
          html: '<html><head>' +
            '<link rel="stylesheet" href="main.css"/>' +
            '<link rel="alternate stylesheet" href="alt.css"/>' +
            '<link rel="stylesheet" media="print" href="print.css"/>' +
            '<link rel="stylesheet" media="(min-width: 1px)" href="cond.css"/>' +
            '<style media="print">.only-print { display: none; }</style>' +
            '</head><body><p>Alpha target keyword here</p></body></html>'
        }
      ], {
        cssByPath: {
          'OEBPS/main.css': '.main-ok { color: green; }',
          'OEBPS/alt.css': '.alt-bad { color: red; }',
          'OEBPS/print.css': '.print-bad { color: blue; }',
          'OEBPS/cond.css': '.cond-ok { color: purple; }'
        }
      });

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'scrolled', spread: 'none' });
      await renderer.display(0);

      const authorCss = sb.iframeDoc.adoptedStyleSheets[1]?.text || '';
      assert.ok(authorCss.includes('.main-ok'), '主样式表应加载');
      assert.equal(authorCss.includes('.alt-bad'), false, 'alternate stylesheet 不得加载');
      assert.equal(authorCss.includes('.print-bad') || authorCss.includes('.only-print'), false, 'media="print" 样式不得加载');
      assert.ok(authorCss.includes('@media (min-width: 1px)') && authorCss.includes('.cond-ok'), '条件 media 样式表应包入 @media');

      const locScrolled = renderer.getCurrentLocation();
      assert.equal(locScrolled.page, null, '滚动模式不应输出假页码');
      assert.equal(locScrolled.total, null, '滚动模式不应输出假总页数');

      // 滚动模式快路径搜索跳转必须同步刷新 CSS.highlights search-hit
      await renderer.display({ spineIndex: 0, searchQuery: 'keyword', occurrenceIndex: 0 });
      assert.equal(sb.win.CSS.highlights.get('search-hit')?.size, 1, '滚动滑窗快路径搜索跳转必须渲染 search-hit 高亮');

      // resize 传入 pre-resize 锚点时应优先复用该锚点
      const relocatedEvents = [];
      renderer.on('relocated', (p) => relocatedEvents.push(p));
      renderer.resize('p:0:6');
      assert.equal(relocatedEvents.at(-1)?.turnType, 'reflow');
      renderer.destroy();

      // 固定版式分页 flexShrink=0 防压扁，滚动 transformOrigin="top left" 防向右裁切
      const fixedBook = createFakeBook([
        { href: 'p0.xhtml', html: '<html><head><meta name="viewport" content="width=1600, height=2400"/></head><body><p>Page</p></body></html>' }
      ], { layout: 'pre-paginated' });
      const sbF = createDomSandbox({ width: 800, height: 600 });
      await withPatchedGlobals({ document: sbF.hostDoc, DOMParser: sbF.MockDOMParser }, async () => {
        const rF = EpubRenderer.create(sbF.container);
        await rF.loadBook(fixedBook, { layout: 'paginated' });
        await rF.display(0);
        const secPag = sbF.iframeDoc.getElementById('epub-stage').childNodes[0];
        assert.equal(secPag.style.flexShrink, '0');
        await rF.setLayout('scrolled');
        const secScr = sbF.iframeDoc.getElementById('epub-stage').childNodes[0];
        assert.equal(secScr.style.transformOrigin, 'top left');
        rF.destroy();
      });
    });
  });

  test.it('滚动模式行内 <style> 与 <style media> 单遍编译映射 :scope 并提层 @namespace', async () => {
    const sb = createDomSandbox({ width: 900, height: 600 });
    await withPatchedGlobals({ document: sb.hostDoc, DOMParser: sb.MockDOMParser }, async () => {
      const book = createFakeBook([
        {
          href: 'ch0.xhtml',
          html: [
            '<html><head>',
            '<style>body { color: crimson; }</style>',
            '<style media="(min-width: 100px)">@namespace epub "http://www.idpf.org/2007/ops"; html { letter-spacing: 0.02em; }</style>',
            '</head><body><p>Scoped inline style text</p></body></html>'
          ].join('')
        }
      ]);
      // 模拟真实 EpubBook.rewriteCssText 支持 compileBothRoots 返回编译对象
      book.rewriteCssText = async (cssText, _base, _seen, _urls, opts) => {
        if (opts && opts.compileBothRoots) {
          return EpubSanitizer.compileAuthorCss(cssText, { emitBothRoots: true });
        }
        return EpubSanitizer.compileAuthorCss(cssText, { emitBothRoots: false, hoist: false, mapRootSelectors: false, keepComments: true }).body;
      };

      const renderer = EpubRenderer.create(sb.container);
      await renderer.loadBook(book, { layout: 'scrolled' });
      await renderer.display(0);

      const authorCss = sb.iframeDoc.adoptedStyleSheets[1].text;
      assert.ok(authorCss.includes('@scope (.epub-chapter[data-spine-index="0"])'), '滚动模式应生成章节 @scope 规则');
      assert.ok(authorCss.includes(':scope { color: crimson; }'), '行内 <style> 的 body 必须映射为 :scope 而非 .epub-chapter');
      assert.ok(authorCss.startsWith('@namespace epub '), '<style media> 中的 @namespace 必须提层至样式表顶层而非留在 @media 内部');
      assert.ok(authorCss.includes('@media (min-width: 100px) {\n:scope { letter-spacing: 0.02em; }\n}'), '<style media> 规则应经 wrapCompiledWithMedia 包装');
      renderer.destroy();
    });
  });
});
