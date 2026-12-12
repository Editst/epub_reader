# EPUB Reader 后续演进开发方案（Phase 2 – Post-3b）

> 状态：Phase 0、Phase 1、Phase 2（`cb6b738`、`61a79be`）及 Phase 3a / 3b（`e1230ef`、`6611563`）均已落地并验证，已正式发布 `v3.0.0`；Section 5（Post-3b 历史旧键清理与 `legacy-migration.js` 移除）按架构约定延后至下一小版本执行。  
> 行为总契约见 [docs/behavioral-contract.md](./behavioral-contract.md)。

---

## 1. 已完成基线与已锁定架构决策（ADR-1 ~ ADR-7）

### 1.1 已落地基线

| 阶段 | 提交哈希 | 交付与实测结果 |
|---|---|---|
| **Phase 0（基线、契约与 Spike）** | `823b153` | 新增 `docs/behavioral-contract.md`、`test/fixtures/epub_fixtures.js`（竖排 / 固定版式 / MathML / 表格注音脚注 / 恶意 XSS 5 套确定性夹具）、`test/bench/spike_sandbox_iframe.js`、`test/bench/run_bench.js`。<br>**Chrome `159.0.8154.59` 沙箱 `<iframe>` 全管线 Spike 验证通过**：`sandbox="allow-same-origin"`（禁 `allow-scripts`）下 XSS 100% 拦截；父页挂在 `iframe.contentDocument` 的 `click`/`keydown`/`selectionchange` 委托全部触发；`<a href>` `e.preventDefault()` 成功阻止跳转；`new iframe.contentWindow.CSSStyleSheet()` + `@layer epub-author` 正常生效（注意：传入父窗口 `CSSStyleSheet` 会抛 `NotAllowedError`）；0 Blob URL 泄漏、0 异常。<br>含完整清洗、资源改写、`@layer` 与 `CSS.highlights` 的 Spike P50：<br>• 《九故事》：冷开 33.4 ms｜切滚动 17.5 ms｜切分页 16.0 ms｜翻页 16.3 ms｜跨章按需 17.3 ms｜跨章预取 17.1 ms<br>• 《鱼不存在》：冷开 33.3 ms｜切滚动 16.6 ms｜切分页 16.9 ms｜翻页 16.4 ms｜跨章按需 16.0 ms｜跨章预取 14.1 ms |
| **Phase 1（低风险热路径提速）** | `18ea37b` | `src/manifest.json` 声明 `minimum_chrome_version: "120"`；`Utils.countReadingUnits` 改零分配码点状态机；`reader-persistence.js` 改真 500 ms 尾沿防抖 + 30 s 定时刷盘 + 同章跳过目录递归；`bookmarks.js` 加内存缓存；`search.js` 走 `archive.getText` 原始 XHTML 快路径 + 按书纯文本缓存 + 点击懒解析单章 CFI。<br>**验证**：`node test/run_tests.js` **375/375 pass**（含 `countReadingUnits` 全 65,536 BMP 码点逐一等价验证）；Chrome 159 实测：`countReadingUnits` P50 提速 **27x–28x**（堆增量 16.58/12.07 MB → 0.05 MB）、连续 5 次翻页存储 IPC **15 gets / 5 sets → 0 / 0**、热搜索 **1.0 ms / 0.4 ms**（命中数 59/30 精确一致且点击跳转通过）。 |
| **Phase 2（统一 IDB v5 与 UI 收敛）** | `cb6b738`, `61a79be` | 合并 `db-gateway.js` → `storage.js` 单一 IDB v5（6 表隔离 + `epoch` + `BroadcastChannel`）；新增独立 `legacy-migration.js`（升级 JSON 备份 + IDB v5 迁移 + 保留旧 `chrome.storage.local` 安全网）；`themes.css` 引入 `color-mix()` 与 WCAG AA 单测；`reader.html` 内联 `<symbol>` 精灵表与 `<dialog>`；收敛 `home.js` / `popup.js` / `reader-ui.js`。 |
| **Phase 3a（原生 EPUB 引擎上线）** | `e1230ef` | 新增 `src/engine/` 4 模块（`epub-zip.js` / `epub-anchor.js` / `epub-book.js` / `epub-renderer.js`）及 `test/suites/engine/` 单元契约集，在保留旧引擎下通过差分比对。 |
| **Phase 3b（切换默认引擎与卸载旧库）** | `6611563` | 物理移除 `src/lib/*`（-321.5 KB）与 `reader-state.js`，全量业务模块迁移至原生引擎，新增 v2.6.x 存量锚点一次性转换与 Chrome CDP `upgrade_v268_e2e.js`。<br>**实测口径**：遵循 ADR-7，保留完整注释/JSDoc 与防御守卫未作人为压缩，`src/` 第三方依赖 = **0 B**，全 `src/` **~470 KB**（较 Phase 0 基线减少 ~38%），`ownTotal` **~11,302 SLOC**（26 文件），空 `catch` = **0**；Chrome 159 实测扩展切换布局 **22.9 / 22.4 ms**（≤35 ms）、1k 高亮首绘 **1.8 / 1.4 ms**（<10 ms）、10 轮 Blob URL 泄漏 = **0**、`sandboxIframeSpike` 冷开 **33.1 / 32.4 ms**（扩展首开含存储迁移预检 **51 / 56 ms**）；v2.6.8 升级 E2E 与全量单元测试 242/242 全部通过。 |

> Phase 1 后当前 `src/` 静态基线：自研 23 文件 **10,380 SLOC / 438,372 B** + 第三方库 2 文件（`epub.min.js` + `jszip.min.js`）**321,505 B** = **759,877 B**，空 `catch` = 0。

### 1.2 已锁定架构决策记录（ADR-1 ~ ADR-7）

| 编号 | 决策项 | 已锁定结论 | 工程约束 |
|---|---|---|---|
| **ADR-1** | **总体演进路线** | 全栈原生重构（Phase 2 → 3a → 3b），最终卸载 `epub.min.js` + `jszip.min.js`（-321.5 KB）并收口至单 IndexedDB v5 | 每阶段独立可发布、可回滚 |
| **ADR-2** | **Chrome 最低版本** | `src/manifest.json` 声明 `"minimum_chrome_version": "120"` | 无 polyfill 直用 `DecompressionStream`、`CSS.highlights`、`color-mix()`、`@layer`、`@scope`、CSS Nesting、`<dialog>`、原生 MathML |
| **ADR-3** | **存量升级兼容边界** | **100% 完整保留**：笔记/高亮（含纯笔记）、书签、历史记录、时长/字速、封面、缓存文件、偏好；**放宽**：旧版精确单页进度允许按「同章节 + 百分比」近似过渡 | 彻底放弃完整 IDPF CFI 树路径解析器，改用 **DOM 唯一权威文本偏移 + W3C 引用文本自愈锚点** |
| **ADR-4** | **目录与代码结构收敛** | 合并过薄转发层（`db-gateway` → `storage`、`reader-state` → `reader-runtime`）、抽共享列表原语与共享基础 CSS、隔离一次性迁移器至 `legacy-migration.js` | 消除倒手胶水与重复样式，同步更新测试与文档 |
| **ADR-5** | **特殊书源兼容范围** | **不考虑 RTL**（列为非目标）；**竖排（`vertical-rl`）、固定版式（`pre-paginated`）、数学公式（MathML）提供基本可用兼容性** | MathML 原生保留；固定版式按视口等比居中缩放；竖排降级为安全可读滚动/纵排轴 |
| **ADR-6** | **个人自用场景裁剪** | 砍掉多端并发与过度工程（`pagehide` localStorage 逃生槽、`OffscreenCanvas` WebP 转码、`prefsRev`/`shelfRev` 版本号、`spineMetrics` 持久化、双标签崩断压测） | 改用 **升级前自动导出 JSON 备份 + 旧 `chrome.storage.local` 键延后一版清理** 兜底回滚 |
| **ADR-7** | **代码量目标性质** | **尽最大努力逼近的参考指标，非硬门禁**：全 `src/` 体积减 **~65%**，自研 SLOC 现实预期 **-40% ~ -46%** | 严禁为凑数字压缩 `annotations.js` 24 条启发式或删减容错防御 |

---

## 2. Phase 2：统一单 IndexedDB v5 + 安全备份迁移 + Home/Popup/UI 收敛

建议拆分为 **2 个原子 commit** 推进：**Commit 2A（存储与迁移）** 与 **Commit 2B（Home / Popup / UI 与样式收敛）**。

### 2.1 存储统一与并发设计（`src/utils/storage.js`，合并 `db-gateway.js`）

删除 `src/utils/db-gateway.js`，由 `EpubStorage` 直接管理单一 IndexedDB（`EpubReaderDB`, `version = 5`）6 张冷热分离表：

| Store | `keyPath` | 索引 | 字段定义与约束 |
|---|---|---|---|
| `kv` | `key` | — | `preferences`、`migrated_v5`、`migrated_anchor_v1` |
| `books` | `id` | `by_lastOpened` | `{ id, title, author, filename, lastOpened, hasFile, fileTs, epoch, pos:{ cfi/anchor, percentage, timestamp, observedAt, locator? }, time, speed:{ sampledSeconds, sampledProgress, contentUnitCount, contentUnitVersion } }` |
| `highlights` | `[bookId, id]` | `by_bookId`, `by_timestamp` | Phase 2 暂沿用 `{ bookId, id: cfi, cfi, text, color, note, timestamp }`；Phase 3b 统一转为 `{ bookId, id, s, o, e, text, prefix, suffix, color, note, timestamp, legacyCfi? }` |
| `bookmarks` | `[bookId, id]` | `by_bookId` | Phase 2 暂沿用 `{ bookId, id: cfi, cfi, chapter, progress, timestamp }`；Phase 3b 统一转为 `{ bookId, id, s, o, chapter, progress, timestamp, legacyCfi? }` |
| `covers` | `bookId` | — | `{ bookId, blob }`（存原始封面 `Blob`，Home/Popup 仅按需读取当前可见卡片封面） |
| `files` | `bookId` | — | `{ bookId, blob }`（纯二进制 `Blob`，书架、Popup 与 LRU **永不扫描此表**） |

**核心并发与生命周期约束**：
- **0 常驻 Web Locks / 0 删除墓碑 / 无死锁**：利用 IDB 规范对多表 `readwrite` 事务的天然串行隔离；`removeBook(id)` 单事务原子清空 6 表。
- **防删后重导污染（`epoch`）**：仅新建书籍或删后重导生成新 `epoch = crypto.randomUUID()`（LRU 淘汰后重导保留旧 `epoch`）；所有既有书更新事务统一校验 `book && book.epoch === expectedEpoch`。
- **防旧标签进度覆盖（`observedAt`）**：位置写盘携带 `observedAt`，仅当已存 `observedAt`（缺省回退 `timestamp`）不晚于当前值时写入。
- **连接自愈与阻塞处理**：保留 `versionchange`（主动关闭并失效缓存）、`close` 失效与指数退避重连冷却；`onupgradeneeded` 针对 `oldVersion === 4` 增量建表且不删旧表，显式处理 `onblocked`。
- **同步与落盘**：
  - `BroadcastChannel('epub-reader-sync')` 实时广播偏好/书架/删除/书签变更；
  - `visibilitychange → visible` 时执行 1 次只读事务（<0.3 ms）直接重读偏好与当前书（`!book || book.epoch !== expectedEpoch` 时立即卸载），覆盖 Tab Freezing 恢复场景；
  - `visibilitychange → hidden` 立即刷盘 + 每 30 s 定期刷盘；`localStorage` 仅存 `<200 B` 主题防闪屏镜像；
  - 抽取共用 `importEpubFiles(files, options)` 消除 `home.js` 与 `reader-ui.js` 重复导入逻辑；提供一键/自动全量 JSON 备份导出方法。

### 2.2 独立一次性迁移器（`src/utils/legacy-migration.js`）

- **职责分离**：单独成文件，未来确认迁移稳妥后可整文件删除。
- **Phase 2 迁移行为（纯存储统一，不改 `cfi` 锚点格式）**：
  1. 检测到未打标 `migrated_v5` 时，先读取全部 `chrome.storage.local` + IDB v4 数据并生成完整 JSON 备份快照（供下载或留存），随后单锁幂等执行迁移；
  2. 过滤旧 `deletedBook_<id>` 墓碑对应的孤立记录；对 `files` 中存在但不在 `recentBooks` 的未读新书按主键补齐 `fileTs`（保证首次 LRU 不误删新导入未读书籍）；
  3. **单事务原子写入 IDB v5 并写入 `kv.migrated_v5 = true`**；
  4. **旧 `chrome.storage.local` 键至少保留一个发布版本，不在 Phase 2 删除**，确保随时可回退至 v2.6.8。

### 2.3 Home / Popup / UI / CSS 收敛

- **Home (`src/home/home.js`)**：1 个 IDB 只读事务加载书架首屏；仅读取当前视口可见卡片封面；标注管理 Tab 按需分页懒加载（支持筛选/排序/原子删/全量无截断 Markdown 导出，书名/作者不转义，`finally` 释放 ObjectURL）；单卡元数据/封面异常局部降级；增量卡片刷新。
- **Popup (`src/popup/popup.js`, `src/popup/popup.html`)**：保持内联 `<style>` 与“打开文件”跳 Reader 约束；1 事务先出列表，再按需加载前 6 张封面；事件委托处理点击与带确认移除。
- **共享原语与样式**：
  - `src/utils/utils.js`：提取 ~30 行共享列表/空态/事件委托原语供 `toc` / `bookmarks` / `search` / `home` 复用（出现 ≥ 3 次）。
  - `src/styles/themes.css`：用 `color-mix()` 派生主题变量；收拢 `reader.css` 与 `home.css` 共用的按钮、空态、滑块、滚动条与 `.drag-overlay` 基础样式；补充 **4 套预设主题 WCAG AA 对比度（≥ 4.5:1）自动化单测**。
  - `src/reader/reader.html`：29 个内联 SVG 合并为 `<symbol>` 精灵表；`ImageViewer` 与 `Annotations` 全屏模态改用原生 `<dialog>` + `::backdrop`。
  - `src/reader/reader-ui.js`：以 `PREF_SCHEMA` 声明式驱动偏好同步与 `AbortController` 监听清理；**侧栏抽屉禁用 Top-Layer `popover="auto"`**（避免 `::backdrop` 物理遮挡 `z-index: 200` `.toolbar` 破坏一键切面板），保留非 Top-Layer GPU `transform` 抽屉 + ~35 SLOC 统一面板互斥控制器（切面板必收口 `Search` 后台任务）。

### 2.4 Phase 2 验收门禁

1. `test/suites/utils/legacy_migration.test.js`：覆盖 JSON 备份生成、幂等重入、墓碑孤儿过滤、未读新书 `fileTs` 保留、旧 `chrome.storage.local` 键未被破坏。
2. `test/suites/utils/storage_behavior.test.js`（合入原 `db_gateway_behavior`）：覆盖 IDB v5 单事务原子删 6 表、`epoch` 删后重导隔离、`observedAt` 防陈旧写、LRU 只删文件与 `getFile`/`addRecentBook` 零写放大、IDB 失效自愈。
3. 4 套预设主题 WCAG AA ≥ 4.5:1 自动化单测通过。
4. 更新 `test/suites/system/sys_integrity.test.js` 校验新 `<script>` 加载顺序；全量单测与 `node test/bench/run_bench.js --chrome` 全绿。

---

## 3. Phase 3a：零依赖原生 EPUB 引擎并行上线（`?engine=native`）+ 差分对照

在不影响默认 `epub.min.js` 阅读体验的前提下，落地 `src/engine/` 4 模块，并通过临时开关 `reader.html?engine=native` 与旧引擎并行运行逐章差分测试。

### 3.1 `src/engine/` 4 模块接口契约

| 模块 | 职责与公开契约 | 关键工程边界 |
|---|---|---|
| `src/engine/epub-zip.js` (~130 SLOC) | `EpubZip.open(blobOrBuf)` → `{ entries, has(path), readBytes(path), readText(path), readBlob(path, mime), close() }` | `Blob.slice` 仅读尾 64 KB 解析 EOCD/CD（不整书入堆）；按 CD `compSize`/`uncompSize` 定位 LFH 兼容 Data Descriptor；Chrome `DecompressionStream('deflate-raw')` 按需解压；路径多级归一化；ZIP64 显式检测报错 |
| `src/engine/epub-anchor.js` (~95 SLOC) | `EpubAnchor.{ buildTextIndex, offsetToRange, rangeToOffset, encodePoint, encodeRange, parse, resolveWithQuote, findNthOccurrence, capturePageStart }` | **渲染后 DOM `TreeWalker(SHOW_TEXT)` 为唯一权威坐标** `{ nodes, starts, text }`；统一编码 `"p:s:o"` / `"r:s:o:e"`；高亮采用 W3C `prefix`/`text`/`suffix`（各 ≤32 字）快路径校验与失配自愈重定位；搜索结果按章内第 `n` 次出现定位（<1 ms）；`caretRangeFromPoint` + 字符二分精准捕捉 CJK 页首 |
| `src/engine/epub-book.js` (~290 SLOC) | `EpubBook.open(source)` → `{ metadata, spine, toc, resolveHref(base, raw), getCoverBlob(), getSectionRawHtml(s), getAssetBlobUrl(zipPath), getRewrittenCss(cssPath), progressFromAnchor(s, o), anchorFromProgress(pct), ensureMetricsAndCorpus(), destroy() }` | EPUB2/3 OPF/NAV/NCX/4 级封面；竖排（`vertical-rl`）与固定版式（`pre-paginated`）元信息检测；按章懒加载资源（CSS `@import` 防环、内联 `style="url()"`、SVG `<image>`）并在 `destroy()` 按 **value** 全量 `revokeObjectURL`；`t=0` CD 字节权重即时进度（<0.1 ms，误差 ≤1.3%）；后台无 DOM 单遍扫描（含 `<script>/<style>/<noscript>/<template>/<rt>/<rp>` 与 `hidden`/`aria-hidden="true"` 跳过栈，仅产出字数/权重修正与搜索候选） |
| `src/engine/epub-renderer.js` (~490 SLOC) | `EpubRenderer.create(containerEl)` → `{ mount, loadBook, display(target), next, prev, setLayout, setSpread, setTypography, setThemeVars, setHighlights(list), setSearchHighlight(range), getCurrentLocation, on(ev, fn), destroy }` | 单持久化 `<iframe sandbox="allow-same-origin">`（禁 `allow-scripts`）；注入样式须 `new iframe.contentWindow.CSSStyleSheet()`；书内 CSS 包 `@layer epub-author`；**分级清洗**：iframe 内剥离 `<base>`/`<meta http-equiv="refresh">`/`target`/`<object>/<embed>/<iframe>` 且放行 MathML 命名空间，宿主弹窗/摘要/元数据出口执行严格白名单清洗；CSS Multi-Column 分页（双栏奇页 `.epub-tail-spacer`、高图 `break-inside: avoid`、邻章 `s ± 1` 预热）↔ 滚动 1–3 章滑动窗口（顶部增删同步补偿 `scrollTop += deltaHeight` + `@scope`）；竖排与 `pre-paginated` 视口等比居中缩放基本兼容；6 桶 `CSS.highlights` + `caretRangeFromPoint`/`comparePoint` 命中；父页委托 `click`/`keydown`/`selectionchange` 与 `<a>` `preventDefault()` |

### 3.2 Phase 3a 验收门禁

1. 新增 `test/suites/engine/` 单元测试覆盖 4 模块核心契约（含 ZIP 解析、DOM 唯一坐标与 W3C 自愈、资源释放、分页/滚动锚点保持、分级清洗）。
2. 新增自动化差分测试 `test/e2e/diff_engines.js`：在真实 Chrome 中以 `?engine=native` 与默认旧引擎对《九故事》、《鱼不存在》及 `test/fixtures/epub_fixtures.js` 全部 5 套夹具逐章比对：
   - 渲染文本 `textContent`、目录树、封面图、24 条脚注识别结果 **100% 对齐**；
   - 竖排、固定版式、MathML 夹具正常可读无崩溃/错乱；
   - 恶意 XSS 夹具 0 脚本执行、0 宿主污染；
   - 10 轮切书 Blob URL 泄漏 = 0；冷开、切布局、跨章翻页、千条高亮性能达到 Phase 0 Spike 预期。

---

## 4. Phase 3b：切换默认引擎 + 一次性锚点转换 + 卸载第三方库与历史债

### 4.1 一次性立即转换存量锚点（消除懒升级循环依赖）

在 `src/utils/legacy-migration.js` 新增锚点转换流程（以 `kv.migrated_anchor_v1` 标记）：
1. **自动安全网**：执行前自动生成完整可读 JSON 备份（复用导出能力），确保随时可回退；
2. **立即全量转换**：扫描存在高亮或书签的书籍与章节，使用 `EpubZip` + `DOMParser` 构建权威 DOM 文本索引：
   - **存量高亮与纯笔记**：按 `legacyCfi` 前缀提取章节 `s`，在权威 DOM 文本做空白归一化匹配 `hl.text`（同章重复短语以 `!/4/<step>` 粗略比值消歧），一次性写入新 `(s, o, e)` 与 `prefix`/`suffix`，主键切换为 `"r:s:o:e"`，保留只读字段 `legacyCfi` 兼容 `home.js?target=` 旧链接；
   - **存量书签**：按 `s` + `progress` 转换为 `"p:s:o"`，保留 `legacyCfi`；
   - **存量旧阅读进度**：首次开书按 `legacyCfi` 提取的 `s` + `percentage` 近似落位，翻页一次即升级为精确 `"p:s:o"`。
3. 转换完成后，运行期业务模块（`highlights.js`、`bookmarks.js`、`reader-runtime.js`）**零旧 CFI 兼容分支**。

### 4.2 卸载第三方库与结构收敛

- **删除第三方库**：物理移除 `src/lib/epub.min.js` 与 `src/lib/jszip.min.js`（-321.5 KB），移除 `?engine=native` 临时开关。
- **合并与删减**：
  - 将 `src/reader/reader-state.js` 合并入 `src/reader/reader-runtime.js`（删除 5 个 `epub.js` 重排锁、`PositionLocator`、17 点螺旋探测、`locations` 状态机与 4-RAF 锁）；
  - `annotations.js` 原样保留 24 条脚注启发式（守 F10 零退化），仅删除手写相对路径/Spine 索引、重复跨章加载、三次序列化清洗，Method 4 改在原始 XHTML 缓存上字符串定位唯一章节再单章解析；
  - `highlights.js` 对接 `CSS.highlights` + W3C 双锚定；`search.js` 对接章内第 `n` 次 DOM 定位 + `CSS.highlights('search-hit')`；`toc.js` 以 `resolveHref().zipPath` 作 `Map` 键；`bookmarks.js` 对接 `(s, o)` 坐标。

### 4.3 测试重写与文档同步

- **行为级测试重写**：将强耦合 `rendition`/`locations`/`locator`/`_correctRestoredPage` 的旧测试（`reader_runtime.test.js`、`reader_persistence.test.js`、`reader_modules_behavior.test.js` 中相关用例）按 `docs/behavioral-contract.md` 重写为面向 `EpubBook`/`EpubRenderer` 行为契约的测试，精简测试冗余。
- **文档与发布同步**（按 `AGENTS.md` §8 规范）：同步更新 `AGENTS.md`、`docs/architecture.md`、`docs/ROADMAP.md`（清理已随本方案解决的 `M3`、`M12` 等技术债，评估 `M6`）、`README.md`、`CHANGELOG.md`、`src/manifest.json` 版本号、`sys_manifest.test.js` 与 `sys_integrity.test.js`。

### 4.4 Phase 3b 最终 Go/No-Go 门禁

1. **存量镜像升级 E2E**：含真实高亮/纯笔记/书签/历史的 v2.6.8 镜像升级后，100% 笔记、书签、历史保留且正文高亮准确渲染，`home.js?target=` 跳转正常。
2. **Chrome 159 E2E（`real_browser.js` + `run_bench.js --chrome`）**：重开位置视觉一致、切布局 ≤ 35 ms、冷开首帧 ≤ 45 ms、1,000 条高亮首绘 < 10 ms、10 轮切书 Blob URL 泄漏 = 0、恶意 EPUB 0 越权执行。
3. **代码质量门禁**：第三方库 = 0 B，全 `src/` ≤ 270 KB（~-65%），自研常态核心 SLOC 尽最大努力收敛至参考区间（~5,500–6,050，-40% ~ -46%），空 `catch` = 0，全部单测全绿。

---

## 5. Post-3b 收尾（稳定使用一版后的小版本）

1. 清理仍保留在 `chrome.storage.local` 的历史旧键；
2. 整文件删除 `src/utils/legacy-migration.js`，并从 `reader.html` / `home.html` / `popup.html` 移除对应 `<script>`；
3. 同步更新 `sys_integrity.test.js` 依赖顺序校验与文档。

---

## 6. 目标文件树、`<script>` 加载顺序与 SLOC 参考预算

### 6.1 终态 `<script>` 加载顺序（无构建，按顺序同步加载）

- **`src/reader/reader.html`**：`utils/utils.js` → `utils/storage.js` → `engine/epub-zip.js` → `engine/epub-anchor.js` → `engine/epub-book.js` → `engine/epub-renderer.js` → `reader/image-viewer.js` → `reader/annotations.js` → `reader/toc.js` → `reader/search.js` → `reader/bookmarks.js` → `reader/highlights.js` → `reader/reader-ui.js` → `reader/reader-persistence.js` → `reader/reader-runtime.js` → `reader/reader.js`
- **`src/home/home.html`**：`styles/themes.css` + `home/home.css`；`utils/utils.js` → `utils/storage.js` → `home/home.js`
- **`src/popup/popup.html`**：内联 `<style>`；`utils/utils.js` → `utils/storage.js` → `popup/popup.js`

*(注：在 Phase 2 至 Post-3b 过渡期，`utils/legacy-migration.js` 紧随 `utils/utils.js` 之后加载。)*

### 6.2 逐文件 SLOC 参考预算（非硬门禁，严禁压行凑数）

| 分类 | 文件 | Phase 0 基线 SLOC | 终态参考 SLOC | 说明 |
|---|---|---:|---:|---|
| 第三方库 | `epub.min.js` + `jszip.min.js` | *(321.5 KB)* | **0** | Phase 3b 彻底卸载 |
| 工具与存储 | `db-gateway.js` | 160 | **0** | 并入 `storage.js` |
| | `utils.js` | 188 | **~195** | 零分配 `countReadingUnits` + 共享列表原语 |
| | `storage.js` | 872 | **~315** | 单 IDB v5 6 表 + 自愈 + `epoch` + `BroadcastChannel` + JSON 备份 |
| | `legacy-migration.js` | 0 | **~120 → 0** | 过渡期独立文件，Post-3b 整文件删除 |
| 原生引擎 | `engine/epub-zip.js` | 0 | **~130** | EOCD/CD + `Blob.slice` + `DecompressionStream` |
| | `engine/epub-anchor.js` | 0 | **~95** | DOM 唯一权威坐标 + W3C 双锚定自愈 + 第 `n` 次定位 |
| | `engine/epub-book.js` | 0 | **~290** | OPF/NAV/NCX + 懒资源/revoke + CD 权重 + 近似扫描 |
| | `engine/epub-renderer.js` | 0 | **~490** | 单持久化沙箱 iframe + `@layer` + 分页/滚动 + 特殊兼容 + `CSS.highlights` |
| Reader 核心 | `reader-state.js` | 155 | **0** | 并入 `reader-runtime.js` |
| | `reader-runtime.js` | 1,072 | **~340** | 串行开书 + 导航守卫 + 邻章预取 + 纯状态工具 |
| | `reader-persistence.js` | 720 | **~195** | 500 ms 防抖 + `hidden`/30s 刷盘 + 计时 + `observedAt` |
| | `reader-ui.js` | 1,032 | **~410** | `PREF_SCHEMA` + 非 Top-Layer 抽屉互斥 + iframe 桥接 |
| | `reader.js` | 74 | **~60** | 装配入口（<120 行） |
| 功能模块 | `annotations.js` | 961 | **~580** | 原样保留 24 条启发式，删胶水与 Method 4 重解析 |
| | `highlights.js` | 592 | **~250** | `CSS.highlights` + W3C 双锚定 + iframe 坐标换算 |
| | `search.js` | 300 | **~145** | 扁平内存候选 + 章内第 `n` 次定位 + `CSS.highlights` |
| | `image-viewer.js` | 220 | **~115** | `<dialog>` + `setPointerCapture` + 0.2x–8x |
| | `bookmarks.js` | 194 | **~95** | 内存同步缓存 + `(s, o)` 跳转 |
| | `toc.js` | 148 | **~75** | 3 级树 + `zipPath` O(1) Map |
| 书架与弹窗 | `home.js` / `popup.js` | 787 | **~440** | 1 事务首屏 + 懒标注 + 可见封面 + 全量导出 |
| CSS / HTML | `themes.css` + `reader/home/popup` + `manifest.json` | 2,669 | **~1,438** | 共享基础 CSS + `color-mix()` + SVG `<symbol>` + `<dialog>` |
| **合计** | **自研常态核心（不含已退休迁移器）** | **10,144** | **~5,658** *(5,500–6,050)* | **-40% ~ -46%**；全 `src/` 体积 **~240–270 KB（~-65%）** |

---

## 7. 验证命令速查

```powershell
$NODE = "$env:APPDATA\fnm\node-versions\v24.14.0\installation\node.exe"
& $NODE test/run_tests.js                    # 全量单元测试
& $NODE test/bench/spike_sandbox_iframe.js    # 沙箱 iframe 事件/XSS/全管线真机 Spike
& $NODE --expose-gc test/bench/run_bench.js --chrome  # 静态指标 + Node 微基准 + Chrome 159 E2E 跑分
```
