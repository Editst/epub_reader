/**
 * test/fixtures/epub_fixtures.js
 * 确定性合成特殊边界 EPUB 测试夹具（竖排 / 固定版式 / MathML / 边界排版 / 恶意 XSS）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 构建标准 EPUB ZIP Buffer（mimetype STORED，其余 DEFLATE）。
 * @param {Array<{name: string, data: Buffer|string, store?: boolean}>} files
 * @returns {Buffer}
 */
function buildZip(files) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const raw = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), 'utf8');
    const store = Boolean(file.store);
    const method = store ? 0 : 8;
    const comp = store ? raw : zlib.deflateRawSync(raw, { level: 6 });
    const crc = crc32(raw);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildContainerXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
}

function buildBasicEpub({
  id,
  title,
  author = 'Test Fixture',
  extraMeta = '',
  extraManifest = '',
  chapters,
  extraFiles = []
}) {
  const manifestItems = chapters.map((ch, idx) =>
    `<item id="ch${idx + 1}" href="${ch.href}" media-type="application/xhtml+xml"${ch.properties ? ` properties="${ch.properties}"` : ''}/>`
  ).join('\n    ');
  const spineItems = chapters.map((ch, idx) =>
    `<itemref idref="ch${idx + 1}"${ch.spineProperties ? ` properties="${ch.spineProperties}"` : ''}/>`
  ).join('\n    ');

  const navItems = chapters.map((ch) =>
    `<li><a href="${ch.href}">${ch.title}</a></li>`
  ).join('\n        ');

  const ncxPoints = chapters.map((ch, idx) =>
    `<navPoint id="np${idx + 1}" playOrder="${idx + 1}"><navLabel><text>${ch.title}</text></navLabel><content src="${ch.href}"/></navPoint>`
  ).join('\n    ');

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package version="3.0" xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${id}</dc:identifier>
    <dc:title>${title}</dc:title>
    <dc:creator>${author}</dc:creator>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
    ${extraMeta}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    ${extraManifest}
    ${manifestItems}
  </manifest>
  <spine toc="ncx">
    ${spineItems}
  </spine>
</package>`;

  const nav = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>目录</title></head>
<body>
  <nav epub:type="toc">
    <ol>
      ${navItems}
    </ol>
  </nav>
</body>
</html>`;

  const ncx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${id}"/></head>
  <docTitle><text>${title}</text></docTitle>
  <navMap>
    ${ncxPoints}
  </navMap>
</ncx>`;

  const files = [
    { name: 'mimetype', data: 'application/epub+zip', store: true },
    { name: 'META-INF/container.xml', data: buildContainerXml() },
    { name: 'OEBPS/content.opf', data: opf },
    { name: 'OEBPS/nav.xhtml', data: nav },
    { name: 'OEBPS/toc.ncx', data: ncx },
    ...chapters.map((ch) => ({ name: `OEBPS/${ch.href}`, data: ch.xhtml })),
    ...extraFiles.map((f) => ({ name: `OEBPS/${f.href}`, data: f.data }))
  ];

  return buildZip(files);
}

function buildVerticalEpub() {
  return buildBasicEpub({
    id: 'fixture-vertical-01',
    title: '竖排古籍样本',
    chapters: [{
      href: 'ch1.xhtml',
      title: '第一卷 竖排正文',
      xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>第一卷</title>
  <style>body { writing-mode: vertical-rl; -webkit-writing-mode: vertical-rl; line-height: 2; }</style>
</head>
<body>
  <h1>第一卷</h1>
  <p>天地玄黄，宇宙洪荒。日月盈昃，辰宿列张。寒来暑往，秋收冬藏。闰余成岁，律吕调阳。</p>
  <p>云腾致雨，露结为霜。金生丽水，玉出昆冈。剑号巨阙，珠称夜光。果珍李柰，菜重芥姜。</p>
</body>
</html>`
    }]
  });
}

function buildPrePaginatedEpub() {
  const svgPage = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200" viewBox="0 0 800 1200">
  <rect width="800" height="1200" fill="#f7f3e8"/>
  <rect x="40" y="40" width="720" height="1120" fill="none" stroke="#333" stroke-width="6"/>
  <text x="400" y="600" text-anchor="middle" font-size="48" fill="#222">FIXED LAYOUT PAGE 1</text>
</svg>`;
  return buildBasicEpub({
    id: 'fixture-fixed-01',
    title: '固定版式绘本样本',
    extraMeta: '<meta property="rendition:layout">pre-paginated</meta><meta property="rendition:spread">none</meta>',
    extraManifest: '<item id="page1svg" href="page1.svg" media-type="image/svg+xml"/>',
    extraFiles: [{ href: 'page1.svg', data: svgPage }],
    chapters: [{
      href: 'page1.xhtml',
      title: '第1页',
      spineProperties: 'rendition:layout-pre-paginated',
      xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>第1页</title>
  <meta name="viewport" content="width=800, height=1200"/>
  <style>html, body { margin: 0; padding: 0; width: 800px; height: 1200px; overflow: hidden; }</style>
</head>
<body>
  <img src="page1.svg" alt="Fixed Page 1" width="800" height="1200"/>
</body>
</html>`
    }]
  });
}

function buildMathMlEpub() {
  return buildBasicEpub({
    id: 'fixture-mathml-01',
    title: '数学公式样本',
    chapters: [{
      href: 'ch1.xhtml',
      title: '质能与二次方程',
      xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>数学公式</title></head>
<body>
  <h1>公式测试</h1>
  <p>爱因斯坦质能关系：
    <math xmlns="http://www.w3.org/1998/Math/MathML">
      <mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup>
    </math>
  </p>
  <p>求根公式：
    <math xmlns="http://www.w3.org/1998/Math/MathML" display="block">
      <mi>x</mi><mo>=</mo>
      <mfrac>
        <mrow><mo>-</mo><mi>b</mi><mo>&#x00B1;</mo><msqrt><msup><mi>b</mi><mn>2</mn></msup><mo>-</mo><mn>4</mn><mi>a</mi><mi>c</mi></msqrt></mrow>
        <mrow><mn>2</mn><mi>a</mi></mrow>
      </mfrac>
    </math>
  </p>
</body>
</html>`
    }]
  });
}

function buildEdgeCasesEpub() {
  return buildBasicEpub({
    id: 'fixture-edge-01',
    title: '排版与注记边界样本',
    chapters: [{
      href: 'ch1.xhtml',
      title: '第一章 表格注音与脚注',
      xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>第一章</title></head>
<body>
  <h1>第一章</h1>
  <p id="p1">这是一段包含<em>跨元素高亮短语</em>的正文，用于验证实体&amp;空白保留。</p>
  <p id="p2">重复短语测试：第一处目标短语出现在这里，第二处目标短语出现在更后面<a epub:type="noteref" href="#fn1" id="fnref1">[1]</a>。</p>
  <p id="p3">日语注音：<ruby>漢字<rt>かんじ</rt></ruby>不计入重复拼音，正文只算两个汉字。</p>
  <div hidden="hidden">这段隐藏内容不应计入字数。</div>
  <div aria-hidden="true">这段辅助隐藏文本也不应计入字数。</div>
  <table>
    <tr><th>名称</th><th>数值</th></tr>
    <tr><td>表格单元格文本</td><td>1984</td></tr>
  </table>
  <aside epub:type="footnote" id="fn1"><p>这是第1条 EPUB3 脚注内容。<a href="#fnref1">↩</a></p></aside>
</body>
</html>`
    }]
  });
}

function buildMaliciousXssEpub() {
  return buildBasicEpub({
    id: 'fixture-xss-01',
    title: '恶意载荷隔离样本 <img src=x onerror=alert(1)>',
    author: '<script>window.__AUTHOR_XSS=1</script>',
    chapters: [{
      href: 'ch1.xhtml',
      title: '恶意章节',
      xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>恶意测试</title>
  <base href="https://evil.example/"/>
  <meta http-equiv="refresh" content="0;url=https://evil.example/"/>
  <style>body { overflow: hidden !important; position: fixed !important; background: red !important; }</style>
</head>
<body>
  <script>window.__INLINE_XSS = true;</script>
  <img src="missing.png" onerror="window.__IMG_XSS = true"/>
  <svg onload="window.__SVG_XSS = true"><circle cx="10" cy="10" r="8"/></svg>
  <p>安全正文内容。<a id="js-link" href="javascript:window.__JS_LINK_XSS=true">恶意链接</a></p>
</body>
</html>`
    }]
  });
}

function writeFixtureSet(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const specs = [
    ['fixture_vertical.epub', buildVerticalEpub()],
    ['fixture_pre_paginated.epub', buildPrePaginatedEpub()],
    ['fixture_mathml.epub', buildMathMlEpub()],
    ['fixture_edge_cases.epub', buildEdgeCasesEpub()],
    ['fixture_malicious_xss.epub', buildMaliciousXssEpub()]
  ];
  const paths = {};
  for (const [filename, buf] of specs) {
    const outPath = path.join(targetDir, filename);
    fs.writeFileSync(outPath, buf);
    paths[filename] = outPath;
  }
  return paths;
}

module.exports = {
  buildVerticalEpub,
  buildPrePaginatedEpub,
  buildMathMlEpub,
  buildEdgeCasesEpub,
  buildMaliciousXssEpub,
  writeFixtureSet
};
