# VectorKit v9.6 – v9.8 演进计划：全平台图标套件、微渐变 `<linearGradient>` 与 R2 按需 AI 复杂抠图

> **制定日期**：2026-12-13  
> **基准版本**：`v9.5`（提交 `dae8842`）  
> **版本号纪律**：严格单小数递进（`v9.6` → `v9.7` → `v9.8`），每版独立单元测试 + 实测验收 + 独立提交。

---

## 一、`v9.6`：方向 1 · 软件发版全平台图标套件（Tab 5「图标生成」）

1. **macOS 原生 `.icns` 零依赖二进制封装（[`icon-studio.js`](../icon-studio.js)）**
   - `buildIcnsBytes(frames)` / `buildIcnsBlob(frames)`：大端格式 `icns` 魔数 + 现代 PNG OSType 块（`icp4` 16、`ic11` 32@2x、`icp5` 32、`ic12` 64@2x、`icp6` 48、`ic07` 128、`ic13` 256@2x、`ic08` 256、`ic14` 512@2x、`ic09` 512、`ic10` 1024@2x）。
   - 同时接入 Tab 5 独立下载与「全套 ZIP」（ZIP 内同步包含 `${base}.svg`、`favicon.ico`、`${base}.icns`、`png/16..1024`、`manifest-icons.json`）。
2. **真实系统桌面场景预览（Tab 5 `#iconViewSeg` 新增「系统场景」）**
   - 在舞台内紧凑模拟 **macOS Dock（毛玻璃底栏）**、**Windows 11 任务栏（浅/深色）** 与 **手机 App 桌面格（含超椭圆/圆角与标题）**，直观检查图标视觉重心与留白比例，严格维持桌面 `100dvh` 零外层滚动。
3. **单色 / `currentColor` 开发者图标模式**
   - 在 Tab 5「样式与微调」新增色彩风格：`原色` / `纯黑 #111827` / `纯白 #FFFFFF` / `开发单色 currentColor`（PNG/ICO/ICNS 按深/浅纯色渲染剪影，SVG 导出自动将主体填充写为指定色或 `currentColor`，适配深浅色模式工具栏与 Favicon）。
4. **多图批量规范化制图标（Batch Icon Queue）**
   - Tab 5 支持一次选择或拖入多张图片/SVG；展示紧凑队列条（可点击切换预览任意一张），并一键触发「批量打包 ZIP」将全部图片按当前统一的去白底/留白/超椭圆/单色/尺寸配置批量处理并打包下载。

---

## 二、`v9.7`：方向 2 · 现代微渐变 `<linearGradient>` 自动拟合（[`precision-engine.js`](../precision-engine.js)）

### 算法管线（零外部依赖，严格防误触发）
1. **阶段 A：相邻平滑渐变色带自动归并（RAG Band Merging）**
   - 在 `mergeSmallRegions` 之后、构图之前，检查所有 4-连通区域对 `(A, B)`：若两区域共享显著边界、平均色差适中（`ΔE ∈ [5, 36]`），且并集区域内部像素在原图上拟合二维线性色彩平面 `C(x,y) = d_x·x + d_y·y + c_0`（3×3 闭式正规方程）后，**线性梯度 RMSE 严格低于各自平涂误差**且 `R² >= 0.80`、无明显内部硬阶跃，则合并为同一渐变候选区（支持连环合并 2–6 层过渡色带，例如日落太阳、现代 App 图标渐变背景）。
2. **阶段 B：单区域线性渐变拟合与原生 SVG 输出**
   - 对每个面积 ≥ 阈值的区域，沿原图内部像素解 RGB 三通道线性平面，取 3×2 雅可比矩阵 `J = [∇R; ∇G; ∇B]` 的第一主奇异向量作为全局梯度主轴 `(ux, uy)`；
   - 将区域所有像素投影到主轴 `[tMin, tMax]`，采样起点/中点/终点色值；
   - **严格门槛防误触发**：仅当 `R² >= 0.82`、线性梯度 RMSE 相比平涂均值降低 `≥ 26%`、且首尾 `ΔE >= 8.5` 时，才升级为 `<defs><linearGradient id="vgN" gradientUnits="userSpaceOnUse" x1=... y1=... x2=... y2=...>`（平涂 Logo 如 `测试文件.png` / `icon-512` 保持 0 误触发，100% 纯色输出；现代渐变图标如 `makeIconDemo` 与 `winter-593` 太阳平滑还原为原生线性渐变）。
3. **UI 接入**：在 Tab 1 快捷选项与精绘引擎高级参数增加「微渐变拟合（`<linearGradient>`）」开关（默认开启，可随时关闭回纯平涂）。

---

## 三、`v9.8`：方向 3 · Cloudflare R2 模型托管 + 按需加载浏览器端 AI 复杂背景抠图

1. **Cloudflare R2 专用模型桶配置**
   - 新建公开只读模型桶 `vectorkit-models`，启用 `r2.dev` 公开访问并配置严格 CORS（允许 `https://vectorkit.pages.dev`、`https://*.vectorkit.pages.dev`、`http://127.0.0.1:*`、`http://localhost:*`）。
   - 上传全部自托管文件（零第三方 CDN 依赖）：
     - `isnet-general-use-q8.onnx`（44.4 MB，Apache-2.0，`1024×1024` 通用高精度对象/插画/人像分割）
     - `ort.wasm.min.mjs` + `ort-wasm-simd-threaded.wasm` + `ort-wasm-simd-threaded.mjs`（`onnxruntime-web` 运行时）
   - 第三方许可归属同步登记至 [`THIRD-PARTY-NOTICES.md`](../THIRD-PARTY-NOTICES.md)。
2. **按需加载 AI 抠图引擎（[`ai-matte.js`](../ai-matte.js)）**
   - 仅当用户主动选择「AI 复杂抠图」时触发加载，首屏 0 KB 额外负担；
   - 使用浏览器 **Cache API（`vk-ai-models-v1`）** 持久化缓存模型与 WASM，首次下载实时显示进度（`MB / MB`），二次使用秒级本地命中；
   - 优先 `webgpu`，自动回退单/多线程 `wasm`，并带优雅错误提示与一键回退本地纯色去底；
   - 预处理严格按 IS-Net 规范缩放到 `1024×1024`、`(x/255 - 0.5) / 1.0` 归一化为 `NCHW float32`，输出概率图双线性映射回原图 Alpha 通道并结合精细边缘羽化/去溢色。
3. **无缝接入 Tab 3「去背景」与 Tab 5「图标生成」**
   - Tab 3「去背景」新增引擎切换：`纯色快速抠图` / `AI 复杂抠图（R2 按需）`；
   - Tab 5「图标生成」背景模式扩展为：`去白底` / `AI 抠图` / `不去白底`，让复杂场景图也能一键生成干净 1:1 SVG/PNG/ICO/ICNS/ZIP 图标包。

---

## 四、验收标准

- 每版推进前先跑 `npm test` + `npm run build`，均保持 0 报错与单小数版本号一致；
- `v9.7` 需在渐变图标（`makeIconDemo`）、`winter-593`（太阳渐变）与平涂集（`测试文件.png` / `bc-test.jpg` / `icon-512.png`）跑定量对比与目视检查（渐变图 PSNR 显著上升，平涂图 0 退化）；
- `v9.8` 需在 `ego-browser` 中真实触发从 Cloudflare R2 下载模型 + 本地推理真实复杂背景测试图 + 验证 `https://vectorkit.pages.dev` 线上全功能与多视口 `outerScrollY === 0`、控制台 0 报错。
