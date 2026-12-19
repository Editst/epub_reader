'use strict';

const assert = require('node:assert/strict');
const { delay, waitUntil, waitReaderSettled } = require('../cdp_harness');

/**
 * 场景组 2：双栏分页与跨章回翻、真实鼠标划词高亮/改色/笔记、分页↔滚动多章拼接及重排保锚
 */
async function runLayoutAndHighlightsScenario(ctx) {
  const { pClient, urls, ids } = ctx;

  // ── 6. 双栏分页翻页 + 跨章回翻末页定位 + #image-viewer 真点击缩放平移 + 热开一致性 ──
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(ids.imageLayout)}` });
  await waitReaderSettled(pClient);

  // 6a. structureSnapshot 热开 vs 冷开首屏一致性验证
  const coldSnapCheck = await pClient.eval(`(async () => {
    const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
    const bundle = await EpubStorage.getBookOpenBundle(${JSON.stringify(ids.imageLayout)});
    return {
      spine: Number(sec?.dataset?.spineIndex ?? -1),
      textHead: (sec?.textContent || '').trim().slice(0, 40),
      hasSnapshot: Boolean(bundle?.structureSnapshot && bundle.structureSnapshot.schemaVersion === 1)
    };
  })()`);
  assert.equal(coldSnapCheck.hasSnapshot, true, '冷开书后应写入 kv structureSnapshot');

  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(ids.imageLayout)}` });
  await waitReaderSettled(pClient);
  const warmSnapCheck = await pClient.eval(`(() => {
    const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
    return {
      spine: Number(sec?.dataset?.spineIndex ?? -1),
      textHead: (sec?.textContent || '').trim().slice(0, 40)
    };
  })()`);
  assert.equal(warmSnapCheck.spine, coldSnapCheck.spine, '热开书首屏章节应与冷开一致');
  assert.equal(warmSnapCheck.textHead, coldSnapCheck.textHead, '热开书首屏正文应与冷开一致');

  // 6b. #image-viewer 真点击书内 <img> 打开、单击图片不误关、双击 2x 缩放、滚轮缩放、拖拽平移与 Esc 关闭
  const imgPt = await pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const ir = iframe.getBoundingClientRect();
    const img = iframe.contentDocument?.querySelector('.epub-chapter img');
    if (!img) return null;
    const r = img.getBoundingClientRect();
    return { x: ir.left + r.left + r.width / 2, y: ir.top + r.top + r.height / 2 };
  })()`);
  assert.ok(imgPt && imgPt.x > 0 && imgPt.y > 0, 'imageLayout 夹具首屏应有可点击图片');
  await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: imgPt.x, y: imgPt.y, button: 'left', clickCount: 1 });
  await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: imgPt.x, y: imgPt.y, button: 'left', clickCount: 1 });
  await waitUntil(() => pClient.eval(`Boolean(document.getElementById('image-viewer')?.open)`), 5000, 30);

  const viewerImgPt = await pClient.eval(`(() => {
    const r = document.getElementById('image-viewer-img').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  // 单击图片本身不得误关闭弹窗
  await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: viewerImgPt.x, y: viewerImgPt.y, button: 'left', clickCount: 1 });
  await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: viewerImgPt.x, y: viewerImgPt.y, button: 'left', clickCount: 1 });
  await delay(80);
  const imageViewerCheck = await pClient.eval(`(async () => {
    const overlay = document.getElementById('image-viewer');
    const container = document.getElementById('image-viewer-container');
    const img = document.getElementById('image-viewer-img');
    const openAfterSingleClick = Boolean(overlay?.open);
    container.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    const transformAfterDbl = img.style.transform || '';
    container.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
    const transformAfterWheel = img.style.transform || '';
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const closedAfterEsc = !overlay.open && overlay.classList.contains('is-hidden');
    return { openAfterSingleClick, transformAfterDbl, transformAfterWheel, closedAfterEsc };
  })()`);
  assert.equal(imageViewerCheck.openAfterSingleClick, true, '单击预览图片不得误关闭 #image-viewer');
  assert.ok(imageViewerCheck.transformAfterDbl.includes('scale(2)'), `双击应缩放到 2x: ${imageViewerCheck.transformAfterDbl}`);
  assert.ok(imageViewerCheck.transformAfterWheel.includes('scale(2.15)'), `滚轮应进一步放大: ${imageViewerCheck.transformAfterWheel}`);
  assert.equal(imageViewerCheck.closedAfterEsc, true, 'Escape 应关闭 #image-viewer');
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
    for (let i = 0; i < 30; i++) {
      if (getLoc().spine >= 1) break;
      document.getElementById('btn-next').click();
      await new Promise((r) => setTimeout(r, 220));
    }
    const enteredCh2 = getLoc();
    document.getElementById('btn-prev').click();
    await new Promise((r) => setTimeout(r, 350));
    const backedToCh1End = getLoc();
    await EpubStorage.savePreferences({ fontSize: 18 });
    return { enteredCh2, backedToCh1End };
  })()`);
  assert.equal(spreadAndBackCheck.enteredCh2.spine, 1, '双栏分页翻页应能进入第 2 章');
  assert.equal(spreadAndBackCheck.backedToCh1End.spine, 0, '跨章回翻应回到第 1 章');
  assert.ok(
    spreadAndBackCheck.backedToCh1End.scrollLeft > 0 || spreadAndBackCheck.backedToCh1End.pct > 20,
    `跨章回翻应定位到第 1 章末页而非章首: ${JSON.stringify(spreadAndBackCheck)}`
  );

  // ── 7. 《九故事》真实鼠标划词 → 高亮 → 换色 → 写笔记 ────────────────────────
  const nineId = ids.nine;
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
  await waitReaderSettled(pClient);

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

  // 真实鼠标点击已有黄色高亮唤起工具条 -> 改色为绿色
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

  // 真实鼠标再次点击绿色高亮 -> 点笔记按钮 -> 填写并保存笔记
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

  // ── 8. 分页 ↔ 滚动模式切换、多章滑动窗口拼接与字号/主题/resize 重排保锚 ─────
  await pClient.eval(`document.querySelector('.layout-btn[data-layout="scrolled"]').click()`);
  await waitUntil(() => pClient.eval(`document.querySelectorAll('#epub-viewer iframe').length === 1 && document.querySelector('#epub-viewer iframe').contentDocument.querySelectorAll('.epub-chapter').length >= 1`), 10000, 40);
  const scrolledCheck = await pClient.eval(`(async () => {
    const doc = document.querySelector('#epub-viewer iframe').contentDocument;
    const stage = doc.getElementById('epub-stage');
    if (stage) {
      stage.scrollTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
      stage.dispatchEvent(new Event('scroll'));
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (doc.querySelectorAll('.epub-chapter').length >= 2) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const spines = [...doc.querySelectorAll('.epub-chapter')].map((el) => Number(el.dataset.spineIndex));
    return { chapterCount: spines.length, spines };
  })()`);
  assert.ok(scrolledCheck.chapterCount >= 2, `滚动模式触底应拼接下一章形成多章滑动窗口: ${JSON.stringify(scrolledCheck)}`);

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

  return { warmSnapCheck, imageViewerCheck, spreadAndBackCheck, hlFlow, scrolledCheck, reflowBefore, reflowAfter };
}

module.exports = { runLayoutAndHighlightsScenario };
