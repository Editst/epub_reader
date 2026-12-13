# EPUB Reader v3.0.0 全生命周期验收审计与修复落地方案

> 状态：替代已退休的 `docs/redesign-plan.md`（并承接其 Post-3b 遗留收尾计划）。  
> 审计基准：`v3.0.0`（commit `8654cd1`），对照 [docs/behavioral-contract.md](./behavioral-contract.md)、Chrome `159.0.8154.59` 真机全生命周期实测与静态源码全量审查。

---

## 1. 文档定位与验收基线汇总

本方案记录 `v3.0.0` 原生 EPUB 引擎与 IndexedDB v5 落地后的真实质量状态，定位全部阻断级（P0）、高优先级（P1）及边界/文档级（P2）缺陷，给出分批原子修复路线、可选安全瘦身预算与最终 Go/No-Go 门禁。

### 1.1 核心指标对照（Phase 0 基线 vs 原方案目标 vs v3.0.0 实测）

| 指标维度 | Phase 0 基线 | 原方案目标（§4.4 / §6.2） | v3.0.0 实测（`8654cd1`） | 结论 |
|---|---:|---:|---:|---|
| 第三方库体积 | 321,505 B | 0 B | **0 B** | **PASS** |
| 全 `src/` 体积 | 751,192 B | ≤ 270 KB (~-65%) | **473,735 B** (-36.9%) | **FAIL** (+203 KB) |
| 自研常态核心 SLOC（不含迁移器） | 10,144 | ~5,658 (5,500–6,050) | **10,871**（+7.2%；含 `legacy-migration.js` 522 SLOC 合计 **11,393 SLOC / 26 文件**） | **FAIL** |
| 空 `catch` / 注释占位符 / `?v=` | 0 / 0 / 0 | 0 / 0 / 0 | **0 / 0 / 0** | **PASS** |
| 扩展冷开首帧 (`openToFirstRenderMs`) | 73 / 152 ms | ≤ 45 ms | **54 ms**（《九故事》）/ **68 ms**（《鱼不存在》）；`wall` **79.7 / 104.3 ms** | **FAIL**（受 23 次 IDB 事务含 12 次重复 `kv` 拖慢） |
| 后台 `locations` 阻塞 | 1,457 / 2,769 ms | 0 ms | **0 ms** | **PASS** |
| 布局切换（分页 ↔ 滚动） | > 100 ms | ≤ 35 ms | **13.1–24.4 / 12.8–29.2 ms** | **PASS** |
| 翻页耗时（`pageTurnMs` P50 / Max） | 38.5 / 40.7 ms | ~16 ms | P50 **15.1 / 23.2 ms**；Max **186.1 / 97.1 ms** | **PARTIAL**（跨章存在尖刺） |
| 全文搜索（冷 / 热） | 61 / 72.2 ms | < 5 ms | **1.0 / 1.4 ms**（提速 50–60x），但语料含 XML 声明污染 | **FAIL**（正确性破损） |
| 1,000 条高亮首绘 | ~80+ ms | < 10 ms | **1.5 ms**（不含 rAF；`CSS.highlights` 正常） | **PASS** |
| 10 轮切书 Blob URL / DOM 泄漏 | — | 0 | Blob URL **0**；DOM GC 后 `1742 → 1783`（堆 `1.75 → 2.06 MB`） | **PASS** |
| 恶意 XSS 沙箱隔离 | — | 0 脚本执行 | `sandbox="allow-same-origin"` 脚本执行 **0**；但 `@layer` `!important` 击穿主题（`bodyBg = rgb(255,0,0)`） | **PARTIAL** |
| v2.6.8 升级 E2E | — | 100% 保留 | `test/e2e/upgrade_v268_e2e.js` 通过，但漏测 LRU 淘汰书与多标签并发 | **PARTIAL** |
| 全量单元测试 & `real_browser.js` | 375 pass | 全绿 | 单测 **244/244 pass**（少 131 例）；`test/e2e/real_browser.js` **5 处必败** | **FAIL** |

### 1.2 真机实测已证伪的静态疑点（避免无效改动）

1. **`<dialog id="annotation-popup">` 居中位置**：Chrome 159 实测 `centerOffsetPx: { dx: 0, dy: 0 }`（在 `1280x900` 视口居中无偏移），仅存在双层遮罩问题（见 `P1-14`）。
2. **`run_bench.js` 末尾 `domNodes: 9,653`**：实测 10 轮切书后未 GC 时瞬态 DOM 为 `3,277`，触发 GC 后回落至 `1,783`（基线 `1,742`），不存在真 DOM 节点持续泄漏。

---

## 2. 问题分级台账（P0 / P1 / P2）

### 2.1 P0 — 阻断功能 / 状态死锁 / 数据丢失（8 项）

| 编号 | 生命周期阶段 | 问题与根因 | 精确位置 | Chrome 159 实测 / 代码证据 |
|---|---|---|---|---|
| **P0-1** | 阅读 / 进度跳转 | **进度条拖动丢弃章内 `ratio`，始终跳回章首 `o=0`**。`EpubBook.anchorFromProgress(pct)` 返回 `{ s, ratio }`，而 `displayPercentage()` 读取不存在的 `res.anchor`/`res.o`，永远构造 `p:s:0`。 | `src/reader/reader-runtime.js:685-695`<br>`src/engine/epub-book.js:539-556` | 拖至 **50%**（应落第 9 章 `ratio = 0.661`），实际落 `spineIndex: 9, page: 1/19, offset: 1, percentage: 40.4%`。 |
| **P0-2** | 阅读 / 排版设置 | **滑块拖动 200ms 内切换字体或缩进导致 `state.isResizing` 永久死锁**。`fontFamilySelect` / `paragraphIndentCheckbox` 的 `change` 清除了 `_typographyDebounceTimer`，但未重置 `state.isResizing = false`，此后全部翻页与落盘永久拦截。 | `src/reader/reader-ui.js:674-761`<br>`src/reader/reader-runtime.js:616`<br>`src/reader/reader-persistence.js:249` | 实测 `permanentlyDeadlocked: true`（点下一页按钮与按 `ArrowRight` 均停留在 `p:4:1`）。 |
| **P0-3** | 阅读 / 滚动模式 | **向上 `prepend` 上一章后 `chapterIndices` Map 顺序错乱，位置/TOC/进度/书签全面错指**。`prepend` 第 4 章时 `chapterIndices.set(4, ...)` 插到尾部形成 `[5, 6, 4]`，`getCurrentLocation()` 按 Map 插入序率先命中第 5 章。 | `src/engine/epub-renderer.js:352-366`<br>`src/engine/epub-renderer.js:569-571` | 实测 DOM `[3, 4, 5]` 滚至第 4 章正文时，`reportedSpineWhileViewingCh4: 5`。 |
| **P0-4** | 阅读 / 全文搜索 | **搜索语料与渲染后 DOM 坐标 5 维不同源，XML/DOCTYPE 声明泄漏进语料与字数**。`tagRe` 漏匹配 `<?xml?>`/`<!DOCTYPE>`；`_decodeEntities` 仅解 6 种实体且将 `&nbsp;` 转普通空格；块标签插空格；隐藏/`<rt>` 跳过栈嵌套提前弹栈；与渲染后 `TreeWalker` 坐标不一致。 | `src/engine/epub-book.js:83-144`<br>`src/engine/epub-anchor.js:10-40, 202-217`<br>`src/reader/search.js:194-207` | 《九故事》搜 `"xml"` 命中 **13 条**（每章 1 条，摘要为 `...<?xml version="1.0"...><!DOCTYPE html...`）；搜 `"1.0"` 命中 **13 条**。 |
| **P0-5** | 阅读 / 分页模式 | **分页双栏奇数内容宽度下每页 1px 累计偏移劈字 + iframe 滚轮绕过 `navLock`**。`colWidth = Math.floor((innerWidth - 48)/2)` 比浏览器均分列宽小 0.5px/列；`_scrollToOffsetInChapter` 漏减 `STAGE_PADDING_X (40)`；iframe `wheel` 直接调内部 `next()`/`prev()` 绕过并发队列与 150ms 防抖。 | `src/engine/epub-renderer.js:188-193`<br>`src/engine/epub-renderer.js:339-343`<br>`src/engine/epub-renderer.js:681-686` | 奇数 `innerWidth` 下 `columnStepPx` 每页差 1px，翻 30–50 页后文字劈裂；连续滚轮绕过 `navLock` 触发并发渲染竞态。 |
| **P0-6** | 升级迁移 / 多标签 | **跨标签并发 `LegacyMigration` 覆写 `epoch` + LRU 淘汰书永久跳过锚点迁移 + 同坐标主键碰撞丢记录**。`_runMigration` 写入事务内未二次查 `migrated_v5`；无 `files` 的旧书被跳过却无条件写 `migrated_anchor_v1 = true`，重导后旧高亮 `Number(hl.s)` 为 `NaN` 100% 不可见；同 `(s,o,e)` 或 `(s,o)` 主键碰撞静默覆盖。 | `src/utils/legacy-migration.js:223-231`<br>`src/utils/legacy-migration.js:289-347`<br>`src/utils/legacy-migration.js:529-564`<br>`src/engine/epub-renderer.js:268-270` | 静态路径实证：IDB `[bookId, id]` 覆盖丢记录；无整数 `s` 的记录 `chapterIndices.get(NaN)` 恒为 `undefined`。 |
| **P0-7** | 持久化 / 并发写入 | **`updateHighlights` / `updateBookmarks` 跨 3 个独立 IDB 事务，跨标签页并发必发生 Lost Update**。`_updateBookChildRecords` 分开执行读元数据、读列表、执行同步 mutator、全量删重写，仅靠单页内存队列串行。 | `src/utils/storage.js:611-613, 681-683`<br>`src/utils/storage.js:1082-1116` | Home 删标注与 Reader 增高亮并发时，后提交者用旧快照全量覆写抹除先提交者；同页 `saveHighlights` 与 `updateHighlights` 亦未互斥。 |
| **P0-8** | 首页 / 主题可读性 / E2E | **Home 标注徽章与主题控件严重违反 WCAG AA（最低 1.17:1）+ `real_browser.js` 5 处必败**。亮色徽章把浅高亮色直接当文字色配 20% 混色底（黄 1.17:1、绿 1.50、蓝 1.57、红 1.87），暗色纯笔记 2.59:1，dark 搜索按钮白字配 `#ff6b81` 仅 2.74:1；`real_browser.js` 残留 `locator` / `EpubStorage._get` / `getAllBookIds` 等已删除接口。 | `src/home/home.js:518-540`<br>`src/styles/themes.css:26-116`<br>`src/home/home.css:106-107, 497-498`<br>`src/popup/popup.html:201, 234`<br>`test/e2e/real_browser.js:733-985` | 精确 WCAG 2.1 计算实证；`test/suites/ui/ui_styles.test.js` 仅测 4 对基础文字色导致全数漏检；`real_browser.js` 调用不存在方法必抛 `TypeError`。 |

### 2.2 P1 — 显著功能缺陷 / 性能退化 / 契约违背（15 项）

| 编号 | 问题描述与根因 | 精确位置 | 实测 / 影响说明 |
|---|---|---|---|
| **P1-1** | **`EpubStorage.connect()` 无内存短路缓存导致 IDB 事务翻倍**：每次 `connect()` 均重跑 `LegacyMigration.ensureMigrated` 查询 `kv`。 | `src/utils/storage.js:173-179`<br>`src/utils/legacy-migration.js:351-366` | 打开 1 本书触发 **23 次事务（12 次重复 `kv`）**，Home 加载 6 本书触发 **11 次事务（4 次 `kv`）**，拖慢冷开首帧至 `54–68 ms`。 |
| **P1-2** | **打开已有书与刷盘均不更新 `lastOpened` + `speedSample`/`speedPatch` 互斥**：正在持续阅读的旧书在导入新书时会被 `enforceFileLRU(10)` 按过时 `lastOpened` 误淘汰；`flushSessionBundle` 中 `else if` 导致同时传参静默丢 `speedPatch`。 | `src/utils/storage.js:530-572, 916-920`<br>`src/reader/reader-runtime.js:388-401, 568-609` | 活跃阅读书目被误删二进制；“最近阅读”排序不随重开刷新。 |
| **P1-3** | **`@layer epub-author` 内 `!important` 反超用户主题 + 未覆盖正文子元素**：按 CSS Cascade Level 5，layered `!important` 优先于 unlayered `!important`；`userSheet` 仅设 `html, body`，作者对 `p`/`div`/`span` 的颜色与字号规则直接生效。 | `src/engine/epub-renderer.js:228-240`<br>`src/engine/epub-renderer.js:472, 500` | `fixture_malicious_xss.epub` 中 `body { background: red !important; }` 实测击穿背景为 **`rgb(255, 0, 0)`**；黑夜模式出现黑底黑字、字号滑块失效。 |
| **P1-4** | **高亮笔记弹窗左侧裁切 & 点击已有高亮浮条盖住正文**：`handleAddNote` 传 `tbRect.left` 给居中（`translateX(-50%)`, 300px）弹窗且未夹紧；`handleHighlightClick` 传 `preferBelow=true` 设 `top = rect.bottom + 10` 但保留 CSS `translateY(-100%)`。 | `src/reader/highlights.js:130-139, 286-287`<br>`src/reader/reader.css:1264-1268` | 实测 `notePopupRect: { left: -83, width: 300, clippedLeft: true }`；点击已有高亮时浮条 `[240..286]` 覆盖正文 `[260..286]`（`overlapsHighlight: true`）。 |
| **P1-5** | **设置面板未纳入右侧互斥队列**：打开搜索或书签面板后点击设置，后者仅叠加 `.open` 而未关闭前者，DOM 靠后的搜索/书签完全遮挡设置面板。 | `src/reader/reader-ui.js:460-489`<br>`src/reader/reader.html:89, 173, 182` | 实测同时出现 `searchClasses: "bookmarks-panel open"` 与 `settingsClasses: "settings-panel open"`。 |
| **P1-6** | **开书首屏书签按钮永不点亮**：`openBook()` 在 `L481` 调用 `persistence.onRelocated()` 早于 `L491` 置 `state.isBookLoaded = true`，导致 `_updateBookmarkButtonState()` 直接早退。 | `src/reader/reader-runtime.js:480-491`<br>`src/reader/reader-persistence.js:315-316` | 实测 `savedBookmarks: 1` 页刷新重开至同锚点 `p:4:1`，`btnClassAfterReload` 退化为 `"toolbar-btn"`（无 `active`）。 |
| **P1-7** | **`<dialog open>` 未屏蔽底层快捷键 + iframe 聚焦时 `T`/`F` 失效**：看图或读脚注弹窗时，按方向键/`Space`/`S`/`B`/`H`/`O` 仍穿透控制正文与侧栏；iframe 内仅转发给 `ui.handleKeyNav` 不触发目录/搜索。 | `src/reader/reader-ui.js:503-533`<br>`src/reader/toc.js:42-49`<br>`src/reader/search.js:79-88`<br>`src/reader/reader-runtime.js:429-431` | 实测图片弹窗打开期间按 `ArrowRight` 将正文从 `p:4:1` 翻至 `p:4:740`，按 `s` 弹出后台设置面板。 |
| **P1-8** | **`resolveHref` 对 URL 编码或大小写路径返回 `spineIndex: -1`**：`_matchExistingZipPath` 被内部解编码的 `zip.has(cand)` 提前短路返回未规范化路径，随后查不到 `spineIndexByZipPath`。 | `src/engine/epub-book.js:288-291, 316`<br>`src/engine/epub-book.js:339-388` | 含 `%20`/中文编码或大小写差异的目录/内链完全无法跳转，且 `uncompSize` 权重退化为 `1024`。 |
| **P1-9** | **`capturePageStart` 探测点过深 + 竖排误判频发且交互失效**：探测点 `(80, 60)` 落第 2 行中段；超长文本节点二分非单调出错时返回 0；任意 CSS 字符串匹配 `writing-mode: vertical-rl` 即误判整本竖排；`vertical-rl` 下 `totalPages` 锁死为 `1` 且滚动写死垂直轴。 | `src/engine/epub-anchor.js:219-290`<br>`src/engine/epub-book.js:601-617`<br>`src/engine/epub-renderer.js:309, 681-696` | 实测 `fixture_vertical.epub` 开书首页即报 `anchor: "p:0:85", percentage: 91.4%`；竖排翻页跳过整章。 |
| **P1-10** | **`_resolvePointToOffset` 元素选区误判 + 高亮点击空白误触发**：`compareDocumentPosition & 4` 对后代文本节点（`20 & 4 !== 0`）误命中，三击/跨段选区被截断为 0；点段尾空白未验 `getClientRects()` 且未验 `sel.isCollapsed` 误触高亮弹窗。 | `src/engine/epub-anchor.js:75-93`<br>`src/engine/epub-renderer.js:612-637` | 跨元素/段尾划词偏移错乱，划词松手或点击行末空白弹出编辑框。 |
| **P1-11** | **资源改写与异步布局 4 处漏洞**：① `getAssetBlobUrl` 无并发 in-flight Promise 去重致重复解压与旧 Blob URL 覆写泄漏；② 内联 `<style>` `url()`/`@import` 未重写；③ 异步图片解码撑开列数后不重算 `totalPages` 截断章尾；④ 滚动顶部回收章漏算 48px `margin-bottom`，且连续短章总高低于视口时无滚动条死锁无法加载下章。 | `src/engine/epub-book.js:442-453`<br>`src/engine/epub-renderer.js:87-91, 308-327, 528-585` | 含图或短章章节截断、卡死或发生资源 404/Blob URL 泄漏。 |
| **P1-12** | **`EpubZip.inflateRaw` Unhandled Rejection + 目录条目过滤失效**：`writer.write/close` 未 `await` 捕获异常；`normalizeZipPath` 提前剥尾 `'/'` 致 `!name.endsWith('/')` 恒为 `true`。 | `src/engine/epub-zip.js:63-73`<br>`src/engine/epub-zip.js:138-143` | 损坏 deflate 流或 0 字节 method=8 条目引发未处理拒绝；ZIP 目录项混入 `entries`。 |
| **P1-13** | **跨标签页同步 4 处断裂 + 残留 `chrome.storage.onChanged` 死代码**：`removeAllBooks` 清空书架不通知 Reader 卸载；`home.js` 仅在切回可见时刷新（Popup 删书不同步）且不监听 `prefs`；`bookmarks.js`/`highlights.js` 零订阅；`home.js`/`reader-ui.js` 残留旧监听被旧测试锁死。 | `src/utils/storage.js:245-252, 955-967`<br>`src/reader/reader.js:84-87`<br>`src/home/home.js:704-733`<br>`src/reader/reader-ui.js:959-965`<br>`test/suites/reader/reader_entry.test.js:48-53` | 多标签与 Popup 联动状态失步，保留永不触发的废弃监听。 |
| **P1-14** | **自定义主题不同步 + 对比度回退 1.8:1 + 剥离 `<body>` 属性 + 双层/错层遮罩**：`custom` 主题不更新宿主页 CSS 变量；`ensureReadableTheme()` 阈值 2.5 且按 `luminance > 0.5` 对 `#b8b8b8` 选 `#f3f4f6`（1.8:1）；原生渲染剥离 `<body>` 的 `name`/`class` 致 FB2 脚注失效；`annotation-popup` 开启双层遮罩；`themes.css:204` 特异性压制 `reader.css:848` 致图片预览双层遮罩失效。 | `src/reader/reader-ui.js:375-421, 656-671`<br>`src/engine/epub-renderer.js:400-407`<br>`src/reader/annotations.js:406-407, 698-726, 1215-1223`<br>`src/styles/themes.css:204-205` | 实测 `doubleOverlayActive: true`；自定义与 FB2 场景视觉退化。 |
| **P1-15** | **LRU 淘汰态处理缺失 + Home 拖放并发锁死 + 封面串写**：Popup 与 Home 标注页对 `hasFile === false` 无标记；`loadFileByBookId` 仍执行 5×200ms = 1s 空转重试；Home 导入期间再拖放卡死 `#btn-upload` 为 `"导入中..."` 且混合拖放丢弃非法文件提示；`saveCover` 未传 `expectedEpoch`。 | `src/popup/popup.js:85-91`<br>`src/home/home.js:191-197, 255-290`<br>`src/reader/reader-runtime.js:507, 574-604` | 实测 Popup `hasEvictedBadge: false`；删书竞态可复活孤儿封面。 |

### 2.3 P2 — 边界加固、安全卫生与文档/测试债务（摘要）

1. **安全与协议边界**：
   - `src/reader/annotations.js:422-446, 1184`：`_POPUP_BLOCKED_TAGS` 漏封 `title/xmp/noembed/noframes/plaintext/noscript` 且先写入 `template.innerHTML` 再以 `this.body.innerHTML` 二次序列化，应直接 `this.body.replaceChildren(template.content)` 消除 mXSS 面；切章未置 `cancelToken.cancelled = true`（`L1294`）。
   - `src/engine/epub-renderer.js:62, 93-112, 601-609, 802-809, 878-895`：`meta[http-equiv="refresh" i]` 缺大小写不敏感；`<audio>`/`<video>`/`<source>`/`<picture>`/`srcset`/`poster` 未改写且 `manifest.json` 缺 CSP `media-src`；`pre-paginated` 在 `resize()` 未重算缩放；外链/SVG `<a xlink:href>` 未妥善拦截；`destroy()` 漏清 `scrolledCssMap` 与定时器句柄。
   - `src/engine/epub-zip.js:87-94, 124, 138, 174-185`：EOCD 未验 `commentLen` 对齐文件尾、未拦截加密条目 `flags & 1` 与非 UTF-8 `!(flags & 0x800)`、`normalizeZipPath` 建表截断真实 `#`/`?`。
   - `src/utils/storage.js:158-160, 1109`：`request.onblocked` 无超时拒绝致 `_dbPromise` 可能永久挂起；`.catch(() => undefined)` 使错误日志 branch 成为死代码。
   - `src/utils/utils.js:162-167`：`sanitizeColor('')`/`null`/`undefined` 返回 `'transparent'` 与 JSDoc 不符且未 `.trim()`。
   - `src/utils/legacy-migration.js:131-144, 190, 213-217, 275, 318-323`：`stepHint` 取第 0 段固定 `4` 致 `0.10–0.15` 失真、`getChapterIndex` 未剥内联 `<style>`、重跑覆盖初次备份快照。
2. **交互与生命周期边界**：
   - `src/reader/reader-persistence.js:41, 176-192, 358-366, 467-486`：缺 `pagehide`、`unmount()` 漏刷时长/速度、裸传空串 `bookEpoch`、`sessionStart` 用墙钟未剔除可见失焦挂机（导致 ETA 暴涨）、纯图无字书（`totalUnits === 0`）永久显示 `"估算中"`。
   - `src/reader/reader-ui.js:25, 94, 305-313, 683-705, 824-840`：缺失 `AGENTS.md` §3 要求的 `_reflowOwner` 机制且重排后 `relocated` 被 `isResizing=true` 吞掉；`_applyExternalPreferences` 切布局早退漏更新其它偏好并产生广播回声；`setSpread` 绕过 `navQueue`；scrolled 重排不恢复锚点。
   - `src/reader/image-viewer.js:82-106`：缺双击缩放/重置；同时绑定 `pointermove`+`mousemove` 且缺 `pointercancel`；SVG `<image>` 缺 `xlink:href` 清理。
   - `src/reader/search.js:160-172`：新搜索未先调 `clearSearchHighlight()`。
   - `src/reader/bookmarks.js:46-49`：侧栏删书签未用 `isBookmarked()` 按 ±0.5% 容差同步按钮状态。
   - `src/reader/toc.js:97-109` & `src/reader/reader-runtime.js:108-110`：同章多 `#fragment` 目录项无法分别高亮；`isTocHrefMatch` 纯文件名兜底会误匹配不同目录同名文件。
   - `src/reader/highlights.js:116` & `src/reader/reader-ui.js:101, 247`：`.flip` 弹窗可被 52px 顶栏遮挡；存在 `THEME_MIRROR_KEY` 只写不读死路径及 `epub.js` 过时注释。
3. **文档漂移（共 10 处）与测试退化（375 → 244，-131 用例）**：
   - `docs/architecture.md` 存在 `getAllBookIds()`（不存在）、`exportBackupJson()` 返回类型（写 `object` 实为 `string`）、`isTocHrefMatch` 参数顺序颠倒、`FILE_LOAD_RETRY_ATTEMPTS`（写 2 实为 5）、`READING_TIME_FLUSH_INTERVAL_S`（写 10 实为 30）、`BookmarkItem.progress`（写 `0-100` 实为 `0-1`）、`homeTheme` 写 4 值（实仅 `light|dark`）、`ImageViewer.hookRenderer`/`Annotations.hookRenderer`（已删）及 `_reflowOwner`（代码缺失）等漂移。
   - `test/suites/engine/epub_renderer.test.js`（4 例）100% 为静态源码字符串检查，无运行态校验；`reader_runtime.test.js`（54→6）、`reader_persistence.test.js`（44→10）、`storage_behavior.test.js`（61→22）、`highlights_behavior.test.js`（21→10）丢失并发串行、计时聚焦边界、事务中止与跨页同步核心用例；`reader_state.test.js` 与 `db_gateway_behavior.test.js` 被整删未合入等效覆盖。

---

## 3. 分批次落地方案（Batch 1 – Batch 4）

> 遵循 `AGENTS.md` 协作原则：每个批次对应独立原子提交，禁止 `TODO`/占位函数/空 `catch`，仅改需求作用域内代码，完备测试验证通过后推进下一批。

### 3.1 Batch 1：原生引擎与阅读核心 P0/P1 修复

**目标与覆盖范围**：解决 `P0-1`、`P0-3`、`P0-4`、`P0-5`、`P1-3`、`P1-8`、`P1-9`、`P1-10`、`P1-11`、`P1-12` 及引擎安全/生命周期 P2 项。

| 文件 | 具体修改清单 | 关键实现与复杂度/边界说明 |
|---|---|---|
| `src/engine/epub-zip.js` | 1. `_inflateRaw` 显式 `await` 并捕获 `writer.write`/`writer.close` 异常。<br>2. 目录识别改为检查原始未裁剪名 `!rawName.endsWith('/') && !rawName.endsWith('\\')`；CD 建表对真实 ZIP 文件名保留完整字面仅修 `\` 与前置 `/`。<br>3. 暴露 `resolveCanonicalPath(path)` 返回已存在条目的规范 key；增加 EOCD `commentLen` 对齐、CD 单项及 LFH `dataStart + compSize <= totalSize` 越界校验，显式拦截 `flags & 1` 加密条目与多卷文件，对非 UTF-8（`!(flags & 0x800)`）保留兼容解码或警示。 | 消除 0 字节 deflate 或损坏压缩流的 Unhandled Rejection；彻底剔除 ZIP 目录伪条目；$O(1)$ Map 查找无性能回退。 |
| `src/engine/epub-anchor.js` | 1. 修正 `_resolvePointToOffset`：区分 `targetChild` 存在与 `container` 末尾，按 `(pos & 4) && !(pos & 16)` 避免命中后代文本节点。<br>2. 修正 `capturePageStart`：探测点改用内容区左上角（竖排右上角）偏 `+8px` 且校验返回 rect 在视口内；分页二分查找区分 `r.right <= left + 2` 与 `r.left >= right` 恢复单调性。<br>3. 为 `buildTextIndex` 补充与正文一致的不可见节点过滤（`<script>`/`<style>`/`<noscript>`/`<rt>`/`<rp>`/`[hidden]`/`[aria-hidden="true"]`）与 `resolveWithQuote` `-Infinity` 初值、空白归一化消歧，防止 `p:NaN:0` 与 `"p::0"`。 | 二分查找严格保持 $O(\log N)$；节点过滤仅影响极少数 `<rt>`/隐藏块章节，确保与语料坐标一致。 |
| `src/engine/epub-book.js` | 1. Manifest/Spine 建表先经 `zip.resolveCanonicalPath` 归一化，为 `spineIndexByZipPath` 建 lowercase 辅助索引；`resolveHref` 先查 Spine/Manifest 再回退 ZIP，修复 URL 编码/大小写跳转失败与 1024 默认权重退化。<br>2. 修复 `extractSectionPlainText`：提前剥离 `<?...?>`/`<!...>` 声明，修复 `skipStack` 深层嵌套提前弹栈 bug，支持常用 HTML 命名/数值实体与 `&nbsp;` → `' '` 归一化，消除块级标签凭空插空格，使语料与 `EpubAnchor.buildTextIndex` 同源。<br>3. 增加 `pendingBlobUrls` Map 为 `getAssetBlobUrl` 去重；抽出 `rewriteCssText(cssText, basePath, seen)`（改用函数替换防 `$` 展开、支持括号内空格）；收紧竖排检测为 OPF `page-progression-direction="rtl"` 或去除注释后匹配 `html`/`body` 选择器的 `writing-mode: vertical-rl`；修复 `metricsPromise` 失败不永久锁死且 `destroy()` 置空状态；补全 `_parseNavToc` 嵌套容器查找及 `<guide type="cover">` 回退。 | 单章内重复资源零重复解压与 0 Blob URL 泄漏；冷开不再串行扫描无关局部 CSS。 |
| `src/engine/epub-renderer.js` | 1. 进度跳转支持 `display({ spineIndex, ratio })`，待 DOM 建完 `textIndex` 后定位 `Math.floor(totalLength * ratio)`。<br>2. 分页模式双栏将舞台宽度向下对齐偶数（消除 1px 累计劈字），`_scrollToOffsetInChapter` 扣除 `STAGE_PADDING_X`；监听章节内未完成 `<img>` 的 `load`/`error` 重算 `_recalcPagination()`；引入 `renderSeq` 防慢章覆盖快章；iframe `wheel` 事件改为 `emit('wheel', ...)` 交由 `ReaderRuntime` 队列。<br>3. 滚动模式 `getCurrentLocation()` 按 `spineIndex` 升序（DOM 顺序）遍历；回收顶部章补偿 `margin-bottom (48px)`；窗口加载后若内容未填满视口 + 阈值则自动续加载直到填满或到达边界；`next()`/`prev()` 触界主动扩展。<br>4. 竖排支持多页步进与水平轴翻页/滚动；`pre-paginated` 在 `resize()` 重算缩放；内联 `<style>` 调用 `book.rewriteCssText`；CSS 注入剥离 `@charset` 与破坏性 `!important`（如 `color`/`background`/`overflow`/`position`），补齐正文继承覆盖使 4 主题与字号滑块 100% 压制普通作者样式；高亮点击先验 `sel.isCollapsed` 与 `getClientRects()` 包含判定，自愈结果回写/缓存；剥离 `<body>` 时透传语义属性（`name`/`epub:type`/`data-body-*`）；加固 `meta[http-equiv="refresh" i]`、音视频/SVG 标签资源重写、`destroy()` 全量清理 `scrolledCssMap`/定时器/`iframe.onload`。 | 核心修复全部集中在渲染器内部状态机；$O(\text{可见章数})$ 内存不变，翻页延迟稳定保持 ~16 ms。 |
| `src/reader/reader-runtime.js` & `src/reader/search.js` | 1. `displayPercentage()` 直接将 `{ spineIndex: res.s, ratio: res.ratio }` 传给 `renderer.display()`（`reader-runtime.js:685-695`）。<br>2. 在 `ReaderRuntime` 绑定渲染器 `wheel` 事件走节流 + `navQueue`。<br>3. `search.js` 存储每条结果的 `prefix`/`excerpt`/`suffix` 上下文，点击跳转时传给渲染器作为 `findNthOccurrence` 失配时的 `resolveWithQuote` 自愈兜底；`doSearch()` 发起前清除上一次 `search-hit`；修复 `isTocHrefMatch` 纯 basename 误匹配同名章节。 | 解决进度条无效、滚轮绕锁与极端跨标签搜索偏位问题。 |

**Batch 1 验收标准**：
- Chrome 159 下拖动进度条至 25%/50%/75% 准确落入目标章中后段对应页；
- 《九故事》搜索 `"xml"` 与 `"1.0"` 结果数 = **0**，有效关键词命中数精确对齐真实正文且点击跳转 100% 亮起 `search-hit`；
- 滚动模式 `prepend` 上一章后 `getCurrentLocation().spineIndex` 与当前可视章 100% 一致；双栏连续翻页 50 页无劈字；
- `fixture_malicious_xss.epub` 作者 `background: red !important` 被用户主题压制且 0 脚本执行；`fixture_vertical.epub` 首页偏移正常。

---

### 3.2 Batch 2：存储 ACID、迁移幂等与跨标签页同步闭环

**目标与覆盖范围**：解决 `P0-6`、`P0-7`、`P1-1`、`P1-2`、`P1-13`、`P1-15`（部分）及持久化/迁移 P2 项。

| 文件 | 具体修改清单 | 关键实现与复杂度/边界说明 |
|---|---|---|
| `src/utils/legacy-migration.js` | 1. 增加内存标志 `_migratedV5`（在 `resetState()` 清空），一旦确认 IDB `kv.migrated_v5 === true` 直接同步短路，彻底消除每次 `connect()` 的多余 `kv` 事务。<br>2. `_runMigration` 在 `readwrite` 事务内首先再次检查 `kvStore.get('migrated_v5')`，已迁移则立即返回，利用 IDB 事务串行消除多标签竞态覆写 `epoch`。<br>3. 锚点迁移不再对含 LRU 淘汰书的场景无条件打全局 `migrated_anchor_v1 = true`；保留按书检查未迁移 legacy 记录的入口并在 `openBook` 时按书即时补迁；修正 `parseLegacyCfiInfo` `stepHint` 提取逻辑；`getChapterIndex` 剥离 `<script>/<style>`；同章同坐标出现主键碰撞时追加去重后缀（或保留独立 `id` + 独立 `anchor`），单书写入按现有集合增量合并；`backup_anchor_v1_snapshot` 不覆盖首次完整备份。 | 将全仓冷开 IDB 事务由 23 次骤降至 ~8 次（仅 1 次 `kv` 初始化检查），预计压低冷开首帧至 **≤ 45 ms**；保障存量数据 0 丢失。 |
| `src/utils/storage.js` | 1. `_updateBookChildRecords` 重构为单个 `[books, storeName]` `readwrite` 事务同步读改写，并与同书 `saveHighlights`/`saveBookmarks` 统一原子写路径，彻底消除跨标签 Lost Update。<br>2. `flushSessionBundle` 与新增/复用 `touchBookOpened(bookId, expectedEpoch)` 刷新 `lastOpened`；解除 `flushSessionBundle` 中 `speedSample` 与 `speedPatch` 的 `else if` 互斥。<br>3. `removeAllBooks()` 广播同时通知所有监听删书/书架的渠道；`flushSessionBundle` / `saveCover` / `enforceFileLRU` 完成后发布对应轻量 `BroadcastChannel` 同步消息。<br>4. 为 `request.onblocked` 增加超时拒绝保护，移除 `_childWriteQueues` 末尾无日志 `.catch(() => undefined)`；修正 `Utils.sanitizeColor('')` 语义与 `.trim()`。 | 单事务 ACID 原生串行，0 Web Locks、0 死锁；彻底防止正在读的书被 LRU 误淘汰。 |
| `src/reader/reader-runtime.js`<br>`src/reader/reader-persistence.js`<br>`src/reader/reader.js` | 1. `openBook` 对 `bookMeta?.hasFile === false` 直接短路走重导提示，避免 5×200ms = 1s 无效重试；成功打开本地已有书时更新 `lastOpened`；异步 `saveCover` 补传 `state.bookEpoch || undefined`。<br>2. `_resolveInitialTarget` 对遗留 `epubcfi(...)` 结合 `savedPos.percentage` 按章内比例近似定位。<br>3. `reader-persistence.js` 补充 `pagehide` 监听、`unmount()` 改调 `flushSessionBundle`、传参规范为 `state.bookEpoch || undefined`；计时器按可见聚焦累加活跃秒数并给 `deltaSeconds` 设合理上限，避免挂机污染 ETA；`totalUnits === 0` 时速度显 `'--'`。<br>4. `reader.js` 的删除订阅同时响应 `msg.type === 'shelf' && msg.cleared === true` 实时卸载当前书籍。 | 对齐 `behavioral-contract.md` #15 与时间估计精度边界。 |
| `src/reader/bookmarks.js`<br>`src/reader/highlights.js`<br>`src/home/home.js`<br>`src/reader/reader-ui.js` | 1. `bookmarks.js`、`highlights.js` 订阅 `EpubStorage.subscribeSync` 按当前 `bookId` 同步刷新内存缓存与渲染器高亮/书签按钮。<br>2. `home.js` 响应 `BroadcastChannel` 立即（或防抖）刷新书架/标注列表，并监听 `prefs` 同步 `homeTheme`/`homeView`。<br>3. 移除 `home.js` 与 `reader-ui.js` 中永不触发的 `chrome.storage.onChanged` 死监听。 | 完成全仓多标签/Popup/Home/Reader 跨页面同步闭环。 |

**Batch 2 验收标准**：
- 冷开《九故事》Chrome 159 `kv` 事务降为首轮 1 次、开书总事务大幅下降，`openToFirstRenderMs` 稳定 **≤ 45 ms**；
- v2.6.8 升级模拟含 >10 本书（含 LRU 无文件书 + 同章多高亮/多书签 + 双标签并发加载）100% 通过无数据丢失、无 `epoch` 损坏；
- 跨标签并行修改同书高亮/书签 0 Lost Update；Home 清空书架后打开中的 Reader 实时卸载提示；
- 已淘汰书籍点击从 1s 缩短至即时响应。

---

### 3.3 Batch 3：Reader 交互状态机、模态框与 WCAG AA 可读性修复

**目标与覆盖范围**：解决 `P0-2`、`P0-8`（UI 对比度部分）、`P1-4`、`P1-5`、`P1-6`、`P1-7`、`P1-14`、`P1-15`（UI 部分）及 UI P2 项。

| 文件 | 具体修改清单 | 关键实现与边界说明 |
|---|---|---|
| `src/reader/reader-ui.js`<br>`src/reader/reader-runtime.js`<br>`src/reader/reader.html`<br>`src/reader/reader.css` | 1. 恢复 `_reflowOwner` 锁代次所有权管理与 `cancelReflow()`，彻底解决滑块 200ms 内切字体/缩进导致的 `state.isResizing` 永久死锁及 resize/滑块相互提前解锁；确保重排释放锁之后再发送或同步最新位置与书签 UI；`setSpread` 经 `navQueue` 执行；`scrolled` 布局重排后同样恢复锚点；`_applyExternalPreferences` 切布局不早退且支持 `skipSave` 防广播回声。<br>2. 将 `#settings-panel` 纳入右侧互斥面板列表，打开任一右侧面板自动关闭其它面板与浮层。<br>3. 在 `_handleKeyNav`、`TOC`、`Search` 键盘处理器中拦截 `document.querySelector('dialog[open]')`，防止弹窗期间翻页或开面板；iframe 内 `keydown` 转发同时支持 `T`/`F`；移除 `AbortError`/删除中止时 `finally` 对已删 UI 的多余刷新；将 `state.isBookLoaded = true` 提前至首屏 `onRelocated` 之前（或紧随刷新书签按钮），修复开书首屏书签按钮不亮。<br>4. 修复 `dialog.image-viewer-overlay::backdrop` 特异性压制问题（与 `themes.css` 同级或移入 `themes.css` 统一处理）；移除 `reader.html` 多余 `<div id="annotation-overlay">` 与双层变暗遮罩；规范 `manifest.json` CSP 补充 `media-src 'none'`（或仅允许 `blob:`）阻塞未重写外链音视频。 | 所有快捷键、弹窗层级、面板切换及重排流转恢复状态机一致。 |
| `src/reader/highlights.js`<br>`src/reader/annotations.js`<br>`src/reader/image-viewer.js`<br>`src/reader/bookmarks.js`<br>`src/reader/toc.js` | 1. `highlights.js`：`handleAddNote` 传递工具条中心 `tbRect.left + tbRect.width / 2`，`showNotePopup` 按 `300px` 宽独立做视口左右夹紧；点击已有高亮 `preferBelow = true` 配合 `.flip`（`translate(-50%, 0)`）避开正文并限制不与 52px 顶栏重叠；跨栏选区取命中的最小矩形。<br>2. `annotations.js`：`<template>` `_POPUP_BLOCKED_TAGS` 补齐 `title/xmp/noembed/noframes/plaintext/noscript` 并以 `this.body.replaceChildren(template.content)` 消除二次解析 mXSS 面；兼容读取透传至 `sectionEl` 的 `body` 属性；切章时将旧 `_chapterCancelTokens` 置 `cancelled = true`；Method 4 命中后入 LRU。<br>3. `image-viewer.js`：补充双击切换 1x / 2x 缩放；清理 `mousemove`/`mousedown` 重复绑定统一走 Pointer Events + `pointercancel`。<br>4. `bookmarks.js` / `toc.js`：侧栏删除书签复用 `isBookmarked()` 同步按钮容差态；同章多 `#fragment` 目录项保留完整映射列表优先匹配精确 fragment 项。 | 全部高亮交互定位准确；弹窗安全性提升；交互路径无重复事件开销。 |
| `src/styles/themes.css`<br>`src/reader/reader-ui.js`<br>`src/home/home.js`<br>`src/home/home.css`<br>`src/popup/popup.html`<br>`src/popup/popup.js` | 1. `themes.css` / `home.css` / `popup.html` / `reader.css`：统一调整 4 套预设主题 `--text-accent`、按钮白字底色、`--toc-active-bg`、`.nav-btn.active`、`.annotation-note`、Popup `.empty-state`/`.recent-item-progress` 及欢迎页提示色，确保所有文本/控件与背景对比度 **≥ 4.5:1**。<br>2. `home.js` 标注类型徽章区分“亮色胶囊”方案（深色文字 + 柔和色块底，或白字 + 深饱和底），保证 4 色高亮与纯笔记徽章在 `light` 与 `dark` 主题下均 **≥ 4.5:1**。<br>3. `reader-ui.js`：选择自定义主题或拖动取色器时同步更新宿主页 `--reader-bg`/`--reader-text`（切换回预设时清理）；`ensureReadableTheme()` 阈值提升至 **4.5** 并按对比度最大原则选择 `#1f2937` / `#f3f4f6`；向渲染器传入主题 `accent` 色。<br>4. `popup.js` & `home.js`：Popup 展示 `hasFile === false` 视觉标识（点击直接引导跳转并提示重导）；Home 拖放增加导入锁防并发覆写上传按钮文字、保留混合拖放跳过提示、导入后清理 `_cachedShelfBooks`、单条删除失败展示 Toast、点击已淘汰卡片改用非阻塞引导减少 `alert` 阻断瞬态激活风险。 | 100% 满足 WCAG 2.1 AA 可读性标准，淘汰书籍闭环无感。 |

**Batch 3 验收标准**：
- 滑块快拖后 40ms 切字体不发生翻页死锁；
- 点击设置正确顶替打开中的搜索/书签；开书首屏已加书签页按钮呈 `active` 态；
- `<dialog open>` 期间底层方向键/`S`/`T`/`F` 零触发；
- 笔记弹窗不再裁切、点击高亮浮条不遮挡正文；脚注弹窗仅一层 `::backdrop`；
- 全套主题、Home 徽章与 Popup 控件在自动化 WCAG 对比度脚本校验中 0 例 `< 4.5:1`。

---

### 3.4 Batch 4：测试防线重建与文档同步

**目标与覆盖范围**：解决 `P0-8`（测试部分）、测试退化（补齐失守的并发与运行态用例）及 10 处文档漂移。

| 文件 | 具体修改清单 | 目标 |
|---|---|---|
| `test/e2e/real_browser.js` | 移除全部 `PositionLocator` / `locator.sourceCfi`、`EpubStorage._get`、`deletedBook_` 墓碑与不存在的 `getAllBookIds()`，全面重写为面向 IDB v5 `getShelfSnapshot`、`epoch`、`getBookMeta` 与 `p:s:o`/`r:s:o:e` 契约的真机 E2E，并适配 CDP 或环境变量 Chrome/ChromeDriver 执行。 | 恢复全量真实浏览器 E2E 跑通，不再全红必败。 |
| `test/suites/engine/epub_renderer.test.js`<br>`test/suites/reader/*.test.js`<br>`test/suites/utils/*.test.js` | 1. 淘汰 `epub_renderer.test.js` 纯字符串断言，在模拟 DOM 下真实测试分页/滚动切换、滚动 `prepend` 有序定位、奇偶列宽、短章自动填充、高亮点击命中与 `destroy()` 清理。<br>2. 补回失守的回归防护用例：搜索语料/DOM 对齐（无 XML 声明）、进度条章内 `ratio` 跳转、`isResizing` 滑块切字体防死锁、`ReaderRuntime` 并发 `openBook` 串行与异常不阻塞后续、延迟封面防串写、`setLayout` 失败回滚、`ReaderPersistence` 可见聚焦计时/`isRestoringPosition` 写拦截/`unmount` 刷盘、`EpubStorage` `removeAllBooks` 通知与单事务 `updateHighlights` 并发不覆盖、`LegacyMigration` 事务内二次检查与淘汰书按需迁移（预计总用例回升至 ~300+）。<br>3. 更新 `reader_entry.test.js:48-53` 与 `reader_modules_behavior.test.js:3470` 移除对 `chrome.storage.onChanged` 的过时静态断言，改验 `EpubStorage.subscribeSync`。 | 重新守住关键状态机与并发行为回归底线。 |
| `test/suites/ui/ui_styles.test.js` | 扩展 WCAG 2.1 AA（≥ 4.5:1）静态/解析审计范围：覆盖 4 套预设主题下 `--text-accent`/按钮白字、`--toc-active-bg`、Home 徽章/备注、Popup 空态/进度及 `ensureReadableTheme()` 边界色（如 `#b8b8b8`）。 | 自动阻断任何低于 4.5:1 对比度的配色提交。 |
| `docs/architecture.md`<br>`AGENTS.md`<br>`docs/ROADMAP.md` | 同步修复全部 10 处文档漂移：删不存在的 `getAllBookIds()`/`hookRenderer`；修正 `exportBackupJson()` 返回 `Promise<string>`、`isTocHrefMatch(itemHref, currentHref)` 参数顺序、`FILE_LOAD_RETRY_ATTEMPTS = 5`、`READING_TIME_FLUSH_INTERVAL_S = 30`、`BookmarkItem.progress` 范围 `0.0 - 1.0`、`homeTheme` `'light' \| 'dark'`；对齐 `_reflowOwner` 实现；更新 `reader-ui.js:247` 过时注释；更新 `ROADMAP.md` 反映 v3.0.0 实际债务状态。 | 保障代码、契约与文档 100% 单一事实来源。 |

---

## 4. 可选代码瘦身计划（Batch 5，待确认后执行）

在不削减任何业务容错、防御边界或 24 条脚注启发式的前提下，针对审计发现的结构冗余做定向瘦身（预计净减 **~1,200–1,800 SLOC**）：

| 目标文件 | 冗余内容定位 | 预期回收 |
|---|---|---:|
| `src/utils/storage.js` | 裁剪全仓 `src/` 零调用的 14 个兼容旧方法（`removeRecentBook`, `saveBookMeta`, `getPosition`, `removePosition`, `getReadingTime`, `saveReadingTime`, `removeReadingTime`, `getReadingSpeed`, `removeBookMeta`, `removeHighlights`, `removeBookmarks`, `removeCover`, `storeFile`, `removeFile`）及未用游标分页分支（同步清理对应测试）；合并 `_readHeaderBytes` 与 `generateBookId` 分支、`importBookFile` 与 `storeFile`；清除只写不读的 `THEME_MIRROR_KEY` 及零查询索引 `by_lastOpened` / `by_filename`。 | **-450 ~ -550 SLOC** |
| `src/reader/annotations.js` | 删除 ~200 行 `epub.js` 时代遗留的手写相对路径解析与自定义 Spine 索引胶水，统一复用 `book.resolveHref` 与 `book.spine`。 | **-180 ~ -220 SLOC** |
| `src/reader/reader.html` | 精灵表 23 个 `<symbol>` 中 21 个仅被引用 1 次，将单用图标改回内联 `<svg>`，仅保留复用 ≥ 2 次的 `#icon-close`/`#icon-file` 为 `<symbol>`。 | **净减 ~1 KB** |
| `src/reader/reader-ui.js` | 由 `PREF_SCHEMA` 统一驱动所有设置控件读写与校验、用 `AbortController` 合并 6 处手工解绑监听，移除死变量 `DEFAULT_FONT_STACK` / `_resizePersistence`。 | **-150 ~ -200 SLOC** |
| `src/home/home.js`<br>`src/popup/popup.js` | 移除已完成 IDB v5 过渡的 `getShelfSnapshot` → `getRecentBooks` 多余运行时降级分支；复用 `Utils` 列表与空态原语。 | **-100 ~ -150 SLOC** |

---

## 5. Post-3b 遗留收尾（稳定运行一版后执行）

> 承接原 `docs/redesign-plan.md` §5：确保用户从 v2.6.x 平稳过渡并在 `v3.0.x` 稳定运行至少一个完整发布周期后，在下一个小版本集中清除历史迁移载荷。

1. 清理仍留存在 `chrome.storage.local` 的历史旧键（`preferences`、`recentBooks`、`bookMeta_*`、`highlights_*`、`bookmarks_*`、`deletedBook_*`）；
2. 整文件移除 `src/utils/legacy-migration.js`（一次性回收 **22.7 KB / 522 SLOC**），并从 `reader.html`、`home.html`、`popup.html` 移除对应 `<script>`；
3. 在 `EpubStorage.connect()` 移除旧库迁移调用与 `locations` 兼容表分支，同步更新 `test/suites/system/sys_integrity.test.js`、`docs/architecture.md` 与 `AGENTS.md`。

---

## 6. 最终 Go/No-Go 验收门禁与验证命令

### 6.1 发布验收门禁（Batch 1–4 全部完成后）

1. **正确性与安全门禁**：P0 缺陷 = **0**，P1 缺陷 = **0**，空 `catch` = **0**，非授权 `innerHTML`/XSS 执行 = **0**，作者 CSS `!important` 无法击穿用户主题或字体大小设定。
2. **性能门禁（Chrome 159 `run_bench.js --chrome`）**：扩展冷开首帧 `openToFirstRenderMs` **≤ 45 ms**；打开单本书重复 `kv` 查询 = **0**；布局切换 **≤ 35 ms**；翻页 P50 **≤ 20 ms**；1k 高亮首绘 **< 10 ms**；10 轮切书 Blob URL 泄漏 = **0**。
3. **无障碍与兼容门禁**：4 套预设主题全部 UI 控件与标注徽章对比度 **≥ 4.5:1**；`fixture_vertical.epub`、`fixture_pre_paginated.epub`、`fixture_mathml.epub`、`fixture_edge_cases.epub`、`fixture_malicious_xss.epub` 全生命周期交互正常。
4. **测试全绿**：`test/run_tests.js`（目标 ≥ 300 用例）、`test/bench/spike_sandbox_iframe.js`、`test/e2e/upgrade_v268_e2e.js` 与重构后的 `test/e2e/real_browser.js` 全量 0 失败。

### 6.2 Windows PowerShell 验证命令速查

```powershell
$NODE = "$env:APPDATA\fnm\node-versions\v24.14.0\installation\node.exe"
& $NODE test/run_tests.js                             # 全量单元测试
& $NODE test/bench/spike_sandbox_iframe.js             # 沙箱 iframe 全管线 Spike 验证
& $NODE --expose-gc test/bench/run_bench.js --chrome   # 静态体积/SLOC + 微基准 + Chrome 159 跑分
& $NODE test/e2e/upgrade_v268_e2e.js                   # v2.6.8 -> v3.0.0 存量升级真实浏览器 E2E
```

---

## 7. 落地执行记录与门禁实测数据 (v3.0.1)

### 7.1 分批提交记录

| 批次 | 提交哈希 | 范围摘要 |
|---|---|---|
| Batch 1 | `ab19969` | 原生引擎 (`epub-zip.js`, `epub-anchor.js`, `epub-book.js`, `epub-renderer.js`) P0–P1 缺陷修复 |
| Batch 2 | `67a72ff` | `EpubStorage` 单事务 ACID、KV 缓存短路径、跨标签同步与 `ReaderPersistence` 会话刷盘边界修复 |
| Batch 3 | `a617249` | `ReaderUi` 重排锁所有权、`<dialog open>` 隔离、高亮定位、WCAG AA ≥ 4.5:1 对比度与交互修复 |
| Batch 4 | `427da22` | 重建 `EpubRenderer` 运行态/并发/WCAG 单元测试（301 项）并重写适配 IDB v5 的 `real_browser.js` |
| Batch 5 | `cbf8a85` | 移除 14 个遗留存储方法、`THEME_MIRROR_KEY`、`annotations.js` 旧胶水与冗余 UI 监听/SVG 精灵表 |

### 7.2 门禁实测结果（Windows / Chrome `159.0.8154.59` / Node `v24.14.0`）

1. **`test/run_tests.js`**：**301 / 301 通过**（24 个测试套件，0 失败，0 跳过，耗时 `4799.33 ms`）。
2. **`test/bench/spike_sandbox_iframe.js`**：通过（`xssBlocked: true`，`unexpectedErrorsCount: 0`，`blobUrlLeakCount: 0`；冷开 P50 = `33.1 ms`《九故事》/ `33.5 ms`《鱼不存在》，章内翻页 P50 = `16.3 ms` / `16.1 ms`）。
3. **`test/bench/run_bench.js --chrome`**：退出码 `0`：
   - 静态统计：`26` 文件，`12,269 SLOC`（`512,905 B`），`vendorBytes: 0`，`emptyCatchViolations: []`。
   - 沙箱 Spike：`coldOpenMs.p50` = `33 ms`《九故事》/ `33.1 ms`《鱼不存在》，`blobUrlLeakCount: 0`。
   - 扩展 E2E（《九故事》 / 《鱼不存在》）：
     - `layoutSwitchMs.maxMs`：`21.8 ms` / `11.7 ms`（达标 ≤ 35 ms）
     - `highlights1kMs`：`1.8 ms` / `1.7 ms`（达标 < 10 ms）
     - `blobUrlLeak10Rounds`：`0` / `0`（达标 = 0）
     - `searchCold` / `searchHot`：`1.7 ms` / `1.2 ms`（59 命中）；`1.0 ms` / `0.3 ms`（30 命中）
     - `openToFirstRenderMs`：`52 ms` / `53 ms`（高于 §6.1 名义目标 ≤ 45 ms）
     - `pageTurnMs.p50`：`13.3 ms`（《九故事》，达标 ≤ 20 ms）/ `22.4 ms`（《鱼不存在》，略高于 20 ms 阈值）
4. **`test/e2e/upgrade_v268_e2e.js`**：`ok: true`（`v268-nine-stories` 迁移备份、`sepia` 偏好、`migratedHighlightIds`、`migratedBookmarkId`、黄签及旧 CFI 跳转全通过）。
5. **`test/e2e/real_browser.js`**：`ok: true`（`homeCards: 7`、`popupCount: 7`、`xssCheck` 零脚本执行、`seymourHits: 13`、`reloadCheck: { bmActive: true, hlCount: 1 }` 全通过）。
