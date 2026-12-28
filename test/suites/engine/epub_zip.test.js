'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { withMutedConsole } = require('../../helpers/browser_env');
const { buildZip, buildEdgeCasesEpub } = require('../../fixtures/epub_fixtures');

const EpubZip = global.EpubZip;

test.describe('EpubZip 零依赖 ZIP 解析契约', () => {
  test.it('通过 Blob.slice 仅读尾部 EOCD/CD 与按需条目，支持带注释 EOCD，close 后安全归零', async () => {
    const commentedZip = buildZip(
      [
        { name: 'META-INF/container.xml', data: '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>' },
        { name: 'OEBPS/ch1.xhtml', data: '<p>hello</p>' }
      ],
      { comment: 'tail-comment-123' }
    );
    let fullReadCalled = false;
    const sliceCalls = [];
    const blobLike = {
      size: commentedZip.length,
      slice(start, end) {
        sliceCalls.push([start, end]);
        return {
          async arrayBuffer() {
            return commentedZip.subarray(start, end).buffer.slice(
              commentedZip.byteOffset + start,
              commentedZip.byteOffset + end
            );
          }
        };
      },
      async arrayBuffer() {
        fullReadCalled = true;
        return commentedZip.buffer;
      }
    };

    const zip = await EpubZip.open(blobLike);
    assert.equal(fullReadCalled, false, '打开 ZIP 绝不得调用整文件 arrayBuffer()');
    assert.ok(sliceCalls.length >= 2, '应只切片读取 EOCD 和 CD');
    assert.equal(zip.has('META-INF/container.xml'), true);
    assert.equal(zip.has('/OEBPS/../OEBPS/ch1.xhtml'), true, '路径多级归一化应命中');

    const containerXml = await zip.readText('META-INF/container.xml');
    assert.ok(containerXml.includes('OEBPS/content.opf'));
    const blob = await zip.readBlob('OEBPS/ch1.xhtml', 'application/xhtml+xml');
    assert.ok(blob && blob.size > 0);

    zip.close();
    assert.equal(zip.has('META-INF/container.xml'), false);
    assert.equal(zip.resolveCanonicalPath('META-INF/container.xml'), '');
    assert.equal(await zip.readBytes('OEBPS/ch1.xhtml'), null);
    assert.equal(await zip.readText('OEBPS/ch1.xhtml'), '');
    assert.equal(await zip.readBlob('OEBPS/ch1.xhtml'), null);
  });

  test.it('兼容 LFH Data Descriptor (bit 3)、LFH/CD 独立 extraLen 及多样输入源（ArrayBuffer/偏移 TypedArray/无 slice）', async () => {
    const buf = buildZip([
      {
        name: 'hello.txt',
        data: 'Hello Data Descriptor!',
        dataDescriptor: true,
        extra: Buffer.from([1, 2, 3, 4, 5, 6]),
        cdExtra: Buffer.from([9, 8])
      }
    ]);

    // 1. Uint8Array 带非零 byteOffset
    const padded = Buffer.alloc(buf.length + 16);
    buf.copy(padded, 7);
    const offsetView = new Uint8Array(padded.buffer, 7, buf.length);
    const zView = await EpubZip.open(offsetView);
    assert.equal(await zView.readText('hello.txt'), 'Hello Data Descriptor!');
    zView.close();

    // 2. 纯 ArrayBuffer
    const zAb = await EpubZip.open(offsetView.slice().buffer);
    assert.equal(await zAb.readText('hello.txt'), 'Hello Data Descriptor!');
    zAb.close();

    // 3. 仅有 arrayBuffer() 无 slice() 的 Blob-like
    const noSliceBlob = {
      size: buf.length,
      async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); }
    };
    const zNoSlice = await EpubZip.open(noSliceBlob);
    assert.equal(await zNoSlice.readText('hello.txt'), 'Hello Data Descriptor!');
    zNoSlice.close();
  });

  test.it('目录项过滤、含 #/? 保留、latin1 非 UTF-8 文件名及大小写/URL 编码/畸形百分号回退', async () => {
    const buf = buildZip([
      { name: 'OEBPS/', data: Buffer.alloc(0), store: true },
      { name: 'OEBPS/file#1?v=2.xhtml', data: '<p>sharp</p>', store: true },
      { name: 'OEBPS/Chapter One.xhtml', data: '<p>space</p>', store: true },
      { name: 'OEBPS/caf\xe9.txt', data: 'latin1', encoding: 'latin1', flags: 0, store: true }
    ]);

    const zip = await withMutedConsole(async (logs) => {
      const z = await EpubZip.open(new Uint8Array(buf));
      assert.ok(logs.warn.some((m) => /non-UTF-8 ZIP entry name/.test(m)));
      return z;
    });
    assert.equal(zip.has('OEBPS'), false);
    assert.equal(zip.resolveCanonicalPath('OEBPS/file#1?v=2.xhtml'), 'OEBPS/file#1?v=2.xhtml');
    assert.equal(await zip.readText('OEBPS/file#1?v=2.xhtml'), '<p>sharp</p>');
    assert.equal(await zip.readText('oebps/chapter%20one.xhtml'), '<p>space</p>');
    assert.equal(await zip.readText('OEBPS/café.txt'), 'latin1');

    // 非法 %ZZ 百分号触发 catch 回退后仍能走小写索引或安全返回 null
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(zip.has('OEBPS/missing%ZZ'), false);
      assert.equal(zip.has('oebps/file#1?v=2.xhtml'), true);
    } finally {
      console.warn = origWarn;
    }
    zip.close();
  });

  test.it('拒绝多盘 ZIP、ZIP64 (EOCD/Locator/CD)、加密条目、损坏/越界头及不支持压缩法', async () => {
    await assert.rejects(() => EpubZip.open(new Uint8Array(10)), /too small/i);
    await assert.rejects(() => EpubZip.open(Buffer.alloc(32)), /EOCD/i);

    const multiDisk = buildZip([{ name: 'a.txt', data: 'x' }], { diskNumber: 1 });
    await assert.rejects(() => EpubZip.open(new Uint8Array(multiDisk)), /Multi-disk/i);

    const eocd64 = buildZip([{ name: 'a.txt', data: 'x' }], {
      eocdTotalEntriesOverride: 0xffff,
      eocdCdSizeOverride: 0xffffffff,
      eocdOffsetOverride: 0xffffffff
    });
    await assert.rejects(() => EpubZip.open(new Uint8Array(eocd64)), /ZIP64/);

    const zip64Loc = Buffer.alloc(20);
    zip64Loc.writeUInt32LE(0x07064b50, 0);
    const withLocator = buildZip([{ name: 'a.txt', data: 'x' }], { comment: 'pad' });
    // 将 ZIP64 Locator 放在 EOCD 前紧邻位置（20 字节前）
    const fakeLocatorZip = Buffer.concat([zip64Loc, withLocator.subarray(withLocator.length - 25)]);
    await assert.rejects(() => EpubZip.open(new Uint8Array(fakeLocatorZip)), /ZIP64/);

    const cd64 = buildZip([{ name: 'a.txt', data: 'x', compSizeOverride: 0xffffffff }]);
    await assert.rejects(() => EpubZip.open(new Uint8Array(cd64)), /ZIP64/);

    const encrypted = buildZip([{ name: 'a.txt', data: 'secret', flags: 0x801, store: true }]);
    await assert.rejects(() => EpubZip.open(new Uint8Array(encrypted)), /Encrypted/);

    const zeroDeflate = await EpubZip.open(new Uint8Array(buildZip([{ name: 'a.txt', data: Buffer.alloc(0) }])));
    assert.equal(await zeroDeflate.readText('a.txt'), '');
    zeroDeflate.close();

    const badSig = await EpubZip.open(new Uint8Array(buildZip([{ name: 'a.txt', data: 'hi', lfhSignature: 0xdeadbeef }])));
    await assert.rejects(() => badSig.readBytes('a.txt'), /signature/i);
    badSig.close();

    const unsupportedMethod = await EpubZip.open(new Uint8Array(buildZip([{ name: 'a.txt', data: 'hi', method: 9 }])));
    await assert.rejects(() => unsupportedMethod.readBytes('a.txt'), /Unsupported ZIP compression method 9/);
    unsupportedMethod.close();

    const badBounds = await EpubZip.open(new Uint8Array(buildZip([{ name: 'a.txt', data: 'hi', store: true, compSizeOverride: 9999 }])));
    await assert.rejects(() => badBounds.readBytes('a.txt'), /bounds/i);
    badBounds.close();
  });

  test.it('readText 自动识别 UTF-16LE 与 UTF-16BE BOM 解码文本', async () => {
    const str = '<p>你好</p>';
    const utf16lePayload = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, 'utf16le')]);
    const leSwap = Buffer.from(str, 'utf16le');
    for (let i = 0; i + 1 < leSwap.length; i += 2) {
      const t = leSwap[i];
      leSwap[i] = leSwap[i + 1];
      leSwap[i + 1] = t;
    }
    const utf16bePayload = Buffer.concat([Buffer.from([0xfe, 0xff]), leSwap]);

    const zipBuf = buildZip([
      { name: 'le.txt', data: utf16lePayload, store: true },
      { name: 'be.txt', data: utf16bePayload, store: true }
    ]);
    const zip = await EpubZip.open(new Uint8Array(zipBuf));
    assert.equal(await zip.readText('le.txt'), str);
    assert.equal(await zip.readText('be.txt'), str);
    zip.close();
  });

  test.it('确定性夹具与可选实书（九故事）完整读取 container.xml 与 OPF', async (t) => {
    const fxZip = await EpubZip.open(new Uint8Array(buildEdgeCasesEpub()));
    assert.ok((await fxZip.readText('META-INF/container.xml')).includes('OEBPS/content.opf'));
    fxZip.close();

    const epubPath = path.resolve('九故事 - J.D.塞林格.epub');
    if (!fs.existsSync(epubPath)) {
      t.skip('本地实书 九故事 - J.D.塞林格.epub 不存在，跳过实书 Smoke Check');
      return;
    }
    const buf = fs.readFileSync(epubPath);
    const zip = await EpubZip.open(new Blob([buf]));
    assert.ok((await zip.readText('META-INF/container.xml')).includes('rootfile'));
    zip.close();
  });

  test.it('非 UTF-8 标志位的 GB18030 中文文件名自动正确解码而不乱码', async () => {
    // "第1章.xhtml" 的 GB18030/GBK 字节: 第(B5 DA) 1(31) 章(D5 C2) .xhtml
    const gbNameBytes = Buffer.concat([
      Buffer.from('OEBPS/', 'ascii'),
      Buffer.from([0xb5, 0xda, 0x31, 0xd5, 0xc2]),
      Buffer.from('.xhtml', 'ascii')
    ]);
    const buf = buildZip([
      { name: gbNameBytes.toString('latin1'), data: '<p>中文目录</p>', encoding: 'latin1', flags: 0, store: true }
    ]);
    const zip = await EpubZip.open(new Uint8Array(buf));
    assert.equal(zip.has('OEBPS/第1章.xhtml'), true, '应将 GB18030 文件名准确解码为 OEBPS/第1章.xhtml');
    assert.equal(await zip.readText('OEBPS/第1章.xhtml'), '<p>中文目录</p>');
    zip.close();
  });

  test.it('Cycle 2 回归：readText 嗅探 XML encoding="GB18030" 并对伪造 uncompSize 解压流熔断', async () => {
    const gbXml = Buffer.concat([
      Buffer.from('<?xml version="1.0" encoding="GB18030"?><p>', 'ascii'),
      Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2]), // "第一章" in GB18030
      Buffer.from('</p>', 'ascii')
    ]);
    const encZip = await EpubZip.open(new Uint8Array(buildZip([
      { name: 'ch.xhtml', data: gbXml, store: true }
    ])));
    const decoded = await encZip.readText('ch.xhtml');
    assert.ok(decoded.includes('第一章'), `XML encoding="GB18030" 应正确解码，实际: ${decoded}`);
    encZip.close();

    // 伪造极小 uncompSize (10) 与超大实际 deflated 数据触发流式解压熔断
    const bigPayload = Buffer.alloc(64 * 1024, 0x41);
    const bombBuf = buildZip([{ name: 'bomb.txt', data: bigPayload, uncompSizeOverride: 10 }]);
    const bombZip = await EpubZip.open(new Uint8Array(bombBuf));
    await assert.rejects(() => bombZip.readBytes('bomb.txt', 1024), /exceeds safe uncompressed size limit/i);
    bombZip.close();
  });

  test.it('v3.8 Wave 1 回归：readText 遵循 UTF-8 优先权防伪标 gb2312 乱码、支持 CSS @charset 与 24MB 文本限流', async () => {
    const utf8WithFakeGbMeta = Buffer.from('<meta charset="gb2312"><p>真实UTF-8中文正文不乱码</p>', 'utf8');
    const utf8BomWithFakeGbMeta = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      utf8WithFakeGbMeta
    ]);
    const realGbCss = Buffer.concat([
      Buffer.from('@charset "gb18030"; /* ', 'ascii'),
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), // "中文" in GB18030
      Buffer.from(' */ body { color: red; }', 'ascii')
    ]);
    const zip = await EpubZip.open(new Uint8Array(buildZip([
      { name: 'utf8.xhtml', data: utf8WithFakeGbMeta, store: true },
      { name: 'utf8bom.xhtml', data: utf8BomWithFakeGbMeta, store: true },
      { name: 'gb.css', data: realGbCss, store: true },
      { name: 'huge.txt', data: Buffer.from('x', 'ascii'), uncompSizeOverride: 25 * 1024 * 1024 }
    ])));
    const s1 = await zip.readText('utf8.xhtml');
    assert.ok(s1.includes('真实UTF-8中文正文不乱码'), `UTF-8 正文伪标 gb2312 不应乱码，实际: ${s1}`);
    const s2 = await zip.readText('utf8bom.xhtml');
    assert.ok(s2.includes('真实UTF-8中文正文不乱码') && !s2.startsWith('\uFEFF'), 'UTF-8 BOM 应准确剥离并无乱码');
    const s3 = await zip.readText('gb.css');
    assert.ok(s3.includes('中文'), `CSS @charset gb18030 应正确解码，实际: ${s3}`);
    await assert.rejects(() => zip.readText('huge.txt'), /exceeds safe uncompressed size limit/i);
    zip.close();
  });

  test.it('v3.8 Wave 2 回归：Blob 源 STORED 条目 readBlob 走零拷贝 slice 直通并精准对齐 LFH extraLen', async () => {
    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
    const zipBuf = buildZip([
      { name: 'OEBPS/cover.png', data: imgBytes, store: true },
      { name: 'OEBPS/ch1.xhtml', data: Buffer.from('<p>hello</p>', 'utf8'), store: false }
    ]);
    const zipBlob = new Blob([zipBuf], { type: 'application/epub+zip' });
    const zip = await EpubZip.open(zipBlob);
    const outBlob = await zip.readBlob('OEBPS/cover.png', 'image/png');
    assert.ok(outBlob instanceof Blob);
    assert.equal(outBlob.type, 'image/png');
    assert.equal(outBlob.size, imgBytes.length);
    assert.deepEqual(Buffer.from(await outBlob.arrayBuffer()), imgBytes);

    const deflatedBlob = await zip.readBlob('OEBPS/ch1.xhtml', 'application/xhtml+xml');
    assert.equal(await deflatedBlob.text(), '<p>hello</p>');

    // Phase 2: DEFLATE 条目 readBlobWithHead 直接返回解压首块，免去二次 blob.slice().arrayBuffer()
    const deflatedPngZip = await EpubZip.open(new Blob([buildZip([
      { name: 'OEBPS/img.png', data: imgBytes, store: false }
    ])]));
    const withHead = await deflatedPngZip.readBlobWithHead('OEBPS/img.png', 'image/png', 16);
    assert.ok(withHead && withHead.blob instanceof Blob && withHead.headBytes instanceof Uint8Array);
    assert.deepEqual(Buffer.from(withHead.headBytes), imgBytes);
    deflatedPngZip.close();
    zip.close();
  });
});
