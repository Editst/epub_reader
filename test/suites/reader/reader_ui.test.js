'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createFakeClock, flushAsync, withMutedConsole } = require('../../helpers/browser_env');
const { createReaderUiHarness, createMockRenderer } = require('../../helpers/reader_mocks');

test.describe('ReaderUi 界面与交互模块', () => {
  test.it('集中维护共享侧栏互斥与遮罩状态，切换时调用被隐藏面板关闭回调', () => {
    const calls = [];
    const { ReaderUi, document } = createReaderUiHarness();
    const ui = ReaderUi.createReaderUi({
      state: { prefs: {} },
      featureHooks: {
        closeSearch: () => calls.push('search-closed'),
        closeBookmarks: () => calls.push('bookmarks-closed'),
        closeToc: () => calls.push('toc-closed'),
        closeFloatingPanels: () => calls.push('hl-closed')
      }
    });
    const sidebar = document.getElementById('sidebar');
    const bookmarksPanel = document.getElementById('bookmarks-panel');
    const searchPanel = document.getElementById('search-panel');
    const settingsPanel = document.getElementById('settings-panel');
    const overlay = document.getElementById('sidebar-overlay');

    sidebar.classList.add('open');
    bookmarksPanel.classList.add('open');
    ui.openExclusivePanel(searchPanel);

    assert.equal(sidebar.classList.contains('open'), false);
    assert.equal(bookmarksPanel.classList.contains('open'), false);
    assert.equal(searchPanel.classList.contains('open'), true);
    assert.equal(overlay.classList.contains('visible'), true);
    assert.ok(calls.includes('hl-closed'));
    assert.ok(calls.includes('toc-closed'));
    assert.ok(calls.includes('bookmarks-closed'));

    ui.openExclusivePanel(bookmarksPanel);
    assert.equal(searchPanel.classList.contains('open'), false);
    assert.equal(bookmarksPanel.classList.contains('open'), true);
    assert.ok(calls.includes('search-closed'));

    ui.closePanelWithOverlayCheck(bookmarksPanel);
    assert.equal(overlay.classList.contains('visible'), false);

    settingsPanel.classList.add('open');
    assert.equal(ui.hasAnyPanelOpen(), true);
    ui.closeAllPanels();
    assert.equal(settingsPanel.classList.contains('open'), false);
    assert.equal(ui.hasAnyPanelOpen(), false);
  });

  test.it('设置面板纳入右侧互斥队列，与搜索面板互斥且统一维护遮罩', () => {
    const { ReaderUi, document } = createReaderUiHarness({
      Search: { closePanel() { document.getElementById('search-panel').classList.remove('open'); } }
    });
    const ui = ReaderUi.createReaderUi({ state: { prefs: { theme: 'light' }, isBookLoaded: true } });
    ui.bindRuntime({}, {});

    const searchPanel = document.getElementById('search-panel');
    const settingsPanel = document.getElementById('settings-panel');
    const overlay = document.getElementById('sidebar-overlay');

    ui.openExclusivePanel(searchPanel);
    assert.equal(searchPanel.classList.contains('open'), true);
    assert.equal(overlay.classList.contains('visible'), true);

    document.getElementById('btn-settings').dispatch('click');
    assert.equal(settingsPanel.classList.contains('open'), true);
    assert.equal(searchPanel.classList.contains('open'), false);
    assert.equal(overlay.classList.contains('visible'), true);

    document.getElementById('btn-settings-close').dispatch('click');
    assert.equal(settingsPanel.classList.contains('open'), false);
    assert.equal(overlay.classList.contains('visible'), false);
    ui.unmount();
  });

  test.it('本地导入等待文件缓存落盘、顺序处理连续选择、支持批量多选与拖放并保护首本防淘汰', async () => {
    let releaseStore;
    const calls = [];
    let storeStartedResolve;
    const storeStarted = new Promise((r) => { storeStartedResolve = r; });

    const { ReaderUi, document } = createReaderUiHarness({
      EpubStorage: {
        async importBookFile(file) {
          calls.push('store-start');
          storeStartedResolve();
          await new Promise((r) => { releaseStore = r; });
          calls.push('store-end');
          return { bookId: 'book-ui-import', fileData: file };
        },
        async savePreferences() {}
      }
    });
    const ui = ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: false } });
    ui.bindRuntime({
      async openBook() { calls.push('open-book'); },
      next() {}, prev() {}, setLayout() {}, displayPercentage() {}
    }, {});

    const fileInput = document.getElementById('file-input');
    fileInput.files = [{ name: 'sample.epub', async arrayBuffer() { return new Uint8Array([1, 2, 3]).buffer; } }];
    const changeHandler = fileInput.listeners.get('change')[0];
    const p = changeHandler({ target: fileInput });
    await storeStarted;
    assert.deepEqual(calls, ['store-start']);
    releaseStore();
    await p;
    assert.deepEqual(calls, ['store-start', 'store-end', 'open-book']);
    ui.unmount();

    // 连续选择 + 批量多选 + 拖放
    let releaseFirst;
    const firstRead = new Promise((r) => { releaseFirst = r; });
    const seqCalls = [];
    const h2 = createReaderUiHarness({
      EpubStorage: {
        async importBookFile(file) {
          seqCalls.push(['store', file.name]);
          return { bookId: 'id-' + file.name, fileData: file };
        },
        async savePreferences() {}
      }
    });
    const ui2 = h2.ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: false } });
    ui2.bindRuntime({
      async openBook(_d, _id, name) { seqCalls.push(['open', name]); },
      next() {}, prev() {}, setLayout() {}, displayPercentage() {}
    }, {});
    const ch2 = h2.document.getElementById('file-input').listeners.get('change')[0];
    const t1 = ch2({ target: { files: [{ name: 'first.epub', arrayBuffer: () => firstRead }], value: '' } });
    const t2 = ch2({ target: { files: [{ name: 'second.epub', arrayBuffer: async () => new Uint8Array([2]).buffer }], value: '' } });
    await flushAsync();
    releaseFirst(new Uint8Array([1]).buffer);
    await Promise.all([t1, t2]);
    assert.deepEqual(seqCalls, [
      ['store', 'first.epub'], ['open', 'first.epub'],
      ['store', 'second.epub'], ['open', 'second.epub']
    ]);
    ui2.unmount();

    // importEpubFiles 批量导入传 pinFirst 且对失败/无效文件告警提示
    let importedOpts = null;
    const h3 = createReaderUiHarness({
      EpubStorage: {
        async importEpubFiles(files, opts) {
          importedOpts = opts;
          return {
            imported: [{ bookId: 'b0', fileData: files[0] }],
            failed: [{ file: { name: 'bad.epub' }, error: new Error('bad') }],
            invalidCount: 1
          };
        },
        async savePreferences() {}
      }
    });
    const ui3 = h3.ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: false } });
    const dropCalls = [];
    ui3.bindRuntime({
      cancelPendingLoad() { dropCalls.push('cancelPending'); },
      async openBook(_d, id) { dropCalls.push(['open', id]); }
    }, {});
    h3.document.dispatchEvent('drop', {
      dataTransfer: { files: [{ name: 'f0.epub', size: 10 }, { name: 'ignored.txt', size: 10 }] }
    });
    await flushAsync();
    assert.equal(importedOpts?.pinFirst, true);
    assert.ok(h3.toasts.length >= 1);
    assert.deepEqual(dropCalls, ['cancelPending', ['open', 'b0']]);
    ui3.unmount();
  });

  test.it('导入遭遇 QuotaExceededError 时显示明确存储空间不足错误页', async () => {
    const quotaErr = Object.assign(new Error('Quota exceeded'), { name: 'QuotaExceededError' });
    const { ReaderUi, document } = createReaderUiHarness({
      EpubStorage: {
        async importEpubFiles() {
          return { imported: [], failed: [{ file: { name: 'big.epub' }, error: quotaErr }], invalidCount: 0 };
        },
        async savePreferences() {}
      }
    });
    const ui = ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: false } });
    await ui.openLocalFiles([{ name: 'big.epub', size: 1024 }], { cancelPendingLoad() {}, async openBook() {} });
    const errText = document.getElementById('reader-main').querySelector('.reader-error-detail')?.textContent || '';
    assert.match(errText, /存储空间不足/);
  });

  test.it('bindRuntime 重复调用不叠加顶层监听；布局按钮收口异步失败', async () => {
    const calls = [];
    const { ReaderUi, document } = createReaderUiHarness();
    const layoutBtn = document.createElement('button');
    layoutBtn.classList.add('layout-btn');
    layoutBtn.dataset.layout = 'scrolled';
    document.body.appendChild(layoutBtn);

    const ui = ReaderUi.createReaderUi({ state: { prefs: {}, isBookLoaded: true } });
    ui.bindRuntime({ next() { calls.push('old-next'); }, prev() {} }, {});
    let layoutRejectedHandled = false;
    ui.bindRuntime({
      next() { calls.push('new-next'); },
      prev() {},
      setLayout() {
        return Promise.reject(new Error('layout boom')).catch((e) => { layoutRejectedHandled = true; throw e; });
      }
    }, {});

    document.dispatchEvent('keydown', { key: 'ArrowRight', preventDefault() {}, stopImmediatePropagation() {} });
    document.getElementById('btn-next').click();
    assert.deepEqual(calls, ['new-next', 'new-next']);

    await withMutedConsole(async (logs) => {
      layoutBtn.click();
      await flushAsync();
      assert.equal(layoutRejectedHandled, true);
      assert.ok(logs.warn.some((m) => /layout switch failed/.test(m)));
    });
    ui.unmount();
  });

  test.it('unmount 后重新 bindRuntime 不重复触发按钮、书签与主题监听', async () => {
    const nextCalls = [];
    const bookmarkToggles = [];
    const savedPrefs = [];
    const { ReaderUi, document } = createReaderUiHarness({
      EpubStorage: {
        async savePreferences(p) { savedPrefs.push(p); },
        async getPreferences() { return { theme: 'light' }; }
      },
      Bookmarks: {
        async toggle(anchor) { bookmarkToggles.push(anchor); },
        async isBookmarked() { return false; }
      }
    });
    const themeBtn = document.createElement('button');
    themeBtn.classList.add('theme-btn');
    themeBtn.dataset.theme = 'dark';
    document.body.appendChild(themeBtn);

    const state = {
      prefs: { theme: 'light' },
      isBookLoaded: true,
      book: { toc: [] },
      renderer: {
        getCurrentLocation() { return { anchor: 'p:0:1', href: 'c1.xhtml', percentage: 10 }; }
      }
    };
    const ui = ReaderUi.createReaderUi({
      state,
      featureHooks: {
        toggleBookmark: async (anchor) => { bookmarkToggles.push(anchor); },
        isBookmarked: async () => false
      }
    });
    const runtime = { next() { nextCalls.push('next'); }, prev() {} };

    ui.bindRuntime(runtime, {});
    ui.unmount();
    ui.bindRuntime(runtime, {});

    document.getElementById('btn-next').click();
    document.getElementById('btn-bookmark').click();
    themeBtn.click();
    await flushAsync();

    assert.deepEqual(nextCalls, ['next'], '重新绑定后下一页监听只触发一次');
    assert.deepEqual(bookmarkToggles, ['p:0:1'], '重新绑定后书签监听只触发一次');
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    assert.equal(savedPrefs.filter((p) => p.theme === 'dark').length, 1, '重新绑定后主题持久化只触发一次');
    ui.unmount();
  });

  test.it('字号与行距滑块双轨防抖/change flush、切字体 _reflowOwner 锁保护、resize 防抖与 unmount 清理', async () => {
    const clock = createFakeClock();
    const appliedTypo = [];
    const savedPrefs = [];
    const relocated = [];
    const renderer = createMockRenderer({
      currentLocation: { anchor: 'p:0:12', spineIndex: 0, offset: 12, percentage: 12.5 },
      setTypography(patch) { appliedTypo.push({ ...patch }); }
    });
    const state = {
      prefs: { fontSize: 18, lineHeight: 1.8, theme: 'light', fontFamily: '', paragraphIndent: true },
      renderer,
      isBookLoaded: true,
      isResizing: false,
      isRestoringPosition: false
    };
    const { ReaderUi, document, window } = createReaderUiHarness({
      clock,
      EpubStorage: {
        async savePreferences(p) { savedPrefs.push(p); },
        subscribeSync: () => () => {}
      }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({}, { onRelocated(loc) { relocated.push(loc); } });

    // 1. 字号连续 input 合并为单次排版更新（原生同步重排不再加锁拦截 relocated）
    const fsSlider = document.getElementById('font-size-slider');
    fsSlider.value = '20'; fsSlider.dispatch('input');
    fsSlider.value = '22'; fsSlider.dispatch('input');
    fsSlider.value = '24'; fsSlider.dispatch('input');
    assert.equal(appliedTypo.length, 0);
    await clock.advance(200);
    assert.equal(appliedTypo.length, 1);
    assert.equal(appliedTypo[0].fontSize, 24);
    assert.equal(state.isResizing, false);

    // 2. 行距滑块 input 防抖 + change 立即 flush 并持久化
    const lhSlider = document.getElementById('line-height-slider');
    lhSlider.value = '22';
    lhSlider.dispatch('input');
    assert.equal(document.getElementById('line-height-value').textContent, '2.2');
    lhSlider.dispatch('change');
    await flushAsync();
    assert.equal(appliedTypo.at(-1).lineHeight, 2.2);
    assert.equal(savedPrefs.at(-1).lineHeight, 2.2);
    assert.equal(state.isResizing, false);

    // 3. 滑块防抖期内切字体立即生效且不发生死锁
    fsSlider.value = '26';
    fsSlider.dispatch('input');
    const fontSelect = document.getElementById('font-family-select');
    fontSelect.value = 'serif';
    fontSelect.dispatch('change');
    assert.equal(state.isResizing, false);
    assert.equal(appliedTypo.at(-1).fontFamily, 'serif');
    assert.equal(appliedTypo.at(-1).fontSize, 26);

    // 4. cancelReflow 切书后旧回调不误操作新书 renderer
    fsSlider.value = '28';
    fsSlider.dispatch('input');
    ui.cancelReflow();
    const newRenderer = createMockRenderer();
    state.renderer = newRenderer;
    await clock.advance(250);
    assert.equal(newRenderer.typographyCalls.length, 0);
    assert.equal(state.isResizing, false);

    // 5. resize 触发 renderer.resize 并释放锁；unmount 移除 resize 监听与未执行定时器
    window.dispatchEvent('resize');
    assert.equal(state.isResizing, true);
    await clock.advance(250);
    assert.equal(newRenderer.resizeCalls, 1);
    assert.equal(state.isResizing, false);

    fsSlider.value = '30';
    fsSlider.dispatch('input');
    ui.unmount();
    assert.equal((window.listeners.get('resize') || []).length, 0);
    await clock.advance(300);
    assert.equal(newRenderer.typographyCalls.length, 0, 'unmount 必须清理未执行的字号防抖定时器');
  });

  test.it('自定义主题色板输入、对比度不足自动降级、偏好边界收敛与损坏偏好消毒', async () => {
    const { ReaderUi, document } = createReaderUiHarness();
    const renderer = createMockRenderer();
    const state = {
      prefs: {
        theme: 'custom',
        customBg: '#fff;} body { display:none',
        customText: 'red; background:url(evil)',
        fontFamily: 'serif; } body { color: red',
        fontSize: '18; color:red',
        lineHeight: '1.8; display:none',
        layout: 'broken-layout',
        spread: 'broken-spread',
        paragraphIndent: 'false'
      },
      renderer
    };
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({}, {});
    ui.syncPrefsToControls();

    const vars = renderer.themeVarsCalls.at(-1);
    assert.equal(vars.bg, '#ffffff');
    assert.equal(vars.color, '#333333');
    assert.equal(state.prefs.fontSize, 18);
    assert.equal(state.prefs.lineHeight, 1.8);
    assert.equal(state.prefs.layout, 'paginated');
    assert.equal(state.prefs.spread, 'auto');
    assert.equal(state.prefs.fontFamily, '');

    // 自定义色板 input 对比度不足 (<4.5) 自动降级为高对比度前景色
    const bgInput = document.getElementById('custom-bg-color');
    const fgInput = document.getElementById('custom-text-color');
    bgInput.value = '#ffffff';
    bgInput.dispatch('input');
    fgInput.value = '#ffff00';
    fgInput.dispatch('input');
    assert.equal(renderer.themeVarsCalls.at(-1).color, '#1f2937');

    bgInput.value = '#111111';
    bgInput.dispatch('input');
    fgInput.value = '#000000';
    fgInput.dispatch('input');
    assert.equal(renderer.themeVarsCalls.at(-1).color, '#f3f4f6');

    // 字号 / 行距越界收敛
    state.prefs.fontSize = 6;
    state.prefs.lineHeight = 0.8;
    ui.syncPrefsToControls();
    assert.equal(state.prefs.fontSize, 12);
    assert.equal(state.prefs.lineHeight, 1.2);

    state.prefs.fontSize = 50;
    state.prefs.lineHeight = 5.5;
    ui.syncPrefsToControls();
    assert.equal(state.prefs.fontSize, 32);
    assert.equal(state.prefs.lineHeight, 3);
    ui.unmount();
  });

  test.it('键盘导航隔离输入控件、<dialog open>、Shift+Arrow、repeat 节流与 CapsLock；进度条 scrub/blur 与 showLoadError 重置', async () => {
    const clock = createFakeClock(10000);
    const { ReaderUi, document } = createReaderUiHarness({ clock });
    const calls = [];
    let openDialog = null;
    const origQuerySelector = document.querySelector.bind(document);
    document.querySelector = (sel) => (String(sel) === 'dialog[open]' ? openDialog : origQuerySelector(sel));

    const slider = document.getElementById('progress-slider');
    let sliderBlurred = 0;
    slider.blur = () => { sliderBlurred++; };
    slider.value = '10';

    const state = { prefs: { theme: 'light', layout: 'paginated', spread: 'auto' }, isBookLoaded: true, isScrubbing: false, lastProgress: 0.1 };
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({ next() { calls.push('next'); }, prev() { calls.push('prev'); }, displayPercentage() {} }, {});

    ui.handleKeyNav({ key: 'ArrowRight', target: { tagName: 'INPUT', blur() {} }, preventDefault() {}, stopImmediatePropagation() {} });
    assert.deepEqual(calls, []);

    openDialog = { tagName: 'DIALOG' };
    ui.handleKeyNav({ key: 'ArrowRight', preventDefault() {}, stopImmediatePropagation() {} });
    assert.deepEqual(calls, []);
    openDialog = null;

    ui.handleKeyNav({ key: 'ArrowRight', shiftKey: true, preventDefault() {}, stopImmediatePropagation() {} });
    assert.deepEqual(calls, []);

    ui.handleKeyNav({ key: 'ArrowRight', repeat: true, preventDefault() {}, stopImmediatePropagation() {} });
    ui.handleKeyNav({ key: 'ArrowRight', repeat: true, preventDefault() {}, stopImmediatePropagation() {} });
    assert.deepEqual(calls, ['next']);

    ui.handleKeyNav({ key: 'S', preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(document.getElementById('settings-panel').classList.contains('open'), true);

    slider.dispatch('input', { target: slider });
    assert.equal(state.isScrubbing, true);
    slider.dispatch('pointerup');
    assert.equal(state.isScrubbing, false);
    assert.equal(sliderBlurred, 1, 'pointerup 归位松手也应释放滑块焦点避免吞掉快捷键');
    slider.dispatch('change', { target: slider });
    assert.ok(sliderBlurred >= 1);

    ui.updateProgressLocation('2 / 10');
    assert.equal(document.getElementById('progress-location').textContent, '2 / 10');

    document.getElementById('book-title').textContent = '旧书A';
    document.getElementById('chapter-title').textContent = '旧章节';
    document.getElementById('btn-bookmark').classList.add('active');
    document.getElementById('bottom-bar').classList.add('is-visible');
    ui.showLoadError('加载失败');
    assert.notEqual(document.getElementById('book-title').textContent, '旧书A');
    assert.equal(document.getElementById('chapter-title').textContent, '');
    assert.equal(document.getElementById('btn-bookmark').classList.contains('active'), false);
    assert.equal(document.getElementById('bottom-bar').classList.contains('is-visible'), false);
    ui.unmount();
  });

  test.it('响应 subscribeSync 跨标签页偏好变更并正确应用外部偏好', async () => {
    let capturedLayout = null;
    let spreadSet = null;
    const remotePrefs = { layout: 'paginated', spread: 'auto', fontSize: 18, lineHeight: 1.8, fontFamily: '', theme: 'light', paragraphIndent: true };
    const syncListeners = [];

    const renderer = createMockRenderer();
    const state = {
      currentBookId: 'book-vis',
      bookEpoch: 'ep-1',
      prefs: { ...remotePrefs },
      isBookLoaded: true,
      isResizing: false,
      renderer
    };
    const { ReaderUi, document } = createReaderUiHarness({
      EpubStorage: {
        async savePreferences() {},
        subscribeSync(fn) { syncListeners.push(fn); return () => {}; }
      }
    });
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({
      async setLayout(l) { capturedLayout = l; },
      async setSpread(val) { spreadSet = val; }
    });

    syncListeners[0]({ type: 'prefs', prefs: { ...state.prefs, homeTheme: 'dark' } });
    assert.equal(capturedLayout, null);

    syncListeners[0]({ type: 'prefs', prefs: { ...state.prefs, layout: 'scrolled' } });
    assert.equal(capturedLayout, 'scrolled');

    syncListeners[0]({ type: 'prefs', prefs: { ...state.prefs, spread: 'none' } });
    assert.equal(spreadSet, 'none');

    ui.applyExternalPreferences({ ...state.prefs, theme: 'dark' });
    assert.equal(document.documentElement.attrs['data-theme'], 'dark');
    ui.unmount();
  });

  test.it('书签按钮/偏好保存失败只告警不阻断；同步并响应 paragraphIndent 与 spread 变更', async () => {
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      const savedPrefs = [];
      const spreadCalls = [];
      const renderer = createMockRenderer({
        setSpread(s) { spreadCalls.push(s); },
        currentLocation: { anchor: 'p:0:10', spineIndex: 0, offset: 10, href: 'ch.xhtml', percentage: 50 }
      });
      const { ReaderUi, document } = createReaderUiHarness({
        Utils: { ...global.Utils, findTocItem: () => ({ label: '章节一' }), getTocItemLabel: (it) => it?.label || '' },
        Bookmarks: {
          closePanel() {},
          async toggle() { throw new Error('bookmark failed'); },
          async isBookmarked() { return false; }
        },
        EpubStorage: {
          async savePreferences(p) {
            if (p.theme === 'dark') throw new Error('storage failed');
            savedPrefs.push(p);
          },
          subscribeSync: () => () => {}
        }
      });
      const state = {
        prefs: { paragraphIndent: false, spread: 'none', layout: 'paginated', fontSize: 18, lineHeight: 1.8, fontFamily: '', theme: 'light' },
        isBookLoaded: true,
        renderer,
        book: { toc: [] }
      };
      const ui = ReaderUi.createReaderUi({
        state,
        featureHooks: {
          toggleBookmark: async () => { throw new Error('bookmark failed'); },
          isBookmarked: async () => false
        }
      });
      ui.bindRuntime({ next() {}, prev() {}, setLayout() {}, setSpread(s) { spreadCalls.push(s); }, displayPercentage() {} }, {});
      ui.syncPrefsToControls();

      document.getElementById('btn-bookmark').click();
      await flushAsync();
      assert.ok(warnings.some((w) => /toggle bookmark failed/.test(w)));

      ui.applyTheme('dark');
      await flushAsync();
      assert.equal(document.documentElement.attrs['data-theme'], 'dark');
      assert.ok(warnings.some((w) => /save preferences failed/.test(w)));

      const indentCheck = document.getElementById('paragraph-indent-checkbox');
      assert.equal(indentCheck.checked, false);
      indentCheck.checked = true;
      indentCheck.dispatch('change', { target: indentCheck });
      assert.equal(state.prefs.paragraphIndent, true);
      assert.equal(renderer.typographyCalls.at(-1).paragraphIndent, true);

      const spreadSel = document.getElementById('spread-select');
      assert.equal(spreadSel.value, 'none');
      spreadSel.value = 'auto';
      spreadSel.dispatch('change', { target: spreadSel });
      assert.deepEqual(spreadCalls, ['auto']);
      assert.equal(savedPrefs.at(-1).spread, 'auto');
      ui.unmount();
    } finally {
      console.warn = origWarn;
    }
  });

  test.it('vertical-rl 竖排模式下左右方向键自动反转为 ArrowLeft=next / ArrowRight=prev', () => {
    const calls = [];
    const { ReaderUi } = createReaderUiHarness();
    const state = {
      prefs: { theme: 'light' },
      isBookLoaded: true,
      book: { writingMode: 'vertical-rl' }
    };
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({ next() { calls.push('next'); }, prev() { calls.push('prev'); } }, {});
    const mkEvt = (key) => ({ key, preventDefault() {}, stopImmediatePropagation() {} });

    ui.handleKeyNav(mkEvt('ArrowLeft'));
    ui.handleKeyNav(mkEvt('ArrowRight'));
    ui.handleKeyNav(mkEvt('PageDown'));
    ui.handleKeyNav(mkEvt('PageUp'));
    assert.deepEqual(calls, ['next', 'prev', 'next', 'prev']);
    ui.unmount();
  });

  test.it('跨标签变更 homeView/homeTheme 不得触发阅读器重排/主题重绘，变更阅读器主题与字号必生效', () => {
    let syncCb = null;
    const setLayoutCalls = [];
    const setSpreadCalls = [];
    const renderer = createMockRenderer();
    const { ReaderUi } = createReaderUiHarness({
      EpubStorage: {
        subscribeSync(cb) { syncCb = cb; return () => {}; }
      }
    });
    const state = {
      prefs: { theme: 'light', homeTheme: 'light', homeView: 'grid', layout: 'paginated', spread: 'auto', fontSize: 18, lineHeight: 1.8, fontFamily: '', paragraphIndent: true, readingWidth: 'medium', customBg: '#ffffff', customText: '#333333' },
      isBookLoaded: true,
      renderer,
      book: { toc: [] }
    };
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({
      setLayout(l) { setLayoutCalls.push(l); return Promise.resolve(true); },
      setSpread(s) { setSpreadCalls.push(s); return Promise.resolve(true); }
    });
    ui.mount();
    // 清除 mount 阶段初始同步产生的一次渲染调用，仅观测跨标签 syncCb 的增量副作用
    renderer.themeVarsCalls.length = 0;
    renderer.typographyCalls.length = 0;

    // 负向：书架偏好变更不得触发阅读器任何渲染写操作
    syncCb({ type: 'prefs', prefs: { ...state.prefs, homeView: 'list', homeTheme: 'dark' } });
    assert.deepEqual(setLayoutCalls, [], '书架切换列表视图不得触发阅读器 setLayout');
    assert.deepEqual(setSpreadCalls, [], '书架偏好变更不得触发阅读器 setSpread');
    assert.equal(renderer.themeVarsCalls.length, 0, '书架切换深浅主题不得触发阅读器 setThemeVars');
    assert.equal(renderer.typographyCalls.length, 0, '书架偏好变更不得触发阅读器 setTypography');

    // 正对照：变更阅读器主题与字号必须真实下发至 renderer
    syncCb({ type: 'prefs', prefs: { ...state.prefs, theme: 'dark', fontSize: 22 } });
    assert.equal(renderer.themeVarsCalls.length, 1, '阅读器主题变更应触发一次 setThemeVars');
    assert.equal(renderer.themeVarsCalls[0].theme, 'dark');
    assert.equal(renderer.typographyCalls.length, 1, '阅读器字号变更应触发一次 setTypography');
    assert.equal(renderer.typographyCalls[0].fontSize, 22);
    ui.unmount();
  });

  test.it('Cycle 3 回归：handleKeyNav 收口 t/f 快捷键含 !e.repeat，custom 深色推导宿主栏变量', () => {
    let tocToggles = 0;
    let searchToggles = 0;
    const { ReaderUi, document } = createReaderUiHarness();
    const state = {
      prefs: { theme: 'custom', customBg: '#121318', customText: '#e5e7eb', fontSize: 18, lineHeight: 1.8, fontFamily: '' },
      isBookLoaded: true,
      renderer: createMockRenderer(),
      book: { toc: [] }
    };
    const ui = ReaderUi.createReaderUi({
      state,
      featureHooks: {
        toggleToc: () => { tocToggles++; },
        toggleSearch: () => { searchToggles++; }
      }
    });
    ui.bindRuntime({}, {});
    ui.applyTheme('custom', false);
    assert.equal(document.documentElement.style.getPropertyValue('--bg-primary'), '#141414', '深色 customBg 应派生暗色宿主面板变量');
    assert.equal(document.documentElement.style.getPropertyValue('--text-primary'), '#e8e6e3');

    ui.applyTheme('light', false);
    assert.equal(document.documentElement.style.getPropertyValue('--bg-primary'), '', '切回内建主题应清除 custom 宿主派生变量');

    const mkKey = (key, repeat = false) => ({ key, repeat, preventDefault() {}, stopImmediatePropagation() {} });
    ui.handleKeyNav(mkKey('t', false));
    ui.handleKeyNav(mkKey('t', true));
    ui.handleKeyNav(mkKey('f', false));
    ui.handleKeyNav(mkKey('f', true));
    assert.equal(tocToggles, 1, '长按 t repeat 帧不得抖动重复切换目录');
    assert.equal(searchToggles, 1, '长按 f repeat 帧不得抖动重复切换搜索抽屉');

    let openDialog = { tagName: 'DIALOG' };
    document.querySelector = (sel) => (String(sel) === 'dialog[open]' ? openDialog : null);
    ui.handleKeyNav(mkKey('t', false));
    ui.handleKeyNav(mkKey('f', false));
    assert.equal(tocToggles, 1, '<dialog open> 打开期间应拦截 T 键');
    assert.equal(searchToggles, 1, '<dialog open> 打开期间应拦截 F 键');

    openDialog = null;
    ui.handleKeyNav(mkKey('t', false));
    ui.handleKeyNav(mkKey('f', false));
    assert.equal(tocToggles, 2);
    assert.equal(searchToggles, 2);
    ui.unmount();
  });

  test.it('导航历史按钮与 Alt+ArrowLeft/Right 快捷键及 unmount 清理挂起 resize 状态', () => {
    const { ReaderUi, document, window } = createReaderUiHarness();
    const state = {
      prefs: { theme: 'light', fontSize: 18, lineHeight: 1.8, fontFamily: '', layout: 'paginated', spread: 'auto' },
      isBookLoaded: true,
      isResizing: false,
      renderer: createMockRenderer(),
      book: { toc: [] }
    };
    const calls = [];
    const runtime = {
      goBack() { calls.push('back'); },
      goForward() { calls.push('forward'); }
    };
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime(runtime, {});
    ui.mount();

    const btnBack = document.getElementById('btn-nav-back');
    const btnFwd = document.getElementById('btn-nav-forward');
    ui.updateHistoryButtons({ canGoBack: true, canGoForward: false });
    assert.equal(btnBack.disabled, false);
    assert.equal(btnFwd.disabled, true);

    btnBack.click();
    btnFwd.click();
    ui.handleKeyNav({ key: 'ArrowLeft', altKey: true, repeat: false, preventDefault() {}, stopImmediatePropagation() {} });
    ui.handleKeyNav({ key: 'ArrowRight', altKey: true, repeat: false, preventDefault() {}, stopImmediatePropagation() {} });
    assert.deepEqual(calls, ['back', 'forward', 'back', 'forward']);

    // resize 期间触发 unmount 必须清理 state.isResizing 且不挂载 resizePromise
    window.dispatchEvent('resize');
    assert.equal(state.isResizing, true);
    assert.equal('resizePromise' in state, false);
    ui.unmount();
    assert.equal(state.isResizing, false);
  });

  test.it('v3.10.0 回归：长按节流帧必调 preventDefault、Ctrl+Wheel 放行、触控板惯性不连翻、滚动 ArrowDown 与 closeAllPanels 不误杀搜索导航', () => {
    const { ReaderUi, document } = createReaderUiHarness();
    const state = {
      prefs: { theme: 'light', fontSize: 18, lineHeight: 1.8, fontFamily: '', layout: 'paginated', spread: 'auto' },
      isBookLoaded: true,
      isResizing: false,
      renderer: createMockRenderer(),
      book: { toc: [], metadata: {} }
    };
    let nextCalls = 0;
    let scrollSteps = [];
    let closeSearchCalls = 0;
    const runtime = {
      next() { nextCalls++; },
      prev() {},
      scrollByStep(d) { scrollSteps.push(d); },
      scrollToEdge() {}
    };
    const ui = ReaderUi.createReaderUi({
      state,
      featureHooks: { closeSearch: () => { closeSearchCalls++; } }
    });
    ui.bindRuntime(runtime, {});
    ui.mount();

    // 1) 长按重复键在 120ms 节流帧也必须调用 preventDefault
    let prevented = 0;
    const mkRepeat = () => ({ key: 'PageDown', repeat: true, preventDefault() { prevented++; }, stopImmediatePropagation() {} });
    ui.handleKeyNav(mkRepeat());
    ui.handleKeyNav(mkRepeat());
    assert.equal(prevented, 2, '节流早退帧也必须调用 preventDefault 防止双倍跳滚');

    // 2) Ctrl+Wheel 捏合缩放不拦截翻页
    let ctrlPrevented = false;
    const ctrlHandled = ui.handleWheelNav({ deltaY: 120, ctrlKey: true, preventDefault() { ctrlPrevented = true; } });
    assert.equal(ctrlHandled, false);
    assert.equal(ctrlPrevented, false, 'Ctrl+Wheel 不得被翻页拦截');

    // 3) 触控板衰减惯性尾波不连翻多页
    const prevNext = nextCalls;
    ui.handleWheelNav({ deltaY: 50, deltaMode: 0, preventDefault() {} });
    ui.handleWheelNav({ deltaY: 40, deltaMode: 0, preventDefault() {} });
    ui.handleWheelNav({ deltaY: 30, deltaMode: 0, preventDefault() {} });
    assert.equal(nextCalls - prevNext, 1, '连续衰减惯性流仅翻 1 页');

    // 4) 滚动模式 ArrowDown/ArrowUp 走 runtime.scrollByStep
    state.prefs.layout = 'scrolled';
    ui.handleKeyNav({ key: 'ArrowDown', repeat: false, preventDefault() {}, stopImmediatePropagation() {} });
    ui.handleKeyNav({ key: 'ArrowUp', repeat: false, preventDefault() {}, stopImmediatePropagation() {} });
    assert.deepEqual(scrollSteps, [96, -96]);

    // 5) 搜索抽屉未打开时 closeAllPanels 不得误调 closeSearch 销毁浮动导航条
    ui.closeAllPanels();
    assert.equal(closeSearchCalls, 0);
    document.getElementById('search-panel').classList.add('open');
    ui.closeAllPanels();
    assert.equal(closeSearchCalls, 1);

    ui.unmount();
  });

  test.it('T14: flushReflowBeforeNav flushes pending resize({ restoreAnchor: false }) and typography synchronously without state.resizePromise', () => {
    const clock = createFakeClock();
    const { ReaderUi, document, window } = createReaderUiHarness({ clock });
    const calls = [];
    const renderer = createMockRenderer();
    renderer.resize = (arg) => calls.push({ type: 'resize', arg });
    renderer.setTypography = (patch) => calls.push({ type: 'typography', fontSize: patch.fontSize });

    const state = {
      prefs: { theme: 'light', fontSize: 18, lineHeight: 1.8, fontFamily: '', layout: 'paginated', spread: 'auto' },
      isBookLoaded: true,
      isResizing: false,
      currentStableAnchor: 'p:0:500',
      renderer,
      book: { toc: [] }
    };
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({}, {});
    ui.mount();

    assert.equal(typeof ui.flushReflowBeforeNav, 'function', 'ReaderUi 必须导出 flushReflowBeforeNav()');

    // 触发窗口 resize 与字号防抖
    window.dispatchEvent('resize');
    assert.equal(state.isResizing, true);
    assert.equal('resizePromise' in state, false, '不得再向 state 挂载跨层 resizePromise');

    const fsSlider = document.getElementById('font-size-slider');
    fsSlider.value = '24';
    fsSlider.dispatchEvent('input', { target: fsSlider });

    assert.equal(calls.length, 0, '防抖期内尚未刷入渲染器');

    const didFlush = ui.flushReflowBeforeNav();
    assert.equal(didFlush, true);
    assert.equal(state.isResizing, false);
    assert.equal(calls.length, 2, 'flushReflowBeforeNav 必须同步应用挂起的字号与 resize');
    assert.equal(calls[0].type, 'typography');
    assert.equal(calls[0].fontSize, 24);
    assert.equal(calls[1].type, 'resize');
    assert.equal(calls[1].arg?.restoreAnchor, false, 'flushReflowBeforeNav 调用 resize 必须传 { restoreAnchor: false } 且不回滚旧 _preResizeAnchor');

    // 再次调用应为 no-op，且定时器到期不得重复触发
    assert.equal(ui.flushReflowBeforeNav(), false);
    clock.advance(500);
    assert.equal(calls.length, 2, '已 flush 的防抖定时器不得二次触发');

    ui.unmount();
  });

  test.it('T17: 全局点击白名单保护 #search-nav-bar 且 Escape 严格分层（dialog → 抽屉/浮窗 → #search-nav-bar）', () => {
    const { ReaderUi, document } = createReaderUiHarness();
    const closeCalls = [];
    const searchPanel = document.getElementById('search-panel');
    const searchNavBar = document.getElementById('search-nav-bar');
    const navNextBtn = document.createElement('button');
    navNextBtn.id = 'btn-search-nav-next';
    searchNavBar.appendChild(navNextBtn);

    const selToolbar = document.getElementById('selection-toolbar');

    const state = {
      prefs: { theme: 'light', fontSize: 18, lineHeight: 1.8, fontFamily: '', layout: 'paginated', spread: 'auto' },
      isBookLoaded: true,
      renderer: createMockRenderer(),
      book: { toc: [] }
    };
    const ui = ReaderUi.createReaderUi({
      state,
      featureHooks: {
        closeSearch: (opts) => {
          closeCalls.push(opts?.navOnly ? 'nav' : 'drawer');
          if (opts?.navOnly) searchNavBar.classList.add('is-hidden');
          else searchPanel.classList.remove('open');
        },
        closeFloatingPanels: () => {
          closeCalls.push('floating');
          selToolbar.classList.remove('show');
        }
      }
    });
    ui.bindRuntime({}, {});
    ui.mount();

    // 1. 搜索抽屉打开时点击 #search-nav-bar 内按钮不得触发 closeAllPanels()
    searchPanel.classList.add('open');
    document.dispatchEvent('click', { target: navNextBtn });
    assert.equal(searchPanel.classList.contains('open'), true, '点击 #search-nav-bar 不得误关面板');
    assert.deepEqual(closeCalls, []);

    // 2. 分层 Escape：先关抽屉（不动浮条），再按 Escape 才关 #search-nav-bar
    const mkEsc = () => ({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
    ui.handleKeyNav(mkEsc());
    assert.equal(searchPanel.classList.contains('open'), false);
    assert.equal(searchNavBar.classList.contains('is-hidden'), false, '首次 Escape 仅关抽屉，保留 #search-nav-bar');
    assert.equal(closeCalls.includes('nav'), false);

    // 3. 浮窗（#selection-toolbar.show）打开时 Escape 先关浮窗不动 #search-nav-bar
    closeCalls.length = 0;
    selToolbar.classList.add('show');
    ui.handleKeyNav(mkEsc());
    assert.equal(selToolbar.classList.contains('show'), false);
    assert.equal(searchNavBar.classList.contains('is-hidden'), false, '有浮窗时 Escape 先关浮窗不动 #search-nav-bar');
    assert.deepEqual(closeCalls, ['floating']);

    // 4. 无抽屉且无浮窗时，Escape 关闭 #search-nav-bar
    closeCalls.length = 0;
    ui.handleKeyNav(mkEsc());
    assert.equal(searchNavBar.classList.contains('is-hidden'), true);
    assert.deepEqual(closeCalls, ['nav']);

    ui.unmount();
  });

  test.it('T18: 侧栏抽屉打开屏蔽方向键/Space 翻页穿透，支持 Shift+Space 上翻，progressSlider 补 pointercancel', () => {
    const { ReaderUi, document } = createReaderUiHarness();
    const navCalls = [];
    const state = {
      prefs: { theme: 'light', fontSize: 18, lineHeight: 1.8, fontFamily: '', layout: 'paginated', spread: 'auto' },
      isBookLoaded: true,
      isScrubbing: false,
      renderer: createMockRenderer(),
      book: { toc: [], metadata: {} }
    };
    const ui = ReaderUi.createReaderUi({ state });
    ui.bindRuntime({
      next() { navCalls.push('next'); },
      prev() { navCalls.push('prev'); },
      scrollByStep(d) { navCalls.push(`scroll:${d}`); },
      scrollToEdge(edge) { navCalls.push(`edge:${edge}`); },
      goBack() { navCalls.push('back'); },
      goForward() { navCalls.push('forward'); },
      displayPercentage() {}
    });

    const mkEvt = (key, extra = {}) => ({
      key,
      preventDefault() {},
      stopImmediatePropagation() {},
      ...extra
    });

    // 1. Shift+Space 上翻、Space 下翻
    ui.handleKeyNav(mkEvt(' ', { shiftKey: true }));
    ui.handleKeyNav(mkEvt(' '));
    assert.deepEqual(navCalls, ['prev', 'next'], 'Shift+Space 应上翻，Space 应下翻');

    // 2. 侧栏抽屉打开期间屏蔽方向键/Space/PageUp/PageDown/Home/End/Alt+Arrow 翻页穿透
    navCalls.length = 0;
    document.getElementById('settings-panel').classList.add('open');
    ui.handleKeyNav(mkEvt('ArrowRight'));
    ui.handleKeyNav(mkEvt('ArrowLeft'));
    ui.handleKeyNav(mkEvt(' '));
    ui.handleKeyNav(mkEvt(' ', { shiftKey: true }));
    ui.handleKeyNav(mkEvt('PageDown'));
    ui.handleKeyNav(mkEvt('PageUp'));
    ui.handleKeyNav(mkEvt('ArrowLeft', { altKey: true }));
    state.prefs.layout = 'scrolled';
    ui.handleKeyNav(mkEvt('ArrowDown'));
    ui.handleKeyNav(mkEvt('Home'));
    assert.deepEqual(navCalls, [], '侧栏打开时不得穿透触发正文翻页或滚动');

    // 关闭抽屉后恢复正常
    document.getElementById('settings-panel').classList.remove('open');
    state.prefs.layout = 'paginated';
    ui.handleKeyNav(mkEvt('ArrowRight'));
    assert.deepEqual(navCalls, ['next']);

    // 3. progressSlider pointercancel 复位 isScrubbing 并释放焦点
    const slider = document.getElementById('progress-slider');
    let blurred = 0;
    slider.blur = () => { blurred++; };
    slider.value = '42';
    slider.dispatch('input', { target: slider });
    assert.equal(state.isScrubbing, true);
    slider.dispatch('pointercancel');
    assert.equal(state.isScrubbing, false, 'pointercancel 必须复位 isScrubbing');
    assert.equal(blurred, 1, 'pointercancel 应释放滑块焦点');

    ui.unmount();
  });
});
