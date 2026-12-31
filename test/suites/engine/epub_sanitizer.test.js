/**
 * test/suites/engine/epub_sanitizer.test.js
 * EpubSanitizer 单一安全边界测试：HTML/XHTML 展开、双档位 DOM 清洗、作者 CSS 单遍词法净化与提层。
 */
'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');

const { MockDomNode, createFidelityDOMParser } = require('../../helpers/browser_env');

function parseHtmlBody(html) {
  const Parser = createFidelityDOMParser();
  const doc = new Parser().parseFromString(`<html><body>${html}</body></html>`, 'text/html');
  return doc.body;
}

test.describe('EpubSanitizer 安全净化与 CSS 编译器', () => {
  test.it('expandSelfClosingNonVoidTags 展开非 void 标签、保护 void/注释/CDATA/脚本样式并线性防 ReDoS', () => {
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
      '<textarea><a/></textarea>',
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
    assert.ok(out.includes('<textarea><a/></textarea>'));

    // 长属性非自闭合标签必须在线性时间内完成（防灾难回溯 ReDoS）
    const nasty = '<div ' + 'a="1"   '.repeat(600) + '/>';
    const t0 = performance.now();
    const expanded = EpubSanitizer.expandSelfClosingNonVoidTags(nasty);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 100, `线性状态机耗时应 <100ms，实际 ${elapsed.toFixed(1)}ms`);
    assert.ok(expanded.endsWith('</div>'));
  });

  test.it('sanitizeSubtree(chapter) 清除危险标签/属性/SMIL/template 脚本并放行 SVG 矢量公式图', () => {
    const body = parseHtmlBody([
      '<script>evil()</script>',
      '<form action="https://evil.test"><input/></form>',
      '<a id="bad-link" href="javascript:alert(1)" target="_blank" onclick="evil()" ping="https://track.example" class="keep-cls">x</a>',
      '<button id="bad-btn" formaction="javascript:alert(1)" onclick="x()" class="ok">go</button>',
      '<a id="tab-js" href="java&#9;script:alert(1)">tab</a>',
      '<a id="xl-link" xl:href="javascript:alert(1)">xl</a>',
      '<a id="svg-a" href="data:image/svg+xml,<svg onload=1>">svg</a>',
      '<img id="svg-img" src="data:image/svg+xml,<svg/>"/>',
      '<svg><animate attributeName="href" to="https://evil.example"/></svg>',
      '<template><script>inner()</script><p>safe</p></template>'
    ].join(''));

    EpubSanitizer.sanitizeSubtree(body, 'chapter');

    assert.equal(body.querySelectorAll('script').length, 0);
    assert.equal(body.querySelectorAll('form').length, 0);
    assert.equal(body.querySelectorAll('animate').length, 0);

    const badLink = body.querySelector('#bad-link');
    assert.equal(badLink.getAttribute('href'), null);
    assert.equal(badLink.getAttribute('target'), null);
    assert.equal(badLink.getAttribute('onclick'), null);
    assert.equal(badLink.getAttribute('ping'), null);
    assert.equal(badLink.getAttribute('class'), 'keep-cls');

    const badBtn = body.querySelector('#bad-btn');
    assert.equal(badBtn.getAttribute('formaction'), null);
    assert.equal(badBtn.getAttribute('onclick'), null);
    assert.equal(badBtn.getAttribute('class'), 'ok');

    assert.equal(body.querySelector('#tab-js').getAttribute('href'), null, '含控制字符的 java\\tscript: 必须被剥离');
    assert.equal(body.querySelector('#xl-link').getAttribute('xl:href'), null, '自定义前缀 xl:href="javascript:" 必须按 localName 剥离');
    assert.equal(body.querySelector('#svg-a').getAttribute('href'), null, '<a href="data:image/svg+xml"> 必须被剥离');
    assert.ok(body.querySelector('#svg-img').getAttribute('src')?.startsWith('data:image/svg+xml'), '<img src="data:image/svg+xml"> 矢量公式图应被放行');

    const tpl = body.querySelector('template');
    assert.equal(tpl.content.querySelectorAll('script').length, 0, '<template>.content 内 script 必须被递归移除');
  });

  test.it('sanitizeSubtree(footnote) 剥离全部属性并按 localName 将 img/svg/math 降级为文本占位', () => {
    const body = parseHtmlBody([
      '<p id="p1" class="drop-cls" style="color:red" formaction="https://evil.test">正文</p>',
      '<img src="x.png"/>',
      '<svg onload="alert(1)"><circle/></svg>',
      '<math><mi>x</mi></math>',
      '<svg:svg onload="alert(1)"></svg:svg>'
    ].join(''));

    EpubSanitizer.sanitizeSubtree(body, 'footnote');

    const p = body.querySelectorAll('p')[0];
    assert.equal(p.attributes.length, 0, 'footnote 模式必须剥离元素上所有属性');
    assert.equal(body.querySelectorAll('img').length, 0);
    assert.equal(body.querySelectorAll('svg').length, 0);
    assert.equal(body.querySelectorAll('math').length, 0);
    const text = body.textContent;
    assert.ok(text.includes('[插图]'), 'img/svg 应降级为 [插图]');
    assert.ok(text.includes('[公式]'), 'math 应降级为 [公式]');
    assert.equal(body.children.every((c) => c.localName !== 'svg'), true, '带 XML 前缀的 <svg:svg> 必须按 localName 封禁');
  });

  test.it('isRemoteResourceUrl 与 stripRemoteCssResources 完整覆盖协议/引号/转义/空壳/@import/嵌套 image-set', () => {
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

    const imgSetCss = 'div { background-image: image-set(url("local.png") 1x, "https://evil.example/2x.png" 2x, -webkit-image-set(url("local2.png") 1x, "http://evil2.example/3x.png" 3x)); }';
    const cleanedImgSet = EpubSanitizer.stripRemoteCssResources(imgSetCss);
    assert.ok(!cleanedImgSet.includes('https://evil.example/2x.png'));
    assert.ok(!cleanedImgSet.includes('http://evil2.example/3x.png'));
    assert.ok(cleanedImgSet.includes('url("local.png")'));

    const onlyRemoteImgSet = EpubSanitizer.stripRemoteCssResources('div { background-image: image-set("https://evil.test/a.png" 1x); }');
    assert.ok(onlyRemoteImgSet.includes('background-image: none;'));
  });

  test.it('compileAuthorCss / processAuthorCss 词法配平、单根折叠与 KF8 归一化', () => {
    const raw = '@charset "UTF-8"; @namespace epub "http://www.idpf.org/2007/ops"; @font-face { font-family: "F"; src: url("f.woff2"); } <![CDATA[ html, body { text-align: center !important; background: url("https://evil.test/x.png"); } ]]>';
    const cleaned = EpubSanitizer.compileAuthorCss(raw, { hoist: false, mapRootSelectors: false }).body;
    assert.equal(/@charset/i.test(cleaned), false);
    assert.equal(/CDATA/i.test(cleaned), false);
    assert.equal(/!important/i.test(cleaned), false);
    assert.equal(cleaned.includes('evil.test'), false);
    assert.equal(cleaned.trim().endsWith('}'), true);
    assert.equal(EpubSanitizer.compileAuthorCss('').body, '');

    // 字符串内 !important 与左括号保护、CRLF 续行括号配平
    const cssIn = 'p::before { content: "Note!important { "; } /* keep !important */ body { color: red !important; }';
    const cssOut = EpubSanitizer.compileAuthorCss(cssIn, { hoist: false, mapRootSelectors: false }).body;
    assert.ok(cssOut.includes('"Note!important { "'));
    assert.ok(!/color:\s*red\s*!important/i.test(cssOut));
    const balanced = EpubSanitizer.compileAuthorCss('p { color: red; }} /* } */ div { margin: 0;', { hoist: false, mapRootSelectors: false, keepComments: true, stripImportant: false }).body;
    assert.equal(balanced, 'p { color: red; } /* } */ div { margin: 0;}');
    const crlfCss = 'a { content: "line1\\\r\nline2 { "; color: blue; }';
    assert.equal(EpubSanitizer.compileAuthorCss(crlfCss, { hoist: false, mapRootSelectors: false, keepComments: true, stripImportant: false }).body, crlfCss);

    // 提层与单根折叠
    const processed = EpubSanitizer.processAuthorCss(raw, { rootSelector: ':scope' });
    assert.equal(processed.namespaces.length, 1);
    assert.equal(processed.fontFaces.length, 1);
    assert.ok(processed.body.includes(':scope {'));

    const folded = EpubSanitizer.processAuthorCss(
      'html body p { text-align: right; } html.calibre > body.text > p { margin: 0; } :is(html, body) h1 { font-weight: bold; } @media screen { @font-face { font-family: "M"; src: url("m.woff2"); } @keyframes fade { from { opacity: 0; } to { opacity: 1; } } }',
      { rootSelector: '.epub-chapter' }
    );
    assert.ok(folded.body.includes('.epub-chapter p {'));
    assert.ok(folded.body.includes('.epub-chapter.calibre.text > p {'));
    assert.ok(folded.body.includes(':is(.epub-chapter) h1 {'));
    assert.equal(folded.fontFaces.length, 1);
    assert.equal(folded.keyframes.length, 1);
    assert.ok(folded.keyframes[0].includes('@keyframes fade'));

    // Kindle KF8 @media 归一化
    const kf8 = EpubSanitizer.processAuthorCss(
      '@media amzn-kf8 { img.ornament { width: 2em; } } @media not amzn-kf8 { img.ornament { width: 100%; } } @media amzn-mobi { img.ornament { width: 90%; } }',
      { rootSelector: ':scope' }
    );
    assert.ok(kf8.body.includes('@media all { img.ornament { width: 2em; } }'));
    assert.ok(kf8.body.includes('@media not all { img.ornament { width: 100%; } }'));
    assert.ok(kf8.body.includes('@media amzn-mobi {'));
  });

  test.it('T1: collectCssRefs skips comments/strings, excludes @import url() from assetUrls, and preserves CSS strings containing /* or @import', () => {
    assert.equal(typeof EpubSanitizer.collectCssRefs, 'function', 'EpubSanitizer.collectCssRefs 必须导出');
    const css = [
      '/* @import "in-comment.css"; background: url("in-comment.png"); */',
      '@import url("sub/imported.css") layer(base) screen;',
      '@import "grid.css" supports(display: grid) (min-width: 1px);',
      '@import \'anon.css\' layer;',
      'p::before { content: "/* @import \'fake.css\' */ url(\'fake.png\')"; }',
      'body { background: url("../img/bg.png"); }',
      '@font-face { font-family: "F"; src: url("fonts/a.woff2") format("woff2"); }'
    ].join('\n');

    const refs = EpubSanitizer.collectCssRefs(css);
    assert.equal(refs.imports.length, 3);
    assert.equal(refs.imports[0].rawTarget, 'sub/imported.css');
    assert.equal(refs.imports[0].cond.trim(), 'layer(base) screen');
    assert.equal(refs.imports[1].rawTarget, 'grid.css');
    assert.equal(refs.imports[1].cond.trim(), 'supports(display: grid) (min-width: 1px)');
    assert.equal(refs.imports[2].rawTarget, 'anon.css');
    assert.equal(refs.imports[2].cond.trim(), 'layer');

    assert.equal(refs.assetUrls.has('sub/imported.css'), false, '@import url(...) 不得误计入 assetUrls');
    assert.equal(refs.assetUrls.has('in-comment.png'), false, '注释内 url() 不得提取');
    assert.equal(refs.assetUrls.has('fake.png'), false, '字符串内 url() 不得提取');
    assert.equal(refs.assetUrls.has('../img/bg.png'), true);
    assert.equal(refs.assetUrls.has('fonts/a.woff2'), true);

    const compiled = EpubSanitizer.compileAuthorCss('p::before { content: "/* @import \'x\' */"; }');
    assert.ok(compiled.body.includes('"/* @import \'x\' */"'), '字符串内 /* 与 @import 必须保留');
  });

  test.it('T3: CSS backslash escape bypass (\\68 , \\h\\t\\t\\p\\s, line-continuation) is stripped and hoist mode drops leftover @import', () => {
    assert.equal(typeof EpubSanitizer.decodeCssEscapes, 'function', 'EpubSanitizer.decodeCssEscapes 必须导出');
    assert.equal(EpubSanitizer.decodeCssEscapes('\\68 ttps://evil.test/a.png'), 'https://evil.test/a.png');
    assert.equal(EpubSanitizer.decodeCssEscapes('\\h\\t\\t\\p\\s://evil.test/b.png'), 'https://evil.test/b.png');
    assert.equal(EpubSanitizer.decodeCssEscapes('ht\\\ntps://evil.test/c.png'), 'https://evil.test/c.png');
    assert.equal(EpubSanitizer.decodeCssEscapes('ht\\\r\ntps://evil.test/c2.png'), 'https://evil.test/c2.png');
    assert.equal(EpubSanitizer.decodeCssEscapes('\\2f\\2f evil.test/d.png'), '//evil.test/d.png');

    const bypassCss = [
      '@import "\\68 ttps://evil.test/imp1.css";',
      '@import "\\h\\t\\t\\p\\s://evil.test/imp2.css";',
      '@font-face { font-family: "Evil"; src: url("\\68 ttps://evil.test/f.woff2"); }',
      'a { background: url("\\68 ttps://evil.test/hex.png"); }',
      'b { background: url("\\h\\t\\t\\p\\s://evil.test/lit.png"); }',
      'c { background: url("ht\\\ntps://evil.test/cont.png"); }',
      'd { background: url(\\68 ttps://evil.test/unquoted.png); }',
      'e { background-image: image-set("\\68 ttps://evil.test/is.png" 1x); }'
    ].join('\n');

    const stripped = EpubSanitizer.stripRemoteCssResources(bypassCss);
    assert.equal(stripped.includes('evil.test'), false, `stripRemoteCssResources 必须彻底剥离全部转义绕过，实际:\n${stripped}`);

    const compiled = EpubSanitizer.compileAuthorCss('@import "leftover.css";\n@import url("data:text/css,body{}");\np { color: green; }', { hoist: true });
    assert.equal(compiled.body.includes('@import'), false, 'hoist: true 模式必须丢弃全部残留 @import');
    assert.ok(compiled.body.includes('color: green'));

    // hoist: false (stripRemoteCssResources) 仍须保留本地 @import
    const keptLocal = EpubSanitizer.stripRemoteCssResources('@import "local-keep.css" screen;\np { color: blue; }');
    assert.ok(keptLocal.includes('@import "local-keep.css" screen;'), 'hoist: false 仍应保留本地 @import');
  });

  test.it('T13: compileAuthorCss emits single :scope root without dual paginatedBody/scopedBody output and preserves stripRemoteCssResources', () => {
    const out = EpubSanitizer.compileAuthorCss(
      '@namespace epub "http://www.idpf.org/2007/ops";\nhtml.calibre > body.main p { color: red !important; }\n:root { --x: 1; }'
    );
    assert.equal(out.namespaces.length, 1);
    assert.ok(out.body.includes(':scope.calibre.main p {'), `默认应输出单 :scope 根，实际: ${out.body}`);
    assert.ok(out.body.includes(':scope { --x: 1; }'));
    assert.equal(out.paginatedBody, undefined, '不应再输出双份 paginatedBody');
    assert.equal(out.scopedBody, undefined, '不应再输出双份 scopedBody');
    assert.equal(typeof EpubSanitizer.stripRemoteCssResources, 'function', 'RTE-1: 严禁删除 EpubSanitizer.stripRemoteCssResources');
    assert.equal(EpubSanitizer.sanitizeAuthorCss, undefined, '0 引用的 sanitizeAuthorCss 应已清理');
    assert.equal(EpubSanitizer.balanceCssBraces, undefined, '0 引用的 balanceCssBraces 应已清理');
  });
});
