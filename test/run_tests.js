'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// ── Chrome Storage Local Mock (仅供 LegacyMigration 兼容与测试用) ───────────
const _store = {};
const _mockChrome = {
  storage: {
    local: {
      get(keys, cb) {
        const result = {};
        if (keys === null) {
          Object.assign(result, _store);
        } else {
          [].concat(keys).forEach((k) => { if (_store[k] !== undefined) result[k] = _store[k]; });
        }
        cb(result);
      },
      set(data, cb) { Object.assign(_store, data); if (cb) cb(); },
      remove(keys, cb) { [].concat(keys).forEach((k) => delete _store[k]); if (cb) cb(); },
      _reset() { Object.keys(_store).forEach((k) => delete _store[k]); },
      get _data() { return _store; }
    }
  },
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
  global.crypto = {
    randomUUID: () => 'uuid-' + Math.random().toString(36).slice(2, 10),
    subtle: {
      digest: async () => new Uint8Array(32).fill(0xab).buffer
    }
  };
}
global.TextEncoder = class { encode(s) { return Buffer.from(s, 'utf8'); } };

// ── BroadcastChannel Mock ────────────────────────────────────────────────────
const _bcRegistry = new Map();
class MockBroadcastChannel {
  constructor(name) {
    this.name = name;
    this.onmessage = null;
    if (!_bcRegistry.has(name)) _bcRegistry.set(name, new Set());
    _bcRegistry.get(name).add(this);
  }
  postMessage(data) {
    const peers = _bcRegistry.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer !== this && typeof peer.onmessage === 'function') {
        setImmediate(() => peer.onmessage({ data }));
      }
    }
  }
  close() {
    const peers = _bcRegistry.get(this.name);
    if (peers) peers.delete(this);
  }
}
global.BroadcastChannel = MockBroadcastChannel;

// ── In-Memory IndexedDB Mock (支持 v4/v5 增量升级、复合主键、索引与多表事务) ─
const _idbDatabases = new Map();

function _extractKey(keyPath, record) {
  if (!record || typeof record !== 'object') return undefined;
  if (Array.isArray(keyPath)) {
    return JSON.stringify(keyPath.map((k) => record[k]));
  }
  return record[keyPath];
}

function _encodeSingleKey(val) {
  return JSON.stringify(val);
}

class MockObjectStore {
  constructor(storeDef, tx) {
    this.def = storeDef;
    this.keyPath = storeDef.keyPath;
    this.tx = tx;
  }

  _makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    const tx = this.tx;
    tx._pending++;
    tx._gate.then(() => {
      queueMicrotask(() => {
        try {
          req.result = executor();
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        } catch (err) {
          req.error = err;
          if (typeof req.onerror === 'function') req.onerror({ target: req });
        } finally {
          tx._pending--;
          tx._maybeScheduleComplete();
        }
      });
    });
    return req;
  }

  put(record) {
    return this._makeReq(() => {
      const k = _extractKey(this.def.keyPath, record);
      this.def.records.set(k, record);
      return k;
    });
  }

  get(key) {
    return this._makeReq(() => {
      const k = Array.isArray(this.def.keyPath) ? JSON.stringify(key) : key;
      return this.def.records.get(k);
    });
  }

  getAll() {
    return this._makeReq(() => Array.from(this.def.records.values()));
  }

  count(key) {
    return this._makeReq(() => {
      if (key === undefined) return this.def.records.size;
      const k = Array.isArray(this.def.keyPath) ? JSON.stringify(key) : key;
      return this.def.records.has(k) ? 1 : 0;
    });
  }

  delete(key) {
    return this._makeReq(() => {
      const k = Array.isArray(this.def.keyPath) ? JSON.stringify(key) : key;
      this.def.records.delete(k);
    });
  }

  clear() {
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
              out.push(rec);
            }
          }
          return out;
        });
      },
      openCursor(queryKey = null, direction = 'next') {
        const req = { result: null, error: null, onsuccess: null, onerror: null };
        const tx = self.tx;
        let entries = null;
        let idx = 0;
        const step = () => {
          tx._pending++;
          tx._gate.then(() => {
            queueMicrotask(() => {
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
                tx._pending--;
                tx._maybeScheduleComplete();
                return;
              }
              const [pk, val] = entries[idx++];
              req.result = {
                primaryKey: pk,
                key: val[idxDef.keyPath],
                value: val,
                delete: () => { self.def.records.delete(pk); },
                continue: () => step()
              };
              if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
              tx._pending--;
              tx._maybeScheduleComplete();
            });
          });
        };
        step();
        return req;
      }
    };
  }

  openCursor() {
    const req = { result: null, error: null, onsuccess: null, onerror: null };
    const tx = this.tx;
    let entries = null;
    let idx = 0;
    const step = () => {
      tx._pending++;
      tx._gate.then(() => {
        queueMicrotask(() => {
          if (!entries) entries = Array.from(this.def.records.entries());
          if (idx >= entries.length) {
            req.result = null;
            if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
            tx._pending--;
            tx._maybeScheduleComplete();
            return;
          }
          const [pk, val] = entries[idx++];
          req.result = {
            primaryKey: Array.isArray(this.def.keyPath) ? JSON.parse(pk) : pk,
            value: val,
            delete: () => { this.def.records.delete(pk); },
            continue: () => step()
          };
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
          tx._pending--;
          tx._maybeScheduleComplete();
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
  return {
    state,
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
        createIndex(indexName, keyPath, opts = {}) {
          def.indexes.set(indexName, { name: indexName, keyPath, opts });
        }
      };
    },
    deleteObjectStore(storeName) {
      state.stores.delete(storeName);
    },
    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      let release = null;
      const isReadWrite = mode === 'readwrite';
      const gate = isReadWrite ? state.rwTail : Promise.resolve();
      if (isReadWrite) {
        state.rwTail = new Promise((r) => { release = r; });
      }
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        _gate: gate,
        _pending: 0,
        _finished: false,
        _completeTimer: null,
        _maybeScheduleComplete() {
          if (tx._finished || tx._pending > 0) return;
          if (tx._completeTimer) clearTimeout(tx._completeTimer);
          tx._completeTimer = setTimeout(() => {
            tx._completeTimer = null;
            if (tx._finished || tx._pending > 0) return;
            tx._finished = true;
            if (release) release();
            if (typeof tx.oncomplete === 'function') tx.oncomplete();
          }, 0);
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
      gate.then(() => {
        queueMicrotask(() => tx._maybeScheduleComplete());
      });
      return tx;
    },
    close() {},
    onversionchange: null,
    onclose: null
  };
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
        db.state.version = version;
        if (typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded({ target: req, oldVersion, newVersion: version });
        }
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
global.LegacyMigration = loadWindowExport('src/utils/legacy-migration.js', 'LegacyMigration');
global.EpubStorage = loadWindowExport('src/utils/storage.js', 'EpubStorage');

function resetAll() {
  chrome.storage.local._reset();
  _idbDatabases.clear();
  _bcRegistry.clear();
  if (global.LegacyMigration && typeof global.LegacyMigration.resetState === 'function') {
    global.LegacyMigration.resetState();
  }
  EpubStorage._dbPromise = null;
  EpubStorage._retryCount = 0;
  EpubStorage._retryEpoch = 0;
  EpubStorage._syncChannel = null;
  EpubStorage._syncListeners = new Set();
  EpubStorage._childWriteQueues = new Map();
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

findTestFiles('test/suites')
  .sort()
  .forEach((filePath) => {
    const absPath = path.resolve(filePath);
    require(absPath);
  });
