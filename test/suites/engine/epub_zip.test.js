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
});
