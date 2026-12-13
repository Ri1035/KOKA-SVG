# AI 接棒交接简报（Next Model Handover）

> 本文档为后续接手模型提供**零歧义工程上下文、当前基线状态、用户明确决策与操作规范**，开工前请先通读本页及 [`PLAN_ROADMAP_V9.md`](./PLAN_ROADMAP_V9.md)。

---

## 一、当前精确基线（2026-12-13）

- **本地工作目录**：`C:\Users\KOKA\Desktop\SVG`（Windows 11 + PowerShell 5.1；`core.autocrlf = true`，仓库源码主要为 CRLF）。
- **GitHub 仓库**：`https://github.com/Ri1035/vectorkit`（默认分支 `main`，开发者 `Ri1035 <koka2996978242@outlook.com>`）。
- **当前最新基线**：版本 **`v10.0`**（里程碑发行版：二阶亚像素精绘引擎 + `<linearGradient>` / `<radialGradient>` 全渐变拟合 + 纯 JS Web Worker `precision-worker.js` + 全软件最优默认参数 + 全平台软件图标套件 `.icns`/桌面场景/单色/批量 + Cloudflare R2 `vectorkit-models` 自托管按需 AI 复杂抠图 + 全项目内存/安全/UX 审查加固），已推送 `origin/main`、部署 Cloudflare Pages 并打 `v10.0` GitHub Release。
- **线上生产地址**：`https://vectorkit.pages.dev`（Cloudflare Pages 项目名 `vectorkit`，Branch `main`）；**专属 R2 AI 模型仓**：`vectorkit-models`（公开域名 `https://pub-fd9dfde9afe14a91be8d1ec991954f07.r2.dev/ai-matte/v1/`）。
- **回滚基线标签**：`v8.8`（提交 `1c12930`，Git Tag + GitHub Release 已保留，仅在用户要求回退时使用）。

---

## 二、用户拍板的硬性边界与偏好（切勿擅自推翻）

1. **核心使用场景**：用户主要用此工具制作 **软件图标** 以及 **扁平 Logo / 图标文字 / 卡通插画**。
2. **算力与耗时预算**：**时间不是问题** —— 允许在后台 Web Worker 中运行高质量多阶段迭代计算（2–15s），**绝不为图快牺牲质量**。
3. **永久废弃的功能（严禁加回）**：
   - CorelDRAW X4 历史兼容模式（`exportMode: legacy` / `toLegacySvg`）
   - CMYK EPS 印刷导出（`eps-export.js` / `cmyk.js` 已列入 `scripts/build.mjs` `DEV_ONLY`）
   - DXF 切割导出（`dxf-export.js` 已列入 `DEV_ONLY`）
4. **必须保留的 UI 基线**：
   - 淡紫粘土风（Claymorphism，遵循 [`DESIGN.md`](./DESIGN.md)）
   - 顶部单行功能栏（含 `v9.2` 将加入的 `图标生成` 共 5 页），桌面端 **`100dvh` 一屏免外层整页滚动**，右侧舞台作为**唯一上传入口**，转换/生成按钮位于 `.stage-head`。
5. **版本规则（由 `npm test` 强制校验）**：
   - 严格采用**一维小数累计递增**：`v9.1` → **`v9.2`** → `v9.3` …（逢 10 进 1，例如 `v9.9` → `v10.0`）。
   - **禁止**在 `package.json`、`CHANGELOG.md` 或任何规划文档的 `## / ###` 标题里出现三段式版本号（如 `v9.2.0`、`1.0.0`）。
6. **发布纪律**：
   - 每次里程碑完成并自验通过后，由用户已授权的路径直接推送 GitHub `main` 并部署到 Cloudflare Pages（切勿将任何 API Token 写入仓库文件或打印在终端/对话输出中）。

---

## 三、开发、测试与浏览器实测硬规则

1. **浏览器验收工具限制**：
   - 若环境配置了 `ego-browser` 规则，**严禁**调用内置浏览器子代理，必须用终端 `ego-browser nodejs -e "await import('file:///...')"` 运行 UTF-8 `.mjs` 脚本验证。
   - **多视口必测**：桌面截图与断言不能只看 `1440×920` 空画布 —— **必测 `1280×650`（模拟 Windows 笔记本缩放后的真实 Chrome 视口）+ 已载入图片且 `#recoBox` 展开状态 + `1150×660` / `1366×768` / `1920×1080` + `390×844` 手机端**，核实 `outerScrollY === 0`、`outerScrollX === 0` 与单行顶栏不换行。
   - 验证完务必 `await task.finish({ keep: [] })` 关闭浏览器空间，并停掉临时本地静态服务器进程。
2. **命令行与环境注意（Windows PowerShell 5.1）**：
   - 不可用 bash `&&`、`||` 或 `grep`/`head`；用 `;` 并检查 `$LASTEXITCODE`，搜索代码用 `Select-String`。
   - 运行 `ego-browser nodejs` 时切勿把含双引号/中文的多行 JS 塞进 `-e`，应写入临时 `.mjs` 后通过 `await import('file:///C:/...')` 执行。
3. **每次改动必过命令**：
   - `npm test`（运行 `scripts/check-presets.cjs` + `scripts/verify-perceptual.mjs` 回归契约与版本一致性断言）
   - `npm run build`（生成并校验 `dist/`，确保废弃模块不入线上包）
   - `npm run deploy`（需要环境中提供 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`，切勿硬编码进仓库）

---

## 四、核心文件索引

| 文件路径 | 职责与修改注意 |
|---|---|
| `index.html` | 全部 CSS 与 DOM（已含 `.topbar` 内联 `.tabs`、`100dvh` 桌面锁定、`.sidebar-card`、`inspectBar` 等）。改 `.canvas-wrap` 务必维持 `display: flex; overflow: hidden` 防非缩放态出现伪滚动条 |
| `app.js` | 主前端控制器：`PRESETS`/`SCHEMA`/`TEMPLATES`、`runVectorize`（含并发防重入）、`createStageFilePicker`、四页切换（`wirePaneTabs`）、`buildWireframeSvg` 与视口缩放平移 |
| `matte.js` | 纯色去背景核心（`detectBackgroundColor`、`removeSolidBackground`、`flattenOnto`、`whitenBackground`），可直接被 `v9.2`「图标生成」复用 |
| `preprocess.js` | 图像预处理、×2 上采样保护（`MAX_UP_PIXELS = 8000000`）、前景细节保护（`protectElements`） |
| `merge-paths.js` | Paper.js 同色路径布尔并集、退化路径剔除、碎片清理、边界吸附、等半径统一 |
| `svg-enhance.js` | 近似碎色合并（`snapFillColors`）、白底板剥离（`dropBackgroundLayer` ≥90% 覆盖门槛）、同色描边防白缝（`addStrokeCompensation`） |
| `precision-engine.js` / `precision-worker.js` | 自研亚像素共享边界精绘引擎（含 L1 转角平滑、旋转椭圆还原、`<linearGradient>` 微渐变自动识别拟合）与纯 JS 后台 Web Worker |
| `icon-studio.js` | 1:1 软件图标生成核心（去白底/不去白底、Apple 超椭圆 Squircle、单色/`currentColor`、零依赖 `.ico` / `.icns` / PKZIP 打包） |
| `ai-matte.js` | Cloudflare R2 按需浏览器端 AI 复杂背景抠图模块（IS-Net INT8 ONNX + `onnxruntime-web` 单线程 WASM SIMD + Cache API 本地持久化） |
| `docs/NEGATIVE_RESULTS.md` | **开工引擎优化前必读**：N1–N13 已证伪路径，严禁在 VTracer 输出上直接再套几何平滑或局部 refit |
| `docs/handover/2026-11-07/03_VM算法参考.md` | Vector Magic 算法细节（L1 转角能量、三阶段共轭梯度、0.7px IRLS、C1 手柄公式） |
| `scripts/check-presets.cjs` | 核心回归守门脚本：新增 Tab / UI 控件或调整基线后同步在此补充契约断言 |

---

## 五、推荐紧接着执行的任务顺序

1. **第一步 · `v9.2`：实现「图标生成」页签** —— 完整规格见 [`PLAN_ICON_STUDIO.md`](./PLAN_ICON_STUDIO.md)（1:1 裁切/居中 + 去白底/不去白底 + PNG & `.ico` 导出 + 5 标签单行顶栏 + 四页+新页全视口浏览器截图验收）。
2. **第二步 · `v9.3` – `v9.5`：自研 Web Worker 亚像素与 L1 共享边界引擎** —— 按 [`PLAN_ROADMAP_V9.md`](./PLAN_ROADMAP_V9.md) 分三步解决边缘毛刺、曲线不圆润、碎色块多与节点夸张问题，并将洁净 SVG 一键打通到「图标生成」。
