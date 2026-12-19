'use strict';

const assert = require('node:assert/strict');
const { delay, waitUntil, waitReaderSettled } = require('../cdp_harness');

/**
 * 场景组 3：搜索与面板互斥、重载恢复、阅读计时/速度生命周期、双标签协同与收尾清理
 */
async function runSearchTimerAndMultiTabScenario(ctx) {
  const { session, pClient, urls, ids, hasLocalNine } = ctx;
  const nineId = ids.nine;

  // ── 9. 搜索、面板互斥、<dialog open> 拦截与书签+高亮刷新恢复 ───────────────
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

  await pClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: frameRect.cx, y: frameRect.cy, button: 'left', clickCount: 1 });
  await pClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: frameRect.cx, y: frameRect.cy, button: 'left', clickCount: 1 });
  await delay(2600);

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

  // ── 11. bfcache pageshow(persisted) 恢复 + 真实双标签页协同 ────────────────
  await pClient.eval(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
  await delay(100);
  const tab2 = await session.openTab(`${urls.reader}?bookId=${encodeURIComponent(nineId)}`);
  let multiTabCheck = null;
  try {
    await waitReaderSettled(tab2.client);
    await delay(400);

    const lockSnapshot = await tab2.client.eval(`(async () => {
      const q = await navigator.locks.query();
      return (q.held || []).filter((l) => l.name === ${JSON.stringify('epub-timer-' + nineId)}).length;
    })()`);
    assert.equal(lockSnapshot, 1, '双标签同开一本书时 Web Locks 仅允许 1 个 Leader 持锁');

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
      tab2StatsAfterSync,
      tab1DeletedNotice: true
    };
  } finally {
    await tab2.closeTab();
  }

  // ── 12. 清空书架 ────────────────────────────────────────────────────────────
  const cleared = await pClient.eval(`(async () => {
    await EpubStorage.removeAllBooks();
    return (await EpubStorage.getShelfSnapshot()).length;
  })()`);
  assert.equal(cleared, 0);

  return { seymourHits: seymourRes.count, reloadCheck, timerCheck, multiTabCheck };
}

module.exports = { runSearchTimerAndMultiTabScenario };
