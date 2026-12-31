/**
 * test/suites/utils/utils.test.js
 * src/utils/utils.js 核心逻辑测试（XSS/CSS/HTML 清洗、列表与事件原语、速度/ETA 模型）。
 */
'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockDocument, withPatchedGlobals } = require('../../helpers/browser_env');

test.describe('Utils 基础工具函数与 DOM 原语', () => {
  test.it('Utils.escapeHtml: 转义 XSS/HTML 特殊字符并兼容 null/undefined/数字', () => {
    assert.equal(Utils.escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
    assert.equal(Utils.escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
    assert.equal(Utils.escapeHtml('"><script>alert(document.cookie)'), '&quot;&gt;&lt;script&gt;alert(document.cookie)');
    assert.equal(Utils.escapeHtml("'OR '1'='1"), '&#39;OR &#39;1&#39;=&#39;1');
    assert.equal(Utils.escapeHtml('&amp;'), '&amp;amp;');
    assert.equal(Utils.escapeHtml('a"b\'c<d>&e'), 'a&quot;b&#39;c&lt;d&gt;&amp;e');
    assert.equal(Utils.escapeHtml(null), '');
    assert.equal(Utils.escapeHtml(undefined), '');
    assert.equal(Utils.escapeHtml(123), '123');
    assert.equal(Utils.escapeHtml('hello'), 'hello');
  });

  test.it('Utils.formatRemoveBookConfirm 文案完整', () => {
    const removeMsg = Utils.formatRemoveBookConfirm('测试书籍');
    assert.ok(removeMsg.includes('测试书籍'));
    assert.ok(removeMsg.includes('永久删除'));
    assert.ok(removeMsg.includes('笔记标注'));
    assert.ok(removeMsg.includes('书签'));
    assert.ok(removeMsg.includes('本地文件缓存'));
    assert.ok(removeMsg.includes('不可恢复，建议先导出笔记'));
    assert.ok(Utils.formatRemoveBookConfirm().includes('未命名书籍'));
  });

  test.it('Utils.formatDate 与 formatDateTime 覆盖相对分钟/小时/天/兜底与绝对日期', () => {
    const now = Date.now();
    assert.equal(Utils.formatDate(null), '未知时间');
    assert.equal(Utils.formatDate(null, 'N/A'), 'N/A');
    assert.equal(Utils.formatDate(0), '未知时间');
    assert.equal(Utils.formatDate(-100), '未知时间');
    assert.equal(Utils.formatDate('invalid'), '未知时间');
    assert.equal(Utils.formatDate(now - 10000), '刚刚');
    assert.equal(Utils.formatDate(now - 5 * 60000), '5 分钟前');
    assert.equal(Utils.formatDate(now - 7200000), '2 小时前');
    assert.equal(Utils.formatDate(now - 3 * 86400000), '3 天前');

    const old = now - 10 * 86400000;
    assert.ok(Utils.formatDate(old).includes('-') || Utils.formatDate(old).split('/').length >= 2);
    const future = now + 86400000;
    assert.ok(Utils.formatDate(future).includes('-') || Utils.formatDate(future).split('/').length >= 2);

    const timestamp = new Date(2024, 0, 2, 3, 4).getTime();
    const expected = new Date(timestamp).toLocaleDateString('zh-CN') + ' ' +
      new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    assert.equal(Utils.formatDateTime(null), '');
    assert.equal(Utils.formatDateTime(null, '--'), '--');
    assert.equal(Utils.formatDateTime('invalid'), '');
    assert.equal(Utils.formatDateTime(timestamp), expected);
  });

  test.it('Utils.formatDuration 秒/分钟双模式格式化与极端脏输入防御', () => {
    assert.equal(Utils.formatDuration(59), '59秒');
    assert.equal(Utils.formatDuration(60), '1分钟');
    assert.equal(Utils.formatDuration(90), '1分钟');
    assert.equal(Utils.formatDuration(3660), '1小时1分');
    assert.equal(Utils.formatDuration(7200), '2小时');
    assert.equal(Utils.formatDuration(45, true), '45分钟');
    assert.equal(Utils.formatDuration(60, true), '1小时');
    assert.equal(Utils.formatDuration(90, true), '1小时30分钟');
    assert.equal(Utils.formatDuration(1.4, true), '1分钟');

    const dirtyInputs = [0, -10, -999, null, undefined, NaN, Infinity, 'not-a-number', {}, [], true, false, Symbol('test')];
    for (const input of dirtyInputs) {
      assert.equal(Utils.formatDuration(input), '0秒');
      assert.equal(Utils.formatDuration(input, true), '0分钟');
    }
  });

  test.it('Utils.isEditableTarget 识别表单/富文本并支持回退 document.activeElement', () => {
    assert.equal(Utils.isEditableTarget(null), false);
    assert.equal(Utils.isEditableTarget({ tagName: 'DIV' }), false);
    assert.equal(Utils.isEditableTarget({ tagName: 'BUTTON' }), false);
    assert.equal(Utils.isEditableTarget({ tagName: 'INPUT' }), true);
    assert.equal(Utils.isEditableTarget({ tagName: 'input' }), true);
    assert.equal(Utils.isEditableTarget({ tagName: 'TEXTAREA' }), true);
    assert.equal(Utils.isEditableTarget({ tagName: 'SELECT' }), true);
    assert.equal(Utils.isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
    assert.equal(Utils.isEditableTarget(null, { tagName: 'INPUT' }), true);

    const { document } = createMockDocument();
    document.activeElement = { tagName: 'TEXTAREA' };
    withPatchedGlobals({ document }, () => {
      assert.equal(Utils.isEditableTarget(), true);
      document.activeElement = { tagName: 'DIV' };
      assert.equal(Utils.isEditableTarget(), false);
    });
  });

  test.it('Utils.releaseElementCoverUrl 释放默认/自定义属性并在空节点安全返回', () => {
    const revoked = [];
    withPatchedGlobals({
      URL: { revokeObjectURL: (u) => revoked.push(u) }
    }, () => {
      Utils.releaseElementCoverUrl(null);
      Utils.releaseElementCoverUrl({ dataset: {} });

      const el1 = { dataset: { coverUrl: 'blob:test/1' } };
      Utils.releaseElementCoverUrl(el1);
      assert.equal(el1.dataset.coverUrl, undefined);

      const el2 = { dataset: { customUrl: 'blob:test/2' } };
      Utils.releaseElementCoverUrl(el2, 'customUrl');
      assert.equal(el2.dataset.customUrl, undefined);
      assert.deepEqual(revoked, ['blob:test/1', 'blob:test/2']);
    });
  });

  test.it('Utils.renderList 使用 DocumentFragment 批量挂载、处理空态并跳过 null 项', () => {
    const { document } = createMockDocument(['list', 'empty']);
    withPatchedGlobals({ document }, () => {
      Utils.renderList(null, [], () => null);

      const container = document.getElementById('list');
      const emptyEl = document.getElementById('empty');

      Utils.renderList(container, 'not-array', () => null, {
        emptyEl,
        showClass: 'visible',
        fallbackText: '暂无记录',
        fallbackClass: 'custom-empty'
      });
      assert.equal(emptyEl.classList.contains('visible'), true);
      assert.equal(container.children.length, 1);
      assert.equal(container.children[0].className, 'custom-empty');
      assert.equal(container.children[0].textContent, '暂无记录');

      Utils.renderList(container, ['A', null, 'B'], (item) => {
        if (!item) return null;
        const node = document.createElement('div');
        node.textContent = item;
        return node;
      }, { emptyEl, showClass: 'visible' });
      assert.equal(emptyEl.classList.contains('visible'), false);
      assert.deepEqual(container.children.map((c) => c.textContent), ['A', 'B']);
    });
  });

  test.it('Utils.delegate 支持 selector 委托、无效 target 防御、解绑与 AbortSignal', () => {
    const { document } = createMockDocument(['root']);
    const root = document.getElementById('root');
    const item = document.createElement('button');
    item.className = 'row-btn';
    item.classList.add('row-btn');
    const span = document.createElement('span');
    item.appendChild(span);
    root.appendChild(item);

    const noopUnsub = Utils.delegate(null, 'click', '.row-btn', () => {});
    assert.equal(typeof noopUnsub, 'function');
    noopUnsub();

    const hits = [];
    const unsub = Utils.delegate(root, 'click', '.row-btn', (_e, target) => hits.push(target));
    span.dispatch('click');
    root.dispatch('click');
    assert.equal(hits.length, 1);
    assert.equal(hits[0], item);

    // target 无 closest 方法时安全跳过
    const handlers = root.listeners.get('click') || [];
    handlers.forEach((h) => h({ target: {} }));
    assert.equal(hits.length, 1);

    unsub();
    span.dispatch('click');
    assert.equal(hits.length, 1);

    const ac = new AbortController();
    Utils.delegate(root, 'click', '.row-btn', (_e, target) => hits.push(target), { signal: ac.signal });
    span.dispatch('click');
    assert.equal(hits.length, 2);
    ac.abort();
    span.dispatch('click');
    assert.equal(hits.length, 2);
  });

  test.it('Utils.delegate 禁止 closest 向上穿越 root 命中外部祖先', () => {
    let calls = 0;
    const outer = { id: 'outer' };
    let capturedListener = null;
    const root = {
      addEventListener: (_t, fn) => { capturedListener = fn; },
      removeEventListener: () => {},
      contains: (node) => node !== outer
    };
    Utils.delegate(root, 'click', '.item', () => { calls++; });
    capturedListener({ target: { closest: () => outer } });
    assert.equal(calls, 0, 'delegate 不得响应 root 之外的祖先匹配');
  });

  test.it('Utils.relativeLuminance / isQuotaError / bindFileDropOverlay 共享原语行为正确', async () => {
    assert.equal(Utils.relativeLuminance('#000000'), 0);
    assert.ok(Math.abs(Utils.relativeLuminance('#ffffff') - 1) < 1e-6);
    assert.equal(Utils.relativeLuminance('invalid'), null);

    assert.equal(Utils.isQuotaError(Object.assign(new Error('x'), { name: 'QuotaExceededError' })), true);
    assert.equal(Utils.isQuotaError(new Error('disk quota exceeded')), true);
    assert.equal(Utils.isQuotaError(new Error('network error')), false);

    const { document } = createMockDocument(['drag-overlay']);
    const overlay = document.getElementById('drag-overlay');
    overlay.classList.add('is-hidden');
    let dropped = null;
    Utils.bindFileDropOverlay(overlay, (files) => { dropped = files; }, { target: document });

    document.dispatchEvent('dragover', { dataTransfer: { types: ['Files'] } });
    assert.equal(overlay.classList.contains('is-hidden'), false);
    document.dispatchEvent('dragleave', { relatedTarget: null });
    assert.equal(overlay.classList.contains('is-hidden'), true);
    document.dispatchEvent('drop', { dataTransfer: { files: [{ name: 'a.epub' }] } });
    assert.deepEqual(dropped, [{ name: 'a.epub' }]);
  });

  test.it('Utils.delegateActivate: click + Enter/Space 委托、双向 ignoreSelector、防 repeat 与 AbortSignal', () => {
    const { document } = createMockDocument(['list']);
    const root = document.getElementById('list');
    const card = document.createElement('div');
    card.classList.add('book-card');
    const title = document.createElement('span');
    const delBtn = document.createElement('button');
    delBtn.classList.add('book-delete');
    const delIcon = document.createElement('span');
    delBtn.appendChild(delIcon);
    card.appendChild(title);
    card.appendChild(delBtn);
    root.appendChild(card);

    // 空根/无效回调安全返回空退订
    const noop = Utils.delegateActivate(null, '.book-card', () => {});
    assert.equal(typeof noop, 'function');
    noop();
    Utils.delegateActivate(root, '.book-card', null)();

    const calls = [];
    const unsub = Utils.delegateActivate(
      root,
      '.book-card',
      (e, target) => calls.push({ type: e.type, key: e.key || null, target }),
      { ignoreSelector: '.book-delete' }
    );

    // 正常点击子节点命中 card
    title.dispatch('click');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].target, card);

    // click 命中 ignoreSelector（自身及内部子节点）应被过滤
    delBtn.dispatch('click');
    delIcon.dispatch('click');
    assert.equal(calls.length, 1);

    // keydown Enter & Space 激活并 preventDefault
    let preventedEnter = false;
    card.dispatch('keydown', { key: 'Enter', preventDefault: () => { preventedEnter = true; } });
    assert.equal(preventedEnter, true);
    assert.equal(calls.length, 2);

    let preventedSpace = false;
    title.dispatch('keydown', { key: ' ', preventDefault: () => { preventedSpace = true; } });
    assert.equal(preventedSpace, true);
    assert.equal(calls.length, 3);

    // 其他按键不触发
    let preventedOther = false;
    card.dispatch('keydown', { key: 'Escape', preventDefault: () => { preventedOther = true; } });
    assert.equal(preventedOther, false);
    assert.equal(calls.length, 3);

    // keydown 命中 ignoreSelector 应双向过滤且不拦截默认按键行为
    let preventedIgnored = false;
    delBtn.dispatch('keydown', { key: 'Enter', preventDefault: () => { preventedIgnored = true; } });
    delIcon.dispatch('keydown', { key: ' ', preventDefault: () => { preventedIgnored = true; } });
    assert.equal(preventedIgnored, false);
    assert.equal(calls.length, 3);

    // keydown repeat 应拦截重复触发，但仍调用 preventDefault 防止空格滚动穿透
    let preventedRepeat = false;
    card.dispatch('keydown', { key: ' ', repeat: true, preventDefault: () => { preventedRepeat = true; } });
    assert.equal(preventedRepeat, true);
    assert.equal(calls.length, 3);

    // 手动退订同时解绑 click 与 keydown
    unsub();
    title.dispatch('click');
    card.dispatch('keydown', { key: 'Enter', preventDefault: () => {} });
    assert.equal(calls.length, 3);

    // AbortSignal 自动退订 click 与 keydown
    const ac = new AbortController();
    Utils.delegateActivate(root, '.book-card', (_e, target) => calls.push({ target }), {
      ignoreSelector: '.book-delete',
      signal: ac.signal
    });
    title.dispatch('click');
    card.dispatch('keydown', { key: 'Enter', preventDefault: () => {} });
    assert.equal(calls.length, 5);
    ac.abort();
    title.dispatch('click');
    card.dispatch('keydown', { key: 'Enter', preventDefault: () => {} });
    assert.equal(calls.length, 5);
  });

  test.it('Utils.applyCachedUiTheme / syncUiThemeCache: 双写 dataset+attr、白名单校验与无 localStorage 容错', () => {
    const makeDocWithDataset = () => {
      const { document } = createMockDocument();
      document.documentElement.dataset = {};
      return document;
    };
    const store = new Map();
    const lsMock = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v))
    };

    // 无 localStorage 环境安全无操作；无 dataset 的精简 documentElement 亦不抛错
    const doc1 = makeDocWithDataset();
    withPatchedGlobals({ document: doc1, localStorage: undefined }, () => {
      assert.equal(Utils.applyCachedUiTheme(), null);
      assert.equal(doc1.documentElement.dataset.theme, undefined);
      assert.equal(doc1.documentElement.attrs['data-theme'], undefined);

      // syncUiThemeCache 在无 localStorage 时仍能应用 DOM
      assert.equal(Utils.syncUiThemeCache('dark'), 'dark');
      assert.equal(doc1.documentElement.dataset.theme, 'dark');
      assert.equal(doc1.documentElement.attrs['data-theme'], 'dark');
    });
    const { document: minimalDoc } = createMockDocument();
    withPatchedGlobals({ document: minimalDoc, localStorage: undefined }, () => {
      assert.equal(Utils.syncUiThemeCache('light'), 'light');
      assert.equal(minimalDoc.documentElement.attrs['data-theme'], 'light');
    });

    // 正常 localStorage：读写、双写、白名单、persist/apply 选项与自定义 key
    const doc2 = makeDocWithDataset();
    withPatchedGlobals({ document: doc2, localStorage: lsMock }, () => {
      store.set('epub_ui_theme_cache', 'sepia');
      assert.equal(Utils.applyCachedUiTheme(), null);
      assert.equal(doc2.documentElement.dataset.theme, undefined);
      assert.equal(doc2.documentElement.attrs['data-theme'], undefined);

      store.set('epub_ui_theme_cache', 'dark');
      assert.equal(Utils.applyCachedUiTheme(), 'dark');
      assert.equal(doc2.documentElement.dataset.theme, 'dark');
      assert.equal(doc2.documentElement.attrs['data-theme'], 'dark');

      // 非法主题拒绝写 DOM 与缓存
      assert.equal(Utils.syncUiThemeCache('green'), null);
      assert.equal(doc2.documentElement.dataset.theme, 'dark');
      assert.equal(store.get('epub_ui_theme_cache'), 'dark');

      // persist: false 仅改 DOM 不写缓存
      assert.equal(Utils.syncUiThemeCache('light', { persist: false }), 'light');
      assert.equal(doc2.documentElement.dataset.theme, 'light');
      assert.equal(doc2.documentElement.attrs['data-theme'], 'light');
      assert.equal(store.get('epub_ui_theme_cache'), 'dark');

      // apply: false 仅写缓存不改 DOM
      assert.equal(Utils.syncUiThemeCache('dark', { apply: false }), 'dark');
      assert.equal(doc2.documentElement.dataset.theme, 'light');
      assert.equal(store.get('epub_ui_theme_cache'), 'dark');

      // 自定义 cacheKey
      assert.equal(Utils.syncUiThemeCache('dark', 'custom_theme_key'), 'dark');
      assert.equal(store.get('custom_theme_key'), 'dark');
      assert.equal(Utils.applyCachedUiTheme('custom_theme_key'), 'dark');
    });

    // localStorage 抛异常时不崩溃（带容错日志）
    const doc3 = makeDocWithDataset();
    const throwingLs = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('quota'); }
    };
    const origWarn = console.warn;
    const warns = [];
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      withPatchedGlobals({ document: doc3, localStorage: throwingLs }, () => {
        assert.equal(Utils.applyCachedUiTheme(), null);
        assert.equal(Utils.syncUiThemeCache('dark'), 'dark');
        assert.equal(doc3.documentElement.dataset.theme, 'dark');
        assert.equal(doc3.documentElement.attrs['data-theme'], 'dark');
      });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(warns.length, 2);
  });

  test.it('Utils.createCoverImg 竞态换图失败时仍回收过期 Blob URL', () => {
    const { document } = createMockDocument(['host']);
    const host = document.getElementById('host');
    let seq = 0;
    const revoked = [];
    withPatchedGlobals({
      document,
      URL: {
        createObjectURL: () => `blob:cover/${++seq}`,
        revokeObjectURL: (u) => revoked.push(u)
      }
    }, () => {
      const img1 = Utils.createCoverImg(host, { size: 10 });
      assert.equal(host.dataset.coverUrl, 'blob:cover/1');
      // 模拟竞态：host 已切换至第 2 张封面后，第 1 张迟到触发 error
      host.dataset.coverUrl = 'blob:cover/2';
      img1.dispatch('error');
      assert.equal(host.dataset.coverUrl, 'blob:cover/2', '不得误清当前新封面 URL');
      assert.deepEqual(revoked, ['blob:cover/1'], '过期封面 URL 必须走 else 分支释放');
    });
  });
});

test.describe('Utils 业务逻辑 (速度模型与 ETA)', () => {
  test.it('countReadingUnits: 按混合语言口径统计正文单位，含拉丁扩展/西里尔快路径与连字符/小数规则', () => {
    assert.equal(Utils.countReadingUnits('中文 ABC 123'), 4);
    assert.equal(Utils.countReadingUnits('日本語かなカナ한글'), 9);
    assert.equal(Utils.countReadingUnits("cafe\u0301 don't"), 2);
    assert.equal(Utils.countReadingUnits('café naïve résumé Привет мир'), 5);
    assert.equal(Utils.countReadingUnits('well-known state-of-the-art 3.14 100.5'), 4);
    assert.equal(Utils.countReadingUnits('，。！？ --'), 0);
    assert.equal(Utils.countReadingUnits(null), 0);
    assert.equal(Utils.countReadingUnits('第1章 核心概念与实践 (Chapter 2: Testing)'), 13);
    assert.equal(Utils.countReadingUnits('The quick brown fox jumps over the lazy dog.'), 9);
    assert.equal(Utils.countReadingUnits('   Hello,   world!   '), 2);
  });

  test.it('countReadingUnits: 与 Unicode 正则参考模型在全 BMP 码点上 100% 一致', () => {
    const cjkRe = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
    const cjkTest = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    const wordRe = /[\p{L}\p{N}\p{M}]+(?:['’][\p{L}\p{N}\p{M}]+)*/gu;
    function refCount(value) {
      if (!value) return 0;
      const cjkMatches = value.match(cjkRe);
      const cjkCount = cjkMatches ? cjkMatches.length : 0;
      if (cjkCount === 0) {
        const words = value.match(wordRe);
        return words ? words.length : 0;
      }
      let wordCount = 0;
      for (const m of value.matchAll(wordRe)) {
        if (!cjkTest.test(m[0])) wordCount++;
        else {
          const sub = m[0].replace(cjkRe, ' ').match(wordRe);
          if (sub) wordCount += sub.length;
        }
      }
      return cjkCount + wordCount;
    }

    const samples = [
      '', "a'b", "don't", "don’t", "a''b", "'hello'", "中文's", "don't中文", "a'中文'b",
      "cafe\u0301’s", '𠮷野家 𠀀𠀁 test', '々〇ー〜・「」『』【】—…',
      'Привет мир 123 Καλημέρα العالم', '日本語のテスト：かな・カナ・漢字・한글！', '1984年12月31日，Chapter 10: A.B.C.'
    ];
    for (const s of samples) {
      assert.equal(Utils.countReadingUnits(s), refCount(s), `Mismatch on sample: ${s}`);
    }

    let chunk = '';
    for (let cp = 0; cp <= 0xFFFF; cp++) {
      if (cp >= 0xD800 && cp <= 0xDFFF) continue;
      chunk += String.fromCodePoint(cp) + ' ';
      if (chunk.length >= 4096 || cp === 0xFFFF) {
        assert.equal(Utils.countReadingUnits(chunk), refCount(chunk), `BMP mismatch ending at U+${cp.toString(16)}`);
        chunk = '';
      }
    }
  });

  test.it('estimateRemainingMinutes: 完成/滑窗/实时会话/低样本边界与阈值判断', () => {
    const done = Utils.estimateRemainingMinutes({
      remainingProgress: 0,
      cachedSpeed: { samples: [{ units: 300, seconds: 30 }], contentUnitCount: 10000, contentUnitVersion: 1 }
    });
    assert.deepEqual(done, { minutes: 0, isEstimating: false, source: 'done' });

    const fromWindow = Utils.estimateRemainingMinutes({
      remainingProgress: 0.5,
      cachedSpeed: { samples: [{ units: 250, seconds: 60 }], contentUnitCount: 10000, contentUnitVersion: 1 }
    });
    assert.deepEqual(fromWindow, { minutes: 20, isEstimating: false, source: 'window' });

    const liveSession = Utils.estimateRemainingMinutes({
      remainingProgress: 0.9,
      cachedSpeed: null,
      session: { startProgress: 0.0, lastProgress: 0.1, deltaSeconds: 120 }
    });
    assert.deepEqual(liveSession, { minutes: 18, isEstimating: false, source: 'session' });

    const tooSmallDelta = Utils.estimateRemainingMinutes({
      remainingProgress: 0.9,
      session: { startProgress: 0.1, lastProgress: 0.102, deltaSeconds: 120 }
    });
    assert.equal(tooSmallDelta.source, 'insufficient');

    const backTurned = Utils.estimateRemainingMinutes({
      remainingProgress: 0.9,
      session: { startProgress: 0.2, lastProgress: 0.1, deltaSeconds: 120 }
    });
    assert.equal(backTurned.source, 'insufficient');

    const low = Utils.estimateRemainingMinutes({
      remainingProgress: 0.8,
      cachedSpeed: { samples: [{ units: 10, seconds: 2 }] }
    });
    assert.deepEqual(low, { minutes: null, isEstimating: true, source: 'insufficient' });
  });

  test.it('estimateReadingSpeed: 使用滑动窗口样本换算字速并处理无字/失败边界', () => {
    assert.deepEqual(
      Utils.estimateReadingSpeed({ samples: [{ units: 200, seconds: 60 }], contentUnitCount: 10000, contentUnitVersion: 1 }),
      { unitsPerMinute: 200, isEstimating: false, source: 'window' }
    );
    assert.equal(
      Utils.estimateReadingSpeed({ samples: [], contentUnitCount: 10000, contentUnitVersion: 1 }).isEstimating,
      true
    );
    assert.equal(Utils.estimateReadingSpeed({ contentUnitCount: 10000 }).source, 'insufficient');
    assert.equal(
      Utils.estimateReadingSpeed({ contentUnitCount: 0, contentUnitVersion: 1 }).source,
      'unavailable'
    );
    assert.equal(Utils.estimateReadingSpeed(null, 'failed').source, 'unavailable');
  });

  test.it('normalizePercent: 归一化脏进度输入', () => {
    assert.equal(Utils.normalizePercent(42.5), 42.5);
    assert.equal(Utils.normalizePercent('88.8'), 88.8);
    assert.equal(Utils.normalizePercent(-12), 0);
    assert.equal(Utils.normalizePercent(130), 100);
    assert.equal(Utils.normalizePercent('12; width:999px'), 0);
    assert.equal(Utils.normalizePercent(null), 0);
    assert.equal(Utils.normalizePercent(Infinity), 0);
  });

  test.it('T14: speed estimation uses pure samples[] window model and ignores zombie sampledSeconds/sampledProgress', () => {
    const legacyOnly = { sampledSeconds: 600, sampledProgress: 0.25, contentUnitCount: 10000, contentUnitVersion: 1 };
    assert.deepEqual(
      Utils.estimateReadingSpeed(legacyOnly),
      { unitsPerMinute: null, isEstimating: true, source: 'insufficient' },
      '僵尸字段 sampledSeconds/sampledProgress 不得再驱动估算'
    );
    assert.deepEqual(
      Utils.estimateRemainingMinutes({ remainingProgress: 0.5, cachedSpeed: legacyOnly }),
      { minutes: null, isEstimating: true, source: 'insufficient' }
    );

    const pureWindow = {
      samples: [{ units: 300, seconds: 30 }, { units: 300, seconds: 30 }],
      contentUnitCount: 12000,
      contentUnitVersion: 1
    };
    assert.deepEqual(
      Utils.estimateReadingSpeed(pureWindow),
      { unitsPerMinute: 600, isEstimating: false, source: 'window' }
    );
    assert.deepEqual(
      Utils.estimateRemainingMinutes({ remainingProgress: 0.5, cachedSpeed: pureWindow }),
      { minutes: 10, isEstimating: false, source: 'window' }
    );
  });
});

test.describe('安全与注入防护 (Utils)', () => {
  test.it('sanitizeColor 与 resolveDisplayColor 严格白名单校验与兜底', () => {
    assert.equal(Utils.sanitizeColor('#ABC'), '#ABC');
    assert.equal(Utils.sanitizeColor('#AbCd'), '#AbCd');
    assert.equal(Utils.sanitizeColor('#123456'), '#123456');
    assert.equal(Utils.sanitizeColor('#123456Ff'), '#123456Ff');
    assert.equal(Utils.sanitizeColor('transparent'), 'transparent');

    const rejected = [
      null, '', '#12', '#12345', '#1234567', '#123456789',
      'rgb(255,0,0)', 'rgba(0,0,0,0)', 'hsl(0, 100%, 50%)',
      'red; background: url(//evil.co)', '#ff0000; color: red',
      '-moz-binding:url(http://evil)', 'expression(alert(1))', 'url(javascript:alert(1))'
    ];
    for (const bad of rejected) {
      assert.equal(Utils.sanitizeColor(bad), '#ffeb3b', `Should reject: ${bad}`);
    }

    assert.equal(Utils.resolveDisplayColor('#abc'), '#abc');
    assert.equal(Utils.resolveDisplayColor('transparent'), '#ffeb3b');
    assert.equal(Utils.resolveDisplayColor(null), '#ffeb3b');
    assert.equal(Utils.resolveDisplayColor('red; display:none'), '#ffeb3b');
  });

  test.it('computeWindowSpeed 与 estimateReadingSpeed 支持滑动窗口去极值均值并自动拦截异常历史速度', () => {
    assert.equal(Utils.computeWindowSpeed([]), null);
    assert.equal(Utils.computeWindowSpeed([{ units: 10, seconds: 5 }]), null, '<40 字样本应过滤');
    assert.equal(Utils.computeWindowSpeed([{ units: 500, seconds: 1 }]), null, '>1500 字/分钟异常样本应过滤');

    // 7 个样本含 1 个偏低(120)与 1 个偏高(1200)，10% 截尾去掉首尾各 1 条，剩余 5 条均值为 500
    const samples = [
      { units: 60, seconds: 30 },   // 120
      { units: 250, seconds: 30 },  // 500
      { units: 250, seconds: 30 },  // 500
      { units: 250, seconds: 30 },  // 500
      { units: 250, seconds: 30 },  // 500
      { units: 250, seconds: 30 },  // 500
      { units: 600, seconds: 30 }   // 1200
    ];
    assert.equal(Utils.computeWindowSpeed(samples), 500);

    // 异常超高速样本应被拦截回退为估算中，而不直接展示
    const corrupted = Utils.estimateReadingSpeed({
      samples: [{ units: 10000, seconds: 10 }],
      contentUnitCount: 100000,
      contentUnitVersion: 1
    });
    assert.equal(corrupted.unitsPerMinute, null);
    assert.equal(corrupted.isEstimating, true);
  });

  test.it('PREF_SCHEMA readingWidth、findTocItem 拆分章节回退与 compressCoverBlob WebP 缩略图压缩', async () => {
    assert.equal(Utils.normalizePreferences({ readingWidth: 'narrow' }).readingWidth, 'narrow');
    assert.equal(Utils.normalizePreferences({ readingWidth: 'wide' }).readingWidth, 'wide');
    assert.equal(Utils.normalizePreferences({ readingWidth: 'invalid' }).readingWidth, 'medium');

    // v3.10.0: findTocItem 对未入目拆分 spine 文件按顺序回退至最近前驱章节
    const splitToc = [
      { label: '第一章', href: 'text/part0001.html' },
      { label: '第二章', href: 'text/part0002.html' }
    ];
    const splitSpine = [
      { zipPath: 'text/part0001.html' },
      { zipPath: 'text/part0001_split_001.html' },
      { zipPath: 'text/part0002.html' }
    ];
    assert.equal(Utils.findTocItem(splitToc, 'text/part0001_split_001.html', splitSpine)?.label, '第一章');

    // 小图或 SVG 封面透传原 Blob
    const smallPng = new Blob([new Uint8Array(1024)], { type: 'image/png' });
    assert.equal(await Utils.compressCoverBlob(smallPng), smallPng);
    const bigSvg = new Blob([new Uint8Array(120 * 1024)], { type: 'image/svg+xml' });
    assert.equal(await Utils.compressCoverBlob(bigSvg), bigSvg);

    // 模拟浏览器 createImageBitmap + OffscreenCanvas 压缩大图为更小 WebP
    const bigJpg = new Blob([new Uint8Array(150 * 1024)], { type: 'image/jpeg' });
    const origCIB = global.createImageBitmap;
    const origOC = global.OffscreenCanvas;
    let closedBitmap = false;
    let drawnSize = null;
    try {
      global.createImageBitmap = async () => ({ width: 1200, height: 1600, close() { closedBitmap = true; } });
      global.OffscreenCanvas = class {
        constructor(w, h) { this.width = w; this.height = h; }
        getContext() { return { drawImage: (_bm, _x, _y, w, h) => { drawnSize = [w, h]; } }; }
        async convertToBlob(opts) {
          assert.equal(opts.type, 'image/webp');
          return new Blob([new Uint8Array(18 * 1024)], { type: 'image/webp' });
        }
      };
      const out = await Utils.compressCoverBlob(bigJpg, { maxDim: 420, quality: 0.82 });
      assert.equal(out.type, 'image/webp');
      assert.equal(out.size, 18 * 1024);
      assert.deepEqual(drawnSize, [315, 420], '应按最大边 420 等比缩放');
      assert.equal(closedBitmap, true, '压缩完成后必须关闭 ImageBitmap 释放显存');
    } finally {
      global.createImageBitmap = origCIB;
      global.OffscreenCanvas = origOC;
    }
  });

  test.it('T10: HIGHLIGHT_PALETTE 与 normalizeHighlightColor 统一历史色板并保持 sanitizeColor/resolveDisplayColor 不变', () => {
    assert.deepEqual(Utils.HIGHLIGHT_PALETTE, {
      yellow: '#ffeb3b',
      green: '#a5d6a7',
      blue: '#90caf9',
      red: '#ef9a9a',
      note: 'transparent'
    });
    assert.equal(Object.isFrozen(Utils.HIGHLIGHT_PALETTE), true);

    assert.equal(Utils.normalizeHighlightColor('transparent'), 'transparent');
    assert.equal(Utils.normalizeHighlightColor('  TRANSPARENT '), 'transparent');

    for (const c of ['#8bc34a', '#4caf50', '#a5d6a7', '#4CAF50', ' #8BC34A ']) {
      assert.equal(Utils.normalizeHighlightColor(c), '#a5d6a7', `历史绿应映射至 #a5d6a7: ${c}`);
    }
    for (const c of ['#81d4fa', '#64b5f6', '#3b82f6', '#90caf9', '#3B82F6']) {
      assert.equal(Utils.normalizeHighlightColor(c), '#90caf9', `历史蓝应映射至 #90caf9: ${c}`);
    }
    for (const c of ['#f48fb1', '#ff8a80', '#e94560', '#ef9a9a', '#E94560']) {
      assert.equal(Utils.normalizeHighlightColor(c), '#ef9a9a', `历史红粉应映射至 #ef9a9a: ${c}`);
    }
    for (const c of ['#ffeb3b', '#FFEB3B', '#123456', '#ABC', '', null, undefined, 'invalid']) {
      assert.equal(Utils.normalizeHighlightColor(c), '#ffeb3b', `其余色应回退规范黄: ${c}`);
    }

    // 确认既有契约未受影响
    assert.equal(Utils.sanitizeColor('#ABC'), '#ABC');
    assert.equal(Utils.resolveDisplayColor('#abc'), '#abc');
  });

  test.it('T10: createSerialQueue 严格 FIFO、错误隔离不断链、异常透传并触发 onError', async () => {
    const order = [];
    const errors = [];
    const queue = Utils.createSerialQueue({ onError: (e) => errors.push(e.message) });

    let releaseFirst;
    const p1 = queue.enqueue(() => new Promise((resolve) => {
      order.push('start-1');
      releaseFirst = () => {
        order.push('end-1');
        resolve('r1');
      };
    }));
    const p2 = queue.enqueue(() => {
      order.push('sync-throw-2');
      throw new Error('boom-sync');
    });
    const p3 = queue.enqueue(async () => {
      order.push('async-reject-3');
      throw new Error('boom-async');
    });
    const p4 = queue.enqueue(async () => {
      order.push('ok-4');
      return 'r4';
    });

    await Promise.resolve();
    assert.deepEqual(order, ['start-1']);
    releaseFirst();

    assert.equal(await p1, 'r1');
    await assert.rejects(p2, /boom-sync/);
    await assert.rejects(p3, /boom-async/);
    assert.equal(await p4, 'r4');

    assert.deepEqual(order, ['start-1', 'end-1', 'sync-throw-2', 'async-reject-3', 'ok-4']);
    assert.deepEqual(errors, ['boom-sync', 'boom-async']);
  });
});
