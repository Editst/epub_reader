'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadWindowScript, withPatchedGlobals } = require('../../helpers/browser_env');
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
loadWindowScript(path.resolve('src/engine/epub-zip.js'));
loadWindowScript(path.resolve('src/engine/epub-book.js'));

const EpubBook = global.EpubBook;

class NodeMiniElement {
  constructor(tag, attrs = {}) {
    this.tagName = tag;
    this.localName = tag.includes(':') ? tag.split(':').pop() : tag;
    this._attrs = attrs;
    this.children = [];
    this._text = '';
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) { this._text = String(v ?? ''); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; }
  getAttributeNS(_ns, k) {
    for (const [key, val] of Object.entries(this._attrs)) {
      if (key === k || key.endsWith(':' + k)) return val;
    }
    return null;
  }
  getElementsByTagName(name) {
    const res = [];
    const walk = (el) => {
      for (const ch of el.children) {
        if (name === '*' || ch.tagName === name || ch.localName === name) res.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return res;
  }
  querySelector(sel) {
    if (sel === 'parsererror') return this.getElementsByTagName('parsererror')[0] || null;
    if (sel.startsWith('img')) {
      return this.getElementsByTagName('img')[0] || this.getElementsByTagName('image')[0] || null;
    }
    return this.getElementsByTagName(sel)[0] || null;
  }
}

class MiniDOMParser {
  parseFromString(str, type = 'application/xml') {
    const raw = String(str || '');
    const root = new NodeMiniElement('#document');
    if (type === 'application/xhtml+xml' || type === 'text/xml') {
      // 模拟真实 XML 解析器对未转义 & 报 parsererror
      if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(raw.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ''))) {
        root.children.push(new NodeMiniElement('parsererror'));
        return root;
      }
    }
    const stack = [root];
    const tokenRe = /<(\/?)([a-zA-Z0-9:_-]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    const clean = raw.replace(/<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->/gi, '');
    while ((m = tokenRe.exec(clean)) !== null) {
      if (m[5] !== undefined) {
        const top = stack[stack.length - 1];
        if (top && m[5]) top._text += m[5];
        continue;
      }
      const isClose = m[1] === '/';
      const tag = m[2];
      const attrStr = m[3] || '';
      const selfClose = m[4] === '/';
      if (isClose) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrs = {};
      for (const am of attrStr.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        attrs[am[1]] = am[2] !== undefined ? am[2] : am[3];
      }
      const el = new NodeMiniElement(tag, attrs);
      stack[stack.length - 1].children.push(el);
      if (!selfClose) stack.push(el);
    }
    return root;
  }
}

test.describe('EpubBook 解析与资源生命周期契约', () => {
  test.it('extractSectionPlainText 过滤不可见节点、解码数字实体与 CDATA 并保留 aria-hidden="false"', () => {
    const xhtml = `<?xml version="1.0" encoding="utf-8"?>
      <!DOCTYPE html>
      <!-- XML comment -->
      <html><head><title>Ignored</title><style>p{color:red}</style></head>
      <body><div><p>正文 <span>嵌套<div>深层</div></span></p><ruby>漢字<rt>かんじ</rt><rp>(</rp></ruby><div hidden="hidden">隐藏文字</div><div aria-hidden="false"><p>可见A</p></div><div data-hidden="false"><p>可见B</p></div><div title="the hidden city"><p>可见C</p></div><div aria-hidden="true"><span>真隐藏</span></div><script>alert(1)</script><p>第二段&nbsp;内容&amp;&#65;&#x4E2D;<![CDATA[cdata-ok]]></p></div></body></html>`;
    const plain = EpubBook.extractSectionPlainText(xhtml).trim();
    assert.ok(plain.includes('正文 嵌套深层漢字'));
    assert.ok(plain.includes('可见A') && plain.includes('可见B') && plain.includes('可见C'));
    assert.ok(plain.includes('第二段 内容&A中cdata-ok'));
    assert.ok(!plain.includes('かんじ'));
    assert.ok(!plain.includes('隐藏文字'));
    assert.ok(!plain.includes('真隐藏'));
    assert.ok(!plain.includes('alert(1)'));
    assert.ok(!plain.includes('Ignored'));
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
      book1.destroy();
      book2.destroy();
    });
  });

  test.it('structureSnapshot 热开跳过 ZIP CD/OPF 解析且 contentHash 不匹配回退冷解析', async () => {
    const buf = buildBasicEpub({
      id: 'snap-test-book',
      title: '快照测试书',
      author: '快照作者',
      chapters: [
        { href: 'c1.xhtml', title: '第一章', xhtml: '<html><body><p>第一段测试正文内容。</p></body></html>' },
        { href: 'c2.xhtml', title: '第二章', xhtml: '<html><body><p>第二段测试正文内容。</p></body></html>' }
      ]
    });
    await withPatchedGlobals({ DOMParser: MiniDOMParser }, async () => {
      const coldBook = await EpubBook.open(new Uint8Array(buf));
      assert.equal(coldBook.hydratedFromSnapshot, false);
      const snap = coldBook.exportStructureSnapshot('hash-abc-123');
      assert.equal(snap.schemaVersion, 1);
      assert.equal(snap.contentHash, 'hash-abc-123');
      assert.ok(Array.isArray(snap.zipEntries) && snap.zipEntries.length > 0);
      assert.equal(snap.spine.length, 2);

      // 热开：DOMParser 置空也应零 XML 解析直接水合
      let parserCalls = 0;
      class CountingParser extends MiniDOMParser {
        parseFromString(str, type) {
          parserCalls++;
          return super.parseFromString(str, type);
        }
      }
      await withPatchedGlobals({ DOMParser: CountingParser }, async () => {
        const warmBook = await EpubBook.open(new Uint8Array(buf), {
          contentHash: 'hash-abc-123',
          structureSnapshot: snap
        });
        assert.equal(warmBook.hydratedFromSnapshot, true);
        assert.equal(parserCalls, 0, '热开不应调用 DOMParser 解析 OPF/TOC');
        assert.equal(warmBook.metadata.title, '快照测试书');
        assert.equal(warmBook.metadata.author, '快照作者');
        assert.equal(warmBook.spine.length, 2);
        assert.equal(warmBook.toc.length, coldBook.toc.length);
        const chHtml = await warmBook.getSectionRawHtml(0);
        assert.ok(chHtml.includes('第一段测试正文内容'));
        warmBook.destroy();

        // contentHash 不匹配必须回退冷解析
        const fallbackBook = await EpubBook.open(new Uint8Array(buf), {
          contentHash: 'hash-different',
          structureSnapshot: snap
        });
        assert.equal(fallbackBook.hydratedFromSnapshot, false);
        assert.ok(parserCalls > 0, 'hash 不匹配必须回退冷解析');
        fallbackBook.destroy();
      });
      coldBook.destroy();
    });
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
});
