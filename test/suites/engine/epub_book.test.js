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
});
