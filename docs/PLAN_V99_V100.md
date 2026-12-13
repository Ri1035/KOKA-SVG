# VectorKit `v9.9` – `v10.0` 演进计划（方向 C 引擎极限打磨 · 全软件参数最优寻优 · 全面审查与里程碑发行）

> **单一事实来源（防上下文淹没）**
> - **前置基线**：`v9.8`（提交 `8b35aa5`，已完成方向 1/2/3 并上线 `https://vectorkit.pages.dev`）
> - **目标版本**：`v9.9`（方向 C：`<radialGradient>` 径向渐变拟合 + 全软件默认参数数据驱动寻优）→ **`v10.0`**（全项目代码/安全/UX 深度审查修复 + 全 5 页 E2E 验收 + GitHub Release 正式发行）
> - **版本纪律**：严格单小数逢 10 进 1（`v9.8` → `v9.9` → `v10.0`），绝不出现三段式版本。

---

## 一、`v9.9`：`<radialGradient>` 径向渐变识别拟合 + 全软件默认参数寻优

### 1.1 径向渐变 `<radialGradient>` 自动识别与拟合（[`precision-engine.js`](../precision-engine.js)）
- **数学方案（零依赖纯 JS，亚毫秒级收敛）**：
  1. **同心平滑环 RAG 聚簇**：在线性渐变归并之后，对剩余通过连续边界校验（原图跨界色跃变均值 `≤ 10.5 RGB`、接触边长 `≥ 10`）的相邻色带构造无阶跃候选群，同时也检验独立大面积非线性色区（如单环柔光球）。
  2. **闭式 4×4 各向同性二次颜色场初值**：对内点采样拟合 $C_k(x,y) \approx q_k (x^2+y^2) + u_k x + v_k y + c_k$，按三通道曲率能量加权直接给出闭式圆心初值 $(cx_0, cy_0) = (-\frac{\sum q_k u_k}{2\sum q_k^2}, -\frac{\sum q_k v_k}{2\sum q_k^2})$，辅以局部颜色极值点作为备选初值。
  3. **阻尼 Gauss-Newton 精确欧氏径向拟合**：针对标准 SVG `<radialGradient>` 模型 $d_i = \sqrt{(x_i - cx)^2 + (y_i - cy)^2}$，交替闭式求解 1D 线性色标与阻尼 Gauss-Newton 更新 $(cx, cy)$（5 次迭代内收敛至亚像素精度）。
  4. **2/3 色标自适应最小二乘**：在收敛半径 $R$ 上拟合 2 色标（`0% / 100%`）与分段线性 3 色标（`0% / 50% / 100%` 屋顶基函数）；仅当 3 色标显著降低残差（RMSE 降幅 `≥ 25%` 且 `> 0.8 RGB`）时输出 3 色标（还原 3D 球体高光与暗边）。
  5. **防误触发与模型选择硬门槛**：
     - 显著优于平涂：`radR2 >= 0.86`、`radRmse <= 5.8`、`radRmse <= flatRmse * 0.65`、`spanDE >= 10`；
     - 显著优于线性渐变：`radRmse < linRmse * 0.72`（防止大半径假径向替代真线性渐变）；
     - 空间局域性与张角校验：`R <= 2.2 * max(bw, bh)` 且像素绕圆心覆盖角度 `≥ 110°`。
  6. **亚像素反解与 SVG 输出**：`createSnapper` 同步支持 `radial` 渐变场精确颜色评估，保证径向渐变球体/图标边缘 50% 等值线亚像素贴合；输出 `<radialGradient id="vgN" gradientUnits="userSpaceOnUse" cx="..." cy="..." r="...">`。

### 1.2 全软件 5 大工作台默认参数数据驱动寻优
- **客观多图基准集（8 类覆盖真实图标、卡通、JPEG、风景、线/径向渐变与硬边几何）**：
  1. `测试文件.png`（708×653，抗锯齿卡通宇航员猫）
  2. `docs/assets/verify/bc-test.jpg`（1280×1280，复杂 JPEG 卡通插画）
  3. `docs/assets/verify/winter-593.png`（593×807，风景 + 太阳渐变）
  4. `public/icon-light-512.png`（512×512，软件图标）
  5. 合成现代线性渐变 App 图标（360×360）
  6. 合成径向光泽球体 / 中心聚光 App 图标（360×360，含高光偏心 + 中心同心两种）
  7. 合成锐利几何文字徽章（400×400，测试直边/锐角/小高光）
- **评估指标**：`PSNR`、`ssimEdge`、`jag`、`speck`、路径数、命令/节点数、SVG 体积、耗时 + 渲染 PNG 目视核验。
- **全软件参数审查范围**：
  - Tab 1 精绘引擎 `deriveParams`（`tol / smooth / mrfBeta / l1AngleWeight / l1DeadZone / strokeWidth / detail 档去噪策略`）与 6 大模板默认值；
  - Tab 2「矢量→位图」默认超采样 / 引擎 / 缩放；
  - Tab 3「去背景」纯色默认容差 / 收缩 / 羽化；
  - Tab 4「优化压缩」默认开关（修复 `mergeOn3 / fragOn3 / smoothEdge3` 默认破坏几何、修复 SVGO `removeTitle/removeDesc` 布尔反转）；
  - Tab 5「图标生成」默认 `ensureIconSvg` 矢量化与 1:1 构图参数。

---

## 二、`v10.0`：全项目全面审查 + E2E 验收 + 正式发行（GitHub Release）

1. **全面静态与运行时代码审查**：
   - 扫描全部生产源码（`index.html`, `app.js`, `precision-engine.js`, `precision-worker.js`, `icon-studio.js`, `ai-matte.js`, `matte.js`, `preprocess.js`, `merge-paths.js`, `svg-enhance.js`, `svg-compat.js`, `denoise.js`, `refine.js`）中的死代码、未释放 ObjectURL/ImageBitmap、XSS 转义隐患、竞态条件、边界输入异常、控制台警告、以及潜在密钥泄露扫描。
   - 校验 `README.md`、`THIRD-PARTY-NOTICES.md`、`docs/CHANGELOG.md`、`docs/PLAN_ROADMAP_V9.md`、`docs/HANDOVER_NEXT_MODEL.md` 与 `v10.0` 严格同步。
2. **全 5 页多视口 `ego-browser` 端到端实测**：
   - 覆盖 `1150×660`、`1280×650`、`1920×1080`、`390×844`，实测全部 5 个 Tab（含 `<linearGradient>`、`<radialGradient>`、宇航员猫回归、矢量→位图、AI 复杂抠图、无损优化、图标 `.icns`/ZIP/批量）与 0 控制台报错。
3. **发布与发行**：
   - `npm test` 100% 通过 + `npm run build` 净包检查；
   - 推送 GitHub `main` → 部署 Cloudflare Pages 生产环境并实测 → 打 `v10.0` Git Tag 并创建 GitHub Release 正式发行版。
