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
  const DEFAULT_UNKNOWN_FILE_SIZE  = 2 * 1024 * 1024;
  const PENDING_FLUSH_KEY_PREFIX = 'epub_pf_';
  const PENDING_FLUSH_MAX_KEYS = 32;
  const PENDING_FLUSH_MAX_TOKENS = 32;
  const LEGACY_KV_KEYS = Object.freeze([
    'migrated_v5',
    'migrated_anchor_v1',
    'backup_v4_snapshot',
    'backup_anchor_v1_snapshot'
  ]);
  const DEFAULT_PREFERENCES = Object.freeze(Utils.normalizePreferences({}));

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
    _db: null,
    _dbPromise: null,
    _retryCount: 0,
    _retryLimit: 3,
    _retryEpoch: 0,
    _syncChannel: null,
    _syncListeners: new Set(),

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
            if (this._db === db) this._db = null;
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
          this._db = (db && typeof db.transaction === 'function') ? db : null;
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

    _isClosedConnectionError(err) {
      return Boolean(err && (err.name === 'InvalidStateError' || /closing|closed/i.test(String(err.message || ''))));
    },

    _openTx(storeNames, mode, execTx) {
      const attempt = (db, retried) => {
        let tx;
        try {
          tx = db.transaction(storeNames, mode);
        } catch (err) {
          if (!retried && this._isClosedConnectionError(err)) {
            if (this._db === db) this._db = null;
            this._dbPromise = null;
            return this.connect().then((nextDb) => attempt(nextDb, true));
          }
          return Promise.reject(err);
        }
        try {
          return Promise.resolve(execTx(tx));
        } catch (err) {
          return Promise.reject(err);
        }
      };

      if (this._dbPromise && this._db && typeof this._db.transaction === 'function') {
        return attempt(this._db, false);
      }
      return this.connect().then((db) => attempt(db, false));
    },

    _runReadOnlyTx(storeNames, fn) {
      return this._openTx(storeNames, 'readonly', fn);
    },

    _runReadWriteTx(storeNames, label, fn) {
      return this._openTx(storeNames, 'readwrite', (tx) => {
        const done = _txDone(tx, label);
        done.catch(() => {});
        try {
          const maybePromise = fn(tx);
          if (maybePromise && typeof maybePromise.then === 'function') {
            return maybePromise.then(
              (result) => done.then(() => result),
              (err) => {
                try {
                  if (typeof tx.abort === 'function') tx.abort();
                } catch (abortErr) {
                  console.warn('[Storage] tx.abort failed:', label, abortErr);
                }
                throw err;
              }
            );
          }
          return done.then(() => maybePromise);
        } catch (err) {
          try {
            if (typeof tx.abort === 'function') tx.abort();
          } catch (abortErr) {
            console.warn('[Storage] tx.abort failed:', label, abortErr);
          }
          throw err;
        }
      });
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
      const rec = await this._runReadOnlyTx(STORES.kv, (tx) => _reqToPromise(tx.objectStore(STORES.kv).get('preferences')));
      const stored = rec ? rec.value : undefined;
      return {
        ...DEFAULT_PREFERENCES,
        ...(this._isRecord(stored) ? stored : {})
      };
    },

    // ── Books / Shelf ────────────────────────────────────────────────────────

    async getShelfSnapshot() {
      await this._ensurePendingFlushesReplayed();
      const all = await this._runReadOnlyTx(STORES.books, (tx) => _reqToPromise(tx.objectStore(STORES.books).getAll()));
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
      const raw = await this._runReadOnlyTx(STORES.books, (tx) => _reqToPromise(tx.objectStore(STORES.books).get(bookId)));
      return this._normalizeBookRecord(raw, bookId);
    },

    async getBookOpenBundle(bookId, options = {}) {
      const includeFile = Boolean(options?.includeFile);
      const onPreferences = typeof options?.onPreferences === 'function' ? options.onPreferences : null;
      if (!bookId) {
        return {
          meta: null,
          prefs: { ...DEFAULT_PREFERENCES },
          highlights: [],
          bookmarks: [],
          ...(includeFile ? { file: null } : {})
        };
      }
      await this._ensurePendingFlushesReplayed();
      const stores = includeFile
        ? [STORES.kv, STORES.books, STORES.highlights, STORES.bookmarks, STORES.files]
        : [STORES.kv, STORES.books, STORES.highlights, STORES.bookmarks];
      const [prefs, rawBook, rawHl, rawBm, rawFile] = await this._runReadOnlyTx(stores, (tx) => {
        const prefsReq = tx.objectStore(STORES.kv).get('preferences');
        const prefsPromise = new Promise((resolve, reject) => {
          prefsReq.onsuccess = () => {
            const rawPrefs = prefsReq.result;
            const prefsVal = (rawPrefs && this._isRecord(rawPrefs.value)) ? rawPrefs.value : {};
            const normalizedPrefs = { ...DEFAULT_PREFERENCES, ...prefsVal };
            if (onPreferences) {
              try {
                onPreferences(normalizedPrefs);
              } catch (cbErr) {
                console.warn('[Storage] getBookOpenBundle onPreferences callback failed:', cbErr);
              }
            }
            resolve(normalizedPrefs);
          };
          prefsReq.onerror = () => reject(prefsReq.error);
        });
        const requests = [
          prefsPromise,
          _reqToPromise(tx.objectStore(STORES.books).get(bookId)),
          _reqToPromise(tx.objectStore(STORES.highlights).index('by_bookId').getAll(bookId)),
          _reqToPromise(tx.objectStore(STORES.bookmarks).index('by_bookId').getAll(bookId))
        ];
        if (includeFile) {
          requests.push(_reqToPromise(tx.objectStore(STORES.files).get(bookId)));
        }
        return Promise.all(requests);
      });
      const meta = rawBook ? this._normalizeBookRecord(rawBook, bookId) : null;
      const highlights = (Array.isArray(rawHl) ? rawHl : [])
        .map((r) => this._normalizeRecordWithKey(r, bookId))
        .filter(Boolean)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      const bookmarks = (Array.isArray(rawBm) ? rawBm : [])
        .map((r) => this._normalizeRecordWithKey(r, bookId))
        .filter(Boolean)
        .sort((a, b) => (Number(a.progress) || 0) - (Number(b.progress) || 0));
      if (!includeFile) {
        return { meta, prefs, highlights, bookmarks };
      }
      const fileBlob = rawFile ? (rawFile.blob ?? rawFile.data ?? null) : null;
      const file = rawFile ? { ...rawFile, blob: fileBlob, data: fileBlob } : null;
      return { meta, prefs, highlights, bookmarks, file };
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

    savePosition(bookId, anchor, percentage = null, observedAt = undefined, expectedEpoch = undefined) {
      if (!bookId) return Promise.resolve(undefined);
      return this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        if (this._isStalePositionWrite(current, observedAt)) return false;
        current.pos = {
          anchor,
          percentage: Number.isFinite(percentage) ? Math.min(100, Math.max(0, percentage)) : null,
          timestamp: Date.now()
        };
        if (Number.isFinite(observedAt)) current.pos.observedAt = observedAt;
        return current;
      }, false);
    },

    // ── Reading Speed ────────────────────────────────────────────────────────

    _sanitizeSpeedSamples(rawSamples) {
      return Utils.sanitizeSpeedSamples(rawSamples);
    },

    _mergeLegacySpeedSamples(first, second) {
      if (first.length === 0) return second;
      if (second.length === 0) return first;
      const eq = (a, b) => a.units === b.units && a.seconds === b.seconds;
      const isSubseq = (haystack, needle) => {
        if (needle.length > haystack.length) return false;
        const limit = haystack.length - needle.length;
        for (let i = 0; i <= limit; i++) {
          let matched = true;
          for (let j = 0; j < needle.length; j++) {
            if (!eq(haystack[i + j], needle[j])) { matched = false; break; }
          }
          if (matched) return true;
        }
        return false;
      };
      if (isSubseq(first, second)) return first;
      if (isSubseq(second, first)) return second;
      const maxOverlap = Math.min(first.length, second.length);
      let overlap = 0;
      for (let k = maxOverlap; k >= 1; k--) {
        let matched = true;
        const start = first.length - k;
        for (let j = 0; j < k; j++) {
          if (!eq(first[start + j], second[j])) { matched = false; break; }
        }
        if (matched) { overlap = k; break; }
      }
      return first.concat(second.slice(overlap));
    },

    _mergeSpeedSampleWindows(exWindow, inWindow, existingIsOlder) {
      if (exWindow.length === 0) return this._sanitizeSpeedSamples(inWindow);
      if (inWindow.length === 0) return this._sanitizeSpeedSamples(exWindow);
      const first = existingIsOlder ? exWindow : inWindow;
      const second = existingIsOlder ? inWindow : exWindow;
      const hasAnyTs = first.some((s) => Number.isFinite(s.ts)) || second.some((s) => Number.isFinite(s.ts));
      if (!hasAnyTs) {
        return this._sanitizeSpeedSamples(this._mergeLegacySpeedSamples(first, second));
      }
      const firstLegacy = first.filter((s) => !Number.isFinite(s.ts));
      const secondLegacy = second.filter((s) => !Number.isFinite(s.ts));
      const mergedLegacy = this._mergeLegacySpeedSamples(firstLegacy, secondLegacy);
      const seenTs = new Set();
      const timed = [];
      for (const s of first.concat(second)) {
        if (!Number.isFinite(s.ts)) continue;
        const key = `${s.ts}|${s.units}|${s.seconds}`;
        if (seenTs.has(key)) continue;
        seenTs.add(key);
        timed.push(s);
      }
      timed.sort((a, b) => a.ts - b.ts);
      return this._sanitizeSpeedSamples(mergedLegacy.concat(timed));
    },

    _applySpeedSampleToRecord(currentSpeed, speedSample) {
      if (!speedSample || !this._isRecord(speedSample)) return null;
      const incomingList = Array.isArray(speedSample.samples)
        ? speedSample.samples
        : (Number.isFinite(speedSample.units) && Number.isFinite(speedSample.seconds)
          ? [{ units: speedSample.units, seconds: speedSample.seconds }]
          : null);
      if (!incomingList || incomingList.length === 0) return null;
      const validIncoming = this._sanitizeSpeedSamples(incomingList);
      if (validIncoming.length === 0) return null;
      const prevSamples = this._sanitizeSpeedSamples(currentSpeed.samples);
      return {
        ...currentSpeed,
        samples: this._sanitizeSpeedSamples(prevSamples.concat(validIncoming))
      };
    },

    _mergeSpeedPatch(baseSpeed, speedPatch) {
      const s = baseSpeed || this._createDefaultSpeed();
      const nextUnits = Array.isArray(speedPatch.chapterUnits)
        ? speedPatch.chapterUnits
        : (Array.isArray(s.chapterUnits) ? s.chapterUnits : undefined);
      const nextSamples = Array.isArray(speedPatch.samples)
        ? this._sanitizeSpeedSamples(speedPatch.samples)
        : (Array.isArray(s.samples) ? this._sanitizeSpeedSamples(s.samples) : undefined);
      return {
        contentUnitCount:   speedPatch.contentUnitCount   ?? s.contentUnitCount,
        contentUnitVersion: speedPatch.contentUnitVersion ?? s.contentUnitVersion,
        ...(nextUnits ? { chapterUnits: nextUnits } : {}),
        ...(nextSamples && nextSamples.length > 0 ? { samples: nextSamples } : {})
      };
    },

    async saveReadingSpeed(bookId, speedPatch, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(speedPatch)) return;
      await this._mutateBookRecord(bookId, expectedEpoch, (current) => {
        current.speed = this._mergeSpeedPatch(current.speed, speedPatch);
        return current;
      }, false);
    },

    flushSessionBundle(bookId, bundle = {}, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(bundle)) return Promise.resolve(undefined);
      const items = Array.isArray(bundle.items) && bundle.items.length > 0
        ? bundle.items
        : [{
          token: typeof bundle.flushToken === 'string' ? bundle.flushToken : null,
          pos: bundle.pos,
          readingSeconds: bundle.readingSeconds,
          speedSample: bundle.speedSample,
          speedPatch: bundle.speedPatch
        }];
      let didMutate = false;
      return this._mutateBookRecord(bookId, expectedEpoch, (current) => {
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
              current.speed = this._mergeSpeedPatch(current.speed || currentSpeed, speedPatch);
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
      }, false).then((updated) => {
        if (updated && didMutate) {
          this._broadcast({ type: 'shelf', bookId });
        }
        return updated;
      });
    },

    _pendingFlushSeq: 0,
    _pendingReplayPromise: null,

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
        return this._listPendingFlushKeys().length > 0;
      } catch (_err) {
        return false;
      }
    },

    async _ensurePendingFlushesReplayed() {
      if (!this.hasPendingFlushes()) return;
      await this.replayPendingFlushes().catch((err) => {
        console.warn('[Storage] auto replayPendingFlushes failed:', err);
      });
    },

    /**
     * 极简不可变 WAL：每次 pagehide 写入独立键 epub_pf_<token>（零读零解析零竞争），
     * 超过 32 条上限时按时间戳淘汰最陈旧孤儿键。
     */
    savePendingFlushSync(bookId, bundle = {}, expectedEpoch = undefined) {
      if (!bookId || !this._isRecord(bundle)) return null;
      if (typeof localStorage === 'undefined' || typeof localStorage.setItem !== 'function') return null;
      try {
        const now = Date.now();
        const token = (typeof bundle.flushToken === 'string' && bundle.flushToken.trim())
          ? bundle.flushToken.trim()
          : `${now}_${++this._pendingFlushSeq}_${Math.random().toString(36).slice(2, 6)}`;
        const key = PENDING_FLUSH_KEY_PREFIX + token;
        const pos = (this._isRecord(bundle.pos) && (bundle.pos.anchor || bundle.pos.cfi)) ? bundle.pos : null;
        const readingSeconds = Number.isFinite(bundle.readingSeconds) && bundle.readingSeconds > 0
          ? Math.floor(bundle.readingSeconds)
          : 0;
        const speedSample = this._isRecord(bundle.speedSample) ? bundle.speedSample : null;
        const speedPatch = this._isRecord(bundle.speedPatch) ? bundle.speedPatch : null;

        const record = {
          bookId,
          expectedEpoch,
          token,
          savedAt: now,
          item: {
            token,
            pos,
            readingSeconds,
            speedSample,
            speedPatch
          }
        };
        localStorage.setItem(key, JSON.stringify(record));

        const allKeys = this._listPendingFlushKeys();
        if (allKeys.length > PENDING_FLUSH_MAX_KEYS && typeof localStorage.removeItem === 'function') {
          const ranked = allKeys.map((k) => {
            let ts = Number.parseInt(k.slice(PENDING_FLUSH_KEY_PREFIX.length).split('_')[0], 10);
            if (!Number.isFinite(ts) && typeof localStorage.getItem === 'function') {
              try {
                ts = Number(JSON.parse(localStorage.getItem(k) || '{}').savedAt) || 0;
              } catch (_e) { ts = 0; }
            }
            return { k, ts: Number.isFinite(ts) ? ts : 0 };
          }).sort((a, b) => a.ts - b.ts);
          const excess = ranked.length - PENDING_FLUSH_MAX_KEYS;
          for (let i = 0; i < excess; i++) {
            try { localStorage.removeItem(ranked[i].k); } catch (_r) { /* ignore */ }
          }
        }
        return token;
      } catch (_err) {
        return null;
      }
    },

    clearPendingFlushSync(bookId, expectedToken = null) {
      if (typeof localStorage === 'undefined' || typeof localStorage.removeItem !== 'function') return false;
      try {
        if (typeof expectedToken === 'string' && expectedToken) {
          localStorage.removeItem(PENDING_FLUSH_KEY_PREFIX + expectedToken);
          return true;
        }
        if (!bookId) return false;
        let removed = false;
        for (const key of this._listPendingFlushKeys()) {
          try {
            const raw = typeof localStorage.getItem === 'function' ? localStorage.getItem(key) : null;
            if (!raw) continue;
            const entry = JSON.parse(raw);
            if (!this._isRecord(entry) || entry.bookId === bookId) {
              localStorage.removeItem(key);
              removed = true;
            }
          } catch (_parseErr) {
            localStorage.removeItem(key);
          }
        }
        return removed;
      } catch (_err) {
        return false;
      }
    },

    _clearAllPendingFlushesSync() {
      if (typeof localStorage === 'undefined' || typeof localStorage.removeItem !== 'function') return;
      try {
        for (const k of this._listPendingFlushKeys()) {
          localStorage.removeItem(k);
        }
      } catch (_err) { /* ignore storage cleanup error */ }
    },

    replayPendingFlushes() {
      if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') {
        return Promise.resolve({ replayed: 0, failed: 0 });
      }
      if (this._pendingReplayPromise) return this._pendingReplayPromise;

      const run = async () => {
        let replayed = 0;
        let failed = 0;
        const entries = [];
        for (const key of this._listPendingFlushKeys()) {
          let entry = null;
          try {
            const raw = localStorage.getItem(key);
            if (!raw) continue;
            entry = JSON.parse(raw);
          } catch (_parseErr) {
            try { localStorage.removeItem?.(key); } catch (_r) { /* ignore */ }
            continue;
          }
          if (!this._isRecord(entry) || !entry.bookId || !this._isRecord(entry.item)) {
            try { localStorage.removeItem?.(key); } catch (_r) { /* ignore */ }
            continue;
          }
          entries.push({ key, entry });
        }
        entries.sort((a, b) => (Number(a.entry.savedAt) || 0) - (Number(b.entry.savedAt) || 0));

        for (const { key, entry } of entries) {
          try {
            await this.flushSessionBundle(
              entry.bookId,
              { items: [entry.item] },
              entry.expectedEpoch
            );
            try { localStorage.removeItem?.(key); } catch (_r) { /* ignore */ }
            replayed++;
          } catch (err) {
            console.warn('[Storage] replayPendingFlushes failed for', entry.bookId, err);
            failed++;
          }
        }
        return { replayed, failed };
      };

      this._pendingReplayPromise = run().finally(() => {
        this._pendingReplayPromise = null;
      });
      return this._pendingReplayPromise;
    },

    // ── Highlights ───────────────────────────────────────────────────────────

    _normalizeRecordWithKey(item, bookId) {
      if (!this._isRecord(item)) return null;
      const hasLegacyCfi = Object.prototype.hasOwnProperty.call(item, 'cfi');
      const key = typeof item.id === 'string' && item.id.trim()
        ? item.id.trim()
        : (hasLegacyCfi && typeof item.cfi === 'string' && item.cfi.trim() ? item.cfi.trim() : '');
      if (!key) return null;
      if (!hasLegacyCfi && item.bookId === bookId && item.id === key) return item;
      const clean = { ...item, bookId, id: key };
      if (hasLegacyCfi) delete clean.cfi;
      return clean;
    },

    async getHighlights(bookId) {
      if (!bookId) return [];
      const list = await this._runReadOnlyTx(STORES.highlights, (tx) =>
        _reqToPromise(tx.objectStore(STORES.highlights).index('by_bookId').getAll(bookId))
      );
      return (Array.isArray(list) ? list : [])
        .map((r) => this._normalizeRecordWithKey(r, bookId))
        .filter(Boolean)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    },

    updateHighlights(bookId, mutator, expectedEpoch = undefined) {
      if (!bookId || typeof mutator !== 'function') return Promise.resolve(undefined);
      const stores = expectedEpoch !== undefined ? [STORES.books, STORES.highlights] : [STORES.highlights];
      let cancelledExisting = null;
      return this._runReadWriteTx(stores, `updateHighlights:${bookId}`, async (tx) => {
        if (expectedEpoch !== undefined && !(await this._matchesExpectedEpoch(tx, bookId, expectedEpoch))) {
          return undefined;
        }
        const store = tx.objectStore(STORES.highlights);
        const existingRaw = await _reqToPromise(store.index('by_bookId').getAll(bookId));
        const existing = (Array.isArray(existingRaw) ? existingRaw : [])
          .map((r) => this._normalizeRecordWithKey(r, bookId))
          .filter(Boolean);

        const prevJsonMap = new Map();
        for (const prev of existing) prevJsonMap.set(prev.id, JSON.stringify(prev));
        const mutable = existing.map((r) => ({ ...r }));
        const mutated = mutator(mutable);
        if (mutated === false) {
          cancelledExisting = existing;
          return existing;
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
            if (!nextMap.has(oldId)) store.delete([bookId, oldId]);
          }
        } catch (err) {
          if (typeof tx.abort === 'function') tx.abort();
          throw err;
        }
        return nextOut;
      }).then((res) => {
        if (res !== undefined && cancelledExisting === null) {
          this._broadcast({ type: 'highlights', bookId });
        }
        return res;
      });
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
      const stores = expectedEpoch !== undefined ? [STORES.books, STORES.highlights] : [STORES.highlights];
      const ok = await this._runReadWriteTx(stores, `replaceChild:${STORES.highlights}:${bookId}`, async (tx) => {
        if (expectedEpoch !== undefined && !(await this._matchesExpectedEpoch(tx, bookId, expectedEpoch))) {
          return false;
        }
        const store = tx.objectStore(STORES.highlights);
        if (oldId !== norm.id) store.delete([bookId, oldId]);
        store.put(norm);
        return true;
      });
      if (!ok) return undefined;
      this._broadcast({ type: 'highlights', bookId });
      return norm;
    },

    async getAllHighlights() {
      const rows = await this._runReadOnlyTx(STORES.highlights, (tx) =>
        _reqToPromise(tx.objectStore(STORES.highlights).getAll())
      );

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
      const list = await this._runReadOnlyTx(STORES.bookmarks, (tx) =>
        _reqToPromise(tx.objectStore(STORES.bookmarks).index('by_bookId').getAll(bookId))
      );
      return (Array.isArray(list) ? list : [])
        .map((r) => this._normalizeRecordWithKey(r, bookId))
        .filter(Boolean)
        .sort((a, b) => (Number(a.progress) || 0) - (Number(b.progress) || 0));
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
        if (expectedEpoch !== undefined && !(await this._matchesExpectedEpoch(tx, bookId, expectedEpoch))) {
          return false;
        }
        tx.objectStore(STORES.covers).put({ bookId, blob });
        return true;
      });
      if (saved) this._broadcast({ type: 'cover', bookId });
    },

    async getCover(bookId) {
      if (!bookId) return null;
      const rec = await this._runReadOnlyTx(STORES.covers, (tx) =>
        _reqToPromise(tx.objectStore(STORES.covers).get(bookId))
      );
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

      // 单次读取首 64KB 共享于 ZIP 魔数校验、contentHash 与 bookId 生成
      const headBytes = await this._readPrefixBytes(storedBlob, 65536);
      if (!headBytes || headBytes.length < 4 ||
          headBytes[0] !== 0x50 || headBytes[1] !== 0x4b ||
          headBytes[2] !== 0x03 || headBytes[3] !== 0x04) {
        throw new Error('Invalid EPUB archive');
      }

      const hasContainer = await this._hasContainerXmlInZip(storedBlob);
      if (!hasContainer) {
        throw new Error('Invalid EPUB archive: missing META-INF/container.xml');
      }

      const contentHash = await this.computeContentHash(storedBlob, headBytes);
      const fallbackBookId = await this.generateBookId(file.name || '', storedBlob, headBytes);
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
      if (!options?.skipBroadcast) {
        this._broadcast({ type: 'shelf', bookId });
      }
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
          const res = await this.importBookFile(file, { skipLRU: true, skipBroadcast: true });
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
      if (imported.length > 0) {
        this._broadcast(
          imported.length === 1
            ? { type: 'shelf', bookId: imported[0].bookId }
            : { type: 'shelf' }
        );
      }

      return { imported, failed, invalidCount };
    },

    async getFile(bookId) {
      if (!bookId) return null;
      const rec = await this._runReadOnlyTx(STORES.files, (tx) =>
        _reqToPromise(tx.objectStore(STORES.files).get(bookId))
      );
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
          const estSize = (b) => (Number.isFinite(b.fileSize) && b.fileSize > 0 ? b.fileSize : DEFAULT_UNKNOWN_FILE_SIZE);
          let keptCount = pinned.length;
          let keptBytes = pinned.reduce((sum, b) => sum + estSize(b), 0);
          let budgetExceeded = false;
          for (const item of unpinned) {
            const itemSize = estSize(item);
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
      const stores = [STORES.books, STORES.highlights, STORES.bookmarks, STORES.covers, STORES.files];

      await this._runReadWriteTx(stores, `removeBook:${bookId}`, async (tx) => {
        tx.objectStore(STORES.books).delete(bookId);
        tx.objectStore(STORES.covers).delete(bookId);
        tx.objectStore(STORES.files).delete(bookId);

        await this._deleteByBookIdIndex(tx.objectStore(STORES.highlights), bookId);
        await this._deleteByBookIdIndex(tx.objectStore(STORES.bookmarks), bookId);
      });

      this._broadcast({ type: 'book-deleted', bookId });
      this._broadcast({ type: 'shelf', bookId });
    },

    async removeAllBooks() {
      this._clearAllPendingFlushesSync();
      const stores = [STORES.books, STORES.highlights, STORES.bookmarks, STORES.covers, STORES.files];

      await this._runReadWriteTx(stores, 'removeAllBooks', async (tx) => {
        for (const s of stores) {
          tx.objectStore(s).clear();
        }
      });
      this._broadcast({ type: 'shelf', cleared: true });
    },

    async generateBookId(filename, data, prefetchedHead = null) {
      if (!data) throw new Error('No data provided for bookId generation');
      const chunkBytes = prefetchedHead && prefetchedHead.byteLength > 0
        ? prefetchedHead.subarray(0, Math.min(65536, prefetchedHead.byteLength))
        : await this._readPrefixBytes(data, 65536);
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

    async computeContentHash(data, prefetchedHead = null) {
      if (!data) return null;
      const WINDOW = 65536;
      let totalSize = 0;
      let headBytes = null;
      let tailBytes = null;

      if (typeof data.slice === 'function' && Number.isFinite(data.size)) {
        totalSize = Math.max(0, Math.floor(data.size));
        const expectedHeadLen = Math.min(WINDOW, totalSize);
        if (prefetchedHead && prefetchedHead.byteLength >= expectedHeadLen) {
          headBytes = prefetchedHead.subarray(0, expectedHeadLen);
        } else {
          const headSlice = data.slice(0, expectedHeadLen);
          headBytes = new Uint8Array(await headSlice.arrayBuffer());
        }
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

    // ── Internal Transaction & Normalization Helpers ─────────────────────────

    _mutateBookRecord(bookId, expectedEpoch, mutator, createIfMissing = true) {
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

    _matchesExpectedEpoch(tx, bookId, expectedEpoch) {
      return new Promise((resolve, reject) => {
        const req = tx.objectStore(STORES.books).get(bookId);
        req.onsuccess = () => resolve(Boolean(req.result && req.result.epoch === expectedEpoch));
        req.onerror = () => reject(req.error);
      });
    },

    async _putBookChildRecord(storeName, bookId, item, expectedEpoch, eventType) {
      if (!bookId || !this._isRecord(item)) return undefined;
      const norm = this._normalizeRecordWithKey(item, bookId);
      if (!norm) return undefined;
      const stores = expectedEpoch !== undefined ? [STORES.books, storeName] : [storeName];
      const ok = await this._runReadWriteTx(stores, `putChild:${storeName}:${bookId}`, async (tx) => {
        if (expectedEpoch !== undefined && !(await this._matchesExpectedEpoch(tx, bookId, expectedEpoch))) {
          return false;
        }
        tx.objectStore(storeName).put(norm);
        return true;
      });
      if (!ok) return undefined;
      this._broadcast({ type: eventType, bookId });
      return norm;
    },

    async _deleteBookChildRecord(storeName, bookId, id, expectedEpoch, eventType) {
      if (!bookId || typeof id !== 'string' || !id.trim()) return false;
      const keyId = id.trim();
      const stores = expectedEpoch !== undefined ? [STORES.books, storeName] : [storeName];
      const ok = await this._runReadWriteTx(stores, `delChild:${storeName}:${bookId}`, async (tx) => {
        if (expectedEpoch !== undefined && !(await this._matchesExpectedEpoch(tx, bookId, expectedEpoch))) {
          return false;
        }
        tx.objectStore(storeName).delete([bookId, keyId]);
        return true;
      });
      if (!ok) return false;
      this._broadcast({ type: eventType, bookId });
      return true;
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

    // ── Backup Export & Restore (内置于存储层，消除 Monkey-Patch 暴露内部字段) ──

    async exportBackupJson() {
      await this._ensurePendingFlushesReplayed();
      const [prefsRec, books, highlights, bookmarks] = await this._runReadOnlyTx(
        [STORES.kv, STORES.books, STORES.highlights, STORES.bookmarks],
        (tx) => Promise.all([
          _reqToPromise(tx.objectStore(STORES.kv).get('preferences')),
          _reqToPromise(tx.objectStore(STORES.books).getAll()),
          _reqToPromise(tx.objectStore(STORES.highlights).getAll()),
          _reqToPromise(tx.objectStore(STORES.bookmarks).getAll())
        ])
      );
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
      return JSON.stringify(payload);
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

          const fileKeySet = new Set(Array.isArray(existingFileKeys) ? existingFileKeys : []);
          const existingBookMap = new Map();
          const existingByContentHash = new Map();
          for (const b of (Array.isArray(existingBooksArr) ? existingBooksArr : [])) {
            const norm = this._normalizeBookRecord(b, b?.id);
            if (norm?.id) {
              existingBookMap.set(norm.id, norm);
              if (norm.contentHash) {
                const prev = existingByContentHash.get(norm.contentHash);
                if (!prev || (norm.lastOpened || 0) >= (prev.lastOpened || 0)) {
                  existingByContentHash.set(norm.contentHash, norm);
                }
              }
            }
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
            nextPrefs = Utils.normalizePreferences(mergedPrefs);
            kvStore.put({ key: 'preferences', value: nextPrefs });
          }

          let booksRestored = 0;
          const restoredBookIds = new Set();
          const remappedBookIds = new Map();
          if (mode === 'replace') booksStore.clear();
          for (const rawBook of data.books) {
            if (!this._isRecord(rawBook) || typeof rawBook.id !== 'string' || !rawBook.id.trim()) continue;
            const rawBookId = rawBook.id.trim();
            let normBook = this._normalizeBookRecord(rawBook, rawBookId, { ensureEpoch: true });
            let targetBookId = rawBookId;
            if (mode === 'merge') {
              const existing = existingBookMap.get(rawBookId) ||
                (normBook.contentHash ? existingByContentHash.get(normBook.contentHash) : null);
              if (existing) {
                if (existing.id !== rawBookId) {
                  targetBookId = existing.id;
                  remappedBookIds.set(rawBookId, targetBookId);
                  normBook = { ...normBook, id: targetBookId };
                }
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
                if (fileKeySet.has(targetBookId) && existing.filename) {
                  normBook.filename = existing.filename;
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
                  const exVer = Number(exSp.contentUnitVersion) || 0;
                  const inVer = Number(inSp.contentUnitVersion) || 0;
                  const exCount = Number.isFinite(exSp.contentUnitCount) ? exSp.contentUnitCount : null;
                  const inCount = Number.isFinite(inSp.contentUnitCount) ? inSp.contentUnitCount : null;
                  const useExUnits = exVer > inVer || (exVer === inVer && (exCount > 0) && !(inCount > 0));
                  const chosenUnits = useExUnits ? exSp : inSp;
                  const exWindow = this._sanitizeSpeedSamples(exSp.samples);
                  const inWindow = this._sanitizeSpeedSamples(inSp.samples);
                  const mergedWindow = this._mergeSpeedSampleWindows(
                    exWindow,
                    inWindow,
                    (Number(existing.lastOpened) || 0) <= (Number(normBook.lastOpened) || 0)
                  );
                  const rawChapterUnits = Array.isArray(chosenUnits.chapterUnits)
                    ? chosenUnits.chapterUnits
                    : (Array.isArray(exSp.chapterUnits) ? exSp.chapterUnits : null);
                  const safeChapterUnits = rawChapterUnits
                    ? rawChapterUnits.map((n) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0))
                    : undefined;
                  normBook.speed = {
                    contentUnitCount: chosenUnits.contentUnitCount ?? (useExUnits ? inCount : exCount) ?? null,
                    contentUnitVersion: useExUnits ? exVer : inVer,
                    ...(safeChapterUnits ? { chapterUnits: safeChapterUnits } : {}),
                    ...(mergedWindow.length > 0 ? { samples: mergedWindow } : {})
                  };
                }
              }
            }
            restoredBookIds.add(targetBookId);
            normBook.hasFile = fileKeySet.has(targetBookId);
            booksStore.put(normBook);
            if (mode === 'merge') {
              existingBookMap.set(targetBookId, normBook);
              if (normBook.contentHash) existingByContentHash.set(normBook.contentHash, normBook);
            }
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
          }

          const _hlSemanticKey = (h) => {
            if (!h || !h.bookId || !Number.isInteger(h.s) || typeof h.text !== 'string' || !h.text.trim()) return '';
            return `${h.bookId}\0${h.s}\0${h.text}\0${h.prefix || ''}\0${h.suffix || ''}`;
          };
          const existingHlSemanticMap = new Map();
          if (mode === 'merge') {
            for (const hl of existingHlMap.values()) {
              const sk = _hlSemanticKey(hl);
              if (sk && !existingHlSemanticMap.has(sk)) existingHlSemanticMap.set(sk, hl);
            }
          }

          let highlightsRestored = 0;
          if (mode === 'replace') hlStore.clear();
          for (const rawHl of rawHighlights) {
            if (!this._isRecord(rawHl) || typeof rawHl.bookId !== 'string' || !rawHl.bookId) continue;
            const targetHlBookId = remappedBookIds.get(rawHl.bookId) || rawHl.bookId;
            if (!validBookIds.has(targetHlBookId)) continue;
            const normHl = this._sanitizeBackupHighlight(rawHl, targetHlBookId);
            if (!normHl) continue;
            if (mode === 'merge') {
              const semKey = _hlSemanticKey(normHl);
              const existingHl = existingHlMap.get(`${normHl.bookId}\0${normHl.id}`) ||
                (semKey ? existingHlSemanticMap.get(semKey) : null);
              if (existingHl) {
                const exEditTs = Number(existingHl.updatedAt || existingHl.timestamp || 0);
                const inEditTs = Number(normHl.updatedAt || normHl.timestamp || 0);
                if (exEditTs > inEditTs || (exEditTs === inEditTs && Boolean(existingHl.note) && !normHl.note)) {
                  continue;
                }
                if (existingHl.id !== normHl.id) {
                  hlStore.delete([existingHl.bookId, existingHl.id]);
                  existingHlMap.delete(`${existingHl.bookId}\0${existingHl.id}`);
                }
              }
              existingHlMap.set(`${normHl.bookId}\0${normHl.id}`, normHl);
              if (semKey) existingHlSemanticMap.set(semKey, normHl);
            }
            hlStore.put(normHl);
            highlightsRestored++;
          }

          let bookmarksRestored = 0;
          if (mode === 'replace') bmStore.clear();
          for (const rawBm of rawBookmarks) {
            if (!this._isRecord(rawBm) || typeof rawBm.bookId !== 'string' || !rawBm.bookId) continue;
            const targetBmBookId = remappedBookIds.get(rawBm.bookId) || rawBm.bookId;
            if (!validBookIds.has(targetBmBookId)) continue;
            const normBm = this._sanitizeBackupBookmark(rawBm, targetBmBookId);
            if (!normBm) continue;
            if (mode === 'merge') {
              const existingBm = existingBmMap.get(`${normBm.bookId}\0${normBm.id}`);
              if (existingBm && Number(existingBm.timestamp || 0) >= Number(normBm.timestamp || 0)) {
                continue;
              }
              existingBmMap.set(`${normBm.bookId}\0${normBm.id}`, normBm);
            }
            bmStore.put(normBm);
            bookmarksRestored++;
          }

          return { mode, booksRestored, highlightsRestored, bookmarksRestored };
        }
      );

      if (mode === 'replace') {
        this._clearAllPendingFlushesSync();
      }
      this._broadcast({
        type: 'backup-restored',
        mode,
        ...(nextPrefs ? { prefs: nextPrefs } : {})
      });
      return summary;
    },

    _clipString(val, maxLen) {
      if (typeof val !== 'string') return '';
      return val.length > maxLen ? val.slice(0, maxLen) : val;
    },

    _sanitizeBackupHighlight(raw, bookId) {
      const base = this._normalizeRecordWithKey(raw, bookId);
      if (!base) return null;
      const out = {
        bookId: base.bookId,
        id: this._clipString(base.id, 256),
        color: Utils.sanitizeColor(base.color),
        text: this._clipString(base.text, 20000),
        note: this._clipString(base.note, 20000),
        chapter: this._clipString(base.chapter, 1024),
        timestamp: Number.isFinite(base.timestamp) ? Math.max(0, Math.floor(base.timestamp)) : Date.now()
      };
      if (Number.isFinite(base.updatedAt) && base.updatedAt >= 0) out.updatedAt = Math.floor(base.updatedAt);
      if (Number.isInteger(base.s) && base.s >= 0) out.s = base.s;
      if (Number.isInteger(base.o) && base.o >= 0) out.o = base.o;
      if (Number.isInteger(base.e) && base.e >= 0) out.e = base.e;
      if (typeof base.prefix === 'string' && base.prefix) out.prefix = this._clipString(base.prefix, 64);
      if (typeof base.suffix === 'string' && base.suffix) out.suffix = this._clipString(base.suffix, 64);
      if (typeof base.anchor === 'string' && base.anchor) out.anchor = this._clipString(base.anchor, 256);
      if (typeof base.href === 'string' && base.href) out.href = this._clipString(base.href, 512);
      return out;
    },

    _sanitizeBackupBookmark(raw, bookId) {
      const base = this._normalizeRecordWithKey(raw, bookId);
      if (!base) return null;
      const out = {
        bookId: base.bookId,
        id: this._clipString(base.id, 256),
        chapter: this._clipString(base.chapter, 1024),
        timestamp: Number.isFinite(base.timestamp) ? Math.max(0, Math.floor(base.timestamp)) : Date.now()
      };
      if (typeof base.anchor === 'string' && base.anchor) out.anchor = this._clipString(base.anchor, 256);
      if (typeof base.href === 'string' && base.href) out.href = this._clipString(base.href, 512);
      if (typeof base.label === 'string' && base.label) out.label = this._clipString(base.label, 1024);
      if (typeof base.text === 'string' && base.text) out.text = this._clipString(base.text, 512);
      if (Number.isFinite(base.progress)) out.progress = Math.min(100, Math.max(0, Number(base.progress)));
      if (Number.isInteger(base.s) && base.s >= 0) out.s = base.s;
      if (Number.isInteger(base.o) && base.o >= 0) out.o = base.o;
      return out;
    },

    _createDefaultSpeed() {
      return {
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
      const rawPosIsRec = this._isRecord(raw.pos);
      const rawPosAnchor = rawPosIsRec ? (raw.pos.anchor || raw.pos.cfi) : '';
      if (rawPosIsRec && typeof rawPosAnchor === 'string' && rawPosAnchor) {
        const clampedPct = Number.isFinite(raw.pos.percentage)
          ? Math.min(100, Math.max(0, raw.pos.percentage))
          : null;
        pos = {
          anchor: this._clipString(rawPosAnchor, 256),
          percentage: clampedPct,
          ...(Number.isFinite(raw.pos.observedAt) ? { observedAt: Math.floor(raw.pos.observedAt) } : {}),
          ...(Number.isFinite(raw.pos.timestamp) ? { timestamp: Math.floor(raw.pos.timestamp) } : {})
        };
      }
      const safeTitle = typeof raw.title === 'string' && raw.title ? this._clipString(raw.title, 1024) : '未知书名';
      const safeAuthor = typeof raw.author === 'string' ? this._clipString(raw.author, 1024) : '';
      const safeFilename = typeof raw.filename === 'string' ? this._clipString(raw.filename, 1024) : '';
      const safeSamples = Array.isArray(speed.samples) ? this._sanitizeSpeedSamples(speed.samples) : [];
      return {
        id: this._clipString(String(raw.id || bookId), 256),
        title: safeTitle,
        author: safeAuthor,
        filename: safeFilename,
        lastOpened: Number.isFinite(raw.lastOpened) ? raw.lastOpened : 0,
        hasFile: Boolean(raw.hasFile),
        fileTs: Number.isFinite(raw.fileTs) ? raw.fileTs : 0,
        ...(typeof raw.contentHash === 'string' && raw.contentHash ? { contentHash: this._clipString(raw.contentHash, 128) } : {}),
        ...(Number.isFinite(raw.fileSize) && raw.fileSize >= 0 ? { fileSize: Math.floor(raw.fileSize) } : {}),
        ...(raw.writingMode === 'vertical-rl' || raw.writingMode === 'horizontal-tb' ? { writingMode: raw.writingMode } : {}),
        ...(Array.isArray(raw._appliedFlushTokens) && raw._appliedFlushTokens.length > 0
          ? { _appliedFlushTokens: raw._appliedFlushTokens.filter((t) => typeof t === 'string').slice(-32) }
          : {}),
        epoch: typeof raw.epoch === 'string' && raw.epoch ? this._clipString(raw.epoch, 128) : (options?.ensureEpoch ? _newEpoch() : ''),
        pos,
        time: Number.isFinite(raw.time) ? Math.max(0, Math.floor(raw.time)) : 0,
        speed: {
          contentUnitCount: Number.isFinite(speed.contentUnitCount)
            ? Math.max(0, Math.floor(speed.contentUnitCount))
            : null,
          contentUnitVersion: Number.isFinite(speed.contentUnitVersion)
            ? Math.max(0, Math.floor(speed.contentUnitVersion))
            : 0,
          ...(Array.isArray(speed.chapterUnits)
            ? { chapterUnits: speed.chapterUnits.map((n) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0)) }
            : {}),
          ...(safeSamples.length > 0 ? { samples: safeSamples } : {})
        }
      };
    }
  };

  window.EpubStorage = EpubStorage;
})();
