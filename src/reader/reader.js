/**
 * reader.js — EPUB Reader 入口编排层
 *
 * 职责：仅负责按序初始化各模块与三层内核，串联生命周期，处理 URL 参数启动。
 * 业务逻辑一律委托给各子层：
 *   - ReaderUi         : DOM 渲染与交互绑定
 *   - ReaderPersistence: 位置/时间/速度持久化
 *   - ReaderRuntime    : 原生引擎生命周期、状态容器与阅读行为
 */
(function () {
  'use strict';

  /**
   * 创建子模块统一生命周期代理。
   * mount/unmount 遍历所有子模块，调用其 mount?.(context) / unmount?.()。
   *
   * @returns {{ mount: Function, unmount: Function }}
   */
  function createModuleLifecycle() {
    const modules = [ImageViewer, Annotations, TOC, Search, Bookmarks, Highlights];

    function invoke(module, method, ...args) {
      if (!module || typeof module[method] !== 'function') return;
      try {
        const lifecycleResult = module[method](...args);
        Promise.resolve(lifecycleResult).catch((e) => {
          console.error(`[Lifecycle] ${method} failed for module:`, module, e);
        });
      } catch (e) {
        console.error(`[Lifecycle] ${method} failed for module:`, module, e);
      }
    }

    return {
      mount(context) {
        modules.forEach((module) => invoke(module, 'mount', context));
      },
      unmount() {
        modules.forEach((module) => invoke(module, 'unmount'));
      }
    };
  }

  async function bootstrap() {
    // ── 子模块 init（各模块注册内部状态） ──────────────────────────────────────
    ImageViewer.init();
    Annotations.init();
    TOC.init();
    Search.init();
    Bookmarks.init();
    Highlights.init();

    // ── 状态实例化 ────────────────────────────────────────────────────────────
    const state = ReaderRuntime.createReaderState();

    // ── 加载偏好到 state.prefs ────────────────────────────────────────────────
    try {
      const prefs = await EpubStorage.getPreferences();
      if (prefs && typeof prefs === 'object') {
        state.prefs = { ...state.prefs, ...prefs };
      }
    } catch (e) {
      console.warn('[Reader] load preferences failed:', e);
    }

    // ── 子层实例化（依赖注入，state 作为唯一数据总线） ─────────────────────────
    const ui          = ReaderUi.createReaderUi({ state });
    const persistence = ReaderPersistence.createReaderPersistence({ state, ui });
    const runtime     = ReaderRuntime.createReaderRuntime({
      state,
      ui,
      persistence,
      moduleLifecycle: createModuleLifecycle()
    });

    // ── 绑定 runtime（注册所有 DOM 事件监听） ─────────────────────────────────
    ui.bindRuntime(runtime, persistence);

    // ── 各层 mount ────────────────────────────────────────────────────────────
    ui.mount();
    persistence.mount();
    await runtime.mount();

    let unsubscribeDeletion = null;
    const attachDeletionSub = () => {
      if (unsubscribeDeletion) return;
      unsubscribeDeletion = EpubStorage.subscribeBookDeletion((deletedBookId) => {
        if (!runtime.discardDeletedBook(deletedBookId)) return;
        ui.showLoadError('这本书已从书架删除。若要继续阅读，请重新导入 EPUB 文件。');
      });
    };
    attachDeletionSub();

    window.addEventListener('pagehide', () => {
      if (typeof unsubscribeDeletion === 'function') {
        unsubscribeDeletion();
        unsubscribeDeletion = null;
      }
    });
    window.addEventListener('pageshow', (e) => {
      if (e?.persisted) attachDeletionSub();
    });

    // ── URL 参数启动：bookId → 直接从缓存打开 ────────────────────────────────
    const params      = new URLSearchParams(window.location.search);
    const bookIdParam = params.get('bookId');
    const targetCfi   = params.get('target');

    if (bookIdParam) {
      await runtime.loadFileByBookId(bookIdParam, { targetCfi });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    bootstrap().catch((err) => {
      console.error('[Reader] bootstrap failed:', err);
    });
  });
})();
