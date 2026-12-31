/**
 * test/fixtures/epub_fixtures.js
 * 确定性 ZIP 与 EPUB 测试夹具工厂（全仓库唯一 ZIP/EPUB 构造基座）。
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

const TINY_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildSolidPng(width, height) {
  const makeChunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const raw = Buffer.alloc((width + 1) * height);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw)),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

/**
 * 构建可高度定制的 ZIP Buffer（支持 STORED/DEFLATE、Data Descriptor、extra、comment、畸形边界覆盖）。
 * @param {Array<object>} files
 * @param {object} [options]
 * @returns {Buffer}
 */
function buildZip(files, options = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const file of files) {
    const encoding = file.encoding || 'utf8';
    const nameBuf = Buffer.isBuffer(file.name) ? file.name : Buffer.from(String(file.name), encoding);
    const raw = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data ?? ''), 'utf8');
    const store = Boolean(file.store);
    const method = file.method !== undefined ? file.method : (store ? 0 : 8);
    const comp = file.rawComp !== undefined
      ? (Buffer.isBuffer(file.rawComp) ? file.rawComp : Buffer.from(file.rawComp))
      : (method === 0 ? raw : zlib.deflateRawSync(raw, { level: 6 }));
    const crc = file.crcOverride !== undefined ? file.crcOverride : crc32(raw);

    const hasDD = Boolean(file.dataDescriptor);
    let flags = file.flags !== undefined ? file.flags : (encoding === 'utf8' ? 0x0800 : 0);
    if (hasDD && file.flags === undefined) flags |= 0x0008;

    const lfhExtra = file.extra ? (Buffer.isBuffer(file.extra) ? file.extra : Buffer.from(file.extra)) : Buffer.alloc(0);
    const cdExtra = file.cdExtra ? (Buffer.isBuffer(file.cdExtra) ? file.cdExtra : Buffer.from(file.cdExtra)) : Buffer.alloc(0);

    const lfhCompSize = file.lfhCompSizeOverride !== undefined
      ? file.lfhCompSizeOverride
      : (hasDD ? 0 : comp.length);
    const lfhUncompSize = file.lfhUncompSizeOverride !== undefined
      ? file.lfhUncompSizeOverride
      : (hasDD ? 0 : raw.length);
    const lfhCrc = file.lfhCrcOverride !== undefined ? file.lfhCrcOverride : (hasDD ? 0 : crc);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(file.lfhSignature !== undefined ? file.lfhSignature : 0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(lfhCrc >>> 0, 14);
    lfh.writeUInt32LE(lfhCompSize >>> 0, 18);
    lfh.writeUInt32LE(lfhUncompSize >>> 0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(lfhExtra.length, 28);

    const ddBuf = hasDD ? Buffer.alloc(16) : Buffer.alloc(0);
    if (hasDD) {
      ddBuf.writeUInt32LE(0x08074b50, 0);
      ddBuf.writeUInt32LE(crc >>> 0, 4);
      ddBuf.writeUInt32LE(comp.length >>> 0, 8);
      ddBuf.writeUInt32LE(raw.length >>> 0, 12);
    }

    localParts.push(lfh, nameBuf, lfhExtra, comp, ddBuf);

    const cdCompSize = file.compSizeOverride !== undefined ? file.compSizeOverride : comp.length;
    const cdUncompSize = file.uncompSizeOverride !== undefined ? file.uncompSizeOverride : raw.length;
    const cdOffset = file.lfhOffsetOverride !== undefined ? file.lfhOffsetOverride : offset;

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(file.cdSignature !== undefined ? file.cdSignature : 0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc >>> 0, 16);
    cdh.writeUInt32LE(cdCompSize >>> 0, 20);
    cdh.writeUInt32LE(cdUncompSize >>> 0, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(cdExtra.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(file.diskNumber || 0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(cdOffset >>> 0, 42);

    cdParts.push(cdh, nameBuf, cdExtra);
    offset += lfh.length + nameBuf.length + lfhExtra.length + comp.length + ddBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const commentBuf = options.comment
    ? (Buffer.isBuffer(options.comment) ? options.comment : Buffer.from(String(options.comment), 'utf8'))
    : Buffer.alloc(0);

  const eocd = Buffer.alloc(22 + commentBuf.length);
  eocd.writeUInt32LE(options.eocdSignature !== undefined ? options.eocdSignature : 0x06054b50, 0);
  eocd.writeUInt16LE(options.diskNumber || 0, 4);
  eocd.writeUInt16LE(options.cdDiskNumber || 0, 6);
  eocd.writeUInt16LE(options.eocdDiskEntriesOverride !== undefined ? options.eocdDiskEntriesOverride : files.length, 8);
  eocd.writeUInt16LE(options.eocdTotalEntriesOverride !== undefined ? options.eocdTotalEntriesOverride : files.length, 10);
  eocd.writeUInt32LE((options.eocdCdSizeOverride !== undefined ? options.eocdCdSizeOverride : cdBuf.length) >>> 0, 12);
  eocd.writeUInt32LE((options.eocdOffsetOverride !== undefined ? options.eocdOffsetOverride : offset) >>> 0, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);
  if (commentBuf.length > 0) {
    commentBuf.copy(eocd, 22);
  }

  const prefix = options.prefix ? (Buffer.isBuffer(options.prefix) ? options.prefix : Buffer.from(options.prefix)) : Buffer.alloc(0);
  const suffix = options.suffix ? (Buffer.isBuffer(options.suffix) ? options.suffix : Buffer.from(options.suffix)) : Buffer.alloc(0);
  return Buffer.concat([prefix, ...localParts, cdBuf, eocd, suffix]);
}

function buildContainerXml(opfPath = 'OEBPS/content.opf') {
  return `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="${opfPath}" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
}

function buildBasicEpub({
  id = 'fixture-basic-01',
  title = '测试书籍',
  author = 'Test Fixture',
  language = 'zh-CN',
  extraMeta = '',
  extraManifest = '',
  extraSpine = '',
  extraOpfTail = '',
  spineAttrs = 'toc="ncx"',
  includeNav = true,
  includeNcx = true,
  navHtml = null,
  ncxXml = null,
  chapters = [],
  extraFiles = []
}) {
  const manifestItems = chapters.map((ch, idx) =>
    `<item id="ch${idx + 1}" href="${ch.href}" media-type="${ch.mediaType || 'application/xhtml+xml'}"${ch.properties ? ` properties="${ch.properties}"` : ''}/>`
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
    <dc:language>${language}</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
    ${extraMeta}
  </metadata>
  <manifest>
    ${includeNav ? '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' : ''}
    ${includeNcx ? '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' : ''}
    ${extraManifest}
    ${manifestItems}
  </manifest>
  <spine ${spineAttrs}>
    ${extraSpine}
    ${spineItems}
  </spine>
  ${extraOpfTail}
</package>`;

  const nav = navHtml || `<?xml version="1.0" encoding="UTF-8"?>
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

  const ncx = ncxXml || `<?xml version="1.0" encoding="UTF-8"?>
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
    { name: 'OEBPS/content.opf', data: opf }
  ];
  if (includeNav) files.push({ name: 'OEBPS/nav.xhtml', data: nav });
  if (includeNcx) files.push({ name: 'OEBPS/toc.ncx', data: ncx });
  for (const ch of chapters) {
    files.push({ name: `OEBPS/${ch.href}`, data: ch.xhtml });
  }
  for (const f of extraFiles) {
    files.push({ name: `OEBPS/${f.href}`, data: f.data, store: f.store });
  }

  return buildZip(files);
}

function buildCoverVariantsEpub(variant = 'cover-image') {
  const chapter = {
    href: 'ch1.xhtml',
    title: '正文',
    xhtml: '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>正文内容</p></body></html>'
  };

  if (variant === 'cover-image') {
    return buildBasicEpub({
      id: 'cover-prop',
      title: 'Cover Property',
      extraManifest: '<item id="img-cover" href="images/hero.png" media-type="image/png" properties="cover-image"/>',
      extraFiles: [{ href: 'images/hero.png', data: TINY_PNG_BUF }],
      chapters: [chapter]
    });
  }
  if (variant === 'meta-cover') {
    return buildBasicEpub({
      id: 'cover-meta',
      title: 'Meta Cover',
      extraMeta: '<meta name="cover" content="my-cover-id"/>',
      extraManifest: '<item id="my-cover-id" href="art/poster.png" media-type="image/png"/>',
      extraFiles: [{ href: 'art/poster.png', data: TINY_PNG_BUF }],
      chapters: [chapter]
    });
  }
  if (variant === 'filename') {
    return buildBasicEpub({
      id: 'cover-filename',
      title: 'Filename Cover',
      extraManifest: '<item id="img1" href="images/book-cover-art.png" media-type="image/png"/>',
      extraFiles: [{ href: 'images/book-cover-art.png', data: TINY_PNG_BUF }],
      chapters: [chapter]
    });
  }
  if (variant === 'guide-img') {
    return buildBasicEpub({
      id: 'cover-guide-img',
      title: 'Guide Image Cover',
      extraManifest: '<item id="gimg" href="images/front.png" media-type="image/png"/>',
      extraOpfTail: '<guide><reference type="cover" title="Cover" href="images/front.png"/></guide>',
      extraFiles: [{ href: 'images/front.png', data: TINY_PNG_BUF }],
      chapters: [chapter]
    });
  }
  if (variant === 'guide-xhtml') {
    return buildBasicEpub({
      id: 'cover-guide-xhtml',
      title: 'Guide XHTML Cover',
      extraManifest: '<item id="gpage" href="cover.xhtml" media-type="application/xhtml+xml"/><item id="gpic" href="images/jacket.png" media-type="image/png"/>',
      extraOpfTail: '<guide><reference type="cover" title="Cover" href="cover.xhtml"/></guide>',
      extraFiles: [
        {
          href: 'cover.xhtml',
          data: '<html xmlns="http://www.w3.org/1999/xhtml"><body><div><img src="images/jacket.png" alt="Cover"/></div></body></html>'
        },
        { href: 'images/jacket.png', data: TINY_PNG_BUF }
      ],
      chapters: [chapter]
    });
  }
  if (variant === 'first-chapter-img') {
    return buildBasicEpub({
      id: 'cover-ch1-img',
      title: 'First Chapter Cover',
      extraManifest: '<item id="chpic" href="images/ch1-pic.png" media-type="image/png"/>',
      extraFiles: [{ href: 'images/ch1-pic.png', data: TINY_PNG_BUF }],
      chapters: [{
        href: 'ch1.xhtml',
        title: '首章',
        xhtml: '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="images/ch1-pic.png"/></body></html>'
      }]
    });
  }
  return buildBasicEpub({
    id: 'cover-remote-only',
    title: 'Remote Only',
    extraManifest: '<item id="remote-c" href="https://cdn.example.com/cover.png" media-type="image/png" properties="cover-image"/>',
    chapters: [{
      href: 'ch1.xhtml',
      title: '首章',
      xhtml: '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="https://cdn.example.com/pic.png"/><p>No local cover</p></body></html>'
    }]
  });
}

function buildTocFallbackEpub(variant = 'nested-4') {
  const ch1 = {
    href: 'ch1.xhtml',
    title: '第一章',
    xhtml: '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1 id="sec1">第一章</h1><p>正文 1</p></body></html>'
  };
  const ch2 = {
    href: 'ch2.xhtml',
    title: '第二章',
    xhtml: '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1 id="sec2">第二章</h1><p>正文 2</p></body></html>'
  };

  if (variant === 'nested-4') {
    const navHtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="ch1.xhtml">L0</a>
        <ol><li><a href="ch1.xhtml#sec1">L1</a>
          <ol><li><a href="ch2.xhtml">L2</a>
            <ol><li><a href="ch2.xhtml#sec2">L3</a>
              <ol><li><a href="ch2.xhtml#sec2">L4 深层</a></li></ol>
            </li></ol>
          </li></ol>
        </li></ol>
      </li>
    </ol>
  </nav>
</body>
</html>`;
    return buildBasicEpub({ id: 'toc-nested', title: 'Nested TOC', navHtml, chapters: [ch1, ch2] });
  }

  if (variant === 'span-group') {
    const navHtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav role="doc-toc">
    <ol>
      <li><span>第一卷（分组无链接）</span>
        <ol><li><a href="ch1.xhtml">子章一</a></li></ol>
      </li>
    </ol>
  </nav>
</body>
</html>`;
    return buildBasicEpub({ id: 'toc-span', title: 'Span Group TOC', navHtml, includeNcx: false, spineAttrs: '', chapters: [ch1, ch2] });
  }

  const emptyNavHtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol></ol></nav></body>
</html>`;
  const ncxXml = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="toc-ncx-fallback"/></head>
  <docTitle><text>NCX Fallback</text></docTitle>
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>卷一</text></navLabel>
      <content src="ch1.xhtml"/>
      <navPoint id="np1-1" playOrder="2">
        <navLabel><text>第二节</text></navLabel>
        <content src="ch2.xhtml#sec2"/>
      </navPoint>
    </navPoint>
  </navMap>
</ncx>`;
  return buildBasicEpub({ id: 'toc-ncx-fallback', title: 'NCX Fallback', navHtml: emptyNavHtml, ncxXml, chapters: [ch1, ch2] });
}

function buildImageLayoutEpub() {
  const ch1Body = Array.from({ length: 14 }, (_, i) =>
    `<p>第 ${i + 1} 段用于多栏分页与跨章回翻几何验证的填充文本，包含足够长度以跨越多个分栏页面并检验 scrollLeft 步进。</p>`
  ).join('\n');
  const ch2Body = Array.from({ length: 10 }, (_, i) =>
    `<p>第二章第 ${i + 1} 段正文内容，包含内嵌图片与锚点目标，供跨章回翻定位末页使用。</p>`
  ).join('\n');
  const hiDpiSquarePng = buildSolidPng(600, 600);
  const hiDpiWidePng = buildSolidPng(600, 300);
  return buildBasicEpub({
    id: 'fixture-image-layout-01',
    title: '图文多页排版样本',
    extraManifest: [
      '<item id="img-inline" href="images/dot.png" media-type="image/png"/>',
      '<item id="img-ornament" href="images/ornament.png" media-type="image/png"/>',
      '<item id="img-wide" href="images/wide.png" media-type="image/png"/>',
      '<item id="css-main" href="styles/main.css" media-type="text/css"/>'
    ].join('\n    '),
    extraFiles: [
      { href: 'images/dot.png', data: TINY_PNG_BUF },
      { href: 'images/ornament.png', data: hiDpiSquarePng },
      { href: 'images/wide.png', data: hiDpiWidePng },
      {
        href: 'styles/main.css',
        data: 'body { letter-spacing: 0.5px; }\n.scope-probe { border-left: 4px solid rgb(20, 90, 160); padding-left: 12px; }\n.half-w { width: 50%; }\n.h-em { height: 1.5em; }\n@media amzn-kf8 { .kf8-ornament { width: 2em; } }\n'
      }
    ],
    chapters: [
      {
        href: 'ch1.xhtml',
        title: '第一章 图文正文',
        xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第一章</title><link rel="stylesheet" type="text/css" href="styles/main.css"/></head>
<body>
  <h1>第一章 图文正文</h1>
  <figure><img src="images/dot.png" alt="内嵌图" width="320" height="240"/></figure>
  <p id="ornament-center-p" style="text-align:center"><img id="ornament-px" src="images/ornament.png" alt="" width="32" height="32"/><img id="ornament-em" src="images/ornament.png" alt="" width="2em"/><img id="ornament-kf8" class="kf8-ornament" src="images/ornament.png" alt=""/><img id="ornament-natural-h" class="h-em" src="images/ornament.png" alt="" width="600" height="600"/><svg id="ornament-svg" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg></p>
  <p><img id="probed-half" class="half-w" src="images/wide.png" alt=""/></p>
  <p id="ch1-scope-probe" class="scope-probe">第一章作用域样式校验段落，用于验证分页与滚动双模式下作者样式精确生效且不串章。</p>
  ${ch1Body}
</body>
</html>`
      },
      {
        href: 'ch2.xhtml',
        title: '第二章 末页回翻',
        xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第二章</title><style>.scope-probe { border-left: 2px dashed rgb(160, 40, 20); padding-left: 6px; }</style></head>
<body>
  <h1>第二章 末页回翻</h1>
  <p id="ch2-scope-probe" class="scope-probe">第二章作用域样式校验段落，用于验证独立章内样式与第一章互不污染。</p>
  ${ch2Body}
  <p id="ch2-end">第二章结尾段落标记。</p>
</body>
</html>`
      }
    ]
  });
}

function buildRegressionEpub() {
  return buildBasicEpub({
    id: 'fixture-pdca2-regression-01',
    title: 'PDCA2 极其长的一个用于验证顶栏窄屏溢出截断效应的电子书标题名称测试卷',
    author: '回归作者',
    includeNcx: false,
    spineAttrs: '',
    chapters: [
      {
        href: 'ch1.xhtml',
        title: '第一章 正文测试',
        xhtml: '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
          '<head><title/>' +
          '<link rel="preload" as="font" href="https://fastly.jsdelivr.net/gh/Sec-ant/weread-scraper/public/fonts/HYQiHei_50S.woff2"/>' +
          '<style>' +
          '@import url("https://cdn.example.com/remote.css");' +
          '@font-face { font-family: "HYQiHei"; src: url("https://fastly.jsdelivr.net/gh/Sec-ant/weread-scraper/public/fonts/HYQiHei_50S.woff2") format("woff2"); }' +
          'p.remote-bg { background-image: url("https://cdn.example.com/bg.png"); }' +
          '</style>' +
          '</head>' +
          '<body>' +
          '<h1>第一章 正文测试</h1>' +
          '<p class="remote-bg">这里是一段包含 hello\u00a0world 词组以及注脚引用的文字<a epub:type="noteref" href="ch2.xhtml#fn1">[1]</a>。</p>' +
          '<img src="https://cdn.example.com/tracker.png" alt="远程图降级"/>' +
          '<p>下面还有一些填充文本以便分页和全文搜索校验。</p>' +
          '</body></html>'
      },
      {
        href: 'ch2.xhtml',
        title: '第二章 尾注区',
        xhtml: '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
          '<head><title/></head>' +
          '<body>' +
          '<a id="fn-mark"/><h2>第二章 尾注区</h2>' +
          '<p>Tom & Jerry 参考注释。</p>' +
          '<aside epub:type="footnote" id="fn1">' +
          '<p><img src="fig.png" alt="fig"/> 公式说明 <math><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math></p>' +
          '</aside>' +
          '</body></html>'
      }
    ]
  });
}

function buildVerticalEpub() {
  const paras = Array.from({ length: 40 }, (_, i) => (
    i % 2 === 0
      ? `<p>第${i + 1}段：天地玄黄，宇宙洪荒。日月盈昃，辰宿列张。寒来暑往，秋收冬藏。闰余成岁，律吕调阳。</p>`
      : `<p>第${i + 1}段：云腾致雨，露结为霜。金生丽水，玉出昆冈。剑号巨阙，珠称夜光。果珍李柰，菜重芥姜。</p>`
  )).join('\n  ');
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
  ${paras}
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


function buildBenchmarkEpub({ chapterCount = 40, paragraphsPerChapter = 40 } = {}) {
  const samplePara = '她抬起眼睛望着窗外缓缓飘落的细雨，书页翻动间光线在桌面轻轻移动。在电子书阅读器的全生命周期中，按需解码、样式缓存与精确锚点定位决定了长篇阅读的流畅体验。';
  const cssLines = [];
  for (let i = 0; i < 120; i++) {
    cssLines.push(`/* r${i} */ .bm-cls-${i} { margin: 0.4em 0; color: #222; background-image: url('../images/dot.png'); }`);
  }
  const entries = [
    { name: 'mimetype', data: 'application/epub+zip', store: true },
    { name: 'META-INF/container.xml', data: buildContainerXml('OEBPS/content.opf') },
    { name: 'OEBPS/styles/main.css', data: cssLines.join('\n') },
    { name: 'OEBPS/images/dot.png', data: TINY_PNG_BUF, store: true }
  ];
  const manifest = [
    '<item id="css" href="styles/main.css" media-type="text/css"/>',
    '<item id="img" href="images/dot.png" media-type="image/png"/>',
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
  ];
  const spine = [];
  const nav = [];
  for (let c = 0; c < chapterCount; c++) {
    const id = `ch${String(c).padStart(3, '0')}`;
    const href = `text/${id}.xhtml`;
    manifest.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="${id}"/>`);
    nav.push(`<li><a href="${href}">第 ${c + 1} 章 基准章节</a></li>`);
    const body = [`<h1>第 ${c + 1} 章 基准章节</h1>`];
    for (let p = 0; p < paragraphsPerChapter; p++) {
      const fn = (p % 10 === 0) ? `<sup><a id="fnref-${c}-${p}" href="#fn-${c}-${p}">[${p / 10 + 1}]</a></sup>` : '';
      body.push(`<p id="p-${p}" class="bm-cls-${p % 40}">${samplePara}（章${c + 1}-段${p + 1}）${fn}</p>`);
    }
    for (let f = 0; f < Math.ceil(paragraphsPerChapter / 10); f++) {
      body.push(`<aside id="fn-${c}-${f * 10}" class="footnote"><p><a href="#fnref-${c}-${f * 10}">${f + 1}</a> 第 ${c + 1} 章脚注 ${f + 1} 说明。</p></aside>`);
    }
    entries.push({
      name: `OEBPS/${href}`,
      data: `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>第 ${c + 1} 章</title><link rel="stylesheet" href="../styles/main.css"/></head><body>${body.join('\n')}</body></html>`
    });
  }
  entries.push({
    name: 'OEBPS/nav.xhtml',
    data: `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>TOC</title></head><body><nav epub:type="toc"><ol>${nav.join('')}</ol></nav></body></html>`
  });
  entries.push({
    name: 'OEBPS/content.opf',
    data: `<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">synthetic-bench-epub</dc:identifier><dc:title>合成基准测试书</dc:title><dc:creator>Benchmark</dc:creator><dc:language>zh-CN</dc:language></metadata><manifest>${manifest.join('\n')}</manifest><spine>${spine.join('\n')}</spine></package>`
  });
  return buildZip(entries);
}

module.exports = {
  buildBenchmarkEpub,
  TINY_PNG_BUF,
  buildZip,
  buildContainerXml,
  buildBasicEpub,
  buildCoverVariantsEpub,
  buildTocFallbackEpub,
  buildImageLayoutEpub,
  buildRegressionEpub,
  buildVerticalEpub,
  buildPrePaginatedEpub,
  buildMathMlEpub,
  buildEdgeCasesEpub,
  buildMaliciousXssEpub,
  writeFixtureSet
};
