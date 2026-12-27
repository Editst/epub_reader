# AGENTS.md

Chrome MV3 原生 EPUB 阅读器扩展。无构建、无打包、无框架；直接加载 `src/` 作为 unpacked extension，HTML `<script>` 同步顺序即依赖边界。

## 1. 测试与仓库纪律

```bash
node test/run_tests.js                                          # 全量单元测试
node --test-name-pattern="ReaderPersistence" test/run_tests.js  # 按名称过滤
node test/e2e/run_e2e.js                                        # 真实 Chrome CDP E2E 回归
node test/bench/run_bench.js --assert-budgets                   # 静态指标、空 catch 与微基准预算门禁
```

- 基于 Node.js 原生 `node:test`；无 lint / typecheck / CI，正确性依赖测试与人工审查。
- 触碰 storage / IndexedDB 的用例必调 `resetAll()`；浏览器模块用 `test/helpers/browser_env.js` 的 `loadWindowScript()` 加载。
- 遵循 YAGNI / DRY；禁止 `TODO` 与占位函数；本地脚本禁止追加 `?v=` 查询串（重载扩展自动刷新资源）。

## 2. 架构分层与加载顺序（`reader.html`）

1. **工具、净化与存储**：`utils/utils.js` → `engine/epub-sanitizer.js` → `engine/epub-zip.js` → `utils/storage.js`
2. **原生引擎**：`engine/epub-anchor.js` → `engine/epub-book.js` → `engine/epub-renderer.js`
3. **功能模块**（仅依赖 `EpubStorage` / `EpubAnchor`，互不依赖）：`image-viewer.js` → `annotations.js` → `toc.js` → `search.js` → `bookmarks.js` → `highlights.js`
4. **Reader 三层**：`reader-ui.js` → `reader-persistence.js` → `reader-runtime.js`
5. **入口编排**：`reader.js`（仅生命周期装配与 `FeatureHooks` 单向 DI，不含业务逻辑，< 160 行）

模块规范：统一暴露为 `window.XXX`，IIFE 封装，`init()` 按 document 幂等；新增功能模块须同步 `reader.html` 加载顺序与 `reader.js` wiring。

### Reader 三层约束

- **`reader-runtime.js`**（状态容器 `createReaderState()` 含单一真源 `state.phase` FSM 及只读派生 `isBookLoaded`/`isLayoutStable`、引擎生命周期、`openBook()`、导航与布局切换）：统一 `navLock + navQueue` 串行护栏（`coalesce: true` 跳转在 `state.isResizing` 期自动等待单飞 `state.resizePromise` 屏障防抢跑；队列早退必释 `navLock`；跨模块路径/目录/导航纯函数统一复用 `Utils.*`）；统一 `reconcileOnVisible()` 收口 `visibilitychange(visible)` 与 `pageshow(persisted)`（单次 `Promise.all([getBookMeta, getPreferences])` 顺序执行删书校验→偏好→远端位置→恢复计时）；`openBook()` 队列串行且失败事务式回滚；通过 `getBookOpenBundle()` / `recordBookOpened()` 合并开书事务并向 `Highlights` / `Bookmarks` 同步水合初始数据，延迟封面提取至首绘后并经 `Utils.compressCoverBlob` 压缩大图为 WebP 缩略图；`cancelPendingLoad()` 使迟到加载失效；`appliedLayout` 记录实际生效布局用于回滚。
- **`reader-persistence.js`**（位置 / 时长 / 速度持久化）：严禁持有 DOM 引用，一律委托 `ui.*`；`onRelocated` 500ms 尾沿防抖 + 30s 定期刷盘（仅在位置实际变化时携带 `pos`）；位置写入携带 `observedAt` 与 `bookEpoch`；计时采用事件驱动 `_activeSince` 差值结算 + 10s 低频检查（仅可见且聚焦时累计，失焦/隐藏停表并按 `_lastActivityAt` 结算保护失焦前活跃秒数，经 `navigator.locks` 单 Leader 锁防双标签重复计时），滚动模式聚合短于 3s 的分步滑动作持续窗口结算；退出 / 休眠 / 切书统一走 `flushSessionBundle(bookId, bundle)` 单事务原子刷盘，并辅以按书分键 `epub_pf_<flushToken>` 的不可变 `savePendingFlushSync` / `replayPendingFlushes`（`flushToken` 幂等）同步关页兜底；`visibilitychange(visible)` 自动校对跨端较新 `pos`（避让本地更新中 `pendingPos` 并开启 `isRestoringPosition` 保护）。
- **`reader-ui.js`**（唯一 DOM 操作入口）：集中管理面板互斥与共享遮罩（全局点击监听首行 `hasAnyPanelOpen()` O(1) 短路与单次 `closest()`）；显隐一律用 CSS class（`is-hidden` / `is-visible`，右侧抽屉复用 `.drawer-panel-right` GPU `transform: translateX`，浮窗复用 `.floating-popover`）；字号/行距滑块 `input` 立即视觉更新 + 200ms 防抖同步重排（透传 `{ turnType: 'reflow' }`），`change` 立即 flush 并持久化；布局切换 / 切书 / 渲染器销毁前必调 `cancelReflow()` 清理防抖并释放 `resizePromise`；收口全部键盘快捷键（含 `!e.repeat`）与外层/内层滚轮处理；`custom` 主题按背景亮度自动派生深/浅宿主栏变量。

## 3. 存储架构（`EpubStorage` / IndexedDB v7）

- **唯一入口**：业务代码严禁直接调用 `indexedDB`（扩展仅保留 `"unlimitedStorage"` 权限，不再申请 `"storage"`）；备份导出/恢复逻辑内置于 `src/utils/storage.js`（零外部 Monkey-Patch）。
- **分区（`EpubReaderDB`, v7）**：
  - `kv`（key 主键）：`preferences`（v7 `onupgradeneeded` 补齐 `books.by_contentHash`、移除冗余 `highlights.by_timestamp` 并自动清理历史 `locations` 表与旧版迁移/备份键）。
  - `books`（id 主键）：元数据、`hasFile`、`fileTs`、`epoch`、`pos`（`anchor` / `percentage` / `observedAt`）、`time`、`speed`。
  - `highlights`（`[bookId, id]`）、`bookmarks`（`[bookId, id]`）、`covers`（`bookId`）、`files`（`bookId`，入库前由 `importBookFile` 统一归一化为 `Blob`，书架与 LRU 严禁扫描此表）。
- **并发与不变量**：
  - `getShelfSnapshot` / `getBookOpenBundle` / `getBookMeta` 读前自动经 `_ensurePendingFlushesReplayed()` 合流回放关页挂起数据（不在 `connect()` 内等待，防止与 `flushSessionBundle` 循环死锁）。
  - 存储层依靠 IDB 多表 `readwrite` 事务天然串行，不用常驻 Web Locks 或 `deletedBook_` 墓碑（仅 `ReaderPersistence` 计时器使用 `navigator.locks` 单 Leader 锁）；跨页经 `BroadcastChannel('epub-reader-sync')` 同步，`visibilitychange` 切回可见时直查 IDB 校对偏好与当前书。
  - Book ID 为 `SHA-256(filename + 首 64KB)`，并辅以 `contentHash`（`fileSize + 首尾 64KB` SHA-256，查重与写入同在 `[files, books]` 事务内防 TOCTOU）实现重命名重导跨文件名去重，全程经 `Blob.slice()` 避免整文件读入内存。
  - `epoch` 隔离删后重导并发写（LRU 淘汰重导保留旧 `epoch`）；位置写入优先比较 `pos.observedAt`（缺省回退 `timestamp`）；`recordBookOpened` 单事务补齐 `title` / `author` / `writingMode`。
  - `updateHighlights` 用浅拷贝 Copy-on-Write，mutator 返回 `false` 取消写入；单条高亮/书签读写直走 O(1) `putHighlight` / `deleteHighlight` / `putBookmark` / `deleteBookmark`。
  - `enforceFileLRU` 默认采用 512 MB 字节预算模式（`minCount: 10, maxCount: 200`），按 `max(fileTs, lastOpened)` 淘汰 `files` 并置 `hasFile = false`（零扫描 `files` 大表）；`removeBook()` 单事务原子清空 6 张表；IDB 连接遇 `versionchange` / `close` 自动失效并指数退避重连。

## 4. 原生引擎与位置恢复

- **权威坐标**：以渲染 DOM `TreeWalker(SHOW_TEXT)` 为唯一坐标；位置/书签 `"p:s:o"`，高亮/笔记 `"r:s:o:e"` 配 W3C `prefix`/`text`/`suffix`（各 ≤ 32 字）失配自愈；历史 `.cfi` 字段兼容严格收敛于 `EpubStorage` 读/导入边界，写路径停止 `.cfi` 双写，运行态模块一律只认 `id` / `anchor`。
- **沙箱渲染（`EpubRenderer`）**：按书隔离创建的 `sandbox="allow-same-origin"`（禁 `allow-scripts`）`<iframe>`（`destroy()` 彻底移除）；书内 CSS 通过 `@layer reader-defaults, epub-author` 隔离（默认媒体宽高比约束入基准层保护行内小图，横排流式书支持 `readingWidth` `640/760/920px` 居中与双栏 `680px` 上限及 CJK 排版细节，浅色主题保留作者语义块底色；作者 CSS 由 `EpubSanitizer.compileAuthorCss(..., { resolveUrl, emitBothRoots: true })` 真单遍词法预编译并在 `EpubBook` 缓存分页 `.epub-chapter` / 滚动 `:scope` 双根折叠映射、提层 `@namespace`/`@font-face`/`@keyframes`，同样式跨章凭 `cssSignature` 跳过 `replaceSync`）；渲染前主动剥离书内 CSS/DOM 所有远程子资源（`http:`/`https:`/`ftp:`/`//`），仅放行 `<a href>` 点击外跳；`EpubZip` 对 `Blob` 源 `STORED` 条目零拷贝 `slice` 直通、DEFLATE 条目经 `readBlobWithHead` 首块零拷贝嗅探、文本解码遵循 BOM→UTF-8→声明编码→GB18030 优先级与 24 MB 限流；`EpubBook` 经 `probeImageDimensions`（64B/4KB 二进制头嗅探）自动为 `<img>` 注入固有 `width`/`height` 与 `decoding="async"` 实现 0ms 直排（仅未知尺寸图片保留短超时兜底），内置 16 MB 章节纯文本 LRU 并提供分页空闲期 `s±1` `prefetchChapterLight`（仅预热 HTML+CSS 文本、零图片 Blob URL 分配）；`EpubAnchor.capturePageStart` 采用纯 `O(log N)` 二分精确定位；6 桶 `CSS.highlights` 按章 `Map` O(1) 索引渲染高亮与搜索；支持一维 `AxisAdapter`、同一次布局只读测量消除 `has-odd-tail` 双重强制回流、章节级 `entry.tocFragments` 偏移缓存与 `usedBlobUrls` 精准回收、`isAtChapterStart()` O(1) 判定、`EpubRenderer.on` / `EpubStorage.subscribeSync` 原生 `AbortSignal` 退订、5 路并发章节解压、16 MB 窗口化 Blob URL LRU 及分页与 1~3 章滚动滑动窗口就地切换（含滑窗章首 `offset=0` 精确落位）；`vertical-rl` 竖排分页锁定 `#epub-stage` 整数像素宽高消除分数 DPI 累积漂移。
- **恢复与重排**：`openBook()` 恢复期间 `state.isRestoringPosition = true`，中间 `relocated` 不写 storage；切书与失败回滚重置标志并调 `destroy()` 释放章节 Blob URL；resize / 字号 / 行距 / 字体变更同步重排并携带 `{ turnType: 'reflow' }`，完成后恢复原锚点且不污染测速。

## 5. 功能模块防回归约束

- **`annotations.js`**：跨章 DOM LRU 上限 5（`_FOOTNOTE_SECTION_CACHE_LIMIT`）；`_targetIdIndex` 缓存映射；完整保留 24 条脚注启发式（含 `body[name="notes"/"comments"]`、`<dd>`/`<dt>`/`<figure>`/`<figcaption>`）；点击态经 `tryHandleLinkClick` O(depth) 实时判定与 `_lookupSeq` 竞态防覆写（零渲染期全量扫描），路径统一委托 `book.resolveHref`；Method 4 在 `book.getSectionRawHtml` 预筛唯一章节（含 24 章 / 180ms 预算上限）后再单章 `DOMParser`；弹窗经 `<template>` DOM 级回链清理（同步清理跨文件 `isBackLink`）与 `EpubSanitizer.sanitizeSubtree(root, 'footnote')`（`'chapter'` / `'footnote'` 双档位单一安全边界，支持 `<template>.content` 递归与命名空间 `localName` 封禁，清洗器缺失时 fail-closed 降级纯文本）直接挂载 DocumentFragment 入原生 `<dialog>`。
- **`search.js`**：`_SEARCH_MAX_RESULTS = 1000`（每章按余量裁剪）、`_SEARCH_TIME_BUDGET_MS = 5` 帧让步（优先 `scheduler.yield()`，回退 `setTimeout(0)`）、`_SEARCH_CONCURRENCY = 4` 并发滑动窗口预解压；通过 `book.getSectionPlainText(s)` 逐章按序流式扫描，使用空白折叠 Unicode 正则 (`/giu`) 直接定位，配合 `EpubAnchor.findNthOccurrence`、`Utils.delegate` 事件委托及浮动命中导航条 `#search-nav-bar`（`F3` / `Shift+F3`）。
- **`highlights.js`**：6 桶 `CSS.highlights`；仅显式 `color === 'transparent'` 视为纯笔记，非法或缺失颜色回退默认可见色；单串行写队列（`_writeQueue`）保障并发改色/笔记/删除/自愈/同步重载 FIFO 落盘，支持 `initialHighlights` 零 IDB 读水合及 O(1) `putHighlight` / `deleteHighlight` / `replaceHighlightId` 写入；多行选区浮窗按首末行整体包络并 `fixed` 扣除 40px 底栏高度；删除含笔记高亮弹出确认防误删。
- **`bookmarks.js` / `toc.js`**：UI 更新委托 `panelController`；书签精确 `anchor` 优先（支持 `initialBookmarks` 零 IDB 读水合、单串行 `_writeQueue` 与 O(1) `putBookmark` / `deleteBookmark`），优先按当前页 `[pageStart, pageEnd]` 匹配并回退同章 `±60` 字符邻近匹配（仅无坐标旧书签回退同章 ±0.5%）；跳转统一走注入的 `navigate` / `Utils.safeNavigate`（禁止反向引用 `ReaderRuntime`）。
- **`image-viewer.js`**：平移时临时关 CSS transition；按 `pointerId` 锁定拖拽；乘法缩放范围 `0.2`~`8`；SVG `<image>` 相对 href 按文档 `baseURI` 归一化；pointer capture 由实例字段托管并在停止拖拽时释放。
- **`home.js`**：启动自动执行 `replayPendingFlushes()`；选择与拖放统一走 `importEpubFiles()`，反馈统一经非阻塞 `Utils.showToast`（零 `alert()`），备份恢复默认 `mode: 'merge'`（支持 `contentHash` 跨文件名归并并合并速度窗口）；复用全局 `themes.css` 设计系统（`.home-preload` 消闪烁）；支持书卡键盘 `Enter`/`Space` 打开与按广播消息定位 `[data-book-id]` 单卡就地更新（零重建书架 DOM 或清空标注缓存）；标注内存缓存筛选排序，删除带并发锁并直走 O(1) `deleteHighlight`；导出遍历 `getAllHighlights()` 全量并按 `lastOpened` 降序排列。
- **`popup.js`**：外链 `../styles/themes.css` + `popup.css`（零内联样式表）；经 `Utils.resolveHomeTheme` 同步 `homeTheme` 浅/深色主题并支持 `.recent-item` 的 `Enter`/`Space` 键盘打开；前 6 本首屏加载封面、其余经 `Utils.createLazyCoverObserver` 懒加载，提示统一走 `Utils.showToast`（零 `alert()`）；点击已淘汰书籍引导至 `home/home.html`；系统文件框触发 popup 失焦销毁（close-on-deactivate），“打开文件”统一跳转 `reader/reader.html` 发起，禁止在 popup 内处理文件流。

## 6. 安全与资源清理

- 外部与书籍内容进 DOM 优先 `textContent` 或 DOM 属性；`Utils.escapeHtml` 仅用于元素正文，禁用于带引号的 HTML 属性。
- 颜色进 inline style / CSS 变量前必经 `Utils.sanitizeColor`（仅 3/4/6/8 位 hex 或 `transparent`）；外观偏好走白名单，字号限 12~32，行距限 1.2~3.0。
- Blob URL 经 `Utils.releaseElementCoverUrl(el)` 或显式 `URL.revokeObjectURL()` 释放；具名监听器仅在 `init()` / `mount()` 注册并在 `unmount()` 清理；定时器持有引用并在销毁时 clear；所有异步 Promise 与 DB 报错日志须附模块标签。

## 7. 发版联动与文档边界

修改版本号同步更新 6 处：`src/manifest.json`（`version`）、`test/suites/system/sys_manifest.test.js`（版本断言）、`README.md`（badge）、`docs/architecture.md`（版本头）、`docs/ROADMAP.md`（版本头）、`CHANGELOG.md`（Keep a Changelog 格式）。

按需查阅文档：
- `docs/architecture.md`：架构图、模块接口契约与机制细节
- `docs/ROADMAP.md`：未来规划与活跃技术债
- `CHANGELOG.md`：唯一历史演进记录
- `README.md`：面向用户的安装与功能说明