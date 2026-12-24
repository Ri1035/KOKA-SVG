# VectorKit 文档索引

> 本目录集中存放 KOKA-VectorKit 的视觉规范、演进规划、实测报告与变更记录（当前最新基线：**`v10.4`**）。
> 项目概览与快速开始见仓库根目录的 [`../README.md`](../README.md)。

## 📐 设计与规范

| 文档 | 说明 | 状态 |
| --- | --- | --- |
| [DESIGN.md](./DESIGN.md) | 界面视觉规范（淡紫 Claymorphism 粘土型态，含深色模式与一屏规范）——**UI 唯一事实来源** | 生效中 |

## 🗺️ 主线演进与交接（v9 – v10）

> 接手或继续演进前，请先读 [`HANDOVER_NEXT_MODEL.md`](./HANDOVER_NEXT_MODEL.md)、[`PLAN_ROADMAP_V9.md`](./PLAN_ROADMAP_V9.md) 与 [`NEGATIVE_RESULTS.md`](./NEGATIVE_RESULTS.md)。

| 文档 | 说明 | 状态 |
| --- | --- | --- |
| [HANDOVER_NEXT_MODEL.md](./HANDOVER_NEXT_MODEL.md) | ★ **工程交接简报**：`v10.4` 基线、用户边界、验证纪律、R2 模型仓与文件索引 | **当前入口** |
| [PLAN_ROADMAP_V9.md](./PLAN_ROADMAP_V9.md) | ★ **演进总纲**：一屏 UI、1:1 图标套件、亚像素渐变精绘引擎与按需 AI 外挂全路线 | **主线总纲** |
| [PLAN_AI_UPSCALE_V101.md](./PLAN_AI_UPSCALE_V101.md) | **`v10.1` 专项实测**：三模型盲测选型（`2xNomosUni` 胜出）、WebGPU 提速 6.9× 与 ORT 1.22 架构 | 已完成 |
| [PLAN_V99_V100.md](./PLAN_V99_V100.md) | **`v9.9` – `v10.0` 专项**：`<radialGradient>` 径向渐变、全站 5 页默认参数寻优与全面审查 | 已完成 |
| [PLAN_V96_V98.md](./PLAN_V96_V98.md) | **`v9.6` – `v9.8` 专项**：`.icns`/场景预览/单色/批量、`<linearGradient>` 线性渐变与 R2 AI 复杂抠图 | 已完成 |
| [PLAN_V94_V95.md](./PLAN_V94_V95.md) | **`v9.4` – `v9.5` 专项**：精绘引擎二阶算法、纯 JS Web Worker、调色板交互与超椭圆/全套 ZIP | 已完成 |
| [PLAN_ENGINE_V93.md](./PLAN_ENGINE_V93.md) | **`v9.3` 专项**：自研亚像素共享边界精绘引擎首发架构与 1:1 图标纯矢量 SVG | 已完成 |
| [PLAN_ICON_STUDIO.md](./PLAN_ICON_STUDIO.md) | **`v9.2` 专项**：软件「图标生成（Icon Studio）」工作台设计与规范 | 已完成 |
| [NEGATIVE_RESULTS.md](./NEGATIVE_RESULTS.md) | ★ **负面结果清单**：N1–N13 已证伪优化路径与重测前提，避免重复踩坑 | 持续维护 |

## 🗃️ 历史实验与基线归档（v8 及以前）

| 文档 | 说明 | 状态 |
| --- | --- | --- |
| [PLAN_REVIEW_2026-10-13.md](./PLAN_REVIEW_2026-10-13.md) | 历史计划审查报告、观感指标体系与工程纪律 | 历史基线（`v8.8`） |
| [PLAN_HANDOVER_2026-11-07.md](./PLAN_HANDOVER_2026-11-07.md) | `v8.x` 交接实验落地计划与验收结论 | 已归档 |
| [PLAN_QUALITY_2026-11-07.md](./PLAN_QUALITY_2026-11-07.md) | 质量回归改进计划（碎块/白边/丢失/色块合并，Phase 1 已落地 `v8.5–v8.7`） | 已完成 |
| [AUDIT_PIPELINE_2026-11-07.md](./AUDIT_PIPELINE_2026-11-07.md) | 管线自检（`v8.6–v8.7`）：后处理冲突矩阵与 7 个已修缺陷 | 已归档 |
| [PLAN_HIGH_FIDELITY.md](./PLAN_HIGH_FIDELITY.md) | VTracer 时代高清矢量化参数寻优主线与实测日志 | 已收口 |
| [PLAN_PARALLEL_ENGINE.md](./PLAN_PARALLEL_ENGINE.md) | 亚像素并列引擎早期原型计划（思想已演进为 `precision-engine.js`） | 已被 `v9.3+` 取代 |
| [PLAN_JOINT_OPTIMIZATION.md](./PLAN_JOINT_OPTIMIZATION.md) | 联合优化 / 可微光栅化早期方案 | 已废弃 |
| [SMOOTHING_PLAN.md](./SMOOTHING_PLAN.md) | 矢量输出平滑方案早期提案 | 已并入主线 |
| [OPTIMIZATION_EDGE_SEPARATION.md](./OPTIMIZATION_EDGE_SEPARATION.md) | 多引擎源码拆解与边缘分离优化方案 | 已完成 |
| [QUALITY_VS_TIME.md](./QUALITY_VS_TIME.md) | 耗时与画质关系实测与档位设计 | 历史参考 |
| [COMPARISON_DESKTOP_VS_WEB.md](./COMPARISON_DESKTOP_VS_WEB.md) | Vector Magic 桌面版 vs VectorKit 对照分析 | 历史参考 |
| [OPTIMIZATION_PLAN.md](./OPTIMIZATION_PLAN.md) | 竞品拆解早期优化计划 | 历史参考 |

## 🔬 技术实现与实验数据

| 文档 | 说明 |
| --- | --- |
| [OPEN_SOURCE_METHODS.md](./OPEN_SOURCE_METHODS.md) | 矢量化后处理管线中的 6 项可复用自研算法说明 |
| [handover/2026-11-07/](./handover/2026-11-07/) | 交接实验专题（9 篇）：实测数据、负面清单、VM 算法参考（L1 转角能量 / IRLS / C1 手柄）、多图复测与 `v8.8` 存档 |

## 📜 变更记录

| 文档 | 说明 |
| --- | --- |
| [CHANGELOG.md](./CHANGELOG.md) | 完整单小数版本变更历史（`v0.1` – `v10.4`） |

## 文档维护约定

- **改界面** → 先读 `DESIGN.md`，保持淡紫 Claymorphism 与桌面端 `100dvh` 免外层滚动。
- **改算法 / 接模型** → 先读 `NEGATIVE_RESULTS.md`，并用真实素材盲测验证观感指标后再改默认值。
- **版本号规则** → 严格采用单小数累计递增（`v0.1` → `v1.0` → … → `v10.4`，逢 10 进 1，**禁止三段式版本号**），由 `npm test` 自动断言 `package.json` 与 `CHANGELOG.md` 严格一致。
