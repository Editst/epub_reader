# AGENTS.md

Chrome MV3 原生 EPUB 阅读器扩展。无构建、无打包、无框架；直接加载 `src/` 作为 unpacked extension，HTML 按 `<script>` 顺序同步加载，加载顺序即依赖边界。

## 1. 协作原则

- 中文回复，简明扼要；遵循 YAGNI / DRY，杜绝面向未来的过度设计。
- 禁止 `TODO`、占位函数、空 `catch` 块；改动前先定位根因，禁止表面掩盖式修复。
- 破坏性变更或需求模糊时先确认方案，再动手实现。
- 本地脚本不追加 `?v=` 等查询串；Chrome 扩展重新加载会刷新资源。

## 2. 测试

```bash
node test/run_tests.js                                          # 全量测试
node --test-name-pattern="ReaderPersistence" test/run_tests.js  # 按名称过滤
```

- 测试基于 Node.js 原生 `node:test`。
- 触碰 storage / IndexedDB 的用例必须调用 `resetAll()`。
- 加载浏览器式模块用 `test/helpers/browser_env.js` 的 `loadWindowScript()`。
- 无 lint / typecheck / CI，正确性由测试和人工审查保证。

## 3. 架构分层与加载顺序（`reader.html`）

1. **工具与存储层**：`utils/utils.js` → `utils/legacy-migration.js`（v3.0.0 保留作一次性旧数据升级与安全网）→ `utils/storage.js`
2. **零依赖原生引擎**：`engine/epub-zip.js` → `engine/epub-anchor.js` → `engine/epub-book.js` → `engine/epub-renderer.js`
3. **功能模块**（依赖 `EpubStorage` / `EpubAnchor`，互不依赖）：`image-viewer.js` → `annotations.js` → `toc.js` → `search.js` → `bookmarks.js` → `highlights.js`
4. **Reader 三层**：`reader-ui.js` → `reader-persistence.js` → `reader-runtime.js`
5. **入口编排层**：`reader.js`（仅生命周期装配与依赖注入，不含业务逻辑，< 120 行）

### 三层职责

| 层                      | 职责                                                                                                       | 关键约束                                                                                                                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reader-runtime.js`     | 状态容器 `createReaderState()`、跨模块纯函数（`safeNavigate`、`isTocHrefMatch` 等）、原生引擎生命周期、`openBook()`、导航、布局切换 | 统一 `navLock + navQueue` 串行护栏；`openBook()` 队列串行且失败事务式回滚；并行预检 `migrateAnchorsIfNeeded` / 偏好 / 元数据与 `EpubBook.open`，延迟封面提取至首绘后；`cancelPendingLoad()` 使迟到加载失效；`appliedLayout` 记录实际生效布局用于失败回滚 |
| `reader-persistence.js` | 阅读位置 / 时长 / 速度持久化                                                                               | 不持有 DOM 引用，一律通过 `ui.*` 委托；`onRelocated` 真 500 ms 尾沿防抖 + 每 30 s 定期刷盘；位置写入携带 `observedAt` 与 `bookEpoch`；阅读计时仅在页面可见且聚焦时累计；退出/休眠/切书统一走 `flushSessionBundle(bookId, bundle)` 单事务原子刷盘 |
| `reader-ui.js`          | 唯一 DOM 操作入口                                                                                          | 面板互斥与共享遮罩集中管理；显隐一律用 CSS class（`is-hidden`/`is-visible`），例外仅限图片 transform 与弹窗动态定位；字号/行距滑块 `input` 立即视觉更新 + 200ms 防抖重排，`change` 立即 flush 并持久化                    |

`ReaderUi` 的重排锁由 `_reflowOwner` 唯一持有，旧回调不得释放新锁；`cancelReflow()` 在布局切换、切书、渲染器销毁前主动取消在途重排。

新增功能模块必须同步 `reader.html` 加载顺序与 `reader.js` 的 lifecycle wiring；模块统一暴露为 `window.XXX`，IIFE 封装，`init()` 按 document 幂等。

## 4. 存储架构（`EpubStorage` / IndexedDB v5）

- **唯一入口**：所有持久化必须经 `EpubStorage`；禁止业务代码直接调用 `chrome.storage.local` 或 `indexedDB`。
- **分区（单一 `EpubReaderDB`, version = 5）**：
  - `kv`（key 主键）：`preferences`、`migrated_v5`、`migrated_anchor_v1`、`backup_v4_snapshot`、`backup_anchor_v1_snapshot`。
  - `books`（id 主键，`by_lastOpened` 索引）：元数据、`hasFile`、`fileTs`、`epoch`、`pos`（`anchor` / `cfi` / `percentage` / `observedAt`）、`time`、`speed`。
  - `highlights`（`[bookId, id]` 主键）、`bookmarks`（`[bookId, id]` 主键）、`covers`（`bookId` 主键）、`files`（`bookId` 主键，仅存 EPUB 二进制 Blob，书架与 LRU 永不扫描此表）。
  - 兼容留存：`chrome.storage.local` 的 v2.6.x 旧键在 v3.0.0 保留一版作回退安全网，由 `LegacyMigration` 一次性迁移。
- **并发与隔离**：
  - 依靠 IndexedDB 多表 `readwrite` 事务天然串行，不使用常驻 Web Locks 或 `deletedBook_` 墓碑；跨标签页变更通过 `BroadcastChannel('epub-reader-sync')` 同步，`visibilitychange -> visible` 直查 IDB 校对偏好与当前书。
  - `epoch` 隔离删后重导并发写（LRU 淘汰后重导保留旧 `epoch`）；`savePosition` / `flushSessionBundle` 优先比较已存 `pos.observedAt`（缺省回退 `timestamp`）；`saveBookIdentity` 仅补 `title`/`author`。
  - `updateHighlights` / `updateBookmarks` 用浅拷贝 Copy-on-Write，mutator 返回 `false` 取消写入。
- **Book ID**：`SHA-256(filename + 首 64KB 内容)`，通过 `Blob.slice()` 避免整文件读入内存。
- **LRU 与删除**：`enforceFileLRU(10)` 只从 `books` 元数据按 `fileTs` 淘汰超出上限的 `files` 二进制并置 `hasFile = false`；`removeBook()` 单事务原子清空 6 张表；同 IDB 连接在 `versionchange` / `close` 时自动失效并按指数退避冷却重连。

## 5. 原生引擎与位置恢复约束

- **权威坐标**：以渲染后 DOM `TreeWalker(SHOW_TEXT)` 为唯一权威坐标，位置锚点 `"p:s:o"`，书签 `"p:s:o"`，高亮/笔记 `"r:s:o:e"` 辅以 W3C `prefix`/`text`/`suffix`（各 ≤ 32 字）失配自愈。
- **沙箱渲染 (`EpubRenderer`)**：单持久化 `sandbox="allow-same-origin"`（禁 `allow-scripts`）`<iframe>`，书内 CSS 包裹在 `@layer epub-author`，6 桶 `CSS.highlights` 渲染高亮与搜索命中，支持分页与 1–3 章滚动滑动窗口就地切换。
- `openBook()` 恢复期间 `state.isRestoringPosition = true`，中间 `relocated` 不写 storage；切书与失败回滚重置保护标志并调用 `destroy()` 全量释放章节 Blob URL。
- 窗口 resize / 字号 / 行距 / 字体变更共享 reflow 代次与保护锁（`isResizing`），完成后恢复变化前捕获的锚点。

## 6. 功能模块要点

- **`annotations.js`**：跨章节 DOM 缓存 `_FOOTNOTE_SECTION_CACHE_LIMIT = 5`（LRU）；`_targetIdIndex` 缓存 targetId→section；完整保留 24 条脚注启发式（含 `body[name="notes"/"comments"]`、`<dd>`/`<dt>`/`<figure>`/`<figcaption>`）；Method 4 在 `book.getSectionRawHtml` 原始 HTML 上预筛唯一章节后再单章 `DOMParser` 解析；弹窗内容经 `<template>` 逐属性清洗后放入原生 `<dialog>`。
- **`search.js`**：`_SEARCH_MAX_RESULTS = 1000`（每章按剩余额度裁剪）；`_SEARCH_TIME_BUDGET_MS = 16` 帧预算让步；复用 `book.ensureMetricsAndCorpus()` 纯文本快路径与 `EpubAnchor.findNthOccurrence` 定位及高亮。
- **`highlights.js`**：基于 `CSS.highlights` 6 桶染色；仅显式 `color === 'transparent'` 视为纯笔记，非法/缺失颜色回退默认可见色。
- **`bookmarks.js`** / **`toc.js`**：UI 状态更新统一委托 `panelController`；书签匹配精确 `anchor` (`p:s:o`) 优先，同章节 + 进度 ±0.5% 容差兜底；跳转统一走 `ReaderRuntime.safeNavigate`。
- **`image-viewer.js`**：拖拽平移时临时关闭 CSS transition；缩放范围 `ZOOM_MIN_SCALE=0.2` ~ `ZOOM_MAX_SCALE=8`；SVG `<image>` 相对 href 按文档 `baseURI` 归一化。
- **`home.js`**：支持全局拖放导入；文件选择与拖放统一走 `importEpubFiles()`，导入/删除/清空/书架加载失败均提供可见反馈；单本卡片封面/元数据读取失败只局部降级，不影响整轮流式渲染（`card` 变量需在 `try` 外声明防 TDZ）；标注管理走内存缓存筛选/排序，书名通过 `getBookMetaBatch()` 补齐 recentBooks 之外的书籍；笔记导出遍历 `getAllHighlights()` 全量字典，无 20 本上限截断。
- **`popup.js`**：内联 `<style>`；Action popup 浮窗在原生系统文件框弹出时会失焦并被 Chrome 自动销毁（close-on-deactivate），故“打开文件”直接导航至 `reader/reader.html` 欢迎页发起文件选择，不在瞬态 popup 内部处理文件流。

## 7. 安全与防御性编程

- 用户/书籍内容进 DOM 优先 `textContent` 或 DOM 属性；`Utils.escapeHtml` 仅用于元素正文上下文，不用于带引号的 HTML 属性。
- 颜色进入 inline style/CSS 自定义属性前必须经 `Utils.sanitizeColor` 归一化（仅接受 3/4/6/8 位 hex 或 `transparent`）。
- 外观偏好（主题/布局/分栏/字体）走白名单；字号限制 12–32，行距限制 1.2–3.0。
- Blob URL 用后经 `Utils.releaseElementCoverUrl(el)` 或显式 `URL.revokeObjectURL()` 释放；具名监听器只在 `init()`/`mount()` 注册一次，`unmount()` 完整清理；定时器持有引用并在销毁时 clear。
- 所有异步 Promise 与 DB 调用必须带上下文捕获异常，日志附带模块标签，严禁空 `catch`。

## 8. 发布规范

修改版本号时同步更新 4 处：

1. `src/manifest.json`（`version`）
2. `test/suites/system/sys_manifest.test.js`（版本断言）
3. `README.md`（badge 与正文）
4. `CHANGELOG.md`（新版本条目，Keep a Changelog 格式）

文档职责划分：

| 文档                   | 内容                           |
| ---------------------- | ------------------------------ |
| `CHANGELOG.md`         | 唯一历史演进记录               |
| `docs/architecture.md` | 架构图、模块接口契约、机制细节 |
| `docs/ROADMAP.md`      | 未来规划与活跃技术债           |
| `README.md`            | 面向用户的入口、安装、功能介绍 |
| `AGENTS.md`（本文档）  | 面向协作者/Agent 的规则与约束  |