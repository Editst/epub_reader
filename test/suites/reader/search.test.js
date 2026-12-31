'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createFakeClock, flushAsync, withMutedConsole } = require('../../helpers/browser_env');
const { createSearchHarness, createMockRenderer } = require('../../helpers/reader_mocks');

function createStreamBook(chapters, extra = {}) {
  return {
    toc: extra.toc || [],
    spine: chapters.map((ch, idx) => ({
      index: Number.isInteger(ch.spineIndex) ? ch.spineIndex : idx,
      zipPath: ch.href || `c${idx}.xhtml`,
      href: ch.href || `c${idx}.xhtml`
    })),
    async getSectionPlainText(idx) {
      return chapters[idx]?.text || '';
    },
    ...extra
  };
}

test.describe('Search 全文搜索模块', () => {
  test.it('init 重复调用不叠加顶层监听，unmount 后重新 mount 仍可正常切换搜索抽屉', () => {
    const { Search, document } = createSearchHarness();
    const count = (el, type) => (el.listeners.get(type) || []).length;

    Search.init();
    Search.init();
    assert.equal(count(document.getElementById('btn-search'), 'click'), 1);
    assert.equal(count(document.getElementById('btn-search-close'), 'click'), 1);
    assert.equal(count(document.getElementById('btn-do-search'), 'click'), 1);
    assert.equal(count(document.getElementById('search-input'), 'keydown'), 1);

    Search.mount({ book: { toc: [], spine: [] }, renderer: createMockRenderer() });
    Search.unmount();
    Search.mount({ book: { toc: [], spine: [] }, renderer: createMockRenderer() });

    Search.togglePanel();
    assert.equal(document.getElementById('search-panel').classList.contains('open'), true);
    Search.unmount();
  });

  test.it('快速关闭面板取消延迟聚焦；关闭进行中搜索恢复按钮并清空“搜索中”状态', async () => {
    const clock = createFakeClock();
    const { Search, document } = createSearchHarness({ clock });
    let focusCount = 0;
    document.getElementById('search-input').focus = () => { focusCount++; };

    Search.init();
    let resolveLoad;
    const book = {
      spine: [{ index: 0, zipPath: 'c0.xhtml' }],
      async getSectionPlainText() {
        await new Promise((r) => { resolveLoad = r; });
        return '';
      }
    };
    Search.setBook(book, createMockRenderer());
    Search.togglePanel();
    Search.closePanel();
    await clock.flushAll();
    assert.equal(focusCount, 0, '快速关闭面板后不得再聚焦 search-input');

    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();
    assert.equal(document.getElementById('btn-do-search').disabled, true);
    assert.equal(document.getElementById('search-status').textContent, '准备搜索...');

    Search.closePanel();
    assert.equal(document.getElementById('search-status').textContent, '');
    resolveLoad();
    await flushAsync();
    assert.equal(document.getElementById('btn-do-search').disabled, false);
  });

  test.it('切书后忽略旧搜索结果并清理旧 renderer 上的 search-hit 高亮', async () => {
    const { Search, document } = createSearchHarness();
    const cleared = [];
    const oldRenderer = createMockRenderer();
    oldRenderer.setSearchHighlight = (val) => cleared.push({ owner: 'old', val });
    const newRenderer = createMockRenderer();
    newRenderer.setSearchHighlight = (val) => cleared.push({ owner: 'new', val });

    let resolveOldLoad;
    const oldBook = {
      spine: [{ index: 0, zipPath: 'old.xhtml' }],
      async getSectionPlainText() {
        await new Promise((r) => { resolveOldLoad = r; });
        return '旧书关键词';
      }
    };
    const newBook = createStreamBook([]);

    Search.init();
    Search.mount({ book: oldBook, renderer: oldRenderer, navigate: async () => {} });
    document.getElementById('search-input').value = '关键词';
    document.getElementById('btn-do-search').click();
    await Promise.resolve();
    assert.equal(document.getElementById('btn-do-search').disabled, true);

    Search.setBook(newBook, newRenderer);
    resolveOldLoad();
    await flushAsync();

    assert.equal(document.getElementById('btn-do-search').disabled, false);
    assert.equal(document.getElementById('search-results-list').children.length, 0);
    assert.equal(document.getElementById('search-status').textContent, '');
    assert.deepEqual(cleared.filter((c) => c.owner === 'old').map((c) => c.val), [null]);
  });

  test.it('增量渲染追加多章结果、单章及总上限裁剪 1000 条并安全高亮正则元字符', async () => {
    const { Search, document } = createSearchHarness();
    const longLine = Array.from({ length: 1005 }, () => '关键词').join(' ');

    Search.init();
    Search.setBook(createStreamBook([
      { spineIndex: 0, href: 'c1.xhtml', text: '第一处关键词在这里' },
      { spineIndex: 1, href: 'c2.xhtml', text: '第二处关键词在这里' }
    ]), createMockRenderer());
    await Search.doSearch('关键词');
    assert.equal(document.getElementById('search-results-list').children.length, 2);
    assert.match(document.getElementById('search-status').textContent, /共找到 2 个结果/);

    Search.setBook(createStreamBook([
      { spineIndex: 0, href: 'c1.xhtml', text: longLine }
    ]), createMockRenderer());
    await Search.doSearch('关键词');
    assert.equal(document.getElementById('search-results-list').children.length, 1000);
    assert.match(document.getElementById('search-status').textContent, /仅显示前 1000 条/);

    Search.setBook(createStreamBook([
      { spineIndex: 0, href: 'c1.xhtml', text: 'Version 1.5 with C++ [1] (foo)*? support' }
    ]), createMockRenderer());
    await Search.doSearch('C++ [1] (foo)*?');
    const mark = document.getElementById('search-results-list').querySelector('mark.search-highlight');
    assert.ok(mark);
    assert.equal(mark.textContent, 'C++ [1] (foo)*?');

    // 搜索 '.' 不得把摘要人工拼接的省略号 '...' 包进 <mark>
    Search.setBook(createStreamBook([
      { spineIndex: 0, href: 'c0.xhtml', text: 'A'.repeat(120) + 'hello.world' + 'B'.repeat(120) }
    ]), createMockRenderer());
    await Search.doSearch('.');
    const dotMarks = document.getElementById('search-results-list').querySelectorAll('mark.search-highlight');
    assert.equal(dotMarks.length, 1, '省略号 ... 不得被误高亮为搜索命中');
  });

  test.it('超过 5ms 帧预算时让步并支持关闭面板立即中断搜索', async () => {
    let nowMs = 0;
    const yields = [];
    const { Search, document } = createSearchHarness({
      clock: {
        setTimeout: (fn) => { yields.push(fn); return yields.length; },
        clearTimeout: () => {},
        setInterval: global.setInterval,
        clearInterval: global.clearInterval,
        DateNow: () => nowMs
      }
    });
    const origPerf = global.performance;
    global.performance = { now: () => nowMs };

    try {
      Search.init();
      Search.setBook(createStreamBook([
        { spineIndex: 0, href: 'c0.xhtml', text: 'hit 0' },
        { spineIndex: 1, href: 'c1.xhtml', text: 'hit 1' },
        { spineIndex: 2, href: 'c2.xhtml', text: 'hit 2' }
      ]), createMockRenderer());

      // 在执行第 2 章前将帧耗时推进到 >5ms 触发帧让步
      const origRender = document.getElementById('search-results-list').appendChild.bind(document.getElementById('search-results-list'));
      document.getElementById('search-results-list').appendChild = (node) => {
        nowMs += 6;
        return origRender(node);
      };

      const searchPromise = Search.doSearch('hit');
      await flushAsync();
      assert.ok(yields.length >= 1, '超过 5ms 帧预算应调用 setTimeout(0) 让步');
      assert.match(document.getElementById('search-status').textContent, /搜索中\.\.\./);

      // 在让步期间关闭面板中断后续章节搜索
      Search.closePanel();
      while (yields.length > 0) {
        yields.shift()();
      }
      await searchPromise;
      assert.equal(document.getElementById('search-results-list').children.length, 1, '关闭面板后应中止剩余章节');
      assert.equal(document.getElementById('search-status').textContent, '');
    } finally {
      global.performance = origPerf;
    }
  });

  test.it('点击搜索结果传结构化 occurrenceIndex 并关闭抽屉保留高亮，closePanel 清除高亮，支持 72 列折行与 İ', async () => {
    const navigatedTargets = [];
    const searchSlotCalls = [];
    const { Search, document, panelController } = createSearchHarness();
    const renderer = createMockRenderer();
    renderer.setSearchHighlight = (val) => searchSlotCalls.push(val);

    Search.init();
    const longPrefix = 'A'.repeat(200);
    Search.mount({
      book: createStreamBook([
        { spineIndex: 0, href: 'ch1.xhtml', text: 'hello\u00a0world İstanbul the\n  worst ' + longPrefix },
        { spineIndex: 1, href: 'ch2.xhtml', text: '第二章 hello world 和第二个 hello world' }
      ], { toc: [{ href: 'ch1.xhtml', label: '第一章 起源' }] }),
      renderer,
      navigate: async (t) => navigatedTargets.push(t),
      panelController
    });

    await Search.doSearch('the worst');
    const wrapItems = document.getElementById('search-results-list').querySelectorAll('.search-result-item');
    assert.equal(wrapItems.length, 1, '72 列折行 "the\\n  worst" 必须匹配 "the worst"');

    await Search.doSearch('İ');
    const turkItems = document.getElementById('search-results-list').querySelectorAll('.search-result-item');
    assert.equal(turkItems.length, 1, 'Unicode /giu 应正确匹配土耳其语 İ');

    await Search.doSearch('hello world');
    const items = document.getElementById('search-results-list').querySelectorAll('.search-result-item');
    assert.equal(items.length, 3);
    assert.equal(items[0].querySelector('.search-result-chapter')?.textContent, '第一章 起源');
    assert.equal(items[0].querySelector('.search-result-text')?.textContent.startsWith('...'), false);
    assert.ok(items[0].querySelector('mark.search-highlight'));

    Search.togglePanel();
    assert.equal(panelController.isOpen(document.getElementById('search-panel')), true);
    items[2].dispatch('click');
    await flushAsync();
    assert.equal(panelController.isOpen(document.getElementById('search-panel')), false, '点击搜索结果应关闭抽屉');
    assert.equal(navigatedTargets.length, 1);
    assert.equal(navigatedTargets[0].spineIndex, 1);
    assert.equal(navigatedTargets[0].searchQuery, 'hello world');
    assert.equal(navigatedTargets[0].occurrenceIndex, 1);

    searchSlotCalls.length = 0;
    Search.closePanel();
    assert.equal(document.getElementById('search-nav-bar').classList.contains('is-hidden'), false, 'closePanel() 应解耦保留 #search-nav-bar');
    assert.equal(searchSlotCalls.length, 0, 'closePanel() 不应清除正文 search-hit 高亮');

    Search.closeNavBar();
    assert.equal(document.getElementById('search-nav-bar').classList.contains('is-hidden'), true, 'closeNavBar() 应隐藏 #search-nav-bar');
    assert.equal(searchSlotCalls.at(-1), null, 'closeNavBar() 应清除正文 search-hit 高亮');

    // 重新选中命中后清空输入框：同步重置 _activeMatches/_activeMatchSearchId、收起浮条并清高亮
    items[0].dispatch('click');
    assert.equal(document.getElementById('search-nav-bar').classList.contains('is-hidden'), false);
    searchSlotCalls.length = 0;
    document.getElementById('search-input').value = '';
    document.getElementById('search-input').dispatch('input');
    assert.equal(document.getElementById('search-nav-bar').classList.contains('is-hidden'), true, '清空搜索输入应收起 #search-nav-bar');
    assert.equal(searchSlotCalls.at(-1), null, '清空搜索输入时应清除 search-hit');
    assert.equal(Search.nextMatch(), false, '清空搜索输入后 F3 nextMatch 应返回 false 不再跳旧结果');
    assert.equal(Search.prevMatch(), false, '清空搜索输入后 Shift+F3 prevMatch 应返回 false');
  });

  test.it('空白输入短路不扫描语料，语料异常降级显示“搜索出错”且恢复可用', async () => {
    const { Search, document } = createSearchHarness();
    Search.init();
    let corpusCalls = 0;
    let shouldFail = true;
    Search.setBook({
      spine: [{ index: 0, zipPath: 'ch1.xhtml' }],
      async getSectionPlainText() {
        corpusCalls++;
        if (shouldFail) throw new Error('corrupted chapter');
        return 'found keyword';
      }
    }, createMockRenderer());

    await Search.doSearch('   ');
    assert.equal(corpusCalls, 0);

    await withMutedConsole(async (logs) => {
      await Search.doSearch('keyword');
      assert.ok(logs.error.some((m) => /\[Search\] error/.test(m)));
    });
    assert.equal(document.getElementById('search-status').textContent, '搜索出错');
    assert.equal(document.getElementById('btn-do-search').disabled, false);

    shouldFail = false;
    await Search.doSearch('keyword');
    assert.match(document.getElementById('search-status').textContent, /1/);
  });

  test.it('帧预算让步在 5ms 阈值触发且优先调用 scheduler.yield()', async () => {
    let yieldCalls = 0;
    let fakeNow = 0;
    const origPerf = global.performance;
    global.performance = { now: () => { fakeNow += 6; return fakeNow; } };
    const { Search, window: win } = createSearchHarness({
      clock: {
        setTimeout: global.setTimeout,
        clearTimeout: global.clearTimeout,
        DateNow: () => { fakeNow += 6; return fakeNow; }
      }
    });
    win.scheduler = {
      yield: () => {
        yieldCalls++;
        return Promise.resolve();
      }
    };
    try {
      Search.init();
      const book = createStreamBook([
        { spineIndex: 0, href: 'c1.xhtml', text: 'alpha beta' },
        { spineIndex: 1, href: 'c2.xhtml', text: 'alpha gamma' }
      ]);
      Search.mount({ book, renderer: createMockRenderer() });
      await Search.doSearch('alpha');
      assert.ok(yieldCalls >= 1, '存在 scheduler.yield 时应在超过 5ms 帧预算后优先调用');
    } finally {
      global.performance = origPerf;
    }
  });


  test.it('Phase 3: 4 路并发流水线预解压按章序流式输出、取消中止后续解压，并支持浮动命中导航条', async () => {
    const { Search, document } = createSearchHarness();
    const readChapters = [];
    let resolveCh1;
    const navigated = [];
    const book = {
      spine: Array.from({ length: 6 }, (_, i) => ({ index: i, zipPath: `c${i}.xhtml` })),
      toc: [],
      async getSectionPlainText(idx) {
        readChapters.push(idx);
        if (idx === 1) {
          await new Promise((r) => { resolveCh1 = r; });
        }
        return `第${idx}章 命中目标`;
      }
    };

    Search.init();
    Search.mount({ book, renderer: createMockRenderer(), navigate: (t) => navigated.push(t) });
    const p = Search.doSearch('命中目标');
    await flushAsync();
    // 4 路并发滑动窗口：第 0 章完成后补入第 4 章维持 4 路在途，第 1 章挂起时仅渲染第 0 章且不提前解压第 5 章
    assert.deepEqual(readChapters, [0, 1, 2, 3, 4]);
    assert.equal(document.getElementById('search-results-list').children.length, 1);

    Search.closePanel();
    resolveCh1();
    await p;
    assert.deepEqual(readChapters, [0, 1, 2, 3, 4], '关闭搜索面板后不得继续预解压第 5 章');
    assert.equal(document.getElementById('search-results-list').children.length, 1);

    // 完整搜索后点击结果唤起浮动导航条，支持 nextMatch / prevMatch 循环导航与关闭
    const fastBook = createStreamBook([
      { spineIndex: 0, href: 'c0.xhtml', text: '甲 命中目标 乙' },
      { spineIndex: 1, href: 'c1.xhtml', text: '丙 命中目标 丁' }
    ]);
    Search.mount({ book: fastBook, renderer: createMockRenderer(), navigate: (t) => navigated.push(t) });
    await Search.doSearch('命中目标');
    const items = document.getElementById('search-results-list').children;
    assert.equal(items.length, 2);
    navigated.length = 0;

    items[0].click();
    const navBar = document.getElementById('search-nav-bar');
    assert.equal(navBar.classList.contains('is-hidden'), false, '选中搜索结果后应展示浮动导航条');
    assert.equal(document.getElementById('search-nav-count').textContent, '1 / 2');
    assert.equal(navigated.at(-1).spineIndex, 0);

    assert.equal(Search.nextMatch(), true);
    assert.equal(document.getElementById('search-nav-count').textContent, '2 / 2');
    assert.equal(navigated.at(-1).spineIndex, 1);

    assert.equal(Search.prevMatch(), true);
    assert.equal(document.getElementById('search-nav-count').textContent, '1 / 2');

    Search.closeNavBar();
    assert.equal(navBar.classList.contains('is-hidden'), true);
  });
});
