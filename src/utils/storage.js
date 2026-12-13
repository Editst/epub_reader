/**
 * src/utils/storage.js
 * 统一存储抽象层 — 单一 IndexedDB v5 存储引擎，所有持久化操作的唯一入口。
 *
 * IndexedDB Schema (EpubReaderDB, version = 5):
 *   - kv         (keyPath: 'key')                 preferences / migrated_v5 / migrated_anchor_v1 / backups
 *   - books      (keyPath: 'id', idx: by_lastOpened) { id, title, author, filename, lastOpened, hasFile, fileTs, epoch, pos, time, speed }
 *   - highlights (keyPath: ['bookId', 'id'], idx: by_bookId, by_timestamp)
 *   - bookmarks  (keyPath: ['bookId', 'id'], idx: by_bookId)
 *   - covers     (keyPath: 'bookId')              { bookId, blob }
 *   - files      (keyPath: 'bookId')              { bookId, blob, filename?, timestamp? }
 *   - (过渡期兼容旧 locations 表)
 */
(function () {
  'use strict';

  const DB_NAME = 'EpubReaderDB';
  const DB_VERSION = 5;
  const SYNC_CHANNEL_NAME = 'epub-reader-sync';
  const THEME_MIRROR_KEY = 'epub_reader_theme_mirror';
  const DEFAULT_PREFERENCES = Object.freeze({
    theme:           'light',
    homeTheme:       null,
    fontSize:        18,
    fontFamily:      '',
    lineHeight:      1.8,
    paragraphIndent: true,
    spread:          'auto',
    layout:          'paginated',
    customBg:        '#ffffff',
    customText:      '#333333',
    homeView:        'grid'
  });

  const STORES = Object.freeze({
    kv: 'kv',
    books: 'books',
    highlights: 'highlights',
    bookmarks: 'bookmarks',
    covers: 'covers',
    files: 'files',
    locations: 'locations'
  });

  function _newEpoch() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'epoch_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function _reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function _txDone(tx, label = 'tx') {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error(`[Storage] ${label} failed`));
      tx.onabort = () => reject(tx.error || new Error(`[Storage] ${label} aborted`));
    });
  }

  const EpubStorage = {
    DB_NAME,
    DB_VERSION,
    _dbPromise: null,
    _retryCount: 0,
    _retryLimit: 3,
    _retryEpoch: 0,
    _syncChannel: null,
    _syncListeners: new Set(),
    _childWriteQueues: new Map(),

    // ── Connection & Lifecycle ───────────────────────────────────────────────

    _recordConnectionFailure() {
      this._retryCount++;
      const cooldown = Math.min(500 * Math.pow(2, this._retryCount), 8000);
      const retryEpoch = this._retryEpoch;
      setTimeout(() => {
        if (this._retryEpoch !== retryEpoch) return;
        if (this._retryCount > 0) this._retryCount--;
      }, cooldown);
    },

    async _connectRaw() {
      if (this._retryCount >= this._retryLimit) {
        throw new Error(`[Storage] IDB connection failed ${this._retryLimit} times consecutively. Refusing further retries.`);
      }
      if (this._dbPromise) return this._dbPromise;

      let request;
      try {
        request = indexedDB.open(this.DB_NAME, this.DB_VERSION);
      } catch (error) {
        this._recordConnectionFailure();
        throw error;
      }

      const connectionPromise = new Promise((resolve, reject) => {
        let blockedTimer = null;
        const clearBlockedTimer = () => {
          if (blockedTimer !== null) {
            clearTimeout(blockedTimer);
            blockedTimer = null;
          }
        };

        request.onupgradeneeded = (e) => {
          const db = e.target.result;
          const oldVersion = e.oldVersion || 0;

          if (oldVersion > 0 && oldVersion < 4) {
            if (db.objectStoreNames.contains(STORES.files)) db.deleteObjectStore(STORES.files);
            if (db.objectStoreNames.contains(STORES.covers)) db.deleteObjectStore(STORES.covers);
            if (db.objectStoreNames.contains(STORES.locations)) db.deleteObjectStore(STORES.locations);
          }

          if (!db.objectStoreNames.contains(STORES.kv)) {
            db.createObjectStore(STORES.kv, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(STORES.books)) {
            const booksStore = db.createObjectStore(STORES.books, { keyPath: 'id' });
            booksStore.createIndex('by_lastOpened', 'lastOpened', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORES.highlights)) {
            const hlStore = db.createObjectStore(STORES.highlights, { keyPath: ['bookId', 'id'] });
            hlStore.createIndex('by_bookId', 'bookId', { unique: false });
            hlStore.createIndex('by_timestamp', 'timestamp', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORES.bookmarks)) {
            const bmStore = db.createObjectStore(STORES.bookmarks, { keyPath: ['bookId', 'id'] });
            bmStore.createIndex('by_bookId', 'bookId', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORES.covers)) {
            db.createObjectStore(STORES.covers, { keyPath: 'bookId' });
          }
          if (!db.objectStoreNames.contains(STORES.files)) {
            const filesStore = db.createObjectStore(STORES.files, { keyPath: 'bookId' });
            filesStore.createIndex('by_filename', 'filename', { unique: false });
          }
        };

        request.onsuccess = (e) => {
          clearBlockedTimer();
          const db = e.target.result;
          const invalidateConnection = () => {
            if (this._dbPromise === connectionPromise) this._dbPromise = null;
          };
          db.onversionchange = () => {
            try {
              db.close();
            } finally {
              invalidateConnection();
            }
          };
          db.onclose = invalidateConnection;
          this._retryCount = 0;
          this._retryEpoch++;
          resolve(db);
        };

        request.onblocked = () => {
          console.warn('[Storage] IDB open blocked by open connections in other tabs');
          if (blockedTimer === null) {
            blockedTimer = setTimeout(() => {
              blockedTimer = null;
              if (this._dbPromise === connectionPromise) this._dbPromise = null;
              this._recordConnectionFailure();
              reject(new Error('[Storage] IDB open blocked timeout'));
            }, 5000);
          }
        };

        request.onerror = (e) => {
          clearBlockedTimer();
          if (this._dbPromise === connectionPromise) this._dbPromise = null;
          this._recordConnectionFailure();
          reject(e.target.error);
        };
      });

      this._dbPromise = connectionPromise;
      return connectionPromise;
    },

    async connect() {
      const db = await this._connectRaw();
      if (typeof window !== 'undefined' && window.LegacyMigration && typeof window.LegacyMigration.ensureMigrated === 'function') {
        await window.LegacyMigration.ensureMigrated(this);
      }
      return db;
    },

    async _kvGet(db, key) {
      if (!db.objectStoreNames.contains(STORES.kv)) return undefined;
      const tx = db.transaction(STORES.kv, 'readonly');
      const rec = await _reqToPromise(tx.objectStore(STORES.kv).get(key));
      return rec ? rec.value : undefined;
    },

    async getKv(key) {
      const db = await this.connect();
      return this._kvGet(db, key);
    },

    async setKv(key, value) {
      const db = await this.connect();
      const tx = db.transaction(STORES.kv, 'readwrite');
      tx.objectStore(STORES.kv).put({ key, value });
      await _txDone(tx, `setKv:${key}`);
    },

    // ── BroadcastChannel Sync & Theme Mirror ─────────────────────────────────

    _ensureSyncChannel() {
      if (this._syncChannel) return this._syncChannel;
      if (typeof BroadcastChannel !== 'function') return null;
      try {
        const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
        ch.onmessage = (event) => {
          const payload = event?.data;
          if (!payload || typeof payload !== 'object') return;
          for (const listener of Array.from(this._syncListeners)) {
            try {
              listener(payload);
            } catch (err) {
              console.warn('[Storage] sync listener failed:', err);
            }
          }
        };
        this._syncChannel = ch;
        return ch;
      } catch (err) {
        console.warn('[Storage] BroadcastChannel init failed:', err);
        return null;
      }
    },

    _broadcast(message) {
      const ch = this._ensureSyncChannel();
      if (!ch) return;
      try {
        ch.postMessage({ ...message, ts: Date.now() });
      } catch (err) {
        console.warn('[Storage] BroadcastChannel postMessage failed:', err);
      }
    },

    subscribeSync(callback) {
      if (typeof callback !== 'function') return () => {};
      this._ensureSyncChannel();
      this._syncListeners.add(callback);
      return () => {
        this._syncListeners.delete(callback);
      };
    },

    subscribeBookDeletion(callback) {
      if (typeof callback !== 'function') return () => {};
      return this.subscribeSync((msg) => {
        if (!msg) return;
        if (msg.type === 'book-deleted' && msg.bookId) {
          callback(msg.bookId);
        } else if (msg.type === 'shelf' && msg.cleared === true) {
          callback('*');
        }
      });
    },

    _writeThemeMirror(prefs) {
      if (!this._isRecord(prefs) || typeof localStorage === 'undefined') return;
      try {
        const current = this._readThemeMirror();
        const next = {
          theme: prefs.theme || current.theme || 'light',
          homeTheme: prefs.homeTheme !== undefined ? prefs.homeTheme : (current.homeTheme ?? null),
          customBg: prefs.customBg || current.customBg || '#ffffff',
          customText: prefs.customText || current.customText || '#333333'
        };
        localStorage.setItem(THEME_MIRROR_KEY, JSON.stringify(next));
      } catch (err) {
        console.warn('[Storage] write theme mirror failed:', err);
      }
    },

    _readThemeMirror() {
      if (typeof localStorage === 'undefined') return {};
      try {
        const raw = localStorage.getItem(THEME_MIRROR_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return this._isRecord(parsed) ? parsed : {};
      } catch (err) {
        console.warn('[Storage] read theme mirror failed:', err);
        return {};
      }
    },

    // ── Preferences ──────────────────────────────────────────────────────────

    async savePreferences(prefs) {
      if (!this._isRecord(prefs)) return;
      const db = await this.connect();
      const tx = db.transaction(STORES.kv, 'readwrite');
      const done = _txDone(tx, 'savePreferences');
      const store = tx.objectStore(STORES.kv);
      const existing = await _reqToPromise(store.get('preferences'));
      const current = this._isRecord(existing?.value) ? existing.value : {};
      const updated = { ...current, ...prefs };
      store.put({ key: 'preferences', value: updated });
      await done;
      this._writeThemeMirror(updated);
      this._broadcast({ type: 'prefs', prefs: updated });
      return updated;
    },

    async getPreferences() {
      const db = await this.connect();
      const stored = await this._kvGet(db, 'preferences');
      return {
        ...DEFAULT_PREFERENCES,
        ...(this._isRecord(stored) ? stored : {})
      };
    },

    // ── Books / Shelf ────────────────────────────────────────────────────────

    async addRecentBook(book) {
      if (!this._isRecord(book) || typeof book.id !== 'string' || !book.id.trim()) return;
      const bookId = book.id.trim();
      const db = await this.connect();
      const tx = db.transaction(STORES.books, 'readwrite');
      const done = _txDone(tx, `addRecentBook:${bookId}`);
      const store = tx.objectStore(STORES.books);
      const existing = await _reqToPromise(store.get(bookId));
      const base = this._normalizeBookRecord(existing, bookId) || this._createDefaultBookRecord(bookId);

      const defaultTitle = book.filename ? book.filename.replace(/\.epub$/i, '') : '';
      let nextTitle = book.title || base.title || '未知书名';
      if (existing?.title && existing.title !== '未知书名' && defaultTitle && book.title === defaultTitle && existing.title !== book.title) {
        nextTitle = existing.title;
      }

      const nextAuthor = (book.author !== undefined && book.author !== '') ? book.author : (base.author || '');
      const updated = {
        ...base,
        ...book,
        id: bookId,
        title: nextTitle,
        author: nextAuthor,
        filename: book.filename || base.filename || '',
        lastOpened: Date.now(),
        hasFile: book.hasFile !== undefined ? Boolean(book.hasFile) : base.hasFile,
        fileTs: Number.isFinite(book.fileTs) ? book.fileTs : base.fileTs,
        epoch: existing?.epoch || book.epoch || base.epoch
      };

      store.put(updated);
      await done;
      this._broadcast({ type: 'shelf', bookId });
      return updated;
    },

    async getShelfSnapshot() {
      const db = await this.connect();
      const tx = db.transaction(STORES.books, 'readonly');
      const store = tx.objectStore(STORES.books);
      const all = await _reqToPromise(store.getAll());
      const valid = (Array.isArray(all) ? all : [])
        .filter((b) => this._isRecord(b) && typeof b.id === 'string' && b.id.trim().length > 0)
        .map((b) => this._normalizeBookRecord(b, b.id));
      valid.sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
      return valid;
    },

    async getRecentBooks() {
      const books = await this.getShelfSnapshot();
      return books.slice(0, 20);
    },

    async removeRecentBook(bookId) {
      if (!bookId) return;
      const db = await this.connect();
      const tx = db.transaction(STORES.books, 'readwrite');
      const done = _txDone(tx, `removeRecentBook:${bookId}`);
      tx.objectStore(STORES.books).delete(bookId);
      await done;
      this._broadcast({ type: 'shelf', bookId });
    },

    // ── Book Meta (pos, time, speed, epoch) ──────────────────────────────────

    async getBookMeta(bookId) {
      if (!bookId) return null;
      const db = await this.connect();
      const tx = db.transaction(STORES.books, 'readonly');
      const raw = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
      return this._normalizeBookRecord(raw, bookId);
    },

    async getBookMetaBatch(bookIds) {
      if (!Array.isArray(bookIds) || bookIds.length === 0) return {};
      const validIds = Array.from(new Set(
        bookIds.filter((id) => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim())
      ));
      if (validIds.length === 0) return {};

      const db = await this.connect();
      const tx = db.transaction(STORES.books, 'readonly');
      const store = tx.objectStore(STORES.books);
      const recs = await Promise.all(validIds.map((id) => _reqToPromise(store.get(id))));
      const map = {};
      validIds.forEach((id, i) => {
        map[id] = this._normalizeBookRecord(recs[i], id);
      });
      return map;
    },

    async saveBookMeta(bookId, meta, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(meta)) return undefined;
      return this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        const normalized = this._normalizeBookRecord({ ...current, ...meta, id: bookId }, bookId);
        return normalized;
      });
    },

    async touchBookOpened(bookId, expectedEpoch = undefined) {
      if (!bookId) return undefined;
      return this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        current.lastOpened = Date.now();
        return current;
      }, false);
    },

    async saveBookIdentity(bookId, identity, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(identity)) return undefined;
      return this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        if (typeof identity.title === 'string' && identity.title) current.title = identity.title;
        if (typeof identity.author === 'string' && identity.author) current.author = identity.author;
        return current;
      });
    },

    _isStalePositionWrite(current, observedAt) {
      const pos = current && current.pos;
      if (!pos || !Number.isFinite(observedAt)) return false;
      const storedObservedAt = Number(pos.observedAt);
      if (Number.isFinite(storedObservedAt)) return storedObservedAt > observedAt;
      const storedAt = Number(pos.timestamp);
      return Number.isFinite(storedAt) && storedAt > observedAt;
    },

    async savePosition(bookId, cfiOrAnchor, percentage = null, locator = undefined, observedAt = undefined, expectedEpoch = undefined) {
      if (!bookId) return undefined;
      return this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        if (this._isStalePositionWrite(current, observedAt)) return false;
        current.pos = {
          cfi: cfiOrAnchor,
          anchor: cfiOrAnchor,
          percentage: Number.isFinite(percentage) ? Math.min(100, Math.max(0, percentage)) : null,
          timestamp: Date.now()
        };
        if (locator !== undefined && this._isRecord(locator)) current.pos.locator = locator;
        if (Number.isFinite(observedAt)) current.pos.observedAt = observedAt;
        return current;
      });
    },

    async getPosition(bookId) {
      const meta = await this.getBookMeta(bookId);
      return meta ? (meta.pos || null) : null;
    },

    async removePosition(bookId, expectedEpoch = undefined) {
      if (!bookId) return;
      await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        current.pos = null;
        return current;
      }, false);
    },

    // ── Reading Time & Speed ─────────────────────────────────────────────────

    async getReadingTime(bookId) {
      const meta = await this.getBookMeta(bookId);
      return meta ? (meta.time || 0) : 0;
    },

    async saveReadingTime(bookId, seconds, expectedEpoch = undefined) {
      if (!bookId) return;
      await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        current.time = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
        return current;
      });
    },

    async addReadingTime(bookId, seconds, expectedEpoch = undefined) {
      if (!bookId || !Number.isFinite(seconds) || seconds <= 0) return undefined;
      const delta = Math.floor(seconds);
      if (delta <= 0) return undefined;
      const updated = await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        current.time = (Number.isFinite(current.time) ? current.time : 0) + delta;
        return current;
      });
      return updated ? updated.time : undefined;
    },

    async removeReadingTime(bookId, expectedEpoch = undefined) {
      if (!bookId) return;
      await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        current.time = 0;
        return current;
      }, false);
    },

    async saveReadingSpeed(bookId, speedPatch, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(speedPatch)) return;
      await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        const s = current.speed || this._createDefaultSpeed();
        current.speed = {
          sampledSeconds:     speedPatch.sampledSeconds     ?? s.sampledSeconds,
          sampledProgress:    speedPatch.sampledProgress    ?? s.sampledProgress,
          contentUnitCount:   speedPatch.contentUnitCount   ?? s.contentUnitCount,
          contentUnitVersion: speedPatch.contentUnitVersion ?? s.contentUnitVersion
        };
        return current;
      });
    },

    async addReadingSpeedSample(bookId, sampledSeconds, sampledProgress, expectedEpoch = undefined) {
      if (
        !bookId ||
        !Number.isFinite(sampledSeconds) || sampledSeconds <= 0 ||
        !Number.isFinite(sampledProgress) || sampledProgress <= 0
      ) return undefined;
      const updated = await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        const s = current.speed || this._createDefaultSpeed();
        current.speed = {
          ...s,
          sampledSeconds: s.sampledSeconds + sampledSeconds,
          sampledProgress: s.sampledProgress + sampledProgress
        };
        return current;
      });
      return updated ? updated.speed : undefined;
    },

    async getReadingSpeed(bookId) {
      const meta = await this.getBookMeta(bookId);
      if (!meta || !meta.speed) return this._createDefaultSpeed();
      return { ...meta.speed };
    },

    async flushSessionBundle(bookId, bundle = {}, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(bundle)) return undefined;
      const { pos, readingSeconds, speedSample, speedPatch } = bundle;
      const updated = await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        const anchor = pos && (pos.anchor || pos.cfi);
        if (pos && typeof anchor === 'string' && anchor && !this._isStalePositionWrite(current, pos.observedAt)) {
          current.pos = {
            cfi: anchor,
            anchor,
            percentage: Number.isFinite(pos.percentage) ? Math.min(100, Math.max(0, pos.percentage)) : null,
            timestamp: Date.now()
          };
          if (pos.locator !== undefined && this._isRecord(pos.locator)) current.pos.locator = pos.locator;
          if (Number.isFinite(pos.observedAt)) current.pos.observedAt = pos.observedAt;
        }

        if (Number.isFinite(readingSeconds) && readingSeconds > 0) {
          const delta = Math.floor(readingSeconds);
          if (delta > 0) current.time = (Number.isFinite(current.time) ? current.time : 0) + delta;
        }

        if (pos || (Number.isFinite(readingSeconds) && readingSeconds > 0) || speedSample || speedPatch) {
          current.lastOpened = Date.now();
        }

        const currentSpeed = current.speed || this._createDefaultSpeed();
        if (
          speedSample &&
          Number.isFinite(speedSample.sampledSeconds) && speedSample.sampledSeconds > 0 &&
          Number.isFinite(speedSample.sampledProgress) && speedSample.sampledProgress > 0
        ) {
          current.speed = {
            ...currentSpeed,
            sampledSeconds: currentSpeed.sampledSeconds + speedSample.sampledSeconds,
            sampledProgress: currentSpeed.sampledProgress + speedSample.sampledProgress
          };
        }
        if (speedPatch && this._isRecord(speedPatch)) {
          const baseSpeed = current.speed || currentSpeed;
          current.speed = {
            sampledSeconds:     speedPatch.sampledSeconds     ?? baseSpeed.sampledSeconds,
            sampledProgress:    speedPatch.sampledProgress    ?? baseSpeed.sampledProgress,
            contentUnitCount:   speedPatch.contentUnitCount   ?? baseSpeed.contentUnitCount,
            contentUnitVersion: speedPatch.contentUnitVersion ?? baseSpeed.contentUnitVersion
          };
        }
        return current;
      });
      if (updated) {
        this._broadcast({ type: 'shelf', bookId });
      }
      return updated;
    },

    async removeBookMeta(bookId) {
      return this.removeRecentBook(bookId);
    },

    // ── Highlights ───────────────────────────────────────────────────────────

    _normalizeRecordWithKey(item, bookId) {
      if (!this._isRecord(item)) return null;
      const key = typeof item.id === 'string' && item.id.trim()
        ? item.id.trim()
        : (typeof item.cfi === 'string' && item.cfi.trim() ? item.cfi.trim() : '');
      if (!key) return null;
      return {
        ...item,
        bookId,
        id: key,
        cfi: typeof item.cfi === 'string' && item.cfi ? item.cfi : key
      };
    },

    async getHighlights(bookId) {
      if (!bookId) return [];
      const db = await this.connect();
      const tx = db.transaction(STORES.highlights, 'readonly');
      const idx = tx.objectStore(STORES.highlights).index('by_bookId');
      const list = await _reqToPromise(idx.getAll(bookId));
      return (Array.isArray(list) ? list : [])
        .map((r) => this._normalizeRecordWithKey(r, bookId))
        .filter(Boolean)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    },

    async saveHighlights(bookId, highlights, expectedEpoch = undefined) {
      if (!bookId || !Array.isArray(highlights)) return;
      return this._replaceBookChildRecords(STORES.highlights, bookId, highlights, expectedEpoch, 'highlights');
    },

    async updateHighlights(bookId, mutator, expectedEpoch = undefined) {
      return this._updateBookChildRecords(STORES.highlights, bookId, mutator, expectedEpoch, 'highlights');
    },

    async removeHighlights(bookId) {
      if (!bookId) return;
      await this._replaceBookChildRecords(STORES.highlights, bookId, [], undefined, 'highlights');
    },

    async getAllHighlights(options = {}) {
      const db = await this.connect();
      const tx = db.transaction(STORES.highlights, 'readonly');
      const store = tx.objectStore(STORES.highlights);
      let rows;
      if (Number.isFinite(options.limit) || Number.isFinite(options.offset)) {
        const offset = Math.max(0, options.offset || 0);
        const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : Infinity;
        const idx = store.index('by_timestamp');
        rows = await new Promise((resolve, reject) => {
          const out = [];
          let skipped = 0;
          const req = idx.openCursor(null, options.order === 'asc' ? 'next' : 'prev');
          req.onsuccess = (e) => {
            const cursor = e.target.result;
            if (!cursor) return resolve(out);
            if (skipped < offset) {
              skipped++;
              cursor.continue();
              return;
            }
            out.push(cursor.value);
            if (out.length >= limit) return resolve(out);
            cursor.continue();
          };
          req.onerror = () => reject(req.error);
        });
      } else {
        rows = await _reqToPromise(store.getAll());
      }

      const result = {};
      for (const raw of (Array.isArray(rows) ? rows : [])) {
        if (!this._isRecord(raw) || typeof raw.bookId !== 'string' || !raw.bookId) continue;
        const norm = this._normalizeRecordWithKey(raw, raw.bookId);
        if (!norm) continue;
        if (!result[raw.bookId]) result[raw.bookId] = [];
        result[raw.bookId].push(norm);
      }
      return result;
    },

    // ── Bookmarks ────────────────────────────────────────────────────────────

    async getBookmarks(bookId) {
      if (!bookId) return [];
      const db = await this.connect();
      const tx = db.transaction(STORES.bookmarks, 'readonly');
      const idx = tx.objectStore(STORES.bookmarks).index('by_bookId');
      const list = await _reqToPromise(idx.getAll(bookId));
      return (Array.isArray(list) ? list : [])
        .map((r) => this._normalizeRecordWithKey(r, bookId))
        .filter(Boolean)
        .sort((a, b) => (Number(a.progress) || 0) - (Number(b.progress) || 0));
    },

    async saveBookmarks(bookId, bookmarks, expectedEpoch = undefined) {
      if (!bookId || !Array.isArray(bookmarks)) return;
      return this._replaceBookChildRecords(STORES.bookmarks, bookId, bookmarks, expectedEpoch, 'bookmarks');
    },

    async updateBookmarks(bookId, mutator, expectedEpoch = undefined) {
      return this._updateBookChildRecords(STORES.bookmarks, bookId, mutator, expectedEpoch, 'bookmarks');
    },

    async removeBookmarks(bookId) {
      if (!bookId) return;
      await this._replaceBookChildRecords(STORES.bookmarks, bookId, [], undefined, 'bookmarks');
    },

    // ── Covers ───────────────────────────────────────────────────────────────

    async saveCover(bookId, blob, expectedEpoch = undefined) {
      if (!bookId || !blob) return;
      const db = await this.connect();
      const stores = expectedEpoch !== undefined ? [STORES.books, STORES.covers] : [STORES.covers];
      const tx = db.transaction(stores, 'readwrite');
      const done = _txDone(tx, `saveCover:${bookId}`);
      if (expectedEpoch !== undefined) {
        const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
        if (!book || book.epoch !== expectedEpoch) {
          await done;
          return;
        }
      }
      tx.objectStore(STORES.covers).put({ bookId, blob });
      await done;
      this._broadcast({ type: 'cover', bookId });
    },

    async getCover(bookId) {
      if (!bookId) return null;
      const db = await this.connect();
      const tx = db.transaction(STORES.covers, 'readonly');
      const rec = await _reqToPromise(tx.objectStore(STORES.covers).get(bookId));
      return rec ? rec.blob : null;
    },

    async removeCover(bookId) {
      if (!bookId) return;
      const db = await this.connect();
      const tx = db.transaction(STORES.covers, 'readwrite');
      const done = _txDone(tx, `removeCover:${bookId}`);
      tx.objectStore(STORES.covers).delete(bookId);
      await done;
    },

    // ── Files & Import & LRU ─────────────────────────────────────────────────

    async _readHeaderBytes(file) {
      if (typeof file.slice === 'function') {
        const slice = file.slice(0, 4);
        if (typeof slice.arrayBuffer === 'function') return new Uint8Array(await slice.arrayBuffer());
        if (slice instanceof ArrayBuffer) return new Uint8Array(slice);
        if (ArrayBuffer.isView(slice)) return new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
      }
      if (typeof file.arrayBuffer === 'function') return new Uint8Array((await file.arrayBuffer()).slice(0, 4));
      if (file instanceof ArrayBuffer) return new Uint8Array(file.slice(0, 4));
      if (ArrayBuffer.isView(file)) return new Uint8Array(file.buffer, file.byteOffset, Math.min(file.byteLength, 4));
      return null;
    },

    async importBookFile(file, options = {}) {
      if (!file) throw new Error('No file provided');
      if (file.size === 0) throw new Error('Invalid EPUB archive');

      const headerBytes = await this._readHeaderBytes(file);
      if (!headerBytes || headerBytes.length < 4 ||
          headerBytes[0] !== 0x50 || headerBytes[1] !== 0x4b ||
          headerBytes[2] !== 0x03 || headerBytes[3] !== 0x04) {
        throw new Error('Invalid EPUB archive');
      }

      const bookId = await this.generateBookId(file.name, file);
      const filename = file.name || '';
      const now = Date.now();

      const db = await this.connect();
      const tx = db.transaction([STORES.files, STORES.books], 'readwrite');
      const done = _txDone(tx, `importBookFile:${bookId}`);
      const filesStore = tx.objectStore(STORES.files);
      const booksStore = tx.objectStore(STORES.books);

      filesStore.put({ bookId, filename, blob: file, timestamp: now });

      const existing = await _reqToPromise(booksStore.get(bookId));
      const base = this._normalizeBookRecord(existing, bookId) || this._createDefaultBookRecord(bookId);
      const defaultTitle = filename.replace(/\.epub$/i, '') || '未知书名';
      const title = (existing?.title && existing.title !== '未知书名') ? existing.title : defaultTitle;

      booksStore.put({
        ...base,
        id: bookId,
        title,
        author: base.author || '',
        filename,
        lastOpened: now,
        hasFile: true,
        fileTs: now,
        // LRU 淘汰后重导保留旧 epoch；全新或删除后重导生成新 epoch
        epoch: existing?.epoch || _newEpoch()
      });

      await done;

      if (!options?.skipLRU) {
        await this.enforceFileLRU(10);
      }
      this._broadcast({ type: 'shelf', bookId });
      return { bookId, filename, fileData: file };
    },

    async importEpubFiles(rawFiles, options = {}) {
      const files = Array.from(rawFiles || []);
      const epubFiles = files.filter((f) => f && f.name && f.name.toLowerCase().endsWith('.epub'));
      const invalidCount = files.length - epubFiles.length;
      if (epubFiles.length === 0) {
        return { imported: [], failed: [], invalidCount };
      }

      const imported = [];
      const failed = [];
      for (const file of epubFiles) {
        try {
          const res = await this.importBookFile(file, { skipLRU: true });
          if (res) imported.push(res);
          else failed.push({ file, error: new Error('Empty import result') });
        } catch (err) {
          console.warn('[Storage] importEpubFiles item failed:', file.name, err);
          failed.push({ file, error: err });
        }
      }

      if (imported.length > 0 && !options.skipLRU) {
        try {
          await this.enforceFileLRU(options.maxCachedFiles || 10);
        } catch (err) {
          console.warn('[Storage] enforceFileLRU after batch import failed:', err);
        }
      }

      return { imported, failed, invalidCount };
    },

    async storeFile(filename, data, bookId, options = {}) {
      if (!filename || !data || !bookId) return;
      const now = Date.now();
      const db = await this.connect();
      const tx = db.transaction([STORES.files, STORES.books], 'readwrite');
      const done = _txDone(tx, `storeFile:${bookId}`);
      tx.objectStore(STORES.files).put({ bookId, filename, blob: data, timestamp: now });
      const booksStore = tx.objectStore(STORES.books);
      const existing = await _reqToPromise(booksStore.get(bookId));
      const base = this._normalizeBookRecord(existing, bookId) || this._createDefaultBookRecord(bookId);
      booksStore.put({
        ...base,
        id: bookId,
        filename: filename || base.filename,
        hasFile: true,
        fileTs: now,
        epoch: existing?.epoch || _newEpoch()
      });
      await done;

      if (!options?.skipLRU) {
        await this.enforceFileLRU(10);
      }
      this._broadcast({ type: 'shelf', bookId });
    },

    async getFile(bookId) {
      if (!bookId) return null;
      const db = await this.connect();
      const tx = db.transaction(STORES.files, 'readonly');
      const rec = await _reqToPromise(tx.objectStore(STORES.files).get(bookId));
      if (!rec) return null;
      const blob = rec.blob ?? rec.data ?? null;
      return {
        ...rec,
        blob,
        data: blob
      };
    },

    async isBookDeleted(bookId) {
      if (!bookId) return false;
      const meta = await this.getBookMeta(bookId);
      return meta === null;
    },

    async hasFile(bookId) {
      if (!bookId) return false;
      try {
        const db = await this.connect();
        const tx = db.transaction(STORES.files, 'readonly');
        const count = await _reqToPromise(tx.objectStore(STORES.files).count(bookId));
        return count > 0;
      } catch (e) {
        console.warn('[Storage] hasFile error:', bookId, e);
        return false;
      }
    },

    async removeFile(bookId) {
      if (!bookId) return;
      const db = await this.connect();
      const tx = db.transaction([STORES.files, STORES.books], 'readwrite');
      const done = _txDone(tx, `removeFile:${bookId}`);
      tx.objectStore(STORES.files).delete(bookId);
      const booksStore = tx.objectStore(STORES.books);
      const book = await _reqToPromise(booksStore.get(bookId));
      if (book) {
        book.hasFile = false;
        booksStore.put(book);
      }
      await done;
    },

    /**
     * LRU 只扫描 books 表（绝不触碰 files 大表二进制 Blob），
     * 驱逐时仅删除 files 记录并置 books.hasFile = false，保留进度/标注/书签/封面。
     */
    async enforceFileLRU(maxCount = 10) {
      const db = await this.connect();
      const tx = db.transaction([STORES.books, STORES.files], 'readwrite');
      const done = _txDone(tx, 'enforceFileLRU');
      const booksStore = tx.objectStore(STORES.books);
      const filesStore = tx.objectStore(STORES.files);
      const allBooks = await _reqToPromise(booksStore.getAll());
      const cached = (Array.isArray(allBooks) ? allBooks : [])
        .filter((b) => b && b.id && b.hasFile === true);

      if (cached.length <= maxCount) {
        await done;
        return;
      }

      cached.sort((a, b) => {
        const aTs = Math.max(Number(a.fileTs) || 0, Number(a.lastOpened) || 0);
        const bTs = Math.max(Number(b.fileTs) || 0, Number(b.lastOpened) || 0);
        return bTs - aTs;
      });

      const toEvict = cached.slice(maxCount);
      for (const item of toEvict) {
        filesStore.delete(item.id);
        item.hasFile = false;
        booksStore.put(item);
      }

      await done;
      this._broadcast({ type: 'shelf', evicted: toEvict.map((item) => item.id) });
    },

    // ── Atomic Delete & Backup ───────────────────────────────────────────────

    async removeBook(bookId) {
      if (!bookId) return;
      const db = await this.connect();
      const stores = [STORES.books, STORES.highlights, STORES.bookmarks, STORES.covers, STORES.files];
      if (db.objectStoreNames.contains(STORES.locations)) stores.push(STORES.locations);

      const tx = db.transaction(stores, 'readwrite');
      const done = _txDone(tx, `removeBook:${bookId}`);
      tx.objectStore(STORES.books).delete(bookId);
      tx.objectStore(STORES.covers).delete(bookId);
      tx.objectStore(STORES.files).delete(bookId);
      if (stores.includes(STORES.locations)) tx.objectStore(STORES.locations).delete(bookId);

      await this._deleteByBookIdIndex(tx.objectStore(STORES.highlights), bookId);
      await this._deleteByBookIdIndex(tx.objectStore(STORES.bookmarks), bookId);
      await done;

      this._broadcast({ type: 'book-deleted', bookId });
      this._broadcast({ type: 'shelf', bookId });
    },

    async removeAllBooks() {
      const db = await this.connect();
      const stores = [STORES.books, STORES.highlights, STORES.bookmarks, STORES.covers, STORES.files];
      if (db.objectStoreNames.contains(STORES.locations)) stores.push(STORES.locations);

      const tx = db.transaction(stores, 'readwrite');
      const done = _txDone(tx, 'removeAllBooks');
      for (const s of stores) {
        tx.objectStore(s).clear();
      }
      await done;
      this._broadcast({ type: 'book-deleted', bookId: '*', cleared: true });
      this._broadcast({ type: 'shelf', cleared: true });
    },

    async exportBackupJson() {
      const db = await this.connect();
      const tx = db.transaction([STORES.kv, STORES.books, STORES.highlights, STORES.bookmarks], 'readonly');
      const [prefsRec, books, highlights, bookmarks] = await Promise.all([
        _reqToPromise(tx.objectStore(STORES.kv).get('preferences')),
        _reqToPromise(tx.objectStore(STORES.books).getAll()),
        _reqToPromise(tx.objectStore(STORES.highlights).getAll()),
        _reqToPromise(tx.objectStore(STORES.bookmarks).getAll())
      ]);
      const payload = {
        schema: 'epub-reader-backup-v5',
        exportedAt: new Date().toISOString(),
        preferences: prefsRec?.value || DEFAULT_PREFERENCES,
        books: Array.isArray(books) ? books : [],
        highlights: Array.isArray(highlights) ? highlights : [],
        bookmarks: Array.isArray(bookmarks) ? bookmarks : []
      };
      return JSON.stringify(payload, null, 2);
    },

    async generateBookId(filename, data) {
      if (!data) throw new Error('No data provided for bookId generation');
      let chunk;
      if (typeof data.slice === 'function') {
        const sliced = data.slice(0, 65536);
        if (typeof sliced.arrayBuffer === 'function') chunk = await sliced.arrayBuffer();
        else if (sliced instanceof ArrayBuffer) chunk = sliced;
        else if (ArrayBuffer.isView(sliced)) {
          chunk = sliced.buffer.slice(sliced.byteOffset, sliced.byteOffset + sliced.byteLength);
        }
      }
      if (!chunk && typeof data.arrayBuffer === 'function') {
        chunk = (await data.arrayBuffer()).slice(0, 65536);
      } else if (!chunk && data instanceof ArrayBuffer) {
        chunk = data.slice(0, 65536);
      } else if (!chunk && ArrayBuffer.isView(data)) {
        chunk = data.buffer.slice(data.byteOffset, data.byteOffset + Math.min(data.byteLength, 65536));
      }
      if (!chunk) throw new Error('Unsupported data format for generateBookId');

      const enc = new TextEncoder();
      const nameBytes = enc.encode(filename || '');
      const combined = new Uint8Array(nameBytes.length + chunk.byteLength);
      combined.set(nameBytes, 0);
      combined.set(new Uint8Array(chunk), nameBytes.length);
      const hashBuffer = await crypto.subtle.digest('SHA-256', combined);
      const hex = Array.from(new Uint8Array(hashBuffer))
        .slice(0, 16)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return 'book_' + hex;
    },

    // ── Internal Transaction & Normalization Helpers ─────────────────────────

    async _mutateBookRecord(bookId, expectedEpoch, mutator, createIfMissing = true) {
      const db = await this.connect();
      const tx = db.transaction(STORES.books, 'readwrite');
      const done = _txDone(tx, `mutateBook:${bookId}`);
      const store = tx.objectStore(STORES.books);
      const raw = await _reqToPromise(store.get(bookId));
      const existing = this._normalizeBookRecord(raw, bookId);

      if (expectedEpoch !== undefined) {
        if (!existing || existing.epoch !== expectedEpoch) {
          await done;
          return undefined;
        }
      }
      if (!existing && !createIfMissing) {
        await done;
        return undefined;
      }

      const current = existing || this._createDefaultBookRecord(bookId);
      const mutated = mutator(current);
      if (mutated === false) {
        await done;
        return existing || current;
      }
      const updated = mutated || current;
      store.put(updated);
      await done;
      return updated;
    },

    _enqueueChildWrite(storeName, bookId, taskFn) {
      const queueKey = `${storeName}:${bookId}`;
      const prev = this._childWriteQueues.get(queueKey) || Promise.resolve();
      const next = prev
        .catch((err) => {
          console.warn('[Storage] previous child write failed:', queueKey, err);
        })
        .then(taskFn);
      const tail = next.then(
        () => undefined,
        (err) => {
          console.warn('[Storage] child write failed:', queueKey, err);
        }
      ).finally(() => {
        if (this._childWriteQueues.get(queueKey) === tail) {
          this._childWriteQueues.delete(queueKey);
        }
      });
      this._childWriteQueues.set(queueKey, tail);
      return next;
    },

    _replaceBookChildRecords(storeName, bookId, records, expectedEpoch, eventType) {
      if (!bookId || !Array.isArray(records)) return Promise.resolve(undefined);
      return this._enqueueChildWrite(storeName, bookId, () =>
        this._replaceBookChildRecordsTx(storeName, bookId, records, expectedEpoch, eventType)
      );
    },

    async _replaceBookChildRecordsTx(storeName, bookId, records, expectedEpoch, eventType) {
      const db = await this.connect();
      const stores = expectedEpoch !== undefined ? [STORES.books, storeName] : [storeName];
      const tx = db.transaction(stores, 'readwrite');
      const done = _txDone(tx, `replaceChild:${storeName}:${bookId}`);
      if (expectedEpoch !== undefined) {
        const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
        if (!book || book.epoch !== expectedEpoch) {
          await done;
          return undefined;
        }
      }
      const store = tx.objectStore(storeName);
      await this._deleteByBookIdIndex(store, bookId);
      const normalized = [];
      for (const r of records) {
        const norm = this._normalizeRecordWithKey(r, bookId);
        if (norm) {
          store.put(norm);
          normalized.push(norm);
        }
      }
      await done;
      this._broadcast({ type: eventType, bookId });
      return normalized;
    },

    _updateBookChildRecords(storeName, bookId, mutator, expectedEpoch, eventType) {
      if (!bookId || typeof mutator !== 'function') return Promise.resolve(undefined);
      return this._enqueueChildWrite(storeName, bookId, async () => {
        const db = await this.connect();
        const stores = expectedEpoch !== undefined ? [STORES.books, storeName] : [storeName];
        const tx = db.transaction(stores, 'readwrite');
        const done = _txDone(tx, `updateChild:${storeName}:${bookId}`);

        if (expectedEpoch !== undefined) {
          const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
          if (!book || book.epoch !== expectedEpoch) {
            await done;
            return undefined;
          }
        }

        const store = tx.objectStore(storeName);
        const existingRaw = await _reqToPromise(store.index('by_bookId').getAll(bookId));
        const existing = (Array.isArray(existingRaw) ? existingRaw : [])
          .map((r) => this._normalizeRecordWithKey(r, bookId))
          .filter(Boolean);

        const mutable = existing.slice();
        const mutated = mutator(mutable);

        // 异步 mutator：在原只读阶段完成后 await 并开启新事务写入（同步 mutator 全程单事务 ACID）
        if (mutated && typeof mutated.then === 'function') {
          await done;
          const resolved = await mutated;
          if (resolved === false) return existing;
          const targetList = Array.isArray(resolved) ? resolved : mutable;
          return this._replaceBookChildRecordsTx(storeName, bookId, targetList, expectedEpoch, eventType);
        }

        if (mutated === false) {
          await done;
          return existing;
        }

        const targetList = Array.isArray(mutated) ? mutated : mutable;
        await this._deleteByBookIdIndex(store, bookId);
        const normalized = [];
        for (const r of targetList) {
          const norm = this._normalizeRecordWithKey(r, bookId);
          if (norm) {
            store.put(norm);
            normalized.push(norm);
          }
        }
        await done;
        this._broadcast({ type: eventType, bookId });
        return normalized;
      });
    },

    _deleteByBookIdIndex(store, bookId) {
      return new Promise((resolve, reject) => {
        const idx = store.index('by_bookId');
        const req = idx.openCursor(bookId);
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) {
            resolve();
            return;
          }
          cursor.delete();
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
    },

    _createDefaultBookRecord(bookId) {
      return {
        id: bookId,
        title: '未知书名',
        author: '',
        filename: '',
        lastOpened: 0,
        hasFile: false,
        fileTs: 0,
        epoch: _newEpoch(),
        pos: null,
        time: 0,
        speed: this._createDefaultSpeed()
      };
    },

    _createDefaultSpeed() {
      return {
        sampledSeconds: 0,
        sampledProgress: 0,
        contentUnitCount: null,
        contentUnitVersion: 0
      };
    },

    _isRecord(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value);
    },

    _normalizeBookRecord(raw, bookId) {
      if (!this._isRecord(raw)) return null;
      const speed = this._isRecord(raw.speed) ? raw.speed : {};
      let pos = null;
      const rawPosAnchor = this._isRecord(raw.pos) ? (raw.pos.anchor || raw.pos.cfi) : '';
      if (this._isRecord(raw.pos) && typeof rawPosAnchor === 'string' && rawPosAnchor) {
        pos = {
          ...raw.pos,
          cfi: typeof raw.pos.cfi === 'string' && raw.pos.cfi ? raw.pos.cfi : rawPosAnchor,
          anchor: rawPosAnchor,
          percentage: Number.isFinite(raw.pos.percentage)
            ? Math.min(100, Math.max(0, raw.pos.percentage))
            : null
        };
        if (!this._isRecord(pos.locator)) delete pos.locator;
      }
      return {
        ...raw,
        id: raw.id || bookId,
        title: typeof raw.title === 'string' && raw.title ? raw.title : '未知书名',
        author: typeof raw.author === 'string' ? raw.author : '',
        filename: typeof raw.filename === 'string' ? raw.filename : '',
        lastOpened: Number.isFinite(raw.lastOpened) ? raw.lastOpened : 0,
        hasFile: Boolean(raw.hasFile),
        fileTs: Number.isFinite(raw.fileTs) ? raw.fileTs : 0,
        epoch: typeof raw.epoch === 'string' && raw.epoch ? raw.epoch : _newEpoch(),
        pos,
        time: Number.isFinite(raw.time) ? Math.max(0, Math.floor(raw.time)) : 0,
        speed: {
          sampledSeconds: Number.isFinite(speed.sampledSeconds) ? Math.max(0, speed.sampledSeconds) : 0,
          sampledProgress: Number.isFinite(speed.sampledProgress) ? Math.max(0, speed.sampledProgress) : 0,
          contentUnitCount: Number.isFinite(speed.contentUnitCount)
            ? Math.max(0, Math.floor(speed.contentUnitCount))
            : null,
          contentUnitVersion: Number.isFinite(speed.contentUnitVersion)
            ? Math.max(0, Math.floor(speed.contentUnitVersion))
            : 0
        }
      };
    }
  };

  window.EpubStorage = EpubStorage;
})();
