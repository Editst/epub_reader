'use strict';

const assert = require('node:assert/strict');
const {
  delay,
  waitUntil,
  waitReaderSettled,
  resetExtensionState,
  importFixturesInPage
} = require('../cdp_harness');

/**
 * 场景组 5（Wave 3B 三大高危盲区）：
 * 1. W3C Quote 失配自愈 & 跨标签(<em>)/注音(<ruby><rt>)真实划词落盘与重载修复；
 * 2. 双标签并发写高亮跨端同步 + observedAt/reflow 竞争（Tab B 仅重排绝不反杀 Tab A 较新进度）；
 * 3. 竖排 vertical-rl 分页/滚动双模式切换、翻页与真实划词创建高亮及重载保留。
 */
async function runAdvancedInteractionsScenario(ctx) {
  const { session, pClient, urls, fixturesByKey } = ctx;

  await resetExtensionState(pClient, urls);
  const ids = await importFixturesInPage(pClient, urls, [
    fixturesByKey.edge,
    fixturesByKey.imageLayout,
    fixturesByKey.vertical
  ]);

  // ── 盲区 1：跨标签(<em>) + 注音(<ruby><rt>) 划词建高亮 + 人为错位 IDB 坐标重载 W3C 自愈 ──
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(ids.edge)}` });
  await waitReaderSettled(pClient);

  // 1a) 在 <p id="p1"> 跨 <em> 划词创建黄色高亮，在 <p id="p3"> 跨 <ruby>漢字<rt>かんじ</rt></ruby> 划词创建蓝色高亮
  const createdHighlights = await pClient.eval(`(async () => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    const waitToolbar = async () => {
      const dl = Date.now() + 4000;
      while (Date.now() < dl) {
        if (document.getElementById('selection-toolbar')?.classList.contains('show')) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    };
    const waitHlCount = async (expected) => {
      const dl = Date.now() + 4000;
      while (Date.now() < dl) {
        const list = await EpubStorage.getHighlights(${JSON.stringify(ids.edge)});
        if (list.length >= expected) return list;
        await new Promise((r) => setTimeout(r, 25));
      }
      return EpubStorage.getHighlights(${JSON.stringify(ids.edge)});
    };

    // 跨 <em> 选区：从 p1 首文本节点 "包含" 到 p1 尾文本节点 "的正文"
    const p1 = doc.getElementById('p1');
    const p1StartNode = p1.firstChild;
    const p1EndNode = p1.lastChild;
    const r1 = doc.createRange();
    r1.setStart(p1StartNode, p1StartNode.nodeValue.indexOf('包含'));
    r1.setEnd(p1EndNode, 3); // "的正文"
    const sel = win.getSelection();
    sel.removeAllRanges();
    sel.addRange(r1);
    const rect1 = r1.getBoundingClientRect();
    doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect1.left + 8, clientY: rect1.top + 8 }));
    if (!(await waitToolbar())) throw new Error('cross-tag selection toolbar did not open');
    document.querySelector('#selection-toolbar .color-btn[data-color="#ffeb3b"]').click();
    await waitHlCount(1);

    // 跨 <ruby>漢字<rt>かんじ</rt></ruby> 选区：从 p3 首文本 "注音：" 跨过 ruby 到尾文本 "不计入"
    const p3 = doc.getElementById('p3');
    const p3StartNode = p3.firstChild;
    const p3EndNode = p3.lastChild;
    const r2 = doc.createRange();
    r2.setStart(p3StartNode, p3StartNode.nodeValue.indexOf('注音'));
    r2.setEnd(p3EndNode, 3); // "不计入"
    sel.removeAllRanges();
    sel.addRange(r2);
    const rect2 = r2.getBoundingClientRect();
    doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect2.left + 8, clientY: rect2.top + 8 }));
    if (!(await waitToolbar())) throw new Error('ruby selection toolbar did not open');
    document.querySelector('#selection-toolbar .color-btn[data-color="#90caf9"]').click();
    const list = await waitHlCount(2);

    const yellowBucket = win.CSS.highlights.get('hl-yellow')?.size || 0;
    const blueBucket = win.CSS.highlights.get('hl-blue')?.size || 0;
    return { list, yellowBucket, blueBucket };
  })()`);

  assert.equal(createdHighlights.list.length, 2, `跨标签与注音划词应落盘 2 条高亮: ${JSON.stringify(createdHighlights.list)}`);
  const origYellow = createdHighlights.list.find((h) => h.color === '#ffeb3b');
  const origBlue = createdHighlights.list.find((h) => h.color === '#90caf9');
  assert.ok(origYellow, '应存在跨 <em> 黄色高亮');
  assert.ok(origBlue, '应存在跨 <ruby> 蓝色高亮');
  assert.equal(origYellow.text, '包含跨元素高亮短语的正文', `跨 <em> 划词正文应完整连续: ${JSON.stringify(origYellow)}`);
  assert.equal(origBlue.text, '注音：漢字不计入', `跨 <ruby> 划词正文应自动剔除 <rt> 注音: ${JSON.stringify(origBlue)}`);
  assert.ok(!origBlue.text.includes('かんじ'), '跨 <ruby> 划词不得包含 <rt> 假名注音');
  assert.ok((origYellow.prefix || '').length > 0 && (origYellow.suffix || '').length > 0, '跨标签高亮应记录 W3C prefix/suffix');
  assert.ok((origBlue.prefix || '').length > 0 && (origBlue.suffix || '').length > 0, '注音高亮应记录 W3C prefix/suffix');
  assert.ok(createdHighlights.yellowBucket >= 1 && createdHighlights.blueBucket >= 1, '新建高亮应立即可见于 CSS.highlights');

  // 1b) 人为错位 IDB 中两条高亮的 id/o/e（保留 W3C text/prefix/suffix）
  const corruptedInfo = await pClient.eval(`(async () => {
    const mutated = [];
    await EpubStorage.updateHighlights(${JSON.stringify(ids.edge)}, (arr) => arr.map((h) => {
      const shiftedO = (h.o || 0) + 12;
      const shiftedE = (h.e || 0) + 12;
      const badId = 'r:' + (h.s || 0) + ':' + shiftedO + ':' + shiftedE;
      mutated.push({ oldId: h.id, badId, origO: h.o, origE: h.e, shiftedO, shiftedE, color: h.color });
      return { ...h, id: badId, o: shiftedO, e: shiftedE };
    }));
    const afterMutate = await EpubStorage.getHighlights(${JSON.stringify(ids.edge)});
    return { mutated, idsInDb: afterMutate.map((h) => h.id) };
  })()`);
  assert.equal(corruptedInfo.mutated.length, 2);
  for (const m of corruptedInfo.mutated) {
    assert.ok(corruptedInfo.idsInDb.includes(m.badId), `错位 ID 应已写入 IDB: ${m.badId}`);
  }

  // 1c) 重载页面，断言渲染器通过 W3C Quote 自动自愈高亮、CSS.highlights 可见且回写修复后的准确坐标到 IDB
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(ids.edge)}` });
  await waitReaderSettled(pClient);

  const quoteHealingCheck = await waitUntil(async () => {
    const state = await pClient.eval(`(async () => {
      const win = document.querySelector('#epub-viewer iframe')?.contentWindow;
      const list = await EpubStorage.getHighlights(${JSON.stringify(ids.edge)});
      const y = list.find((h) => h.color === '#ffeb3b');
      const b = list.find((h) => h.color === '#90caf9');
      const yellowSize = win?.CSS?.highlights?.get('hl-yellow')?.size || 0;
      const blueSize = win?.CSS?.highlights?.get('hl-blue')?.size || 0;
      if (!y || !b) return null;
      if (y.id !== ${JSON.stringify(origYellow.id)} || b.id !== ${JSON.stringify(origBlue.id)}) return null;
      if (yellowSize < 1 || blueSize < 1) return null;
      return {
        healedYellowId: y.id,
        healedBlueId: b.id,
        yellowCoords: [y.o, y.e],
        blueCoords: [b.o, b.e],
        blueText: b.text,
        yellowSize,
        blueSize,
        totalCount: list.length
      };
    })()`);
    return state;
  }, 8000, 30);

  assert.equal(quoteHealingCheck.healedYellowId, origYellow.id, '跨标签高亮坐标应精确自愈并回写 IDB');
  assert.equal(quoteHealingCheck.healedBlueId, origBlue.id, '注音高亮坐标应精确自愈并回写 IDB');
  assert.deepEqual(quoteHealingCheck.yellowCoords, [origYellow.o, origYellow.e]);
  assert.deepEqual(quoteHealingCheck.blueCoords, [origBlue.o, origBlue.e]);
  assert.equal(quoteHealingCheck.blueText, '注音：漢字不计入');
  assert.equal(quoteHealingCheck.totalCount, 2, '自愈回写不得产生重复高亮记录');
  assert.ok(quoteHealingCheck.yellowSize >= 1 && quoteHealingCheck.blueSize >= 1);

  // ── 盲区 2：双标签并发写高亮 + observedAt/reflow 竞争 ──────────────────────
  const book2Id = ids.imageLayout;
  await pClient.eval(`EpubStorage.savePosition(${JSON.stringify(book2Id)}, 'p:0:0', 0, Date.now())`);
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(book2Id)}` });
  await waitReaderSettled(pClient);

  const tabB = await session.openTab(`${urls.reader}?bookId=${encodeURIComponent(book2Id)}`);
  let dualTabRaceCheck = null;
  try {
    await waitReaderSettled(tabB.client);

    // 2a) 双标签同时在各自不同段落创建不同颜色高亮，验证并发互不覆盖且跨标签实时同步渲染
    const createHlInTab = (client, selector, start, end, colorHex) => client.eval(`(async () => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const doc = iframe.contentDocument;
      const win = iframe.contentWindow;
      const el = doc.querySelector(${JSON.stringify(selector)});
      const tn = el?.firstChild;
      if (!tn) throw new Error('target text node not found: ' + ${JSON.stringify(selector)});
      const r = doc.createRange();
      r.setStart(tn, ${start});
      r.setEnd(tn, ${end});
      const sel = win.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      const rect = r.getBoundingClientRect();
      doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.left + 4, clientY: rect.top + 4 }));
      const dl = Date.now() + 4000;
      while (Date.now() < dl && !document.getElementById('selection-toolbar')?.classList.contains('show')) {
        await new Promise((res) => setTimeout(res, 20));
      }
      document.querySelector('#selection-toolbar .color-btn[data-color="' + ${JSON.stringify(colorHex)} + '"]').click();
      return r.toString();
    })()`);

    const [textA, textB] = await Promise.all([
      createHlInTab(pClient, '#ch1-scope-probe', 0, 8, '#ffeb3b'),
      createHlInTab(tabB.client, '#ch1-scope-probe + p', 0, 8, '#ef9a9a')
    ]);
    assert.ok(textA.length === 8 && textB.length === 8);

    const syncHlState = await waitUntil(async () => {
      const [dbHls, bucketsA, bucketsB] = await Promise.all([
        pClient.eval(`EpubStorage.getHighlights(${JSON.stringify(book2Id)})`),
        pClient.eval(`(() => {
          const h = document.querySelector('#epub-viewer iframe')?.contentWindow?.CSS?.highlights;
          return { yellow: h?.get('hl-yellow')?.size || 0, red: h?.get('hl-red')?.size || 0 };
        })()`),
        tabB.client.eval(`(() => {
          const h = document.querySelector('#epub-viewer iframe')?.contentWindow?.CSS?.highlights;
          return { yellow: h?.get('hl-yellow')?.size || 0, red: h?.get('hl-red')?.size || 0 };
        })()`)
      ]);
      const hasYellow = dbHls.some((h) => h.color === '#ffeb3b');
      const hasRed = dbHls.some((h) => h.color === '#ef9a9a');
      if (dbHls.length === 2 && hasYellow && hasRed &&
          bucketsA.yellow >= 1 && bucketsA.red >= 1 &&
          bucketsB.yellow >= 1 && bucketsB.red >= 1) {
        return { dbCount: dbHls.length, bucketsA, bucketsB };
      }
      return null;
    }, 8000, 30);

    // 2b) observedAt / reflow 竞争：Tab A 翻页推进到较新锚点并落盘；Tab B 仅调字号重排（不翻页），验证绝不反杀 Tab A 进度
    const readAnchorExpr = `(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const doc = iframe?.contentDocument;
      const stage = doc?.getElementById('epub-stage');
      const sec = doc?.querySelector('.epub-chapter');
      if (!doc || !stage || !sec || typeof EpubAnchor === 'undefined') return '';
      const s = Number(sec.dataset.spineIndex ?? 0);
      const idx = EpubAnchor.buildTextIndex(sec);
      const off = EpubAnchor.capturePageStart(doc, stage, idx, 'paginated', {
        isVertical: false,
        atChapterStart: (stage.scrollLeft || 0) <= 1
      });
      return EpubAnchor.encodePoint(s, off);
    })()`;

    await pClient.send('Page.bringToFront');
    await waitUntil(() => pClient.eval(`!document.hidden`), 4000, 20);
    const tabAStartAnchor = await pClient.eval(readAnchorExpr);
    assert.equal(tabAStartAnchor, 'p:0:0', `Tab A 初始锚点应为 p:0:0，实际: ${tabAStartAnchor}`);
    // Tab A 连续翻页推进至第 2 章（spine 1，跨章避免不同字号下同页折叠）并在 500ms 防抖后以更新的 observedAt 落盘
    let tabAAnchor = tabAStartAnchor;
    for (let step = 0; step < 6; step++) {
      if (tabAAnchor.startsWith('p:1:')) break;
      const prev = tabAAnchor;
      await pClient.eval(`document.getElementById('btn-next')?.click()`);
      tabAAnchor = await waitUntil(async () => {
        const a = await pClient.eval(readAnchorExpr);
        return a && a !== prev ? a : '';
      }, 4000, 20);
      // 等待下一动画帧，配合 ReaderRuntime 单帧 navLock 释放语义
      await pClient.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    }
    assert.ok(tabAAnchor.startsWith('p:1:'), `Tab A 翻页应进入第 2 章，实际: ${tabAAnchor}`);

    const persistedTabA = await waitUntil(async () => {
      const meta = await pClient.eval(`EpubStorage.getBookMeta(${JSON.stringify(book2Id)})`);
      return meta?.pos?.anchor === tabAAnchor ? meta.pos : null;
    }, 5000, 30);
    assert.equal(persistedTabA.anchor, tabAAnchor, 'Tab A 翻页新锚点应成功落盘');
    assert.ok(persistedTabA.observedAt > 0, 'Tab A 落盘应携带正数 observedAt');

    // 确认后台 Tab B 仍停留在起始位置 p:0:0
    const tabBAnchorBeforeReflow = await tabB.client.eval(readAnchorExpr);
    assert.equal(tabBAnchorBeforeReflow, 'p:0:0', `Tab B 重排前应仍停留在初始锚点 p:0:0，实际: ${tabBAnchorBeforeReflow}`);

    // Tab B 仅改字号触发 reflow（turnType === 'reflow'），绝不翻页
    await tabB.client.eval(`(() => {
      const fs = document.getElementById('font-size-slider');
      fs.value = '24';
      fs.dispatchEvent(new Event('input', { bubbles: true }));
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitUntil(() => tabB.client.eval(`(() => {
      const body = document.querySelector('#epub-viewer iframe')?.contentDocument?.body;
      const win = document.querySelector('#epub-viewer iframe')?.contentWindow;
      return body && win && win.getComputedStyle(body).fontSize === '24px';
    })()`), 5000, 25);
    // 等待超过 500ms posTimer 防抖窗口，证明 reflow 既未即时写盘也未调度延迟写盘
    await delay(650);

    const posAfterTabBReflow = await pClient.eval(`(async () => (await EpubStorage.getBookMeta(${JSON.stringify(book2Id)}))?.pos)()`);
    assert.equal(
      posAfterTabBReflow?.anchor,
      tabAAnchor,
      `Tab B 仅重排绝不得覆写 Tab A 的较新远端进度: expected=${tabAAnchor}, actual=${JSON.stringify(posAfterTabBReflow)}`
    );
    assert.equal(
      posAfterTabBReflow?.observedAt,
      persistedTabA.observedAt,
      `Tab B 重排不得篡改 IDB observedAt: before=${persistedTabA.observedAt}, after=${posAfterTabBReflow?.observedAt}`
    );

    // 将 Tab B 切回前台触发 visibilitychange(visible) -> reconcileOnVisible()，断言 Tab B 追随 Tab A 较新进度而非反杀
    const tabBHiddenBeforeFront = await tabB.client.eval(`document.hidden`);
    await tabB.client.send('Page.bringToFront');
    let tabBAnchorAfterVisible = '';
    try {
      tabBAnchorAfterVisible = await waitUntil(async () => {
        const a = await tabB.client.eval(readAnchorExpr);
        return a && a !== 'p:0:0' ? a : '';
      }, 6000, 30);
    } catch (err) {
      const diag = await tabB.client.eval(`(async () => ({
        hidden: document.hidden,
        vis: document.visibilityState,
        anchor: ${readAnchorExpr},
        pct: document.getElementById('progress-slider')?.value,
        metaPos: (await EpubStorage.getBookMeta(${JSON.stringify(book2Id)}))?.pos
      }))()`);
      throw new Error(`Tab B did not sync after bringToFront (hiddenBefore=${tabBHiddenBeforeFront}, tabAAnchor=${tabAAnchor}): ${JSON.stringify(diag)}`);
    }
    const posAfterTabBVisible = await tabB.client.eval(`(async () => (await EpubStorage.getBookMeta(${JSON.stringify(book2Id)}))?.pos)()`);
    assert.equal(
      posAfterTabBVisible?.anchor,
      tabAAnchor,
      `Tab B 切回可见后 IDB 必须保持 Tab A 的较新进度: expected=${tabAAnchor}, actual=${JSON.stringify(posAfterTabBVisible)}`
    );

    // 刷新 Tab B，断言重开后依然停留在 Tab A 进度（而非被 Tab B 旧重排锚点覆盖）
    await tabB.client.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(book2Id)}` });
    await waitReaderSettled(tabB.client);
    const tabBAnchorAfterReload = await tabB.client.eval(readAnchorExpr);
    const posAfterTabBReload = await tabB.client.eval(`(async () => (await EpubStorage.getBookMeta(${JSON.stringify(book2Id)}))?.pos)()`);
    assert.notEqual(tabBAnchorAfterReload, 'p:0:0', `Tab B 刷新后应恢复到 Tab A 进度区域而非退回 p:0:0: ${tabBAnchorAfterReload}`);
    assert.equal(posAfterTabBReload?.anchor, tabAAnchor, 'Tab B 刷新后 IDB 进度仍须为 Tab A 较新锚点');

    // 恢复默认字号
    await tabB.client.eval(`EpubStorage.savePreferences({ fontSize: 18 })`);
    tabB.client.assertCleanRuntime('Advanced E2E (Tab B)');

    dualTabRaceCheck = {
      concurrentHighlights: syncHlState,
      tabAAnchor,
      tabAObservedAt: persistedTabA.observedAt,
      posAfterTabBReflow: posAfterTabBReflow.anchor,
      tabBAnchorAfterVisible,
      tabBAnchorAfterReload
    };
  } finally {
    await tabB.closeTab();
  }

  // ── 盲区 3：竖排 vertical-rl 分页/滚动双模式切换、翻页与真实划词重载保留 ────
  const verticalId = ids.vertical;
  await pClient.send('Page.bringToFront');
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(verticalId)}` });
  await waitReaderSettled(pClient);

  // 3a) 分页模式 vertical-rl 边界不劈字 + 翻页前进/回退
  const verticalPaginated = await pClient.eval(`(async () => {
    const doc = document.querySelector('#epub-viewer iframe')?.contentDocument;
    const stage = doc?.getElementById('epub-stage');
    const wm = stage ? getComputedStyle(stage).writingMode : '';
    const stagePad = stage ? getComputedStyle(stage).paddingLeft : '';
    const checkBounds = () => {
      const sr = stage.getBoundingClientRect();
      const tw = doc.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
      let checked = 0;
      let outCount = 0;
      while (tw.nextNode()) {
        const tn = tw.currentNode;
        if (!tn.nodeValue || !tn.nodeValue.trim()) continue;
        const rg = doc.createRange();
        for (let idx = 0; idx < tn.nodeValue.length; idx += 3) {
          if (/\\s/.test(tn.nodeValue[idx])) continue;
          rg.setStart(tn, idx);
          rg.setEnd(tn, idx + 1);
          const cr = rg.getBoundingClientRect();
          if (!cr || cr.width <= 0 || cr.height <= 0) continue;
          if (cr.bottom > sr.top + 1 && cr.top < sr.bottom - 1) {
            checked++;
            if (cr.top < sr.top - 1 || cr.bottom > sr.bottom + 1 || cr.left < sr.left - 1 || cr.right > sr.right + 1) {
              outCount++;
            }
          }
        }
      }
      return { ok: checked > 0 && outCount === 0, checked, outCount };
    };
    const beforeBounds = checkBounds();
    const beforeScroll = stage.scrollTop;
    const beforePct = parseFloat(document.getElementById('progress-slider')?.value || '0');
    document.getElementById('btn-prev').click();
    const dl1 = Date.now() + 4000;
    while (Date.now() < dl1) {
      const curPct = parseFloat(document.getElementById('progress-slider')?.value || '0');
      if (stage.scrollTop > beforeScroll + 5 || curPct > beforePct + 0.1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const afterNextBounds = checkBounds();
    const afterNextScroll = stage.scrollTop;
    const afterNextPct = parseFloat(document.getElementById('progress-slider')?.value || '0');
    document.getElementById('btn-next').click();
    const dl2 = Date.now() + 4000;
    while (Date.now() < dl2) {
      if (Math.abs(stage.scrollTop - beforeScroll) <= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const afterPrevScroll = stage.scrollTop;
    return { wm, stagePad, beforeBounds, afterNextBounds, beforeScroll, afterNextScroll, afterPrevScroll, beforePct, afterNextPct };
  })()`);
  assert.equal(verticalPaginated.wm, 'vertical-rl');
  assert.equal(verticalPaginated.stagePad, '0px');
  assert.equal(verticalPaginated.beforeBounds.ok, true, `竖排首页不得劈字: ${JSON.stringify(verticalPaginated.beforeBounds)}`);
  assert.equal(verticalPaginated.afterNextBounds.ok, true, `竖排次页不得劈字: ${JSON.stringify(verticalPaginated.afterNextBounds)}`);
  assert.ok(
    verticalPaginated.afterNextScroll > verticalPaginated.beforeScroll || verticalPaginated.afterNextPct > verticalPaginated.beforePct,
    `竖排分页应前进: ${JSON.stringify(verticalPaginated)}`
  );
  assert.ok(Math.abs(verticalPaginated.afterPrevScroll - verticalPaginated.beforeScroll) <= 2);

  // 3b) 竖排分页模式下真实鼠标竖向拖选创建绿色高亮
  const verticalDrag = await pClient.eval(`(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const ir = iframe.getBoundingClientRect();
    const doc = iframe.contentDocument;
    const stage = doc.getElementById('epub-stage');
    const sr = stage.getBoundingClientRect();
    const tw = doc.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
    while (tw.nextNode()) {
      const tn = tw.currentNode;
      const idx = tn.nodeValue.indexOf('天地玄黄');
      if (idx < 0) continue;
      const rStart = doc.createRange();
      rStart.setStart(tn, idx);
      rStart.setEnd(tn, idx + 1);
      const rEnd = doc.createRange();
      rEnd.setStart(tn, idx + 4);
      rEnd.setEnd(tn, idx + 5);
      const b1 = rStart.getBoundingClientRect();
      const b2 = rEnd.getBoundingClientRect();
      if (b1.width > 0 && b2.width > 0 &&
          b1.top >= sr.top && b2.bottom <= sr.bottom &&
          b1.left >= sr.left && b1.right <= sr.right) {
        return {
          x1: ir.left + b1.left + b1.width / 2,
          y1: ir.top + b1.top + 2,
          x2: ir.left + b2.left + b2.width / 2,
          y2: ir.top + b2.bottom - 2
        };
      }
    }
    return null;
  })()`);
  assert.ok(verticalDrag, '竖排分页首屏应找到可拖选的竖排正文坐标');

  await pClient.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: verticalDrag.x1, y: verticalDrag.y1 });
  await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: verticalDrag.x1, y: verticalDrag.y1, button: 'left', clickCount: 1 });
  await pClient.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: verticalDrag.x2, y: verticalDrag.y2, button: 'left' });
  await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: verticalDrag.x2, y: verticalDrag.y2, button: 'left', clickCount: 1 });
  await waitUntil(() => pClient.eval(`document.getElementById('selection-toolbar')?.classList.contains('show')`), 5000, 25);

  const vertPaginatedHl = await pClient.eval(`(async () => {
    document.querySelector('#selection-toolbar .color-btn[data-color="#a5d6a7"]').click();
    const dl = Date.now() + 4000;
    while (Date.now() < dl) {
      const list = await EpubStorage.getHighlights(${JSON.stringify(verticalId)});
      const greenSize = document.querySelector('#epub-viewer iframe')?.contentWindow?.CSS?.highlights?.get('hl-green')?.size || 0;
      if (list.length >= 1 && greenSize >= 1) return { count: list.length, text: list[0].text, greenSize };
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  })()`);
  assert.ok(vertPaginatedHl && vertPaginatedHl.count === 1 && vertPaginatedHl.greenSize >= 1, `竖排分页真实划词应创建并渲染绿色高亮: ${JSON.stringify(vertPaginatedHl)}`);

  // 3c) 切换至竖排滚动模式 (vertical-rl scrolled: overflow-x: auto, RTL 横向滚动) 并创建第二条黄色高亮
  await pClient.eval(`document.querySelector('.layout-btn[data-layout="scrolled"]').click()`);
  const vertScrolledState = await waitUntil(async () => {
    return pClient.eval(`(() => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const doc = iframe?.contentDocument;
      const win = iframe?.contentWindow;
      const stage = doc?.getElementById('epub-stage');
      if (!stage || !win) return null;
      const st = win.getComputedStyle(stage);
      if (st.overflowX !== 'auto' || st.writingMode !== 'vertical-rl') return null;
      return {
        overflowX: st.overflowX,
        writingMode: st.writingMode,
        greenSize: win.CSS?.highlights?.get('hl-green')?.size || 0,
        scrollWidth: stage.scrollWidth,
        clientWidth: stage.clientWidth
      };
    })()`);
  }, 6000, 25);
  assert.equal(vertScrolledState.writingMode, 'vertical-rl');
  assert.equal(vertScrolledState.overflowX, 'auto');
  assert.ok(vertScrolledState.greenSize >= 1, '切至竖排滚动模式后原有绿色高亮应保持渲染');

  const vertScrolledAction = await pClient.eval(`(async () => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    const stage = doc.getElementById('epub-stage');
    const beforeLeft = stage.scrollLeft;
    stage.scrollLeft = -240;
    stage.dispatchEvent(new Event('scroll'));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const afterLeft = stage.scrollLeft;

    // 在竖排滚动模式下选择第 2 段文本创建黄色高亮
    const paras = doc.querySelectorAll('.epub-chapter p');
    const targetP = paras[1] || paras[0];
    const tn = targetP.firstChild;
    const r = doc.createRange();
    r.setStart(tn, 0);
    r.setEnd(tn, Math.min(8, tn.nodeValue.length));
    const sel = win.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    const rect = r.getBoundingClientRect();
    doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.left + 4, clientY: rect.top + 4 }));
    const dl = Date.now() + 4000;
    while (Date.now() < dl && !document.getElementById('selection-toolbar')?.classList.contains('show')) {
      await new Promise((res) => setTimeout(res, 20));
    }
    document.querySelector('#selection-toolbar .color-btn[data-color="#ffeb3b"]').click();
    const dl2 = Date.now() + 4000;
    while (Date.now() < dl2) {
      const list = await EpubStorage.getHighlights(${JSON.stringify(verticalId)});
      const yellowSize = win.CSS?.highlights?.get('hl-yellow')?.size || 0;
      if (list.length >= 2 && yellowSize >= 1) {
        return { beforeLeft, afterLeft, count: list.length, yellowSize, greenSize: win.CSS?.highlights?.get('hl-green')?.size || 0 };
      }
      await new Promise((res) => setTimeout(res, 25));
    }
    return null;
  })()`);
  assert.ok(vertScrolledAction, '竖排滚动模式划词建高亮应成功');
  assert.ok(vertScrolledAction.afterLeft < vertScrolledAction.beforeLeft, `竖排滚动应沿 RTL 方向推进 scrollLeft: ${JSON.stringify(vertScrolledAction)}`);
  assert.equal(vertScrolledAction.count, 2);
  assert.ok(vertScrolledAction.yellowSize >= 1 && vertScrolledAction.greenSize >= 1);

  // 3d) 重载竖排书，验证分页/滚动划词高亮完整持久化并重新渲染
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(verticalId)}` });
  await waitReaderSettled(pClient);
  const vertReloadCheck = await waitUntil(async () => {
    return pClient.eval(`(async () => {
      const win = document.querySelector('#epub-viewer iframe')?.contentWindow;
      const stage = document.querySelector('#epub-viewer iframe')?.contentDocument?.getElementById('epub-stage');
      const list = await EpubStorage.getHighlights(${JSON.stringify(verticalId)});
      const greenSize = win?.CSS?.highlights?.get('hl-green')?.size || 0;
      const yellowSize = win?.CSS?.highlights?.get('hl-yellow')?.size || 0;
      if (list.length === 2 && greenSize >= 1 && yellowSize >= 1) {
        return {
          writingMode: stage && win ? win.getComputedStyle(stage).writingMode : '',
          hlCount: list.length,
          greenSize,
          yellowSize
        };
      }
      return null;
    })()`);
  }, 6000, 25);
  assert.equal(vertReloadCheck.writingMode, 'vertical-rl');
  assert.equal(vertReloadCheck.hlCount, 2);
  assert.ok(vertReloadCheck.greenSize >= 1 && vertReloadCheck.yellowSize >= 1);

  // 还原默认分页布局
  await pClient.eval(`EpubStorage.savePreferences({ layout: 'paginated' })`);

  return {
    quoteHealingCheck,
    dualTabRaceCheck,
    verticalInteractionCheck: {
      paginated: verticalPaginated,
      paginatedHl: vertPaginatedHl,
      scrolled: vertScrolledState,
      scrolledAction: vertScrolledAction,
      reload: vertReloadCheck
    }
  };
}

module.exports = { runAdvancedInteractionsScenario };
