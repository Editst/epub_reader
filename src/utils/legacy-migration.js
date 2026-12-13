/**
 * src/utils/legacy-migration.js
 * 一次性 v4 (chrome.storage.local + IDB v4) -> IDB v5 安全迁移器。
 * 迁移前自动生成完整 JSON 备份快照；旧 chrome.storage.local 键保留一版作为回退安全网。
 */
(function () {
  'use strict';

  const KV_KEY_MIGRATED_V5 = 'migrated_v5';
  const KV_KEY_MIGRATED_ANCHOR_V1 = 'migrated_anchor_v1';
  const KV_KEY_BACKUP_V4 = 'backup_v4_snapshot';
  const KV_KEY_BACKUP_ANCHOR_V1 = 'backup_anchor_v1_snapshot';
  const DELETED_PREFIX = 'deletedBook_';
  const META_PREFIX = 'bookMeta_';
  const HL_PREFIX = 'highlights_';
  const BM_PREFIX = 'bookmarks_';

  function _readAllChromeStorage() {
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
        resolve({});
        return;
      }
      try {
        chrome.storage.local.get(null, (items) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            console.warn('[LegacyMigration] chrome.storage.local.get failed:', chrome.runtime.lastError);
            resolve({});
            return;
          }
          resolve(items && typeof items === 'object' ? items : {});
        });
      } catch (err) {
        console.warn('[LegacyMigration] chrome.storage.local.get error:', err);
        resolve({});
      }
    });
  }

  function _scanStoreMeta(db, storeName, fields) {
    if (!db || !db.objectStoreNames || !db.objectStoreNames.contains(storeName)) {
      return Promise.resolve([]);
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const results = [];
        const req = store.openCursor();
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) return;
          const val = cursor.value;
          const item = { [store.keyPath || 'bookId']: cursor.primaryKey };
          if (val && typeof val === 'object') {
            for (const f of fields) {
              if (f in val) item[f] = val[f];
            }
          }
          results.push(item);
          cursor.continue();
        };
        tx.oncomplete = () => resolve(results);
        tx.onerror = () => resolve(results);
        tx.onabort = () => resolve(results);
      } catch (err) {
        console.warn(`[LegacyMigration] scan store ${storeName} failed:`, err);
        resolve([]);
      }
    });
  }

  function _hasLegacyData(allChrome, filesMeta, coversMeta) {
    const keys = Object.keys(allChrome || {});
    if (keys.length > 0) return true;
    return (filesMeta && filesMeta.length > 0) || (coversMeta && coversMeta.length > 0);
  }

  function _newEpoch() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'epoch_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function _normalizeLegacySpeed(rawSpeed) {
    const speed = rawSpeed && typeof rawSpeed === 'object' ? rawSpeed : {};
    return {
      sampledSeconds: Number.isFinite(speed.sampledSeconds) ? Math.max(0, speed.sampledSeconds) : 0,
      sampledProgress: Number.isFinite(speed.sampledProgress) ? Math.max(0, speed.sampledProgress) : 0,
      contentUnitCount: Number.isFinite(speed.contentUnitCount)
        ? Math.max(0, Math.floor(speed.contentUnitCount))
        : null,
      contentUnitVersion: Number.isFinite(speed.contentUnitVersion)
        ? Math.max(0, Math.floor(speed.contentUnitVersion))
        : 0
    };
  }

  function _normalizeLegacyPos(rawPos) {
    if (!rawPos || typeof rawPos !== 'object' || typeof rawPos.cfi !== 'string' || !rawPos.cfi) {
      return null;
    }
    const pos = {
      ...rawPos,
      percentage: Number.isFinite(rawPos.percentage)
        ? Math.min(100, Math.max(0, rawPos.percentage))
        : null
    };
    if (!pos.locator || typeof pos.locator !== 'object' || Array.isArray(pos.locator)) {
      delete pos.locator;
    }
    return pos;
  }

  const LegacyMigration = {
    _pending: null,
    _pendingAnchor: null,
    _lastBackupJson: null,
    _migratedV5: false,
    _anchorCheckedInSession: false,

    resetState() {
      this._pending = null;
      this._pendingAnchor = null;
      this._lastBackupJson = null;
      this._migratedV5 = false;
      this._anchorCheckedInSession = false;
    },

    getLastBackupJson() {
      return this._lastBackupJson;
    },

    parseLegacyCfiInfo(cfi) {
      if (typeof cfi !== 'string') return null;
      const spineMatch = /epubcfi\(\/6\/(\d+)/.exec(cfi);
      if (!spineMatch) return null;
      const spineStep = Number(spineMatch[1]);
      const s = Number.isFinite(spineStep) ? Math.max(0, Math.floor(spineStep / 2) - 1) : 0;
      const bangIdx = cfi.indexOf('!');
      let stepHint = 0;
      if (bangIdx >= 0) {
        const nums = Array.from(cfi.slice(bangIdx + 1).matchAll(/\/(\d+)/g)).map((m) => Number(m[1]));
        if (nums.length > 0) {
          const baseIdx = nums[0] === 4 && nums.length > 1 ? 1 : 0;
          stepHint = nums[baseIdx] + (nums[baseIdx + 1] || 0) * 0.01;
        }
      }
      return { s, stepHint };
    },

    async migrateAnchorsIfNeeded(storage) {
      if (this._anchorCheckedInSession) return { skipped: true };
      if (!storage || typeof storage.getKv !== 'function') return { skipped: true };
      if (this._pendingAnchor) return this._pendingAnchor;
      const task = this._runAnchorMigration(storage).finally(() => {
        if (this._pendingAnchor === task) this._pendingAnchor = null;
      });
      this._pendingAnchor = task;
      return task;
    },

    async _runAnchorMigration(storage) {
      const done = await storage.getKv(KV_KEY_MIGRATED_ANCHOR_V1);
      if (done === true) {
        this._anchorCheckedInSession = true;
        return { skipped: true };
      }

      const [books, allHighlights] = await Promise.all([
        storage.getShelfSnapshot(),
        storage.getAllHighlights()
      ]);

      const bookBookmarks = new Map();
      let hasLegacy = false;
      for (const b of books) {
        const bms = await storage.getBookmarks(b.id);
        bookBookmarks.set(b.id, bms);
        if (bms.some((bm) => !Number.isInteger(bm.s) || !Number.isInteger(bm.o))) {
          hasLegacy = true;
        }
      }
      for (const list of Object.values(allHighlights)) {
        if ((list || []).some((hl) => !Number.isInteger(hl.s) || !Number.isInteger(hl.o))) {
          hasLegacy = true;
          break;
        }
      }

      if (!hasLegacy) {
        await storage.setKv(KV_KEY_MIGRATED_ANCHOR_V1, true);
        return { skipped: false, convertedHighlights: 0, convertedBookmarks: 0 };
      }

      // 转换前自动生成可读 JSON 备份快照（不覆盖首次完整备份）
      const backupJson = await storage.exportBackupJson();
      this._lastBackupJson = backupJson;
      try {
        const existingBackup = await storage.getKv(KV_KEY_BACKUP_ANCHOR_V1);
        if (!existingBackup) {
          await storage.setKv(KV_KEY_BACKUP_ANCHOR_V1, JSON.parse(backupJson));
        }
      } catch (err) {
        console.warn('[LegacyMigration] store anchor backup failed:', err);
      }

      const canParseBooks = typeof EpubBook !== 'undefined' && typeof EpubAnchor !== 'undefined' && typeof DOMParser === 'function';
      let convertedHighlights = 0;
      let convertedBookmarks = 0;
      let hasUnmigratedEvicted = false;

      const bookIds = new Set([...Object.keys(allHighlights), ...bookBookmarks.keys()]);
      for (const bookId of bookIds) {
        const hls = allHighlights[bookId] || [];
        const bms = bookBookmarks.get(bookId) || [];
        const legacyHls = hls.filter((h) => !Number.isInteger(h.s) || !Number.isInteger(h.o));
        const legacyBms = bms.filter((b) => !Number.isInteger(b.s) || !Number.isInteger(b.o));
        if (legacyHls.length === 0 && legacyBms.length === 0) continue;

        let nativeBook = null;
        try {
          if (canParseBooks) {
            const fileRec = await storage.getFile(bookId);
            const blob = fileRec?.blob || fileRec?.data;
            if (blob) {
              nativeBook = await EpubBook.open(blob);
            }
          }
          if (!nativeBook) {
            hasUnmigratedEvicted = true;
            continue;
          }
          const res = await this._migrateSingleBookAnchors(storage, bookId, nativeBook, hls, bms);
          convertedHighlights += res.convertedHighlights;
          convertedBookmarks += res.convertedBookmarks;
        } catch (err) {
          hasUnmigratedEvicted = true;
          console.warn('[LegacyMigration] anchor migration failed for book:', bookId, err);
        } finally {
          if (nativeBook && typeof nativeBook.destroy === 'function') {
            nativeBook.destroy();
          }
        }
      }

      this._anchorCheckedInSession = true;
      if (!hasUnmigratedEvicted) {
        await storage.setKv(KV_KEY_MIGRATED_ANCHOR_V1, true);
      }
      return { skipped: false, convertedHighlights, convertedBookmarks, hasUnmigratedEvicted };
    },

    async migrateBookAnchorsIfNeeded(storage, bookId, nativeBook) {
      if (!storage || !bookId || !nativeBook) return { skipped: true };
      if (typeof EpubAnchor === 'undefined' || typeof DOMParser !== 'function') return { skipped: true };
      const [hls, bms] = await Promise.all([
        storage.getHighlights(bookId),
        storage.getBookmarks(bookId)
      ]);
      const hasLegacyHls = (hls || []).some((h) => !Number.isInteger(h.s) || !Number.isInteger(h.o));
      const hasLegacyBms = (bms || []).some((b) => !Number.isInteger(b.s) || !Number.isInteger(b.o));
      if (!hasLegacyHls && !hasLegacyBms) return { skipped: true };
      return this._migrateSingleBookAnchors(storage, bookId, nativeBook, hls, bms);
    },

    async _migrateSingleBookAnchors(storage, bookId, nativeBook, hls, bms) {
      const legacyHls = (hls || []).filter((h) => !Number.isInteger(h.s) || !Number.isInteger(h.o));
      const legacyBms = (bms || []).filter((b) => !Number.isInteger(b.s) || !Number.isInteger(b.o));
      if (legacyHls.length === 0 && legacyBms.length === 0) {
        return { skipped: true, convertedHighlights: 0, convertedBookmarks: 0 };
      }

      const chapterIndexCache = new Map();
      const getChapterIndex = async (s) => {
        if (chapterIndexCache.has(s)) return chapterIndexCache.get(s);
        if (!nativeBook || s < 0 || s >= nativeBook.spine.length) return null;
        const html = await nativeBook.getSectionRawHtml(s);
        let doc = new DOMParser().parseFromString(html || '', 'application/xhtml+xml');
        if (doc.querySelector('parsererror')) {
          doc = new DOMParser().parseFromString(html || '', 'text/html');
        }
        if (typeof doc.querySelectorAll === 'function') {
          doc.querySelectorAll('script, style, noscript, template').forEach((el) => el.remove?.());
        }
        const idx = EpubAnchor.buildTextIndex(doc.body || doc.documentElement);
        chapterIndexCache.set(s, idx);
        return idx;
      };

      const _allocUniqueId = (baseId, usedIds) => {
        if (!usedIds.has(baseId)) {
          usedIds.add(baseId);
          return baseId;
        }
        let n = 2;
        while (usedIds.has(`${baseId}#${n}`)) n++;
        const unique = `${baseId}#${n}`;
        usedIds.add(unique);
        return unique;
      };

      let convertedHighlights = 0;
      let convertedBookmarks = 0;

      if (legacyHls.length > 0) {
        const convertedByOrigKey = new Map();
        const usedIds = new Set();
        for (const hl of hls) {
          if (Number.isInteger(hl.s) && Number.isInteger(hl.o) && Number.isInteger(hl.e)) {
            if (hl.id) usedIds.add(hl.id);
          }
        }
        for (const hl of legacyHls) {
          const origKey = hl.id || hl.cfi || hl.legacyCfi;
          const cfiInfo = this.parseLegacyCfiInfo(hl.legacyCfi || hl.cfi);
          let s = cfiInfo ? Math.min(nativeBook.spine.length - 1, cfiInfo.s) : 0;
          let idx = await getChapterIndex(s);
          const queryText = String(hl.text || '');
          const _findMatchInIndex = (indexObj) => {
            if (!indexObj || !queryText) return null;
            const matches = [];
            let pos = -1;
            while ((pos = indexObj.text.indexOf(queryText, pos + 1)) !== -1) {
              matches.push({ o: pos, e: pos + queryText.length });
            }
            if (matches.length === 0) {
              const norm = queryText.replace(/\s+/g, ' ').trim();
              if (norm) {
                const re = new RegExp(norm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'), 'g');
                let m;
                while ((m = re.exec(indexObj.text)) !== null) {
                  matches.push({ o: m.index, e: m.index + m[0].length });
                }
              }
            }
            if (matches.length === 1) return matches[0];
            if (matches.length > 1) {
              const targetRatio = cfiInfo ? Math.min(1, cfiInfo.stepHint / 40) : 0;
              const targetOff = targetRatio * indexObj.totalLength;
              return matches.reduce((best, cand) =>
                Math.abs(cand.o - targetOff) < Math.abs(best.o - targetOff) ? cand : best
              );
            }
            return null;
          };

          let matched = _findMatchInIndex(idx);
          if (!matched && queryText) {
            for (let altS = 0; altS < nativeBook.spine.length; altS++) {
              if (altS === s) continue;
              const raw = await nativeBook.getSectionRawHtml(altS);
              if (!raw || !raw.includes(queryText.slice(0, Math.min(queryText.length, 24)))) continue;
              const altIdx = await getChapterIndex(altS);
              const altMatch = _findMatchInIndex(altIdx);
              if (altMatch) {
                s = altS;
                idx = altIdx;
                matched = altMatch;
                break;
              }
            }
          }

          if (matched) {
            const quote = EpubAnchor.extractQuote(idx, matched.o, matched.e);
            const anchorId = EpubAnchor.encodeRange(s, matched.o, matched.e);
            const id = _allocUniqueId(anchorId, usedIds);
            convertedByOrigKey.set(origKey, {
              ...hl,
              bookId,
              id,
              s,
              o: matched.o,
              e: matched.e,
              text: quote.text || hl.text,
              prefix: quote.prefix,
              suffix: quote.suffix,
              legacyCfi: hl.legacyCfi || hl.cfi,
              cfi: anchorId
            });
            convertedHighlights++;
          }
        }
        if (convertedHighlights > 0) {
          if (typeof storage.updateHighlights === 'function') {
            await storage.updateHighlights(bookId, (current) =>
              current.map((item) => {
                const key = item.id || item.cfi || item.legacyCfi;
                return convertedByOrigKey.get(key) || item;
              })
            );
          } else {
            await storage.saveHighlights(bookId, hls.map((item) => {
              const key = item.id || item.cfi || item.legacyCfi;
              return convertedByOrigKey.get(key) || item;
            }));
          }
        }
      }

      if (legacyBms.length > 0) {
        const convertedByOrigKey = new Map();
        const usedIds = new Set();
        for (const bm of bms) {
          if (Number.isInteger(bm.s) && Number.isInteger(bm.o)) {
            if (bm.id) usedIds.add(bm.id);
          }
        }
        for (const bm of legacyBms) {
          const origKey = bm.id || bm.cfi || bm.legacyCfi;
          const cfiInfo = this.parseLegacyCfiInfo(bm.legacyCfi || bm.cfi);
          const rawProg = Number(bm.progress);
          const pct = Number.isFinite(rawProg) ? (rawProg > 1 ? rawProg / 100 : rawProg) : 0;
          const fallback = nativeBook.anchorFromProgress(pct);
          const s = cfiInfo ? Math.min(nativeBook.spine.length - 1, cfiInfo.s) : fallback.s;
          const idx = await getChapterIndex(s);
          const o = idx ? Math.floor(idx.totalLength * (cfiInfo ? Math.min(0.95, cfiInfo.stepHint / 40) : fallback.ratio)) : 0;
          const anchorId = EpubAnchor.encodePoint(s, o);
          const id = _allocUniqueId(anchorId, usedIds);
          convertedByOrigKey.set(origKey, {
            ...bm,
            bookId,
            id,
            s,
            o,
            legacyCfi: bm.legacyCfi || bm.cfi,
            cfi: anchorId
          });
          convertedBookmarks++;
        }
        if (convertedBookmarks > 0) {
          if (typeof storage.updateBookmarks === 'function') {
            await storage.updateBookmarks(bookId, (current) =>
              current.map((item) => {
                const key = item.id || item.cfi || item.legacyCfi;
                return convertedByOrigKey.get(key) || item;
              })
            );
          } else {
            await storage.saveBookmarks(bookId, bms.map((item) => {
              const key = item.id || item.cfi || item.legacyCfi;
              return convertedByOrigKey.get(key) || item;
            }));
          }
        }
      }

      return { skipped: false, convertedHighlights, convertedBookmarks };
    },

    async ensureMigrated(storage) {
      if (this._migratedV5) return { skipped: true };
      if (!storage || typeof storage._connectRaw !== 'function') return { skipped: true };
      if (this._pending) return this._pending;
      const task = this._runMigration(storage).finally(() => {
        if (this._pending === task) this._pending = null;
      });
      this._pending = task;
      return task;
    },

    async _runMigration(storage) {
      const db = await storage._connectRaw();
      const alreadyMigrated = await storage._kvGet(db, KV_KEY_MIGRATED_V5);
      if (alreadyMigrated === true) {
        this._migratedV5 = true;
        return { skipped: true };
      }

      const [allChrome, filesMeta, coversMeta] = await Promise.all([
        _readAllChromeStorage(),
        _scanStoreMeta(db, 'files', ['filename', 'timestamp']),
        _scanStoreMeta(db, 'covers', ['bookId'])
      ]);

      const deletedSet = new Set();
      for (const [k, v] of Object.entries(allChrome)) {
        if (k.startsWith(DELETED_PREFIX) && v) {
          const id = k.slice(DELETED_PREFIX.length).trim();
          if (id) deletedSet.add(id);
        }
      }

      const hasLegacy = _hasLegacyData(allChrome, filesMeta, coversMeta);
      let backupSnapshot = null;

      if (hasLegacy) {
        backupSnapshot = {
          schema: 'epub-reader-backup-v4',
          exportedAt: new Date().toISOString(),
          chromeStorage: allChrome,
          idbFilesMeta: filesMeta,
          idbCoversIds: coversMeta.map((c) => c.bookId).filter(Boolean)
        };
        this._lastBackupJson = JSON.stringify(backupSnapshot, null, 2);
      }

      const fileMap = new Map();
      for (const f of filesMeta) {
        if (f && typeof f.bookId === 'string' && f.bookId && !deletedSet.has(f.bookId)) {
          fileMap.set(f.bookId, {
            filename: typeof f.filename === 'string' ? f.filename : '',
            timestamp: Number.isFinite(f.timestamp) ? f.timestamp : Date.now()
          });
        }
      }

      const recentList = Array.isArray(allChrome.recentBooks) ? allChrome.recentBooks : [];
      const bookRecords = new Map();

      for (const b of recentList) {
        if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !b.id.trim()) continue;
        const id = b.id.trim();
        if (deletedSet.has(id)) continue;
        const fileInfo = fileMap.get(id);
        bookRecords.set(id, {
          id,
          title: typeof b.title === 'string' && b.title ? b.title : '未知书名',
          author: typeof b.author === 'string' ? b.author : '',
          filename: typeof b.filename === 'string' && b.filename ? b.filename : (fileInfo?.filename || ''),
          lastOpened: Number.isFinite(b.lastOpened) ? b.lastOpened : (fileInfo?.timestamp || 0),
          hasFile: Boolean(fileInfo),
          fileTs: fileInfo ? fileInfo.timestamp : 0,
          epoch: _newEpoch(),
          pos: null,
          time: 0,
          speed: _normalizeLegacySpeed(null)
        });
      }

      // 合并 bookMeta_<id>
      for (const [k, rawMeta] of Object.entries(allChrome)) {
        if (!k.startsWith(META_PREFIX)) continue;
        const id = k.slice(META_PREFIX.length).trim();
        if (!id || deletedSet.has(id) || !rawMeta || typeof rawMeta !== 'object') continue;
        const fileInfo = fileMap.get(id);
        const existing = bookRecords.get(id) || {
          id,
          title: typeof rawMeta.title === 'string' && rawMeta.title
            ? rawMeta.title
            : (fileInfo?.filename ? fileInfo.filename.replace(/\.epub$/i, '') : '未知书名'),
          author: typeof rawMeta.author === 'string' ? rawMeta.author : '',
          filename: fileInfo?.filename || '',
          lastOpened: fileInfo?.timestamp || 0,
          hasFile: Boolean(fileInfo),
          fileTs: fileInfo ? fileInfo.timestamp : 0,
          epoch: _newEpoch(),
          pos: null,
          time: 0,
          speed: _normalizeLegacySpeed(null)
        };
        if (typeof rawMeta.title === 'string' && rawMeta.title && existing.title === '未知书名') {
          existing.title = rawMeta.title;
        }
        if (typeof rawMeta.author === 'string' && rawMeta.author && !existing.author) {
          existing.author = rawMeta.author;
        }
        existing.pos = _normalizeLegacyPos(rawMeta.pos);
        existing.time = Number.isFinite(rawMeta.time) ? Math.max(0, Math.floor(rawMeta.time)) : 0;
        existing.speed = _normalizeLegacySpeed(rawMeta.speed);
        bookRecords.set(id, existing);
      }

      // 对 files 中存在但不在 recentBooks 的未读新书按主键补齐 fileTs（保证首次 LRU 不误删）
      for (const [id, fileInfo] of fileMap.entries()) {
        if (bookRecords.has(id)) continue;
        bookRecords.set(id, {
          id,
          title: fileInfo.filename ? fileInfo.filename.replace(/\.epub$/i, '') : '未知书名',
          author: '',
          filename: fileInfo.filename || '',
          lastOpened: fileInfo.timestamp || Date.now(),
          hasFile: true,
          fileTs: fileInfo.timestamp || Date.now(),
          epoch: _newEpoch(),
          pos: null,
          time: 0,
          speed: _normalizeLegacySpeed(null)
        });
      }

      const highlightRecords = [];
      for (const [k, rawList] of Object.entries(allChrome)) {
        if (!k.startsWith(HL_PREFIX) || !Array.isArray(rawList)) continue;
        const bookId = k.slice(HL_PREFIX.length).trim();
        if (!bookId || deletedSet.has(bookId)) continue;
        for (const item of rawList) {
          if (!item || typeof item !== 'object') continue;
          const id = typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : (typeof item.cfi === 'string' && item.cfi.trim() ? item.cfi.trim() : '');
          if (!id) continue;
          highlightRecords.push({
            ...item,
            bookId,
            id,
            cfi: typeof item.cfi === 'string' && item.cfi ? item.cfi : id,
            timestamp: Number.isFinite(item.timestamp) ? item.timestamp : 0
          });
        }
      }

      const bookmarkRecords = [];
      for (const [k, rawList] of Object.entries(allChrome)) {
        if (!k.startsWith(BM_PREFIX) || !Array.isArray(rawList)) continue;
        const bookId = k.slice(BM_PREFIX.length).trim();
        if (!bookId || deletedSet.has(bookId)) continue;
        for (const item of rawList) {
          if (!item || typeof item !== 'object') continue;
          const id = typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : (typeof item.cfi === 'string' && item.cfi.trim() ? item.cfi.trim() : '');
          if (!id) continue;
          bookmarkRecords.push({
            ...item,
            bookId,
            id,
            cfi: typeof item.cfi === 'string' && item.cfi ? item.cfi : id,
            timestamp: Number.isFinite(item.timestamp) ? item.timestamp : 0
          });
        }
      }

      const storeNames = ['kv', 'books', 'highlights', 'bookmarks'];
      if (deletedSet.size > 0) {
        if (db.objectStoreNames.contains('files')) storeNames.push('files');
        if (db.objectStoreNames.contains('covers')) storeNames.push('covers');
        if (db.objectStoreNames.contains('locations')) storeNames.push('locations');
      }

      const skippedByRace = await new Promise((resolve, reject) => {
        let raced = false;
        const tx = db.transaction(storeNames, 'readwrite');
        const kvStore = tx.objectStore('kv');
        const booksStore = tx.objectStore('books');
        const hlStore = tx.objectStore('highlights');
        const bmStore = tx.objectStore('bookmarks');

        const checkReq = kvStore.get(KV_KEY_MIGRATED_V5);
        checkReq.onsuccess = () => {
          if (checkReq.result?.value === true) {
            raced = true;
            return;
          }

          if (allChrome.preferences && typeof allChrome.preferences === 'object' && !Array.isArray(allChrome.preferences)) {
            kvStore.put({ key: 'preferences', value: allChrome.preferences });
          }
          if (backupSnapshot) {
            kvStore.put({ key: KV_KEY_BACKUP_V4, value: backupSnapshot });
          }
          kvStore.put({ key: KV_KEY_MIGRATED_V5, value: true });

          for (const rec of bookRecords.values()) {
            booksStore.put(rec);
          }
          for (const rec of highlightRecords) {
            hlStore.put(rec);
          }
          for (const rec of bookmarkRecords) {
            bmStore.put(rec);
          }

          // 清理已标记删除墓碑在 IDB 中的孤立二进制/封面/locations
          for (const deletedId of deletedSet) {
            if (storeNames.includes('files')) tx.objectStore('files').delete(deletedId);
            if (storeNames.includes('covers')) tx.objectStore('covers').delete(deletedId);
            if (storeNames.includes('locations')) tx.objectStore('locations').delete(deletedId);
          }
        };

        tx.oncomplete = () => resolve(raced);
        tx.onerror = () => reject(tx.error || new Error('[LegacyMigration] migration transaction failed'));
        tx.onabort = () => reject(tx.error || new Error('[LegacyMigration] migration transaction aborted'));
      });

      this._migratedV5 = true;
      if (skippedByRace) {
        return { skipped: true };
      }

      return {
        skipped: false,
        booksMigrated: bookRecords.size,
        highlightsMigrated: highlightRecords.length,
        bookmarksMigrated: bookmarkRecords.length,
        deletedFiltered: deletedSet.size,
        hasBackup: Boolean(backupSnapshot)
      };
    }
  };

  window.LegacyMigration = LegacyMigration;
})();
