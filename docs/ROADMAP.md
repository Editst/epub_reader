# EPUB Reader — Roadmap

> 更新：2026-12-14（v3.4.4）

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
- [ ] 键盘快捷键体系增强：章节跳转、标注操作、搜索导航。
- [ ] 标注导出格式扩展：PDF 批注、Anki 卡片。

## 持续巡检

- [ ] 继续关注阅读位置恢复链路：重开、刷新、切书与布局切换。
- [ ] 继续审计 EPUB 内容进入 `sandbox="allow-same-origin"` iframe、弹窗 DOM、属性和样式上下文的边界。
- [ ] 保持 IndexedDB v7 事务、异步代次/`epoch` 守卫与模块生命周期契约的回归覆盖。

## 活跃技术债与审计待办

当前无未决 P0/P1 技术债（`v3.4.4` 已完成搜索 5ms 让步、Blob 存储红线、关页补写读取门控、弹窗清洗 fail-closed 及文档同步加固）；以下为持续跟踪的 P2 优化项：

- [ ] **P2 — DOM 模板安全收敛**：逐步将 `src/home/home.js`、`src/popup/popup.js` 中的热点 `.innerHTML` 模板拼接收敛为 DOM 节点构造（或受控安全模板辅助），并在 `test/suites/system/sys_integrity.test.js` 中增加 `.innerHTML` 白名单守卫。
- [ ] **P2 — 超大单文件职责拆分评估**：在保持零构建与对外契约不变的前提下，评估拆出 `src/utils/storage.js`（备份导入/导出）、`src/reader/annotations.js`（脚注启发式识别）或 `src/engine/epub-renderer.js`（布局/事件子职责）的纯逻辑模块，降低单文件认知负担。
- [ ] **P2 — E2E 边缘交互覆盖补齐**：在 `test/e2e/run_e2e.js` 中补充真浏览器场景：① `home.html` 拖放导入与备份 `merge` 模式 / Markdown 导出 UI 往返；② `structureSnapshot` 热开书与冷开书首屏一致性；③ `#image-viewer` 图片预览真实点击打开、滚轮缩放与拖拽平移。

> 注：原 `M3`（滚动模式 relocated 热路径写放大）、`M12`（统一导航锁）已随 v3.2.0 收口；`M6`（双可见标签页同书阅读时长重复累计）已随 v3.3.1 引入 `navigator.locks` 单 Leader 锁，并于 v3.4.2–v3.4.3 完成 iframe 焦点兼容、锁释放串行化、多标签时长同步与真实双标签 Chromium E2E 闭环验证，详情见 `CHANGELOG.md`。
