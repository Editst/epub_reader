'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWindowScript } = require('../../helpers/browser_env');
const { buildEdgeCasesEpub } = require('../../fixtures/epub_fixtures');

loadWindowScript('src/engine/epub-zip.js');
loadWindowScript('src/engine/epub-anchor.js');
loadWindowScript('src/engine/epub-book.js');

test.describe('LegacyMigration v4 → v5 迁移器', () => {
  test.beforeEach(() => {
    if (global.resetAll) global.resetAll();
  });

  test.it('迁移前生成完整 JSON 备份，幂等重入，过滤墓碑孤儿，补齐未读新书 fileTs，并保留旧 chrome.storage.local 键', async () => {
    const now = Date.now();
    // 预置旧版 v4 IndexedDB 数据（仅 files/covers/locations）
    const openReq = indexedDB.open('EpubReaderDB', 4);
    const dbV4 = await new Promise((resolve, reject) => {
      openReq.onupgradeneeded = (e) => {
        const db = e.target.result;
        const files = db.createObjectStore('files', { keyPath: 'bookId' });
        files.createIndex('by_filename', 'filename', { unique: false });
        db.createObjectStore('covers', { keyPath: 'bookId' });
        db.createObjectStore('locations', { keyPath: 'bookId' });
      };
      openReq.onsuccess = (e) => resolve(e.target.result);
      openReq.onerror = (e) => reject(e.target.error);
    });

    const v4Tx = dbV4.transaction(['files', 'covers'], 'readwrite');
    v4Tx.objectStore('files').put({ bookId: 'book-keep', filename: 'keep.epub', data: new Uint8Array([1, 2]), timestamp: now - 5000 });
    v4Tx.objectStore('files').put({ bookId: 'book-unread', filename: 'unread.epub', data: new Uint8Array([3, 4]), timestamp: now });
    v4Tx.objectStore('files').put({ bookId: 'book-deleted', filename: 'del.epub', data: new Uint8Array([5, 6]), timestamp: now - 10000 });
    v4Tx.objectStore('covers').put({ bookId: 'book-keep', blob: { tag: 'cover-keep' } });
    v4Tx.objectStore('covers').put({ bookId: 'book-deleted', blob: { tag: 'cover-del' } });
    await new Promise((r) => { v4Tx.oncomplete = r; });

    // 预置旧版 chrome.storage.local 数据
    await new Promise((r) => chrome.storage.local.set({
      preferences: { theme: 'sepia', fontSize: 20 },
      recentBooks: [
        { id: 'book-keep', title: '保留书籍', author: '作者A', filename: 'keep.epub', lastOpened: now - 2000 },
        { id: 'book-deleted', title: '已删书籍', author: '作者B', filename: 'del.epub', lastOpened: now - 9000 }
      ],
      'bookMeta_book-keep': {
        pos: { cfi: 'epubcfi(/6/4!/4/2:0)', percentage: 33.3, timestamp: now - 1000 },
        time: 420,
        speed: { sampledSeconds: 150, sampledProgress: 0.1, contentUnitCount: 8000, contentUnitVersion: 1 }
      },
      'highlights_book-keep': [
        { cfi: 'epubcfi(/6/4!/4/2:2,/4/2:8)', text: '重点句子', color: '#ffeb3b', note: '笔记', timestamp: now - 500 }
      ],
      'bookmarks_book-keep': [
        { cfi: 'epubcfi(/6/4!/4/2:0)', chapter: '第一章', progress: 33.3, timestamp: now - 600 }
      ],
      'highlights_book-deleted': [
        { cfi: 'epubcfi(/6/2!/4/2:0)', text: '孤儿标注', color: '#a5d6a7', note: '', timestamp: 100 }
      ],
      'deletedBook_book-deleted': now - 100
    }, r));

    // 触发首次迁移（并发两次调用也应幂等）
    const [r1, r2] = await Promise.all([
      EpubStorage.connect().then(() => ({ ok: true })),
      LegacyMigration.ensureMigrated(EpubStorage)
    ]);
    assert.ok(r1.ok);
    assert.ok(r2);

    // 再次调用应直接跳过
    const r3 = await LegacyMigration.ensureMigrated(EpubStorage);
    assert.equal(r3.skipped, true);

    // 1. 验证迁移标记与 JSON 备份快照
    assert.equal(await EpubStorage.getKv('migrated_v5'), true);
    const backup = await EpubStorage.getKv('backup_v4_snapshot');
    assert.equal(backup.schema, 'epub-reader-backup-v4');
    assert.ok(LegacyMigration.getLastBackupJson().includes('保留书籍'));

    // 2. 验证偏好
    const prefs = await EpubStorage.getPreferences();
    assert.equal(prefs.theme, 'sepia');
    assert.equal(prefs.fontSize, 20);

    // 3. 验证书籍与孤儿过滤 + 未读新书 fileTs
    const shelf = await EpubStorage.getShelfSnapshot();
    const ids = shelf.map((b) => b.id);
    assert.ok(ids.includes('book-keep'));
    assert.ok(ids.includes('book-unread'), 'files 中存在但不在 recentBooks 的未读新书应被保留');
    assert.ok(!ids.includes('book-deleted'), '墓碑标记的书籍必须被过滤');

    const unreadBook = shelf.find((b) => b.id === 'book-unread');
    assert.equal(unreadBook.hasFile, true);
    assert.equal(unreadBook.fileTs, now);

    // 4. 验证高亮、书签、元数据及封面完整迁入
    const keepMeta = await EpubStorage.getBookMeta('book-keep');
    assert.equal(keepMeta.time, 420);
    assert.equal(keepMeta.pos.cfi, 'epubcfi(/6/4!/4/2:0)');
    assert.equal((await EpubStorage.getHighlights('book-keep')).length, 1);
    assert.equal((await EpubStorage.getBookmarks('book-keep')).length, 1);
    assert.deepEqual(await EpubStorage.getHighlights('book-deleted'), []);
    assert.equal(await EpubStorage.getFile('book-deleted'), null);
    assert.equal(await EpubStorage.getCover('book-deleted'), null);

    // 5. 验证旧 chrome.storage.local 键保留未删
    const rawChrome = await new Promise((r) => chrome.storage.local.get(null, r));
    assert.ok(rawChrome.preferences, '旧 chrome.storage.local 键必须保留一版');
    assert.ok(rawChrome.recentBooks, '旧 recentBooks 键必须保留一版');
    assert.ok(rawChrome['highlights_book-keep'], '旧 highlights 键必须保留一版');
  });

  test.it('parseLegacyCfiInfo 准确提取 spine 序号与 stepHint', () => {
    assert.deepEqual(LegacyMigration.parseLegacyCfiInfo('epubcfi(/6/4!/4/2:0)'), { s: 1, stepHint: 2 });
    assert.deepEqual(LegacyMigration.parseLegacyCfiInfo('epubcfi(/6/2!/4/10:12)'), { s: 0, stepHint: 10 });
    assert.equal(LegacyMigration.parseLegacyCfiInfo('r:0:1:5'), null);
  });

  test.it('migrateAnchorsIfNeeded 将 legacyCfi 转换为 r:s:o:e / p:s:o 并保留原记录与快照，缺失二进制时安全跳过', async () => {
    const now = Date.now();
    await EpubStorage.connect();
    const epubBytes = new Uint8Array(buildEdgeCasesEpub());
    const db = await EpubStorage.connect();
    const tx = db.transaction(['files', 'books'], 'readwrite');
    tx.objectStore('files').put({ bookId: 'book-mig', filename: 'mig.epub', blob: epubBytes, timestamp: now });
    tx.objectStore('books').put({ id: 'book-mig', title: '测试书', author: '作者', filename: 'mig.epub', hasFile: true, fileTs: now, epoch: 'ep-mig', pos: null, time: 0, speed: { sampledSeconds: 0, sampledProgress: 0, contentUnitCount: null, contentUnitVersion: 0 } });
    await new Promise((res) => { tx.oncomplete = res; });
    await EpubStorage.saveBookIdentity('book-evicted', { title: '已淘汰书', author: '作者' });

    await EpubStorage.saveHighlights('book-mig', [
      { id: 'h1', cfi: 'epubcfi(/6/2!/4/2:0,/4/2:6)', text: 'Target text', color: '#ffeb3b', note: '笔记', timestamp: now }
    ]);
    await EpubStorage.saveBookmarks('book-mig', [
      { id: 'b1', cfi: 'epubcfi(/6/2!/4/2:0)', chapter: 'Ch1', progress: 0.2, timestamp: now }
    ]);
    await EpubStorage.saveHighlights('book-evicted', [
      { id: 'h2', cfi: 'epubcfi(/6/4!/4/2:0)', text: '无正文文件高亮', color: 'transparent', note: '纯笔记', timestamp: now }
    ]);

    const origDOMParser = global.DOMParser;
    const origOpen = EpubBook.open;
    const origBuildTextIndex = EpubAnchor.buildTextIndex;
    global.DOMParser = function MockDOMParser() {
      return {
        parseFromString() {
          return {
            querySelector() { return null; },
            body: { nodeType: 1 },
            documentElement: { nodeType: 1 }
          };
        }
      };
    };
    EpubBook.open = async () => ({
      spine: [{ index: 0, zipPath: 'ch1.xhtml' }],
      async getSectionRawHtml() { return '<p>Intro prefix Target text suffix end.</p>'; },
      anchorFromProgress() { return { s: 0, o: 0, ratio: 0 }; },
      destroy() {}
    });
    EpubAnchor.buildTextIndex = () => ({
      text: 'Intro prefix Target text suffix end.',
      totalLength: 36,
      segments: []
    });

    try {
      const res1 = await LegacyMigration.migrateAnchorsIfNeeded(EpubStorage);
      assert.equal(res1.skipped, false);
      assert.equal(res1.convertedHighlights, 1);
      assert.equal(res1.convertedBookmarks, 1);

      const migratedHls = await EpubStorage.getHighlights('book-mig');
      assert.equal(migratedHls.length, 1);
      assert.equal(migratedHls[0].id, 'r:0:13:24');
      assert.equal(migratedHls[0].cfi, 'r:0:13:24');
      assert.equal(migratedHls[0].legacyCfi, 'epubcfi(/6/2!/4/2:0,/4/2:6)');
      assert.equal(migratedHls[0].s, 0);
      assert.equal(migratedHls[0].o, 13);
      assert.equal(migratedHls[0].e, 24);
      assert.equal(migratedHls[0].note, '笔记');

      const migratedBms = await EpubStorage.getBookmarks('book-mig');
      assert.equal(migratedBms.length, 1);
      assert.equal(migratedBms[0].id, 'p:0:1');
      assert.equal(migratedBms[0].cfi, 'p:0:1');
      assert.equal(migratedBms[0].legacyCfi, 'epubcfi(/6/2!/4/2:0)');
      assert.equal(migratedBms[0].s, 0);
      assert.equal(migratedBms[0].o, 1);

      // 无文件的已淘汰书籍应完整保留原高亮数据，不丢数据，且不得提前置全局 migrated_anchor_v1 = true
      const evictedHls = await EpubStorage.getHighlights('book-evicted');
      assert.equal(evictedHls.length, 1);
      assert.equal(evictedHls[0].cfi, 'epubcfi(/6/4!/4/2:0)');

      assert.equal(await EpubStorage.getKv('migrated_anchor_v1'), undefined);
      const backup = await EpubStorage.getKv('backup_anchor_v1_snapshot');
      assert.ok(backup && Array.isArray(backup.books));

      const res2 = await LegacyMigration.migrateAnchorsIfNeeded(EpubStorage);
      assert.equal(res2.skipped, true);

      // 重新导回 book-evicted 后按书即时补迁，保留 legacyCfi 且不丢失原笔记
      await EpubStorage.saveHighlights('book-evicted', [
        { id: 'h2-ev', cfi: 'epubcfi(/6/2!/4/2:0)', text: 'Target text', color: 'transparent', note: '纯笔记', timestamp: now }
      ]);
      await LegacyMigration.migrateBookAnchorsIfNeeded(EpubStorage, 'book-evicted', {
        spine: [{ index: 0, zipPath: 'ch1.xhtml' }],
        async getSectionRawHtml() { return '<p>Intro prefix Target text suffix end.</p>'; },
        anchorFromProgress() { return { s: 0, o: 0, ratio: 0 }; }
      });
      const healed = await EpubStorage.getHighlights('book-evicted');
      assert.equal(healed.length, 1);
      assert.match(healed[0].id, /^r:0:/);
      assert.equal(healed[0].legacyCfi, 'epubcfi(/6/2!/4/2:0)');
    } finally {
      global.DOMParser = origDOMParser;
      EpubBook.open = origOpen;
      EpubAnchor.buildTextIndex = origBuildTextIndex;
    }
  });

  test.it('ensureMigrated 首次迁移后命中 _migratedV5 内存短路，不再重复读取 kv 表', async () => {
    LegacyMigration.resetState();
    let getKvCount = 0;
    const fakeStorage = {
      async _connectRaw() {
        return {
          transaction() {
            const tx = { oncomplete: null, onerror: null };
            setImmediate(() => tx.oncomplete?.());
            return {
              ...tx,
              objectStore: () => ({})
            };
          }
        };
      },
      _kvGet() {
        getKvCount++;
        return true;
      }
    };
    await LegacyMigration.ensureMigrated(fakeStorage);
    await LegacyMigration.ensureMigrated(fakeStorage);
    await LegacyMigration.ensureMigrated(fakeStorage);
    assert.equal(getKvCount, 1, '确认 migrated_v5=true 后应内存短路跳过后续 kv 检查');
  });
});
