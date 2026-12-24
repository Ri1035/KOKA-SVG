<div align="center">

<img src="./public/icon.svg" alt="KOKA-VectorKit Logo" width="88" height="88" />

# KOKA-VectorKit

**纯前端高精度矢量转换与全平台软件图标工作台**

*亚像素共享边界精绘 · 线性 / 径向渐变原生拟合 · WebGPU AI 2× 高清修复 · 1:1 全平台图标发版套件 · 本地零上传*

<p>
  <a href="https://vectorkit.pages.dev"><img src="https://img.shields.io/badge/在线体验-vectorkit.pages.dev-8B6FF0?style=for-the-badge&logo=cloudflarepages&logoColor=white" alt="在线体验" /></a>
  <a href="https://github.com/Ri1035/KOKA-SVG/releases/latest"><img src="https://img.shields.io/badge/Version-v10.4-A78BFA?style=for-the-badge&logo=github&logoColor=white" alt="Version v10.4" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-86EFAC?style=for-the-badge&labelColor=2A2340" alt="MIT License" /></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Pure_Frontend-ES_Modules-F7DF1E?style=flat-square&logo=javascript&logoColor=black" alt="ES Modules" />
  <img src="https://img.shields.io/badge/WebAssembly-WASM_SIMD-654FF0?style=flat-square&logo=webassembly&logoColor=white" alt="WebAssembly" />
  <img src="https://img.shields.io/badge/WebGPU-ONNX_Runtime_1.22-005CED?style=flat-square&logo=onnx&logoColor=white" alt="WebGPU ONNX" />
  <img src="https://img.shields.io/badge/Zero_Upload-100%25_Local_Privacy-0E7A45?style=flat-square" alt="Local Privacy" />
</p>

[立即使用](https://vectorkit.pages.dev) · [版本发行](https://github.com/Ri1035/KOKA-SVG/releases) · [更新日志](./docs/CHANGELOG.md) · [文档中心](./docs/README.md) · [问题反馈](https://github.com/Ri1035/KOKA-SVG/issues)

</div>

---

## ✨ 为什么选择 KOKA-VectorKit

- **专为图标、扁平 Logo 与卡通插画打磨**：自研纯前端亚像素共享边界引擎，解决传统矢量化「边缘毛刺、曲线发抖、碎色块过多、节点爆炸」四大顽疾。
- **真正纯前端、100% 本地隐私**：所有图像解析、矢量化、图标封装与 AI 推理均在浏览器本地完成，**绝不上传任何图片到服务器**。
- **首屏零冗余加载，AI 外挂按需秒开**：默认打开网页 **0 字节 AI 模型流量**；仅在主动开启「AI 高清修复 ×2（2.3 MB）」或「AI 复杂抠图（42.4 MB）」时从专属 Cloudflare R2 拉取，并永久缓存至浏览器 `Cache Storage`。
- **一屏五页淡紫粘土风工作台**：桌面端 `100dvh` 免外层滚动、单行顶栏切换 5 大工具、自适应浅色与暖紫深色模式。

---

## 🚀 五大工作台一览

| 工作台 | 核心能力与亮点 |
| :--- | :--- |
| 🎨 **位图 → 矢量** | 默认启用自研 **精绘亚像素引擎**（纯 JS Web Worker 后台计算）：CIE Lab 感知色板、3×3 实心核抗锯齿去灰边、Potts/MRF 软边界正则、T/Y 交汇松弛、L1 转角平滑、正圆 / 旋转椭圆 4 段精准拟合、**原生 `<linearGradient>` 与 `<radialGradient>` 自动拟合**；支持按需 **AI 2× 高清修复（WebGPU 加速）** 救低清压缩糊图；内置并排 / 拉链叠加 / 只看矢量 / 线框锚点 800% 检视与可视化调色板改色、标透明、归并；另保留 VTracer / Potrace / ImageTracer 备选引擎 |
| 🧩 **图标生成（Icon Studio）** | 面向 App / Web / 桌面软件发版的严格 `1:1` 图标制作台：支持去白底 / **AI 复杂抠图** / 不去白底、可选 **AI 2× 高清修复**、紧贴主体居中与安全留白、Apple / Figma 连续曲率超椭圆（Squircle）、深黑 / 纯白 / `currentColor` 单色模式、实时 `PNG / SVG / 线框 / OS 场景（macOS Dock + Win11 任务栏）` 检视；零依赖直出 **1:1 纯矢量 SVG、PNG、Windows `.ico`、macOS 11 档 `.icns`、13 文件全套 ZIP 与多图批量 ZIP** |
| ✂️ **去背景** | 双模式按需切换：**纯色快速**（各向同性 RGB 容差、抗锯齿去白边、默认四边连通保护主体内部白衣与眼白）与 **AI 复杂抠图**（IS-Net INT8 ONNX 本地推理，专攻风景/人物/复杂照片） |
| 🖼️ **矢量 → 位图** | SVG / SVGZ 无损转 PNG / WebP / JPEG，支持 `1×–8×` 倍率与 `2× / 4×` 超采样抗锯齿（内置 `resvg` 高精度渲染，跨设备一致） |
| ⚡ **优化压缩** | SVGO v4 默认无损清洁压缩（自动保留 `viewBox`、可选元数据与空容器清理、坐标精度调节、SVGZ 同步导出），另提供可选几何合并与平滑后处理 |

---

## 🏗️ 架构与处理管线

```mermaid
flowchart LR
  Input["输入素材<br/>PNG / JPG / WebP / SVG"] --> Gate{"可选 AI 外挂<br/>R2 按需缓存"}
  Gate -->|低清/压缩图| Up["AI 高清修复 ×2<br/>2.3 MB · WebGPU 优先"]
  Gate -->|复杂背景图| Matte["AI 复杂抠图<br/>IS-Net · ORT 1.22 WASM"]
  Gate -->|直接处理| Core
  Up --> Core
  Matte --> Core
  Core["精绘亚像素引擎 Worker<br/>共享边界 · L1 平滑 · 线性/径向渐变"] --> Out1["洁净 SVG<br/>SVGO v4 · 调色板直改"]
  Core --> Out2["1:1 软件图标套件<br/>SVG / PNG / ICO / ICNS / ZIP"]
```

---

## 📊 实测画质与性能亮点

| 维度 | 实测指标 |
| :--- | :--- |
| **精绘引擎独立分层与碎边清理（`v10.4`）** | 5 图 Post-SVGO 实测：同色连通图形拆为独立可拖拽 `<path>` + `<g id="#rrggbbff">`；`bc_1280` 体积 **`-40%`**（`68.6 → 41.3 KB`）、细长伪边 **`-75%`**、零面积碎点 **`47 → 1`**、PSNR **`+0.91 dB`**；`laptop_1024` 触控板 MSE **`1041 → 9.2`** |
| **AI 2× 高清修复（压缩模糊图）** | `354×326 JPEG q=0.52`（11.9 KB）矢量化 PSNR **`+2.24 dB`**，干净低清 PNG 亦 **`+2.01 dB`**；WebGPU 耗时 `128²` 仅 **`170 ms`**、`354×326` 约 **`1.5 s`**（较 WASM 提速 **`6.9×`**） |
| **原生渐变拟合（线性 + 径向）** | 偏心 3D 光泽球 **`+12.73 dB`**（圆心误差 `0.3 px`），聚光圆角图标路径命令 **`-92%`**；平涂插画回归集保持 **`0` 误触发** |
| **高保真细节预设校准** | 4 图实测平均命令数 **`-94%`**、平均 PSNR **`+0.70 dB`**（图标单图最高 **`+3.90 dB`**） |
| **纯色去白底保护** | 修复蓝色通道色差权重并内置内部同色保护，外部 `0 px` 残白边同时深色轮廓保留率提升至 **`85.7%`** |

---

## 🧠 按需 AI 外挂与隐私说明

| 外挂模块 | 模型 | 体积 | 许可 | 推理后端 | 缓存机制 |
| :--- | :--- | :---: | :---: | :--- | :--- |
| **AI 高清修复 ×2** | `2xNomosUni_compact_otf_medium` | `2.30 MB` | CC-BY-4.0 | **WebGPU 优先**（自动回退 WASM SIMD） | Cloudflare R2 按需拉取 → 浏览器 `Cache Storage` 永久缓存 |
| **AI 复杂抠图** | `isnet-general-use-q8`（1024²） | `42.4 MB` | Apache-2.0 | ONNX Runtime 1.22 WASM SIMD | 同上，可在「去背景 → AI 复杂抠图」一键清缓存 |

> 首屏打开页面与日常纯色/矢量化操作均不触发任何模型下载；所有推理均在用户本机完成。

---

## 🛠️ 本地开发与构建

```bash
# 安装开发依赖（含本地测试用脚本环境）
npm install

# 启动本地 HTTP 开发服务（http://127.0.0.1:5188）
npm run dev

# 运行全套回归守护与单元测试（预设、观感指标、图标、精绘、AI 抠图与 AI 超分）
npm test

# 构建纯净线上发布包 dist/
npm run build
```

> **提示**：由于浏览器对 WebAssembly 与 ES Modules 的安全策略限制，请始终通过 `npm run dev` 启动本地服务访问，不要直接双击打开 `file://` 路径。

---

## 📂 核心目录结构

```text
vectorkit/
├── index.html                 # 淡紫粘土风 5 页一屏工作台界面与样式
├── app.js                     # 主控制器（5 大工作台、调色板、检视舞台、批量打包）
├── precision-engine.js        # 自研亚像素共享边界 + 线性/径向渐变精绘引擎
├── precision-worker.js        # 纯 JS 后台 Web Worker 桥接
├── icon-studio.js             # 1:1 软件图标引擎（超椭圆、单色、ICO / ICNS / ZIP 封装）
├── ai-runtime.js              # 共享 ONNX Runtime 1.22（WebGPU 优先 / WASM 回退）底座
├── ai-upscale.js              # 分块透明保真 AI 2× 超分去噪外挂
├── ai-matte.js                # IS-Net 浏览器端复杂背景抠图外挂
├── matte.js                   # 纯色去背景与四边连通内部同色保护
├── preprocess.js / merge-paths.js / svg-enhance.js / svg-compat.js
├── vendor/                    # 本地内置 WASM 引擎（resvg / VTracer / Potrace / SVGO / Paper.js）
├── scripts/                   # 构建、部署、回归守护与单元测试脚本
└── docs/                      # 设计规范、演进路线、实测报告与变更日志
```

---

## 📚 核心文档导航

| 文档 | 内容摘要 |
| :--- | :--- |
| [docs/README.md](./docs/README.md) | 全部 38 份设计、规划、实测与交接文档总索引 |
| [docs/CHANGELOG.md](./docs/CHANGELOG.md) | 完整单小数版本演进记录（`v0.1` – `v10.4`） |
| [docs/PLAN_ROADMAP_V9.md](./docs/PLAN_ROADMAP_V9.md) | 架构演进总纲、里程碑回顾与验证纪律 |
| [docs/PLAN_AI_UPSCALE_V101.md](./docs/PLAN_AI_UPSCALE_V101.md) | AI 2× 超分去噪三模型盲测与 WebGPU 加速设计 |
| [docs/PLAN_V99_V100.md](./docs/PLAN_V99_V100.md) | 径向渐变引擎、全站参数寻优与全面深度审查报告 |
| [docs/HANDOVER_NEXT_MODEL.md](./docs/HANDOVER_NEXT_MODEL.md) | 工程基线、用户偏好边界与后续开发交接简报 |
| [docs/DESIGN.md](./docs/DESIGN.md) | 淡紫粘土型态（Claymorphism）UI 视觉规范 |
| [docs/NEGATIVE_RESULTS.md](./docs/NEGATIVE_RESULTS.md) | 已证伪优化路径清单（防止重复踩坑） |
| [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md) | 第三方开源组件与 AI 模型许可声明 |

---

## 📄 许可与归档

- 本项目源码以 **[MIT License](./LICENSE)** 开源，内置第三方引擎与 AI 模型许可详见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。
- 历史孤儿分支索引：`orphan/Vector-DB`（冻结存档，详见 [MERGE-REPORT.md](./MERGE-REPORT.md)）。
