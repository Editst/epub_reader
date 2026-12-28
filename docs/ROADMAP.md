# EPUB Reader — Roadmap

> 更新：2026-12-28（v3.10.1）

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

当前无未决 P0/P1 技术债（`v3.9.0` 已落地全局防 Bug 底座、结构性状态减法与体验/性能三阶段升级：补齐 `sys_integrity` 能力边界红线、`sys_invariants` 固定种子混沌模糊套件与 4 条真实 Chrome 物理断言；收敛 `state.phase` 单一真源 FSM 与单一 `reconcileOnVisible()`；经 `GATE-1` 实测移除 `caretRangeFromPoint` 双轨猜点并升级 CSS 真单遍与 DEFLATE 首块零拷贝嗅探；新增桌面宽屏舒适阅读行宽、CJK 排版细节、`OffscreenCanvas` WebP 封面压缩、16MB 纯文本 LRU + 4 路流水线搜索与文内命中导航条，并经 `GATE-2` 实测补齐分页 `s±1` HTML+CSS 轻预热）；以下为持续评估的 P2 架构演进项：

- [ ] **P2 — `annotations.js` / `epub-renderer.js` 内部模块化评估**：在保持零构建与脚本加载数克制的前提下，仅在新增实质需求时再评估进一步拆分内部纯逻辑，避免制造纯文件切分负担。

> 注：原 `M3`、`M6`、`M12` 均已收口并通过真实 Chromium E2E 闭环验证，详情见 `CHANGELOG.md`。
