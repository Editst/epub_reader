'use strict';

const assert = require('node:assert/strict');
const { waitUntil, waitReaderSettled, resetExtensionState } = require('../cdp_harness');

/**
 * 场景组 1：书架导入/备份、Home/Popup 状态、XSS 沙箱隔离、PDCA2 回归与多形态夹具首屏
 */
async function runShelfAndFixturesScenario(ctx) {
  const { session, pClient, urls, fixtures, fakeDocxB64 } = ctx;

  // ── 1. Home: 伪造 ZIP 拦截、合规批量导入、备份导出/恢复往返与淘汰书状态 ───
  await resetExtensionState(pClient, urls);
  await pClient.send('Page.navigate', { url: urls.home });
  await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && !!document.getElementById('btn-import-backup')`), 10000, 25);

  const importAndBackup = await pClient.eval(`(async () => {
    await EpubStorage.removeAllBooks();
    const toFile = (b64, name) => {
      const raw = atob(b64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return new File([bytes], name, { type: 'application/epub+zip' });
    };

    let rejectedFakeZip = false;
    try {
      await EpubStorage.importBookFile(toFile(${JSON.stringify(fakeDocxB64)}, 'fake.docx.epub'));
    } catch (e) {
      rejectedFakeZip = /container\\.xml|Invalid EPUB archive/i.test(e.message || '');
    }

    const ids = {};
    for (const s of ${JSON.stringify(fixtures)}) {
      const res = await EpubStorage.importBookFile(toFile(s.base64, s.name), { skipLRU: true });
      ids[s.key] = res.bookId;
    }

    // 测试备份导出与恢复往返（保持 hasFile=true 与高亮/偏好恢复）
    await EpubStorage.savePreferences({ theme: 'sepia', fontSize: 20 });
    await EpubStorage.putHighlight(ids.pdca2, { id: 'r:0:1:6', text: '测试高亮', color: '#a5d6a7', timestamp: 12345 });
    const rawBackup = await EpubStorage.exportBackupJson();
    await EpubStorage.savePreferences({ theme: 'light', fontSize: 14 });
    await EpubStorage.updateHighlights(ids.pdca2, () => []);
    const restored = await EpubStorage.importBackupJson(rawBackup);
    const prefsAfter = await EpubStorage.getPreferences();
    const metaAfter = await EpubStorage.getBookMeta(ids.pdca2);
    const hlAfter = await EpubStorage.getHighlights(ids.pdca2);
    await EpubStorage.savePreferences({ theme: 'light', fontSize: 18 });

    // 插入已淘汰示例记录验证 Home/Popup 状态徽章
    await EpubStorage.recordBookOpened('evicted-demo-id', {
      title: 'LRU已淘汰示例书',
      author: 'Test Author',
      filename: 'evicted.epub'
    });
    const snap = await EpubStorage.getShelfSnapshot();
    return {
      rejectedFakeZip,
      ids,
      snapCount: snap.length,
      booksRestored: restored.booksRestored,
      themeRestored: prefsAfter.theme,
      hasFileAfter: metaAfter.hasFile,
      hlRestoredCount: hlAfter.length
    };
  })()`);

  assert.equal(importAndBackup.rejectedFakeZip, true, '应拒绝缺少 container.xml 的伪装 ZIP');
  assert.equal(importAndBackup.snapCount, fixtures.length + 1);
  assert.equal(importAndBackup.themeRestored, 'sepia');
  assert.equal(importAndBackup.hasFileAfter, true);
  assert.equal(importAndBackup.hlRestoredCount, 1);

  // ── 2. Home & Popup UI 校验 ────────────────────────────────────────────────
  await pClient.send('Page.navigate', { url: urls.home });
  await waitUntil(() => pClient.eval(`document.querySelectorAll('#books-container .book-card:not(.skeleton-card)').length >= ${fixtures.length + 1}`), 10000, 40);
  const homeCheck = await pClient.eval(`(() => {
    const evicted = document.querySelector('.book-card[data-book-id="evicted-demo-id"]');
    return {
      totalCards: document.querySelectorAll('#books-container .book-card:not(.skeleton-card)').length,
      hasEvictedClass: !!evicted?.classList.contains('is-evicted')
    };
  })()`);
  assert.equal(homeCheck.totalCards, fixtures.length + 1);
  assert.equal(homeCheck.hasEvictedClass, true);

  // Home UI 备份恢复(merge)与 Markdown 导出按钮交互往返
  const homeUiExportAndMerge = await pClient.eval(`(async () => {
    const rawBackup = await EpubStorage.exportBackupJson();
    const parsed = JSON.parse(rawBackup);
    parsed.books.push({
      id: 'ui-merge-book',
      title: 'UI合并导入测试书',
      author: 'Merge Author',
      filename: 'ui-merge.epub',
      lastOpened: Date.now()
    });
    const backupFile = new File([JSON.stringify(parsed)], 'backup.json', { type: 'application/json' });
    const dt = new DataTransfer();
    dt.items.add(backupFile);
    const input = document.getElementById('backup-file-input');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const deadline = Date.now() + 5000;
    let mergedCard = null;
    while (Date.now() < deadline) {
      mergedCard = document.querySelector('.book-card[data-book-id="ui-merge-book"]');
      if (mergedCard) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    // 触发 Markdown 导出按钮（拦截 a.click 验证生成有效 blob 下载）
    let exportedFileName = '';
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download && this.download.endsWith('.md')) exportedFileName = this.download;
    };
    try {
      document.getElementById('btn-export-all')?.click();
      const exportDl = Date.now() + 3000;
      while (Date.now() < exportDl && !exportedFileName) {
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      HTMLAnchorElement.prototype.click = origClick;
    }
    await EpubStorage.removeBook('ui-merge-book');
    return { mergedVisible: Boolean(mergedCard), exportedFileName };
  })()`);
  assert.equal(homeUiExportAndMerge.mergedVisible, true, 'Home UI #backup-file-input 合并恢复应立即可见');
  assert.match(homeUiExportAndMerge.exportedFileName, /^epub_notes_\d{4}-\d{2}-\d{2}\.md$/, 'Home UI Markdown 导出应生成本地日期文件名');

  await pClient.send('Page.navigate', { url: urls.popup });
  await waitUntil(() => pClient.eval(`document.querySelectorAll('#recent-list .recent-item').length >= ${fixtures.length + 1}`), 10000, 40);
  const popupCheck = await pClient.eval(`(() => {
    const ev = document.querySelector('#recent-list .recent-item[data-book-id="evicted-demo-id"]');
    return {
      count: document.querySelectorAll('#recent-list .recent-item').length,
      hasEvictedClass: !!ev?.classList.contains('is-evicted'),
      badgeText: ev?.querySelector('.recent-item-evicted')?.textContent || ''
    };
  })()`);
  assert.equal(popupCheck.count, fixtures.length + 1);
  assert.equal(popupCheck.hasEvictedClass, true);
  assert.equal(popupCheck.badgeText, '需重导');

  // 在加载 XSS 样本前先断言 Home/Popup 阶段零运行时/CSP 异常，避免 resetEvents 掩盖前置错误
  session.assertCleanRuntime('E2E Shelf & Popup');

  // ── 3. XSS 沙箱拦截、CDP 网络零外泄证明 & 作者 !important 主题压制 ─────────
  await pClient.send('Network.enable');
  pClient.resetEvents();
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(importAndBackup.ids.xss)}` });
  await waitReaderSettled(pClient);
  await waitUntil(() => pClient.eval(`Boolean(document.querySelector('#epub-viewer iframe')?.contentDocument?.body?.textContent?.includes('安全正文内容'))`), 5000, 20);
  const remoteRequests = pClient.events
    .filter((e) => e.method === 'Network.requestWillBeSent')
    .map((e) => e.params?.request?.url || '')
    .filter((u) => /^(?:https?|ftp):/i.test(u));
  await pClient.send('Network.disable');
  assert.deepEqual(remoteRequests, [], `恶意 XSS 书籍不得触发任何远程网络请求: ${JSON.stringify(remoteRequests)}`);

  const xssCheck = await pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const win = iframe?.contentWindow;
    const doc = iframe?.contentDocument;
    return {
      inlineXss: Boolean(win?.__INLINE_XSS || window.__INLINE_XSS),
      imgXss: Boolean(win?.__IMG_XSS || window.__IMG_XSS),
      svgXss: Boolean(win?.__SVG_XSS || window.__SVG_XSS),
      jsLinkXss: Boolean(win?.__JS_LINK_XSS || window.__JS_LINK_XSS),
      bodyBg: win?.getComputedStyle(doc.body)?.backgroundColor || '',
      scriptCount: doc?.querySelectorAll('script').length || 0,
      bodyText: doc?.body?.textContent?.trim() || ''
    };
  })()`);
  assert.equal(xssCheck.inlineXss, false);
  assert.equal(xssCheck.imgXss, false);
  assert.equal(xssCheck.svgXss, false);
  assert.equal(xssCheck.jsLinkXss, false);
  assert.equal(xssCheck.scriptCount, 0);
  assert.notEqual(xssCheck.bodyBg, 'rgb(255, 0, 0)');
  assert.ok(xssCheck.bodyText.includes('安全正文内容'));
  // 严格断言 XSS 阶段零 Runtime.exceptionThrown 与 console.error，仅清理预期 CSP/missing.png 日志
  const xssExceptions = pClient.events.filter((e) => e.method === 'Runtime.exceptionThrown');
  assert.deepEqual(xssExceptions, [], `XSS 夹具不得触发未捕获异常: ${JSON.stringify(xssExceptions)}`);
  const xssConsoleErrors = pClient.events.filter((e) => e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error');
  assert.deepEqual(xssConsoleErrors, [], `XSS 夹具不得触发 console.error: ${JSON.stringify(xssConsoleErrors)}`);
  const unexpectedLogs = pClient.events.filter((e) => {
    if (e.method !== 'Log.entryAdded') return false;
    const entry = e.params?.entry || {};
    const isExpected404 = entry.source === 'network' && /\/missing\.png$/.test(entry.url || '');
    const isExpectedCsp = entry.source === 'security' || /Content Security Policy/i.test(entry.text || '');
    return !isExpected404 && !isExpectedCsp && (entry.level === 'error' || entry.source === 'security');
  });
  assert.deepEqual(unexpectedLogs, [], `XSS 夹具出现非预期错误日志: ${JSON.stringify(unexpectedLogs)}`);
  pClient.events = pClient.events.filter((e) => e.method !== 'Log.entryAdded');

  // ── 4. PDCA2 回归：脚注弹窗、窄视口 420x800 约束 & NBSP 搜索 ────────────────
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(importAndBackup.ids.pdca2)}` });
  await waitReaderSettled(pClient);
  await waitUntil(() => pClient.eval(`Boolean(document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('a[href="ch2.xhtml#fn1"]'))`), 15000, 50);
  const fnCheck = await pClient.eval(`(async () => {
    const link = document.querySelector('#epub-viewer iframe').contentDocument.querySelector('a[href="ch2.xhtml#fn1"]');
    link.click();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (document.getElementById('annotation-popup')?.classList.contains('is-visible')) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const popup = document.getElementById('annotation-popup');
    return {
      visible: popup.classList.contains('is-visible'),
      open: popup.open,
      bodyText: document.getElementById('annotation-body')?.textContent || ''
    };
  })()`);
  assert.equal(fnCheck.visible, true);
  assert.ok(fnCheck.bodyText.includes('[插图]'));
  assert.ok(fnCheck.bodyText.includes('[公式]'));

  await pClient.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
  await waitUntil(() => pClient.eval(`window.innerWidth === 420 && parseFloat(getComputedStyle(document.getElementById('annotation-popup')).maxWidth) <= 385`), 5000, 25);
  const narrowCheck = await pClient.eval(`(() => {
    const popup = document.getElementById('annotation-popup');
    const ps = getComputedStyle(popup);
    const tbRight = document.querySelector('.toolbar-right')?.getBoundingClientRect();
    return {
      popupMaxWidth: ps.maxWidth,
      popupMaxHeight: ps.maxHeight,
      toolbarRightEdge: tbRight ? tbRight.right : -1
    };
  })()`);
  assert.ok(parseFloat(narrowCheck.popupMaxWidth) <= 385, `420px 视口 popup maxWidth=${narrowCheck.popupMaxWidth}`);
  assert.ok(parseFloat(narrowCheck.popupMaxHeight) <= 490, `800px 视口 popup maxHeight=${narrowCheck.popupMaxHeight}`);
  assert.ok(narrowCheck.toolbarRightEdge <= 421, `窄屏顶栏右侧溢出 right=${narrowCheck.toolbarRightEdge}`);

  await pClient.eval(`Annotations.close()`);
  await pClient.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitUntil(() => pClient.eval(`window.innerWidth === 1280`), 5000, 25);

  const nbspSearch = await pClient.eval(`(async () => {
    document.getElementById('search-input').value = 'hello world';
    document.getElementById('btn-do-search').click();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (document.querySelector('#search-results-list .search-result-item')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const item = document.querySelector('#search-results-list .search-result-item');
    item.click();
    const iframe = document.querySelector('#epub-viewer iframe');
    const hlDeadline = Date.now() + 3000;
    let hlBeforeClose = 0;
    while (Date.now() < hlDeadline) {
      hlBeforeClose = iframe.contentWindow.CSS.highlights.get('search-hit')?.size || 0;
      if (hlBeforeClose > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const drawerClosedAfterClick = !document.getElementById('search-panel')?.classList?.contains('open');
    // Wave 3A T17: closePanel() 保留搜索导航条与正文高亮，closeNavBar() 才清空高亮
    Search.closePanel();
    const navBarVisibleAfterPanelClose = !document.getElementById('search-nav-bar')?.classList?.contains('is-hidden');
    const hlAfterPanelClose = iframe.contentWindow.CSS.highlights.get('search-hit')?.size || 0;
    Search.closeNavBar();
    const hlAfterNavClose = iframe.contentWindow.CSS.highlights.get('search-hit')?.size || 0;
    const navBarHiddenAfterNavClose = Boolean(document.getElementById('search-nav-bar')?.classList?.contains('is-hidden'));
    return {
      chapterText: item.querySelector('.search-result-chapter')?.textContent || '',
      drawerClosedAfterClick,
      hlBeforeClose,
      navBarVisibleAfterPanelClose,
      hlAfterPanelClose,
      hlAfterNavClose,
      navBarHiddenAfterNavClose
    };
  })()`);
  assert.equal(nbspSearch.chapterText, '第一章 正文测试');
  assert.equal(nbspSearch.drawerClosedAfterClick, true);
  assert.ok(nbspSearch.hlBeforeClose >= 1);
  assert.equal(nbspSearch.navBarVisibleAfterPanelClose, true, 'T17: closePanel() 应保留 #search-nav-bar');
  assert.ok(nbspSearch.hlAfterPanelClose >= 1, 'T17: closePanel() 应保留正文 search-hit 高亮');
  assert.equal(nbspSearch.hlAfterNavClose, 0, 'T17: closeNavBar() 应清除正文 search-hit 高亮');
  assert.equal(nbspSearch.navBarHiddenAfterNavClose, true, 'T17: closeNavBar() 应隐藏 #search-nav-bar');

  // ── 5. 固定版式、MathML、边缘夹具首屏校验（竖排深度交互由 advanced 场景全覆盖） ─
  for (const key of ['pre', 'mathml', 'edge']) {
    await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(importAndBackup.ids[key])}` });
    await waitReaderSettled(pClient);
    const fixRes = await pClient.eval(`(() => {
      const doc = document.querySelector('#epub-viewer iframe')?.contentDocument;
      const sec = doc?.querySelector('.epub-chapter');
      const img = sec?.querySelector('img');
      return {
        textLen: sec?.textContent?.trim()?.length || 0,
        imgCount: sec?.querySelectorAll('img, svg').length || 0,
        imgSrc: img?.getAttribute('src') || '',
        hasMath: doc?.querySelectorAll('math').length || 0,
        vpScale: sec?.style?.transform || ''
      };
    })()`);
    if (key === 'pre') {
      assert.ok(fixRes.imgCount >= 1 && fixRes.imgSrc.startsWith('blob:'));
      assert.ok(fixRes.vpScale.includes('scale('));
    } else {
      assert.ok(fixRes.textLen > 0, `${key} 夹具应正常渲染正文`);
    }
    if (key === 'mathml') assert.ok(fixRes.hasMath >= 1);
  }

  return { ids: importAndBackup.ids, homeCheck, popupCheck };
}

module.exports = { runShelfAndFixturesScenario };
