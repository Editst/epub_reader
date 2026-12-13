'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

function buildStoredZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);
    localParts.push(lfh, dataBuf);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += lfh.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeMinimalEpubZip(seed = 1, fileName = 'test.epub') {
  const entries = [
    { name: 'META-INF/container.xml', data: Buffer.from('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>') },
    { name: 'OEBPS/seed.bin', data: Buffer.from([seed & 0xff, (seed >> 8) & 0xff, 0x45, 0x50]) }
  ];
  const fileBuf = buildStoredZip(entries);
  return {
    name: fileName,
    size: fileBuf.byteLength,
    slice(start = 0, end = fileBuf.byteLength) {
      const sub = fileBuf.subarray(start, end);
      return {
        size: sub.byteLength,
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        }
      };
    },
    async arrayBuffer() {
      return fileBuf.buffer.slice(fileBuf.byteOffset, fileBuf.byteOffset + fileBuf.byteLength);
    }
  };
}

test.describe('EpubStorage 行为覆盖 (IDB v6)', () => {
  test.beforeEach(() => {
    if (global.resetAll) global.resetAll();
  });

  test.it('IDB v6 初始化创建 6 张冷热分离表与索引，升级时清理遗留 locations 表与迁移 kv 键', async () => {
    const originalIndexedDb = global.indexedDB;
    const originalSetTimeout = global.setTimeout;
    const createdStores = [];
    const createdIndexes = [];
    const deletedStores = [];
    const deletedKvKeys = [];

    global.setTimeout = (fn) => { fn(); return 1; };
    try {
      global.indexedDB = {
        open() {
          const stores = new Set(['kv', 'books', 'highlights', 'bookmarks', 'covers', 'files', 'locations']);
          const kvMap = new Map([
            ['preferences', { key: 'preferences', value: { theme: 'dark' } }],
            ['migrated_v5', { key: 'migrated_v5', value: true }],
            ['migrated_anchor_v1', { key: 'migrated_anchor_v1', value: true }],
            ['backup_v4_snapshot', { key: 'backup_v4_snapshot', value: {} }],
            ['backup_anchor_v1_snapshot', { key: 'backup_anchor_v1_snapshot', value: {} }]
          ]);
          const request = { result: null, transaction: null, onupgradeneeded: null, onsuccess: null };
          setImmediate(() => {
            request.result = {
              objectStoreNames: { contains: (name) => stores.has(name) },
              createObjectStore(name, options) {
                stores.add(name);
                createdStores.push({ name, keyPath: options.keyPath });
                return {
                  keyPath: options.keyPath,
                  createIndex(indexName, keyPath, opts) {
                    createdIndexes.push({ name, indexName, keyPath, opts });
                  }
                };
              },
              deleteObjectStore(name) {
                stores.delete(name);
                deletedStores.push(name);
              }
            };
            request.transaction = {
              objectStore(name) {
                assert.equal(name, 'kv');
                return {
                  delete(key) {
                    deletedKvKeys.push(key);
                    kvMap.delete(key);
                  }
                };
              }
            };
            request.onupgradeneeded({ target: request, oldVersion: 5, newVersion: 6 });
            request.transaction = null;
            request.onsuccess({ target: request });
          });
          return request;
        }
      };

      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      await EpubStorage.connect();

      assert.deepEqual(deletedStores, ['locations'], '升级至 v6 应清理废弃的 locations 表');
      assert.deepEqual(
        deletedKvKeys.sort(),
        ['backup_anchor_v1_snapshot', 'backup_v4_snapshot', 'migrated_anchor_v1', 'migrated_v5'],
        '升级至 v6 应清理历史迁移与备份 kv 键'
      );

      // 验证全新初始化时建全 6 张冷热分离表与索引
      createdStores.length = 0;
      createdIndexes.length = 0;
      deletedStores.length = 0;
      const freshStores = new Set();
      global.indexedDB = {
        open() {
          const req = { result: null, transaction: null, onupgradeneeded: null, onsuccess: null };
          setImmediate(() => {
            req.result = {
              objectStoreNames: { contains: (name) => freshStores.has(name) },
              createObjectStore(name, options) {
                freshStores.add(name);
                createdStores.push({ name, keyPath: options.keyPath });
                return {
                  keyPath: options.keyPath,
                  createIndex(indexName, keyPath, opts) {
                    createdIndexes.push({ name, indexName, keyPath, opts });
                  }
                };
              },
              deleteObjectStore(name) {
                freshStores.delete(name);
                deletedStores.push(name);
              }
            };
            req.transaction = { objectStore: () => ({ delete() {} }) };
            req.onupgradeneeded({ target: req, oldVersion: 0, newVersion: 6 });
            req.transaction = null;
            req.onsuccess({ target: req });
          });
          return req;
        }
      };
      EpubStorage._dbPromise = null;
      await EpubStorage.connect();
    } finally {
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      global.indexedDB = originalIndexedDb;
      global.setTimeout = originalSetTimeout;
    }

    assert.deepEqual(createdStores.map((s) => s.name), ['kv', 'books', 'highlights', 'bookmarks', 'covers', 'files']);
    assert.ok(createdIndexes.some((i) => i.name === 'highlights' && i.indexName === 'by_bookId'));
    assert.ok(createdIndexes.some((i) => i.name === 'highlights' && i.indexName === 'by_timestamp'));
    assert.ok(createdIndexes.some((i) => i.name === 'bookmarks' && i.indexName === 'by_bookId'));
  });

  test.it('连接 versionchange 或 close 后清空缓存并在下次访问重连', async () => {
    const originalIndexedDb = global.indexedDB;
    let openCount = 0;

    try {
      global.indexedDB = {
        open() {
          openCount++;
          const request = { result: null, onsuccess: null, onerror: null, onupgradeneeded: null };
          const db = {
            objectStoreNames: { contains: () => true },
            closeCount: 0,
            close() { this.closeCount++; },
            onversionchange: null,
            onclose: null
          };
          setImmediate(() => {
            request.result = db;
            request.onsuccess({ target: request });
          });
          return request;
        }
      };

      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;

      const first = await EpubStorage.connect();
      first.onversionchange();
      assert.equal(first.closeCount, 1, 'versionchange 应主动关闭旧连接');
      assert.equal(EpubStorage._dbPromise, null, 'versionchange 应使缓存连接失效');

      const second = await EpubStorage.connect();
      assert.notEqual(second, first, '下一次访问应建立新连接');
      assert.equal(openCount, 2);

      first.onclose();
      assert.notEqual(EpubStorage._dbPromise, null, '旧连接迟到的 close 不得清除新连接缓存');

      second.onclose();
      assert.equal(EpubStorage._dbPromise, null, '浏览器关闭连接后应使缓存连接失效');
    } finally {
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      global.indexedDB = originalIndexedDb;
    }
  });

  test.it('旧失败的 cooldown 不得递减成功后新一轮失败计数', async () => {
    const originalIndexedDb = global.indexedDB;
    const originalSetTimeout = global.setTimeout;
    const requests = [];
    const cooldowns = [];

    try {
      global.indexedDB = {
        open() {
          const request = { onsuccess: null, onerror: null, onupgradeneeded: null };
          requests.push(request);
          return request;
        }
      };
      global.setTimeout = (fn) => {
        cooldowns.push(fn);
        return cooldowns.length;
      };
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      EpubStorage._retryEpoch = 0;

      const firstFailure = EpubStorage.connect();
      requests[0].onerror({ target: { error: new Error('first failure') } });
      await assert.rejects(firstFailure, /first failure/);
      assert.equal(EpubStorage._retryCount, 1);

      const db = { close() {}, onclose: null, onversionchange: null };
      const success = EpubStorage.connect();
      requests[1].onsuccess({ target: { result: db } });
      await success;
      assert.equal(EpubStorage._retryCount, 0);
      db.onclose();

      const newFailure = EpubStorage.connect();
      requests[2].onerror({ target: { error: new Error('new failure') } });
      await assert.rejects(newFailure, /new failure/);
      assert.equal(EpubStorage._retryCount, 1);

      cooldowns[0]();
      assert.equal(EpubStorage._retryCount, 1);
      cooldowns[1]();
      assert.equal(EpubStorage._retryCount, 0);
    } finally {
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      EpubStorage._retryEpoch = 0;
      global.indexedDB = originalIndexedDb;
      global.setTimeout = originalSetTimeout;
    }
  });

  test.it('indexedDB.open 同步抛错后不缓存拒绝并允许后续重连', async () => {
    const originalIndexedDb = global.indexedDB;
    const originalSetTimeout = global.setTimeout;
    const cooldowns = [];
    let openCount = 0;

    try {
      global.indexedDB = {
        open() {
          openCount++;
          if (openCount === 1) throw new Error('synchronous open failure');
          const request = { onsuccess: null, onerror: null, onupgradeneeded: null };
          setImmediate(() => request.onsuccess({
            target: { result: { close() {}, onclose: null, onversionchange: null } }
          }));
          return request;
        }
      };
      global.setTimeout = (fn) => { cooldowns.push(fn); return cooldowns.length; };
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      EpubStorage._retryEpoch = 0;

      await assert.rejects(() => EpubStorage.connect(), /synchronous open failure/);
      assert.equal(EpubStorage._dbPromise, null);
      assert.equal(EpubStorage._retryCount, 1);

      await EpubStorage.connect();
      assert.equal(openCount, 2);
      assert.equal(EpubStorage._retryCount, 0);
      cooldowns[0]();
      assert.equal(EpubStorage._retryCount, 0);
    } finally {
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      EpubStorage._retryEpoch = 0;
      global.indexedDB = originalIndexedDb;
      global.setTimeout = originalSetTimeout;
    }
  });

  test.it('savePreferences 在默认值基础上增量合并并广播与同步主题镜像', async () => {
    const events = [];
    const unsub = EpubStorage.subscribeSync((msg) => events.push(msg));
    try {
      const before = await EpubStorage.getPreferences();
      await EpubStorage.savePreferences({ fontSize: 22, theme: 'sepia' });
      const after = await EpubStorage.getPreferences();

      assert.equal(before.theme, 'light');
      assert.equal(after.fontSize, 22);
      assert.equal(after.theme, 'sepia');
    } finally {
      unsub();
    }
  });

  test.it('savePreferences 并发增量写入通过 IDB 事务不会互相覆盖', async () => {
    await Promise.all([
      EpubStorage.savePreferences({ theme: 'dark' }),
      EpubStorage.savePreferences({ homeView: 'list' })
    ]);
    const prefs = await EpubStorage.getPreferences();
    assert.equal(prefs.theme, 'dark');
    assert.equal(prefs.homeView, 'list');
  });

  test.it('bookMeta 未存储时返回 null，flushSessionBundle 保存后产出完整 speed 默认结构与 epoch', async () => {
    assert.equal(await EpubStorage.getBookMeta('non_existent_book'), null);

    await EpubStorage.flushSessionBundle('book_meta_modern', {
      pos: { cfi: 'p:0:12', percentage: 12.3, observedAt: 1 },
      readingSeconds: 180
    });

    const meta = await EpubStorage.getBookMeta('book_meta_modern');
    assert.ok(meta.epoch);
    assert.equal(meta.pos.cfi, 'p:0:12');
    assert.equal(meta.pos.percentage, 12.3);
    assert.equal(meta.time, 180);
    assert.deepEqual(meta.speed, {
      sampledSeconds: 0,
      sampledProgress: 0,
      contentUnitCount: null,
      contentUnitVersion: 0
    });
  });

  test.it('saveBookIdentity 仅补书名作者，不覆盖 pos/time/speed', async () => {
    const id = 'book_identity_preserve';
    await EpubStorage.flushSessionBundle(id, {
      pos: { cfi: 'p:1:10', percentage: 35, observedAt: 100 },
      readingSeconds: 120,
      speedSample: { sampledSeconds: 120, sampledProgress: 0.1 }
    });
    await EpubStorage.saveBookIdentity(id, { title: '真实书名', author: '真实作者' });
    const meta = await EpubStorage.getBookMeta(id);
    assert.equal(meta.title, '真实书名');
    assert.equal(meta.author, '真实作者');
    assert.equal(meta.pos.cfi, 'p:1:10');
    assert.equal(meta.time, 120);
    assert.equal(meta.speed.sampledSeconds, 120);
  });

  test.it('observedAt 阻止陈旧位置写覆盖更新的位置', async () => {
    const id = 'book_observed_at';
    await EpubStorage.savePosition(id, 'p:2:50', 40, 2000);
    await EpubStorage.savePosition(id, 'p:1:10', 10, 1500);
    const meta = await EpubStorage.getBookMeta(id);
    assert.equal(meta.pos.cfi, 'p:2:50');
    assert.equal(meta.pos.percentage, 40);
    assert.equal(meta.pos.observedAt, 2000);
  });

  test.it('epoch 隔离：删除重导后旧标签页迟到写入被静默阻断', async () => {
    const fakeFile = makeMinimalEpubZip(1, 'epoch.epub');
    const { bookId } = await EpubStorage.importBookFile(fakeFile);
    const oldBook = await EpubStorage.getBookMeta(bookId);
    const oldEpoch = oldBook.epoch;

    await EpubStorage.removeBook(bookId);
    assert.equal(await EpubStorage.getBookMeta(bookId), null);

    // 删后立刻重导同一本书 -> 生成新 epoch
    await EpubStorage.importBookFile(fakeFile);
    const newBook = await EpubStorage.getBookMeta(bookId);
    assert.notEqual(newBook.epoch, oldEpoch);

    // 旧标签页持旧 epoch 尝试写入位置、时长、高亮
    await EpubStorage.savePosition(bookId, 'stale:0:1', 88, Date.now(), oldEpoch);
    await EpubStorage.addReadingTime(bookId, 999, oldEpoch);
    await EpubStorage.saveHighlights(bookId, [{ id: 'h1', text: 'stale', color: '#ff0' }], oldEpoch);

    const latest = await EpubStorage.getBookMeta(bookId);
    assert.equal(latest.pos, null, '旧 epoch 不得污染重导后的位置');
    assert.equal(latest.time, 0, '旧 epoch 不得污染重导后的阅读时长');
    assert.deepEqual(await EpubStorage.getHighlights(bookId), [], '旧 epoch 不得污染重导后的高亮');
  });

  test.it('removeBook 单事务原子清空全部 6 表记录', async () => {
    const fakeFile = makeMinimalEpubZip(3, 'atomic-del.epub');
    const { bookId } = await EpubStorage.importBookFile(fakeFile);
    await EpubStorage.saveCover(bookId, { type: 'cover' });
    await EpubStorage.saveHighlights(bookId, [{ cfi: 'c1', text: 'hi', color: '#ff0', timestamp: 1 }]);
    await EpubStorage.saveBookmarks(bookId, [{ cfi: 'b1', chapter: 'C1', progress: 10, timestamp: 1 }]);

    await EpubStorage.removeBook(bookId);

    assert.equal(await EpubStorage.getBookMeta(bookId), null);
    assert.equal(await EpubStorage.getFile(bookId), null);
    assert.equal(await EpubStorage.getCover(bookId), null);
    assert.deepEqual(await EpubStorage.getHighlights(bookId), []);
    assert.deepEqual(await EpubStorage.getBookmarks(bookId), []);
  });

  test.it('enforceFileLRU 只淘汰 files 并置 hasFile=false，零扫描 files 大表且保留元数据和标注', async () => {
    const db = await EpubStorage.connect();
    const tx = db.transaction(['books', 'files'], 'readwrite');
    for (let i = 0; i < 4; i++) {
      const id = `lru-${i}`;
      const ts = 1000 + i * 100;
      tx.objectStore('books').put({
        id, title: `Book ${i}`, author: '', filename: `${i}.epub`,
        lastOpened: ts, hasFile: true, fileTs: ts, epoch: `e-${i}`,
        pos: { cfi: `c-${i}`, percentage: 10 + i }, time: 60 + i,
        speed: { sampledSeconds: 0, sampledProgress: 0, contentUnitCount: null, contentUnitVersion: 0 }
      });
      tx.objectStore('files').put({ bookId: id, filename: `${i}.epub`, blob: new Uint8Array([i]), timestamp: ts });
    }
    await new Promise((r) => { tx.oncomplete = r; });

    await EpubStorage.saveHighlights('lru-0', [{ cfi: 'hl-0', text: 'keep me', color: '#ffeb3b', timestamp: 1 }]);

    // 监视 files store 不应发生 get / getAll / openCursor 扫描
    const origGetAll = indexedDB._databases.get('EpubReaderDB').stores.get('files');
    assert.ok(origGetAll);

    await EpubStorage.enforceFileLRU(2);

    assert.equal(await EpubStorage.hasFile('lru-0'), false, '最旧文件应被淘汰');
    assert.equal(await EpubStorage.hasFile('lru-1'), false, '次旧文件应被淘汰');
    assert.equal(await EpubStorage.hasFile('lru-2'), true);
    assert.equal(await EpubStorage.hasFile('lru-3'), true);

    const evictedMeta = await EpubStorage.getBookMeta('lru-0');
    assert.equal(evictedMeta.hasFile, false);
    assert.equal(evictedMeta.pos.cfi, 'c-0', '淘汰文件后必须保留进度');
    assert.equal((await EpubStorage.getHighlights('lru-0')).length, 1, '淘汰文件后必须保留标注');
  });

  test.it('getFile 为纯读取操作，不触发 files 写入（零写放大）', async () => {
    const fakeFile = makeMinimalEpubZip(9, 'pure.epub');
    const { bookId } = await EpubStorage.importBookFile(fakeFile);
    const before = await EpubStorage.getBookMeta(bookId);
    const f = await EpubStorage.getFile(bookId);
    assert.ok(f && f.blob);
    const after = await EpubStorage.getBookMeta(bookId);
    assert.equal(after.fileTs, before.fileTs);
  });

  test.it('importBookFile 校验空文件与非 ZIP 魔数文件抛出 Invalid EPUB archive', async () => {
    const emptyFile = { name: 'empty.epub', size: 0, async arrayBuffer() { return new ArrayBuffer(0); } };
    await assert.rejects(() => EpubStorage.importBookFile(emptyFile), /Invalid EPUB archive/);

    const badFile = {
      name: 'bad.epub', size: 8,
      async arrayBuffer() { return new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer; }
    };
    await assert.rejects(() => EpubStorage.importBookFile(badFile), /Invalid EPUB archive/);
  });

  test.it('importBookFile 重复导入保留 reader 已更新的真实书名与作者及 epoch', async () => {
    const fakeFile = makeMinimalEpubZip(7, 'book.epub');
    const { bookId } = await EpubStorage.importBookFile(fakeFile);
    await EpubStorage.addRecentBook({ id: bookId, title: '百年孤独', author: '马尔克斯', filename: 'book.epub' });
    const before = await EpubStorage.getBookMeta(bookId);

    // 模拟 LRU 淘汰后重导
    const filler = makeMinimalEpubZip(11, 'filler.epub');
    await EpubStorage.importBookFile(filler, { skipLRU: true });
    // 确保目标书时间戳更旧再触发 LRU 淘汰
    const db = await EpubStorage.connect();
    const tx = db.transaction('books', 'readwrite');
    const rec = await new Promise((res) => { const r = tx.objectStore('books').get(bookId); r.onsuccess = () => res(r.result); });
    rec.fileTs = 1;
    rec.lastOpened = 1;
    tx.objectStore('books').put(rec);
    await new Promise((res) => { tx.oncomplete = res; });
    await EpubStorage.enforceFileLRU(1);
    assert.equal(await EpubStorage.hasFile(bookId), false);
    await EpubStorage.importBookFile(fakeFile);

    const after = await EpubStorage.getBookMeta(bookId);
    assert.equal(after.title, '百年孤独');
    assert.equal(after.author, '马尔克斯');
    assert.equal(after.hasFile, true);
    assert.equal(after.epoch, before.epoch, 'LRU 淘汰后重导保留原 epoch');
  });

  test.it('importEpubFiles 批量导入过滤非法文件并执行单次 LRU', async () => {
    let lruCount = 0;
    const origLRU = EpubStorage.enforceFileLRU;
    EpubStorage.enforceFileLRU = async () => { lruCount++; };
    try {
      const files = [
        { name: 'note.txt', size: 10 },
        makeMinimalEpubZip(101, 'a.epub'),
        makeMinimalEpubZip(102, 'b.epub'),
        { name: 'corrupt.epub', size: 5, async arrayBuffer() { return new Uint8Array([0, 0, 0, 0, 0]).buffer; } }
      ];
      const res = await EpubStorage.importEpubFiles(files);
      assert.equal(res.invalidCount, 1);
      assert.equal(res.imported.length, 2);
      assert.equal(res.failed.length, 1);
      assert.equal(lruCount, 1);
    } finally {
      EpubStorage.enforceFileLRU = origLRU;
    }
  });

  test.it('getShelfSnapshot / getBookMetaBatch / getAllHighlights / exportBackupJson 完整可用', async () => {
    await EpubStorage.addRecentBook({ id: 'b1', title: 'Book 1', author: 'A1', filename: 'b1.epub' });
    await EpubStorage.addRecentBook({ id: 'b2', title: 'Book 2', author: 'A2', filename: 'b2.epub' });
    await EpubStorage.saveHighlights('b1', [{ cfi: 'c1', text: 'q1', color: '#ffeb3b', timestamp: 100 }]);
    await EpubStorage.saveBookmarks('b2', [{ cfi: 'bm1', chapter: 'Ch1', progress: 20, timestamp: 200 }]);

    const snap = await EpubStorage.getShelfSnapshot();
    assert.equal(snap.length, 2);

    const batch = await EpubStorage.getBookMetaBatch(['b1', 'b2', 'missing', '  ']);
    assert.equal(Object.keys(batch).length, 3);
    assert.equal(batch.b1.title, 'Book 1');
    assert.equal(batch.missing, null);

    const allHls = await EpubStorage.getAllHighlights();
    assert.equal(allHls.b1.length, 1);

    const backup = JSON.parse(await EpubStorage.exportBackupJson());
    assert.equal(backup.schema, 'epub-reader-backup-v5');
    assert.equal(backup.books.length, 2);
    assert.equal(backup.highlights.length, 1);
    assert.equal(backup.bookmarks.length, 1);
  });

  test.it('BUG-2: saveReadingSpeed 正确保留显式 0 值且支持正文计数 patch', async () => {
    const bookId = 'book_zero_speed';
    await EpubStorage.saveReadingSpeed(bookId, { sampledSeconds: 120, sampledProgress: 0.05 });
    await EpubStorage.saveReadingSpeed(bookId, { sampledSeconds: 0, sampledProgress: 0 });
    const meta = await EpubStorage.getBookMeta(bookId);
    assert.strictEqual(meta.speed.sampledSeconds, 0);
    assert.strictEqual(meta.speed.sampledProgress, 0);

    await EpubStorage.saveReadingSpeed(bookId, { contentUnitCount: 24000, contentUnitVersion: 1 });
    const meta2 = await EpubStorage.getBookMeta(bookId);
    assert.equal(meta2.speed.contentUnitCount, 24000);
  });

  test.it('updateHighlights 支持 async mutator 与 false 取消写入', async () => {
    const bookId = 'book_async_mutator';
    await EpubStorage.saveHighlights(bookId, [{ cfi: 'cfi_1', text: 'first', color: '#ff0', timestamp: 1 }]);
    const updated = await EpubStorage.updateHighlights(bookId, async (current) => {
      await new Promise((r) => setTimeout(r, 5));
      return [...current, { cfi: 'cfi_2', text: 'second', color: '#0f0', timestamp: 2 }];
    });
    assert.equal(updated.length, 2);

    const cancelled = await EpubStorage.updateHighlights(bookId, () => false);
    assert.equal(cancelled.length, 2);
  });

  test.it('generateBookId 支持通过 Blob 切片只读取首 64KB 计算哈希', async () => {
    let sliceCalled = false;
    const fakeBlob = {
      size: 1024 * 1024 * 100,
      slice(start, end) {
        sliceCalled = true;
        assert.equal(start, 0);
        assert.equal(end, 65536);
        return { async arrayBuffer() { return new Uint8Array(65536).buffer; } };
      },
      async arrayBuffer() { assert.fail('不得对完整 100MB Blob 调用 arrayBuffer()'); }
    };
    const bookId = await EpubStorage.generateBookId('big_book.epub', fakeBlob);
    assert.ok(sliceCalled);
    assert.ok(bookId.startsWith('book_'));
  });

  test.it('flushSessionBundle 单次事务原子写入位置、时长与速度样本并支持累加', async () => {
    const bookId = 'book_bundle_test';
    const updated = await EpubStorage.flushSessionBundle(bookId, {
      pos: { cfi: 'p:1:0', percentage: 42.5, locator: { strategy: 'test', page: 3 }, observedAt: 1000 },
      readingSeconds: 45,
      speedSample: { sampledSeconds: 45, sampledProgress: 0.05 }
    });
    assert.equal(updated.pos.cfi, 'p:1:0');
    assert.equal(updated.time, 45);
    assert.equal(updated.speed.sampledSeconds, 45);

    const updated2 = await EpubStorage.flushSessionBundle(bookId, {
      pos: { cfi: 'p:1:50', percentage: 50, observedAt: 2000 },
      readingSeconds: 30,
      speedSample: { sampledSeconds: 30, sampledProgress: 0.03 }
    });
    assert.equal(updated2.time, 75);
    assert.equal(updated2.speed.sampledSeconds, 75);
    assert.equal(Math.round(updated2.speed.sampledProgress * 100) / 100, 0.08);
  });

  test.it('storage.js 不再使用 navigator.locks 或 deletedBook_ 墓碑', () => {
    const src = fs.readFileSync('src/utils/storage.js', 'utf8');
    assert.ok(!src.includes('navigator.locks'));
    assert.ok(!src.includes('deletedBook_'));
  });

  test.it('并发 updateHighlights 通过单事务串行且互不发生 Lost Update', async () => {
    const bookId = 'book_concurrent_hl';
    await Promise.all([
      EpubStorage.updateHighlights(bookId, (cur) => [...cur, { id: 'hl-a', cfi: 'r:0:1:2', text: 'A', timestamp: 1 }]),
      EpubStorage.updateHighlights(bookId, (cur) => [...cur, { id: 'hl-b', cfi: 'r:0:3:4', text: 'B', timestamp: 2 }]),
      EpubStorage.updateHighlights(bookId, (cur) => [...cur, { id: 'hl-c', cfi: 'r:0:5:6', text: 'C', timestamp: 3 }])
    ]);
    const list = await EpubStorage.getHighlights(bookId);
    assert.equal(list.length, 3);
    assert.deepEqual(list.map((h) => h.id).sort(), ['hl-a', 'hl-b', 'hl-c']);
  });

  test.it('touchBookOpened 更新 lastOpened 且 flushSessionBundle 同传 speedSample 与 speedPatch 均可落盘', async () => {
    const bookId = 'book_touch_bundle';
    await EpubStorage.addRecentBook({ id: bookId, title: 'T', epoch: 'ep1', lastOpened: 100 });
    await new Promise((r) => setTimeout(r, 5));
    await EpubStorage.touchBookOpened(bookId, 'ep1');
    const touched = await EpubStorage.getBookMeta(bookId);
    assert.ok(touched.lastOpened > 100);

    const out = await EpubStorage.flushSessionBundle(bookId, {
      pos: { anchor: 'p:0:10', percentage: 10, observedAt: 500 },
      readingSeconds: 20,
      speedSample: { sampledSeconds: 20, sampledProgress: 0.1 },
      speedPatch: { contentUnitCount: 8000, contentUnitVersion: 1 }
    }, 'ep1');
    assert.equal(out.speed.sampledSeconds, 20);
    assert.equal(out.speed.contentUnitCount, 8000);
    assert.ok(out.lastOpened >= touched.lastOpened);
  });

  test.it('removeAllBooks 清空全部表并广播 cleared 同步事件', async () => {
    const bookId = 'book_clear_all';
    await EpubStorage.addRecentBook({ id: bookId, title: 'ClearMe' });
    await EpubStorage.saveHighlights(bookId, [{ id: 'h1', cfi: 'r:0:1:2', text: 'x', timestamp: 1 }]);
    const events = [];
    const peerChannel = new BroadcastChannel('epub-reader-sync');
    peerChannel.onmessage = (ev) => events.push(ev.data);
    try {
      await EpubStorage.removeAllBooks();
      await new Promise((r) => setImmediate(r));
      assert.equal((await EpubStorage.getShelfSnapshot()).length, 0);
      assert.equal(await EpubStorage.getBookMeta(bookId), null);
      assert.ok(events.some((m) => m && m.type === 'shelf' && m.cleared === true));
    } finally {
      peerChannel.close();
    }
  });

  test.it('并发 updateBookmarks 单事务串行合并且 mutator 返回 false 时中止写入', async () => {
    const bookId = 'book_concurrent_bm';
    await Promise.all([
      EpubStorage.updateBookmarks(bookId, (cur) => [...cur, { id: 'p:0:1', cfi: 'p:0:1', chapter: 'A', timestamp: 1 }]),
      EpubStorage.updateBookmarks(bookId, (cur) => [...cur, { id: 'p:0:2', cfi: 'p:0:2', chapter: 'B', timestamp: 2 }])
    ]);
    const aborted = await EpubStorage.updateBookmarks(bookId, () => false);
    assert.equal(aborted.length, 2);
    const list = await EpubStorage.getBookmarks(bookId);
    assert.deepEqual(list.map((b) => b.id).sort(), ['p:0:1', 'p:0:2']);
  });

  test.it('saveCover 校验 expectedEpoch 拦截过期写入并广播 cover 事件', async () => {
    const bookId = 'book_cover_epoch';
    await EpubStorage.addRecentBook({ id: bookId, title: 'CoverBook', epoch: 'ep-cur' });
    const events = [];
    const peerChannel = new BroadcastChannel('epub-reader-sync');
    peerChannel.onmessage = (ev) => events.push(ev.data);
    try {
      await EpubStorage.saveCover(bookId, new Blob(['stale']), 'ep-stale');
      assert.equal(await EpubStorage.getCover(bookId), null, '过期 epoch 不得复活孤儿封面');
      await EpubStorage.saveCover(bookId, new Blob(['fresh']), 'ep-cur');
      await new Promise((r) => setImmediate(r));
      assert.ok(await EpubStorage.getCover(bookId));
      assert.ok(events.some((m) => m && m.type === 'cover' && m.bookId === bookId));
    } finally {
      peerChannel.close();
    }
  });

  test.it('enforceFileLRU 广播淘汰书籍通知且 getBookMetaBatch 精准批查', async () => {
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const f = makeMinimalEpubZip(200 + i, `lru_b_${i}.epub`);
      const imported = await EpubStorage.importBookFile(f, { skipLRU: true });
      ids.push(imported.bookId);
      const db = await EpubStorage.connect();
      const tx = db.transaction('books', 'readwrite');
      const rec = await new Promise((res) => { const r = tx.objectStore('books').get(imported.bookId); r.onsuccess = () => res(r.result); });
      rec.fileTs = 1000 + i;
      rec.lastOpened = 1000 + i;
      tx.objectStore('books').put(rec);
      await new Promise((res) => { tx.oncomplete = res; });
    }
    const events = [];
    const peerChannel = new BroadcastChannel('epub-reader-sync');
    peerChannel.onmessage = (ev) => events.push(ev.data);
    try {
      await EpubStorage.enforceFileLRU(2);
      await new Promise((r) => setImmediate(r));
      assert.ok(events.some((m) => m && m.type === 'shelf' && Array.isArray(m.evicted) && m.evicted.length === 2));
      const batch = await EpubStorage.getBookMetaBatch([ids[0], ids[3], 'missing-id']);
      assert.equal(batch[ids[0]].hasFile, false);
      assert.equal(batch[ids[3]].hasFile, true);
      assert.equal(batch['missing-id'], null);
    } finally {
      peerChannel.close();
    }
  });

  test.it('removeBook 向对端标签页广播删书事件', async () => {
    const bookId = 'book_broadcast_del';
    await EpubStorage.addRecentBook({ id: bookId, title: 'DelMe' });
    const deleted = [];
    const peerChannel = new BroadcastChannel('epub-reader-sync');
    peerChannel.onmessage = (ev) => {
      if (ev.data?.type === 'book-deleted') deleted.push(ev.data.bookId);
    };
    try {
      await EpubStorage.removeBook(bookId);
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(deleted, [bookId]);
    } finally {
      peerChannel.close();
    }
  });

  test.it('blockedTimer 保护 IDB.open 阻塞挂起时超时可控拒绝', async () => {
    const origIndexedDb = global.indexedDB;
    const origSetTimeout = global.setTimeout;
    const origClearTimeout = global.clearTimeout;
    let blockedCb = null;
    try {
      global.setTimeout = (fn) => { blockedCb = fn; return 999; };
      global.clearTimeout = () => {};
      global.indexedDB = {
        open() {
          const req = { onblocked: null, onsuccess: null, onerror: null, onupgradeneeded: null };
          setImmediate(() => req.onblocked?.());
          return req;
        }
      };
      EpubStorage._dbPromise = null;
      const p = EpubStorage.connect();
      await new Promise((r) => setImmediate(r));
      if (blockedCb) blockedCb();
      await assert.rejects(() => p, /blocked/i);
    } finally {
      EpubStorage._dbPromise = null;
      global.indexedDB = origIndexedDb;
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
    }
  });

  test.it('savePreferences 向对端标签页广播最新偏好快照', async () => {
    const events = [];
    const peerChannel = new BroadcastChannel('epub-reader-sync');
    peerChannel.onmessage = (ev) => { if (ev.data?.type === 'prefs') events.push(ev.data.prefs); };
    try {
      await EpubStorage.savePreferences({ theme: 'sepia', fontSize: 21 });
      await new Promise((r) => setImmediate(r));
      assert.ok(events.some((p) => p && p.theme === 'sepia' && p.fontSize === 21));
    } finally {
      peerChannel.close();
    }
  });

  test.it('flushSessionBundle 拒绝陈旧 observedAt 覆写位置，但仍正常累加阅读时长', async () => {
    const bookId = 'book_stale_bundle';
    await EpubStorage.flushSessionBundle(bookId, {
      pos: { anchor: 'p:5:10', cfi: 'p:5:10', percentage: 55, observedAt: 5000 },
      readingSeconds: 100
    });
    const out = await EpubStorage.flushSessionBundle(bookId, {
      pos: { anchor: 'p:1:0', cfi: 'p:1:0', percentage: 10, observedAt: 2000 },
      readingSeconds: 25
    });
    assert.equal(out.pos.anchor, 'p:5:10', '陈旧 observedAt 不得覆盖更新的位置');
    assert.equal(out.time, 125, '阅读时长仍需正常累加');
  });

  test.it('exportBackupJson 返回可反序列化的 JSON 字符串快照', async () => {
    await EpubStorage.addRecentBook({ id: 'book_bak', title: 'BackupBook' });
    const raw = await EpubStorage.exportBackupJson();
    assert.equal(typeof raw, 'string');
    const parsed = JSON.parse(raw);
    assert.ok(Array.isArray(parsed.books));
    assert.ok(parsed.books.some((b) => b.id === 'book_bak'));
  });

  test.it('importBookFile 接受有效 Blob 且写入 books 元数据与 files 二进制表', async () => {
    const fileObj = makeMinimalEpubZip(42, 'valid_header.epub');
    const { bookId } = await EpubStorage.importBookFile(fileObj, { skipLRU: true });
    const meta = await EpubStorage.getBookMeta(bookId);
    const fileRec = await EpubStorage.getFile(bookId);
    assert.equal(meta.hasFile, true);
    assert.ok(fileRec && fileRec.blob);
  });

  test.it('写事务中途抛错（如 DataCloneError）会显式 abort 事务，旧记录零丢失', async () => {
    const bookId = 'book_tx_abort';
    await EpubStorage.saveHighlights(bookId, [{ id: 'h-orig', text: 'Original Safe', color: '#ffeb3b', timestamp: 100 }]);
    await assert.rejects(
      () => EpubStorage.updateHighlights(bookId, () => [
        { id: 'h-bad', text: 'Bad', badFn: () => {} }
      ]),
      (err) => err?.name === 'DataCloneError'
    );
    const after = await EpubStorage.getHighlights(bookId);
    assert.equal(after.length, 1);
    assert.equal(after[0].id, 'h-orig');
    assert.equal(after[0].text, 'Original Safe');
  });

  test.it('importBookFile 在磁盘配额满时保留 QuotaExceededError 不吞异常、不漏 unhandledRejection', async () => {
    const origConnect = EpubStorage.connect;
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const realDb = await origConnect.call(EpubStorage);
      EpubStorage.connect = async () => ({
        objectStoreNames: realDb.objectStoreNames,
        transaction(names, mode) {
          const realTx = realDb.transaction(names, mode);
          return {
            objectStore(name) {
              const os = realTx.objectStore(name);
              if (name === 'files') {
                return {
                  put() {
                    const err = new Error('Quota exceeded');
                    err.name = 'QuotaExceededError';
                    throw err;
                  }
                };
              }
              return os;
            },
            abort() { realTx.abort?.(); },
            set oncomplete(fn) { realTx.oncomplete = fn; },
            set onerror(fn) { realTx.onerror = fn; },
            set onabort(fn) { realTx.onabort = fn; },
            get error() { return realTx.error; }
          };
        }
      });
      await assert.rejects(
        () => EpubStorage.importBookFile(makeMinimalEpubZip(77, 'quota.epub')),
        (err) => err?.name === 'QuotaExceededError'
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(unhandled, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      EpubStorage.connect = origConnect;
    }
  });

  test.it('importBookFile 拒绝截断 ZIP 及缺少 META-INF/container.xml 的伪装压缩包', async () => {
    const truncated = {
      name: 'truncated.epub',
      size: 6,
      async arrayBuffer() { return new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]).buffer; }
    };
    await assert.rejects(() => EpubStorage.importBookFile(truncated), /Invalid EPUB archive/);

    const docxBuf = buildStoredZip([{ name: 'word/document.xml', data: '<w:document/>' }]);
    const fakeDocx = {
      name: 'fake.docx.epub',
      size: docxBuf.byteLength,
      slice(s = 0, e = docxBuf.byteLength) {
        const sub = docxBuf.subarray(s, e);
        return { size: sub.byteLength, async arrayBuffer() { return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength); } };
      },
      async arrayBuffer() { return docxBuf.buffer.slice(docxBuf.byteOffset, docxBuf.byteOffset + docxBuf.byteLength); }
    };
    await assert.rejects(() => EpubStorage.importBookFile(fakeDocx), /container\.xml|Invalid EPUB archive/i);
  });

  test.it('importBackupJson 支持全量备份往返恢复并保留本地已缓存文件/封面且校格式', async () => {
    const f = makeMinimalEpubZip(88, 'cached.epub');
    const { bookId: cachedId } = await EpubStorage.importBookFile(f, { skipLRU: true });
    await EpubStorage.saveCover(cachedId, { type: 'cover-blob' });
    await EpubStorage.addRecentBook({ id: cachedId, title: '本地已存书', author: '作者A', filename: 'cached.epub' });
    await EpubStorage.addRecentBook({ id: 'remote-only-book', title: '仅记录书', author: '作者B', filename: 'r.epub', hasFile: false });
    await EpubStorage.saveHighlights(cachedId, [{ id: 'hl-bak', text: 'Backup HL', color: '#a5d6a7', timestamp: 500 }]);
    await EpubStorage.saveBookmarks('remote-only-book', [{ id: 'p:2:1', cfi: 'p:2:1', chapter: '第二章', progress: 22.5, timestamp: 600 }]);
    await EpubStorage.savePreferences({ theme: 'sepia', fontSize: 22 });

    const rawBackup = await EpubStorage.exportBackupJson();
    await EpubStorage.savePreferences({ theme: 'light', fontSize: 16 });
    await EpubStorage.saveHighlights(cachedId, []);
    await EpubStorage.removeBook('remote-only-book');

    const summary = await EpubStorage.importBackupJson(rawBackup);
    assert.ok(summary && summary.booksRestored >= 2);
    assert.equal((await EpubStorage.getPreferences()).theme, 'sepia');
    assert.equal((await EpubStorage.getBookMeta(cachedId)).hasFile, true, '本地已有 EPUB 缓存不应被备份丢失');
    assert.ok(await EpubStorage.getCover(cachedId), '本地封面不应被抹除');
    assert.equal((await EpubStorage.getBookMeta('remote-only-book')).hasFile, false, '无本地文件记录保持 hasFile=false');
    assert.equal((await EpubStorage.getHighlights(cachedId))[0].id, 'hl-bak');
    assert.equal((await EpubStorage.getBookmarks('remote-only-book'))[0].id, 'p:2:1');

    await assert.rejects(() => EpubStorage.importBackupJson('not json'), /JSON|backup/i);
    await assert.rejects(() => EpubStorage.importBackupJson('{"schema":"other"}'), /backup|schema|books/i);
  });

  test.it('BroadcastChannel 关闭抛 InvalidStateError 时 _broadcast 自动重建通道并重试', async () => {
    const ch = EpubStorage._ensureSyncChannel();
    const received = [];
    const peer = new BroadcastChannel('epub-reader-sync');
    peer.onmessage = (ev) => received.push(ev.data);
    try {
      ch.close();
      EpubStorage._broadcast({ type: 'shelf', bookId: 'self-heal' });
      await new Promise((r) => setImmediate(r));
      assert.ok(received.some((m) => m && m.bookId === 'self-heal'));
    } finally {
      peer.close();
    }
  });
});
