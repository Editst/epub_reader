/**
 * test/helpers/test_bootstrap.js
 * 幂等全局测试环境引导：允许 test/run_tests.js 全量运行，也支持单文件独立执行
 * （例如 `node --require ./test/helpers/test_bootstrap.js --test test/suites/.../*.test.js`）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const events = require('node:events');

const { MockBroadcastChannel, mockIndexedDB, resetMockPersistence } = require('./mock_indexeddb');
const { createMockDocument } = require('./browser_env');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function loadWindowExport(relPath, exportName) {
  const fullPath = path.resolve(REPO_ROOT, relPath);
  const code = fs.readFileSync(fullPath, 'utf8');
  vm.runInThisContext(code, { filename: fullPath });
  return global[exportName];
}

function bootstrapTestEnv() {
  if (global.__EPUB_TEST_BOOTSTRAPPED__) {
    return global.__EPUB_TEST_BOOTSTRAP_META__;
  }
  global.__EPUB_TEST_BOOTSTRAPPED__ = true;

  if (typeof events.setMaxListeners === 'function') events.setMaxListeners(64);

  global.chrome = {
    runtime: { getURL: (p) => `chrome-extension://test/${p}`, lastError: null },
    tabs: { create: () => {} }
  };
  global.document = createMockDocument().document;
  if (!global.crypto || !global.crypto.subtle) {
    const nodeCrypto = require('node:crypto');
    global.crypto = nodeCrypto.webcrypto || {
      randomUUID: () => nodeCrypto.randomUUID(),
      subtle: {
        digest: async (alg, data) => nodeCrypto
          .createHash(String(alg || 'SHA-256').toLowerCase().replace('-', ''))
          .update(Buffer.from(data))
          .digest().buffer
      }
    };
  }
  global.TextEncoder = class { encode(s) { return Buffer.from(s, 'utf8'); } };
  global.BroadcastChannel = MockBroadcastChannel;
  global.indexedDB = mockIndexedDB;
  global.window = global;

  global.Utils = loadWindowExport('src/utils/utils.js', 'Utils');
  global.EpubSanitizer = loadWindowExport('src/engine/epub-sanitizer.js', 'EpubSanitizer');
  global.EpubZip = loadWindowExport('src/engine/epub-zip.js', 'EpubZip');
  global.EpubAnchor = loadWindowExport('src/engine/epub-anchor.js', 'EpubAnchor');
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
  resetAll();

  const initialStorageMethods = Object.fromEntries(
    Object.entries(global.EpubStorage).filter(([, v]) => typeof v === 'function')
  );
  const initialUtilsKeys = Object.keys(global.Utils).filter((k) => typeof global.Utils[k] === 'function');

  const meta = { initialStorageMethods, initialUtilsKeys, resetAll };
  global.__EPUB_TEST_BOOTSTRAP_META__ = meta;
  return meta;
}

module.exports = bootstrapTestEnv();
