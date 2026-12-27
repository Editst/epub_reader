/**
 * src/engine/epub-zip.js
 * 零依赖轻量 ZIP 读取器：Blob.slice 仅读尾 64KB EOCD/CD + DecompressionStream('deflate-raw') 按需解压。
 */
(function () {
  'use strict';

  const SIG_EOCD = 0x06054b50;
  const SIG_ZIP64_EOCD = 0x06064b50;
  const SIG_ZIP64_LOCATOR = 0x07064b50;
  const SIG_CD = 0x02014b50;
  const SIG_LFH = 0x04034b50;
  const TAIL_MAX_BYTES = 65577;
  const LFH_PREFETCH_EXTRA = 256;
  const MAX_UNCOMP_BYTES = 256 * 1024 * 1024;
  const MAX_TEXT_ENTRY_BYTES = 24 * 1024 * 1024;
  const MAX_CD_BYTES = 64 * 1024 * 1024;
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
  const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
  const latin1Decoder = new TextDecoder('latin1');
  let gb18030Decoder = null;
  try { gb18030Decoder = new TextDecoder('gb18030', { fatal: false }); } catch (_err) { gb18030Decoder = null; }

  function _collapsePathSegments(rawPath) {
    const parts = [];
    for (const seg of String(rawPath || '').replace(/\\/g, '/').split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length > 0) parts.pop();
      } else {
        parts.push(seg);
      }
    }
    return parts.join('/');
  }

  function normalizeZipPath(rawPath) {
    const clean = String(rawPath || '').replace(/\\/g, '/').split('#')[0].split('?')[0];
    return _collapsePathSegments(clean);
  }

  function normalizeEntryPath(rawName) {
    return _collapsePathSegments(rawName);
  }

  function _decodeZipName(nameBytes, flags) {
    const decoded = utf8Decoder.decode(nameBytes);
    if ((flags & 0x800) || !decoded.includes('\uFFFD')) {
      return decoded;
    }
    if (gb18030Decoder) {
      const gbDecoded = gb18030Decoder.decode(nameBytes);
      if (gbDecoded && !gbDecoded.includes('\uFFFD')) {
        return gbDecoded;
      }
    }
    console.warn('[EpubZip] non-UTF-8 ZIP entry name detected, falling back to latin1');
    return latin1Decoder.decode(nameBytes);
  }

  function _readUint64Safe(dv, offset) {
    const lo = dv.getUint32(offset, true);
    const hi = dv.getUint32(offset + 4, true);
    const val = hi * 4294967296 + lo;
    if (!Number.isSafeInteger(val)) throw new Error('ZIP64 value exceeds safe integer range');
    return val;
  }

  async function sliceBytes(source, start, end) {
    if (source instanceof Uint8Array) {
      return source.subarray(start, end);
    }
    if (source instanceof ArrayBuffer) {
      return new Uint8Array(source.slice(start, end));
    }
    if (ArrayBuffer.isView(source)) {
      const clampedStart = Math.max(0, Math.min(source.byteLength, start));
      const clampedEnd = Math.max(clampedStart, Math.min(source.byteLength, end));
      return new Uint8Array(source.buffer, source.byteOffset + clampedStart, clampedEnd - clampedStart);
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

  async function inflateRawChunks(bytes, maxOutBytes = MAX_UNCOMP_BYTES) {
    if (!bytes || bytes.length === 0) return { chunks: [], total: 0 };
    if (typeof DecompressionStream !== 'function') {
      throw new Error('DecompressionStream is not supported in this environment');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const writePromise = Promise.all([writer.write(bytes), writer.close()]).catch((err) => err);
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxOutBytes) {
            await reader.cancel('ZIP entry exceeds safe uncompressed size limit').catch(() => {});
            throw new Error('ZIP entry exceeds safe uncompressed size limit');
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const writeErr = await writePromise;
    if (writeErr instanceof Error) throw writeErr;
    return { chunks, total };
  }

  async function inflateRaw(bytes, maxOutBytes = MAX_UNCOMP_BYTES) {
    const { chunks, total } = await inflateRawChunks(bytes, maxOutBytes);
    if (total === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  const EpubZip = {
    async validateEpubContainer(source) {
      try {
        const archive = await EpubZip.open(source);
        try {
          return archive.has('META-INF/container.xml');
        } finally {
          archive.close();
        }
      } catch (_) {
        return false;
      }
    },

    normalizePath: normalizeZipPath,

    async open(blobOrBuf) {
      if (!blobOrBuf) throw new Error('Empty EPUB source');
      const totalSize = getSourceSize(blobOrBuf);
      if (totalSize < 22) throw new Error('Invalid EPUB archive: file too small');

      const entries = new Map();
      const lowerIndex = new Map();

      const tailStart = Math.max(0, totalSize - TAIL_MAX_BYTES);
      const tailBytes = await sliceBytes(blobOrBuf, tailStart, totalSize);
      const tailDv = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);

      let eocdPos = -1;
      for (let i = tailBytes.length - 22; i >= 0; i--) {
        if (tailDv.getUint32(i, true) === SIG_EOCD) {
          const eocdCommentLen = tailDv.getUint16(i + 20, true);
          if (i + 22 + eocdCommentLen === tailBytes.length) {
            eocdPos = i;
            break;
          }
        }
      }
      if (eocdPos < 0) throw new Error('Invalid EPUB archive: EOCD not found');

      let diskNum = tailDv.getUint16(eocdPos + 4, true);
      let cdDisk = tailDv.getUint16(eocdPos + 6, true);
      let diskEntries = tailDv.getUint16(eocdPos + 8, true);
      let totalEntries = tailDv.getUint16(eocdPos + 10, true);
      let cdSize = tailDv.getUint32(eocdPos + 12, true);
      let cdOffset = tailDv.getUint32(eocdPos + 16, true);

      const hasZip64Locator = eocdPos >= 20 && tailDv.getUint32(eocdPos - 20, true) === SIG_ZIP64_LOCATOR;
      const needsZip64 =
        diskEntries === 0xffff ||
        totalEntries === 0xffff ||
        cdSize === 0xffffffff ||
        cdOffset === 0xffffffff ||
        hasZip64Locator;

      if (needsZip64) {
        if (!hasZip64Locator) {
          throw new Error('Invalid ZIP64 archive: missing ZIP64 locator');
        }
        const z64EocdOffset = _readUint64Safe(tailDv, eocdPos - 12);
        if (z64EocdOffset + 56 > totalSize) {
          throw new Error('Invalid ZIP64 archive: ZIP64 EOCD out of bounds');
        }
        const z64Bytes = await sliceBytes(blobOrBuf, z64EocdOffset, z64EocdOffset + 56);
        const z64Dv = new DataView(z64Bytes.buffer, z64Bytes.byteOffset, z64Bytes.byteLength);
        if (z64Bytes.length < 56 || z64Dv.getUint32(0, true) !== SIG_ZIP64_EOCD) {
          throw new Error('Invalid ZIP64 archive: bad ZIP64 EOCD signature');
        }
        diskNum = z64Dv.getUint32(16, true);
        cdDisk = z64Dv.getUint32(20, true);
        diskEntries = _readUint64Safe(z64Dv, 24);
        totalEntries = _readUint64Safe(z64Dv, 32);
        cdSize = _readUint64Safe(z64Dv, 40);
        cdOffset = _readUint64Safe(z64Dv, 48);
      }

      if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
        throw new Error('Multi-disk ZIP archive is not supported');
      }

      if (cdSize > MAX_CD_BYTES || cdOffset + cdSize > totalSize) {
        throw new Error('Invalid EPUB archive: central directory out of bounds');
      }

      const cdBytes = await sliceBytes(blobOrBuf, cdOffset, cdOffset + cdSize);
      const cdDv = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);


      let p = 0;

      while (p + 46 <= cdBytes.length) {
        if (cdDv.getUint32(p, true) !== SIG_CD) {
          throw new Error('Invalid EPUB archive: corrupt central directory entry');
        }
        const flags = cdDv.getUint16(p + 8, true);
        const method = cdDv.getUint16(p + 10, true);
        let compSize = cdDv.getUint32(p + 20, true);
        let uncompSize = cdDv.getUint32(p + 24, true);
        const nameLen = cdDv.getUint16(p + 28, true);
        const extraLen = cdDv.getUint16(p + 30, true);
        const commentLen = cdDv.getUint16(p + 32, true);
        let lfhOffset = cdDv.getUint32(p + 42, true);

        if (p + 46 + nameLen + extraLen + commentLen > cdBytes.length) {
          throw new Error('Invalid EPUB archive: central directory entry out of bounds');
        }
        if (compSize === 0xffffffff || uncompSize === 0xffffffff || lfhOffset === 0xffffffff) {
          let exPos = p + 46 + nameLen;
          const exEnd = exPos + extraLen;
          let resolved64 = false;
          while (exPos + 4 <= exEnd) {
            const headerId = cdDv.getUint16(exPos, true);
            const dataSize = cdDv.getUint16(exPos + 2, true);
            exPos += 4;
            if (headerId === 0x0001 && exPos + dataSize <= exEnd) {
              let cursor = exPos;
              if (uncompSize === 0xffffffff && cursor + 8 <= exPos + dataSize) {
                uncompSize = _readUint64Safe(cdDv, cursor); cursor += 8;
              }
              if (compSize === 0xffffffff && cursor + 8 <= exPos + dataSize) {
                compSize = _readUint64Safe(cdDv, cursor); cursor += 8;
              }
              if (lfhOffset === 0xffffffff && cursor + 8 <= exPos + dataSize) {
                lfhOffset = _readUint64Safe(cdDv, cursor); cursor += 8;
              }
              resolved64 = compSize !== 0xffffffff && uncompSize !== 0xffffffff && lfhOffset !== 0xffffffff;
              break;
            }
            exPos += dataSize;
          }
          if (!resolved64) {
            throw new Error('Invalid ZIP64 archive: missing ZIP64 extra field');
          }
        }

        const rawName = _decodeZipName(cdBytes.subarray(p + 46, p + 46 + nameLen), flags);
        if (flags & 1) {
          throw new Error('Encrypted EPUB entry is not supported: ' + rawName);
        }
        if (rawName && !rawName.endsWith('/') && !rawName.endsWith('\\')) {
          const name = normalizeEntryPath(rawName);
          if (name) {
            const entry = { name, rawName, flags, method, compSize, uncompSize, lfhOffset, nameLen };
            entries.set(name, entry);
            lowerIndex.set(name.toLowerCase(), entry);
          }
        }
        p += 46 + nameLen + extraLen + commentLen;
      }

      function resolveEntry(path) {
        const rawClean = String(path || '').replace(/\\/g, '/');
        const directNorm = normalizeEntryPath(rawClean);
        if (entries.has(directNorm)) return entries.get(directNorm);
        const norm = normalizeZipPath(rawClean);
        if (entries.has(norm)) return entries.get(norm);
        try {
          const decodedDirect = normalizeEntryPath(decodeURIComponent(rawClean));
          if (entries.has(decodedDirect)) return entries.get(decodedDirect);
          const decoded = normalizeZipPath(decodeURIComponent(norm));
          if (entries.has(decoded)) return entries.get(decoded);
          const lowDecoded = lowerIndex.get(decoded.toLowerCase()) || lowerIndex.get(decodedDirect.toLowerCase());
          if (lowDecoded) return lowDecoded;
        } catch (err) {
          console.warn('[EpubZip] decodeURIComponent fallback failed:', path, err);
        }
        return lowerIndex.get(norm.toLowerCase()) || lowerIndex.get(directNorm.toLowerCase()) || null;
      }

      let closed = false;
      let activeSource = blobOrBuf;

      async function _resolveEntryDataOffset(entry) {
        if (Number.isInteger(entry._dataStart) && entry._dataStart >= 0) {
          return entry._dataStart;
        }
        if (entry.lfhOffset + 30 > totalSize) {
          throw new Error('Corrupt ZIP local file header out of bounds: ' + entry.name);
        }
        const lfhBytes = await sliceBytes(activeSource, entry.lfhOffset, entry.lfhOffset + 30);
        if (lfhBytes.length < 30) throw new Error('Corrupt ZIP local file header: ' + entry.name);
        const lfhDv = new DataView(lfhBytes.buffer, lfhBytes.byteOffset, lfhBytes.byteLength);
        if (lfhDv.getUint32(0, true) !== SIG_LFH) {
          throw new Error('Invalid ZIP local file header signature: ' + entry.name);
        }
        const lfhNameLen = lfhDv.getUint16(26, true);
        const lfhExtraLen = lfhDv.getUint16(28, true);
        const dataStart = entry.lfhOffset + 30 + lfhNameLen + lfhExtraLen;
        if (dataStart + entry.compSize > totalSize) {
          throw new Error('Corrupt ZIP entry data out of bounds: ' + entry.name);
        }
        entry._dataStart = dataStart;
        return dataStart;
      }

      async function _readCompressedBytes(entry) {
        if (Number.isInteger(entry._dataStart) && entry._dataStart >= 0) {
          return sliceBytes(activeSource, entry._dataStart, entry._dataStart + entry.compSize);
        }
        if (entry.lfhOffset + 30 > totalSize) {
          throw new Error('Corrupt ZIP local file header out of bounds: ' + entry.name);
        }
        // Single-slice prefetch: read LFH + expected name + up to 256B extra + compressed payload in 1 I/O
        const prefetchEnd = Math.min(totalSize, entry.lfhOffset + 30 + (entry.nameLen || 0) + LFH_PREFETCH_EXTRA + entry.compSize);
        const chunk = await sliceBytes(activeSource, entry.lfhOffset, prefetchEnd);
        if (chunk.length < 30) throw new Error('Corrupt ZIP local file header: ' + entry.name);
        const lfhDv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (lfhDv.getUint32(0, true) !== SIG_LFH) {
          throw new Error('Invalid ZIP local file header signature: ' + entry.name);
        }
        const lfhNameLen = lfhDv.getUint16(26, true);
        const lfhExtraLen = lfhDv.getUint16(28, true);
        const relDataStart = 30 + lfhNameLen + lfhExtraLen;
        const dataStart = entry.lfhOffset + relDataStart;
        if (dataStart + entry.compSize > totalSize) {
          throw new Error('Corrupt ZIP entry data out of bounds: ' + entry.name);
        }
        entry._dataStart = dataStart;
        return (relDataStart + entry.compSize <= chunk.length)
          ? chunk.subarray(relDataStart, relDataStart + entry.compSize)
          : sliceBytes(activeSource, dataStart, dataStart + entry.compSize);
      }

      return {
        entries,
        has(path) {
          return !closed && Boolean(resolveEntry(path));
        },
        resolveCanonicalPath(path) {
          if (closed) return '';
          return resolveEntry(path)?.name || '';
        },
        async readBytes(path, maxOutBytes = MAX_UNCOMP_BYTES) {
          if (closed || !activeSource) return null;
          const entry = resolveEntry(path);
          if (!entry) return null;
          const limit = Number.isFinite(maxOutBytes) && maxOutBytes > 0 ? maxOutBytes : MAX_UNCOMP_BYTES;
          if (entry.uncompSize > limit) {
            throw new Error('ZIP entry exceeds safe uncompressed size limit: ' + entry.name);
          }
          const compBytes = await _readCompressedBytes(entry);
          if (entry.method === 0) return compBytes;
          if (entry.method === 8) return inflateRaw(compBytes, limit);
          throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
        },
        async readText(path) {
          const bytes = await this.readBytes(path, MAX_TEXT_ENTRY_BYTES);
          if (!bytes) return '';
          if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
            return utf8Decoder.decode(bytes.subarray(3));
          }
          if (bytes.length >= 2) {
            if (bytes[0] === 0xff && bytes[1] === 0xfe) {
              return new TextDecoder('utf-16le').decode(bytes);
            }
            if (bytes[0] === 0xfe && bytes[1] === 0xff) {
              return new TextDecoder('utf-16be').decode(bytes);
            }
          }
          try {
            return utf8FatalDecoder.decode(bytes);
          } catch (_utf8Err) {
            /* non-UTF-8 byte sequence: fall through to declared charset sniffing */
          }
          const headProbe = latin1Decoder.decode(bytes.subarray(0, Math.min(512, bytes.length)));
          const encMatch = /<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(headProbe) ||
            /<meta[^>]*\bcharset\s*=\s*["']?([^"'\s/>;]+)/i.exec(headProbe) ||
            /^\s*@charset\s+["']([^"']+)["']/i.exec(headProbe);
          if (encMatch) {
            const declared = encMatch[1].trim().toLowerCase();
            if (declared && declared !== 'utf-8' && declared !== 'utf8') {
              try {
                return new TextDecoder(declared, { fatal: false }).decode(bytes);
              } catch (_encErr) { /* unsupported label, fallback below */ }
            }
          }
          if (gb18030Decoder) {
            return gb18030Decoder.decode(bytes);
          }
          return utf8Decoder.decode(bytes);
        },
        async readBlob(path, mime = 'application/octet-stream') {
          const res = await this.readBlobWithHead(path, mime, 0);
          return res ? res.blob : null;
        },
        async readBlobWithHead(path, mime = 'application/octet-stream', maxHeadBytes = 4096) {
          if (closed || !activeSource) return null;
          const entry = resolveEntry(path);
          if (!entry) return null;
          if (entry.uncompSize > MAX_UNCOMP_BYTES) {
            throw new Error('ZIP entry exceeds safe uncompressed size limit: ' + entry.name);
          }
          const wantHead = Number.isFinite(maxHeadBytes) && maxHeadBytes > 0 ? Math.floor(maxHeadBytes) : 0;
          // 零拷贝直通路径：Blob 源 + STORED 未压缩条目仅读 30B LFH 头即返回底层切片
          if (typeof Blob === 'function' && activeSource instanceof Blob && entry.method === 0) {
            const dataStart = await _resolveEntryDataOffset(entry);
            return {
              blob: activeSource.slice(dataStart, dataStart + entry.compSize, mime),
              headBytes: null
            };
          }
          if (entry.method === 8) {
            const compBytes = await _readCompressedBytes(entry);
            const { chunks, total } = await inflateRawChunks(compBytes, MAX_UNCOMP_BYTES);
            let headBytes = null;
            if (wantHead > 0 && chunks.length > 0) {
              const first = chunks[0];
              if (first.byteLength >= wantHead || chunks.length === 1) {
                headBytes = first.subarray(0, Math.min(first.byteLength, wantHead));
              } else {
                const headLen = Math.min(total, wantHead);
                headBytes = new Uint8Array(headLen);
                let off = 0;
                for (const c of chunks) {
                  if (off >= headLen) break;
                  const take = Math.min(c.byteLength, headLen - off);
                  headBytes.set(c.subarray(0, take), off);
                  off += take;
                }
              }
            }
            return { blob: new Blob(chunks, { type: mime }), headBytes };
          }
          const bytes = await this.readBytes(path);
          if (!bytes) return null;
          return {
            blob: new Blob([bytes], { type: mime }),
            headBytes: wantHead > 0 ? bytes.subarray(0, Math.min(bytes.length, wantHead)) : null
          };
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
