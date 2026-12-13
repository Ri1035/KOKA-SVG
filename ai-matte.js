/* ============================================================================
 * 浏览器端按需 AI 复杂背景抠图模块（v9.8 · Cloudflare R2 自托管 + Cache API 缓存）
 *
 * 模型：IS-Net General Use Quantized INT8（Apache-2.0，42.4 MB，1024×1024 通用分割）
 * 引擎：onnxruntime-web@1.20.1 WASM SIMD（MIT），全部静态文件托管于专属 R2 存储桶，
 * 零第三方 CDN 依赖；首屏不加载任何字节，仅在用户主动选择「AI 复杂抠图」时按需拉取并持久缓存。
 * ============================================================================ */

export const AI_MATTE_BASE = 'https://pub-fd9dfde9afe14a91be8d1ec991954f07.r2.dev/ai-matte/v1/';
export const AI_MATTE_ORT_URL = AI_MATTE_BASE + 'ort.wasm.min.mjs';
export const AI_MATTE_MODEL_URL = AI_MATTE_BASE + 'isnet-general-use-q8.onnx';
export const AI_MATTE_CACHE_NAME = 'vk-ai-models-v1';
export const AI_MATTE_INPUT_SIZE = 1024;

let cachedOrt = null;
let cachedSession = null;
let loadingPromise = null;

/** 检测 AI 抠图模型是否已缓存在本地浏览器 Cache Storage */
export async function isAiModelCached() {
  try {
    if (typeof caches === 'undefined') return false;
    const cache = await caches.open(AI_MATTE_CACHE_NAME);
    const hit = await cache.match(AI_MATTE_MODEL_URL);
    return !!hit;
  } catch {
    return false;
  }
}

/** 清除本地浏览器缓存的 AI 模型文件 */
export async function clearAiModelCache() {
  cachedSession = null;
  loadingPromise = null;
  try {
    if (typeof caches !== 'undefined') await caches.delete(AI_MATTE_CACHE_NAME);
  } catch {}
}

/** 带 Cache API 持久化与流式字节进度回调的二进制拉取器 */
async function fetchCachedBytes(url, contentType, onBytes) {
  let cache = null;
  try {
    if (typeof caches !== 'undefined') {
      cache = await caches.open(AI_MATTE_CACHE_NAME);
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

/** 按需加载 R2 托管的 ONNX Runtime WASM 与 IS-Net 模型会话（重复调用直接复用内存会话） */
export async function ensureAiMatteSession(onProgress) {
  if (cachedSession && cachedOrt) return { ort: cachedOrt, session: cachedSession, fromCache: true };
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    try {
      onProgress?.(6, '从 R2 加载 ONNX 运行时');
      const ortMod = await import(/* @vite-ignore */ AI_MATTE_ORT_URL);
      const ort = (ortMod && ortMod.InferenceSession) ? ortMod : ((ortMod && ortMod.default) || ortMod);
      if (!ort || !ort.InferenceSession) throw new Error('ONNX Runtime 模块解析异常');

      // 强制单线程 + SIMD，避免无 COOP/COEP 静态站点下的 SharedArrayBuffer 报错
      if (ort.env && ort.env.wasm) {
        ort.env.wasm.wasmPaths = AI_MATTE_BASE;
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.simd = true;
      }
      cachedOrt = ort;

      const { bytes, fromCache } = await fetchCachedBytes(
        AI_MATTE_MODEL_URL,
        'application/octet-stream',
        (loaded, total, cached) => {
          if (cached) {
            onProgress?.(52, '命中本地缓存 AI 模型');
          } else {
            const pct = total > 0 ? Math.min(58, 10 + Math.round((loaded / total) * 48)) : 32;
            const mbL = (loaded / 1048576).toFixed(1);
            const mbT = total > 0 ? (total / 1048576).toFixed(1) : '42.4';
            onProgress?.(pct, `首次从 R2 下载 AI 模型 ${mbL} / ${mbT} MB（后续本地秒开）`);
          }
        }
      );

      onProgress?.(64, '初始化 IS-Net 推理会话');
      const session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all'
      });
      cachedSession = session;
      return { ort, session, fromCache };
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
 * @param {{ onProgress?: (pct:number, label:string)=>void, edgeRefine?: boolean }} opts
 * @returns {Promise<{ imageData: ImageData, ms: number, fromCache: boolean }>}
 */
export async function removeBackgroundAi(srcImageData, opts = {}) {
  if (!srcImageData || !srcImageData.data || srcImageData.width < 1 || srcImageData.height < 1) {
    throw new Error('无效的输入图像数据');
  }
  const t0 = performance.now();
  const onProgress = opts.onProgress;
  const { ort, session, fromCache } = await ensureAiMatteSession(onProgress);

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
    // 将 1024×1024 软蒙版经浏览器双线性平滑映射回原始分辨率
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
    return { imageData: new ImageData(outData, w, h), ms, fromCache };
  } finally {
    // 释放输入与输出 WASM 张量内存（若支持 dispose）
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
