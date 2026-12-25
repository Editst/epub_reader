'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const events = require('node:events');

const { MockBroadcastChannel, mockIndexedDB, resetMockPersistence } = require('./helpers/mock_indexeddb');
const { createMockDocument } = require('./helpers/browser_env');

if (typeof events.setMaxListeners === 'function') events.setMaxListeners(64);

global.chrome = { runtime: { getURL: (p) => `chrome-extension://test/${p}`, lastError: null }, tabs: { create: () => {} } };
global.document = createMockDocument().document;
if (!global.crypto || !global.crypto.subtle) {
  const nodeCrypto = require('node:crypto');
  global.crypto = nodeCrypto.webcrypto || {
    randomUUID: () => nodeCrypto.randomUUID(),
    subtle: { digest: async (alg, data) => nodeCrypto.createHash(String(alg || 'SHA-256').toLowerCase().replace('-', '')).update(Buffer.from(data)).digest().buffer }
  };
}
global.TextEncoder = class { encode(s) { return Buffer.from(s, 'utf8'); } };
global.BroadcastChannel = MockBroadcastChannel;
global.indexedDB = mockIndexedDB;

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
  resetMockPersistence();
  EpubStorage._db = null;
  EpubStorage._dbPromise = null;
  EpubStorage._retryCount = 0;
  EpubStorage._retryEpoch = 0;
  EpubStorage._syncChannel = null;
  EpubStorage._syncListeners = new Set();
  EpubStorage._pendingReplayPromise = null;
  EpubStorage._pendingFlushSeq = 0;
}
global.resetAll = resetAll;

function findTestFiles(dir, out = []) {
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, file.name);
    if (file.isDirectory()) findTestFiles(fullPath, out);
    else if (file.name.endsWith('.test.js')) out.push(fullPath);
  }
  return out;
}

resetAll();

const _initialStorageMethods = Object.fromEntries(
  Object.entries(global.EpubStorage).filter(([, v]) => typeof v === 'function')
);
const _initialUtilsKeys = Object.keys(global.Utils).filter((k) => typeof global.Utils[k] === 'function');

findTestFiles('test/suites').sort().forEach((filePath) => {
  require(path.resolve(filePath));
});

test.after(() => {
  for (const [name, fn] of Object.entries(_initialStorageMethods)) {
    assert.equal(global.EpubStorage[name], fn, `全局 EpubStorage.${name} 在某测试套件中被篡改且未还原`);
  }
  for (const name of _initialUtilsKeys) {
    assert.equal(typeof global.Utils[name], 'function', `全局 Utils.${name} 在某测试套件中被丢失或覆盖`);
  }
});
