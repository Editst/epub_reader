/**
 * src/utils/storage.js
 * 统一存储抽象层 — 单一 IndexedDB v7 存储引擎，所有持久化操作的唯一入口。
 *
 * IndexedDB Schema (EpubReaderDB, version = 7):
 *   - kv         (keyPath: 'key')                 preferences
 *   - books      (keyPath: 'id', idx: by_contentHash) { id, title, author, filename, contentHash?, fileSize?, lastOpened, hasFile, fileTs, epoch, pos, time, speed }
 *   - highlights (keyPath: ['bookId', 'id'], idx: by_bookId)
 *   - bookmarks  (keyPath: ['bookId', 'id'], idx: by_bookId)
 *   - covers     (keyPath: 'bookId')              { bookId, blob }
 *   - files      (keyPath: 'bookId')              { bookId, blob, filename?, timestamp? }
 */
(function () {
  'use strict';

  const DB_NAME = 'EpubReaderDB';
  const DB_VERSION = 7;
  const SYNC_CHANNEL_NAME = 'epub-reader-sync';
  const DEFAULT_FILE_LRU_MAX_BYTES = 512 * 1024 * 1024;
  const DEFAULT_FILE_LRU_MIN_COUNT = 10;
  const DEFAULT_FILE_LRU_MAX_COUNT = 200;
  const PENDING_FLUSH_KEY_PREFIX = 'epub_pf_';
  const LEGACY_PENDING_FLUSH_KEY = 'epub_reader_pending_flush_v1';
  const PENDING_FLUSH_MAX_TOKENS = 8;
  const LEGACY_KV_KEYS = Object.freeze([
    'migrated_v5',
    'migrated_anchor_v1',
    'backup_v4_snapshot',
    'backup_anchor_v1_snapshot'
  ]);
  const DEFAULT_PREFERENCES = Object.freeze(
    typeof Utils !== 'undefined' && typeof Utils.normalizePreferences === 'function'
      ? Utils.normalizePreferences({})
      : {
        theme: 'light', homeTheme: null, fontSize: 18, fontFamily: '',
        lineHeight: 1.8, paragraphIndent: true, spread: 'auto', layout: 'paginated',
        customBg: '#ffffff', customText: '#333333', homeView: 'grid'
      }
  );

  const STORES = Object.freeze({
    kv: 'kv',
    books: 'books',
    highlights: 'highlights',
    bookmarks: 'bookmarks',
    covers: 'covers',
    files: 'files'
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

    async connect() {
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
        let timedOut = false;
        const clearBlockedTimer = () => {
          if (blockedTimer !== null) {
            clearTimeout(blockedTimer);
            blockedTimer = null;
          }
        };

        request.onupgradeneeded = (e) => {
          const db = e.target.result;

          if (db.objectStoreNames.contains('locations')) {
            db.deleteObjectStore('locations');
          }

          if (!db.objectStoreNames.contains(STORES.kv)) {
            db.createObjectStore(STORES.kv, { keyPath: 'key' });
          }
          const upgradeTx = e.target.transaction;
          if (!db.objectStoreNames.contains(STORES.books)) {
            const booksStore = db.createObjectStore(STORES.books, { keyPath: 'id' });
            booksStore.createIndex('by_contentHash', 'contentHash', { unique: false });
          } else if (upgradeTx) {
            const booksStore = upgradeTx.objectStore(STORES.books);
            if (booksStore.indexNames && !booksStore.indexNames.contains('by_contentHash')) {
              booksStore.createIndex('by_contentHash', 'contentHash', { unique: false });
            }
          }
          if (!db.objectStoreNames.contains(STORES.highlights)) {
            const hlStore = db.createObjectStore(STORES.highlights, { keyPath: ['bookId', 'id'] });
            hlStore.createIndex('by_bookId', 'bookId', { unique: false });
          } else if (upgradeTx) {
            const hlStore = upgradeTx.objectStore(STORES.highlights);
            if (hlStore.indexNames && hlStore.indexNames.contains('by_timestamp') && typeof hlStore.deleteIndex === 'function') {
              hlStore.deleteIndex('by_timestamp');
            }
          }
          if (!db.objectStoreNames.contains(STORES.bookmarks)) {
            const bmStore = db.createObjectStore(STORES.bookmarks, { keyPath: ['bookId', 'id'] });
            bmStore.createIndex('by_bookId', 'bookId', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORES.covers)) {
            db.createObjectStore(STORES.covers, { keyPath: 'bookId' });
          }
          if (!db.objectStoreNames.contains(STORES.files)) {
            db.createObjectStore(STORES.files, { keyPath: 'bookId' });
          }

          if (upgradeTx && db.objectStoreNames.contains(STORES.kv)) {
            const kvStore = upgradeTx.objectStore(STORES.kv);
            for (const key of LEGACY_KV_KEYS) {
              kvStore.delete(key);
            }
          }
        };

        request.onsuccess = (e) => {
          clearBlockedTimer();
          const db = e.target.result;
          if (timedOut) {
            try { db.close(); } catch (_closeErr) { /* ignore late close error */ }
            return;
          }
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
              timedOut = true;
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

    async _kvGet(db, key) {
      if (!db.objectStoreNames.contains(STORES.kv)) return undefined;
      const tx = db.transaction(STORES.kv, 'readonly');
      const rec = await _reqToPromise(tx.objectStore(STORES.kv).get(key));
      return rec ? rec.value : undefined;
    },

    async _runReadWriteTx(storeNames, label, fn) {
      const db = await this.connect();
      const tx = db.transaction(storeNames, 'readwrite');
      const done = _txDone(tx, label);
      done.catch(() => {});
      try {
        const result = await fn(tx);
        await done;
        return result;
      } catch (err) {
        try {
          if (typeof tx.abort === 'function') tx.abort();
        } catch (abortErr) {
          console.warn('[Storage] tx.abort failed:', label, abortErr);
        }
        throw err;
      }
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
      let ch = this._ensureSyncChannel();
      if (!ch) return;
      const payload = { ...message, ts: Date.now() };
      try {
        ch.postMessage(payload);
      } catch (err) {
        if (err && (err.name === 'InvalidStateError' || /closed/i.test(String(err.message || '')))) {
          this._syncChannel = null;
          ch = this._ensureSyncChannel();
          if (ch) {
            try {
              ch.postMessage(payload);
              return;
            } catch (retryErr) {
              console.warn('[Storage] BroadcastChannel retry failed:', retryErr);
              return;
            }
          }
        }
        console.warn('[Storage] BroadcastChannel postMessage failed:', err);
      }
    },

    subscribeSync(callback, opts = null) {
      if (typeof callback !== 'function') return () => {};
      const signal = opts && opts.signal;
      if (signal && signal.aborted) return () => {};
      this._ensureSyncChannel();
      this._syncListeners.add(callback);
      const off = () => {
        this._syncListeners.delete(callback);
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', off);
        }
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', off, { once: true });
      }
      return off;
    },

    subscribeBookDeletion(callback, opts = null) {
      if (typeof callback !== 'function') return () => {};
      return this.subscribeSync((msg) => {
        if (!msg) return;
        if (msg.type === 'book-deleted' && msg.bookId) {
          callback(msg.bookId);
        } else if (msg.type === 'shelf' && msg.cleared === true) {
          callback('*');
        }
      }, opts);
    },

    notifyTimerReleased(bookId) {
      if (!bookId) return;
      this._broadcast({ type: 'timer-released', bookId });
    },

    // ── Preferences ──────────────────────────────────────────────────────────

    async savePreferences(prefs) {
      if (!this._isRecord(prefs)) return;
      const updated = await this._runReadWriteTx(STORES.kv, 'savePreferences', async (tx) => {
        const store = tx.objectStore(STORES.kv);
        const existing = await _reqToPromise(store.get('preferences'));
        const current = this._isRecord(existing?.value) ? { ...existing.value } : {};
        const schema = typeof Utils !== 'undefined' ? Utils.PREF_SCHEMA : null;
        if (schema) {
          for (const [key, val] of Object.entries(prefs)) {
            if (Object.prototype.hasOwnProperty.call(schema, key)) {
              current[key] = schema[key].sanitize(val);
            }
          }
        } else {
          Object.assign(current, prefs);
        }
        store.put({ key: 'preferences', value: current });
        return current;
      });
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
      const updated = await this._runReadWriteTx(STORES.books, `addRecentBook:${bookId}`, async (tx) => {
        const store = tx.objectStore(STORES.books);
        const existing = await _reqToPromise(store.get(bookId));
        const base = this._normalizeBookRecord(existing, bookId) || this._createDefaultBookRecord(bookId);

        const defaultTitle = book.filename ? book.filename.replace(/\.epub$/i, '') : '';
        let nextTitle = book.title || base.title || '未知书名';
        if (existing?.title && existing.title !== '未知书名' && defaultTitle && book.title === defaultTitle && existing.title !== book.title) {
          nextTitle = existing.title;
        }

        const nextAuthor = (book.author !== undefined && book.author !== '') ? book.author : (base.author || '');
        const nextRec = {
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

        store.put(nextRec);
        return nextRec;
      });
      this._broadcast({ type: 'shelf', bookId });
      return updated;
    },

    async getShelfSnapshot() {
      await this._ensurePendingFlushesReplayed();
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

    // ── Book Meta (pos, time, speed, epoch) ──────────────────────────────────

    async getBookMeta(bookId) {
      if (!bookId) return null;
      await this._ensurePendingFlushesReplayed();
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

    async getBookOpenBundle(bookId) {
      if (!bookId) return { meta: null, prefs: { ...DEFAULT_PREFERENCES }, highlights: [], bookmarks: [] };
      await this._ensurePendingFlushesReplayed();
      const db = await this.connect();
      const tx = db.transaction([STORES.books, STORES.kv, STORES.highlights, STORES.bookmarks], 'readonly');
      const [rawBook, rawPrefs, rawHl, rawBm] = await Promise.all([
        _reqToPromise(tx.objectStore(STORES.books).get(bookId)),
        _reqToPromise(tx.objectStore(STORES.kv).get('preferences')),
        _reqToPromise(tx.objectStore(STORES.highlights).index('by_bookId').getAll(bookId)),
        _reqToPromise(tx.objectStore(STORES.bookmarks).index('by_bookId').getAll(bookId))
      ]);
      const meta = rawBook ? this._normalizeBookRecord(rawBook, bookId) : null;
      const prefsVal = (rawPrefs && this._isRecord(rawPrefs.value)) ? rawPrefs.value : (this._isRecord(rawPrefs) ? rawPrefs : {});
      const prefs = { ...DEFAULT_PREFERENCES, ...prefsVal };
      const highlights = (Array.isArray(rawHl) ? rawHl : [])
        .map((r) => this._normalizeRecordWithKey(r, bookId))
        .filter(Boolean)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      const bookmarks = (Array.isArray(rawBm) ? rawBm : [])
        .map((r) => this._normalizeRecordWithKey(r, bookId))
        .filter(Boolean)
        .sort((a, b) => (Number(a.progress) || 0) - (Number(b.progress) || 0));
      return { meta, prefs, highlights, bookmarks };
    },

    async recordBookOpened(bookId, identityPatch = null, expectedEpoch = undefined) {
      if (!bookId) return null;
      const updated = await this._runReadWriteTx([STORES.books], `recordBookOpened:${bookId}`, async (tx) => {
        const booksStore = tx.objectStore(STORES.books);
        const raw = await _reqToPromise(booksStore.get(bookId));
        const existing = this._normalizeBookRecord(raw, bookId);
        if (expectedEpoch !== undefined) {
          if (!existing || existing.epoch !== expectedEpoch) return undefined;
        }
        const current = existing || this._createDefaultBookRecord(bookId);
        current.lastOpened = Date.now();
        if (this._isRecord(identityPatch)) {
          if (typeof identityPatch.title === 'string' && identityPatch.title.trim()) {
            current.title = identityPatch.title.trim();
          }
          if (typeof identityPatch.author === 'string') {
            current.author = identityPatch.author.trim();
          }
          if (typeof identityPatch.filename === 'string' && identityPatch.filename.trim()) {
            current.filename = identityPatch.filename.trim();
          }
          if (identityPatch.writingMode === 'vertical-rl' || identityPatch.writingMode === 'horizontal-tb') {
            current.writingMode = identityPatch.writingMode;
          }
        }
        booksStore.put(current);
        return current;
      });
      if (updated) this._broadcast({ type: 'shelf', bookId });
      return updated;
    },

    _isStalePositionWrite(current, observedAt) {
      const pos = current && current.pos;
      if (!pos || !Number.isFinite(observedAt)) return false;
      const storedObservedAt = Number(pos.observedAt);
      if (Number.isFinite(storedObservedAt)) return storedObservedAt > observedAt;
      const storedAt = Number(pos.timestamp);
      return Number.isFinite(storedAt) && storedAt > observedAt;
    },

    async savePosition(bookId, anchor, percentage = null, observedAt = undefined, expectedEpoch = undefined) {
      if (!bookId) return undefined;
      return this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        if (this._isStalePositionWrite(current, observedAt)) return false;
        current.pos = {
          anchor,
          percentage: Number.isFinite(percentage) ? Math.min(100, Math.max(0, percentage)) : null,
          timestamp: Date.now()
        };
        if (Number.isFinite(observedAt)) current.pos.observedAt = observedAt;
        return current;
      });
    },

    // ── Reading Time & Speed ─────────────────────────────────────────────────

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

    _sanitizeSpeedSamples(rawSamples) {
      return typeof Utils !== 'undefined' && typeof Utils.sanitizeSpeedSamples === 'function'
        ? Utils.sanitizeSpeedSamples(rawSamples)
        : [];
    },

    _applySpeedSampleToRecord(currentSpeed, speedSample) {
      if (!speedSample || !this._isRecord(speedSample)) return null;
      let next = null;
      const incomingList = Array.isArray(speedSample.samples)
        ? speedSample.samples
        : (Number.isFinite(speedSample.units) && Number.isFinite(speedSample.seconds)
          ? [{ units: speedSample.units, seconds: speedSample.seconds }]
          : null);
      if (incomingList && incomingList.length > 0) {
        const validIncoming = this._sanitizeSpeedSamples(incomingList);
        if (validIncoming.length > 0) {
          const prevSamples = this._sanitizeSpeedSamples(currentSpeed.samples);
          next = {
            ...(next || currentSpeed),
            samples: this._sanitizeSpeedSamples(prevSamples.concat(validIncoming))
          };
        }
      }
      if (
        Number.isFinite(speedSample.sampledSeconds) && speedSample.sampledSeconds > 0 &&
        Number.isFinite(speedSample.sampledProgress) && speedSample.sampledProgress > 0
      ) {
        const base = next || currentSpeed;
        next = {
          ...base,
          sampledSeconds: (Number.isFinite(base.sampledSeconds) ? base.sampledSeconds : 0) + speedSample.sampledSeconds,
          sampledProgress: (Number.isFinite(base.sampledProgress) ? base.sampledProgress : 0) + speedSample.sampledProgress
        };
      }
      return next;
    },

    async saveReadingSpeed(bookId, speedPatch, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(speedPatch)) return;
      await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        const s = current.speed || this._createDefaultSpeed();
        const nextUnits = Array.isArray(speedPatch.chapterUnits)
          ? speedPatch.chapterUnits
          : (Array.isArray(s.chapterUnits) ? s.chapterUnits : undefined);
        const nextSamples = Array.isArray(speedPatch.samples)
          ? this._sanitizeSpeedSamples(speedPatch.samples)
          : (Array.isArray(s.samples) ? this._sanitizeSpeedSamples(s.samples) : undefined);
        current.speed = {
          sampledSeconds:     speedPatch.sampledSeconds     ?? s.sampledSeconds,
          sampledProgress:    speedPatch.sampledProgress    ?? s.sampledProgress,
          contentUnitCount:   speedPatch.contentUnitCount   ?? s.contentUnitCount,
          contentUnitVersion: speedPatch.contentUnitVersion ?? s.contentUnitVersion,
          ...(nextUnits ? { chapterUnits: nextUnits } : {}),
          ...(nextSamples && nextSamples.length > 0 ? { samples: nextSamples } : {})
        };
        return current;
      });
    },

    async addReadingSpeedSample(bookId, sampledSeconds, sampledProgress, expectedEpoch = undefined) {
      if (!bookId) return undefined;
      if (this._isRecord(sampledSeconds)) {
        const sampleObj = sampledSeconds;
        const epochArg = sampledProgress;
        const updated = await this._mutateBookRecord(bookId, epochArg, (current) => {
          const s = current.speed || this._createDefaultSpeed();
          const next = this._applySpeedSampleToRecord(s, sampleObj);
          if (!next) return false;
          current.speed = next;
          return current;
        });
        return updated ? updated.speed : undefined;
      }
      if (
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

    async flushSessionBundle(bookId, bundle = {}, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(bundle)) return undefined;
      const items = Array.isArray(bundle.items) && bundle.items.length > 0
        ? bundle.items
        : [{
          token: typeof bundle.flushToken === 'string' ? bundle.flushToken : null,
          pos: bundle.pos,
          readingSeconds: bundle.readingSeconds,
          speedSample: bundle.speedSample,
          speedPatch: bundle.speedPatch
        }];
      const createIfMissing = !bundle._noCreateIfMissing;
      let didMutate = false;
      const updated = await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        const appliedTokens = Array.isArray(current._appliedFlushTokens)
          ? current._appliedFlushTokens.slice(-PENDING_FLUSH_MAX_TOKENS)
          : [];
        const appliedSet = new Set(appliedTokens);

        for (const item of items) {
          if (!this._isRecord(item)) continue;
          const token = typeof item.token === 'string' && item.token ? item.token : null;
          const alreadyApplied = Boolean(token && appliedSet.has(token));

          const { pos, readingSeconds, speedSample, speedPatch } = item;
          const anchor = pos && (pos.anchor || pos.cfi);
          let itemAppliedPos = false;
          if (!alreadyApplied && pos && typeof anchor === 'string' && anchor && !this._isStalePositionWrite(current, pos.observedAt)) {
            current.pos = {
              anchor,
              percentage: Number.isFinite(pos.percentage) ? Math.min(100, Math.max(0, pos.percentage)) : null,
              timestamp: Date.now()
            };
            if (Number.isFinite(pos.observedAt)) current.pos.observedAt = pos.observedAt;
            itemAppliedPos = true;
            didMutate = true;
          }

          let itemAppliedDelta = false;
          if (!alreadyApplied) {
            if (Number.isFinite(readingSeconds) && readingSeconds > 0) {
              const delta = Math.floor(readingSeconds);
              if (delta > 0) {
                current.time = (Number.isFinite(current.time) ? current.time : 0) + delta;
                itemAppliedDelta = true;
                didMutate = true;
              }
            }

            const currentSpeed = current.speed || this._createDefaultSpeed();
            const appliedSpeed = this._applySpeedSampleToRecord(currentSpeed, speedSample);
            if (appliedSpeed) {
              current.speed = appliedSpeed;
              itemAppliedDelta = true;
              didMutate = true;
            }
            if (speedPatch && this._isRecord(speedPatch)) {
              const baseSpeed = current.speed || currentSpeed;
              const nextUnits = Array.isArray(speedPatch.chapterUnits)
                ? speedPatch.chapterUnits
                : (Array.isArray(baseSpeed.chapterUnits) ? baseSpeed.chapterUnits : undefined);
              const nextSamples = Array.isArray(speedPatch.samples)
                ? this._sanitizeSpeedSamples(speedPatch.samples)
                : (Array.isArray(baseSpeed.samples) ? this._sanitizeSpeedSamples(baseSpeed.samples) : undefined);
              current.speed = {
                sampledSeconds:     speedPatch.sampledSeconds     ?? baseSpeed.sampledSeconds,
                sampledProgress:    speedPatch.sampledProgress    ?? baseSpeed.sampledProgress,
                contentUnitCount:   speedPatch.contentUnitCount   ?? baseSpeed.contentUnitCount,
                contentUnitVersion: speedPatch.contentUnitVersion ?? baseSpeed.contentUnitVersion,
                ...(nextUnits ? { chapterUnits: nextUnits } : {}),
                ...(nextSamples && nextSamples.length > 0 ? { samples: nextSamples } : {})
              };
              itemAppliedDelta = true;
              didMutate = true;
            }

            if (token && (itemAppliedDelta || itemAppliedPos)) {
              appliedSet.add(token);
              appliedTokens.push(token);
            }
          }

          if (itemAppliedPos || itemAppliedDelta) {
            current.lastOpened = Date.now();
          }
        }

        if (appliedTokens.length > 0) {
          current._appliedFlushTokens = appliedTokens.slice(-PENDING_FLUSH_MAX_TOKENS);
        }
        return didMutate ? current : false;
      }, createIfMissing);
      if (updated && didMutate) {
        this._broadcast({ type: 'shelf', bookId });
      }
      return updated;
    },

    _pendingFlushSeq: 0,
    _pendingReplayPromise: null,

    _pendingFlushKey(bookId) {
      return PENDING_FLUSH_KEY_PREFIX + bookId;
    },

    _listPendingFlushKeys() {
      if (typeof localStorage === 'undefined') return [];
      const keys = [];
      try {
        const len = Number(localStorage.length) || 0;
        if (typeof localStorage.key === 'function') {
          for (let i = 0; i < len; i++) {
            const k = localStorage.key(i);
            if (typeof k === 'string' && k.startsWith(PENDING_FLUSH_KEY_PREFIX)) keys.push(k);
          }
        } else {
          for (const k of Object.keys(localStorage)) {
            if (k.startsWith(PENDING_FLUSH_KEY_PREFIX)) keys.push(k);
          }
        }
      } catch (_err) { /* ignore */ }
      return keys;
    },

    hasPendingFlushes() {
      if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return false;
      try {
        if (localStorage.getItem(LEGACY_PENDING_FLUSH_KEY)) return true;
        return this._listPendingFlushKeys().length > 0;
      } catch (_err) {
        return false;
      }
    },

    async _ensurePendingFlushesReplayed() {
      if (!this.hasPendingFlushes()) return;
      if (!this._pendingReplayPromise) {
        this._pendingReplayPromise = this.replayPendingFlushes()
          .catch((err) => {
            console.warn('[Storage] auto replayPendingFlushes failed:', err);
          })
          .finally(() => {
            this._pendingReplayPromise = null;
          });
      }
      await this._pendingReplayPromise;
    },

    /**
     * 按 bookId 独立键写入关页挂起数据（消除跨书多标签单键 JSON Map Lost Update），
     * 同书多次挂起单条聚合：累加 readingSeconds、合并 speedSample、保留更新的 pos。
     */
    savePendingFlushSync(bookId, bundle = {}, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(bundle)) return null;
      if (typeof localStorage === 'undefined' || typeof localStorage.setItem !== 'function') return null;
      const key = this._pendingFlushKey(bookId);
      try {
        let prev = null;
        const raw = typeof localStorage.getItem === 'function' ? localStorage.getItem(key) : null;
        if (raw) {
          const parsed = JSON.parse(raw);
          if (this._isRecord(parsed)) prev = parsed;
        }
        const sameEpoch = Boolean(prev && prev.expectedEpoch === expectedEpoch);
        const token = `${Date.now()}_${++this._pendingFlushSeq}_${Math.random().toString(36).slice(2, 6)}`;
        const prevItem = sameEpoch && this._isRecord(prev.item) ? prev.item : null;

        let mergedPos = prevItem?.pos || null;
        if (this._isRecord(bundle.pos) && (bundle.pos.anchor || bundle.pos.cfi)) {
          const prevObs = Number(mergedPos?.observedAt ?? mergedPos?.timestamp ?? 0);
          const nextObs = Number(bundle.pos.observedAt ?? bundle.pos.timestamp ?? 0);
          if (!mergedPos || nextObs >= prevObs) mergedPos = bundle.pos;
        }
        const prevSec = Number.isFinite(prevItem?.readingSeconds) ? prevItem.readingSeconds : 0;
        const addSec = Number.isFinite(bundle.readingSeconds) && bundle.readingSeconds > 0 ? Math.floor(bundle.readingSeconds) : 0;

        let mergedSpeedSample = null;
        const samples = [];
        const pushSpeed = (sp) => {
          if (!this._isRecord(sp)) return;
          if (Array.isArray(sp.samples)) samples.push(...sp.samples);
          else if (Number.isFinite(sp.units) && Number.isFinite(sp.seconds)) samples.push({ units: sp.units, seconds: sp.seconds });
        };
        pushSpeed(prevItem?.speedSample);
        pushSpeed(bundle.speedSample);
        const prevLegacySec = Number.isFinite(prevItem?.speedSample?.sampledSeconds) ? prevItem.speedSample.sampledSeconds : 0;
        const addLegacySec = Number.isFinite(bundle.speedSample?.sampledSeconds) ? bundle.speedSample.sampledSeconds : 0;
        const prevLegacyProg = Number.isFinite(prevItem?.speedSample?.sampledProgress) ? prevItem.speedSample.sampledProgress : 0;
        const addLegacyProg = Number.isFinite(bundle.speedSample?.sampledProgress) ? bundle.speedSample.sampledProgress : 0;
        const cleanSamples = this._sanitizeSpeedSamples(samples);
        if (cleanSamples.length > 0 || (prevLegacySec + addLegacySec > 0 && prevLegacyProg + addLegacyProg > 0)) {
          mergedSpeedSample = {
            ...(cleanSamples.length > 0 ? { samples: cleanSamples } : {}),
            ...(prevLegacySec + addLegacySec > 0 ? { sampledSeconds: prevLegacySec + addLegacySec, sampledProgress: prevLegacyProg + addLegacyProg } : {})
          };
        }

        const mergedSpeedPatch = this._isRecord(bundle.speedPatch)
          ? { ...(this._isRecord(prevItem?.speedPatch) ? prevItem.speedPatch : {}), ...bundle.speedPatch }
          : (prevItem?.speedPatch || null);

        const record = {
          bookId,
          expectedEpoch,
          token,
          savedAt: Date.now(),
          item: {
            token,
            pos: mergedPos,
            readingSeconds: prevSec + addSec,
            speedSample: mergedSpeedSample,
            speedPatch: mergedSpeedPatch
          }
        };
        localStorage.setItem(key, JSON.stringify(record));
        return token;
      } catch (_err) {
        return null;
      }
    },

    clearPendingFlushSync(bookId, expectedToken = null) {
      if (!bookId || typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return false;
      const key = this._pendingFlushKey(bookId);
      try {
        const raw = localStorage.getItem(key);
        if (!raw) return false;
        const entry = JSON.parse(raw);
        if (!this._isRecord(entry)) {
          localStorage.removeItem?.(key);
          return false;
        }
        if (expectedToken !== null && entry.token && entry.token !== expectedToken) {
          return false;
        }
        localStorage.removeItem?.(key);
        return true;
      } catch (_err) {
        return false;
      }
    },

    _clearAllPendingFlushesSync() {
      if (typeof localStorage === 'undefined' || typeof localStorage.removeItem !== 'function') return;
      try {
        localStorage.removeItem(LEGACY_PENDING_FLUSH_KEY);
        for (const k of this._listPendingFlushKeys()) {
          localStorage.removeItem(k);
        }
      } catch (_err) { /* ignore storage cleanup error */ }
    },

    async replayPendingFlushes() {
      if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') {
        return { replayed: 0, failed: 0 };
      }
      const runReplay = async () => {
        let replayed = 0;
        let failed = 0;

        // 1) 兼容迁移并清理历史单键 epub_reader_pending_flush_v1
        try {
          const legacyRaw = localStorage.getItem(LEGACY_PENDING_FLUSH_KEY);
          if (legacyRaw) {
            const legacyMap = JSON.parse(legacyRaw);
            localStorage.removeItem?.(LEGACY_PENDING_FLUSH_KEY);
            if (this._isRecord(legacyMap)) {
              for (const [bookId, entry] of Object.entries(legacyMap)) {
                const items = Array.isArray(entry?.items) ? entry.items : (this._isRecord(entry?.bundle) ? [{ ...entry.bundle, token: entry.token || null }] : []);
                if (!items.length) continue;
                try {
                  await this.flushSessionBundle(bookId, { items, _noCreateIfMissing: true }, entry.expectedEpoch);
                  replayed++;
                } catch (err) {
                  console.warn('[Storage] replay legacy pending flush failed for', bookId, err);
                  failed++;
                }
              }
            }
          }
        } catch (_legacyErr) {
          try { localStorage.removeItem?.(LEGACY_PENDING_FLUSH_KEY); } catch (_r) { /* ignore */ }
        }

        // 2) 回放独立键 epub_pf_<bookId>
        for (const key of this._listPendingFlushKeys()) {
          const bookId = key.slice(PENDING_FLUSH_KEY_PREFIX.length);
          let entry = null;
          try {
            const raw = localStorage.getItem(key);
            if (!raw) continue;
            entry = JSON.parse(raw);
          } catch (_parseErr) {
            try { localStorage.removeItem?.(key); } catch (_r) { /* ignore */ }
            continue;
          }
          if (!this._isRecord(entry) || !this._isRecord(entry.item)) {
            this.clearPendingFlushSync(bookId);
            continue;
          }
          try {
            await this.flushSessionBundle(
              bookId,
              { items: [entry.item], _noCreateIfMissing: true },
              entry.expectedEpoch
            );
            this.clearPendingFlushSync(bookId, entry.token ?? null);
            replayed++;
          } catch (err) {
            console.warn('[Storage] replayPendingFlushes failed for', bookId, err);
            failed++;
          }
        }
        return { replayed, failed };
      };

      if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
        return navigator.locks.request('epub-replay-pending-flushes', runReplay);
      }
      return runReplay();
    },

    // ── Highlights ───────────────────────────────────────────────────────────

    _normalizeRecordWithKey(item, bookId) {
      if (!this._isRecord(item)) return null;
      const key = typeof item.id === 'string' && item.id.trim()
        ? item.id.trim()
        : (typeof item.cfi === 'string' && item.cfi.trim() ? item.cfi.trim() : '');
      if (!key) return null;
      const clean = { ...item, bookId, id: key };
      delete clean.cfi;
      return clean;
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

    async updateHighlights(bookId, mutator, expectedEpoch = undefined) {
      return this._updateBookChildRecords(STORES.highlights, bookId, mutator, expectedEpoch, 'highlights');
    },

    async putHighlight(bookId, item, expectedEpoch = undefined) {
      return this._putBookChildRecord(STORES.highlights, bookId, item, expectedEpoch, 'highlights');
    },

    async deleteHighlight(bookId, id, expectedEpoch = undefined) {
      return this._deleteBookChildRecord(STORES.highlights, bookId, id, expectedEpoch, 'highlights');
    },

    async replaceHighlightId(bookId, oldId, nextItem, expectedEpoch = undefined) {
      if (!bookId || !oldId || !this._isRecord(nextItem)) return undefined;
      const norm = this._normalizeRecordWithKey(nextItem, bookId);
      if (!norm) return undefined;
      return this._enqueueChildWrite(STORES.highlights, bookId, async () => {
        const stores = expectedEpoch !== undefined ? [STORES.books, STORES.highlights] : [STORES.highlights];
        const ok = await this._runReadWriteTx(stores, `replaceChild:${STORES.highlights}:${bookId}`, async (tx) => {
          if (expectedEpoch !== undefined) {
            const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
            if (!book || book.epoch !== expectedEpoch) return false;
          }
          const store = tx.objectStore(STORES.highlights);
          if (oldId !== norm.id) store.delete([bookId, oldId]);
          store.put(norm);
          return true;
        });
        if (!ok) return undefined;
        this._broadcast({ type: 'highlights', bookId });
        return norm;
      });
    },

    async getAllHighlights() {
      const db = await this.connect();
      const tx = db.transaction(STORES.highlights, 'readonly');
      const rows = await _reqToPromise(tx.objectStore(STORES.highlights).getAll());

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

    async updateBookmarks(bookId, mutator, expectedEpoch = undefined) {
      return this._updateBookChildRecords(STORES.bookmarks, bookId, mutator, expectedEpoch, 'bookmarks');
    },

    async putBookmark(bookId, item, expectedEpoch = undefined) {
      return this._putBookChildRecord(STORES.bookmarks, bookId, item, expectedEpoch, 'bookmarks');
    },

    async deleteBookmark(bookId, id, expectedEpoch = undefined) {
      return this._deleteBookChildRecord(STORES.bookmarks, bookId, id, expectedEpoch, 'bookmarks');
    },

    // ── Covers ───────────────────────────────────────────────────────────────

    async saveCover(bookId, blob, expectedEpoch = undefined) {
      if (!bookId || !blob) return;
      const stores = expectedEpoch !== undefined ? [STORES.books, STORES.covers] : [STORES.covers];
      const saved = await this._runReadWriteTx(stores, `saveCover:${bookId}`, async (tx) => {
        if (expectedEpoch !== undefined) {
          const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
          if (!book || book.epoch !== expectedEpoch) return false;
        }
        tx.objectStore(STORES.covers).put({ bookId, blob });
        return true;
      });
      if (saved) this._broadcast({ type: 'cover', bookId });
    },

    async getCover(bookId) {
      if (!bookId) return null;
      const db = await this.connect();
      const tx = db.transaction(STORES.covers, 'readonly');
      const rec = await _reqToPromise(tx.objectStore(STORES.covers).get(bookId));
      return rec ? rec.blob : null;
    },

    // ── Files & Import & LRU ─────────────────────────────────────────────────

    async _readPrefixBytes(data, maxBytes) {
      if (!data) return null;
      if (typeof data.slice === 'function') {
        const sliced = data.slice(0, maxBytes);
        if (typeof sliced.arrayBuffer === 'function') return new Uint8Array(await sliced.arrayBuffer());
        if (sliced instanceof ArrayBuffer) return new Uint8Array(sliced);
        if (ArrayBuffer.isView(sliced)) return new Uint8Array(sliced.buffer, sliced.byteOffset, sliced.byteLength);
      }
      if (typeof data.arrayBuffer === 'function') return new Uint8Array((await data.arrayBuffer()).slice(0, maxBytes));
      if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0, maxBytes));
      if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, maxBytes));
      return null;
    },

    async _hasContainerXmlInZip(file) {
      if (typeof EpubZip !== 'undefined' && typeof EpubZip.validateEpubContainer === 'function') {
        return EpubZip.validateEpubContainer(file);
      }
      return false;
    },

    _normalizeFileToBlob(file) {
      if (typeof Blob !== 'undefined' && file instanceof Blob) {
        return file;
      }
      if ((file instanceof ArrayBuffer || ArrayBuffer.isView(file)) && typeof Blob !== 'undefined') {
        return new Blob([file], { type: 'application/epub+zip' });
      }
      return file;
    },

    async importBookFile(file, options = {}) {
      if (!file) throw new Error('No file provided');
      const rawSize = Number.isFinite(file.size)
        ? file.size
        : (Number.isFinite(file.byteLength) ? file.byteLength : 0);
      if (rawSize === 0) throw new Error('Invalid EPUB archive');

      const storedBlob = this._normalizeFileToBlob(file);

      const headerBytes = await this._readPrefixBytes(storedBlob, 4);
      if (!headerBytes || headerBytes.length < 4 ||
          headerBytes[0] !== 0x50 || headerBytes[1] !== 0x4b ||
          headerBytes[2] !== 0x03 || headerBytes[3] !== 0x04) {
        throw new Error('Invalid EPUB archive');
      }

      const hasContainer = await this._hasContainerXmlInZip(storedBlob);
      if (!hasContainer) {
        throw new Error('Invalid EPUB archive: missing META-INF/container.xml');
      }

      const contentHash = await this.computeContentHash(storedBlob);
      const fallbackBookId = await this.generateBookId(file.name || '', storedBlob);
      const filename = file.name || '';
      const fileSize = Number.isFinite(storedBlob?.size) && storedBlob.size >= 0
        ? Math.floor(storedBlob.size)
        : Math.max(0, Math.floor(rawSize));
      const now = Date.now();

      let bookId = fallbackBookId;
      let restoredEvicted = false;
      await this._runReadWriteTx([STORES.files, STORES.books], `importBookFile:${fallbackBookId}`, async (tx) => {
        const filesStore = tx.objectStore(STORES.files);
        const booksStore = tx.objectStore(STORES.books);

        // 单事务内完成 contentHash 去重查询与写入，消除跨事务 TOCTOU 并发重导竞态
        let existing = null;
        if (contentHash && typeof booksStore.index === 'function') {
          try {
            const matches = await _reqToPromise(booksStore.index('by_contentHash').getAll(contentHash));
            const list = (Array.isArray(matches) ? matches : [])
              .map((r) => this._normalizeBookRecord(r, r?.id))
              .filter(Boolean);
            if (list.length > 0) {
              list.sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
              existing = list[0];
              bookId = existing.id;
            }
          } catch (_idxErr) { /* fallback to fallbackBookId */ }
        }
        if (!existing) {
          existing = await _reqToPromise(booksStore.get(bookId));
        }

        filesStore.put({ bookId, filename, blob: storedBlob, size: fileSize, timestamp: now });

        if (existing && existing.hasFile === false) {
          restoredEvicted = true;
        }
        const base = this._normalizeBookRecord(existing, bookId) || this._createDefaultBookRecord(bookId);
        const defaultTitle = filename.replace(/\.epub$/i, '') || '未知书名';
        const title = (existing?.title && existing.title !== '未知书名') ? existing.title : defaultTitle;

        booksStore.put({
          ...base,
          id: bookId,
          title,
          author: base.author || '',
          filename,
          fileSize,
          ...(contentHash ? { contentHash } : {}),
          lastOpened: now,
          hasFile: true,
          fileTs: now,
          // LRU 淘汰后重导保留旧 epoch；全新或删除后重导生成新 epoch
          epoch: existing?.epoch || _newEpoch()
        });
      });

      if (!options?.skipLRU) {
        await this.enforceFileLRU(options?.lruOptions ?? null);
      }
      this._broadcast({ type: 'shelf', bookId });
      return { bookId, filename, fileData: storedBlob, restoredEvicted };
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
        const protectedIds = [];
        if (options.pinFirst && imported[0]?.bookId) {
          protectedIds.push(imported[0].bookId);
        }
        if (Array.isArray(options.pinBookIds)) {
          for (const id of options.pinBookIds) {
            if (id) protectedIds.push(id);
          }
        }
        try {
          const lruArg = Number.isFinite(options.maxCachedFiles) ? options.maxCachedFiles : (options.lruOptions ?? null);
          await this.enforceFileLRU(lruArg, protectedIds.length > 0 ? protectedIds : null);
        } catch (err) {
          console.warn('[Storage] enforceFileLRU after batch import failed:', err);
        }
      }

      return { imported, failed, invalidCount };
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

    /**
     * LRU 只扫描 books 表（绝不触碰 files 大表二进制 Blob），
     * 驱逐时仅删除 files 记录并置 books.hasFile = false，保留进度/标注/书签/封面。
     */
    async enforceFileLRU(limitOrOptions = null, protectedBookIds = null) {
      const isCountOnly = typeof limitOrOptions === 'number' && Number.isFinite(limitOrOptions);
      const opts = (!isCountOnly && this._isRecord(limitOrOptions)) ? limitOrOptions : {};
      const maxCount = isCountOnly
        ? Math.max(0, Math.floor(limitOrOptions))
        : (Number.isFinite(opts.maxCount) ? Math.max(0, Math.floor(opts.maxCount)) : DEFAULT_FILE_LRU_MAX_COUNT);
      const minCount = isCountOnly
        ? maxCount
        : (Number.isFinite(opts.minCount) ? Math.max(0, Math.floor(opts.minCount)) : DEFAULT_FILE_LRU_MIN_COUNT);
      const maxBytes = isCountOnly
        ? Infinity
        : (Number.isFinite(opts.maxBytes) ? Math.max(0, opts.maxBytes) : DEFAULT_FILE_LRU_MAX_BYTES);
      const effectiveProtected = protectedBookIds ?? opts.protectedBookIds ?? null;

      const evictedIds = await this._runReadWriteTx([STORES.books, STORES.files], 'enforceFileLRU', async (tx) => {
        const booksStore = tx.objectStore(STORES.books);
        const filesStore = tx.objectStore(STORES.files);
        const allBooks = await _reqToPromise(booksStore.getAll());
        const cached = (Array.isArray(allBooks) ? allBooks : [])
          .filter((b) => b && b.id && b.hasFile === true);

        if (cached.length <= minCount && cached.length <= maxCount) {
          return [];
        }

        const protectedSet = effectiveProtected
          ? new Set(Array.isArray(effectiveProtected) || effectiveProtected instanceof Set ? effectiveProtected : [effectiveProtected])
          : null;
        const pinned = protectedSet ? cached.filter((b) => protectedSet.has(b.id)) : [];
        const unpinned = protectedSet ? cached.filter((b) => !protectedSet.has(b.id)) : cached;

        unpinned.sort((a, b) => {
          const aTs = Math.max(Number(a.fileTs) || 0, Number(a.lastOpened) || 0);
          const bTs = Math.max(Number(b.fileTs) || 0, Number(b.lastOpened) || 0);
          return bTs - aTs;
        });

        let toEvict = [];
        if (isCountOnly) {
          const keepUnpinned = Math.max(0, maxCount - pinned.length);
          toEvict = unpinned.slice(keepUnpinned);
        } else {
          let keptCount = pinned.length;
          let keptBytes = pinned.reduce((sum, b) => sum + (Number.isFinite(b.fileSize) && b.fileSize > 0 ? b.fileSize : 0), 0);
          let budgetExceeded = false;
          for (const item of unpinned) {
            const itemSize = Number.isFinite(item.fileSize) && item.fileSize > 0 ? item.fileSize : 0;
            const withinCountCap = keptCount < maxCount;
            const belowMinFloor = keptCount < minCount;
            const withinByteBudget = keptBytes + itemSize <= maxBytes;
            if (!budgetExceeded && withinCountCap && (belowMinFloor || withinByteBudget)) {
              keptCount++;
              keptBytes += itemSize;
            } else {
              budgetExceeded = true;
              toEvict.push(item);
            }
          }
        }

        for (const item of toEvict) {
          filesStore.delete(item.id);
          item.hasFile = false;
          booksStore.put(item);
        }
        return toEvict.map((item) => item.id);
      });

      if (evictedIds.length > 0) {
        this._broadcast({ type: 'shelf', evicted: evictedIds });
      }
      return evictedIds;
    },

    // ── Atomic Delete & Backup ───────────────────────────────────────────────

    async removeBook(bookId) {
      if (!bookId) return;
      this.clearPendingFlushSync(bookId, null);
      const stores = [STORES.books, STORES.highlights, STORES.bookmarks, STORES.covers, STORES.files, STORES.kv];

      await this._runReadWriteTx(stores, `removeBook:${bookId}`, async (tx) => {
        tx.objectStore(STORES.books).delete(bookId);
        tx.objectStore(STORES.covers).delete(bookId);
        tx.objectStore(STORES.files).delete(bookId);
        tx.objectStore(STORES.kv).delete(`struct:${bookId}`);

        await this._deleteByBookIdIndex(tx.objectStore(STORES.highlights), bookId);
        await this._deleteByBookIdIndex(tx.objectStore(STORES.bookmarks), bookId);
      });

      this._broadcast({ type: 'book-deleted', bookId });
      this._broadcast({ type: 'shelf', bookId });
    },

    async removeAllBooks() {
      this._clearAllPendingFlushesSync();
      const stores = [STORES.books, STORES.highlights, STORES.bookmarks, STORES.covers, STORES.files];

      await this._runReadWriteTx([...stores, STORES.kv], 'removeAllBooks', async (tx) => {
        for (const s of stores) {
          tx.objectStore(s).clear();
        }
        const kvStore = tx.objectStore(STORES.kv);
        if (typeof kvStore.getAllKeys === 'function') {
          const keys = await _reqToPromise(kvStore.getAllKeys());
          if (Array.isArray(keys)) {
            for (const k of keys) {
              if (typeof k === 'string' && k.startsWith('struct:')) kvStore.delete(k);
            }
          }
        }
      });
      this._broadcast({ type: 'shelf', cleared: true });
    },

    async generateBookId(filename, data) {
      if (!data) throw new Error('No data provided for bookId generation');
      const chunkBytes = await this._readPrefixBytes(data, 65536);
      if (!chunkBytes) throw new Error('Unsupported data format for generateBookId');

      const enc = new TextEncoder();
      const nameBytes = enc.encode(filename || '');
      const combined = new Uint8Array(nameBytes.length + chunkBytes.byteLength);
      combined.set(nameBytes, 0);
      combined.set(chunkBytes, nameBytes.length);
      const hashBuffer = await crypto.subtle.digest('SHA-256', combined);
      const hex = Array.from(new Uint8Array(hashBuffer))
        .slice(0, 16)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return 'book_' + hex;
    },

    async computeContentHash(data) {
      if (!data) return null;
      const WINDOW = 65536;
      let totalSize = 0;
      let headBytes = null;
      let tailBytes = null;

      if (typeof data.slice === 'function' && Number.isFinite(data.size)) {
        totalSize = Math.max(0, Math.floor(data.size));
        const headSlice = data.slice(0, Math.min(WINDOW, totalSize));
        headBytes = new Uint8Array(await headSlice.arrayBuffer());
        if (totalSize > WINDOW) {
          const tailSlice = data.slice(Math.max(0, totalSize - WINDOW), totalSize);
          tailBytes = new Uint8Array(await tailSlice.arrayBuffer());
        } else {
          tailBytes = new Uint8Array(0);
        }
      } else if (data instanceof ArrayBuffer) {
        totalSize = data.byteLength;
        headBytes = new Uint8Array(data, 0, Math.min(WINDOW, totalSize));
        tailBytes = totalSize > WINDOW
          ? new Uint8Array(data, Math.max(0, totalSize - WINDOW), Math.min(WINDOW, totalSize))
          : new Uint8Array(0);
      } else if (ArrayBuffer.isView(data)) {
        totalSize = data.byteLength;
        const full = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        headBytes = full.subarray(0, Math.min(WINDOW, totalSize));
        tailBytes = totalSize > WINDOW ? full.subarray(Math.max(0, totalSize - WINDOW)) : new Uint8Array(0);
      } else if (typeof data.arrayBuffer === 'function') {
        const ab = await data.arrayBuffer();
        return this.computeContentHash(ab);
      } else {
        return null;
      }

      const sizeBytes = new TextEncoder().encode(`v1:${totalSize}:`);
      const combined = new Uint8Array(sizeBytes.length + headBytes.byteLength + tailBytes.byteLength);
      combined.set(sizeBytes, 0);
      combined.set(headBytes, sizeBytes.length);
      combined.set(tailBytes, sizeBytes.length + headBytes.byteLength);
      const hashBuffer = await crypto.subtle.digest('SHA-256', combined);
      return Array.from(new Uint8Array(hashBuffer))
        .slice(0, 16)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    },

    async findBookByContentHash(contentHash) {
      if (typeof contentHash !== 'string' || !contentHash) return null;
      const db = await this.connect();
      const tx = db.transaction(STORES.books, 'readonly');
      const store = tx.objectStore(STORES.books);
      let matches = [];
      if (store.indexNames && store.indexNames.contains('by_contentHash')) {
        matches = await _reqToPromise(store.index('by_contentHash').getAll(contentHash));
      } else {
        const all = await _reqToPromise(store.getAll());
        matches = (Array.isArray(all) ? all : []).filter((b) => b && b.contentHash === contentHash);
      }
      const list = (Array.isArray(matches) ? matches : [])
        .map((r) => this._normalizeBookRecord(r, r?.id))
        .filter(Boolean);
      if (list.length === 0) return null;
      list.sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
      return list[0];
    },

    // ── Internal Transaction & Normalization Helpers ─────────────────────────

    async _mutateBookRecord(bookId, expectedEpoch, mutator, createIfMissing = true) {
      return this._runReadWriteTx(STORES.books, `mutateBook:${bookId}`, async (tx) => {
        const store = tx.objectStore(STORES.books);
        const raw = await _reqToPromise(store.get(bookId));
        const existing = this._normalizeBookRecord(raw, bookId);

        if (expectedEpoch !== undefined) {
          if (!existing || existing.epoch !== expectedEpoch) return undefined;
        }
        if (!existing && !createIfMissing) return undefined;

        const current = existing || this._createDefaultBookRecord(bookId);
        try {
          const mutated = mutator(current);
          if (mutated === false) return existing || current;
          const updated = mutated || current;
          store.put(updated);
          return updated;
        } catch (err) {
          if (typeof tx.abort === 'function') tx.abort();
          throw err;
        }
      });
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
      const stores = expectedEpoch !== undefined ? [STORES.books, storeName] : [storeName];
      const normalized = await this._runReadWriteTx(stores, `replaceChild:${storeName}:${bookId}`, async (tx) => {
        if (expectedEpoch !== undefined) {
          const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
          if (!book || book.epoch !== expectedEpoch) return undefined;
        }
        const store = tx.objectStore(storeName);
        return await this._deleteByBookIdIndex(store, bookId, () => {
          try {
            const out = [];
            for (const r of records) {
              const norm = this._normalizeRecordWithKey(r, bookId);
              if (norm) {
                store.put(norm);
                out.push(norm);
              }
            }
            return out;
          } catch (err) {
            if (typeof tx.abort === 'function') tx.abort();
            throw err;
          }
        });
      });
      if (normalized !== undefined) this._broadcast({ type: eventType, bookId });
      return normalized;
    },

    _updateBookChildRecords(storeName, bookId, mutator, expectedEpoch, eventType) {
      if (!bookId || typeof mutator !== 'function') return Promise.resolve(undefined);
      return this._enqueueChildWrite(storeName, bookId, async () => {
        const stores = expectedEpoch !== undefined ? [STORES.books, storeName] : [storeName];
        const txRes = await this._runReadWriteTx(stores, `updateChild:${storeName}:${bookId}`, async (tx) => {
          if (expectedEpoch !== undefined) {
            const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
            if (!book || book.epoch !== expectedEpoch) return { skipped: true };
          }

          const store = tx.objectStore(storeName);
          const existingRaw = await _reqToPromise(store.index('by_bookId').getAll(bookId));
          const existing = (Array.isArray(existingRaw) ? existingRaw : [])
            .map((r) => this._normalizeRecordWithKey(r, bookId))
            .filter(Boolean);

          const prevJsonMap = new Map();
          for (const prev of existing) prevJsonMap.set(prev.id, JSON.stringify(prev));
          const mutable = existing.map((r) => ({ ...r }));
          const mutated = mutator(mutable);

          // 异步 mutator：先释放当前只读快照，等待 async 结果后再用新事务原子替换
          if (mutated && typeof mutated.then === 'function') {
            return { asyncMutated: mutated, existing, mutable };
          }

          if (mutated === false) {
            return { cancelled: true, existing };
          }

          const targetList = Array.isArray(mutated) ? mutated : mutable;
          const nextMap = new Map();
          const nextOut = [];
          try {
            for (const r of targetList) {
              const norm = this._normalizeRecordWithKey(r, bookId);
              if (!norm) continue;
              nextMap.set(norm.id, norm);
              nextOut.push(norm);
              const prevJson = prevJsonMap.get(norm.id);
              if (prevJson === undefined || prevJson !== JSON.stringify(norm)) {
                store.put(norm);
              }
            }
            for (const oldId of prevJsonMap.keys()) {
              if (!nextMap.has(oldId)) {
                store.delete([bookId, oldId]);
              }
            }
          } catch (err) {
            if (typeof tx.abort === 'function') tx.abort();
            throw err;
          }
          return { normalized: nextOut };
        });

        if (txRes.skipped) return undefined;
        if (txRes.cancelled) return txRes.existing;
        if (txRes.asyncMutated) {
          const resolved = await txRes.asyncMutated;
          if (resolved === false) return txRes.existing;
          const targetList = Array.isArray(resolved) ? resolved : txRes.mutable;
          return this._replaceBookChildRecordsTx(storeName, bookId, targetList, expectedEpoch, eventType);
        }
        this._broadcast({ type: eventType, bookId });
        return txRes.normalized;
      });
    },

    _putBookChildRecord(storeName, bookId, item, expectedEpoch, eventType) {
      if (!bookId || !this._isRecord(item)) return Promise.resolve(undefined);
      const norm = this._normalizeRecordWithKey(item, bookId);
      if (!norm) return Promise.resolve(undefined);
      return this._enqueueChildWrite(storeName, bookId, async () => {
        const stores = expectedEpoch !== undefined ? [STORES.books, storeName] : [storeName];
        const ok = await this._runReadWriteTx(stores, `putChild:${storeName}:${bookId}`, async (tx) => {
          if (expectedEpoch !== undefined) {
            const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
            if (!book || book.epoch !== expectedEpoch) return false;
          }
          tx.objectStore(storeName).put(norm);
          return true;
        });
        if (!ok) return undefined;
        this._broadcast({ type: eventType, bookId });
        return norm;
      });
    },

    _deleteBookChildRecord(storeName, bookId, id, expectedEpoch, eventType) {
      if (!bookId || typeof id !== 'string' || !id.trim()) return Promise.resolve(false);
      const keyId = id.trim();
      return this._enqueueChildWrite(storeName, bookId, async () => {
        const stores = expectedEpoch !== undefined ? [STORES.books, storeName] : [storeName];
        const ok = await this._runReadWriteTx(stores, `delChild:${storeName}:${bookId}`, async (tx) => {
          if (expectedEpoch !== undefined) {
            const book = await _reqToPromise(tx.objectStore(STORES.books).get(bookId));
            if (!book || book.epoch !== expectedEpoch) return false;
          }
          tx.objectStore(storeName).delete([bookId, keyId]);
          return true;
        });
        if (!ok) return false;
        this._broadcast({ type: eventType, bookId });
        return true;
      });
    },

    _deleteByBookIdIndex(store, bookId, onDone = null) {
      return new Promise((resolve, reject) => {
        const idx = store.index('by_bookId');
        const req = idx.openCursor(bookId);
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) {
            try {
              const res = typeof onDone === 'function' ? onDone() : undefined;
              resolve(res);
            } catch (err) {
              reject(err);
            }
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

    // ── Backup Export & Restore (内置于存储层，消除 Monkey-Patch 暴露内部字段) ──

    async exportBackupJson() {
      await this._ensurePendingFlushesReplayed();
      const db = await this.connect();
      const tx = db.transaction([STORES.kv, STORES.books, STORES.highlights, STORES.bookmarks], 'readonly');
      const [prefsRec, books, highlights, bookmarks] = await Promise.all([
        _reqToPromise(tx.objectStore(STORES.kv).get('preferences')),
        _reqToPromise(tx.objectStore(STORES.books).getAll()),
        _reqToPromise(tx.objectStore(STORES.highlights).getAll()),
        _reqToPromise(tx.objectStore(STORES.bookmarks).getAll())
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
        preferences: prefsRec?.value || DEFAULT_PREFERENCES,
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
      if (!this._isRecord(data) || data.schema !== 'epub-reader-backup-v5' || !Array.isArray(data.books)) {
        throw new Error('Invalid backup schema');
      }

      if (mode === 'merge') {
        await this._ensurePendingFlushesReplayed();
      }

      const rawHighlights = Array.isArray(data.highlights) ? data.highlights : [];
      const rawBookmarks = Array.isArray(data.bookmarks) ? data.bookmarks : [];
      let nextPrefs = null;
      const summary = await this._runReadWriteTx(
        [STORES.kv, STORES.books, STORES.highlights, STORES.bookmarks, STORES.files, STORES.covers],
        'importBackupJson',
        async (tx) => {
          const kvStore = tx.objectStore(STORES.kv);
          const booksStore = tx.objectStore(STORES.books);
          const hlStore = tx.objectStore(STORES.highlights);
          const bmStore = tx.objectStore(STORES.bookmarks);
          const filesStore = tx.objectStore(STORES.files);
          const coversStore = tx.objectStore(STORES.covers);

          // 事务初用 O(1) 次全表批量 getAll 建内存索引（避免 Promise.all 多跳微任务触发 IDB 事务自动提交，同时消除 N+1 串行单条读）
          const existingPrefRec = this._isRecord(data.preferences)
            ? await _reqToPromise(kvStore.get('preferences'))
            : null;
          const existingBooksArr = mode === 'merge'
            ? await _reqToPromise(booksStore.getAll())
            : [];
          const existingHlsArr = mode === 'merge'
            ? await _reqToPromise(hlStore.getAll())
            : [];
          const existingBmsArr = mode === 'merge'
            ? await _reqToPromise(bmStore.getAll())
            : [];
          const existingFileKeys = typeof filesStore.getAllKeys === 'function'
            ? await _reqToPromise(filesStore.getAllKeys())
            : [];
          const existingCoverKeys = mode === 'replace' && typeof coversStore.getAllKeys === 'function'
            ? await _reqToPromise(coversStore.getAllKeys())
            : [];
          const existingKvKeys = mode === 'replace' && typeof kvStore.getAllKeys === 'function'
            ? await _reqToPromise(kvStore.getAllKeys())
            : [];

          const fileKeySet = new Set(Array.isArray(existingFileKeys) ? existingFileKeys : []);
          const existingBookMap = new Map();
          for (const b of (Array.isArray(existingBooksArr) ? existingBooksArr : [])) {
            const norm = this._normalizeBookRecord(b, b?.id);
            if (norm?.id) existingBookMap.set(norm.id, norm);
          }
          const existingHlMap = new Map();
          for (const h of (Array.isArray(existingHlsArr) ? existingHlsArr : [])) {
            const norm = this._normalizeRecordWithKey(h, h?.bookId);
            if (norm?.bookId && norm?.id) existingHlMap.set(`${norm.bookId}\0${norm.id}`, norm);
          }
          const existingBmMap = new Map();
          for (const b of (Array.isArray(existingBmsArr) ? existingBmsArr : [])) {
            const norm = this._normalizeRecordWithKey(b, b?.bookId);
            if (norm?.bookId && norm?.id) existingBmMap.set(`${norm.bookId}\0${norm.id}`, norm);
          }

          if (this._isRecord(data.preferences)) {
            const currentPrefs = this._isRecord(existingPrefRec?.value) ? existingPrefRec.value : DEFAULT_PREFERENCES;
            const mergedPrefs = { ...DEFAULT_PREFERENCES, ...currentPrefs, ...data.preferences };
            nextPrefs = typeof Utils !== 'undefined' && typeof Utils.normalizePreferences === 'function'
              ? Utils.normalizePreferences(mergedPrefs)
              : mergedPrefs;
            kvStore.put({ key: 'preferences', value: nextPrefs });
          }

          let booksRestored = 0;
          const restoredBookIds = new Set();
          if (mode === 'replace') booksStore.clear();
          for (const rawBook of data.books) {
            if (!this._isRecord(rawBook) || typeof rawBook.id !== 'string' || !rawBook.id.trim()) continue;
            const bookId = rawBook.id.trim();
            restoredBookIds.add(bookId);
            const normBook = this._normalizeBookRecord(rawBook, bookId, { ensureEpoch: true });
            if (mode === 'merge') {
              const existing = existingBookMap.get(bookId);
              if (existing) {
                const exObs = Number(existing.pos?.observedAt ?? existing.pos?.timestamp ?? 0);
                const inObs = Number(normBook.pos?.observedAt ?? normBook.pos?.timestamp ?? 0);
                const existingTs = Number.isFinite(exObs) ? exObs : 0;
                const incomingTs = Number.isFinite(inObs) ? inObs : 0;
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
            normBook.hasFile = fileKeySet.has(bookId);
            booksStore.put(normBook);
            booksRestored++;
          }

          const validBookIds = new Set(restoredBookIds);
          if (mode === 'merge') {
            for (const k of existingBookMap.keys()) validBookIds.add(k);
          } else {
            for (const key of fileKeySet) {
              if (!restoredBookIds.has(key)) filesStore.delete(key);
            }
            for (const key of (Array.isArray(existingCoverKeys) ? existingCoverKeys : [])) {
              if (!restoredBookIds.has(key)) coversStore.delete(key);
            }
            for (const key of (Array.isArray(existingKvKeys) ? existingKvKeys : [])) {
              if (typeof key === 'string' && key.startsWith('struct:') && !restoredBookIds.has(key.slice(7))) {
                kvStore.delete(key);
              }
            }
          }

          let highlightsRestored = 0;
          if (mode === 'replace') hlStore.clear();
          for (const rawHl of rawHighlights) {
            if (!this._isRecord(rawHl) || typeof rawHl.bookId !== 'string' || !rawHl.bookId) continue;
            if (!validBookIds.has(rawHl.bookId)) continue;
            const normHl = this._normalizeRecordWithKey(rawHl, rawHl.bookId);
            if (!normHl) continue;
            normHl.color = typeof Utils !== 'undefined' && typeof Utils.sanitizeColor === 'function'
              ? Utils.sanitizeColor(normHl.color)
              : normHl.color;
            if (mode === 'merge') {
              const existingHl = existingHlMap.get(`${normHl.bookId}\0${normHl.id}`);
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

          let bookmarksRestored = 0;
          if (mode === 'replace') bmStore.clear();
          for (const rawBm of rawBookmarks) {
            if (!this._isRecord(rawBm) || typeof rawBm.bookId !== 'string' || !rawBm.bookId) continue;
            if (!validBookIds.has(rawBm.bookId)) continue;
            const normBm = this._normalizeRecordWithKey(rawBm, rawBm.bookId);
            if (!normBm) continue;
            if (mode === 'merge') {
              const existingBm = existingBmMap.get(`${normBm.bookId}\0${normBm.id}`);
              if (existingBm && Number(existingBm.timestamp || 0) >= Number(normBm.timestamp || 0)) {
                continue;
              }
            }
            bmStore.put(normBm);
            bookmarksRestored++;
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

    _normalizeBookRecord(raw, bookId, options = null) {
      if (!this._isRecord(raw)) return null;
      const speed = this._isRecord(raw.speed) ? raw.speed : {};
      let pos = null;
      const rawPosAnchor = this._isRecord(raw.pos) ? (raw.pos.anchor || raw.pos.cfi) : '';
      if (this._isRecord(raw.pos) && typeof rawPosAnchor === 'string' && rawPosAnchor) {
        pos = {
          ...raw.pos,
          anchor: rawPosAnchor,
          percentage: Number.isFinite(raw.pos.percentage)
            ? Math.min(100, Math.max(0, raw.pos.percentage))
            : null
        };
        delete pos.cfi;
        delete pos.locator;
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
        ...(typeof raw.contentHash === 'string' && raw.contentHash ? { contentHash: raw.contentHash } : {}),
        ...(Number.isFinite(raw.fileSize) && raw.fileSize >= 0 ? { fileSize: Math.floor(raw.fileSize) } : {}),
        ...(raw.writingMode === 'vertical-rl' || raw.writingMode === 'horizontal-tb' ? { writingMode: raw.writingMode } : {}),
        epoch: typeof raw.epoch === 'string' && raw.epoch ? raw.epoch : (options?.ensureEpoch ? _newEpoch() : ''),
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
            : 0,
          ...(Array.isArray(speed.chapterUnits)
            ? { chapterUnits: speed.chapterUnits.map((n) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0)) }
            : {}),
          ...(Array.isArray(speed.samples) && this._sanitizeSpeedSamples(speed.samples).length > 0
            ? { samples: this._sanitizeSpeedSamples(speed.samples) }
            : {})
        }
      };
    }
  };

  window.EpubStorage = EpubStorage;
})();
