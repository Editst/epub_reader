'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildZip,
  buildRegressionEpub,
  buildImageLayoutEpub,
  buildVerticalEpub,
  buildPrePaginatedEpub,
  buildMathMlEpub,
  buildEdgeCasesEpub,
  buildMaliciousXssEpub,
  buildBenchmarkEpub
} = require('../fixtures/epub_fixtures');
const {
  REPO_ROOT,
  delay,
  waitUntil,
  waitReaderSettled,
  launchExtensionSession
} = require('./cdp_harness');

const NINE_BOOK_PATH = path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub');

async function run() {
  const hasLocalNine = fs.existsSync(NINE_BOOK_PATH);

  const fixtures = [
    { key: 'nine', name: hasLocalNine ? '九故事.epub' : 'synthetic_bench.epub', base64: (hasLocalNine ? fs.readFileSync(NINE_BOOK_PATH) : buildBenchmarkEpub({ chapterCount: 12, paragraphsPerChapter: 25 })).toString('base64') },
    { key: 'pdca2', name: 'pdca2.epub', base64: buildRegressionEpub().toString('base64') },
    { key: 'imageLayout', name: 'fixture_image_layout.epub', base64: buildImageLayoutEpub().toString('base64') },
    { key: 'vertical', name: 'fixture_vertical.epub', base64: buildVerticalEpub().toString('base64') },
    { key: 'pre', name: 'fixture_pre_paginated.epub', base64: buildPrePaginatedEpub().toString('base64') },
    { key: 'mathml', name: 'fixture_mathml.epub', base64: buildMathMlEpub().toString('base64') },
    { key: 'edge', name: 'fixture_edge_cases.epub', base64: buildEdgeCasesEpub().toString('base64') },
    { key: 'xss', name: 'fixture_malicious_xss.epub', base64: buildMaliciousXssEpub().toString('base64') }
  ];
  const fakeDocxB64 = buildZip([{ name: 'word/document.xml', data: '<doc/>' }]).toString('base64');

  const session = await launchExtensionSession({
    prefix: 'epub-run-e2e-',
    windowSize: '1280,900',
    enableDOM: true
  });
  const { pClient, urls } = session;

  try {
    // ── 1. Home: 伪造 ZIP 拦截、合规批量导入、备份导出/恢复往返与淘汰书状态 ───
    await pClient.send('Page.navigate', { url: urls.home });
    await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && !!document.getElementById('btn-import-backup')`), 10000, 40);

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
      await EpubStorage.saveHighlights(ids.pdca2, [{ id: 'r:0:1:6', cfi: 'r:0:1:6', text: '测试高亮', color: '#a5d6a7', timestamp: 12345 }]);
      const rawBackup = await EpubStorage.exportBackupJson();
      await EpubStorage.savePreferences({ theme: 'light', fontSize: 14 });
      await EpubStorage.saveHighlights(ids.pdca2, []);
      const restored = await EpubStorage.importBackupJson(rawBackup);
      const prefsAfter = await EpubStorage.getPreferences();
      const metaAfter = await EpubStorage.getBookMeta(ids.pdca2);
      const hlAfter = await EpubStorage.getHighlights(ids.pdca2);
      await EpubStorage.savePreferences({ theme: 'light', fontSize: 18 });

      // 插入已淘汰示例记录验证 Home/Popup 状态徽章
      await EpubStorage.saveBookIdentity('evicted-demo-id', {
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

    // ── 2. Home & Popup UI 校验 ──────────────────────────────────────────────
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

    // ── 3. XSS 沙箱拦截 & 作者 !important 主题压制 ──────────────────────────
    await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(importAndBackup.ids.xss)}` });
    await waitReaderSettled(pClient);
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
    pClient.resetEvents(); // 清除恶意 XSS 夹具在 DOMParser 阶段触发的预期 CSP 拦截日志

    // ── 4. PDCA2 回归：脚注弹窗、窄视口 420x800 约束 & NBSP 搜索 ──────────────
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
    await delay(400);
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
    await delay(300);

    const nbspSearch = await pClient.eval(`(async () => {
      document.getElementById('search-input').value = 'hello world';
      document.getElementById('btn-do-search').click();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (document.querySelector('#search-results-list .search-result-item')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const item = document.querySelector('#search-results-list .search-result-item');
      item.click();
      const iframe = document.querySelector('#epub-viewer iframe');
      const hlDeadline = Date.now() + 3000;
      let hlBeforeClose = 0;
      while (Date.now() < hlDeadline) {
        hlBeforeClose = iframe.contentWindow.CSS.highlights.get('search-hit')?.size || 0;
        if (hlBeforeClose > 0) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      Search.closePanel();
      await new Promise((r) => setTimeout(r, 30));
      const hlAfterClose = iframe.contentWindow.CSS.highlights.get('search-hit')?.size || 0;
      return { chapterText: item.querySelector('.search-result-chapter')?.textContent || '', hlBeforeClose, hlAfterClose };
    })()`);
    assert.equal(nbspSearch.chapterText, '第一章 正文测试');
    assert.ok(nbspSearch.hlBeforeClose >= 1);
    assert.equal(nbspSearch.hlAfterClose, nbspSearch.hlBeforeClose);

    // ── 5. 竖排、固定版式、MathML、边缘夹具首屏与竖排翻页 ───────────────────────
    for (const key of ['vertical', 'pre', 'mathml', 'edge']) {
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
          vpScale: sec?.style?.transform || '',
          pct: parseFloat(document.getElementById('progress-slider')?.value || '0')
        };
      })()`);
      if (key === 'pre') {
        assert.ok(fixRes.imgCount >= 1 && fixRes.imgSrc.startsWith('blob:'));
        assert.ok(fixRes.vpScale.includes('scale('));
      } else {
        assert.ok(fixRes.textLen > 0, `${key} 夹具应正常渲染正文`);
      }
      if (key === 'vertical') {
        assert.ok(fixRes.pct < 50, `竖排首屏进度异常: ${fixRes.pct}%`);
        const vertTurn = await pClient.eval(`(async () => {
          const stage = document.querySelector('#epub-viewer iframe')?.contentDocument?.getElementById('epub-stage');
          const wm = stage ? getComputedStyle(stage).writingMode : '';
          document.getElementById('btn-next').click();
          await new Promise((r) => setTimeout(r, 200));
          return { wm };
        })()`);
        assert.equal(vertTurn.wm, 'vertical-rl', '竖排夹具 stage 应应用 vertical-rl');
      }
      if (key === 'mathml') assert.ok(fixRes.hasMath >= 1);
    }

    // ── 6. 双栏分页翻页 + 跨章回翻末页定位 (imageLayout 夹具) ─────────────────
    await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(importAndBackup.ids.imageLayout)}` });
    await waitReaderSettled(pClient);
    const spreadAndBackCheck = await pClient.eval(`(async () => {
      const fsSlider = document.getElementById('font-size-slider');
      fsSlider.value = '28';
      fsSlider.dispatchEvent(new Event('input', { bubbles: true }));
      fsSlider.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));

      const getLoc = () => {
        const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
        const stage = document.querySelector('#epub-viewer iframe')?.contentDocument?.getElementById('epub-stage');
        return {
          spine: Number(sec?.dataset?.spineIndex ?? -1),
          scrollLeft: stage?.scrollLeft || 0,
          pct: parseFloat(document.getElementById('progress-slider').value || '0')
        };
      };
      // 连续向右翻页直到跨进第 2 章
      for (let i = 0; i < 30; i++) {
        if (getLoc().spine >= 1) break;
        document.getElementById('btn-next').click();
        await new Promise((r) => setTimeout(r, 220));
      }
      const enteredCh2 = getLoc();
      // 在第 2 章第 1 页点击上一页回翻第 1 章末页
      document.getElementById('btn-prev').click();
      await new Promise((r) => setTimeout(r, 350));
      const backedToCh1End = getLoc();
      await EpubStorage.savePreferences({ fontSize: 18 });
      return { enteredCh2, backedToCh1End };
    })()`);
    assert.equal(spreadAndBackCheck.enteredCh2.spine, 1, '双栏分页翻页应能进入第 2 章');
    assert.equal(spreadAndBackCheck.backedToCh1End.spine, 0, '跨章回翻应回到第 1 章');
    assert.ok(spreadAndBackCheck.backedToCh1End.scrollLeft > 0 || spreadAndBackCheck.backedToCh1End.pct > 20,
      `跨章回翻应定位到第 1 章末页而非章首: ${JSON.stringify(spreadAndBackCheck)}`);

    // ── 7. 《九故事》真实鼠标划词 → 高亮 → 换色 → 写笔记 → 重载恢复 ───────────
    const nineId = importAndBackup.ids.nine;
    await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
    await waitReaderSettled(pClient);

    // 跳至正文章节 (10%) 以确保当前页有可视正文文本供真实鼠标拖选
    await pClient.eval(`(() => {
      const s = document.getElementById('progress-slider');
      s.value = '10';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitUntil(() => pClient.eval(`(() => {
      const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
      return Number(sec?.dataset?.spineIndex || 0) >= 1 && (sec?.textContent?.trim()?.length || 0) >= 20;
    })()`), 12000, 40);
    await delay(250);

    // 计算 iframe 第一段文字的绝对视口坐标，用真实 CDP Input.dispatchMouseEvent 拖选
    const dragCoords = await pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const iframeRect = iframe.getBoundingClientRect();
      const doc = iframe.contentDocument;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeValue.trim().length < 8) continue;
        const trimmedStart = node.nodeValue.search(/\\S/);
        const r = doc.createRange();
        r.setStart(node, trimmedStart);
        r.setEnd(node, Math.min(node.nodeValue.length, trimmedStart + 6));
        const rect = r.getBoundingClientRect();
        if (rect.width > 4 && rect.height > 4 && rect.left >= 0 && rect.right <= iframeRect.width && rect.top >= 0 && rect.bottom <= iframeRect.height) {
          return {
            x1: iframeRect.left + rect.left + 2,
            y1: iframeRect.top + rect.top + rect.height / 2,
            x2: iframeRect.left + rect.right - 2,
            y2: iframeRect.top + rect.top + rect.height / 2,
            selectedSample: r.toString()
          };
        }
      }
      return null;
    })()`);
    assert.ok(dragCoords && dragCoords.selectedSample.length >= 2, '应找到可拖选的正文文本坐标');

    await pClient.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragCoords.x1, y: dragCoords.y1 });
    await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragCoords.x1, y: dragCoords.y1, button: 'left', clickCount: 1 });
    await pClient.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragCoords.x2, y: dragCoords.y2, button: 'left' });
    await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragCoords.x2, y: dragCoords.y2, button: 'left', clickCount: 1 });

    await waitUntil(() => pClient.eval(`document.getElementById('selection-toolbar').classList.contains('show')`), 5000, 30);
    // 1) 点击黄色按钮创建高亮并获取其精确视口坐标（以 .epub-chapter 为容器计算）
    const hlPoint = await pClient.eval(`(async () => {
      document.querySelector('#selection-toolbar .color-btn[data-color="#ffeb3b"]').click();
      await new Promise((r) => setTimeout(r, 180));
      const iframe = document.querySelector('#epub-viewer iframe');
      const yellowSize = iframe.contentWindow.CSS.highlights.get('hl-yellow')?.size || 0;
      return {
        yellowSize,
        pt: { x: ${(dragCoords.x1 + dragCoords.x2) / 2}, y: ${dragCoords.y1} }
      };
    })()`);
    assert.ok(hlPoint.yellowSize >= 1, '真实鼠标划词应生成 CSS.highlights hl-yellow');
    assert.ok(hlPoint.pt, '应定位到新建高亮的真实视口坐标');

    // 2) 真实鼠标点击已有黄色高亮唤起工具条 -> 改色为绿色（不再绕过 UI 直接写库）
    await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hlPoint.pt.x, y: hlPoint.pt.y, button: 'left', clickCount: 1 });
    await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hlPoint.pt.x, y: hlPoint.pt.y, button: 'left', clickCount: 1 });
    await waitUntil(() => pClient.eval(`document.getElementById('selection-toolbar').classList.contains('show')`), 5000, 30);
    const hlColorRes = await pClient.eval(`(async () => {
      document.querySelector('#selection-toolbar .color-btn[data-color="#a5d6a7"]').click();
      await new Promise((r) => setTimeout(r, 180));
      const iframe = document.querySelector('#epub-viewer iframe');
      const list = await EpubStorage.getHighlights(${JSON.stringify(nineId)});
      return {
        colorAfter: list[0]?.color || '',
        greenSize: iframe.contentWindow.CSS.highlights.get('hl-green')?.size || 0
      };
    })()`);
    assert.equal(hlColorRes.colorAfter, '#a5d6a7', '真实点击高亮改色应持久化为绿色');
    assert.ok(hlColorRes.greenSize >= 1, '真实点击高亮改色应渲染 CSS.highlights hl-green');

    // 3) 真实鼠标再次点击绿色高亮 -> 点笔记按钮 -> 填写并保存笔记
    await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hlPoint.pt.x, y: hlPoint.pt.y, button: 'left', clickCount: 1 });
    await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hlPoint.pt.x, y: hlPoint.pt.y, button: 'left', clickCount: 1 });
    await waitUntil(() => pClient.eval(`document.getElementById('selection-toolbar').classList.contains('show')`), 5000, 30);
    const hlNoteRes = await pClient.eval(`(async () => {
      document.getElementById('btn-add-note').click();
      await new Promise((r) => setTimeout(r, 100));
      const ta = document.getElementById('note-textarea');
      ta.value = '真实鼠标划词笔记';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-save-note').click();
      await new Promise((r) => setTimeout(r, 180));
      const list = await EpubStorage.getHighlights(${JSON.stringify(nineId)});
      return { noteAfter: list[0]?.note || '' };
    })()`);
    assert.equal(hlNoteRes.noteAfter, '真实鼠标划词笔记', '真实 UI 笔记保存应落盘');
    const hlFlow = { yellowSize: hlPoint.yellowSize, ...hlColorRes, ...hlNoteRes };

    // ── 8. 分页 ↔ 滚动模式切换、滑动窗口与字号/主题/resize 重排保锚 ────────────
    await pClient.eval(`document.querySelector('.layout-btn[data-layout="scrolled"]').click()`);
    await waitUntil(() => pClient.eval(`document.querySelectorAll('#epub-viewer iframe').length === 1 && document.querySelector('#epub-viewer iframe').contentDocument.querySelectorAll('.epub-chapter').length >= 1`), 10000, 40);
    const scrolledCheck = await pClient.eval(`(async () => {
      const doc = document.querySelector('#epub-viewer iframe').contentDocument;
      const stage = doc.getElementById('epub-stage');
      if (stage) {
        stage.scrollTop = stage.scrollHeight;
        stage.dispatchEvent(new Event('scroll'));
      }
      await new Promise((r) => setTimeout(r, 300));
      return { chapterCount: doc.querySelectorAll('.epub-chapter').length };
    })()`);
    assert.ok(scrolledCheck.chapterCount >= 1);

    await pClient.eval(`document.querySelector('.layout-btn[data-layout="paginated"]').click()`);
    await delay(300);

    // 进度条跳转 30% -> 调整字号/主题/resize 验证保锚不归零
    await pClient.eval(`(() => {
      const s = document.getElementById('progress-slider');
      s.value = '30';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitUntil(() => pClient.eval(`Number(document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter')?.dataset?.spineIndex || 0) >= 2`), 12000, 40);

    const reflowBefore = await pClient.eval(`(() => {
      const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
      return { spine: Number(sec?.dataset?.spineIndex || 0), pct: parseFloat(document.getElementById('progress-slider').value) };
    })()`);
    await pClient.eval(`(() => {
      document.querySelector('.theme-btn[data-theme="sepia"]').click();
      const fsSlider = document.getElementById('font-size-slider');
      fsSlider.value = '24';
      fsSlider.dispatchEvent(new Event('input', { bubbles: true }));
      fsSlider.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await pClient.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    await delay(350);
    await pClient.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await delay(350);
    const reflowAfter = await pClient.eval(`(() => {
      const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
      return { spine: Number(sec?.dataset?.spineIndex || 0), pct: parseFloat(document.getElementById('progress-slider').value) };
    })()`);
    assert.equal(reflowAfter.spine, reflowBefore.spine, '字号/主题/resize 重排后应保持当前章节不漂移');
    assert.ok(Math.abs(reflowAfter.pct - reflowBefore.pct) < 10, '重排后进度不应归零或大幅漂移');

    // ── 9. 搜索、面板互斥、<dialog open> 拦截与书签+高亮刷新恢复 ─────────────
    await pClient.eval(`document.getElementById('btn-search').click()`);
    const xmlHits = await pClient.eval(`(async () => {
      document.getElementById('search-input').value = 'xml';
      document.getElementById('btn-do-search').click();
      await new Promise((r) => setTimeout(r, 350));
      return document.querySelectorAll('#search-results-list .search-result-item').length;
    })()`);
    assert.equal(xmlHits, 0);

    const seymourRes = await pClient.eval(`(async () => {
      document.getElementById('search-input').value = ${JSON.stringify(hasLocalNine ? '西摩' : '电子书阅读器')};
      document.getElementById('btn-do-search').click();
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (document.querySelectorAll('#search-results-list .search-result-item').length > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const first = document.querySelector('#search-results-list .search-result-item');
      const count = document.querySelectorAll('#search-results-list .search-result-item').length;
      if (first) first.click();
      const hitDeadline = Date.now() + 5000;
      let hitSize = 0;
      while (Date.now() < hitDeadline) {
        hitSize = document.querySelector('#epub-viewer iframe')?.contentWindow?.CSS?.highlights?.get('search-hit')?.size || 0;
        if (hitSize >= 1) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return { count, hitSize };
    })()`);
    assert.ok(seymourRes.count > 0 && seymourRes.hitSize >= 1, `seymourRes=${JSON.stringify(seymourRes)}`);

    const panelMutex = await pClient.eval(`(() => {
      document.getElementById('btn-settings').click();
      const res = {
        searchOpen: document.getElementById('search-panel').classList.contains('open'),
        settingsOpen: document.getElementById('settings-panel').classList.contains('open')
      };
      document.getElementById('btn-settings-close').click();
      return res;
    })()`);
    assert.equal(panelMutex.searchOpen, false);
    assert.equal(panelMutex.settingsOpen, true);

    const modalGuard = await pClient.eval(`(() => {
      const iv = document.getElementById('image-viewer');
      const beforePage = document.getElementById('progress-slider').value;
      iv.classList.remove('is-hidden');
      iv.showModal();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
      const during = {
        settingsOpen: document.getElementById('settings-panel').classList.contains('open'),
        afterPage: document.getElementById('progress-slider').value
      };
      iv.close();
      iv.classList.add('is-hidden');
      return { beforePage, ...during };
    })()`);
    assert.equal(modalGuard.settingsOpen, false);
    assert.equal(modalGuard.afterPage, modalGuard.beforePage);

    // 跳回刚才创建 hl-green 高亮的章节与偏移，添加书签并验证刷新重开后高亮、笔记、书签全量恢复
    await pClient.eval(`(async () => {
      const hls = await EpubStorage.getHighlights(${JSON.stringify(nineId)});
      const targetAnchor = hls[0]?.id || 'p:1:0';
      await EpubStorage.savePosition(${JSON.stringify(nineId)}, targetAnchor, 10, Date.now() + 5000);
    })()`);
    await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
    await waitReaderSettled(pClient);
    await pClient.eval(`(async () => {
      await new Promise((r) => setTimeout(r, 250));
      document.getElementById('btn-bookmark').click();
      await new Promise((r) => setTimeout(r, 200));
      const bms = await EpubStorage.getBookmarks(${JSON.stringify(nineId)});
      await EpubStorage.savePosition(${JSON.stringify(nineId)}, bms[0]?.id || 'p:1:0', 10, Date.now() + 6000);
    })()`);

    await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
    await waitReaderSettled(pClient);
    await waitUntil(() => pClient.eval(`document.getElementById('btn-bookmark').classList.contains('active')`), 10000, 40);

    const reloadCheck = await pClient.eval(`(async () => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const hls = await EpubStorage.getHighlights(${JSON.stringify(nineId)});
      const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
      return {
        bmActive: document.getElementById('btn-bookmark').classList.contains('active'),
        hlGreenSize: iframe?.contentWindow?.CSS?.highlights?.get('hl-green')?.size || 0,
        noteRestored: hls[0]?.note || '',
        hlsCount: hls.length,
        hl0: hls[0] ? { id: hls[0].id, s: hls[0].s, color: hls[0].color } : null,
        curSpine: sec?.dataset?.spineIndex
      };
    })()`);
    assert.equal(reloadCheck.bmActive, true);
    assert.ok(reloadCheck.hlGreenSize >= 1, `刷新重开后 hl-green 高亮应真实渲染: ${JSON.stringify(reloadCheck)}`);
    assert.equal(reloadCheck.noteRestored, '真实鼠标划词笔记');

    // ── 10. 阅读时长与阅读速度生命周期（点击 iframe 焦点不杀计时器 + 落盘与 UI 刷新）─
    await pClient.eval(`(async () => {
      await EpubStorage.saveReadingSpeed(${JSON.stringify(nineId)}, {
        sampledSeconds: 130,
        sampledProgress: 0.05
      });
    })()`);
    await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
    await waitReaderSettled(pClient);
    await delay(400);

    const frameRect = await pClient.eval(`(() => {
      const r = document.getElementById('epub-frame').getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    const timeBefore = await pClient.eval(`(async () => (await EpubStorage.getBookMeta(${JSON.stringify(nineId)}))?.time || 0)()`);

    // 真实鼠标点击 #epub-frame 内部（父窗口会触发 blur 但 document.hasFocus() 为 true）
    await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: frameRect.cx, y: frameRect.cy, button: 'left', clickCount: 1 });
    await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: frameRect.cx, y: frameRect.cy, button: 'left', clickCount: 1 });
    await delay(2600);

    // 触发 pagehide 刷盘并校验时长累加与底部速度/ETA 展示
    const timerCheck = await pClient.eval(`(async () => {
      const activeId = document.activeElement?.id || '';
      const hasFocus = document.hasFocus();
      window.dispatchEvent(new Event('pagehide'));
      await new Promise((r) => setTimeout(r, 300));
      const meta = await EpubStorage.getBookMeta(${JSON.stringify(nineId)});
      const statsText = document.getElementById('progress-time')?.textContent || '';
      return { activeId, hasFocus, timeAfter: meta?.time || 0, statsText };
    })()`);
    assert.equal(timerCheck.hasFocus, true, '点击 #epub-frame 后 document.hasFocus() 应保持 true');
    assert.equal(timerCheck.activeId, 'epub-frame', '焦点应位于 #epub-frame 内');
    assert.ok(timerCheck.timeAfter >= timeBefore + 2, `点击书页阅读 2.6s 后时长应递增: before=${timeBefore}, after=${timerCheck.timeAfter}`);
    assert.match(timerCheck.statsText, /阅读时长: (?!0秒)/, `底部阅读时长不应停留在 0秒: ${timerCheck.statsText}`);
    assert.match(timerCheck.statsText, /阅读速度: \d+字\/分钟/, `底部阅读速度应显示有效字速: ${timerCheck.statsText}`);
    assert.match(timerCheck.statsText, /预计剩余: (?!估算中)/, `底部预计剩余时间应刷新: ${timerCheck.statsText}`);

    // ── 11. bfcache pageshow(persisted) 恢复 + 真实双标签页协同（Web Locks + 跨标签时长同步 + 删书广播）──
    await pClient.eval(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
    await delay(100);
    const tab2 = await session.openTab(`${urls.reader}?bookId=${encodeURIComponent(nineId)}`);
    let multiTabCheck = null;
    try {
      await waitReaderSettled(tab2.client);
      await delay(400);

      // 1) 校验全扩展内对同一 bookId 仅持有 1 把 epub-timer 锁
      const lockSnapshot = await tab2.client.eval(`(async () => {
        const q = await navigator.locks.query();
        return (q.held || []).filter((l) => l.name === ${JSON.stringify('epub-timer-' + nineId)}).length;
      })()`);
      assert.equal(lockSnapshot, 1, '双标签同开一本书时 Web Locks 仅允许 1 个 Leader 持锁');

      // 2) Tab 1 落盘新阅读时长并广播 shelf，校验非 Leader 标签页更新底部统计文案
      await pClient.eval(`(async () => {
        await EpubStorage.flushSessionBundle(${JSON.stringify(nineId)}, { readingSeconds: 180 });
      })()`);
      await waitUntil(() => tab2.client.eval(`(() => {
        const txt = document.getElementById('progress-time')?.textContent || '';
        return /阅读时长: [3-9]分钟/.test(txt);
      })()`), 6000, 50);
      const tab2StatsAfterSync = await tab2.client.eval(`document.getElementById('progress-time')?.textContent || ''`);

      // 3) Tab 2 删除当前书，校验 Tab 1 通过跨标签删书广播即时进入已删除错误态
      await tab2.client.eval(`EpubStorage.removeBook(${JSON.stringify(nineId)})`);
      await waitUntil(() => pClient.eval(`document.getElementById('reader-main')?.classList.contains('reader-main-error')`), 6000, 50);
      const tab1DeletedMsg = await pClient.eval(`document.querySelector('.reader-error-wrapper')?.textContent || ''`);
      assert.ok(tab1DeletedMsg.includes('这本书已从书架删除'), `Tab 1 应展示跨标签删书提示: ${tab1DeletedMsg}`);

      multiTabCheck = {
        heldLocks: lockSnapshot,
        tab2StatsAfterSync,
        tab1DeletedNotice: true
      };
    } finally {
      await tab2.closeTab();
    }

    // ── 12. 清空书架并检查全局零异常 / 零 CSP 违例 ──────────────────────────
    const cleared = await pClient.eval(`(async () => {
      await EpubStorage.removeAllBooks();
      return (await EpubStorage.getShelfSnapshot()).length;
    })()`);
    assert.equal(cleared, 0);

    session.assertCleanRuntime('Unified Chrome E2E', {
      ignoreNetworkUrls: [/\/missing\.png$/]
    });

    console.log(JSON.stringify({
      ok: true,
      homeCards: homeCheck.totalCards,
      popupCount: popupCheck.count,
      seymourHits: seymourRes.count,
      hlFlow,
      spreadAndBackCheck,
      reflowBefore,
      reflowAfter,
      reloadCheck,
      timerCheck,
      multiTabCheck
    }, null, 2));
  } finally {
    await session.close();
  }
}

run().catch((err) => {
  console.error('[RunE2E] FAILED:', err);
  process.exitCode = 1;
});
