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
 * 场景组 3：搜索与面板互斥、重载恢复、阅读计时/速度生命周期、双标签焦点单活计时、关页 WAL 回放与 IDB v7 升级
 */
async function runSearchTimerAndMultiTabScenario(ctx) {
  const { session, pClient, urls, fixturesByKey, hasLocalNine } = ctx;

  // 100% 独立状态初始化，仅导入本场景所需的 2 本夹具
  await resetExtensionState(pClient, urls);
  const ids = await importFixturesInPage(pClient, urls, [
    fixturesByKey.nine,
    fixturesByKey.imageLayout
  ]);
  const nineId = ids.nine;

  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
  await waitReaderSettled(pClient);

  // ── 9. 搜索、面板互斥、<dialog open> 拦截与书签+高亮刷新恢复 ───────────────
  await pClient.eval(`document.getElementById('btn-search').click()`);
  const xmlHits = await pClient.eval(`(async () => {
    document.getElementById('search-input').value = 'xml';
    document.getElementById('btn-do-search').click();
    const dl = Date.now() + 4000;
    while (Date.now() < dl) {
      const btn = document.getElementById('btn-do-search');
      const status = document.getElementById('search-status')?.textContent || '';
      if (!btn.disabled && status && !status.startsWith('准备') && !status.startsWith('搜索中')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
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

  // 独立创建绿色高亮 + 笔记 + 书签，验证刷新重开后全量恢复（零跨场景状态耦合）
  await pClient.eval(`(async () => {
    await EpubStorage.savePosition(${JSON.stringify(nineId)}, 'p:1:0', 10, Date.now() + 4000);
  })()`);
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
  await waitReaderSettled(pClient);
  await pClient.eval(`(async () => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    const sec = doc.querySelector('.epub-chapter');
    const tw = doc.createTreeWalker(sec, NodeFilter.SHOW_TEXT);
    let targetNode = null;
    while (tw.nextNode()) {
      if (tw.currentNode.nodeValue.trim().length >= 8) {
        targetNode = tw.currentNode;
        break;
      }
    }
    const start = targetNode.nodeValue.search(/\\S/);
    const r = doc.createRange();
    r.setStart(targetNode, start);
    r.setEnd(targetNode, Math.min(targetNode.nodeValue.length, start + 6));
    const sel = win.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    const rect = r.getBoundingClientRect();
    doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.left + 4, clientY: rect.top + 4 }));
    const dl1 = Date.now() + 3000;
    while (Date.now() < dl1 && !document.getElementById('selection-toolbar').classList.contains('show')) {
      await new Promise((res) => setTimeout(res, 15));
    }
    document.querySelector('#selection-toolbar .color-btn[data-color="#a5d6a7"]').click();
    const dl2 = Date.now() + 3000;
    while (Date.now() < dl2 && (await EpubStorage.getHighlights(${JSON.stringify(nineId)})).length === 0) {
      await new Promise((res) => setTimeout(res, 15));
    }
    doc.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 4, clientY: rect.top + 4 }));
    const dl3 = Date.now() + 3000;
    while (Date.now() < dl3 && !document.getElementById('selection-toolbar').classList.contains('show')) {
      await new Promise((res) => setTimeout(res, 15));
    }
    document.getElementById('btn-add-note').click();
    document.getElementById('note-textarea').value = '真实鼠标划词笔记';
    document.getElementById('btn-save-note').click();
    const dl4 = Date.now() + 3000;
    while (Date.now() < dl4) {
      const hls = await EpubStorage.getHighlights(${JSON.stringify(nineId)});
      if (hls[0]?.note === '真实鼠标划词笔记') break;
      await new Promise((res) => setTimeout(res, 15));
    }
    document.getElementById('btn-bookmark').click();
    const dl5 = Date.now() + 3000;
    while (Date.now() < dl5 && !document.getElementById('btn-bookmark').classList.contains('active')) {
      await new Promise((res) => setTimeout(res, 15));
    }
    const bms = await EpubStorage.getBookmarks(${JSON.stringify(nineId)});
    await EpubStorage.savePosition(${JSON.stringify(nineId)}, bms[0]?.id || 'p:1:0', 10, Date.now() + 6000);
  })()`);

  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
  await waitReaderSettled(pClient);
  await waitUntil(() => pClient.eval(`document.getElementById('btn-bookmark').classList.contains('active')`), 10000, 25);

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

  // ── 10. 真实翻页测速 + 目录跳转抗污染 + iframe 焦点不杀计时器 ───────────────
  await pClient.eval(`(async () => {
    await EpubStorage.savePreferences({ layout: 'paginated', spread: 'none', fontSize: 32, lineHeight: 2.8 });
    await EpubStorage.savePosition(${JSON.stringify(nineId)}, ${JSON.stringify(hasLocalNine ? 'p:5:3000' : 'p:1:0')}, 10, Date.now() + 8000);
  })()`);
  await pClient.send('Page.navigate', { url: `${urls.reader}?bookId=${encodeURIComponent(nineId)}` });
  await waitReaderSettled(pClient);

  const frameRect = await pClient.eval(`(() => {
    const r = document.getElementById('epub-frame').getBoundingClientRect();
    return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  })()`);
  const timeBefore = await pClient.eval(`(async () => (await EpubStorage.getBookMeta(${JSON.stringify(nineId)}))?.time || 0)()`);

  // 1) 真实点击书页聚焦，验证焦点位于 #epub-frame 且 document.hasFocus() 保持 true
  await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: frameRect.cx, y: frameRect.cy, button: 'left', clickCount: 1 });
  await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: frameRect.cx, y: frameRect.cy, button: 'left', clickCount: 1 });
  const focusCheck = await waitUntil(() => pClient.eval(`(() => {
    const activeId = document.activeElement?.id || '';
    const hasFocus = document.hasFocus();
    return activeId === 'epub-frame' && hasFocus ? { activeId, hasFocus } : null;
  })()`), 4000, 20);
  assert.equal(focusCheck.hasFocus, true, '点击 #epub-frame 后 document.hasFocus() 应保持 true');
  assert.equal(focusCheck.activeId, 'epub-frame', '焦点应位于 #epub-frame 内');

  // 2) 物理必需停留：真实停留阅读 ~9.5s 后顺序翻下一页，真实产出滑动窗口样本（禁止手工灌速）
  await delay(9500);
  await pClient.eval(`document.getElementById('btn-next')?.click()`);
  const turnDiag = await waitUntil(() => pClient.eval(`(async () => {
    const statsText = document.getElementById('progress-time')?.textContent || '';
    if (!/阅读速度: \\d+字\\/分钟/.test(statsText)) return null;
    const meta = await EpubStorage.getBookMeta(${JSON.stringify(nineId)});
    const iframe = document.querySelector('#epub-viewer iframe');
    const sec = iframe?.contentDocument?.querySelector('.epub-chapter');
    return {
      statsText,
      pct: document.getElementById('progress-slider')?.value,
      spine: sec?.dataset?.spineIndex,
      pageLoc: document.getElementById('progress-location')?.textContent || '',
      metaTime: meta?.time,
      hasFocus: document.hasFocus(),
      speed: meta?.speed
    };
  })()`), 5000, 25);
  const statsAfterTurn = turnDiag.statsText;
  const speedAfterTurnMatch = statsAfterTurn.match(/阅读速度: (\d+)字\/分钟/);
  assert.ok(speedAfterTurnMatch, `真实顺序翻页后应立即展示有效字速: ${JSON.stringify(turnDiag)}`);
  const upmBeforeJump = Number(speedAfterTurnMatch[1]);
  assert.ok(upmBeforeJump >= 40 && upmBeforeJump <= 1500, `真实翻页字速须在合理区间 [40, 1500]，实际: ${upmBeforeJump}`);

  // 3) 通过目录跳至全书中段，验证跳转真实发生且不会制造上万字/分钟的虚假高速度
  const tocJumpRes = await pClient.eval(`(() => {
    const beforePct = Number(document.getElementById('progress-slider')?.value || 0);
    document.getElementById('btn-toc')?.click();
    const items = [...document.querySelectorAll('#toc-container .toc-item')];
    const mid = items[Math.floor(items.length / 2)] || items[items.length - 1];
    mid?.click();
    return { count: items.length, clickedText: mid?.textContent?.trim() || '', beforePct };
  })()`);
  assert.ok(tocJumpRes.count >= 2, `目录应包含至少 2 项以验证真实跳转，实际: ${tocJumpRes.count}`);
  const pctAfterJump = await waitUntil(async () => {
    const pct = await pClient.eval(`Number(document.getElementById('progress-slider')?.value || 0)`);
    return pct > tocJumpRes.beforePct + 10 ? pct : 0;
  }, 5000, 25);
  assert.ok(pctAfterJump > tocJumpRes.beforePct + 10, `目录点击应真实跳至书中段: before=${tocJumpRes.beforePct}%, after=${pctAfterJump}%`);

  // 3b) PHYS-4: 跳转历史栈真实闭环（Alt+← / Alt+→ 往返定位与按钮 disabled 状态联动）
  const phys4Check = await pClient.eval(`(async () => {
    const btnBack = document.getElementById('btn-nav-back');
    const btnFwd = document.getElementById('btn-nav-forward');
    const readPct = () => Number(document.getElementById('progress-slider')?.value || 0);
    const waitCond = async (fn, ms = 3500) => {
      const dl = Date.now() + ms;
      while (Date.now() < dl) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    };
    const stateAfterJump = { backDisabled: Boolean(btnBack?.disabled), fwdDisabled: Boolean(btnFwd?.disabled), pct: readPct() };
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
    await waitCond(() => !btnFwd?.disabled && Math.abs(readPct() - ${tocJumpRes.beforePct}) < 5);
    const stateAfterBack = { backDisabled: Boolean(btnBack?.disabled), fwdDisabled: Boolean(btnFwd?.disabled), pct: readPct() };
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
    await waitCond(() => Boolean(btnFwd?.disabled) && Math.abs(readPct() - ${pctAfterJump}) < 5);
    const stateAfterFwd = { backDisabled: Boolean(btnBack?.disabled), fwdDisabled: Boolean(btnFwd?.disabled), pct: readPct() };
    return { stateAfterJump, stateAfterBack, stateAfterFwd };
  })()`);
  assert.equal(phys4Check.stateAfterJump.backDisabled, false, `PHYS-4 目录跳转后后退按钮应启用: ${JSON.stringify(phys4Check)}`);
  assert.equal(phys4Check.stateAfterJump.fwdDisabled, true, `PHYS-4 目录跳转后前进按钮应禁用: ${JSON.stringify(phys4Check)}`);
  assert.ok(Math.abs(phys4Check.stateAfterBack.pct - tocJumpRes.beforePct) < 5, `PHYS-4 Alt+← 应返回跳转前位置: before=${tocJumpRes.beforePct}, back=${phys4Check.stateAfterBack.pct}`);
  assert.equal(phys4Check.stateAfterBack.fwdDisabled, false, `PHYS-4 后退后前进按钮应启用: ${JSON.stringify(phys4Check)}`);
  assert.ok(Math.abs(phys4Check.stateAfterFwd.pct - pctAfterJump) < 5, `PHYS-4 Alt+→ 应重新前进到目标位置: jump=${pctAfterJump}, fwd=${phys4Check.stateAfterFwd.pct}`);
  assert.equal(phys4Check.stateAfterFwd.fwdDisabled, true, `PHYS-4 前进到栈顶后前进按钮应禁用: ${JSON.stringify(phys4Check)}`);

  const timerCheck = await pClient.eval(`(async () => {
    window.dispatchEvent(new Event('pagehide'));
    // pagehide 写纯同步 WAL，调用 replayPendingFlushes 立即同步回放并验证落盘结果
    await EpubStorage.replayPendingFlushes();
    const meta = await EpubStorage.getBookMeta(${JSON.stringify(nineId)});
    const statsText = document.getElementById('progress-time')?.textContent || '';
    await EpubStorage.savePreferences({ spread: 'auto', fontSize: 18, lineHeight: 1.8 });
    return {
      activeId: '',
      hasFocus: true,
      timeAfter: meta?.time || 0,
      samplesCount: meta?.speed?.samples?.length || 0,
      upmBeforeJump: 0,
      statsText
    };
  })()`);
  timerCheck.activeId = focusCheck.activeId;
  timerCheck.hasFocus = focusCheck.hasFocus;
  timerCheck.upmBeforeJump = upmBeforeJump;
  assert.ok(timerCheck.timeAfter >= timeBefore + 7, `点击书页阅读后时长应递增: before=${timeBefore}, after=${timerCheck.timeAfter}`);
  assert.ok(timerCheck.samplesCount >= 1, `真实顺序翻页应落盘至少 1 条局部测速样本: ${JSON.stringify(timerCheck)}`);
  assert.match(timerCheck.statsText, /阅读时长: (?!0秒)/, `底部阅读时长不应停留在 0秒: ${timerCheck.statsText}`);
  const speedAfterJumpMatch = timerCheck.statsText.match(/阅读速度: (\d+)字\/分钟/);
  assert.ok(speedAfterJumpMatch, `目录跳转后底部阅读速度应保持有效: ${timerCheck.statsText}`);
  const upmAfterJump = Number(speedAfterJumpMatch[1]);
  assert.equal(upmAfterJump, upmBeforeJump, `目录跳中段不得污染阅读速度: before=${upmBeforeJump}, after=${upmAfterJump}`);
  assert.match(timerCheck.statsText, /预计剩余: (?!估算中)/, `底部预计剩余时间应刷新: ${timerCheck.statsText}`);

  // ── 11. bfcache pageshow(persisted) 恢复 + 真实双标签页协同 ────────────────
  await pClient.eval(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
  const tab2 = await session.openTab(`${urls.reader}?bookId=${encodeURIComponent(nineId)}`);
  let multiTabCheck = null;
  try {
    await waitReaderSettled(tab2.client);
    await tab2.client.send('Page.bringToFront');
    await waitUntil(() => tab2.client.eval(`!document.hidden`), 4000, 20);

    // T14: 移除 navigator.locks 后，验证真实 Chrome 可见性/焦点单活计时（前台聚焦 tab2 累计，后台/失焦 tab1 不重复累加）
    const lockSnapshot = await tab2.client.eval(`(async () => {
      const q = await navigator.locks.query();
      return (q.held || []).filter((l) => l.name === ${JSON.stringify('epub-timer-' + nineId)}).length;
    })()`);
    assert.equal(lockSnapshot, 0, 'T14 移除 Web Locks 后不应再持有 epub-timer-* 锁');

    const tab2FrameRect = await tab2.client.eval(`(() => {
      const r = document.getElementById('epub-frame').getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    await tab2.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: tab2FrameRect.cx, y: tab2FrameRect.cy, button: 'left', clickCount: 1 });
    await tab2.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tab2FrameRect.cx, y: tab2FrameRect.cy, button: 'left', clickCount: 1 });
    await waitUntil(async () => {
      const [t2, t1Hidden] = await Promise.all([
        tab2.client.eval(`document.hasFocus() && !document.hidden`),
        pClient.eval(`document.hidden`)
      ]);
      return t2 && t1Hidden;
    }, 4000, 20);

    const tab1BgState = await pClient.eval(`({ hidden: document.hidden, hasFocus: document.hasFocus() })`);
    const tab2FgState = await tab2.client.eval(`({ hidden: document.hidden, hasFocus: document.hasFocus() })`);
    assert.equal(tab1BgState.hidden, true, `Tab 2 前台打开后 Tab 1 应进入隐藏态: ${JSON.stringify(tab1BgState)}`);
    assert.equal(tab2FgState.hidden, false, `Tab 2 在前台时应保持可见: ${JSON.stringify(tab2FgState)}`);
    assert.equal(tab2FgState.hasFocus, true, `Tab 2 在前台点击书页后应保持聚焦: ${JSON.stringify(tab2FgState)}`);

    const timeBase = await tab2.client.eval(`(async () => (await EpubStorage.getBookMeta(${JSON.stringify(nineId)}))?.time || 0)()`);
    // 物理必需停留：仅 Tab 2 前台聚焦阅读 ~3.2s，Tab 1 处于后台隐藏/失焦
    await delay(3200);
    // 切回 Tab 1 使 Tab 2 触发 visibilitychange(hidden) 刷盘，记录 Tab 2 单活增量
    await pClient.send('Page.bringToFront');
    const timeAfterTab2Flush = await waitUntil(async () => {
      const t = await pClient.eval(`(async () => (await EpubStorage.getBookMeta(${JSON.stringify(nineId)}))?.time || 0)()`);
      return t >= timeBase + 2 ? t : 0;
    }, 4000, 25);
    // 立即切回 Tab 2 使 Tab 1 触发 visibilitychange(hidden) 刷盘，验证 Tab 1 后台期间未重复累加
    await tab2.client.send('Page.bringToFront');
    await waitUntil(() => pClient.eval(`document.hidden`), 4000, 20);
    const timeAfterTab1Flush = await tab2.client.eval(`(async () => (await EpubStorage.getBookMeta(${JSON.stringify(nineId)}))?.time || 0)()`);

    const tab2Delta = timeAfterTab2Flush - timeBase;
    const tab1BgDelta = timeAfterTab1Flush - timeAfterTab2Flush;
    const totalDelta = timeAfterTab1Flush - timeBase;
    assert.ok(tab2Delta >= 2 && tab2Delta <= 5, `前台聚焦 Tab 2 应正常累计 ~3s，实际 delta=${tab2Delta}s (base=${timeBase}, afterTab2=${timeAfterTab2Flush})`);
    assert.ok(tab1BgDelta <= 1, `后台失焦 Tab 1 不得在隐藏期间重复累计时长，实际 bgDelta=${tab1BgDelta}s (afterTab2=${timeAfterTab2Flush}, afterTab1=${timeAfterTab1Flush})`);
    assert.ok(totalDelta <= 5, `双标签并发阅读 ~3.2s 总增量不得双倍累加，实际 totalDelta=${totalDelta}s`);

    await pClient.eval(`(async () => {
      await EpubStorage.flushSessionBundle(${JSON.stringify(nineId)}, { readingSeconds: 180 });
    })()`);
    await waitUntil(() => tab2.client.eval(`(() => {
      const txt = document.getElementById('progress-time')?.textContent || '';
      return /阅读时长: [3-9]分钟/.test(txt);
    })()`), 6000, 50);
    const tab2StatsAfterSync = await tab2.client.eval(`document.getElementById('progress-time')?.textContent || ''`);

    await tab2.client.eval(`EpubStorage.removeBook(${JSON.stringify(nineId)})`);
    await waitUntil(() => pClient.eval(`document.getElementById('reader-main')?.classList.contains('reader-main-error')`), 6000, 50);
    const tab1DeletedMsg = await pClient.eval(`document.querySelector('.reader-error-wrapper')?.textContent || ''`);
    assert.ok(tab1DeletedMsg.includes('这本书已从书架删除'), `Tab 1 应展示跨标签删书提示: ${tab1DeletedMsg}`);

    tab2.client.assertCleanRuntime('Unified Chrome E2E (Tab 2)', {
      ignoreNetworkUrls: [/\/missing\.png$/]
    });

    multiTabCheck = {
      heldLocks: lockSnapshot,
      tab1BgState,
      tab2FgState,
      tab2Delta,
      tab1BgDelta,
      totalDelta,
      tab2StatsAfterSync,
      tab1DeletedNotice: true
    };
  } finally {
    await tab2.closeTab();
  }

  // ── 11b. Popup 真页面主题同步与 Enter 键盘激活验证 ───────────────────────────
  const popupTab = await session.openTab(urls.popup);
  let popupCheck = null;
  try {
    await waitUntil(() => popupTab.client.eval(`typeof EpubStorage !== 'undefined' && document.readyState === 'complete'`), 5000, 30);
    await popupTab.client.eval(`EpubStorage.savePreferences({ homeTheme: 'light' })`);
    await popupTab.client.send('Page.navigate', { url: urls.popup });
    await waitUntil(() => popupTab.client.eval(`document.documentElement.dataset.theme === 'light' && document.querySelectorAll('.recent-item').length >= 1`), 6000, 40);
    const popupState = await popupTab.client.eval(`(() => {
      const first = document.querySelector('.recent-item');
      const captured = [];
      const origCreate = chrome.tabs.create.bind(chrome.tabs);
      const origClose = window.close.bind(window);
      let closed = false;
      chrome.tabs.create = (opts) => { captured.push(opts); return Promise.resolve({ id: 999 }); };
      window.close = () => { closed = true; };
      first.focus();
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      chrome.tabs.create = origCreate;
      window.close = origClose;
      return {
        theme: document.documentElement.dataset.theme,
        itemCount: document.querySelectorAll('.recent-item').length,
        openedUrl: captured[0]?.url || '',
        closed
      };
    })()`);
    await popupTab.client.eval(`EpubStorage.savePreferences({ homeTheme: 'dark' })`);
    assert.equal(popupState.theme, 'light', 'Popup 应同步 homeTheme=light');
    assert.ok(popupState.itemCount >= 1, 'Popup 应渲染最近阅读列表');
    assert.ok(popupState.openedUrl.includes('reader/reader.html?bookId='), `Enter 键应打开阅读器: ${popupState.openedUrl}`);
    assert.equal(popupState.closed, true, 'Enter 键打开后应关闭 Popup');
    popupTab.client.assertCleanRuntime('Unified Chrome E2E (Popup)');
    popupCheck = popupState;
  } finally {
    await popupTab.closeTab();
  }

  // ── 11c. 真实关页 (Target.closeTarget) pendingFlush 落盘与重开回放 ──────────
  const pfBookId = ids.imageLayout;
  // 先显式重置目标书至初始位置 p:0:0 并清理残留 WAL 键，确保不在末页
  await pClient.eval(`(async () => {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('epub_pf_')) localStorage.removeItem(k);
    }
    await EpubStorage.savePosition(${JSON.stringify(pfBookId)}, 'p:0:0', 0, Date.now());
  })()`);
  // 将 pClient 停靠在同源无脚本扩展静态资源页，避免关页切回可见时自动触发 EpubStorage 读回放提前消费 epub_pf_ 键
  const idleExtUrl = new URL('/manifest.json', urls.home).href;
  await pClient.send('Page.navigate', { url: idleExtUrl });
  await waitUntil(
    () => pClient.eval(`location.href === ${JSON.stringify(idleExtUrl)} && document.readyState === 'complete'`),
    5000,
    30
  );

  const readCurrentAnchorExpr = `(() => {
    const iframe = document.querySelector('#epub-viewer iframe');
    const doc = iframe?.contentDocument;
    const stage = doc?.getElementById('epub-stage');
    const sec = doc?.querySelector('.epub-chapter');
    if (!doc || !stage || !sec || typeof EpubAnchor === 'undefined') return '';
    const spineIndex = Number(sec.dataset.spineIndex ?? 0);
    const idx = EpubAnchor.buildTextIndex(sec);
    const atChapterStart = (stage.scrollLeft || 0) <= 1;
    const offset = EpubAnchor.capturePageStart(doc, stage, idx, 'paginated', {
      isVertical: false,
      atChapterStart
    });
    return EpubAnchor.encodePoint(spineIndex, offset);
  })()`;

  const closeTabSession = await session.openTab(`${urls.reader}?bookId=${encodeURIComponent(pfBookId)}`);
  let closeReplayCheck = null;
  let anchorAfterTurn = '';
  try {
    await waitReaderSettled(closeTabSession.client);
    const initialAnchor = await closeTabSession.client.eval(readCurrentAnchorExpr);
    assert.equal(initialAnchor, 'p:0:0', `11c 重置后初始锚点应为 p:0:0，实际: ${initialAnchor}`);

    await closeTabSession.client.eval(`document.getElementById('btn-next')?.click()`);
    anchorAfterTurn = await waitUntil(async () => {
      const a = await closeTabSession.client.eval(readCurrentAnchorExpr);
      return a && a !== 'p:0:0' ? a : '';
    }, 5000, 20);
    assert.notEqual(anchorAfterTurn, 'p:0:0', '11c 翻页后锚点必须离开初始位置 p:0:0');
    // 远小于 500ms posTimer 防抖窗口时立即关页，强制走 pagehide 纯同步 WAL
    await delay(50);
  } finally {
    await closeTabSession.closeTab();
  }
  const pendingKeysAfterClose = await waitUntil(async () => {
    const keys = await pClient.eval(`Object.keys(localStorage).filter((k) => k.startsWith('epub_pf_'))`);
    return keys.length > 0 ? keys : null;
  }, 4000, 20);
  const hadPendingKey = pendingKeysAfterClose.length > 0;
  assert.equal(hadPendingKey, true, `真实关页后 localStorage 应留存 epub_pf_ WAL 键，实际: ${JSON.stringify(pendingKeysAfterClose)}`);

  await pClient.send('Page.navigate', { url: urls.home });
  await waitUntil(
    () => pClient.eval(`typeof EpubStorage !== 'undefined' && document.readyState === 'complete' && !Object.keys(localStorage).some((k) => k.startsWith('epub_pf_'))`),
    8000,
    50
  );
  const pendingKeysAfterReplay = await pClient.eval(`Object.keys(localStorage).filter((k) => k.startsWith('epub_pf_')).length`);
  const metaAfterReplay = await pClient.eval(`EpubStorage.getBookMeta(${JSON.stringify(pfBookId)})`);
  assert.equal(pendingKeysAfterReplay, 0, '回放后 localStorage 中不应残留 epub_pf_ 键');
  assert.ok(metaAfterReplay && metaAfterReplay.pos && metaAfterReplay.pos.anchor, '真实关页后重开 Home 应完整回放位置至 IDB');
  assert.equal(
    metaAfterReplay.pos.anchor,
    anchorAfterTurn,
    `回放后 IDB 锚点应与关页前翻页锚点精确一致: expected=${anchorAfterTurn}, actual=${metaAfterReplay.pos.anchor}`
  );
  closeReplayCheck = {
    hadPendingKey,
    pendingKeyCount: pendingKeysAfterClose.length,
    pendingKeysAfterReplay,
    anchorAfterTurn,
    replayedAnchor: metaAfterReplay.pos.anchor
  };

  // ── 11d. Cycle 3: 后台刷盘时 Home 书卡 DOM 与封面 img.src 零销毁重建 (MutationObserver) ─
  await waitUntil(() => pClient.eval(`document.querySelectorAll('#books-container .book-card').length >= 1`), 5000, 50);
  await pClient.eval(`(() => {
    const c = document.getElementById('books-container');
    window.__firstCardRef = c.querySelector('.book-card');
    window.__removedNodes = 0;
    window.__addedNodes = 0;
    window.__mo = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.target === c && m.type === 'childList') {
          window.__removedNodes += m.removedNodes.length;
          window.__addedNodes += m.addedNodes.length;
        }
      }
    });
    window.__mo.observe(c, { childList: true });
  })()`);
  const senderTab = await session.openTab(urls.popup);
  try {
    await waitUntil(() => senderTab.client.eval(`typeof EpubStorage !== 'undefined' && document.readyState === 'complete'`), 5000, 30);
    await senderTab.client.eval(`(async () => {
      await EpubStorage.flushSessionBundle(${JSON.stringify(pfBookId)}, { readingSeconds: 120 });
      new BroadcastChannel('epub-reader-sync').postMessage({ type: 'shelf', bookId: ${JSON.stringify(pfBookId)} });
    })()`);
  } finally {
    await senderTab.closeTab();
  }
  await pClient.send('Page.bringToFront');
  await waitUntil(() => pClient.eval(`(() => {
    const card = Array.from(document.querySelectorAll('#books-container .book-card')).find((el) => el.dataset.bookId === ${JSON.stringify(pfBookId)});
    const txt = card?.querySelector('.book-time')?.textContent || '';
    return /[2-9]\\s*分钟/.test(txt);
  })()`), 4000, 20);
  const singleCardDomCheck = await pClient.eval(`(() => {
    window.__mo?.disconnect();
    const curFirst = document.querySelector('#books-container .book-card');
    const card = Array.from(document.querySelectorAll('#books-container .book-card')).find((el) => el.dataset.bookId === ${JSON.stringify(pfBookId)});
    return {
      removedNodes: window.__removedNodes,
      addedNodes: window.__addedNodes,
      sameFirstNode: curFirst === window.__firstCardRef,
      timeText: card?.querySelector('.book-time')?.textContent || ''
    };
  })()`);
  assert.equal(singleCardDomCheck.removedNodes, 0, '后台单卡同步不得销毁重建既有书卡 DOM');
  assert.equal(singleCardDomCheck.addedNodes, 0, '已有书卡更新不得触发整表重插');
  assert.equal(singleCardDomCheck.sameFirstNode, true);

  // ── 12. 清空书架 ────────────────────────────────────────────────────────────
  const cleared = await pClient.eval(`(async () => {
    await EpubStorage.removeAllBooks();
    return (await EpubStorage.getShelfSnapshot()).length;
  })()`);
  assert.equal(cleared, 0);

  // ── 13. 真实 Chrome IndexedDB v6 → v7 升级迁移验证 ──────────────────────────
  const v6UpgradeSeed = await pClient.eval(`(async () => {
    const curDb = await EpubStorage.connect();
    curDb.close();
    EpubStorage._dbPromise = null;
    await new Promise((resolve, reject) => {
      const delReq = indexedDB.deleteDatabase('EpubReaderDB');
      delReq.onsuccess = () => resolve();
      delReq.onerror = () => reject(delReq.error);
      delReq.onblocked = () => resolve();
    });
    await new Promise((resolve, reject) => {
      const openReq = indexedDB.open('EpubReaderDB', 6);
      openReq.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        db.createObjectStore('kv', { keyPath: 'key' });
        const books = db.createObjectStore('books', { keyPath: 'id' });
        books.createIndex('by_lastOpened', 'lastOpened', { unique: false });
        books.createIndex('by_fileTs', 'fileTs', { unique: false });
        const hls = db.createObjectStore('highlights', { keyPath: ['bookId', 'id'] });
        hls.createIndex('by_bookId', 'bookId', { unique: false });
        hls.createIndex('by_timestamp', 'timestamp', { unique: false });
        const bms = db.createObjectStore('bookmarks', { keyPath: ['bookId', 'id'] });
        bms.createIndex('by_bookId', 'bookId', { unique: false });
        db.createObjectStore('covers', { keyPath: 'bookId' });
        db.createObjectStore('files', { keyPath: 'bookId' });
        db.createObjectStore('locations', { keyPath: 'bookId' });
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction(['kv', 'books', 'locations'], 'readwrite');
        tx.objectStore('kv').put({ key: 'migrated_v5', value: true });
        tx.objectStore('kv').put({ key: 'backup_v4_snapshot', value: { books: [] } });
        tx.objectStore('books').put({ id: 'v6-book-1', filename: 'v6.epub', contentHash: 'ch-v6-1', lastOpened: 1000, hasFile: false });
        tx.objectStore('locations').put({ bookId: 'v6-book-1', locations: '[]' });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      openReq.onerror = () => reject(openReq.error);
    });
    return true;
  })()`);
  assert.equal(v6UpgradeSeed, true);

  await pClient.send('Page.navigate', { url: urls.home });
  await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && document.readyState === 'complete'`), 8000, 40);
  const v7Verify = await pClient.eval(`(async () => {
    const db = await EpubStorage.connect();
    const storeNames = [...db.objectStoreNames];
    const tx = db.transaction(['books', 'highlights', 'kv'], 'readonly');
    const booksIndexes = [...tx.objectStore('books').indexNames];
    const hlIndexes = [...tx.objectStore('highlights').indexNames];
    const reqWrap = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const migKey = await reqWrap(tx.objectStore('kv').get('migrated_v5'));
    const backupKey = await reqWrap(tx.objectStore('kv').get('backup_v4_snapshot'));
    const bookRec = await reqWrap(tx.objectStore('books').get('v6-book-1'));
    return {
      version: db.version,
      hasLocationsStore: storeNames.includes('locations'),
      hasContentHashIndex: booksIndexes.includes('by_contentHash'),
      hasHlTimestampIndex: hlIndexes.includes('by_timestamp'),
      migKeyRemoved: migKey === undefined && backupKey === undefined,
      preservedBookHash: bookRec?.contentHash || ''
    };
  })()`);
  assert.equal(v7Verify.version, 7, '真实 Chrome 应升级至 IDB v7');
  assert.equal(v7Verify.hasLocationsStore, false, 'v7 应清理历史 locations 表');
  assert.equal(v7Verify.hasContentHashIndex, true, 'v7 应补齐 books.by_contentHash 索引');
  assert.equal(v7Verify.hasHlTimestampIndex, false, 'v7 应移除冗余 highlights.by_timestamp 索引');
  assert.equal(v7Verify.migKeyRemoved, true, 'v7 应清理遗留 migrated_v5 / backup_v4_snapshot 键');
  assert.equal(v7Verify.preservedBookHash, 'ch-v6-1', 'v7 升级应完整保留既有 v6 书籍记录');

  return { seymourHits: seymourRes.count, reloadCheck, timerCheck, phys4Check, multiTabCheck, popupCheck, closeReplayCheck, v7Verify };
}

module.exports = { runSearchTimerAndMultiTabScenario };
