# EPUB Reader — Roadmap

> 更新：2026-12-13（v3.0.2）

本文件只记录未来方向和仍需评估的工作。已完成版本、修复细节与历史演进统一归档到 `CHANGELOG.md`；架构约束与设计决策统一维护在 `docs/architecture.md`。

---

## 维护原则

- 路线图只保留未完成、待评估或需要产品取舍的事项。
- 已完成事项发布后移出本文件，并补入 `CHANGELOG.md`；涉及长期架构约束时同步 `docs/architecture.md` / `AGENTS.md`。
- 优先级以真实用户痛点、数据安全、阅读位置可靠性和大文件性能为先。
- 无明确收益的维护负担不进入路线图；例如入口本地脚本不再使用手动查询串刷新缓存。

---

## v3.1 — 存量迁移收尾（Post-3b，稳定使用一版后执行）

> 确保用户从 v2.6.x 平稳过渡并在 `v3.0.x` 稳定运行至少一个完整发布周期后，集中清除历史迁移载荷：

- [ ] 清理仍保留在 `chrome.storage.local` 的 v2.6.x 历史兼容旧键（`preferences`、`recentBooks`、`bookMeta_*`、`highlights_*`、`bookmarks_*`、`deletedBook_*`，当前 `v3.0.x` 保留作回退安全网）。
- [ ] 整文件移除 `src/utils/legacy-migration.js`（回收约 `22.7 KB` / `522 SLOC`），并从 `reader.html`、`home.html`、`popup.html` 移除对应 `<script>` 依赖。
- [ ] 在 `EpubStorage.connect()` 移除旧库迁移调用与 `locations` 兼容表分支，同步更新 `test/suites/system/sys_integrity.test.js`、`docs/architecture.md` 与 `AGENTS.md`。

## 未来评估 — 大文件与阅读体验增强

- [ ] 超大 EPUB（>50MB）全量字数统计与全文搜索 Web Worker 化，进一步释放大书后台扫描耗时。
- [ ] EPUB 3 Media Overlays（SMIL 同步朗读）支持。
- [ ] RTL（从右到左）文字方向布局适配。
- [ ] 键盘快捷键体系增强：章节跳转、标注操作、搜索导航。
- [ ] 标注导出格式扩展：PDF 批注、Anki 卡片。

## 持续巡检

- [ ] 继续关注阅读位置恢复链路：重开、刷新、切书、布局切换与旧版 `legacyCfi` 兜底降级。
- [ ] 继续审计 EPUB 内容进入 `sandbox="allow-same-origin"` iframe、弹窗 DOM、属性和样式上下文的边界。
- [ ] 保持 IndexedDB v5 事务、异步代次/`epoch` 守卫与模块生命周期契约的回归覆盖。

## 活跃技术债

- **M6：双可见标签页同书阅读时长重复累计**
  - 触发条件：同一本书在两个可见标签页同时阅读。
  - 影响：`bookMeta.time` 与速度样本偏大，ETA 偏乐观。
  - 验收：引入单 Reader 计时 leader（心跳租约或 BroadcastChannel 协调），非 leader 暂停计时；双标签回归验证只累计一份。

> 注：原 `M3`（滚动模式 relocated 热路径写放大）与 `M12`（统一导航锁）已随 v3.0.0 原生引擎、500 ms 尾沿防抖与 `navLock + navQueue` 收口解决，详情见 `CHANGELOG.md`。
