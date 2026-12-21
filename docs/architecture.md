# EPUB Reader — 模块与架构参考

版本：v3.5.3

更新：2026-12-21

本文档包含项目系统架构、核心数据模型、模块接口契约与关键调度约束。

---

## 1. 系统架构与交互流

### 1.1 宏观架构图

```mermaid
flowchart TB
    subgraph UI_LAYER["1. UI 入口层 (Extension Pages)"]
        POPUP["Popup 快速入口<br/>(popup.html / popup.js)"]
        HOME["Home 主书架与标注<br/>(home.html / home.js)"]
        READER_SHELL["Reader 容器骨架<br/>(reader.html)"]
    end

    subgraph READER_CORE["2. 阅读器三层架构 (Reader Architecture)"]
        ORCHESTRATOR["主装配控制器<br/>(reader.js)"]
        
        subgraph READER_MODULES["分层核心模块"]
            UI["ReaderUi (DOM & Controls)<br/>• 视图渲染、原生 dialog 与面板互斥<br/>• 滑块实时排版双轨时序<br/>• 视口 Resize 锚点保护"]
            RUNTIME["ReaderRuntime (State & Engine Lifecycle)<br/>• 状态容器、导航纯函数与统一 navLock<br/>• EpubBook / EpubRenderer 生命周期<br/>• 后台单遍字词数统计与延迟封面提取"]
            PERSISTENCE["ReaderPersistence (Strategy)<br/>• 位置 / 时长 / 速度写策略<br/>• 500 ms 尾沿防抖与每 30 s 定期刷盘<br/>• flushSessionBundle 单事务聚合刷盘"]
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
        EPUB_ZIP["EpubZip + EpubBook<br/>(Blob.slice / DecompressionStream / 资源管理)"]
        EPUB_ANCHOR["EpubAnchor<br/>(DOM 权威文本偏移 p:s:o / r:s:o:e + W3C 自愈)"]
        EPUB_REND["EpubRenderer & Sandboxed iframe<br/>(sandbox=allow-same-origin / CSS.highlights / @layer)"]
    end

    subgraph FACADE["5. 存储门面与工具层 (Storage & Utils Facade)"]
        UTILS["Utils (utils.js)<br/>安全清洗 / 速度与 ETA 模型 / 列表原语 / 格式化"]
        STORAGE["EpubStorage (storage.js)<br/>• 统一持久化门面 (单一 IndexedDB v7)<br/>• BroadcastChannel 跨标签同步<br/>• epoch 删后重导隔离"]
    end

    subgraph PHYSICAL_STORAGE["6. 物理存储介质 (Physical Storage Media)"]
        IDB[("IndexedDB: EpubReaderDB (v7)<br/>• kv (preferences / struct:<bookId> 结构快照)<br/>• books (元数据 / contentHash / fileSize / pos / time / speed / epoch)<br/>• highlights (主键 [bookId, id])<br/>• bookmarks (主键 [bookId, id])<br/>• covers (封面 Blob)<br/>• files (EPUB 二进制原文件 Blob)")]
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
  anchor: string;            // 权威原生坐标 ("p:s:o")
  cfi: string;               // 与 anchor 同步的兼容别名字段
  percentage: number | null; // 0.0 - 100.0 百分比
  timestamp: number;         // 写入完成时间戳 (Unix ms)
  observedAt?: number;       // 观察到该位置的时刻 (Unix ms，旧记录可缺省)
}
```

### 2.3 阅读速度与聚合元数据

```typescript
/** 阅读速度采样与正文统计模型 */
interface ReadingSpeed {
  sampledSeconds: number;       // 有效连续阅读采样累计秒数
  sampledProgress: number;      // 有效连续阅读采样累计进度 (0.0 - 1.0)
  contentUnitCount: number | null; // 全书混合语言正文统计总量 (字/词数)
  contentUnitVersion: number;   // 统计算法版本号 (当前为 1)
  chapterUnits?: number[];      // 分章字词数权重缓存（热开 0 ms 水合复用）
}

/** 书籍聚合元数据 (高频读写，单个 Key < 200 bytes) */
interface BookMeta {
  pos: BookPosition | null;     // 阅读位置
  time: number;                 // 累计阅读总秒数
  speed: ReadingSpeed;          // 阅读速度与正文元数据
  title?: string;               // 书名，由 saveBookIdentity 补全
  author?: string;              // 作者，由 saveBookIdentity 补全
}

/** 退出/切书/休眠时提交的聚合事务包 */
interface SessionBundle {
  pos?: BookPosition;
  readingSeconds?: number;
  speedSample?: {
    sampledSeconds: number;
    sampledProgress: number;
  };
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
  cfi: string;               // 与 id 一致的兼容别名字段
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
  cfi: string;               // 与 id 一致的兼容别名字段
}

/** IndexedDB 中的 EPUB 原始文件记录（入库统一归一化为 Blob 以保住 Blob.slice 流式读盘） */
interface FileRecord {
  bookId: string;            // 主键
  filename: string;          // 原始文件名
  blob: Blob;                // 二进制文件 Blob (application/epub+zip)
  size: number;              // 文件字节数
  timestamp: number;         // 导入时间戳 (Unix ms)
}

/** kv 表中的书籍结构快照（键名: `struct:${bookId}`，随删书/清库同步清理） */
interface BookStructureSnapshot {
  schemaVersion: number;     // 当前版本为 1
  contentHash: string;       // 用于与 books.contentHash 校验一致性
  opfPath: string;           // OPF 清单路径
  title: string;
  author: string;
  language: string;
  identifier: string;
  layoutMode: string;        // reflowable | pre-paginated
  spreadMode: string;
  pageProgression: string;   // ltr | rtl | default
  writingMode: string;       // horizontal-tb | vertical-rl
  coverMetaId?: string;
  guideCoverHref?: string;
  coverPropZipPath?: string;
  coverHeuristicZipPath?: string;
  zipEntries?: Array<object>; // ZIP 中央目录轻量条目缓存
  manifest: Array<{ id: string; href: string; zipPath: string; mediaType: string; properties: string }>;
  spine: Array<{ idref: string; href: string; zipPath: string; linear: boolean; properties: string; weight?: number }>;
  toc: Array<{ label: string; href: string; subitems?: any[] }>;
}
```

---

## 3. 存储与工具层接口规范

### 3.1 EpubStorage (`src/utils/storage.js`)

所有持久化操作的统一门面单例。全量写事务均通过 `_runReadWriteTx` 包装确保异常 `tx.abort()` 回滚并原样透传 `QuotaExceededError` / `DataCloneError`；`importBookFile` 通过 `Blob.slice()` 校验 ZIP EOCD 与 Central Directory 内 `META-INF/container.xml` 存在性；`BroadcastChannel` 失效时自动重建重试。

```typescript
interface IEpubStorage {
  // ── 连接与跨页同步 ──
  connect(): Promise<IDBDatabase>;
  subscribeSync(callback: (msg: object) => void): () => void;
  subscribeBookDeletion(callback: (bookId: string) => void): () => void;

  // ── 偏好设置 ──
  savePreferences(prefs: Partial<Preferences>): Promise<void>;
  getPreferences(): Promise<Preferences>;

  // ── 最近书籍与书架快照 ──
  addRecentBook(book: RecentBook): Promise<void>;
  getShelfSnapshot(): Promise<RecentBook[]>;

  // ── 书籍元数据与开书聚合事务 (BookMeta, IDB books store) ──
  getBookOpenBundle(bookId: string): Promise<{ meta: BookMeta | null; prefs: Preferences; highlights: HighlightItem[]; bookmarks: BookmarkItem[]; structureSnapshot: BookStructureSnapshot | null }>;
  recordBookOpened(bookId: string, identity?: { title?: string; author?: string }, expectedEpoch?: string): Promise<BookMeta | null>;
  getBookMeta(bookId: string): Promise<BookMeta | null>;
  getBookMetaBatch(bookIds: string[]): Promise<Record<string, BookMeta | null>>;
  touchBookOpened(bookId: string, expectedEpoch?: string): Promise<boolean>;
  saveBookIdentity(bookId: string, identity: { title?: string; author?: string }, expectedEpoch?: string): Promise<BookMeta | null>;
  savePosition(bookId: string, anchor: string, percentage?: number | null, observedAt?: number, expectedEpoch?: string): Promise<void>;
  addReadingTime(bookId: string, seconds: number, expectedEpoch?: string): Promise<number | undefined>;
  saveReadingSpeed(bookId: string, speedPatch: Partial<ReadingSpeed>, expectedEpoch?: string): Promise<void>;
  addReadingSpeedSample(bookId: string, sampledSeconds: number, sampledProgress: number, expectedEpoch?: string): Promise<ReadingSpeed | undefined>;
  flushSessionBundle(bookId: string, bundle?: SessionBundle, expectedEpoch?: string): Promise<BookMeta | undefined>;

  // ── 标注与书签 (IDB highlights / bookmarks stores，默认 O(1) 单条读写) ──
  getHighlights(bookId: string): Promise<HighlightItem[]>;
  putHighlight(bookId: string, item: HighlightItem, expectedEpoch?: string): Promise<HighlightItem | undefined>;
  deleteHighlight(bookId: string, highlightId: string, expectedEpoch?: string): Promise<boolean>;
  replaceHighlightId(bookId: string, oldId: string, newItem: HighlightItem, expectedEpoch?: string): Promise<HighlightItem | undefined>;
  saveHighlights(bookId: string, highlights: HighlightItem[], expectedEpoch?: string): Promise<void>;
  updateHighlights(bookId: string, mutator: (items: HighlightItem[]) => HighlightItem[] | false | Promise<HighlightItem[] | false>, expectedEpoch?: string): Promise<HighlightItem[] | undefined>;
  getAllHighlights(): Promise<Record<string, HighlightItem[]>>;
  getBookmarks(bookId: string): Promise<BookmarkItem[]>;
  putBookmark(bookId: string, item: BookmarkItem, expectedEpoch?: string): Promise<BookmarkItem | undefined>;
  deleteBookmark(bookId: string, bookmarkId: string, expectedEpoch?: string): Promise<boolean>;
  saveBookmarks(bookId: string, bookmarks: BookmarkItem[], expectedEpoch?: string): Promise<void>;
  updateBookmarks(bookId: string, mutator: (items: BookmarkItem[]) => BookmarkItem[] | false | Promise<BookmarkItem[] | false>, expectedEpoch?: string): Promise<BookmarkItem[] | undefined>;

  // ── 封面与文件管理 (IndexedDB) ──
  saveCover(bookId: string, blob: Blob, expectedEpoch?: string): Promise<void>;
  getCover(bookId: string): Promise<Blob | null>;
  importBookFile(file: File | Blob | ArrayBuffer | ArrayBufferView, options?: object): Promise<{ bookId: string; filename: string; fileData: Blob; restoredEvicted: boolean }>;
  importEpubFiles(files: File[] | FileList, options?: object): Promise<object>;
  getFile(bookId: string): Promise<FileRecord | null>;
  isBookDeleted(bookId: string): Promise<boolean>;
  hasFile(bookId: string): Promise<boolean>;
  enforceFileLRU(options?: number | { maxBytes?: number; minCount?: number; maxCount?: number }, protectedBookIds?: string[] | Set<string>): Promise<void>;
  computeContentHash(data: ArrayBuffer | Blob | Uint8Array): Promise<string>;
  findBookByContentHash(contentHash: string): Promise<RecentBook | null>;

  // ── 关页同步兜底、级联清理与备份 ──
  savePendingFlushSync(bookId: string, bundle: SessionBundle, expectedEpoch?: string): string | null;
  clearPendingFlushSync(bookId: string, token?: string): void;
  replayPendingFlushes(): Promise<{ replayed: number; failed: number }>; // getShelfSnapshot / getBookOpenBundle / getBookMeta 亦内置无死锁自动门控回放
  removeBook(bookId: string): Promise<void>;
  removeAllBooks(): Promise<void>;
  exportBackupJson(): Promise<string>;
  importBackupJson(rawBackup: string | object, options?: { mode?: 'merge' | 'replace' }): Promise<{ booksRestored: number; highlightsRestored: number; bookmarksRestored: number }>;
  generateBookId(filename: string, data: ArrayBuffer | Blob | Uint8Array): Promise<string>;
}
```

### 3.2 零依赖原生引擎 (`src/engine/`)

- **`EpubZip` (`src/engine/epub-zip.js`)**：`EpubZip.open(blobOrBuf)` → `{ entries, has, readBytes, readText, readBlob, close }`；`Blob.slice` 仅读取 EOCD/CD 与按需条目，单次切片读取 LFH+正文与原生 `DecompressionStream('deflate-raw')` 解压，支持 ZIP64、GB18030 文件名与 UTF-16LE/BE BOM，显式拒绝多盘 ZIP、加密条目与损坏的 ZIP64 结构。
- **`EpubAnchor` (`src/engine/epub-anchor.js`)**：基于渲染后 DOM `TreeWalker(SHOW_TEXT)` 的唯一权威文本索引；编码 `"p:s:o"` / `"r:s:o:e"`；支持 W3C `prefix`/`text`/`suffix` 自愈重定位、跳过节点的 `findFirstVisibleOffset` / 邻近有效偏移回落与章内第 `n` 次搜索匹配（含 `\u00a0` 归一化）。
- **`EpubBook` (`src/engine/epub-book.js`)**：`EpubBook.open(source)` → EPUB2/3 OPF/NAV/NCX 解析（含 XHTML 自闭合标签展开后 `text/html` 回退）、5 级封面回退提取、`getRewrittenCss` 跨章 CSS 改写缓存、章节按需资源 Blob URL 改写与 `releaseChapterAssets()` / `destroy()` 释放、`t=0` 字节权重进度估算、`computeReadingUnitsOnly()` / `hydrateCachedUnits()` 持久化字词统计与 `getSectionPlainText(s)` 逐章流式纯文本读取（无全书语料常驻）；`resolveHref` 支持章节相对路径、ZIP 根路径与 OPF 相对路径多级匹配及 URI 编码兼容。
- **`EpubRenderer` (`src/engine/epub-renderer.js`)**：`EpubRenderer.create(containerEl)` → 单持久化 `sandbox="allow-same-origin"` `<iframe>`，支持 `@namespace`/`@font-face` 提层与 `@layer epub-author` 隔离、渲染前剥离书内 CSS/DOM 远程子资源（`http:`/`https:`/`ftp:`/`//`，仅放行 `<a href>` 点击外跳）、分页/滚动定位及跨章回翻末页前等待图片布局就绪（`400ms` 上限）并按原目标意图处理慢图重排、CSS Multi-Column 分页与 1–3 章滚动滑动窗口就地切换（共享 `_applyChapterTarget` 处理片段锚点/搜索/偏移定位）、书籍级 `sanitizedCssCache` 清洗缓存（委托 `Utils.sanitizeAuthorCss` 单一入口）、章节级 `tocFragments` 偏移缓存、翻页单次 `capturePageStart` 去重与 O(1) `isAtChapterStart()`、16 MB 窗口化 Blob URL LRU、6 桶 `CSS.highlights`、分级安全清洗、`destroy()` 对未完成 `mount()` 立即 `AbortError` 解锁与键盘/点击/选区事件桥接。

### 3.3 Utils (`src/utils/utils.js`)

通用辅助函数与业务计算模型。

```typescript
Utils.escapeHtml(text: any): string
Utils.formatDate(timestamp: number, fallback?: string): string
Utils.formatDateTime(timestamp: number, fallback?: string): string
Utils.formatDuration(seconds: number): string
Utils.formatMinutes(minutes: number): string
Utils.safeWrite(writer: Function, warningLabel: string): Promise<any>
Utils.sanitizeColor(colorStr: string): string
Utils.resolveDisplayColor(color: string): string
Utils.normalizePercent(value: any): number
Utils.countReadingUnits(text: any): number
Utils.sanitizeSpeedSamples(rawSamples: any[]): Array<{ units: number; seconds: number }>
Utils.computeWindowSpeed(samples: Array<{ units: number; seconds: number }>): number | null
Utils.estimateReadingSpeed(cachedSpeed: ReadingSpeed | null, contentStatus?: string): {
  unitsPerMinute: number | null;
  isEstimating: boolean;
  source: 'history' | 'insufficient' | 'unavailable';
}
Utils.estimateRemainingMinutes(params: {
  remainingProgress: number;
  cachedSpeed?: ReadingSpeed | null;
  session?: { startProgress: number; lastProgress: number; deltaSeconds: number } | null;
}): {
  minutes: number | null;
  isEstimating: boolean;
  source: 'history' | 'session' | 'insufficient' | 'done';
}
Utils.releaseElementCoverUrl(element: HTMLElement | null, attrName?: string): void
Utils.expandSelfClosingNonVoidTags(raw: string): string
Utils.normalizeHexColor(color: any): string
Utils.isRemoteResourceUrl(rawUrl: any): boolean
Utils.stripRemoteCssResources(cssText: any): string
Utils.balanceCssBraces(cssText: any): string
Utils.sanitizeAuthorCss(cssText: any): string
Utils.normalizePath(path: string): string
Utils.isTocHrefMatch(itemHref: string, currentHref: string): boolean
Utils.findTocItem(items: object[], href: string): object | null
Utils.getTocItemLabel(item: object | null): string
Utils.safeNavigate(navigateFn: Function | null, renderer: object | null, target: string, logTag?: string): Promise<any>
Utils.isEditableTarget(target?: EventTarget | null): boolean
Utils.renderList(container: HTMLElement, items: any[], renderItem: Function, emptyEl?: HTMLElement | null): void
Utils.delegate(container: HTMLElement, eventType: string, selector: string, handler: Function, options?: object): () => void
Utils.showToast(message: string, type?: 'info' | 'warn' | 'error' | 'success', durationMs?: number): void
Utils.formatRemoveBookConfirm(title: string): string
Utils.formatClearShelfConfirm(count: number): string
Utils.safeSetTimeout(fn: Function, delay: number): number
Utils.safeClearTimeout(id: any): void
Utils.releaseCoverObjectUrl(url: string): void
```

---

## 4. 阅读器三层体系规范

### 4.1 ReaderRuntime & 共享纯函数 (`src/reader/reader-runtime.js`)

```typescript
interface IReaderRuntime {
  createReaderState(): ReaderStateObject;
  resetReadingSession(state: ReaderStateObject): void;
  isTocHrefMatch(itemHref: string, currentHref: string): boolean;
  getTocItemLabel(item: object | null): string;
  findTocItem(items: object[], href: string): object | null;
  safeNavigate(navigateFn: Function | null, renderer: object | null, target: string, logTag?: string): Promise<any>;
  mount(): Promise<void>;
  unmount(): void;
  openBook(fileData: ArrayBuffer | Uint8Array | Blob, bookId: string, fileName: string, targetCfi?: string | null): Promise<void>;
  cancelPendingLoad(): void;
  loadFileByBookId(bookId: string, options?: { targetCfi?: string | null }): Promise<void>;
  discardDeletedBook(bookId: string): boolean;
  navigateTo(target: string): Promise<boolean>;
  next(): Promise<boolean>;
  prev(): Promise<boolean>;
  displayPercentage(percentage: number): Promise<boolean>;
  setLayout(layout: 'paginated' | 'scrolled'): Promise<boolean>;
}
```

**调度与渲染常量表**：

| 常量名 | 默认值 | 作用与调度策略 |
|---|---|---|
| `POST_OPEN_FOCUS_DELAY_MS` | `300ms` | 书籍打开完成后延迟聚焦时间 |
| `FILE_LOAD_RETRY_ATTEMPTS` | `3` | 刚导入书籍打开时极端 IO 延迟的防御性重试次数 |
| `CONTENT_UNIT_VERSION` | `1` | 正文统计口径版本号 |

### 4.2 ReaderPersistence (`src/reader/reader-persistence.js`)

```typescript
interface IReaderPersistence {
  mount(): void;
  unmount(): void;
  onRelocated(location: object): void;
  schedulePositionSave(bookId: string, anchor: string, percent?: number | null, observedAt?: number): void;
  flushPositionSave(): Promise<void>;
  flushReadingTime(bookId?: string): Promise<void>;
  flushSpeedSession(newStartProgress?: number | null): Promise<void>;
  flushSessionBundle(bookId?: string): Promise<BookMeta | undefined>;
  updateReadingStats(location?: object): void;
  startReadingTimer(): void;
  stopReadingTimer(notifyPeers?: boolean): void;
}
```

**持久化与统计常量表**：

| 常量名 | 默认值 | 作用与调度策略 |
|---|---|---|
| `POSITION_SAVE_DEBOUNCE_MS` | `500ms` | 真 500 ms 尾沿位置防抖写盘间隔 |
| `SPEED_MIN_PROGRESS_DELTA` | `0.001` | 有效速度会话最小进度差值 (0.1%) |
| `SPEED_MAX_PROGRESS_DELTA` | `0.30` | 有效速度会话最大进度差值 (30%) |
| `SPEED_MIN_SESSION_SECONDS` | `30s` | 有效速度会话最短持续秒数 |
| `JUMP_DETECTION_THRESHOLD` | `0.05` | 跳读判定阈值 (进度差 > 5% 判定为跳转) |
| `READING_TIMER_INTERVAL_MS` | `1000ms` | 活跃阅读计时器滴答周期 |
| `READING_TIME_FLUSH_INTERVAL_S` | `30s` | 阅读时长与速度样本聚合落盘周期 |
| `READING_STATS_UPDATE_INTERVAL_S` | `60s` | 底部 ETA 与平均字速刷新周期（前 60s 每 10s 快刷） |
| `USER_IDLE_PAUSE_MS` | `180000ms` | 无交互 3 分钟自动暂停累计，防聚焦挂机污染时长与字速 |

位置写入携带 `observedAt`（观察到该位置的时刻）与 `bookEpoch`：`EpubStorage.savePosition` / `flushSessionBundle` 优先校验当前书 `epoch`，再比较已存 `pos.observedAt`（缺少时回退 `pos.timestamp`），防止旧标签页关闭或已删除重导标签页覆盖新进度。

### 4.3 ReaderUi (`src/reader/reader-ui.js`)

```typescript
interface IReaderUi {
  mount(): void;
  unmount(): void;
  cancelReflow(): void;
  bindRuntime(runtime: IReaderRuntime, persistence: IReaderPersistence): void;
  getViewerContainer(): HTMLElement | null;
  getActiveThemeColors(theme?: string): { bg: string; color: string };
  handleKeyNav(e: KeyboardEvent): void;
  hasAnyPanelOpen(): boolean;
  closeAllPanels(): void;
  setReaderVisible(isVisible: boolean): void;
  clearReaderError(): void;
  setBookTitle(title: string): void;
  setReaderDimmed(dimmed: boolean): void;
  updateChapterTitle(chapterName: string): void;
  updateBookmarkButtonState(isBookmarked: boolean): void;
  updateReadingStatsText(text: string): void;
  updateProgressLocation(text: string): void;
  openLocalFiles(files: FileList | File[], runtime?: IReaderRuntime): Promise<void>;
  showLoading(show: boolean, message?: string): void;
  showLoadError(msg: string): void;
  updateProgress(percent: number): void;
  applyTheme(theme: string, save?: boolean): void;
  ensureFocus(): void;
  openExclusivePanel(panelElement: HTMLElement): void;
  closePanelWithOverlayCheck(panelElement: HTMLElement): void;
  syncPrefsToControls(): void;
}
```

**交互与排版常量表**：

| 常量名 | 默认值 | 作用与调度策略 |
|---|---|---|
| `RESIZE_DEBOUNCE_MS` | `250ms` | 窗口 Resize 重排与位置恢复防抖延迟 |
| `TYPOGRAPHY_REFLOW_DEBOUNCE_MS` | `200ms` | 字号/行距滑块实时样式与重排防抖延迟 |

重排上下文 `_beginReflow(owner)` 持有唯一 `_reflowOwner` 与递增 `_reflowSeq` 令牌；`_releaseReflow(token)` 仅在 `_reflowSeq === token.seq && _reflowOwner === token.owner` 时释放锁，`cancelReflow()` 在布局切换、切书与容器销毁前主动递增代次并清空 `_reflowOwner`。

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
| **Annotations** (`annotations.js`) | `init(): void`<br/>`setBook(book): void`<br/>`tryHandleLinkClick(payload): Promise<boolean> | boolean`<br/>`showFootnote(href, sourceSectionIndex, cancelToken, context): Promise<boolean>`<br/>`isBackLink(link, ctx): boolean`<br/>`isFootnoteLink(link, ctx): boolean`<br/>`close(): void`<br/>`mount(context): void`<br/>`unmount(): void` | • `_FOOTNOTE_SECTION_CACHE_LIMIT = 5` LRU 缓存<br/>• 完整保留 24 条脚注判定启发式<br/>• Method 4 先对 raw HTML 字符串预筛唯一章节再解析<br/>• 弹窗正文经 `<template>` 逐属性严格清洗后落入 `<dialog>` |

---

## 6. 加载链条与封装规范

### 6.1 `reader.html` 脚本按序加载列表

```html
<!-- 1. 底层工具、ZIP 解压与统一存储层 -->
<script src="../utils/utils.js"></script>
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
