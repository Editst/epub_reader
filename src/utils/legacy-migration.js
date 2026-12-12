/**
 * src/utils/legacy-migration.js
 * 一次性 v4 (chrome.storage.local + IDB v4) -> IDB v5 安全迁移器。
 * 迁移前自动生成完整 JSON 备份快照；旧 chrome.storage.local 键保留一版作为回退安全网。
 */
(function () {
  'use strict';

  const KV_KEY_MIGRATED_V5 = 'migrated_v5';
  const KV_KEY_BACKUP_V4 = 'backup_v4_snapshot';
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
    _lastBackupJson: null,

    resetState() {
      this._pending = null;
      this._lastBackupJson = null;
    },

    getLastBackupJson() {
      return this._lastBackupJson;
    },

    async ensureMigrated(storage) {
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

      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, 'readwrite');
        const kvStore = tx.objectStore('kv');
        const booksStore = tx.objectStore('books');
        const hlStore = tx.objectStore('highlights');
        const bmStore = tx.objectStore('bookmarks');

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

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('[LegacyMigration] migration transaction failed'));
        tx.onabort = () => reject(tx.error || new Error('[LegacyMigration] migration transaction aborted'));
      });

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
