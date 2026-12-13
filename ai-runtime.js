/* ============================================================================
 * 浏览器端共享 AI ONNX 运行时与 R2 缓存底座（v10.1）
 *
 * 托管目录：Cloudflare R2（vectorkit-models）
 * 运行时：onnxruntime-web@1.22.0（MIT）
 *   - WebGPU 优先包：ort.webgpu.min.mjs + ort-wasm-simd-threaded.jsep.{mjs,wasm}
 *   - WASM 轻量包：ort.wasm.min.mjs + ort-wasm-simd-threaded.{mjs,wasm}
 * 设计原则：
 *   1. 首屏零加载，完全按需动态 import；
 *   2. WebGPU 可用且模型支持时优先启用 GPU 推理（较 WASM 提速 ~6–7×），
 *      若算子不支持或设备无 WebGPU 则静默安全回退单线程 WASM SIMD；
 *   3. 统一 Cache Storage（vk-ai-models-v1）管理所有外挂模型权重，支持一键清缓存。
 * ============================================================================ */

export const AI_R2_ROOT = 'https://pub-fd9dfde9afe14a91be8d1ec991954f07.r2.dev/';
export const AI_RUNTIME_BASE = AI_R2_ROOT + 'ai-runtime/v2/';
export const AI_ORT_WEBGPU_URL = AI_RUNTIME_BASE + 'ort.webgpu.min.mjs';
export const AI_ORT_WASM_URL = AI_RUNTIME_BASE + 'ort.wasm.min.mjs';
export const AI_MODEL_CACHE_NAME = 'vk-ai-models-v1';

let webGpuProbePromise = null;
let ortWebGpu = null;
let ortWasm = null;
let ortWebGpuPromise = null;
let ortWasmPromise = null;
const sessionResetHooks = new Set();

/** 注册模型会话重置钩子（清空本地缓存时同步释放内存中的推理会话） */
export function registerAiSessionReset(fn) {
  if (typeof fn === 'function') sessionResetHooks.add(fn);
}

/** 探测当前浏览器是否具备可用的 WebGPU 硬件适配器（结果缓存在内存中） */
export async function detectWebGpuSupport() {
  if (webGpuProbePromise) return webGpuProbePromise;
  webGpuProbePromise = (async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
        return false;
      }
      const adapter = await navigator.gpu.requestAdapter();
      return !!adapter;
    } catch {
      return false;
    }
  })();
  return webGpuProbePromise;
}

function configureOrtEnv(ort) {
  if (ort && ort.env) {
    // 屏蔽 ORT 内部 C++ session_state 常规提示日志，保持控制台零告警
    ort.env.logLevel = 'error';
    if (ort.env.wasm) {
      ort.env.wasm.wasmPaths = AI_RUNTIME_BASE;
      // 静态托管无 COOP/COEP 响应头，单线程 + SIMD 可避免 SharedArrayBuffer 报错
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.simd = true;
    }
  }
}

async function importOrtModule(url) {
  const mod = await import(/* @vite-ignore */ url);
  const ort = (mod && mod.InferenceSession) ? mod : ((mod && mod.default) || mod);
  if (!ort || !ort.InferenceSession) throw new Error('ONNX Runtime 模块解析异常');
  configureOrtEnv(ort);
  return ort;
}

/**
 * 按需加载 ONNX Runtime Web（1.22.0）：
 * - 若已加载 WebGPU 版 ORT，后续所有模块（含仅走 WASM 的模型）直接复用，零额外下载；
 * - preferWebGpu=true 且浏览器支持 WebGPU 时加载 ort.webgpu.min.mjs，失败自动回退 ort.wasm.min.mjs；
 * - preferWebGpu=false 时直接加载更轻量的 ort.wasm.min.mjs（省下约 10 MB 下载）。
 */
export async function loadOrtRuntime(opts = {}) {
  const preferWebGpu = !!opts.preferWebGpu;
  const onProgress = opts.onProgress;

  if (ortWebGpu) {
    return { ort: ortWebGpu, hasWebGpu: true };
  }

  if (preferWebGpu) {
    const gpuOk = await detectWebGpuSupport();
    if (gpuOk) {
      if (!ortWebGpuPromise) {
        onProgress?.(6, '从 R2 加载 ONNX WebGPU 运行时');
        ortWebGpuPromise = importOrtModule(AI_ORT_WEBGPU_URL)
          .then(o => { ortWebGpu = o; return o; })
          .catch(err => {
            ortWebGpuPromise = null;
            console.warn('WebGPU 运行时加载失败，自动回退 WASM', err);
            return null;
          });
      }
      const o = await ortWebGpuPromise;
      if (o) return { ort: o, hasWebGpu: true };
    }
  }

  if (ortWasm) {
    return { ort: ortWasm, hasWebGpu: false };
  }
  if (!ortWasmPromise) {
    onProgress?.(6, '从 R2 加载 ONNX WASM 运行时');
    ortWasmPromise = importOrtModule(AI_ORT_WASM_URL)
      .then(o => { ortWasm = o; return o; })
      .catch(err => {
        ortWasmPromise = null;
        throw err;
      });
  }
  const o = await ortWasmPromise;
  return { ort: o, hasWebGpu: false };
}

/**
 * 创建推理会话：优先 WebGPU（当 preferWebGpu=true 且运行时支持时），算子不支持或初始化失败时静默回退 WASM。
 */
export async function createOrtSession(ort, modelBytes, opts = {}) {
  const preferWebGpu = !!opts.preferWebGpu && !!opts.hasWebGpu;
  const graphOptimizationLevel = opts.graphOptimizationLevel || 'all';

  if (preferWebGpu) {
    try {
      const session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ['webgpu'],
        graphOptimizationLevel
      });
      return { session, backend: 'webgpu' };
    } catch (err) {
      console.warn('WebGPU 会话创建失败，已自动回退 WASM SIMD：', err && err.message ? err.message : err);
    }
  }

  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel
  });
  return { session, backend: 'wasm' };
}

/** 检测指定模型 URL 是否已缓存在浏览器 Cache Storage */
export async function isModelUrlCached(url) {
  try {
    if (typeof caches === 'undefined') return false;
    const cache = await caches.open(AI_MODEL_CACHE_NAME);
    const hit = await cache.match(url);
    return !!hit;
  } catch {
    return false;
  }
}

/** 清空全部本地 AI 模型缓存并释放内存会话 */
export async function clearAllAiCaches() {
  for (const fn of sessionResetHooks) {
    try { await fn(); } catch {}
  }
  try {
    if (typeof caches !== 'undefined') await caches.delete(AI_MODEL_CACHE_NAME);
  } catch {}
}

/** 带 Cache API 持久化与流式字节进度回调的二进制拉取器 */
export async function fetchCachedBytes(url, contentType, onBytes) {
  let cache = null;
  try {
    if (typeof caches !== 'undefined') {
      cache = await caches.open(AI_MODEL_CACHE_NAME);
      const hit = await cache.match(url);
      if (hit) {
        const buf = await hit.arrayBuffer();
        if (buf.byteLength > 1000) {
          onBytes?.(buf.byteLength, buf.byteLength, true);
          return { bytes: new Uint8Array(buf), fromCache: true };
        }
      }
    }
  } catch {}

  const resp = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!resp.ok) {
    throw new Error(`R2 模型拉取失败（HTTP ${resp.status}）`);
  }
  const total = Number(resp.headers.get('content-length')) || 0;

  let bytes;
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onBytes?.(loaded, total || loaded, false);
    }
    bytes = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) {
      bytes.set(c, off);
      off += c.byteLength;
    }
  } else {
    const buf = await resp.arrayBuffer();
    bytes = new Uint8Array(buf);
    onBytes?.(bytes.byteLength, bytes.byteLength, false);
  }

  if (cache) {
    try {
      await cache.put(url, new Response(bytes, {
        status: 200,
        headers: { 'Content-Type': contentType || 'application/octet-stream' }
      }));
    } catch (e) {
      console.warn('AI 模型写入本地缓存跳过（可能是隐私模式或配额限制）', e);
    }
  }
  return { bytes, fromCache: false };
}
