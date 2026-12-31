# EPUB Reader — Roadmap

> 更新：2026-12-31（v3.11.0）

本文件只记录未来方向和仍需评估的工作。已完成版本、修复细节与历史演进统一归档到 `CHANGELOG.md`；架构约束与设计决策统一维护在 `docs/architecture.md`。

---

## 维护原则

- 路线图只保留未完成、待评估或需要产品取舍的事项。
- 已完成事项发布后移出本文件，并补入 `CHANGELOG.md`；涉及长期架构约束时同步 `docs/architecture.md` / `AGENTS.md`。
- 优先级以真实用户痛点、数据安全、阅读位置可靠性和大文件性能为先。
- 无明确收益的维护负担不进入路线图；例如入口本地脚本不再使用手动查询串刷新缓存。

---

## 未来评估 — 大文件与阅读体验增强

- [ ] EPUB 3 Media Overlays（SMIL 同步朗读）支持。
- [ ] RTL（从右到左）文字方向布局适配。
- [ ] 键盘快捷键体系增强：章节跳转、标注操作（搜索导航 `F3`/`Shift+F3` 与历史栈 `Alt+←`/`Alt+→` 已于 `v3.8.1`–`v3.9.0` 落地）。
- [ ] 标注导出格式扩展：PDF 批注、Anki 卡片。

## 持续巡检

- [ ] 继续关注阅读位置恢复链路：重开、刷新、切书与布局切换。
- [ ] 继续审计 EPUB 内容进入 `sandbox="allow-same-origin"` iframe、弹窗 DOM、属性和样式上下文的边界。
- [ ] 保持 IndexedDB v7 事务、异步代次/`epoch` 守卫与模块生命周期契约的回归覆盖。

## 活跃技术债与审计待办

当前无未决 P0/P1 技术债（`v3.11.0` 已完成第一性原理全链路审计、Wave 1–3 多波次 TDD 治理及受控消融精简：解锁全部 19 个生产 JS 文件 V8 覆盖率映射，落地三段式 `@import` 防死锁、`srcdoc` 严格 CSP 与 CSS 转义解码、`@scope` 单根隔离、`activeBuilds`/`cssRevision` LRU 同步、JPEG EXIF 方向探测、切片化 `_lexBalanceCss` 词法器、声明式 `DB_SCHEMA` 与全部 `readonly` 同步断连自愈、`?bookId=` 单事务冷启动、纯同步 `pagehide` WAL 闭环、焦点+可见性单活计时、纯净 `samples[]` 滑窗测速、三层单向 DI 双向红线、`Utils` 统一色板/串行队列/`delegateActivate`/共享主题缓存、`annotations` O(1) 章节查询与 `<dialog>` 分层防穿透、并行 Chrome CDP E2E 回归提速 ~56% 与净减 ~1,179 LOC 生产代码）；以下为持续评估的 P2 架构演进项：

- [ ] **P2 — `annotations.js` / `epub-renderer.js` 内部模块化评估**：在保持零构建与脚本加载数克制的前提下，仅在新增实质需求时再评估进一步拆分内部纯逻辑，避免制造纯文件切分负担。
- [ ] **P2 — 本地版权大书回归解耦**：逐步将依赖本地版权 `.epub` 的加压检查收敛为 `--real-books` 可选模式，保证干净环境零 `t.skip` 确定性运行。

> 注：原 `M3`、`M6`、`M12` 均已收口并通过真实 Chromium E2E 闭环验证，详情见 `CHANGELOG.md`。
