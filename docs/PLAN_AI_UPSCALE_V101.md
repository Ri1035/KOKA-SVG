# v10.1 计划与实测报告：轻量 AI 2× 高清修复外挂 + ORT 1.22.0 WebGPU 加速

> 日期：2026-12-14 ｜ 目标版本：`v10.1`

## 1. 背景与目标

针对用户提问“有没有外挂模型可以加强 SVG 处理”，确定最优落地路径为 **「轻量 AI 图像修复前处理 + 自研 `precision-engine` 亚像素数学矢量化」**（而非 4–16 GB 需云端 GPU 且易幻觉改图的端到端 SVG 大模型）：

1. 直接复用现有 Cloudflare R2 存储桶（`vectorkit-models`）与零后端纯前端架构；
2. 引入约 2 MB 级轻量 2× 超分去噪模型，解决低分辨率小图与高压缩 JPEG（微信压缩/模糊 Logo/带蚊式噪点插画）矢量化边缘发虚与碎块过多问题；
3. 升级共享 ONNX 运行时至 `onnxruntime-web@1.22.0`，支持 **WebGPU 优先 + 单线程 WASM SIMD 安全回退**。

## 2. 真实素材盲测选型（Chromium WebGPU + WASM 实测）

测试硬件：NVIDIA RTX 40 系列（Lovelace WebGPU）；基准原图：`测试文件.png`（708×652）降采至 `354×326 JPEG q=0.52` 及无损 `354×326 PNG`、`128×128` 扁平几何 Logo。

| 候选模型 | 体积 | 许可 | 压缩图超分 PSNR | 压缩图→SVG PSNR | SVG 命令数 | WebGPU 耗时 | WASM 耗时 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 无 AI（直接矢量化基准） | 0 MB | — | 27.58 dB（双三次） | 24.02 dB | 2,374 | — | — | 基线 |
| `2x-spanx2-ch48.onnx` | 1.58 MB | Apache-2.0 | 26.45 dB | 25.43 dB | 7,760 | 1,074 ms | 7,812 ms | 仅训干净 DIV2K，会放大 JPEG 蚊式噪点导致碎块暴增（淘汰） |
| **`2xNomosUni_compact_otf_medium.onnx`** | **2.30 MB** | **CC-BY-4.0** | **29.39 dB（+1.81）** | **26.26 dB（+2.24）** | **4,314** | **1,514 ms**（128² 仅 **170 ms**） | 10,435 ms | **胜出**：白底零噪点、黑线锐利、压缩图 `+2.24 dB`、干净 PNG 亦 `+2.01 dB` |
| `upscalerjs-esrgan-medium-x2.onnx` | 2.66 MB | MIT | 0.86 dB（NHWC/异常） | — | — | 报错 | 12,199 ms | 导出维度与归一化不兼容（淘汰） |

### 既有 IS-Net 抠图模型 WebGPU 兼容性实测发现

- `isnet-general-use-q8.onnx` 内含 `MaxPool(ceil_mode=1)`，在 ORT 1.22.0 WebGPU 下会报错 `using ceil() in shape computation is not yet supported for MaxPool`；
- 因此 `ai-runtime.js` 采用按模型分流策略：
  - `ai-upscale.js` 请求 `preferWebGpu: true`（WebGPU 提速 **6.9×**，设备不支持时自动回退 WASM）；
  - `ai-matte.js` 请求 `preferWebGpu: false`（升级至 ORT 1.22.0 WASM SIMD 后推理耗时由 `13.6 s` 降至 `10.1 s`，提速 **~26%**；若页面已加载 WebGPU 版 ORT 则直接复用零额外下载；且保留原 R2 模型路径不令旧用户缓存失效）。

## 3. 工程实现要点

- **R2 托管结构**：
  - `ai-runtime/v2/`：`onnxruntime-web@1.22.0` 的 `ort.webgpu.min.mjs` + `jsep.{mjs,wasm}` 与 `ort.wasm.min.mjs` + `wasm` 轻量包；
  - `ai-upscale/v1/2xNomosUni_compact_otf_medium.onnx`（2.30 MB，CC-BY-4.0）。
- **核心模块**：
  - `ai-runtime.js`：统一 WebGPU 探测、按需运行时加载、自动回退会话创建与 Cache Storage 管理；
  - `ai-upscale.js`：256/192 px 分块重叠裁剪、透明 PNG 边缘色彩外溢填充 `bleedTransparentRgb`（防黑边）、2× Alpha 高精合成与每块 `finally` 张量释放；
  - `index.html` / `app.js`：Tab 1「位图→矢量」与 Tab 5「图标生成」新增「AI 高清修复 ×2」快捷开关、同图结果内存缓存复用与低清/JPEG 智能提示。
