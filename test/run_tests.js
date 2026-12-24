'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const events = require('node:events');

if (typeof events.setMaxListeners === 'function') {
  events.setMaxListeners(64);
}

// ── Chrome Extension API Mock ────────────────────────────────────────────────
const _mockChrome = {
  runtime: { getURL: (p) => `chrome-extension://test/${p}`, lastError: null },
  tabs: { create: () => {} }
};
global.chrome = _mockChrome;

global.document = {
  createElement() {
    const el = {
      textContent: '',
      get innerHTML() {
        return this.textContent
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
      }
    };
    return el;
  }
};

if (!global.crypto || !global.crypto.subtle) {
  const nodeCrypto = require('node:crypto');
  global.crypto = nodeCrypto.webcrypto || {
    randomUUID: () => nodeCrypto.randomUUID(),
    subtle: {
      digest: async (alg, data) => {
        const name = String(alg || 'SHA-256').toLowerCase().replace('-', '');
        const buf = nodeCrypto.createHash(name).update(Buffer.from(data)).digest();
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      }
    }
  };
}
global.TextEncoder = class { encode(s) { return Buffer.from(s, 'utf8'); } };

// Node 18/20 缺少原生 DecompressionStream('deflate-raw') 时，桥接 node:zlib 保持测试基座可用
if (typeof global.DecompressionStream === 'function') {
  let supportsDeflateRaw = true;
  try { new global.DecompressionStream('deflate-raw'); } catch (_) { supportsDeflateRaw = false; }
  if (!supportsDeflateRaw) {
    const NativeDS = global.DecompressionStream;
    const nodeZlib = require('node:zlib');
    const { TransformStream } = require('node:stream/web');
    global.DecompressionStream = class DecompressionStreamPolyfill {
      constructor(format) {
        if (format !== 'deflate-raw') return new NativeDS(format);
        const chunks = [];
        const ts = new TransformStream({
          transform(chunk) { chunks.push(Buffer.from(chunk)); },
          flush(controller) {
            const out = nodeZlib.inflateRawSync(Buffer.concat(chunks));
            controller.enqueue(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
          }
        });
        this.readable = ts.readable;
        this.writable = ts.writable;
      }
    };
  }
}


// ── BroadcastChannel Mock ────────────────────────────────────────────────────
const _bcRegistry = new Map();
function _makeDomException(message, name) {
  if (typeof DOMException === 'function') {
    return new DOMException(message, name);
  }
  const err = new Error(message);
  err.name = name;
  return err;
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
      throw _makeDomException('BroadcastChannel is closed', 'InvalidStateError');
    }
    const cloned = _cloneIdbValue(data);
    const peers = _bcRegistry.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer !== this && !peer._closed && typeof peer.onmessage === 'function') {
        const msgCopy = _cloneIdbValue(cloned);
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
global.BroadcastChannel = MockBroadcastChannel;

// ── In-Memory IndexedDB Mock (支持 v4/v5 增量升级、事务回滚、失活检查与克隆语义) ─
const _idbDatabases = new Map();

function _isMockBlobLike(val) {
  return Boolean(
    val &&
    typeof val === 'object' &&
    !(val instanceof Blob) &&
    Number.isFinite(val.size) &&
    (typeof val.arrayBuffer === 'function' || typeof val.slice === 'function')
  );
}

function _cloneIdbValue(val) {
  if (val === null || typeof val !== 'object') {
    if (typeof val === 'function' || typeof val === 'symbol') {
      throw _makeDomException('Failed to clone non-serializable value', 'DataCloneError');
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
    return val.map((item) => _cloneIdbValue(item));
  }
  const proto = Object.getPrototypeOf(val);
  if (proto === Object.prototype || proto === null) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = _cloneIdbValue(v);
    }
    return out;
  }
  return structuredClone(val);
}

function _extractKey(keyPath, record) {
  if (!record || typeof record !== 'object') {
    throw _makeDomException('Evaluating the object store key path did not yield a value.', 'DataError');
  }
  if (Array.isArray(keyPath)) {
    const parts = keyPath.map((k) => record[k]);
    if (parts.some((v) => v === undefined || v === null)) {
      throw _makeDomException('Composite key path contains undefined/null segment.', 'DataError');
    }
    return JSON.stringify(parts);
  }
  const key = record[keyPath];
  if (key === undefined || key === null) {
    throw _makeDomException(`Missing required keyPath "${keyPath}"`, 'DataError');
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
      throw _makeDomException('The transaction is not active.', 'TransactionInactiveError');
    }
  }

  _assertWritable() {
    this._assertActiveSync();
    if (this.tx.mode !== 'readwrite') {
      throw _makeDomException('Attempted to mutate in a readonly transaction.', 'ReadOnlyError');
    }
  }

  _makeReq(executor) {
    this._assertActiveSync();
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    const tx = this.tx;
    tx._pending++;
    tx._gate.then(() => {
      queueMicrotask(() => {
        if (tx._aborted) {
          const abortErr = _makeDomException('Transaction was aborted', 'AbortError');
          req.error = abortErr;
          if (typeof req.onerror === 'function') {
            tx._inCallback++;
            try { req.onerror({ target: req }); } finally { tx._inCallback--; }
          }
          tx._pending--;
          tx._maybeScheduleComplete();
          return;
        }
        tx._ensureStarted();
        tx._inCallback++;
        try {
          req.result = executor();
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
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
          tx._maybeScheduleComplete();
        }
      });
    });
    return req;
  }

  put(record) {
    this._assertWritable();
    const cloned = _cloneIdbValue(record);
    return this._makeReq(() => {
      const k = _extractKey(this.def.keyPath, cloned);
      this.def.records.set(k, cloned);
      return k;
    });
  }

  add(record) {
    this._assertWritable();
    const cloned = _cloneIdbValue(record);
    return this._makeReq(() => {
      const k = _extractKey(this.def.keyPath, cloned);
      if (this.def.records.has(k)) {
        throw _makeDomException('Key already exists in object store', 'ConstraintError');
      }
      this.def.records.set(k, cloned);
      return k;
    });
  }

  get(key) {
    return this._makeReq(() => {
      const k = Array.isArray(this.def.keyPath) ? JSON.stringify(key) : key;
      return _cloneIdbValue(this.def.records.get(k));
    });
  }

  getAll() {
    return this._makeReq(() => Array.from(this.def.records.values(), (v) => _cloneIdbValue(v)));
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
              out.push(_cloneIdbValue(rec));
            }
          }
          return out;
        });
      },
      openCursor(queryKey = null, direction = 'next') {
        self._assertActiveSync();
        const req = { result: null, error: null, onsuccess: null, onerror: null };
        const tx = self.tx;
        let entries = null;
        let idx = 0;
        const step = () => {
          tx._pending++;
          tx._gate.then(() => {
            queueMicrotask(() => {
              if (tx._aborted) {
                req.error = _makeDomException('Transaction was aborted', 'AbortError');
                if (typeof req.onerror === 'function') {
                  tx._inCallback++;
                  try { req.onerror({ target: req }); } finally { tx._inCallback--; }
                }
                tx._pending--;
                tx._maybeScheduleComplete();
                return;
              }
              tx._ensureStarted();
              tx._inCallback++;
              try {
                if (!entries) {
                  entries = Array.from(self.def.records.entries())
                    .filter(([, rec]) => queryKey === null || queryKey === undefined || rec[idxDef.keyPath] === queryKey);
                  entries.sort((a, b) => {
                    const va = a[1][idxDef.keyPath] ?? 0;
                    const vb = b[1][idxDef.keyPath] ?? 0;
                    if (va === vb) return 0;
                    return direction === 'prev' ? (va < vb ? 1 : -1) : (va > vb ? 1 : -1);
                  });
                }
                if (idx >= entries.length) {
                  req.result = null;
                  if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
                } else {
                  const [pk, val] = entries[idx++];
                  req.result = {
                    primaryKey: _decodeStoredKey(self.def.keyPath, pk),
                    key: val[idxDef.keyPath],
                    value: _cloneIdbValue(val),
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
                  };
                  if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
                }
              } catch (err) {
                req.error = err;
                if (typeof req.onerror === 'function') req.onerror({ target: req });
                if (!tx._aborted && !tx._finished) tx._failWithError(err);
              } finally {
                tx._inCallback--;
                tx._pending--;
                tx._maybeScheduleComplete();
              }
            });
          });
        };
        step();
        return req;
      }
    };
  }

  openCursor() {
    this._assertActiveSync();
    const req = { result: null, error: null, onsuccess: null, onerror: null };
    const tx = this.tx;
    let entries = null;
    let idx = 0;
    const step = () => {
      tx._pending++;
      tx._gate.then(() => {
        queueMicrotask(() => {
          if (tx._aborted) {
            req.error = _makeDomException('Transaction was aborted', 'AbortError');
            if (typeof req.onerror === 'function') {
              tx._inCallback++;
              try { req.onerror({ target: req }); } finally { tx._inCallback--; }
            }
            tx._pending--;
            tx._maybeScheduleComplete();
            return;
          }
          tx._ensureStarted();
          tx._inCallback++;
          try {
            if (!entries) entries = Array.from(this.def.records.entries());
            if (idx >= entries.length) {
              req.result = null;
              if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
            } else {
              const [pk, val] = entries[idx++];
              req.result = {
                primaryKey: Array.isArray(this.def.keyPath) ? JSON.parse(pk) : pk,
                value: _cloneIdbValue(val),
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
              };
              if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
            }
          } catch (err) {
            req.error = err;
            if (typeof req.onerror === 'function') req.onerror({ target: req });
            if (!tx._aborted && !tx._finished) tx._failWithError(err);
          } finally {
            tx._inCallback--;
            tx._pending--;
            tx._maybeScheduleComplete();
          }
        });
      });
    };
    step();
    return req;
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
        throw _makeDomException('Database connection is closing or closed.', 'InvalidStateError');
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
            if (def) {
              def.records = prevMap;
            }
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
      // 同步创建周期结束后才根据 pending 决定是否自动提交；若期间有 await 非 IDB 微任务，会在第2个微任务检查点自动失活提交
      queueMicrotask(() => {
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

global.indexedDB = {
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
                const r = { result: _cloneIdbValue(def.records.get(k)), onsuccess: null, onerror: null };
                queueMicrotask(() => { if (typeof r.onsuccess === 'function') r.onsuccess({ target: r }); });
                return r;
              },
              put(record) {
                const cloned = _cloneIdbValue(record);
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

function loadWindowExport(filePath, exportName) {
  const code = fs.readFileSync(filePath, 'utf8');
  vm.runInThisContext(code, { filename: filePath });
  return global[exportName];
}

global.window = global;
global.Utils = loadWindowExport('src/utils/utils.js', 'Utils');
global.EpubSanitizer = loadWindowExport('src/engine/epub-sanitizer.js', 'EpubSanitizer');
global.EpubZip = loadWindowExport('src/engine/epub-zip.js', 'EpubZip');
global.EpubStorage = loadWindowExport('src/utils/storage.js', 'EpubStorage');

function resetAll() {
  _idbDatabases.clear();
  _bcRegistry.clear();
  EpubStorage._db = null;
  EpubStorage._dbPromise = null;
  EpubStorage._retryCount = 0;
  EpubStorage._retryEpoch = 0;
  EpubStorage._syncChannel = null;
  EpubStorage._syncListeners = new Set();
  EpubStorage._childWriteQueues = new Map();
  EpubStorage._pendingReplayPromise = null;
  EpubStorage._pendingFlushSeq = 0;
}
global.resetAll = resetAll;

function findTestFiles(dir) {
  let results = [];
  const list = fs.readdirSync(dir, { withFileTypes: true });
  list.forEach((file) => {
    const fullPath = path.join(dir, file.name);
    if (file.isDirectory()) {
      results = results.concat(findTestFiles(fullPath));
    } else if (file.name.endsWith('.test.js')) {
      results.push(fullPath);
    }
  });
  return results;
}

resetAll();

const _initialStorageMethods = Object.fromEntries(
  Object.entries(global.EpubStorage).filter(([, v]) => typeof v === 'function')
);
const _initialUtilsKeys = Object.keys(global.Utils).filter((k) => typeof global.Utils[k] === 'function');

findTestFiles('test/suites')
  .sort()
  .forEach((filePath) => {
    const absPath = path.resolve(filePath);
    require(absPath);
  });

const _nodeTest = require('node:test');
const _assert = require('node:assert/strict');
_nodeTest.after(() => {
  for (const [name, fn] of Object.entries(_initialStorageMethods)) {
    _assert.equal(global.EpubStorage[name], fn, `全局 EpubStorage.${name} 在某测试套件中被篡改且未还原`);
  }
  for (const name of _initialUtilsKeys) {
    _assert.equal(typeof global.Utils[name], 'function', `全局 Utils.${name} 在某测试套件中被丢失或覆盖`);
  }
});
