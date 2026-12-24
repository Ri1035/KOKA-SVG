# AI 接棒交接简报（Next Model Handover）

> 本文档为后续接手开发者/模型提供**零歧义工程上下文、当前精确基线、用户拍板边界与操作规范**，开工前请先通读本页与 [`PLAN_ROADMAP_V9.md`](./PLAN_ROADMAP_V9.md)。

---

## 一、当前精确基线（2026-12-25）

- **GitHub 仓库**：`https://github.com/Ri1035/KOKA-SVG`（原 `Ri1035/vectorkit`，默认分支 `main`，开发者 `Ri1035 <koka2996978242@outlook.com>`）。
- **当前最新基线**：版本 **`v10.4`**（以 `v10.2` 为干净底座重构并精选吸收 `v10.3` 零回归增益与 Vector Magic 逆向实证：同色独立可拖拽 `<path>` + `<g id="#rrggbbff">` 分组与 SVGO 保真、DAG 防死循环颜色感知碎块吸收、面积归一化夹层伪边消除与零面积退化环过滤、高分色数防爆炸聚类、恒定死区三阶段 L1 精修与小闭环防塌缩；**零额外外挂模型与存储依赖**），已同步推送 `origin/main`、发布 GitHub Release 并部署至 Cloudflare Pages。
- **线上生产地址**：`https://vectorkit.pages.dev`（Cloudflare Pages 项目名 `vectorkit`，Branch `main`）。
- **专属 Cloudflare R2 AI 模型仓（`vectorkit-models`）**：公开域名 `https://pub-fd9dfde9afe14a91be8d1ec991954f07.r2.dev/`（全量 `Cache-Control: public, max-age=31536000, immutable` + `CORS *`）：
  - `ai-runtime/v2/`：`onnxruntime-web@1.22.0`（WebGPU JSEP 包 + 轻量 WASM SIMD 包）
  - `ai-upscale/v1/2xNomosUni_compact_otf_medium.onnx`（2.30 MB，CC-BY-4.0）
  - `ai-matte/v1/isnet-general-use-q8.onnx`（42.4 MB，Apache-2.0，保留历史路径不令旧缓存失效）
- **回滚基线标签**：`v10.2`（提交 `a6a8da3`，精绘引擎升级前稳定基线）与 `v8.8`（提交 `1c12930`，旧引擎历史基线），Git Tag + GitHub Release 均已保留，仅在用户要求回退时使用。

---

## 二、用户拍板的硬性边界与偏好（切勿擅自推翻）

1. **核心使用场景**：用户主要用此工具制作 **软件图标（1:1 全平台图标）** 以及 **扁平 Logo / 图标文字 / 卡通插画**。
2. **算力与耗时预算**：**时间不是问题** —— 允许在后台 Web Worker 中运行高质量多阶段迭代计算，**绝不为图快牺牲画质**。
3. **永久废弃的功能（严禁加回）**：
   - CorelDRAW X4 历史兼容模式（`exportMode: legacy` / `toLegacySvg`）
   - CMYK EPS 印刷导出（`eps-export.js` / `cmyk.js` 已列入 `scripts/build.mjs` `DEV_ONLY`）
   - DXF 切割导出（`dxf-export.js` 已列入 `DEV_ONLY`）
4. **必须保留的 UI 基线**：
   - 淡紫粘土风（Claymorphism，遵循 [`DESIGN.md`](./DESIGN.md)）
   - 顶部单行功能栏（5 页：`位图→矢量`、`矢量→位图`、`去背景`、`优化`、`图标生成`），桌面端 **`100dvh` 一屏免外层整页滚动**，右侧舞台作为**唯一上传入口**，主操作钮位于 `.stage-head`。
5. **版本规则（由 `npm test` 强制校验）**：
   - 严格采用**一维小数累计递增**：`v10.0` → `v10.1` → `v10.2` → …（逢 10 进 1）。
   - **禁止**在 `package.json`、`CHANGELOG.md` 或任何规划文档的 `## / ###` 标题里出现三段式版本号（如 `v10.2.0`）。
6. **发布纪律**：
   - 每次改动完成并自验通过后，由用户授权路径直接推送 GitHub `main`、部署 Cloudflare Pages 并按需发布 Release（切勿将任何 API Token 写入仓库文件或打印在终端/对话输出中）。

---

## 三、开发、测试与浏览器实测硬规则

1. **浏览器验收规范**：
   - 若本机启用了 `ego-browser` 规则，严禁调用内置浏览器子代理，统一使用 `ego-browser nodejs -e "await import('file:///...')"` 运行 UTF-8 `.mjs` 脚本验证。
   - **多视口必测**：覆盖 `1280×650`、`1150×660`、`1920×1080` 与 `390×844` 手机端（含载入图与出图态），核实桌面 `outerScrollY === 0`、`outerScrollX === 0`、单行顶栏与控制台零报错。
   - 验收完成后务必关闭浏览器空间（`await task.finish({ keep: [] })`）与临时本地静态服务进程。
2. **命令行与环境注意（Windows PowerShell 5.1）**：
   - 不可用 bash `&&`、`||` 或 `grep`/`head`；使用 `;` 并检查 `$LASTEXITCODE`，搜索代码用 `Select-String`。
   - 运行多行或含中文/引号的 JS 脚本时，写入临时 UTF-8 `.mjs` 文件执行，不要直接塞入 `-e`。
3. **每次改动必过命令**：
   - `npm test`（运行 `scripts/check-presets.cjs` 及 `verify-perceptual`、`verify-icon-studio`、`verify-precision`、`verify-ai-matte`、`verify-ai-upscale` 全套断言）
   - `npm run build`（生成并校验 `dist/`，确保废弃模块不入线上包）
   - `npm run deploy`（通过环境变量提供 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`）

---

## 四、核心文件索引

| 文件路径 | 职责与修改注意 |
| --- | --- |
| `index.html` | 全部 CSS 与 DOM（`.topbar` 5 标签单行、`100dvh` 桌面锁定、`.sidebar-card`、`inspectBar`、AI 外挂开关等） |
| `app.js` | 主前端控制器：5 大工作台、`PRESETS`/`SCHEMA`/`TEMPLATES`、`runVectorize`、可视化调色板、图标套件与 AI 外挂缓存联动 |
| `precision-engine.js` / `precision-worker.js` | 自研亚像素共享边界精绘引擎（L1 转角平滑、旋转椭圆拟合、`<linearGradient>` 与 `<radialGradient>` 全渐变拟合）与纯 JS 后台 Web Worker |
| `icon-studio.js` | 1:1 软件图标生成核心（去白底/不去白底、Apple 超椭圆 Squircle、单色/`currentColor`、零依赖 `.ico` / `.icns` / PKZIP 打包） |
| `ai-runtime.js` | 共享 ONNX Runtime 1.22（WebGPU 优先 / WASM SIMD 安全回退）与统一 `Cache Storage` 缓存底座 |
| `ai-upscale.js` | Cloudflare R2 按需 AI 2× 超分去噪模块（`2xNomosUni_compact_otf_medium`，分块重叠裁剪、透明边外溢防黑边） |
| `ai-matte.js` | Cloudflare R2 按需 AI 复杂背景抠图模块（`IS-Net` INT8 ONNX，ORT 1.22 WASM SIMD） |
| `matte.js` | 纯色去背景核心（各向同性 RGB 色差、`protectInteriorFromMatte` 四边连通内部同色保护） |
| `preprocess.js` / `merge-paths.js` / `svg-enhance.js` / `svg-compat.js` | VTracer 辅助预处理、Paper.js 同色并集、近似色归并、白底剥离与描边防白缝 |
| `docs/NEGATIVE_RESULTS.md` | **开工引擎优化前必读**：N1–N13 已证伪路径，严禁在 VTracer 输出上直接套几何平滑或局部 refit |
| `scripts/check-presets.cjs` | 核心回归守门脚本：新增控件、预设或模块后同步补充守护断言 |

---

## 五、后续可选拓展方向（按需评估）

1. **点选局部抠图外挂（SlimSAM / MobileSAM ~14 MB）**：在 R2 挂载轻量交互式分割模型，支持从多元素截图/海报中左键点选保留局部主体直出 1:1 图标。
2. **AI 线稿提取外挂**：把彩色卡通图或拍照手绘草图抽成干净黑白墨线，直出极简单色线性图标 SVG。
3. **真实素材持续调优**：若用户在特定字体、细渐变或复杂图标上反馈边界瑕疵，先入测试集定量复现再优化，坚守「不以回归已有测试集为代价」。
