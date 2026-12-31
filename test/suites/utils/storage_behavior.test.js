'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildZip } = require('../../fixtures/epub_fixtures');
const { flushAsync, withPatchedGlobals, withMutedConsole, seedBookRecord, createLocalStorageMock } = require('../../helpers/browser_env');

function makeFileFromBuffer(fileBuf, fileName = 'test.epub') {
  const blob = new Blob([fileBuf], { type: 'application/epub+zip' });
  Object.defineProperty(blob, 'name', { value: fileName, enumerable: true, configurable: true });
  return blob;
}

function makeMinimalEpubZip(seed = 1, fileName = 'test.epub', extraOpts = {}) {
  const entries = [
    {
      name: extraOpts.containerPath || 'META-INF/container.xml',
      flags: extraOpts.containerFlags,
      data: Buffer.from(
        '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
      )
    },
    { name: 'OEBPS/seed.bin', data: Buffer.from([seed & 0xff, (seed >> 8) & 0xff, 0x45, 0x50]) }
  ];
  const fileBuf = buildZip(entries, extraOpts.zipOptions);
  return makeFileFromBuffer(fileBuf, fileName);
}

test.describe('EpubStorage 行为覆盖 (IDB v7)', () => {
  test.beforeEach(() => {
    if (global.resetAll) global.resetAll();
  });

  test.it('IDB v7 初始化创建 6 张冷热分离表与索引，升级时补齐 by_contentHash 并移除冗余 by_timestamp', async () => {
    const createdStores = [];
    const createdIndexes = [];
    const deletedIndexes = [];
    const deletedStores = [];
    const deletedKvKeys = [];

    try {
      await withPatchedGlobals({
        setTimeout: (fn) => { fn(); return 1; },
        indexedDB: {
          open() {
            const stores = new Set(['kv', 'books', 'highlights', 'bookmarks', 'covers', 'files', 'locations']);
            const existingIndexes = {
              books: new Set(),
              highlights: new Set(['by_bookId', 'by_timestamp']),
              bookmarks: new Set(['by_bookId'])
            };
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
                  if (name === 'kv') {
                    return { delete(key) { deletedKvKeys.push(key); } };
                  }
                  const idxSet = existingIndexes[name] || new Set();
                  return {
                    indexNames: { contains: (idx) => idxSet.has(idx) },
                    createIndex(indexName, keyPath, opts) {
                      idxSet.add(indexName);
                      createdIndexes.push({ name, indexName, keyPath, opts });
                    },
                    deleteIndex(indexName) {
                      idxSet.delete(indexName);
                      deletedIndexes.push({ name, indexName });
                    }
                  };
                }
              };
              request.onupgradeneeded({ target: request, oldVersion: 6, newVersion: 7 });
              request.transaction = null;
              request.onsuccess({ target: request });
            });
            return request;
          }
        }
      }, async () => {
        assert.equal(EpubStorage.DB_VERSION, 7);
        EpubStorage._dbPromise = null;
        EpubStorage._retryCount = 0;
        await EpubStorage.connect();

        assert.deepEqual(deletedStores, ['locations']);
        assert.deepEqual(
          deletedKvKeys.sort(),
          ['backup_anchor_v1_snapshot', 'backup_v4_snapshot', 'migrated_anchor_v1', 'migrated_v5']
        );
        assert.ok(createdIndexes.some((i) => i.name === 'books' && i.indexName === 'by_contentHash'));
        assert.ok(deletedIndexes.some((i) => i.name === 'highlights' && i.indexName === 'by_timestamp'));

        createdStores.length = 0;
        createdIndexes.length = 0;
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
                deleteObjectStore() {}
              };
              req.transaction = { objectStore: () => ({ delete() {} }) };
              req.onupgradeneeded({ target: req, oldVersion: 0, newVersion: 7 });
              req.transaction = null;
              req.onsuccess({ target: req });
            });
            return req;
          }
        };
        EpubStorage._dbPromise = null;
        await EpubStorage.connect();
      });
    } finally {
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
    }

    assert.deepEqual(createdStores.map((s) => s.name), ['kv', 'books', 'highlights', 'bookmarks', 'covers', 'files']);
    assert.ok(createdIndexes.some((i) => i.name === 'books' && i.indexName === 'by_contentHash'));
    assert.ok(createdIndexes.some((i) => i.name === 'highlights' && i.indexName === 'by_bookId'));
    assert.ok(!createdIndexes.some((i) => i.name === 'highlights' && i.indexName === 'by_timestamp'));
    assert.ok(createdIndexes.some((i) => i.name === 'bookmarks' && i.indexName === 'by_bookId'));
  });

  test.it('contentHash 跨文件名识别同一本 EPUB，改名重导复用原 bookId 保留进度与标注', async () => {
    const first = await EpubStorage.importBookFile(makeMinimalEpubZip(77, 'book_v1.epub'));
    await EpubStorage.savePosition(first.bookId, 'epub:s=0:o=120', 42);
    const second = await EpubStorage.importBookFile(makeMinimalEpubZip(77, 'renamed_book_v2.epub'));

    assert.equal(second.bookId, first.bookId);
    const meta = await EpubStorage.getBookMeta(first.bookId);
    assert.equal(meta.filename, 'renamed_book_v2.epub');
    assert.equal(meta.pos.percentage, 42);
    assert.ok(typeof meta.contentHash === 'string' && meta.contentHash.length === 32);
  });

  test.it('连接 versionchange 或 close 后清空缓存，且连续失败达到 _retryLimit 后熔断并在冷却后恢复', async () => {
    let openCount = 0;
    try {
      await withPatchedGlobals({
        indexedDB: {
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
        }
      }, async () => {
        EpubStorage._dbPromise = null;
        EpubStorage._retryCount = 0;

        const first = await EpubStorage.connect();
        first.onversionchange();
        assert.equal(first.closeCount, 1);
        assert.equal(EpubStorage._dbPromise, null);

        const second = await EpubStorage.connect();
        assert.notEqual(second, first);
        assert.equal(openCount, 2);

        first.onclose();
        assert.notEqual(EpubStorage._dbPromise, null);

        second.onclose();
        assert.equal(EpubStorage._dbPromise, null);
      });

      // 连续失败 _retryLimit=3 次触发熔断
      const cooldowns = [];
      let failOpenCalls = 0;
      await withPatchedGlobals({
        setTimeout: (fn) => { cooldowns.push(fn); return cooldowns.length; },
        indexedDB: {
          open() {
            failOpenCalls++;
            const req = { onsuccess: null, onerror: null, onupgradeneeded: null };
            setImmediate(() => req.onerror({ target: { error: new Error(`fail #${failOpenCalls}`) } }));
            return req;
          }
        }
      }, async () => {
        EpubStorage._dbPromise = null;
        EpubStorage._retryCount = 0;
        EpubStorage._retryEpoch = 0;

        for (let i = 0; i < EpubStorage._retryLimit; i++) {
          await assert.rejects(() => EpubStorage.connect(), /fail #/);
        }
        assert.equal(failOpenCalls, EpubStorage._retryLimit);
        await assert.rejects(() => EpubStorage.connect(), /Refusing further retries/);
        assert.equal(failOpenCalls, EpubStorage._retryLimit, '熔断期间不得继续调用 indexedDB.open');

        // 冷却触发扣减一次计数，恢复重连能力
        cooldowns[0]();
        assert.equal(EpubStorage._retryCount, EpubStorage._retryLimit - 1);
      });
    } finally {
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      EpubStorage._retryEpoch = 0;
    }
  });

  test.it('旧失败的 cooldown 不得递减成功后新一轮失败计数，同步 open 抛错也允许恢复', async () => {
    const requests = [];
    const cooldowns = [];

    try {
      await withPatchedGlobals({
        setTimeout: (fn) => { cooldowns.push(fn); return cooldowns.length; },
        indexedDB: {
          open() {
            const request = { onsuccess: null, onerror: null, onupgradeneeded: null };
            requests.push(request);
            return request;
          }
        }
      }, async () => {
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

        // 同步 open 抛错
        let openCount = 0;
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
        await assert.rejects(() => EpubStorage.connect(), /synchronous open failure/);
        assert.equal(EpubStorage._dbPromise, null);
        await EpubStorage.connect();
        assert.equal(openCount, 2);
      });
    } finally {
      EpubStorage._dbPromise = null;
      EpubStorage._retryCount = 0;
      EpubStorage._retryEpoch = 0;
    }
  });

  test.it('blockedTimer 保护 IDB.open 阻塞挂起时超时可控拒绝', async () => {
    let blockedCb = null;
    try {
      await withPatchedGlobals({
        setTimeout: (fn) => { blockedCb = fn; return 999; },
        clearTimeout: () => {},
        indexedDB: {
          open() {
            const req = { onblocked: null, onsuccess: null, onerror: null, onupgradeneeded: null };
            setImmediate(() => req.onblocked?.());
            return req;
          }
        }
      }, async () => {
        await withMutedConsole(async (logs) => {
          EpubStorage._dbPromise = null;
          const p = EpubStorage.connect();
          await flushAsync(2);
          assert.ok(blockedCb, '应注册 blocked 超时回调');
          blockedCb();
          await assert.rejects(() => p, /blocked/i);
          assert.ok(logs.warn.some((m) => /IDB open blocked/.test(m)));
        });
      });
    } finally {
      EpubStorage._dbPromise = null;
    }
  });

  test.it('savePreferences 增量合并、并发事务安全且向对端广播完整快照', async () => {
    const peerEvents = [];
    const peer = new BroadcastChannel('epub-reader-sync');
    peer.onmessage = (ev) => {
      if (ev.data?.type === 'prefs') peerEvents.push(ev.data.prefs);
    };
    try {
      const before = await EpubStorage.getPreferences();
      assert.equal(before.theme, 'light');

      await Promise.all([
        EpubStorage.savePreferences({ fontSize: 22, theme: 'sepia' }),
        EpubStorage.savePreferences({ homeView: 'list' })
      ]);
      await flushAsync(3);

      const after = await EpubStorage.getPreferences();
      assert.equal(after.fontSize, 22);
      assert.equal(after.theme, 'sepia');
      assert.equal(after.homeView, 'list');
      assert.ok(peerEvents.some((p) => p && p.theme === 'sepia' && p.fontSize === 22));
    } finally {
      peer.close();
    }
  });

  test.it('bookMeta / recordBookOpened / _normalizeBookRecord 数据保护与边界归一化', async () => {
    assert.equal(await EpubStorage.getBookMeta('non_existent_book'), null);
    assert.equal(await EpubStorage.flushSessionBundle('non_existent_book', { readingSeconds: 10 }), undefined, '未入库书籍迟到写不得复活僵尸卡');

    await seedBookRecord(EpubStorage, { id: 'book_meta_modern', title: '未知书名' });
    await EpubStorage.flushSessionBundle('book_meta_modern', {
      pos: { cfi: 'p:0:12', percentage: 12.3, locator: { legacy: 1 }, observedAt: 1 },
      readingSeconds: 180
    });
    const meta = await EpubStorage.getBookMeta('book_meta_modern');
    assert.ok(meta.epoch);
    assert.equal(meta.pos.anchor, 'p:0:12');
    assert.equal(meta.pos.cfi, undefined);
    assert.equal(meta.pos.locator, undefined, '遗留 pos.locator 应被剥离');
    assert.equal(meta.time, 180);
    assert.deepEqual(meta.speed, {
      contentUnitCount: null,
      contentUnitVersion: 0
    });

    // recordBookOpened 不覆盖 pos/time/speed，且文件名派生标题不覆写已有真实书名
    await EpubStorage.saveReadingSpeed('book_meta_modern', { samples: [{ units: 200, seconds: 30 }] });
    await EpubStorage.recordBookOpened('book_meta_modern', { title: '真实书名', author: '真实作者' });
    const identityMeta = await EpubStorage.getBookMeta('book_meta_modern');
    assert.equal(identityMeta.title, '真实书名');
    assert.equal(identityMeta.author, '真实作者');
    assert.equal(identityMeta.pos.anchor, 'p:0:12');
    assert.equal(identityMeta.time, 180);

    await EpubStorage.recordBookOpened('book_meta_modern', { title: '' });
    assert.equal((await EpubStorage.getBookMeta('book_meta_modern')).title, '真实书名');

    // 直接写入脏记录，验证 _normalizeBookRecord 与 getShelfSnapshot 清洗/过滤能力
    const db = await EpubStorage.connect();
    const tx = db.transaction('books', 'readwrite');
    tx.objectStore('books').put({
      id: 'dirty_book',
      title: '',
      lastOpened: 'bad',
      hasFile: 1,
      pos: { cfi: 'p:1:0', percentage: 140, locator: { drop: true } },
      time: -50,
      speed: { sampledSeconds: -10, sampledProgress: NaN, contentUnitCount: -5, contentUnitVersion: 1.9 }
    });
    await new Promise((r) => { tx.oncomplete = r; });

    const normDirty = await EpubStorage.getBookMeta('dirty_book');
    assert.equal(normDirty.title, '未知书名');
    assert.equal(normDirty.pos.percentage, 100);
    assert.equal(normDirty.pos.locator, undefined);
    assert.equal(normDirty.time, 0);
    assert.equal('sampledSeconds' in normDirty.speed, false);
    assert.equal('sampledProgress' in normDirty.speed, false);
    assert.equal(normDirty.speed.contentUnitCount, 0);
    assert.equal(normDirty.speed.contentUnitVersion, 1);

    const snap = await EpubStorage.getShelfSnapshot();
    assert.ok(snap.some((b) => b.id === 'book_meta_modern'));
    assert.ok(snap.some((b) => b.id === 'dirty_book'));
  });

  test.it('savePendingFlushSync 与 replayPendingFlushes 兜底关页未落盘的进度与阅读时长并在重放后清理', async () => {
    const ls = createLocalStorageMock();
    await withPatchedGlobals({ localStorage: ls }, async () => {
      const bookId = 'book_pending_replay';
      await seedBookRecord(EpubStorage, { id: bookId, title: 'T', author: 'A', filename: 'a.epub' });
      const meta0 = await EpubStorage.getBookMeta(bookId);

      const token1 = EpubStorage.savePendingFlushSync(
        bookId,
        { pos: { anchor: 'epub:s=2:o=55', percentage: 66, observedAt: Date.now() }, readingSeconds: 10 },
        meta0.epoch
      );
      const token2 = EpubStorage.savePendingFlushSync(
        bookId,
        { readingSeconds: 15 },
        meta0.epoch
      );
      assert.ok(typeof token1 === 'string' && typeof token2 === 'string' && token1 !== token2);
      assert.equal(ls.length, 2, '每次 savePendingFlushSync 应写独立不可变键 epub_pf_<token>');

      const res = await EpubStorage.replayPendingFlushes();
      assert.equal(res.replayed, 2);
      assert.equal(res.failed, 0);
      assert.equal(ls.length, 0);

      // clearPendingFlushSync(bookId, token) 精准移除对应不可变键
      const tokA = EpubStorage.savePendingFlushSync(bookId, { readingSeconds: 3 }, meta0.epoch);
      const tokB = EpubStorage.savePendingFlushSync(bookId, { readingSeconds: 4 }, meta0.epoch);
      assert.equal(EpubStorage.clearPendingFlushSync(bookId, tokA), true);
      assert.equal(ls.getItem('epub_pf_' + tokA), null);
      assert.notEqual(ls.getItem('epub_pf_' + tokB), null);
      assert.equal(EpubStorage.clearPendingFlushSync(bookId, tokB), true);
      assert.equal(ls.length, 0);

      const meta1 = await EpubStorage.getBookMeta(bookId);
      assert.equal(meta1.pos.anchor, 'epub:s=2:o=55');
      assert.equal(meta1.pos.percentage, 66);
      assert.equal(meta1.time, 25);
    });
  });

  test.it('observedAt 与无 observedAt 时回退 pos.timestamp 均阻止陈旧位置写，但仍累加阅读时长', async () => {
    const id = 'book_observed_at';
    await seedBookRecord(EpubStorage, { id, title: 'Observed' });
    await EpubStorage.savePosition(id, 'p:2:50', 40, 2000);
    await EpubStorage.savePosition(id, 'p:1:10', 10, 1500);
    const meta = await EpubStorage.getBookMeta(id);
    assert.equal(meta.pos.anchor, 'p:2:50');

    // 旧记录缺少 observedAt 但有 pos.timestamp=5000
    const db = await EpubStorage.connect();
    const tx = db.transaction('books', 'readwrite');
    const rec = await new Promise((r) => { const q = tx.objectStore('books').get(id); q.onsuccess = () => r(q.result); });
    delete rec.pos.observedAt;
    rec.pos.timestamp = 5000;
    tx.objectStore('books').put(rec);
    await new Promise((r) => { tx.oncomplete = r; });

    const out = await EpubStorage.flushSessionBundle(id, {
      pos: { anchor: 'p:1:0', percentage: 10, observedAt: 2000 },
      readingSeconds: 25
    });
    assert.equal(out.pos.anchor, 'p:2:50');
    assert.equal(out.time, 25);
  });

  test.it('saveReadingSpeed / recordBookOpened / flushSessionBundle 行为与 epoch 隔离', async () => {
    const bookId = 'book_speed_bundle';
    await seedBookRecord(EpubStorage, { id: bookId, title: 'T', epoch: 'ep1', lastOpened: 100 });
    await EpubStorage.recordBookOpened(bookId, null, 'ep1');
    const touched = await EpubStorage.getBookMeta(bookId);
    assert.ok(touched.lastOpened > 100);

    // 非法样本与错误 epoch 拒绝
    const unchanged = await EpubStorage.flushSessionBundle(bookId, { speedSample: { units: 10, seconds: 1 } }, 'ep1');
    assert.equal(unchanged.speed.samples, undefined);
    assert.equal(await EpubStorage.flushSessionBundle(bookId, { speedSample: { units: 200, seconds: 30 } }, 'wrong-epoch'), undefined);

    const s1 = await EpubStorage.flushSessionBundle(bookId, { speedSample: { units: 200, seconds: 30 } }, 'ep1');
    assert.equal(s1.speed.samples.length, 1);
    const s2 = await EpubStorage.flushSessionBundle(bookId, { speedSample: { units: 180, seconds: 20 } }, 'ep1');
    assert.equal(s2.speed.samples.length, 2);

    // saveReadingSpeed 显式保留空样本与正文计数 patch
    await EpubStorage.saveReadingSpeed(bookId, { samples: [] }, 'ep1');
    await EpubStorage.saveReadingSpeed(bookId, { contentUnitCount: 24000, contentUnitVersion: 1 }, 'ep1');
    const zeroMeta = await EpubStorage.getBookMeta(bookId);
    assert.equal(zeroMeta.speed.samples, undefined);
    assert.equal(zeroMeta.speed.contentUnitCount, 24000);

    const out = await EpubStorage.flushSessionBundle(bookId, {
      pos: { anchor: 'p:0:10', percentage: 10, observedAt: 500 },
      readingSeconds: 20,
      speedSample: { units: 240, seconds: 24 },
      speedPatch: { contentUnitCount: 8000, contentUnitVersion: 1 }
    }, 'ep1');
    assert.equal(out.speed.samples.length, 1);
    assert.equal(out.speed.samples[0].units, 240);
    assert.equal(out.speed.contentUnitCount, 8000);
  });

  test.it('epoch 隔离、isBookDeleted 与 subscribeBookDeletion（单书删除 + 全量清空 + 退订）', async () => {
    const fakeFile = makeMinimalEpubZip(1, 'epoch.epub');
    const { bookId } = await EpubStorage.importBookFile(fakeFile);
    assert.equal(await EpubStorage.isBookDeleted(bookId), false);
    assert.equal(await EpubStorage.isBookDeleted(''), false);

    const oldEpoch = (await EpubStorage.getBookMeta(bookId)).epoch;
    const deletions = [];
    const peerChannel = new BroadcastChannel('epub-reader-sync');
    let peerEvents = [];
    peerChannel.onmessage = (ev) => peerEvents.push(ev.data);

    // 模拟对端接收者订阅删书事件
    const unsub = EpubStorage.subscribeBookDeletion((id) => deletions.push(id));
    // 非函数参数安全返回 no-op
    EpubStorage.subscribeBookDeletion(null)();

    try {
      await EpubStorage.removeBook(bookId);
      await flushAsync(3);
      assert.equal(await EpubStorage.isBookDeleted(bookId), true);
      assert.equal(await EpubStorage.getFile(bookId), null);
      assert.equal(await EpubStorage.getCover(bookId), null);
      assert.ok(peerEvents.some((m) => m?.type === 'book-deleted' && m.bookId === bookId));

      // 本端 Channel 发向同监听集合不回环自身，通过主动向同通道对端推送测试 subscribeBookDeletion 接收端
      peerChannel.postMessage({ type: 'book-deleted', bookId: 'peer-del-1' });
      peerChannel.postMessage({ type: 'shelf', cleared: true });
      await flushAsync(3);
      assert.deepEqual(deletions, ['peer-del-1', '*']);

      unsub();
      peerChannel.postMessage({ type: 'book-deleted', bookId: 'after-unsub' });
      await flushAsync(2);
      assert.equal(deletions.length, 2);

      // 删后立刻重导同一本书 -> 生成新 epoch，旧 epoch 写入被拦截
      await EpubStorage.importBookFile(fakeFile);
      const newBook = await EpubStorage.getBookMeta(bookId);
      assert.notEqual(newBook.epoch, oldEpoch);

      await EpubStorage.savePosition(bookId, 'stale:0:1', 88, Date.now(), oldEpoch);
      await EpubStorage.flushSessionBundle(bookId, { readingSeconds: 999 }, oldEpoch);
      await EpubStorage.putHighlight(bookId, { id: 'h1', text: 'stale', color: '#ff0' }, oldEpoch);

      const latest = await EpubStorage.getBookMeta(bookId);
      assert.equal(latest.pos, null);
      assert.equal(latest.time, 0);
      assert.deepEqual(await EpubStorage.getHighlights(bookId), []);

      // removeAllBooks 清空全部表并广播 cleared
      await EpubStorage.removeAllBooks();
      await flushAsync(3);
      assert.equal((await EpubStorage.getShelfSnapshot()).length, 0);
      assert.ok(peerEvents.some((m) => m?.type === 'shelf' && m.cleared === true));
    } finally {
      unsub();
      peerChannel.close();
    }
  });

  test.it('enforceFileLRU 字节预算模式记录 fileSize，按 maxBytes/minCount/maxCount 淘汰超额旧书', async () => {
    const f1 = makeMinimalEpubZip(101, 'b1.epub');
    const f2 = makeMinimalEpubZip(102, 'b2.epub');
    const f3 = makeMinimalEpubZip(103, 'b3.epub');
    const r1 = await EpubStorage.importBookFile(f1, { skipLRU: true });
    await new Promise((r) => setTimeout(r, 2));
    const r2 = await EpubStorage.importBookFile(f2, { skipLRU: true });
    await new Promise((r) => setTimeout(r, 2));
    const r3 = await EpubStorage.importBookFile(f3, { skipLRU: true });

    const m1 = await EpubStorage.getBookMeta(r1.bookId);
    assert.equal(m1.fileSize, f1.size);

    // 预算刚好容纳最新两本 (f3 + f2)，minCount=1、maxCount=10：淘汰最旧的 b1
    const evicted = await EpubStorage.enforceFileLRU({ maxBytes: f2.size + f3.size, minCount: 1, maxCount: 10 });
    assert.deepEqual(evicted, [r1.bookId]);
    assert.equal(Boolean(await EpubStorage.getFile(r1.bookId)), false);
    assert.equal(Boolean(await EpubStorage.getFile(r2.bookId)), true);
    assert.equal(Boolean(await EpubStorage.getFile(r3.bookId)), true);
  });

  test.it('enforceFileLRU 零扫描 files 大表、支持 protectedBookIds/pinFirst、按 max(fileTs, lastOpened) 淘汰并广播', async () => {
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const f = makeMinimalEpubZip(200 + i, `lru_${i}.epub`);
      const imported = await EpubStorage.importBookFile(f, { skipLRU: true });
      ids.push(imported.bookId);
    }
    const db = await EpubStorage.connect();
    const tx = db.transaction('books', 'readwrite');
    for (let i = 0; i < 4; i++) {
      const rec = await new Promise((r) => { const q = tx.objectStore('books').get(ids[i]); q.onsuccess = () => r(q.result); });
      // lru_0 虽然 fileTs=1000，但 lastOpened=9999（最近阅读），应晚于 lru_1 (1100/1100) 被保留
      rec.fileTs = 1000 + i * 100;
      rec.lastOpened = i === 0 ? 9999 : rec.fileTs;
      tx.objectStore('books').put(rec);
    }
    await new Promise((r) => { tx.oncomplete = r; });
    await EpubStorage.putHighlight(ids[1], { id: 'hl-keep', text: 'keep me', color: '#ffeb3b', timestamp: 1 });

    // 真实 spy：拦截 db.transaction 监控 files store 不得调用 get/getAll/openCursor
    const origTx = db.transaction.bind(db);
    const filesOps = [];
    db.transaction = (names, mode) => {
      const realTx = origTx(names, mode);
      const origOs = realTx.objectStore.bind(realTx);
      realTx.objectStore = (storeName) => {
        const os = origOs(storeName);
        if (storeName !== 'files') return os;
        return new Proxy(os, {
          get(target, prop) {
            if (typeof prop === 'string') filesOps.push(prop);
            const val = target[prop];
            return typeof val === 'function' ? val.bind(target) : val;
          }
        });
      };
      return realTx;
    };

    const events = [];
    const peer = new BroadcastChannel('epub-reader-sync');
    peer.onmessage = (ev) => events.push(ev.data);
    try {
      // 保护最旧的 ids[1]，maxCount=2 -> 保留 ids[1] (pinned) + ids[0] (lastOpened=9999)；淘汰 ids[2], ids[3]
      await EpubStorage.enforceFileLRU(2, ids[1]);
      await flushAsync(3);

      assert.ok(!filesOps.includes('get') && !filesOps.includes('getAll') && !filesOps.includes('openCursor'),
        `enforceFileLRU 不得扫描 files 表，实际调用: ${filesOps.join(',')}`);
      assert.equal(Boolean(await EpubStorage.getFile(ids[1])), true, 'protectedBookIds 应受保护');
      assert.equal(Boolean(await EpubStorage.getFile(ids[0])), true, 'lastOpened 更新的书籍应保留');
      assert.equal(Boolean(await EpubStorage.getFile(ids[2])), false);
      assert.equal(Boolean(await EpubStorage.getFile(ids[3])), false);
      assert.equal((await EpubStorage.getHighlights(ids[1])).length, 1);
      assert.ok(events.some((m) => m?.type === 'shelf' && Array.isArray(m.evicted) && m.evicted.length === 2));

      // pinned.length >= maxCount 边界：所有未保护书都淘汰，pinned 本身不被误删
      await EpubStorage.enforceFileLRU(1, new Set([ids[0], ids[1]]));
      assert.equal(Boolean(await EpubStorage.getFile(ids[0])), true);
      assert.equal(Boolean(await EpubStorage.getFile(ids[1])), true);
    } finally {
      db.transaction = origTx;
      peer.close();
    }

    // getFile 纯读取零写放大
    const before = await EpubStorage.getBookMeta(ids[0]);
    assert.ok((await EpubStorage.getFile(ids[0]))?.blob);
    assert.equal((await EpubStorage.getBookMeta(ids[0])).fileTs, before.fileTs);
  });

  test.it('importBookFile 校验 ZIP 签名/加密/ZIP64/大小写 container.xml/注释 EOCD 及淘汰重导保留 epoch', async () => {
    const emptyFile = { name: 'empty.epub', size: 0, async arrayBuffer() { return new ArrayBuffer(0); } };
    await assert.rejects(() => EpubStorage.importBookFile(emptyFile), /Invalid EPUB archive/);

    const badMagic = {
      name: 'bad.epub', size: 8,
      async arrayBuffer() { return new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer; }
    };
    await assert.rejects(() => EpubStorage.importBookFile(badMagic), /Invalid EPUB archive/);

    const truncated = {
      name: 'truncated.epub', size: 6,
      async arrayBuffer() { return new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]).buffer; }
    };
    await assert.rejects(() => EpubStorage.importBookFile(truncated), /Invalid EPUB archive/);

    // 缺少 container.xml
    const docxFile = makeFileFromBuffer(buildZip([{ name: 'word/document.xml', data: '<w:doc/>', store: true }]), 'fake.epub');
    await assert.rejects(() => EpubStorage.importBookFile(docxFile), /container\.xml/i);

    // 加密标志 flags & 0x01 拒绝
    const encryptedContainer = makeMinimalEpubZip(2, 'encrypted.epub', { containerFlags: 0x01 });
    await assert.rejects(() => EpubStorage.importBookFile(encryptedContainer), /container\.xml|Invalid EPUB archive/i);

    // ZIP64 sentinel cdOffset=0xffffffff 拒绝
    const zip64Eocd = makeMinimalEpubZip(3, 'zip64.epub', { zipOptions: { eocdOffsetOverride: 0xffffffff } });
    await assert.rejects(() => EpubStorage.importBookFile(zip64Eocd), /container\.xml|Invalid EPUB archive/i);

    // 前导斜杠 + 大写 container.xml + 非空 ZIP comment 正常导入
    const weirdValid = makeMinimalEpubZip(4, 'weird.epub', {
      containerPath: '/META-INF/CONTAINER.XML',
      zipOptions: { comment: 'epub-comment-tail' }
    });
    const { bookId } = await EpubStorage.importBookFile(weirdValid, { skipLRU: true });
    await EpubStorage.recordBookOpened(bookId, { title: '百年孤独', author: '马尔克斯' });
    const origEpoch = (await EpubStorage.getBookMeta(bookId)).epoch;

    // 淘汰后再重导，保留原书名、作者与 epoch
    const filler = makeMinimalEpubZip(5, 'filler.epub');
    await EpubStorage.importBookFile(filler, { skipLRU: true });
    await EpubStorage.enforceFileLRU(1, filler ? (await EpubStorage.generateBookId('filler.epub', filler)) : null);
    assert.equal(Boolean(await EpubStorage.getFile(bookId)), false);
    await EpubStorage.importBookFile(weirdValid, { skipLRU: true });
    const reimported = await EpubStorage.getBookMeta(bookId);
    assert.equal(reimported.title, '百年孤独');
    assert.equal(reimported.author, '马尔克斯');
    assert.equal(reimported.hasFile, true);
    assert.equal(reimported.epoch, origEpoch);
  });

  test.it('importEpubFiles 批量导入过滤、pinFirst/pinBookIds 保护与 单次 LRU', async () => {
    const lruCalls = [];
    const origLRU = EpubStorage.enforceFileLRU;
    EpubStorage.enforceFileLRU = async (maxCount, protectedIds) => {
      lruCalls.push({ maxCount, protectedIds });
    };
    try {
      const f1 = makeMinimalEpubZip(101, 'first.epub');
      const f2 = makeMinimalEpubZip(102, 'second.epub');
      const res = await withMutedConsole(async (logs) => {
        const out = await EpubStorage.importEpubFiles([
          { name: 'note.txt', size: 10 },
          f1,
          f2,
          { name: 'corrupt.epub', size: 5, async arrayBuffer() { return new Uint8Array([0, 0, 0, 0, 0]).buffer; } }
        ], { pinFirst: true, pinBookIds: ['extra-pin'], maxCachedFiles: 5 });
        assert.ok(logs.warn.some((m) => /importEpubFiles item failed/.test(m)));
        return out;
      });

      assert.equal(res.invalidCount, 1);
      assert.equal(res.imported.length, 2);
      assert.equal(res.failed.length, 1);
      assert.equal(lruCalls.length, 1);
      assert.equal(lruCalls[0].maxCount, 5);
      assert.deepEqual(lruCalls[0].protectedIds, [res.imported[0].bookId, 'extra-pin']);
    } finally {
      EpubStorage.enforceFileLRU = origLRU;
    }
  });

  test.it('子表读写、并发合并、排序、mutator false、epoch 拦截、异常不卡队列与事务 abort 回滚', async () => {
    const bookId = 'book_child_ops';
    await seedBookRecord(EpubStorage, { id: bookId, title: 'ChildOps', epoch: 'ep-ok' });

    // 高亮按 timestamp 升序，书签按 progress 升序
    await EpubStorage.updateHighlights(bookId, () => [
      { id: 'h-late', text: 'B', timestamp: 200 },
      { id: 'h-early', text: 'A', timestamp: 100 }
    ]);
    assert.deepEqual((await EpubStorage.getHighlights(bookId)).map((h) => h.id), ['h-early', 'h-late']);

    await EpubStorage.putBookmark(bookId, { id: 'bm-2', cfi: 'p:2:0', progress: 65, timestamp: 1 }, 'ep-ok');
    await EpubStorage.putBookmark(bookId, { id: 'bm-1', cfi: 'p:1:0', progress: 15, timestamp: 2 }, 'ep-ok');
    assert.deepEqual((await EpubStorage.getBookmarks(bookId)).map((b) => b.id), ['bm-1', 'bm-2']);

    // 并发 updateHighlights 串行无 Lost Update + mutator false 取消
    await Promise.all([
      EpubStorage.updateHighlights(bookId, (cur) => [...cur, { id: 'h-3', text: 'C', timestamp: 300 }]),
      EpubStorage.updateHighlights(bookId, (cur) => [...cur, { id: 'h-4', text: 'D', timestamp: 400 }])
    ]);
    assert.equal((await EpubStorage.getHighlights(bookId)).length, 4);
    assert.equal((await EpubStorage.updateHighlights(bookId, () => false)).length, 4);
    assert.equal(await EpubStorage.updateHighlights(bookId, (cur) => [...cur, { id: 'bad', text: 'x' }], 'ep-stale'), undefined);

    await EpubStorage.putBookmark(bookId, { id: 'bm-3', cfi: 'p:3:0', progress: 80, timestamp: 3 }, 'ep-ok');
    assert.equal((await EpubStorage.getBookmarks(bookId)).length, 3);

    // mutator 抛错不会卡死后续写入
    await assert.rejects(() => EpubStorage.updateHighlights(bookId, () => { throw new Error('mutator boom'); }), /mutator boom/);
    await EpubStorage.updateHighlights(bookId, (cur) => [...cur, { id: 'h-after-boom', text: 'OK', timestamp: 500 }]);
    assert.ok((await EpubStorage.getHighlights(bookId)).some((h) => h.id === 'h-after-boom'));

    // DataCloneError 触发 tx.abort，旧记录零丢失
    await assert.rejects(
      () => EpubStorage.updateHighlights(bookId, () => [{ id: 'bad-fn', bad: () => {} }]),
      (err) => err?.name === 'DataCloneError'
    );
    assert.equal((await EpubStorage.getHighlights(bookId)).length, 5);
  });

  test.it('saveCover 校验 expectedEpoch 拦截过期写入并广播 cover 事件', async () => {
    const bookId = 'book_cover_epoch';
    await seedBookRecord(EpubStorage, { id: bookId, title: 'CoverBook', epoch: 'ep-cur' });
    const events = [];
    const peerChannel = new BroadcastChannel('epub-reader-sync');
    peerChannel.onmessage = (ev) => events.push(ev.data);
    try {
      await EpubStorage.saveCover(bookId, new Blob(['stale']), 'ep-stale');
      assert.equal(await EpubStorage.getCover(bookId), null);
      await EpubStorage.saveCover(bookId, new Blob(['fresh']), 'ep-cur');
      await flushAsync(3);
      assert.ok(await EpubStorage.getCover(bookId));
      assert.ok(events.some((m) => m && m.type === 'cover' && m.bookId === bookId));
    } finally {
      peerChannel.close();
    }
  });

  test.it('generateBookId 仅切片首 64KB 计算哈希且 importBookFile 保留 QuotaExceededError', async () => {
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
    assert.ok(sliceCalled && bookId.startsWith('book_'));

    const origConnect = EpubStorage.connect;
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const realDb = await origConnect.call(EpubStorage);
      EpubStorage._db = null;
      EpubStorage._dbPromise = null;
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
      await flushAsync(3);
      assert.equal(unhandled, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      EpubStorage.connect = origConnect;
      EpubStorage._db = null;
      EpubStorage._dbPromise = null;
    }
  });

  test.it('importBackupJson 支持 merge 合并模式：保留本地既有书籍、缓存 Blob 与标注并合并备份数据', async () => {
    const localRes = await EpubStorage.importBookFile(makeMinimalEpubZip(201, 'local_only.epub'), { skipLRU: true });
    await EpubStorage.putHighlight(localRes.bookId, { id: 'hl_local', cfi: 'epub:s=0:o=10', text: '本地高亮', color: 'yellow' });

    const backupPayload = JSON.stringify({
      schema: 'epub-reader-backup-v5',
      exportedAt: new Date().toISOString(),
      preferences: { fontSize: 22 },
      books: [{ id: 'book_from_backup', title: '备份书', author: '作者', filename: 'bk.epub', lastOpened: 1000, time: 60 }],
      highlights: [{ bookId: 'book_from_backup', id: 'hl_bk', cfi: 'epub:s=0:o=5', text: '备份高亮', color: 'green' }],
      bookmarks: [{ bookId: 'book_from_backup', id: 'bm_bk', cfi: 'epub:s=0:o=5', label: '第一章' }]
    });

    const summary = await EpubStorage.importBackupJson(backupPayload, { mode: 'merge' });
    assert.equal(summary.mode, 'merge');
    assert.equal(summary.booksRestored, 1);

    // 本地书籍、文件 Blob 与标注均未被清空
    assert.equal(Boolean(await EpubStorage.getFile(localRes.bookId)), true);
    const localHls = await EpubStorage.getHighlights(localRes.bookId);
    assert.equal(localHls.length, 1);

    // 备份书籍与标注已合并写入
    const bkMeta = await EpubStorage.getBookMeta('book_from_backup');
    assert.equal(bkMeta.title, '备份书');
    const bkHls = await EpubStorage.getHighlights('book_from_backup');
    assert.equal(bkHls.length, 1);

    // 较旧的备份不得覆盖本地较新的同 ID 高亮笔记
    await EpubStorage.putHighlight('book_from_backup', {
      id: 'hl_bk', cfi: 'epub:s=0:o=5', text: '备份高亮', color: 'blue', note: '本地新笔记', timestamp: 999999
    });
    const olderBackup = JSON.stringify({
      schema: 'epub-reader-backup-v5',
      exportedAt: new Date().toISOString(),
      books: [{ id: 'book_from_backup', title: '备份书', author: '作者', filename: 'bk.epub', lastOpened: 500, time: 10 }],
      highlights: [{ bookId: 'book_from_backup', id: 'hl_bk', cfi: 'epub:s=0:o=5', text: '备份高亮', color: 'green', note: '旧笔记', timestamp: 100 }],
      bookmarks: []
    });
    await EpubStorage.importBackupJson(olderBackup);
    const mergedHls = await EpubStorage.getHighlights('book_from_backup');
    assert.equal(mergedHls[0].note, '本地新笔记');
  });

  test.it('exportBackupJson 与 importBackupJson 支持字符串/对象往返、偏好合并、畸形条目跳过及同步广播', async () => {
    const f = makeMinimalEpubZip(88, 'cached.epub');
    const { bookId: cachedId } = await EpubStorage.importBookFile(f, { skipLRU: true });
    await EpubStorage.saveCover(cachedId, new Blob(['cover-blob'], { type: 'image/png' }));
    await EpubStorage.recordBookOpened(cachedId, { title: '本地已存书', author: '作者A' });
    await seedBookRecord(EpubStorage, { id: 'remote-only-book', title: '仅记录书', author: '作者B', filename: 'r.epub', hasFile: false });
    await EpubStorage.putHighlight(cachedId, { id: 'hl-bak', text: 'Backup HL', color: '#a5d6a7', timestamp: 500 });
    await EpubStorage.putBookmark('remote-only-book', { id: 'p:2:1', cfi: 'p:2:1', chapter: '第二章', progress: 22.5, timestamp: 600 });
    await EpubStorage.savePreferences({ theme: 'sepia', fontSize: 22 });

    const allHls = await EpubStorage.getAllHighlights();
    assert.equal(allHls[cachedId].length, 1);

    const rawBackup = await EpubStorage.exportBackupJson();
    await EpubStorage.savePreferences({ theme: 'light', fontSize: 16, homeView: 'list' });
    await EpubStorage.updateHighlights(cachedId, () => []);
    await EpubStorage.removeBook('remote-only-book');

    const events = [];
    const peer = new BroadcastChannel('epub-reader-sync');
    peer.onmessage = (ev) => events.push(ev.data);
    try {
      const objBackup = JSON.parse(rawBackup);
      // 掺入畸形条目与缺失 id 条目测试容错跳过
      objBackup.books.push(null, { id: '  ', title: 'skip' });
      objBackup.highlights.push(null, { bookId: '', id: 'bad' });
      objBackup.bookmarks.push('bad');

      const summary = await EpubStorage.importBackupJson(objBackup);
      await flushAsync(3);
      assert.equal(summary.booksRestored, 2);
      assert.equal(summary.highlightsRestored, 1);
      assert.equal(summary.bookmarksRestored, 1);

      const prefsAfter = await EpubStorage.getPreferences();
      assert.equal(prefsAfter.theme, 'sepia');
      assert.equal(prefsAfter.homeView, 'list', '未出现在备份中的偏好键应保留合并');
      assert.equal((await EpubStorage.getBookMeta(cachedId)).hasFile, true);
      assert.ok(await EpubStorage.getCover(cachedId));
      assert.equal((await EpubStorage.getBookMeta('remote-only-book')).hasFile, false);
      assert.equal((await EpubStorage.getHighlights(cachedId))[0].id, 'hl-bak');
      assert.equal((await EpubStorage.getBookmarks('remote-only-book'))[0].id, 'p:2:1');

      assert.equal(events.length, 1, '备份恢复应合并为单条 backup-restored 广播避免广播风暴');
      assert.equal(events[0].type, 'backup-restored');
      assert.equal(events[0].prefs?.theme, 'sepia');
    } finally {
      peer.close();
    }

    await assert.rejects(() => EpubStorage.importBackupJson('not json'), /JSON|backup/i);
    await assert.rejects(() => EpubStorage.importBackupJson('{"schema":"other"}'), /backup|schema|books/i);
  });

  test.it('O(1) 单条高亮/书签写入 (put/delete/replaceHighlightId) 与开书聚合事务 (getBookOpenBundle/recordBookOpened)', async () => {
    await seedBookRecord(EpubStorage, { id: 'b-o1', title: '单条测试书', author: '作者', filename: 'o1.epub' });
    const meta = await EpubStorage.getBookMeta('b-o1');
    const ep = meta.epoch;

    const h1 = await EpubStorage.putHighlight('b-o1', { id: 'r:0:1:5', text: '甲', color: 'yellow', timestamp: 10 }, ep);
    const h2 = await EpubStorage.putHighlight('b-o1', { id: 'r:0:6:9', text: '乙', color: 'green', timestamp: 20 }, ep);
    assert.equal(h1.id, 'r:0:1:5');
    assert.equal(h2.id, 'r:0:6:9');
    const replaced = await EpubStorage.replaceHighlightId('b-o1', 'r:0:1:5', { id: 'r:0:2:6', text: '甲', color: 'yellow', timestamp: 10 }, ep);
    assert.equal(replaced.id, 'r:0:2:6');
    assert.equal(await EpubStorage.deleteHighlight('b-o1', 'r:0:6:9', ep), true);

    await EpubStorage.putBookmark('b-o1', { id: 'p:0:10', chapter: '一', progress: 12, timestamp: 1 }, ep);
    await EpubStorage.putBookmark('b-o1', { id: 'p:0:20', chapter: '二', progress: 25, timestamp: 2 }, ep);
    assert.equal(await EpubStorage.deleteBookmark('b-o1', 'p:0:10', ep), true);

    await EpubStorage.recordBookOpened('b-o1', { title: '新书名', writingMode: 'vertical-rl' }, ep);
    const bundle = await EpubStorage.getBookOpenBundle('b-o1');
    assert.equal(bundle.meta.title, '新书名');
    assert.equal(bundle.meta.writingMode, 'vertical-rl');
    assert.equal(bundle.highlights.length, 1);
    assert.equal(bundle.highlights[0].id, 'r:0:2:6');
    assert.equal(bundle.bookmarks.length, 1);
    assert.equal(bundle.bookmarks[0].id, 'p:0:20');
    const exportedJson = await EpubStorage.exportBackupJson();
    assert.ok(!exportedJson.includes('struct:b-o1'), '备份导出不得泄漏内部结构快照');

    // 回归：updateHighlights 原地修改数组项字段（in-place mutator）必须正确触发 diff 写回 IDB
    await EpubStorage.updateHighlights('b-o1', (arr) => {
      arr[0].color = '#a5d6a7';
      arr[0].note = '原地修改笔记';
      return arr;
    });
    const afterInPlace = await EpubStorage.getHighlights('b-o1');
    assert.equal(afterInPlace[0].color, '#a5d6a7');
    assert.equal(afterInPlace[0].note, '原地修改笔记');

    await EpubStorage.removeBook('b-o1');
    const afterRemove = await EpubStorage.getBookOpenBundle('b-o1');
    assert.equal(afterRemove.meta, null, 'removeBook 应清理书籍元数据');
  });

  test.it('importBackupJson 将恶意偏好与高亮颜色收敛到白名单默认值', async () => {
    const summary = await EpubStorage.importBackupJson({
      schema: 'epub-reader-backup-v5',
      books: [{ id: 'evil-book', title: 'Evil Book', filename: 'evil.epub' }],
      bookmarks: [],
      highlights: [{
        bookId: 'evil-book',
        id: 'evil-hl',
        s: 0,
        o: 1,
        e: 2,
        text: 'x',
        color: 'red;background:url(https://evil.example/p.png)'
      }],
      preferences: {
        theme: 'xss',
        homeTheme: 'xss',
        fontSize: 999,
        lineHeight: 99,
        fontFamily: 'url(https://evil.example/f.woff)',
        paragraphIndent: 'yes',
        layout: 'weird',
        spread: 'weird',
        customBg: 'red;background:url(https://evil.example/bg.png)',
        customText: '#ABC',
        homeView: 'weird'
      }
    });
    assert.equal(summary.highlightsRestored, 1);

    const prefs = await EpubStorage.getPreferences();
    assert.equal(prefs.theme, 'light');
    assert.equal(prefs.homeTheme, null);
    assert.equal(prefs.fontSize, 32, '越界字号收敛到上限');
    assert.equal(prefs.lineHeight, 3, '越界行距收敛到上限');
    assert.equal(prefs.fontFamily, '');
    assert.equal(prefs.paragraphIndent, true);
    assert.equal(prefs.layout, 'paginated');
    assert.equal(prefs.spread, 'auto');
    assert.equal(prefs.customBg, '#ffffff');
    assert.equal(prefs.customText, '#aabbcc');
    assert.equal(prefs.homeView, 'grid');

    const hls = await EpubStorage.getHighlights('evil-book');
    assert.equal(hls[0].color, '#ffeb3b', '非法颜色回退默认可见色');
    assert.ok(!JSON.stringify(hls[0]).includes('evil.example'));
  });

  test.it('importBackupJson 清理孤儿 files/covers Blob、广播 bookmarks 且只读 _normalizeBookRecord 不随机造 epoch', async () => {
    const fileA = makeMinimalEpubZip(91, 'orphan_a.epub');
    const fileB = makeMinimalEpubZip(92, 'keep_b.epub');
    const impA = await EpubStorage.importBookFile(fileA, { skipLRU: true });
    const impB = await EpubStorage.importBookFile(fileB, { skipLRU: true });
    await EpubStorage.saveCover(impA.bookId, new Blob(['coverA']));
    await EpubStorage.saveCover(impB.bookId, new Blob(['coverB']));

    // 只读缺失 epoch 的记录时应保持稳定（不每次随机造新 epoch）
    const db = await EpubStorage.connect();
    await new Promise((resolve) => {
      const tx = db.transaction('books', 'readwrite');
      tx.objectStore('books').put({ id: 'no_epoch_book', title: '无 Epoch 书' });
      tx.oncomplete = resolve;
    });
    const r1 = await EpubStorage.getBookMeta('no_epoch_book');
    const r2 = await EpubStorage.getBookMeta('no_epoch_book');
    assert.equal(r1.epoch, r2.epoch);

    const events = [];
    const peer = new BroadcastChannel('epub-reader-sync');
    peer.onmessage = (ev) => events.push(ev.data);
    try {
      await EpubStorage.importBackupJson(JSON.stringify({
        schema: 'epub-reader-backup-v5',
        books: [{ id: impB.bookId, title: '保留书 B', filename: 'keep_b.epub' }],
        highlights: [],
        bookmarks: [{ bookId: impB.bookId, id: 'bm-1', anchor: 'a1:0/10', progress: 10 }]
      }), { mode: 'replace' });
      await flushAsync(3);

      assert.equal(Boolean(await EpubStorage.getFile(impA.bookId)), false, '孤儿 files 记录应被清理');
      assert.equal(await EpubStorage.getCover(impA.bookId), null, '孤儿 covers 记录应被清理');
      assert.equal(Boolean(await EpubStorage.getFile(impB.bookId)), true, '保留书 files 应保留');
      assert.ok(await EpubStorage.getCover(impB.bookId), '保留书 covers 应保留');
      assert.ok(events.some((m) => m?.type === 'backup-restored' && m.mode === 'replace'), '恢复备份后应广播单条 backup-restored 同步事件');
    } finally {
      peer.close();
    }
  });

  test.it('BroadcastChannel 关闭抛 InvalidStateError 时 _broadcast 自动重建通道并重试', async () => {
    const ch = EpubStorage._ensureSyncChannel();
    const received = [];
    const peer = new BroadcastChannel('epub-reader-sync');
    peer.onmessage = (ev) => received.push(ev.data);
    try {
      ch.close();
      EpubStorage._broadcast({ type: 'shelf', bookId: 'self-heal' });
      await flushAsync(2);
      assert.ok(received.some((m) => m && m.bookId === 'self-heal'));
    } finally {
      peer.close();
    }
  });

  test.it('savePendingFlushSync 独立不可变 WAL 写零读、上限 32 条淘汰孤儿键与多笔安全重放', async () => {
    const ls = createLocalStorageMock();
    await withPatchedGlobals({ localStorage: ls }, async () => {
      const bookId = 'book_pending_merge';
      await seedBookRecord(EpubStorage, { id: bookId, title: 'Merge', filename: 'merge.epub' });
      const tok1 = EpubStorage.savePendingFlushSync(bookId, {
        readingSeconds: 20,
        speedSample: { units: 200, seconds: 20 }
      });
      const tok2 = EpubStorage.savePendingFlushSync(bookId, {
        readingSeconds: 30,
        speedSample: { units: 300, seconds: 30 }
      });
      assert.equal(ls.length, 2);
      assert.ok(ls.getItem('epub_pf_' + tok1) !== null && ls.getItem('epub_pf_' + tok2) !== null);
      const res = await EpubStorage.replayPendingFlushes();
      assert.equal(res.replayed, 2);
      const meta = await EpubStorage.getBookMeta(bookId);
      assert.equal(meta.time, 50);
      assert.equal(meta.speed.samples.length, 2);
      assert.equal(meta.speed.samples[0].units, 200);
      assert.equal(meta.speed.samples[1].units, 300);

      // 写入超过 32 条时自动淘汰最陈旧孤儿键，封顶 32 条
      for (let i = 0; i < 36; i++) {
        EpubStorage.savePendingFlushSync(bookId, { readingSeconds: 1 });
      }
      assert.equal(ls.length, 32, 'WAL 键上限应封顶为 32 条防孤儿堆积');
      await EpubStorage.replayPendingFlushes();
      const metaAfterCap = await EpubStorage.getBookMeta(bookId);
      assert.equal(metaAfterCap.time, 82);
      assert.ok(metaAfterCap._appliedFlushTokens.length <= 32, '_appliedFlushTokens 上限为 32');
      assert.equal(ls.length, 0);
    });
  });
  test.it('importBookFile 将 Uint8Array/ArrayBuffer 归一化为 Blob 入库并正确记录 fileSize', async () => {
    const zipBytes = buildZip([
      { name: 'mimetype', data: 'application/epub+zip' },
      { name: 'META-INF/container.xml', data: '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>' }
    ]);
    const rawU8 = new Uint8Array(zipBytes);
    const res = await EpubStorage.importBookFile(rawU8, { skipLRU: true });
    assert.ok(res.fileData instanceof Blob, 'fileData 应被归一化为 Blob');
    assert.equal(res.fileData.type, 'application/epub+zip');
    assert.equal(res.fileData.size, rawU8.byteLength);

    const fileRec = await EpubStorage.getFile(res.bookId);
    assert.ok(fileRec && fileRec.data instanceof Blob, 'files 表中存储的数据必须为 Blob');
    assert.equal(fileRec.data.size, rawU8.byteLength);
    const meta = await EpubStorage.getBookMeta(res.bookId);
    assert.equal(meta.fileSize, rawU8.byteLength);
  });

  test.it('getShelfSnapshot 与 getBookOpenBundle 自动门控回放 pending flush 且不与 connect 死锁', async () => {
    const ls = createLocalStorageMock();
    await withPatchedGlobals({ localStorage: ls }, async () => {
      const bookId = 'book_gate_replay';
      await seedBookRecord(EpubStorage, { id: bookId, title: 'Gate', filename: 'gate.epub' });
      EpubStorage.savePendingFlushSync(bookId, {
        pos: { cfi: 'p:2:42', progress: 0.42 },
        readingSeconds: 18
      });

      // 未显式调用 replayPendingFlushes，直接并发调用 getShelfSnapshot 与 getBookOpenBundle
      const [snap, bundle] = await Promise.all([
        EpubStorage.getShelfSnapshot(),
        EpubStorage.getBookOpenBundle(bookId)
      ]);
      const item = snap.find((b) => b.id === bookId);
      assert.equal(item.time, 18);
      assert.equal(item.pos.anchor, 'p:2:42');
      assert.equal(bundle.meta.time, 18);
      assert.equal(bundle.meta.pos.anchor, 'p:2:42');
      assert.equal(ls.length, 0, '回放完成后应清理 pending flush');
    });
  });

  test.it('P0-1/P0-2: flushToken 幂等防双倍累加、跨 epoch 隔离、删书清 pending 不复活且导出先回放', async () => {
    const ls = createLocalStorageMock();
    await withPatchedGlobals({ localStorage: ls }, async () => {
      const bookId = 'book_idempotent_flush';
      await seedBookRecord(EpubStorage, { id: bookId, title: 'Idempotent', filename: 'idemp.epub', epoch: 'ep-A' });

      // 模拟 visibilitychange(hidden) 同步写 pending 后，并发发起直写 tx #1 与跨页 replayPendingFlushes tx #2
      const tok = EpubStorage.savePendingFlushSync(bookId, {
        pos: { anchor: 'p:1:20', percentage: 25, observedAt: 5000 },
        readingSeconds: 30,
        speedSample: { units: 300, seconds: 30 }
      }, 'ep-A');
      await Promise.all([
        EpubStorage.flushSessionBundle(bookId, {
          pos: { anchor: 'p:1:20', percentage: 25, observedAt: 5000 },
          readingSeconds: 30,
          speedSample: { units: 300, seconds: 30 },
          flushToken: tok
        }, 'ep-A'),
        EpubStorage.replayPendingFlushes()
      ]);
      const meta1 = await EpubStorage.getBookMeta(bookId);
      assert.equal(meta1.time, 30, '并发直写与回放不得双倍累加阅读秒数');
      assert.equal(meta1.speed.samples.length, 1, '并发直写与回放不得双倍累加测速样本');

      // 两次连续 pagehide WAL 与首笔在途 IDB 交错完成：clear(tokA) 不误删 tokB，重放后精确累加 10+15=25
      const tokA = EpubStorage.savePendingFlushSync(bookId, { readingSeconds: 10 }, 'ep-A');
      const tokB = EpubStorage.savePendingFlushSync(bookId, { readingSeconds: 15 }, 'ep-A');
      await EpubStorage.flushSessionBundle(bookId, { readingSeconds: 10, flushToken: tokA }, 'ep-A');
      EpubStorage.clearPendingFlushSync(bookId, tokA);
      await EpubStorage.replayPendingFlushes();
      assert.equal((await EpubStorage.getBookMeta(bookId)).time, 55, '交错 WAL + IDB 后应精确累加 30+10+15=55 零翻倍');

      // 较旧 observedAt 的 pending 位置不得覆盖较新位置；不同 epoch 不得串账累加
      EpubStorage.savePendingFlushSync(bookId, {
        pos: { anchor: 'p:2:50', percentage: 50, observedAt: 9000 },
        readingSeconds: 10
      }, 'ep-A');
      EpubStorage.savePendingFlushSync(bookId, {
        pos: { anchor: 'p:0:1', percentage: 1, observedAt: 3000 },
        readingSeconds: 5
      }, 'ep-A');
      // exportBackupJson 应自动先回放挂起数据且剥离内部 _appliedFlushTokens
      const exported = JSON.parse(await EpubStorage.exportBackupJson());
      const exportedBook = exported.books.find((b) => b.id === bookId);
      assert.equal(exportedBook.time, 70);
      assert.equal(exportedBook.pos.anchor, 'p:2:50');
      assert.equal(exportedBook._appliedFlushTokens, undefined);

      // 删书必须清理 pending flush，后续 replayPendingFlushes 不得复活幽灵书
      EpubStorage.savePendingFlushSync(bookId, { readingSeconds: 20 }, undefined);
      await EpubStorage.removeBook(bookId);
      assert.equal(ls.length, 0, 'removeBook 应清理 pending flush');
      // 即使外部残留了无 epoch pending 条目，replay 也不得复活已删书
      EpubStorage.savePendingFlushSync('deleted_ghost_book', { readingSeconds: 12 }, undefined);
      await EpubStorage.replayPendingFlushes();
      assert.equal(await EpubStorage.getBookMeta('deleted_ghost_book'), null, 'replayPendingFlushes 不得复活已删书');
    });
  });

  test.it('P1-1/P1-4: importBackupJson(merge) 保护编辑态笔记/元数据/字速、按 contentHash 归并重命名书并合并速度窗口', async () => {
    const id = 'book_merge_guard';
    await seedBookRecord(EpubStorage, {
      id,
      title: '真实书名',
      author: '真实作者',
      filename: 'real.epub',
      contentHash: 'ch-same-file-1',
      lastOpened: 1000,
      hasFile: false,
      writingMode: 'vertical-rl'
    });
    await EpubStorage.saveReadingSpeed(id, {
      sampledSeconds: 120,
      sampledProgress: 0.2,
      contentUnitCount: 50000,
      contentUnitVersion: 1,
      samples: Array.from({ length: 20 }, () => ({ units: 200, seconds: 30 }))
    });
    await EpubStorage.putHighlight(id, {
      id: 'r:0:1:5',
      text: '句',
      color: '#a5d6a7',
      note: '本地刚写好的笔记',
      timestamp: 1000,
      updatedAt: 2000
    });

    // 导入包含旧元数据、0 字数、同 timestamp 空笔记和孤儿标注的备份，并包含同 contentHash 但重命名跨设备 bookId 的新版速度窗口
    const res = await EpubStorage.importBackupJson({
      schema: 'epub-reader-backup-v5',
      books: [{
        id: 'book_renamed_device2',
        title: '未知书名',
        author: '',
        filename: 'real-renamed.epub',
        contentHash: 'ch-same-file-1',
        lastOpened: 2000,
        speed: {
          sampledSeconds: 10,
          sampledProgress: 0.01,
          contentUnitCount: 0,
          contentUnitVersion: 0,
          samples: Array.from({ length: 10 }, () => ({ units: 300, seconds: 30 }))
        }
      }],
      highlights: [
        { bookId: 'book_renamed_device2', id: 'r:0:1:5', text: '句', color: '#ffeb3b', note: '', timestamp: 1000 },
        { bookId: 'book_renamed_device2', id: 'r:0:9:12', text: '跨设备新增句', color: '#90caf9', note: '', timestamp: 3000 },
        { bookId: 'orphan_book_xyz', id: 'r:0:1:2', text: 'orphan', color: '#ffeb3b', timestamp: 1000 }
      ],
      bookmarks: [
        { bookId: 'orphan_book_xyz', id: 'p:0:1', chapter: 'c', progress: 1, timestamp: 1000 }
      ]
    }, { mode: 'merge' });
    assert.equal(res.highlightsRestored, 1, '同 contentHash 应重映射合并跨设备高亮并拦截孤儿与旧笔记');
    assert.equal(res.bookmarksRestored, 0, '孤儿书签应被拦截');

    assert.equal(await EpubStorage.getBookMeta('book_renamed_device2'), null, '同 contentHash 不应分裂生成双卡');
    const meta = await EpubStorage.getBookMeta(id);
    assert.equal(meta.title, '真实书名');
    assert.equal(meta.author, '真实作者');
    assert.equal(meta.writingMode, 'vertical-rl');
    assert.equal(meta.speed.contentUnitCount, 50000);
    assert.equal(meta.speed.contentUnitVersion, 1);
    assert.equal(meta.speed.samples.length, 25, '合并速度样本应按时间新旧拼接保留最新 25 条窗口');
    assert.equal(meta.speed.samples.at(-1).units, 300, '最新备份速度窗口样本应保留在尾部');
    const hls = await EpubStorage.getHighlights(id);
    assert.equal(hls.length, 2);
    assert.equal(hls[0].note, '本地刚写好的笔记');

    // LRU 单调性：最新 10MB 书(t=300) + 次新 8MB 书(t=200) + 更老 1MB 书(t=100)，预算 12MB + minCount=1 -> 淘汰 t=200 与 t=100（不能留下更老的 t=100）
    resetAll();
    const db = await EpubStorage.connect();
    const tx = db.transaction(['books', 'files'], 'readwrite');
    for (const [bid, size, ts] of [['b_new', 10_000_000, 300], ['b_mid', 8_000_000, 200], ['b_old', 1_000_000, 100]]) {
      tx.objectStore('books').put({ id: bid, title: bid, hasFile: true, fileSize: size, fileTs: ts, lastOpened: ts, epoch: 'e' });
      tx.objectStore('files').put({ bookId: bid, data: new Blob(['x']), size });
    }
    await new Promise((r) => { tx.oncomplete = r; });
    const evicted = await EpubStorage.enforceFileLRU({ maxBytes: 12_000_000, minCount: 1, maxCount: 10 });
    assert.deepEqual(evicted.sort(), ['b_mid', 'b_old'], 'LRU 超预算后应单调淘汰所有更老书籍而非贪心保留小书');
  });

  test.it('Cycle 4 回归：Mock IndexedDB 在跨非 IDB await / 外部微任务时强制失活并抛 TransactionInactiveError', async () => {
    resetAll();
    const db = await EpubStorage.connect();
    const tx1 = db.transaction('books', 'readwrite');
    await Promise.resolve();
    assert.throws(() => {
      tx1.objectStore('books').put({ id: 'b-late', title: 'x' });
    }, (err) => err && err.name === 'TransactionInactiveError');

    const tx2 = db.transaction('books', 'readwrite');
    tx2.objectStore('books').put({ id: 'b-ok', title: 'ok' });
    await new Promise((r) => { tx2.oncomplete = r; });

    const tx3 = db.transaction('books', 'readwrite');
    let caughtErr = null;
    await new Promise((resolve) => {
      const getReq = tx3.objectStore('books').get('b-ok');
      getReq.onsuccess = async () => {
        await Promise.resolve();
        await Promise.resolve();
        try {
          tx3.objectStore('books').put({ id: 'b-ok', title: 'after-extra-await' });
        } catch (e) {
          caughtErr = e;
        }
        resolve();
      };
    });
    assert.equal(caughtErr?.name, 'TransactionInactiveError', 'IDB onsuccess 内额外非 IDB await 后必须禁止再复用同一事务');
  });

  test.it('v3.8 Wave 3 回归：importBackupJson 严格白名单剥离未知扩展字段、裁剪超长文本且 exportBackupJson 输出紧凑 JSON', async () => {
    const summary = await EpubStorage.importBackupJson({
      schema: 'epub-reader-backup-v5',
      books: [{ id: 'wl-book', title: 'WL Book', filename: 'wl.epub', unknownExt: { evil: true } }],
      bookmarks: [{ bookId: 'wl-book', id: 'p:0:1', anchor: 'p:0:1', chapter: 'Ch1', nestedJunk: { a: 1 } }],
      highlights: [{
        bookId: 'wl-book',
        id: 'r:0:1:5',
        color: '#ffeb3b',
        text: 'safe',
        note: 'N'.repeat(25000),
        prefix: 'P'.repeat(100),
        suffix: 'S'.repeat(100),
        unknownNested: { x: 1 },
        timestamp: 100
      }]
    });
    assert.equal(summary.booksRestored, 1);
    const meta = await EpubStorage.getBookMeta('wl-book');
    assert.equal(meta.unknownExt, undefined);
    const hls = await EpubStorage.getHighlights('wl-book');
    assert.equal(hls[0].unknownNested, undefined);
    assert.equal(hls[0].note.length, 20000);
    assert.equal(hls[0].prefix.length, 64);
    assert.equal(hls[0].suffix.length, 64);
    const bms = await EpubStorage.getBookmarks('wl-book');
    assert.equal(bms[0].nestedJunk, undefined);
    const exported = await EpubStorage.exportBackupJson();
    assert.equal(exported.includes('\n  '), false, 'exportBackupJson 应输出紧凑 JSON');
  });

  test.it('Phase 2: importBackupJson(merge) 同章同引文语义去重且 enforceFileLRU 对缺失 fileSize 旧书按保守估值预算', async () => {
    await EpubStorage.importBackupJson({
      schema: 'epub-reader-backup-v5',
      books: [{ id: 'sem-book', title: 'Sem Book', filename: 'sem.epub', hasFile: false }],
      highlights: [{
        bookId: 'sem-book', id: 'r:2:100:112', s: 2, o: 100, e: 112,
        text: '相同引文句子', prefix: '前文上下文', suffix: '后文上下文',
        color: '#ffeb3b', note: '旧笔记', timestamp: 1000, updatedAt: 1000
      }]
    }, { mode: 'replace' });

    await EpubStorage.importBackupJson({
      schema: 'epub-reader-backup-v5',
      books: [{ id: 'sem-book', title: 'Sem Book', filename: 'sem.epub', hasFile: false }],
      highlights: [{
        bookId: 'sem-book', id: 'r:2:104:116', s: 2, o: 104, e: 116,
        text: '相同引文句子', prefix: '前文上下文', suffix: '后文上下文',
        color: '#a5d6a7', note: '更新笔记', timestamp: 1000, updatedAt: 5000
      }]
    }, { mode: 'merge' });
    const hls = await EpubStorage.getHighlights('sem-book');
    assert.equal(hls.length, 1, '同章同引文不同坐标高亮 merge 后不应产生重复记录');
    assert.equal(hls[0].id, 'r:2:104:116');
    assert.equal(hls[0].note, '更新笔记');

    const db = await EpubStorage.connect();
    const tx = db.transaction(['books', 'files'], 'readwrite');
    for (let i = 0; i < 3; i++) {
      tx.objectStore('books').put({
        id: `legacy-sz-${i}`, title: `L${i}`, filename: `l${i}.epub`,
        hasFile: true, fileTs: 1000 + i * 100, lastOpened: 1000 + i * 100
      });
      tx.objectStore('files').put({ bookId: `legacy-sz-${i}`, data: new Blob(['x']), filename: `l${i}.epub` });
    }
    await new Promise((r) => { tx.oncomplete = r; });
    const evicted = await EpubStorage.enforceFileLRU({ maxBytes: 3 * 1024 * 1024, minCount: 1, maxCount: 10 });
    assert.deepEqual(evicted.sort(), ['legacy-sz-0', 'legacy-sz-1'], '缺失 fileSize 的历史旧书应按保守默认体积参与预算淘汰');
  });

  test.it('T6: repeated merge importBackupJson is idempotent for reading speed samples (both with ts and legacy without ts)', async () => {
    // 1. 无 ts 历史样本连续 merge 3 次绝不倍增
    const legacyBackup = {
      schema: 'epub-reader-backup-v5',
      books: [{
        id: 'book-legacy-idemp',
        title: 'Legacy Idemp',
        filename: 'legacy.epub',
        lastOpened: 2000,
        speed: {
          sampledSeconds: 0,
          sampledProgress: 0,
          contentUnitCount: 10000,
          contentUnitVersion: 1,
          samples: [
            { units: 200, seconds: 30 },
            { units: 260, seconds: 35 },
            { units: 180, seconds: 25 }
          ]
        }
      }]
    };
    await EpubStorage.importBackupJson(legacyBackup, { mode: 'merge' });
    await EpubStorage.importBackupJson(legacyBackup, { mode: 'merge' });
    await EpubStorage.importBackupJson(legacyBackup, { mode: 'merge' });
    const legacyMeta = await EpubStorage.getBookMeta('book-legacy-idemp');
    assert.equal(legacyMeta.speed.samples.length, 3, '无 ts 历史样本重复 merge 3 次不得倍增');

    // 部分重叠的滑动窗口应按最长前后缀重叠合并
    await EpubStorage.importBackupJson({
      schema: 'epub-reader-backup-v5',
      books: [{
        id: 'book-legacy-idemp',
        title: 'Legacy Idemp',
        filename: 'legacy.epub',
        lastOpened: 3000,
        speed: {
          sampledSeconds: 0,
          sampledProgress: 0,
          contentUnitCount: 10000,
          contentUnitVersion: 1,
          samples: [
            { units: 260, seconds: 35 },
            { units: 180, seconds: 25 },
            { units: 310, seconds: 40 }
          ]
        }
      }]
    }, { mode: 'merge' });
    const overlappedMeta = await EpubStorage.getBookMeta('book-legacy-idemp');
    assert.equal(overlappedMeta.speed.samples.length, 4, '部分重叠的无 ts 样本应按最长前后缀重叠拼接为 4 条');

    // 2. 带 ts 样本：同 ts 重复导入幂等去重，不同时段同 {units, seconds} 合法样本完整保留
    const tsBackup = {
      schema: 'epub-reader-backup-v5',
      books: [{
        id: 'book-ts-idemp',
        title: 'TS Idemp',
        filename: 'ts.epub',
        lastOpened: 5000,
        speed: {
          sampledSeconds: 0,
          sampledProgress: 0,
          contentUnitCount: 10000,
          contentUnitVersion: 1,
          samples: [
            { units: 200, seconds: 30, ts: 1000001 },
            { units: 200, seconds: 30, ts: 2000002 }
          ]
        }
      }]
    };
    await EpubStorage.importBackupJson(tsBackup, { mode: 'merge' });
    await EpubStorage.importBackupJson(tsBackup, { mode: 'merge' });
    await EpubStorage.importBackupJson(tsBackup, { mode: 'merge' });
    const tsMeta = await EpubStorage.getBookMeta('book-ts-idemp');
    assert.equal(tsMeta.speed.samples.length, 2, '不同 ts 的同值合法样本必须保留且重复导入 3 次保持幂等');
    assert.deepEqual(tsMeta.speed.samples.map((s) => s.ts), [1000001, 2000002]);
  });

  test.it('T6: single backup with duplicate contentHash books and bookmarks updates in-memory map without self-overwrite', async () => {
    const backup = {
      schema: 'epub-reader-backup-v5',
      books: [
        {
          id: 'dup-book-a',
          title: 'Book A',
          filename: 'a.epub',
          contentHash: 'hash-dup-001',
          time: 500,
          lastOpened: 9000,
          pos: { anchor: 'p:5:100', percentage: 60, observedAt: 9000 }
        },
        {
          id: 'dup-book-b',
          title: '未知书名',
          filename: 'b.epub',
          contentHash: 'hash-dup-001',
          time: 100,
          lastOpened: 2000,
          pos: { anchor: 'p:1:10', percentage: 5, observedAt: 2000 }
        }
      ],
      bookmarks: [
        { bookId: 'dup-book-a', id: 'bm-1', anchor: 'p:5:100', chapter: 'New Chapter', timestamp: 5000 },
        { bookId: 'dup-book-b', id: 'bm-1', anchor: 'p:1:10', chapter: 'Old Chapter', timestamp: 1000 }
      ]
    };

    await EpubStorage.importBackupJson(backup, { mode: 'merge' });
    const shelf = await EpubStorage.getShelfSnapshot();
    const dupBooks = shelf.filter((b) => b.contentHash === 'hash-dup-001');
    assert.equal(dupBooks.length, 1, '同备份内重复 contentHash 书籍应归并为 1 本');
    assert.equal(dupBooks[0].id, 'dup-book-a');
    assert.equal(dupBooks[0].time, 500, '同备份后条较旧记录不得覆盖前条已合并的 time');
    assert.equal(dupBooks[0].pos.anchor, 'p:5:100', '同备份后条较旧记录不得覆盖前条较新进度');
    assert.equal(dupBooks[0].title, 'Book A');

    const bms = await EpubStorage.getBookmarks('dup-book-a');
    assert.equal(bms.length, 1);
    assert.equal(bms[0].chapter, 'New Chapter', '同备份内重复书签后条较旧时间戳不得覆盖前条新书签');
  });

  test.it('T6: merge preserves local filename when local book hasFile=true', async () => {
    const file = makeMinimalEpubZip(77, 'local-cached.epub');
    const { bookId } = await EpubStorage.importBookFile(file);
    const before = await EpubStorage.getBookMeta(bookId);
    assert.equal(before.hasFile, true);
    assert.equal(before.filename, 'local-cached.epub');

    await EpubStorage.importBackupJson({
      schema: 'epub-reader-backup-v5',
      books: [{
        id: 'other-device-id',
        title: 'Renamed From Cloud',
        filename: 'cloud-renamed.epub',
        contentHash: before.contentHash,
        lastOpened: Date.now() + 10000
      }]
    }, { mode: 'merge' });

    const after = await EpubStorage.getBookMeta(bookId);
    assert.equal(after.hasFile, true);
    assert.equal(after.filename, 'local-cached.epub', '本地 hasFile=true 时 merge 必须保护本地真实 filename');
  });

  test.it('T12: all readonly methods recover once when db.transaction throws synchronous InvalidStateError, and do not swallow inner callback errors', async () => {
    const file = makeMinimalEpubZip(88, 'ro-heal.epub');
    const { bookId } = await EpubStorage.importBookFile(file);
    await EpubStorage.savePreferences({ theme: 'dark', fontSize: 21 });
    await EpubStorage.putHighlight(bookId, { id: 'r:0:1:5', text: 'hi', color: '#ffeb3b', timestamp: 100 });
    await EpubStorage.putBookmark(bookId, { id: 'p:0:1', anchor: 'p:0:1', chapter: 'C1', progress: 1, timestamp: 100 });
    await EpubStorage.saveCover(bookId, new Blob(['cover'], { type: 'image/png' }));

    const makeClosedDb = () => ({
      objectStoreNames: { contains: () => true },
      transaction() {
        const err = new Error('The database connection is closing.');
        err.name = 'InvalidStateError';
        throw err;
      }
    });

    const injectStaleDb = () => {
      const closed = makeClosedDb();
      EpubStorage._db = closed;
      EpubStorage._dbPromise = Promise.resolve(closed);
    };

    const cases = [
      ['getPreferences', () => EpubStorage.getPreferences(), (res) => assert.equal(res.theme, 'dark')],
      ['getShelfSnapshot', () => EpubStorage.getShelfSnapshot(), (res) => assert.ok(res.some((b) => b.id === bookId))],
      ['getBookMeta', () => EpubStorage.getBookMeta(bookId), (res) => assert.equal(res.id, bookId)],
      ['getBookOpenBundle', () => EpubStorage.getBookOpenBundle(bookId), (res) => assert.equal(res.meta.id, bookId)],
      ['getHighlights', () => EpubStorage.getHighlights(bookId), (res) => assert.equal(res.length, 1)],
      ['getAllHighlights', () => EpubStorage.getAllHighlights(), (res) => assert.equal(res[bookId].length, 1)],
      ['getBookmarks', () => EpubStorage.getBookmarks(bookId), (res) => assert.equal(res.length, 1)],
      ['getCover', () => EpubStorage.getCover(bookId), (res) => assert.ok(res instanceof Blob)],
      ['getFile', () => EpubStorage.getFile(bookId), (res) => assert.ok(res && res.data && res.data.size > 0)],
      ['exportBackupJson', () => EpubStorage.exportBackupJson(), (res) => assert.ok(JSON.parse(res).books.some((b) => b.id === bookId))]
    ];

    for (const [name, invoke, verify] of cases) {
      injectStaleDb();
      const result = await invoke();
      verify(result);
      assert.ok(EpubStorage._db, `${name} 自愈后应持有有效数据库连接`);
    }

    // 内部 fn(tx) 抛出的异步/同步 InvalidStateError 绝不能被当作断连吞掉重试
    let connectCalls = 0;
    const origConnect = EpubStorage.connect;
    try {
      EpubStorage.connect = function () {
        connectCalls++;
        return origConnect.call(this);
      };
      await assert.rejects(
        () => EpubStorage._runReadOnlyTx('books', async () => {
          const err = new Error('Transaction inactive inside fn');
          err.name = 'InvalidStateError';
          throw err;
        }),
        (err) => err?.name === 'InvalidStateError' && /Transaction inactive/.test(err.message)
      );
      assert.equal(connectCalls, 0, 'fn(tx) 内部异常不得触发重连重试');

      // 连续两次 db.transaction() 抛 InvalidStateError 时严格只重试一次后拒绝，不死循环
      let txAttempts = 0;
      const alwaysClosedDb = {
        objectStoreNames: { contains: () => true },
        transaction() {
          txAttempts++;
          const err = new Error('Always closing');
          err.name = 'InvalidStateError';
          throw err;
        }
      };
      EpubStorage._db = alwaysClosedDb;
      EpubStorage._dbPromise = Promise.resolve(alwaysClosedDb);
      EpubStorage.connect = async () => alwaysClosedDb;
      await assert.rejects(
        () => EpubStorage.getBookMeta(bookId),
        (err) => err?.name === 'InvalidStateError'
      );
      assert.equal(txAttempts, 2, '同步断连仅允许重试 1 次（共 2 次尝试）');
    } finally {
      EpubStorage.connect = origConnect;
      EpubStorage._db = null;
      EpubStorage._dbPromise = null;
    }
  });

  test.it('T12: getBookOpenBundle({ includeFile: true, onPreferences }) reads 5 stores in single tx and invokes onPreferences before file Blob completes', async () => {
    const file = makeMinimalEpubZip(89, 'cold-bundle.epub');
    const { bookId } = await EpubStorage.importBookFile(file);
    await EpubStorage.savePreferences({ theme: 'dark', fontSize: 22 });
    await EpubStorage.putHighlight(bookId, { id: 'r:0:2:6', text: 'cold', color: '#ffeb3b', timestamp: 100 });
    await EpubStorage.putBookmark(bookId, { id: 'p:0:2', anchor: 'p:0:2', chapter: 'C1', progress: 2, timestamp: 100 });

    const realDb = await EpubStorage.connect();
    let txCount = 0;
    let txStoresSeen = null;
    let releaseFileReq = null;
    const origTx = realDb.transaction.bind(realDb);
    realDb.transaction = (stores, mode) => {
      txCount++;
      txStoresSeen = Array.isArray(stores) ? [...stores] : [stores];
      const realTx = origTx(stores, mode);
      const origObjectStore = realTx.objectStore.bind(realTx);
      realTx.objectStore = (name) => {
        const os = origObjectStore(name);
        if (name !== 'files') return os;
        const origGet = os.get.bind(os);
        return {
          get(key) {
            const realReq = origGet(key);
            const delayedReq = { result: undefined, error: null, onsuccess: null, onerror: null };
            let realDone = false;
            let released = false;
            const maybeFire = () => {
              if (realDone && released) {
                delayedReq.result = realReq.result;
                delayedReq.onsuccess?.({ target: delayedReq });
              }
            };
            realReq.onsuccess = () => { realDone = true; maybeFire(); };
            realReq.onerror = () => { delayedReq.error = realReq.error; delayedReq.onerror?.({ target: delayedReq }); };
            releaseFileReq = () => { released = true; maybeFire(); };
            return delayedReq;
          }
        };
      };
      return realTx;
    };

    try {
      const events = [];
      let earlyPrefs = null;
      const bundlePromise = EpubStorage.getBookOpenBundle(bookId, {
        includeFile: true,
        onPreferences(prefs) {
          earlyPrefs = prefs;
          events.push('onPreferences');
        }
      });

      // 等待 kv('preferences') 请求返回，此时 files Blob 仍挂在 releaseFileReq 门栓后
      await flushAsync(4);
      assert.equal(txCount, 1, 'getBookOpenBundle(includeFile) 必须合并为单次 IDB 事务');
      assert.ok(txStoresSeen.includes('files') && txStoresSeen.includes('kv') && txStoresSeen.includes('books'));
      assert.deepEqual(events, ['onPreferences'], '必须在 files 大 Blob 完成前立即触发 onPreferences');
      assert.equal(earlyPrefs?.theme, 'dark');
      assert.equal(earlyPrefs?.fontSize, 22);

      events.push('beforeFileRelease');
      releaseFileReq();
      const bundle = await bundlePromise;
      events.push('bundleResolved');

      assert.deepEqual(events, ['onPreferences', 'beforeFileRelease', 'bundleResolved']);
      assert.equal(bundle.meta.id, bookId);
      assert.equal(bundle.prefs.theme, 'dark');
      assert.equal(bundle.highlights.length, 1);
      assert.equal(bundle.bookmarks.length, 1);
      assert.ok(bundle.file && bundle.file.data && bundle.file.data.size > 0);
    } finally {
      realDb.transaction = origTx;
    }
  });

  test.it('T14: storage speed records strip zombie sampledSeconds/sampledProgress and operate purely on samples[]', async () => {
    const bookId = 'book_pure_samples';
    await seedBookRecord(EpubStorage, { id: bookId, title: 'Pure', epoch: 'ep-pure' });
    const meta0 = await EpubStorage.getBookMeta(bookId);
    assert.equal('sampledSeconds' in meta0.speed, false, '默认 speed 不再含 sampledSeconds');
    assert.equal('sampledProgress' in meta0.speed, false, '默认 speed 不再含 sampledProgress');

    // 导入含旧 sampledSeconds/sampledProgress 的极旧备份：安全降级剥离僵尸字段，完整保留 samples[] 与 contentUnitCount
    await EpubStorage.importBackupJson({
      schema: 'epub-reader-backup-v5',
      books: [{
        id: 'book_ancient_backup',
        title: 'Ancient',
        filename: 'ancient.epub',
        speed: {
          sampledSeconds: 999,
          sampledProgress: 0.5,
          contentUnitCount: 12000,
          contentUnitVersion: 1,
          samples: [{ units: 300, seconds: 30, ts: 12345 }]
        }
      }]
    }, { mode: 'merge' });
    const ancient = await EpubStorage.getBookMeta('book_ancient_backup');
    assert.equal('sampledSeconds' in ancient.speed, false);
    assert.equal('sampledProgress' in ancient.speed, false);
    assert.equal(ancient.speed.contentUnitCount, 12000);
    assert.equal(ancient.speed.samples.length, 1);
    assert.equal(ancient.speed.samples[0].units, 300);
  });

  test.it('T19: Mock IndexedDB 严格对齐 structuredClone，拒绝含方法的非标准伪 Blob 对象并抛出 DataCloneError', async () => {
    const db = await EpubStorage.connect();
    const tx = db.transaction(['files'], 'readwrite');
    const store = tx.objectStore('files');
    const fakeBlobLike = {
      size: 16,
      slice() { return this; },
      async arrayBuffer() { return new ArrayBuffer(16); }
    };
    assert.throws(
      () => store.put({ bookId: 'fake_blob_book', filename: 'fake.epub', blob: fakeBlobLike, size: 16, timestamp: 1 }),
      (err) => err && err.name === 'DataCloneError'
    );
  });
});
