/**
 * test/helpers/mock_indexeddb.js
 * In-Memory IndexedDB & BroadcastChannel Mock（支持增量升级、事务回滚、结构化克隆与非 IDB 微任务边界自动失活）。
 */
'use strict';

const _bcRegistry = new Map();
const _idbDatabases = new Map();

function makeDomException(message, name) {
  if (typeof DOMException === 'function') {
    return new DOMException(message, name);
  }
  const err = new Error(message);
  err.name = name;
  return err;
}

function _isMockBlobLike(val) {
  return Boolean(
    val &&
    typeof val === 'object' &&
    !(val instanceof Blob) &&
    Number.isFinite(val.size) &&
    (typeof val.arrayBuffer === 'function' || typeof val.slice === 'function')
  );
}

function cloneIdbValue(val) {
  if (val === null || typeof val !== 'object') {
    if (typeof val === 'function' || typeof val === 'symbol') {
      throw makeDomException('Failed to clone non-serializable value', 'DataCloneError');
    }
    return val;
  }
  if (val instanceof Blob || val instanceof ArrayBuffer || ArrayBuffer.isView(val) || val instanceof Date) {
    return structuredClone(val);
  }
  if (_isMockBlobLike(val)) {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => cloneIdbValue(item));
  }
  const proto = Object.getPrototypeOf(val);
  if (proto === Object.prototype || proto === null) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = cloneIdbValue(v);
    }
    return out;
  }
  return structuredClone(val);
}

class MockBroadcastChannel {
  constructor(name) {
    this.name = name;
    this.onmessage = null;
    this.onmessageerror = null;
    this._closed = false;
    if (!_bcRegistry.has(name)) _bcRegistry.set(name, new Set());
    _bcRegistry.get(name).add(this);
  }

  postMessage(data) {
    if (this._closed) {
      throw makeDomException('BroadcastChannel is closed', 'InvalidStateError');
    }
    const cloned = cloneIdbValue(data);
    const peers = _bcRegistry.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer !== this && !peer._closed && typeof peer.onmessage === 'function') {
        const msgCopy = cloneIdbValue(cloned);
        setImmediate(() => {
          if (!peer._closed && typeof peer.onmessage === 'function') {
            peer.onmessage({ data: msgCopy });
          }
        });
      }
    }
  }

  close() {
    this._closed = true;
    const peers = _bcRegistry.get(this.name);
    if (peers) peers.delete(this);
  }
}

function _extractKey(keyPath, record) {
  if (!record || typeof record !== 'object') {
    throw makeDomException('Evaluating the object store key path did not yield a value.', 'DataError');
  }
  if (Array.isArray(keyPath)) {
    const parts = keyPath.map((k) => record[k]);
    if (parts.some((v) => v === undefined || v === null)) {
      throw makeDomException('Composite key path contains undefined/null segment.', 'DataError');
    }
    return JSON.stringify(parts);
  }
  const key = record[keyPath];
  if (key === undefined || key === null) {
    throw makeDomException(`Missing required keyPath "${keyPath}"`, 'DataError');
  }
  return key;
}

function _decodeStoredKey(keyPath, storedKey) {
  if (Array.isArray(keyPath) && typeof storedKey === 'string') {
    try {
      return JSON.parse(storedKey);
    } catch (_) {
      return storedKey;
    }
  }
  return storedKey;
}

function _deactivateTxAfterMicrotask(tx, gen) {
  if (tx._inCallback === 0) {
    queueMicrotask(() => {
      if (tx._inCallback === 0 && tx._callbackGen === gen) tx._active = false;
    });
  }
}

function _runRequestInTx(tx, execFn, onSuccessFn) {
  const req = { result: undefined, error: null, onsuccess: null, onerror: null };
  tx._pending++;
  tx._gate.then(() => {
    queueMicrotask(() => {
      if (tx._aborted) {
        req.error = makeDomException('Transaction was aborted', 'AbortError');
        if (typeof req.onerror === 'function') {
          const gen = ++tx._callbackGen;
          tx._inCallback++;
          tx._active = true;
          try {
            req.onerror({ target: req });
          } finally {
            tx._inCallback--;
            _deactivateTxAfterMicrotask(tx, gen);
          }
        }
        tx._pending--;
        tx._maybeScheduleComplete();
        return;
      }
      tx._ensureStarted();
      const gen = ++tx._callbackGen;
      tx._inCallback++;
      tx._active = true;
      try {
        if (onSuccessFn) {
          onSuccessFn(req);
        } else {
          req.result = execFn();
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        }
      } catch (err) {
        req.error = err;
        let prevented = false;
        const ev = {
          target: req,
          defaultPrevented: false,
          preventDefault() {
            prevented = true;
            this.defaultPrevented = true;
          }
        };
        if (typeof req.onerror === 'function') req.onerror(ev);
        if (!prevented && !tx._aborted && !tx._finished) {
          tx._failWithError(err);
        }
      } finally {
        tx._inCallback--;
        tx._pending--;
        _deactivateTxAfterMicrotask(tx, gen);
        tx._maybeScheduleComplete();
      }
    });
  });
  return req;
}

class MockObjectStore {
  constructor(storeDef, tx) {
    this.def = storeDef;
    this.keyPath = storeDef.keyPath;
    this.tx = tx;
    this.indexNames = {
      contains: (indexName) => this.def.indexes.has(indexName)
    };
  }

  createIndex(indexName, keyPath, opts = {}) {
    this.def.indexes.set(indexName, { name: indexName, keyPath, opts });
  }

  deleteIndex(indexName) {
    this.def.indexes.delete(indexName);
  }

  _assertActiveSync() {
    if (this.tx._aborted || this.tx._finished || !this.tx._active) {
      throw makeDomException('The transaction is not active.', 'TransactionInactiveError');
    }
  }

  _assertWritable() {
    this._assertActiveSync();
    if (this.tx.mode !== 'readwrite') {
      throw makeDomException('Attempted to mutate in a readonly transaction.', 'ReadOnlyError');
    }
  }

  _makeReq(executor) {
    this._assertActiveSync();
    return _runRequestInTx(this.tx, executor, null);
  }

  put(record) {
    this._assertWritable();
    const cloned = cloneIdbValue(record);
    return this._makeReq(() => {
      const k = _extractKey(this.def.keyPath, cloned);
      this.def.records.set(k, cloned);
      return k;
    });
  }

  add(record) {
    this._assertWritable();
    const cloned = cloneIdbValue(record);
    return this._makeReq(() => {
      const k = _extractKey(this.def.keyPath, cloned);
      if (this.def.records.has(k)) {
        throw makeDomException('Key already exists in object store', 'ConstraintError');
      }
      this.def.records.set(k, cloned);
      return k;
    });
  }

  get(key) {
    return this._makeReq(() => {
      const k = Array.isArray(this.def.keyPath) ? JSON.stringify(key) : key;
      return cloneIdbValue(this.def.records.get(k));
    });
  }

  getAll() {
    return this._makeReq(() => Array.from(this.def.records.values(), (v) => cloneIdbValue(v)));
  }

  getAllKeys() {
    return this._makeReq(() => Array.from(this.def.records.keys(), (k) => _decodeStoredKey(this.def.keyPath, k)));
  }

  count(key) {
    return this._makeReq(() => {
      if (key === undefined) return this.def.records.size;
      const k = Array.isArray(this.def.keyPath) ? JSON.stringify(key) : key;
      return this.def.records.has(k) ? 1 : 0;
    });
  }

  delete(key) {
    this._assertWritable();
    return this._makeReq(() => {
      const k = Array.isArray(this.def.keyPath) ? JSON.stringify(key) : key;
      this.def.records.delete(k);
    });
  }

  clear() {
    this._assertWritable();
    return this._makeReq(() => {
      this.def.records.clear();
    });
  }

  _runCursor(req, tx, getEntries, makeCursorEntry) {
    let entries = null;
    let idx = 0;
    const step = () => {
      tx._pending++;
      tx._gate.then(() => {
        queueMicrotask(() => {
          if (tx._aborted) {
            req.error = makeDomException('Transaction was aborted', 'AbortError');
            if (typeof req.onerror === 'function') {
              const errGen = ++tx._callbackGen;
              tx._inCallback++;
              tx._active = true;
              try {
                req.onerror({ target: req });
              } finally {
                tx._inCallback--;
                _deactivateTxAfterMicrotask(tx, errGen);
              }
            }
            tx._pending--;
            tx._maybeScheduleComplete();
            return;
          }
          tx._ensureStarted();
          const gen = ++tx._callbackGen;
          tx._inCallback++;
          tx._active = true;
          try {
            if (!entries) entries = getEntries();
            if (idx >= entries.length) {
              req.result = null;
              if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
            } else {
              const entry = entries[idx++];
              req.result = makeCursorEntry(entry, step);
              if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
            }
          } catch (err) {
            req.error = err;
            if (typeof req.onerror === 'function') req.onerror({ target: req });
            if (!tx._aborted && !tx._finished) tx._failWithError(err);
          } finally {
            tx._inCallback--;
            tx._pending--;
            _deactivateTxAfterMicrotask(tx, gen);
            tx._maybeScheduleComplete();
          }
        });
      });
    };
    step();
    return req;
  }

  index(indexName) {
    const idxDef = this.def.indexes.get(indexName);
    if (!idxDef) throw new Error(`Index "${indexName}" not found on store "${this.def.name}"`);
    const self = this;
    return {
      getAll(queryKey) {
        return self._makeReq(() => {
          const out = [];
          for (const rec of self.def.records.values()) {
            if (queryKey === undefined || rec[idxDef.keyPath] === queryKey) {
              out.push(cloneIdbValue(rec));
            }
          }
          return out;
        });
      },
      openCursor(queryKey = null, direction = 'next') {
        self._assertActiveSync();
        const req = { result: null, error: null, onsuccess: null, onerror: null };
        return self._runCursor(
          req,
          self.tx,
          () => {
            const entries = Array.from(self.def.records.entries())
              .filter(([, rec]) => queryKey === null || queryKey === undefined || rec[idxDef.keyPath] === queryKey);
            entries.sort((a, b) => {
              const va = a[1][idxDef.keyPath] ?? 0;
              const vb = b[1][idxDef.keyPath] ?? 0;
              if (va === vb) return 0;
              return direction === 'prev' ? (va < vb ? 1 : -1) : (va > vb ? 1 : -1);
            });
            return entries;
          },
          ([pk, val], step) => ({
            primaryKey: _decodeStoredKey(self.def.keyPath, pk),
            key: val[idxDef.keyPath],
            value: cloneIdbValue(val),
            delete: () => {
              self._assertWritable();
              return self._makeReq(() => {
                self.def.records.delete(pk);
              });
            },
            continue: () => {
              self._assertActiveSync();
              step();
            }
          })
        );
      }
    };
  }

  openCursor() {
    this._assertActiveSync();
    const req = { result: null, error: null, onsuccess: null, onerror: null };
    return this._runCursor(
      req,
      this.tx,
      () => Array.from(this.def.records.entries()),
      ([pk, val], step) => ({
        primaryKey: Array.isArray(this.def.keyPath) ? JSON.parse(pk) : pk,
        value: cloneIdbValue(val),
        delete: () => {
          this._assertWritable();
          return this._makeReq(() => {
            this.def.records.delete(pk);
          });
        },
        continue: () => {
          this._assertActiveSync();
          step();
        }
      })
    );
  }
}

function _createDbInstance(name) {
  if (!_idbDatabases.has(name)) {
    _idbDatabases.set(name, { version: 0, stores: new Map(), rwTail: Promise.resolve() });
  }
  const state = _idbDatabases.get(name);
  const instance = {
    state,
    _closed: false,
    objectStoreNames: {
      contains: (storeName) => state.stores.has(storeName)
    },
    createObjectStore(storeName, options = {}) {
      const def = {
        name: storeName,
        keyPath: options.keyPath || 'id',
        records: new Map(),
        indexes: new Map()
      };
      state.stores.set(storeName, def);
      return {
        keyPath: def.keyPath,
        indexNames: {
          contains: (indexName) => def.indexes.has(indexName)
        },
        createIndex(indexName, keyPath, opts = {}) {
          def.indexes.set(indexName, { name: indexName, keyPath, opts });
        },
        deleteIndex(indexName) {
          def.indexes.delete(indexName);
        }
      };
    },
    deleteObjectStore(storeName) {
      state.stores.delete(storeName);
    },
    transaction(storeNames, mode = 'readonly') {
      if (instance._closed) {
        throw makeDomException('Database connection is closing or closed.', 'InvalidStateError');
      }
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      let release = null;
      const isReadWrite = mode === 'readwrite';
      const gate = state.rwTail;
      if (isReadWrite) {
        state.rwTail = new Promise((r) => { release = r; });
      }
      let snapshots = null;
      let started = false;
      const tx = {
        mode,
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        _gate: gate,
        _pending: 0,
        _inCallback: 0,
        _callbackGen: 0,
        _active: true,
        _aborted: false,
        _finished: false,
        _completeScheduled: false,
        _ensureStarted() {
          if (started) return;
          started = true;
          if (isReadWrite) {
            snapshots = new Map();
            for (const sName of names) {
              const def = state.stores.get(sName);
              if (def) {
                snapshots.set(sName, new Map(def.records));
              }
            }
          }
        },
        _rollback() {
          if (!snapshots) return;
          for (const [sName, prevMap] of snapshots.entries()) {
            const def = state.stores.get(sName);
            if (def) def.records = prevMap;
          }
          snapshots = null;
        },
        _finishRelease() {
          tx._active = false;
          if (release) {
            const rel = release;
            release = null;
            rel();
          }
        },
        _failWithError(err) {
          if (tx._finished || tx._aborted) return;
          tx.error = err;
          if (typeof tx.onerror === 'function') tx.onerror({ target: tx });
          tx.abort();
        },
        abort() {
          if (tx._finished || tx._aborted) return;
          tx._aborted = true;
          tx._active = false;
          tx._rollback();
          queueMicrotask(() => {
            if (tx._finished) return;
            if (tx._pending === 0) {
              tx._finished = true;
              tx._finishRelease();
              if (typeof tx.onabort === 'function') tx.onabort({ target: tx });
            }
          });
        },
        _maybeScheduleComplete() {
          if (tx._finished || tx._pending > 0 || tx._inCallback > 0) return;
          if (tx._aborted) {
            tx._finished = true;
            tx._finishRelease();
            if (typeof tx.onabort === 'function') tx.onabort({ target: tx });
            return;
          }
          if (tx._completeScheduled) return;
          tx._completeScheduled = true;
          queueMicrotask(() => {
            tx._completeScheduled = false;
            if (tx._finished || tx._pending > 0 || tx._inCallback > 0) return;
            if (tx._aborted) {
              tx._finished = true;
              tx._finishRelease();
              if (typeof tx.onabort === 'function') tx.onabort({ target: tx });
              return;
            }
            tx._finished = true;
            tx._finishRelease();
            if (typeof tx.oncomplete === 'function') tx.oncomplete({ target: tx });
          });
        }
      };
      tx.objectStore = (storeName) => {
        if (!names.includes(storeName)) {
          throw new Error(`Store "${storeName}" not in transaction`);
        }
        const def = state.stores.get(storeName);
        if (!def) throw new Error(`Store "${storeName}" not found`);
        return new MockObjectStore(def, tx);
      };
      // 同步微任务周期结束后立即失活（匹配 IDB 规范：跨非 IDB await / 外部微任务自动抛 TransactionInactiveError）
      queueMicrotask(() => {
        if (tx._inCallback === 0 && tx._callbackGen === 0) tx._active = false;
        gate.then(() => {
          queueMicrotask(() => tx._maybeScheduleComplete());
        });
      });
      return tx;
    },
    close() {
      instance._closed = true;
    },
    onversionchange: null,
    onclose: null
  };
  return instance;
}

const mockIndexedDB = {
  open(name, version = 1) {
    const req = {
      result: null,
      error: null,
      onupgradeneeded: null,
      onsuccess: null,
      onerror: null,
      onblocked: null
    };
    queueMicrotask(() => {
      const db = _createDbInstance(name);
      const oldVersion = db.state.version;
      req.result = db;
      if (version > oldVersion) {
        const prevStores = new Map();
        for (const [sName, sDef] of db.state.stores.entries()) {
          prevStores.set(sName, {
            name: sDef.name,
            keyPath: sDef.keyPath,
            records: new Map(sDef.records),
            indexes: new Map(sDef.indexes)
          });
        }
        db.state.version = version;
        req.transaction = {
          mode: 'versionchange',
          objectStore(storeName) {
            const def = db.state.stores.get(storeName);
            if (!def) throw new Error(`Store "${storeName}" not found`);
            return {
              name: def.name,
              keyPath: def.keyPath,
              indexNames: {
                contains: (indexName) => def.indexes.has(indexName)
              },
              createIndex(indexName, keyPath, opts = {}) {
                def.indexes.set(indexName, { name: indexName, keyPath, opts });
              },
              deleteIndex(indexName) {
                def.indexes.delete(indexName);
              },
              delete(key) {
                const k = Array.isArray(def.keyPath) ? JSON.stringify(key) : key;
                def.records.delete(k);
                const r = { result: undefined, onsuccess: null, onerror: null };
                queueMicrotask(() => { if (typeof r.onsuccess === 'function') r.onsuccess({ target: r }); });
                return r;
              },
              get(key) {
                const k = Array.isArray(def.keyPath) ? JSON.stringify(key) : key;
                const r = { result: cloneIdbValue(def.records.get(k)), onsuccess: null, onerror: null };
                queueMicrotask(() => { if (typeof r.onsuccess === 'function') r.onsuccess({ target: r }); });
                return r;
              },
              put(record) {
                const cloned = cloneIdbValue(record);
                const k = _extractKey(def.keyPath, cloned);
                def.records.set(k, cloned);
                const r = { result: _decodeStoredKey(def.keyPath, k), onsuccess: null, onerror: null };
                queueMicrotask(() => { if (typeof r.onsuccess === 'function') r.onsuccess({ target: r }); });
                return r;
              }
            };
          }
        };
        try {
          if (typeof req.onupgradeneeded === 'function') {
            req.onupgradeneeded({ target: req, oldVersion, newVersion: version });
          }
        } catch (upgradeErr) {
          db.state.version = oldVersion;
          db.state.stores = prevStores;
          req.transaction = null;
          req.error = upgradeErr;
          if (typeof req.onerror === 'function') req.onerror({ target: req });
          return;
        }
        req.transaction = null;
      }
      if (typeof req.onsuccess === 'function') {
        req.onsuccess({ target: req });
      }
    });
    return req;
  },
  _databases: _idbDatabases,
  _reset() {
    _idbDatabases.clear();
  }
};

function resetMockPersistence() {
  _idbDatabases.clear();
  _bcRegistry.clear();
}

module.exports = {
  MockBroadcastChannel,
  mockIndexedDB,
  resetMockPersistence,
  cloneIdbValue
};
