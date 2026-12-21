/**
 * storage-backup.js — 全量 JSON 备份导出与 merge/replace 恢复模块
 *
 * 仅由 home.html 按需加载，避免 popup.html 与 reader.html 首屏解析备份逻辑。
 * 挂载于 window.EpubStorage（依赖 storage.js 先行加载）。
 */
(function () {
  'use strict';

  const storage = window.EpubStorage;
  if (!storage) return;

  Object.assign(storage, {
    async exportBackupJson() {
      await this._ensurePendingFlushesReplayed();
      const db = await this.connect();
      const tx = db.transaction([this._STORES.kv, this._STORES.books, this._STORES.highlights, this._STORES.bookmarks], 'readonly');
      const [prefsRec, books, highlights, bookmarks] = await Promise.all([
        this._reqToPromise(tx.objectStore(this._STORES.kv).get('preferences')),
        this._reqToPromise(tx.objectStore(this._STORES.books).getAll()),
        this._reqToPromise(tx.objectStore(this._STORES.highlights).getAll()),
        this._reqToPromise(tx.objectStore(this._STORES.bookmarks).getAll())
      ]);
      const cleanBooks = (Array.isArray(books) ? books : []).map((b) => {
        if (!this._isRecord(b) || !Object.prototype.hasOwnProperty.call(b, '_appliedFlushTokens')) return b;
        const copy = { ...b };
        delete copy._appliedFlushTokens;
        return copy;
      });
      const payload = {
        schema: 'epub-reader-backup-v5',
        exportedAt: new Date().toISOString(),
        preferences: prefsRec?.value || this._DEFAULT_PREFERENCES,
        books: cleanBooks,
        highlights: Array.isArray(highlights) ? highlights : [],
        bookmarks: Array.isArray(bookmarks) ? bookmarks : []
      };
      return JSON.stringify(payload, null, 2);
    },

    async importBackupJson(rawBackup, options = {}) {
      const mode = options?.mode === 'replace' ? 'replace' : 'merge';
      let data = null;
      if (typeof rawBackup === 'string') {
        try {
          data = JSON.parse(rawBackup);
        } catch (_parseErr) {
          throw new Error('Invalid backup JSON');
        }
      } else {
        data = rawBackup;
      }
      if (
        !this._isRecord(data) ||
        data.schema !== 'epub-reader-backup-v5' ||
        !Array.isArray(data.books)
      ) {
        throw new Error('Invalid backup schema');
      }

      const rawHighlights = Array.isArray(data.highlights) ? data.highlights : [];
      const rawBookmarks = Array.isArray(data.bookmarks) ? data.bookmarks : [];
      let nextPrefs = null;
      const summary = await this._runReadWriteTx(
        [this._STORES.kv, this._STORES.books, this._STORES.highlights, this._STORES.bookmarks, this._STORES.files, this._STORES.covers],
        'importBackupJson',
        async (tx) => {
          const kvStore = tx.objectStore(this._STORES.kv);
          const booksStore = tx.objectStore(this._STORES.books);
          const hlStore = tx.objectStore(this._STORES.highlights);
          const bmStore = tx.objectStore(this._STORES.bookmarks);
          const filesStore = tx.objectStore(this._STORES.files);
          const coversStore = tx.objectStore(this._STORES.covers);

          if (this._isRecord(data.preferences)) {
            const existingPrefRec = await this._reqToPromise(kvStore.get('preferences'));
            const currentPrefs = this._isRecord(existingPrefRec?.value) ? existingPrefRec.value : this._DEFAULT_PREFERENCES;
            const mergedPrefs = { ...this._DEFAULT_PREFERENCES, ...currentPrefs, ...data.preferences };
            nextPrefs = typeof Utils !== 'undefined' && typeof Utils.normalizePreferences === 'function'
              ? Utils.normalizePreferences(mergedPrefs)
              : mergedPrefs;
            kvStore.put({ key: 'preferences', value: nextPrefs });
          }

          let booksRestored = 0;
          const restoredBookIds = new Set();
          if (mode === 'replace') {
            booksStore.clear();
          }
          for (const rawBook of data.books) {
            if (!this._isRecord(rawBook) || typeof rawBook.id !== 'string' || !rawBook.id.trim()) continue;
            const bookId = rawBook.id.trim();
            restoredBookIds.add(bookId);
            const fileCount = await this._reqToPromise(filesStore.count(bookId));
            const normBook = this._normalizeBookRecord(rawBook, bookId, { ensureEpoch: true });
            if (mode === 'merge') {
              const existingRaw = await this._reqToPromise(booksStore.get(bookId));
              const existing = this._normalizeBookRecord(existingRaw, bookId);
              if (existing) {
                const existingTs = Number(existing.pos?.observedAt ?? existing.pos?.timestamp ?? 0);
                const incomingTs = Number(normBook.pos?.observedAt ?? normBook.pos?.timestamp ?? 0);
                normBook.pos = existingTs > incomingTs ? existing.pos : (normBook.pos || existing.pos);
                normBook.time = Math.max(existing.time || 0, normBook.time || 0);
                normBook.lastOpened = Math.max(existing.lastOpened || 0, normBook.lastOpened || 0);
                if (existing.title && existing.title !== '未知书名' && (!normBook.title || normBook.title === '未知书名')) {
                  normBook.title = existing.title;
                }
                if (existing.author && !normBook.author) normBook.author = existing.author;
                if (existing.writingMode && !normBook.writingMode) normBook.writingMode = existing.writingMode;
                if (existing.epoch) normBook.epoch = existing.epoch;
                if (existing.contentHash && !normBook.contentHash) normBook.contentHash = existing.contentHash;
                if (Number.isFinite(existing.fileSize) && !Number.isFinite(normBook.fileSize)) {
                  normBook.fileSize = existing.fileSize;
                }
                if (existing.fileTs) normBook.fileTs = Math.max(existing.fileTs, normBook.fileTs || 0);
                if (existing.speed) {
                  const exSp = existing.speed;
                  const inSp = normBook.speed || this._createDefaultSpeed();
                  const keepExSamples = (exSp.sampledSeconds || 0) > (inSp.sampledSeconds || 0);
                  const exVer = Number(exSp.contentUnitVersion) || 0;
                  const inVer = Number(inSp.contentUnitVersion) || 0;
                  const exCount = Number.isFinite(exSp.contentUnitCount) ? exSp.contentUnitCount : null;
                  const inCount = Number.isFinite(inSp.contentUnitCount) ? inSp.contentUnitCount : null;
                  const useExUnits = exVer > inVer || (exVer === inVer && (exCount > 0) && !(inCount > 0));
                  const chosenUnits = useExUnits ? exSp : inSp;
                  const exWindow = this._sanitizeSpeedSamples(exSp.samples);
                  const inWindow = this._sanitizeSpeedSamples(inSp.samples);
                  const mergedWindow = exWindow.length >= inWindow.length ? exWindow : inWindow;
                  normBook.speed = {
                    sampledSeconds: keepExSamples ? exSp.sampledSeconds : inSp.sampledSeconds,
                    sampledProgress: keepExSamples ? exSp.sampledProgress : inSp.sampledProgress,
                    contentUnitCount: chosenUnits.contentUnitCount ?? (useExUnits ? inCount : exCount) ?? null,
                    contentUnitVersion: useExUnits ? exVer : inVer,
                    ...(Array.isArray(chosenUnits.chapterUnits)
                      ? { chapterUnits: chosenUnits.chapterUnits }
                      : (Array.isArray(exSp.chapterUnits) ? { chapterUnits: exSp.chapterUnits } : {})),
                    ...(mergedWindow.length > 0 ? { samples: mergedWindow } : {})
                  };
                }
              }
            }
            normBook.hasFile = fileCount > 0;
            booksStore.put(normBook);
            booksRestored++;
          }

          const validBookIds = new Set(restoredBookIds);
          if (mode === 'merge' && typeof booksStore.getAllKeys === 'function') {
            const existingKeys = await this._reqToPromise(booksStore.getAllKeys());
            for (const k of (Array.isArray(existingKeys) ? existingKeys : [])) {
              if (typeof k === 'string' && k) validBookIds.add(k);
            }
          }

          // replace 模式清理不在恢复书架中的孤儿 files、covers 与 struct:* 快照
          if (mode === 'replace') {
            if (typeof filesStore.getAllKeys === 'function') {
              const fileKeys = await this._reqToPromise(filesStore.getAllKeys());
              for (const key of (Array.isArray(fileKeys) ? fileKeys : [])) {
                if (!restoredBookIds.has(key)) filesStore.delete(key);
              }
            }
            if (typeof coversStore.getAllKeys === 'function') {
              const coverKeys = await this._reqToPromise(coversStore.getAllKeys());
              for (const key of (Array.isArray(coverKeys) ? coverKeys : [])) {
                if (!restoredBookIds.has(key)) coversStore.delete(key);
              }
            }
            if (typeof kvStore.getAllKeys === 'function') {
              const kvKeys = await this._reqToPromise(kvStore.getAllKeys());
              for (const key of (Array.isArray(kvKeys) ? kvKeys : [])) {
                if (typeof key === 'string' && key.startsWith('struct:') && !restoredBookIds.has(key.slice(7))) {
                  kvStore.delete(key);
                }
              }
            }
          }

          let highlightsRestored = 0;
          if (mode === 'replace') {
            hlStore.clear();
          }
          for (const rawHl of rawHighlights) {
            if (!this._isRecord(rawHl) || typeof rawHl.bookId !== 'string' || !rawHl.bookId) continue;
            if (!validBookIds.has(rawHl.bookId)) continue;
            const normHl = this._normalizeRecordWithKey(rawHl, rawHl.bookId);
            if (normHl) {
              normHl.color = typeof Utils !== 'undefined' && typeof Utils.sanitizeColor === 'function'
                ? Utils.sanitizeColor(normHl.color)
                : normHl.color;
              if (mode === 'merge') {
                const existingHl = await this._reqToPromise(hlStore.get([normHl.bookId, normHl.id]));
                if (existingHl) {
                  const exEditTs = Number(existingHl.updatedAt || existingHl.timestamp || 0);
                  const inEditTs = Number(normHl.updatedAt || normHl.timestamp || 0);
                  if (exEditTs > inEditTs || (exEditTs === inEditTs && Boolean(existingHl.note) && !normHl.note)) {
                    continue;
                  }
                }
              }
              hlStore.put(normHl);
              highlightsRestored++;
            }
          }

          let bookmarksRestored = 0;
          if (mode === 'replace') {
            bmStore.clear();
          }
          for (const rawBm of rawBookmarks) {
            if (!this._isRecord(rawBm) || typeof rawBm.bookId !== 'string' || !rawBm.bookId) continue;
            if (!validBookIds.has(rawBm.bookId)) continue;
            const normBm = this._normalizeRecordWithKey(rawBm, rawBm.bookId);
            if (normBm) {
              if (mode === 'merge') {
                const existingBm = await this._reqToPromise(bmStore.get([normBm.bookId, normBm.id]));
                if (existingBm && Number(existingBm.timestamp || 0) >= Number(normBm.timestamp || 0)) {
                  continue;
                }
              }
              bmStore.put(normBm);
              bookmarksRestored++;
            }
          }

          return { mode, booksRestored, highlightsRestored, bookmarksRestored };
        }
      );

      if (mode === 'replace') {
        this._clearAllPendingFlushesSync();
        this._broadcast({ type: 'book-deleted', bookId: '*', replaced: true });
      }
      this._broadcast({ type: 'shelf' });
      this._broadcast({ type: 'highlights', bookId: '*' });
      this._broadcast({ type: 'bookmarks', bookId: '*' });
      if (nextPrefs) this._broadcast({ type: 'prefs', prefs: nextPrefs });
      return summary;
    }
  });
})();
