# v9.3 专项设计：自研亚像素精绘引擎（Precision Engine）与图标 1:1 SVG 导出

> **立项动机（2026-12-13 用户实测反馈）**：
> 1. 实测 708×653 卡通软件图标（宇航员猫）在旧默认 VTracer 管线下产生 **171 条路径 / 11,251 节点 / 192.8 KB**，边缘存在灰边毛刺与起伏抖动，SVG 表现距 Vector Magic 仍有明显差距。
> 2. 「图标生成（Icon Studio）」除 PNG 与 Windows `.ico` 外，需支持直接输出**严格 1:1 纯矢量 SVG 图标**（支持去白底 / 不去白底、安全边距、圆角裁切与底板）。

---

## 一、开源调研与算法选型（拒绝闭门造车）

开工前检索并逐文件审读了 2025–2026 主流开源彩色矢量化方案：

| 开源方案 | 许可 | 架构评估 | 采纳策略 |
| --- | --- | --- | --- |
| **zavants/VectorFree** | MIT OR Apache-2.0（Rust） | 完整落地 Diebel (2008) 论文管线：CIE Lab 加权 K-Means++、抗锯齿混合色剔除（`prune_blend_colors` / `blend_owner`）、预乘 Alpha 超采样、交汇点切分共享边界图（`BoundaryGraph`）、50% 等值线亚像素反解（`Snapper`）、直臂求交锐角还原、Taubin 无收缩平滑、直线段提取 + Schneider 三次贝塞尔拟合 | **核心基座**：以零外部依赖的纯 TypedArray ES 模块完整移植并增强为 `precision-engine.js`（已在 `THIRD-PARTY-NOTICES.md` 声明） |
| **PhenX/Trazor**（MIT ≤ `d5dd561`） | MIT（后续改为 FSL-1.1） | Oklab 聚类 + 裂缝共享边 + 最小二乘顶点微调 | 借鉴其 Oklab/感知色差与无缝 cutout/stacked 架构思路，不引入 FSL 协议代码 |
| **Vector Magic 逆向参考** | 仓内已归档（`03_VM算法参考.md`） | 尖角保留、C1 手柄共线、共线三次贝塞尔直化为 `L` | 融入曲线段后处理与尖角/共线判定 |
| **visioncortex/vtracer** | MIT OR Apache-2.0（WASM） | 速度快但缺乏抗锯齿颜色解混、无亚像素 50% 等值线反解、节点偏碎 | 保留为备选引擎（兼顾照片/特殊风格及历史回归） |

> **关键架构收益**：纯 JS TypedArray 引擎首屏零 WASM 下载阻塞，且规避了 `NEGATIVE_RESULTS.md`（A1）中 Chromium/Edge 下 ES Module Web Worker 加载 WASM 永久挂起的历史缺陷；通过阶段间 `yieldFrame()` 保持界面响应与实时进度条更新。

---

## 二、自研 `precision-engine.js` 五阶段管线

```
输入 RGBA
  ↓ ① 感知调色板与混色剔除（CIE Lab K-Means++ + blend_dist2 抗锯齿过渡色过滤 + 众数主色）
  ↓ ② 预乘 Alpha 超采样 + 混色归属分割（blend_owner）+ 3×3 保角众数滤噪 + 小连通域吸收
  ↓ ③ 交汇点切分共享边界图（BoundaryGraph：度 > 2 为交汇点，每条共享链仅存一次）
  ↓ ④ 多尺度角点检测 → Diebel 50% 等值线亚像素反解 → 直臂求交尖角还原 → Taubin 无收缩平滑
      → 洁净直线段识别 → Schneider 最小二乘 C1 三次贝塞尔拟合 → 共线直化
  ↓ ⑤ 共享边双向复用组装（Cutout 无缝 / Stacked 叠层）+ 标准 SVG 输出
```

### 2.1 逐项击破四大痛点

1. **解决“碎色块太多”**：
   - `pruneBlendColors` 自动剔除落在任意两真实主色 RGB 线段上的低占比抗锯齿过渡色（如黑描边与白底之间的各阶灰边）。
   - `blendOwner` 在逐像素贴标签时识别过渡像素并将其直接归入更接近的端点主色，杜绝边缘碎条。
   - 图标/插画模式取每簇**众数像素色**（真实平涂底色），而非被边缘混色拉灰的均值。
2. **解决“边缘毛刺 / 锯齿感”**：
   - 预乘 Alpha 双线性超采样（`≤400px` 用 `×3`，`401–1600px` 用 `×2`，像素画 `×1`）。
   - `Snapper` 在原图连续双线性场中沿颜色混合投影梯度（或透明边缘的 Alpha 梯度）执行 Newton 迭代，将非角点边界精确拉到 **50% 覆盖率等值线**。
   - `sharpenCorners` 用角点两侧直臂最小二乘直线交点还原被抗锯齿磨钝的锐角（星芒、文字、几何图标尖角）。
3. **解决“曲线不够圆润干净” & “节点数夸张”**：
   - 仅在交汇点间共享链上执行一次 **Taubin 无收缩平滑**（`+0.5 / -0.53`，不使圆形缩水）+ **Clean-Lines 直线识别** + **Schneider 三次贝塞尔拟合（含 6 轮 Newton-Raphson 重参数化与内部断点 C1 共线切线）**。
   - 拟合结果正向/反向复用于左右相邻区域，**数学上彻底杜绝白缝与撕裂**（严格遵守 `NEGATIVE_RESULTS.md` N8）。

### 2.2 预设体系与 Tab 1 接入

- 在 `#engineSeg` 新增并默认选中 **`精绘 亚像素`（`precision`）**，保留 `VTracer` / `Potrace` / `ImageTracer`。
- Tab 1 六大风格模板映射：
  - **默认均衡（`daily`）** → `precision`（`art_blended` · `medium`，自动抗锯齿解混 + 亚像素精绘）
  - **卡通插画（`artwork`）** → `precision`（`art_blended` · `high`，保护小高光与细腻轮廓）
  - **极简少节点（`lean`）** → `precision`（`art_blended` · `low`，更大拟合容差与更强平滑，极致精简节点）
  - **高保真细节（`faithful`）** → `precision`（`photo` · `high`，更丰富色阶与细粒度边界）
  - **分层叠加（`editable`）** → `precision`（`art_blended` · `medium` + `stacked` 叠层，移动单个色块不露白缝）
  - **黑白线稿（`line`）** → `vtracer`（黑白双值 stacked，延续稳定线稿基线）

---

## 三、Tab 5「图标生成」1:1 纯矢量 SVG 导出规格

### 3.1 两条输入链路，一律输出真矢量 1:1 SVG（绝不用 `<image>` 套壳位图）

| 输入类型 | 1:1 SVG 生成策略 |
| --- | --- |
| **源为 `.svg` / `.svgz` 或 Tab 1 一键导入** | 按 `computeSquarePlan` 在源图坐标系中计算精确 `translate + scale`，用 `frameSquareSvg()` 重封装为 `width="N" height="N" viewBox="0 0 N N"`；去白底开启时自动剥离铺满画布的底板层；按需注入纯色底板 `<rect>` 与圆角 `<clipPath>` |
| **源为位图（PNG / JPG / WebP）** | 对已预处理好的工作图 `prepared.workData`（去白底模式下已带干净透明通道且保留内部白色）直接调用 `precision-engine.js` 矢量化（透明像素直接映射为 `OUTSIDE`，边缘走 Alpha 亚像素反解，无白边），再经 `frameSquareSvg()` 严格 `1:1` 构图封装与 SVGO 精简 |

### 3.2 界面交互（维持 100dvh 桌面零滚动）

- Tab 5 `.stage-head` 操作钮区：`换图` · `生成图标` · **`下载 SVG`**（`#dl5Svg`）· `下载 PNG`（`#dl5`）· `下载 ICO`（`#dl5Ico`）。
- 导出尺寸、安全留白、去白底 / 不去白底、底板背景、圆角比例（0% / 22% / 50%）在 PNG、ICO、SVG 三种格式间完全一致。

---

## 四、量化与目视验收门槛

1. **多图定量对比**（Node + `resvg` 同口径对比 `precision` vs `vtracer`）：
   - 测试集：用户实测宇航员猫（708×653）、`bc-test.jpg`、`winter-593.png`、`public/icon-light-512.png`。
   - 核心指标：节点数大幅下降（目标降低 ≥ 60%–85%）、碎块分 `speckScore` 下降、白缝 ≈ 0、PSNR 持平或提升、边缘平滑清晰。
2. **自动化与真浏览器回归**：
   - 新增 `scripts/verify-precision.mjs` 纳入 `npm test`；扩充 `scripts/verify-icon-studio.mjs` 验证 `frameSquareSvg` 的 1:1 `viewBox`、底板、圆角 `<clipPath>` 与无 `<image>` 纯矢量契约。
   - `npm test` + `npm run build` 全绿；`ego-browser` 覆盖 `1150×660`、`1280×650`（已载入态）、`1366×768`、`1920×1080`、`390×844`，校验顶栏单行不折行、`outerScrollY === 0`、控制台 0 报错，并实测 Tab 1 线框节点与 Tab 5 下载 PNG / SVG / ICO。
