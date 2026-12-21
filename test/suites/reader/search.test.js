'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createFakeClock, flushAsync } = require('../../helpers/browser_env');
const { createSearchHarness, createMockRenderer } = require('../../helpers/reader_mocks');

test.describe('Search 全文搜索模块', () => {
  test.it('init 重复调用不叠加顶层监听，unmount 后重新 mount 仍可响应 F 键', () => {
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

    document.dispatchEvent('keydown', { key: 'f', target: document.body });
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
      async ensureMetricsAndCorpus() {
        await new Promise((r) => { resolveLoad = r; });
        return { corpus: [] };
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
      async ensureMetricsAndCorpus() {
        await new Promise((r) => { resolveOldLoad = r; });
        return { corpus: [{ spineIndex: 0, href: 'old.xhtml', text: '旧书关键词', lower: '旧书关键词' }] };
      }
    };
    const newBook = { async ensureMetricsAndCorpus() { return { corpus: [] }; } };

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
    Search.setBook({
      async ensureMetricsAndCorpus() {
        return {
          corpus: [
            { spineIndex: 0, href: 'c1.xhtml', text: '第一处关键词在这里', lower: '第一处关键词在这里' },
            { spineIndex: 1, href: 'c2.xhtml', text: '第二处关键词在这里', lower: '第二处关键词在这里' }
          ]
        };
      }
    }, createMockRenderer());
    await Search.doSearch('关键词');
    assert.equal(document.getElementById('search-results-list').children.length, 2);
    assert.match(document.getElementById('search-status').textContent, /共找到 2 个结果/);

    Search.setBook({
      async ensureMetricsAndCorpus() {
        return { corpus: [{ spineIndex: 0, href: 'c1.xhtml', text: longLine, lower: longLine }] };
      }
    }, createMockRenderer());
    await Search.doSearch('关键词');
    assert.equal(document.getElementById('search-results-list').children.length, 1000);
    assert.match(document.getElementById('search-status').textContent, /仅显示前 1000 条/);

    Search.setBook({
      async ensureMetricsAndCorpus() {
        return {
          corpus: [{
            spineIndex: 0,
            href: 'c1.xhtml',
            text: 'Version 1.5 with C++ [1] (foo)*? support',
            lower: 'version 1.5 with c++ [1] (foo)*? support'
          }]
        };
      }
    }, createMockRenderer());
    await Search.doSearch('C++ [1] (foo)*?');
    const mark = document.getElementById('search-results-list').querySelector('mark.search-highlight');
    assert.ok(mark);
    assert.equal(mark.textContent, 'C++ [1] (foo)*?');

    // 搜索 '.' 不得把摘要人工拼接的省略号 '...' 包进 <mark>
    Search.setBook({
      async ensureMetricsAndCorpus() {
        return {
          corpus: [{ spineIndex: 0, href: 'c0.xhtml', text: 'A'.repeat(120) + 'hello.world' + 'B'.repeat(120), lower: ('A'.repeat(120) + 'hello.world' + 'B'.repeat(120)).toLowerCase() }]
        };
      }
    }, createMockRenderer());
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
      Search.setBook({
        async ensureMetricsAndCorpus() {
          return {
            corpus: [
              { spineIndex: 0, href: 'c0.xhtml', text: 'hit 0', lower: 'hit 0' },
              { spineIndex: 1, href: 'c1.xhtml', text: 'hit 1', lower: 'hit 1' },
              { spineIndex: 2, href: 'c2.xhtml', text: 'hit 2', lower: 'hit 2' }
            ]
          };
        }
      }, createMockRenderer());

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

  test.it('点击搜索结果传结构化 occurrenceIndex，NBSP 归一化、关闭保留高亮、清空输入移除高亮', async () => {
    const navigatedTargets = [];
    const searchSlotCalls = [];
    const { Search, document } = createSearchHarness({
      ReaderRuntime: {
        findTocItem: () => ({ label: '第一章 起源' }),
        getTocItemLabel: (it) => it?.label || '',
        safeNavigate: async (nav, _r, target) => nav(target)
      }
    });
    const renderer = createMockRenderer();
    renderer.setSearchHighlight = (val) => searchSlotCalls.push(val);

    Search.init();
    const longPrefix = 'A'.repeat(200);
    Search.mount({
      book: {
        toc: [{ href: 'ch1.xhtml', label: '第一章 起源' }],
        async ensureMetricsAndCorpus() {
          return {
            corpus: [
              { spineIndex: 0, href: 'ch1.xhtml', text: 'hello\u00a0world ' + longPrefix, lower: 'hello\u00a0world ' + longPrefix.toLowerCase() },
              { spineIndex: 1, href: 'ch2.xhtml', text: '第二章 hello world 和第二个 hello world', lower: '第二章 hello world 和第二个 hello world' }
            ]
          };
        }
      },
      renderer,
      navigate: async (t) => navigatedTargets.push(t)
    });

    await Search.doSearch('hello world');
    const items = document.getElementById('search-results-list').querySelectorAll('.search-result-item');
    assert.equal(items.length, 3);
    assert.equal(items[0].querySelector('.search-result-chapter')?.textContent, '第一章 起源');
    assert.equal(items[0].querySelector('.search-result-text')?.textContent.startsWith('...'), false);
    assert.ok(items[0].querySelector('mark.search-highlight'));

    items[2].dispatch('click');
    await flushAsync();
    assert.equal(navigatedTargets.length, 1);
    assert.equal(navigatedTargets[0].spineIndex, 1);
    assert.equal(navigatedTargets[0].searchQuery, 'hello world');
    assert.equal(navigatedTargets[0].occurrenceIndex, 1);

    Search.closePanel();
    assert.equal(searchSlotCalls.includes(null), false, '关闭面板时应保留正文 search-hit 高亮');

    document.getElementById('search-input').value = '';
    document.getElementById('search-input').dispatch('input');
    assert.equal(searchSlotCalls.at(-1), null, '清空搜索输入时应清除 search-hit');
  });

  test.it('空白输入短路不扫描语料，语料异常降级显示“搜索出错”且恢复可用', async () => {
    const { Search, document } = createSearchHarness();
    Search.init();
    let corpusCalls = 0;
    let shouldFail = true;
    Search.setBook({
      async ensureMetricsAndCorpus() {
        corpusCalls++;
        if (shouldFail) throw new Error('corrupted corpus');
        return { corpus: [{ spineIndex: 0, href: 'ch1.xhtml', text: 'found keyword', lower: 'found keyword' }] };
      }
    }, createMockRenderer());

    await Search.doSearch('   ');
    assert.equal(corpusCalls, 0);

    await Search.doSearch('keyword');
    assert.equal(document.getElementById('search-status').textContent, '搜索出错');
    assert.equal(document.getElementById('btn-do-search').disabled, false);

    shouldFail = false;
    await Search.doSearch('keyword');
    assert.match(document.getElementById('search-status').textContent, /1/);
  });

  test.it('<dialog open> 打开期间拦截 F 键，关闭后恢复', () => {
    const { Search, document } = createSearchHarness();
    let openDialog = { tagName: 'DIALOG' };
    document.querySelector = (sel) => (String(sel) === 'dialog[open]' ? openDialog : null);
    Search.init();
    Search.mount({ book: { spine: [] }, renderer: createMockRenderer() });

    document.dispatchEvent('keydown', { key: 'f', target: document.body });
    assert.equal(document.getElementById('search-panel').classList.contains('open'), false);

    openDialog = null;
    document.dispatchEvent('keydown', { key: 'f', target: document.body });
    assert.equal(document.getElementById('search-panel').classList.contains('open'), true);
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
      const book = {
        spine: [{ href: 'c1.xhtml' }, { href: 'c2.xhtml' }],
        toc: [],
        ensureMetricsAndCorpus: async () => ({
          corpus: [
            { spineIndex: 0, href: 'c1.xhtml', text: 'alpha beta', lower: 'alpha beta' },
            { spineIndex: 1, href: 'c2.xhtml', text: 'alpha gamma', lower: 'alpha gamma' }
          ]
        })
      };
      Search.mount({ book, renderer: createMockRenderer() });
      await Search.doSearch('alpha');
      assert.ok(yieldCalls >= 1, '存在 scheduler.yield 时应在超过 5ms 帧预算后优先调用');
    } finally {
      global.performance = origPerf;
    }
  });


  test.it('优先逐章流式调用 getSectionPlainText 避免全书语料常驻，且取消时中止后续章节解压', async () => {
    const { Search, document } = createSearchHarness();
    const readChapters = [];
    let corpusBuildCalls = 0;
    let resolveCh1;
    const book = {
      spine: [
        { index: 0, zipPath: 'c0.xhtml' },
        { index: 1, zipPath: 'c1.xhtml' },
        { index: 2, zipPath: 'c2.xhtml' }
      ],
      toc: [],
      async getSectionPlainText(idx) {
        readChapters.push(idx);
        if (idx === 0) return '第0章 命中目标';
        if (idx === 1) {
          await new Promise((r) => { resolveCh1 = r; });
          return '第1章 命中目标';
        }
        return '第2章 命中目标';
      },
      async ensureSearchCorpus() {
        corpusBuildCalls++;
        throw new Error('should not build full corpus when getSectionPlainText exists');
      }
    };

    Search.init();
    Search.mount({ book, renderer: createMockRenderer() });
    const p = Search.doSearch('命中目标');
    await flushAsync();
    assert.equal(corpusBuildCalls, 0, '流式搜索不应触发全书 ensureSearchCorpus');
    assert.deepEqual(readChapters, [0, 1], '第 0 章应立即可见，第 1 章挂起时不应解压第 2 章');
    assert.equal(document.getElementById('search-results-list').children.length, 1);

    Search.closePanel();
    resolveCh1();
    await p;
    assert.deepEqual(readChapters, [0, 1], '关闭搜索面板后不得继续解压第 2 章');
    assert.equal(document.getElementById('search-results-list').children.length, 1);
  });
});
