'use strict';

const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { buildZip, buildContainerXml } = require('../../fixtures/epub_fixtures');
const { waitUntil, waitReaderSettled, resetExtensionState } = require('../cdp_harness');

function _crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function _pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(_crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * 构造 > 100KB 的有效真彩色渐进噪点 PNG，用于真测 Chrome OffscreenCanvas WebP 压缩落盘。
 */
function buildLargeNoisyPng(width = 360, height = 360) {
  const rowBytes = width * 3 + 1;
  const raw = Buffer.alloc(rowBytes * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const off = y * rowBytes;
    raw[off] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const p = off + 1 + x * 3;
      raw[p] = ((x * 7 + y * 3) ^ (seed >>> 24)) & 0xff;
      raw[p + 1] = ((y * 5 + (seed >>> 16)) ^ x) & 0xff;
      raw[p + 2] = ((x * 3 + y * 11) ^ (seed >>> 8)) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(raw, { level: 0 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    _pngChunk('IHDR', ihdr),
    _pngChunk('IDAT', idat),
    _pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function buildWorkflowFixtureEpub() {
  const coverPng = buildLargeNoisyPng(320, 320);
  assert.ok(coverPng.byteLength > 90 * 1024, 'fixture cover PNG must exceed 80KB compressCoverBlob threshold');

  const ch1 = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>第一章</title>',
    '<style>body { letter-spacing: 2px; }</style>',
    '</head><body>',
    '<h1>第一章 启程</h1>',
    '<p id="p1">我们向着星辰大海出发，记录第一段纯笔记锚点示例句子。</p>',
    '<p id="p2">第二段用于验证含笔记高亮删除确认弹窗拦截与放行流程。</p>',
    '<p id="p3">星辰大海在夜色里闪烁，远处的灯塔指引航向<a id="fnref1" epub:type="noteref" href="#fn1">1</a>。</p>',
    '<aside id="fn1" epub:type="footnote"><p>灯塔脚注内容，用于验证原生 dialog 按键分层不穿透底层侧栏。</p></aside>',
    '</body></html>'
  ].join('');

  const ch2 = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第二章</title></head><body>',
    '<h1>第二章 归航</h1>',
    '<p id="p4">跨章再次出现星辰大海，供搜索导航条跨章跳转验证。</p>',
    '</body></html>'
  ].join('');

  const nav = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">',
    '<head><title>TOC</title></head><body><nav epub:type="toc"><ol>',
    '<li><a href="ch1.xhtml">第一章 启程</a></li>',
    '<li><a href="ch2.xhtml">第二章 归航</a></li>',
    '</ol></nav></body></html>'
  ].join('');

  const opf = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">',
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '<dc:identifier id="uid">workflow-e2e-book</dc:identifier>',
    '<dc:title>交互闭环测试书</dc:title>',
    '<dc:creator>E2E Tester</dc:creator>',
    '<dc:language>zh-CN</dc:language>',
    '<meta name="cover" content="cover-img"/>',
    '</metadata>',
    '<manifest>',
    '<item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/>',
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>',
    '</manifest>',
    '<spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>',
    '</package>'
  ].join('');

  return {
    rawCoverBytes: coverPng.byteLength,
    epubBuf: buildZip([
      { name: 'mimetype', data: 'application/epub+zip', store: true },
      { name: 'META-INF/container.xml', data: buildContainerXml('OEBPS/content.opf') },
      { name: 'OEBPS/content.opf', data: opf },
      { name: 'OEBPS/nav.xhtml', data: nav },
      { name: 'OEBPS/cover.png', data: coverPng, store: true },
      { name: 'OEBPS/ch1.xhtml', data: ch1 },
      { name: 'OEBPS/ch2.xhtml', data: ch2 }
    ])
  };
}

async function runUiWorkflowsAndRecoveryScenario({ pClient, urls }) {
  const { epubBuf, rawCoverBytes } = buildWorkflowFixtureEpub();
  const epubB64 = epubBuf.toString('base64');

  // 1. 重置扩展态、导入并打开测试书，验证 OffscreenCanvas WebP 封面真实压缩落盘
  await resetExtensionState(pClient, urls);
  await pClient.send('Page.navigate', { url: urls.home });
  await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && document.readyState === 'complete'`), 8000, 25);

  const bookId = await pClient.eval(`(async () => {
    const raw = atob(${JSON.stringify(epubB64)});
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const file = new File([bytes], 'workflow_e2e.epub', { type: 'application/epub+zip' });
    const res = await EpubStorage.importBookFile(file, { skipLRU: true });
    return res.bookId;
  })()`);
  assert.ok(bookId, 'workflow fixture import should succeed');

  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(bookId)}` });
  await waitReaderSettled(pClient);

  const coverCheck = await waitUntil(() => pClient.eval(`(async () => {
    const blob = await EpubStorage.getCover(${JSON.stringify(bookId)});
    if (!blob) return null;
    return { type: blob.type, size: blob.size };
  })()`), 10000, 80);
  assert.equal(coverCheck.type, 'image/webp', '大图封面应经 OffscreenCanvas 压缩为 image/webp');
  assert.ok(coverCheck.size < rawCoverBytes, `WebP 封面(${coverCheck.size}) 应小于原 PNG(${rawCoverBytes})`);

  // 2. 滚动模式行内 <style> :scope 生效 + readingWidth + custom 深色宿主栏变量
  const styleAndThemeCheck = await pClient.eval(`(async () => {
    const clickLayout = (mode) => {
      const btn = document.querySelector('.layout-btn[data-layout="' + mode + '"]');
      btn?.click();
    };
    const waitMode = async (mode) => {
      const dl = Date.now() + 5000;
      const expectedOverflowY = mode === 'scrolled' ? 'auto' : 'hidden';
      while (Date.now() < dl) {
        const doc = document.querySelector('#epub-viewer iframe')?.contentDocument;
        const win = doc?.defaultView;
        const stage = doc?.getElementById('epub-stage');
        if (stage && win && win.getComputedStyle(stage).overflowY === expectedOverflowY && stage.querySelector('.epub-chapter')) {
          return stage;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      return null;
    };

    clickLayout('scrolled');
    const scrolledStage = await waitMode('scrolled');
    const iframeWin = document.querySelector('#epub-viewer iframe').contentWindow;
    const scrolledChap = scrolledStage?.querySelector('.epub-chapter');
    const scrolledLetterSpacing = scrolledChap ? iframeWin.getComputedStyle(scrolledChap).letterSpacing : '';

    clickLayout('paginated');
    await waitMode('paginated');
    const waitRaf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const spreadSel = document.getElementById('spread-select');
    spreadSel.value = 'none';
    spreadSel.dispatchEvent(new Event('change', { bubbles: true }));
    await waitRaf();

    const widthSel = document.getElementById('reading-width-select');
    widthSel.value = 'narrow';
    widthSel.dispatchEvent(new Event('change', { bubbles: true }));
    await waitRaf();
    const narrowWidth = document.querySelector('#epub-viewer iframe').contentDocument.querySelector('.epub-chapter')?.getBoundingClientRect().width || 0;

    widthSel.value = 'wide';
    widthSel.dispatchEvent(new Event('change', { bubbles: true }));
    await waitRaf();
    const wideWidth = document.querySelector('#epub-viewer iframe').contentDocument.querySelector('.epub-chapter')?.getBoundingClientRect().width || 0;

    // 切换 custom 深色主题，验证宿主栏自动推导暗色变量
    document.querySelector('.theme-btn[data-theme="custom"]')?.click();
    const bgInput = document.getElementById('custom-bg-color');
    const fgInput = document.getElementById('custom-text-color');
    bgInput.value = '#141820';
    bgInput.dispatchEvent(new Event('input', { bubbles: true }));
    fgInput.value = '#e8e6e3';
    fgInput.dispatchEvent(new Event('input', { bubbles: true }));
    const hostBg = document.documentElement.style.getPropertyValue('--bg-primary').trim();
    const hostText = document.documentElement.style.getPropertyValue('--text-primary').trim();
    const hostColorScheme = document.documentElement.style.getPropertyValue('color-scheme').trim();

    // 还原浅色主题与默认宽度/双栏偏好
    spreadSel.value = 'auto';
    spreadSel.dispatchEvent(new Event('change', { bubbles: true }));
    widthSel.value = 'medium';
    widthSel.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('.theme-btn[data-theme="light"]')?.click();
    return { scrolledLetterSpacing, narrowWidth, wideWidth, hostBg, hostText, hostColorScheme };
  })()`);
  assert.equal(styleAndThemeCheck.scrolledLetterSpacing, '2px', '滚动模式行内 <style> body { letter-spacing: 2px } 应通过 :scope 生效');
  assert.ok(styleAndThemeCheck.wideWidth > styleAndThemeCheck.narrowWidth + 100, `wide(${styleAndThemeCheck.wideWidth}) 应明显宽于 narrow(${styleAndThemeCheck.narrowWidth})`);
  assert.equal(styleAndThemeCheck.hostBg, '#141414', 'custom 深色底应自动推导深色宿主栏 --bg-primary');
  assert.equal(styleAndThemeCheck.hostText, '#e8e6e3', 'custom 深色底应自动推导浅色宿主栏文字');
  assert.equal(styleAndThemeCheck.hostColorScheme, 'dark', 'custom 深色底应设置 color-scheme: dark');

  // 3. 搜索导航条 #search-nav-bar (F3 / Shift+F3) + 书签侧栏增删
  const searchAndBookmarkCheck = await pClient.eval(`(async () => {
    document.getElementById('btn-search').click();
    const input = document.getElementById('search-input');
    input.value = '星辰大海';
    document.getElementById('btn-do-search').click();
    const dl = Date.now() + 6000;
    while (Date.now() < dl) {
      if (document.querySelectorAll('#search-results-list .search-result-item').length === 3) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const waitText = async (el, expected) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (el.textContent.trim() === expected) return expected;
        await new Promise((r) => setTimeout(r, 15));
      }
      return el.textContent.trim();
    };
    const waitSearchHit = async () => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const size = document.querySelector('#epub-viewer iframe')?.contentWindow?.CSS?.highlights?.get('search-hit')?.size || 0;
        if (size >= 1) return size;
        await new Promise((r) => setTimeout(r, 15));
      }
      return 0;
    };
    const items = document.querySelectorAll('#search-results-list .search-result-item');
    items[0].click();
    const navBar = document.getElementById('search-nav-bar');
    const navCountEl = document.getElementById('search-nav-count');
    const count1 = await waitText(navCountEl, '1 / 3');
    await waitSearchHit();
    const visibleAfterClick = !navBar.classList.contains('is-hidden');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true, cancelable: true }));
    const count2 = await waitText(navCountEl, '2 / 3');
    await waitSearchHit();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', shiftKey: true, bubbles: true, cancelable: true }));
    const countBack = await waitText(navCountEl, '1 / 3');
    await waitSearchHit();

    document.getElementById('btn-search-nav-close').click();
    const hiddenAfterClose = navBar.classList.contains('is-hidden');
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    // 书签：添加 → 打开侧栏校验 → 删除 → 校验按钮熄灭
    const btnBm = document.getElementById('btn-bookmark');
    btnBm.click();
    const dlBm = Date.now() + 3000;
    while (Date.now() < dlBm && !btnBm.classList.contains('active')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const bmActiveAfterAdd = btnBm.classList.contains('active');
    document.getElementById('btn-bookmarks').click();
    const dlList = Date.now() + 3000;
    while (Date.now() < dlList && document.querySelectorAll('#bookmarks-list .bookmark-item').length === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const bmPanelCountBefore = document.querySelectorAll('#bookmarks-list .bookmark-item').length;
    document.querySelector('#bookmarks-list .bookmark-item-remove')?.click();
    const dlDel = Date.now() + 3000;
    while (Date.now() < dlDel && document.querySelectorAll('#bookmarks-list .bookmark-item').length > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const bmPanelCountAfter = document.querySelectorAll('#bookmarks-list .bookmark-item').length;
    const bmActiveAfterDel = btnBm.classList.contains('active');
    document.getElementById('btn-bookmarks-close').click();
    return {
      resultCount: items.length,
      visibleAfterClick,
      count1,
      count2,
      countBack,
      hiddenAfterClose,
      bmActiveAfterAdd,
      bmPanelCountBefore,
      bmPanelCountAfter,
      bmActiveAfterDel
    };
  })()`);
  assert.equal(searchAndBookmarkCheck.resultCount, 3);
  assert.equal(searchAndBookmarkCheck.visibleAfterClick, true);
  assert.equal(searchAndBookmarkCheck.count1, '1 / 3');
  assert.equal(searchAndBookmarkCheck.count2, '2 / 3');
  assert.equal(searchAndBookmarkCheck.countBack, '1 / 3');
  assert.equal(searchAndBookmarkCheck.hiddenAfterClose, true);
  assert.equal(searchAndBookmarkCheck.bmActiveAfterAdd, true);
  assert.equal(searchAndBookmarkCheck.bmPanelCountBefore, 1);
  assert.equal(searchAndBookmarkCheck.bmPanelCountAfter, 0);
  assert.equal(searchAndBookmarkCheck.bmActiveAfterDel, false);

  // 3b. <dialog> + 底层侧栏 Escape 分层防穿透（真实 Chrome CDP 键盘事件）
  const dialogEscSetup = await pClient.eval(`(async () => {
    document.getElementById('btn-toc').click();
    const dlToc = Date.now() + 3000;
    while (Date.now() < dlToc && !document.getElementById('sidebar')?.classList.contains('open')) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const fnLink = document.querySelector('#epub-viewer iframe')?.contentDocument?.getElementById('fnref1');
    if (!fnLink) throw new Error('fnref1 link not found in ch1');
    fnLink.click();
    const dlDlg = Date.now() + 3000;
    while (Date.now() < dlDlg) {
      const popup = document.getElementById('annotation-popup');
      if (popup?.open && popup.classList.contains('is-visible')) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const popup = document.getElementById('annotation-popup');
    return {
      tocOpenBefore: document.getElementById('sidebar')?.classList.contains('open') || false,
      dialogOpenBefore: Boolean(popup?.open && popup.classList.contains('is-visible')),
      bodyText: document.getElementById('annotation-body')?.textContent || ''
    };
  })()`);
  assert.equal(dialogEscSetup.tocOpenBefore, true, '打开脚注弹窗前底层目录侧栏应处于打开状态');
  assert.equal(dialogEscSetup.dialogOpenBefore, true, '点击脚注链接后原生 <dialog> 应以模态打开');
  assert.ok(dialogEscSetup.bodyText.includes('灯塔脚注内容'), '脚注弹窗应渲染正确正文');

  await pClient.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await pClient.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  const dialogEscFirst = await waitUntil(() => pClient.eval(`(async () => {
    const popup = document.getElementById('annotation-popup');
    if (popup?.open || popup?.classList.contains('is-visible')) return null;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      dialogClosed: !popup.open && !popup.classList.contains('is-visible'),
      tocStillOpen: document.getElementById('sidebar')?.classList.contains('open') || false,
      overlayStillVisible: document.getElementById('sidebar-overlay')?.classList.contains('visible') || false
    };
  })()`), 4000, 20);
  assert.equal(dialogEscFirst.dialogClosed, true, '首次 Escape 应关闭脚注 <dialog>');
  assert.equal(dialogEscFirst.tocStillOpen, true, '首次 Escape 绝不得穿透关闭底层目录侧栏');
  assert.equal(dialogEscFirst.overlayStillVisible, true, '底层侧栏仍开启时共享遮罩应保持可见');

  // 二次 Escape 应正常关闭底层侧栏，确认 ReaderUi Escape 链路未卡死并干净收尾
  await pClient.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await pClient.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  const dialogEscSecond = await waitUntil(() => pClient.eval(`(() => {
    const tocOpen = document.getElementById('sidebar')?.classList.contains('open') || false;
    return tocOpen ? null : { tocClosed: true };
  })()`), 4000, 20);
  assert.equal(dialogEscSecond.tocClosed, true, '二次 Escape 应正常关闭底层目录侧栏');

  // 4. 纯笔记 (transparent) + 含笔记高亮删除 confirm() 取消与确认（经 CDP Page.handleJavaScriptDialog 防死锁）
  const createSelectionNote = async (paraId, start, end, colorHex, noteText) => pClient.eval(`(async () => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    const p = doc.getElementById(${JSON.stringify(paraId)});
    const tn = p.firstChild;
    const range = doc.createRange();
    range.setStart(tn, ${start});
    range.setEnd(tn, ${end});
    const sel = win.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 200, clientY: 200 }));
    const dl = Date.now() + 3000;
    while (Date.now() < dl && !document.getElementById('selection-toolbar').classList.contains('show')) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (${JSON.stringify(Boolean(colorHex))}) {
      document.querySelector('#selection-toolbar .color-btn[data-color="' + ${JSON.stringify(colorHex || '')} + '"]').click();
      const dlHl = Date.now() + 3000;
      while (Date.now() < dlHl && (await EpubStorage.getHighlights(${JSON.stringify(bookId)})).length < 2) {
        await new Promise((r) => setTimeout(r, 15));
      }
      // 再次点击刚创建的高亮打开浮窗加笔记
      const rect = range.getBoundingClientRect();
      doc.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 4, clientY: rect.top + 4 }));
      const dl2 = Date.now() + 3000;
      while (Date.now() < dl2 && !document.getElementById('selection-toolbar').classList.contains('show')) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    document.getElementById('btn-add-note').click();
    document.getElementById('note-textarea').value = ${JSON.stringify(noteText)};
    document.getElementById('btn-save-note').click();
    const dlSave = Date.now() + 3000;
    while (Date.now() < dlSave) {
      const list = await EpubStorage.getHighlights(${JSON.stringify(bookId)});
      if (list.some((h) => h.note === ${JSON.stringify(noteText)})) {
        return list.map((h) => ({ id: h.id, color: h.color, note: h.note }));
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    return (await EpubStorage.getHighlights(${JSON.stringify(bookId)})).map((h) => ({ id: h.id, color: h.color, note: h.note }));
  })()`);

  const afterPureNote = await createSelectionNote('p1', 10, 18, null, '纯笔记验证内容');
  assert.equal(afterPureNote.length, 1);
  assert.equal(afterPureNote[0].color, 'transparent', '直接添加笔记应生成 transparent 纯笔记');
  assert.equal(afterPureNote[0].note, '纯笔记验证内容');

  const afterColorNote = await createSelectionNote('p2', 4, 14, '#ffeb3b', '待确认删除笔记');
  assert.equal(afterColorNote.length, 2);

  // 打开第二条含笔记高亮：点击先弹出 #note-popup，再点 #btn-show-toolbar 展开 #selection-toolbar（覆盖 T17 交互闭环）
  const openHighlightToolbar = () => pClient.eval(`(async () => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const doc = iframe.contentDocument;
    const tn = doc.getElementById('p2').firstChild;
    const range = doc.createRange();
    range.setStart(tn, 5);
    range.setEnd(tn, 10);
    const rect = range.getBoundingClientRect();
    doc.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 4, clientY: rect.top + 4 }));
    const dlNote = Date.now() + 3000;
    while (Date.now() < dlNote && !document.getElementById('note-popup').classList.contains('show')) {
      await new Promise((r) => setTimeout(r, 15));
    }
    document.getElementById('btn-show-toolbar').click();
    const dlTb = Date.now() + 3000;
    while (Date.now() < dlTb && !document.getElementById('selection-toolbar').classList.contains('show')) {
      await new Promise((r) => setTimeout(r, 15));
    }
    return document.getElementById('selection-toolbar').classList.contains('show') &&
      !document.getElementById('btn-clear-hl').classList.contains('is-hidden');
  })()`);

  let nextDialogAccept = false;
  const dialogMessages = [];
  const offDialog = pClient.on('Page.javascriptDialogOpening', (params) => {
    dialogMessages.push(params.message || '');
    pClient.send('Page.handleJavaScriptDialog', { accept: nextDialogAccept }).catch(() => {});
  });
  try {
    assert.equal(await openHighlightToolbar(), true);
    nextDialogAccept = false;
    await pClient.eval(`(() => { setTimeout(() => document.getElementById('btn-clear-hl').click(), 0); return true; })()`);
    await waitUntil(() => dialogMessages.length === 1, 5000, 15);
    const countAfterCancel = await pClient.eval(`(async () => (await EpubStorage.getHighlights(${JSON.stringify(bookId)})).length)()`);
    assert.equal(countAfterCancel, 2, '取消 confirm() 后含笔记高亮必须保留');

    assert.equal(await openHighlightToolbar(), true);
    nextDialogAccept = true;
    await pClient.eval(`(() => { setTimeout(() => document.getElementById('btn-clear-hl').click(), 0); return true; })()`);
    await waitUntil(() => dialogMessages.length === 2, 5000, 15);
    await waitUntil(() => pClient.eval(`(async () => (await EpubStorage.getHighlights(${JSON.stringify(bookId)})).length === 1)()`), 5000, 20);
  } finally {
    offDialog();
  }
  assert.ok(dialogMessages[0].includes('笔记'), '删除含笔记高亮应弹出确认提示');

  // 5. Home 标注管理页筛选/排序/跳转回阅读器定位
  await pClient.send('Page.navigate', { url: urls.home });
  await waitUntil(() => pClient.eval(`document.querySelectorAll('#books-container .book-card').length > 0`), 8000, 40);
  const homeAnnCheck = await pClient.eval(`(async () => {
    document.querySelector('.nav-btn[data-tab="annotations"]').click();
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      if (document.querySelectorAll('#annotations-container .annotation-item').length > 0) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const allCount = document.querySelectorAll('#annotations-container .annotation-item').length;
    document.querySelector('.filter-btn[data-filter="note"]').click();
    await new Promise((r) => setTimeout(r, 40));
    const noteItems = Array.from(document.querySelectorAll('#annotations-container .annotation-item'));
    const ourNoteItem = noteItems.find((el) => el.dataset.bookId === ${JSON.stringify(bookId)});
    const noteText = ourNoteItem?.querySelector('.annotation-note')?.textContent || '';
    document.getElementById('btn-sort-time').click();
    await new Promise((r) => setTimeout(r, 40));
    const sortAscActive = document.getElementById('btn-sort-time').textContent.includes('最早') || document.getElementById('btn-sort-time').dataset.order === 'asc';
    return { allCount, hasOurNote: Boolean(ourNoteItem), noteText, sortAscActive };
  })()`);
  assert.ok(homeAnnCheck.allCount >= 1);
  assert.equal(homeAnnCheck.hasOurNote, true);
  assert.ok(homeAnnCheck.noteText.includes('纯笔记验证内容'));

  // 点击标注书名跳回阅读器并定位
  await pClient.eval(`(() => {
    const item = Array.from(document.querySelectorAll('#annotations-container .annotation-item'))
      .find((el) => el.dataset.bookId === ${JSON.stringify(bookId)});
    item.querySelector('.annotation-book').click();
    return true;
  })()`);
  await waitUntil(() => pClient.eval(`location.href.includes('reader.html')`), 8000, 40);
  await waitReaderSettled(pClient);

  // 6. 淘汰书错误页、缺失书错误页、Home 重导恢复缓存、损坏缓存错误页
  await pClient.eval(`(async () => {
    const db = await EpubStorage.connect();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['books', 'files'], 'readwrite');
      const booksStore = tx.objectStore('books');
      const req = booksStore.get(${JSON.stringify(bookId)});
      req.onsuccess = () => {
        const rec = req.result;
        rec.hasFile = false;
        booksStore.put(rec);
        tx.objectStore('files').delete(${JSON.stringify(bookId)});
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  })()`);

  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(bookId)}` });
  const evictedErr = await waitUntil(() => pClient.eval(`document.querySelector('.reader-error-detail')?.textContent || ''`), 6000, 40);
  assert.match(evictedErr, /清理|缓存|重新导入|重新选择/, '已淘汰书应展示明确引导错误页');

  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=nonexistent-e2e-book-999` });
  const missingErr = await waitUntil(() => pClient.eval(`document.querySelector('.reader-error-detail')?.textContent || ''`), 6000, 40);
  assert.ok(missingErr.length > 0, '不存在的 bookId 应展示错误页');

  // 回到 Home 经 #file-input 重新导入同一 EPUB，验证恢复 hasFile 且保留原标注
  await pClient.send('Page.navigate', { url: urls.home });
  await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && document.readyState === 'complete'`), 8000, 40);
  const reimportCheck = await pClient.eval(`(async () => {
    const raw = atob(${JSON.stringify(epubB64)});
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const file = new File([bytes], 'workflow_e2e.epub', { type: 'application/epub+zip' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('file-input');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const dl = Date.now() + 8000;
    while (Date.now() < dl) {
      const meta = await EpubStorage.getBookMeta(${JSON.stringify(bookId)});
      if (meta && meta.hasFile) {
        const hls = await EpubStorage.getHighlights(${JSON.stringify(bookId)});
        return { hasFile: meta.hasFile, hlCount: hls.length };
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    return { hasFile: false, hlCount: 0 };
  })()`);
  assert.equal(reimportCheck.hasFile, true, '重导已淘汰书应恢复 hasFile=true');
  assert.equal(reimportCheck.hlCount, 1, '重导已淘汰书应完整保留既有标注');

  // 损坏缓存文件错误页恢复（定向校验预期 console.error，绝不放过 Runtime.exceptionThrown）
  const corruptId = 'corrupt-cache-e2e';
  await pClient.eval(`(async () => {
    const db = await EpubStorage.connect();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['books', 'files'], 'readwrite');
      tx.objectStore('books').put({
        id: ${JSON.stringify(corruptId)},
        title: '损坏书',
        filename: 'corrupt.epub',
        hasFile: true,
        fileTs: Date.now(),
        lastOpened: Date.now(),
        epoch: 'ep-corrupt',
        pos: null,
        time: 0,
        speed: { sampledSeconds: 0, sampledProgress: 0, contentUnitCount: null, contentUnitVersion: 0 }
      });
      tx.objectStore('files').put({ bookId: ${JSON.stringify(corruptId)}, filename: 'corrupt.epub', data: new Blob(['not-a-zip']) });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  })()`);

  const preCorruptEventCount = pClient.events.length;
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(corruptId)}` });
  const corruptErr = await waitUntil(() => pClient.eval(`document.querySelector('.reader-error-detail')?.textContent || ''`), 6000, 40);
  assert.ok(corruptErr.length > 0, '损坏缓存文件应安全降级至错误页');

  const newEvents = pClient.events.slice(preCorruptEventCount);
  const corruptExceptions = newEvents.filter((e) => e.method === 'Runtime.exceptionThrown');
  assert.deepEqual(corruptExceptions, [], '损坏缓存打开不得抛出未捕获异常');
  const expectedOpenErrors = newEvents.filter(
    (e) => e.method === 'Runtime.consoleAPICalled' &&
      e.params?.type === 'error' &&
      JSON.stringify(e.params.args || []).includes('loadFileByBookId: openBook failed')
  );
  assert.ok(expectedOpenErrors.length >= 1, '损坏缓存应记录 [Runtime] loadFileByBookId: openBook failed');
  // 仅移除上述已断言的预期损坏书 console.error，其余事件全部交由全局 assertCleanRuntime 审计
  pClient.events = pClient.events.filter((e) => !expectedOpenErrors.includes(e));

  // 清理本场景自带的 2 本测试书，保证后续场景零污染
  await pClient.eval(`(async () => {
    await EpubStorage.removeBook(${JSON.stringify(bookId)});
    await EpubStorage.removeBook(${JSON.stringify(corruptId)});
  })()`);

  return {
    coverCheck,
    styleAndThemeCheck,
    searchAndBookmarkCheck,
    dialogEscCheck: { ...dialogEscFirst, ...dialogEscSecond },
    confirmDialogs: dialogMessages.length,
    homeAnnCheck,
    reimportCheck
  };
}

module.exports = { runUiWorkflowsAndRecoveryScenario };
