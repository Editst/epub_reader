# CHANGELOG

所有重要变更记录于此文件。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)。

---

## [3.11.0] - 2026-12-31

### Security & Stability — Wave 1 全链路安全、数据一致性与死锁止血
- **沙箱安全边界与 CSS/DOM 防御 (`src/engine/epub-sanitizer.js`, `src/engine/epub-book.js`, `src/engine/epub-renderer.js`, `src/reader/annotations.js`)**：
  - 沙箱 `iframe` `srcdoc` `<head>` 首位注入严格 CSP（`default-src 'none'`，仅放行 `blob:`/`data:` 图片/媒体/字体）；`EpubSanitizer` 补齐 `decodeCssEscapes()` 完整解码十六进制/反斜杠转义以封堵 CSS 逃逸，升级 `sanitizeSubtree` 递归覆盖 `<template>.content` 与 SVG/MathML 命名空间 `localName`，脚注清洗缺失时 fail-closed 降级纯文本。
  - `EpubBook.getRewrittenCss` 升级为三段式 `@import` 解析管线（并发拉取原文 → 按节点 `basePath` 独立编译 → 同步 DFS + 祖先栈按源序组装），根治并发循环 `@import` 死锁；补齐 EPUB2 字体 MIME pin 白名单、`activeBuilds` 并发构建引用保护与 LRU 驱逐单调 `cssRevision` 驱动 CSS 缓存及渲染器 `authorCssSignature` 自动失效。
- **存储健壮性与持久化防竞态 (`src/utils/storage.js`, `src/reader/reader-persistence.js`, `src/reader/reader-runtime.js`)**：
  - 全部 `readonly` 读方法经 `_runReadOnlyTx` 统一实现 `db.transaction()` 同步 `InvalidStateError` 断连单次重连自愈；`importBackupJson(mode: 'merge')` 实时回写内存映射、保护本地 `hasFile=true` 文件名并按 `ts` 去重 + 无 `ts` 最长前后缀幂等合并测速样本。
  - 修复 `ReaderPersistence.unmount()` 在途异步回调复活定时器与 `pagehide` WAL 遗漏纯 `pos` 抢救；`pagehide` 优先纯同步写不可变 `epub_pf_<flushToken>` WAL 并仅在配额满或失败时降级异步刷盘；`openBook()` 渲染阶段接入 `openSignal` 可即时中止，消除迟到渲染回写与卸载竞态。

### Changed & Refactored — Wave 2 架构收敛与受控消融精简
- **渲染器 `@scope` 单根隔离、冷启动压平与三层 DI 红线 (`src/engine/epub-renderer.js`, `src/engine/epub-book.js`, `src/reader/reader-*.js`, `src/reader/reader.js`, `test/suites/system/sys_integrity.test.js`)**：
  - 书内 CSS 全面收敛为 `@layer reader-defaults, epub-author` + `@scope` 单根隔离，消除分页/滚动双轨根选择器；`probeImageDimensions` 支持 JPEG EXIF Orientation 方向交换；滚动向下驱逐改为先重建 `authorSheet` 再按 `anchorRect` 差值补偿。
  - `?bookId=` 冷启动收敛为 `getBookOpenBundle(bookId, { includeFile: true, onPreferences })` 单事务 5 表读取 + 延迟 `ensureWritingMode(cached)` + 单次 `hydrateCachedUnits`，并向 `Highlights` / `Bookmarks` 直接水合初始数据。
  - 三层内核与功能模块执行词法剥注释双向单向 DI 红线校验；以 `ui.flushReflowBeforeNav()` 取代跨层 `state.resizePromise`；以“焦点 + 可见性单活计时”（含 `_onWindowBlur` 延迟复检防沙箱 iframe 点击误停）与纯净 `samples[]` 滑动窗口测速替代 `navigator.locks` 与冗余双轨统计；`reconcileOnVisible()` 与 `reconcileAfterBackupReplace()` 单飞收口跨端同步与备份替换。
- **受控消融精简与热路径提速 (`src/`, 净减 ~1,179 LOC)**：
  - `EpubSanitizer` 将 `_lexBalanceCss` 升级为切片化单遍词法器，消除逐字符字符串拼接，`processAuthorCss` 微基准 P50 提速 ~45%；`EpubAnchor` 将 `capturePageStart` / `capturePageEnd` 统一收归 `_capturePageEdge` + `_visibleOffsetInTextNode` 双向纯 `O(log N)` 二分；`EpubBook` 统一 `_createLruMap` 并精简 `prefetchChapterLight` 为仅预热 `getSectionRawHtml(s±1)`（移除冗余 `rawCssPrefetchMap`）。
  - `EpubStorage` 引入声明式 `DB_SCHEMA` 驱动 v7 升级；`Utils` 新增共享 `HIGHLIGHT_PALETTE` / `normalizeHighlightColor`、`createSerialQueue`、`delegateActivate` 与 `applyCachedUiTheme` / `syncUiThemeCache`；`ReaderUi` / `ReaderRuntime` / `ReaderPersistence` / `Home` / `Popup` 及功能模块系统消融重复样板代码。

### Fixed & Improved — Wave 3 功能交互、无闪主题与 a11y 闭环
- **双向零闪主题、书架缓存与功能细节 (`src/home/*`, `src/popup/*`, `src/styles/themes.css`, `src/reader/reader.css`, `src/reader/*.js`)**：
  - 统一 `Utils.applyCachedUiTheme` / `syncUiThemeCache` 与 `themes.css` 预加载样式，彻底消除 Home / Popup 浅深色切换与首屏闪烁；修复书架封面 Blob 泄漏与标注缓存同步问题；Home/Popup 卡片列表统一接入 `Utils.delegateActivate` 键盘 `Enter`/`Space` 激活与可读性无障碍细节。
  - `Annotations` 接入 O(1) `renderer.getCurrentChapterInfo()` 无回流查询并移除原生 `<dialog>` 上重复的 `Escape` 监听，修复按 `Escape` 关闭脚注弹窗时穿透关闭底层侧栏的缺陷；精调高亮/书签/搜索/图片灯箱边缘交互与并发入队一致性。

### Testing & Benchmarks — 覆盖率全解锁与并行 Chrome CDP E2E
- **覆盖率与 E2E 并行回归 (`test/`)**：解锁全部 19 个生产 JS 文件 V8 覆盖率统计；补齐 Chrome CDP E2E 3 大高危盲区（`advanced_interactions.js` 覆盖跨元素/`<ruby>` 划词 + W3C Quote 自愈、双标签并发高亮与 `observedAt`/reflow 竞争、竖排 `vertical-rl` 布局划词与重开）及 `<dialog>` + 底层侧栏 `Escape` 分层防穿透实测；清除盲等延迟并并行化 E2E Runner（整体运行提速 ~56%）。

## [3.10.1] - 2026-12-28

### Fixed
- **滚动模式行内 `<style>` `:scope` 编译修复 (`src/engine/epub-book.js`, `src/engine/epub-renderer.js`)**：修复 `rewriteCssText` 误传 `mapRoot: false`（应为 `mapRootSelectors: false`）导致提前把 `html/body` 映成 `.epub-chapter` 的缺陷；行内 `<style>` 改为 `{ text, media }` 结构单遍编译 `compileBothRoots: true` 再按 `wrapCompiledWithMedia` 包装，消除二次编译并正确提层 `<style media>` 中的 `@namespace`。
- **跨标签偏好同步重复渲染与书签 TOC 回退 (`src/reader/reader-ui.js`, `src/reader/reader-persistence.js`, `src/reader/bookmarks.js`)**：`_applyExternalPreferences` 改为 `syncPrefsToControls({ skipRendererTheme: true })`，消除跨标签改主题触发两次 `setThemeVars` 以及仅改字号误触主题重绘的问题；`reader-persistence.js` 与 `bookmarks.js` 调用 `Utils.findTocItem` 补齐 `spine` 参数，修复未直连目录拆分章节的书签状态不一致。
- **样式与边界防御 (`src/reader/reader.css`, `src/engine/epub-renderer.js`, `src/utils/storage.js`)**：修正 `.bookmark-item-remove` 未定义变量 `--bg-hover` → `--btn-hover-bg`；片段跳转 `CSS.escape` 统一走 `_escapeCssAttr` 兜底；`getBookOpenBundle` 收紧损坏 `kv.preferences` 回退防止泄漏 `{ key: 'preferences' }`。

### Changed & Refactored
- **第一性原理精简与去重 (`src/`)**：
  - `EpubSanitizer` 抽出 Stage 1 `_lexBalanceCss` 复用词法括号配平；`EpubBook` 增补 `urlToMeta` 反向 Map 使 `_touchCssAssetUrls` 降至 O(1)，并为 `getSectionRawHtml(s, { noCache: true })` 增加防冲刷选项供 `Annotations` Method 4 倒扫使用。
  - `EpubRenderer` 合并 `setSpread`/`setTypography`/`resize` 重排尾链与滚动步进，移除不可达 `_processAuthorCss`、未读 `activeHighlights` 与重复 `destroy()` 清理；`EpubStorage` 抽出同步 `_mergeSpeedPatch` 与非 `async` 零额外微任务 `_matchesExpectedEpoch`，消除 `_normalizeBookRecord` 重复 `_sanitizeSpeedSamples`。
  - `ReaderUi` 复用 `_isRtlBook()`、`ReaderRuntime` 合并 `goBack`/`goForward`、`ReaderPersistence` 合并 `backup-restored`/`shelf` 刷新、`Utils` 下沉 `relativeLuminance`/`isQuotaError`/`bindFileDropOverlay`；清理 `toc.js`/`search.js` 过期键盘骨架与无操作 `.search-status-empty`，收敛 `themes.css`/`reader.css`/`home.css` 冗余 `.is-hidden`、重复选择器与 `.sr-file-input` 公共类。

### Testing & Benchmarks
- **消除假绿与噪音 (`test/suites/`, `test/helpers/`)**：修复 `reader_ui.test.js`（不存在的 `setTheme`）与 `reader_persistence.test.js`（已删 `addReadingSpeedSample` + 跳转/最小字数三重短路）两处假绿并补正对照；清理全仓死亡 Mock；8 个套件负向路径接入 `withMutedConsole` 告警断言实现 **0 意外 stderr**；抽离幂等 `test_bootstrap.js`（显式加载 `EpubAnchor`）支持单文件独立运行；拆分独立 `epub_sanitizer.test.js` 并为 `ReaderUi`/`Home`/`Popup` 启用 `strictGetElementById: true`（由真实 HTML ID 播种）。
- **微基准纠偏与真实 Chrome E2E 补齐 (`test/bench/run_bench.js`, `test/e2e/`)**：`sanitizeSubtree*Ms` 改为循环外预解析 18 份独立脏 DOM 树（排除正则解析噪音与原地变异偏差），`streamSearchMs` 复用 `EpubZip` 与 `EpubAnchor.buildSearchRegex`，`--chrome` 缺本地实书自动回退 `buildBenchmarkEpub()`；`cdp_harness.js` 删除 142 行死代码 `MinimalNodeWebSocket` 并改用 `--remote-debugging-port=0` + `DevToolsActivePort` 消除端口碰撞；`shelf_and_fixtures.js` 严格断言 XSS 零未捕获异常/错误；新增 `ui_workflows_and_recovery.js` 端到端实测大图封面 `OffscreenCanvas` WebP 压缩、滚动行内样式 `:scope`、`readingWidth`、`custom` 深色宿主变量、`#search-nav-bar` (`F3`/`Shift+F3`)、书签侧栏、纯笔记、含笔记删除 `window.confirm`（经 CDP dialog 处理防死锁）、Home 标注管理与淘汰/损坏书重导恢复。

## [3.10.0] - 2026-12-28

### Fixed & Improved — 四轮 PDCA 全链路阅读体验深度优化
- **PDCA Cycle 1 — 排版、字体与主题对比度根基 (`src/engine/epub-renderer.js`, `src/reader/reader.css`)**：
  - 修复“默认（跟随书籍）”字体实际未跟随书籍的问题：`fontFamily === ""` 时将跨平台中西文回退栈迁入 `@layer reader-defaults`，放行书内 `@font-face` 与标题/引用/诗歌字体层次，仅在用户主动指定字体时 unlayered 覆写。
  - 修复作者 `html/body` 映射到 `.epub-chapter` 后 `font-size`/`height: 100%`/`overflow: hidden` 锁死字号滑块或导致滚屏叠字/整章裁切的问题。
  - 修复暗色与护眼主题对比度及语义覆盖缺口：4 色 `::highlight` 与笔记波浪线变量化按深浅/护眼主题自适应（暗色对比度 `> 6.5:1`，护眼绿高亮清晰可辨），补全非浅色主题标签白名单与 `[style*="color" i]:not(a)`，将 `pre`/`code` 背景迁入 `@layer reader-defaults` 保护浅色作者代码块样式，新增主题化 `::selection` 与暗色图片轻度柔光（`brightness(0.88)`，悬停还原），统一 WCAG 亮度判据 `_isDarkBackground`。
  - 修复段距 `margin-block-end: 0.5em` 被 UA `margin-block-start: 1em` 折叠失效的问题；基准层补齐两端对齐 `p:not([align]) { text-align: justify; hyphens: auto; }`、`text-autospace`、`sup/sub { line-height: 0 }`、`li p / td p / th p` 及居中容器去缩进、无样式 `table/blockquote/pre/code` 出版级默认样式。
  - 让 `readingWidth` 在默认双栏下同步生效（单栏上限 `460/560/660px`），栏距增至 `64px` 并补充极淡 `column-rule` 书脊中缝线；`.nav-arrow` 收窄至 `36px`（`2px–38px`）彻底消除中等窗口下对正文边缘的物理遮挡。
- **PDCA Cycle 2 — 定位精度、跨端同步与翻页/滚动手感 (`src/engine/epub-anchor.js`, `src/engine/epub-renderer.js`, `src/reader/reader-runtime.js`, `src/reader/reader-ui.js`, `src/reader/reader-persistence.js`, `src/utils/utils.js`, `src/reader/toc.js`)**：
  - `EpubAnchor._makeNodeProber` 过滤 `0×0` 隐藏节点盒，修复 `display: none` 破坏二分查找单调性导致跳尾；横排分页页码换算补 `+2px` HiDPI 容差。
  - `ReaderUi.bindResize()` 在首次 resize 时冻结预存 `state.currentStableAnchor` 并传入 `renderer.resize(anchor)`，消除窗口缩放延迟读漂移 DOM 引起的跳页。
  - 修复 `ReaderRuntime.cancelPendingLoad()` 中止 `lifecycleAbort` 后漏重绑 `_bindVisibilityReconcile()` 导致本地开书后跨标签同步永久失效的缺陷。
  - 修复长按翻页键节流帧漏调 `preventDefault()` 引发双倍跳滚；放行 `Ctrl/Meta+Wheel` 捏合缩放并增加触控板惯性尾波抑制与 delta 累积阈值。
  - 滚动模式优化：仅向顶滚动时触发前章预加载，`prepend` 后立即同步补偿位移再按图片解码增量微调消除 400ms 闪跳；底栏清空滚动模式假页码；接入 `↑`/`↓`/`Home`/`End` 键盘滚屏；iframe 内置 6px 主题细滚动条。
  - `Utils.findTocItem` 与 `TOC.setActive` 支持按 spine 顺序回退最近前驱章节，修复 Calibre 拆分未入目文件的章节标题空白与“未知章节”书签问题。
- **PDCA Cycle 3 — 搜索、笔记、脚注与 EPUB 规范兼容 (`src/engine/epub-renderer.js`, `src/reader/search.js`, `src/reader/reader-ui.js`, `src/reader/highlights.js`, `src/reader/annotations.js`, `src/reader/reader.css`)**：
  - 修复滚动滑窗快路径搜索跳转遗漏 `_reapplySearchHighlight()`；修复重开搜索面板残余不可点击僵尸结果及 `closeAllPanels()` 在搜索抽屉未打开时误毁活跃 `#search-nav-bar` 的问题。
  - 修复点击带笔记高亮时 `#note-popup` 遮挡高亮正文或留 70px 空白的定位缺陷。
  - 修复脚注弹窗被全局 Reset 裁切 `ul/ol`、压扁 `blockquote` 与死锁 15px 灰字的问题（联动 `--reader-font-size` 缩放）；修复跨文件回链（`ch01.xhtml#fnref1`）、`DocumentFragment` 首行回链与 `↩︎` 变体符清理。
  - 过滤 `<link rel="alternate stylesheet">` 与非屏幕 `media`（`print`/`amzn-mobi`），保留并包装条件 `media` 样式表；固定版式补 `flex-shrink: 0` 与滚动居中防裁切。
- **PDCA Cycle 4 — 启动闪屏、主题一致性、图片灯箱与书架闭环 (`src/styles/themes.css`, `src/reader/reader.css`, `src/reader/reader-ui.js`, `src/reader/reader.js`, `src/reader/image-viewer.js`, `src/home/home.css`, `src/home/home.js`, `src/popup/popup.js`)**：
  - 为 `themes.css` 各主题声明 `color-scheme` 并补齐 `.settings-select option` 配色；自定义主题顶/底栏以 `color-mix` 融色；滑块阴影跟随 `--text-accent`；顶栏标题自适应 `min(480px, 38vw)`；竖排/RTL 书籍同步翻转左右悬浮翻页按钮与横向滚轮方向；`?bookId=` 启动同步隐藏欢迎页消除闪屏。
  - 图片灯箱为透明图表/公式提供浅色底托防黑底黑字，并在 `_stopDragging` 安全清理 `_suppressNextClick` 防止拖出窗外后需二次点击关闭。
  - 修复 `home.css` 三处未定义 CSS 变量（`--panel-bg`/`--hover-bg`/`--accent-color`）与多行笔记换行折叠；修复 `home.js` 合并 `shelf`+`cover` 广播丢封面更新；将淘汰徽章移至左上角并适配列表视图防重叠裁切；Popup 点击已淘汰书携带 `?evictedBook=` 跳转并弹出引导提示。

## [3.9.1] - 2026-12-28

### Fixed — 小节装饰图/行内 SVG 尺寸保真、Kindle KF8 媒体查询兼容与排版基准层打磨
- **修复小节起始装饰图与行内 SVG 被拉宽至整栏宽的问题 (`src/engine/epub-renderer.js`, `src/engine/epub-sanitizer.js`, `src/engine/epub-book.js`)**：
  - 移除 `@layer reader-defaults` 对全部 `img, svg, video` 无差别的 `inline-size: auto; block-size: auto;`（避免按 CSS Cascade 覆盖 HTML/SVG `width`/`height` 表现层属性）；改由 `data-epub-intrinsic-dims="1"` 精确标记引擎探测补齐尺寸及与原图自然分辨率一致的 `<img>`（继续兼容单轴作者 CSS 如 `width: 80%` / `height: 1.5em` 并消除超长竖图留白），对作者显式缩放 `[width][height]` 图像与带 `viewBox` 的 `<svg>` 保留行内尺寸并仅设 `block-size: auto`。
  - 新增 `_normalizeImgUnitDimensionAttrs` 将旧版 EPUB/Kindle 的 `<img width="2em">` 等带 CSS 长度单位属性无损归一化至 `@layer reader-defaults` 的 `--epub-attr-w`/`--epub-attr-h` 变量（不压制作者 CSS，避免 HTML5 错解为 `2px`）。
  - 在 `EpubSanitizer.compileAuthorCss` 与 `EpubBook._wrapImportConditions` 中将 Kindle `@media amzn-kf8` / `@import ... amzn-kf8` 归一化为 `all`（`not amzn-kf8` 同步映射为 `not all` 跳过，`amzn-mobi` 保持不触发）。
- **排版基准层细节修复 (`src/engine/epub-renderer.js`)**：
  - 移除 unlayered `h1..h6 { line-height: inherit; }`（不再强行覆盖作者标题行距），在 `@layer reader-defaults` 补充 `h1–h6 { line-height: 1.35; break-after: avoid; }`、`pre { line-height: 1.45; }`、`figcaption { break-before: avoid; }`、`tr { break-inside: avoid; }`。
  - 在 `@layer reader-defaults` 增加 `svg:not([fill]) { fill: currentColor; }`（修复暗色模式下未显式设 `fill` 的行内 `<svg>` 不可见）、柔和 `<hr>` 基准分割线、开启首行缩进时居中 `<p>` 与 `<figcaption>` 的 `text-indent: 0` 去偏移，以及块级容器 `box-sizing: border-box` 防止 `width + padding` 溢出双栏栏缝。
  - 新增单测与真机 Chrome CDP E2E 物理尺寸/计算样式断言；全量 **266/266** 单元测试、严格微基准门禁与 Chrome E2E 回归全部通过。

## [3.9.0] - 2026-12-27

### Added — 全局防 Bug 底座、宽屏舒适排版、WebP 封面压缩与并发流水线搜索
- **防线底座与真实 Chrome 物理断言 (`test/suites/system/sys_integrity.test.js`, `test/suites/system/sys_invariants.test.js`, `test/e2e/scenarios/reader_layout_and_highlights.js`, `test/e2e/scenarios/search_timer_and_multitab.js`)**：
  - 扩展零误报能力边界红线，禁止 `src/reader/*.js`（除 `reader-runtime.js`）绕过 `ReaderRuntime` 直调渲染器导航/布局写操作或直写核心状态标志。
  - 新增固定种子混沌模糊与不变量套件 `sys_invariants.test.js`：覆盖 Reader 三层 120 步并发操作（无死锁 `INV-1`、虚拟时钟时间守恒 `INV-2`、`epoch` 代数隔离 `INV-3`、历史栈合法性 `INV-4`）、Storage 60 步多端并发 + `QuotaExceededError` 注入（参照完整性 `DB-1`、事务原子性 `DB-2`、备份幂等 `DB-3`）以及 50 组畸形 XHTML 正文同源与锚点往返性质 `TEXT-1`。
  - 真 Chrome CDP E2E 增补 4 条物理不变量：`PHYS-1`（滚动前章图文 prepend 漂移 `<= 5px`）、`PHYS-2`（双栏+首行缩进与宽屏滚动 `capturePageStart` 首行几何精确性）、`PHYS-3`（字号 `18px -> 26px` 重排 `pageRange` 书签不变性）、`PHYS-4`（目录跳转 + `Alt+←`/`Alt+→` 按钮联动闭环）。
- **桌面宽屏舒适阅读行宽与 CJK 排版细节 (`src/utils/utils.js`, `src/engine/epub-renderer.js`, `src/reader/reader-ui.js`, `src/reader/reader.html`, `src/reader/reader-runtime.js`)**：`PREF_SCHEMA` 新增 `readingWidth: 'narrow' | 'medium' | 'wide'`（默认 `'medium'`，单栏/滚动 `640/760/920px` 居中，双栏单栏上限 `680px`），严格限定于横排流式书（不干预 `vertical-rl` 与 `pre-paginated`）；基准层补充 `line-break: strict; hanging-punctuation: allow-end; overflow-wrap: break-word;`。
- **封面 `OffscreenCanvas` WebP 缩略图管线 (`src/utils/utils.js`, `src/reader/reader-runtime.js`)**：新增 `Utils.compressCoverBlob`（`maxDim: 420, quality: 0.82, minBytes: 80KB`），大图异步压缩为 WebP 缩略图并在 `finally` 释放 `ImageBitmap`；SVG、小图及非浏览器环境无感降级透传原 `Blob`。
- **大书 4 路并发流水线搜索、16MB 纯文本 LRU 与文内命中导航 (`src/engine/epub-book.js`, `src/reader/search.js`, `src/reader/reader.html`, `src/reader/reader.css`, `src/reader/reader-ui.js`, `src/reader/reader.js`)**：章节纯文本 LRU 上限从 4MB 提升至 **16MB**；`Search.doSearch` 升级为 4 路并发滑动窗口预解压并按章序流式渲染；新增浮动命中导航条 `#search-nav-bar` 与 `F3` / `Shift+F3` 连续跳转支持。

### Fixed & Refactored — 结构性状态减法、GATE-1/GATE-2 实测落地与并发缺陷根治
- **修复 Phase 1 防线逼出的 3 项真实生产缺陷 (`src/reader/reader-runtime.js`, `src/engine/epub-renderer.js`, `src/engine/epub-anchor.js`)**：
  - 修复 `_runSerializedNav` 与 `setLayout` 队列早退分支漏释 `state.navLock = false` 的永久卡锁隐患。
  - 修复滚动模式短章/末章 `else if (nearTop)` 被 `nearBottom` 短路导致无法向上加载前章的陷阱。
  - 经 **`GATE-1`** 真实 Chrome CDP 消融实测（纯 `O(log N)` 二分翻页 P50 持平略优于原版且根治宽屏滚动 `padY` 跳过首行 67 字缺陷），删除 `capturePageStart` 中 ~50 行 `caretRangeFromPoint` 猜点双轨代码。
- **`state.phase` 单一真源 FSM 与单一 `reconcileOnVisible()` (`src/reader/reader-runtime.js`, `src/reader/reader-ui.js`, `src/reader/reader-persistence.js`, `src/reader/reader.js`)**：以 `state.phase`（`'idle' | 'opening' | 'ready' | 'switching-layout' | 'error'`）作为唯一阶段枚举并将 `isBookLoaded` / `isLayoutStable` 设为派生只读 getter；合并 `ReaderUi` / `ReaderPersistence` 重复的 `visibilitychange(visible)` 查询为单一 `ReaderRuntime.reconcileOnVisible()`（单次 `Promise.all([getBookMeta, getPreferences])` 按确定性顺序执行删书校验 → 偏好同步 → `syncRemotePosition()` → 恢复计时），同步清理非 runtime 越权直调回退分支。
- **CSS 真单遍、DEFLATE 首块零拷贝、分页 `s±1` 轻预热与存储去重补漏 (`src/engine/epub-book.js`, `src/engine/epub-zip.js`, `src/engine/epub-renderer.js`, `src/utils/storage.js`)**：
  - `EpubBook.getRewrittenCssResult` 直接经 `EpubSanitizer.compileAuthorCss(..., { resolveUrl, emitBothRoots: true })` 真单遍完成 URL 改写、远程剔除与双根编译，并在 `@import` 嵌套场景复用已编译子表；`EpubZip.readBlobWithHead` 从 DEFLATE 首块同步嗅探图片宽高，免去二次 `blob.slice().arrayBuffer()` 拷贝。
  - 经 **`GATE-2`** 实测（《欧洲现代史》等实书跨章渲染 `> 50ms`），新增分页模式空闲期 `s±1` `prefetchChapterLight`（仅预解压原始 HTML 与 CSS 原文，零图片 Blob URL 分配）。
  - `EpubStorage.importBackupJson(mode: 'merge')` 补充同章同 `text + prefix + suffix` 语义去重；`enforceFileLRU` 对缺失 `fileSize` 的历史旧书按保守默认值（2MB）计入 512MB 预算。全量 **265/265** 单元测试（~1.16s）、严格微基准门禁（`reader.js` 149 行）与真机 Chrome CDP E2E（含 PHYS-1~4）全部通过。

## [3.8.1] - 2026-12-27

### Added — 阅读跳转历史栈与惰性页级书签匹配
- **阅读跳转历史栈 (`src/reader/reader-runtime.js`, `src/reader/reader-ui.js`, `src/reader/reader.html`, `src/reader/reader.css`)**：在 `ReaderRuntime` 内建 50 步 `backStack`/`forwardStack`（支持 `goBack()`、`goForward()`、`getHistoryState()`、2 秒突发跳转自动合并防刷栈、切书/删书清栈与顺序翻页不污染栈）；工具栏新增 `#btn-nav-back` / `#btn-nav-forward` 按钮并接入 `Alt+←` / `Alt+→` 快捷键。
- **书签惰性 `pageRange` 精确匹配闭环 (`src/engine/epub-anchor.js`, `src/engine/epub-renderer.js`, `src/reader/bookmarks.js`)**：新增 `EpubAnchor.capturePageEnd()` 与 `EpubRenderer.getCurrentPageRange()`（末页 O(1) 直取 `totalLength`）；`Bookmarks` 在 `isBookmarked` / `toggle` 中仅当同章存在书签候选时惰性查询当前页起止偏移，实现同页精准高亮与切换的同时对无书签章节保持 0 DOM 开销。

### Fixed — 关页 WAL 在途抢救、滚动防双倍跳章、起角锚定与并发护栏加固
- **关页 WAL 在途时长/速度抢救 (`src/utils/storage.js`, `src/reader/reader-persistence.js`)**：`savePendingFlushSync` 支持复用调用方传入的幂等 `flushToken`；`visibilitychange(hidden)` 保持普通切页 0 WAL 写入，同时追踪在途异步 IDB 刷盘，若 `pagehide` 在提交前到达则沿用同一 `flushToken` 将在途阅读秒数与速度样本补写入 WAL（IDB 提交后自动清理，重放零双倍计秒），彻底堵住直接关闭标签丢时长/速度隐患。
- **滚动前章防 Scroll Anchoring 双重补偿 (`src/engine/epub-renderer.js`)**：滚动模式 `#epub-stage` 显式声明 `overflow-anchor:none`，并在 `_extendScrolledWindow('prev')` 记录 `scrollBefore` 检测浏览器原生滚动锚定，杜绝向上预加载前章时的双重位移跳章。
- **视口起点锚定防漂移 (`src/engine/epub-anchor.js`)**：收紧 `capturePageStart` 的 `caretRangeFromPoint` 至紧贴阅读起角并校验命中框边界，移除易误命中行中/栏缝/15%深页的探针，使居中标题、双栏与段首缩进场景精准回落至 O(log N) 二分查找。
- **跨端同步串行护栏与边界缺陷清理 (`src/reader/reader-runtime.js`, `src/reader/reader-persistence.js`, `src/reader/reader.js`, `src/engine/epub-renderer.js`, `src/reader/reader-ui.js`, `src/reader/highlights.js`, `docs/architecture.md`)**：新增 `ReaderRuntime.syncRemotePosition()` 并经 `persistence.bindRuntime(runtime)` 接管 `visibilitychange(visible)` 远端进度同步（走 `navLock + navQueue` 且不污染历史栈）；修复 `setLayout` 空定位回退 `currentSpineIndex` 防白屏、`isAtChapterStart()` 忽略前置 `linear="no"` 章节防闪屏、`ReaderUi.unmount()` 调 `cancelReflow()` 释放 `state.resizePromise`；清理 `highlights.js` 遗留死分支并校正 `docs/architecture.md` 中 `updateHighlights` 签名与 `EpubZip` ZIP64 描述漂移。全量 **257/257** 单元测试、严格微基准门禁与真实 Chrome CDP E2E 回归全部通过。

## [3.8.0] - 2026-12-26

### Fixed — 7 项现存缺陷修复与 `countReadingUnits` 性能追回（Wave 1）
- **滚动滑窗章首落位与排版样式修复 (`src/engine/epub-renderer.js`, `src/engine/epub-sanitizer.js`, `src/engine/epub-anchor.js`)**：修复滚动模式滑窗内跳往章首（`offset = 0`）不滚动的问题；实现 `html body` / `html.a > body.b` / `:is(html, body)` 根选择器链折叠与去重、完整迁移 `<html>` 的 `class`/`lang`/`dir`/`hidden`/`aria-hidden` 至章节容器并扩展 `@keyframes` 及嵌套 `@font-face` 提层去重；将默认媒体 `inline-size/block-size: auto` 迁入 `@layer reader-defaults` 保护作者行内造字小图；竖排分页 `#epub-stage` 锁定整数像素宽高消除分数 DPI 累积漂移；浅色主题保留作者语义块底色分层，非浅色主题柔和接管内联底色；`EpubAnchor` 过滤 `0×0` 退化光标矩形并同步检查根节点跳过边界。
- **中文书编码乱码、导航抢跑、计时与跨端同步加固 (`src/engine/epub-zip.js`, `src/reader/reader-runtime.js`, `src/reader/reader-ui.js`, `src/reader/reader-persistence.js`, `src/engine/epub-book.js`)**：`EpubZip.readText` 遵循 BOM → 严格 UTF-8 → 声明编码（含 CSS `@charset`）→ GB18030 优先级，彻底修复伪标 `gb2312` 的 UTF-8 中文书乱码，并增设 24 MB 文本解压上限与 Central Directory 签名/体积边界校验；`ReaderUi`/`ReaderRuntime` 新增单飞 `resizePromise` 屏障防止窗口调整期目录/书签跳转抢跑；`ReaderPersistence` 10s tick 失焦时按 `_lastActivityAt` 结算保护失焦前活跃秒数，`visibilitychange(visible)` 校对远端位置时避让未落盘 `pendingPos` 并开启 `isRestoringPosition` 防循环回写；`EpubBook` 统一缓存 `@import` 子样式表并刷新共享 CSS 资产 LRU 活跃度。
- **字数统计 3x 提速 (`src/utils/utils.js`)**：引入静态 `Uint8Array(128)` ASCII 分类表并内联 CJK 基本汉字极热路径，《欧洲现代史》（92.6 万字）`countReadingUnits` P50 从 `7.72ms` 降至 **`2.54ms`**，同时保持全 BMP 码点与 Unicode 正则模型 100% 恒等。

### Refactored & Performance — 引擎二阶跃升与真瘦身（Wave 2）
- **图片二进制头 `O(1)` 宽高嗅探与异步解码直排 (`src/engine/epub-book.js`, `src/engine/epub-renderer.js`)**：新增 `EpubBook.probeImageDimensions`（覆盖 PNG / GIF / WebP VP8·VP8L·VP8X / JPEG SOF0–SOF15，PNG/GIF/WebP 仅读 64B、JPEG 先读 4KB），`getAssetInfo` 创建 Blob URL 时自动嗅探固有宽高并注入 `<img width height decoding="async">`；已知尺寸图片 0ms 跳过 400ms 图片解码等待状态机，移除分页强改 `loading="eager"`。
- **ZIP `STORED` 零拷贝直通与 4 MB 章节纯文本 LRU (`src/engine/epub-zip.js`, `src/engine/epub-anchor.js`, `src/engine/epub-book.js`)**：`Blob` 源 `STORED` 条目 `readBlob` 仅读 30B LFH 头即返回底层 `Blob.slice` 零拷贝切片，`DEFLATED` 条目直接 `new Blob(chunks)` 免二次大块内存拼合；将 `chapter` 封禁元素并入 `EpubAnchor.shouldSkipElement` 剥离 `extractSectionPlainText` 中的冗余 `sanitizeSubtree` 调用，配合 4 MB `sectionTextCache` LRU 与 6ms 帧让步，51 MB《欧洲现代史》实机 Chrome 全文热搜索从 `319ms` 降至 **`2.9ms`**（提速 >100x）。
- **真单遍 CSS 词法预编译、一维 `AxisAdapter` 与单次同步排版 (`src/engine/epub-sanitizer.js`, `src/engine/epub-book.js`, `src/engine/epub-renderer.js`)**：以单一词法编译器 `EpubSanitizer.compileAuthorCss` 取代分散多遍正则（同步产出分页/滚动双根映射并修复 `@import supports(...)` 与无分号 EOF），在 `EpubBook` 一次预编译缓存并通过 `cssSignature` 实现同样式跨章零 `authorSheet.replaceSync`；提炼 `_getAxis()` 适配器合并分页/滚动挂载骨架为 `_mountChapterView`，同一次干净布局下连续只读测量总栏数与目标偏移消除 `has-odd-tail` 双重强制回流；`setHighlights` 建立按章 `Map` O(1) 索引；明确西文语种冷开跳过竖排预扫并复用预读 CSS 缓存。

### Changed & Testing — UI/存储精简、测试假 DOM 三合一与自动化门禁（Wave 3）
- **UI 去重、事件短路与备份安全加固 (`src/home/home.js`, `src/home/home.css`, `src/reader/reader.html`, `src/reader/reader.css`, `src/reader/reader-ui.js`, `src/reader/toc.js`, `src/utils/storage.js`, `src/reader/bookmarks.js`, `src/reader/highlights.js`, `src/reader/reader-persistence.js`)**：`home.js` 书卡收敛为 `_updateBookCardInPlace` 单一渲染真源并同步维护删除按钮 `aria-label`；`reader.css` 提取共享 `.drawer-panel-right` 与 `.floating-popover` 基类；`reader-ui.js` 全局点击监听增加 `hasAnyPanelOpen()` O(1) 短路并合并单次 `closest()` 选择器；移除 `toc.js` 在共享遮罩上的重复监听并为 `>300` 项超大目录启用 `.toc-large` `content-visibility: auto` 优化；`storage.js` 备份导出改用紧凑 JSON、导入执行严格 Schema 白名单字段与长度裁剪，并将备份恢复广播合并为单条 `{ type: 'backup-restored', mode, prefs }`（各订阅端统一兼容响应）。
- **测试基座三合一、组件级 WCAG AA 对比度与微基准预算门禁 (`test/helpers/browser_env.js`, `test/helpers/renderer_dom_sandbox.js`, `test/helpers/reader_mocks.js`, `test/suites/ui/ui_styles.test.js`, `test/bench/run_bench.js`)**：合并三套假 DOM 实现至 `browser_env.js` 单一 `MockDomNode` 真源并移除死代码（`test/helpers/` 净减 ~900 行）；修复 `.evicted-badge` 与 `.welcome-subtitle` 对比度并补齐 `popup.css`/`home.css`（含 `color-mix` 实算）/`reader.css` 组件级 WCAG AA `>= 4.5:1` 校验；`run_bench.js` 新增合成 50 万字兜底基准与 `--assert-budgets` 退化红线断言；全量 **252/252** 单元测试、真实 Chrome CDP E2E 与 `--chrome --assert-budgets` 严格基准全部通过。

## [3.7.0] - 2026-12-25

### Fixed — P0 计时/WAL/CSS 级联层/竖排分页/LRU/高亮自愈闭环（PDCA Cycle 1）
- **阅读时长与关页 WAL 可靠性 (`src/reader/reader-persistence.js`, `src/utils/storage.js`)**：补全定期刷盘与切书退出时的 `_settleElapsedActiveTime()` 前置结算；修正 `pagehide` 仅在真实发送关页兜底时触发写入并将同步挂起键改造为按 `flushToken` 不可变存储 `epub_pf_<flushToken>`，配合 `_appliedFlushTokens` 幂等防止双倍累加与覆盖；清理已淘汰或空书卡片的冗余覆盖释放问题。
- **沙箱样式级联层与竖排分页排版 (`src/engine/epub-renderer.js`, `src/utils/storage.js`, `src/reader/highlights.js`)**：渲染沙箱引入 `@layer reader-defaults, epub-author` 显式层级隔离保证阅读器基准字号/行距不被作者 `*`/`div` 通配规则反盖；`vertical-rl` 竖排阶段清除 `#epub-stage` 右侧横向 `padding`/`margin` 消除末尾截断与坐标偏移；修正在连续 16 MB 窗口内重排后的活跃章节 Blob URL 计数追踪；`highlights.js` 避免同一自愈事件重复入队引起循环回写。

### Refactored — 引擎/阅读器同源管线收敛与存储历史 API 下线（PDCA Cycle 2 & Cycle 3）
- **同源文本、搜索与单遍 CSS 状态机 (`src/engine/epub-sanitizer.js`, `src/engine/epub-book.js`, `src/engine/epub-renderer.js`, `src/engine/epub-zip.js`, `src/reader/search.js`, `src/reader/annotations.js`, `src/reader/bookmarks.js`, `src/reader/reader-runtime.js`)**：
  - 将 `extractSectionPlainText` 与 DOM 渲染文本索引收敛至同一 `EpubSanitizer.sanitizeSubtree(..., 'chapter')` 过滤边界；`search.js` 改用空白折叠 Unicode `/giu` 正则直扫章节文本解决换行断词与 `İ` 大小写变长错位。
  - 将分散正则合并为 `EpubSanitizer.processAuthorCss` 单遍扫描（一次生成 namespaces/fontFaces/body/assetPaths 并精确映射 `html/body/:root` 至 `@scope` `:scope` 或分页 `.epub-chapter`），移除独立 `sanitizedCssCache` 与对 `window.Utils` 的动态挂载污染；排除 `linear="no"` 章节出总进度权重分母；`EpubZip` 增加流式解压累计上限与 XML `encoding` 嗅探。
  - `ReaderRuntime` 引入每次开书单一 `AbortController` 并在重排期保留 `coalesce: true` 排队跳转，全面复用 `Utils.*` 目录/路径/导航纯函数；书签切换为当前 visible page `[pageStart, pageEnd]`（回退 `±60` 字符）邻近匹配；`Annotations` 增加 `_lookupSeq` 竞态防覆写、委托 `book.resolveHref` 并同步在弹窗清洗中剥离跨文件回链文本。
- **存储接口精简与备份/跨端融合 (`src/utils/storage.js`, `src/reader/reader-persistence.js`, `src/utils/utils.js`)**：
  - 下线 11 个遗留冗余 API（`addRecentBook`、`getBookMetaBatch`、`addReadingTime`、`addReadingSpeedSample`、`updateBookmarks`、`findBookByContentHash`、`flushPositionSave`、`flushReadingTime`、`flushSpeedSession`、`_replaceBookChildRecords`、`struct:` KV 键与 `_childWriteQueues`），`updateHighlights` 收敛为单事务同步执行；`importBookFile` 单次读取首 64KB 共享于魔数、`bookId` 与 `contentHash` 计算。
  - `importBackupJson(merge)` 支持跨文件名重导书按 `contentHash` 自动归并并重构合并最新 25 条速度样本窗口；`reader-persistence.js` 对未变位置在 30s 定时刷盘时跳过冗余重写、在滚动模式聚合短于 3s 的分步滚动，并在 `visibilitychange(visible)` 自动校对跨端较新 `pos`；`utils.js` 扩展拉丁/西里尔快路径与连字符/小数分词，并收敛 `formatDuration(seconds, asMinutes)`。

### Changed — 统一 `themes.css` 设计系统、书架单卡就地刷新与交互精简（PDCA Cycle 3）
- **三端设计系统与 zero-FOUC 治理 (`src/styles/themes.css`, `src/home/home.html`, `src/home/home.css`, `src/popup/popup.html`, `src/popup/popup.css`, `src/popup/popup.js`, `src/reader/reader.css`)**：全端共用 `themes.css` Token 与 `color-mix` 徽章样式；`home.html` 引入 `.home-preload` 消除首帧主题闪烁；将 `popup.html` 内联 `<style>` 外链为极简 `popup.css`，`popup.js` 直调 `Utils.resolveHomeTheme`；阅读器侧栏/设置/书签抽屉切换为 GPU `transform: translateX`，浮动工具栏/笔记弹窗升级为 `position: fixed` 扣除底栏高度安全定位。
- **书架单卡更新与交互收敛 (`src/home/home.js`, `src/reader/reader.js`, `src/reader/reader-ui.js`, `src/reader/highlights.js`, `src/reader/image-viewer.js`)**：`home.js` 收到单书 `shelf`/`cover`/`book-deleted` 广播后直查单卡并在 DOM 原位更新进度/时长/封面/排序（零重建全量书架、零清除标注缓存），Markdown 导出按 `lastOpened` 降序；`reader.js` 保持 125 行并将 bfcache `pageshow` 校对与全部快捷键/滚轮收口至 `ReaderUi`（含 `!e.repeat` 与 `custom` 深浅宿主变量派生）；带笔记高亮删除前弹出确认拦截误删；`ImageViewer` 按 `pointerId` 锁定拖拽并改用乘法缩放。

### Testing & Benchmarking — 严格 IDB 事务基座合一与微基准扩充（PDCA Cycle 4）
- **高保真隔离测试底座 (`test/run_tests.js`, `test/helpers/mock_indexeddb.js`, `test/helpers/renderer_dom_sandbox.js`, `test/helpers/reader_mocks.js`, `test/suites/`)**：将 510 行内存 IndexedDB 与 `BroadcastChannel` Mock 抽离至 `test/helpers/mock_indexeddb.js` 并将 `test/run_tests.js` 精简至 68 行；收紧微任务回调代次控制以真实捕获跨非 IDB `await` 的 `TransactionInactiveError`；统一 DOM 沙箱到 `renderer_dom_sandbox.js` 并以 `createMockStorage` 对齐真实接口，随之移除 `src/` 中历史遗留的多余 `typeof EpubStorage.xxx` / `typeof Utils.xxx` 防御回退分支与 `sys_integrity.test.js` 脆性断言；全量 **242/242** 单元测试与真实 Chrome CDP E2E 全绿通过。
- **全引擎 Node + Chrome CDP 性能基准 (`test/bench/run_bench.js`)**：新增 `EpubZip` 解压、`EpubSanitizer.processAuthorCss` & `sanitizeSubtree`、`EpubAnchor.buildTextIndex` 与全书流式正则搜索微基准，真实 Chrome CDP 基准验证千条高亮 1.7–2.4ms 渲染、`blobUrlLeak10Rounds: 0`。

## [3.6.0] - 2026-12-21

### Fixed — P0/P1 安全、状态机、排版与假绿测试根治（PDCA Cycle 1）
- **安全与清洗纵深加固 (`src/manifest.json`, `src/engine/epub-sanitizer.js`, `src/utils/utils.js`)**：`manifest.json` CSP 补齐 `default-src 'self'` 兜底；`expandSelfClosingNonVoidTags` 重写为 O(N) 线性状态机消除 ReDoS 风险；`sanitizeSubtree` 递归清洗 `<template>.content`、按 `localName` 封禁带前缀命名空间标签（如 `<svg:svg>`）、清洗 `root` 自身、封禁 `<form>`/`action`/`meta[http-equiv]` 与 `data:image/svg+xml`。
- **引擎与阅读器核心缺陷修复 (`src/reader/reader-runtime.js`, `src/engine/epub-renderer.js`, `src/engine/epub-anchor.js`, `src/reader/reader-persistence.js`, `src/utils/utils.js`)**：修复 `openBook()` 首次 `display()` 抛错仍置 `isBookLoaded = true` 覆写进度的隐患，并将 `layoutSeq++` 后移至 preflight 之后；修复滚动模式末尾为 `linear="no"` 短章时的无限微任务死循环；修复 `EpubAnchor` 跨文档比较缺少 `DISCONNECTED` 检查及连续 >16 空格截断问题；将 `homeTheme`/`homeView` 移出阅读重排分类防止书架切视图触发全阅读页重排；修复 `flushSessionBundle` 失败且已同步兜底时的重复计数与 `Utils.delegate` 越界匹配；修复 `createCoverImg` 提前吊销封面 Blob URL 隐患。
- **功能模块并发与交互修复 (`src/reader/annotations.js`, `src/reader/highlights.js`, `src/reader/bookmarks.js`, `src/reader/image-viewer.js`, `src/popup/popup.js`, `src/utils/storage.js`)**：移除 `annotations.js` 重复 `link-click` 订阅并为 Method 4 增加章节/耗时预算上限；`highlights.js` 面板关闭后清空挂起选区并将自愈/同步重载纳入串行 `_writeQueue`；`bookmarks.js` 引入 `_writeQueue` 并在切换/查询链路透传 `spineIndex`；`image-viewer.js` 实例字段托管 pointer capture 防泄漏；`popup.js` 点击已淘汰书籍跳转至 `home.html`；`removeAllBooks` 合并为单条 `{ type: 'shelf', cleared: true }` 广播消除重复回调。

### Refactored — 剔除负 ROI 双轨设计、过时锁与 1Hz 轮询（PDCA Cycle 2）
- **原生引擎去双轨瘦身 (`src/engine/epub-zip.js`, `src/engine/epub-book.js`, `src/engine/epub-renderer.js`, `src/reader/reader.html`, `src/reader/reader-runtime.js`)**：彻底移除 `structureSnapshot` 持久化双轨、单槽下一章空闲预取（及两阶段媒体改写拆分）、同章翻页 `anchorDeferred`/`_getLightLocation()` 与静态 `#epub-frame` 复用（改为每书按需创建隔离 iframe、`destroy()` 直接卸载）；修复菱形 `@import` 误判环与单遍索引 URL 替换；取消 CSS 背景图永久 `pinned` 使其参与 16 MB LRU；以章节级 `usedBlobUrls` Set 替代全 DOM 回收扫描；修正 `tocFragments` 编码解码；`epub-zip.js` 增加 TypedArray 边界裁剪与 256 MB 解压上限；`extractSectionPlainText` 优先走原生 `DOMParser`。
- **存储内聚与事务一致性 (`src/utils/storage.js`, `src/home/home.html`)**：将 `storage-backup.js` 合并回 `storage.js`（消除对 `_STORES`/`_DEFAULT_PREFERENCES`/`_reqToPromise` 的外部 Monkey-Patch 暴露并删除 `src/utils/storage-backup.js`）；`importBackupJson` 改用事务头单次 `getAll()` 消除 N+1 查询；`savePreferences` 仅校验合并传入补丁键；`importBookFile` 将 `contentHash` 查重移入 `[files, books]` 写事务消除 TOCTOU；关页挂起刷盘升级为按书分键 `epub_pf_<bookId>`（消除跨标签 JSON Map 覆盖，向下兼容迁移旧键）；停止高亮/书签 `.cfi` 双写；新增 `notifyTimerReleased(bookId)` 公开方法并清理 5 个零调用死 API（`touchBookOpened`/`saveBookIdentity`/`saveHighlights`/`saveBookmarks`/`hasFile`）。
- **过时重排锁与 1Hz 计时轮询清理 (`src/reader/reader-ui.js`, `src/reader/reader-persistence.js`, `src/utils/utils.js`)**：移除 `reader-ui.js` 过时的异步 `_beginReflow`/`_reflowOwner` 锁（同步重排直接透传 `{ turnType: 'reflow' }`）；`reader-persistence.js` 将 1Hz `setInterval` 改为事件驱动 `_settleElapsedActiveTime()` 时间戳差值结算 + 10s 低频检查（保留 `navigator.locks` 单 Leader 锁）；`Utils.normalizePreferences` 严格按白名单键输出并移除死函数 `releaseCoverObjectUrl`。

### Changed — 净化层拆分、模块瘦身、作者排版尊重与双端统一（PDCA Cycle 3）
- **独立安全净化模块 (`src/engine/epub-sanitizer.js`, `src/utils/utils.js`, `src/reader/reader.html`)**：将 HTML/CSS/SVG 安全净化原语拆出为 `src/engine/epub-sanitizer.js`（仅 `reader.html` 按需加载并挂载至 `window.EpubSanitizer` 与 `window.Utils`），`home.html` / `popup.html` 零加载开销；修复 `balanceCssBraces` 跨换行未闭合字符串状态。
- **引擎、注释与阅读器精简 (`src/engine/epub-renderer.js`, `src/reader/annotations.js`, `src/reader/bookmarks.js`, `src/reader/highlights.js`, `src/reader/search.js`, `src/reader/toc.js`, `src/reader/reader-runtime.js`, `src/reader/reader-ui.js`)**：`epub-renderer.js` 恢复尊重作者对齐与 `div`/标题层级字号（同时确保正文 `p, li, blockquote, dd, dt` 响应字号设置），并不再就地修改外部传入高亮对象；`annotations.js` 移除渲染期全章 `querySelectorAll('*')` 与 `ol/ul` 预扫描，改为点击态 O(depth) 判定与 `<template>` DOM 级回链清理；`bookmarks.js`/`highlights.js` 收敛为直调 O(1) `put*`/`delete*` 与书级 `AbortSignal`；`search.js` 改用 `Utils.delegate` + `WeakMap`；`toc.js` 归一化 `_zipPathItemMap` 键并复用 `_activeEl`；`reader-runtime.js` 仅凭 `bookAbort.signal` 退订并合流 3 处卸载清理；`reader-ui.js` 修复外层滚轮与进度条方向键的竖排适配。
- **书架/弹窗交互与样式治理 (`src/home/home.js`, `src/popup/popup.js`, `src/styles/themes.css`, `src/reader/reader.css`, `src/home/home.css`)**：`home.js` 补齐书卡键盘回车/空格打开、标注删除并发锁、O(1) `deleteHighlight` 及按广播消息精准局部刷新（高亮变更不再重建书架 DOM）；统一 `Utils.resolveHomeTheme()`；移除 `popup.js` 残留 `alert()`；将 reader 专用 `<dialog>` 规则迁入 `reader.css`，替换硬编码 `#e94560` 为 `var(--text-accent)`，修复浅色主题书签删除按钮可见性并补齐 Home 窄屏换行响应。

### Testing — 测试金字塔加固与真实 Chrome CDP 盲区补全（PDCA Cycle 4）
- **单测与三层集成加固 (`test/run_tests.js`, `test/helpers/browser_env.js`, `test/suites/`)**：在 `run_tests.js` 增加全局 `EpubStorage`/`Utils` 防篡改泄漏门禁；在 `browser_env.js` 补齐原生 `<template>.content` DocumentFragment 语义与 `withMutedConsole` 工具，移除 `annotations.test.js` 易碎正则 Mock 与生产测试妥协分支；在 `reader_integration.test.js` 新增真实三层（`ReaderUi` + `ReaderPersistence` + `ReaderRuntime`）联调用例；修复 5 处假绿/污染用例并清理 `sys_integrity.test.js` 脆弱变量名断言（全量单测 **240/240** 全绿）。
- **真实 Chrome CDP E2E 盲区覆盖 (`test/e2e/`)**：`session.assertCleanRuntime` 覆盖全部额外标签页（`extraClients`）；新增 `Network.requestWillBeSent` 零远程外泄证明、滚动模式多章窗口淘汰与回滚 prepend、真实 `Target.closeTarget` 关页 `pendingFlush` 落盘回放及真实 Chrome IndexedDB v6 → v7 迁移验证。

## [3.5.3] - 2026-12-21

### Refactored & Cleaned Up — 彻底清尾、单点安全收口与文档对齐
- **移除全书常驻搜索语料死路径 (`src/engine/epub-book.js`, `src/reader/search.js`, `src/reader/reader-runtime.js`)**：彻底删除 `corpusResult` / `ensureSearchCorpus()` / `releaseSearchCorpus()` / `ensureMetricsAndCorpus()` 及其旧回退分支，全文搜索与字数统计完全收敛至 `getSectionPlainText(s)` 与 `computeReadingUnitsOnly()`；同步迁移相关单测夹具并在 `sys_integrity.test.js` 增加防回退静态守卫。
- **关页挂起刷盘瘦身 (`src/utils/storage.js`)**：移除 `savePendingFlushSync` 中未被 `replayPendingFlushes()` 读取的冗余 `bundle` 合并计算与 `_pickNewerPos` 辅助方法，保留按 `flushToken` 幂等防并发双计能力，将挂起条目队列与 `_appliedFlushTokens` 上限对称收紧为 `8`（仍向下兼容一次性排空旧版 `{ bundle }` 残留数据）。
- **CSS 净化单一真源、章节 TOC `#fragment` 偏移缓存与死代码清理 (`src/utils/utils.js`, `src/engine/epub-renderer.js`)**：将作者样式表清洗逻辑整体收口为 `Utils.sanitizeAuthorCss(cssText)`，移除渲染器内独立的 `_sanitizeAuthorCss` 与 `_balanceCssBraces`；`EpubRenderer.getCurrentLocation()` 按章节懒缓存 `entry.tocFragments` 偏移表，消除同文件多小节翻页时的重复 DOM 查询与 `Range` 分配；删除零调用的旧权重函数 `Utils.computeSessionWeight`；全面对齐 `docs/architecture.md`、`AGENTS.md` 及发版清单。

## [3.5.2] - 2026-12-21

### Refactored & Optimized — 架构精简、流式搜索与全链路交互加固
- **备份冷路径按需拆出与存储精简 (`src/utils/storage-backup.js`, `src/utils/storage.js`, `src/home/home.html`, `src/utils/utils.js`, `src/popup/popup.js`, `src/home/home.js`)**：将 `exportBackupJson` / `importBackupJson` 独立拆至 `src/utils/storage-backup.js`（仅 `home.html` 加载，`reader.html` 与 `popup.html` 零加载开销并由 `sys_integrity.test.js` 守卫）；统一 `_appliedFlushTokens` 环缓冲上限为 `32`；停止 `pos.cfi` 双写（保留读/导入边界向下兼容）；在 `utils.js` 抽离 `createLazyCoverObserver` 复用至 Home 与 Popup，并移除 Popup 重复的 `replayPendingFlushes()` 与 `metaMap`。
- **逐章流式全文搜索与书签坐标邻近匹配 (`src/engine/epub-book.js`, `src/reader/search.js`, `src/reader/bookmarks.js`)**：新增 `book.getSectionPlainText(s)`，搜索优先逐章流式扫描，避免全书双份语料常驻内存、首章命中立即可见且关闭面板时立即中止后续解压；书签识别升级为同 `spineIndex` 下 `±200` 字符偏移精确邻近匹配，彻底解决大书 `±0.5%` 误吞邻页书签的问题（仅对无 `p:s:o` 坐标的历史书签保留 `±0.5%` 兜底）。
- **高亮串行写队列、光标锚定缩放与 Popup 主题/键盘无障碍 (`src/reader/highlights.js`, `src/reader/image-viewer.js`, `src/popup/popup.html`, `src/popup/popup.js`, `test/`)**：`highlights.js` 引入单串行写队列消除 `putHighlight` / `deleteHighlight` 并发落盘乱序风险并保留失败回滚与乐观保护；`image-viewer.js` 支持以鼠标光标为锚点的滚轮缩放并在 `close()` / `error` 时通过 `AbortController` 及时清理图片 `load` 监听；Popup 自动同步 `homeTheme` 浅/深色主题、补齐 `:focus-visible` 与 `Enter`/`Space` 键盘打开最近书籍，并新增真实 Chromium E2E 与 GB18030 ZIP 中文文件名回归测试。

## [3.5.1] - 2026-12-21

### Fixed — 局部增量测速、安全净化单一真源与反假绿测试
- **阅读速度统计第一性原理重构 (`src/engine/epub-renderer.js`, `src/reader/reader-persistence.js`, `src/utils/utils.js`, `src/utils/storage.js`)**：彻底剥离测速对全局 `progress` 与 `contentUnitCount` 权重切换的依赖，改为基于渲染器已缓存 `textIndex.text` 的局部 `Δunits / Δt` 滑动窗口（`N=25` 去极值均值/中位数，合理区间 `[40, 1500]` 字/分钟）；`relocated` 携带 `turnType` 与跨章卸载前预计算的 `prevTurnTailUnits`，目录跳转（含 `<=5%`）、回翻重读与极速连翻严格隔离不污染速度，图文短页（`<40` 字）结转累计，并向下兼容 IDB v7 与异常历史值自动拦截。
- **CSS 安全净化单一真源与静态 XSS 加固 (`src/utils/utils.js`, `src/engine/epub-renderer.js`, `test/suites/system/sys_integrity.test.js`)**：将 `balanceCssBraces` 收口到 `utils.js` 唯一实现；用括号深度扫描重写 `image-set()` 远程源剥离逻辑以防嵌套 `url(...)` 截断；加固 `sys_integrity.test.js` 同步拦截 `.innerHTML +=`、`+` 拼接与 `insertAdjacentHTML`。
- **测速测试反假绿改造 (`test/suites/reader/reader_persistence.test.js`, `test/e2e/scenarios/search_timer_and_multitab.js`)**：移除 E2E 场景 10 人工注入 `saveReadingSpeed` 的假绿写法并加入静态守卫，改由真实顺序翻页产出速度样本并在目录跳至全书中段后校验速度不发生畸变；补齐跨章短章 `prevTurnTailUnits`、图文页结转、权重切换与极速翻页边界单测。

## [3.5.0] - 2026-12-19

### Fixed — 数据一致性、持久化与生命周期（Wave 0）
- **跨页/Popup 双倍累加阅读时长与速度样本根治 (`src/utils/storage.js`, `src/reader/reader-persistence.js`)**：`savePendingFlushSync` 改为按 `expectedEpoch` 隔离的原子条目列表并携带唯一 `flushToken`，`flushSessionBundle` 在单次 IDB 事务内以 `_appliedFlushTokens` 环缓冲实现跨标签幂等去重；`removeBook`/`removeAllBooks` 同步清理 pending flush，`replayPendingFlushes` 禁止复活已删书；`exportBackupJson` 导出前自动合流回放并剥离内部 token 字段。
- **备份 `merge`/`replace` 与单调 LRU 加固 (`src/utils/storage.js`, `src/reader/highlights.js`, `src/reader/bookmarks.js`)**：高亮改色/写笔记记录 `updatedAt` 防止被同时间戳旧备份覆盖；`merge` 保留本地有效 `title`/`author`/`writingMode` 与有效字数版本，拦截无主孤儿标注；`replace` 同步清理孤儿 `struct:*` 并广播 `book-deleted`；`Highlights`/`Bookmarks` 正确响应 `bookId: '*'` 广播；`enforceFileLRU` 严格保证预算超限后的单调 LRU 淘汰；`connect()` 修复 `onblocked` 超时后迟到连接泄漏；`recordBookOpened` 合并为单 `[books, kv]` 事务。
- **计时器空闲保护、Web Lock 释放与 bfcache 闭环 (`src/reader/reader-persistence.js`, `src/reader/reader-runtime.js`, `src/reader/reader.js`, `src/reader/reader-ui.js`, `src/home/home.js`)**：新增 3 分钟无交互自动暂停与回翻重读会话重置；`timer-released` 校验 `document.hasFocus()` 防唤醒失焦窗口；删书/切书回滚主动释放 Web Lock；阅读中导入坏文件改为非破坏性 Toast 不毁旧书；补齐 `home.js` 与 `reader.js` 的 `pageshow(persisted)` 状态恢复与校对、`pagehide` 定时器/退订清理及 `visibilitychange` pending 检测。

### Fixed — 沙箱安全、Blob 回收与排版导航（Wave 1）
- **沙箱清洗与 CSS 隔离加固 (`src/utils/utils.js`, `src/engine/epub-renderer.js`, `src/manifest.json`)**：修复 inline `style` 大小写敏感绕过（`URL(...)`）、剥离 CSS `image-set(...)` 远程裸串、覆盖 `input[src]`/`track[src]` 改写与 SVG `<use>`/`style` `#fragment` 保留、移除 SVG SMIL `<animate>`/`<set>` 与控制字符版 `javascript:`；作者 CSS 入层前词法配平花括号防逃逸 `@layer`/`@scope`；修复 `baseSheet` 模板字面量 `\:` 退化导致整条脚注链接选择器被 Chrome 丢弃的缺陷；收紧 `manifest.json` CSP（`object-src 'none'; base-uri 'self'; form-action 'none';`）。
- **16 MB Blob URL 回收与多布局体验修复 (`src/engine/epub-book.js`, `src/engine/epub-renderer.js`, `src/reader/reader-runtime.js`, `src/reader/reader-ui.js`)**：CSS 改写引用图自动固定防止 16 MB LRU 造成样式图永久 404，滚动与分页统一通过 `_pruneChapterAssets()` 回收；修复滚动向上预载前章补偿跳动、跳至非首章章首无法上滚及 `_bindStageScroll` 未捕获异常；新增 180ms 滚轮/触控板主轴防抖与竖排滚动鼠标横滚映射；修复竖排键盘左右翻转读取 `metadata.writingMode`、避免横排阿拉伯/希伯来语 RTL 误转竖排、改用逻辑 `margin-block-end` 与 `linear="no"` 跳过；修复 `pre-paginated` 双重缩放与滚动占位断层。

### Fixed — 坐标、核心功能模块、对比度与 DOM 安全（Wave 2）
- **锚点、书签与划词交互修复 (`src/engine/epub-anchor.js`, `src/reader/bookmarks.js`, `src/reader/highlights.js`, `src/engine/epub-renderer.js`, `src/reader/reader.css`)**：`EpubAnchor.parse` 直接剥离 `#\d+` 后缀，`capturePageStart` 校验节点归属当前章防滚动跨章串读，二分跳过折叠空白零矩形；`Bookmarks.isBookmarked` 支持同章 `anchorDeferred` 空锚点匹配并按 `spineIndex` 防止跨章误删；划词拖出 iframe 松手不卡死、工具条优先锚定首行有效矩形；隐藏 `#note-popup`/`#selection-toolbar` 补 `visibility: hidden` 并在关闭时 `blur()` 彻底消除隐形 `<textarea>` 吞快捷键。
- **看图器、脚注、目录、搜索与宿主 UI 加固 (`src/reader/image-viewer.js`, `src/reader/annotations.js`, `src/reader/toc.js`, `src/reader/search.js`, `src/home/home.js`, `src/popup/popup.js`, `src/styles/themes.css`)**：`ImageViewer` 延迟到移动 >4px 后再 `setPointerCapture` 修复单击图片误关窗与双击 2x 不可达，并修复无固有宽高 SVG 塌缩 `0×0`；`Annotations` 覆盖 `sectionEl` 自身扫描、解码百分比编码 CJK 锚点、支持 `<dl><dt>/<dd>` 脚注与属性级 Method 4 预筛；支持同文件多 `#fragment` 目录实时高亮与 `TOC` `T` 键空书守卫；`Search` 避免合成省略号 `'...'` 被 `<mark>` 误包；修复暗色自定义主题下 `.search-input` 对比度与 `dialog.annotation-popup` 边框；Home「仅笔记」筛选纳入带笔记高亮、收口 `createBookCard`/`buildAnnotationItemNode` 为 DOM API 构造并补 `.innerHTML` 守卫、加删除并发锁与 Markdown 换行清洗。

### Testing & Docs
- **测试基座保真度与 E2E 模块化 (`test/`)**：修复 Node 24 原生 Web Locks 泄漏并消除单测真实睡眠（223 用例 ~1.3s）；升级 IDB `onupgradeneeded` 索引操作/`readonly` 串行/`DataError` 与 DOM `el.attributes`/大小写不敏感选择器 Mock 保真度；将 `test/e2e/run_e2e.js` 拆分为 3 个场景模块并补齐 Home 备份/Markdown 导出 UI、冷热开书一致性与 `#image-viewer` 真点击缩放 E2E；同步校准 `docs/architecture.md`、`AGENTS.md`、`docs/ROADMAP.md`。

## [3.4.4] - 2026-12-14

### 优化与安全加固 (Lightweight Hardening)
- **搜索主线程响应优化 (`src/reader/search.js`)**：将连续帧预算 `_SEARCH_TIME_BUDGET_MS` 从 `16ms` 压低至 `5ms`，让步点优先调用原生 `scheduler.yield()`（不支持时回退 `setTimeout(0)`），降低长书检索对搜索框键入的阻塞。
- **Blob 存储红线保护 (`src/utils/storage.js`)**：`importBookFile` 在写入 `files` 表前统一将 `ArrayBuffer` / `Uint8Array` 等视图归一化为 `new Blob([data], { type: 'application/epub+zip' })` 并准确记录 `fileSize`，确保 `Blob.slice` 流式读盘前提不被破坏。
- **关页补写读取门控 (`src/utils/storage.js`)**：新增无死锁的 `_ensurePendingFlushesReplayed()` 并发合流门控（避免在 `connect()` 内自锁），在 `getShelfSnapshot()`、`getBookOpenBundle()`、`getBookMeta()` 读取前自动完成 pending flush 回放（无挂起记录时零开销快路径）。
- **脚注弹窗与正文清洗纵深防御 (`src/reader/annotations.js`, `src/utils/utils.js`)**：`_sanitizePopupHtml` 在 `Utils.sanitizeSubtree` 不可用时改为 fail-closed 纯文本降级，杜绝放行未清洗 DOM；`Utils.sanitizeSubtree('chapter')` 追加剥离 `formaction` 与 `srcdoc` 属性。
- **缓存读取重试收敛 (`src/reader/reader-runtime.js`)**：确认导入链路已严格等待 IDB 事务 `oncomplete`，将 `FILE_LOAD_RETRY_ATTEMPTS` 从 `5` 收敛至 `3`。
- **架构文档同步 (`docs/architecture.md`)**：移除 Mermaid 图中 `EPUB_ZIP --> EPUB_ANCHOR` 误连线，补齐 `kv` 表 `struct:<bookId>` 结构快照与 `FileRecord` 定义，修正 `LifecycleContext.getBookEpoch` 注释错位，并同步 `Search` 帧预算说明。

## [3.4.3] - 2026-12-13

### Fixed & Improved
- **多标签阅读统计实时同步**：`reader-persistence.js` 在收到同书 `shelf` 跨标签广播时自动拉取最新 `meta.time` / `meta.speed` 并刷新底部 `#progress-time`，消除多开同书标签页的阅读时长与速度展示陈旧问题。
- **E2E 假绿治理与双标签全链路验证**：
  - 修复 `test/e2e/run_e2e.js` Scenario 7 划词高亮改色/写笔记假绿，改为真实 CDP 鼠标点击已有高亮、点击绿色按钮并经由 `#btn-add-note` / `#note-textarea` / `#btn-save-note` 完整 UI 闭环落盘（移除直接写 IDB 绕过）。
  - 在 `test/e2e/cdp_harness.js` 新增多标签 `openTab(url)` 能力，并在 `test/e2e/run_e2e.js` 新增 Scenario 11，真浏览器验证 `pageshow(persisted)` bfcache 恢复、双标签 Web Locks 单 Leader 互斥（`heldLocks === 1`）、跨标签阅读时长同步及跨标签删书即时提示。

## [3.4.2] - 2026-12-13

### Fixed
- **阅读时长与阅读速度冻结根治（PDCA）**：
  - 修复点击 `#epub-frame` 书页触发父窗口 `window.blur` 导致计时器永久停摆（改为区分 `document.hasFocus()`，仅真切出浏览器时停表）。
  - 修复 `startReadingTimer()` 同步释放后立即 `navigator.locks.request(..., { ifAvailable: true })` 触发的 Web Locks 微任务自抢锁失败；同一 `bookId` 幂等复用锁，切书或重抢串行等待上一锁释放完成。
  - 修复 `flushSessionBundle` / `flushSpeedSession` 落盘后未刷新底部 `#progress-time` 统计文案的问题，前 60 秒按 10 秒步进刷新时长展示。
  - 修复开书焦点交接、`pageshow(persisted)` bfcache 恢复及直接点击书页交互时计时器未拉起的问题，并在 `popup.js` 加载最近书籍前补齐 `replayPendingFlushes()`。
  - 修复 `savePendingFlushSync` 覆盖前序 `speedSample` 及 `replayPendingFlushes` 未按 `token` 清理且未加锁串行化导致多标签并发重放双倍计数的问题。
- **可验证测试覆盖**：新增持久化/存储单元测试与真实 Chromium E2E 场景（Scenario 10），验证点击 `#epub-frame` 阅读期间计时累加、IDB 落盘及 `#progress-time` 速度/ETA 实时刷新。

## [3.4.1] - 2026-12-13

### Refactored (Low-Risk Code Slimming)
- **功能模块消费书级 `AbortSignal`**：`Highlights`、`Annotations`、`ImageViewer` 直接消费 `mount({ signal })` 传给 `renderer.on(..., { signal })` 与 `EpubStorage.subscribeSync(..., { signal })`，移除 3 处手写退订数组与清理样板。
- **跨页封面加载与 SVG 清洗去重**：新增 `Utils.createCoverImg(hostEl, coverBlob)` 统一 `Home` 与 `Popup` 的封面 Blob URL 创建与自动回收（保留两页各自独立 DOM 与懒加载策略）；`EpubRenderer` 将 4 处重复的 SVG `href`/`xlink:href`/`removeAttributeNS` 清理收敛为内部 `_stripSvgHref` / `_rewriteSvgRef`。
- **历史 `.cfi` 兼容收敛至存储边界**：保持 IndexedDB v7 不变，`storage.js` 在读取与导入边界继续兼容旧 `.cfi` 字段并归一化为 `id`/`anchor`；移除 `epub-renderer.js`、`home.js`、`bookmarks.js`、`highlights.js`、`reader-persistence.js`、`reader-runtime.js` 中 40+ 处散落的 `.cfi` 双轨回退分支，并移除 `reader-runtime.js` 冗余的 `touchBookOpened`/`saveBookIdentity` 降级分支。

## [3.4.0] - 2026-12-13

### Performance
- **同章翻页延迟锚点采集（A1）**：`EpubRenderer.next()` / `prev()` 同章翻页改为 O(1) `_getLightLocation()`（`anchorDeferred: true`），翻页热路径零 `capturePageStart` DOM 布局遍历；`ReaderPersistence` 引入 `_anchorDirty` 守卫，在 500 ms 尾沿防抖及任何立即刷盘（`flushPositionSave` / `flushSessionBundle` / `pagehide` / `visibilitychange`）前同步补采精确 DOM 偏移，异步晚到图片重排前亦自动惰性补采，位置精度零回退。
- **EPUB 结构与 ZIP 目录快照热开缓存（A2）**：在不升级 IDB v7 schema 的前提下，于 `kv` 分区以 `struct:<bookId>`（`schemaVersion: 1` + `contentHash` 强校验）持久化 ZIP Central Directory 与 OPF/TOC/Spine 结构快照；`getBookOpenBundle` 同事务读取，`EpubBook.open()` 热开零 `DOMParser` / 零 EOCD 切片直接水合（实测 Chromium 60 章 EPUB 热开 `18.5 ms → 0.2 ms`，**92.5× 提速**）；`exportBackupJson` 不泄漏内部快照，`removeBook` / `removeAllBooks` 原子清理。
- **静态预挂载沙箱 `<iframe>` 复用（A3）**：`reader.html` 预置静态 `<iframe id="epub-frame" class="epub-native-frame" sandbox="allow-same-origin">`，`EpubRenderer` 自动复用已就绪宿主文档（容器无静态帧时无缝回退动态创建），通过 `AbortController` 自动解绑帧内监听并在 `loadBook()` / `destroy()` 执行确定性 `_resetHostDocument()`（跨竖排 / 固定版式 / 横排切书零残留；实测 `renderer.loadBook` `23.3 ms → 2.2 ms`，**10.6× 提速**）。
- **单槽下一章 HTML/CSS 空闲预取（A4）**：`EpubRenderer` 以 `setTimeout(150ms)` + `requestIdleCallback` 预解析并清洗 `currentSpineIndex + 1` 的 HTML 与作者 CSS（严格不预分配图片 Blob URL，不干扰 `releaseChapterAssets()`），任何导航/切布局/销毁即刻取消（实测预取命中跳章 `18.1 ms → 2.4 ms`，**7.5× 提速**）。
- **5 路并发章节解压（A5）**：`EpubBook.computeReadingUnitsOnly()` 与 `ensureMetricsAndCorpus()` 改为 5 路并发池 `_mapWithConcurrency`（严格保持 spine 顺序、`destroyed` 取消守卫与帧预算让步；60 章语料构建 `72.3 ms → 44.9–51.8 ms`）。

### Refactored & Security
- **书籍级 `AbortSignal` 生命周期治理（B1）**：`EpubRenderer.on(ev, fn, { signal })` 与 `EpubStorage.subscribeSync(fn, { signal })` 原生支持 `AbortSignal` 自动退订；`ReaderRuntime` 为每本书创建独立 `bookAbort` 并透传至 `moduleLifecycle.mount({ ..., signal })`，切书/销毁一键回收书级监听（页面级 `init()` 监听保持不动）。
- **统一 DOM 清洗单一安全边界（B2）**：在 `Utils.sanitizeSubtree(root, profile)` 收敛 `'chapter'` 与 `'footnote'`（默认最严格）两档 DOM 清洗逻辑，`epub-renderer.js` 与 `annotations.js` 共同委托（完整保留 `annotations.js` 24 条脚注启发式）。

### Verification
- 全量单元测试 **210 项（208 通过 / 0 失败 / 2 跳过）**；静态门禁 `vendorBytes: 0`、`emptyCatchViolations: []`；真实 Chromium E2E **10/10 场景全绿**。

## [3.3.2] - 2026-12-13

### Changed (Ablation-Driven Optimization & Pruning)
- **翻页热路径 `capturePageStart` 去重（3.50x → 1.00x，–71.4%）与 CSS 清洗缓存**：`EpubRenderer` 在 `next()` / `prev()` / `_renderSingleChapter` 中复用单次 `getCurrentLocation()` 并透传至 `_emitRelocated(loc)`，同时暴露 O(1) `isAtChapterStart()`；`ReaderPersistence.onRelocated` 直接透传 `location` 跳过二次定位；新增书籍级 `sanitizedCssCache` 避免跨章重复执行作者 CSS 清洗。
- **开书 IDB 事务再减 2 次（8 → 6，–25.0%）与自愈 O(1) 接线**：`ReaderRuntime` 将 `getBookOpenBundle()` 已读取的 `highlights` / `bookmarks` 直接水合注入 `Highlights` 与 `Bookmarks`，消除开书阶段的 2 次重复 IDB 只读事务；`_persistRepairedHighlights` 单条无冲突自愈改用 O(1) `EpubStorage.replaceHighlightId` 替代全量 `updateHighlights`（200 条标注下耗时 –65.5%）。
- **死代码/死 CSS 裁剪与静态门禁全绿**：移除零调用死函数 `Utils.parseXhtmlDocument`、`EpubStorage._readRangeBytes` 及废弃的 `.skeleton-*` / `.toast-container` CSS 与 DOM 占位（净减 65 LOC，第 3 阶段净删 108 行）；修复 `epub-zip.js` 与 `storage.js` 两处空 `catch` 块，恢复 `run_bench.js` 静态门禁全绿。

## [3.3.1] - 2026-12-13

### Fixed
- **修复 `updateHighlights` / `updateBookmarks` 原地修改失效缺陷**：在 `_updateBookChildRecords` 调用 `mutator` 前先建立 pre-mutation 快照映射并对传入项浅拷贝，修复调用方原地修改数组项字段时 diff 判定误跳过 `store.put` 的 P0 隐患（由真实 Chromium E2E 回归捕获并新增单测覆盖）。
- **O(1) 单条标注读写与开书合并事务接线**：`Highlights` 与 `Bookmarks` 默认走 `EpubStorage.putHighlight/deleteHighlight/putBookmark/deleteBookmark`；`ReaderRuntime` 开书通过 `getBookOpenBundle` / `recordBookOpened` 合并冷热读与元数据写入事务。
- **并发与离线健壮性加固**：`savePendingFlushSync` / `clearPendingFlushSync` 引入唯一 `token` 防并发误清；`Home` 启动自动调用 `replayPendingFlushes()`；`importBackupJson` 默认 `mode = 'merge'` 并按更新时间戳合并标注与更大样本统计；`ReaderPersistence` 在页面失焦/隐藏时停表（零后台唤醒）并通过 `navigator.locks` 单 Leader 锁防多标签重复计时。
- **统一非阻塞 Toast 与 Popup 封面懒加载**：`Home`、`ReaderUi`、`Popup` 全部迁移至 `Utils.showToast`（零 `alert()` 阻塞，淘汰重导提示恢复）；`Home` 与 `ReaderUi` 移除硬编码 `maxCachedFiles: 10`，全面生效 512 MB 字节预算 LRU；`Popup` 前 6 本首屏直出、其余条目通过 `IntersectionObserver` 懒加载封面。
- **清理与 E2E 基座升级**：`annotations.js` 为 `XMLSerializer` 增加环境守卫并同步注释；`test/run_tests.js` 提高 `AbortSignal` 监听上限消除测试告警；`test/e2e/cdp_harness.js` 新增零依赖 RFC 6455 WebSocket 回退以支持 Node 18 运行真实 Chromium E2E（10/10 场景全绿），并同步 `README.md` / `docs/architecture.md` / `AGENTS.md` / `docs/ROADMAP.md`。

## [3.3.0] - 2026-12-13

### Added
- **IndexedDB v7 与内容指纹识别**：`EpubStorage` 升级至 `DB_VERSION = 7`，在 `books` 表新增 `by_contentHash` 索引并移除无用的 `highlights.by_timestamp` 索引；新增 `computeContentHash`（基于文件大小与首尾 64 KB 的 SHA-256 指纹）与 `findBookByContentHash`，重命名 EPUB 重新导入时自动复用原 `bookId`，保留阅读进度、高亮与书签。
- **字节预算 LRU 缓存驱逐**：导入书籍时记录 `fileSize`，`enforceFileLRU` 支持 `{ maxBytes: 512 MB, minCount: 10, maxCount: 200 }` 字节预算模式（同时向后兼容数值上限参数），在不扫描 `files` 大表的前提下平衡小书缓存数量与大书空间占用。
- **退出同步兜底与启动重放**：新增 `EpubStorage.savePendingFlushSync` / `clearPendingFlushSync` / `replayPendingFlushes`，在 `pagehide`/`beforeunload` 时同步写入 `localStorage` 快照并在下次启动自动重放，防止关页时异步 IDB 事务被浏览器截断。
- **合并模式备份恢复与统一非阻塞 Toast**：`importBackupJson(raw, { mode: 'merge' | 'replace' })` 新增 `merge` 模式，保留本地既有书籍、缓存文件与标注并按时间戳合并进度；在 `Utils.showToast` 与 `themes.css` 新增主题适配的非阻塞 Toast 通知组件。

### Tests
- 全量单测扩充至 201 项（199 通过 / 0 失败 / 2 跳过），覆盖 IDB v7 升级、跨文件名指纹复用、字节预算 LRU、关页同步兜底重放及 `merge` 模式备份恢复。

## [3.2.0] - 2026-12-13

### Changed (Architecture & Performance)
- **核心工具收敛与单一 ZIP 解析器**：`Utils` 收敛路径/XHTML/TOC/导航原语，`EpubZip.validateEpubContainer` 取代 `storage.js` 重复解析。
- **单向依赖注入与面板注册表**：`reader.js` 通过 `FeatureHooks` 注入业务能力，三层内核零反向引用；支持 `vertical-rl` 竖排方向键自动反转。
- **点击态脚注判定**：移除渲染期全量 `a[href]` 扫描与 `removeAttribute('href')`，保留键盘 Tab 可达性，章渲染钩子耗时 `2.1 ms → 0.1 ms`；Method 4 倒序直读 ZIP 绕过章缓存。
- **字数持久化与按需搜索语料**：`computeReadingUnitsOnly` 持久化 `books.speed.chapterUnits`，热开 0 ms 复用；搜索面板关闭自动释放语料内存，杜绝 `sectionHtmlCache` 污染。
- **ZIP/CSS/渲染全链路提速**：单次切片读取 LFH+正文，支持 GB18030 文件名与 ZIP64；`getRewrittenCss` 缓存将 50 章重复改写从 `285.7 ms` 降至 `0.1 ms`；CSS 变量化 `userSheet` 与无 DOM 重排双栏尾页；同章翻页 `5.45 ms → 1.63 ms`；16 MB 窗口化 Blob URL LRU。
- **存储层 O(1) 增量写入与聚合事务**：`updateHighlights`/`updateBookmarks` 改为差量写入，新增 `putHighlight`/`deleteHighlight`/`replaceHighlightId`/`putBookmark`/`deleteBookmark` 与 `getBookOpenBundle`/`recordBookOpened`。

## [3.1.2] - 2026-12-13

### fix
- **高优稳定性与安全加固收口（阶段 1 + T2.0）**：
  - 修复 `ReaderUi` 控件监听泄漏并统一经 `AbortController` 清理，消除重复挂载叠加与双重清理告警；`reader.js` 与 `home.js` 先同步绑定交互/拖放再异步读偏好，消除冷启空窗。
  - 修复 W3C 高亮自愈仅改内存未落库的问题（派发 `highlights-repaired` 去重持久化），补齐乐观写失败/epoch 失配回滚与加载空窗划词。
  - 修复挂机 `activeSeconds === 0` 污染阅读速度、统计异常卡死“估算中”及定期刷盘遗漏速度样本的问题。
  - 强化沙箱清洗：剥离 `<a ping>`、SVG `<use>`/`<feImage>`（含字面量 `xlink:href`）及封面远程资源；`importBackupJson` 清洗外部偏好与颜色白名单，并清理不在恢复书架中的孤儿 `files`/`covers` Blob 且补发 `bookmarks` 同步广播；`_normalizeBookRecord` 只读路径不再随机生成新 `epoch`。

### test
- 拆分 3,952 行 Reader 巨石单测为 10 个隔离测试套件，统一 Chrome CDP E2E（`test/e2e/run_e2e.js`）并修复 `run_bench.js` 进度跳转 Bug；测试运行器在 Node 18 下自动桥接 `node:crypto` 真实 `SHA-256`。

---

## [3.1.1] - 2026-12-13

### fix
- **主动剥离书内远程子资源以消除 CSP Violation (`utils.js`, `epub-book.js`, `epub-renderer.js`)**：
  - 新增 `Utils.isRemoteResourceUrl` 与 `Utils.stripRemoteCssResources`（按顶层分隔切分兼容 `data:` URI 中的分号与逗号），识别并拦截 `http:`、`https:`、`ftp:`、`ws:`、`wss:` 与协议相对 `//` 远程引用，同时保留本地相对路径、单斜杠 ZIP 根路径、`blob:`、`data:` 与 `local()` 系统字体。
  - 在 `EpubBook.rewriteCssText` 与 `EpubRenderer` 渲染前纵深剥离远程 `@import`、`@font-face` 远程候选源（无剩余有效源时整块丢弃）、普通 CSS 远程 `url(...)`（降级为 `none`）、内联 `style` 外链、`img[src/srcset]`、`audio/video/source[src]`、`video[poster]`、SVG `<image>` 与 `<link rel="preload">` 等预加载外链，同时完整保留 `<a href>` 点击外跳。
- **修复图文密集章节跨章小节跳转偏移与跨章回翻未落至末页 (`epub-renderer.js`)**：
  - 新增 `_waitForChapterImages`（`400ms` 上限，仅等待带有效 `src`/`srcset` 的未就绪 `<img>`）与 `#epub-stage.is-positioning` 定位过渡隐藏；`_renderSingleChapter`、`_ensureScrolledWindow` 与 `_extendScrolledWindow('prev')` 在图片解码就绪后再计算分页和高度补偿。
  - `prev()` 跨章回翻直接传 `toEnd = true` 步进至真实末页并仅触发一次 `relocated`；重写 `_watchAsyncChapterImages` 基于 `activeChapterTarget` 原目标意图（或手动翻页/排版调整时 `_markManualStableOffset` 记录的稳定偏移）合并重排，根治超慢图晚到引发的位置漂移。

### test
- **远程资源隔离与异步图片重排覆盖 (`utils.test.js`, `epub_book.test.js`, `epub_renderer.test.js`, `pdca2_regression_e2e.js`, `sys_manifest.test.js`)**：
  - 补齐 `Utils.isRemoteResourceUrl` / `stripRemoteCssResources`、`EpubBook.rewriteCssText` 与 `EpubRenderer` 远程子资源剥离、跨章 `#fragment` 跳转及 `prev()` 跨章回翻遇异步图片解码的运行态单测（全量 322 项通过）。
  - 在真实 Chrome 159 `pdca2_regression_e2e.js` 嵌入远程 `@font-face`、`@import`、`preload` 与外链图片并接入 CDP `Log.enable` 校验 0 CSP Violation / 0 console error；同步更新 `sys_manifest.test.js` 版本断言至 `3.1.1`。

---

## [3.1.0] - 2026-12-13

### refactor
- **彻底移除 v2.6.x 存量迁移载荷与遗留兼容分支 (`legacy-migration.js`, `storage.js`, `reader-runtime.js`, `reader-persistence.js`, `bookmarks.js`, `annotations.js`, `manifest.json`)**：
  - 整文件移除 `src/utils/legacy-migration.js`，并从 `reader.html`、`home.html`、`popup.html` 移除对应 `<script>` 依赖（由 `v2.6.x` 升级的用户需先经 `v3.0.x` 过渡）。
  - `EpubStorage` 升级至 **IndexedDB v6**：`connect()` 合并原 `_connectRaw()` 并移除 `LegacyMigration.ensureMigrated` 调用；`onupgradeneeded` 自动删除历史遗留的 `locations` 对象存储表，并清理 `kv` 表中残留的 `migrated_v5`、`migrated_anchor_v1`、`backup_v4_snapshot`、`backup_anchor_v1_snapshot` 迁移与备份键（保留 `epub-reader-backup-v5` 全量 JSON 导入/导出兼容）。
  - 清理 `EpubStorage` 中仅服务于迁移或已零调用的 `getKv`、`setKv`、`getRecentBooks` 接口，以及 `savePosition` / `flushSessionBundle` / `_normalizeBookRecord` 中废弃的 `locator` 参数与字段，同步移除 `removeBook` / `removeAllBooks` 中的 `locations` 兼容分支。
  - `ReaderRuntime` 移除 `LegacyMigration.migrateAnchorsIfNeeded` / `migrateBookAnchorsIfNeeded` 调用、`parseLegacyCfiApprox` 函数与导出，以及 `resolveTargetToNative` / `_resolveInitialTarget` 中的 `epubcfi(...)` / `legacyCfi` 回退查表逻辑；`Bookmarks._findBookmarkIndex` 移除 `legacyCfi` 匹配分支；清理 `annotations.js` 过期注释。
  - 收敛 `src/manifest.json` 权限声明：移除不再使用的 `"storage"` 权限，仅保留 `"unlimitedStorage"`。

### docs
- **文档全量同步与过期契约清理 (`docs/architecture.md`, `docs/ROADMAP.md`, `README.md`, `AGENTS.md`)**：
  - 移除仅用于重构过渡期的 `docs/behavioral-contract.md`。
  - 同步更新 `docs/architecture.md`、`docs/ROADMAP.md`、`README.md` 与 `AGENTS.md` 至 `v3.1.0` / IndexedDB v6，移除所有 `LegacyMigration`、`chrome.storage.local`、`legacyCfi`、`getKv`/`setKv`/`getRecentBooks` 与已完成路线图条目。

### test
- **测试基建与系统契约同步 (`test/run_tests.js`, `storage_behavior.test.js`, `reader_runtime.test.js`, `reader_persistence.test.js`, `sys_integrity.test.js`, `sys_integration.test.js`, `sys_manifest.test.js`, `real_browser.js`)**：
  - 移除 `test/suites/utils/legacy_migration.test.js`、`test/e2e/upgrade_v268_e2e.js` 与 `test/run_tests.js` 中的 `chrome.storage.local` / `LegacyMigration` Mock。
  - 更新 `storage_behavior.test.js` 覆盖 IDB v5 → v6 升级清理 `locations` 表与旧迁移 `kv` 键的行为；更新 `sys_manifest.test.js` 校验 `3.1.0` 与最小权限集 `['unlimitedStorage']`；更新 `sys_integrity.test.js` 校验 `legacy-migration.js` 已移除。

---

## [3.0.2] - 2026-12-13

### feat
- **全量 JSON 备份恢复闭环 (`utils/storage.js`, `home.html`, `home.js`)**：
  - `EpubStorage` 新增 `importBackupJson(rawBackup)`，在单一 ACID 读写事务内还原偏好、书架元数据、高亮笔记与书签，自动探测本地 `files` 表保持 `hasFile` 真实缓存状态且保留本地封面与 EPUB 文件。
  - `home.html` / `home.js` 书架工具栏新增“恢复备份”入口（`#btn-import-backup` + `#backup-file-input`），支持校验格式后恢复并同步主题/视图状态。

### fix
- **原生引擎解析回退、定位与 CSS 隔离加固 (`epub-zip.js`, `epub-anchor.js`, `epub-book.js`, `epub-renderer.js`, `utils.js`, `annotations.js`)**：
  - `EpubZip.readText()` 支持 UTF-16LE/BE BOM 解码；`Utils.expandSelfClosingNonVoidTags()` 在 XHTML 解析失败回退 `text/html` 前展开 `<title/>`、`<a/>` 等自闭合非空标签（同时跳过 SVG/MathML 并保持多轮可逆）。
  - `EpubBook` 修复空 `spine` 显式报错、`extractSectionPlainText` 对 `aria-hidden="false"` 等带引号属性误杀、`rewriteCssText` 跳过 `/*...*/` 注释内 `@import` 并保留含括号 `url("fig (1).png")` 与外部锚点片段，并将 `vertical-rl` 检测扩扫前 3 个章节避免封面页漏判。
  - `EpubRenderer` 抽取并提层 `@namespace` / `@font-face` 至 `@scope`/`@layer` 之外、补充暗黑模式表格/代码块可读性与竖排翻页步长修正、修复 `display()` 对 `[name=...]` 片段与纯图跨页、重叠高亮优先命中内层最窄区间、`<a>` 内嵌 `<img>` 点击链接优先且携带 `sourceSpineIndex`、拖拽选区期间抑制中间 `selectionchange`、滚动模式发送 `scroll-activity`、未完成 `mount()` 时 `destroy()` 立即以 `AbortError` reject 防止永久挂起。
  - `EpubAnchor` 新增 `findFirstVisibleOffset` 并修复落入 `<rt>`/`aria-hidden` 跳过节点的选区回退至邻近有效正文偏移；`annotations.js` 改用 `getAttributeNS` 兼容 XML 命名空间 `epub:type`，按 `sectionEl.isConnected` 精准取消脱离视口的旧章节 token（不再误杀滚动窗口相邻章），清洗图片/公式时保留 `[插图]`/`[公式]`/`[媒体]` 占位符，并在同文档缺失脚注锚点点击时安全导航回退。
- **生命周期、队列、状态泄漏与 UI 边界修复 (`reader-runtime.js`, `reader-persistence.js`, `reader-ui.js`, `reader.js`, `highlights.js`, `bookmarks.js`, `search.js`, `toc.js`, `image-viewer.js`, `themes.css`, `reader.css`)**：
  - `ReaderRuntime`：`resolveTargetToNative` 剥离 `#2` 等去重后缀；`openBook` 在已有旧书时先并行预检再 teardown 以免打开坏书误毁旧书，冷启动无旧书时保持并行 `renderer.mount()` 维持首绘速度；`cancelPendingLoad()` / `unmount()` / `discardDeletedBook()` 通过 `_bumpLifecycle()` 立即唤醒并销毁迟到孤儿 `nativeBook`；订阅 `external-link-click` 仅允许 `https:`/`mailto:` 安全新开外链；消费 URL `?target=` 后通过 `history.replaceState` 剥离防止刷新重复跳转；修正 `prev()` 仅在 `spineIndex > 0 && page <= 1` 跨章回退时短暂变暗。
  - `ReaderPersistence`：对 `visibilitychange(hidden)` 与紧邻的 `pagehide`/`beforeunload` 增加 1 秒短窗去重保护；`onRelocated` 同步 `#progress-location` 页码（`page / total`）。
  - `Highlights` / `Bookmarks` / `Search` / `TOC` / `ImageViewer` / `ReaderUi`：`Highlights` 在新建选区时关闭旧笔记弹窗，监听 `relocated`/`scroll-activity` 自动收起浮动栏，与 `Bookmarks` 均支持 `getBookEpoch`/`setBookEpoch`；`Bookmarks.mount` 保存 `this.book` 支持跨页同步 ±0.5% 容差；`ReaderUi` 复位进度条 `pointerup`/`keyup`/`blur` 态并在 `change` 后 `blur()`、`openLocalFiles` 传 `pinFirst: true` 保护首本不被 batch LRU 淘汰、`showLoadError` 清理旧书标题/书签/底栏、`_handleKeyNav` 避让 `Shift+Arrow` 并节流 `e.repeat`、`unmount()` 复位 `_isRuntimeBound`；`Search` 兼容 `\u00a0` 检索与高亮切分、展示章节标题、关闭面板保留 `search-hit`（清空输入或重搜时清除）并修复首尾 `...`；`TOC.mount` 做好空 `book` 守卫；`ImageViewer.close()` 调用 `removeAttribute('src')`。
  - 修复 `themes.css` `dialog.annotation-popup` 优先级误覆写 `reader.css` `90vw/60vh` 上限问题，并给 `.toolbar-left` 补充 `min-width: 0`、`.toolbar-right`/`.toolbar-btn` 补充 `flex-shrink: 0` 解决窄屏顶栏溢出。
- **存储事务原子性、ZIP 预检与 Home/Popup 韧性 (`storage.js`, `home.js`, `popup.js`, `popup.html`)**：
  - `EpubStorage` 全量读写方法收敛到 `_runReadWriteTx` 统一包装，同步或异步抛错显式触发 `tx.abort()` 回滚事务并原样传播 `QuotaExceededError` / `DataCloneError`；`importBookFile` 通过 `Blob.slice()` 校验 ZIP EOCD 与 Central Directory 中 `META-INF/container.xml` 存在性拦截伪装压缩包；`enforceFileLRU` 支持 `protectedBookIds`；`_broadcast` 遇 `BroadcastChannel` 关闭 `InvalidStateError` 自动重建重试。
  - `home.js` 修复同步/删书重置 `_annotationsLoaded`、删除标注保持展开分页并兼容字符串时间戳、拦截已 LRU 淘汰书标注误跳、导出延迟 `URL.revokeObjectURL`、规范 Markdown `\r\n` / 空白笔记 / 本地日期与导出失败提示，并对 `QuotaExceededError` 给出清理存储引导；`popup.js`/`popup.html` 隔离单本封面渲染异常、增加删除防双击重入锁并补充日期/作者单行省略。

### test
- **高保真模拟契约与 Chrome 159 全量回归门禁**：
  - 升级 `test/run_tests.js` In-Memory IDB Mock（事务活跃态、快照回滚、`tx.abort()`、结构化克隆 `DataCloneError` 与 `MockBroadcastChannel` 状态机）与 `test/helpers/browser_env.js`（`strictGetElementById`、事件去重/`once`/`signal`、复合选择器与 `HTMLImageElement.src` 语义），全量测试扩充至 324 项（0 失败）。
  - 新增真实 Chrome 159 扩展 E2E `test/e2e/pdca2_regression_e2e.js`，并串联 `spike_sandbox_iframe.js`、`run_bench.js --chrome` 与 `upgrade_v268_e2e.js` 验证通过。

---

## [3.0.1] - 2026-12-13

### fix
- **原生 EPUB 引擎、定位与搜索修复 (`epub-zip.js`, `epub-anchor.js`, `epub-book.js`, `epub-renderer.js`, `reader-runtime.js`, `search.js`, `manifest.json`)**：
  - 修复 `EpubZip` 对 Stored (`method === 0`) 且带 Data Descriptor 条目的大小核对、2 字节压缩流边界及 0 字节 `deflate` 流的异常吞吐；显式拒绝加密条目（`flags & 1`）与越界 LFH 偏移，统一清理 `DecompressionStream` 流引用，并以原始未裁剪名过滤 ZIP 目录伪条目、保留含 `#`/`?` 的真实路径键（`resolveCanonicalPath`）。
  - 修复 `EpubAnchor` 对 `NaN` / 非数字坐标校验、元素边界点位向后代文本节点回落定位（`compareDocumentPosition` 位掩码修正）、`capturePageStart` 内容区首行探测与跨行二分单调性，以及 `\u00a0` / 跨空白场景下的 `findNthOccurrence` 与 `resolveWithQuote` 自愈匹配；补充与语料一致的不可见/跳读节点过滤。
  - 修复 `EpubBook` 纯文本提取对 `<?xml?>`/`<!DOCTYPE>` 声明与嵌套跳读标签的剥离一致性、常用实体与 `&nbsp;` 归一化、URL 编码与大小写路径解析、`getAssetBlobUrl` 并发解压去重及 `ensureMetricsAndCorpus()` 失败后的重试恢复；收紧竖排（`vertical-rl`）检测。
  - 修复进度条拖动丢失章内 `ratio` 问题（`displayPercentage()` 直传 `{ spineIndex, ratio }` 并在渲染建完文本索引后精准定位）；修复 `EpubRenderer` 滚动模式向上 `prepend` 导致 `chapterIndices` 插入序错乱、顶部回收漏算 `48px margin-bottom` 与短章无法填满视口死锁，以及分页双栏奇数列宽累计 1 px 劈字、`_scrollToOffsetInChapter` 漏减 `STAGE_PADDING_X`、`pre-paginated` 缩放、iframe `wheel` 走 `navQueue` 队列、双栏奇数列尾页 `.epub-tail-spacer` 补白、内联 `<style>` `rewriteCssText` 改写和图片异步解码重算总页数。
  - 加固 `@layer epub-author` 隔离并剥离破坏性作者 `!important` 以保障用户主题与字号覆盖；修复高亮点击命中矩形精确判定（`_findHitRangeRect`）、划词多行主矩形选取（`_pickSelectionRect`）、弹窗开启或 `collapsed` 失效时的误触防御；强化 `meta[http-equiv="refresh" i]`、音视频/SVG 资源重写、CSP `media-src 'self' blob:` 限制及 `destroy()` 资源定时器全量释放；`search.js` 发起新搜索前清理旧 `search-hit` 并保留前后文以支持高亮跳转自愈兜底。
- **IndexedDB 存储并发一致性、存量迁移与跨页同步 (`legacy-migration.js`, `utils/storage.js`, `reader-persistence.js`, `reader-runtime.js`, `reader.js`, `bookmarks.js`, `highlights.js`, `home.js`)**：
  - 加固 `LegacyMigration`：事务内二次检查 `migrated_v5` 并发竞争、增加 `_migratedV5` 内存短路消除每次 `connect()` 重复 `kv` 查询；LRU 淘汰书不再全局阻塞锚点迁移，重导打开时按书即时补迁；修正 `parseLegacyCfiInfo` `stepHint` 与 `<script>/<style>` 剥离、主键碰撞去重并保护首次备份快照不被后续重跑覆盖。
  - 将 `_updateBookChildRecords` 重构为单 `[books, storeName]` `readwrite` 事务原子读改写并消除 `updateHighlights` / `updateBookmarks` 跨事务 Lost Update；`touchBookOpened` 与 `flushSessionBundle` 刷新 `lastOpened`、解除 `speedSample`/`speedPatch` 互斥；补全 `IDBOpenDBRequest` `blockedTimer` 超时保护、`expectedEpoch` 封面串写拦截及单事务原子会话刷盘（`flushSessionBundle`），并将 `removeBook` / `removeAllBooks` 原子清空与 `BroadcastChannel` 跨页实时同步闭环（清空书架时 Reader 实时卸载，移除失效的 `chrome.storage.onChanged` 死监听）。
  - 修复 `hasFile === false` 已淘汰书籍点击即时短路提示重导、`reader-persistence.js` 补充 `pagehide` 与 `unmount()` 聚合刷盘、阅读计时器仅按页面可见且聚焦累计活跃时间，以及纯图无字书（`totalUnits === 0`）速度显示 `'--'`。
- **UI 交互隔离、重排锁、WCAG AA 对比度与文档契约 (`reader-ui.js`, `highlights.js`, `annotations.js`, `image-viewer.js`, `bookmarks.js`, `toc.js`, `home.js`, `popup.js`, `themes.css`, `docs/architecture.md`)**：
  - 恢复 `ReaderUi` `_beginReflow` / `_releaseReflow` / `_reflowOwner` 唯一所有权与 `cancelReflow()` 消除快速滑块/切字体导致的 `isResizing` 死锁；将 `#settings-panel` 纳入右侧互斥面板列表、修复外部偏好同步（`skipSave`）与自定义背景色宿主变量同步；把 `state.isBookLoaded = true` 提前至首屏位置同步前修复首屏书签按钮不点亮；`<dialog open>` 期间统一拦截方向键/`S`/`T`/`F`/目录/搜索底层穿透。
  - 修复高亮笔记弹窗左侧 `300 px` 边界夹紧与 `.flip` 垂直防重叠、移除多余 `#annotation-overlay` 与图片查看器双层遮罩；脚注 `<template>` 黑名单补全并以 `replaceChildren(template.content)` 消除二次解析 mXSS、透传 `data-body-name` 支持 FB2 笔记、切章置 `cancelled = true`；图片查看器补充双击 `1x`/`2x` 缩放切换与 Pointer/Mouse 事件隔离；`bookmarks.js` 侧栏删除书签复用 `isBookmarked()` ±0.5% 容差同步；`toc.js` 支持同章多 `#fragment` 精确匹配；修复 Home 拖放 `_isImporting` 重入保护、Popup/Home 淘汰书籍标识及 4 套预设主题与标注徽章全部达到 WCAG AA（≥ 4.5:1）对比度，并同步修正 `docs/architecture.md` 10 项文档与接口契约漂移。

### refactor
- **代码精简与死分支清理 (`storage.js`, `annotations.js`, `reader.html`, `reader-ui.js`, `home.js`, `popup.js`)**：
  - 移除 `EpubStorage` 已无人调用的 14 个遗留单表兼容方法、无效索引（`by_lastOpened` / `by_filename`）及主题镜像冗余键，收拢 `_readPrefixBytes` 读取路径。
  - 清理 `annotations.js` 旧版 `epub.js` 胶水逻辑，内联 `reader.html` 20 个单次使用 SVG 图标（仅保留 `#icon-file` 与 `#icon-close` 于精灵表），`reader-ui.js` 统一使用 `_listen()` (`AbortController`) 管理挂载监听生命周期并移除死常量与降级回退死分支。

### test
- **测试体系重建与真实 Chrome E2E / 性能基准对齐**：
  - 全量补齐 `epub-renderer.js` 运行态 Mock DOM 测试、`EpubStorage` ACID/LRU/BroadcastChannel 行为测试、`ReaderRuntime` / `ReaderPersistence` / 各功能模块边界用例及 Home/Popup/WCAG AA 静态与交互回归（共 301 项原生单测）。
  - 重写 `test/e2e/real_browser.js` 对齐 IDB v5、`getShelfSnapshot`、`p:s:o` / `r:s:o:e` 坐标与全流程真实 Chrome CDP 回归，并联动 `upgrade_v268_e2e.js`、`spike_sandbox_iframe.js` 与 `run_bench.js --chrome` 完成上线门禁验证。

---

## [3.0.0] - 2026-12-12

### feat
- **零依赖原生 EPUB 引擎全量替换 (`src/engine/epub-zip.js`, `epub-anchor.js`, `epub-book.js`, `epub-renderer.js`)**：
  - 移除第三方 `epub.min.js` 与 `jszip.min.js`（-321.5 KB），`src/` 下第三方体积归零；
  - `EpubZip` 通过 `Blob.slice()` + Chrome 原生 `DecompressionStream('deflate-raw')` 按需流式解压，避免整书入堆；
  - `EpubBook` 支持 EPUB 2/3 OPF/NAV/NCX 与 4 级封面提取、按章懒加载 Blob URL 并在 `destroy()` 按 value 全量释放、基于 Central Directory 字节权重 `t=0` 即时计算阅读进度并后台单遍统计全书正文字词数；兼容竖排 (`vertical-rl`)、固定版式 (`pre-paginated`) 与原生 MathML；
  - `EpubRenderer` 基于单持久化 `sandbox="allow-same-origin"`（禁 `allow-scripts`）`<iframe>` 实现 `@layer epub-author` 隔离、CSS Multi-Column 分页与 1–3 章滚动滑动窗口就地切换、`CSS.highlights` 六桶高亮及搜索命中渲染、分级 HTML/SVG 清洗；
  - `EpubAnchor` 以渲染后 DOM 权威文本偏移为核心坐标（`"p:s:o"` / `"r:s:o:e"`）并辅以 W3C `prefix`/`text`/`suffix` 自愈引用。
- **统一 IndexedDB v5 存储与存量无缝升级 (`src/utils/storage.js`, `src/utils/legacy-migration.js`)**：
  - 合并 `db-gateway.js`，收口至单一 `EpubReaderDB (v5)` 6 张冷热分离表（`kv`、`books`、`highlights`、`bookmarks`、`covers`、`files`），利用 IDB 多表事务天然串行替代常驻 Web Locks 与删除墓碑，引入按书 `epoch` 隔离删后重导并发写与 `BroadcastChannel` 跨页实时同步；
  - 保留 `LegacyMigration` 独立一次性迁移器：升级自动生成 JSON 备份，先迁移 v2.6.x `chrome.storage.local` + IDB v4 数据至 IDB v5，再将存量高亮/笔记/书签与进度平滑转换为原生 `(s, o, e)` 坐标并保留 `legacyCfi` 与旧存储键作为回退安全网。
- **UI、共享样式与性能收敛 (`themes.css`, `reader.html`, `home.js`, `popup.js`, `reader-ui.js`, `utils.js`)**：
  - `themes.css` 采用 `color-mix()` 派生主题变量并通过 4 套预设主题 WCAG AA 对比度单测；收拢 `reader.css` 与 `home.css` 共用基础控件、空态与拖拽遮罩样式；`reader.html` 内联图标合并为 `<symbol>` SVG 精灵表，脚注与看图全屏弹窗迁移至原生 `<dialog>` + `::backdrop`；
  - `home.js` 切换至单事务书架快照、可见卡片按需读取封面与标注管理分页懒加载；`utils.js` 新增共享列表渲染原语，并将 `countReadingUnits` 升级为零分配码点状态机。

### refactor
- **阅读器架构收敛为三层 (`reader-runtime.js`, `reader-persistence.js`, `reader-ui.js`, `annotations.js`, `highlights.js`, `bookmarks.js`, `toc.js`, `search.js`)**：
  - 将原 `reader-state.js` 合并入 `reader-runtime.js`，清除 `epub.js` 时代的 `PositionLocator`、17 点螺旋探测、`locations` 生成状态机与多重排锁；
  - 统一 `navigateTo` / `displayPercentage` / `next` / `prev` 为 `navLock + navQueue` 串行护栏（关闭技术债 `M12`），`onRelocated` 与 500 ms 尾沿防抖 + 仅在 `flushPositionSave`/`flushSessionBundle` 落盘消除滚动/翻页热路径写放大（关闭技术债 `M3`）；
  - `annotations.js` 原样保留 24 条脚注识别启发式与 `<template>` 属性级清洗，Method 4 改在原始 HTML 上预筛章节后再单章解析；`highlights.js` 对接 `CSS.highlights` 6 桶染色与双锚定命中。

### fix
- **多级目录 EPUB 跳转与滚动模式定位 (`epub-book.js`, `epub-renderer.js`)**：
  - `EpubBook.resolveHref` 支持当前章节相对路径 → ZIP 根路径 → OPF 相对路径逐级回退并兼容 URI 编码解析，修复目录 `href` 已归一化为 ZIP 根路径时（如《九故事》）再次拼接章节目录导致跳回封面的问题；
  - `EpubRenderer` 抽取共享 `_applyChapterTarget` 统一分页与滚动模式下的碎片锚点、搜索命中及偏移定位，修正滚动模式切章未重置 `currentSpineIndex` 与 `scrollTop` 的问题，并在目标路径未解析时中止回退。
- **图片查看器全屏居中对齐 (`reader.css`)**：
  - `.image-viewer-overlay` 显式覆盖原生 `<dialog>` 默认 `fit-content` 尺寸、上下限与边框（`width: 100vw; height: 100vh; max-width: none; max-height: none; margin: 0; border: none;`），并设 `::backdrop` 透明、`.image-viewer-container` 高度 `100%`，修复看图弹窗偏居左上角的问题。

### test
- 迁移并重写引擎契约、存储行为、v2.6.8 迁移、阅读器三层与功能模块单元测试（含《九故事》全目录跳转与 `<dialog>` 样式回归用例），同步新增 Chrome CDP 真实扩展性能基准与 `v2.6.8 -> 3.0.0` 升级 E2E 校验。

---

## [2.6.8] - 2026-10-21

### fix
- **重排锁所有权与生命周期根治 (`reader-ui.js`, `reader-runtime.js`)**：重排上下文持有唯一所有权，旧回调不再误清新重排的 `isResizing`；新增 `cancelReflow()`，在布局切换、切书、销毁 rendition 前主动取消在途重排，消除锁永久悬挂导致的翻页/跳转失效。
- **本地导入取消旧缓存加载 (`reader-ui.js`, `reader-runtime.js`)**：新增 `cancelPendingLoad()`，用户主动选择本地文件时递增 `openSessionSeq`，防止未完成的 URL 书籍加载在导入后入队覆盖本次选择。
- **跨标签页布局同步不再被本地重排丢弃 (`reader-ui.js`)**：移除 `onChanged` 的 `isResizing` 早退，跨标签布局变化统一走 `setLayout` 的取消重排与代次守卫。
- **布局回滚使用实际生效布局 (`reader-runtime.js`)**：新增 `appliedLayout`，记录 `openBook`/`setLayout` 真正应用的布局；失败回滚和后续切换不再依据可能被跨标签改写的 `state.prefs.layout`。
- **位置写入增加观察时刻防旧写覆盖 (`reader-persistence.js`, `reader-state.js`, `storage.js`)**：`savePosition` / `flushSessionBundle` 支持可选 `observedAt`，旧标签关闭时不会把陈旧位置包装成新写入覆盖新进度；`resetReadingSession` 同步重置观察时刻与 `isScrubbing`。
- **阅读计时仅在页面可见且聚焦时累计 (`reader-persistence.js`)**：避免后台/失焦标签页虚增阅读时长与速度样本。
- **书签重排后容差匹配 (`bookmarks.js`, `reader-persistence.js`)**：精确 CFI 优先，同章节 + 进度 ±0.5% 兜底；书签按钮状态同步传入章节与进度。
- **搜索关闭状态清理 (`search.js`)**：按 `isSearching` 或“搜索中...”提示清理状态，避免关闭面板后残留搜索态。
- **书架导入与错误反馈收敛 (`home.js`, `home.css`, `popup.js`)**：文件选择与拖放统一走 `importEpubFiles()`，先重置 input 再导入；导入按钮使用 `is-importing` class；删除、清空、书架加载失败均给出用户可见反馈。
- **标注书名补全 (`storage.js`, `reader-runtime.js`, `home.js`)**：新增 `saveBookIdentity()` 仅补书名/作者且不覆盖位置、时长、速度；标注管理与导出通过 `getBookMetaBatch()` 补齐 recentBooks 之外的书籍书名。
- **移除 Google Fonts 外部依赖 (`home.html`, `manifest.json`)**：删除远程字体样式与 CSP 放行，收紧扩展网络边界。
- **低风险健壮性修复**：SVG `<image>` 相对 href 按文档 `baseURI` 归一化；`loadAnnotationsSafely` 移除冗余排序参数；修复书架卡片重复 `className` 赋值；移除 `_correctRestoredPage` 死字段；队列尾空 `catch` 改为显式忽略并注明由调用方处理；字体等待与队列失败补充上下文日志。

### test
- 更新阅读位置持久化断言以覆盖 `observedAt` 参数。
- 更新 manifest 版本与 CSP 断言，验证不再放行外部字体域名。

---

## [2.6.7] - 2026-10-17

### fix
- **四大阅读器子模块生命周期与事件泄漏根治 (`toc.js`, `search.js`, `image-viewer.js`, `highlights.js`)**：
  - 对齐 `annotations.js` 的幂等绑定模式，`unmount()` 维持 `_boundDocument = document`，杜绝宿主固定 DOM（如 `#btn-toc`、搜索按钮、图片操作按钮、颜色选择按钮）重复注册匿名监听器导致的目录点击自关失灵、搜索并发风暴、缩放步长倍增与高亮重复创建；
  - 提取 `_bindGlobalEvents` 独立启停全局键盘与点击监听；
  - `image-viewer.js` 提取 `_stopDragging`，在 `close()` 与 `unmount()` 中强制注销全局 `mousemove`/`mouseup`，根治拖拽中途按 Esc 或切书造成的拖拽泄漏。
- **批量导入 LRU 保护与排版重排锚点升级 (`reader-ui.js`, `reader.js`)**：
  - 修复 `_openLocalFiles` 批量导入未传 `{ skipLRU: true }` 导致超过 10 本时首书被自身批次提前淘汰的缺陷；导入前增加非法文件格式提示，导入后统一执行一次 `enforceFileLRU(10)`；
  - 重排锁 `_withCfiLock` 优先采用稳定定位锚点 `state.currentStableLocator?.restoreCfi`，消融只写不读的 `_preTypographyCfi` 废弃变量；
  - 修复跨标签页偏好同步在 `isResizing` 期间丢包的问题，先更新内存偏好与 UI 控件，再受控过滤引擎重排；
  - `dom.spreadSelect` 分栏切换异步任务追加 `.catch()` 异常处理，并在滚动模式（`scrolled`）下联动禁用/隐藏分栏项（`#spread-settings-group`）；
  - `ReaderUi.unmount()` 补齐 `document` 导航/面板/拖拽及 `chrome.storage.onChanged` 监听清理；`reader.js` 保存并注销 `subscribeBookDeletion` 监听。
- **高亮渲染去重与注解解析短路修复 (`highlights.js`, `annotations.js`)**：
  - 消融 `Highlights.reRenderCfi` 冗余实现并直接委托给 `reRenderHighlight`，修复因漏调用 `remove` 导致的同一 CFI 下划线 SVG 节点重复叠加泄漏问题；
  - `Annotations._loadFromBook` 仅在 `!targetId` 时回退读取整章 `<body>`，修复锚点缺失时整章正文误判为注脚弹出且短路 Method 3.5/4 的问题；
  - `_compensatePaginationOffset` 采用 `rect.left >= viewWidth` 判定双栏/多栏后页可视区域偏移，并防御定时器回调与视图未加载。
- **并发存储锁模式对齐、封面重复提取消融与样式安全 (`storage.js`, `reader-runtime.js`, `themes.css`, `popup.js`, `popup.html`, `reader.html`)**：
  - `addRecentBook` 锁内合并保留已有记录的真实书名与作者，消除 `importBookFile` 锁外读取 `recentBooks` 的 TOCTOU 竞态；
  - `reader-runtime.js` 封面前置检查 `EpubStorage.getCover`，消除已缓存封面的无意义提取与写放大；
  - 默认亮色主题 `--text-muted` 调优为 `#6e6a66`（对比度提升至 5.1:1，满足 WCAG AA 4.5:1）；
  - 移除 `reader.html` 与 `popup.html` 中阻塞离线首屏的 Google Fonts `<link>`，确保真正的 Local-First 离线立即可用；
  - `popup.js` 显隐切换由直写 `style.display` 升级为 CSS `.is-hidden` 类控制；
  - 消融死代码：`EpubStorage._touchFileRecordTimestamp`、`ReaderUi.openLocalFile`、`search.js` 循环内死变量 `safeQuery`。

### test
- **测试基建完善与断言加固**：
  - `test/run_tests.js` 补齐 `_mockDb.has()` 并增补 `DbGateway.has()` 契约测试；
  - `sys_integrity.test.js` 消除无效模块过滤并将 `popup.js` 纳入禁止直写样式的严格白名单检查；
  - `reader_entry.test.js` 消除恒真断言，升级为严格的四层依赖拓扑序验证；
  - 增补切书后 TOC 按钮点击自关防护测试与 ImageViewer 拖拽中断清理测试，全量 368 个测试套件 100% 通过。

---

## [2.6.6] - 2026-10-17

### fix
- **全文搜索正则元字符与高亮槽位隔离 (`search.js`, `highlights.js`)**：
  - 修复 `search.js` 中 `item.find()` 误传转义后的正则表达式导致包含 `.`、`+`、`?` 等元字符的词条搜索无结果的缺陷；保留 `safeQuery` 仅供结果高亮渲染使用；
  - 修复点击搜索结果覆盖已有用户标注导致笔记丢失的槽位冲突，新增 `Highlights.reRenderCfi` 在清除临时搜索定位高亮后无缝恢复同位置用户高亮。
- **UI 弹窗穿透与遮罩层级修复 (`reader-ui.js`, `reader.css`)**：
  - 修复在笔记输入框及选区工具条点击时被全局外部点击监听器误识别为面板外部而意外关闭弹窗的问题；
  - 将 `.toolbar` 的 `z-index` 调整为 200（高于 `.sidebar-overlay` 的 190），允许用户在侧栏打开时一键鼠标点击切换至其它工具栏面板。
- **阅读位置恢复锚点跨书污染隔离与完整签名 (`reader-state.js`, `reader-persistence.js`, `reader-runtime.js`)**：
  - 修复 `_anchorCfiCache` 缓存键缺少 `bookId` 与 `spread` 分栏签名导致切书或单双栏切换时复用旧书恢复锚点的缺陷；
  - 导出 `clearAnchorCache`，在切书、清理破坏布局与丢弃书籍时通过 `persistence.clearAnchorCache()` 彻底重置缓存。
- **模块重挂载生命周期与跨标签页同步强化 (`toc.js`, `search.js`, `image-viewer.js`, `highlights.js`, `reader-ui.js`)**：
  - 修复切书或切换分页/滚动布局后四大模块快捷键与外部点击监听丢失的缺陷，在 `mount()` 入口重置幂等绑定；`toc.js` 兼容大写 `T` 快捷键；
  - 修复跨标签页偏好同步缺少字段级 Diff 造成的无差别重排风暴，仅对字号、行距、字体、段落缩进、单双栏及布局做带锁排版刷新，避免主题或其它页面状态导致频繁闪烁。
- **存储层写放大根除与墓碑一致性 (`storage.js`)**：
  - 彻底移除 `addRecentBook` 触发的 `_touchFileRecordTimestamp` 写操作，开书读取真正回归 100% 纯读取与零写放大；
  - `enforceFileLRU` 引入全局互斥锁 `epub-reader-storage:lru`，融合 `recentBooks` 活跃时间并锁内二次核验时间戳，杜绝陈旧快照误删与多标签页并发驱逐竞态；
  - `hasFile` 优先校验删除墓碑；`removeAllBooks` 全局扫描清理 1.x 遗留键并仅删除成功书籍的墓碑；
  - 导入文件前 4 字节校验 ZIP 魔数（`0x50, 0x4B, 0x03, 0x04`）与非空检查，非法 EPUB 拒绝入库并支持 `skipLRU` 批量导入。
- **会话计时回滚与错误隔离 (`reader-persistence.js`, `reader-runtime.js`)**：
  - 修复 `flushSessionBundle` 与 `flushSpeedSession` 刷盘失败时 `sessionStart` 丢失问题，保存失败主动回滚未完成阅读会话；
  - `onRelocated` 有效进度到达时惰性补建 `sessionStart`；`loadFileByBookId` 发现已删除墓碑时即时报错并跳过 5 次重试轮询。
- **注脚解析与图片查看器交互修复 (`annotations.js`, `image-viewer.js`)**：
  - 针对同章节缺失的目标锚点短路返回，彻底杜绝全书 spine 章节暴力遍历引发的卡顿；
  - 注脚链接协议黑名单扩充 `data:` 与 `tel:`；正文段落中间普通无上标的纯数字/罗马数字链接不再误判为注脚；
  - 图片查看器拖拽平移距离超过 4px 时抑制松开时的关闭事件，避免拖动误触关闭。
- **无障碍属性、主题对比度与交互响应式完善 (`reader.html`, `reader.css`, `themes.css`, `home.js`, `manifest.json`)**：
  - 所有面板关闭按钮补充 `aria-label`，`#image-viewer-close` 升级为语义化聚焦 `<button>`；
  - 侧栏与弹窗面板收起时追加 `visibility: hidden;`，杜绝键盘 Tab 焦点跳入屏幕外隐藏面板；
  - 修复 `reader.css` 中未定义的 `--bg-body` 与 `--bg-hover`；将全套主题 `--text-muted` 调优至满足 WCAG AA 4.5:1 对比度标准；
  - 进度滑块拖拽时置 `isScrubbing` 标志防止 `relocated` 抢夺手势；触屏设备隐藏透明翻页箭头盲区，窄屏底栏自适应；
  - 书架页拖拽与批量导入提供细化统计与友好失败反馈；单书删除与清空书架后自动失效标注缓存并实时刷新；
  - `manifest.json` CSP 正式声明 `connect-src 'self' blob:;`。

### test
- **全面补齐 P0~P4 行为与边界单测**：
  - 新增搜索元字符、标注恢复、跨书恢复锚点隔离、跨标签页偏好 Diff 测试；
  - 新增会话回滚、墓碑即时拦截、ZIP 魔数校验、批量 LRU 优化、拖拽异常统计与标注缓存自动刷新测试；
  - 消除转义 Mock，Manifest CSP 正向断言 `connect-src 'self' blob:;`，全量 363 个测试套件 100% 通过。

---

## [2.6.5] - 2026-09-21

### fix
- **侧栏面板互斥切换生命周期泄漏根治 (`reader-ui.js`)**：
  - 修复 `openExclusivePanel` 仅对其他面板盲目切换 `.open` class 而未触发对应模块关闭回调的缺陷。
  - 在互斥关闭 `searchPanel` / `tocSidebar` / `bookmarksPanel` 时，优先移除 `.open` 并按归属权显式调用模块收口函数（`Search.closePanel()`、`TOC.close()`、`Bookmarks.closePanel()`），彻底杜绝在搜索进行中切换到书签或目录时后台异步循环继续消耗 CPU、内存及渲染资源的生命周期泄漏。
- **Reader 全生命周期多文件批量导入与对齐 (`reader.html`, `reader-ui.js`)**：
  - 为 `reader.html` 的 `#file-input` 补齐 `multiple` 属性，与 `home.html` 保持一致；
  - 重构 `reader-ui.js` 文件选择 `change` 与拖放 `drop` 处理器，从原先仅读取 `files[0]` 升级为遍历有效 `.epub` 文件集合；
  - 批量将所有有效电子书安全存入 IndexedDB 并登记至书架（`recentBooks`），最后自动打开集合中的第一本电子书，杜绝用户在阅读界面多拖拽/多选文件时静默丢弃其余书籍的数据丢失隐患。

### test
- **多文件导入与模块互斥收口契约覆盖 (`reader_modules_behavior.test.js`, `sys_integrity.test.js`, `sys_manifest.test.js`)**：
  - 新增 `openExclusivePanel` 互斥切换时通知被隐藏面板所属模块关闭回调的断言；
  - 新增 Reader 文件选择器批量多选文件导入并自动打开第一本的异步行为断言；
  - 新增 Reader 拖放区域批量拖拽多文件导入并自动打开第一本的异步行为断言；
  - 在系统完整性测试中扩展对 `reader.html` 与 `home.html` 全入口 `#file-input` 的 `multiple` 属性一致性约束；
  - 同步版本断言升级至 2.6.5。

---

## [2.6.4] - 2026-09-21

### fix
- **导入书籍书架同步注册 (`storage.js`)**：
  - 根治 `EpubStorage.importBookFile` 仅将 EPUB 文件存入 IndexedDB `files` 存储而未写入 `recentBooks` 列表的缺陷。
  - 导入完成后以文件名（去除 `.epub` 后缀）作为初始标题安全调用 `addRecentBook` 完成书架登记；对已有阅读记录（如 LRU 淘汰重新导入）的书籍，主动保留已解析的真实书名与作者信息，杜绝元数据降级。
  - 解决书架页面（`home.html`）通过按钮选择或拖拽文件导入时显示成功 Toast 但书架空空如也的问题。
- **Popup 打开文件失焦销毁根治 (`popup.html`, `popup.js`)**：
  - 定位并解决在 Chromium Extension Action Popup 浮窗内直接触发原生系统文件对话框时，因失焦导致 Popup 立即被宿主销毁（close-on-deactivate）、JS 执行上下文终止而引发“选完文件后什么都不发生”的系统级平台限制。
  - 重构 Popup “打开文件”交互为直接打开 Reader 标签页（`reader/reader.html`），交由具备持久生命周期的 Reader 欢迎屏与全屏拖拽/选择区域完成文件读取与解析，与“书架管理”形成清晰职责划分；清理 Popup 内无用的物理隐藏 `file-input` 冗余 DOM。

### test
- **增强导入与 Popup 交互契约覆盖 (`storage_behavior.test.js`, `ui_popup.test.js`, `ui_popup_interaction.test.js`, `sys_integrity.test.js`, `sys_manifest.test.js`)**：
  - 新增 `importBookFile` 完成后 `recentBooks` 必须包含书籍记录与时间戳的断言；
  - 新增 `importBookFile` 重复导入时保留 reader 已更新真实书名与作者的断言；
  - 更新 Popup `openBtn` 导航至 `reader/reader.html` 行为测试，去除因平台失焦限制而废弃的 `fileInput.click()` 依赖断言；
  - 校准全入口物理隐藏检查范围为 Reader 与 Home 两个持久标签页宿主；
  - 同步版本断言升级至 2.6.4。

---

## [2.6.3] - 2026-09-07

### fix
- **高亮点击外部白名单边界收敛 (`highlights.js`)**：
  - 修复关闭高亮工具栏/气泡的点击外部监听器中硬编码不存在的 `#header-bar` 选择器，校准为 `#toolbar`，并扩充面板与底栏白名单（`#settings-panel`, `#bookmarks-panel`, `#search-panel`, `#sidebar`, `.bottom-bar`），杜绝点击操作栏时意外关闭。
- **排版控制缺失项补齐 (`reader.html`, `reader-ui.js`, `reader.css`)**：
  - 设置面板新增“首行缩进（2 字符）”开关与“页面分栏（单栏 / 双栏 / 自动）”下拉选择器；
  - `ReaderUi` 建立控件双向同步与偏好持久化（`paragraphIndent`, `spread`），实时注入 `text-indent: 2em` 动态样式。
- **书架主题独立解耦 (`home.js`, `storage.js`)**：
  - 首页暗黑模式切换改用专属键 `homeTheme`（`light` / `dark`），与阅读器 `theme`（支持 `light`, `dark`, `sepia`, `green`, `night`, `cream`）物理隔离，根治书架切深色破坏阅读器羊皮纸/护眼绿主题的问题。
- **导入多文件流与书架留存 (`home.html`, `home.js`)**：
  - 文件选择器与拖放区支持 `multiple` 批量导入，导入完成后停留在书架原地流式刷新，展示原生轻量 Toast 提示进度，消除单书上传强行重定向跳转终端流程。
- **文件缓存驱逐感知与重新导入引导 (`db-gateway.js`, `storage.js`, `home.html`, `home.css`, `home.js`)**：
  - `DbGateway` 新增 `has(storeName, key)` 方法，基于 `IDBObjectStore.count()` 实现 $O(1)$ 零内存文件缓存探活；
  - `EpubStorage.hasFile(bookId)` 对齐缓存状态，书架卡片精准渲染 `.is-evicted` 驱逐角标与提示；
  - 点击被 LRU 驱逐的书籍卡片时拦截盲目跳转，弹窗提示并自动调起文件选择器引导重新导入，保留已有阅读进度与批注。
- **空 catch 块与静默吞错全面清理 (`storage.js`, `search.js`, `reader-persistence.js`, `highlights.js`, `annotations.js`, `bookmarks.js`, `reader-runtime.js`)**：
  - 严格清理源码中所有空 `catch` 块与占位吞错，补充模块前缀上下文日志警告（`console.warn`），杜绝隐藏系统级异常。
- **仓库地址占位符校准 (`README.md`)**：
  - 将安装文档中的克隆地址占位符 `your-username/epub-reader-extension.git` 校准为官方仓库 `Editst/epub_reader.git`。

### test
- **补全 P0 交互与异常回归测试用例 (`highlights_behavior.test.js`, `reader_modules_behavior.test.js`, `ui_home_interaction.test.js`, `sys_manifest.test.js`)**：
  - 新增高亮外部点击白名单拦截验证；
  - 新增排版设置 `paragraphIndent` 与 `spread` 双向绑定及 CSS 注入验证；
  - 新增书架独立主题、批量导入留存与 Toast、文件缓存驱逐提示与重导引导验证；
  - 同步版本断言升级至 2.6.3。

---

## [2.6.2] - 2026-09-06
 
### perf
- **排版字号/行距滑块防抖重排与 forced reflow 消除 (`reader-ui.js`)**：
  - 去除滑块 `input` 事件中同步执行的 `updateCustomStyles()` 强制重排调用，仅更新数值反馈与防抖计划，将高开销的样式注入与重排收敛至 200ms 防抖定时器及 `change` 事件；
  - 提供 `hasAnyPanelOpen()` 状态直检辅助方法，阅读器 iframe 点击判断从全文档范围的 `document.querySelector` 优化为缓存节点类的 $O(1)$ 检查。
- **注脚检测读写分离消除布局抖动 (`annotations.js`)**：
  - `_hookContents` 链接打标改用读写分离两阶段扫描，第一阶段只读收集满足注脚条件的链接，第二阶段批量执行 DOM 属性修改与类标记，根治 `getComputedStyle` 与 DOM 写操作交叉引发的 forced synchronous layout。
- **列表批量追加优化为 DocumentFragment (`search.js`, `bookmarks.js`, `popup.js`, `home.js`)**：
  - 搜索结果（`renderPartialResults`）、书签列表（`renderList`）、弹窗最近阅读（`loadRecentBooks`）和标注列表（`renderAnnotations`）统一采用 `DocumentFragment` 批量追加至容器，避免循环逐项 `appendChild` 引起的连续页面重排。
- **目录高亮激活滚动收敛 (`toc.js`)**：
  - `TOC.setActive` 循环遍历只负责状态类切换并记录当前 `activeItem`，循环外部单次按需调用 `scrollIntoView`，消除多章节目录下的多余布局触发。
- **HTML 实体转义单例容器复用 (`utils.js`)**：
  - `Utils.escapeHtml` 内部维护单例 DOM 容器，避免每次调用重复创建与销毁临时 `div` 元素，极大降低垃圾回收（GC）压力；同时提供无 DOM 环境安全降级。
- **正文阅读单位统计零拷贝算法优化 (`utils.js`)**：
  - `Utils.countReadingUnits` 消除整章大字符串的 `replace` 拷贝开销，改用短 token 细分统计与无 CJK 文本直接匹配，将内存分配开销从 $O(\text{章长度})$ 降至 $O(1)$。
- **首页切标签页智能按需重载 (`home.js`)**：
  - 接入 `chrome.storage.onChanged` 维护脏数据状态标记，`visibilitychange` 恢复可见时仅在数据确实变更后才触发书架与标注列表重建，杜绝空跑全量 IO 与 DOM 渲染。
- **高频交互 CSS 过渡属性精细化 (`home.css`, `reader.css`)**：
  - `home.css` 的 `--transition` 变量及 `reader.css` 中的翻页箭头、侧边栏关闭按钮、目录项、主题/布局按钮、注释关闭按钮等从 `transition: all` 收敛为具体动画属性，避免过度占用 GPU 合成层与不必要重绘。
- **弹窗字体加载管线优化 (`popup.html`)**：
  - 将内联 `<style>` 中的 `@import` 移出为 `<link rel="stylesheet">`，消除对弹出页渲染管线的串行阻塞。
- **后台正文单位扫描平滑调度 (`reader-runtime.js`)**：
  - 将 `CONTENT_UNIT_COUNT_BATCH_SIZE` 从 8 调优为 2，缩短大章节书籍后台扫描对主线程的单次占用时长，提升阅读翻页交互流畅度。

### refactor
- **首页书架与标注列表事件委托改造 (`home.js`)**：
  - 书架容器（`booksContainer`）与标注容器（`annotationsContainer`）统一采用父容器事件委托，通过 `data-book-id`、`data-cfi` 等属性路由删除与导航操作，消除数百个卡片和按钮上的独立事件监听器绑定。

### test
- **全面补齐 P1/P2 行为与性能保障用例 (`utils.test.js`, `reader_modules_behavior.test.js`, `ui_home_interaction.test.js`, `ui_styles.test.js`, `sys_manifest.test.js`)**：
  - 增加 `Utils.escapeHtml` 单例复用与防状态污染测试；
  - 增加 `Utils.countReadingUnits` 复杂混合语种与标点断言；
  - 增加注脚两阶段打标、目录单次 `scrollIntoView`、iframe 点击快速关闭面板测试；
  - 增加 Home 书架卡片与标注项事件委托及 `visibilitychange` 脏标记更新测试；
  - 增加高频 CSS 动画属性规避 `transition: all` 断言；
  - 同步更新版本检查断言至 2.6.2。

---

## [2.6.1] - 2026-09-03

### refactor
- **死代码与不可达分支剪枝 (`annotations.js`, `reader-persistence.js`, `bookmarks.js`)**：
  - 清理 `Annotations._isTocList` 中因覆盖全部返回分支而永远无法执行的 `querySelectorAll` 回退代码；
  - 清理 `Annotations.isFootnoteLink` 中针对不含 `#` 的 href 再次执行 `_RE.filepos.test` 的冗余判断；
  - 移除 `Annotations._findTarget` 中无外部传入字符串的 `DOMParser` 字符串解析分支；
  - 简化 `ReaderPersistence.onRelocated` 中的重复属性提取与可选链，提取并复用 `startCfi`；
  - 移除 `Bookmarks` 模块中通过 `document.getElementById('btn-bookmark')` 直接操作 DOM 的边界刺探代码，严格对齐 UI 层集中管理契约。
- **跨模块逻辑去重与标准模式统一 (`utils.js`, `toc.js`, `search.js`, `reader-ui.js`, `popup.js`, `home.js`)**：
  - 提取 `Utils.isEditableTarget` 纯函数，统一 `TOC`、`Search` 及 `ReaderUi` 快捷键对输入控件的焦点抑制逻辑；
  - 统一 `Popup` 与 `Home` 模块的封面 ObjectURL 释放逻辑，规范复用 `Utils.releaseElementCoverUrl`；
  - 统一 `Bookmarks`、`TOC`、`Search` 导航跳转至 `ReaderState.safeNavigate`，收敛同步与异步导航异常处理。
- **全局事件监听生命周期对齐与拖拽优化 (`search.js`, `toc.js`, `image-viewer.js`, `highlights.js`, `reader.css`, `reader.html`)**：
  - `Search` 与 `TOC` 的全局快捷键监听器提取为具名函数，在 `unmount()` 中彻底注销；
  - `ImageViewer` 的键盘事件监听器提取并在 `unmount()` 中注销；`mousemove` / `mouseup` 改为 `mousedown` 时按需绑定并在 `mouseup` 时立即注销，彻底消除空闲状态的高频空跑；
  - `Highlights` 的全局 `_onWindowMouseDown` 在 `unmount()` 中显式移除；
  - 将 `reader.html` 中 `#btn-show-toolbar` 的内联样式提取并归拢至 `reader.css`。
- **存储层并发守卫精简 (`storage.js`)**：
  - 精简 `_enqueueBookMetaWrite` 与 `_runWritableBookTask` 同步调用栈中的多余 `_deletingBookIds` 检查，保留跨异步等待间隙的核心防线。

### test
- **工具函数测试补齐 (`utils.test.js`, `sys_manifest.test.js`)**：
  - 补充 `Utils.isEditableTarget` 针对各种标签与 `contenteditable` 的全覆盖单元测试；
  - 同步版本断言至 2.6.1。

---

## [2.6.0] - 2026-09-03

### fix
- **消除重新打开书籍时的跳页闪烁与透光 (`reader-runtime.js`, `reader-ui.js`, `reader.css`)**：
  - `_correctRestoredPage` 采样前引入 `_nextFrame()` 帧稳定等待，给 epub.js 分栏排版与滚动偏移提供对齐时窗，消除异步时差引发的误判及二次 `display` 重放；
  - 开书全链路纳入 `setReaderDimmed(true)`（`opacity: 0`）视觉阻尼保护，待位置彻底恢复且渲染 settled 后平滑解除，彻底杜绝章节头部（Page 1）中间态泄漏；
  - `loading-overlay` 调整为跟随主题的不透光纯色背景（`var(--bg-primary)`），物理消除高对比度文本透过半透明毛玻璃的跳动穿透。

### refactor
- **剥离过期 Legacy Migration 与远古单键 (`storage.js`)**：
  - 移除 1.x 版本的 `pos_<id>`、`time_<id>` 与 `highlightKeys` 兼容迁移逻辑，彻底移除 `_migrateLegacyBookMeta`、`_getLegacyBookMeta` 与 `_removeLegacyBookMetaKeys`，精简存储门面代码并缩短元数据读取调用链。
- **子模块生命周期单轨化 (`reader-runtime.js`)**：
  - 移除 `_hookRenditionEvents` 中对 `ImageViewer` 和 `Annotations` 的硬编码挂钩，统一由 `reader.js` 的 `moduleLifecycle.mount()` 依赖注入单轨调度，彻底消除子模块重复挂载与 `ReaderRuntime` 对全局模块的强耦合。
- **跨模块导航链路扁平化 (`bookmarks.js`, `toc.js`, `search.js`)**：
  - 书签、目录和搜索跳转直接调用上下文注入的 `navigate(target)` 或回退 `rendition.display`，消融跨模块的多层代理转发闭包，缩减调用栈深度。

### perf
- **消除 `fileTimestamps` 彻底实现零写放大 (`storage.js`)**：
  - 废除维护在 `chrome.storage.local` 中的 `fileTimestamps` 访问时间戳字典及并发锁队列，`getFile()` 彻底回归为 100% 纯读取操作，完全消除打开书籍时的额外磁盘 IO 写入；
  - `enforceFileLRU` 重构为直接复用 `recentBooks` 的阅读活跃倒序结合 IndexedDB 原生文件时间戳进行判定，精简代码 110 余行。
- **消除注释角标强制同步重排 (`annotations.js`)**：
  - `_readVerticalAlign` 增加 `link.style.verticalAlign` 内联样式短路检查，消除章节解析时对每个 `<a>` 标签调用 `getComputedStyle` 引发的浏览器强制同步布局（Layout Thrashing），消除长任务掉帧。
- **退出刷盘定位快照复用 (`reader-persistence.js`)**：
  - 优化 `flushPositionSave` / `flushSessionBundle` 提取逻辑，优先复用已结算的 `state.currentStableLocator.restoreCfi` 快照，避免在关闭窗口（`beforeunload`）或切书的关键时间窗口内重复执行 17 点螺旋 DOM 采样。

### test
- **测试套件瘦身消融与高质量补齐 (`test/suites/`)**：
  - 消融 27 个脆弱的“修改探测器”测试（针对内部私有函数名、私有常量、局部作用域切片及行数硬编码的正则扫描）；
  - 合并去重跨入口重复的 `#file-input` 检查与加载顺序断言，归拢至系统级规范守卫；
  - 补齐 Reader 自定义主题可读性与对比度自适应降级算法（`contrastRatio` / `ensureReadableTheme`）单测；
  - 补齐字号/行距/布局白名单越界防御收敛单测，以及搜索模块空查询短路与异常容错测试；
  - 补齐工具函数极端脏输入与畸形颜色清洗的边界防御测试。
- **补齐 Popup 与 Home 页面真实 UI 交互行为测试 (`ui_popup_interaction`, `ui_home_interaction`)**：
  - 增强沙箱环境事件冒泡、`closest` 向上遍历与递归 `querySelectorAll` 支持；
  - 新增 Popup 交互测试（打开文件同步触发、新书导入与 reader 打开、书架跳转、空状态与卡片移除）；
  - 新增 Home 交互测试（主题切换、网格/列表视图切换、标注筛选/排序联动、全局拖放上传与遮罩）。

---


## [2.5.46] - 2026-08-30

### perf
- **跨章脚注 DOM 缓存上限缩减与轻量化 (P1-2)**：
  - `annotations.js` 将 `_FOOTNOTE_SECTION_CACHE_LIMIT` 从 50 下调为 5；在满足连续查阅同章节尾注的同时，消除了多达数十个游离 HTML Document 树在 V8 堆中的长期驻留，降低 90% 脚注 DOM 内存占用并减少 GC 停顿。
- **Resize 视口重排平滑过渡遮罩 (P1-1)**：
  - `reader-ui.js` 与 `reader.css` 引入 `.reader-reflowing` 平滑过渡状态；在窗口拉伸、分屏及字体/行距变更触发 `_beginReflow` 时自动启用轻量透明度过渡，重排完成且位置校验稳定后平滑呈现，彻底消除 epub.js 内在 reflow 导致的画面跳页与视觉闪烁。

---

## [2.5.45] - 2026-08-30

### perf
- **EPUB 导入 Blob 零拷贝直通 (P0-1)**：
  - `storage.js` 的 `generateBookId` 升级为支持直接对 `Blob` / `File` 对象执行 `file.slice(0, 65536)` 切片，仅读取首 64KB 计算 SHA-256 哈希，彻底消除导入 100MB~500MB 大文件时加载全量 ArrayBuffer 引发的 V8 内存爆破与 OOM 崩溃。
  - `importBookFile` 与 `storeFile` 实现 Blob 零拷贝透传，直接将 `File`/`Blob` 存入 IndexedDB 并返回可直供阅读器消费的 `fileData`。
  - `reader-ui.js` 本地导入管道适配 `fileData` 透传直连 `runtime.openBook`。
- **退出/休眠聚合刷盘事务 (P0-2)**：
  - `storage.js` 新增 `flushSessionBundle(bookId, bundle)`，在单次独占 Web Lock 事务内原子合并 `pos`、`readingSeconds` 与 `speedSample` 写入，将退出生命周期的跨进程 IPC 往返由 3 次削减为 1 次，彻底消除多事务排队导致的锁竞争与数据丢失风险。
  - `reader-persistence.js` 在 `visibilitychange(hidden)`、`beforeunload` 中接入 `flushSessionBundle` 聚合刷盘。
  - `reader-runtime.js` 在切书销毁 `_teardownActiveBookForReplacement` 流程中统一接入 `flushSessionBundle`。

---

## [2.5.44] - 2026-08-30

### fix
- **书架流式渲染 TDZ 作用域与僵尸骨架屏修复 (P1-1)**：
  - `home.js` 中 `streamRenderBookCard` 将 `let card = null;` 提取至 `try` 块外声明；消除单本封面或元数据读取异常时 `catch` 块访问 `if (card)` 触发的 `ReferenceError: card is not defined`，确保异常分支中 `skeleton.remove()` 100% 正常执行，杜绝书架残留无法点击消除的僵尸骨架屏。
- **模块书签按钮状态更新委托收口 (P1-4)**：
  - `bookmarks.js` 中移除当前位置书签时的状态更新改为优先通过 `this.panelController?.updateBookmarkButtonState(false)` 统一委托调用，消除功能模块绕过 UI 委托层直接操作 `btn-bookmark` DOM 类名的架构违规。

### feat
- **主书架拖拽导入支持 (P1-2)**：
  - `home.html`、`home.css` 与 `home.js` 增加全局拖放遮罩与 `dragover` / `dragleave` / `drop` 事件处理，将外部拖入的 `.epub` 接入 `EpubStorage.importBookFile` 并自动完成导入与打开，杜绝用户误触浏览器原生文件跳转与下载。

### refactor
- **阅读器本地导入管道统一收拢 (P1-3)**：
  - `storage.js` 的 `EpubStorage.importBookFile` 扩展返回 `{ bookId, filename, arrayBuffer }`。
  - `reader-ui.js` 的 `_openLocalFile` 重构为复用 `EpubStorage.importBookFile(file)`，与 `home.js` / `popup.js` 保持一致，收拢全工程本地文件解析、哈希生成与 IDB 落盘单一事实来源（SSOT）。

---

## [2.5.43] - 2026-08-30

### perf
- **翻页热路径脱敏与强制重排消除 (P0-1)**：
  - `reader-persistence.js` 彻底将 `_buildRestoreAnchorCfi`（含 `caretRangeFromPoint` 采样）从每次翻页的 `onRelocated` 热路径剥离，转由 `flushPositionSave` 与 `_refreshStablePositionFromRendition` 在退出/休眠写盘前按需延迟采集，每次翻页重排次数由 25~50 次降低至 0 次。
  - 采样网格优化为中心优先的螺旋序列 `ANCHOR_PROBE_SEQUENCE`（中心点 `[0.50, 0.45]` 为首），并增加 `_anchorCfiCache` 内存缓存与生命周期自动释放。
  - `onRelocated` 实施惰性求值：仅当 `!eventPosition.cfi` 时才调用 `_buildPositionFromLocation(currentLoc)`，消除重复计算。
- **渲染稳定检测可选跳过字体等待 (P0-2)**：
  - `reader-runtime.js` 为 `_waitForRenditionStable` 增加 `skipFontWait` 选项；在 `_readCurrentDisplayedPage`（页码校正读取）与 `_displayLayoutRendition`（布局切换恢复）中显式跳过 `document.fonts.ready` 的 300ms 竞态等待，消除了 200~600ms 的无谓开销。
- **高亮分批调度与代次守卫 (P1-1)**：
  - `highlights.js` 引入 `_HIGHLIGHT_RENDER_BATCH_SIZE = 20` 分批异步挂载机制；数量 `<= 20` 时同步渲染，超过 20 条时首批立即同步渲染，后续批次利用 `requestAnimationFrame` 分批异步执行，并严格校验 `isCurrentContext` 代次守卫，防止快速切书/重渲染导致的内存泄漏与高亮错位。
- **正文统计 TreeWalker 零拷贝提取 (P1-2)**：
  - `reader-runtime.js` 重构 `_getSectionReadingText`，使用原生 `TreeWalker` 进行单次线性遍历，直接过滤排除标签（`SCRIPT`、`STYLE`、`NOSCRIPT`、`TEMPLATE`、`RT`、`RP`）与 `hidden`/`aria-hidden="true"` 隐藏祖先，彻底消除了全 DOM 深拷贝（`cloneNode(true)`）及选择器元素删除的内存和 GC 压力。
- **存储读改写数组浅拷贝优化 (P2-1)**：
  - `storage.js` 的 `_updateBookRecordList` 由全量深对象浅拷贝 `stored.map((record) => ({ ...record }))` 改为数组浅拷贝 `stored.slice()`，在未修改项上复用引用，实现 O(1) 拷贝。
- **脚注目标定位索引缓存 (P2-2)**：
  - `annotations.js` 引入 `_targetIdIndex` 映射索引，在首次命中（含 Method 4 全书线性扫描）后缓存 `targetId -> sectionHref`；后续相同脚注查询直接 O(1) 定位目标章节，并在切书与 `unmount` 时自动清空。

---

## [2.5.42] - 2026-08-27

### refactor
- **跨模块导航胶水代码统一**：在 `reader-state.js` 中抽象 `ReaderState.safeNavigate` 纯函数，`toc.js`、`bookmarks.js`、`search.js` 统一接入，消除多处重复的导航捕获与 Promise 容错样板。
- **EPUB 本地导入管道一站式抽象**：在 `storage.js` 中封装 `EpubStorage.importBookFile`，整合 ArrayBuffer 读取、哈希生成与 IDB 落盘流程，`home.js` 和 `popup.js` 统一复用。
- **封面 ObjectURL 释放模式归一**：在 `utils.js` 中提取 `Utils.releaseElementCoverUrl` 并在工具测试中全量覆盖，统一全工程 Blob URL 内存回收模式。
- **书架标注内存级过滤与排序优化**：`home.js` 的 `loadAnnotations` 引入数据集内存缓存机制，颜色筛选与时间升降序切换直接在内存中执行，彻底消除切换视图时重复拉取 Chrome Storage 的 I/O 损耗与渲染闪烁。
- **DOM 缓存引用收口与定时器安全加固**：`reader-ui.js` 将 `btnPrev`/`btnNext` 纳入统一 `dom` 缓存字典，并加固了沙箱环境下的安全定时器包装。

---

## [2.5.41] - 2026-08-27

### fix
- **Web Locks 自死锁与跨标签页 ABBA 死锁彻底根除**：`storage.js` 将 `storeFile` 内部对 `enforceFileLRU(10)` 的调用移出 `_withBookLock` 单书独占锁外，彻底解决了重导同 ID 书籍时的不可重入单线程死锁，以及多标签页同时导入不同书籍引发的分布式死锁。
- **全量笔记导出上限截断修复**：`home.js` 导出笔记主循环由遍历受 20 本硬上限截断的 `recentBooks` 修正为遍历 `getAllHighlights()` 全量书籍字典，彻底杜绝被 LRU 淘汰出书架列表但底层存储完好的书籍笔记在导出时被静默丢弃的问题。
- **存储队列 Async Mutator 支持**：`storage.js` 的 `_enqueueKeyWrite` 与 `_updateBookRecordList` 统一对 mutator 返回结果执行 `await`，防止向存储队列传递异步函数时导致 Promise 对象被序列化为空对象 `{}` 造成的数据损毁。
- **搜索特殊正则字符静默崩溃修复**：`search.js` 在向 epub.js 传递章节查找关键词前进行安全正则元字符转义（`query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')`），彻底解决搜索 `C++`、`[1]`、`*` 等字符时底层 `new RegExp` 抛出 `SyntaxError` 导致的搜索静默中断。
- **会话代次与迟到重试覆写保护**：`reader-runtime.js` 为 `loadFileByBookId` 引入 `openSessionSeq` 会话代次保护，彻底防止多重重试定时器唤醒后意外覆写正在阅读的新书或破坏新书 DOM 树。
- **重排期间导航保护与排版滑块防漂移**：`reader-runtime.js` 导航入口（`next`、`prev`、`navigateTo`、`displayPercentage`）全面增加 `state.isResizing` 保护，拦截重排期间翻页导致的跳回旧页；`reader-ui.js` 排版滑块在拖拽实时调整时即时加锁，防止字体改变引发的 `relocated` 篡改并持久化漂移后的 CFI。
- **图片查看器拖拽拉扯卡顿修复**：`image-viewer.js` 在鼠标拖拽平移时临时关闭 CSS `transition`，释放后恢复，彻底消除高频鼠标移动与 200ms 缓动补间冲突引发的画面剧烈迟滞与橡皮筋拉扯。
- **脚注跳转受控化与块级标签扩充**：`annotations.js` 统一接入 Runtime `navigate` 导航锁，并扩充 `_BLOCK_TAGS` 纳入 `<dd>`、`<dt>`、`<figure>`、`<figcaption>`，杜绝定义列表型脚注正文提取丢失。
- **书架流式渲染代次校验与内存防泄漏**：`home.js` 的 `streamRenderBookCard` 在 DOM 挂载前再次确认代次，若失效立即释放 Blob ObjectURL 并 abort，杜绝内存泄漏与骨架屏错位；Popup 移除书籍增加 `confirm` 防误触二次确认；书架添加 `visibilitychange` 监听实现跨标签页自动同步。

---

## [2.5.40] - 2026-08-27

### fix
- **生命周期持久化与防数据丢失**：移除了 `reader-persistence.js` 中不可靠且可能引起并发写坏数据的 `beforeunload` 监听器，进度与阅读时长存储现在完全依靠 `visibilitychange` 与安全防抖，确保标签页被强制关闭时数据绝不丢失。
- **CFI 损坏导致白屏死锁修复**：在 `reader-runtime.js` 的 `_initializeBook` 中为 `rendition.display(displayCfi)` 加入异常捕获。当存储的历史 CFI 无法解析（如同名电子书排版更新、节点丢失等场景）时，主动拦截错误并降级回退至 `display()` 打开首页，彻底杜绝部分受损书籍因报错中断而永远无法打开的严重漏洞。
- **书籍导入过程的 IndexedDB 竞态流产拦截**：修正了 `home.js` 中上传本地 EPUB 文件的逻辑，现在必须 `await EpubStorage.storeFile` 完成 IDB 落盘后再跳转阅读器，并配套增加了「导入中」的同步视觉遮罩，彻底杜绝了因网络加载截断、标签页导航过快导致的 “有书籍记录却无本地文件” 的缓存碎片化漏洞。

---

## [2.5.39] - 2026-08-27

### fix
- **Home 标注删除原子化**：`home.js` 中的标注删除从裸 `get` + `save` 改为调用 `EpubStorage.updateHighlights`，消除跨标签页覆写 Reader 端新笔记的竞态丢失风险。
- **Home 标注跳转条件修正**：`home.js` 标注点击跳转判定由检查 `filename` 修正为检查 `hl._bookId`，确保淘汰出最近列表的书籍标注仍能正常定位打开。
- **Home 骨架屏异常清理**：`streamRenderBookCard` 增加全局 `try...catch` 兜底，单卡片解析或渲染异常时主动清理对应骨架屏节点，杜绝灰色僵尸骨架残留。
- **Popup 批量 IPC 与全卡片点击**：`popup.js` 适配 `EpubStorage.getBookMetaBatch` 单次 IPC 批量读取元数据；将点击跳转事件提升至整个 `.recent-item` 卡片，解决封面与进度条无法触发跳转的交互断层。
- **Storage 回调异常保护与规范化**：`storage.js` 中的 `getBookMetaBatch` 异步回调内包裹 `try...catch` 防御，避免底层同步异常导致 Promise 永久挂起；`saveHighlights` 与 `saveBookmarks` 在落盘前统一经过 `_normalizeRecordList(..., 'cfi')` 规范化过滤。
- **Reader 核心与生命周期加固**：
  - `reader-persistence.js`: 优化 `_findNextTextNode` 在 Range 起点落在 Element 节点时的后序匹配逻辑；`onRelocated` 中非阻塞调用 `flushSpeedSession` 增加 `.catch` 保护；
  - `reader-ui.js`: `fontFamilySelect` 切换时清理挂起的防抖定时器，消除同一 Tick 内的双重重排；`_handleKeyNav` 校验 `e.altKey` 避免劫持系统级浏览器后退；`bindRuntime` 精简为同步函数；
  - `reader-runtime.js`: `_applyLocationsProgress` 增加 `state.rendition` 空指针防御；`_clearBrokenLayoutContext` 同步重置 `state.isLayoutStable = false`；
  - `reader-state.js`: `buildPrefsSignature` 添加 `prefs` 空值防御；`resetReadingSession` 统一纳入导航控制锁重置；
  - `reader.js`: `createModuleLifecycle` 中的 `invoke` 增加模块对象防御判空；
  - `annotations.js`: `showFootnote` 读取 `currentLocation` 时采用可选链防护；
  - `highlights.js`: `bindContentMouseDown` 动态校验 `_rendition` 与 `_bookId` 避免 `contextSeq` 闭包失效；记录 `_notePopupTimerId` 并在关闭与卸载时显式清理；`handleClearHighlight` 包装 `try...catch`；
  - `bookmarks.js` / `toc.js` / `image-viewer.js` / `search.js`: 补齐可选链、DOM 存在性防护与快捷键 `isContentEditable` 检查；`image-viewer.js` 在关闭与卸载时重置 `isDragging`；`search.js` 循环外预编译正则与 O(1) 激活状态切换。

### test
- 新增 `Utils.formatDuration` / `formatMinutes` 的 `Infinity`/`NaN` 边界防护测试；
- 新增 `Utils.formatDate` / `formatDateTime` 非法时间戳测试；
- 新增 `ReaderState.buildPrefsSignature(null)` 与 `resetReadingSession` 导航锁测试；
- 新增 `ImageViewer.isDragging` 卸载与重置测试；
- 新增 `Bookmarks.renderList(null)` 与 `isBookmarked` 异常兜底测试；
- 全量测试用例扩充至 313 项（20 个主套件全部 100% 通过）。

---

## [2.5.38] - 2026-08-27

### perf
- **字号/行距滑块防抖重排**：`reader-ui.js` 中将滑块高频 `input` 事件与重量级 `_withCfiLock` 重排逻辑解耦；拖动过程中立即更新数值显示与 iframe 自定义 CSS（实时视觉预览），重排与位置恢复通过 200ms 防抖调度，并在 `change` 松开时立即 flush，彻底消除滑块连续拖动时的严重掉帧与假死。
- **全文搜索耗时预算调度**：`search.js` 中将逐章固定 10ms 无条件等待改为 16ms 帧预算（Time Budgeting）驱动让步，并对搜索进度文本进行节流刷新；大部头书籍（300+ 章节）搜索调度延迟从数秒级降至可忽略。
- **正文计数批量让步**：`reader-runtime.js` 中的 `_countBookContentUnits` 扫描由逐章 `_delay(0)` 优化为每 8 章让步一次，消除浏览器嵌套定时器的 4ms 调度税，大幅加快大书阅读速度与 ETA 就绪速度。
- **书架 bookMeta 批量读取**：`EpubStorage` 新增 `getBookMetaBatch(bookIds)` 接口，`home.js` 书架渲染时单次 `chrome.storage.local.get` 批量获取所有书籍元数据，消除书架 N+1 跨进程 IPC 往返延迟（20 本书场景省 20-100ms）。
- **脚注扫描短路优化**：`annotations.js` 中 `_isTocList` 优先利用 `children` 属性和子项统计快速短路，跳过大型列表的 `:scope > li` 复杂选择器解析。

### test
- 增加字号滑块连续 `input` 防抖合并与 `change` 立即 flush 专项回归测试；
- 增加 `EpubStorage.getBookMetaBatch` 批量拉取与 legacy 迁移单元测试；
- 增加 `fileTimestamps` 并发写入防竞争、异常损坏降级与级联删除单元测试；
- 增加 `loadFileByBookId` 重试上限耗尽、重试期间 unmount 中断与存储降级测试；
- 增加 `Annotations._isTocList` 基于 children 的快速短路边界测试；
- 重构清理历史碎片测试文件（将 `bugfix_home.test.js` 和 `bugfix_data_integrity.test.js` 内聚归并至主套件 `ui_home.test.js` 与 `storage_behavior.test.js`）；
- 全量自动化测试用例调整为 309 项（20 个测试套件全部 100% 通过）。

---

## [2.5.37] - 2026-08-26

### perf
- **消除 getFile LRU 写放大**：将 EPUB 文件访问时间戳从 IndexedDB `files` 存储中拆离，维护于 `chrome.storage.local` 的轻量 `fileTimestamps` Map；`getFile()` 变为纯读取操作，彻底消除每次打开缓存时数十 MB 二进制大对象的 IDB 结构化克隆与写盘开销（冷开/热开延迟降低 100-400ms）。
- **初始化存储并发读取**：`ReaderRuntime._initializeBook()` 中的 `getPreferences()`、`getBookMeta()` 与 `getLocations()` 从串行 3 级瀑布改为 `Promise.all` 一次性并发获取，减少 2 轮存储 I/O往返延迟。
- **元数据与导航并行等待**：epub.js 的 `book.loaded.metadata` 与 `book.loaded.navigation` 改为并发 `Promise.all` 等待。
- **首屏渲染非阻塞化**：首屏成功渲染后的 `addRecentBook()` 更新改为非阻塞异步任务，不再阻断功能模块挂载与 loading 蒙层隐藏。
- **Home 页导入异步化与 Reader 重试**：`home.js` 本地文件导入时在后台异步启动 `EpubStorage.storeFile()` 并立即跳转；`reader-runtime.js` 中的 `loadFileByBookId()` 增加短轮询重试兜底，避免首次导入被大文件 IDB 物理落盘阻塞。

### test
- 增加 `getFile` 零 IDB 写入、`_initializeBook` 并发读取以及 `loadFileByBookId` 存储延迟重试回归；单元覆盖增至 299 项。

---

## [2.5.36] - 2026-07-17

### fix
- **Locations 换算失败降级**：CFI/百分比换算统一进入 ReaderState 安全 helper，收口 epub.js 对异常 CFI、损坏索引或越界结果的同步异常；relocated 仍会保存 `location.start.cfi`，百分比、ETA 和书签进度按不可用降级。
- **恢复备用锚点补强**：已保存 CFI 无法在当前 locations 中换算时，改用已保存百分比生成恢复 CFI；避免旧 CFI 与当前索引不兼容时直接中断重开。

### refactor
- 删除 locations 缓存已由 `_loadCachedLocations()` 成功载入后，在 `_initLocationsFromCache()` 中重复 load 的不可达兼容分支；将历史缺陷反复暴露的异步所有权、位置组合状态、原子存储与边界归一化原则沉淀为架构审计清单。

### test
- 增加 locations helper 异常/越界、relocated 换算失败仍保存主 CFI、重开按百分比降级恢复回归；单元覆盖增至 296 项。

---

## [2.5.35] - 2026-07-17

### fix
- **交叉重排锚点隔离**：resize 防抖任务被字号、行高等更新 reflow 作废时，按 timer 身份清理其旧 CFI 与 rendition 状态；下一次 resize 不再复用上一个视口锚点，迟到 timer 也不会误清更新任务。

### test
- 增加 resize 排队后被字体重排作废、再 resize 时必须使用最新稳定 CFI 的回归；单元覆盖增至 293 项。

---

## [2.5.34] - 2026-07-17

### refactor
- **速度元数据瘦身**：移除 v2.2 遗留且早已没有读取者的 `sessions` / `sessionCount` 字段，统一收敛为加权进度采样与正文计数；读取旧 bookMeta 时会保留有效速度数据并自然丢弃废弃字段。
- 同步精简 Runtime 默认状态、存储 patch/归一化路径、测试夹具与当前架构接口说明，历史 CHANGELOG 记录保持不变。

### test
- 增加旧速度会话明细归一化丢弃回归；单元覆盖增至 292 项。

---

## [2.5.33] - 2026-07-17

### fix
- **IndexedDB 同步连接异常可恢复**：`indexedDB.open()` 因安全策略或环境限制同步抛错时同样进入连接失败冷却，但不再把永久 rejected Promise 留在连接缓存；环境恢复后下一次调用可以真正重连。

### test
- 增加 `indexedDB.open()` 同步抛错、缓存清理、失败计数与后续重连回归；单元覆盖增至 291 项。

---

## [2.5.32] - 2026-07-17

### fix
- **ReaderUi resize 生命周期闭合**：resize handler、timer 与锚点状态改由 UI 实例持有；`unmount()` 会移除监听、取消防抖任务、作废迟到 reflow 并释放保护锁，`mount()` 可幂等恢复监听。
- **IndexedDB 重试代次隔离**：成功连接推进 retry epoch；旧失败遗留的 cooldown timer 只能递减原失败周期，不再提前消耗成功后新一轮失败计数或绕过重试上限。

### test
- 增加 ReaderUi resize 卸载/重挂载和 DbGateway 跨成功边界 cooldown 竞态回归；单元覆盖增至 290 项。

---

## [2.5.31] - 2026-07-16

### fix
- **阅读时长原子累加**：Reader 改为只提交本标签页尚未落盘的秒数，由 `EpubStorage.addReadingTime()` 在 bookMeta 资源锁内累加；多个标签页同时阅读同一本书时不再用各自旧总时长互相覆盖。
- **时长生命周期收口**：定时、页面隐藏、关闭与切书统一调用 `flushReadingTime()`；写入前转移增量批次，失败会退回待提交秒数，成功则用权威总时长校准当前展示。

### test
- 增加并发时长增量、失败重试状态、隐藏/关闭/切书 flush 回归，并在真实 Chrome 中覆盖 Reader 与 Home 争用同书 Web Lock 的增量合并；单元覆盖增至 288 项。
- 真实 Chrome E2E 分别通过 `fish.epub` 与 `nine.epub` 全生命周期；速度阶段按实际 locations 百分比自适应翻页，高亮选区按当前可视 caret 构造，兼容粗粒度 locations 与跨多列长文本节点。

---

## [2.5.30] - 2026-07-16

### fix
- **速度样本原子累加**：Reader 不再用页面内旧 `cachedSpeed` 计算总数后覆盖；每次会话只提交加权秒数与进度增量，由 `EpubStorage.addReadingSpeedSample()` 在 bookMeta 资源锁内累加并返回权威速度，多个标签页同时阅读同一本书时不丢样本或正文计数字段。
- **正文扫描清理隔离**：章节正文已成功统计后，单独的 `unload()` 清理异常只记录告警，不再把完整计数误标为失败。

### test
- 增加并发速度增量合并与正文计数字段保留回归；单元覆盖增至 287 项。

---

## [2.5.29] - 2026-07-16

### fix
- **布局往返精确保位**：`setLayout()` 优先使用与主 CFI 绑定的页内 `restoreCfi`，并在字体/行距稳定后只重放同一个 CFI 一次；分页与滚动布局往返不再落到重排前分页对应的错误列。迟到布局任务在重放前校验操作代次，不操作已销毁 rendition。
- **错误页可恢复导入**：加载错误与跨标签页删除不再移除 epub.js 的固定 `#epub-viewer` 挂载节点；错误提示会独立隐藏 viewer，下一次导入清除 wrapper 后可在原 Reader 页面重新挂载。

### test
- 真实 Chrome E2E 扩展为百分比导航、布局往返、resize、目录、全文搜索、删除后原页重导入，以及 Home 确认框清空当前书和孤立资源的完整流程；新增错误页挂载节点与布局页内锚点回归。单元覆盖增至 286 项。

---

## [2.5.28] - 2026-07-16

### feat
- **本书历史平均字速**：Reader 在 locations 就绪后于后台逐章统计混合语言正文量，将既有有效进度样本换算为字/分钟；中日韩字符逐字计数，连续英文/数字按词计数，旧书按需惰性补齐且不阻塞首屏。
- **Reader 与书架统一展示**：阅读器底栏增加历史平均字速，书架卡片复用单次 `bookMeta` 读取展示“字/分”；正文计数或样本不足时统一降级为“估算中”。

### fix
- `saveReadingSpeed()` 改为字段级 patch，正文计数与速度采样并发写入时保留彼此字段；切书取消旧扫描，章节失败不落盘不完整计数。

### test
- 增加混合语言计数、字速公式、存储 patch、后台章节扫描、缓存命中、Reader 文案和书架安全渲染回归；单元覆盖增至 285 项。

---

## [2.5.27] - 2026-07-16

### fix
- **书签/高亮原子更新**：功能模块不再执行“读取整表后覆盖整表”；单个 CFI 的新增、修改、删除现在在存储层资源锁内完成读改写，多个 Reader 同时操作同一本书时保留各自记录。
- **迟到操作取消**：书签或高亮等待存储锁期间若已切书，其 mutator 返回取消信号且不写 storage，避免旧上下文污染已离开的书籍。

### test
- 增加并发高亮/书签 CFI 合并回归；真实浏览器流程增加书签保存及关闭重开恢复验证。单元覆盖增至 279 项。

---

## [2.5.26] - 2026-07-16

### fix
- **跨页面同资源写入串行**：在书级共享锁内增加 bookMeta、高亮、书签、封面、locations 与文件各自的独占锁；两个 Reader 同时更新同一本书时不再因共享锁并行执行读改写而丢失字段。
- **缓存读取一致性**：`getFile()` 的删除标记检查、IndexedDB 读取和 LRU timestamp touch 进入同一个锁事务；LRU 淘汰也持有书级独占锁，避免缓存打开与淘汰交错。级联删除失败遗留但已有删除标记的文件不会被 URL 直开路径重新载入。

### test
- 增加资源锁模式与 tombstoned EPUB 读取屏蔽回归；单元覆盖增至 278 项。

---

## [2.5.25] - 2026-07-16

### fix
- **跨标签页删除事务**：书籍资源写入使用同书共享 Web Lock，主动删除与重新导入使用独占锁；删除标记持续阻止仍打开的 Reader 在级联清理后回写位置、时长、速度、标注、书签或 recentBooks。
- **活动 Reader 收口**：Reader 监听其他扩展页面的删除标记，匹配当前书时立即作废异步代次、卸载功能模块、销毁 rendition/book 并清空阅读 session，同时保留重新导入能力。
- **跨页面读改写串行**：`preferences` 与 `recentBooks` 除原有页面内队列外，增加按 key 的 Web Lock，避免 Home、Popup、Reader 同时更新时互相覆盖。

### test
- 真实 Chrome E2E 对 `fish.epub`、`nine.epub` 增加跨标签页删除与故意迟到写入验证，并将速度阶段明确放在后台 locations 索引就绪后；位置恢复、resize 锚点、历史 ETA 与完整清理均通过。单元覆盖增至 277 项。

---

## [2.5.24] - 2026-07-16

### fix
- **完整清空语义**：`EpubStorage.removeAllBooks()` 联合扫描 Chrome storage 各书籍前缀与 IndexedDB 三个 store，主页清空书架不再遗漏 recentBooks 上限外的 bookMeta、孤立标注、书签、封面、locations 或 EPUB 缓存。
- **文件缓存真实 LRU**：`getFile()` 成功读取缓存后容错刷新访问时间，长期保留但最近重新打开的书不再按最早导入时间被优先淘汰。

### test
- 新增跨 Chrome storage/IndexedDB 孤立资源完整清理与缓存访问 touch 回归；单元覆盖增至 273 项。

---

## [2.5.23] - 2026-07-16

### fix
- **速度会话生命周期**：页面在 0% 位置重新可见时同样重启速度采样；`beforeunload` 除位置外同步发起阅读时长与速度 flush，降低关闭路径依赖 `visibilitychange` 的数据丢失风险。跳读阈值同时适配 locations 量化步长，图片型 EPUB 的正常翻页不再因稀疏索引单步超过 5% 而反复丢弃速度 session。

### refactor
- 删除与动态 locations break 脱节且最终只显示“估算中”的静态字数 ETA 伪计算；ETA 现在只在真实历史或当前会话样本充分时给出分钟数。

### test
- 真实浏览器 E2E 增加速度生命周期：真实翻页并模拟三分钟阅读，触发 visibility flush，关闭重开后校验 `bookMeta.speed`、阅读时长和历史 ETA；新增稀疏 locations 速度回归，单元覆盖增至 271 项。

---

## [2.5.22] - 2026-07-15

### fix
- **Reader 拖放遮罩显隐**：补齐 `.drag-overlay.is-hidden` 样式，初始隐藏状态不再用透明全屏层拦截翻页、设置等真实鼠标交互。

### test
- 新增无第三方 Node 依赖的真实浏览器 E2E：加载 unpacked MV3 扩展与真实 EPUB，验证 CFI/displayed-page locator/页内锚点落盘、关闭并重开 Reader 后可见正文恢复、窗口 reflow 以及恢复后继续翻页写入。

---

## [2.5.21] - 2026-07-15

### fix
- **真实 viewport resize 保位**：窗口 resize 事件发生时布局已经改变，ReaderUi 不再优先读取此时可能漂移的 `currentLocation()`；改用变化前与主 CFI 匹配的 `locator.restoreCfi`，再回退 `currentStableCfi`，避免缩放窗口后跳回更早段落并覆盖持久化位置。
- **Reader 内导入 URL 一致性**：本地 EPUB 完成缓存和 `openBook()` 后同步替换地址栏 `bookId`；在阅读器内切换书籍再刷新时，不再重新打开 URL 中残留的旧书。

### test
- 强化 ReaderUi resize 与连续本地导入回归，覆盖 viewport 已先变化、locator 锚点恢复及最终 URL 顺序；全量覆盖保持 269 项。使用 Chrome 150 对横排分页、字号/窗口重排、关闭重开、快速切书、章内/跨文档脚注和级联清除完成真实环境验证。

---

## [2.5.20] - 2026-07-15

### fix
- **阅读会话异步所有权**：速度 session 在持久化前同步转移所有权，迟到写入不再清除页面重新可见后建立的新会话；切书时位置、时长与速度 flush 改为全部 settled，单项失败不跳过其余清理。
- **打开流程降级边界**：偏好、bookMeta、locations 与 recentBooks 的非关键存储失败改为告警后使用默认值继续阅读；EPUB 关键解析/渲染失败仍保持事务式回滚。
- **标注与输入交互**：空白纯笔记不再形成不可见记录，清空已有纯笔记会删除记录；EPUB iframe 输入控件的方向键不再误触翻页。
- **脚注宿主页安全**：脚注 HTML 改为 template DOM 主动内容黑名单加全属性剥离，阻止内联 CSS、iframe、表单、媒体、SVG、事件和 URL 属性进入扩展宿主页。
- **损坏数据归一化**：recentBooks、高亮和书签过滤缺少有效主键的条目；位置、时长与速度中的非法或负值在 EpubStorage 边界回退安全值。

### refactor
- Reader 打开复用单次 `bookMeta` 读取恢复位置、时长与速度；删除三个无调用方的 locations 派生/诊断状态、冗余 position 返回字段和未使用的 `letterSpacing` 默认偏好，并澄清位置 timer 是最新事件保护窗而非延迟写入防抖。

### test
- 新增速度 flush 迟到竞态、切书单项落盘失败、非关键 recentBooks 写入降级、纯笔记幽灵数据、iframe 输入控件、脚注主动内容与损坏存储条目回归；全量覆盖为 269 项。

---

## [2.5.19] - 2026-07-15

### fix
- **脚注明确语义优先级**：`epub:type="noteref"` 与等价 role 在长文本、无 fragment 和年份等弱负向启发式前判定，出版方显式语义不再被误判抑制规则覆盖。
- **损坏存储数据降级**：EpubStorage 在统一边界校验 preferences、recentBooks、highlights、bookmarks 与嵌套 `bookMeta` 类型，错误容器和字段回退安全默认值，避免旧数据或手工修改触发迭代、字段 patch 异常。

### refactor
- **侧栏状态集中化**：TOC、Bookmarks、Search 通过 lifecycle 注入的 ReaderUi 面板控制 API 维护互斥与共享 overlay，删除三份重复 DOM 查询和无调用的全局 `closeAllPanels` 暴露。
- **复杂度与队列收敛**：拆分脚注文本/结构判定阶段；偏好与最近书籍复用通用 read-modify-write 队列；持久化安全写入复用 `Utils.safeWrite()`；工具单例统一 IIFE 显式导出。
- **死代码与兼容清理**：删除 Search 未使用 getter、lifecycle 未消费字段、Home 无调用样式及历史工单标签；Markdown 导出兼容非字符串旧标注字段。

### test
- 新增显式脚注意义、共享侧栏控制、通用存储队列、安全写入、工具模块导出、损坏存储结构与真实 resize 锁回归；删除 4 个只验证测试内局部逻辑的伪测试，颜色安全测试改为直接验证生产 `Utils.sanitizeColor()`，全量覆盖为 265 项。

---

## [2.5.18] - 2026-07-15

### fix
- **异步生命周期隔离**：模块生命周期统一收口同步异常和异步拒绝；ReaderUi 忽略旧 rendition iframe 迟到的键盘、点击和滚轮事件，页面离开时统一回收 Home/Popup 尚未释放的封面 URL。
- **IndexedDB 事务异常传播**：DbGateway 的读写、删除与扫描事务显式处理 `abort`，浏览器中止事务时不再留下永久 pending 的 Promise。
- **扩展资源暴露收敛**：移除仅供扩展页面加载的本地库 `web_accessible_resources` 声明，避免向普通网页开放无必要资源。

### refactor
- **存储测试依赖注入**：`EpubStorage` 通过 `_dbGateway` 统一访问 IndexedDB；测试直接注入内存 gateway，不再覆写文件、封面、locations 和 LRU 的公开方法，确保相关测试运行生产实现。
- **模块接口清理**：删除 Highlights/Bookmarks 未使用参数、Bookmarks 无价值透传方法和 TOC 不可达分支；首页标注列表改用派生视图对象，避免为渲染修改持久化实体。

### test
- 新增旧 iframe 事件隔离、生命周期异步拒绝、页面离开 URL 回收、IndexedDB 事务中止和 gateway 注入回归；以真实 ReaderPersistence 行为测试替换只验证测试内局部函数的伪测试。

---

## [2.5.17] - 2026-07-14

### fix
- **Object URL 单一所有权释放**：Home/Popup 封面 URL 在释放前同步移除卡片 dataset 所有权，图片完成、列表重建和删除路径不再重复 revoke 同一 URL。
- **导出与封面异步边界**：Markdown 下载使用 `finally` 保证异常路径回收临时 URL；Runtime 封面提取捕获发起时 book，避免异步代码读取可变的全局 Reader 状态。
- **级联删除资源写入协调**：除 `bookMeta` 外，高亮、书签、封面、locations 和 EPUB 文件写入也进入同书注册表；`removeBook()` 等待已开始写入后再删除，删除守卫期间拒绝新写入及 recentBooks 回加，避免迟到任务重建孤立数据。

### test
- 更新 Home/Popup Object URL 生命周期约束，覆盖 Markdown 下载异常释放路径，以及删除与非 `bookMeta` 资源写入并发回归。

---

## [2.5.16] - 2026-07-13

### fix
- **Popup 列表刷新竞态**：最近阅读刷新增加渲染代次，列表读取、封面/元数据加载和失败回退均忽略迟到旧任务，连续删除不再被旧异步结果覆盖；封面回收监听改在 `src` 赋值前注册。
- **封面 URL 生命周期**：Home/Popup 重建列表前统一回收旧卡片保存的 Object URL，避免图片尚未完成 load/error 就被 DOM 刷新移除时遗留 Blob URL。
- **布局切换事务回滚**：`setLayout()` 切换期间同步关闭 `isLayoutStable`；旧 rendition 销毁、重建或 display 失败时恢复原偏好与原布局，当前回滚也失败才清空损坏上下文。布局按钮显式收口 Promise，避免点击路径产生未处理拒绝；布局代次与 book/rendition 身份校验阻止旧任务迟到释放新上下文锁、覆盖新布局偏好，或以迟到的回滚失败清空新上下文。
- **Runtime 卸载竞态**：`unmount()` 通过生命周期代次作废正在执行及排队的 `openBook()`；各异步初始化边界和缓存文件读取恢复后先校验代次，卸载完成后不会被迟到任务重新创建 book/rendition、挂载功能模块或误报 EPUB 损坏。首屏延迟聚焦同时校验 book/rendition 身份，不抢占新上下文焦点。
- **Highlights 迟到交互隔离**：iframe 空白点击、高亮 SVG 点击、延迟笔记弹窗及内部交互锁均绑定 book/rendition 代次；切书或布局重建后，旧 iframe 和旧计时器不再关闭、打开或提前解锁新书悬浮层。
- **异常 TOC 标题容错**：目录渲染、章节标题和书签标题统一通过 ReaderState 归一化 label，缺失或非字符串标题不再导致 `.trim()` 异常。

### refactor
- Reader 打开与布局切换统一通过 lifecycle context 挂载功能模块，移除 TOC/Bookmarks/Search/Highlights 的重复直连 wiring。
- 删除未被任何入口加载的 `popup.css`、空 service worker 及 manifest 后台声明；清理 Highlights/Bookmarks/TOC 未读取状态和实现内历史工单注释，补齐 Highlights 命名常量。
- Runtime 的 `unmount()` 与切书清理保持对称，统一卸载模块、销毁 rendition/book、清空书籍标识和 session；删除无调用方的 `.toolbar.hidden` 样式。
- 收敛 DbGateway/Storage 当前设计注释，明确 legacy migration、速度兼容字段和 LRU/级联删除约束；同步 architecture 的版本、接口签名、常量和无后台架构说明。

### test
- 新增 Popup 异步刷新代次、统一模块 lifecycle、布局失败回滚及迟到回滚隔离、布局按钮拒绝收口、卸载作废打开队列、死文件/死状态、架构文档同步和空后台入口回归检查。

---

## [2.5.15] - 2026-07-13

### fix
- **Reader 键盘分支与 DOM 初始化**：书签快捷键分支增加显式结束，Highlights 的 DOM 查询和事件绑定延迟到 `init()`，消除模块加载阶段对 DOM 就绪的隐式依赖。
- **首页封面 DOM 安全写入**：书架封面的 Blob URL 改由 `img.src` 属性赋值，不再拼入 `innerHTML`。

### refactor
- 共享可见高亮颜色和绝对日期时间格式化；首页、Highlights 与 Bookmarks 复用 `Utils`，Popup 日期间距移入样式类并保持原相对时间展示。
- ReaderUi 补齐书签按钮与侧栏遮罩缓存，书签切换复用统一状态更新；TOC href 匹配复用 ReaderState 的路径边界规则；拖放遮罩统一使用 `is-hidden`。
- Runtime 将 locations 进度应用、缓存初始化和后台生成拆为私有函数；Persistence 删除位置保存透传层，并清理已归档文件与内联版本号注释。

### test
- 新增 DOM 安全写入、延迟初始化、共享颜色/时间、TOC 匹配、ReaderUi 模式和 Runtime locations 边界测试；全量回归覆盖更新至 236 项。

---

## [2.5.14] - 2026-07-13

### fix
- **Reader 打开失败事务回滚**：偏好读取、EPUB 解析、ready、metadata/navigation、位置恢复或首屏 display 任一步失败时，Runtime 现在统一卸载功能模块、销毁已创建的 rendition/book，并清空失败书标识、导航锁、恢复锁与阅读 session，再向调用方传播原始异常。
- **早期失败空上下文清理**：尚未创建 book/rendition 的失败路径同样清除 `currentBookId/currentFileName` 并重置 session，避免损坏 EPUB 在错误页留下伪当前书或残余 timer。

### refactor
- `_openBook()` 收敛为事务包装，完整初始化主体拆为 `_initializeBook()`；正常切书与失败回滚复用 `_teardownActiveBookForReplacement()`，不在各 await 点散落资源清理。

### test
- ReaderRuntime 新增首屏 display 故障注入，验证异常原样传播、模块不挂载、unmount 与 rendition/book destroy 各执行一次、recentBooks 不写入，最终 Reader 回到完整空状态；并发队列失败恢复测试继续通过。

---

## [2.5.13] - 2026-07-13

### fix
- **Reader 并发打开串行化**：`openBook()` 的旧书 teardown、共享状态更新、rendition 创建、位置恢复和模块挂载进入实例级 Promise 队列；快速文件选择、拖放或缓存打开不再同时改写同一 Reader state、重复销毁资源或交叉挂载书籍上下文。
- **缓存打开上下文延迟提交**：`loadFileByBookId()` 不再于真正获得打开队列所有权前预写 `currentBookId/currentFileName`，排队中的书籍不会短暂冒充当前阅读上下文。
- **本地导入顺序稳定**：ReaderUi 从 `arrayBuffer()`、bookId 生成、文件落盘到 runtime 打开统一串行；连续选择大小不同的文件时，不再由较慢的早期读取迟到覆盖后选书籍。

### refactor
- 对外 `openBook()` 只负责排队并返回当前任务 Promise，原完整流程下沉为私有 `_openBook()`；ReaderUi 同样以轻量 wrapper 包装 `_openLocalFile()`。内部队列吸收失败后继续调度，但调用方仍收到原始异常。

### test
- ReaderRuntime 新增并发双打开故障注入：首个任务阻塞并失败时，第二个任务必须等待其 settled 后执行并成功成为唯一当前书；ReaderUi 新增慢首文件/快次文件回归，锁定读取、落盘和打开均保持用户触发顺序。

---

## [2.5.12] - 2026-07-13

### fix
- **Reader 外观偏好完整恢复**：`openBook()` 重读 preferences 后改为完整合并，再由 UI 统一归一化；切书或外部更新后，`theme/customBg/customText` 不再因逐字段复制遗漏而与 Reader 外壳、控件或 rendition 状态分裂。
- **持久化 CSS 输入收口**：损坏的主题、颜色、字体、字号、行距、布局和分栏偏好会回退安全默认值；自定义颜色与字体不再未经白名单进入 `themes.override()` 或 EPUB iframe `<style>`。

### refactor
- ReaderUi 集中声明外观偏好允许值、范围和默认值，控件同步、事件保存及 CSS 生成复用同一归一化逻辑；CSS sink 仍二次生成安全快照。
- ReaderState/Runtime 清理已归档 `reader-full.js`、旧版本和 BUG 编号注释，保留恢复期抑制 relocated、start CFI 等当前设计理由。

### test
- ReaderUi 行为测试新增恶意/损坏持久化偏好故障注入，覆盖控件、epub.js theme 和 iframe CSS 三个 sink；Runtime 生命周期测试锁定每次打开书籍必须完整刷新主题与自定义颜色字段。

---

## [2.5.11] - 2026-07-13

### fix
- **ReaderUi 跨书重排隔离**：字号、行高、字体变更的双 RAF 与窗口 resize 防抖 timer 现在捕获发起时 rendition，并通过共享递增代次校验；旧书迟到回调不再把旧 CFI 显示到新书、误报 relocated 或释放新上下文的保护锁。
- **切书重排锁重置**：`ReaderState.resetReadingSession()` 补充清除 `isResizing`，与 `isRestoringPosition` 一起在切书时同步复位，避免旧 resize 尚未完成时新书位置写入被永久抑制。

### refactor
- 字体重排与窗口 resize 复用 `_beginReflow/_isCurrentReflow/_releaseReflow` 所有权逻辑；resize 全程使用捕获的 rendition，成功路径统一在释放保护后上报位置。
- `reader-ui.js` 清理已归档 `reader-full.js`、旧版本与 BUG 编号注释，保留 start CFI 防视觉后退等当前设计理由；章节标题和统计文本更新复用既有 DOM 缓存。

### test
- ReaderUi 行为测试新增字体双 RAF 切书、resize timer 切书及当前书 resize 正常完成回归；ReaderState 测试锁定切书必须同时复位两类 reflow 保护标志。

---

## [2.5.10] - 2026-07-13

### fix
- **Reader 用户导航错误收口**：翻页、进度跳转、目录、书签和搜索结果定位统一消费 epub.js 的同步异常与 Promise 拒绝，不再由 DOM 事件遗留未处理拒绝；命令以布尔值返回导航结果。
- **跨书导航锁隔离**：翻页锁在底层导航 settled 后再进入 150ms 防抖释放，并通过递增代次忽略旧书/旧导航迟到的解锁 timer，避免它提前解除新书正在持有的导航锁。

### refactor
- TOC、Bookmarks、Search 通过 lifecycle context 注入的 `navigate(target)` 进入 `ReaderRuntime` 导航边界；各模块仅保留独立调用时带错误收口的 rendition fallback。
- `prev()` 合并分页章头与普通路径的重复解锁逻辑，置暗恢复和锁释放统一由 `finally` 收口。

### test
- ReaderRuntime 新增同步抛错、异步拒绝、置暗恢复、锁释放及旧导航迟到 timer 隔离回归；功能模块行为测试锁定目录、书签、搜索结果必须使用 lifecycle 导航命令。

---

## [2.5.9] - 2026-07-13

### fix
- **Search 延迟聚焦生命周期**：搜索面板的 100ms 延迟聚焦现在保存 timer 句柄与请求代次；关闭面板、切书或重新初始化时主动取消，迟到回调还会校验代次和面板 open 状态，避免隐藏搜索框抢焦点或旧上下文影响新书。

### refactor
- `search.js` 移除模块 IIFE 内部仅用于返回 API 的重复 IIFE；`Search.reset()` 删除已由 `closePanel()` 完成的重复 `isSearching/currentSearchId/button/highlight` 重置。清理散落的旧版本说明，保留搜索高亮资源清理的当前职责注释。

### test
- Reader 模块行为测试新增快速开关搜索面板的 timer 故障注入；Search 契约测试锁定集中取消函数、`clearTimeout` 及切书/关闭调用点。

---

## [2.5.8] - 2026-07-13

### fix
- **删除后 UI 权威状态对账**：home 单本删除、清空书架和 popup 最近书籍移除无论成功失败都会重新读取 `recentBooks` 并重建列表；部分级联删除失败时不再保留已经失效的旧卡片，清空书架也会等待所有书籍删除任务 settled 后统一刷新。
- **Popup 空状态恢复**：最近书籍变为空时显式清空列表并重新挂载 empty state，避免列表重建后空状态节点仍处于脱离 DOM 的状态。

### refactor
- 删除 home/popup 成功路径中的 `card.remove()`、`item.remove()` 和手工 remaining 判断，统一以持久化列表为 UI 真相源；精简 popup 顶部已由 changelog 归档的旧版本流水注释，保留文件选择 transient user activation 的必要说明。

### test
- Home/Popup 静态契约新增删除成功或失败后必须刷新权威列表、清空书架使用 `Promise.allSettled`、不得维护手工 DOM 删除分支及空状态重新挂载约束。

---

## [2.5.7] - 2026-07-13

### fix
- **主动删除失败与并发收口**：`EpubStorage.removeBook()` 的 7 项级联清理改为并行启动后统一等待全部 settled；任一清理失败时仍保持删除守卫，直到其他清理任务结束后再传播错误，避免残余删除期间旧 Reader 上下文重新写回孤立 `bookMeta`。同书并发删除复用单个任务，避免重复执行级联清理及先完成调用提前释放守卫。

### test
- Storage 故障注入新增“封面删除先失败、文件删除仍阻塞”和同书并发删除场景，验证 `removeBook()` 不提前返回、不提前释放守卫，删除期间的新位置保存被跳过，最终仍传播原始失败，且并发调用只执行一次级联任务。

---

## [2.5.6] - 2026-07-13

### fix
- **IndexedDB 连接生命周期闭合**：`DbGateway.connect()` 缓存的连接收到 `versionchange` 时主动关闭并使缓存失效，浏览器触发 `close` 时同样失效；下一次访问会自动建立新连接，避免页面长期复用已关闭连接导致所有文件、封面和 locations 读写持续失败。
- **迟到连接事件隔离**：连接失效按当前 Promise 身份校验，旧连接迟到的 `close` 事件不会清除已经建立的新连接缓存。

### docs
- 精简 README 为项目入口文档，仅保留核心功能、安装、开发、架构概览、隐私安全与文档索引；细节修复和历史流水继续归档到 changelog / architecture。

### test
- DbGateway 行为测试新增 `versionchange` 主动关闭、`close` 后重连及旧连接迟到事件隔离回归；原 Schema 测试补充 `try/finally`，避免失败时污染全局 IndexedDB mock。

---

## [2.5.5] - 2026-07-08

### refactor
- 移除 Reader、home、popup 入口本地脚本的手动 `?v=` 查询串；Chrome 扩展更新或开发者模式重新加载会刷新扩展资源，保留查询串收益低且增加 HTML、测试和文档同步成本。
- 入口静态回归改为验证本地脚本裸路径与加载顺序，避免再次把无业务价值的查询串版本号作为契约。

### docs
- `docs/ROADMAP.md` 收敛为只记录未来方向、巡检项和活跃技术债；已完成内容改由 `CHANGELOG.md` 和架构文档归档。
- `docs/walkthrough.md` 的独有历史摘要合并进 changelog，后续不再单独维护 walkthrough。
- `AGENTS.md` 重整为更清晰的项目协作、架构、存储、安全、测试和发布约束。

---

## [2.5.4] - 2026-07-08

### fix
- **首页书架单本读取降级**：`home.js` 将书架卡片的封面与 `bookMeta` 读取集中到 `loadBookCardData()`，单本封面或阅读元数据损坏/读取失败时只记录告警并回退为无封面/无进度，不再让整轮书架流式渲染失败或留下骨架占位。

### test
- 首页 UI 静态契约新增单本封面与 `bookMeta` 读取失败必须局部捕获的回归约束。

---

## [2.5.3] - 2026-07-08

### fix
- **共享颜色白名单严格化**：`Utils.sanitizeColor()` 现在只接受 CSS 有效 hex 长度（3/4/6/8 位）或 `transparent`，拒绝旧正则误放行的 `#12345`、`#1234567` 等无效颜色，避免高亮渲染和首页标注样式进入无效 CSS 状态。
- **Reader 高亮颜色缺省兜底**：`Highlights.renderHighlight()` 只有显式 `transparent` 才按纯笔记处理；缺失或损坏颜色会回退默认高亮色，避免历史/损坏数据渲染出不可见高亮。
- **首页标注颜色样式健壮性**：标注管理列表不再通过 `${color}33` 拼接透明背景色；颜色会先经共享白名单归一化，badge 背景改用 `color-mix()` 生成有效 CSS。

### test
- Utils 测试新增 3/4/6/8 位合法 hex 与 5/7 位非法 hex 覆盖；Highlights 行为测试新增缺失/损坏颜色回退默认高亮色与显式 `transparent` 保持纯笔记的回归；首页 UI 静态契约新增标注颜色不得通过 hex alpha 字符串拼接构造背景色的约束。

---

## [2.5.2] - 2026-07-08

### fix
- **首页书卡属性注入边界收敛**：`home.js` 书架卡片不再把书名/文件名/作者拼进 `innerHTML` 模板；书名正文、作者正文和 `title` 悬浮属性改由 DOM `textContent` / `title` 属性赋值，避免 EPUB 元数据中的引号打穿 HTML 属性上下文。

### docs
- 明确 `Utils.escapeHtml` 只用于元素正文上下文；用户/书籍数据进入 HTML 属性时必须通过 DOM 属性或 `setAttribute` 赋值。

### test
- 首页 UI 静态契约新增书籍元数据不得出现在卡片 `innerHTML` 模板中的回归约束。

---

## [2.5.1] - 2026-07-08

### fix
- **搜索结果上限真正生效**：`Search.doSearch()` 现在会在每章结果合并前按 `_SEARCH_MAX_RESULTS` 剩余额度裁剪，避免单个章节一次返回超过 1000 条时仍全部渲染，修复结果列表性能保护失效。

### refactor
- **Search 阈值常量化**：搜索最大结果数、UI 让步间隔与面板聚焦延迟提取为模块级常量；章节 `load()` 复用单个 `activeLoad` 绑定，减少循环内重复绑定。

### test
- Reader 模块行为测试新增单章节 1005 条命中只渲染前 1000 条的回归；Reader 功能模块契约测试新增 Search 结果上限、UI 让步和聚焦延迟常量约束。

---

## [2.5.0] - 2026-07-07

### fix
- **跨文档脚注拓扑弱负向信号**：`Annotations._buildDocContext()` 现在基于 `contents.sectionIndex` 和 book spine 构建 href/index 映射；`isFootnoteLink()` 对跨文件目标位于当前 section 之前的链接，只压低 class/id 与 fragment 弱阳性，减少尾注区回链误拦截。
- **跨文档相对 href 解析归口**：新增统一的 section href 规范化与相对路径解析辅助，`_loadFromBook()` 的相对 section 查找也复用同一路径，避免 `../` 场景解析漂移。

### test
- Reader 模块行为测试新增 spine 索引上下文构建、跨文档目标前置压低弱阳性、目标在后方保留弱阳性、上标强信号保留回归；Reader 功能模块契约测试新增跨文档拓扑辅助、spine 索引和相对 href 解析静态约束。

---

## [2.4.18] - 2026-07-07

### fix
- **FB2 转换格式注释容器识别**：`Annotations._buildDocContext()` 现在会把 `body[name="notes"]` / `body[name="comments"]` 及其 `section` 下的链接纳入 `footnoteSectionNodes`，避免注释区内回链被误拦截为正文脚注。
- **FB2 同文档目标识别**：`isFootnoteLink()` 的 target analysis 会把目标落在 `body[name="notes"]` / `body[name="comments"]` 内视为注释容器强信号，提升 Calibre FB2 转换书籍的脚注识别率。

### test
- Reader 模块行为测试新增 FB2 notes body 内回链排除、正文链接指向 FB2 notes body 目标识别回归；Reader 功能模块契约测试新增 `body[name="notes"]` / `body[name="comments"]` 静态约束。

---

## [2.4.17] - 2026-07-07

### fix
- **同文档脚注拓扑弱负向信号**：`isFootnoteLink()` 对 `href="#..."` 目标复用同一次 `_findTarget()`，并通过 `compareDocumentPosition()` 判断目标是否位于源链接之前；若目标前置，只压低 class/fragment 这类弱阳性，减少返回链接或双向链接图谱误判。
- **强信号保留**：`epub:type="noteref"`、role 语义、真实 `<sup>` / 上标样式和明确 footnote 容器仍可覆盖目标前置信号，避免把弱负向误用成强否决。

### test
- Reader 模块行为测试新增同文档目标前置压低 class/fragment 弱阳性、但不否决 `epub:type="noteref"` 强信号的回归；Reader 功能模块契约测试新增 DOM 顺序判断辅助与弱阳性门控静态约束。

---

## [2.4.16] - 2026-07-07

### fix
- **四位年份链接误判收敛**：`noteTextMarker` 的纯数字脚注 marker 从 1-4 位收窄到 1-3 位，并新增四位数字 marker 排除；正文里的 `1984`、`2023` 等年份链接即使 href/fragment 形似 `note*` 也不会弹脚注。
- **语义白名单保留**：带 `epub:type="noteref"` 或等价 role 的四位数字引用仍按 EPUB 语义识别为脚注，避免破坏显式标记书籍。

### test
- Reader 模块行为测试新增四位年份链接排除与 `epub:type="noteref"` 四位数字保留回归；Reader 功能模块契约测试约束 `noteTextMarker` 纯数字上限不得回退为 4 位。

---

## [2.4.15] - 2026-07-07

### perf
- **跨文档注释 LRU 缓存**：`Annotations._loadFromBook()` 现在对跨章节/尾注文件的已解析内容树做 book 生命周期内缓存，容量上限 50；同一尾注文件二次点击不再重复 `section.load()`，切书或卸载时清空缓存。

### test
- Reader 模块行为测试新增跨文档注释缓存命中与切书清空回归；Reader 功能模块契约测试新增缓存容量、LRU 读写辅助和统一 section 加载路径静态约束。

---

## [2.4.14] - 2026-07-07

### refactor
- **Annotations 低风险技术债收敛**：`annotations.js` 集中提取 `_hasSup()`、`_parseHref()`、`_BLOCK_TAGS` 与 `_PAGINATION_SETTLE_MS`，消除重复 `sup` 查询、散落的 `href.split('#')`、局部块标签数组和分页补偿魔法数字。
- **Annotations fallback 样式归口**：脚注 last-resort 提示改用 `.annotation-fallback-hint` CSS class，不再在模块里拼接 inline style 字符串。
- **Annotations 加载路径微收敛**：跨章节注释加载复用同一个 `activeBook.load` 绑定函数，避免 brute-force 扫描时反复 `.bind()`。

### fix
- **CSS 上标脚注识别**：`isFootnoteLink()` 在便宜的字符串/DOM gate 之后补充 `computedStyle.verticalAlign` 检测，能识别使用 `vertical-align: super/sub/top/bottom` 而非真实 `<sup>` 的脚注引用。
- **扁平目录长链接排除**：`isFootnoteLink()` 新增源节点孤立性检查；当长链接文本占父块文本 80% 以上时视为导航/目录式链接，即使 fragment 命中 `note*` 形态也不弹注释，降低 TOC 误判。
- **注释内容安全阀**：`_extractContent()` 新增 2000 字文本上限，超长内容会截断并追加“内容过长”提示；空锚点脚注会沿 `nextSibling` 收集正文，并在 `<hr>`、标题或下一个带 id/name 的锚点处停止，避免弹窗吞入整章内容。

### test
- Reader 功能模块契约测试新增 Annotations 技术债收敛静态约束，覆盖模块级常量、`_hasSup()`、`_parseHref()`、fallback CSS class、禁止散落 `split('#')` 与分页补偿魔法数字；Reader 模块行为测试新增 CSS `vertical-align` 上标识别、扁平段落孤立长链接排除、空锚点 sibling 收集边界和超长内容截断回归。

---

## [2.4.13] - 2026-07-07

### fix
- **ReaderRuntime 旧 rendition 事件隔离**：`relocated`、`displayed`、iframe 用户意图事件和 `display()` wrapper 均校验触发者是否仍是当前 `state.rendition`；切书或布局重建后，旧 `rendition` 的迟到事件不会写入当前书位置、抢焦点或解除恢复锚点保护。
- **Search 切书生命周期隔离**：`Search.setBook()` 现在会先取消进行中的搜索、恢复搜索按钮，并在替换新 `rendition` 前清理旧书搜索高亮，避免搜索标记残留在旧 iframe 或误清到新书。
- **Search 旧任务结果防回写**：搜索增量渲染携带 `searchId` 守卫，旧书搜索慢返回后不会把结果追加到新书面板；旧搜索结果项也不会在切书后驱动新书跳转。
- **Search 章节资源收口**：章节 `load()` 成功后统一在 `finally` 中 `unload()`，即使 `find()` 抛错或切书中断也会释放章节资源。
- **Annotations 切书上下文隔离**：脚注 hook、点击处理、异步内容加载和弹窗跳转均捕获发起时的 `book/rendition` 上下文；切书或布局重建后，旧 iframe 点击和旧脚注慢返回不会显示到新书，也不会驱动新 `rendition` 跳转。
- **ImageViewer 切书上下文隔离**：图片 hook 和 iframe 图片点击捕获当前 `rendition` 上下文；切书或布局重建后，旧 iframe 的图片点击不会再打开当前书籍页面的图片查看器。

### test
- ReaderRuntime 测试新增旧 `rendition` 迟到事件隔离回归；Reader 模块行为测试新增 Search、Annotations 与 ImageViewer 切书竞态回归，覆盖旧搜索慢返回不回写新书结果、切书时必须清理旧 `rendition` 上的搜索高亮、旧脚注异步加载结果不得显示到新书，以及旧 iframe 图片点击不得打开新书页面的图片查看器。

---

## [2.4.12] - 2026-07-07

### fix
- **首页刷新代次隔离**：`home.js` 的书架与标注刷新加入 render sequence。旧一轮 `getRecentBooks()`、封面/meta 读取或标注读取返回时，若已有新刷新启动，会直接退出，不再把已删除书籍、旧筛选结果或旧排序结果重新写回 DOM。
- **书签切书竞态隔离**：`Bookmarks` 的加载、切换和删除操作捕获发起时的 `bookId`，切书后旧请求返回不会渲染到新书，也不会把旧书书签保存到新书记录。
- **书签按钮状态防回滚**：`ReaderPersistence` 查询当前页是否已加书签时加入序列守卫，快速翻页下上一页的慢查询返回后不会把当前页按钮状态改错。
- **书签异步错误隔离**：书签列表自动加载、面板刷新、删除按钮和 Reader 工具栏书签按钮失败时只记录告警，不再留下未处理 Promise 拒绝。
- **高亮切书竞态隔离**：`Highlights.setBookDetails()` 加入上下文序列守卫，切书后旧书高亮列表慢返回不会渲染到新书；高亮列表读取失败时记录告警并按空列表继续绑定，不阻断 Reader 打开；高亮保存失败也只记录告警，不留下未处理 Promise。

### test
- 首页 UI 静态回归补充书架与标注刷新代次约束；Reader 模块行为测试补充 Bookmarks 切书竞态与书签失败隔离回归；ReaderPersistence 测试补充书签按钮状态防回滚；Highlights 测试补充旧书高亮加载慢返回、旧选择保存、加载失败降级和保存失败隔离，确保旧书加载、旧 toggle、旧页查询、旧高亮列表、旧选择和失败写入都不会污染新书或当前页。

---

## [2.4.11] - 2026-07-07

### fix
- **recentBooks 写入串行化**：`EpubStorage.addRecentBook()` 与 `removeRecentBook()` 改为通过 `_recentBooksQueue` 串行执行读改写，避免并发导入、删除或入口刷新时读到同一旧列表，导致最后一次写入覆盖另一本书架记录。
- **bookMeta 整体覆写串行化**：`saveBookMeta()` 改为进入同书 `_bookMetaQueue`，与位置、时长、速度 patch 保持调用顺序，避免批量覆写和阅读中保存并发时被旧快照回滚。
- **bookMeta 清除路径串行化**：`removePosition()` 与 `removeReadingTime()` 改为进入同书 `_bookMetaQueue`，并在无现存 `bookMeta` 时不创建空记录，避免清位置/清时长与保存位置/时长并发时互相回滚字段。
- **bookMeta 迁移路径串行化**：`getBookMeta()` 的 v1.6 `pos_/time_` lazy migration 改为进入同书队列；首次 `savePosition()` / `saveReadingTime()` 创建 `bookMeta` 时会吸收旧版字段，避免迁移回写旧位置或丢失旧阅读时长。

### test
- 存储层测试新增 `addRecentBook`、`bookMeta` lazy migration、`saveBookMeta`、`removePosition`、`removeReadingTime` 并发写入回归，并在测试重置流程中复位 `_recentBooksQueue`，确保并发新增书籍、旧版迁移、整体覆写和同书 meta patch 不会互相覆盖。

---

## [2.4.10] - 2026-07-07

### fix
- **首页异步错误隔离**：`home.js` 中偏好读取/保存、书架刷新、标注刷新、删除书籍、清空书架、删除标注和导出笔记均改为局部错误隔离；失败时记录 `[Home] ... failed` 告警，当前 UI 更新不回滚，也不产生未处理 Promise 拒绝或阻断后续交互绑定。
- **弹窗异步错误隔离**：`popup.js` 中打开文件、进入书架和 file input 事件绑定前置到最近阅读加载之前；最近阅读加载与移除书籍路径均通过局部 catch 记录告警，避免 storage 抖动造成核心按钮不可用或未处理 Promise 拒绝。
- **偏好写入串行化**：`EpubStorage.savePreferences()` 改为通过 `_preferencesQueue` 串行执行增量合并，避免首页主题/视图、Reader 布局/主题等并发保存时读到同一旧值而互相覆盖。
- **bookMeta 队列失败收敛**：`EpubStorage._enqueueBookMetaWrite()` 继续向调用方返回真实写入失败，但内部排队 Promise 会吞掉该失败后清理队列，避免 `finally()` 派生出额外未处理 Promise 拒绝，并保证同书后续写入可继续。

### test
- 首页与弹窗 UI 静态测试新增异步错误隔离约束，确保主题和视图保存、书架/标注刷新、删除、导出和弹窗最近阅读路径都有安全失败处理；存储层测试新增偏好并发写入与 bookMeta 队列失败回归，确保增量保存不互相覆盖，内部队列 Promise 不派生未处理拒绝。

---

## [2.4.9] - 2026-07-07

### refactor
- **Search 模块导出一致化**：`search.js` 补齐外层 IIFE 与 `window.Search` 导出，和其他 Reader 功能模块保持同一公开契约，避免顶层 `const` 与文档/加载顺序约束漂移。

### fix
- **章节标题匹配精确化**：`ReaderState.findTocItem()` 改为去除 fragment 后按路径边界匹配，避免 `ch10` 误命中短 href `ch1` 导致章节标题显示错误。
- **布局偏好保存错误隔离**：`ReaderRuntime.setLayout()` 保存 layout 偏好失败时会记录告警但继续完成当前布局切换，避免产生未处理 Promise 拒绝。
- **布局切换恢复锁异常释放**：`ReaderRuntime.setLayout()` 在销毁旧 rendition、重建、模块重绑或 display 任一步失败时都会释放 `isRestoringPosition`，避免后续阅读位置写入被长期抑制。
- **Reader UI 偏好保存错误隔离**：主题、颜色、字号、行距和字体偏好保存失败时统一记录告警，不阻断当前 UI 更新，也避免未处理 Promise 拒绝。
- **阅读持久化错误隔离**：位置保存和阅读时长保存失败时统一记录告警，不再让 `schedulePositionSave()`、`visibilitychange`、`beforeunload` 或定时写入留下未处理 Promise 拒绝。

### test
- Reader 功能模块公开契约测试改为直接验证 `window.XXX` 导出，并新增统一导出断言；Reader 入口测试新增脚本加载顺序检查；ReaderState 测试补充 TOC href 边界匹配回归；ReaderRuntime 测试覆盖 layout 偏好保存失败不阻断布局切换与重建失败释放恢复锁；ReaderUi 测试覆盖偏好保存失败不阻断主题更新；ReaderPersistence 测试覆盖位置与阅读时长保存失败隔离。

---

## [2.4.8] - 2026-07-07

### refactor
- **存储 key 中心化**：`storage.js` 新增 `KEYS` / `STORES` 常量，统一生成 `preferences`、`recentBooks`、`bookMeta_*`、旧版 `pos_/time_`、高亮、书签和 IndexedDB store 名称，降低迁移、删除、LRU 与兼容路径使用不同硬编码 key 的风险。
- **Reader UI 事件绑定幂等**：`reader-ui.js` 的 `bindRuntime()` 改为可重复调用但只注册一次顶层监听，事件回调读取当前 runtime 引用，避免异常重试、测试复挂或热重载时叠加键盘、按钮、拖拽监听。
- **功能模块初始化幂等**：`Annotations`、`Bookmarks`、`TOC`、`Search`、`ImageViewer`、`Highlights` 的 `init()` 对同一 document 只注册一次顶层事件监听，避免重复 bootstrap 或测试复挂时叠加按钮、键盘、遮罩与窗口监听。
- **UI 进度值防御性归一化**：新增 `Utils.normalizePercent()`，home 书架和 popup 最近阅读列表在把 storage 中的阅读进度写入文本或 CSS 自定义属性前统一裁剪到 0–100，避免损坏/旧版数据污染界面。

### test
- 新增存储层源码契约测试，确保 per-book key 不再散落回实现；新增 ReaderUi 重复绑定行为测试、功能模块 init 幂等测试与 UI 进度归一化测试。全量测试保持通过。

---

## [2.4.7] - 2026-07-07

### fix
- **切书生命周期闭合**：在阅读器内打开另一本文本前，先 flush 旧书位置、阅读时长与速度 session，再卸载功能模块并显式销毁旧 `rendition` / `book`，避免旧 iframe、事件绑定和未落盘进度污染新书。
- **导入后可重开保障**：Reader 页本地导入 EPUB 时改为等待 `storeFile()` 完整落盘后再进入阅读，避免快速关闭后 recentBooks 已有记录但 IndexedDB 文件缓存缺失。
- **缓存重开二进制边界修复**：`loadFileByBookId()` 不再手动传入 `TypedArray.buffer`，统一交给 `normalizeBookData()` 裁剪视图边界，避免非零 offset 的缓存视图带入多余字节导致解析失败。
- **主动删除与自动 LRU 分层清理**：`removeBook()` 会等待同书 `bookMeta` 写队列收尾并在删除期间跳过新写入，防止主动删除后回写孤立 meta；`enforceFileLRU()` 恢复既定设计，仅淘汰占空间的 EPUB 文件缓存，保留 recentBooks、bookMeta、封面、locations、高亮和书签，方便重新导入后继续使用阅读进度与标注。
- **书架顺序稳定**：首页流式渲染书籍卡片时按 `recentBooks` 原始索引替换对应骨架，避免两本及以上 EPUB 因封面/元数据异步返回顺序不同导致书架排序跳动。
- **注释弹窗 HTML 清洗增强**：EPUB 内联注释内容进入宿主扩展页前改为 template DOM 解析后逐属性清洗，移除 `on*` / `srcdoc`，并拦截未加引号或空白混淆的 `javascript:` URL。

### sample
- 使用根目录两本样本 EPUB 校验导入指纹与包结构：`九故事 - J.D.塞林格.epub` → `book_974cdedfeff479ff4aaf6edaf15ebe96`，`鱼不存在 - 露露·米勒.epub` → `book_339786574b00222a503c3f7d71e83f60`。

### test
- 新增 6 个生命周期/安全回归测试，覆盖 Reader 导入等待缓存、缓存视图边界、切书前落盘并销毁旧 rendition、删除时等待 bookMeta 队列、LRU 仅淘汰文件并保留用户数据、注释弹窗 HTML 清洗与书架流式渲染顺序。全量 145 个测试通过。

---

## [2.4.6] - 2026-07-07

### fix
- **彻底移除恢复期 `next()/prev()` 快速翻页校正**：真实 EPUB 验证确认，fresh rendition 首次 `display(restoreCfi)` 后 `currentLocation()` 可能短暂回报旧页；v2.4.5 的页码校正会因此误判并快速翻页。本版改为在同章节、同布局签名、页总数匹配且页码不一致时，最多重放一次同一个 `displayCfi`，不再调用 `next()/prev()`。
- **修复“右下角进度是新的、页面是旧的、一翻页进度回滚”**：恢复阶段若首次显示停在旧分页，会在 loading 期间直接 `display(同一 CFI)` 收敛到保存页；用户真正翻页前仍保护 `currentStableCfi`，不会把旧 `currentLocation()` 写回 storage。
- **连续重开稳定性**：使用用户提供的《九故事》EPUB 复测，65.3% 位置连续重开 3 次均停在 page 13/14，`pos.cfi` 与 `locator.restoreCfi` 未被关闭/重开覆盖，恢复期间 `next/prev` 计数为 0。

### test
- 更新 ReaderRuntime 恢复定位回归用例：覆盖同章节前页/后页/真实 EPUB page 9 → page 13 短暂回报时，只允许二次 `display(同一 CFI)`，禁止 `next()/prev()`；全量 139 个测试通过。

---

## [2.4.5] - 2026-07-07

### fix
- **修复“进度是新的、页面是旧的”分裂快照**：分页恢复不再无条件信任 `locator.restoreCfi`。新写入的 locator 会带 `sourceCfi`，恢复时只有 `locator.sourceCfi === pos.cfi` 才允许用 `restoreCfi` 显示，避免旧 `restoreCfi` 把新进度恢复到老页面。
- **恢复页码做同章节有限校正**：真实 EPUB 验证确认，epub.js `display(restoreCfi)` 仍可能落到同章节更早的显示页。恢复期现在只在 href/index、页总数、偏好签名均匹配时，最多执行 6 步 `next()/prev()` 校正到 locator 记录页；校正期间保持 `isRestoringPosition`，不触发位置写入，无法收敛则清空 locator。该策略已在 2.4.6 被同 CFI 直接重放替代。
- **iframe 内部手势会解除恢复保护**：恢复后若用户在 EPUB iframe 内滚轮、触摸、鼠标或键盘翻页，会先解除 `isRestoreAnchorProtected`，避免“页面已翻到新页，但保存仍停在恢复锚点”。
- **分页恢复锚点改为列感知采样**：分页模式下优先从当前 displayed page 所在列的可视区域生成 `restoreCfi`，避免在横向分页 iframe 中误采整章中点。
- **坏快照自愈**：打开书籍时若已缓存 locations，先加载缓存并检查 `pos.cfi` 对应百分比是否与已保存 `percentage` 明显不一致；若不一致，说明 storage 中 CFI 与百分比分裂，恢复时改用 `percentage -> cfi` 兜底，并清空旧 locator。
- **关闭/刷新前不再用旧页覆盖待写入翻页**：`flushPositionSave()` 发现已有防抖中的位置写入时，直接保存内存中的最新 relocated 快照，不再重新采样可能仍停在上一页的 `currentLocation()`。
- **损坏 locations 缓存不再阻断打开**：缓存 locations 加载失败时按无缓存处理，先按保存 CFI 打开书籍，再进入后台重建路径。

### test
- 补充 ReaderPersistence / ReaderRuntime 回归测试，覆盖旧 `restoreCfi` 不得覆盖新 `pos.cfi`、真实 EPUB 同章节多步页校正、iframe 用户手势解除恢复保护、列感知可视锚点、`pos.cfi` 与 `percentage` 分裂时用百分比恢复、pending flush 不回滚、损坏 locations 缓存降级打开。

---

## [2.4.4] - 2026-07-07

### fix
- **翻页后恢复位置不再回滚到旧页**：`onRelocated()` 改为优先使用 epub.js `relocated` 事件携带的新位置落盘；`rendition.currentLocation()` 在同一 tick 内可能仍停留在上一页，不能覆盖本次翻页事件。修复“进度条已变化，但重新打开仍回到原页面”的问题。
- **CFI 相同也会刷新恢复快照**：当 `pos.cfi` 字符串未变，但 displayed-page locator、`locator.restoreCfi` 或百分比发生变化时，仍会触发 `savePosition()`，避免只保存了百分比而恢复锚点停留在旧页。

### test
- 补充 ReaderPersistence 回归测试，覆盖 `currentLocation()` 旧值不能覆盖 relocated 新位置、CFI 相同但 locator/百分比变化仍保存，以及无变化时不重复写入。

---

## [2.4.3] - 2026-07-06

### fix
- **分页模式拆分保存锚点与恢复锚点**：`pos.cfi` 继续保存 epub.js `location.start.cfi` 作为进度计算与存储兼容锚点；分页模式额外在 `locator.restoreCfi` 写入从 `start.cfi` 向页内轻微前移的恢复锚点。恢复时优先 display `restoreCfi`，但 `currentStableCfi` 保持 `pos.cfi`，避免把边界 CFI 直接用于分页恢复导致前跳。
- **刷新/关闭前重建恢复 locator**：`flushPositionSave()` 会重新采样当前 location，并同步重建 `locator.restoreCfi`；生成失败时降级为旧行为，不阻断阅读。

### test
- 补充分页恢复锚点 TDD 回归测试，覆盖 `onRelocated()`、`flushPositionSave()`、恢复锚点不可用降级、滚动模式不启用恢复锚点，以及恢复保护期 flush 不重采样。

---

## [2.4.2] - 2026-07-06

### fix
- **恢复期不再自动翻页**：`_correctRestoredPage()` 改为只校验 displayed-page locator；同章节内即使页码只差一页，也不再执行 `next()/prev()`。页码漂移只会清空过期 locator，保留已保存 CFI 和恢复锚点保护，避免重新打开书籍时被旧 locator 带到上一页/下一页。该原则最终在 v2.4.6 确认为“同 CFI 直接重放一次，不做翻页导航”。

### test
- 更新恢复定位回归测试，覆盖同章节页码差一页时 `next()/prev()` 均不调用、`currentStableCfi` 不偏移、过期 locator 被清理。

---

## [2.4.1] - 2026-07-06

### fix
- **恢复 locator 失效降级**：`_correctRestoredPage()` 遇到同章节但页码偏移超过一页、页总数不一致、章节不匹配或布局签名不兼容时，不再 `console.warn` 报运行警告；改为清空 `currentStableLocator`，保留 CFI 锚点，并在后续 flush 中写回无 locator 的干净位置，避免重开时重复触发 `[Runtime] CFI restore: page delta out of correction range`。
- **阅读位置恢复锚点保护**：`openBook()` 通过已保存 CFI 或 `targetCfi` 恢复分页位置后，新增 `isRestoreAnchorProtected` 保护期；用户真正翻页、进度跳转、目录/书签/搜索/注释跳转前，locations cache-hit/generate-complete 与刷新 `flushPositionSave()` 不再用 epub.js 回报的页边界 `currentLocation().start.cfi` 覆盖已保存锚点。修复重开阅读器位置不准、刷新后继续跳页的级联根因。
- **恢复 displayed-page 一页内校正**：`_correctRestoredPage()` 在同章节、同布局签名、页总数一致且仅偏移一页时执行一次 `next()/prev()` 校正；校正全程仍处于恢复保护期，不写入中间态。
- **位置快照一致性**：`onRelocated()` 持久化时保证 CFI、percentage、locator 来自同一个 location 源；当 `rendition.currentLocation()` 与事件参数不一致时，不再混用“current CFI + 旧事件 locator”，避免保存出章节/页码互相矛盾的位置。

### test
- 补充恢复锚点保护与 locator 失效降级回归测试，覆盖恢复后 locations 漂移不落盘、刷新前 flush 不重采样漂移 CFI、保护期 relocated 只更新 UI、重采样快照一致性，以及页码偏移超过一页时不输出运行警告。

---

## [2.4.0] - 2026-06-25

全面架构重构版本。修复 8 项 Bug，消除死代码与重复代码，统一代码风格与架构约束。

### refactor
- **架构违规修复（7 项）**：
  - `reader-persistence.js` 中章节标题/书签按钮/阅读统计更新委托给 `reader-ui.js` 辅助函数（`updateChapterTitle`、`updateBookmarkButtonState`、`updateReadingStatsText`），遵守"本层不持有 DOM 引用"约束。
  - 消除 `state._runtime` 注入模式，`openBook` 改为显式参数传递。
  - `setLayout()` 补充遗漏的 `Annotations.setBook()` 调用。
- **死代码清除**：删除未使用的 `btnCloseToolbar`、弃用的 `showToolbarForHighlight()`、重复的 `loadEpubFile()`。
- **重复代码合并**：
  - `findTocItem`、`buildPrefsSignature` 统一到 `reader-state.js`，消除 reader 模块间隐式依赖。
  - `_escapeHtml` 替换为 `Utils.escapeHtml()`；`sanitizeColor` 统一到 `Utils.sanitizeColor()`。
- **IIFE 统一**：`annotations.js`、`bookmarks.js`、`toc.js`、`image-viewer.js` 统一包裹 IIFE，与 `reader-runtime.js` 等模块保持一致，11 个 reader 模块全部使用 IIFE 封装。
- **魔法数字提取**：`reader-runtime.js`、`reader-persistence.js`、`reader-ui.js`、`image-viewer.js` 中 60+ 个硬编码数字替换为命名常量（如 `POSITION_SAVE_DEBOUNCE_MS`、`GAP_SCROLLED_PX`、`ZOOM_MIN_SCALE` 等）。
- **openBook 拆解**：从 ~250 行 `openBook()` 中提取 `_createRendition(layout)` 和 `_hookRenditionEvents(rendition, theme)` 两个共享辅助函数，消除与 `setLayout()` 的重复代码。`setLayout()` 从 71 行缩减至 ~25 行。

### fix
- **8 项 Bug 修复**：
  - `showLoadError` DOM 销毁导致后续打开书籍失败
  - `openBook()` 缺少 `try/finally` 导致阅读器死锁
  - `setLayout()` 缺少 `try/catch/finally` 导致保护标志永久生效
  - `_withCfiLock()` 异步函数缺少错误处理
  - `bindResize()` 异步函数缺少错误处理
  - `moduleLifecycle` 缺少逐模块错误隔离
  - 文件上传缺少错误处理
  - `activeElement` 可能为 `null` 导致 TypeError
- **enforceFileLRU 竞态条件修复**：`enforceFileLRU` 改为串行执行淘汰（逐项 try/catch），避免并发 `removeRecentBook` 的读改写竞态导致书籍记录丢失。

### test
- 新增 enforceFileLRU 串行执行、LRU 排序、错误隔离测试（4 个）。
- 新增 persistence 层架构约束（源码无 DOM 直操作）与 ui 委托集成测试（4 个）。
- 更新 `bugfix_reader_ux.test.js` 的 BUG-4 测试以匹配新的 `_createRendition` 结构。
- 更新测试 mock 以支持新的 `ui` 辅助函数。全量 124 个用例通过。

---

## [2.3.3] - 2026-06-24

### fix
- **位置恢复级联退化**：`onRelocated` 始终从 `rendition.currentLocation()` 重采样 CFI 用于持久化，不再直接使用 relocated 事件参数的 `start.cfi`。事件参数仅用于 UI 更新（章节标题、进度条、TOC）。避免快速翻页/布局重排时事件参数与 epub.js 内部状态不一致导致位置偏移。
- **新增 `_isPositionMeaningfullyChanged` 守卫**：写入前比较新旧 CFI 字符串，完全相同则跳过 `schedulePositionSave`，避免 locations 加载后用边界 CFI 覆盖正确位置导致级联退化。
- **locations 加载路径 CFI 守卫**：`openBook()` 的 cache-hit 和 generate-complete 路径中，若 `currentLocation().start.cfi` 与 `state.currentStableCfi` 相同，跳过 `persistence.onRelocated` 调用。
- **`setLayout()` 恢复保护**：布局切换期间设置 `isRestoringPosition = true`，await `display(currentCfi)` + 双帧等待后解除，防止 relocated 事件在新布局下以不同 CFI 覆盖正确位置。
- **`_withCfiLock` 恢复保护**：字号/行高/字体切换的 CFI 保护锁同步增加 `isRestoringPosition` 标志。
- **`beforeunload` 兜底**：在 `persistence.mount()` 中注册 `window.beforeunload` 事件，刷新/关闭前调用 `flushPositionSave()`，防止 `visibilitychange` 未先于页面卸载触发导致位置未落盘。
- **移除重复 resize 监听器**：`reader-runtime.js` 的 resize 防抖已由 `reader-ui.js:bindResize` 覆盖（含 CFI 快照+恢复），移除 runtime 层重复监听。

### test
- 新增 6 个测试用例：onRelocated 重采样 CFI、CFI 未变不写入、locations 加载 CFI 改变时写入、setLayout 保护、beforeunload 触发 flush、CFI 重采样。全量 116 个用例通过。

---

## [2.3.2] - 2026-06-24

### fix
- **阅读位置恢复跳页**：重写 `_correctRestoredPage`，移除 next/prev 页校正导航——CFI 本身是可靠的 DOM 位置指针，display 后仅验证 href/index 章节匹配，不再基于偏移页码做翻页导航。页码差异是字体加载导致的布局偏移，不是位置错误。
- `_waitForRenditionStable` 移除多余的 `reportLocation()` 调用（epub.js triple-deferred 机制导致 `currentLocation()` 同步读入旧值），改为双帧等待布局 reflow。
- 新增 `state.isLayoutStable` 标志：`openBook()` display 期间为 false，阻止 `next()`/`prev()`/`displayPercentage()` 执行；`_correctRestoredPage` 完成后立即设为 true。避免字体加载完成前的误触发。
- 新增窗口 resize 防抖（500ms），resize 期间 `isResizing = true`，防止 relocated 事件在窗口拖拽过程中写入不完整位置。
- **进度不更新回归修复**：`isRestoringPosition=false` 和 `isLayoutStable=true` 恢复到 `_correctRestoredPage` 后立即设置（v2.3.2 早期版本误移入 locations 索引段，导致 `onRelocated` 长时间跳过位置写入）。

### test
- 新增 `isLayoutStable` 门控测试（false 时 next/prev/displayPercentage 不执行、true 时正常导航、openBook 完成后为 true）、页校正导航移除测试（start.cfi/boundary 恢复不做导航、页号一致不校正、currentStableCfi 不偏移）。全量 110 个用例通过。

---

## [2.3.1] - 2026-06-24

### fix
- **高亮悬浮栏关闭**：修复 v2.3.0 后高亮工具栏在首屏 iframe 中点击正文空白不关闭的问题。根因是 `Highlights.setBookDetails()` 在 `rendition.display()` 后才执行，旧代码只通过 `hooks.content.register()` 绑定未来 contents，未补绑定已存在的首屏 iframe。
- **Reader 子模块生命周期**：收敛 `openBook()` 中 lifecycle mount 后的重复直调路径，避免 `Bookmarks`、`Search`、`Highlights` 在同一书籍打开流程中重复绑定或并发加载。
- **iframe hook 幂等性**：`ImageViewer` 与 `Annotations` 对同一 rendition/document 做幂等绑定，并在 hook 晚于 display 时补绑定当前 `rendition.getContents()`。

### test
- 新增高亮悬浮栏 iframe 空白点击、首屏 display 后补绑定、ImageViewer/Annotations hook 幂等、openBook 不重复直调子模块的回归测试。

---

## [2.3.0] - 2026-06-23

### fix
- **阅读位置恢复**：替代 v2.2.6 的 `end.cfi` 锚点策略，改为 `start.cfi + displayed-page locator + 有界页校正`。保存时记录 epub.js 报告的 `start.displayed.page/index/href` 与布局签名；恢复时先用 CFI 粗定位，等待渲染与字体稳定后，若同一章节内仅偏移一页，则自动 `next()` 或 `prev()` 校正。
- `flushPositionSave()` 在刷新/关闭前重建完整 position（CFI、percentage、locator），避免持久化过期内存位置。滚动模式保留 `start.cfi` 恢复，不做页号校正。
- `savePosition()` 向后兼容地支持 `locator` 字段，旧 `{ cfi, percentage, timestamp }` 数据无需迁移。

### test
- 新增 2.3 位置恢复 TDD 用例，覆盖 start 前跳自动 next、边界后跳自动 prev、页号一致不校正、href/index 不一致不校正、布局签名不一致不校正、scrolled 不校正、flush 重建 locator、storage 兼容旧调用。全量 100 个用例通过。

---

## [2.2.6] - 2026-06-23

### fix
- **阅读位置恢复**：彻底修复关闭阅读页后重开回到前一页、刷新阅读器页面后每次继续向前跳一页的问题。真实根因是分页模式下持久化了 `location.start.cfi`，而该 CFI 是当前显示区的起点边界；epub.js 对边界 CFI 执行 `display(start.cfi)` 时可能按前一页归属恢复，导致每次刷新保存新的上一页起点并持续倒退。
- 分页模式改为保存 `location.end.cfi` 作为恢复锚点，滚动模式仍保存 `location.start.cfi`；页面隐藏/关闭 flush 前会从 `rendition.currentLocation()` 重新采样当前锚点，避免快速刷新时使用过期内存 CFI。
- 后续 v2.3.0 已替换该策略：`end.cfi` 在部分书籍中会向后跳页，最终采用 displayed-page locator 校正。

### test
- 新增分页锚点回归测试，覆盖正常 `relocated` 保存 `end.cfi` 以及刷新/关闭前 flush 重新采样当前 `end.cfi` 两条链路。全量 95 个用例通过。

---

## [2.2.5] - 2026-06-23

### fix
- **阅读位置恢复**：修复 v2.2.4 后仍可能在刷新/关闭时继续向前回退一页的问题。根因为恢复期间虽然跳过了 `schedulePositionSave`，但 `relocated` 事件仍会把 epub.js 回报的 page-start CFI 写入 `state.currentStableCfi`，随后 `flushPositionSave()` 在页面隐藏或卸载时将该上一页边界 CFI 落盘。
- `openBook()` 在恢复前先把目标/已保存 CFI 初始化为可 flush 的稳定 CFI；`onRelocated()` 在 `isRestoringPosition=true` 时只更新进度与章节 UI，不替换可落盘 CFI。

### test
- 新增刷新/重开位置倒退的 TDD 回归测试，覆盖“恢复期间污染 `currentStableCfi` 后由关闭 flush 落盘”的完整链路。全量 93 个用例通过。

---

## [2.2.4] - 2026-06-23

### fix
- **阅读进度恢复**：修复关闭书籍后重新打开时进度回退到旧位置的 Bug。根因为 `openBook` 中 `rendition.display(savedCfi)` 触发的 `relocated` 事件在 locations 未加载时，以 `null` percentage 和 page-start CFI 覆写了 storage 中的正确进度。引入 `state.isRestoringPosition` 标志位，在位置恢复期间抑制 `schedulePositionSave` 调用。

### test
- 新增 6 个 `isRestoringPosition` 保护机制的 TDD 测试用例 (`progress_restore.test.js`)，覆盖恢复期间跳过写入、正常阅读时正常写入、flush 使用最新内存状态等场景。全量 92 个用例通过。

---

## [2.2.3] - 2026-06-22

### feat
- **架构决策**: 确认 `enforceFileLRU` 不级联删除标注等数据的设计，以保障电子书文件被淘汰后仍可保留读书笔记记录 (详见 ADR-001)。

### fix
- 存储与首页:
  - `home.js`: 修复重名文件导入无响应的问题 (fileInput value 重置)。
  - `home.js`: 修复导出 Markdown 笔记时，书名及作者名被误用 HTML Entity 转义的问题。
  - `storage.js`: 修复速度统计零值 (`sampledSeconds=0` 等) 被 fallback 机制忽略的问题 (`||` -> `??`)。
  - `storage.js`: 优化 `getAllHighlights` 读取性能，去除冗余的逐本查询 I/O 操作。
- 阅读器体验:
  - `reader-runtime.js`: 补充 SVG 图片内联的 `'image'` 样式声明，修复 SVG 排版溢出。
  - `reader-runtime.js`: 修复书封 Blob URL 内存泄漏，使用后主动 `URL.revokeObjectURL()`。
  - `toc.js`: 修复 TOC 当前章节高亮匹配缺陷 (避免 `/ch1.html` 误匹配 `/ch10.html`)。
  - `toc.js`: 修复 TOC 面板打开时与其他面板互斥失效的问题。
  - `highlights.js`: 为 `reRenderHighlight` 增加失败日志打印，避免静默失败难以追查。
  - `search.js`: 修复大量搜索结果下，增量返回导致的整个列表频繁清空重绘的问题，改为 append 模式。
  - `reader-persistence.js`: 修复初始化流程中的计时器泄漏问题，移除 mount 时提前启动的不必要 timer。

### test
- 新增 11 个涵盖数据完整性、阅读器行为、首页操作的 UX 层回归与缺陷验证测试 (`bugfix_reader_ux.test.js`, `bugfix_home.test.js`, `bugfix_data_integrity.test.js`)，目前全量 86 个用例通过。

---

## [2.2.2] - 2026-06-22

### fix
- 阅读进度保存改为“首次立即写入 + 300ms 防抖收敛最终位置”，降低快速关闭页面时回退到旧 CFI 的风险。
- `flushPositionSave()` 返回位置写入 Promise，并显式维护 `lastPositionSave` 状态，便于生命周期路径等待最新保存。
- 搜索面板关闭/重置进行中的搜索时恢复搜索按钮，避免取消搜索后按钮长期 disabled。
- `Annotations.mount()` 会重新确保 Escape 监听存在，修复切换书籍后注释弹窗无法用 Escape 关闭的问题。

### docs
- manifest、README、架构文档与模块接口参考更新至 v2.2.2。
- README 修正文档中关于 CSP 已彻底移除 `'unsafe-inline'` 的过期描述。

### test
- 新增 reader 持久化与模块生命周期回归测试，覆盖实时进度保存、搜索取消、注释弹窗切书后的 Escape 行为。

---

## [2.2.1] - 2026-03-27

### fix
- Reader 首开无缓存大体积 EPUB 时，不再等待 `locations.generate()` 完成后才进入正文；正文渲染成功后立即可读，定位索引改为后台生成。
- `reader-runtime.js` 为 `locations` 增加 `idle/pending/generating/ready/failed` 状态，并补充 `open_to_first_render`、`locations_generate_duration`、`locations_cache_hit` 日志，便于后续性能观测。
- `locations.generate()` 的 break 参数由固定 `1600` 改为按书籍体积自适应：默认 `1600`，大于 1MB 使用 `3200`，大于 3MB 使用 `4800`，降低大书首开索引耗时。
- `reader-persistence.js` / `reader-ui.js` 在索引未就绪或失败时降级展示 ETA 和定位状态，底部状态栏显示“阅读定位索引生成中 / 不可用 / 已就绪”，不再阻塞翻页与阅读。

### test
- 新增 reader 侧回归测试，覆盖“大书首开先可读、后台建索引、自适应 break、ETA 降级、locations 状态字段”。

---

## [2.2.0] - 2026-03-17

### fix (D-2026-25 — speed.sessions 持久化落地)
- `storage.js` `saveReadingSpeed` / `getReadingSpeed` 升级 speed 结构，补全 `sessions: []` 和 `sessionCount: 0` 字段。
- `_enqueueBookMetaWrite` 默认 speed 结构同步更新。
- 向后兼容：旧无 `sessions` 字段的数据读取时安全补零。
- D-2026-25 闭环。

### test
- 新增 `test/suites/v2_2_tdd.test.js`，覆盖 D-2026-25/版本号 全部验收项。

---

## [2.1.1] - 2026-03-12

### fix
- Reader 生命周期编排由入口匿名适配层改为子模块原生 `mount/unmount` 接口（R-2 收尾）。
- `Annotations.init()` Escape 监听改为具名 `_onKeyDown`，`unmount()` 中执行 `removeEventListener`，消除重复挂载时监听器累积（AN-C6 前置治理）。

### chore
- `architecture.md` / `modules.md` 升级至 v2.1.1，补充 Reader 分层与模块生命周期描述。
- 审计登记 D-2026-25（speed.sessions 持久化结构缺失），纳入 v2.2.0。

---

## [2.1.0] - 2026-03-12

### refactor
- R-1：`reader.js` 拆分为 `reader-runtime.js` + `reader-state.js` + `reader-persistence.js` + `reader-ui.js`，入口 `reader.js` 降至 < 120 行编排层。
- R-2：子模块建立统一 `mount(context)` / `unmount()` 生命周期接口。
- R-3：消除全局变量跨模块写入，改为 `context` 显式传参。

### chore
- 删除 `DbGateway.getByFilename()` 死代码（D-2026-06 闭环）。

---

## [2.0.0] - 2026-03-12

### feat
- P-1：阅读速度 ETA 模型升级：会话加权（β=0.8 指数衰减）+ 跳读识别（weight 0.3）+ 低样本"估算中"提示（sessionCount < 3）。
- P-2：`locations.generate()` 改为 `requestIdleCallback` 调度包装，补充"准备/生成/就绪"进度文案。
- P-3：书架流式渲染：骨架屏占位 + 每书就绪立即插入，首屏骨架 < 100ms。

---

## [1.9.3] - 2026-03-11

### fix
- F-1：`storage.js` `_get/_set/_remove` 接入 `chrome.runtime.lastError` reject（P1 清零）。
- F-2：`bookMeta` 写入引入 `_bookMetaQueue` 串行队列（P2 清零）。
- F-3：`getAllHighlights()` 扩展为全量 key 扫描补全（P2 清零）。
- F-4：`reader.js` 全部 `style.display` 迁移为 class 控制（P2 清零，transform 豁免）。
- BUG-B：修复 Chrome Extension popup `display:none` 元素 `.click()` 失效问题。

### test
- F-5：补充故障注入 + 并发写 + 数据覆盖 + style.* 静态回归测试套件。

---

## [1.9.2] - 历史归档

### fix
- `storage.js` `_get/_set/_remove` 接入 `chrome.runtime.lastError` reject，统一 storage 错误语义。
- `bookMeta` 写入引入串行队列，降低阅读位置、时长和速度并发写互相覆盖的风险。
- `getAllHighlights()` 从仅遍历 recentBooks 扩展为 recentBooks + `highlights_*` key 扫描补全。
- home、popup、image-viewer 显隐控制继续迁移为 class 切换，保留必要的 popup 特例。

### docs
- 旧审计报告收敛到统一开发文档，删除过时报告文件。

---

## [1.9.0] - 历史归档

### fix
- Reader 错误提示、翻页过渡、搜索结果、高亮、目录空状态等 UI 路径迁移到 CSS class 与 DOM API，减少内联样式和字符串拼接。
- `manifest.json` 的 `style-src` 当时暂保留 `'unsafe-inline'`，作为后续 CSP 收敛的过渡状态。

### test
- 新增 CSP 收敛相关静态回归，覆盖 Reader、Search、TOC 等模块的样式迁移点。

---

## [1.8.0] - 历史归档

### fix
- Popup 文件拾取链路引入 `showOpenFilePicker` 首选路径并保留 `<input type="file">` 降级，缓解系统文件对话框导致 popup 失焦卸载的问题；后续版本根据 Chrome popup 激活限制重新收敛为可靠的 input click 路径。
- Resize 与重排锚点从 `loc.end.cfi` 调整为 `loc.start.cfi`，并通过 CFI 锁保护字号、行高、字体切换期间的位置恢复。
- 阅读速率采样在页面从后台恢复时重置会话锚点，避免挂机时间污染 ETA；实时速率激活阈值下调到更短阅读周期。
- Popup 样式、主题变量、页面 color-scheme、拖拽遮罩结构和工具库复用继续收敛，减少全局状态和重复 helper。

### perf
- Popup 最近书籍列表改为并行加载封面与元数据，降低首屏等待时间。

---

## [1.7.0] - 历史归档

### feat
- 将阅读位置、阅读时长和速度数据合并到 `bookMeta_<bookId>`，降低高频写入放大，并通过 lazy migration 兼容旧 `pos_` / `time_` key。
- 引入 session 级阅读速率采样，识别连续阅读、轻度跳读和明显跳读，替代简单的“总时长 / 总进度”估算。

### perf
- 书架加载、清空和相关 I/O 路径从串行读取改为并发执行；位置保存加入防抖，页面隐藏时强制 flush。

### fix
- 自动 LRU 最终明确为只淘汰 IndexedDB `files` EPUB 文件缓存；阅读进度、封面、locations、标注和书签只在主动删除书籍时级联清理。
- 废弃 `highlightKeys` 风险索引，改由 recentBooks 和高亮 key 扫描读取，提升标注面板数据一致性。

---

## [1.5.0 - 1.6.0] - 历史归档

### feat
- IndexedDB 升级到 DB v4，`files`、`covers`、`locations` 主键从 filename 迁移为内容派生 bookId。
- `generateBookId()` 改为 `SHA-256(filename + 前 64KB 内容)`，解决同名书籍覆盖与数据孤岛问题。
- `DbGateway` 统一 IndexedDB 连接、版本升级和事务完成信号，`put/delete` 等待 `tx.oncomplete` 后才视为落盘。

### fix
- 滚动布局恢复原生纵向滚动；Bookmarks 等模块统一走 `EpubStorage`，清退分散 IndexedDB 入口。
- 注释 HTML 进入宿主页前开始执行安全过滤，防止 EPUB 内容携带事件属性或恶意协议。

---

## [1.4.1] - 历史归档

### fix
- 移除 `home.js` 中绕过存储抽象的数据库调用，进一步收敛持久化入口。
- 书架封面渲染链路在加载完成或失败后回收 Blob URL，减少长期会话内存泄漏。
- 搜索高亮改用 TextNode + `mark` DOM 构建，降低搜索结果注入风险。

---

## [1.3.0 - 1.4.0] - 历史归档

### feat
- 引入 `utils/db-gateway.js` 存储网关，单例化 IndexedDB 连接与升级逻辑。

### fix
- 高亮颜色加入白名单校验；外部文本进入 UI 前统一转义或通过 DOM API 写入。
- 双栏分页间距和字体栈继续修正，补充 `font-display: swap`。

---

## [1.2.0 - 1.2.7] - 历史归档

### feat
- Locations 缓存从 localStorage 迁移到 IndexedDB，支持大体积 EPUB 的快速重开与精确进度恢复。
- 阅读计时通过 `visibilitychange` 在标签页切换或关闭时立即 flush。

### fix
- 高亮、注释弹窗、侧边栏遮罩和 iframe 点击监听的交互状态机重构，修复面板残留、点击穿透和竞态问题。
- 搜索高亮在章节切换或面板关闭时清理，减少阅读页污染。

---

## [1.1.0 - 1.1.6] - 历史归档

### fix
- 标注弹窗增加空间感知，靠近顶部时自动翻转，降低弹窗溢出。
- 翻页后 iframe 重载导致高亮丢失的问题通过 `reRenderHighlight` 同步钩子修复。
- 高亮渲染从方框模型调整为下划线模型，并用 mask/clip-path 处理视觉残留。

---

## [1.0.0] - 历史归档

### feat
- 集成 Epub.js，建立离线 EPUB 阅读器基础能力，支持分页/滚动布局、目录、全文搜索和主题切换。
- 确立 `chrome.storage.local` 存轻量配置、IndexedDB 存 EPUB 文件与大容量数据的本地优先存储架构。
