# KOKA-VectorKit (`v10.1`)

> 纯前端矢量转换与软件图标工作台：自研亚像素精绘引擎（线性 + 径向渐变）、**AI 2× 高清修复外挂（WebGPU 加速）**、1:1 全平台图标发版套件（SVG / PNG / ICO / ICNS / ZIP）、按需浏览器端 AI 复杂背景抠图、矢量转位图与无损 SVGO 压缩，所有文件全程保留在本地浏览器，绝不上传服务器。

![JavaScript](https://img.shields.io/badge/-JavaScript-f7df1e?logo=javascript&logoColor=black)
![SVG](https://img.shields.io/badge/-SVG-ffb13b?logo=svg&logoColor=white)
![WebAssembly](https://img.shields.io/badge/-WebAssembly-654ff0?logo=webassembly&logoColor=white)
![Cloudflare Pages](https://img.shields.io/badge/Cloudflare%20Pages-在线体验-F38020?logo=cloudflare&logoColor=white)

## 🌐 在线体验

| 入口 | 地址 |
| --- | --- |
| 生产站点 | https://vectorkit.pages.dev |
| 源码仓库 | https://github.com/Ri1035/vectorkit |

## 🚀 五大工作台核心能力

| 工作台 | 核心能力 |
| --- | --- |
| **位图 → 矢量** | 默认启用自研 **精绘亚像素共享边界引擎**（`precision-engine.js` + 纯 JS Web Worker）：CIE Lab 感知色板、3×3 实心核抗锯齿去灰边、Potts/MRF 软边界正则、T/Y 交汇松弛、L1 转角平滑、正圆/旋转椭圆 4 段精准拟合、**原生 `<linearGradient>` 与 `<radialGradient>` 自动识别拟合**；可选按需 **AI 2× 高清修复（2.3 MB 轻量模型 + WebGPU 加速）**拯救低清小图与高压缩 JPEG；支持并排 / 拉链叠加 / 只看矢量 / 线框锚点 800% 检视与可视化调色板编辑；另保留 VTracer / Potrace / ImageTracer 备选引擎 |
| **图标生成（Icon Studio）** | 专为软件发版设计的 1:1 图标制作台：支持去白底 / **AI 复杂抠图** / 不去白底、可选 **AI 2× 高清修复**、紧贴主体居中与安全留白、Apple/Figma 连续曲率超椭圆（Squircle）、单色 / `currentColor` 开发者模式、实时 `PNG / SVG / 线框 / 系统桌面场景（macOS Dock + Win11 浅深色任务栏）` 预览；零依赖直出 **1:1 纯矢量 SVG、PNG、Windows `.ico`、macOS 11 档 `.icns`、13 文件全套 ZIP 与多图批量 ZIP** |
| **去背景** | 支持「纯色快速」（白底 Logo/印章精准去白边且保护主体内部同色）与「AI 复杂抠图」（Cloudflare R2 自托管 Apache-2.0 `IS-Net` INT8 ONNX + `onnxruntime-web@1.22.0` WASM SIMD，首屏 0 字节按需加载，Cache API 永久本地缓存） |
| **矢量 → 位图** | SVG / SVGZ 转 PNG / WebP / JPEG，1×–8× 倍率与 2×/4× 超采样抗锯齿（resvg 高精度渲染） |
| **优化压缩** | SVGO v4 默认无损压缩（保留 viewBox、可选元数据/空容器清理、坐标精度与 SVGZ），另提供可选有损几何合并与平滑后处理 |

## 📖 本地运行与构建

```bash
npm install
npm run dev      # 启动本地开发服务 http://127.0.0.1:5188
npm test         # 运行全部回归断言（预设、观感指标、图标、精绘、AI 抠图与审查守门）
npm run build    # 生成纯净线上发布包 dist/
```

> **提示**：工具依赖 WebAssembly 与 ES Modules，请通过 HTTP 本地服务访问（不要直接双击打开 `file://` 路径）。

## 🧰 技术架构与隐私

- **纯前端零后端**：原生 ES Modules + 纯 JS `precision-worker.js` + 本地内置 `resvg` / `VTracer` / `Potrace` / `SVGO` / `Paper.js`
- **零外部追踪**：所有图片解析、矢量化、图标封装与 AI 推理均在浏览器本地完成；仅当用户主动开启「AI 高清修复 ×2」或「AI 复杂抠图」时，才按需从专属 Cloudflare R2 存储桶拉取模型静态文件并永久缓存在本地浏览器 `Cache Storage`

## 📚 核心文档

| 文档 | 说明 |
| --- | --- |
| [docs/CHANGELOG.md](./docs/CHANGELOG.md) | 完整单小数版本演进历史（`v0.1` – `v10.1`） |
| [docs/PLAN_AI_UPSCALE_V101.md](./docs/PLAN_AI_UPSCALE_V101.md) | `v10.1` AI 2× 超分去噪盲测选型与 WebGPU 加速设计 |
| [docs/PLAN_ROADMAP_V9.md](./docs/PLAN_ROADMAP_V9.md) | `v9` – `v10.1` 演进总纲与验证纪律 |
| [docs/PLAN_V99_V100.md](./docs/PLAN_V99_V100.md) | `v9.9` – `v10.0` 径向渐变、全软件参数寻优与全面审查规划 |
| [docs/HANDOVER_NEXT_MODEL.md](./docs/HANDOVER_NEXT_MODEL.md) | 工程基线、用户偏好边界与开发验收规范 |
| [docs/DESIGN.md](./docs/DESIGN.md) | 淡紫粘土型态（Claymorphism）界面视觉规范 |
| [docs/NEGATIVE_RESULTS.md](./docs/NEGATIVE_RESULTS.md) | 已证伪优化路径清单（防止重复踩坑） |
| [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md) | 第三方开源组件与 AI 模型许可声明 |

## 孤儿分支索引

| 分支 | 来源仓库 | 状态 |
| --- | --- | --- |
| `orphan/Vector-DB` | Vector-DB | 冻结历史存档（见 [MERGE-REPORT.md](./MERGE-REPORT.md)） |
