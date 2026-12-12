/**
 * src/engine/epub-zip.js
 * 零依赖轻量 ZIP 读取器：Blob.slice 仅读尾 64KB EOCD/CD + DecompressionStream('deflate-raw') 按需解压。
 */
(function () {
  'use strict';

  const SIG_EOCD = 0x06054b50;
  const SIG_ZIP64_LOCATOR = 0x07064b50;
  const SIG_CD = 0x02014b50;
  const SIG_LFH = 0x04034b50;
  const TAIL_MAX_BYTES = 65557;
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

  function normalizeZipPath(rawPath) {
    const clean = String(rawPath || '').replace(/\\/g, '/').split('#')[0].split('?')[0];
    const parts = [];
    for (const seg of clean.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length > 0) parts.pop();
      } else {
        parts.push(seg);
      }
    }
    return parts.join('/');
  }

  async function sliceBytes(source, start, end) {
    if (source instanceof Uint8Array) {
      return source.subarray(start, end);
    }
    if (source instanceof ArrayBuffer) {
      return new Uint8Array(source.slice(start, end));
    }
    if (ArrayBuffer.isView(source)) {
      return new Uint8Array(source.buffer, source.byteOffset + start, Math.max(0, end - start));
    }
    if (typeof source.slice === 'function') {
      const sliced = source.slice(start, end);
      if (typeof sliced.arrayBuffer === 'function') {
        return new Uint8Array(await sliced.arrayBuffer());
      }
      if (sliced instanceof ArrayBuffer) {
        return new Uint8Array(sliced);
      }
    }
    if (typeof source.arrayBuffer === 'function') {
      const buf = await source.arrayBuffer();
      return new Uint8Array(buf.slice(start, end));
    }
    throw new Error('Unsupported EPUB source for EpubZip');
  }

  function getSourceSize(source) {
    if (!source) return 0;
    if (typeof source.size === 'number') return source.size;
    if (typeof source.byteLength === 'number') return source.byteLength;
    if (typeof source.length === 'number') return source.length;
    return 0;
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('DecompressionStream is not supported in this environment');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  }

  const EpubZip = {
    normalizePath: normalizeZipPath,

    async open(blobOrBuf) {
      if (!blobOrBuf) throw new Error('Empty EPUB source');
      const totalSize = getSourceSize(blobOrBuf);
      if (totalSize < 22) throw new Error('Invalid EPUB archive: file too small');

      const tailStart = Math.max(0, totalSize - TAIL_MAX_BYTES);
      const tailBytes = await sliceBytes(blobOrBuf, tailStart, totalSize);
      const tailDv = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);

      let eocdPos = -1;
      for (let i = tailBytes.length - 22; i >= 0; i--) {
        if (tailDv.getUint32(i, true) === SIG_EOCD) {
          eocdPos = i;
          break;
        }
      }
      if (eocdPos < 0) throw new Error('Invalid EPUB archive: EOCD not found');

      const diskEntries = tailDv.getUint16(eocdPos + 8, true);
      const totalEntries = tailDv.getUint16(eocdPos + 10, true);
      const cdSize = tailDv.getUint32(eocdPos + 12, true);
      const cdOffset = tailDv.getUint32(eocdPos + 16, true);

      if (
        diskEntries === 0xffff ||
        totalEntries === 0xffff ||
        cdSize === 0xffffffff ||
        cdOffset === 0xffffffff ||
        (eocdPos >= 20 && tailDv.getUint32(eocdPos - 20, true) === SIG_ZIP64_LOCATOR)
      ) {
        throw new Error('ZIP64 archive is not supported');
      }

      if (cdOffset + cdSize > totalSize) {
        throw new Error('Invalid EPUB archive: central directory out of bounds');
      }

      const cdBytes = await sliceBytes(blobOrBuf, cdOffset, cdOffset + cdSize);
      const cdDv = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);

      const entries = new Map();
      const lowerIndex = new Map();
      let p = 0;

      while (p + 46 <= cdBytes.length) {
        if (cdDv.getUint32(p, true) !== SIG_CD) break;
        const flags = cdDv.getUint16(p + 8, true);
        const method = cdDv.getUint16(p + 10, true);
        const compSize = cdDv.getUint32(p + 20, true);
        const uncompSize = cdDv.getUint32(p + 24, true);
        const nameLen = cdDv.getUint16(p + 28, true);
        const extraLen = cdDv.getUint16(p + 30, true);
        const commentLen = cdDv.getUint16(p + 32, true);
        const lfhOffset = cdDv.getUint32(p + 42, true);

        if (compSize === 0xffffffff || uncompSize === 0xffffffff || lfhOffset === 0xffffffff) {
          throw new Error('ZIP64 archive is not supported');
        }

        const rawName = utf8Decoder.decode(cdBytes.subarray(p + 46, p + 46 + nameLen));
        const name = normalizeZipPath(rawName);
        if (name && !name.endsWith('/')) {
          const entry = { name, rawName, flags, method, compSize, uncompSize, lfhOffset };
          entries.set(name, entry);
          lowerIndex.set(name.toLowerCase(), entry);
        }
        p += 46 + nameLen + extraLen + commentLen;
      }

      function resolveEntry(path) {
        const norm = normalizeZipPath(path);
        if (entries.has(norm)) return entries.get(norm);
        try {
          const decoded = normalizeZipPath(decodeURIComponent(norm));
          if (entries.has(decoded)) return entries.get(decoded);
          const lowDecoded = lowerIndex.get(decoded.toLowerCase());
          if (lowDecoded) return lowDecoded;
        } catch (err) {
          console.warn('[EpubZip] decodeURIComponent fallback failed:', path, err);
        }
        return lowerIndex.get(norm.toLowerCase()) || null;
      }

      let closed = false;
      let activeSource = blobOrBuf;

      return {
        entries,
        has(path) {
          return !closed && Boolean(resolveEntry(path));
        },
        async readBytes(path) {
          if (closed || !activeSource) return null;
          const entry = resolveEntry(path);
          if (!entry) return null;

          const lfhHeader = await sliceBytes(activeSource, entry.lfhOffset, entry.lfhOffset + 30);
          if (lfhHeader.length < 30) throw new Error('Corrupt ZIP local file header: ' + entry.name);
          const lfhDv = new DataView(lfhHeader.buffer, lfhHeader.byteOffset, lfhHeader.byteLength);
          if (lfhDv.getUint32(0, true) !== SIG_LFH) {
            throw new Error('Invalid ZIP local file header signature: ' + entry.name);
          }

          const lfhNameLen = lfhDv.getUint16(26, true);
          const lfhExtraLen = lfhDv.getUint16(28, true);
          const dataStart = entry.lfhOffset + 30 + lfhNameLen + lfhExtraLen;
          const compBytes = await sliceBytes(activeSource, dataStart, dataStart + entry.compSize);

          if (entry.method === 0) return compBytes;
          if (entry.method === 8) return inflateRaw(compBytes);
          throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
        },
        async readText(path) {
          const bytes = await this.readBytes(path);
          return bytes ? utf8Decoder.decode(bytes) : '';
        },
        async readBlob(path, mime = 'application/octet-stream') {
          const bytes = await this.readBytes(path);
          return bytes ? new Blob([bytes], { type: mime }) : null;
        },
        close() {
          closed = true;
          activeSource = null;
          entries.clear();
          lowerIndex.clear();
        }
      };
    }
  };

  window.EpubZip = EpubZip;
})();
