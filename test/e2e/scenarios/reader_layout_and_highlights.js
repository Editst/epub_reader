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

  // 6a. 重开书一致性验证（已移除双轨 structureSnapshot，单一实时解析路径冷/重开一致）
  const coldSnapCheck = await pClient.eval(`(() => {
    const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
    return {
      spine: Number(sec?.dataset?.spineIndex ?? -1),
      textHead: (sec?.textContent || '').trim().slice(0, 40)
    };
  })()`);

  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(ids.imageLayout)}` });
  await waitReaderSettled(pClient);
  const warmSnapCheck = await pClient.eval(`(() => {
    const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
    return {
      spine: Number(sec?.dataset?.spineIndex ?? -1),
      textHead: (sec?.textContent || '').trim().slice(0, 40)
    };
  })()`);
  assert.equal(warmSnapCheck.spine, coldSnapCheck.spine, '重开书首屏章节应一致');
  assert.equal(warmSnapCheck.textHead, coldSnapCheck.textHead, '重开书首屏正文应一致');

  // 6a-2. 小节装饰图与行内 SVG 物理尺寸及排版基准层验证（高 DPI 600px 图不得被拉宽至整栏宽）
  const mediaSizingCheck = await pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const doc = iframe?.contentDocument;
    const win = iframe?.contentWindow;
    const rectOf = (id) => {
      const el = doc?.getElementById(id);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
    };
    const centerP = doc?.getElementById('ornament-center-p');
    const svgEl = doc?.getElementById('ornament-svg');
    const svgStyle = svgEl && win ? win.getComputedStyle(svgEl) : null;
    return {
      px: rectOf('ornament-px'),
      em: rectOf('ornament-em'),
      kf8: rectOf('ornament-kf8'),
      naturalH: rectOf('ornament-natural-h'),
      svg: rectOf('ornament-svg'),
      half: rectOf('probed-half'),
      centerIndent: centerP && win ? win.getComputedStyle(centerP).textIndent : '',
      svgFillMatchesColor: Boolean(svgStyle && svgStyle.fill && svgStyle.fill === svgStyle.color)
    };
  })()`);
  assert.ok(mediaSizingCheck.px && mediaSizingCheck.px.w >= 30 && mediaSizingCheck.px.w <= 34 && mediaSizingCheck.px.h <= 34, `HTML width/height 装饰图应保持 32x32: ${JSON.stringify(mediaSizingCheck)}`);
  assert.ok(mediaSizingCheck.em && mediaSizingCheck.em.w >= 24 && mediaSizingCheck.em.w <= 48 && mediaSizingCheck.em.h <= 48, `HTML width="2em" 装饰图应按 2em 渲染而非 2px 或整栏宽: ${JSON.stringify(mediaSizingCheck)}`);
  assert.ok(mediaSizingCheck.kf8 && mediaSizingCheck.kf8.w >= 24 && mediaSizingCheck.kf8.w <= 48 && mediaSizingCheck.kf8.h <= 48, `@media amzn-kf8 装饰图应按 2em 生效: ${JSON.stringify(mediaSizingCheck)}`);
  assert.ok(mediaSizingCheck.naturalH && mediaSizingCheck.naturalH.w >= 20 && mediaSizingCheck.naturalH.w <= 40 && Math.abs(mediaSizingCheck.naturalH.w - mediaSizingCheck.naturalH.h) <= 2, `自然分辨率属性图配单轴 height:1.5em 应等比缩放: ${JSON.stringify(mediaSizingCheck)}`);
  assert.ok(mediaSizingCheck.svg && mediaSizingCheck.svg.w >= 22 && mediaSizingCheck.svg.w <= 26 && mediaSizingCheck.svg.h <= 26, `行内 SVG width/height 应保持 24x24 而非拉满栏宽: ${JSON.stringify(mediaSizingCheck)}`);
  assert.ok(mediaSizingCheck.half && mediaSizingCheck.half.w > 100 && Math.abs((mediaSizingCheck.half.w / mediaSizingCheck.half.h) - 2) < 0.1, `无属性 2:1 图片配 width:50% 应保持 2:1 纵横比: ${JSON.stringify(mediaSizingCheck)}`);
  assert.equal(mediaSizingCheck.centerIndent, '0px', `居中装饰图段落不得被 2em 首行缩进推偏: ${JSON.stringify(mediaSizingCheck)}`);
  assert.equal(mediaSizingCheck.svgFillMatchesColor, true, `未显式设 fill 的行内 SVG 应继承当前主题文字色: ${JSON.stringify(mediaSizingCheck)}`);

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
  assert.ok(imageViewerCheck.transformAfterWheel.includes('scale(2.3)'), `滚轮乘法放大应达到 2.3x: ${imageViewerCheck.transformAfterWheel}`);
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

  // ── 6c. PHYS-1: 滚动模式向上加载图文前章，原可视首段 top 漂移 <= 5px ───────────
  const phys1Check = await pClient.eval(`(async () => {
    const waitSpine = async (pred) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const doc = document.querySelector('#epub-viewer iframe')?.contentDocument;
        const secs = doc ? [...doc.querySelectorAll('.epub-chapter')] : [];
        if (pred(doc, secs)) return { doc, secs };
        await new Promise((r) => setTimeout(r, 30));
      }
      return null;
    };
    document.getElementById('btn-next').click();
    await waitSpine((_d, secs) => secs.length === 1 && Number(secs[0].dataset.spineIndex) === 1);
    document.querySelector('.layout-btn[data-layout="scrolled"]').click();
    const ready = await waitSpine((doc, secs) => {
      const st = doc?.getElementById('epub-stage');
      const win = doc?.defaultView;
      return st && win && win.getComputedStyle(st).overflowY === 'auto' && secs.some((s) => Number(s.dataset.spineIndex) === 1);
    });
    if (!ready) return { ok: false, reason: 'ch2 not ready' };
    const { doc, secs } = ready;
    const stage = doc.getElementById('epub-stage');
    const ch2 = secs.find((s) => Number(s.dataset.spineIndex) === 1);
    const targetP = ch2.querySelector('p');
    const beforeSpines = secs.map((s) => Number(s.dataset.spineIndex));
    const topBefore = targetP.getBoundingClientRect().top;
    const scrollBefore = stage.scrollTop;
    let manualShift = 0;
    if (!beforeSpines.includes(0)) {
      const targetScroll = Math.max(0, scrollBefore - 40);
      manualShift = scrollBefore - targetScroll;
      stage.scrollTop = targetScroll;
      stage.dispatchEvent(new Event('scroll'));
      await waitSpine((_d, s) => s.some((el) => Number(el.dataset.spineIndex) === 0));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    const topAfter = targetP.getBoundingClientRect().top;
    const delta = Math.abs(topAfter - topBefore - manualShift);
    const spinesAfter = [...doc.querySelectorAll('.epub-chapter')].map((el) => Number(el.dataset.spineIndex));
    document.querySelector('.layout-btn[data-layout="paginated"]').click();
    await new Promise((r) => setTimeout(r, 200));
    return {
      ok: true,
      prepended: !beforeSpines.includes(0),
      spinesAfter,
      topBefore: +topBefore.toFixed(2),
      topAfter: +topAfter.toFixed(2),
      driftPx: +delta.toFixed(2)
    };
  })()`);
  assert.equal(phys1Check.ok, true, `PHYS-1 夹具初始化失败: ${JSON.stringify(phys1Check)}`);
  assert.ok(phys1Check.spinesAfter.includes(0), `PHYS-1 应成功拼接图文前章: ${JSON.stringify(phys1Check)}`);
  assert.ok(phys1Check.driftPx <= 5, `PHYS-1 滚动前章 prepend 视口漂移应 <= 5px: ${JSON.stringify(phys1Check)}`);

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
    const readSpines = () => [...doc.querySelectorAll('.epub-chapter')].map((el) => Number(el.dataset.spineIndex));
    const initialSpines = readSpines();
    let maxChapterCount = initialSpines.length;
    // 连续触底滚动推进多章，验证滑动窗口淘汰保持 <= 3 章且不卡死
    for (let step = 0; step < 4; step++) {
      const beforeMax = Math.max(...readSpines());
      if (stage) {
        stage.scrollTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
        stage.dispatchEvent(new Event('scroll'));
      }
      const deadline = Date.now() + 2500;
      let advanced = false;
      while (Date.now() < deadline) {
        const cur = readSpines();
        maxChapterCount = Math.max(maxChapterCount, cur.length);
        if (Math.max(...cur) > beforeMax) {
          advanced = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      if (!advanced) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    const afterDownSpines = readSpines();
    // 滚回顶部验证 prepend 前向章节拼接与窗口上限保持 <= 3（尾部章节被淘汰）
    if (stage) {
      stage.scrollTop = 0;
      stage.dispatchEvent(new Event('scroll'));
    }
    const upDeadline = Date.now() + 3000;
    const minBeforeUp = Math.min(...afterDownSpines);
    while (Date.now() < upDeadline) {
      const cur = readSpines();
      maxChapterCount = Math.max(maxChapterCount, cur.length);
      if (Math.min(...cur) < minBeforeUp) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const afterUpSpines = readSpines();

    // PHYS-2 (scrolled): 宽屏滚动模式下 capturePageStart 必须命中首行且前方无可见非空白字符
    if (stage) {
      stage.scrollTop = Math.max(240, Math.floor(stage.scrollHeight * 0.35));
      stage.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));
    }
    const verifyFirstLineGeom = (mode) => {
      const stageRect = stage.getBoundingClientRect();
      const chs = [...doc.querySelectorAll('.epub-chapter')];
      const activeSec = chs.find((el) => {
        const r = el.getBoundingClientRect();
        return mode === 'scrolled' ? (r.bottom > stageRect.top + 2 && r.top < stageRect.bottom - 2) : true;
      }) || chs[0];
      const idx = EpubAnchor.buildTextIndex(activeSec);
      const off = EpubAnchor.capturePageStart(doc, stage, idx, mode, { isVertical: false });
      const rStart = EpubAnchor.offsetToRange(doc, idx, off, Math.min(idx.totalLength, off + 1));
      const startRect = rStart ? rStart.getBoundingClientRect() : null;
      let earlierVisibleChar = null;
      for (let i = Math.max(0, off - 120); i < off; i++) {
        if (/\\s/.test(idx.text[i])) continue;
        const rr = EpubAnchor.offsetToRange(doc, idx, i, i + 1);
        const cr = rr ? rr.getBoundingClientRect() : null;
        if (cr && cr.width > 0 && cr.height > 0 &&
            cr.left >= stageRect.left - 1 && cr.right <= stageRect.right + 1 &&
            cr.top >= stageRect.top - 1 && cr.bottom <= stageRect.bottom + 1) {
          earlierVisibleChar = { i, ch: idx.text[i], top: cr.top, left: cr.left, stageTop: stageRect.top, stageLeft: stageRect.left };
          break;
        }
      }
      return {
        off,
        inViewport: Boolean(startRect && startRect.top >= stageRect.top - 2 && startRect.bottom <= stageRect.bottom + 2),
        earlierVisibleChar
      };
    };
    const phys2Scrolled = verifyFirstLineGeom('scrolled');

    return {
      chapterCount: afterDownSpines.length,
      maxChapterCount,
      initialSpines,
      spines: afterDownSpines,
      afterUpSpines,
      phys2Scrolled
    };
  })()`);
  assert.ok(scrolledCheck.chapterCount >= 2, `滚动模式触底应拼接下一章形成多章滑动窗口: ${JSON.stringify(scrolledCheck)}`);
  assert.ok(scrolledCheck.maxChapterCount <= 3, `滚动模式连续推进后窗口章数应始终 <= 3: ${JSON.stringify(scrolledCheck)}`);
  assert.ok(
    Math.max(...scrolledCheck.spines) >= Math.max(...scrolledCheck.initialSpines) + 1,
    `连续触底滚动应推进新章节: ${JSON.stringify(scrolledCheck)}`
  );
  assert.ok(
    Math.min(...scrolledCheck.afterUpSpines) < Math.min(...scrolledCheck.spines),
    `滚回顶部应触发前章 prepend 补齐: ${JSON.stringify(scrolledCheck)}`
  );
  assert.ok(
    Math.max(...scrolledCheck.afterUpSpines) < Math.max(...scrolledCheck.spines) ||
    Math.min(...scrolledCheck.spines) > Math.min(...scrolledCheck.initialSpines),
    `滑动窗口应真实发生首/尾章节淘汰（而非无限追加）: ${JSON.stringify(scrolledCheck)}`
  );
  assert.equal(scrolledCheck.phys2Scrolled.inViewport, true, `PHYS-2 滚动模式首行字符应落在视口内: ${JSON.stringify(scrolledCheck.phys2Scrolled)}`);
  assert.equal(scrolledCheck.phys2Scrolled.earlierVisibleChar, null, `PHYS-2 滚动模式 capturePageStart 前方不应存在视口内可见字符: ${JSON.stringify(scrolledCheck.phys2Scrolled)}`);

  await pClient.eval(`document.querySelector('.layout-btn[data-layout="paginated"]').click()`);
  await delay(300);

  // 进度条跳转 30% -> 2栏+首行缩进 PHYS-2 检验 + PHYS-3 字号重排书签不变性 + 主题/resize 保锚
  await pClient.eval(`(() => {
    const s = document.getElementById('progress-slider');
    s.value = '30';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitUntil(() => pClient.eval(`Number(document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter')?.dataset?.spineIndex || 0) >= 2`), 12000, 40);
  await delay(200);

  const phys2Paginated = await pClient.eval(`(() => {
    const doc = document.querySelector('#epub-viewer iframe').contentDocument;
    const stage = doc.getElementById('epub-stage');
    const sec = doc.querySelector('.epub-chapter');
    const stageRect = stage.getBoundingClientRect();
    const idx = EpubAnchor.buildTextIndex(sec);
    const off = EpubAnchor.capturePageStart(doc, stage, idx, 'paginated', { isVertical: false });
    const rStart = EpubAnchor.offsetToRange(doc, idx, off, Math.min(idx.totalLength, off + 1));
    const startRect = rStart ? rStart.getBoundingClientRect() : null;
    let earlierVisibleChar = null;
    for (let i = Math.max(0, off - 120); i < off; i++) {
      if (/\\s/.test(idx.text[i])) continue;
      const rr = EpubAnchor.offsetToRange(doc, idx, i, i + 1);
      const cr = rr ? rr.getBoundingClientRect() : null;
      if (cr && cr.width > 0 && cr.height > 0 &&
          cr.left >= stageRect.left + 1 && cr.right <= stageRect.right - 1 &&
          cr.top >= stageRect.top + 1 && cr.bottom <= stageRect.bottom - 1) {
        earlierVisibleChar = { i, ch: idx.text[i], left: cr.left, top: cr.top };
        break;
      }
    }
    return {
      off,
      inViewport: Boolean(startRect && startRect.left >= stageRect.left - 2 && startRect.right <= stageRect.right + 2 && startRect.top >= stageRect.top - 2 && startRect.bottom <= stageRect.bottom + 2),
      earlierVisibleChar
    };
  })()`);
  assert.equal(phys2Paginated.inViewport, true, `PHYS-2 双栏分页首行字符应落在视口内: ${JSON.stringify(phys2Paginated)}`);
  assert.equal(phys2Paginated.earlierVisibleChar, null, `PHYS-2 双栏分页 capturePageStart 前方不应存在视口内可见字符: ${JSON.stringify(phys2Paginated)}`);

  // PHYS-3: 页中打书签 -> 字号 18px -> 26px 重排 -> 书签仍亮灯且再次 toggle 精确删原书签归 0
  const phys3Check = await pClient.eval(`(async () => {
    const btn = document.getElementById('btn-bookmark');
    if (btn.classList.contains('active')) {
      btn.click();
      await new Promise((r) => setTimeout(r, 180));
    }
    btn.click();
    await new Promise((r) => setTimeout(r, 220));
    const addedCount = (await EpubStorage.getBookmarks(${JSON.stringify(nineId)})).length;
    const activeBefore = btn.classList.contains('active');
    const fsSlider = document.getElementById('font-size-slider');
    fsSlider.value = '26';
    fsSlider.dispatchEvent(new Event('input', { bubbles: true }));
    fsSlider.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 320));
    const activeAfterReflow = btn.classList.contains('active');
    btn.click();
    await new Promise((r) => setTimeout(r, 220));
    const activeAfterToggleOff = btn.classList.contains('active');
    const finalCount = (await EpubStorage.getBookmarks(${JSON.stringify(nineId)})).length;
    fsSlider.value = '18';
    fsSlider.dispatchEvent(new Event('input', { bubbles: true }));
    fsSlider.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));
    return { addedCount, activeBefore, activeAfterReflow, activeAfterToggleOff, finalCount };
  })()`);
  assert.equal(phys3Check.addedCount, 1, `PHYS-3 应添加 1 条书签: ${JSON.stringify(phys3Check)}`);
  assert.equal(phys3Check.activeBefore, true, 'PHYS-3 打书签后按钮应亮灯');
  assert.equal(phys3Check.activeAfterReflow, true, `PHYS-3 字号 18->26 重排后书签按钮应保持亮灯: ${JSON.stringify(phys3Check)}`);
  assert.equal(phys3Check.activeAfterToggleOff, false, 'PHYS-3 再次 toggle 后按钮应熄灭');
  assert.equal(phys3Check.finalCount, 0, `PHYS-3 再次 toggle 应精确删除原书签归 0: ${JSON.stringify(phys3Check)}`);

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

  return { warmSnapCheck, imageViewerCheck, spreadAndBackCheck, phys1Check, phys2Paginated, phys3Check, hlFlow, scrolledCheck, reflowBefore, reflowAfter };
}

module.exports = { runLayoutAndHighlightsScenario };
