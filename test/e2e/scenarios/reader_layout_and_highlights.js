'use strict';

const assert = require('node:assert/strict');
const { waitUntil, waitReaderSettled, resetExtensionState, importFixturesInPage } = require('../cdp_harness');

/**
 * 场景组 2：双栏分页与跨章回翻、真实鼠标划词高亮/改色/笔记、分页↔滚动多章拼接及重排保锚
 */
async function runLayoutAndHighlightsScenario(ctx) {
  const { pClient, urls, fixturesByKey } = ctx;

  await resetExtensionState(pClient, urls);
  const ids = await importFixturesInPage(pClient, urls, [
    fixturesByKey.imageLayout,
    fixturesByKey.nine
  ]);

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

  // 6a-3. 分页模式 ch1 @scope 作者样式与 :scope 根规则真实 getComputedStyle 校验
  const paginatedCh1Scope = await pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const doc = iframe?.contentDocument;
    const win = iframe?.contentWindow;
    const sec = doc?.querySelector('.epub-chapter[data-spine-index="0"]');
    const probe = doc?.getElementById('ch1-scope-probe');
    if (!sec || !probe || !win) return null;
    const secStyle = win.getComputedStyle(sec);
    const probeStyle = win.getComputedStyle(probe);
    return {
      letterSpacing: secStyle.letterSpacing,
      borderLeftWidth: probeStyle.borderLeftWidth,
      borderLeftStyle: probeStyle.borderLeftStyle,
      borderLeftColor: probeStyle.borderLeftColor,
      paddingLeft: probeStyle.paddingLeft
    };
  })()`);
  assert.deepEqual(
    paginatedCh1Scope,
    {
      letterSpacing: '0.5px',
      borderLeftWidth: '4px',
      borderLeftStyle: 'solid',
      borderLeftColor: 'rgb(20, 90, 160)',
      paddingLeft: '12px'
    },
    `分页模式 ch1 @scope 作者样式与 :scope 根规则应精确生效: ${JSON.stringify(paginatedCh1Scope)}`
  );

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
  const imageViewerCheck = await pClient.eval(`(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const overlay = document.getElementById('image-viewer');
    const container = document.getElementById('image-viewer-container');
    const img = document.getElementById('image-viewer-img');
    const openAfterSingleClick = Boolean(overlay?.open);
    container.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    const transformAfterDbl = img.style.transform || '';
    container.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
    const transformAfterWheel = img.style.transform || '';
    return { openAfterSingleClick, transformAfterDbl, transformAfterWheel };
  })()`);
  // 通过真实 CDP Escape 按键触发原生 <dialog> cancel 事件关闭 #image-viewer
  await pClient.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await pClient.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  imageViewerCheck.closedAfterEsc = await waitUntil(() => pClient.eval(`(() => {
    const ov = document.getElementById('image-viewer');
    return Boolean(ov && !ov.open && ov.classList.contains('is-hidden'));
  })()`), 4000, 20);
  assert.equal(imageViewerCheck.openAfterSingleClick, true, '单击预览图片不得误关闭 #image-viewer');
  assert.ok(imageViewerCheck.transformAfterDbl.includes('scale(2)'), `双击应缩放到 2x: ${imageViewerCheck.transformAfterDbl}`);
  assert.ok(imageViewerCheck.transformAfterWheel.includes('scale(2.3)'), `滚轮乘法放大应达到 2.3x: ${imageViewerCheck.transformAfterWheel}`);
  assert.equal(imageViewerCheck.closedAfterEsc, true, 'Escape 应关闭 #image-viewer');
  const spreadAndBackCheck = await pClient.eval(`(async () => {
    const waitCond = async (fn, ms = 4000) => {
      const dl = Date.now() + ms;
      while (Date.now() < dl) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
      return false;
    };
    const fsSlider = document.getElementById('font-size-slider');
    fsSlider.value = '28';
    fsSlider.dispatchEvent(new Event('input', { bubbles: true }));
    fsSlider.dispatchEvent(new Event('change', { bubbles: true }));
    await waitCond(() => {
      const body = document.querySelector('#epub-viewer iframe')?.contentDocument?.body;
      const win = document.querySelector('#epub-viewer iframe')?.contentWindow;
      return body && win && win.getComputedStyle(body).fontSize === '28px';
    });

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
      const prev = getLoc();
      if (prev.spine >= 1) break;
      document.getElementById('btn-next').click();
      await waitCond(() => {
        const cur = getLoc();
        return cur.spine !== prev.spine || Math.abs(cur.scrollLeft - prev.scrollLeft) > 1;
      }, 2000);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    const enteredCh2 = getLoc();
    document.getElementById('btn-prev').click();
    await waitCond(() => getLoc().spine === 0, 3000);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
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
    const ch2Paginated = await waitSpine((_d, secs) => secs.length === 1 && Number(secs[0].dataset.spineIndex) === 1);
    const paginatedCh2Scope = (() => {
      if (!ch2Paginated) return null;
      const win = ch2Paginated.doc?.defaultView;
      const sec = ch2Paginated.secs[0];
      const probe = ch2Paginated.doc?.getElementById('ch2-scope-probe');
      if (!win || !sec || !probe) return null;
      const secStyle = win.getComputedStyle(sec);
      const probeStyle = win.getComputedStyle(probe);
      return {
        letterSpacing: secStyle.letterSpacing,
        borderLeftWidth: probeStyle.borderLeftWidth,
        borderLeftStyle: probeStyle.borderLeftStyle,
        borderLeftColor: probeStyle.borderLeftColor,
        paddingLeft: probeStyle.paddingLeft
      };
    })();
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
    const scrolledScopeIsolation = (() => {
      const win = doc.defaultView;
      const s0 = doc.querySelector('.epub-chapter[data-spine-index="0"]');
      const s1 = doc.querySelector('.epub-chapter[data-spine-index="1"]');
      const p0 = doc.getElementById('ch1-scope-probe');
      const p1 = doc.getElementById('ch2-scope-probe');
      if (!win || !s0 || !s1 || !p0 || !p1) return null;
      const stS0 = win.getComputedStyle(s0);
      const stS1 = win.getComputedStyle(s1);
      const stP0 = win.getComputedStyle(p0);
      const stP1 = win.getComputedStyle(p1);
      return {
        ch1: {
          letterSpacing: stS0.letterSpacing,
          borderLeftWidth: stP0.borderLeftWidth,
          borderLeftStyle: stP0.borderLeftStyle,
          borderLeftColor: stP0.borderLeftColor,
          paddingLeft: stP0.paddingLeft
        },
        ch2: {
          letterSpacing: stS1.letterSpacing,
          borderLeftWidth: stP1.borderLeftWidth,
          borderLeftStyle: stP1.borderLeftStyle,
          borderLeftColor: stP1.borderLeftColor,
          paddingLeft: stP1.paddingLeft
        }
      };
    })();
    document.querySelector('.layout-btn[data-layout="paginated"]').click();
    await waitSpine((d) => {
      const st = d?.getElementById('epub-stage');
      const win = d?.defaultView;
      return st && win && win.getComputedStyle(st).overflowY === 'hidden';
    });
    return {
      ok: true,
      prepended: !beforeSpines.includes(0),
      spinesAfter,
      topBefore: +topBefore.toFixed(2),
      topAfter: +topAfter.toFixed(2),
      driftPx: +delta.toFixed(2),
      paginatedCh2Scope,
      scrolledScopeIsolation
    };
  })()`);
  assert.equal(phys1Check.ok, true, `PHYS-1 夹具初始化失败: ${JSON.stringify(phys1Check)}`);
  assert.ok(phys1Check.spinesAfter.includes(0), `PHYS-1 应成功拼接图文前章: ${JSON.stringify(phys1Check)}`);
  assert.ok(phys1Check.driftPx <= 5, `PHYS-1 滚动前章 prepend 视口漂移应 <= 5px: ${JSON.stringify(phys1Check)}`);
  assert.deepEqual(
    phys1Check.paginatedCh2Scope,
    {
      letterSpacing: 'normal',
      borderLeftWidth: '2px',
      borderLeftStyle: 'dashed',
      borderLeftColor: 'rgb(160, 40, 20)',
      paddingLeft: '6px'
    },
    `分页模式 ch2 不得继承 ch1 @scope 样式且自身规则应生效: ${JSON.stringify(phys1Check.paginatedCh2Scope)}`
  );
  assert.deepEqual(
    phys1Check.scrolledScopeIsolation,
    {
      ch1: {
        letterSpacing: '0.5px',
        borderLeftWidth: '4px',
        borderLeftStyle: 'solid',
        borderLeftColor: 'rgb(20, 90, 160)',
        paddingLeft: '12px'
      },
      ch2: {
        letterSpacing: 'normal',
        borderLeftWidth: '2px',
        borderLeftStyle: 'dashed',
        borderLeftColor: 'rgb(160, 40, 20)',
        paddingLeft: '6px'
      }
    },
    `滚动双章同屏挂载时 @scope 作者样式应精确生效且互不串章: ${JSON.stringify(phys1Check.scrolledScopeIsolation)}`
  );

  // ── 6d. 历史多色高亮（#4caf50 / #3b82f6 / #e94560）映射与暗黑模式真实 getComputedStyle 校验 ─
  const legacySeed = await pClient.eval(`(async () => {
    await EpubStorage.savePosition(${JSON.stringify(ids.imageLayout)}, 'p:0:0', 0, Date.now() + 2000);
    const legacyColors = ['#4caf50', '#3b82f6', '#e94560'];
    const idsWritten = [];
    for (let i = 0; i < legacyColors.length; i++) {
      const o = i * 8;
      const e = o + 6;
      const id = 'r:0:' + o + ':' + e;
      idsWritten.push(id);
      await EpubStorage.putHighlight(${JSON.stringify(ids.imageLayout)}, {
        id,
        s: 0,
        o,
        e,
        text: '',
        color: legacyColors[i],
        note: '',
        timestamp: Date.now() + i
      });
    }
    return idsWritten;
  })()`);
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(ids.imageLayout)}` });
  await waitReaderSettled(pClient);
  const legacyHighlightDarkCheck = await pClient.eval(`(async () => {
    const readState = () => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const doc = iframe?.contentDocument;
      const win = iframe?.contentWindow;
      const rootStyle = doc && win ? win.getComputedStyle(doc.documentElement) : null;
      const bodyStyle = doc?.body && win ? win.getComputedStyle(doc.body) : null;
      const probe = doc?.getElementById('ch1-scope-probe');
      const probeStyle = probe && win ? win.getComputedStyle(probe) : null;
      const img = doc?.querySelector('.epub-chapter img');
      const imgStyle = img && win ? win.getComputedStyle(img) : null;
      const hls = win?.CSS?.highlights;
      return {
        greenSize: hls?.get('hl-green')?.size || 0,
        blueSize: hls?.get('hl-blue')?.size || 0,
        redSize: hls?.get('hl-red')?.size || 0,
        colorScheme: rootStyle?.getPropertyValue('--r-color-scheme').trim() || '',
        hlGreenVar: rootStyle?.getPropertyValue('--r-hl-green').trim() || '',
        hlBlueVar: rootStyle?.getPropertyValue('--r-hl-blue').trim() || '',
        hlRedVar: rootStyle?.getPropertyValue('--r-hl-red').trim() || '',
        rootBg: rootStyle?.backgroundColor || '',
        bodyColor: bodyStyle?.color || '',
        probeBorderLeftColor: probeStyle?.borderLeftColor || '',
        imgFilter: imgStyle?.filter || ''
      };
    };
    const waitScheme = async (target) => {
      const dl = Date.now() + 3000;
      while (Date.now() < dl) {
        const s = readState();
        if (s.colorScheme === target && (target !== 'dark' || s.imgFilter === 'brightness(0.88)')) return;
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const lightState = readState();
    document.querySelector('.theme-btn[data-theme="dark"]').click();
    await waitScheme('dark');
    const darkState = readState();
    document.querySelector('.theme-btn[data-theme="light"]').click();
    await waitScheme('light');
    for (const id of ${JSON.stringify(legacySeed)}) {
      await EpubStorage.deleteHighlight(${JSON.stringify(ids.imageLayout)}, id);
    }
    return { lightState, darkState };
  })()`);
  assert.ok(
    legacyHighlightDarkCheck.lightState.greenSize >= 1 &&
    legacyHighlightDarkCheck.lightState.blueSize >= 1 &&
    legacyHighlightDarkCheck.lightState.redSize >= 1,
    `历史多色高亮 (#4caf50/#3b82f6/#e94560) 应映射到 CSS.highlights 绿/蓝/红桶: ${JSON.stringify(legacyHighlightDarkCheck.lightState)}`
  );
  assert.equal(legacyHighlightDarkCheck.darkState.colorScheme, 'dark', `暗黑模式 color-scheme 应为 dark: ${JSON.stringify(legacyHighlightDarkCheck.darkState)}`);
  assert.equal(legacyHighlightDarkCheck.darkState.rootBg, 'rgb(26, 26, 26)', `暗黑模式画布背景色应为 #1a1a1a: ${JSON.stringify(legacyHighlightDarkCheck.darkState)}`);
  assert.equal(legacyHighlightDarkCheck.darkState.bodyColor, 'rgb(212, 208, 200)', `暗黑模式正文色应为 #d4d0c8: ${JSON.stringify(legacyHighlightDarkCheck.darkState)}`);
  assert.equal(legacyHighlightDarkCheck.darkState.hlGreenVar, 'rgba(74, 222, 128, 0.22)', `暗黑模式 hl-green 变量应生效: ${JSON.stringify(legacyHighlightDarkCheck.darkState)}`);
  assert.equal(legacyHighlightDarkCheck.darkState.hlBlueVar, 'rgba(96, 165, 250, 0.25)', `暗黑模式 hl-blue 变量应生效: ${JSON.stringify(legacyHighlightDarkCheck.darkState)}`);
  assert.equal(legacyHighlightDarkCheck.darkState.hlRedVar, 'rgba(248, 113, 113, 0.25)', `暗黑模式 hl-red 变量应生效: ${JSON.stringify(legacyHighlightDarkCheck.darkState)}`);
  assert.ok(
    legacyHighlightDarkCheck.darkState.greenSize >= 1 &&
    legacyHighlightDarkCheck.darkState.blueSize >= 1 &&
    legacyHighlightDarkCheck.darkState.redSize >= 1,
    `暗黑模式下历史多色高亮桶应持续保持渲染: ${JSON.stringify(legacyHighlightDarkCheck.darkState)}`
  );
  assert.equal(legacyHighlightDarkCheck.darkState.imgFilter, 'brightness(0.88)', `暗黑模式图片降亮滤镜应生效: ${JSON.stringify(legacyHighlightDarkCheck.darkState)}`);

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
  })()`), 12000, 25);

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

  await waitUntil(() => pClient.eval(`document.getElementById('selection-toolbar').classList.contains('show')`), 5000, 20);
  const hlPoint = await pClient.eval(`(async () => {
    document.querySelector('#selection-toolbar .color-btn[data-color="#ffeb3b"]').click();
    const iframe = document.querySelector('#epub-viewer iframe');
    const dl = Date.now() + 3000;
    let yellowSize = 0;
    while (Date.now() < dl) {
      yellowSize = iframe.contentWindow.CSS.highlights.get('hl-yellow')?.size || 0;
      if (yellowSize >= 1) break;
      await new Promise((r) => setTimeout(r, 15));
    }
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
  await waitUntil(() => pClient.eval(`document.getElementById('selection-toolbar').classList.contains('show')`), 5000, 20);
  const hlColorRes = await pClient.eval(`(async () => {
    document.querySelector('#selection-toolbar .color-btn[data-color="#a5d6a7"]').click();
    const iframe = document.querySelector('#epub-viewer iframe');
    const dl = Date.now() + 3000;
    let colorAfter = '';
    let greenSize = 0;
    while (Date.now() < dl) {
      greenSize = iframe.contentWindow.CSS.highlights.get('hl-green')?.size || 0;
      const list = await EpubStorage.getHighlights(${JSON.stringify(nineId)});
      colorAfter = list[0]?.color || '';
      if (colorAfter === '#a5d6a7' && greenSize >= 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    return { colorAfter, greenSize };
  })()`);
  assert.equal(hlColorRes.colorAfter, '#a5d6a7', '真实点击高亮改色应持久化为绿色');
  assert.ok(hlColorRes.greenSize >= 1, '真实点击高亮改色应渲染 CSS.highlights hl-green');

  // 真实鼠标再次点击绿色高亮 -> 点笔记按钮 -> 填写并保存笔记
  await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hlPoint.pt.x, y: hlPoint.pt.y, button: 'left', clickCount: 1 });
  await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hlPoint.pt.x, y: hlPoint.pt.y, button: 'left', clickCount: 1 });
  await waitUntil(() => pClient.eval(`document.getElementById('selection-toolbar').classList.contains('show')`), 5000, 20);
  const hlNoteRes = await pClient.eval(`(async () => {
    document.getElementById('btn-add-note').click();
    const ta = document.getElementById('note-textarea');
    ta.value = '真实鼠标划词笔记';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-save-note').click();
    const dl = Date.now() + 3000;
    let noteAfter = '';
    while (Date.now() < dl) {
      const list = await EpubStorage.getHighlights(${JSON.stringify(nineId)});
      noteAfter = list[0]?.note || '';
      if (noteAfter === '真实鼠标划词笔记') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    return { noteAfter };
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
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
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
      await new Promise((r) => setTimeout(r, 20));
    }
    const afterUpSpines = readSpines();

    // PHYS-2 (scrolled): 宽屏滚动模式下 capturePageStart 必须命中首行且前方无可见非空白字符
    if (stage) {
      stage.scrollTop = Math.max(240, Math.floor(stage.scrollHeight * 0.35));
      stage.dispatchEvent(new Event('scroll'));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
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
  await waitUntil(() => pClient.eval(`(() => {
    const doc = document.querySelector('#epub-viewer iframe')?.contentDocument;
    const st = doc?.getElementById('epub-stage');
    const win = doc?.defaultView;
    return st && win && win.getComputedStyle(st).overflowY === 'hidden' && doc.querySelectorAll('.epub-chapter').length === 1;
  })()`), 6000, 20);

  // 进度条跳转 30% -> 2栏+首行缩进 PHYS-2 检验 + PHYS-3 字号重排书签不变性 + 主题/resize 保锚
  await pClient.eval(`(() => {
    const s = document.getElementById('progress-slider');
    s.value = '30';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitUntil(() => pClient.eval(`Number(document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter')?.dataset?.spineIndex || 0) >= 2`), 12000, 25);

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
    const waitCond = async (fn, ms = 3500) => {
      const dl = Date.now() + ms;
      while (Date.now() < dl) {
        if (await fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    };
    const btn = document.getElementById('btn-bookmark');
    if (btn.classList.contains('active')) {
      btn.click();
      await waitCond(() => !btn.classList.contains('active'));
    }
    btn.click();
    await waitCond(async () => btn.classList.contains('active') && (await EpubStorage.getBookmarks(${JSON.stringify(nineId)})).length === 1);
    const addedCount = (await EpubStorage.getBookmarks(${JSON.stringify(nineId)})).length;
    const activeBefore = btn.classList.contains('active');
    const fsSlider = document.getElementById('font-size-slider');
    fsSlider.value = '26';
    fsSlider.dispatchEvent(new Event('input', { bubbles: true }));
    fsSlider.dispatchEvent(new Event('change', { bubbles: true }));
    await waitCond(() => {
      const body = document.querySelector('#epub-viewer iframe')?.contentDocument?.body;
      const win = document.querySelector('#epub-viewer iframe')?.contentWindow;
      return body && win && win.getComputedStyle(body).fontSize === '26px';
    });
    const activeAfterReflow = btn.classList.contains('active');
    btn.click();
    await waitCond(async () => !btn.classList.contains('active') && (await EpubStorage.getBookmarks(${JSON.stringify(nineId)})).length === 0);
    const activeAfterToggleOff = btn.classList.contains('active');
    const finalCount = (await EpubStorage.getBookmarks(${JSON.stringify(nineId)})).length;
    fsSlider.value = '18';
    fsSlider.dispatchEvent(new Event('input', { bubbles: true }));
    fsSlider.dispatchEvent(new Event('change', { bubbles: true }));
    await waitCond(() => {
      const body = document.querySelector('#epub-viewer iframe')?.contentDocument?.body;
      const win = document.querySelector('#epub-viewer iframe')?.contentWindow;
      return body && win && win.getComputedStyle(body).fontSize === '18px';
    });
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
  await waitUntil(() => pClient.eval(`window.innerWidth === 900 && document.querySelector('#epub-viewer iframe')?.contentWindow?.getComputedStyle(document.querySelector('#epub-viewer iframe').contentDocument.body)?.fontSize === '24px'`), 5000, 25);
  await pClient.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitUntil(() => pClient.eval(`window.innerWidth === 1280`), 5000, 25);
  const reflowAfter = await pClient.eval(`(() => {
    const sec = document.querySelector('#epub-viewer iframe')?.contentDocument?.querySelector('.epub-chapter');
    return { spine: Number(sec?.dataset?.spineIndex || 0), pct: parseFloat(document.getElementById('progress-slider').value) };
  })()`);
  assert.equal(reflowAfter.spine, reflowBefore.spine, '字号/主题/resize 重排后应保持当前章节不漂移');
  assert.ok(Math.abs(reflowAfter.pct - reflowBefore.pct) < 10, '重排后进度不应归零或大幅漂移');

  return { warmSnapCheck, paginatedCh1Scope, imageViewerCheck, spreadAndBackCheck, phys1Check, legacyHighlightDarkCheck, phys2Paginated, phys3Check, hlFlow, scrolledCheck, reflowBefore, reflowAfter };
}

module.exports = { runLayoutAndHighlightsScenario };
