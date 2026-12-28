'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadWindowScript, withPatchedGlobals, createFidelityDOMParser } = require('../../helpers/browser_env');
const {
  TINY_PNG_BUF,
  buildZip,
  buildContainerXml,
  buildBasicEpub,
  buildCoverVariantsEpub,
  buildTocFallbackEpub,
  buildVerticalEpub,
  buildPrePaginatedEpub,
  buildEdgeCasesEpub
} = require('../../fixtures/epub_fixtures');

loadWindowScript(path.resolve('src/utils/utils.js'));
loadWindowScript(path.resolve('src/engine/epub-sanitizer.js'));
loadWindowScript(path.resolve('src/engine/epub-anchor.js'));
loadWindowScript(path.resolve('src/engine/epub-zip.js'));
loadWindowScript(path.resolve('src/engine/epub-book.js'));

const EpubBook = global.EpubBook;
const MiniDOMParser = createFidelityDOMParser();

test.describe('EpubBook 解析与资源生命周期契约', () => {
  test.it('extractSectionPlainText 同源保真提取、解码 &nbsp;(\\u00A0)、剔除 <foreignObject> 并保留 aria-hidden="false"', () => {
    withPatchedGlobals({ DOMParser: MiniDOMParser }, () => {
      const xhtml = `<?xml version="1.0" encoding="utf-8"?>
        <!DOCTYPE html>
        <!-- XML comment -->
        <html><head><title>Ignored</title><style>p{color:red}</style></head>
        <body><div><p>正文 <span>嵌套<div>深层</div></span></p><ruby>漢字<rt>かんじ</rt><rp>(</rp></ruby><div hidden="hidden">隐藏文字</div><div aria-hidden="false"><p>可见A</p></div><div data-hidden="false"><p>可见B</p></div><div title="the hidden city"><p>可见C</p></div><div aria-hidden="true"><span>真隐藏</span></div><svg><foreignObject><p>干扰SVG文字</p></foreignObject></svg><script>alert(1)</script><p>第二段&nbsp;内容&amp;&#65;&#x4E2D;<![CDATA[cdata-ok]]></p></div></body></html>`;
      const plain = EpubBook.extractSectionPlainText(xhtml).trim();
      assert.ok(plain.includes('正文 嵌套深层漢字'));
      assert.ok(plain.includes('可见A') && plain.includes('可见B') && plain.includes('可见C'));
      assert.ok(plain.includes('第二段\u00A0内容&A中cdata-ok'));
      assert.ok(!plain.includes('かんじ'));
      assert.ok(!plain.includes('隐藏文字'));
      assert.ok(!plain.includes('真隐藏'));
      assert.ok(!plain.includes('干扰SVG文字'), '<foreignObject> 内文本必须随 sanitizeSubtree 剔除');
      assert.ok(!plain.includes('alert(1)'));
      assert.ok(!plain.includes('Ignored'));
    });
  });

  test.it('解析竖排、固定版式、多级 TOC / span 分组 / NCX 回退与 XML->HTML 回退', async () => {
    await withPatchedGlobals({ DOMParser: MiniDOMParser }, async () => {
      const vertBook = await EpubBook.open(new Uint8Array(buildVerticalEpub()));
      assert.equal(vertBook.metadata.writingMode, 'vertical-rl');
      assert.equal(vertBook.spine.length, 1);
      assert.ok(vertBook.toc.length >= 1);
      vertBook.destroy();

      const fixedBook = await EpubBook.open(new Uint8Array(buildPrePaginatedEpub()));
      assert.equal(fixedBook.metadata.layout, 'pre-paginated');
      fixedBook.destroy();

      const nestedTocBook = await EpubBook.open(new Uint8Array(buildTocFallbackEpub('nested-4')));
      assert.equal(nestedTocBook.toc[0].label, 'L0');
      assert.equal(nestedTocBook.toc[0].subitems[0].subitems[0].subitems[0].subitems[0].label, 'L4 深层');
      nestedTocBook.destroy();

      const spanBook = await EpubBook.open(new Uint8Array(buildTocFallbackEpub('span-group')));
      assert.equal(spanBook.toc[0].label, '第一卷（分组无链接）');
      assert.equal(spanBook.toc[0].href, '');
      assert.equal(spanBook.toc[0].subitems[0].label, '子章一');
      spanBook.destroy();

      const ncxFallbackBook = await EpubBook.open(new Uint8Array(buildTocFallbackEpub('empty-nav-ncx-fallback')));
      assert.equal(ncxFallbackBook.toc[0].label, '卷一');
      assert.equal(ncxFallbackBook.toc[0].subitems[0].label, '第二节');
      ncxFallbackBook.destroy();

      // OPF 含未转义 & 触发 XML parsererror 后回退 text/html 成功解析
      const dirtyOpfBook = await EpubBook.open(new Uint8Array(buildZip([
        { name: 'META-INF/container.xml', data: buildContainerXml() },
        {
          name: 'OEBPS/content.opf',
          data: '<package version="3.0"><metadata><dc:title>Tom & Jerry</dc:title><dc:creator>A & B</dc:creator></metadata>' +
            '<manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>' +
            '<spine><itemref idref="c1"/></spine></package>'
        },
        { name: 'OEBPS/ch1.xhtml', data: '<html><body><p>Body & Text</p></body></html>' }
      ])));
      assert.equal(dirtyOpfBook.metadata.title, 'Tom & Jerry');
      assert.equal(dirtyOpfBook.metadata.author, 'A & B');
      dirtyOpfBook.destroy();
    });
  });

  test.it('5 级封面回退 getCoverBlob 完整优先级并过滤远程图', async () => {
    await withPatchedGlobals({ DOMParser: MiniDOMParser }, async () => {
      for (const variant of ['cover-image', 'meta-cover', 'filename', 'guide-img', 'guide-xhtml', 'first-chapter-img']) {
        const book = await EpubBook.open(new Uint8Array(buildCoverVariantsEpub(variant)));
        const cover = await book.getCoverBlob();
        assert.ok(cover instanceof Blob, `${variant} 应成功提取封面 Blob`);
        assert.equal(cover.size, TINY_PNG_BUF.length);
        book.destroy();
      }
      const remoteOnlyBook = await EpubBook.open(new Uint8Array(buildCoverVariantsEpub('remote-only')));
      assert.equal(await remoteOnlyBook.getCoverBlob(), null, '纯远程封面不得返回外链对象');
      remoteOnlyBook.destroy();
    });
  });

  test.it('真实 @import 互循环/自环防环、@media 包裹、$ token 保留及 Blob URL 全量释放', async () => {
    const revoked = [];
    let urlSeq = 0;
    await withPatchedGlobals({
      DOMParser: MiniDOMParser,
      URL: {
        createObjectURL: () => `blob:book-${++urlSeq}`,
        revokeObjectURL: (u) => revoked.push(u)
      }
    }, async () => {
      const zipBuf = buildZip([
        { name: 'META-INF/container.xml', data: buildContainerXml() },
        {
          name: 'OEBPS/content.opf',
          data: `<?xml version="1.0"?><package version="3.0" xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>CSS Cycle</dc:title></metadata><manifest><item id="c1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/><item id="cov" href="cover.xhtml" media-type="application/xhtml+xml"/><item id="c" href="Styles/a.css" media-type="text/css"/><item id="b" href="Styles/b.css" media-type="text/css"/><item id="n" href="Styles/never.css" media-type="text/css"/><item id="p" href="Images/fig (1).png" media-type="image/png"/><item id="s" href="Images/fx.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="cov"/><itemref idref="c1"/></spine></package>`
        },
        { name: 'OEBPS/cover.xhtml', data: '<html><body><img src="Images/fig (1).png"/></body></html>' },
        { name: 'OEBPS/Text/ch1.xhtml', data: '<html><head><link rel="stylesheet" href="../Styles/a.css"/></head><body><p>Dollar $&amp; token</p></body></html>' },
        { name: 'OEBPS/Images/fig (1).png', data: TINY_PNG_BUF },
        { name: 'OEBPS/Images/fx.svg', data: '<svg/>' },
        { name: 'OEBPS/Styles/never.css', data: '.never { color: red; }' },
        { name: 'OEBPS/Styles/a.css', data: '/* @import "never.css"; */\n@import "b.css" screen;\n@font-face { font-family: "F"; src: url("https://cdn.example.com/r.woff2"); }\nbody { writing-mode: vertical-rl; background: url("../Images/fig (1).png"); filter: url("../Images/fx.svg#blur"); content: "$& $$"; }' },
        { name: 'OEBPS/Styles/b.css', data: '@import "a.css";\n.from-b { color: blue; }' }
      ]);

      const book = await EpubBook.open(new Uint8Array(zipBuf));
      assert.equal(book.metadata.writingMode, 'vertical-rl', 'spine[0] 为封面时应继续扫描 spine[1]');

      const css = await book.getRewrittenCss('OEBPS/Styles/a.css');
      assert.ok(!css.includes('.never'), '注释内 @import 不得展开');
      assert.ok(css.includes('@media screen') && css.includes('.from-b'), '@import media 规则应包裹展开内容');
      assert.ok(!css.includes('cdn.example.com'), '远程源应被剥离');
      assert.ok(css.includes('$& $$'), '$& / $$ replacement tokens 应安全保留');
      assert.ok(css.includes('url("blob:book-'), '含括号路径 fig (1).png 应生成 Blob URL');
      assert.ok(css.includes('#blur")'), 'SVG 片段 #blur 应保留');

      // 并发 getAssetBlobUrl 去重与 destroy 全量释放
      const [u1, u2] = await Promise.all([
        book.getAssetBlobUrl('OEBPS/Images/fig (1).png'),
        book.getAssetBlobUrl('OEBPS/Images/fig (1).png')
      ]);
      assert.equal(u1, u2);
      const createdCount = book.blobUrls.size;
      assert.ok(createdCount >= 2, '至少创建了图/SVG 2 个 Blob URL');
      book.destroy();
      assert.equal(book.blobUrls.size, 0);
      assert.equal(revoked.length, createdCount);
    });
  });

  test.it('resolveHref 编码与大小写、progress/anchorFromProgress 字节到字符权重切换、重试及 16 章 LRU', async () => {
    await withPatchedGlobals({ DOMParser: MiniDOMParser }, async () => {
      const chapters = Array.from({ length: 18 }, (_, i) => ({
        href: i === 0 ? 'Text/Chapter One.xhtml' : `Text/ch${i}.xhtml`,
        title: `第${i + 1}章`,
        xhtml: `<html><body><p>${'词'.repeat(20 * (i + 1))}第${i + 1}章文本</p></body></html>`
      }));
      const book = await EpubBook.open(new Uint8Array(buildBasicEpub({ id: 'lru-18', title: 'LRU 18', chapters })));

      const resolved = book.resolveHref('OEBPS/Text/Chapter One.xhtml', '../text/chapter%20one.xhtml#s1');
      assert.equal(resolved.spineIndex, 0);
      assert.equal(resolved.fragment, 's1');

      // 打开前：按字节权重计算进度与反查
      const bytePos = book.anchorFromProgress(0.5);
      assert.ok(bytePos.s >= 0 && bytePos.s < 18);
      assert.ok(book.progressFromAnchor(bytePos.s, 50, 100) > 0);

      // 读取全部 18 章（exceeds SECTION_CACHE_LIMIT=16 -> spine[0] 淘汰出缓存）
      for (let i = 0; i < 18; i++) {
        assert.ok((await book.getSectionRawHtml(i)).includes(`第${i + 1}章`));
      }
      assert.ok((await book.getSectionRawHtml(0)).includes('第1章'));

      // computeReadingUnitsOnly 完成后切换为字符阅读单位权重
      const metrics = await book.computeReadingUnitsOnly();
      assert.ok(metrics.totalUnits > 0);
      const unitPos = book.anchorFromProgress(0.5);
      assert.ok(unitPos.s > 0 && unitPos.s < 18);
      const backPct = book.progressFromAnchor(unitPos.s, Math.round(unitPos.ratio * 100), 100);
      assert.ok(Math.abs(backPct - 0.5) < 0.08);
      book.destroy();
    });
  });

  test.it('边界报错、ensureMetrics 失败重试与 destroy() 打断并发资源/语料扫描', async () => {
    await withPatchedGlobals({
      DOMParser: MiniDOMParser,
      URL: { createObjectURL: () => 'blob:interrupt', revokeObjectURL: () => {} }
    }, async () => {
      // 1. 缺 container.xml / 缺 OPF / 空 spine 显式报错
      await assert.rejects(
        () => EpubBook.open(new Uint8Array(buildZip([{ name: 'other.txt', data: 'hi' }]))),
        /container\.xml/i
      );
      await assert.rejects(
        () => EpubBook.open(new Uint8Array(buildZip([{ name: 'META-INF/container.xml', data: buildContainerXml('missing.opf') }]))),
        /cannot read OPF/i
      );
      const emptySpine = buildZip([
        { name: 'META-INF/container.xml', data: buildContainerXml() },
        { name: 'OEBPS/content.opf', data: '<package version="3.0"><metadata><dc:title>E</dc:title></metadata><manifest></manifest><spine></spine></package>' }
      ]);
      await assert.rejects(() => EpubBook.open(new Uint8Array(emptySpine)), /no readable chapters|spine/i);

      // 2. computeReadingUnitsOnly 失败可重试 + destroy 中途打断返回 null/empty
      const origZipOpen = global.EpubZip.open.bind(global.EpubZip);
      let failOnce = true;
      let opened = false;
      global.EpubZip.open = async (src) => {
        const z = await origZipOpen(src);
        const origReadText = z.readText.bind(z);
        z.readText = async (p) => {
          if (opened && failOnce && p.endsWith('.xhtml')) {
            failOnce = false;
            throw new Error('transient read fail');
          }
          return origReadText(p);
        };
        return z;
      };
      // 使用 4 章夹具：EpubBook.open 只扫描前 3 章检测竖排，spine[3] 未进缓存，computeReadingUnitsOnly 必然触发 readText
      const fourChapBuf = buildBasicEpub({
        id: 'retry-4',
        title: 'Retry 4',
        chapters: [0, 1, 2, 3].map((i) => ({
          href: `ch${i}.xhtml`,
          title: `Ch${i}`,
          xhtml: `<html><body><p>Chapter ${i} content</p></body></html>`
        }))
      });
      let book;
      try {
        book = await EpubBook.open(new Uint8Array(fourChapBuf));
        opened = true;
      } finally {
        global.EpubZip.open = origZipOpen;
      }

      await assert.rejects(() => book.computeReadingUnitsOnly(), /transient read fail/);
      const recovered = await book.computeReadingUnitsOnly();
      assert.ok(recovered.totalUnits > 0);

      book.destroy();
      assert.equal(await book.getAssetBlobUrl('OEBPS/ch1.xhtml'), '');
      assert.equal(await book.getCoverBlob(), null);
      assert.equal(await book.getSectionRawHtml(0), '');
    });
  });


  test.it('computeReadingUnitsOnly / hydrateCachedUnits / getSectionPlainText / releaseChapterAssets 全链路契约', async () => {
    await withPatchedGlobals({ DOMParser: MiniDOMParser }, async () => {
      const buf = buildBasicEpub({
        id: 'units-cache-book',
        title: 'Units Cache',
        chapters: [
          { href: 'c0.xhtml', title: 'Ch0', xhtml: '<html><body><p>第一章正文内容测试二十字</p></body></html>' },
          { href: 'c1.xhtml', title: 'Ch1', xhtml: '<html><body><p>Second chapter English words here</p></body></html>' }
        ]
      });
      const book1 = await EpubBook.open(new Uint8Array(buf));
      const computed = await book1.computeReadingUnitsOnly();
      assert.ok(computed.totalUnits > 0);
      assert.equal(computed.chapterUnits.length, 2);
      assert.equal(book1.spine[0].unitCount, computed.chapterUnits[0]);

      // 另一实例热开直接 hydrateCachedUnits，零解压复用分章字数权重
      const book2 = await EpubBook.open(new Uint8Array(buf));
      assert.equal(book2.hydrateCachedUnits(computed.chapterUnits), true);
      assert.equal(book2.spine[0].unitCount, computed.chapterUnits[0]);
      assert.equal((await book2.computeReadingUnitsOnly()).totalUnits, computed.totalUnits);
      assert.equal(book2.hydrateCachedUnits([1]), false, '章数不匹配应拒绝水合');

      // 流式单章纯文本读取取代全书语料常驻（确认旧接口已移除）
      assert.equal(book2.ensureSearchCorpus, undefined);
      assert.equal(book2.releaseSearchCorpus, undefined);
      assert.equal(book2.ensureMetricsAndCorpus, undefined);
      assert.match(await book2.getSectionPlainText(0), /第一章正文内容/);
      assert.match(await book2.getSectionPlainText(1), /Second chapter English/);

      // releaseChapterAssets 精准回收指定章资源
      const released = book2.releaseChapterAssets(0);
      assert.equal(typeof released, 'number');

      // linear="no" 尾注章不计入进度分母，正文章末即可达 1.0
      const linearZip = buildZip([
        { name: 'META-INF/container.xml', data: buildContainerXml('OEBPS/content.opf') },
        {
          name: 'OEBPS/content.opf',
          data: `<?xml version="1.0"?><package version="3.0" xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Linear Test</dc:title></metadata><manifest><item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/><item id="n1" href="notes.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c0"/><itemref idref="n1" linear="no"/></spine></package>`
        },
        { name: 'OEBPS/c0.xhtml', data: '<html><body><p>正文只有这一章。</p></body></html>' },
        { name: 'OEBPS/notes.xhtml', data: '<html><body><p>冗长尾注不应该拉低正文章末进度。</p></body></html>' }
      ]);
      const linearBook = await EpubBook.open(new Uint8Array(linearZip));
      assert.equal(linearBook.spine[1].linear, false);
      assert.equal(linearBook.progressFromAnchor(0, 8, 8), 1, 'linear="no" 章节不得拉低末章进度');
      const posEnd = linearBook.anchorFromProgress(1.0);
      assert.equal(posEnd.s, 0, 'anchorFromProgress(1.0) 不得落入 linear="no" 尾注章');
      linearBook.destroy();
      book1.destroy();
      book2.destroy();
    });
  });

  test.it('Cycle 2 回归：rewriteCssText 支持合法菱形 @import 且背景图不永久 pinned 参与 LRU', async () => {
    const buf = buildBasicEpub({
      id: 'css-diamond-book',
      title: '菱形样式书',
      author: '测试作者',
      extraFiles: [
        { href: 'styles/common.css', data: '.shared { letter-spacing: 1px; }' },
        { href: 'styles/a.css', data: '@import "common.css"; .a { color: #111; }' },
        { href: 'styles/b.css', data: '@import "common.css"; .b { background: url("../images/bg.png"); }' },
        { href: 'styles/main.css', data: '@import "a.css"; @import "b.css";' },
        { href: 'images/bg.png', data: new Uint8Array(2048) }
      ],
      chapters: [
        { href: 'c1.xhtml', title: '第一章', xhtml: '<html><body><p>正文</p></body></html>' }
      ]
    });
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let seq = 0;
    const revoked = [];
    URL.createObjectURL = () => `blob:css-lru-${++seq}`;
    URL.revokeObjectURL = (u) => { revoked.push(u); };
    try {
      await withPatchedGlobals({ DOMParser: MiniDOMParser }, async () => {
        const origOpen = global.EpubZip.open;
        let cssReads = 0;
        let counting = false;
        global.EpubZip.open = async (src) => {
          const z = await origOpen(src);
          const origRT = z.readText.bind(z);
          z.readText = async (p) => {
            if (counting && String(p).endsWith('.css')) cssReads++;
            return origRT(p);
          };
          return z;
        };
        let book;
        try {
          book = await EpubBook.open(new Uint8Array(buf));
        } finally {
          global.EpubZip.open = origOpen;
        }
        const css = await book.getRewrittenCss('OEBPS/styles/main.css');
        const sharedCount = (css.match(/\.shared/g) || []).length;
        assert.equal(sharedCount, 2, '合法菱形 @import 两支均应展开 common.css，不被全局 seenSet 误杀');
        assert.equal(book.rewrittenCssSanitized, true);

        // 再次读取 main.css 与子表 common.css 均应命中重写缓存，无需重复解压
        counting = true;
        await book.getRewrittenCss('OEBPS/styles/common.css');
        await book.getRewrittenCss('OEBPS/styles/main.css');
        assert.equal(cssReads, 0, '子样式表 common.css 应与顶层样式表一样写入 rewrittenCssCache');

        // 背景图不永久 pinned，maxBytes=0 且未在 keepUrls 时应被 LRU 释放
        const released = book.releaseChapterAssets(new Set(), 0);
        assert.ok(released >= 1 && revoked.length >= 1, 'CSS 背景图应参与章节 LRU 释放而不永久常驻内存');
        book.destroy();
      });
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  test.it('可选实书（九故事）resolveHref 目录与相对路径烟雾校验', async (t) => {
    const epubPath = path.resolve('九故事 - J.D.塞林格.epub');
    if (!fs.existsSync(epubPath)) {
      t.skip('本地实书 九故事 - J.D.塞林格.epub 不存在，跳过');
      return;
    }
    await withPatchedGlobals({ DOMParser: MiniDOMParser }, async () => {
      const book = await EpubBook.open(new Uint8Array(fs.readFileSync(epubPath)));
      const coverZipPath = book.spine[0].zipPath;
      assert.ok(book.toc.length >= 11);
      for (const item of book.toc) {
        const res = book.resolveHref(coverZipPath, item.href);
        assert.ok(res.spineIndex >= 0, `目录项 "${item.label}" 应命中有效 spineIndex`);
      }
      book.destroy();
    });
  });

  test.it('v3.8 Wave 2 回归：probeImageDimensions 覆盖 PNG/GIF/WebP/JPEG；4MB 文本 LRU 与 @import supports() 语法', async () => {
    // 1. PNG (320 x 240)
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(png, 0);
    png.writeUInt32BE(320, 16);
    png.writeUInt32BE(240, 20);
    assert.deepEqual(EpubBook.probeImageDimensions(png, 'image/png'), { width: 320, height: 240 });

    // 2. GIF89a (120 x 90)
    const gif = Buffer.alloc(10);
    gif.write('GIF89a', 0, 'ascii');
    gif.writeUInt16LE(120, 6);
    gif.writeUInt16LE(90, 8);
    assert.deepEqual(EpubBook.probeImageDimensions(gif, 'image/gif'), { width: 120, height: 90 });

    // 3. WebP VP8X (800 x 600)
    const webpX = Buffer.alloc(30);
    webpX.write('RIFF', 0, 'ascii');
    webpX.write('WEBPVP8X', 8, 'ascii');
    webpX[24] = (799) & 0xFF; webpX[25] = (799 >> 8) & 0xFF; webpX[26] = (799 >> 16) & 0xFF;
    webpX[27] = (599) & 0xFF; webpX[28] = (599 >> 8) & 0xFF; webpX[29] = (599 >> 16) & 0xFF;
    assert.deepEqual(EpubBook.probeImageDimensions(webpX, 'image/webp'), { width: 800, height: 600 });

    // 4. JPEG SOF0 (1024 x 768)
    const jpg = Buffer.from([
      0xFF, 0xD8,
      0xFF, 0xE0, 0x00, 0x06, 0x4A, 0x46, 0x49, 0x46,
      0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x03, 0x00, 0x04, 0x00, 0x01, 0x01, 0x11, 0x00,
      0xFF, 0xD9
    ]);
    assert.deepEqual(EpubBook.probeImageDimensions(jpg, 'image/jpeg'), { width: 1024, height: 768 });

    // 5. @import supports(...) 无分号 EOF + 4MB sectionTextCache 命中零重复读取
    const buf = buildBasicEpub({
      id: 'wave2-book',
      title: 'Wave2',
      language: 'en',
      chapters: [
        { href: 'c0.xhtml', title: 'C0', xhtml: '<html><body><p>Hello Wave Two</p><script>alert(1)</script></body></html>' }
      ],
      extraFiles: [
        { href: 'styles/a.css', data: '@import "b.css" supports(display: grid)' },
        { href: 'styles/b.css', data: 'body p { margin: 4px; }' }
      ]
    });
    await withPatchedGlobals({ DOMParser: MiniDOMParser }, async () => {
      const origOpen = global.EpubZip.open;
      let htmlReads = 0;
      global.EpubZip.open = async (src) => {
        const z = await origOpen(src);
        const origRT = z.readText.bind(z);
        z.readText = async (p) => {
          if (String(p).endsWith('c0.xhtml')) htmlReads++;
          return origRT(p);
        };
        return z;
      };
      let book;
      try {
        book = await EpubBook.open(new Uint8Array(buf));
      } finally {
        global.EpubZip.open = origOpen;
      }
      assert.equal(htmlReads, 0, '明确 en 语种冷开应跳过前 3 章竖排预扫');
      const t1 = await book.getSectionPlainText(0);
      assert.equal(t1, 'Hello Wave Two', '剥离 sanitizeSubtree 后仍应精准剪枝 <script> 保持纯文本恒等');
      assert.equal(htmlReads, 1);
      const t2 = await book.getSectionPlainText(0);
      assert.equal(t2, t1);
      assert.equal(htmlReads, 1, '二次 getSectionPlainText 应 0ms 命中 4MB LRU 缓存');

      const cssRes = await book.getRewrittenCssResult('OEBPS/styles/a.css');
      assert.ok(cssRes.css.includes('@supports (display: grid)'), `@import supports(...) 应包为 @supports 块，实际: ${cssRes.css}`);
      assert.equal(cssRes.compiled, true);
      assert.ok(cssRes.paginatedBody.includes('.epub-chapter p') && cssRes.scopedBody.includes(':scope p'));

      // Phase 3 (GATE-2): prefetchChapterLight 仅预热 HTML+CSS 文本，零 Blob URL 分配
      let createdBlobs = 0;
      const origCreateObj = URL.createObjectURL;
      URL.createObjectURL = (...args) => { createdBlobs++; return origCreateObj.apply(URL, args); };
      try {
        const ok = await book.prefetchChapterLight(0);
        assert.equal(ok, true);
        assert.equal(createdBlobs, 0, 'prefetchChapterLight 严禁预分配图片/字体 Blob URL');
      } finally {
        URL.createObjectURL = origCreateObj;
      }
      book.destroy();
    });
  });
});
