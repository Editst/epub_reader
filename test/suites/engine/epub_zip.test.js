'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { loadWindowScript } = require('../../helpers/browser_env');
const { buildEdgeCasesEpub } = require('../../fixtures/epub_fixtures');

loadWindowScript(path.resolve('src/engine/epub-zip.js'));
const EpubZip = global.EpubZip;

function buildDataDescriptorZip() {
  const name = Buffer.from('hello.txt', 'utf8');
  const raw = Buffer.from('Hello Data Descriptor!', 'utf8');
  const comp = zlib.deflateRawSync(raw);

  // LFH with flags=0x08 (Data Descriptor) and compSize=0, uncompSize=0
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0x0808, 6);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt16LE(name.length, 26);

  const dd = Buffer.alloc(16);
  dd.writeUInt32LE(0x08074b50, 0);
  dd.writeUInt32LE(0, 4);
  dd.writeUInt32LE(comp.length, 8);
  dd.writeUInt32LE(raw.length, 12);

  const cdOffset = lfh.length + name.length + comp.length + dd.length;
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(0x0808, 8);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt32LE(comp.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(name.length, 28);
  cdh.writeUInt32LE(0, 42);

  const cdSize = cdh.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, name, comp, dd, cdh, name, eocd]);
}

test.describe('EpubZip 零依赖 ZIP 解析契约', () => {
  test.it('通过 Blob.slice 仅读尾部 EOCD/CD 与按需条目，不整书读入内存', async () => {
    const epubBuf = buildEdgeCasesEpub();
    let fullReadCalled = false;
    const sliceCalls = [];
    const blobLike = {
      size: epubBuf.length,
      slice(start, end) {
        sliceCalls.push([start, end]);
        return {
          async arrayBuffer() {
            return epubBuf.subarray(start, end).buffer.slice(
              epubBuf.byteOffset + start,
              epubBuf.byteOffset + end
            );
          }
        };
      },
      async arrayBuffer() {
        fullReadCalled = true;
        return epubBuf.buffer;
      }
    };

    const zip = await EpubZip.open(blobLike);
    assert.equal(fullReadCalled, false, '打开 ZIP 绝不得调用整文件 arrayBuffer()');
    assert.ok(sliceCalls.length >= 2, '应只切片读取 EOCD 和 CD');
    assert.equal(zip.has('META-INF/container.xml'), true);
    assert.equal(zip.has('/OEBPS/../OEBPS/content.opf'), true, '路径多级归一化应命中');

    const containerXml = await zip.readText('META-INF/container.xml');
    assert.ok(containerXml.includes('OEBPS/content.opf'));
    const blob = await zip.readBlob('OEBPS/ch1.xhtml', 'application/xhtml+xml');
    assert.ok(blob && blob.size > 0);
    zip.close();
    assert.equal(zip.has('META-INF/container.xml'), false);
  });

  test.it('兼容 LFH Data Descriptor (bit 3) 仅依赖 Central Directory compSize 解压', async () => {
    const buf = buildDataDescriptorZip();
    const zip = await EpubZip.open(new Uint8Array(buf));
    const text = await zip.readText('hello.txt');
    assert.equal(text, 'Hello Data Descriptor!');
    zip.close();
  });

  test.it('对真实 EPUB 文件（九故事）完整读取 container.xml 与 OPF', async () => {
    const epubPath = path.resolve('九故事 - J.D.塞林格.epub');
    if (!fs.existsSync(epubPath)) return;
    const buf = fs.readFileSync(epubPath);
    const zip = await EpubZip.open(new Blob([buf]));
    const container = await zip.readText('META-INF/container.xml');
    assert.ok(container.includes('rootfile'));
    zip.close();
  });

  test.it('ZIP64 档案显式拒绝并抛出可读错误', async () => {
    const eocd64 = Buffer.alloc(22);
    eocd64.writeUInt32LE(0x06054b50, 0);
    eocd64.writeUInt16LE(0xffff, 8);
    eocd64.writeUInt16LE(0xffff, 10);
    eocd64.writeUInt32LE(0xffffffff, 12);
    eocd64.writeUInt32LE(0xffffffff, 16);

    await assert.rejects(() => EpubZip.open(new Uint8Array(eocd64)), /ZIP64/);
  });

  test.it('目录项 (trailing /) 被正确过滤，真实含 #/? 文件名经 resolveCanonicalPath 精确保留', async () => {
    const entries = [
      ['OEBPS/', Buffer.alloc(0)],
      ['OEBPS/file#1?v=2.xhtml', Buffer.from('<p>sharp</p>', 'utf8')]
    ];
    const lfhList = [], cdList = []; let off = 0;
    for (const [name, data] of entries) {
      const nb = Buffer.from(name, 'utf8');
      const lfh = Buffer.alloc(30 + nb.length);
      lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0x800, 6);
      lfh.writeUInt32LE(data.length, 18); lfh.writeUInt32LE(data.length, 22);
      lfh.writeUInt16LE(nb.length, 26); nb.copy(lfh, 30);
      lfhList.push(lfh, data);
      const cd = Buffer.alloc(46 + nb.length);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x800, 8);
      cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(nb.length, 28); cd.writeUInt32LE(off, 42); nb.copy(cd, 46);
      cdList.push(cd); off += lfh.length + data.length;
    }
    const cdBuf = Buffer.concat(cdList);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(off, 16);

    const zip = await EpubZip.open(new Uint8Array(Buffer.concat([...lfhList, cdBuf, eocd])));
    assert.equal(zip.has('OEBPS'), false, '目录项不应混入文件表');
    assert.equal(zip.resolveCanonicalPath('OEBPS/file#1?v=2.xhtml'), 'OEBPS/file#1?v=2.xhtml');
    assert.equal(await zip.readText('OEBPS/file#1?v=2.xhtml'), '<p>sharp</p>');
    zip.close();
  });

  test.it('显式拒绝加密条目 (flags & 1) 与越界 LFH 偏移，0 字节 deflate 条目安全返回空文本', async () => {
    const buildSingle = (flags, method, payload, tamperCompSize = null) => {
      const nb = Buffer.from('a.txt', 'utf8');
      const lfh = Buffer.alloc(30 + nb.length);
      lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(flags, 6);
      lfh.writeUInt16LE(method, 8);
      lfh.writeUInt32LE(tamperCompSize ?? payload.length, 18); lfh.writeUInt32LE(payload.length, 22);
      lfh.writeUInt16LE(nb.length, 26); nb.copy(lfh, 30);
      const cd = Buffer.alloc(46 + nb.length);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(flags, 8);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt32LE(tamperCompSize ?? payload.length, 20); cd.writeUInt32LE(payload.length, 24);
      cd.writeUInt16LE(nb.length, 28); cd.writeUInt32LE(0, 42); nb.copy(cd, 46);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(lfh.length + payload.length, 16);
      return new Uint8Array(Buffer.concat([lfh, payload, cd, eocd]));
    };

    const zZero = await EpubZip.open(buildSingle(0x800, 8, Buffer.alloc(0)));
    assert.equal(await zZero.readText('a.txt'), '');
    zZero.close();

    await assert.rejects(() => EpubZip.open(buildSingle(0x801, 0, Buffer.from('secret'))), /Encrypted/);

    const zBadBounds = await EpubZip.open(buildSingle(0x800, 0, Buffer.from('hi'), 9999));
    await assert.rejects(() => zBadBounds.readBytes('a.txt'), /Corrupt|bounds|truncated/i);
    zBadBounds.close();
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

    const buildTwo = () => {
      const entries = [['le.txt', utf16lePayload], ['be.txt', utf16bePayload]];
      const lfhList = [], cdList = []; let off = 0;
      for (const [name, data] of entries) {
        const nb = Buffer.from(name, 'utf8');
        const lfh = Buffer.alloc(30 + nb.length);
        lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0x800, 6);
        lfh.writeUInt32LE(data.length, 18); lfh.writeUInt32LE(data.length, 22);
        lfh.writeUInt16LE(nb.length, 26); nb.copy(lfh, 30);
        lfhList.push(lfh, data);
        const cd = Buffer.alloc(46 + nb.length);
        cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x800, 8);
        cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
        cd.writeUInt16LE(nb.length, 28); cd.writeUInt32LE(off, 42); nb.copy(cd, 46);
        cdList.push(cd); off += lfh.length + data.length;
      }
      const cdBuf = Buffer.concat(cdList);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(off, 16);
      return new Uint8Array(Buffer.concat([...lfhList, cdBuf, eocd]));
    };

    const zip = await EpubZip.open(buildTwo());
    assert.equal(await zip.readText('le.txt'), str);
    assert.equal(await zip.readText('be.txt'), str);
    zip.close();
  });
});
