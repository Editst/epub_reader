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

    // ── 单向 FeatureHooks 依赖注入（消除三层内核对业务模块的反向硬耦合） ─────
    const featureHooks = {
      onChapterChange: (href) => typeof TOC !== 'undefined' && TOC.setActive?.(href),
      isBookmarked: (anchor, chapter, progress, spineIndex) =>
        typeof Bookmarks !== 'undefined' && Bookmarks.isBookmarked
          ? Bookmarks.isBookmarked(anchor, chapter, progress, spineIndex)
          : false,
      toggleBookmark: (anchor, chapter, progress, spineIndex) =>
        typeof Bookmarks !== 'undefined' && Bookmarks.toggle
          ? Bookmarks.toggle(anchor, chapter, progress, spineIndex)
          : undefined,
      toggleToc: () => typeof TOC !== 'undefined' && TOC.toggle?.(),
      closeToc: () => typeof TOC !== 'undefined' && TOC.close?.(),
      toggleSearch: () => typeof Search !== 'undefined' && Search.togglePanel?.(),
      closeSearch: () => typeof Search !== 'undefined' && Search.closePanel?.(),
      closeBookmarks: () => typeof Bookmarks !== 'undefined' && Bookmarks.closePanel?.(),
      closeFloatingPanels: () => typeof Highlights !== 'undefined' && Highlights.closePanels?.(),
      tryHandleLinkClick: (payload) =>
        typeof Annotations !== 'undefined' && Annotations.tryHandleLinkClick
          ? Annotations.tryHandleLinkClick(payload)
          : false
    };

    // ── 子层实例化（依赖注入，state 作为唯一数据总线） ─────────────────────────
    const ui          = ReaderUi.createReaderUi({ state, featureHooks });
    const persistence = ReaderPersistence.createReaderPersistence({ state, ui, featureHooks });
    const runtime     = ReaderRuntime.createReaderRuntime({
      state,
      ui,
      persistence,
      featureHooks,
      moduleLifecycle: createModuleLifecycle()
    });

    // ── 先同步绑定全部交互（按钮 / 拖放 / 文件选择），再异步加载偏好 ──────────
    ui.bindRuntime(runtime, persistence);
    ui.mount();
    persistence.mount();
    await runtime.mount();

    try {
      const prefs = await EpubStorage.getPreferences();
      if (prefs && typeof prefs === 'object') {
        state.prefs = { ...state.prefs, ...prefs };
        // 用户在偏好返回前已触发打开流程时，不覆盖其预加载状态。
        if (!state.currentBookId) ui.syncPrefsToControls();
      }
    } catch (e) {
      console.warn('[Reader] load preferences failed:', e);
    }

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
      if (e?.persisted) {
        attachDeletionSub();
        persistence.ensureReadingTimer?.();
        if (state.currentBookId && state.isBookLoaded && typeof EpubStorage.getBookMeta === 'function') {
          const restoredBookId = state.currentBookId;
          const restoredEpoch = state.bookEpoch || '';
          Promise.all([
            EpubStorage.getBookMeta(restoredBookId).catch(() => undefined),
            typeof EpubStorage.getPreferences === 'function' ? EpubStorage.getPreferences().catch(() => null) : Promise.resolve(null)
          ]).then(([freshMeta, freshPrefs]) => {
            if (freshMeta === null || (freshMeta && restoredEpoch && freshMeta.epoch && freshMeta.epoch !== restoredEpoch)) {
              if (runtime.discardDeletedBook(restoredBookId)) {
                ui.showLoadError('这本书已从书架删除。若要继续阅读，请重新导入 EPUB 文件。');
              }
              return;
            }
            if (freshPrefs && typeof ui.applyExternalPreferences === 'function') {
              ui.applyExternalPreferences(freshPrefs);
            }
          }).catch((err) => {
            console.warn('[Reader] bfcache pageshow reconcile failed:', err);
          });
        }
      }
    });

    if (typeof EpubStorage.replayPendingFlushes === 'function') {
      await EpubStorage.replayPendingFlushes().catch((err) => {
        console.warn('[Reader] replayPendingFlushes failed:', err);
      });
    }

    // ── URL 参数启动：bookId → 直接从缓存打开 ────────────────────────────────
    const params      = new URLSearchParams(window.location.search);
    const bookIdParam = params.get('bookId');
    const targetCfi   = params.get('target');

    if (bookIdParam && !state.currentBookId && !runtime.hasPendingOpen()) {
      await runtime.loadFileByBookId(bookIdParam, { targetCfi });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    bootstrap().catch((err) => {
      console.error('[Reader] bootstrap failed:', err);
    });
  });
})();
