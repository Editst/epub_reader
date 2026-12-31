# EPUB Reader — 模块与架构参考

版本：v3.11.0

更新：2026-12-31

本文档包含项目系统架构、核心数据模型、模块接口契约与关键调度约束。

---

## 1. 系统架构与交互流

### 1.1 宏观架构图

```mermaid
flowchart TB
    subgraph UI_LAYER["1. UI 入口层 (Extension Pages)"]
        POPUP["Popup 快速入口<br/>(popup.html / popup.css / popup.js)"]
        HOME["Home 主书架与标注<br/>(home.html / home.js)"]
        READER_SHELL["Reader 容器骨架<br/>(reader.html)"]
    end

    subgraph READER_CORE["2. 阅读器三层架构 (Reader Architecture)"]
        ORCHESTRATOR["主装配控制器<br/>(reader.js)"]
        
        subgraph READER_MODULES["分层核心模块"]
            UI["ReaderUi (DOM & Controls)<br/>• 视图渲染、原生 dialog 与面板互斥<br/>• 滑块防抖同步排版重排与 flushReflowBeforeNav<br/>• 视口 Resize 锚点保护"]
            RUNTIME["ReaderRuntime (State & Engine Lifecycle)<br/>• 状态容器、导航纯函数与统一 navLock<br/>• EpubBook / EpubRenderer 生命周期与取消守卫<br/>• ?bookId= 单事务冷启动、reconcileOnVisible / BackupReplace"]
            PERSISTENCE["ReaderPersistence (Strategy)<br/>• 位置 / 时长 / 滑窗测速写策略（私有 timers）<br/>• 500 ms 尾沿防抖与焦点+可见性单活计时<br/>• flushSessionBundle 原子刷盘与纯同步 pagehide WAL"]
        end
    end

    subgraph FEATURES["3. 功能子模块 (Feature Modules - Lifecycle Mounted)"]
        TOC_M["TOC<br/>目录导航"]
        BM_M["Bookmarks<br/>书签管理"]
        HL_M["Highlights<br/>CSS.highlights 与笔记"]
        SEARCH_M["Search<br/>帧预算全文搜索"]
        IMG_M["ImageViewer<br/>图片缩放查看器"]
        ANNO_M["Annotations<br/>内联注释 / 脚注拦截"]
    end

    subgraph ENGINE["4. 零依赖原生引擎与沙箱 (Native EPUB Engine)"]
        EPUB_SAN["EpubSanitizer (epub-sanitizer.js)<br/>(HTML/SVG 双档位清洗 + @scope 单根词法预编译 + CSS 转义解码)"]
        EPUB_ZIP["EpubZip + EpubBook<br/>(STORED 零拷贝 / 三段式 @import / EXIF 方向探测 / cssRevision & activeBuilds)"]
        EPUB_ANCHOR["EpubAnchor<br/>(DOM 权威文本偏移 p:s:o / r:s:o:e + 纯 O(log N) 二分 + W3C 自愈)"]
        EPUB_REND["EpubRenderer & Sandboxed iframe<br/>(按书隔离 iframe + srcdoc 严格 CSP / @layer + @scope 单根 / 按章高亮 Map)"]
    end

    subgraph FACADE["5. 存储门面与工具层 (Storage & Utils Facade)"]
        UTILS["Utils (utils.js)<br/>三段分区：纯算法与规范色板/串行队列 / 滑窗测速与 ETA / DOM 与界面辅助"]
        STORAGE["EpubStorage (storage.js)<br/>• 统一持久化门面 (IndexedDB v7，全部 readonly 断连自愈，内置备份合并)<br/>• BroadcastChannel 跨标签同步与按书分键关页 WAL<br/>• epoch 删后重导隔离"]
    end

    subgraph PHYSICAL_STORAGE["6. 物理存储介质 (Physical Storage Media)"]
        IDB[("IndexedDB: EpubReaderDB (v7)<br/>• kv (preferences)<br/>• books (元数据 / contentHash / fileSize / pos / time / speed / epoch)<br/>• highlights (主键 [bookId, id])<br/>• bookmarks (主键 [bookId, id])<br/>• covers (封面 Blob)<br/>• files (EPUB 二进制原文件 Blob)")]
    end

    %% 连接关系
    POPUP -->|读写偏好 / 卡片列表| STORAGE
    HOME -->|单事务书架 / 标注分页 / 导入导出| STORAGE
    READER_SHELL --> ORCHESTRATOR

    ORCHESTRATOR --> UI
    ORCHESTRATOR --> RUNTIME
    ORCHESTRATOR --> PERSISTENCE
    ORCHESTRATOR --> FEATURES

    UI <-->|交互代理 / 状态更新| RUNTIME
    PERSISTENCE -->|DOM 更新委托| UI
    RUNTIME --> EPUB_ZIP
    RUNTIME --> EPUB_ANCHOR
    RUNTIME --> EPUB_REND

    FEATURES <-->|renderer 事件 / 选区与高亮| EPUB_REND
    FEATURES -->|数据读写| STORAGE
    ORCHESTRATOR -->|FeatureHooks / navigate DI| FEATURES

    PERSISTENCE -->|原子写入 / 聚合刷盘| STORAGE
    RUNTIME -->|文件读写| STORAGE
    UI -->|偏好保存| STORAGE

    STORAGE --> UTILS
    STORAGE -->|IDB 多表串行事务| IDB
```

### 1.2 页面间通信与数据流向契约

| 交互路径 | 通信方式 | 并发控制机制 | 异常降级策略 |
|---|---|---|---|
| **页面跳转路由** | URL 查询参数（`?bookId=<id>`、`?target=<anchor>`） | 无状态跳转 | 参数缺失或非法回退欢迎屏 |
| **偏好设置同步** | IDB v7 `kv.preferences` + `BroadcastChannel('epub-reader-sync')` + `visibilitychange` 校对 | IDB 单表事务串行隔离 | 读取失败使用内置默认配置 |
| **最近书籍管理** | IDB v7 `books` + `getShelfSnapshot()` | IDB 事务串行隔离 + `epoch` 校验 | 单本损坏局部降级过滤 |
| **阅读进度与统计** | `flushSessionBundle` 单事务原子写入 IDB `books` | `expectedEpoch` + `observedAt` 条件写 | 增量暂存，下次重试累加 |
| **文件导入与存储** | File Blob 切片哈希 → IDB `files` + `books` 同事务提交 | `epoch` 保留未读新书 `fileTs` + LRU 隔离执行 | 导入失败事务回滚并清理半写入状态 |
| **删除与防重写回流** | `removeBook` 单事务原子清空 6 表 + `BroadcastChannel` 广播 | 新导生成新 `epoch`，旧标签写入因 `epoch` 不匹配静默拦截 | `files` 仅受 LRU 淘汰，保留进度与标注 |

---

## 2. 核心数据模型 (TypeScript 类型定义)

### 2.1 偏好与基础元数据

```typescript
/** 偏好设置 */
interface Preferences {
  theme: 'light' | 'dark' | 'sepia' | 'green' | 'custom';
  homeTheme: 'light' | 'dark' | null;
  fontSize: number;          // 取值范围 12 - 32，默认 18
  fontFamily: string;        // 字体族白名单，空字符串代表默认宋体/明体
  lineHeight: number;        // 取值范围 1.2 - 3.0，默认 1.8
  paragraphIndent: boolean;  // 首行缩进，默认 true
  readingWidth: 'narrow' | 'medium' | 'wide'; // 桌面行宽档位（单栏 640/760/920px，双栏 460/560/660px），默认 'medium'
  spread: 'auto' | 'none';   // 分栏策略，默认 'auto'
  layout: 'paginated' | 'scrolled'; // 布局模式，默认 'paginated'
  customBg: string;          // 6 位 HEX 颜色值，默认 '#ffffff'
  customText: string;        // 6 位 HEX 颜色值，默认 '#333333'
  homeView: 'grid' | 'list'; // 书架视图形态，默认 'grid'
}

/** 书架列表条目 (books store 记录投影) */
interface RecentBook {
  id: string;                // 'book_<32位十六进制哈希>'
  title: string;             // 书籍名称
  author: string;            // 作者名称
  filename: string;          // 导入时的原始文件名
  lastOpened?: number;       // 最近打开时间戳 (Unix ms)
  hasFile?: boolean;         // 是否仍存在本地 EPUB 二进制缓存
  fileTs?: number;           // 文件写入/保活时间戳
  epoch?: string;            // 生命周期隔离标识
  contentHash?: string;      // fileSize + 首尾 64KB SHA-256 跨文件名指纹
  fileSize?: number;         // EPUB 原始字节数（用于字节预算 LRU）
}
```

### 2.2 阅读进度与原生锚点模型

```typescript
/** 原生位置坐标与百分比数据 */
interface BookPosition {
  anchor: string;            // 权威原生坐标 ("p:s:o")；读取/导入边界向下兼容历史 cfi 字段
  percentage: number | null; // 0.0 - 100.0 百分比
  timestamp: number;         // 写入完成时间戳 (Unix ms)
  observedAt?: number;       // 观察到该位置的时刻 (Unix ms，旧记录可缺省)
}
```

### 2.3 阅读速度与聚合元数据

```typescript
/** 单条翻页/连续滚动测速样本 */
interface SpeedSample {
  units: number;             // 有效阅读正文单位数 (>= 40)
  seconds: number;           // 有效耗时秒数 (>= 3)
  ts?: number;               // 样本产出时间戳 (Unix ms，备份 merge 精确去重)
}

/** 阅读速度滑动窗口与正文统计模型（纯净 samples[] 单轨） */
interface ReadingSpeed {
  samples?: SpeedSample[];      // 最近 25 条有效阅读样本滑动窗口
  contentUnitCount: number | null; // 全书混合语言正文统计总量 (字/词数)
  contentUnitVersion: number;   // 统计算法版本号 (当前为 1)
  chapterUnits?: number[];      // 分章字词数权重缓存（热开 0 ms 水合复用）
}

/** 书籍聚合元数据 (高频读写，单个 Key < 200 bytes) */
interface BookMeta {
  pos: BookPosition | null;     // 阅读位置
  time: number;                 // 累计阅读总秒数
  speed: ReadingSpeed;          // 阅读速度与正文元数据
  title?: string;               // 书名，由 recordBookOpened 补全
  author?: string;              // 作者，由 recordBookOpened 补全
  writingMode?: string;         // 书排方向（horizontal-tb / vertical-rl）
}

/** 退出/切书/休眠时提交的聚合事务包 */
interface SessionBundle {
  pos?: BookPosition;
  readingSeconds?: number;
  speedSample?: SpeedSample | SpeedSample[];
  speedPatch?: Partial<ReadingSpeed>;
}
```

### 2.4 标注、书签与文件实体

```typescript
/** 划线高亮与用户笔记 */
interface HighlightItem {
  id: string;                // "r:<s:number>:<o:number>:<e:number>"
  bookId: string;            // 所属书籍 ID
  s: number;                 // Spine 章节索引
  o: number;                 // 渲染后 DOM 文本起始偏移
  e: number;                 // 渲染后 DOM 文本结束偏移
  text: string;              // 选中的文本片段
  prefix?: string;           // W3C 前文引用片段 (<= 32 字)
  suffix?: string;           // W3C 后文引用片段 (<= 32 字)
  color: string;             // HEX 颜色值或 'transparent' (纯笔记)
  note: string;              // 用户输入的笔记文本
  timestamp: number;         // 创建时间戳 (Unix ms)
  updatedAt?: number;        // 最近编辑时间戳 (Unix ms，备份 merge 决胜)
}

/** 章节书签条目 */
interface BookmarkItem {
  id: string;                // "p:<s:number>:<o:number>"
  bookId: string;            // 所属书籍 ID
  s: number;                 // Spine 章节索引
  o: number;                 // 渲染后 DOM 文本偏移
  chapter: string;           // 章节标题显示文本
  progress: number;          // 0.0 - 100.0 百分比 (toggle/isBookmarked 入参为 0.0 - 1.0)
  timestamp: number;         // 创建时间戳 (Unix ms)
}

/** IndexedDB 中的 EPUB 原始文件记录（入库统一归一化为 Blob 以保住 Blob.slice 流式读盘） */
interface FileRecord {
  bookId: string;            // 主键
  filename: string;          // 原始文件名
  blob: Blob;                // 二进制文件 Blob (application/epub+zip)
  size: number;              // 文件字节数
  timestamp: number;         // 导入时间戳 (Unix ms)
}
```

---

## 3. 存储与工具层接口规范

### 3.1 EpubStorage (`src/utils/storage.js`)

所有持久化操作的统一门面单例。数据库结构升级采用声明式 `DB_SCHEMA` 驱动 `onupgradeneeded` 自动补齐对象存储与索引；全量写事务均通过 `_runReadWriteTx` 包装确保异常 `tx.abort()` 回滚并原样透传 `QuotaExceededError` / `DataCloneError`；全部 `readonly` 读方法统一通过 `_runReadOnlyTx` 实现 `db.transaction()` 同步 `InvalidStateError` 断连单次重连自愈（不吞回调内部业务异常）；`importBookFile` 通过 `Blob.slice()` 校验 ZIP EOCD 与 Central Directory 内 `META-INF/container.xml` 存在性；`importBackupJson(mode:'merge')` 实时回写内存映射、保护本地 `hasFile=true` 书名并对测速样本执行“有 `ts` 按 `ts` 去重 + 无 `ts` 最长前后缀重叠”幂等合并；`BroadcastChannel` 失效时自动重建重试。

```typescript
interface IEpubStorage {
  // ── 连接与跨页同步 ──
  connect(): Promise<IDBDatabase>;
  subscribeSync(callback: (msg: object) => void, options?: { signal?: AbortSignal }): () => void;
  subscribeBookDeletion(callback: (bookId: string) => void, options?: { signal?: AbortSignal }): () => void;

  // ── 偏好设置 ──
  savePreferences(prefs: Partial<Preferences>): Promise<void>;
  getPreferences(): Promise<Preferences>;

  // ── 书架快照 ──
  getShelfSnapshot(): Promise<RecentBook[]>;

  // ── 书籍元数据与开书聚合事务 (BookMeta, IDB books store) ──
  getBookOpenBundle(
    bookId: string,
    options?: { includeFile?: boolean; onPreferences?: (prefs: Preferences) => void }
  ): Promise<{ meta: BookMeta | null; prefs: Preferences; highlights: HighlightItem[]; bookmarks: BookmarkItem[]; file?: FileRecord | null }>;
  recordBookOpened(bookId: string, identity?: { title?: string; author?: string; writingMode?: string }, expectedEpoch?: string): Promise<BookMeta | null>;
  getBookMeta(bookId: string): Promise<BookMeta | null>;
  savePosition(bookId: string, anchor: string, percentage?: number | null, observedAt?: number, expectedEpoch?: string): Promise<void>;
  saveReadingSpeed(bookId: string, speedPatch: Partial<ReadingSpeed>, expectedEpoch?: string): Promise<void>;
  flushSessionBundle(bookId: string, bundle?: SessionBundle, expectedEpoch?: string): Promise<BookMeta | undefined>;

  // ── 标注与书签 (IDB highlights / bookmarks stores，默认 O(1) 单条读写) ──
  getHighlights(bookId: string): Promise<HighlightItem[]>;
  putHighlight(bookId: string, item: HighlightItem, expectedEpoch?: string): Promise<HighlightItem | undefined>;
  deleteHighlight(bookId: string, highlightId: string, expectedEpoch?: string): Promise<boolean>;
  replaceHighlightId(bookId: string, oldId: string, newItem: HighlightItem, expectedEpoch?: string): Promise<HighlightItem | undefined>;
  updateHighlights(bookId: string, mutator: (items: HighlightItem[]) => HighlightItem[] | false, expectedEpoch?: string): Promise<HighlightItem[] | undefined>;
  getAllHighlights(): Promise<Record<string, HighlightItem[]>>;
  getBookmarks(bookId: string): Promise<BookmarkItem[]>;
  putBookmark(bookId: string, item: BookmarkItem, expectedEpoch?: string): Promise<BookmarkItem | undefined>;
  deleteBookmark(bookId: string, bookmarkId: string, expectedEpoch?: string): Promise<boolean>;

  // ── 封面与文件管理 (IndexedDB) ──
  saveCover(bookId: string, blob: Blob, expectedEpoch?: string): Promise<void>;
  getCover(bookId: string): Promise<Blob | null>;
  importBookFile(file: File | Blob | ArrayBuffer | ArrayBufferView, options?: object): Promise<{ bookId: string; filename: string; fileData: Blob; restoredEvicted: boolean }>;
  importEpubFiles(files: File[] | FileList, options?: object): Promise<object>;
  getFile(bookId: string): Promise<FileRecord | null>;
  isBookDeleted(bookId: string): Promise<boolean>;
  enforceFileLRU(options?: number | { maxBytes?: number; minCount?: number; maxCount?: number }, protectedBookIds?: string[] | Set<string>): Promise<void>;
  computeContentHash(data: ArrayBuffer | Blob | Uint8Array): Promise<string>;
  hasPendingFlushes(): boolean;

  // ── 关页同步兜底、级联清理与备份 ──
  savePendingFlushSync(bookId: string, bundle: SessionBundle, expectedEpoch?: string): string | null;
  clearPendingFlushSync(bookId: string, token?: string): void;
  replayPendingFlushes(): Promise<{ replayed: number; failed: number }>; // getShelfSnapshot / getBookOpenBundle / getBookMeta 亦内置无死锁自动门控回放
  removeBook(bookId: string): Promise<void>;
  removeAllBooks(): Promise<void>;
  exportBackupJson(): Promise<string>;
  importBackupJson(rawBackup: string | object, options?: { mode?: 'merge' | 'replace' }): Promise<{ mode: string; booksRestored: number; highlightsRestored: number; bookmarksRestored: number }>;
  generateBookId(filename: string, data: ArrayBuffer | Blob | Uint8Array, prefetchedHead?: Uint8Array | null): Promise<string>;
}
```

### 3.2 零依赖原生引擎 (`src/engine/`)

- **`EpubSanitizer` (`src/engine/epub-sanitizer.js`)**：独立 HTML/CSS/SVG 安全净化模块（仅 `reader.html` 按需显式加载为 `window.EpubSanitizer`），包含 O(N) 线性 `expandSelfClosingNonVoidTags`、`decodeCssEscapes()`（完整解码十六进制转义、反斜杠单字符与换行续行以封堵 CSS 逃逸）、`isRemoteResourceUrl`、`stripRemoteCssResources`、`collectCssRefs(css)`（单遍词法收集 CSS 资源引用并跳过字符串/注释/`@import`）、基于 `_lexBalanceCss` 切片化词法器的 `balanceCssBraces` / `sanitizeAuthorCss`、单遍 `@scope` 单根编译器 `compileAuthorCss` / `processAuthorCss`（提层 `@namespace`/`@font-face`/`@keyframes`、`hoist: true` 剥离残留 `@import`、将顶层 `html/body/:root` 统一映射至 `:scope` 并将 Kindle `@media amzn-kf8` 归一化为 `all`）与双档位 `sanitizeSubtree(root, 'chapter' | 'footnote')`（支持 `<template>.content` 递归与命名空间 `localName` 检查）。
- **`EpubZip` (`src/engine/epub-zip.js`)**：`EpubZip.open(blobOrBuf)` → `{ entries, has, readBytes, readText, readBlob, readBlobWithHead, close }`；`Blob.slice` 仅读取 EOCD/CD（`TAIL_MAX_BYTES = 65577` 兼容长注释）与按需条目，单次切片读取 LFH+正文与原生 `DecompressionStream('deflate-raw')` 流式解压（限制单条目输出上限 256 MB 防压缩炸弹），支持 XML `encoding` 字符集嗅探（`GB18030/Big5/Shift_JIS`）、GB18030 文件名、UTF-16LE/BE BOM 与 ZIP64，显式拒绝多盘 ZIP 与加密条目。
- **`EpubAnchor` (`src/engine/epub-anchor.js`)**：基于渲染后 DOM `TreeWalker(SHOW_TEXT)` 的唯一权威文本索引；编码 `"p:s:o"` / `"r:s:o:e"`；`_resolvePointToOffset` 采用 `O(log N)` `compareDocumentPosition` 二分（精确处理 `pos === 0`、游离节点 `pos & 1` 与无该方法时的线性回退）；`capturePageStart`/`capturePageEnd` 统一收归 `_capturePageEdge` + `_visibleOffsetInTextNode` 双向纯 `O(log N)` 文本节点与单字二分（支持 8 步空白探测与长连续空白跨越，无 `caretRangeFromPoint` 猜点）；与 `EpubBook.extractSectionPlainText` 同源跳过规则，支持 W3C `prefix`/`text`/`suffix` 自愈重定位与章内第 `n` 次搜索匹配（含 `\u00a0` 归一化）。
- **`EpubBook` (`src/engine/epub-book.js`)**：`EpubBook.open(source, { deferWritingModeDetect? })` → EPUB2/3 OPF/NAV/NCX 解析（支持 `ensureWritingMode(cached)` 延迟探测跳过重复首章扫描、`linear="no"` 排除出全书进度权重分母）、5 级封面回退提取、`probeImageDimensions`（含 JPEG TIFF IFD0 tag `0x0112` EXIF Orientation 方向交换）、**三段式 `getRewrittenCss`**（① 无递归并发拉取全部依赖 CSS 原文本；② 各节点按自身 `basePath` 独立改写 `url()` 与编译；③ 同步 DFS + 祖先栈按源序组装，防并发循环 `@import` 死锁并识别 CSS5 `layer()`/`supports()`）、EPUB2 字体 MIME pin 白名单、`activeBuilds: Set<Set<string>>` 多章并发构建引用保护、统一 `_createLruMap` 管理资产/章节文本 LRU（驱逐递增单调 `cssRevision` 并精准失效关联 CSS 缓存）、`t=0` 字节权重进度估算、`computeReadingUnitsOnly()` / `hydrateCachedUnits()` 持久化字词统计、分页空闲期 `s±1` `prefetchChapterLight`（仅预热 `getSectionRawHtml(s±1)` 原始章节文本，零图片 Blob URL 分配与无冗余 `rawCssPrefetchMap`）与 16 MB 章节纯文本 LRU（`getSectionPlainText(s)` 逐章流式读取）；`resolveHref` 支持章节相对路径、ZIP 根路径与 OPF 相对路径多级匹配及 URI 编码兼容。
- **`EpubRenderer` (`src/engine/epub-renderer.js`)**：`EpubRenderer.create(containerEl)` → 按书隔离的 `sandbox="allow-same-origin"` `<iframe>`（`srcdoc` `<head>` 首位注入严格 CSP `default-src 'none'`，仅放行 `blob:`/`data:` 图片/媒体/字体；`destroy()` 彻底卸载且 `_buildChapterSection`/`loadBook` 每处 `await` 后带 `destroyed` 守卫），基于 `@layer reader-defaults, epub-author` + **`@scope` 单根隔离**（分页 `@scope (.epub-chapter)` / 滚动 `@scope (.epub-chapter[data-spine-index="s"])`，`authorCssSignature` 并入 `book.cssRevision` 驱逐自失效；`<body>` inline style 注入 `@layer epub-author` 避免覆写暗色主题；`<html>` 不拷贝 `aria-hidden`；双栏接入 `readingWidth` `460/560/660px` + `64px` 栏距；单栏 `640/760/920px`），过滤 `rel="alternate stylesheet"` 与非屏幕 `media`、渲染前剥离书内 CSS/DOM 远程子资源（仅放行 `<a href>` 点击外跳）、`getCurrentLocation()` 同微任务缓存与 `getCurrentChapterInfo()` O(1) 无回流查询、滚动向下驱逐先重建 `authorSheet` 再按 `anchorRect` 差值补偿（消除折叠外边距跳动）、CSS Multi-Column 分页与 1–3 章滚动滑动窗口就地切换、章节级 `tocFragments` 偏移缓存与 `usedBlobUrls` 精准回收、16 MB 窗口化 Blob URL LRU、6 桶 `CSS.highlights`、分级安全清洗、`destroy()` 对未完成 `mount()` 立即 `AbortError` 解锁与键盘/点击/选区事件桥接。

### 3.3 Utils (`src/utils/utils.js`)

无构建单文件内按三段职责清晰分区（纯算法与色板 / 测速引擎 / DOM 与界面辅助）：

```typescript
// 1. 纯算法、安全校验、偏好 Schema、规范色板与串行队列
Utils.escapeHtml(text: any): string
Utils.formatDate(timestamp: number, fallback?: string): string
Utils.formatDateTime(timestamp: number, fallback?: string): string
Utils.formatDuration(seconds: number, asMinutes?: boolean): string
Utils.sanitizeColor(colorStr: string): string
Utils.resolveDisplayColor(color: string): string
Utils.HIGHLIGHT_PALETTE: Readonly<{ yellow: string; green: string; blue: string; red: string; note: 'transparent' }>
Utils.normalizeHighlightColor(color: any): string
Utils.createSerialQueue(options?: { onError?: (err: unknown) => void }): { enqueue<T>(fn: () => T | Promise<T>): Promise<T> }
Utils.normalizePercent(value: any): number
Utils.normalizeHexColor(input: any): string | null
Utils.PREF_SCHEMA: Readonly<Record<string, object>>
Utils.normalizePreferences(prefs?: Partial<Preferences>): Preferences
Utils.resolveHomeTheme(prefs?: Partial<Preferences>): 'light' | 'dark'
Utils.relativeLuminance(hexColor: string): number | null
Utils.isQuotaError(err: any): boolean

// 2. 混合语言字词统计、滑动窗口测速与 ETA 引擎
Utils.countReadingUnits(text: any): number
Utils.sanitizeSpeedSamples(rawSamples: any[]): SpeedSample[]
Utils.computeWindowSpeed(samples: SpeedSample[]): number | null
Utils.estimateReadingSpeed(cachedSpeed: ReadingSpeed | null, contentStatus?: string): {
  unitsPerMinute: number | null;
  isEstimating: boolean;
  source: 'window' | 'insufficient' | 'unavailable';
}
Utils.estimateRemainingMinutes(params: {
  remainingProgress: number;
  cachedSpeed?: ReadingSpeed | null;
  session?: { startProgress: number; lastProgress: number; deltaSeconds: number } | null;
}): {
  minutes: number | null;
  isEstimating: boolean;
  source: 'window' | 'session' | 'insufficient' | 'done';
}

// 3. 跨页面 DOM 原语、路径/TOC 匹配、封面托管与界面辅助
Utils.releaseElementCoverUrl(element: HTMLElement | null, attrName?: string): void
Utils.formatRemoveBookConfirm(title?: string): string
Utils.isEditableTarget(target?: EventTarget | null, activeElement?: Element | null): boolean
Utils.renderList(container: HTMLElement, items: any[], renderItem: Function, emptyCfg?: object | null): void
Utils.delegate(container: HTMLElement, eventType: string, selector: string, handler: Function, options?: object): () => void
Utils.delegateActivate(root: HTMLElement, selector: string, handler: Function, options?: { ignoreSelector?: string; signal?: AbortSignal }): () => void
Utils.applyCachedUiTheme(cacheKey?: string): 'light' | 'dark' | null
Utils.syncUiThemeCache(theme: 'light' | 'dark', cacheKey?: string, options?: { apply?: boolean; cacheKey?: string }): 'light' | 'dark' | null
Utils.normalizePath(path: string): string
Utils.isTocHrefMatch(itemHref: string, currentHref: string): boolean
Utils.findTocItem(items: object[], href: string, spine?: object[] | null): object | null
Utils.getTocItemLabel(item: object | null): string
Utils.safeNavigate(navigateFn: Function | null, renderer: object | null, target: string, logTag?: string): Promise<any>
Utils.createCoverImg(hostEl: HTMLElement, coverBlob: Blob): HTMLImageElement
Utils.createLazyCoverObserver(onVisible: Function, options?: object): IntersectionObserver | null
Utils.showToast(message: string, type?: 'info' | 'warn' | 'error' | 'success', durationMs?: number): HTMLElement | null
Utils.compressCoverBlob(blob: Blob, options?: { maxDim?: number; quality?: number; minBytes?: number }): Promise<Blob>
Utils.bindFileDropOverlay(overlayEl: Element | null, onDropFiles: Function, options?: object): void
```

---

## 4. 阅读器三层体系规范

三层内核严格遵循单向 DI 边界：由 `reader.js` 经 `FeatureHooks` 注入功能模块回调，**`sys_integrity.test.js` 在词法剥注释后双向校验**“功能模块禁止反向引用 `ReaderRuntime`，且 `reader-ui.js` / `reader-persistence.js` / `reader-runtime.js` 禁止直接引用任何功能模块全局符号”。

### 4.1 ReaderRuntime (`src/reader/reader-runtime.js`)

```typescript
interface IReaderRuntime {
  // 静态工厂 / 工具（挂载于 window.ReaderRuntime）
  createReaderState(): ReaderStateObject;
  resetReadingSession(state: ReaderStateObject): void;
  resolveTargetToNative(book: any, target: string): any;
  createReaderRuntime(deps: object): ReaderRuntimeInstance;
}

interface ReaderRuntimeInstance {
  mount(): Promise<void>;
  unmount(): void;
  openBook(fileData: ArrayBuffer | Uint8Array | Blob, bookId: string, fileName: string, targetCfi?: string | null): Promise<void>;
  hasPendingOpen(): boolean;
  cancelPendingLoad(): void;
  loadFileByBookId(bookId: string, options?: { targetCfi?: string | null }): Promise<void>;
  discardDeletedBook(bookId: string): boolean;
  reconcileOnVisible(): Promise<void>;
  reconcileAfterBackupReplace(): Promise<boolean>;
  navigateTo(target: string, options?: { recordHistory?: boolean }): Promise<boolean>;
  next(): Promise<boolean>;
  prev(): Promise<boolean>;
  scrollByStep(deltaPx: number): Promise<boolean>;
  scrollToEdge(edge: 'top' | 'bottom'): boolean;
  goBack(): Promise<boolean>;
  goForward(): Promise<boolean>;
  getHistoryState(): { canGoBack: boolean; canGoForward: boolean };
  syncRemotePosition(target: string): Promise<boolean>;
  displayPercentage(percentage: number, options?: { recordHistory?: boolean }): Promise<boolean>;
  setLayout(layout: 'paginated' | 'scrolled', options?: { skipSave?: boolean }): Promise<boolean>;
  setSpread(spread: 'auto' | 'none', options?: { skipSave?: boolean }): Promise<boolean>;
}
```

`state.phase` 为唯一阶段真源（`'idle' | 'opening' | 'ready' | 'switching-layout' | 'error'`），`state.isBookLoaded` 与 `state.isLayoutStable` 设为由 `phase` 派生的只读 getter；`createReaderState().prefs` 由 `Utils.normalizePreferences({})` 生成；`?bookId=` 冷启动通过 `getBookOpenBundle(bookId, { includeFile: true, onPreferences })` 单事务读取 5 表并在 `kv.preferences` 就绪时即时应用主题，结合 `EpubBook.open(..., { deferWritingModeDetect: true })` + `ensureWritingMode(cached)` 跳过冗余首章探测并单次 `hydrateCachedUnits`；`openBook()` 渲染阶段接入 `openSignal` 取消竞态并立即 `destroy()` 挂起渲染器；`navLock + navQueue` 在入口同步调用 `ui.flushReflowBeforeNav()` 刷出挂起排版变更（已移除跨层 `state.resizePromise`）；`visibilitychange(visible)` 与 bfcache `pageshow(persisted)` 统一收敛至单飞 `_reconcilePromise` 保护的 `reconcileOnVisible()`，备份 `replace` 广播收敛至单飞 `reconcileAfterBackupReplace()`（书仍在架则刷新 `bookEpoch` 与备份位置、仅删书时卸载）。

**调度与渲染常量表**：

| 常量名 | 默认值 | 作用与调度策略 |
|---|---|---|
| `POST_OPEN_FOCUS_DELAY_MS` | `300ms` | 书籍打开完成后延迟聚焦时间 |
| `CONTENT_UNIT_VERSION` | `1` | 正文统计口径版本号 |

### 4.2 ReaderPersistence (`src/reader/reader-persistence.js`)

```typescript
interface IReaderPersistence {
  bindRuntime(runtime: ReaderRuntimeInstance): void;
  mount(): void;
  unmount(): Promise<any> | null;
  onRelocated(location: object): void;
  schedulePositionSave(bookId: string, anchor: string, percent?: number | null, observedAt?: number): void;
  flushSessionBundle(bookId?: string, options?: object): Promise<BookMeta | undefined>;
  acceptRemotePosition(meta: BookMeta): string | null;
  forceSyncPosition(meta: BookMeta): string | null;
  resumeOnVisible(): void;
  updateReadingStats(location?: object): void;
  startReadingTimer(): void;
  stopReadingTimer(settlePending?: boolean): void;
  ensureReadingTimer(): void;
  clearTimers(): void;
  hasReadingTimer(): boolean;
  hasPendingPositionTimer(): boolean;
  recordUserActivity(): void;
  clearAnchorCache(): void;
}
```

**持久化与统计常量表**：

| 常量名 | 默认值 | 作用与调度策略 |
|---|---|---|
| `POSITION_SAVE_DEBOUNCE_MS` | `500ms` | 真 500 ms 尾沿位置防抖写盘间隔 |
| `SPEED_MIN_SAMPLE_UNITS` | `40` | 局部翻页测速最小结转字数阈值 |
| `SPEED_MIN_SAMPLE_SECONDS` | `3s` | 局部翻页测速最短有效持续秒数 |
| `SPEED_MIN_UPM` / `SPEED_MAX_UPM` | `40` / `1500` | 有效字速合理区间（字/分钟） |
| `JUMP_DETECTION_THRESHOLD` | `0.05` | 跳读判定阈值 (进度差 > 5% 判定为跳转) |
| `READING_TIMER_TICK_MS` | `10000ms` | 低频活跃计时检查周期（精确秒数由事件驱动 `_activeSince` 差值结算） |
| `READING_TIME_FLUSH_INTERVAL_S` | `30s` | 阅读时长与速度样本聚合落盘周期 |
| `READING_STATS_UPDATE_INTERVAL_S` | `60s` | 底部 ETA 与平均字速刷新周期（前 60s 每 10s 快刷） |
| `USER_IDLE_PAUSE_MS` | `180000ms` | 无交互 3 分钟自动暂停累计并重置测速会话（120s 内精读不误杀） |

- **单活计时与定时器私有化**：计时器与防抖定时器（`_readingTimer` / `_posTimer`）收归本层私有并通过 `clearTimers()` 统一清理；采用“焦点 + 可见性单活计时”（`!document.hidden && _hasDocumentFocus()`）替代原 `navigator.locks` + `notifyTimerReleased`，保留 `_onWindowBlur` 延迟复检防护点击沙箱 iframe 时的瞬态失焦，并在 `_ensureReadingTimer()` 强制核验焦点。
- **防反杀与关页 WAL**：`turnType === 'reflow'` 仅同步内存锚点、不刷新 `observedAt`、不调度写盘；`openBook` 保留原始 `savedPos.observedAt`；`unmount()` 先停表结算活跃秒数、再触发原子刷盘、最后置 `_isMounted = false` 阻断在途异步回调复活定时器；`pagehide` 优先执行纯同步 `savePendingFlushSync`（聚合待写态与 `_inFlightFlushes`，含纯 `pos`），返回非空 `token` 时跳过重复异步 IDB，仅在配额满或写失败时降级异步刷盘。

### 4.3 ReaderUi (`src/reader/reader-ui.js`)

```typescript
interface IReaderUi {
  mount(): void;
  unmount(): void;
  cancelReflow(): void;
  flushReflowBeforeNav(): boolean;
  bindRuntime(runtime: ReaderRuntimeInstance, persistence: IReaderPersistence): void;
  openLocalFiles(files: FileList | File[], runtime?: ReaderRuntimeInstance): Promise<void>;
  setReaderVisible(isVisible: boolean): void;
  clearReaderError(): void;
  setBookTitle(title: string): void;
  setReaderDimmed(dimmed: boolean): void;
  updateChapterTitle(chapterName: string): void;
  updateBookmarkButtonState(isBookmarked: boolean): void;
  updateHistoryButtons(state?: { canGoBack?: boolean; canGoForward?: boolean }): void;
  updateReadingStatsText(text: string): void;
  updateProgressLocation(text: string): void;
  showLoading(show: boolean, message?: string): void;
  showLoadError(msg: string): void;
  updateProgress(percent: number): void;
  applyTheme(theme: string, save?: boolean): void;
  applyThemeToRenderer(theme?: string): void;
  getActiveThemeColors(theme?: string): { bg: string; color: string };
  getViewerContainer(): HTMLElement | null;
  ensureFocus(): void;
  handleKeyNav(e: KeyboardEvent): void;
  handleWheelNav(e: WheelEvent): void;
  reconcileOnPageShow(): void;
  hasAnyPanelOpen(): boolean;
  closeAllPanels(): void;
  openExclusivePanel(panelElement: HTMLElement): void;
  closePanelWithOverlayCheck(panelElement: HTMLElement): void;
  syncPrefsToControls(): void;
  applyExternalPreferences(prefs: Partial<Preferences>): void;
}
```

**交互与排版常量表**：

| 常量名 | 默认值 | 作用与调度策略 |
|---|---|---|
| `RESIZE_DEBOUNCE_MS` | `250ms` | 窗口 Resize 重排与位置恢复防抖延迟 |
| `TYPOGRAPHY_REFLOW_DEBOUNCE_MS` | `200ms` | 字号/行距滑块实时样式与重排防抖延迟 |

原生 `EpubRenderer.setTypography()` / `resize()` 均为同步重排并在 `relocated` 事件中携带 `{ turnType: 'reflow' }`，`ReaderUi` 不再跨层挂载 `state.resizePromise`；当存在挂起防抖重排且用户触发翻页/跳转时，`ReaderRuntime` 在串行导航入口同步调用 `ui.flushReflowBeforeNav()` 先提交几何更新再执行导航，布局切换、切书与卸载前调用 `cancelReflow()` 清理防抖并重置 `state.isResizing`。本地导入串行队列复用 `Utils.createSerialQueue({ onError })`。

---

## 5. 功能子模块接口规范

所有功能子模块均通过统一的 `mount(context)` / `unmount()` 接口挂载与卸载。

```typescript
/** 模块生命周期注入上下文 */
interface LifecycleContext {
  book: any;                 // EpubBook 实例
  renderer: any;             // EpubRenderer 实例
  bookId?: string;           // 当前书籍标识
  bookEpoch?: string;        // 当前书籍隔离代数
  getBookEpoch?: () => string;         // 读取实时 bookEpoch（含后台 identity 回填后的代数）
  initialHighlights?: HighlightItem[]; // 开书聚合事务预读取的高亮（跳过重复 IDB 读）
  initialBookmarks?: BookmarkItem[];   // 开书聚合事务预读取的书签（跳过重复 IDB 读）
  navigate?: (target: string) => Promise<boolean>; // 统一安全导航函数
  panelController?: {        // 统一面板互斥控制器
    openExclusivePanel: (panelElement: HTMLElement) => void;
    closePanelWithOverlayCheck: (panelElement: HTMLElement) => void;
    updateBookmarkButtonState?: (isBookmarked: boolean) => void;
  };
}
```

### 5.1 模块公开接口汇总

| 模块 | 公开方法签名 | 核心职责与设计约束 |
|---|---|---|
| **Highlights** (`highlights.js`) | `init(): void`<br/>`setBookDetails(bookId, renderer, bookEpoch, initialHighlights?): Promise<void>`<br/>`setBookEpoch(bookEpoch, bookId?): void`<br/>`closePanels(): void`<br/>`mount(context): Promise<void>`<br/>`unmount(): void` | • 对接 `CSS.highlights` 六桶渲染（1,000 条 < 10 ms）<br/>• 仅 `color === 'transparent'` 为纯笔记<br/>• 监听 `relocated`/`scroll-activity` 收起浮动栏；基于 `"r:s:o:e"` + W3C 引用文本自愈定位 |
| **Bookmarks** (`bookmarks.js`) | `init(): void`<br/>`setBook(bookId, renderer, initialBookmarks?): void`<br/>`setBookEpoch(bookEpoch, bookId?): void`<br/>`toggle(anchor, chapter, progress, spineIndex, offset): Promise<void>`<br/>`isBookmarked(anchor, chapter, progress, spineIndex, offset): Promise<boolean>`<br/>`loadBookmarks(): Promise<void>`<br/>`renderList(bookmarks): void`<br/>`togglePanel(): void`<br/>`closePanel(): void`<br/>`reset(): void`<br/>`mount(context): void`<br/>`unmount(): void` | • UI 状态委托 `panelController` 更新；`mount` 保存 `this.book` 支持跨页同步目录匹配<br/>• 读改写采用 Copy-on-Write 机制<br/>• 基于 `"p:s:o"` 精确锚点或章节 + ±0.5% 进度匹配<br/>• 用户点击跳转直调注入的 `navigate(target)` |
| **TOC** (`toc.js`) | `init(): void`<br/>`build(tocItems, book): void`<br/>`setActive(href): void`<br/>`open(): void`<br/>`close(): void`<br/>`toggle(): void`<br/>`reset(): void`<br/>`mount(context): void`<br/>`unmount(): void` | • 递归构建原生 `book.toc`，支持 3 级嵌套<br/>• 目录路径匹配使用 `isTocHrefMatch` 校验边界<br/>• 侧边栏互斥委托 `panelController`<br/>• 目录点击跳转直调注入的 `navigate(target)` |
| **Search** (`search.js`) | `init(): void`<br/>`setBook(book, renderer): void`<br/>`doSearch(query): Promise<void>`<br/>`togglePanel(): void`<br/>`closePanel(): void`<br/>`reset(): void`<br/>`mount(context): void`<br/>`unmount(): void` | • `_SEARCH_MAX_RESULTS = 1000` 结果上限<br/>• `_SEARCH_TIME_BUDGET_MS = 5ms` 连续帧预算让步（优先 `scheduler.yield()`，回退 `setTimeout(0)`）<br/>• 走 `EpubBook` 纯文本快路径与章内第 `n` 次出现高亮<br/>• 搜索结果跳转直调注入的 `navigate(target)` |
| **ImageViewer** (`image-viewer.js`) | `init(): void`<br/>`open(src): void`<br/>`close(): void`<br/>`zoom(delta): void`<br/>`resetTransform(): void`<br/>`applyTransform(): void`<br/>`mount(context): void`<br/>`unmount(): void` | • 基于原生 `<dialog>` 展示，CSS 显式覆写 UA 尺寸为 `100vw × 100vh`（透明 `::backdrop`）保证全屏居中<br/>• 缩放范围 `0.2x` ~ `8.0x`，滚轮 `0.15` / 按钮 `0.3`<br/>• 拖拽平移时临时禁用 CSS transition |
| **Annotations** (`annotations.js`) | `init(): void`<br/>`setBook(book): void`<br/>`tryHandleLinkClick(payload): Promise<boolean> | boolean`<br/>`showFootnote(href, sourceSectionIndex, cancelToken, context): Promise<boolean>`<br/>`isBackLink(link, ctx): boolean`<br/>`isFootnoteLink(link, ctx): boolean`<br/>`close(): void`<br/>`mount(context): void`<br/>`unmount(): void` | • `_FOOTNOTE_SECTION_CACHE_LIMIT = 5` LRU 缓存；当前章路径直读 O(1) `renderer.getCurrentChapterInfo()` 无回流查询<br/>• 完整保留 24 条脚注判定启发式<br/>• Method 4 先对 raw HTML 字符串预筛唯一章节再解析<br/>• 弹窗正文经 `<template>` 逐属性严格清洗后落入 `<dialog>`，交由原生 `cancel` 事件关闭避免重复 `Escape` 监听穿透底层面板 |

---

## 6. 加载链条与封装规范

### 6.1 `reader.html` 脚本按序加载列表

```html
<!-- 1. 底层工具、安全净化、ZIP 解压与统一存储层 -->
<script src="../utils/utils.js"></script>
<script src="../engine/epub-sanitizer.js"></script>
<script src="../engine/epub-zip.js"></script>
<script src="../utils/storage.js"></script>

<!-- 2. 零依赖原生 EPUB 引擎（锚点、解析与沙箱渲染） -->
<script src="../engine/epub-anchor.js"></script>
<script src="../engine/epub-book.js"></script>
<script src="../engine/epub-renderer.js"></script>

<!-- 3. 功能子模块 -->
<script src="image-viewer.js"></script>
<script src="annotations.js"></script>
<script src="toc.js"></script>
<script src="search.js"></script>
<script src="bookmarks.js"></script>
<script src="highlights.js"></script>

<!-- 4. 阅读器三层架构与装配控制器 -->
<script src="reader-ui.js"></script>
<script src="reader-persistence.js"></script>
<script src="reader-runtime.js"></script>
<script src="reader.js"></script>
```

### 6.2 代码封装与加载契约
- **严格 IIFE 封装**：所有模块统一遵循 `(function () { 'use strict'; ... window.ModuleName = ModuleName; })();` 封装，禁止向全局作用域泄漏未定义变量。
- **依赖前置**：`reader.js` 必须位于脚本加载链最末端；`storage.js` 必须在 `utils.js` 之后加载；原生引擎 4 模块与功能模块必须在阅读器三层装配前就绪。
- **无手动缓存串**：本地脚本禁止附加 `?v=` 等手动查询字符串，依赖 Chrome 开发者模式扩展 Reload 机制更新。
