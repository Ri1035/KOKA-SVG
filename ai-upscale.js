/* ============================================================================
 * 浏览器端按需 AI 2× 超分去噪清晰化模块（v10.1 · Cloudflare R2 + WebGPU 优先加速）
 *
 * 模型：2xNomosUni_compact_otf_medium.onnx（SRVGGNetCompact · CC-BY-4.0 · 2.30 MB）
 * 特点：
 *   - 针对 JPEG 压缩蚊式噪点、模糊边缘、低分辨率小图专项训练；
 *   - 盲测对比（354×326 压缩宇航员猫）：SVG 还原度 +2.24 dB、背景零杂点、命令数减半；
 *   - WebGPU 硬件加速（RTX 实测 128×128 仅 170ms、354×326 约 1.5s），无 WebGPU 自动回退 WASM SIMD；
 *   - 自动分块推理 + 重叠裁边（零拼接缝、防 OOM）+ 透明像素边缘色彩外溢填充（防透明 PNG 出现黑边）。
 * ============================================================================ */

import {
  AI_R2_ROOT,
  loadOrtRuntime,
  createOrtSession,
  isModelUrlCached,
  fetchCachedBytes,
  registerAiSessionReset
} from './ai-runtime.js';

export const AI_UPSCALE_BASE = AI_R2_ROOT + 'ai-upscale/v1/';
export const AI_UPSCALE_MODEL_URL = AI_UPSCALE_BASE + '2xNomosUni_compact_otf_medium.onnx';
export const AI_UPSCALE_SCALE = 2;
export const AI_UPSCALE_MAX_INPUT_SIDE = 960;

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

/** 检测 AI 2× 高清修复模型是否已缓存在本地 Cache Storage */
export async function isAiUpscaleCached() {
  return isModelUrlCached(AI_UPSCALE_MODEL_URL);
}

/**
 * 纯算法工具：根据尺寸与文件压缩率判断是否建议开启「AI 高清修复 ×2」
 * - 小图（长边 ≤ 480 或短边 ≤ 320）或高压缩 JPEG（字节/像素 < 0.48 且长边 ≤ 960）返回 true。
 */
export function shouldRecommendAiUpscale(w, h, fileBytes = 0, fileName = '') {
  if (!w || !h) return false;
  const maxS = Math.max(w, h);
  const minS = Math.min(w, h);
  if (maxS <= 480 || minS <= 320) return true;
  if (maxS <= AI_UPSCALE_MAX_INPUT_SIDE && /\.jpe?g$/i.test(fileName || '') && fileBytes > 0) {
    const bpp = fileBytes / (w * h);
    if (bpp < 0.48) return true;
  }
  return false;
}

/**
 * 纯算法工具：计算分块推理网格（确保任意宽高无缝覆盖，带安全重叠边界裁剪）
 */
export function computeTiles(width, height, tileSize = 256, overlap = 16, scale = AI_UPSCALE_SCALE) {
  if (width < 1 || height < 1) return [];
  const effTile = Math.max(32, tileSize);
  const effOv = Math.min(overlap, Math.floor((effTile - 16) / 2));
  const step = Math.max(16, effTile - effOv * 2);

  const tiles = [];
  for (let ty = 0; ty < height; ty += step) {
    const y0 = Math.max(0, Math.min(ty, Math.max(0, height - effTile)));
    const y1 = Math.min(height, y0 + effTile);
    const th = y1 - y0;
    for (let tx = 0; tx < width; tx += step) {
      const x0 = Math.max(0, Math.min(tx, Math.max(0, width - effTile)));
      const x1 = Math.min(width, x0 + effTile);
      const tw = x1 - x0;

      // 计算在 2× 输出块内的有效裁剪区域（首/末块不裁边界，相邻块在中缝切齐）
      const ow = tw * scale;
      const oh = th * scale;
      const cropL = x0 === 0 ? 0 : effOv * scale;
      const cropT = y0 === 0 ? 0 : effOv * scale;
      const cropR = x1 === width ? ow : ow - effOv * scale;
      const cropB = y1 === height ? oh : oh - effOv * scale;

      tiles.push({ x0, y0, x1, y1, tw, th, ow, oh, cropL, cropT, cropR, cropB });
      if (x1 >= width) break;
    }
    if (y1 >= height) break;
  }
  return tiles;
}

/**
 * 纯算法工具：透明像素边缘颜色外溢填充（Morphological Color Bleed）
 * 解决透明 PNG Logo 中全透明像素为 (0,0,0) 黑底导致 CNN 超分边缘产生暗色光晕的问题。
 * 若整图无透明像素则零拷贝直接返回原数组。
 */
export function bleedTransparentRgb(rgba, width, height, passes = 4) {
  const n = width * height;
  let hasTransparent = false;
  let hasOpaque = false;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    if (a < 245) hasTransparent = true;
    if (a >= 16) hasOpaque = true;
    if (hasTransparent && hasOpaque) break;
  }
  if (!hasTransparent || !hasOpaque) {
    return { rgb: rgba, hasAlpha: hasTransparent };
  }

  const out = new Uint8ClampedArray(rgba);
  const valid = new Uint8Array(n);
  let sumR = 0, sumG = 0, sumB = 0, cnt = 0;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    if (out[p + 3] >= 16) {
      valid[i] = 1;
      sumR += out[p]; sumG += out[p + 1]; sumB += out[p + 2]; cnt++;
    }
  }
  const avgR = cnt ? Math.round(sumR / cnt) : 255;
  const avgG = cnt ? Math.round(sumG / cnt) : 255;
  const avgB = cnt ? Math.round(sumB / cnt) : 255;

  const nextValid = new Uint8Array(n);
  const dirs = [-1, 1, -width, width];
  for (let pass = 0; pass < passes; pass++) {
    nextValid.set(valid);
    let changed = false;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const idx = row + x;
        if (valid[idx]) continue;
        let r = 0, g = 0, b = 0, k = 0;
        if (x > 0 && valid[idx - 1]) { const q = (idx - 1) * 4; r += out[q]; g += out[q + 1]; b += out[q + 2]; k++; }
        if (x + 1 < width && valid[idx + 1]) { const q = (idx + 1) * 4; r += out[q]; g += out[q + 1]; b += out[q + 2]; k++; }
        if (y > 0 && valid[idx + dirs[2]]) { const q = (idx + dirs[2]) * 4; r += out[q]; g += out[q + 1]; b += out[q + 2]; k++; }
        if (y + 1 < height && valid[idx + dirs[3]]) { const q = (idx + dirs[3]) * 4; r += out[q]; g += out[q + 1]; b += out[q + 2]; k++; }
        if (k > 0) {
          const p = idx * 4;
          out[p] = Math.round(r / k);
          out[p + 1] = Math.round(g / k);
          out[p + 2] = Math.round(b / k);
          nextValid[idx] = 1;
          changed = true;
        }
      }
    }
    valid.set(nextValid);
    if (!changed) break;
  }

  // 远离主体的其余全透明区域填入前景均值色，避免 CNN 在背景产生强对比振铃
  for (let i = 0; i < n; i++) {
    if (!valid[i]) {
      const p = i * 4;
      out[p] = avgR; out[p + 1] = avgG; out[p + 2] = avgB;
    }
  }
  return { rgb: out, hasAlpha: true };
}

/**
 * 纯算法工具：从 RGBA 缓冲提取单个分块的 NCHW float32 张量（归一化至 [0, 1]）
 */
export function extractTileNchw(rgba, imgW, x0, y0, tw, th) {
  const plane = tw * th;
  const nchw = new Float32Array(3 * plane);
  const inv255 = 1 / 255;
  for (let r = 0; r < th; r++) {
    let sOff = ((y0 + r) * imgW + x0) * 4;
    let dOff = r * tw;
    for (let c = 0; c < tw; c++, sOff += 4, dOff++) {
      nchw[dOff] = rgba[sOff] * inv255;
      nchw[plane + dOff] = rgba[sOff + 1] * inv255;
      nchw[plane * 2 + dOff] = rgba[sOff + 2] * inv255;
    }
  }
  return nchw;
}

/**
 * 纯算法工具：将单个 2× 模型输出张量裁剪重叠区后写入目标 RGBA 缓冲
 */
export function blitTileOutput(outTensorData, tile, dstRgba, dstW, scale = AI_UPSCALE_SCALE) {
  const { x0, y0, ow, oh, cropL, cropT, cropR, cropB } = tile;
  const oPlane = ow * oh;
  for (let r = cropT; r < cropB; r++) {
    const dy = y0 * scale + r;
    let dstOff = (dy * dstW + x0 * scale + cropL) * 4;
    let idx = r * ow + cropL;
    for (let c = cropL; c < cropR; c++, idx++, dstOff += 4) {
      const rv = outTensorData[idx] * 255;
      const gv = outTensorData[oPlane + idx] * 255;
      const bv = outTensorData[oPlane * 2 + idx] * 255;
      dstRgba[dstOff] = rv <= 0 ? 0 : rv >= 255 ? 255 : Math.round(rv);
      dstRgba[dstOff + 1] = gv <= 0 ? 0 : gv >= 255 ? 255 : Math.round(gv);
      dstRgba[dstOff + 2] = bv <= 0 ? 0 : bv >= 255 ? 255 : Math.round(bv);
      dstRgba[dstOff + 3] = 255;
    }
  }
}

/** 按需加载 R2 托管的 ORT 1.22.0（WebGPU 优先）与 2× 超分去噪模型会话 */
export async function ensureAiUpscaleSession(onProgress) {
  if (cachedSession && cachedOrt) {
    return { ort: cachedOrt, session: cachedSession, backend: cachedBackend, fromCache: true };
  }
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    try {
      const { ort, hasWebGpu } = await loadOrtRuntime({ preferWebGpu: true, onProgress });
      cachedOrt = ort;

      const { bytes, fromCache } = await fetchCachedBytes(
        AI_UPSCALE_MODEL_URL,
        'application/octet-stream',
        (loaded, total, cached) => {
          if (cached) {
            onProgress?.(22, '命中本地缓存 AI 超分模型（2.3 MB）');
          } else {
            const pct = total > 0 ? Math.min(26, 8 + Math.round((loaded / total) * 18)) : 16;
            const mbL = (loaded / 1048576).toFixed(1);
            const mbT = total > 0 ? (total / 1048576).toFixed(1) : '2.3';
            onProgress?.(pct, `首次从 R2 下载 AI 修复模型 ${mbL} / ${mbT} MB`);
          }
        }
      );

      onProgress?.(28, hasWebGpu ? '初始化 WebGPU 超分会话' : '初始化 WASM 超分会话');
      const { session, backend } = await createOrtSession(ort, bytes, {
        preferWebGpu: true,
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

/** 将透明通道以高质量平滑放大 2× 并回填到超分后的 RGBA 像素图 */
function upscaleAlphaChannel(srcRgba, sw, sh, dstRgba, dw, dh) {
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = sw; srcCanvas.height = sh;
  const sCtx = srcCanvas.getContext('2d');
  const aImg = sCtx.createImageData(sw, sh);
  for (let i = 0, n = sw * sh; i < n; i++) {
    const a = srcRgba[i * 4 + 3];
    const p = i * 4;
    aImg.data[p] = a; aImg.data[p + 1] = a; aImg.data[p + 2] = a; aImg.data[p + 3] = 255;
  }
  sCtx.putImageData(aImg, 0, 0);

  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = dw; dstCanvas.height = dh;
  const dCtx = dstCanvas.getContext('2d', { willReadFrequently: true });
  dCtx.imageSmoothingEnabled = true;
  dCtx.imageSmoothingQuality = 'high';
  dCtx.drawImage(srcCanvas, 0, 0, dw, dh);
  const upA = dCtx.getImageData(0, 0, dw, dh).data;

  for (let i = 0, n = dw * dh; i < n; i++) {
    const p = i * 4;
    const a = upA[p];
    dstRgba[p + 3] = a;
    if (a === 0) {
      dstRgba[p] = 0; dstRgba[p + 1] = 0; dstRgba[p + 2] = 0;
    }
  }
}

/** 等比缩放超限大图以保护浏览器显存/内存（输出上限 2 × maxInputSide） */
function capInputImageData(srcImageData, maxInputSide) {
  const sw = srcImageData.width, sh = srcImageData.height;
  const maxS = Math.max(sw, sh);
  if (!maxInputSide || maxS <= maxInputSide) return srcImageData;
  const ratio = maxInputSide / maxS;
  const nw = Math.max(1, Math.round(sw * ratio));
  const nh = Math.max(1, Math.round(sh * ratio));
  const sc = document.createElement('canvas');
  sc.width = sw; sc.height = sh;
  sc.getContext('2d').putImageData(srcImageData, 0, 0);
  const dc = document.createElement('canvas');
  dc.width = nw; dc.height = nh;
  const ctx = dc.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sc, 0, 0, nw, nh);
  return ctx.getImageData(0, 0, nw, nh);
}

const yieldUi = () => new Promise(r => setTimeout(r, 0));

/**
 * 执行本地浏览器端 AI 2× 超分去噪清晰化（WebGPU 优先，WASM 自动回退）
 * @param {ImageData} srcImageData 原图 RGBA
 * @param {{ onProgress?: (pct:number, label:string)=>void, maxInputSide?: number }} opts
 * @returns {Promise<{ imageData: ImageData, width: number, height: number, scale: number, ms: number, fromCache: boolean, backend: string, tiles: number }>}
 */
export async function upscaleImageAi(srcImageData, opts = {}) {
  if (!srcImageData || !srcImageData.data || srcImageData.width < 1 || srcImageData.height < 1) {
    throw new Error('无效的输入图像数据');
  }
  const onProgress = opts.onProgress;
  const maxInputSide = opts.maxInputSide ?? AI_UPSCALE_MAX_INPUT_SIDE;

  const { ort, session, backend, fromCache } = await ensureAiUpscaleSession(onProgress);
  const t0 = performance.now();

  const workIn = capInputImageData(srcImageData, maxInputSide);
  const sw = workIn.width, sh = workIn.height;
  const scale = AI_UPSCALE_SCALE;
  const dw = sw * scale, dh = sh * scale;

  const { rgb: bledRgba, hasAlpha } = bleedTransparentRgb(workIn.data, sw, sh, 4);
  const tileSize = backend === 'webgpu' ? 256 : 192;
  const tiles = computeTiles(sw, sh, tileSize, 16, scale);
  const dstRgba = new Uint8ClampedArray(dw * dh * 4);
  const inName = session.inputNames[0];
  const outName = session.outputNames[0];
  const backendTag = backend === 'webgpu' ? 'WebGPU' : 'WASM';

  for (let i = 0; i < tiles.length; i++) {
    const tile = tiles[i];
    const pct = 32 + Math.round(((i + 0.2) / tiles.length) * 60);
    onProgress?.(pct, `AI 高清修复 ×2（${backendTag} · ${i + 1}/${tiles.length}）`);
    await yieldUi();

    const nchw = extractTileNchw(bledRgba, sw, tile.x0, tile.y0, tile.tw, tile.th);
    const inputTensor = new ort.Tensor('float32', nchw, [1, 3, tile.th, tile.tw]);
    let results = null;
    try {
      results = await session.run({ [inName]: inputTensor });
      const outTensor = results[outName];
      if (!outTensor || !outTensor.data) throw new Error('AI 超分模型输出异常');
      blitTileOutput(outTensor.data, tile, dstRgba, dw, scale);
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

  if (hasAlpha) {
    onProgress?.(94, '合成高精透明通道');
    upscaleAlphaChannel(workIn.data, sw, sh, dstRgba, dw, dh);
  }

  const ms = performance.now() - t0;
  return {
    imageData: new ImageData(dstRgba, dw, dh),
    width: dw,
    height: dh,
    scale,
    ms,
    fromCache,
    backend,
    tiles: tiles.length
  };
}
