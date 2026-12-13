/* ============================================================================
 * 浏览器端按需 AI 复杂背景抠图模块（v9.8 → v10.1 · Cloudflare R2 自托管 + ORT 1.22.0）
 *
 * 模型：IS-Net General Use Quantized INT8（Apache-2.0，42.4 MB，1024×1024 通用分割）
 * 引擎：通过共享 ai-runtime.js 加载 onnxruntime-web@1.22.0（MIT），
 *       因 IS-Net 内含 MaxPool(ceil_mode=1) 暂不被 WebGPU 算子支持，明确走 WASM SIMD（较 1.20.1 提速 ~26%），
 *       同时完整复用 R2 原模型路径以保留既有用户的本地 Cache Storage 命中。
 * ============================================================================ */

import {
  AI_R2_ROOT,
  AI_ORT_WASM_URL,
  AI_MODEL_CACHE_NAME,
  loadOrtRuntime,
  createOrtSession,
  isModelUrlCached,
  clearAllAiCaches,
  fetchCachedBytes,
  registerAiSessionReset
} from './ai-runtime.js';

export const AI_MATTE_BASE = AI_R2_ROOT + 'ai-matte/v1/';
export const AI_MATTE_ORT_URL = AI_ORT_WASM_URL;
export const AI_MATTE_MODEL_URL = AI_MATTE_BASE + 'isnet-general-use-q8.onnx';
export const AI_MATTE_CACHE_NAME = AI_MODEL_CACHE_NAME;
export const AI_MATTE_INPUT_SIZE = 1024;

let cachedOrt = null;
let cachedSession = null;
let cachedBackend = 'wasm';
let loadingPromise = null;

registerAiSessionReset(async () => {
  const s = cachedSession;
  cachedSession = null;
  cachedOrt = null;
  loadingPromise = null;
  if (s && typeof s.release === 'function') {
    try { await s.release(); } catch {}
  }
});

/** 检测 AI 抠图模型是否已缓存在本地浏览器 Cache Storage */
export async function isAiModelCached() {
  return isModelUrlCached(AI_MATTE_MODEL_URL);
}

/** 清除本地浏览器缓存的全部 AI 模型文件 */
export async function clearAiModelCache() {
  await clearAllAiCaches();
}

/**
 * 纯算法工具：将模型输出的 logits/概率图归一到 [0, 255] 单通道 Alpha 蒙版（便于单测与复用）
 */
export function normalizeMaskToAlpha(raw, opts = {}) {
  const n = raw.length;
  let minV = Infinity, maxV = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = raw[i];
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const needSigmoid = minV < -0.05 || maxV > 1.05;
  const lowCut = opts.lowCut ?? 0.04;
  const highCut = opts.highCut ?? 0.96;
  const invSpan = 1 / Math.max(1e-4, highCut - lowCut);

  const out = new Uint8ClampedArray(n);
  if (needSigmoid) {
    let sMin = Infinity, sMax = -Infinity;
    const tmp = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, raw[i]))));
      tmp[i] = s;
      if (s < sMin) sMin = s;
      if (s > sMax) sMax = s;
    }
    const span = Math.max(1e-4, sMax - sMin);
    for (let i = 0; i < n; i++) {
      const p = (tmp[i] - sMin) / span;
      const c = (p - lowCut) * invSpan;
      out[i] = c <= 0 ? 0 : c >= 1 ? 255 : Math.round(c * 255);
    }
  } else {
    const span = Math.max(1e-4, maxV - minV);
    for (let i = 0; i < n; i++) {
      const p = span > 0.1 ? (raw[i] - minV) / span : raw[i];
      const c = (p - lowCut) * invSpan;
      out[i] = c <= 0 ? 0 : c >= 1 ? 255 : Math.round(c * 255);
    }
  }
  return out;
}

/**
 * 纯算法工具：将 RGBA 像素数组按 IS-Net 规范转为 NCHW float32 张量（均值 0.5，标准差 1.0）
 */
export function rgbaToIsnetTensor(rgba, size = AI_MATTE_INPUT_SIZE) {
  const plane = size * size;
  const data = new Float32Array(3 * plane);
  const inv255 = 1 / 255;
  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    data[i] = rgba[p] * inv255 - 0.5;
    data[plane + i] = rgba[p + 1] * inv255 - 0.5;
    data[plane * 2 + i] = rgba[p + 2] * inv255 - 0.5;
  }
  return data;
}

/** 按需加载 R2 托管的 ONNX Runtime 1.22.0 与 IS-Net 模型会话（重复调用直接复用内存会话） */
export async function ensureAiMatteSession(onProgress) {
  if (cachedSession && cachedOrt) {
    return { ort: cachedOrt, session: cachedSession, backend: cachedBackend, fromCache: true };
  }
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    try {
      const { ort, hasWebGpu } = await loadOrtRuntime({ preferWebGpu: false, onProgress });
      cachedOrt = ort;

      const { bytes, fromCache } = await fetchCachedBytes(
        AI_MATTE_MODEL_URL,
        'application/octet-stream',
        (loaded, total, cached) => {
          if (cached) {
            onProgress?.(52, '命中本地缓存 AI 抠图模型');
          } else {
            const pct = total > 0 ? Math.min(58, 10 + Math.round((loaded / total) * 48)) : 32;
            const mbL = (loaded / 1048576).toFixed(1);
            const mbT = total > 0 ? (total / 1048576).toFixed(1) : '42.4';
            onProgress?.(pct, `首次从 R2 下载 AI 抠图模型 ${mbL} / ${mbT} MB（后续本地秒开）`);
          }
        }
      );

      onProgress?.(64, '初始化 IS-Net 推理会话');
      const { session, backend } = await createOrtSession(ort, bytes, {
        preferWebGpu: false,
        hasWebGpu,
        graphOptimizationLevel: 'all'
      });
      cachedSession = session;
      cachedBackend = backend;
      return { ort, session, backend, fromCache };
    } catch (err) {
      loadingPromise = null;
      throw err;
    }
  })();

  return loadingPromise;
}

/**
 * 执行本地浏览器端 AI 复杂背景抠图（IS-Net 1024×1024）
 * @param {ImageData} srcImageData 原图 RGBA
 * @param {{ onProgress?: (pct:number, label:string)=>void }} opts
 * @returns {Promise<{ imageData: ImageData, ms: number, fromCache: boolean, backend: string }>}
 */
export async function removeBackgroundAi(srcImageData, opts = {}) {
  if (!srcImageData || !srcImageData.data || srcImageData.width < 1 || srcImageData.height < 1) {
    throw new Error('无效的输入图像数据');
  }
  const t0 = performance.now();
  const onProgress = opts.onProgress;
  const { ort, session, backend, fromCache } = await ensureAiMatteSession(onProgress);

  const w = srcImageData.width;
  const h = srcImageData.height;
  const S = AI_MATTE_INPUT_SIZE;

  onProgress?.(72, '预处理 1024×1024 输入张量');
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = w; srcCanvas.height = h;
  srcCanvas.getContext('2d').putImageData(srcImageData, 0, 0);

  const inCanvas = document.createElement('canvas');
  inCanvas.width = S; inCanvas.height = S;
  const inCtx = inCanvas.getContext('2d', { willReadFrequently: true });
  inCtx.imageSmoothingEnabled = true;
  inCtx.imageSmoothingQuality = 'high';
  inCtx.drawImage(srcCanvas, 0, 0, S, S);
  const inRgba = inCtx.getImageData(0, 0, S, S).data;

  const tensorData = rgbaToIsnetTensor(inRgba, S);
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const inputTensor = new ort.Tensor('float32', tensorData, [1, 3, S, S]);
  const feeds = { [inputName]: inputTensor };

  onProgress?.(82, '本地 AI 推理主体蒙版');
  let results = null;
  try {
    results = await session.run(feeds);
    const outTensor = results[outputName];
    if (!outTensor || !outTensor.data) throw new Error('AI 抠图模型输出异常');

    const dims = outTensor.dims || [1, 1, S, S];
    const mh = dims[dims.length - 2] || S;
    const mw = dims[dims.length - 1] || S;
    const alphaSmall = normalizeMaskToAlpha(outTensor.data, { lowCut: 0.05, highCut: 0.95 });

    onProgress?.(92, '合成高精透明通道');
    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = mw; maskCanvas.height = mh;
    const maskCtx = maskCanvas.getContext('2d');
    const maskImg = maskCtx.createImageData(mw, mh);
    for (let i = 0; i < alphaSmall.length; i++) {
      const p = i * 4;
      const a = alphaSmall[i];
      maskImg.data[p] = a;
      maskImg.data[p + 1] = a;
      maskImg.data[p + 2] = a;
      maskImg.data[p + 3] = 255;
    }
    maskCtx.putImageData(maskImg, 0, 0);

    const fullMaskCanvas = document.createElement('canvas');
    fullMaskCanvas.width = w; fullMaskCanvas.height = h;
    const fmCtx = fullMaskCanvas.getContext('2d', { willReadFrequently: true });
    fmCtx.imageSmoothingEnabled = true;
    fmCtx.imageSmoothingQuality = 'high';
    fmCtx.drawImage(maskCanvas, 0, 0, w, h);
    const fullMask = fmCtx.getImageData(0, 0, w, h).data;

    const outData = new Uint8ClampedArray(srcImageData.data);
    for (let i = 0, n = w * h; i < n; i++) {
      const p = i * 4;
      const origA = outData[p + 3];
      const aiA = fullMask[p];
      const finalA = origA < 255 ? Math.round((origA * aiA) / 255) : aiA;
      outData[p + 3] = finalA;
      if (finalA === 0) {
        outData[p] = 0; outData[p + 1] = 0; outData[p + 2] = 0;
      }
    }

    const ms = performance.now() - t0;
    return { imageData: new ImageData(outData, w, h), ms, fromCache, backend };
  } finally {
    try {
      if (inputTensor && typeof inputTensor.dispose === 'function') inputTensor.dispose();
      if (results) {
        for (const t of Object.values(results)) {
          if (t && typeof t.dispose === 'function') t.dispose();
        }
      }
    } catch {}
  }
}
