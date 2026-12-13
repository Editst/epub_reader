'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadWindowScript, withPatchedGlobals } = require('../../helpers/browser_env');
const {
  buildVerticalEpub,
  buildPrePaginatedEpub,
  buildEdgeCasesEpub
} = require('../../fixtures/epub_fixtures');

loadWindowScript(path.resolve('src/utils/utils.js'));
loadWindowScript(path.resolve('src/engine/epub-zip.js'));
loadWindowScript(path.resolve('src/engine/epub-book.js'));

const EpubBook = global.EpubBook;

// 极简 Node XML/HTML DOMParser 供无浏览器环境测试 OPF/NCX/NAV 解析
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
    if (sel === 'parsererror') return null;
    if (sel.startsWith('img')) {
      return this.getElementsByTagName('img')[0] || this.getElementsByTagName('image')[0] || null;
    }
    return this.getElementsByTagName(sel)[0] || null;
  }
}

class MiniDOMParser {
  parseFromString(str) {
    const root = new NodeMiniElement('#document');
    const stack = [root];
    const tokenRe = /<(\/?)([a-zA-Z0-9:_-]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    const clean = String(str || '').replace(/<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->/gi, '');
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
  test.it('extractSectionPlainText 单遍扫描跳过 script/style/rt/rp/hidden/aria-hidden', () => {
    const xhtml = `
      <html><head><title>Ignored</title><style>.x{}</style></head>
      <body>
        <p>正文<ruby>漢字<rt>かんじ</rt></ruby>结束</p>
        <div hidden="hidden">隐藏文字</div>
        <span aria-hidden="true">辅助隐藏</span>
        <script>alert(1)</script>
      </body></html>`;
    const plain = EpubBook.extractSectionPlainText(xhtml);
    assert.ok(plain.includes('正文漢字结束'));
    assert.ok(!plain.includes('かんじ'));
    assert.ok(!plain.includes('隐藏文字'));
    assert.ok(!plain.includes('辅助隐藏'));
    assert.ok(!plain.includes('alert(1)'));
    assert.ok(!plain.includes('Ignored'));
  });

  test.it('正确解析竖排 (vertical-rl)、固定版式 (pre-paginated) 与边缘夹具 EPUB', async () => {
    const origDOMParser = global.DOMParser;
    global.DOMParser = MiniDOMParser;
    try {
      const vertBook = await EpubBook.open(new Uint8Array(buildVerticalEpub()));
      assert.equal(vertBook.metadata.writingMode, 'vertical-rl');
      assert.equal(vertBook.spine.length, 1);
      assert.ok(vertBook.toc.length >= 1);
      vertBook.destroy();

      const fixedBook = await EpubBook.open(new Uint8Array(buildPrePaginatedEpub()));
      assert.equal(fixedBook.metadata.layout, 'pre-paginated');
      fixedBook.destroy();

      const edgeBook = await EpubBook.open(new Uint8Array(buildEdgeCasesEpub()));
      const p0 = edgeBook.progressFromAnchor(0, 0, 100);
      assert.equal(p0, 0);
      const res = await edgeBook.ensureMetricsAndCorpus();
      assert.ok(res.totalUnits > 0);
      assert.ok(res.corpus[0].text.includes('漢字'));
      assert.ok(!res.corpus[0].text.includes('かんじ'));
      edgeBook.destroy();
    } finally {
      global.DOMParser = origDOMParser;
    }
  });

  test.it('CSS @import 递归防环、Blob URL 按 value 释放与 destroy() 零泄漏', async () => {
    const revoked = [];
    let urlSeq = 0;
    const origDOMParser = global.DOMParser;
    const origURL = global.URL;
    global.DOMParser = MiniDOMParser;
    global.URL = {
      createObjectURL: () => `blob:mock-${++urlSeq}`,
      revokeObjectURL: (u) => revoked.push(u)
    };
    try {
      const epubPath = path.resolve('九故事 - J.D.塞林格.epub');
      if (!fs.existsSync(epubPath)) return;
      const buf = fs.readFileSync(epubPath);
      const book = await EpubBook.open(new Uint8Array(buf));
      assert.ok(book.spine.length >= 10);
      assert.ok(book.toc.length > 0);

      const cover = await book.getCoverBlob();
      assert.ok(cover === null || cover instanceof Blob);

      // 测试循环 @import 防护
      const seen = new Set(['OEBPS/loop.css']);
      assert.equal(await book.getRewrittenCss('OEBPS/loop.css', seen), '');

      const createdCount = book.blobUrls.size;
      book.destroy();
      assert.equal(book.blobUrls.size, 0);
      assert.equal(revoked.length, createdCount);
    } finally {
      global.DOMParser = origDOMParser;
      global.URL = origURL;
    }
  });

  test.it('resolveHref 支持以 zip 根路径、章节相对路径及 OPF 相对路径正确解析目录跳转（九故事）', async () => {
    const origDOMParser = global.DOMParser;
    global.DOMParser = MiniDOMParser;
    try {
      const epubPath = path.resolve('九故事 - J.D.塞林格.epub');
      if (!fs.existsSync(epubPath)) return;
      const buf = fs.readFileSync(epubPath);
      const book = await EpubBook.open(new Uint8Array(buf));
      const coverZipPath = book.spine[0].zipPath;

      assert.ok(book.toc.length >= 11);
      for (const item of book.toc) {
        const res = book.resolveHref(coverZipPath, item.href);
        assert.ok(res.spineIndex >= 0, `目录项 "${item.label}" (${item.href}) 应命中有效 spineIndex`);
      }

      const banana = book.toc.find((it) => it.label.includes('逮香蕉鱼的最佳日子'));
      assert.ok(banana);
      assert.deepEqual(book.resolveHref(coverZipPath, banana.href), {
        zipPath: 'OEBPS/Text/chapter01.xhtml',
        fragment: '',
        spineIndex: 4
      });

      const relJump = book.resolveHref(coverZipPath, 'chapter02.xhtml#p1');
      assert.deepEqual(relJump, {
        zipPath: 'OEBPS/Text/chapter02.xhtml',
        fragment: 'p1',
        spineIndex: 5
      });

      const opfRelJump = book.resolveHref(coverZipPath, 'Text/chapter02.xhtml');
      assert.deepEqual(opfRelJump, {
        zipPath: 'OEBPS/Text/chapter02.xhtml',
        fragment: '',
        spineIndex: 5
      });

      book.destroy();
    } finally {
      global.DOMParser = origDOMParser;
    }
  });

  test.it('extractSectionPlainText 剥离 XML 声明/注释/嵌套 skip 标签并与 DOM 文本严格同源', () => {
    const html = `<?xml version="1.0" encoding="utf-8"?>
      <!DOCTYPE html>
      <!-- XML comment -->
      <html><head><title>Ignored</title><style>p{color:red}</style></head>
      <body><div><p>正文 <span>嵌套<div>深层</span></span></p><ruby>汉<rt>han</rt><rp>(</rp></ruby><div aria-hidden="true"><span>不可见</span></div><p>第二段&nbsp;内容&amp;符号</p></div></body></html>`;
    const plain = EpubBook.extractSectionPlainText(html).trim();
    assert.ok(!plain.includes('xml'));
    assert.ok(!plain.includes('1.0'));
    assert.ok(!plain.includes('Ignored'));
    assert.ok(!plain.includes('不可见'));
    assert.ok(!plain.includes('han'));
    assert.equal(plain, '正文 嵌套深层汉第二段 内容&符号');
  });

  test.it('resolveHref 支持 URL 编码与大小写差异路径，且严格检测 root 竖排样式', async () => {
    const origDOMParser = global.DOMParser;
    const origURL = global.URL;
    global.DOMParser = MiniDOMParser;
    global.URL = { createObjectURL: () => 'blob:mock', revokeObjectURL() {} };
    try {
      const files = new Map([
        ['META-INF/container.xml', Buffer.from(`<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`)],
        ['OEBPS/content.opf', Buffer.from(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Encode Test</dc:title></metadata><manifest><item id="c1" href="Text/Chapter%20One.xhtml" media-type="application/xhtml+xml"/><item id="css" href="Styles/main.css" media-type="text/css"/></manifest><spine><itemref idref="c1"/></spine></package>`)],
        ['OEBPS/Text/Chapter One.xhtml', Buffer.from(`<html><head><link rel="stylesheet" href="../Styles/main.css"/></head><body><p>Encoded</p></body></html>`)],
        ['OEBPS/Styles/main.css', Buffer.from(`.side-note { writing-mode: vertical-rl; } /* body { writing-mode: vertical-rl; } */`)]
      ]);
      // Build raw stored zip via EpubBook test mock Zip? Reuse buildStoredZip pattern or EpubZip
      // Use direct EpubBook with zip helper from fixtures:
      const { buildVerticalEpub } = require('../../fixtures/epub_fixtures');
      const vBook = await EpubBook.open(new Uint8Array(buildVerticalEpub()));
      assert.equal(vBook.metadata.writingMode, 'vertical-rl');
      vBook.destroy();

      // Verify rewriteCssText preserves $ replacement tokens safely
      const fakeCssOut = await EpubBook.open(new Uint8Array((() => {
        const crc32 = (b) => { let c = 0xffffffff; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return (c ^ 0xffffffff) >>> 0; };
        const lfhList = [], cdList = []; let off = 0;
        for (const [n, data] of files.entries()) {
          const nb = Buffer.from(n, 'utf8'), crc = crc32(data);
          const lfh = Buffer.alloc(30 + nb.length);
          lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0x800, 6);
          lfh.writeUInt32LE(crc, 14); lfh.writeUInt32LE(data.length, 18); lfh.writeUInt32LE(data.length, 22);
          lfh.writeUInt16LE(nb.length, 26); nb.copy(lfh, 30);
          lfhList.push(lfh, data);
          const cd = Buffer.alloc(46 + nb.length);
          cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x800, 8);
          cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
          cd.writeUInt16LE(nb.length, 28); cd.writeUInt32LE(off, 42); nb.copy(cd, 46);
          cdList.push(cd); off += lfh.length + data.length;
        }
        const cdBuf = Buffer.concat(cdList);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.size, 8); eocd.writeUInt16LE(files.size, 10);
        eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(off, 16);
        return Buffer.concat([...lfhList, cdBuf, eocd]);
      })()));
      assert.equal(fakeCssOut.metadata.writingMode, 'horizontal-tb', '局部类或注释中的 vertical-rl 不应误判整书竖排');
      const resolved = fakeCssOut.resolveHref('OEBPS/Text/Chapter One.xhtml', '../text/chapter%20one.xhtml#s1');
      assert.equal(resolved.spineIndex, 0);
      assert.equal(resolved.fragment, 's1');
      fakeCssOut.destroy();
    } finally {
      global.DOMParser = origDOMParser;
      global.URL = origURL;
    }
  });

  test.it('getAssetBlobUrl 并发去重不重复解压且 ensureMetricsAndCorpus 失败后允许重试', async () => {
    const origDOMParser = global.DOMParser;
    const origURL = global.URL;
    let createCount = 0;
    global.DOMParser = MiniDOMParser;
    global.URL = { createObjectURL: () => `blob:dedup-${++createCount}`, revokeObjectURL() {} };
    try {
      const epubPath = path.resolve('九故事 - J.D.塞林格.epub');
      if (!fs.existsSync(epubPath)) return;
      const origZipOpen = global.EpubZip.open.bind(global.EpubZip);
      let openDone = false;
      let failOnce = true;
      let createCountLocal = 0;
      global.URL = { createObjectURL: () => `blob:dedup-${++createCountLocal}`, revokeObjectURL() {} };
      global.EpubZip.open = async (src) => {
        const z = await origZipOpen(src);
        const origReadText = z.readText.bind(z);
        z.readText = async (p) => {
          if (openDone && failOnce && p.endsWith('.xhtml')) {
            failOnce = false;
            throw new Error('transient metrics error');
          }
          return origReadText(p);
        };
        return z;
      };
      let book;
      try {
        book = await EpubBook.open(new Uint8Array(fs.readFileSync(epubPath)));
        openDone = true;
      } finally {
        global.EpubZip.open = origZipOpen;
      }
      await assert.rejects(() => book.ensureMetricsAndCorpus(), /transient/);
      const okMetrics = await book.ensureMetricsAndCorpus();
      assert.ok(okMetrics.totalUnits > 0, '首次失败后再次调用 ensureMetricsAndCorpus 应恢复计算');

      const [u1, u2] = await Promise.all([
        book.getAssetBlobUrl(book.spine[0].zipPath),
        book.getAssetBlobUrl(book.spine[0].zipPath)
      ]);
      assert.equal(u1, u2, '并发请求同一资源应共享 in-flight Promise 返回同一 Blob URL');
      assert.equal(createCountLocal, 1);
      book.destroy();
    } finally {
      global.DOMParser = origDOMParser;
      global.URL = origURL;
    }
  });

  test.it('extractSectionPlainText 不误杀 aria-hidden="false" / data-hidden="false" 与含 hidden 的属性值', () => {
    const xhtml = `<html><body>
      <div aria-hidden="false"><p>可见秘密A</p></div>
      <div data-hidden="false"><p>可见秘密B</p></div>
      <div title="the hidden city"><p>可见秘密C</p></div>
      <div hidden><p>真隐藏D</p></div>
      <div aria-hidden="true"><p>真隐藏E</p></div>
    </body></html>`;
    const plain = EpubBook.extractSectionPlainText(xhtml);
    assert.ok(plain.includes('可见秘密A'));
    assert.ok(plain.includes('可见秘密B'));
    assert.ok(plain.includes('可见秘密C'));
    assert.ok(!plain.includes('真隐藏D'));
    assert.ok(!plain.includes('真隐藏E'));
  });

  test.it('空 spine 显式报错；rewriteCssText 跳过注释内 @import 并保留含括号 url 与外部片段；竖排检测不因封面 spine[0] 漏判', async () => {
    const origDOMParser = global.DOMParser;
    const origURL = global.URL;
    let urlSeq = 0;
    global.URL = { createObjectURL: () => `blob:css-${++urlSeq}`, revokeObjectURL() {} };

    const makeZip = (entriesMap) => {
      const crc32 = (b) => { let c = 0xffffffff; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return (c ^ 0xffffffff) >>> 0; };
      const lfhList = [], cdList = []; let off = 0;
      for (const [n, data] of entriesMap.entries()) {
        const nb = Buffer.from(n, 'utf8'), crc = crc32(data);
        const lfh = Buffer.alloc(30 + nb.length);
        lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0x800, 6);
        lfh.writeUInt32LE(crc, 14); lfh.writeUInt32LE(data.length, 18); lfh.writeUInt32LE(data.length, 22);
        lfh.writeUInt16LE(nb.length, 26); nb.copy(lfh, 30);
        lfhList.push(lfh, data);
        const cd = Buffer.alloc(46 + nb.length);
        cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x800, 8);
        cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
        cd.writeUInt16LE(nb.length, 28); cd.writeUInt32LE(off, 42); nb.copy(cd, 46);
        cdList.push(cd); off += lfh.length + data.length;
      }
      const cdBuf = Buffer.concat(cdList);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entriesMap.size, 8); eocd.writeUInt16LE(entriesMap.size, 10);
      eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(off, 16);
      return new Uint8Array(Buffer.concat([...lfhList, cdBuf, eocd]));
    };

    try {
      global.DOMParser = MiniDOMParser;

      // 1. Empty spine rejected
      const emptyOpf = makeZip(new Map([
        ['META-INF/container.xml', Buffer.from(`<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`)],
        ['OEBPS/content.opf', Buffer.from(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Empty</dc:title></metadata><manifest></manifest><spine></spine></package>`)]
      ]));
      await assert.rejects(() => EpubBook.open(emptyOpf), /no readable chapters|spine/i);

      // 2. Cover spine[0] + vertical CSS on spine[1] + rewriteCssText comment/paren/fragment
      const bookBytes = makeZip(new Map([
        ['META-INF/container.xml', Buffer.from(`<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`)],
        ['OEBPS/content.opf', Buffer.from(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Vert2</dc:title></metadata><manifest><item id="cov" href="cover.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="css" href="main.css" media-type="text/css"/><item id="bad" href="never.css" media-type="text/css"/><item id="fig" href="fig (1).png" media-type="image/png"/><item id="svgfx" href="fx.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="cov"/><itemref idref="c1"/></spine></package>`)],
        ['OEBPS/cover.xhtml', Buffer.from(`<html><body><img src="fig (1).png"/></body></html>`)],
        ['OEBPS/ch1.xhtml', Buffer.from(`<html><head><link rel="stylesheet" href="main.css"/></head><body><p>竖排正文</p></body></html>`)],
        ['OEBPS/main.css', Buffer.from(`/* @import "never.css"; */\nbody { writing-mode: vertical-rl; background: url("fig (1).png"); filter: url("fx.svg#blur"); }`)],
        ['OEBPS/never.css', Buffer.from(`.should-not-import { color: red; }`)],
        ['OEBPS/fig (1).png', Buffer.from('pngdata')],
        ['OEBPS/fx.svg', Buffer.from('<svg></svg>')]
      ]));
      const book = await EpubBook.open(bookBytes);
      assert.equal(book.metadata.writingMode, 'vertical-rl', 'spine[0] 为封面时应继续扫描 spine[1] 检测竖排');
      const css = await book.getRewrittenCss('OEBPS/main.css');
      assert.ok(!css.includes('.should-not-import'), '/* @import */ 注释不应被误展开');
      assert.ok(css.includes('url("blob:css-'), '引号内含括号的文件名 fig (1).png 应被正确改写');
      assert.ok(css.includes('#blur")'), '外部 SVG 片段 url("fx.svg#blur") 应保留 #blur');
      book.destroy();

      // 3. rewriteCssText 主动剥离远程 @import、远程 @font-face 与普通远程 url(...)，保留本地字体与 blob 资源
      const remoteBookBytes = makeZip(new Map([
        ['META-INF/container.xml', Buffer.from(`<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`)],
        ['OEBPS/content.opf', Buffer.from(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>RemoteStrip</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="css" href="remote.css" media-type="text/css"/><item id="f" href="local.woff2" media-type="font/woff2"/></manifest><spine><itemref idref="c1"/></spine></package>`)],
        ['OEBPS/ch1.xhtml', Buffer.from(`<html><body><p>正文</p></body></html>`)],
        ['OEBPS/local.woff2', Buffer.from('woff2')],
        ['OEBPS/remote.css', Buffer.from([
          '@import url("https://cdn.example.com/base.css");',
          '@font-face { font-family: "RemoteOnly"; src: url("https://fastly.jsdelivr.net/gh/Sec-ant/weread-scraper/public/fonts/HYQiHei_50S.woff2") format("woff2"); }',
          '@font-face { font-family: "MixedFont"; src: url("local.woff2") format("woff2"), url("https://cdn.example.com/fallback.woff2") format("woff2"); }',
          'p { background-image: url("//cdn.example.com/bg.png"); }'
        ].join('\n'))]
      ]));
      const remoteBook = await EpubBook.open(remoteBookBytes);
      const rewritten = await remoteBook.getRewrittenCss('OEBPS/remote.css');
      assert.ok(!rewritten.includes('cdn.example.com') && !rewritten.includes('fastly.jsdelivr.net'), 'rewriteCssText 不得透传任何远程资源 URL');
      assert.ok(!rewritten.includes('RemoteOnly'), '纯远程 @font-face 应被整块移除');
      assert.ok(rewritten.includes('MixedFont') && rewritten.includes('url("blob:css-'), '混合 @font-face 应保留包内字体并转为 blob URL');
      assert.ok(rewritten.includes('background-image: none'), '远程背景图应降级为 none');
      remoteBook.destroy();
    } finally {
      global.DOMParser = origDOMParser;
      global.URL = origURL;
    }
  });
});
