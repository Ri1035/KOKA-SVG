/* ============================================================================
 * KOKA-VectorKit 亚像素共享边界精绘引擎（Precision Engine · v9.4）
 *
 * 管线设计融合：
 *   - J. Diebel, "Bayesian Image Vectorization" (Stanford PhD Thesis, 2008)
 *   - zavants/VectorFree (MIT OR Apache-2.0)：CIE Lab 聚类与抗锯齿混色剔除、
 *     交汇点切分共享边界图、50% 等值线亚像素反解、直臂求交角点锐化、
 *     Taubin 无收缩平滑、Clean-Lines 与 Schneider 最小二乘三次贝塞尔拟合
 *   - Vector Magic 逆向几何约束（03_VM算法参考.md）：L1 转角能量 + 死区 IRLS、
 *     三色交汇点亚像素松弛、拟合后曲线合段、正圆与旋转椭圆还原、C1 切线连续
 *
 * 零外部依赖，纯 TypedArray ES Module，同时支持纯 JS Web Worker、主线程降级与 Node 测试。
 * ============================================================================ */

const OUTSIDE = 65535;
const KAPPA = 0.5522847498307936; // 4 * (sqrt(2) - 1) / 3，精确四段三次贝塞尔正圆系数

/* ==================== 1. CIE Lab (D65) 感知色彩空间 ==================== */

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const XN = 0.95047;
const YN = 1.0;
const ZN = 1.08883;

function labF(t) {
  return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}

function labFinv(t) {
  const t3 = t * t * t;
  return t3 > 0.008856 ? t3 : (t - 16 / 116) / 7.787;
}

function linearToSrgb(c) {
  const v = c <= 0 ? 0 : c >= 1 ? 1 : c;
  const s = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

export function rgbToLab(r, g, b) {
  const rl = SRGB_TO_LIN[r & 255];
  const gl = SRGB_TO_LIN[g & 255];
  const bl = SRGB_TO_LIN[b & 255];
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / XN;
  const y = (0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl) / YN;
  const z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / ZN;
  const fx = labF(x), fy = labF(y), fz = labF(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function labToRgb(l, a, b) {
  const fy = (l + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const x = labFinv(fx) * XN;
  const y = labFinv(fy) * YN;
  const z = labFinv(fz) * ZN;
  const r = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const g = -0.9692660 * x + 1.8760108 * y + 0.0415560 * z;
  const bl = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return [linearToSrgb(r), linearToSrgb(g), linearToSrgb(bl)];
}

function rgbToHex(c) {
  return '#' +
    Math.max(0, Math.min(255, Math.round(c[0]))).toString(16).padStart(2, '0') +
    Math.max(0, Math.min(255, Math.round(c[1]))).toString(16).padStart(2, '0') +
    Math.max(0, Math.min(255, Math.round(c[2]))).toString(16).padStart(2, '0');
}

/* ==================== 2. 预处理滤波与预乘 Alpha 双线性超采样 ==================== */

/** 逐通道中值滤波（保留边界，跳过透明像素） */
export function medianFilterRgba(rgba, w, h, radius = 1) {
  const out = new Uint8ClampedArray(rgba);
  const r = Math.max(1, radius | 0);
  const maxWin = (2 * r + 1) * (2 * r + 1);
  const cr = new Uint8Array(maxWin);
  const cg = new Uint8Array(maxWin);
  const cb = new Uint8Array(maxWin);

  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      if (rgba[idx + 3] < 128) continue;
      const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
      let cnt = 0;
      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const qi = (row + nx) * 4;
          if (rgba[qi + 3] < 128) continue;
          cr[cnt] = rgba[qi];
          cg[cnt] = rgba[qi + 1];
          cb[cnt] = rgba[qi + 2];
          cnt++;
        }
      }
      if (cnt > 0) {
        const sr = cr.subarray(0, cnt).sort();
        const sg = cg.subarray(0, cnt).sort();
        const sb = cb.subarray(0, cnt).sort();
        const mid = cnt >> 1;
        out[idx] = sr[mid];
        out[idx + 1] = sg[mid];
        out[idx + 2] = sb[mid];
      }
    }
  }
  return out;
}

/**
 * 整数倍预乘 Alpha 双线性超采样（防止透明像素的黑底 RGB 渗入实体轮廓边缘）
 */
export function upscaleRgba(rgba, w, h, factor) {
  if (factor <= 1) return { data: rgba, width: w, height: h };
  const nw = w * factor;
  const nh = h * factor;
  let hasAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 255) { hasAlpha = true; break; }
  }

  let src = rgba;
  if (hasAlpha) {
    src = new Uint8ClampedArray(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
      const a = rgba[i + 3];
      src[i] = (rgba[i] * a + 127) / 255;
      src[i + 1] = (rgba[i + 1] * a + 127) / 255;
      src[i + 2] = (rgba[i + 2] * a + 127) / 255;
      src[i + 3] = a;
    }
  }

  const out = new Uint8ClampedArray(nw * nh * 4);
  const invF = 1 / factor;

  // 预计算 x 方向映射表
  const x0Arr = new Int32Array(nw);
  const x1Arr = new Int32Array(nw);
  const txArr = new Float32Array(nw);
  for (let x = 0; x < nw; x++) {
    const sx = (x + 0.5) * invF - 0.5;
    const fx = Math.floor(sx);
    x0Arr[x] = fx < 0 ? 0 : fx >= w ? w - 1 : fx;
    x1Arr[x] = fx + 1 < 0 ? 0 : fx + 1 >= w ? w - 1 : fx + 1;
    txArr[x] = sx - fx;
    if (sx <= 0) txArr[x] = 0;
    else if (sx >= w - 1) txArr[x] = 0;
  }

  for (let y = 0; y < nh; y++) {
    const sy = (y + 0.5) * invF - 0.5;
    const fy = Math.floor(sy);
    const y0 = fy < 0 ? 0 : fy >= h ? h - 1 : fy;
    const y1 = fy + 1 < 0 ? 0 : fy + 1 >= h ? h - 1 : fy + 1;
    const ty = sy <= 0 || sy >= h - 1 ? 0 : sy - fy;
    const oty = 1 - ty;
    const row0 = y0 * w;
    const row1 = y1 * w;
    const outRow = y * nw;

    for (let x = 0; x < nw; x++) {
      const x0 = x0Arr[x], x1 = x1Arr[x];
      const tx = txArr[x], otx = 1 - tx;
      const w00 = otx * oty, w10 = tx * oty, w01 = otx * ty, w11 = tx * ty;
      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;
      const oi = (outRow + x) * 4;

      const r = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
      const g = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
      const b = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;
      const a = src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11;

      if (hasAlpha) {
        const ai = Math.round(a);
        if (ai > 0) {
          out[oi] = Math.min(255, Math.round((r * 255) / a));
          out[oi + 1] = Math.min(255, Math.round((g * 255) / a));
          out[oi + 2] = Math.min(255, Math.round((b * 255) / a));
          out[oi + 3] = ai;
        } else {
          out[oi] = out[oi + 1] = out[oi + 2] = out[oi + 3] = 0;
        }
      } else {
        out[oi] = Math.round(r);
        out[oi + 1] = Math.round(g);
        out[oi + 2] = Math.round(b);
        out[oi + 3] = 255;
      }
    }
  }
  return { data: out, width: nw, height: nh };
}

/* ==================== 3. 感知调色板与抗锯齿混色剔除 ==================== */

function buildHistogram(rgba, bits, limitExact = 0) {
  const shift = 8 - bits;
  if (bits === 5) {
    const size = 32768;
    const sumR = new Float64Array(size);
    const sumG = new Float64Array(size);
    const sumB = new Float64Array(size);
    const cnt = new Uint32Array(size);
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] < 128) continue;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      sumR[key] += r;
      sumG[key] += g;
      sumB[key] += b;
      cnt[key]++;
    }
    const bins = [];
    for (let k = 0; k < size; k++) {
      const n = cnt[k];
      if (!n) continue;
      const r = sumR[k] / n, g = sumG[k] / n, b = sumB[k] / n;
      const lab = rgbToLab(Math.round(r), Math.round(g), Math.round(b));
      bins.push({ l: lab[0], a: lab[1], b: lab[2], r, g, bl: b, w: n });
    }
    bins.sort((x, y) => (y.w - x.w) || (x.r - y.r) || (x.g - y.g) || (x.bl - y.bl));
    return bins;
  }

  const map = new Map();
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] < 128) continue;
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    const key = ((r >> shift) << (2 * bits)) | ((g >> shift) << bits) | (b >> shift);
    let e = map.get(key);
    if (!e) {
      if (limitExact > 0 && map.size >= limitExact) return null;
      e = [0, 0, 0, 0];
      map.set(key, e);
    }
    e[0] += r; e[1] += g; e[2] += b; e[3]++;
  }
  const bins = [];
  for (const e of map.values()) {
    const n = e[3];
    const r = e[0] / n, g = e[1] / n, b = e[2] / n;
    const lab = rgbToLab(Math.round(r), Math.round(g), Math.round(b));
    bins.push({ l: lab[0], a: lab[1], b: lab[2], r, g, bl: b, w: n });
  }
  bins.sort((x, y) => (y.w - x.w) || (x.r - y.r) || (x.g - y.g) || (x.bl - y.bl));
  return bins;
}

function packBins(bins) {
  const n = bins.length;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  const R = new Float32Array(n);
  const G = new Float32Array(n);
  const BL = new Float32Array(n);
  const W = new Float32Array(n);
  const SW = new Float32Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const x = bins[i];
    L[i] = x.l; A[i] = x.a; B[i] = x.b;
    R[i] = x.r; G[i] = x.g; BL[i] = x.bl;
    W[i] = x.w; SW[i] = Math.sqrt(x.w);
    total += x.w;
  }
  return { n, L, A, B, R, G, BL, W, SW, total };
}

function kmeansLab(pb, k) {
  const { n, L, A, B, W, SW } = pb;
  const K = Math.max(1, Math.min(k, n));
  const cL = new Float32Array(K);
  const cA = new Float32Array(K);
  const cB = new Float32Array(K);

  cL[0] = L[0]; cA[0] = A[0]; cB[0] = B[0];
  const d2 = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const dl = L[i] - cL[0], da = A[i] - cA[0], db = B[i] - cB[0];
    d2[i] = dl * dl + da * da + db * db;
  }

  let actualK = 1;
  while (actualK < K) {
    let bestIdx = 0, bestScore = -1;
    for (let i = 0; i < n; i++) {
      const sc = SW[i] * d2[i];
      if (sc > bestScore) { bestScore = sc; bestIdx = i; }
    }
    if (bestScore <= 0) break;
    const nl = L[bestIdx], na = A[bestIdx], nb = B[bestIdx];
    cL[actualK] = nl; cA[actualK] = na; cB[actualK] = nb;
    actualK++;
    for (let i = 0; i < n; i++) {
      const dl = L[i] - nl, da = A[i] - na, db = B[i] - nb;
      const dist = dl * dl + da * da + db * db;
      if (dist < d2[i]) d2[i] = dist;
    }
  }

  const assign = new Int32Array(n);
  const sL = new Float64Array(actualK);
  const sA = new Float64Array(actualK);
  const sB = new Float64Array(actualK);
  const sW = new Float64Array(actualK);

  for (let iter = 0; iter < 25; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      const li = L[i], ai = A[i], bi = B[i];
      let best = 0, bd = Infinity;
      for (let j = 0; j < actualK; j++) {
        const dl = li - cL[j], da = ai - cA[j], db = bi - cB[j];
        const d = dl * dl + da * da + db * db;
        if (d < bd) { bd = d; best = j; }
      }
      if (best !== assign[i]) { assign[i] = best; changed = true; }
    }
    sL.fill(0); sA.fill(0); sB.fill(0); sW.fill(0);
    for (let i = 0; i < n; i++) {
      const g = assign[i], w = W[i];
      sL[g] += L[i] * w; sA[g] += A[i] * w; sB[g] += B[i] * w; sW[g] += w;
    }
    for (let j = 0; j < actualK; j++) {
      if (sW[j] > 0) { cL[j] = sL[j] / sW[j]; cA[j] = sA[j] / sW[j]; cB[j] = sB[j] / sW[j]; }
    }
    if (!changed) break;
  }

  return { k: actualK, cL, cA, cB, assign };
}

/** 计算 RGB 点 v 到线段 a-b 的垂直平方距离（投影严格落在内部时返回，否则返回 -1） */
function blendDist2Rgb(vr, vg, vb, ar, ag, ab, br, bg, bb, tMin = 0.03, tMax = 0.97) {
  const abr = br - ar, abg = bg - ag, abb = bb - ab;
  const len2 = abr * abr + abg * abg + abb * abb;
  if (len2 < 1) return -1;
  const avr = vr - ar, avg = vg - ag, avb = vb - ab;
  const t = (avr * abr + avg * abg + avb * abb) / len2;
  if (t < tMin || t > tMax) return -1;
  const dr = avr - t * abr, dg = avg - t * abg, db = avb - t * abb;
  return dr * dr + dg * dg + db * db;
}

/** 将聚类中心转为实际调色板色：插画/图标取每簇众数（避开边缘混色偏移），照片取均值 */
function clusterColors(pb, km, kind) {
  const { n, R, G, BL, W } = pb;
  const { k, cL, cA, cB, assign } = km;
  const weights = new Float64Array(k);
  const modeIdx = new Int32Array(k).fill(-1);
  const modeW = new Float32Array(k).fill(-1);

  for (let i = 0; i < n; i++) {
    const j = assign[i];
    const w = W[i];
    weights[j] += w;
    if (w > modeW[j]) { modeW[j] = w; modeIdx[j] = i; }
  }

  const out = [];
  for (let j = 0; j < k; j++) {
    if (weights[j] <= 0) continue;
    let rgb;
    if (kind === 'photo') {
      rgb = labToRgb(cL[j], cA[j], cB[j]);
    } else {
      const mi = modeIdx[j];
      rgb = [Math.round(R[mi]), Math.round(G[mi]), Math.round(BL[mi])];
    }
    const exist = out.find(e => e.rgb[0] === rgb[0] && e.rgb[1] === rgb[1] && e.rgb[2] === rgb[2]);
    if (exist) exist.w += weights[j];
    else out.push({ rgb, w: weights[j] });
  }
  return out;
}

/**
 * 计算每个候选调色板色在原图上的空间厚度统计：
 * - intr：4-邻域同色内点数
 * - core3：3×3 实心同色核心点数（真正的设计色块如狗鼻、小石、红按钮拥有显著二维厚度；
 *   哪怕描边很长，1~2px 抗锯齿灰边的 intr/tot 与 core3/tot 依然极低）
 */
function computeSpatialInteriorStats(rgba, w, h, list) {
  const m = list.length;
  const pR = new Float32Array(m), pG = new Float32Array(m), pB = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    pR[i] = list[i].rgb[0]; pG[i] = list[i].rgb[1]; pB[i] = list[i].rgb[2];
  }
  const step = Math.max(1, Math.floor(Math.max(w, h) / 600));
  const sw = Math.ceil(w / step), sh = Math.ceil(h / step);
  const grid = new Int16Array(sw * sh).fill(-1);
  const tot = new Uint32Array(m);
  const intr = new Uint32Array(m);
  const core3 = new Uint32Array(m);
  const adj = new Uint32Array(m * m);

  for (let sy = 0; sy < sh; sy++) {
    const y = sy * step;
    const row = y * w;
    const sRow = sy * sw;
    for (let sx = 0; sx < sw; sx++) {
      const i = (row + sx * step) * 4;
      if (rgba[i + 3] < 128) continue;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      let best = 0, bd = Infinity;
      for (let j = 0; j < m; j++) {
        const dr = r - pR[j], dg = g - pG[j], db = b - pB[j];
        const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
        if (d < bd) { bd = d; best = j; }
      }
      grid[sRow + sx] = best;
      tot[best]++;
    }
  }

  for (let sy = 1; sy < sh - 1; sy++) {
    const sRow = sy * sw;
    for (let sx = 1; sx < sw - 1; sx++) {
      const c = grid[sRow + sx];
      if (c < 0) continue;
      const l = grid[sRow + sx - 1], r = grid[sRow + sx + 1];
      const u = grid[sRow - sw + sx], d = grid[sRow + sw + sx];
      if (l === c && r === c && u === c && d === c) {
        intr[c]++;
        if (grid[sRow - sw + sx - 1] === c && grid[sRow - sw + sx + 1] === c &&
            grid[sRow + sw + sx - 1] === c && grid[sRow + sw + sx + 1] === c) {
          core3[c]++;
        }
      } else {
        const base = c * m;
        if (l >= 0 && l !== c) adj[base + l]++;
        if (r >= 0 && r !== c) adj[base + r]++;
        if (u >= 0 && u !== c) adj[base + u]++;
        if (d >= 0 && d !== c) adj[base + d]++;
      }
    }
  }
  return { tot, intr, core3, adj, stride: m, totalPx: sw * sh };
}

/**
 * 剔除「既落在两主色 RGB 连线上、又在空间上仅呈 1~2px 细带（无二维实心厚度）」的抗锯齿过渡色。
 * 同时兼顾近重复浅灰/JPEG 噪声色归并，彻底清除黑描边周围深灰/中灰碎边，同时保护真实二维小色块。
 */
function pruneBlendColors(pal, total, rgba, w, h, quality = 'medium') {
  const list = pal.slice();
  if (list.length <= 2) {
    list.sort((a, b) => b.w - a.w);
    return list.map(e => e.rgb);
  }
  const spatial = (rgba && w > 0 && h > 0) ? computeSpatialInteriorStats(rgba, w, h, list) : null;
  const origIdx = list.map((_, i) => i);

  for (;;) {
    let removed = false;
    for (let i = 0; i < list.length; i++) {
      if (list.length <= 2) continue;
      let isThinRibbon = false;
      let isUltraThin = false;
      let oi = -1;
      if (spatial) {
        oi = origIdx[i];
        const tc = spatial.tot[oi];
        const ic = spatial.intr[oi];
        const c3 = spatial.core3[oi];
        const intrRatio = tc > 0 ? ic / tc : 0;
        const coreRatio = tc > 0 ? c3 / tc : 0;
        // 真正的二维实心色块（如小按钮/狗鼻/嘴套/触控板）具备较高的内点率与 3×3 实心核占比；
        // 细带状抗锯齿毛边与 JPEG 4:2:0 晕边即便总像素多，其 intrRatio 与 coreRatio 极低甚至为 0。
        const isSolid2D = tc > 0 && (
          (intrRatio >= 0.28 && (c3 >= 4 || ic >= 10)) ||
          (coreRatio >= 0.16 && c3 >= 16)
        );
        if (isSolid2D) continue;
        isThinRibbon = tc > 0 && intrRatio < 0.20 && coreRatio < 0.08;
        isUltraThin = tc >= 10 && intrRatio < 0.04 && coreRatio < 0.015;
      }
      const weightCap = isThinRibbon ? total * 0.065 : total * 0.035;
      if (list[i].w > weightCap) continue;

      const v = list[i].rgb;
      let isBlend = false;
      const distThr2 = isThinRibbon ? (17 * 17) : (14 * 14);
      const ultraThr2 = 30 * 30;
      outer: for (let a = 0; a < list.length; a++) {
        if (a === i) continue;
        const ca = list[a].rgb;
        for (let b = a + 1; b < list.length; b++) {
          if (b === i) continue;
          const cb = list[b].rgb;
          const d2 = blendDist2Rgb(v[0], v[1], v[2], ca[0], ca[1], ca[2], cb[0], cb[1], cb[2], 0.04, 0.96);
          if (d2 >= 0 && d2 < distThr2) { isBlend = true; break outer; }
          // 夹层 JPEG 4:2:0 晕边剔除：几乎零内点且同时紧贴 (a,b) 两主色边界时，放宽垂距至 30
          if (isUltraThin && spatial && d2 >= 0 && d2 < ultraThr2) {
            const oa = origIdx[a], ob = origIdx[b], st = spatial.stride;
            let bSum = 0;
            for (let q = 0; q < st; q++) bSum += spatial.adj[oi * st + q];
            if (bSum > 0) {
              const fa = spatial.adj[oi * st + oa] / bSum;
              const fb = spatial.adj[oi * st + ob] / bSum;
              if (fa >= 0.08 && fb >= 0.08) { isBlend = true; break outer; }
            }
          }
        }
      }
      if (isBlend) { list.splice(i, 1); origIdx.splice(i, 1); removed = true; break; }
    }
    if (!removed) break;
  }
  list.sort((a, b) => b.w - a.w);
  // 合并人眼几乎不可辨的近重复色（如 JPEG 白底噪声 #fefefe/#fdfcf5 或软阴影分裂出的双层浅灰 #b4c1cd/#a5b1bd）
  const dedupDE = quality === 'high' ? 4.2 : quality === 'low' ? 6.5 : 6.0;
  const dedupDE2 = dedupDE * dedupDE;
  const dedup = [];
  const dedupLab = [];
  for (const item of list) {
    const lab = rgbToLab(item.rgb[0], item.rgb[1], item.rgb[2]);
    let dup = false;
    for (let j = 0; j < dedupLab.length; j++) {
      const dl = lab[0] - dedupLab[j][0], da = lab[1] - dedupLab[j][1], db = lab[2] - dedupLab[j][2];
      if (dl * dl + da * da + db * db < dedupDE2) { dup = true; break; }
    }
    if (!dup) { dedup.push(item.rgb); dedupLab.push(lab); }
  }
  return dedup;
}

/** 统计调色板解释的像素占比，并按 3-bit 粗桶聚合检测小面积高对比度点缀色（如红按钮/橙饰条） */
function evaluatePalette(pb, palette, radius, blends, accentDE, accentMinW) {
  const m = palette.length;
  const pL = new Float32Array(m), pA = new Float32Array(m), pB = new Float32Array(m);
  const pR = new Float32Array(m), pG = new Float32Array(m), pBl = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    const c = palette[i];
    const lab = rgbToLab(c[0], c[1], c[2]);
    pL[i] = lab[0]; pA[i] = lab[1]; pB[i] = lab[2];
    pR[i] = c[0]; pG[i] = c[1]; pBl[i] = c[2];
  }

  const r2 = radius * radius;
  const rb2 = (radius * 2.2) * (radius * 2.2);
  const accentD2 = accentDE * accentDE;
  const blendCap = pb.total * 0.004;

  let inside = 0;
  let missedAccent = false;
  const accentBuckets = accentMinW > 0 ? new Float32Array(512) : null;
  const missedBucketSet = accentBuckets ? new Set() : null;

  for (let i = 0; i < pb.n; i++) {
    const li = pb.L[i], ai = pb.A[i], bi = pb.B[i];
    let minD2 = Infinity;
    for (let j = 0; j < m; j++) {
      const dl = li - pL[j], da = ai - pA[j], db = bi - pB[j];
      const d = dl * dl + da * da + db * db;
      if (d < minD2) minD2 = d;
    }
    if (minD2 <= r2) {
      inside += pb.W[i];
      continue;
    }
    let okBlend = false;
    if (blends && pb.W[i] <= blendCap) {
      const vr = pb.R[i], vg = pb.G[i], vb = pb.BL[i];
      pairLoop: for (let a = 0; a < m; a++) {
        for (let b = a + 1; b < m; b++) {
          const d2 = blendDist2Rgb(vr, vg, vb, pR[a], pG[a], pBl[a], pR[b], pG[b], pBl[b], 0.03, 0.97);
          if (d2 >= 0 && d2 <= rb2) { okBlend = true; break pairLoop; }
        }
      }
    }
    if (okBlend) {
      inside += pb.W[i];
    } else if (accentBuckets && minD2 >= accentD2) {
      const bk = ((Math.round(pb.R[i]) >> 5) << 6) | ((Math.round(pb.G[i]) >> 5) << 3) | (Math.round(pb.BL[i]) >> 5);
      accentBuckets[bk] += pb.W[i];
      if (accentBuckets[bk] >= accentMinW) {
        missedAccent = true;
        missedBucketSet.add(bk);
      }
    }
  }
  return { frac: inside / Math.max(1, pb.total), missedAccent, missedBucketSet };
}

/**
 * 空间感知未覆盖实体色块检测（统一守卫 okBlend 与 accentBuckets）：
 * - 防止与两主色共线的真实二维实心色块（触控板、狗鼻、嘴套、腮红）被 okBlend 提前吞并；
 * - 防止沿长轮廓堆积的 JPEG 4:2:0 / AA 零内点晕边假触发 missedAccent。
 */
function hasMissedSolidPatch(rgba, w, h, palette, radius, minCores = 12, accentBucketSet = null) {
  if (!rgba || w < 6 || h < 6 || !palette.length) return false;
  const m = palette.length;
  const pL = new Float32Array(m), pA = new Float32Array(m), pB = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    const lab = rgbToLab(palette[i][0], palette[i][1], palette[i][2]);
    pL[i] = lab[0]; pA[i] = lab[1]; pB[i] = lab[2];
  }
  const r2 = radius * radius;
  const step = Math.max(1, Math.floor(Math.max(w, h) / 600));
  const sw = Math.ceil(w / step), sh = Math.ceil(h / step);
  const miss = new Uint8Array(sw * sh);
  const rgbCache = new Map();

  for (let sy = 0; sy < sh; sy++) {
    const row = sy * step * w;
    const sRow = sy * sw;
    for (let sx = 0; sx < sw; sx++) {
      const i = (row + sx * step) * 4;
      if (rgba[i + 3] < 128) continue;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const key = (r << 16) | (g << 8) | b;
      let flag = rgbCache.get(key);
      if (flag === undefined) {
        const lab = rgbToLab(r, g, b);
        let minD2 = Infinity;
        for (let j = 0; j < m; j++) {
          const dl = lab[0] - pL[j], da = lab[1] - pA[j], db = lab[2] - pB[j];
          const d = dl * dl + da * da + db * db;
          if (d < minD2) minD2 = d;
        }
        flag = minD2 > r2 ? 1 : 0;
        rgbCache.set(key, flag);
      }
      miss[sRow + sx] = flag;
    }
  }

  const buckets = new Uint16Array(512);
  const near = (i1, i2) => (
    Math.abs(rgba[i1] - rgba[i2]) <= 18 &&
    Math.abs(rgba[i1 + 1] - rgba[i2 + 1]) <= 18 &&
    Math.abs(rgba[i1 + 2] - rgba[i2 + 2]) <= 18
  );
  for (let sy = 1; sy < sh - 1; sy++) {
    const sRow = sy * sw;
    const y = sy * step;
    for (let sx = 1; sx < sw - 1; sx++) {
      const p = sRow + sx;
      if (!miss[p] || !miss[p - 1] || !miss[p + 1] || !miss[p - sw] || !miss[p + sw] ||
          !miss[p - sw - 1] || !miss[p - sw + 1] || !miss[p + sw - 1] || !miss[p + sw + 1]) continue;
      const x = sx * step;
      const ci = (y * w + x) * 4;
      if (!near(ci, (y * w + Math.max(0, x - step)) * 4) ||
          !near(ci, (y * w + Math.min(w - 1, x + step)) * 4) ||
          !near(ci, (Math.max(0, y - step) * w + x) * 4) ||
          !near(ci, (Math.min(h - 1, y + step) * w + x) * 4)) continue;
      const bk = ((rgba[ci] >> 5) << 6) | ((rgba[ci + 1] >> 5) << 3) | (rgba[ci + 2] >> 5);
      buckets[bk]++;
      const need = (accentBucketSet && accentBucketSet.has(bk)) ? 4 : minCores;
      if (buckets[bk] >= need) return true;
    }
  }
  return false;
}

function autoArtPalette(pb, kind, quality, rgba, w, h) {
  // 极简少节点（low）档同样保护真实主色与高对比小点缀色，靠几何容差与合段降节点，而非误杀主色
  const radius = quality === 'high' ? 7.0 : quality === 'low' ? 10.5 : 9.0;
  const target = quality === 'high' ? 0.9978 : quality === 'low' ? 0.995 : 0.9965;
  const accentDE = quality === 'high' ? 14 : quality === 'low' ? 20 : 18;
  const accentMinW = Math.max(14, pb.total * (quality === 'high' ? 0.00012 : quality === 'low' ? 0.00028 : 0.0002));
  const maxK = Math.min(32, pb.n);
  const blends = kind === 'art_blended';
  const minSolidCores = quality === 'high' ? 8 : quality === 'low' ? 20 : 12;

  let best = [[255, 255, 255]];
  let lastLen = 0;
  let stagnant = 0;
  for (let k = 1; k <= maxK; k++) {
    const km = kmeansLab(pb, k);
    const pal = pruneBlendColors(clusterColors(pb, km, kind), pb.total, rgba, w, h, quality);
    const ev = evaluatePalette(pb, pal, radius, blends, accentDE, accentMinW);
    best = pal;
    if (pal.length <= lastLen) stagnant++;
    else { lastLen = pal.length; stagnant = 0; }
    if (ev.frac >= target) {
      if (!blends) {
        if (!ev.missedAccent) break;
      } else {
        const missedSolid = hasMissedSolidPatch(rgba, w, h, pal, radius, minSolidCores, ev.missedAccent ? ev.missedBucketSet : null);
        if (!missedSolid) break;
      }
      if (stagnant >= 4) break;
    }
  }
  return best;
}

function autoPhotoPalette(pb, quality) {
  const minK = quality === 'high' ? 32 : quality === 'low' ? 8 : 16;
  const target = quality === 'high' ? 2.5 : quality === 'low' ? 6.0 : 4.0;
  const steps = [8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96];
  let last = null;
  for (const k of steps) {
    if (k < minK) continue;
    if (k > pb.n) break;
    const km = kmeansLab(pb, k);
    let err = 0;
    for (let i = 0; i < pb.n; i++) {
      const j = km.assign[i];
      const dl = pb.L[i] - km.cL[j], da = pb.A[i] - km.cA[j], db = pb.B[i] - km.cB[j];
      err += Math.sqrt(dl * dl + da * da + db * db) * pb.W[i];
    }
    const meanErr = err / Math.max(1, pb.total);
    last = km;
    if (meanErr <= target) break;
  }
  if (!last) {
    const out = [];
    for (let i = 0; i < Math.min(pb.n, 64); i++) {
      out.push([Math.round(pb.R[i]), Math.round(pb.G[i]), Math.round(pb.BL[i])]);
    }
    return out.length ? out : [[255, 255, 255]];
  }
  const cols = clusterColors(pb, last, 'photo');
  cols.sort((a, b) => b.w - a.w);
  return cols.map(c => c.rgb);
}

export function choosePalette(rgba, w, h, opts = {}) {
  const kind = opts.kind || 'art_blended';
  const quality = opts.quality || 'medium';
  const numColors = opts.numColors > 0 ? Math.min(256, Math.max(2, Math.round(opts.numColors))) : 0;

  const exact = buildHistogram(rgba, 8, 4097);
  if (exact && exact.length === 0) return [[255, 255, 255]];
  if (kind === 'art_flat' && !numColors && exact && exact.length <= 64) {
    return exact.map(b => [Math.round(b.r), Math.round(b.g), Math.round(b.bl)]);
  }

  let bins = exact;
  if (!bins || bins.length > 2500) {
    bins = buildHistogram(rgba, 5);
  }
  if (!bins.length) return [[255, 255, 255]];
  const pb = packBins(bins);

  if (numColors > 0) {
    const km = kmeansLab(pb, numColors);
    const cols = clusterColors(pb, km, kind);
    if (kind === 'art_blended' && opts.pruneBlends !== false && numColors > 3) {
      return pruneBlendColors(cols, pb.total, rgba, w, h, quality);
    }
    cols.sort((a, b) => b.w - a.w);
    return cols.map(c => c.rgb);
  }
  if (kind === 'photo') return autoPhotoPalette(pb, quality);
  return autoArtPalette(pb, kind, quality, rgba, w, h);
}

/* ==================== 4. 混色归属分割、保角滤噪与小连通域吸收 ==================== */

function blendOwner(r, g, b, palR, palG, palB, m, nearestD2) {
  if (nearestD2 < 12 * 12) return -1;
  let bestD2 = Infinity;
  let bestIdx = -1;
  for (let i = 0; i < m; i++) {
    const ar = palR[i], ag = palG[i], ab = palB[i];
    for (let j = i + 1; j < m; j++) {
      const abr = palR[j] - ar, abg = palG[j] - ag, abb = palB[j] - ab;
      const len2 = abr * abr + abg * abg + abb * abb;
      if (len2 < 1) continue;
      const avr = r - ar, avg = g - ag, avb = b - ab;
      const t = (avr * abr + avg * abg + avb * abb) / len2;
      if (t < 0 || t > 1) continue;
      const dr = avr - t * abr, dg = avg - t * abg, db = avb - t * abb;
      const d2 = dr * dr + dg * dg + db * db;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = t < 0.5 ? i : j;
      }
    }
  }
  if (bestIdx >= 0 && bestD2 < 10 * 10 && bestD2 * 4 < nearestD2) return bestIdx;
  return -1;
}

function segmentFromPalette(rgba, w, h, palette, blendAware) {
  const entries = palette.length
    ? palette.map(rgb => ({ rgb: [rgb[0], rgb[1], rgb[2]], transparent: false, sourceAlpha: false, alpha: 255 }))
    : [{ rgb: [255, 255, 255], transparent: false, sourceAlpha: false, alpha: 255 }];

  const m = entries.length;
  const pL = new Float32Array(m), pA = new Float32Array(m), pB = new Float32Array(m);
  const pR = new Float32Array(m), pG = new Float32Array(m), pBl = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    const c = entries[i].rgb;
    const lab = rgbToLab(c[0], c[1], c[2]);
    pL[i] = lab[0]; pA[i] = lab[1]; pB[i] = lab[2];
    pR[i] = c[0]; pG[i] = c[1]; pBl[i] = c[2];
  }

  let hasAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 128) { hasAlpha = true; break; }
  }
  let transparentIdx = -1;
  if (hasAlpha) {
    transparentIdx = entries.length;
    entries.push({ rgb: [255, 255, 255], transparent: true, sourceAlpha: true, alpha: 255 });
  }

  const n = w * h;
  const labels = new Uint16Array(n);
  const cachePlain = new Map();
  const cacheBlend = new Map();

  const nearestLab = (r, g, b) => {
    const lab = rgbToLab(r, g, b);
    let best = 0, bd = Infinity;
    for (let j = 0; j < m; j++) {
      const dl = lab[0] - pL[j], da = lab[1] - pA[j], db = lab[2] - pB[j];
      const d = dl * dl + da * da + db * db;
      if (d < bd) { bd = d; best = j; }
    }
    return best;
  };

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      const idx = p * 4;
      if (rgba[idx + 3] < 128) {
        labels[p] = transparentIdx;
        continue;
      }
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
      const key = (r << 16) | (g << 8) | b;

      // 空间梯度门控：仅在局部存在明显颜色跃变的抗锯齿边缘启用混色归属，
      // 防止平坦渐变或大块中间色区域内部被误判成边缘混色产生麻点
      let isEdgePx = false;
      if (blendAware && m > 2) {
        if (x > 0) {
          const qi = (p - 1) * 4;
          if (Math.abs(r - rgba[qi]) + Math.abs(g - rgba[qi + 1]) + Math.abs(b - rgba[qi + 2]) > 28) isEdgePx = true;
        }
        if (!isEdgePx && x + 1 < w) {
          const qi = (p + 1) * 4;
          if (Math.abs(r - rgba[qi]) + Math.abs(g - rgba[qi + 1]) + Math.abs(b - rgba[qi + 2]) > 28) isEdgePx = true;
        }
        if (!isEdgePx && y > 0) {
          const qi = (p - w) * 4;
          if (Math.abs(r - rgba[qi]) + Math.abs(g - rgba[qi + 1]) + Math.abs(b - rgba[qi + 2]) > 28) isEdgePx = true;
        }
        if (!isEdgePx && y + 1 < h) {
          const qi = (p + w) * 4;
          if (Math.abs(r - rgba[qi]) + Math.abs(g - rgba[qi + 1]) + Math.abs(b - rgba[qi + 2]) > 28) isEdgePx = true;
        }
      }

      if (isEdgePx) {
        let lbl = cacheBlend.get(key);
        if (lbl === undefined) {
          let best = cachePlain.get(key);
          if (best === undefined) { best = nearestLab(r, g, b); cachePlain.set(key, best); }
          const dr = r - pR[best], dg = g - pG[best], db = b - pBl[best];
          const rgbD2 = dr * dr + dg * dg + db * db;
          const owner = blendOwner(r, g, b, pR, pG, pBl, m, rgbD2);
          lbl = owner >= 0 ? owner : best;
          cacheBlend.set(key, lbl);
        }
        labels[p] = lbl;
      } else {
        let lbl = cachePlain.get(key);
        if (lbl === undefined) {
          lbl = nearestLab(r, g, b);
          cachePlain.set(key, lbl);
        }
        labels[p] = lbl;
      }
    }
  }

  return { width: w, height: h, labels, palette: entries, scale: 1 };
}

/**
 * 轻度保边 Potts/MRF 空间正则化：
 * 仅在软阴影/微渐变边界振荡区（两色 Lab 色差适中且当前像素落于决策带附近）按 8-邻域主导色归并，
 * 彻底抚平浅灰阴影与渐变过渡带的细密波浪锯齿，同时绝不侵蚀高对比黑描边与细小高光。
 */
function mrfRefineLabels(seg, rgba, beta, passes = 1) {
  if (beta <= 0 || passes <= 0) return;
  const { width: w, height: h, labels, palette } = seg;
  const m = palette.length;
  if (m <= 2) return;
  const pL = new Float32Array(m), pA = new Float32Array(m), pB = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    const lab = rgbToLab(palette[i].rgb[0], palette[i].rgb[1], palette[i].rgb[2]);
    pL[i] = lab[0]; pA[i] = lab[1]; pB[i] = lab[2];
  }
  const cLbl = new Uint16Array(9);
  const cCnt = new Uint8Array(9);
  const src = new Uint16Array(labels.length);

  for (let pass = 0; pass < passes; pass++) {
    src.set(labels);
    let flipped = 0;
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const p = row + x;
        const cur = src[p];
        if (palette[cur].transparent) continue;
        // 仅检查 4-邻域存在异色的边界像素（内部像素直接跳过，O(perimeter) 极快）
        if (src[p - 1] === cur && src[p + 1] === cur && src[p - w] === cur && src[p + w] === cur) continue;

        let u = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const r2 = (y + dy) * w;
          for (let dx = -1; dx <= 1; dx++) {
            const l = src[r2 + x + dx];
            let f = -1;
            for (let k = 0; k < u; k++) { if (cLbl[k] === l) { f = k; break; } }
            if (f >= 0) cCnt[f]++;
            else { cLbl[u] = l; cCnt[u] = 1; u++; }
          }
        }
        let curN = 0, bestL = cur, bestN = 0;
        for (let k = 0; k < u; k++) {
          if (cLbl[k] === cur) curN = cCnt[k];
          if (cCnt[k] > bestN) { bestN = cCnt[k]; bestL = cLbl[k]; }
        }
        if (bestL === cur || palette[bestL].transparent || bestN < 5 || curN > 3) continue;

        // 高对比度设计边界（如黑描边 vs 白/蓝，ΔE > 32）严格保护，不侵蚀细线
        const pdl = pL[cur] - pL[bestL], pda = pA[cur] - pA[bestL], pdb = pB[cur] - pB[bestL];
        if (pdl * pdl + pda * pda + pdb * pdb > 32 * 32) continue;

        const qi = p * 4;
        const lab = rgbToLab(rgba[qi], rgba[qi + 1], rgba[qi + 2]);
        const dCur = Math.hypot(lab[0] - pL[cur], lab[1] - pA[cur], lab[2] - pB[cur]);
        const dNb = Math.hypot(lab[0] - pL[bestL], lab[1] - pA[bestL], lab[2] - pB[bestL]);
        const margin = beta * ((bestN - curN) / 5);
        if (dNb - dCur <= margin) {
          labels[p] = bestL;
          flipped++;
        }
      }
    }
    if (flipped === 0) break;
  }
}

/** 3×3 保角众数滤噪：只翻转绝对少数派（cur<=2 且 best>=5），不磨圆锐角 */
function modeFilterLabels(labels, w, h) {
  const src = new Uint16Array(labels);
  const cLbl = new Uint16Array(9);
  const cCnt = new Uint8Array(9);

  for (let y = 0; y < h; y++) {
    const y0 = y > 0 ? y - 1 : 0;
    const y1 = y + 1 < h ? y + 1 : h - 1;
    for (let x = 0; x < w; x++) {
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x + 1 < w ? x + 1 : w - 1;
      let u = 0;
      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const l = src[row + nx];
          let found = -1;
          for (let k = 0; k < u; k++) {
            if (cLbl[k] === l) { found = k; break; }
          }
          if (found >= 0) cCnt[found]++;
          else { cLbl[u] = l; cCnt[u] = 1; u++; }
        }
      }
      const p = y * w + x;
      const cur = src[p];
      let curN = 0, bestL = cur, bestN = 0;
      for (let k = 0; k < u; k++) {
        if (cLbl[k] === cur) curN = cCnt[k];
        if (cCnt[k] > bestN) { bestN = cCnt[k]; bestL = cLbl[k]; }
      }
      if (bestL !== cur && curN <= 2 && bestN >= 5) {
        // 数字拓扑保桥守护：统计 8-邻环中与 cur 同色的连通段数，禁止切断 1.5~2px 细圆环/细笔画
        let isBridge = false;
        if (x > 0 && x + 1 < w && y > 0 && y + 1 < h) {
          const r0 = src[(y - 1) * w + x] === cur ? 1 : 0;
          const r1 = src[(y - 1) * w + x + 1] === cur ? 1 : 0;
          const r2 = src[y * w + x + 1] === cur ? 1 : 0;
          const r3 = src[(y + 1) * w + x + 1] === cur ? 1 : 0;
          const r4 = src[(y + 1) * w + x] === cur ? 1 : 0;
          const r5 = src[(y + 1) * w + x - 1] === cur ? 1 : 0;
          const r6 = src[y * w + x - 1] === cur ? 1 : 0;
          const r7 = src[(y - 1) * w + x - 1] === cur ? 1 : 0;
          let transitions = 0;
          if (!r0 && r1) transitions++;
          if (!r1 && r2) transitions++;
          if (!r2 && r3) transitions++;
          if (!r3 && r4) transitions++;
          if (!r4 && r5) transitions++;
          if (!r5 && r6) transitions++;
          if (!r6 && r7) transitions++;
          if (!r7 && r0) transitions++;
          if (transitions >= 2) isBridge = true;
        }
        if (!isBridge) labels[p] = bestL;
      }
    }
  }
}

/** 4-连通小碎片吸收（带高对比度设计细节保护，防止吞掉眼白高光与小按钮） */
function mergeSmallRegions(seg, minArea, byColor) {
  if (minArea <= 1) return 0;
  const { width: w, height: h, labels, palette } = seg;
  const n = w * h;
  const comp = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const sizes = [];
  const compLabel = [];

  for (let s = 0; s < n; s++) {
    if (comp[s] !== -1) continue;
    const cid = sizes.length;
    const lbl = labels[s];
    let sp = 0, cnt = 0;
    comp[s] = cid;
    stack[sp++] = s;
    while (sp > 0) {
      const i = stack[--sp];
      cnt++;
      const x = i % w, y = (i - x) / w;
      if (x > 0 && comp[i - 1] === -1 && labels[i - 1] === lbl) { comp[i - 1] = cid; stack[sp++] = i - 1; }
      if (x + 1 < w && comp[i + 1] === -1 && labels[i + 1] === lbl) { comp[i + 1] = cid; stack[sp++] = i + 1; }
      if (y > 0 && comp[i - w] === -1 && labels[i - w] === lbl) { comp[i - w] = cid; stack[sp++] = i - w; }
      if (y + 1 < h && comp[i + w] === -1 && labels[i + w] === lbl) { comp[i + w] = cid; stack[sp++] = i + w; }
    }
    sizes.push(cnt);
    compLabel.push(lbl);
  }

  const pLab = palette.map(e => rgbToLab(e.rgb[0], e.rgb[1], e.rgb[2]));
  const borders = new Map();
  const nbMaxSz = new Map();
  const perims = new Uint32Array(sizes.length);
  const addBorder = (cid, nbCid) => {
    const nbLbl = compLabel[nbCid];
    let m = borders.get(cid);
    if (!m) { m = new Map(); borders.set(cid, m); }
    m.set(nbLbl, (m.get(nbLbl) || 0) + 1);
    let sm = nbMaxSz.get(cid);
    if (!sm) { sm = new Map(); nbMaxSz.set(cid, sm); }
    const nsz = sizes[nbCid];
    if (nsz > (sm.get(nbLbl) || 0)) sm.set(nbLbl, nsz);
    perims[cid]++;
  };

  const lowContrastMaxArea = byColor ? minArea : Math.round(minArea * 3.0);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const cid = comp[i];
      if (sizes[cid] >= lowContrastMaxArea) continue;
      if (x > 0 && comp[i - 1] !== cid) addBorder(cid, comp[i - 1]);
      if (x + 1 < w && comp[i + 1] !== cid) addBorder(cid, comp[i + 1]);
      if (y > 0 && comp[i - w] !== cid) addBorder(cid, comp[i - w]);
      if (y + 1 < h && comp[i + w] !== cid) addBorder(cid, comp[i + w]);
    }
  }

  const up = Math.max(1, seg.scale || 1);
  const highContrastKeepArea = Math.max(4, Math.round(minArea * 0.35));
  const target = new Int32Array(sizes.length).fill(-1);

  for (const [cid, nbMap] of borders.entries()) {
    const own = compLabel[cid];
    const ownTrans = palette[own].transparent;
    const sz = sizes[cid];
    const per = perims[cid] || 1;
    const compactness = (4 * Math.PI * sz) / (per * per);
    const halfThick = (2 * sz) / per;
    const sm = nbMaxSz.get(cid);
    // 严格有向无环（DAG）约束：小碎块只能归并到更大的邻域（或等大且编号更小），彻底杜绝相邻 1×1 碎块互换颜色死循环
    const canAbsorbInto = (nl) => {
      const nsz = sm ? (sm.get(nl) || 0) : 0;
      return nsz > sz || (nsz === sz && nl < own);
    };
    let pick = -1;

    if (byColor && !ownTrans) {
      if (sz >= minArea) continue;
      let bestScore = Infinity;
      for (const [nl, cnt] of nbMap.entries()) {
        if (!canAbsorbInto(nl)) continue;
        const dl = pLab[own][0] - pLab[nl][0];
        const da = pLab[own][1] - pLab[nl][1];
        const db = pLab[own][2] - pLab[nl][2];
        const sc = (dl * dl + da * da + db * db) / Math.sqrt(cnt);
        if (sc < bestScore || (sc === bestScore && nl < pick)) { bestScore = sc; pick = nl; }
      }
    } else {
      // 选目标邻色时兼顾接触周长与 Lab 色差：防止深色字缘的小块深棕（ΔE=14）因白底周长略多就被吸进纯白（ΔE=88）啃出缺口
      let bestScore = Infinity;
      let bestBorderLbl = -1, bestBorderCnt = -1;
      for (const [nl, cnt] of nbMap.entries()) {
        if (!canAbsorbInto(nl)) continue;
        if (cnt > bestBorderCnt || (cnt === bestBorderCnt && nl < bestBorderLbl)) {
          bestBorderCnt = cnt; bestBorderLbl = nl;
        }
        if (!ownTrans && !palette[nl].transparent) {
          const dl = pLab[own][0] - pLab[nl][0];
          const da = pLab[own][1] - pLab[nl][1];
          const db = pLab[own][2] - pLab[nl][2];
          const de = Math.sqrt(dl * dl + da * da + db * db);
          const sc = ((de + 8) * (de + 8)) / Math.max(1, cnt);
          if (sc < bestScore || (sc === bestScore && nl < pick)) { bestScore = sc; pick = nl; }
        }
      }
      if (pick < 0) pick = bestBorderLbl;
      if (pick >= 0 && !ownTrans && !palette[pick].transparent) {
        const dl = pLab[own][0] - pLab[pick][0];
        const da = pLab[own][1] - pLab[pick][1];
        const db = pLab[own][2] - pLab[pick][2];
        const d2 = dl * dl + da * da + db * db;
        // 仅对紧凑二维小元素（眼白高光、小红点，compactness >= 0.22）给予高对比保护；
        // 1px 细丝/伪边（halfThick < 1.2*up）与低对比 JPEG 蚊噪一律吸收进最贴近主色
        if (sz >= minArea) {
          const isThinFringe = sz < minArea * 2.5 && halfThick < 1.2 * up && compactness < 0.16 && d2 < 36 * 36;
          if (!isThinFringe && d2 >= 22 * 22) pick = -1;
        } else if (sz >= highContrastKeepArea && d2 > 42 * 42 && compactness >= 0.22) {
          pick = -1;
        }
      } else if (sz >= minArea) {
        pick = -1;
      }
    }
    if (pick >= 0) target[cid] = pick;
  }

  let merged = 0;
  for (let i = 0; i < n; i++) {
    const nl = target[comp[i]];
    if (nl >= 0) { labels[i] = nl; merged++; }
  }
  return merged;
}

function compactPalette(seg) {
  const used = new Uint8Array(seg.palette.length);
  for (let i = 0; i < seg.labels.length; i++) used[seg.labels[i]] = 1;
  const remap = new Uint16Array(seg.palette.length);
  const nextPal = [];
  for (let i = 0; i < seg.palette.length; i++) {
    if (used[i]) {
      remap[i] = nextPal.length;
      nextPal.push(seg.palette[i]);
    }
  }
  if (nextPal.length === seg.palette.length) return;
  for (let i = 0; i < seg.labels.length; i++) seg.labels[i] = remap[seg.labels[i]];
  seg.palette = nextPal;
}

/**
 * v10.4 面积归一化局部夹层伪边 & 1px 振铃细丝无白缝吸收：
 * - Tier 1：夹在两主色 (A, B) 之间的无厚度抗锯齿过渡带（如右狗 #e2a172 与白底之间误判成 #f5c495 的整圈伪边），
 *   按像素在 A↔B 上的线性投影 t 逐像素归回 A 或 B；
 * - Tier 2：紧贴主色边缘且零实心核的 1px JPEG 过冲/振铃细丝（与邻色 ΔE < 28），吸收进最贴近邻色；
 * - 严格保护真正二维实体色块与高对比细环（如黑描边/指南针圆环）。
 */
function suppressSandwichedEdges(seg, upRgba) {
  const { width: w, height: h, labels, palette } = seg;
  const up = Math.max(1, seg.scale || 1);
  const n = w * h;
  if (!upRgba || upRgba.length !== n * 4 || palette.length < 3) return 0;

  const origW = w / up, origH = h / up;
  const areaScale = Math.max(1, (origW * origH) / (640 * 640));
  const resScale = Math.sqrt(areaScale);
  const comp = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const pxls = [];
  const maxThinArea = Math.round(1600 * areaScale * up * up);
  const maxRingingArea = Math.round(420 * areaScale * up * up);
  const maxThinIntrRatio = up >= 2 ? 0.44 : 0.24;
  const maxThinCoreRatio = up >= 2 ? 0.16 : 0.06;
  const maxCoreKeep = Math.max(10, Math.round(14 * areaScale * up * up));
  const palRgb = palette.map(e => e.rgb);
  const palLab = palette.map(e => rgbToLab(e.rgb[0], e.rgb[1], e.rgb[2]));
  const palLen = palette.length;
  const nbArr = new Int32Array(palLen);
  const touched = [];
  let reassigned = 0;

  const isLocalPairBlend = (r, g, b, ca, cb, tol2) => {
    const d2 = blendDist2Rgb(r, g, b, ca[0], ca[1], ca[2], cb[0], cb[1], cb[2], -0.06, 1.06);
    if (d2 < 0 || d2 > tol2) return -1;
    const abr = cb[0] - ca[0], abg = cb[1] - ca[1], abb = cb[2] - ca[2];
    const len2 = abr * abr + abg * abg + abb * abb;
    if (len2 < 24 * 24) return -1;
    return ((r - ca[0]) * abr + (g - ca[1]) * abg + (b - ca[2]) * abb) / len2;
  };

  for (let s = 0; s < n; s++) {
    if (comp[s] !== -1) continue;
    const own = labels[s];
    if (!palette[own] || palette[own].transparent) { comp[s] = -2; continue; }
    let sp = 0;
    comp[s] = 1;
    stack[sp++] = s;
    pxls.length = 0;
    touched.length = 0;
    let intr = 0, core = 0, perim = 0;

    while (sp > 0) {
      const i = stack[--sp];
      pxls.push(i);
      const x = i % w, y = (i - x) / w;
      let same4 = 0;
      const checkNb = (ni) => {
        const nl = labels[ni];
        if (nl === own) {
          same4++;
          if (comp[ni] === -1) { comp[ni] = 1; stack[sp++] = ni; }
        } else {
          perim++;
          if (palette[nl] && !palette[nl].transparent) {
            if (nbArr[nl] === 0) touched.push(nl);
            nbArr[nl]++;
          }
        }
      };
      if (x > 0) checkNb(i - 1); else perim++;
      if (x + 1 < w) checkNb(i + 1); else perim++;
      if (y > 0) checkNb(i - w); else perim++;
      if (y + 1 < h) checkNb(i + w); else perim++;
      if (same4 === 4) {
        intr++;
        const step = up;
        if (x >= step && x + step < w && y >= step && y + step < h &&
            labels[i - step] === own && labels[i + step] === own &&
            labels[i - step * w] === own && labels[i + step * w] === own &&
            labels[i - step * w - step] === own && labels[i - step * w + step] === own &&
            labels[i + step * w - step] === own && labels[i + step * w + step] === own) {
          core++;
        }
      }
    }

    const sz = pxls.length;
    let aLbl = -1, aCnt = 0, bLbl = -1, bCnt = 0, bSum = 0;
    let closeLbl = -1, closeCnt = 0, closeD2 = 24 * 24;
    for (let t = 0; t < touched.length; t++) {
      const nl = touched[t];
      const cnt = nbArr[nl];
      nbArr[nl] = 0;
      bSum += cnt;
      if (cnt > aCnt) { bLbl = aLbl; bCnt = aCnt; aLbl = nl; aCnt = cnt; }
      else if (cnt > bCnt) { bLbl = nl; bCnt = cnt; }
      const dl = palLab[own][0] - palLab[nl][0];
      const da = palLab[own][1] - palLab[nl][1];
      const db = palLab[own][2] - palLab[nl][2];
      const d2 = dl * dl + da * da + db * db;
      if (d2 < closeD2 && cnt >= 4) { closeD2 = d2; closeLbl = nl; closeCnt = cnt; }
    }

    if (sz === 0 || sz > maxThinArea || aLbl < 0 || bSum < 4) continue;
    if (core >= maxCoreKeep) continue;

    // Tier 1: 夹在两主色 (A, B) 之间的线性抗锯齿过渡带
    if (intr / sz <= maxThinIntrRatio && core / sz <= maxThinCoreRatio &&
        bLbl >= 0 && aCnt / bSum >= 0.14 && bCnt / bSum >= 0.14) {
      const ca = palRgb[aLbl], cb = palRgb[bLbl], co = palRgb[own];
      const tolOwn = core === 0 ? (26 * 26) : (22 * 22);
      const tOwn = isLocalPairBlend(co[0], co[1], co[2], ca, cb, tolOwn);
      if (tOwn >= 0) {
        const tolPx = core === 0 ? (32 * 32) : (28 * 28);
        let fitCnt = 0;
        for (let k = 0; k < sz; k++) {
          const qi = pxls[k] * 4;
          if (isLocalPairBlend(upRgba[qi], upRgba[qi + 1], upRgba[qi + 2], ca, cb, tolPx) >= 0) fitCnt++;
        }
        if (fitCnt >= sz * 0.70) {
          for (let k = 0; k < sz; k++) {
            const p = pxls[k], qi = p * 4;
            const t = isLocalPairBlend(upRgba[qi], upRgba[qi + 1], upRgba[qi + 2], ca, cb, tolPx);
            labels[p] = (t >= 0 ? t : tOwn) < 0.5 ? aLbl : bLbl;
            reassigned++;
          }
          continue;
        }
      }
    }

    // Tier 2: 极薄 1~2px JPEG 过冲/振铃细丝（如字缘贴附的细暗边；仅吸收进与自身 ΔE < 22 且接触 ≥25% 的同色系主色，绝不吸进白底或误伤高对比细环）
    if (closeLbl >= 0 && closeCnt / bSum >= 0.25 && sz <= maxRingingArea && perim > 10 * up) {
      const halfThick = (2 * sz) / perim;
      const iso = (perim * perim) / (4 * Math.PI * sz);
      if (halfThick < 1.85 * up * resScale && iso > 9.0 && intr / sz <= 0.68 && core / sz <= 0.26) {
        for (let k = 0; k < sz; k++) {
          labels[pxls[k]] = closeLbl;
          reassigned++;
        }
      }
    }
  }
  return reassigned;
}

/**
 * v10.4 面积归一化 Flexible 逐区域内部代表色重估 + 严格 Lab 颜色聚类（Color Clustering）：
 * - 面积门槛随图像分辨率等比缩放，彻底杜绝大图（1280²+）碎色爆炸；
 * - 强制二维实心厚度门槛（intrRatio/coreRatio）与近白晕边防护，只为真正的实体色块（触控板/狗鼻/嘴套/腮红）分配精准色；
 * - 按内部像素权重降序聚类并受控封顶新增色数，兼顾精准保色与清爽精简色板。
 */
function refineComponentColors(seg, upRgba, quality = 'medium', opts = {}) {
  const { width: w, height: h, labels, palette } = seg;
  const up = Math.max(1, seg.scale || 1);
  const n = w * h;
  if (!upRgba || upRgba.length !== n * 4) return 0;

  const origW = w / up, origH = h / up;
  const areaScale = Math.max(1, (origW * origH) / (640 * 640));
  const comp = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const minPx = Math.max(28, Math.round(36 * areaScale * up * up));
  const minIntr = Math.max(14, Math.round(18 * areaScale * up * up));
  const minCore = Math.max(6, Math.round(8 * areaScale * up * up));
  const splitDE = quality === 'high' ? 4.8 : quality === 'low' ? 8.5 : 6.5;
  const clusterDE = opts.clusterDE ?? (quality === 'high' ? 4.5 : quality === 'low' ? 8.5 : 7.0);
  const maxAdded = opts.maxAdded ?? (quality === 'high' ? 7 : quality === 'low' ? 3 : 4);
  const splitDE2 = splitDE * splitDE;
  const clusterDE2 = clusterDE * clusterDE;

  const baseLabs = palette.map(e => rgbToLab(e.rgb[0], e.rgb[1], e.rgb[2]));
  const updates = [];
  const pxlBuf = [];
  const medOf = (arr) => { arr.sort((a, b) => a - b); return arr[arr.length >> 1]; };

  for (let s = 0; s < n; s++) {
    if (comp[s] !== -1) continue;
    const lbl = labels[s];
    if (!palette[lbl] || palette[lbl].transparent) { comp[s] = -2; continue; }
    let sp = 0;
    comp[s] = 1;
    stack[sp++] = s;
    pxlBuf.length = 0;
    while (sp > 0) {
      const i = stack[--sp];
      pxlBuf.push(i);
      const x = i % w, y = (i - x) / w;
      if (x > 0 && comp[i - 1] === -1 && labels[i - 1] === lbl) { comp[i - 1] = 1; stack[sp++] = i - 1; }
      if (x + 1 < w && comp[i + 1] === -1 && labels[i + 1] === lbl) { comp[i + 1] = 1; stack[sp++] = i + 1; }
      if (y > 0 && comp[i - w] === -1 && labels[i - w] === lbl) { comp[i - w] = 1; stack[sp++] = i - w; }
      if (y + 1 < h && comp[i + w] === -1 && labels[i + w] === lbl) { comp[i + w] = 1; stack[sp++] = i + w; }
    }
    const sz = pxlBuf.length;
    if (sz < minPx) continue;

    const stride = sz > 6000 ? Math.floor(sz / 2000) : 1;
    const rs = [], gs = [], bs = [];
    let sampled = 0, coreCnt = 0;
    for (let k = 0; k < sz; k += stride) {
      sampled++;
      const i = pxlBuf[k];
      const x = i % w, y = (i - x) / w;
      if (x < up || y < up || x + up >= w || y + up >= h) continue;
      if (labels[i - 1] !== lbl || labels[i + 1] !== lbl || labels[i - w] !== lbl || labels[i + w] !== lbl) continue;
      if (up > 1 && (labels[i - up] !== lbl || labels[i + up] !== lbl || labels[i - up * w] !== lbl || labels[i + up * w] !== lbl)) continue;
      const qi = i * 4;
      if (upRgba[qi + 3] < 200) continue;
      rs.push(upRgba[qi]); gs.push(upRgba[qi + 1]); bs.push(upRgba[qi + 2]);
      if (labels[i - up * w - up] === lbl && labels[i - up * w + up] === lbl &&
          labels[i + up * w - up] === lbl && labels[i + up * w + up] === lbl) {
        coreCnt++;
      }
    }
    const estIntr = rs.length * stride;
    const estCore = coreCnt * stride;
    if (estIntr < minIntr || estCore < minCore) continue;
    if (rs.length / Math.max(1, sampled) < 0.18) continue;

    const mr = medOf(rs), mg = medOf(gs), mb = medOf(bs);
    const q1 = rs.length >> 2, q3 = (rs.length * 3) >> 2;
    const iqr = Math.max(rs[q3] - rs[q1], gs[q3] - gs[q1], bs[q3] - bs[q1]);
    if (iqr > 22) continue;

    const mLab = rgbToLab(mr, mg, mb);
    // 禁止为近白/浅米色 JPEG 晕边（L > 92, chroma < 9）另起新色
    if (mLab[0] > 92 && Math.hypot(mLab[1], mLab[2]) < 9) {
      let hasNearWhite = false;
      for (let j = 0; j < baseLabs.length; j++) {
        if (palette[j].transparent) continue;
        if (baseLabs[j][0] > 92) {
          const dl = mLab[0] - baseLabs[j][0], da = mLab[1] - baseLabs[j][1], db = mLab[2] - baseLabs[j][2];
          if (dl * dl + da * da + db * db < 14 * 14) { hasNearWhite = true; break; }
        }
      }
      if (hasNearWhite) continue;
    }

    const bLab = baseLabs[lbl];
    const dl = mLab[0] - bLab[0], da = mLab[1] - bLab[1], db = mLab[2] - bLab[2];
    if (dl * dl + da * da + db * db < splitDE2) continue;
    updates.push({ pixels: pxlBuf.slice(), rgb: [mr, mg, mb], lab: mLab, weight: estIntr });
  }

  if (!updates.length) return 0;

  const palLabs = palette.map((e, i) => ({ idx: i, lab: baseLabs[i], trans: !!e.transparent }));
  const clusters = [];
  let added = 0;

  updates.sort((a, b) => b.weight - a.weight);
  for (const u of updates) {
    let pickIdx = -1, bestD2 = clusterDE2;
    for (const p of palLabs) {
      if (p.trans) continue;
      const dl = u.lab[0] - p.lab[0], da = u.lab[1] - p.lab[1], db = u.lab[2] - p.lab[2];
      const d2 = dl * dl + da * da + db * db;
      if (d2 < bestD2) { bestD2 = d2; pickIdx = p.idx; }
    }
    if (pickIdx >= 0) {
      for (let i = 0; i < u.pixels.length; i++) labels[u.pixels[i]] = pickIdx;
      continue;
    }
    let bestC = null;
    for (const c of clusters) {
      const dl = u.lab[0] - c.lab[0], da = u.lab[1] - c.lab[1], db = u.lab[2] - c.lab[2];
      const d2 = dl * dl + da * da + db * db;
      if (d2 < bestD2) { bestD2 = d2; bestC = c; }
    }
    if (bestC) {
      const tw = bestC.w + u.weight;
      bestC.rgb = [
        Math.round((bestC.rgb[0] * bestC.w + u.rgb[0] * u.weight) / tw),
        Math.round((bestC.rgb[1] * bestC.w + u.rgb[1] * u.weight) / tw),
        Math.round((bestC.rgb[2] * bestC.w + u.rgb[2] * u.weight) / tw)
      ];
      bestC.lab = rgbToLab(bestC.rgb[0], bestC.rgb[1], bestC.rgb[2]);
      bestC.w = tw;
      palette[bestC.idx].rgb = bestC.rgb;
      for (let i = 0; i < u.pixels.length; i++) labels[u.pixels[i]] = bestC.idx;
    } else if (added < maxAdded) {
      const newIdx = palette.length;
      palette.push({ rgb: [...u.rgb], transparent: false, sourceAlpha: false, alpha: 255 });
      clusters.push({ idx: newIdx, rgb: [...u.rgb], lab: u.lab, w: u.weight });
      for (let i = 0; i < u.pixels.length; i++) labels[u.pixels[i]] = newIdx;
      added++;
    }
  }
  return added;
}

function borderDominantLabel(seg) {
  const { width: w, height: h, labels, palette } = seg;
  const counts = new Uint32Array(palette.length);
  for (let x = 0; x < w; x++) {
    counts[labels[x]]++;
    counts[labels[(h - 1) * w + x]]++;
  }
  for (let y = 1; y < h - 1; y++) {
    counts[labels[y * w]]++;
    counts[labels[y * w + (w - 1)]]++;
  }
  let best = 0, bestC = 0;
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] > bestC) { bestC = counts[i]; best = i; }
  }
  return { label: best, ratio: bestC / Math.max(1, 2 * w + 2 * h - 4) };
}

/**
 * 仅剥离「与画布四边 4-连通」的纯白/近白外部背景区：
 * 完整保护主体内部封闭白色（如宇航服、眼白、白字、高光），
 * 同时保留原背景 RGB 供 Snapper 做精准 50% 亚像素边界反解。
 */
function stripBorderWhiteBackground(seg, minChannel = 244) {
  const dom = borderDominantLabel(seg);
  if (dom.ratio < 0.45) return null;
  const entry = seg.palette[dom.label];
  if (!entry || entry.transparent) return null;
  if (entry.rgb[0] < minChannel || entry.rgb[1] < minChannel || entry.rgb[2] < minChannel) return null;

  const { width: w, height: h, labels } = seg;
  const n = w * h;
  const target = dom.label;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0, tail = 0;

  const seed = (p) => {
    if (!visited[p] && labels[p] === target) {
      visited[p] = 1;
      queue[tail++] = p;
    }
  };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { seed(y * w); seed(y * w + (w - 1)); }
  if (tail === 0) return null;

  while (head < tail) {
    const p = queue[head++];
    const x = p % w, y = (p - x) / w;
    if (x > 0 && !visited[p - 1] && labels[p - 1] === target) { visited[p - 1] = 1; queue[tail++] = p - 1; }
    if (x + 1 < w && !visited[p + 1] && labels[p + 1] === target) { visited[p + 1] = 1; queue[tail++] = p + 1; }
    if (y > 0 && !visited[p - w] && labels[p - w] === target) { visited[p - w] = 1; queue[tail++] = p - w; }
    if (y + 1 < h && !visited[p + w] && labels[p + w] === target) { visited[p + w] = 1; queue[tail++] = p + w; }
  }

  const transIdx = seg.palette.length;
  seg.palette.push({ rgb: [...entry.rgb], transparent: true, sourceAlpha: false, alpha: 255 });
  for (let i = 0; i < tail; i++) labels[queue[i]] = transIdx;
  return { strippedRgb: entry.rgb, strippedPixels: tail };
}

/* ==================== 4.5 现代微渐变识别与相邻梯度带归并（<linearGradient> + <radialGradient>） ==================== */

function makeGradStats() {
  return {
    n: 0, sx: 0, sy: 0, sxx: 0, sxy: 0, syy: 0,
    sr: 0, sg: 0, sb: 0, sr2: 0, sg2: 0, sb2: 0,
    sxr: 0, syr: 0, sxg: 0, syg: 0, sxb: 0, syb: 0,
    minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity
  };
}

function addGradPixel(st, x, y, r, g, b) {
  st.n++;
  st.sx += x; st.sy += y;
  st.sxx += x * x; st.sxy += x * y; st.syy += y * y;
  st.sr += r; st.sg += g; st.sb += b;
  st.sr2 += r * r; st.sg2 += g * g; st.sb2 += b * b;
  st.sxr += x * r; st.syr += y * r;
  st.sxg += x * g; st.syg += y * g;
  st.sxb += x * b; st.syb += y * b;
  if (x < st.minX) st.minX = x;
  if (x > st.maxX) st.maxX = x;
  if (y < st.minY) st.minY = y;
  if (y > st.maxY) st.maxY = y;
}

function combineGradStats(a, b) {
  return {
    n: a.n + b.n,
    sx: a.sx + b.sx, sy: a.sy + b.sy,
    sxx: a.sxx + b.sxx, sxy: a.sxy + b.sxy, syy: a.syy + b.syy,
    sr: a.sr + b.sr, sg: a.sg + b.sg, sb: a.sb + b.sb,
    sr2: a.sr2 + b.sr2, sg2: a.sg2 + b.sg2, sb2: a.sb2 + b.sb2,
    sxr: a.sxr + b.sxr, syr: a.syr + b.syr,
    sxg: a.sxg + b.sxg, syg: a.syg + b.syg,
    sxb: a.sxb + b.sxb, syb: a.syb + b.syb,
    minX: Math.min(a.minX, b.minX), maxX: Math.max(a.maxX, b.maxX),
    minY: Math.min(a.minY, b.minY), maxY: Math.max(a.maxY, b.maxY)
  };
}

/**
 * O(1) 闭式二维线性颜色平面回归 C(x,y) = dx*x + dy*y + c0
 * 返回精确残差 RMSE、判定系数 R²、一维梯度主轴 (ux, uy) 与首尾感知色差 ΔE。
 */
function solveLinearGradientFit(st) {
  const n = st.n;
  if (n < 64) return null;
  const bw = st.maxX - st.minX + 1;
  const bh = st.maxY - st.minY + 1;
  if (Math.min(bw, bh) < 6 || Math.max(bw, bh) < 16) return null;

  const mx = st.sx / n, my = st.sy / n;
  const cxx = st.sxx - n * mx * mx;
  const cxy = st.sxy - n * mx * my;
  const cyy = st.syy - n * my * my;
  const det = cxx * cyy - cxy * cxy;
  if (det < 1e-3 * n * n) return null;

  const invDet = 1 / det;
  const solveCh = (sk, sk2, sxk, syk) => {
    const cxk = sxk - mx * sk;
    const cyk = syk - my * sk;
    const dx = (cyy * cxk - cxy * cyk) * invDet;
    const dy = (cxx * cyk - cxy * cxk) * invDet;
    const c0 = sk / n - dx * mx - dy * my;
    const tss = Math.max(0, sk2 - (sk * sk) / n);
    const rss = Math.max(0, tss - (dx * cxk + dy * cyk));
    return { dx, dy, c0, tss, rss };
  };

  const R = solveCh(st.sr, st.sr2, st.sxr, st.syr);
  const G = solveCh(st.sg, st.sg2, st.sxg, st.syg);
  const B = solveCh(st.sb, st.sb2, st.sxb, st.syb);

  const tss = R.tss + G.tss + B.tss;
  const rss = R.rss + G.rss + B.rss;
  const flatRmse = Math.sqrt(tss / (3 * n));
  const gradRmse = Math.sqrt(rss / (3 * n));
  const r2 = tss > 1e-4 ? Math.max(0, 1 - rss / tss) : 0;

  // 3×2 颜色雅可比矩阵 J^T J 主特征向量决定 1D 渐变主轴 u=(ux,uy)，次特征值检验是否为纯 1D 线性渐变
  const m00 = R.dx * R.dx + G.dx * G.dx + B.dx * B.dx;
  const m01 = R.dx * R.dy + G.dx * G.dy + B.dx * B.dy;
  const m11 = R.dy * R.dy + G.dy * G.dy + B.dy * B.dy;
  const tr = m00 + m11;
  const disc = Math.hypot(m00 - m11, 2 * m01);
  const lam1 = 0.5 * (tr + disc);
  const lam2 = Math.max(0, 0.5 * (tr - disc));
  if (lam1 < 1e-7) return null;
  const rank2Ratio = lam2 / (lam1 + 1e-9);

  const theta = 0.5 * Math.atan2(2 * m01, m00 - m11);
  const ux = Math.cos(theta), uy = Math.sin(theta);

  // 估算包围盒在主轴上的投影起止范围与首尾色差
  const corners = [
    [st.minX, st.minY], [st.maxX, st.minY],
    [st.minX, st.maxY], [st.maxX, st.maxY]
  ];
  let tMin = Infinity, tMax = -Infinity;
  for (const [cx, cy] of corners) {
    const t = cx * ux + cy * uy;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  const vMean = -mx * uy + my * ux;
  const evalAt = (t) => {
    const x = t * ux - vMean * uy;
    const y = t * uy + vMean * ux;
    return [
      Math.max(0, Math.min(255, Math.round(R.dx * x + R.dy * y + R.c0))),
      Math.max(0, Math.min(255, Math.round(G.dx * x + G.dy * y + G.c0))),
      Math.max(0, Math.min(255, Math.round(B.dx * x + B.dy * y + B.c0)))
    ];
  };
  const cStart = evalAt(tMin);
  const cEnd = evalAt(tMax);
  const lab0 = rgbToLab(cStart[0], cStart[1], cStart[2]);
  const lab1 = rgbToLab(cEnd[0], cEnd[1], cEnd[2]);
  const spanDE = Math.hypot(lab0[0] - lab1[0], lab0[1] - lab1[1], lab0[2] - lab1[2]);

  return {
    R, G, B, flatRmse, gradRmse, r2, rank2Ratio,
    ux, uy, mx, my, vMean, tMin, tMax,
    spanDE, cStart, cEnd
  };
}

/** 4×4 线性方程组部分主元高斯消元（用于各向同性二次曲面径向圆心闭式求解） */
function solveSmallLinear(mat, rhs, dim) {
  const A = Array.from({ length: dim }, (_, r) => {
    const row = new Float64Array(dim + 1);
    for (let c = 0; c < dim; c++) row[c] = mat[r * dim + c];
    row[dim] = rhs[r];
    return row;
  });
  for (let col = 0; col < dim; col++) {
    let piv = col, best = Math.abs(A[col][col]);
    for (let r = col + 1; r < dim; r++) {
      const v = Math.abs(A[r][col]);
      if (v > best) { best = v; piv = r; }
    }
    if (best < 1e-12) return null;
    if (piv !== col) { const tmp = A[col]; A[col] = A[piv]; A[piv] = tmp; }
    const diag = A[col][col];
    for (let r = col + 1; r < dim; r++) {
      const f = A[r][col] / diag;
      if (f === 0) continue;
      for (let c = col; c <= dim; c++) A[r][c] -= f * A[col][c];
    }
  }
  const x = new Float64Array(dim);
  for (let r = dim - 1; r >= 0; r--) {
    let s = A[r][dim];
    for (let c = r + 1; c < dim; c++) s -= A[r][c] * x[c];
    x[r] = s / A[r][r];
  }
  return x;
}

/** 对给定采样点集拟合 2 色标线性径向颜色 C_k(d) = a_k + b_k * d，返回残差与斜率 */
function evalRadialLinear2(xs, ys, rs, gs, bs, m, cx, cy) {
  let sd = 0, sd2 = 0, sr = 0, sg = 0, sb = 0, sdr = 0, sdg = 0, sdb = 0;
  let sr2 = 0, sg2 = 0, sb2 = 0, dMax = 0;
  for (let i = 0; i < m; i++) {
    const d = Math.hypot(xs[i] - cx, ys[i] - cy);
    if (d > dMax) dMax = d;
    const r = rs[i], g = gs[i], b = bs[i];
    sd += d; sd2 += d * d;
    sr += r; sg += g; sb += b;
    sr2 += r * r; sg2 += g * g; sb2 += b * b;
    sdr += d * r; sdg += d * g; sdb += d * b;
  }
  const md = sd / m;
  const vdd = sd2 - m * md * md;
  if (vdd < 1e-6 || dMax < 8) return null;
  const solve1 = (sk, sk2, sdk) => {
    const cov = sdk - md * sk;
    const b1 = cov / vdd;
    const a0 = sk / m - b1 * md;
    const tss = Math.max(0, sk2 - (sk * sk) / m);
    const rss = Math.max(0, tss - b1 * cov);
    return { a0, b1, tss, rss };
  };
  const fR = solve1(sr, sr2, sdr);
  const fG = solve1(sg, sg2, sdg);
  const fB = solve1(sb, sb2, sdb);
  const tss = fR.tss + fG.tss + fB.tss;
  const rss = fR.rss + fG.rss + fB.rss;
  return { fR, fG, fB, tss, rss, dMax };
}

/** 在给定圆心与半径上用分段线性屋顶基（0%, tMid, 100%）闭式最小二乘拟合 3 色标径向曲线 */
function evalRadialStops3At(xs, ys, rs, gs, bs, m, cx, cy, R, tMid) {
  if (R < 8) return null;
  const invR = 1 / R;
  const invLo = 1 / tMid, invHi = 1 / (1 - tMid);
  const M = new Float64Array(9);
  const bR = new Float64Array(3), bG = new Float64Array(3), bB = new Float64Array(3);
  for (let i = 0; i < m; i++) {
    let t = Math.hypot(xs[i] - cx, ys[i] - cy) * invR;
    if (t > 1) t = 1;
    let w0 = 0, w1 = 0, w2 = 0;
    if (t <= tMid) { w1 = t * invLo; w0 = 1 - w1; }
    else { w2 = (t - tMid) * invHi; w1 = 1 - w2; }
    M[0] += w0 * w0; M[1] += w0 * w1; M[2] += w0 * w2;
    M[4] += w1 * w1; M[5] += w1 * w2; M[8] += w2 * w2;
    const r = rs[i], g = gs[i], b = bs[i];
    bR[0] += w0 * r; bR[1] += w1 * r; bR[2] += w2 * r;
    bG[0] += w0 * g; bG[1] += w1 * g; bG[2] += w2 * g;
    bB[0] += w0 * b; bB[1] += w1 * b; bB[2] += w2 * b;
  }
  M[3] = M[1]; M[6] = M[2]; M[7] = M[5];
  M[0] += 1e-4; M[4] += 1e-4; M[8] += 1e-4;
  const sR = solveSmallLinear(M, bR, 3);
  const sG = solveSmallLinear(M, bG, 3);
  const sB = solveSmallLinear(M, bB, 3);
  if (!sR || !sG || !sB) return null;

  const clamp255 = v => Math.max(0, Math.min(255, Math.round(v)));
  const stops = [
    { offset: 0, rgb: [clamp255(sR[0]), clamp255(sG[0]), clamp255(sB[0])] },
    { offset: tMid, rgb: [clamp255(sR[1]), clamp255(sG[1]), clamp255(sB[1])] },
    { offset: 1, rgb: [clamp255(sR[2]), clamp255(sG[2]), clamp255(sB[2])] }
  ];
  let rss = 0;
  for (let i = 0; i < m; i++) {
    let t = Math.hypot(xs[i] - cx, ys[i] - cy) * invR;
    if (t > 1) t = 1;
    let pr, pg, pb;
    if (t <= tMid) {
      const f = t * invLo, o = 1 - f;
      pr = stops[0].rgb[0] * o + stops[1].rgb[0] * f;
      pg = stops[0].rgb[1] * o + stops[1].rgb[1] * f;
      pb = stops[0].rgb[2] * o + stops[1].rgb[2] * f;
    } else {
      const f = (t - tMid) * invHi, o = 1 - f;
      pr = stops[1].rgb[0] * o + stops[2].rgb[0] * f;
      pg = stops[1].rgb[1] * o + stops[2].rgb[1] * f;
      pb = stops[1].rgb[2] * o + stops[2].rgb[2] * f;
    }
    const er = pr - rs[i], eg = pg - gs[i], eb = pb - bs[i];
    rss += er * er + eg * eg + eb * eb;
  }
  return { stops, rss, rmse: Math.sqrt(rss / (3 * m)), tMid };
}

function evalRadialStops3(xs, ys, rs, gs, bs, m, cx, cy, R) {
  let best = null;
  for (const tMid of [0.35, 0.5, 0.65]) {
    const cand = evalRadialStops3At(xs, ys, rs, gs, bs, m, cx, cy, R, tMid);
    if (cand && (!best || cand.rss < best.rss)) best = cand;
  }
  return best;
}

/**
 * 闭式 4×4 各向同性二次曲面圆心初值 + 三种子多起点 + 阻尼 Gauss-Newton 欧氏径向渐变拟合
 * 严格与平涂和线性渐变做模型竞争（避免平涂或大半径线性渐变误判为径向渐变）。
 */
function solveRadialGradientFit(samples, linStats = null) {
  const m = samples.count;
  if (m < 80) return null;
  const { xs, ys, rs, gs, bs, minX, maxX, minY, maxY } = samples;
  const bw = maxX - minX + 1, bh = maxY - minY + 1;
  const maxDim = Math.max(bw, bh);
  if (Math.min(bw, bh) < 12 || maxDim < 20) return null;

  const mx = 0.5 * (minX + maxX), my = 0.5 * (minY + maxY);
  const invS = 1 / Math.max(1, maxDim);

  // 种子 1：4×4 各向同性二次场 C_k(u,v) = q*(u^2+v^2) + a*u + b*v + c 闭式求解圆心
  const M4 = new Float64Array(16);
  const rR = new Float64Array(4), rG = new Float64Array(4), rB = new Float64Array(4);
  let minL = Infinity, maxL = -Infinity;
  for (let i = 0; i < m; i++) {
    const u = (xs[i] - mx) * invS, v = (ys[i] - my) * invS;
    const q = u * u + v * v;
    const phi0 = q, phi1 = u, phi2 = v, phi3 = 1;
    M4[0] += phi0 * phi0; M4[1] += phi0 * phi1; M4[2] += phi0 * phi2; M4[3] += phi0;
    M4[5] += phi1 * phi1; M4[6] += phi1 * phi2; M4[7] += phi1;
    M4[10] += phi2 * phi2; M4[11] += phi2; M4[15] += 1;
    const r = rs[i], g = gs[i], b = bs[i];
    rR[0] += phi0 * r; rR[1] += phi1 * r; rR[2] += phi2 * r; rR[3] += r;
    rG[0] += phi0 * g; rG[1] += phi1 * g; rG[2] += phi2 * g; rG[3] += g;
    rB[0] += phi0 * b; rB[1] += phi1 * b; rB[2] += phi2 * b; rB[3] += b;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum < minL) minL = lum;
    if (lum > maxL) maxL = lum;
  }
  M4[4] = M4[1]; M4[8] = M4[2]; M4[9] = M4[6]; M4[12] = M4[3]; M4[13] = M4[7]; M4[14] = M4[11];

  const seeds = [[mx, my]];
  const wR = solveSmallLinear(M4, rR, 4);
  const wG = solveSmallLinear(M4, rG, 4);
  const wB = solveSmallLinear(M4, rB, 4);
  if (wR && wG && wB) {
    const denom = 2 * (wR[0] * wR[0] + wG[0] * wG[0] + wB[0] * wB[0]);
    if (denom > 1e-4) {
      const u0 = -(wR[0] * wR[1] + wG[0] * wG[1] + wB[0] * wB[1]) / denom;
      const v0 = -(wR[0] * wR[2] + wG[0] * wG[2] + wB[0] * wB[2]) / denom;
      if (Math.hypot(u0, v0) <= 1.8) {
        seeds.push([mx + u0 / invS, my + v0 / invS]);
      }
    }
  }

  // 种子 2 & 3：最亮 8% 与最暗 8% 极值像素质心（精准捕获偏心球体高光焦点）
  if (maxL - minL > 10) {
    const hiTh = maxL - (maxL - minL) * 0.10;
    const loTh = minL + (maxL - minL) * 0.10;
    let hx = 0, hy = 0, hn = 0, lx = 0, ly = 0, ln = 0;
    for (let i = 0; i < m; i++) {
      const lum = 0.299 * rs[i] + 0.587 * gs[i] + 0.114 * bs[i];
      if (lum >= hiTh) { hx += xs[i]; hy += ys[i]; hn++; }
      if (lum <= loTh) { lx += xs[i]; ly += ys[i]; ln++; }
    }
    if (hn >= 4) seeds.push([hx / hn, hy / hn]);
    if (ln >= 4) seeds.push([lx / ln, ly / ln]);
  }

  // 选取残差最小的初值，再跑 6 轮阻尼 Gauss-Newton 精修 (cx, cy)
  let bestCx = mx, bestCy = my, bestEval = null;
  for (const [scx, scy] of seeds) {
    const ev = evalRadialLinear2(xs, ys, rs, gs, bs, m, scx, scy);
    if (ev && (!bestEval || ev.rss < bestEval.rss)) {
      bestEval = ev; bestCx = scx; bestCy = scy;
    }
  }
  if (!bestEval) return null;

  let cx = bestCx, cy = bestCy, cur = bestEval;
  const maxStep = maxDim * 0.35;
  for (let it = 0; it < 6; it++) {
    const { fR, fG, fB } = cur;
    const b2 = fR.b1 * fR.b1 + fG.b1 * fG.b1 + fB.b1 * fB.b1;
    if (b2 < 1e-10) break;
    let h00 = 0, h01 = 0, h11 = 0, g0 = 0, g1 = 0;
    for (let i = 0; i < m; i++) {
      const dx = xs[i] - cx, dy = ys[i] - cy;
      const d = Math.hypot(dx, dy);
      if (d < 0.5) continue;
      const invD = 1 / d;
      const nx = -dx * invD, ny = -dy * invD;
      const eR = fR.a0 + fR.b1 * d - rs[i];
      const eG = fG.a0 + fG.b1 * d - gs[i];
      const eB = fB.a0 + fB.b1 * d - bs[i];
      const eb = eR * fR.b1 + eG * fG.b1 + eB * fB.b1;
      h00 += b2 * nx * nx;
      h01 += b2 * nx * ny;
      h11 += b2 * ny * ny;
      g0 += eb * nx;
      g1 += eb * ny;
    }
    const damp = 1e-3 * (h00 + h11 + 1);
    const a00 = h00 + damp, a11 = h11 + damp;
    const det = a00 * a11 - h01 * h01;
    if (Math.abs(det) < 1e-12) break;
    let stepX = -(a11 * g0 - h01 * g1) / det;
    let stepY = -(-h01 * g0 + a00 * g1) / det;
    const sl = Math.hypot(stepX, stepY);
    if (sl < 0.08) break;
    if (sl > maxStep) { const sc = maxStep / sl; stepX *= sc; stepY *= sc; }

    let improved = false;
    for (let alpha = 1; alpha >= 0.25; alpha *= 0.5) {
      const ncx = cx + stepX * alpha, ncy = cy + stepY * alpha;
      const cand = evalRadialLinear2(xs, ys, rs, gs, bs, m, ncx, ncy);
      if (cand && cand.rss < cur.rss) {
        cx = ncx; cy = ncy; cur = cand; improved = true;
        break;
      }
    }
    if (!improved) break;
  }

  const R = cur.dMax;
  if (R < 10 || R > maxDim * 2.2) return null;

  // 校验绕圆心的角度覆盖（至少跨 3 个 30° 扇区即 ≥ 90°，防止细长斜边假扮径向渐变）
  let secMask = 0;
  const rMinAng = R * 0.12;
  for (let i = 0; i < m; i++) {
    const dx = xs[i] - cx, dy = ys[i] - cy;
    if (dx * dx + dy * dy < rMinAng * rMinAng) continue;
    let ang = Math.atan2(dy, dx);
    if (ang < 0) ang += Math.PI * 2;
    const sec = Math.min(11, Math.floor((ang / (Math.PI * 2)) * 12));
    secMask |= (1 << sec);
  }
  let secCount = 0;
  for (let k = 0; k < 12; k++) if (secMask & (1 << k)) secCount++;
  if (secCount < 3) return null;

  const flatRmse = Math.sqrt(cur.tss / (3 * m));
  const rmse2 = Math.sqrt(cur.rss / (3 * m));
  const clamp255 = v => Math.max(0, Math.min(255, Math.round(v)));
  let stops = [
    { offset: 0, rgb: [clamp255(cur.fR.a0), clamp255(cur.fG.a0), clamp255(cur.fB.a0)] },
    { offset: 1, rgb: [clamp255(cur.fR.a0 + cur.fR.b1 * R), clamp255(cur.fG.a0 + cur.fG.b1 * R), clamp255(cur.fB.a0 + cur.fB.b1 * R)] }
  ];
  let radRmse = rmse2;
  let radRss = cur.rss;

  // 若 3 色标分段线性显著降残差（典型 3D 光泽球/高光过渡），自动升级 3 色标
  const fit3 = evalRadialStops3(xs, ys, rs, gs, bs, m, cx, cy, R);
  if (fit3 && fit3.rmse < rmse2 * 0.78 && (rmse2 - fit3.rmse) > 0.7) {
    stops = fit3.stops;
    radRmse = fit3.rmse;
    radRss = fit3.rss;
  }

  const radR2 = cur.tss > 1e-4 ? Math.max(0, 1 - radRss / cur.tss) : 0;
  let spanDE = 0;
  for (let i = 0; i < stops.length; i++) {
    for (let j = i + 1; j < stops.length; j++) {
      const la = rgbToLab(stops[i].rgb[0], stops[i].rgb[1], stops[i].rgb[2]);
      const lb = rgbToLab(stops[j].rgb[0], stops[j].rgb[1], stops[j].rgb[2]);
      const d = Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
      if (d > spanDE) spanDE = d;
    }
  }

  // 与线性渐变做模型竞争：径向残差须明显低于线性平面残差（防线性渐变被大圆误拟合）
  const linFit = linStats ? solveLinearGradientFit(linStats) : null;
  const linRmse = linFit ? linFit.gradRmse : flatRmse;

  return {
    cx, cy, r: R, stops,
    flatRmse, linRmse, radRmse, radR2, spanDE, secCount
  };
}

/** 采样指定连通分量集合的均匀抽样内点（供径向渐变快速稳健拟合） */
function sampleComponentsInterior(comp, compIdSet, srcRgba, srcW, srcH, approxCount, maxSamples = 1800) {
  const step = Math.max(1, Math.floor(Math.sqrt(Math.max(1, approxCount) / maxSamples)));
  const cap = Math.min(approxCount + 8, maxSamples * 2 + 64);
  const xs = new Float64Array(cap), ys = new Float64Array(cap);
  const rs = new Float64Array(cap), gs = new Float64Array(cap), bs = new Float64Array(cap);
  let count = 0;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let y = 1; y < srcH - 1; y += step) {
    const row = y * srcW;
    for (let x = 1; x < srcW - 1; x += step) {
      const p = row + x;
      const c = comp[p];
      if (!compIdSet.has(c)) continue;
      // 避开外轮廓异色边界（允许集合内部同心环之间的平滑边界参与采样）
      if (!compIdSet.has(comp[p - 1]) || !compIdSet.has(comp[p + 1]) ||
          !compIdSet.has(comp[p - srcW]) || !compIdSet.has(comp[p + srcW])) continue;
      const qi = p * 4;
      if (srcRgba[qi + 3] < 220) continue;
      if (count >= cap) break;
      const px = x + 0.5, py = y + 0.5;
      xs[count] = px; ys[count] = py;
      rs[count] = srcRgba[qi]; gs[count] = srcRgba[qi + 1]; bs[count] = srcRgba[qi + 2];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      count++;
    }
  }
  return { xs, ys, rs, gs, bs, count, minX, maxX, minY, maxY };
}

/**
 * 在原图分辨率上统一识别平滑线性渐变（<linearGradient>）与径向渐变（<radialGradient>）：
 * - Pass 1：合并跨界连续且符合 1D 线性平面的相邻渐变色带，识别线性渐变；
 * - Pass 2：对未被线性渐变占用的剩余同心/柔光平滑色带按跨界连续度聚簇，运行闭式二次圆心 + 阻尼 Gauss-Newton 拟合径向渐变，
 *   并与平涂、线性模型严格竞争，彻底防止平涂图或线性渐变误触发。
 */
function detectAndFitGradients(seg, srcRgba, srcW, srcH) {
  const scale = Math.max(1, seg.scale || 1);
  const segW = seg.width, segH = seg.height;
  const nSrc = srcW * srcH;
  const srcLabels = new Uint16Array(nSrc);
  const half = scale >> 1;

  for (let y = 0; y < srcH; y++) {
    const sy = Math.min(segH - 1, y * scale + half);
    const sRow = sy * segW;
    const oRow = y * srcW;
    for (let x = 0; x < srcW; x++) {
      const sx = Math.min(segW - 1, x * scale + half);
      srcLabels[oRow + x] = seg.labels[sRow + sx];
    }
  }

  // 1. 原图分辨率 4-连通分量提取
  const comp = new Int32Array(nSrc).fill(-1);
  const stack = new Int32Array(nSrc);
  const compLabel = [];
  const compArea = [];
  for (let s = 0; s < nSrc; s++) {
    if (comp[s] !== -1) continue;
    const lbl = srcLabels[s];
    const cid = compLabel.length;
    compLabel.push(lbl);
    let sp = 0, cnt = 0;
    comp[s] = cid;
    stack[sp++] = s;
    while (sp > 0) {
      const i = stack[--sp];
      cnt++;
      const x = i % srcW, y = (i - x) / srcW;
      if (x > 0 && comp[i - 1] === -1 && srcLabels[i - 1] === lbl) { comp[i - 1] = cid; stack[sp++] = i - 1; }
      if (x + 1 < srcW && comp[i + 1] === -1 && srcLabels[i + 1] === lbl) { comp[i + 1] = cid; stack[sp++] = i + 1; }
      if (y > 0 && comp[i - srcW] === -1 && srcLabels[i - srcW] === lbl) { comp[i - srcW] = cid; stack[sp++] = i - srcW; }
      if (y + 1 < srcH && comp[i + srcW] === -1 && srcLabels[i + srcW] === lbl) { comp[i + srcW] = cid; stack[sp++] = i + srcW; }
    }
    compArea.push(cnt);
  }

  const numC = compLabel.length;
  const stats = Array.from({ length: numC }, () => makeGradStats());
  // 统计所有非透明区域的内点充分统计量（避开 1px 异色边界以防抗锯齿伪造斜率）以及跨界原图色跃变
  const edges = new Map(); // key = min*numC + max -> { a, b, len, jumpSum }
  const addEdge = (a, b, p1, p2) => {
    if (a === b) return;
    const lo = a < b ? a : b, hi = a < b ? b : a;
    if (seg.palette[compLabel[lo]].transparent || seg.palette[compLabel[hi]].transparent) return;
    if (compArea[lo] < 36 || compArea[hi] < 36) return;
    const i1 = p1 * 4, i2 = p2 * 4;
    if (srcRgba[i1 + 3] < 200 || srcRgba[i2 + 3] < 200) return;
    const jump = Math.hypot(
      srcRgba[i1] - srcRgba[i2],
      srcRgba[i1 + 1] - srcRgba[i2 + 1],
      srcRgba[i1 + 2] - srcRgba[i2 + 2]
    );
    const key = lo * numC + hi;
    let e = edges.get(key);
    if (!e) { e = { a: lo, b: hi, len: 0, jumpSum: 0 }; edges.set(key, e); }
    e.len++;
    e.jumpSum += jump;
  };

  for (let y = 0; y < srcH; y++) {
    const row = y * srcW;
    for (let x = 0; x < srcW; x++) {
      const p = row + x;
      const c = comp[p];
      if (seg.palette[compLabel[c]].transparent) continue;
      if (x + 1 < srcW && comp[p + 1] !== c) addEdge(c, comp[p + 1], p, p + 1);
      if (y + 1 < srcH && comp[p + srcW] !== c) addEdge(c, comp[p + srcW], p, p + srcW);
      if (compArea[c] < 36) continue;
      const qi = p * 4;
      if (srcRgba[qi + 3] < 220) continue;
      // 仅采样 4-邻域同属本区域的内点，避免外轮廓抗锯齿渗色污染梯度回归
      const isInner = (x > 0 && comp[p - 1] === c) && (x + 1 < srcW && comp[p + 1] === c) &&
                      (y > 0 && comp[p - srcW] === c) && (y + 1 < srcH && comp[p + srcW] === c);
      if (isInner) {
        addGradPixel(stats[c], x + 0.5, y + 0.5, srcRgba[qi], srcRgba[qi + 1], srcRgba[qi + 2]);
      }
    }
  }

  // 2. 并查集 RAG 归并：
  //    Pass 0：先对无阶跃平滑跨界连通群做「整体线性 vs 整体径向」模型竞争，
  //            避免径向聚光灯/光泽球的外环被 Pass 1 单独拆成线性渐变；
  //    Pass 1：对其余未占用分量做逐对线性渐变带归并；
  //    Pass 2：检验剩余独立大区的线性 / 径向渐变。
  const parent = new Int32Array(numC);
  for (let i = 0; i < numC; i++) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const mergedFlag = new Uint8Array(numC);
  const rootGrad = new Map();
  const rootRadial = new Map();
  const radialMembers = new Map();
  const claimed = new Uint8Array(numC);

  const acceptRadial = (rf, isMultiRing) => {
    if (!rf) return false;
    const minR2 = isMultiRing ? 0.85 : 0.88;
    const maxRmse = isMultiRing ? 6.2 : 4.8;
    const minDE = isMultiRing ? 9.5 : 11.5;
    if (rf.radR2 < minR2 || rf.radRmse > maxRmse || rf.spanDE < minDE) return false;
    if (rf.radRmse > rf.flatRmse * 0.65) return false;
    if (rf.radRmse > rf.linRmse * 0.78) return false;
    return true;
  };

  // Pass 0：按跨界原图色跃变连续（<= 10.0 RGB）构建无阶跃平滑群，整体竞争线性 vs 径向
  const smParent = new Int32Array(numC);
  for (let i = 0; i < numC; i++) smParent[i] = i;
  const smFind = (x) => { while (smParent[x] !== x) { smParent[x] = smParent[smParent[x]]; x = smParent[x]; } return x; };
  for (const e of edges.values()) {
    if (e.len < 10 || (e.jumpSum / e.len) > 10.0) continue;
    const sa = stats[e.a], sb = stats[e.b];
    if (sa.n < 20 || sb.n < 20) continue;
    const la = rgbToLab(sa.sr / sa.n, sa.sg / sa.n, sa.sb / sa.n);
    const lb = rgbToLab(sb.sr / sb.n, sb.sg / sb.n, sb.sb / sb.n);
    const pairDE = Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
    if (pairDE < 2.5 || pairDE > 75) continue;
    const ra = smFind(e.a), rb = smFind(e.b);
    if (ra !== rb) smParent[rb] = ra;
  }

  const smClusters = new Map();
  for (let i = 0; i < numC; i++) {
    if (seg.palette[compLabel[i]].transparent) continue;
    const sr = smFind(i);
    let cl = smClusters.get(sr);
    if (!cl) { cl = { comps: new Set(), area: 0, linSt: makeGradStats() }; smClusters.set(sr, cl); }
    cl.comps.add(i);
    cl.area += compArea[i];
    if (stats[i].n > 0) cl.linSt = combineGradStats(cl.linSt, stats[i]);
  }

  for (const [sr, cl] of smClusters.entries()) {
    if (cl.comps.size < 2 || cl.area < 140) continue;
    const linFit = solveLinearGradientFit(cl.linSt);
    const linOk = !!(linFit && linFit.r2 >= 0.87 && linFit.gradRmse <= 5.5 && linFit.rank2Ratio <= 0.16 && linFit.spanDE >= 8.0 && linFit.gradRmse <= linFit.flatRmse * 0.68);
    if (linOk) {
      for (const cid of cl.comps) { parent[cid] = sr; claimed[cid] = 1; }
      stats[sr] = cl.linSt;
      mergedFlag[sr] = 1;
      rootGrad.set(sr, linFit);
      continue;
    }
    const samples = sampleComponentsInterior(comp, cl.comps, srcRgba, srcW, srcH, cl.area);
    const rf = solveRadialGradientFit(samples, cl.linSt);
    if (acceptRadial(rf, true)) {
      for (const cid of cl.comps) { parent[cid] = sr; claimed[cid] = 1; }
      rootRadial.set(sr, rf);
      radialMembers.set(sr, cl.comps);
    }
  }

  // Pass 1：对未整体归并的剩余分量，按跨界连续性逐对做线性渐变带 RAG 归并
  const edgeList = Array.from(edges.values())
    .filter(e => !claimed[e.a] && !claimed[e.b] && e.len >= 12 && (e.jumpSum / e.len) <= 9.5)
    .sort((a, b) => (a.jumpSum / a.len) - (b.jumpSum / b.len));

  for (let round = 0; round < 3; round++) {
    let anyMerged = false;
    for (const e of edgeList) {
      const ra = find(e.a), rb = find(e.b);
      if (ra === rb) continue;
      const sa = stats[ra], sb = stats[rb];
      if (sa.n < 28 || sb.n < 28) continue;

      const la = rgbToLab(sa.sr / sa.n, sa.sg / sa.n, sa.sb / sa.n);
      const lb = rgbToLab(sb.sr / sb.n, sb.sg / sb.n, sb.sb / sb.n);
      const pairDE = Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
      if (pairDE < 3.5 || pairDE > 42) continue;

      const comb = combineGradStats(sa, sb);
      const fit = solveLinearGradientFit(comb);
      if (!fit) continue;
      if (fit.r2 >= 0.87 && fit.gradRmse <= 5.5 && fit.rank2Ratio <= 0.16 && fit.flatRmse > fit.gradRmse * 1.45) {
        parent[rb] = ra;
        stats[ra] = comb;
        mergedFlag[ra] = 1;
        anyMerged = true;
      }
    }
    if (!anyMerged) break;
  }

  // Pass 2：检查剩余合并区及独立大区（线性优先，其次单区径向）
  for (let i = 0; i < numC; i++) {
    if (claimed[i] || find(i) !== i) continue;
    if (seg.palette[compLabel[i]].transparent) continue;
    const st = stats[i];
    if (st.n < 96) continue;
    const fit = solveLinearGradientFit(st);
    const minR2 = mergedFlag[i] ? 0.85 : 0.88;
    const maxRmse = mergedFlag[i] ? 5.8 : 4.8;
    const minDE = mergedFlag[i] ? 8.0 : 10.5;
    if (fit && fit.r2 >= minR2 && fit.gradRmse <= maxRmse && fit.rank2Ratio <= 0.16 && fit.spanDE >= minDE && fit.gradRmse <= fit.flatRmse * 0.68) {
      rootGrad.set(i, fit);
      continue;
    }
    if (!mergedFlag[i] && compArea[i] >= 180) {
      const fRmse = Math.sqrt(
        (Math.max(0, st.sr2 - (st.sr * st.sr) / st.n) +
         Math.max(0, st.sg2 - (st.sg * st.sg) / st.n) +
         Math.max(0, st.sb2 - (st.sb * st.sb) / st.n)) / (3 * st.n)
      );
      if (fRmse >= 5.0) {
        const singleSet = new Set([i]);
        const samples = sampleComponentsInterior(comp, singleSet, srcRgba, srcW, srcH, compArea[i]);
        const rf = solveRadialGradientFit(samples, st);
        if (acceptRadial(rf, false)) {
          rootRadial.set(i, rf);
          radialMembers.set(i, singleSet);
        }
      }
    }
  }

  if (rootGrad.size === 0 && rootRadial.size === 0) return { total: 0, linear: 0, radial: 0 };

  // 4. 按实际区域像素精确计算线性渐变 [tMin, tMax] 与径向渐变全区域半径 R
  const tBounds = new Map();
  for (const r of rootGrad.keys()) tBounds.set(r, { tMin: Infinity, tMax: -Infinity });
  const rBounds = new Map();
  for (const r of rootRadial.keys()) rBounds.set(r, { dMax: 0 });

  for (let y = 0; y < srcH; y++) {
    const row = y * srcW;
    for (let x = 0; x < srcW; x++) {
      const r = find(comp[row + x]);
      const fit = rootGrad.get(r);
      if (fit) {
        const t = (x + 0.5) * fit.ux + (y + 0.5) * fit.uy;
        const tb = tBounds.get(r);
        if (t < tb.tMin) tb.tMin = t;
        if (t > tb.tMax) tb.tMax = t;
        continue;
      }
      const rf = rootRadial.get(r);
      if (rf) {
        const d = Math.hypot((x + 0.5) - rf.cx, (y + 0.5) - rf.cy);
        const rb = rBounds.get(r);
        if (d > rb.dMax) rb.dMax = d;
      }
    }
  }

  // 为每个渐变区（线性 / 径向）在 seg.palette 中分配独立 label，并写回超采样 seg.labels
  const rootNewLabel = new Map();
  let linearCount = 0;
  let radialCount = 0;
  for (const [r, fit] of rootGrad.entries()) {
    const tb = tBounds.get(r);
    if (!tb || tb.tMax - tb.tMin < 8) continue;
    const x1 = tb.tMin * fit.ux - fit.vMean * fit.uy;
    const y1 = tb.tMin * fit.uy + fit.vMean * fit.ux;
    const x2 = tb.tMax * fit.ux - fit.vMean * fit.uy;
    const y2 = tb.tMax * fit.uy + fit.vMean * fit.ux;
    const evalRgb = (px, py) => [
      Math.max(0, Math.min(255, Math.round(fit.R.dx * px + fit.R.dy * py + fit.R.c0))),
      Math.max(0, Math.min(255, Math.round(fit.G.dx * px + fit.G.dy * py + fit.G.c0))),
      Math.max(0, Math.min(255, Math.round(fit.B.dx * px + fit.B.dy * py + fit.B.c0)))
    ];
    const stop0 = evalRgb(x1, y1);
    const stop1 = evalRgb(x2, y2);
    const midRgb = evalRgb(0.5 * (x1 + x2), 0.5 * (y1 + y2));
    const newLbl = seg.palette.length;
    seg.palette.push({
      rgb: midRgb,
      transparent: false,
      sourceAlpha: false,
      alpha: 255,
      gradient: {
        type: 'linear',
        x1, y1, x2, y2,
        stops: [{ offset: 0, rgb: stop0 }, { offset: 1, rgb: stop1 }],
        plane: { R: fit.R, G: fit.G, B: fit.B }
      }
    });
    rootNewLabel.set(r, newLbl);
    linearCount++;
  }

  for (const [r, rf] of rootRadial.entries()) {
    const rb = rBounds.get(r);
    const fullR = Math.max(rf.r, rb ? rb.dMax : rf.r);
    if (fullR < 10) continue;
    // 用全区域精确半径微调终版色标，保证边缘外延零色差
    let finalStops = rf.stops;
    if (fullR > rf.r * 1.03) {
      const comps = radialMembers.get(r);
      let area = 0;
      for (const cid of comps) area += compArea[cid];
      const samp = sampleComponentsInterior(comp, comps, srcRgba, srcW, srcH, area, 2000);
      if (rf.stops.length === 3) {
        const f3 = evalRadialStops3(samp.xs, samp.ys, samp.rs, samp.gs, samp.bs, samp.count, rf.cx, rf.cy, fullR);
        if (f3) finalStops = f3.stops;
      } else {
        const f2 = evalRadialLinear2(samp.xs, samp.ys, samp.rs, samp.gs, samp.bs, samp.count, rf.cx, rf.cy);
        if (f2) {
          const clamp255 = v => Math.max(0, Math.min(255, Math.round(v)));
          finalStops = [
            { offset: 0, rgb: [clamp255(f2.fR.a0), clamp255(f2.fG.a0), clamp255(f2.fB.a0)] },
            { offset: 1, rgb: [clamp255(f2.fR.a0 + f2.fR.b1 * fullR), clamp255(f2.fG.a0 + f2.fG.b1 * fullR), clamp255(f2.fB.a0 + f2.fB.b1 * fullR)] }
          ];
        }
      }
    }
    const midStop = finalStops.length === 3
      ? finalStops[1].rgb
      : [
          Math.round(0.5 * (finalStops[0].rgb[0] + finalStops[1].rgb[0])),
          Math.round(0.5 * (finalStops[0].rgb[1] + finalStops[1].rgb[1])),
          Math.round(0.5 * (finalStops[0].rgb[2] + finalStops[1].rgb[2]))
        ];
    const newLbl = seg.palette.length;
    seg.palette.push({
      rgb: midStop,
      transparent: false,
      sourceAlpha: false,
      alpha: 255,
      gradient: {
        type: 'radial',
        cx: rf.cx, cy: rf.cy, r: fullR,
        stops: finalStops
      }
    });
    rootNewLabel.set(r, newLbl);
    radialCount++;
  }

  const gradCount = linearCount + radialCount;
  if (gradCount === 0) return { total: 0, linear: 0, radial: 0 };

  // 收集每个合并渐变组涵盖的原始标签集合，确保超采样像素级内缝被完整重写（零碎条）
  const rootLabelSet = new Map();
  for (let i = 0; i < numC; i++) {
    const r = find(i);
    if (!rootNewLabel.has(r)) continue;
    let s = rootLabelSet.get(r);
    if (!s) { s = new Set(); rootLabelSet.set(r, s); }
    s.add(compLabel[i]);
  }

  for (let sy = 0; sy < segH; sy++) {
    const oy = Math.min(srcH - 1, (sy / scale) | 0);
    const oRow = oy * srcW;
    const sRow = sy * segW;
    for (let sx = 0; sx < segW; sx++) {
      const ox = Math.min(srcW - 1, (sx / scale) | 0);
      const curLbl = seg.labels[sRow + sx];
      if (seg.palette[curLbl].transparent) continue;

      let r = find(comp[oRow + ox]);
      let nl = rootNewLabel.get(r);
      if (nl !== undefined && rootLabelSet.get(r).has(curLbl)) {
        seg.labels[sRow + sx] = nl;
        continue;
      }
      // 子像素位于原图像素交界带时，检查 4-邻域是否隶属同源渐变带，彻底清除合并带 1px 碎条
      const nbs = [
        ox > 0 ? oRow + ox - 1 : -1,
        ox + 1 < srcW ? oRow + ox + 1 : -1,
        oy > 0 ? oRow - srcW + ox : -1,
        oy + 1 < srcH ? oRow + srcW + ox : -1
      ];
      for (let k = 0; k < 4; k++) {
        const np = nbs[k];
        if (np < 0) continue;
        const nr = find(comp[np]);
        const nnl = rootNewLabel.get(nr);
        if (nnl !== undefined && rootLabelSet.get(nr).has(curLbl)) {
          seg.labels[sRow + sx] = nnl;
          break;
        }
      }
    }
  }
  compactPalette(seg);
  return { total: gradCount, linear: linearCount, radial: radialCount };
}

/* ==================== 5. 交汇点切分共享边界图（BoundaryGraph） ==================== */

// 方向编码：0=E(+1,0), 1=W(-1,0), 2=S(0,+1), 3=N(0,-1)
const DIR_DX = [1, -1, 0, 0];
const DIR_DY = [0, 0, 1, -1];
const DIR_LEFT = [3, 2, 0, 1]; // y 向下坐标系左转：E->N, W->S, S->E, N->W
const DIR_BACK = [1, 0, 3, 2];

function dirFromDelta(dx, dy) {
  if (dx === 1) return 0;
  if (dx === -1) return 1;
  if (dy === 1) return 2;
  return 3;
}

export function buildBoundaryGraph(seg) {
  const w = seg.width;
  const h = seg.height;
  const n = w * h;
  const lab = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const l = seg.labels[i];
    lab[i] = seg.palette[l].transparent ? OUTSIDE : l;
  }

  const px = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? OUTSIDE : lab[y * w + x]);

  const sides = (x, y, d) => {
    if (d === 0) return [px(x, y - 1), px(x, y)];         // E
    if (d === 1) return [px(x - 1, y), px(x - 1, y - 1)]; // W
    if (d === 2) return [px(x, y), px(x - 1, y)];         // S
    return [px(x - 1, y - 1), px(x, y - 1)];              // N
  };

  const isEdge = (x, y, d) => {
    const nx = x + DIR_DX[d], ny = y + DIR_DY[d];
    if (nx < 0 || ny < 0 || nx > w || ny > h) return false;
    const s = sides(x, y, d);
    return s[0] !== s[1];
  };

  const hCount = w * (h + 1);
  const edgeId = (x, y, d) => {
    if (d === 0) return y * w + x;
    if (d === 1) return y * w + x - 1;
    if (d === 2) return hCount + y * (w + 1) + x;
    return hCount + (y - 1) * (w + 1) + x;
  };

  const degree = (x, y) => {
    let c = 0;
    if (isEdge(x, y, 0)) c++;
    if (isEdge(x, y, 1)) c++;
    if (isEdge(x, y, 2)) c++;
    if (isEdge(x, y, 3)) c++;
    return c;
  };

  const visited = new Uint8Array(hCount + (w + 1) * h);
  const chains = [];

  const walk = (sx, sy, d0, stopAtStart) => {
    const [left, right] = sides(sx, sy, d0);
    const xs = [sx];
    const ys = [sy];
    let x = sx, y = sy, d = d0;
    for (;;) {
      visited[edgeId(x, y, d)] = 1;
      x += DIR_DX[d];
      y += DIR_DY[d];
      if (stopAtStart && x === sx && y === sy) {
        return { xs, ys, left, right, closed: true };
      }
      xs.push(x);
      ys.push(y);
      if (degree(x, y) > 2) {
        return { xs, ys, left, right, closed: false };
      }
      const back = DIR_BACK[d];
      let next = -1;
      for (let nd = 0; nd < 4; nd++) {
        if (nd !== back && isEdge(x, y, nd)) { next = nd; break; }
      }
      if (next < 0) {
        return { xs, ys, left, right, closed: false };
      }
      d = next;
    }
  };

  // 先从所有交汇点（degree > 2）出发提取开放链
  for (let y = 0; y <= h; y++) {
    for (let x = 0; x <= w; x++) {
      if (degree(x, y) <= 2) continue;
      for (let d = 0; d < 4; d++) {
        if (isEdge(x, y, d) && !visited[edgeId(x, y, d)]) {
          chains.push(walk(x, y, d, false));
        }
      }
    }
  }
  // 剩余未访问边为无交汇点的闭合孤岛环
  for (let y = 0; y <= h; y++) {
    for (let x = 0; x <= w; x++) {
      if (isEdge(x, y, 0) && !visited[edgeId(x, y, 0)]) chains.push(walk(x, y, 0, true));
      if (isEdge(x, y, 2) && !visited[edgeId(x, y, 2)]) chains.push(walk(x, y, 2, true));
    }
  }

  return { width: w, height: h, chains };
}

/* ==================== 6. Diebel 50% 等值线亚像素反解（Snapper） ==================== */

function createSnapper(seg, srcRgba, srcW, srcH, strippedBgRgb = null) {
  const scale = Math.max(1, seg.scale || 1);
  const m = seg.palette.length;
  const sumR = new Float64Array(m);
  const sumG = new Float64Array(m);
  const sumB = new Float64Array(m);
  const sumN = new Float64Array(m);

  for (let y = 0; y < seg.height; y++) {
    const sy = Math.min(srcH - 1, (y / scale) | 0);
    const sRow = sy * srcW;
    const row = y * seg.width;
    for (let x = 0; x < seg.width; x++) {
      const l = seg.labels[row + x];
      const sx = Math.min(srcW - 1, (x / scale) | 0);
      const si = (sRow + sx) * 4;
      if (srcRgba[si + 3] >= 128) {
        sumR[l] += srcRgba[si];
        sumG[l] += srcRgba[si + 1];
        sumB[l] += srcRgba[si + 2];
        sumN[l]++;
      }
    }
  }

  const means = new Array(m);
  for (let i = 0; i < m; i++) {
    if (sumN[i] > 0) {
      means[i] = [sumR[i] / sumN[i], sumG[i] / sumN[i], sumB[i] / sumN[i]];
    } else {
      const c = seg.palette[i].rgb;
      means[i] = [c[0], c[1], c[2]];
    }
  }

  const segW = seg.width;
  const segH = seg.height;

  const sampleBilinear = (x, y, out) => {
    const fx = x - 0.5, fy = y - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const tx = fx - x0, ty = fy - y0;
    const cx0 = x0 < 0 ? 0 : x0 >= srcW ? srcW - 1 : x0;
    const cx1 = x0 + 1 < 0 ? 0 : x0 + 1 >= srcW ? srcW - 1 : x0 + 1;
    const cy0 = y0 < 0 ? 0 : y0 >= srcH ? srcH - 1 : y0;
    const cy1 = y0 + 1 < 0 ? 0 : y0 + 1 >= srcH ? srcH - 1 : y0 + 1;
    const i00 = (cy0 * srcW + cx0) * 4;
    const i10 = (cy0 * srcW + cx1) * 4;
    const i01 = (cy1 * srcW + cx0) * 4;
    const i11 = (cy1 * srcW + cx1) * 4;
    const otx = 1 - tx, oty = 1 - ty;
    for (let k = 0; k < 4; k++) {
      const top = srcRgba[i00 + k] * otx + srcRgba[i10 + k] * tx;
      const bot = srcRgba[i01 + k] * otx + srcRgba[i11 + k] * tx;
      out[k] = top * oty + bot * ty;
    }
  };

  const tmp = new Float64Array(4);

  return {
    snap(chain, pts, keep) {
      const L = chain.left, R = chain.right;
      if (L === OUTSIDE && R === OUTSIDE) return;

      let isAlpha = false;
      let leftTrans = false;
      let a0 = 0, a1 = 0, a2 = 0, d0 = 0, d1 = 0, d2 = 0, invLen2 = 0;

      if (L === OUTSIDE || R === OUTSIDE) {
        let allBorder = true;
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          if (p.x > 0 && p.y > 0 && p.x < segW && p.y < segH) { allBorder = false; break; }
        }
        if (allBorder) return;
        if (strippedBgRgb) {
          // 剥离的纯白外部背景在原图上是不透明色，仍按颜色混合场做精确 50% 亚像素反解
          const ca = L === OUTSIDE ? strippedBgRgb : means[L];
          const cb = R === OUTSIDE ? strippedBgRgb : means[R];
          a0 = ca[0]; a1 = ca[1]; a2 = ca[2];
          d0 = cb[0] - a0; d1 = cb[1] - a1; d2 = cb[2] - a2;
          const len2 = d0 * d0 + d1 * d1 + d2 * d2;
          if (len2 < 30 * 30) return;
          invLen2 = 1 / len2;
        } else {
          isAlpha = true;
          leftTrans = (L === OUTSIDE);
        }
      } else {
        const ca = means[L], cb = means[R];
        a0 = ca[0]; a1 = ca[1]; a2 = ca[2];
        d0 = cb[0] - a0; d1 = cb[1] - a1; d2 = cb[2] - a2;
        const len2 = d0 * d0 + d1 * d1 + d2 * d2;
        if (len2 < 30 * 30) return;
        invLen2 = 1 / len2;
      }

      const gradL = L !== OUTSIDE && seg.palette[L] && seg.palette[L].gradient ? seg.palette[L].gradient : null;
      const gradR = R !== OUTSIDE && seg.palette[R] && seg.palette[R].gradient ? seg.palette[R].gradient : null;
      const hasGradSide = !isAlpha && (gradL || gradR);
      const evalGrad = (gr, qx, qy) => {
        if (gr.type === 'radial') {
          let t = Math.hypot(qx - gr.cx, qy - gr.cy) / Math.max(1e-6, gr.r);
          if (t > 1) t = 1;
          const st = gr.stops;
          if (st.length === 3) {
            const tm = st[1].offset || 0.5;
            if (t <= tm) {
              const f = t / Math.max(1e-6, tm), o = 1 - f;
              return [st[0].rgb[0] * o + st[1].rgb[0] * f, st[0].rgb[1] * o + st[1].rgb[1] * f, st[0].rgb[2] * o + st[1].rgb[2] * f];
            }
            const f = (t - tm) / Math.max(1e-6, 1 - tm), o = 1 - f;
            return [st[1].rgb[0] * o + st[2].rgb[0] * f, st[1].rgb[1] * o + st[2].rgb[1] * f, st[1].rgb[2] * o + st[2].rgb[2] * f];
          }
          const o = 1 - t;
          return [st[0].rgb[0] * o + st[1].rgb[0] * t, st[0].rgb[1] * o + st[1].rgb[1] * t, st[0].rgb[2] * o + st[1].rgb[2] * t];
        }
        const pl = gr.plane;
        return [
          Math.max(0, Math.min(255, pl.R.dx * qx + pl.R.dy * qy + pl.R.c0)),
          Math.max(0, Math.min(255, pl.G.dx * qx + pl.G.dy * qy + pl.G.c0)),
          Math.max(0, Math.min(255, pl.B.dx * qx + pl.B.dy * qy + pl.B.c0))
        ];
      };
      const baseA = L === OUTSIDE ? strippedBgRgb : means[L];
      const baseB = R === OUTSIDE ? strippedBgRgb : means[R];

      const evalF = (qx, qy) => {
        sampleBilinear(qx, qy, tmp);
        if (isAlpha) {
          const al = tmp[3] / 255;
          return leftTrans ? al : 1 - al;
        }
        if (hasGradSide) {
          const ca = gradL ? evalGrad(gradL, qx, qy) : baseA;
          const cb = gradR ? evalGrad(gradR, qx, qy) : baseB;
          const dd0 = cb[0] - ca[0], dd1 = cb[1] - ca[1], dd2 = cb[2] - ca[2];
          const l2 = dd0 * dd0 + dd1 * dd1 + dd2 * dd2;
          if (l2 < 100) return 0.5;
          const t = ((tmp[0] - ca[0]) * dd0 + (tmp[1] - ca[1]) * dd1 + (tmp[2] - ca[2]) * dd2) / l2;
          return t < -0.5 ? -0.5 : t > 1.5 ? 1.5 : t;
        }
        const t = ((tmp[0] - a0) * d0 + (tmp[1] - a1) * d1 + (tmp[2] - a2) * d2) * invLen2;
        return t < -0.5 ? -0.5 : t > 1.5 ? 1.5 : t;
      };

      const n = pts.length;
      const first = chain.closed ? 0 : 1;
      const last = chain.closed ? n : Math.max(0, n - 1);
      const h = 0.35;
      const inv2h = 1 / (2 * h);
      const invScale = 1 / scale;

      for (let i = first; i < last; i++) {
        if (keep[i]) continue;
        const sx = pts[i].x * invScale;
        const sy = pts[i].y * invScale;
        let qx = sx, qy = sy;
        let ok = false;
        for (let it = 0; it < 4; it++) {
          const v = evalF(qx, qy);
          const gx = (evalF(qx + h, qy) - evalF(qx - h, qy)) * inv2h;
          const gy = (evalF(qx, qy + h) - evalF(qx, qy - h)) * inv2h;
          const g2 = gx * gx + gy * gy;
          if (g2 < 0.15 * 0.15) break;
          const mul = (0.5 - v) / g2;
          let stepX = gx * mul, stepY = gy * mul;
          const sl = Math.hypot(stepX, stepY);
          if (sl > 0.5) {
            const sc = 0.5 / sl;
            stepX *= sc; stepY *= sc;
          }
          qx += stepX; qy += stepY;
          ok = true;
          if (sl < 0.01) break;
        }
        if (ok && Math.hypot(qx - sx, qy - sy) <= 1.0) {
          pts[i] = { x: qx * scale, y: qy * scale };
        }
      }
    }
  };
}

/* ==================== 7. 角点检测/锐化、Taubin 平滑、直线与 Schneider 贝塞尔拟合 ==================== */

const ptSub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const ptAdd = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
const ptScale = (a, s) => ({ x: a.x * s, y: a.y * s });
const ptDot = (a, b) => a.x * b.x + a.y * b.y;
const ptLen = (a) => Math.hypot(a.x, a.y);
const ptDist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const ptNorm = (a) => {
  const l = Math.hypot(a.x, a.y);
  return l < 1e-12 ? a : { x: a.x / l, y: a.y / l };
};

function bezierAt(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const u2 = u * u, t2 = t * t;
  const b0 = u2 * u, b1 = 3 * u2 * t, b2 = 3 * u * t2, b3 = t2 * t;
  return {
    x: p0.x * b0 + p1.x * b1 + p2.x * b2 + p3.x * b3,
    y: p0.y * b0 + p1.y * b1 + p2.y * b2 + p3.y * b3
  };
}

function fitLine(pts) {
  const n = pts.length;
  if (n < 2) return null;
  let cx = 0, cy = 0;
  for (let i = 0; i < n; i++) { cx += pts[i].x; cy += pts[i].y; }
  cx /= n; cy /= n;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = pts[i].x - cx, dy = pts[i].y - cy;
    sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const dir = { x: Math.cos(theta), y: Math.sin(theta) };
  const nx = -dir.y, ny = dir.x;
  let err2 = 0;
  for (let i = 0; i < n; i++) {
    const dist = (pts[i].x - cx) * nx + (pts[i].y - cy) * ny;
    err2 += dist * dist;
  }
  return { c: { x: cx, y: cy }, dir, rms: Math.sqrt(err2 / n) };
}

function lineIntersect(c1, d1, c2, d2) {
  const den = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(den) < 0.2) return null;
  const t = ((c2.x - c1.x) * d2.y - (c2.y - c1.y) * d2.x) / den;
  return { x: c1.x + d1.x * t, y: c1.y + d1.y * t };
}

const LOOSE_DEG = 15.0;

function detectCorners(pts, closed, maxAngleDeg, span) {
  const n = pts.length;
  if (maxAngleDeg <= 0) return [];
  if (!closed && n < 2 * span + 1) return [];
  const k = closed ? Math.max(1, Math.min(span, Math.floor(n / 4))) : span;
  const cosThr = Math.cos(Math.min(179, maxAngleDeg + LOOSE_DEG) * Math.PI / 180);

  const get = (i) => {
    if (closed) return pts[((i % n) + n) % n];
    return (i >= 0 && i < n) ? pts[i] : null;
  };

  const sharp = new Float64Array(n).fill(-Infinity);
  const kMin = Math.min(k, Math.max(2, Math.floor(k / 4)));
  for (let i = 0; i < n; i++) {
    let sum = 0, cnt = 0;
    const pi = pts[i];
    for (let kk = kMin; kk <= k; kk++) {
      const a = get(i - kk), b = get(i + kk);
      if (a && b) {
        const vax = a.x - pi.x, vay = a.y - pi.y;
        const vbx = b.x - pi.x, vby = b.y - pi.y;
        const la = Math.hypot(vax, vay), lb = Math.hypot(vbx, vby);
        if (la > 1e-9 && lb > 1e-9) {
          sum += (vax * vbx + vay * vby) / (la * lb);
          cnt++;
        }
      }
    }
    if (cnt > 0) sharp[i] = sum / cnt;
  }

  const out = [];
  const nmsR = Math.max(1, Math.floor(k / 2));
  for (let i = 0; i < n; i++) {
    if (!closed && (i < 2 || i + 2 >= n)) continue;
    if (sharp[i] < cosThr) continue;
    let isMax = true;
    for (let o = 1; o <= nmsR; o++) {
      const j1 = closed ? ((i - o) % n + n) % n : i - o;
      const j2 = closed ? ((i + o) % n + n) % n : i + o;
      if (j1 >= 0 && j1 < n && (sharp[j1] > sharp[i] || (sharp[j1] === sharp[i] && j1 < i))) { isMax = false; break; }
      if (j2 >= 0 && j2 < n && (sharp[j2] > sharp[i] || (sharp[j2] === sharp[i] && j2 < i))) { isMax = false; break; }
    }
    if (isMax) {
      const deg = Math.acos(Math.max(-1, Math.min(1, sharp[i]))) * 180 / Math.PI;
      out.push({ idx: i, deg });
    }
  }
  return out;
}

function cornerArms(raw, closed, corners, ciIdx, k) {
  const n = raw.length;
  const idx = (i) => closed ? ((i % n) + n) % n : (i >= 0 && i < n ? i : -1);
  const gap = (a, b) => closed ? Math.max(1, ((b - a) % n + n) % n) : Math.abs(b - a);
  const c = corners[ciIdx];
  const m = corners.length;
  const prevGap = (m > 1 && (closed || ciIdx > 0)) ? gap(corners[(ciIdx + m - 1) % m], c) : c + 1;
  const nextGap = (m > 1 && (closed || ciIdx + 1 < m)) ? gap(c, corners[(ciIdx + 1) % m]) : n - c;
  const near = Math.floor(k / 3) + 1;
  const far = Math.max(near + 1, Math.min(k, Math.floor(Math.min(prevGap, nextGap) / 2)));

  const arm = (dir, f) => {
    const arr = [];
    for (let o = near; o <= f; o++) {
      const j = idx(c + dir * o);
      if (j < 0) return null;
      arr.push(raw[j]);
    }
    return fitLine(arr);
  };

  const extTol = 0.25 * Math.max(1, k / 8);
  const extend = (dir, g) => {
    let best = arm(dir, far);
    if (!best) return null;
    const limit = Math.min(Math.floor(g / 2), 8 * k);
    let f = far * 2;
    while (best.rms <= 0.45 && f <= limit) {
      const cand = arm(dir, f);
      if (cand && cand.rms <= extTol) best = cand;
      else break;
      f *= 2;
    }
    return best;
  };

  const a = extend(-1, prevGap);
  const b = extend(1, nextGap);
  return (a && b) ? [a, b] : null;
}

function sharpenCorners(raw, closed, corners, k) {
  const n = raw.length;
  const pts = raw.map(p => ({ x: p.x, y: p.y }));
  const idx = (i) => closed ? ((i % n) + n) % n : (i >= 0 && i < n ? i : -1);
  const maxMove = Math.max(1.2, (k / 4) * 1.6);
  const near = Math.floor(k / 3) + 1;

  for (let ci = 0; ci < corners.length; ci++) {
    const c = corners[ci];
    const arms = cornerArms(raw, closed, corners, ci, k);
    if (!arms) continue;
    const [la, lb] = arms;
    if (la.rms > 0.45 || lb.rms > 0.45) continue;
    const x = lineIntersect(la.c, la.dir, lb.c, lb.dir);
    if (!x || ptDist(x, raw[c]) > maxMove) continue;
    pts[c] = x;
    for (let o = 1; o < near; o++) {
      const ja = idx(c - o);
      if (ja >= 0) {
        const v = ptSub(raw[ja], la.c);
        pts[ja] = ptAdd(la.c, ptScale(la.dir, ptDot(v, la.dir)));
      }
      const jb = idx(c + o);
      if (jb >= 0) {
        const v = ptSub(raw[jb], lb.c);
        pts[jb] = ptAdd(lb.c, ptScale(lb.dir, ptDot(v, lb.dir)));
      }
    }
  }
  return pts;
}

function taubinSmooth(pts, fixed, cyclic, passes) {
  const n = pts.length;
  if (n < 3 || passes <= 0) return;
  const m = cyclic ? n - 1 : n;
  // 小孔洞/短环防塌缩上限：防止极小闭环被多轮平滑挤扁
  const effPasses = cyclic
    ? Math.min(passes, Math.max(2, Math.floor(m / 6)))
    : Math.min(passes, Math.max(2, Math.floor(m / 4)));
  const sx = new Float64Array(n);
  const sy = new Float64Array(n);
  const factors = [0.5, -0.53];

  for (let pass = 0; pass < effPasses; pass++) {
    for (let fi = 0; fi < 2; fi++) {
      const f = factors[fi];
      for (let i = 0; i < n; i++) { sx[i] = pts[i].x; sy[i] = pts[i].y; }
      for (let i = 0; i < m; i++) {
        if (fixed[i]) continue;
        let pIdx, nIdx;
        if (cyclic) {
          pIdx = (i + m - 1) % m;
          nIdx = (i + 1) % m;
        } else {
          if (i === 0 || i === n - 1) continue;
          pIdx = i - 1;
          nIdx = i + 1;
        }
        const lx = 0.5 * (sx[pIdx] + sx[nIdx]) - sx[i];
        const ly = 0.5 * (sy[pIdx] + sy[nIdx]) - sy[i];
        pts[i] = { x: sx[i] + lx * f, y: sy[i] + ly * f };
      }
    }
  }
}

/**
 * Vector Magic 风格 L1 转角能量 + 死区 IRLS 链上精修（参考 03_VM算法参考.md）：
 * - L1 转角能量 √(2 - 2cosθ + ε) 能抚平长斜线波浪/锯齿而不会像纯 L2 那样把清晰弯折拉塌；
 * - 死区数据项在 deadZone 内允许自由熨平噪声，超出死区后以弹性拉回锚定亚像素原边界；
 * - 严格锁定 fixed（交汇点与锐角），在共享边界图上 100% 零白缝。
 */
function vmL1Smooth(pts, targets, fixed, cyclic, opts) {
  const n = pts.length;
  const m = cyclic ? n - 1 : n;
  const iters = opts.iters | 0;
  if (m < 4 || iters <= 0) return;

  const scale = opts.scale || 1;
  const wAngle = opts.wAngle ?? 0.38;
  const wPrior = opts.wPrior ?? 0.14;
  const wData = opts.wData ?? 1.4;
  const deadZone = (opts.deadZone ?? 0.42) * scale;
  const maxDrift = (opts.maxDrift ?? 0.85) * scale;
  const stepMax = 0.14 * scale;
  const eps = 0.001; // 对齐 VM 逆向常数 0x6FBDD8 = 0.001

  // 预计算固定初始边长（弧长归一化先验解析梯度一致）
  const edgeN = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const ni = cyclic ? (i + 1) % m : Math.min(m - 1, i + 1);
    const l = Math.hypot(pts[ni].x - pts[i].x, pts[ni].y - pts[i].y);
    edgeN[i] = l > 0.35 ? l : 0.35;
  }

  // 小闭环气压防塌缩（仅对极小闭合环生效，如眼白高光、指南针中心圆孔；对应 VM air_pressure）
  const useAir = cyclic && opts.airWeight > 0 && m < Math.round(14 * scale);
  let targetAbsArea = 0;
  if (useAir) {
    let a = 0;
    for (let i = 0; i < m; i++) {
      const ni = (i + 1) % m;
      a += targets[i].x * targets[ni].y - targets[i].y * targets[ni].x;
    }
    targetAbsArea = Math.abs(a) * 0.5;
  }

  const gx = new Float64Array(m);
  const gy = new Float64Array(m);
  const rx = new Float64Array(m);
  const ry = new Float64Array(m);

  for (let it = 0; it < iters; it++) {
    gx.fill(0);
    gy.fill(0);

    // 1. 弧长归一化二阶差分先验
    if (wPrior > 0) {
      const iStart = cyclic ? 0 : 1;
      const iEnd = cyclic ? m : m - 1;
      for (let i = iStart; i < iEnd; i++) {
        const prev = cyclic ? (i + m - 1) % m : i - 1;
        const next = cyclic ? (i + 1) % m : i + 1;
        const invN = 1 / edgeN[i];
        const invP = 1 / edgeN[prev];
        rx[i] = (pts[next].x - pts[i].x) * invN - (pts[i].x - pts[prev].x) * invP;
        ry[i] = (pts[next].y - pts[i].y) * invN - (pts[i].y - pts[prev].y) * invP;
      }
      for (let i = iStart; i < iEnd; i++) {
        const prev = cyclic ? (i + m - 1) % m : i - 1;
        const next = cyclic ? (i + 1) % m : i + 1;
        const invN = 1 / edgeN[i];
        const invP = 1 / edgeN[prev];
        const rxi = rx[i], ryi = ry[i];
        const c2 = 2 * wPrior;
        gx[prev] += c2 * rxi * invP;
        gy[prev] += c2 * ryi * invP;
        gx[i] -= c2 * rxi * (invN + invP);
        gy[i] -= c2 * ryi * (invN + invP);
        gx[next] += c2 * rxi * invN;
        gy[next] += c2 * ryi * invN;
      }
    }

    // 2. L1 转角能量 √(2 - 2cosθ + ε)
    if (wAngle > 0) {
      const iStart = cyclic ? 0 : 1;
      const iEnd = cyclic ? m : m - 1;
      for (let i = iStart; i < iEnd; i++) {
        if (fixed[i]) continue;
        const prev = cyclic ? (i + m - 1) % m : i - 1;
        const next = cyclic ? (i + 1) % m : i + 1;
        const ux = pts[i].x - pts[prev].x, uy = pts[i].y - pts[prev].y;
        const vx = pts[next].x - pts[i].x, vy = pts[next].y - pts[i].y;
        const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
        if (lu < 1e-6 || lv < 1e-6) continue;
        const uhx = ux / lu, uhy = uy / lu;
        const vhx = vx / lv, vhy = vy / lv;
        const cosT = Math.max(-1, Math.min(1, uhx * vhx + uhy * vhy));
        const denom = Math.sqrt(Math.max(0, 2 - 2 * cosT) + eps);
        const facU = -wAngle / (lu * denom);
        const facV = -wAngle / (lv * denom);
        const dux = facU * (vhx - cosT * uhx);
        const duy = facU * (vhy - cosT * uhy);
        const dvx = facV * (uhx - cosT * vhx);
        const dvy = facV * (uhy - cosT * vhy);
        gx[prev] -= dux; gy[prev] -= duy;
        gx[i] += dux - dvx; gy[i] += duy - dvy;
        gx[next] += dvx; gy[next] += dvy;
      }
    }

    // 3. 小闭环温和气压防塌缩（仅当当前面积小于目标面积时向外轻推，绝不反转或过冲）
    if (useAir && targetAbsArea > 1) {
      let curA = 0;
      for (let i = 0; i < m; i++) {
        const ni = (i + 1) % m;
        curA += pts[i].x * pts[ni].y - pts[i].y * pts[ni].x;
      }
      curA *= 0.5;
      const deficit = (targetAbsArea - Math.abs(curA)) / targetAbsArea;
      if (deficit > 0.02) {
        const sign = curA >= 0 ? 1 : -1;
        const kAir = -sign * opts.airWeight * Math.min(0.25, deficit) / Math.max(1, scale);
        for (let i = 0; i < m; i++) {
          if (fixed[i]) continue;
          const prev = (i + m - 1) % m;
          const next = (i + 1) % m;
          gx[i] += kAir * 0.5 * (pts[next].y - pts[prev].y);
          gy[i] += kAir * 0.5 * (pts[prev].x - pts[next].x);
        }
      }
    }

    // 4. 鲁棒死区数据项 + 严格有界稳定步进
    const lr = 0.08 * scale;
    for (let i = 0; i < m; i++) {
      if (fixed[i]) continue;
      const dx = pts[i].x - targets[i].x;
      const dy = pts[i].y - targets[i].y;
      const d = Math.hypot(dx, dy);
      if (d > deadZone) {
        const w = wData * 2 * (1 - deadZone / d);
        gx[i] += w * dx;
        gy[i] += w * dy;
      }
      let sx = -gx[i] * lr;
      let sy = -gy[i] * lr;
      const sl = Math.hypot(sx, sy);
      if (sl > stepMax) {
        const sc = stepMax / sl;
        sx *= sc; sy *= sc;
      }
      let nx = pts[i].x + sx;
      let ny = pts[i].y + sy;
      const tdx = nx - targets[i].x, tdy = ny - targets[i].y;
      const td = Math.hypot(tdx, tdy);
      if (td > maxDrift) {
        const sc = maxDrift / td;
        nx = targets[i].x + tdx * sc;
        ny = targets[i].y + tdy * sc;
      }
      pts[i] = { x: nx, y: ny };
    }
  }
  if (cyclic) pts[m] = { x: pts[0].x, y: pts[0].y };
}

function isStraight(d, tol) {
  const n = d.length;
  const a = d[0], b = d[n - 1];
  const abx = b.x - a.x, aby = b.y - a.y;
  const len = Math.hypot(abx, aby);
  if (len < 1e-9) return false;
  const inv = 1 / len;
  for (let i = 1; i < n - 1; i++) {
    const apx = d[i].x - a.x, apy = d[i].y - a.y;
    if (Math.abs(abx * apy - aby * apx) * inv > tol) return false;
  }
  return true;
}

function fitWithin(d, s, e, tol) {
  const sub = d.slice(s, e + 1);
  const line = fitLine(sub);
  if (!line) return null;
  const nx = -line.dir.y, ny = line.dir.x;
  for (let i = s; i <= e; i++) {
    const dist = Math.abs((d[i].x - line.c.x) * nx + (d[i].y - line.c.y) * ny);
    if (dist > tol) return null;
  }
  return line;
}

function sagitta(d, s, e, line) {
  const cnt = e - s + 1;
  if (cnt < 4) return 0;
  const nx = -line.dir.y, ny = line.dir.x;
  const S = [0, 0, 0, 0, 0];
  const T = [0, 0, 0];
  let lo = Infinity, hi = -Infinity;
  for (let i = s; i <= e; i++) {
    const qx = d[i].x - line.c.x, qy = d[i].y - line.c.y;
    const u = qx * line.dir.x + qy * line.dir.y;
    const v = qx * nx + qy * ny;
    if (u < lo) lo = u;
    if (u > hi) hi = u;
    let up = 1;
    for (let k = 0; k < 5; k++) {
      S[k] += up;
      if (k < 3) T[k] += up * v;
      up *= u;
    }
  }
  const det3 = (m) =>
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const det = det3([[S[4], S[3], S[2]], [S[3], S[2], S[1]], [S[2], S[1], S[0]]]);
  if (Math.abs(det) < 1e-12) return 0;
  const k2 = det3([[T[2], S[3], S[2]], [T[1], S[2], S[1]], [T[0], S[1], S[0]]]) / det;
  const half = (hi - lo) * 0.5;
  return Math.abs(k2 * half * half);
}

function trimRun(d, s0, e0, lt) {
  let s = s0, e = e0;
  const q = Math.floor((e - s) / 4);
  const midLine = fitLine(d.slice(s + q, e - q + 1));
  if (!midLine) return null;
  const nx = -midLine.dir.y, ny = midLine.dir.x;
  const thr = Math.max(0.15 * lt.tol, Math.min(0.5 * lt.tol, 3.0 * midLine.rms));
  while (s < e && Math.abs((d[s].x - midLine.c.x) * nx + (d[s].y - midLine.c.y) * ny) > thr) s++;
  while (e > s && Math.abs((d[e].x - midLine.c.x) * nx + (d[e].y - midLine.c.y) * ny) > thr) e--;
  if (ptDist(d[s], d[e]) < lt.minLen) return null;
  const line = fitLine(d.slice(s, e + 1));
  if (!line) return null;
  return sagitta(d, s, e, line) <= lt.sag ? { s, e, line } : null;
}

function sharpEnds(d, run, lt, reach, corners) {
  const len = ptDist(d[run.s], d[run.e]);
  const need = (24 * lt.tol) / Math.max(1e-6, len);
  const n = d.length;
  const turn = (from, step, out, isCorner) => {
    let j = from;
    while (j + step >= 0 && j + step < n && ptDist(d[j], d[from]) < len) j += step;
    if (isCorner && ptDist(d[j], d[from]) < len) return true;
    const ch = ptSub(d[j], d[from]);
    if (ptLen(ch) < lt.gap) return false;
    const dp = Math.max(-1, Math.min(1, ptDot(ptNorm(ch), out)));
    return Math.acos(dp) >= need;
  };
  let fwd = run.line.dir;
  if (ptDot(ptSub(d[run.e], d[run.s]), fwd) < 0) fwd = ptScale(fwd, -1);
  return (!reach[1] && turn(run.e, 1, fwd, corners[1])) || (!reach[0] && turn(run.s, -1, ptScale(fwd, -1), corners[0]));
}

function straightRuns(d, lt, corners) {
  const n = d.length;
  const longest = (i) => {
    let good = i + 1, step = 1;
    while (good + step < n && fitWithin(d, i, good + step, lt.tol)) {
      good += step;
      step *= 2;
    }
    let bad = Math.min(good + step, n);
    while (bad - good > 1) {
      const mid = (good + bad) >> 1;
      if (fitWithin(d, i, mid, lt.tol)) good = mid;
      else bad = mid;
    }
    return good;
  };
  const reaches = (r) => {
    const near = (a, b) => {
      const dist = ptDist(d[a], d[b]);
      return dist <= lt.gap || (dist < lt.minLen && isStraight(d.slice(Math.min(r.s, a), Math.max(r.e, b) + 1), lt.reach));
    };
    return [near(0, r.s), near(r.e, n - 1)];
  };

  const runs = [];
  let i = 0;
  while (i + 2 < n) {
    let run = trimRun(d, i, longest(i), lt);
    let from = i;
    while (run && run.s > from) {
      from = run.s;
      run = trimRun(d, from, longest(from), lt);
    }
    if (run) {
      const rc = reaches(run);
      if ((rc[0] && rc[1]) || sharpEnds(d, run, lt, rc, corners)) {
        i = Math.max(i + 1, run.e);
        runs.push(run);
        continue;
      }
    }
    i++;
  }

  let k = 1;
  while (k < runs.length) {
    const prev = runs[k - 1], cur = runs[k];
    if (ptDist(d[prev.e], d[cur.s]) <= lt.gap) {
      const joined = fitWithin(d, prev.s, cur.e, lt.tol);
      if (joined && sagitta(d, prev.s, cur.e, joined) <= lt.sag) {
        runs[k - 1] = { s: prev.s, e: cur.e, line: joined };
        runs.splice(k, 1);
        continue;
      }
    }
    k++;
  }
  if (runs.length) {
    if (reaches(runs[0])[0]) runs[0].s = 0;
    if (reaches(runs[runs.length - 1])[1]) runs[runs.length - 1].e = n - 1;
  }
  return runs;
}

function placeLines(pts, breaks, sharp, closed, closedSmooth, lt) {
  const m = pts.length;
  if (closedSmooth) {
    const found = straightRuns(pts, lt, [false, false]);
    let best = null;
    for (const r of found) {
      if (r.s > 0 && (!best || (r.e - r.s) > (best.e - best.s))) best = r;
    }
    if (best) {
      const rot = pts.slice(best.s, m - 1).concat(pts.slice(0, best.s));
      rot.push(rot[0]);
      pts.length = 0;
      for (const p of rot) pts.push(p);
    }
  }
  const runs = [];
  const lines = [];
  for (let bi = 0; bi + 1 < breaks.length; bi++) {
    const a = breaks[bi], b = breaks[bi + 1];
    if (b - a < 2) continue;
    const d = pts.slice(a, b + 1);
    let found;
    if (isStraight(d, lt.reach)) {
      const fl = fitLine(d);
      found = fl ? [{ s: 0, e: b - a, line: fl }] : [];
    } else {
      found = straightRuns(d, lt, [sharp[a], sharp[b]]);
    }
    for (const f of found) {
      const s = a + f.s, e = a + f.e;
      const { c, dir } = f.line;
      for (const idx of [s, e]) {
        const isEnd = (idx === a || idx === b) && !closedSmooth;
        if (isEnd && !sharp[idx]) continue;
        let other = null;
        if (runs.length && runs[runs.length - 1][1] === idx) other = lines[lines.length - 1];
        else if (closed && idx === m - 1 && runs.length && runs[0][0] === 0) other = lines[0];
        let q;
        if (other) {
          const ix = lineIntersect(other.c, other.dir, c, dir);
          q = (ix && ptDist(ix, pts[idx]) <= 2 * lt.gap) ? ix : pts[idx];
        } else if (isEnd) {
          continue;
        } else {
          q = ptAdd(c, ptScale(dir, ptDot(ptSub(pts[idx], c), dir)));
        }
        pts[idx] = q;
        if (closed && (idx === 0 || idx === m - 1)) { pts[0] = q; pts[m - 1] = q; }
      }
      runs.push([s, e]);
      lines.push(f.line);
    }
  }
  for (const [s, e] of runs) { breaks.push(s, e); }
  breaks.sort((a, b) => a - b);
  for (let i = breaks.length - 1; i > 0; i--) {
    if (breaks[i] === breaks[i - 1]) breaks.splice(i, 1);
  }
  return runs;
}

/**
 * 精确正圆与旋转椭圆图元检测（无角点闭合环：瞳孔、眼睛、圆钮、倾斜椭圆徽章，4 段精确三次贝塞尔零抖动）
 */
function tryFitCircleOrEllipse(pts, tol) {
  const m = pts.length - 1; // pts[m] === pts[0]
  if (m < 14) return null;

  // 按弧长加权求质心与协方差主轴，消除非均匀采样偏移
  let totalW = 0, cx = 0, cy = 0, area2 = 0;
  const wArr = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const prev = pts[(i + m - 1) % m], p = pts[i], next = pts[(i + 1) % m];
    const w = 0.5 * (ptDist(prev, p) + ptDist(p, next));
    wArr[i] = w;
    totalW += w;
    cx += p.x * w;
    cy += p.y * w;
    area2 += p.x * next.y - next.x * p.y;
  }
  if (totalW < 1e-6) return null;
  cx /= totalW; cy /= totalW;

  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < m; i++) {
    const dx = pts[i].x - cx, dy = pts[i].y - cy;
    const w = wArr[i];
    sxx += w * dx * dx;
    sxy += w * dx * dy;
    syy += w * dy * dy;
  }
  sxx /= totalW; sxy /= totalW; syy /= totalW;

  const trace = sxx + syy;
  const diff = sxx - syy;
  const disc = Math.sqrt(diff * diff + 4 * sxy * sxy);
  const lam1 = Math.max(1e-6, 0.5 * (trace + disc));
  const lam2 = Math.max(1e-6, 0.5 * (trace - disc));
  let theta = 0.5 * Math.atan2(2 * sxy, diff);
  let cosT = Math.cos(theta), sinT = Math.sin(theta);

  // 均匀采样椭圆的二阶矩为 a^2/2, b^2/2
  let a = Math.sqrt(2 * lam1);
  let b = Math.sqrt(2 * lam2);
  if (Math.min(a, b) < 2.5) return null;
  const ratio = Math.max(a, b) / Math.min(a, b);
  if (ratio > 3.8) return null;

  // 若极其接近正圆则直接按正圆精修（对称性最佳）
  if (ratio <= 1.045) {
    let rcx = cx, rcy = cy;
    for (let it = 0; it < 2; it++) {
      let meanR = 0;
      for (let i = 0; i < m; i++) meanR += Math.hypot(pts[i].x - rcx, pts[i].y - rcy);
      meanR /= m;
      if (meanR < 2.2) return null;
      let dxSum = 0, dySum = 0;
      for (let i = 0; i < m; i++) {
        const dx = pts[i].x - rcx, dy = pts[i].y - rcy;
        const r = Math.hypot(dx, dy) || 1e-9;
        dxSum += (dx / r) * (r - meanR);
        dySum += (dy / r) * (r - meanR);
      }
      rcx += dxSum / m;
      rcy += dySum / m;
    }
    let rSum = 0;
    for (let i = 0; i < m; i++) rSum += Math.hypot(pts[i].x - rcx, pts[i].y - rcy);
    const R = rSum / m;
    const maxErr = Math.max(0.28, tol * 0.62);
    let okCircle = R >= 2.5;
    if (okCircle) {
      for (let i = 0; i < m; i++) {
        if (Math.abs(Math.hypot(pts[i].x - rcx, pts[i].y - rcy) - R) > maxErr) { okCircle = false; break; }
      }
    }
    if (okCircle) {
      const k = R * KAPPA;
      const pE = { x: rcx + R, y: rcy };
      const pS = { x: rcx, y: rcy + R };
      const pW = { x: rcx - R, y: rcy };
      const pN = { x: rcx, y: rcy - R };
      if (area2 >= 0) {
        return {
          start: pE,
          segs: [
            { type: 'C', c1: { x: rcx + R, y: rcy + k }, c2: { x: rcx + k, y: rcy + R }, end: pS },
            { type: 'C', c1: { x: rcx - k, y: rcy + R }, c2: { x: rcx - R, y: rcy + k }, end: pW },
            { type: 'C', c1: { x: rcx - R, y: rcy - k }, c2: { x: rcx - k, y: rcy - R }, end: pN },
            { type: 'C', c1: { x: rcx + k, y: rcy - R }, c2: { x: rcx + R, y: rcy - k }, end: pE }
          ]
        };
      }
      return {
        start: pE,
        segs: [
          { type: 'C', c1: { x: rcx + R, y: rcy - k }, c2: { x: rcx + k, y: rcy - R }, end: pN },
          { type: 'C', c1: { x: rcx - k, y: rcy - R }, c2: { x: rcx - R, y: rcy - k }, end: pW },
          { type: 'C', c1: { x: rcx - R, y: rcy + k }, c2: { x: rcx - k, y: rcy + R }, end: pS },
          { type: 'C', c1: { x: rcx + k, y: rcy + R }, c2: { x: rcx + R, y: rcy + k }, end: pE }
        ]
      };
    }
  }

  // 旋转椭圆闭式最小二乘拟合 A*u^2 + B*v^2 = 1（对任意采样密度完全无偏，精确求解半轴 a, b）
  // 先做 1 轮极值中心对齐 + 2 轮精确法向中心微调 + 闭式半轴求解
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (let i = 0; i < m; i++) {
    const dx = pts[i].x - cx, dy = pts[i].y - cy;
    const u = dx * cosT + dy * sinT;
    const v = -dx * sinT + dy * cosT;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const midU = 0.5 * (minU + maxU), midV = 0.5 * (minV + maxV);
  cx += midU * cosT - midV * sinT;
  cy += midU * sinT + midV * cosT;

  const solveAxes = () => {
    let sUU = 0, sUV = 0, sVV = 0, sU = 0, sV = 0;
    for (let i = 0; i < m; i++) {
      const dx = pts[i].x - cx, dy = pts[i].y - cy;
      const u = dx * cosT + dy * sinT;
      const v = -dx * sinT + dy * cosT;
      const U = u * u, V = v * v;
      sUU += U * U; sUV += U * V; sVV += V * V;
      sU += U; sV += V;
    }
    const det = sUU * sVV - sUV * sUV;
    if (Math.abs(det) < 1e-12) return false;
    const A = (sU * sVV - sV * sUV) / det;
    const B = (sUU * sV - sUV * sU) / det;
    if (A <= 1e-9 || B <= 1e-9) return false;
    a = 1 / Math.sqrt(A);
    b = 1 / Math.sqrt(B);
    return true;
  };

  if (!solveAxes()) return null;
  for (let it = 0; it < 3; it++) {
    let su = 0, sv = 0, stNum = 0, stDen = 0;
    const invA2 = 1 / (a * a), invB2 = 1 / (b * b);
    const kTheta = 2 * (invA2 - invB2);
    for (let i = 0; i < m; i++) {
      const dx = pts[i].x - cx, dy = pts[i].y - cy;
      const u = dx * cosT + dy * sinT;
      const v = -dx * sinT + dy * cosT;
      const fVal = u * u * invA2 + v * v * invB2 - 1;
      const gu = 2 * u * invA2, gv = 2 * v * invB2;
      const g2 = gu * gu + gv * gv;
      if (g2 > 1e-12) {
        su += (fVal * gu) / g2;
        sv += (fVal * gv) / g2;
      }
      const dfdt = kTheta * u * v;
      stNum += fVal * dfdt;
      stDen += dfdt * dfdt;
    }
    const du = (su / m) * 0.6, dv = (sv / m) * 0.6;
    cx += du * cosT - dv * sinT;
    cy += du * sinT + dv * cosT;
    if (stDen > 1e-12) {
      const dTheta = Math.max(-0.2, Math.min(0.2, -stNum / stDen));
      theta += dTheta;
      cosT = Math.cos(theta);
      sinT = Math.sin(theta);
    }
    if (!solveAxes()) return null;
  }
  if (Math.min(a, b) < 2.5 || Math.max(a, b) / Math.min(a, b) > 4.2) return null;

  const maxErr = Math.max(0.45, tol * 0.95);
  const maxRms = Math.max(0.25, tol * 0.48);
  let quadMask = 0;
  let err2Sum = 0;
  for (let i = 0; i < m; i++) {
    const dx = pts[i].x - cx, dy = pts[i].y - cy;
    const u = dx * cosT + dy * sinT;
    const v = -dx * sinT + dy * cosT;
    const fVal = (u * u) / (a * a) + (v * v) / (b * b) - 1;
    const grad = 2 * Math.hypot(u / (a * a), v / (b * b));
    if (grad < 1e-9) return null;
    const dist = Math.abs(fVal) / grad;
    if (dist > maxErr) return null;
    err2Sum += dist * dist;
    const q = (u >= 0 ? 1 : 0) | (v >= 0 ? 2 : 0);
    quadMask |= (1 << q);
  }
  if (quadMask !== 15 || Math.sqrt(err2Sum / m) > maxRms) return null;

  const toWorld = (u, v) => ({
    x: cx + u * cosT - v * sinT,
    y: cy + u * sinT + v * cosT
  });
  const ka = a * KAPPA, kb = b * KAPPA;
  const pE = toWorld(a, 0), pS = toWorld(0, b), pW = toWorld(-a, 0), pN = toWorld(0, -b);

  if (area2 >= 0) {
    return {
      start: pE,
      segs: [
        { type: 'C', c1: toWorld(a, kb), c2: toWorld(ka, b), end: pS },
        { type: 'C', c1: toWorld(-ka, b), c2: toWorld(-a, kb), end: pW },
        { type: 'C', c1: toWorld(-a, -kb), c2: toWorld(-ka, -b), end: pN },
        { type: 'C', c1: toWorld(ka, -b), c2: toWorld(a, -kb), end: pE }
      ]
    };
  }
  return {
    start: pE,
    segs: [
      { type: 'C', c1: toWorld(a, -kb), c2: toWorld(ka, -b), end: pN },
      { type: 'C', c1: toWorld(-ka, -b), c2: toWorld(-a, -kb), end: pW },
      { type: 'C', c1: toWorld(-a, kb), c2: toWorld(-ka, b), end: pS },
      { type: 'C', c1: toWorld(ka, b), c2: toWorld(a, kb), end: pE }
    ]
  };
}

function simplifyLinesRDP(d, tol, out) {
  const keep = [];
  const rec = (a, b) => {
    const pa = d[a], pb = d[b];
    const abx = pb.x - pa.x, aby = pb.y - pa.y;
    const len = Math.max(1e-9, Math.hypot(abx, aby));
    let bestD = 0, bestI = a;
    for (let i = a + 1; i < b; i++) {
      const dist = Math.abs(abx * (d[i].y - pa.y) - aby * (d[i].x - pa.x)) / len;
      if (dist > bestD) { bestD = dist; bestI = i; }
    }
    if (bestD > tol) {
      rec(a, bestI);
      keep.push(bestI);
      rec(bestI, b);
    }
  };
  rec(0, d.length - 1);
  for (const idx of keep) out.push({ type: 'L', end: d[idx] });
  out.push({ type: 'L', end: d[d.length - 1] });
}

function chordParams(d, first, last) {
  const len = last - first + 1;
  const u = new Float64Array(len);
  for (let i = first + 1; i <= last; i++) {
    u[i - first] = u[i - first - 1] + ptDist(d[i], d[i - 1]);
  }
  const total = u[len - 1];
  if (total > 0) {
    const inv = 1 / total;
    for (let i = 1; i < len; i++) u[i] *= inv;
  }
  return u;
}

function generateBezier(d, first, last, u, t1, t2) {
  const p0 = d[first], p3 = d[last];
  let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
  const n = last - first + 1;
  for (let i = 0; i < n; i++) {
    const t = u[i], s = 1 - t;
    const b0 = s * s * s;
    const b1 = 3 * t * s * s;
    const b2 = 3 * t * t * s;
    const b3 = t * t * t;
    const a1x = t1.x * b1, a1y = t1.y * b1;
    const a2x = t2.x * b2, a2y = t2.y * b2;
    c00 += a1x * a1x + a1y * a1y;
    c01 += a1x * a2x + a1y * a2y;
    c11 += a2x * a2x + a2y * a2y;
    const b01 = b0 + b1, b23 = b2 + b3;
    const tx = d[first + i].x - (p0.x * b01 + p3.x * b23);
    const ty = d[first + i].y - (p0.y * b01 + p3.y * b23);
    x0 += a1x * tx + a1y * ty;
    x1 += a2x * tx + a2y * ty;
  }
  const det = c00 * c11 - c01 * c01;
  let al = 0, ar = 0;
  if (Math.abs(det) > 1e-12) {
    al = (x0 * c11 - x1 * c01) / det;
    ar = (c00 * x1 - c01 * x0) / det;
  }
  const segLen = ptDist(p0, p3);
  const eps = 1e-6 * segLen;
  if (al < eps || ar < eps) { al = segLen / 3; ar = al; }
  return [p0, { x: p0.x + t1.x * al, y: p0.y + t1.y * al }, { x: p3.x + t2.x * ar, y: p3.y + t2.y * ar }, p3];
}

function maxFitError(d, first, last, bez, u) {
  let maxD2 = 0;
  let split = first + ((last - first + 1) >> 1);
  for (let i = first + 1; i < last; i++) {
    const p = bezierAt(bez[0], bez[1], bez[2], bez[3], u[i - first]);
    const dx = p.x - d[i].x, dy = p.y - d[i].y;
    const dd = dx * dx + dy * dy;
    if (dd >= maxD2) { maxD2 = dd; split = i; }
  }
  return { maxD2, split };
}

function reparameterize(d, first, last, u, q) {
  const q10 = ptScale(ptSub(q[1], q[0]), 3);
  const q11 = ptScale(ptSub(q[2], q[1]), 3);
  const q12 = ptScale(ptSub(q[3], q[2]), 3);
  const q20 = ptScale(ptSub(q11, q10), 2);
  const q21 = ptScale(ptSub(q12, q11), 2);

  for (let i = first; i <= last; i++) {
    const ui = u[i - first];
    const s = 1 - ui;
    const qu = bezierAt(q[0], q[1], q[2], q[3], ui);
    const q1x = q10.x * s * s + q11.x * 2 * s * ui + q12.x * ui * ui;
    const q1y = q10.y * s * s + q11.y * 2 * s * ui + q12.y * ui * ui;
    const q2x = q20.x * s + q21.x * ui;
    const q2y = q20.y * s + q21.y * ui;
    const dx = qu.x - d[i].x, dy = qu.y - d[i].y;
    const num = dx * q1x + dy * q1y;
    const den = q1x * q1x + q1y * q1y + dx * q2x + dy * q2y;
    if (Math.abs(den) >= 1e-12) {
      const nu = ui - num / den;
      u[i - first] = nu < 0 ? 0 : nu > 1 ? 1 : nu;
    }
  }
}

function centerTangent(d, split, first, last, maxSpan = 3) {
  const sp = Math.max(1, Math.min(maxSpan, split - first, last - split));
  let vx = 0, vy = 0;
  for (let k = 1; k <= sp; k++) {
    const w = (sp - k + 1);
    vx += (d[split - k].x - d[split + k].x) * w;
    vy += (d[split - k].y - d[split + k].y) * w;
  }
  const len = Math.hypot(vx, vy);
  if (len < 1e-9) return ptNorm(ptSub(d[split - 1], d[split + 1]));
  return { x: vx / len, y: vy / len };
}

function fitCubic(d, first, last, t1, t2, err2, out, depth) {
  const n = last - first + 1;
  if (n <= 2 || depth > 24) {
    const dist = ptDist(d[first], d[last]) / 3;
    out.push({
      type: 'C',
      c1: ptAdd(d[first], ptScale(t1, dist)),
      c2: ptAdd(d[last], ptScale(t2, dist)),
      end: d[last],
      _s: first,
      _e: last
    });
    return;
  }
  const u = chordParams(d, first, last);
  let bez = generateBezier(d, first, last, u, t1, t2);
  let r = maxFitError(d, first, last, bez, u);
  if (r.maxD2 < err2) {
    out.push({ type: 'C', c1: bez[1], c2: bez[2], end: bez[3], _s: first, _e: last });
    return;
  }
  if (r.maxD2 < err2 * 20) {
    for (let it = 0; it < 6; it++) {
      reparameterize(d, first, last, u, bez);
      bez = generateBezier(d, first, last, u, t1, t2);
      r = maxFitError(d, first, last, bez, u);
      if (r.maxD2 < err2) {
        out.push({ type: 'C', c1: bez[1], c2: bez[2], end: bez[3], _s: first, _e: last });
        return;
      }
    }
  }
  const split = Math.max(first + 1, Math.min(last - 1, r.split));
  const tc = centerTangent(d, split, first, last, 3);
  fitCubic(d, first, split, t1, tc, err2, out, depth + 1);
  fitCubic(d, split, last, ptScale(tc, -1), t2, err2, out, depth + 1);
}

/**
 * 拟合后相邻三次贝塞尔无损合段：
 * 克服 Schneider 自顶向下贪心切分导致的冗余分段，若两段相邻 C 合并重拟合后最大误差仍 <= err2，则二合一。
 */
function mergeAdjacentCubics(d, segs, fromIdx, err2) {
  let i = fromIdx;
  while (i + 1 < segs.length) {
    const a = segs[i], b = segs[i + 1];
    if (a.type === 'C' && b.type === 'C' && a._s !== undefined && b._e !== undefined && a._e === b._s) {
      const first = a._s, last = b._e;
      const p0 = d[first], p3 = d[last];
      const t1 = ptNorm(ptSub(a.c1, p0));
      const t2 = ptNorm(ptSub(b.c2, p3));
      if (ptLen(t1) > 1e-6 && ptLen(t2) > 1e-6) {
        const u = chordParams(d, first, last);
        let bez = generateBezier(d, first, last, u, t1, t2);
        let r = maxFitError(d, first, last, bez, u);
        if (r.maxD2 > err2 && r.maxD2 < err2 * 16) {
          for (let it = 0; it < 6; it++) {
            reparameterize(d, first, last, u, bez);
            bez = generateBezier(d, first, last, u, t1, t2);
            r = maxFitError(d, first, last, bez, u);
            if (r.maxD2 <= err2) break;
          }
        }
        if (r.maxD2 <= err2 * 1.18) {
          segs.splice(i, 2, { type: 'C', c1: bez[1], c2: bez[2], end: bez[3], _s: first, _e: last });
          continue; // 继续尝试与下一段合并
        }
      }
    }
    i++;
  }
  for (let k = fromIdx; k < segs.length; k++) {
    delete segs[k]._s;
    delete segs[k]._e;
  }
}

function mergeCollinearLines(segs, fromIdx, startPt, eps) {
  let i = fromIdx;
  while (i + 1 < segs.length) {
    const a = segs[i], b = segs[i + 1];
    if (a.type === 'L' && b.type === 'L') {
      const p0 = i === fromIdx ? startPt : segs[i - 1].end;
      const p1 = a.end, p2 = b.end;
      const dx = p2.x - p0.x, dy = p2.y - p0.y;
      const len = Math.hypot(dx, dy);
      if (len > 1e-9) {
        const vx = p1.x - p0.x, vy = p1.y - p0.y;
        const off = Math.abs(dx * vy - dy * vx) / len;
        const t = (vx * dx + vy * dy) / (len * len);
        if (off <= eps && t >= -0.01 && t <= 1.01) {
          segs.splice(i, 2, { type: 'L', end: p2 });
          continue;
        }
      }
    }
    i++;
  }
}

function straightenCubics(segs, fromIdx, startPt, eps, minLen = 0) {
  let prev = startPt;
  for (let i = fromIdx; i < segs.length; i++) {
    const s = segs[i];
    if (s.type === 'C') {
      const chx = s.end.x - prev.x, chy = s.end.y - prev.y;
      const len = Math.hypot(chx, chy);
      if (len > 1e-9 && len >= minLen) {
        const inv = 1 / len, inv2 = inv * inv;
        const okPt = (p) => {
          const vx = p.x - prev.x, vy = p.y - prev.y;
          const off = Math.abs(chx * vy - chy * vx) * inv;
          const t = (vx * chx + vy * chy) * inv2;
          return off <= eps && t >= -0.01 && t <= 1.01;
        };
        if (okPt(s.c1) && okPt(s.c2)) {
          segs[i] = { type: 'L', end: s.end };
        }
      }
    }
    prev = segs[i].end;
  }
}

/**
 * 阶段 7A：单条共享链的角点检测、50% 亚像素反解与直臂锐角还原（不立即拟合，留待全局交汇点松弛）
 */
function prepareChainGeometry(chain, p, snapper) {
  const closed = chain.closed;
  const n = chain.xs.length;
  const grid = new Array(n);
  for (let i = 0; i < n; i++) grid[i] = { x: chain.xs[i], y: chain.ys[i] };

  if (!closed && n <= 2) {
    return { chain, raw: grid, corners: [], trivial: true };
  }

  const found = detectCorners(grid, closed, p.cornerAngleDeg, p.cornerSpan);
  const looseSet = new Set();
  let corners = [];
  for (const c of found) {
    corners.push(c.idx);
    if (c.deg > p.cornerAngleDeg) looseSet.add(c.idx);
  }

  let snapped = grid.map(pt => ({ x: pt.x, y: pt.y }));
  if (snapper) {
    const runSnap = (cList) => {
      const margin = Math.max(1, Math.floor(p.cornerSpan / 3));
      const keep = new Uint8Array(n);
      for (const c of cList) {
        for (let o = -margin; o <= margin; o++) {
          const j = closed ? (((c + o) % n) + n) % n : c + o;
          if (j >= 0 && j < n) keep[j] = 1;
        }
      }
      const copy = grid.map(pt => ({ x: pt.x, y: pt.y }));
      snapper.snap(chain, copy, keep);
      return copy;
    };
    snapped = runSnap(corners);
    if (looseSet.size > 0) {
      const cosThr = Math.cos(p.cornerAngleDeg * Math.PI / 180);
      const all = corners.slice();
      corners = corners.filter((c) => {
        if (!looseSet.has(c)) return true;
        const ci = all.indexOf(c);
        const arms = cornerArms(snapped, closed, all, ci, p.cornerSpan);
        if (!arms) return false;
        const [la, lb] = arms;
        if (la.rms > 0.45 || lb.rms > 0.45) return false;
        const outDir = (c0, dir) => ptDot(dir, ptSub(c0, snapped[c])) < 0 ? ptScale(dir, -1) : dir;
        return ptDot(outDir(la.c, la.dir), outDir(lb.c, lb.dir)) >= cosThr;
      });
      if (corners.length < all.length) snapped = runSnap(corners);
    }
  } else {
    corners = corners.filter(c => !looseSet.has(c));
  }

  const raw = corners.length ? sharpenCorners(snapped, closed, corners, p.cornerSpan) : snapped;
  return { chain, raw, corners, trivial: false };
}

/**
 * 阶段 7B：全局 T/Y 交汇点亚像素松弛（同步写回所有汇入共享链的端点，零白缝且消除三色接缝折角）
 */
function relaxJunctions(graph, prepared, segW, segH, scale) {
  const map = new Map();
  const vKey = (x, y) => x * 131072 + y;
  const addEnd = (gx, gy, ci, endIdx, stepDir) => {
    if (gx <= 0 || gy <= 0 || gx >= segW || gy >= segH) return;
    const key = vKey(gx, gy);
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); }
    arr.push({ gx, gy, ci, endIdx, stepDir });
  };

  for (let ci = 0; ci < graph.chains.length; ci++) {
    const c = graph.chains[ci];
    if (c.closed) continue;
    const n = c.xs.length;
    if (n < 2) continue;
    addEnd(c.xs[0], c.ys[0], ci, 0, 1);
    addEnd(c.xs[n - 1], c.ys[n - 1], ci, n - 1, -1);
  }

  const maxMove = 0.62 * Math.max(1, scale);
  for (const entries of map.values()) {
    if (entries.length < 3) continue;
    const orig = { x: entries[0].gx, y: entries[0].gy };

    // 提取每条汇入链的邻近已反解采样点与外伸方向
    const arms = [];
    for (const e of entries) {
      const raw = prepared[e.ci].raw;
      const n = raw.length;
      const offNear = e.endIdx + e.stepDir * Math.min(1, n - 1);
      const offFar = e.endIdx + e.stepDir * Math.min(Math.max(2, Math.round(scale * 1.5)), n - 1);
      const nearPt = raw[offNear];
      const farPt = raw[offFar];
      const dir = ptNorm(ptSub(farPt, orig));
      arms.push({ e, nearPt, farPt, dir, len: n });
    }

    // 优先检测 T 型交汇：找最共线的两条连续主轮廓臂（夹角 > 145°）
    let bestDot = -0.82, pairI = -1, pairJ = -1;
    for (let i = 0; i < arms.length; i++) {
      for (let j = i + 1; j < arms.length; j++) {
        const dp = ptDot(arms[i].dir, arms[j].dir);
        if (dp < bestDot) { bestDot = dp; pairI = i; pairJ = j; }
      }
    }

    let cand;
    if (pairI >= 0) {
      // 投影原交汇点到两条主臂连线上，拉顺连续轮廓
      const a = arms[pairI].nearPt;
      const b = arms[pairJ].nearPt;
      const ab = ptSub(b, a);
      const len2 = ab.x * ab.x + ab.y * ab.y;
      if (len2 > 1e-6) {
        const t = Math.max(0.15, Math.min(0.85, ptDot(ptSub(orig, a), ab) / len2));
        const proj = { x: a.x + ab.x * t, y: a.y + ab.y * t };
        cand = { x: orig.x * 0.25 + proj.x * 0.75, y: orig.y * 0.25 + proj.y * 0.75 };
      } else {
        cand = orig;
      }
    } else {
      // Y/X 型交汇：对邻近已反解采样点做阻尼质心微调
      let mx = 0, my = 0;
      for (const a of arms) { mx += a.nearPt.x; my += a.nearPt.y; }
      mx /= arms.length; my /= arms.length;
      cand = { x: orig.x * 0.48 + mx * 0.52, y: orig.y * 0.48 + my * 0.52 };
    }

    const dx = cand.x - orig.x, dy = cand.y - orig.y;
    const dist = Math.hypot(dx, dy);
    // 短链交汇点阻尼：防止极密星芒的交汇点被拉扯偏歪
    let minLen = Infinity;
    for (const a of arms) if (a.len < minLen) minLen = a.len;
    const damp = Math.min(1, Math.max(0.32, minLen / Math.max(1, 8 * Math.max(1, scale))));
    const effMax = maxMove * damp;
    if (dist > effMax) {
      const sc = effMax / dist;
      cand = { x: orig.x + dx * sc, y: orig.y + dy * sc };
    }

    // 全局同步写回所有共享该交汇点的链条端点，确保 0.000px 裂缝
    for (const e of entries) {
      prepared[e.ci].raw[e.endIdx] = { x: cand.x, y: cand.y };
    }
  }
}

/**
 * 阶段 7C：Taubin + VM L1 转角精修 + 椭圆/正圆还原 + Clean-Lines + 宽窗 Schneider 拟合 + 曲线合段
 */
function finalizeChainCurve(prep, p, scale) {
  const { chain, raw, trivial } = prep;
  let corners = prep.corners;
  const closed = chain.closed;
  const n = raw.length;

  if (trivial || (!closed && n <= 2)) {
    return { start: raw[0], segs: [{ type: 'L', end: raw[n - 1] }] };
  }

  let pts, closedSmooth;
  if (closed) {
    const start = corners.length ? corners[0] : 0;
    pts = raw.slice(start).concat(raw.slice(0, start));
    corners = corners.map(c => (c + n - start) % n);
    pts.push({ x: pts[0].x, y: pts[0].y });
    closedSmooth = corners.length === 0;
  } else {
    pts = raw.map(pt => ({ x: pt.x, y: pt.y }));
    closedSmooth = false;
  }

  const targets = pts.map(pt => ({ x: pt.x, y: pt.y }));
  const m = pts.length;
  const fixed = new Uint8Array(m);
  fixed[0] = 1; fixed[m - 1] = 1;
  for (const c of corners) fixed[c] = 1;
  if (closedSmooth) { fixed[0] = 0; fixed[m - 1] = 0; }

  taubinSmooth(pts, fixed, closedSmooth, p.smoothPasses);
  if (p.l1Iters > 0) {
    // v10.4 对齐 VM 真三阶段变分平滑节奏（粗去锯齿 → Phase 1 选择性角点穿刺 → 温和收敛，保持同一鲁棒死区不回拉毛刺）
    const it0 = Math.max(5, Math.round(p.l1Iters * 0.45));
    const it1 = Math.max(4, Math.round(p.l1Iters * 0.35));
    const it2 = Math.max(3, p.l1Iters - it0 - it1);
    vmL1Smooth(pts, targets, fixed, closedSmooth, {
      iters: it0,
      scale,
      wAngle: p.l1AngleWeight * 1.25,
      wPrior: p.l1PriorWeight * 1.35,
      wData: 1.35,
      deadZone: p.l1DeadZone,
      maxDrift: 0.88,
      airWeight: 1.2
    });
    // Phase 1: 粗平滑后再做选择性角点穿刺（仅锁定两翼平直且转角 < 104° 的真实尖角）
    const pSpan = Math.max(2, Math.round(p.cornerSpan * 0.75));
    const flatThr = 0.34 * Math.max(1, scale);
    const cosPunc = Math.cos(104 * Math.PI / 180);
    const lenP = closedSmooth ? m - 1 : m;
    for (let i = closedSmooth ? 0 : pSpan; i < (closedSmooth ? lenP : m - pSpan); i++) {
      if (fixed[i]) continue;
      if (lenP < pSpan * 2 + 2) break;
      const iL = closedSmooth ? (i + lenP - pSpan) % lenP : i - pSpan;
      const iR = closedSmooth ? (i + pSpan) % lenP : i + pSpan;
      const vx1 = pts[i].x - pts[iL].x, vy1 = pts[i].y - pts[iL].y;
      const vx2 = pts[iR].x - pts[i].x, vy2 = pts[iR].y - pts[i].y;
      const l1 = Math.hypot(vx1, vy1), l2 = Math.hypot(vx2, vy2);
      if (l1 < 1e-4 || l2 < 1e-4) continue;
      const dot = (vx1 * vx2 + vy1 * vy2) / (l1 * l2);
      if (dot > cosPunc) continue;
      const iLm = closedSmooth ? (i + lenP - (pSpan >> 1)) % lenP : i - (pSpan >> 1);
      const iRm = closedSmooth ? (i + (pSpan >> 1)) % lenP : i + (pSpan >> 1);
      const dL = Math.abs(vx1 * (pts[iLm].y - pts[iL].y) - vy1 * (pts[iLm].x - pts[iL].x)) / l1;
      const dR = Math.abs(vx2 * (pts[iRm].y - pts[i].y) - vy2 * (pts[iRm].x - pts[i].x)) / l2;
      if (dL <= flatThr && dR <= flatThr) fixed[i] = 1;
    }
    vmL1Smooth(pts, targets, fixed, closedSmooth, {
      iters: it1,
      scale,
      wAngle: p.l1AngleWeight * 0.72,
      wPrior: p.l1PriorWeight * 0.78,
      wData: 1.45,
      deadZone: p.l1DeadZone,
      maxDrift: 0.85,
      airWeight: 1.2
    });
    // Phase 2: 温和收敛定型（保持同一死区，绝不像 v10.3 那样收缩死区拉回像素毛刺）
    vmL1Smooth(pts, targets, fixed, closedSmooth, {
      iters: it2,
      scale,
      wAngle: p.l1AngleWeight * 0.55,
      wPrior: p.l1PriorWeight * 0.62,
      wData: 1.50,
      deadZone: p.l1DeadZone,
      maxDrift: 0.82,
      airWeight: 1.0
    });
  }
  if (closedSmooth) pts[m - 1] = { x: pts[0].x, y: pts[0].y };

  // 正圆与旋转椭圆图元检测：闭合环（含偶发 1~2 伪角点的低分辨椭圆）若严格满足正交几何误差，直接用 4 段精确三次贝塞尔替代
  if (closed && corners.length <= 2 && p.curves === 'curves' && p.fitCircles) {
    const ellipse = tryFitCircleOrEllipse(pts, p.fitTolerance);
    if (ellipse) return ellipse;
  }

  let breaks = [];
  if (closedSmooth) {
    breaks = [0, m - 1];
  } else {
    for (let i = 0; i < m; i++) if (fixed[i]) breaks.push(i);
  }

  const tol2 = p.fitTolerance * p.fitTolerance;
  const straightTol = Math.max(p.fitTolerance * 0.72, p.snapEdges ? (0.15 * p.cornerSpan / 4) : 0);
  const minLineLen = 3.5 * Math.max(1, scale);
  const minStraightPts = Math.max(4, Math.round(3 * Math.max(1, scale)));

  let runs = [];
  if (p.cleanLines && p.curves === 'curves') {
    const sharp = new Uint8Array(m);
    for (const c of corners) sharp[c] = 1;
    if (closed && !closedSmooth) sharp[m - 1] = 1;
    const up = p.cornerSpan / 4;
    const ltol = Math.max(0.2 * up, 0.6 * p.fitTolerance);
    runs = placeLines(pts, breaks, sharp, closed, closedSmooth, {
      tol: ltol, sag: 0.4 * ltol, minLen: 6 * up, gap: 1.5 * up, reach: straightTol
    });
  }

  const findRunFrom = (idx) => runs.find(r => r[0] === idx);
  const findRunTo = (idx) => runs.find(r => r[1] === idx);

  const segs = [];
  for (let bi = 0; bi + 1 < breaks.length; bi++) {
    const a = breaks[bi], b = breaks[bi + 1];
    const d = pts.slice(a, b + 1);
    const rf = findRunFrom(a);
    const spanLen = ptDist(d[0], d[d.length - 1]);
    if (d.length <= 2 || (rf && rf[1] === b) || (d.length >= minStraightPts && spanLen >= minLineLen && isStraight(d, straightTol))) {
      segs.push({ type: 'L', end: d[d.length - 1] });
      continue;
    }
    if (p.curves === 'lines') {
      simplifyLinesRDP(d, p.fitTolerance, segs);
      continue;
    }
    const endSpan = Math.min(Math.max(3, Math.round(scale * 2)), d.length - 1);
    const seamSpan = Math.min(Math.max(1, Math.round(scale)), Math.floor((m - 2) / 2));
    const seam = ptNorm(ptSub(pts[seamSpan], pts[m - 1 - seamSpan]));
    const leftT = ptNorm(ptSub(d[endSpan], d[0]));
    const rightT = ptNorm(ptSub(d[d.length - 1 - endSpan], d[d.length - 1]));
    let t1 = (closedSmooth && a === 0) ? seam : leftT;
    let t2 = (closedSmooth && b === m - 1) ? ptScale(seam, -1) : rightT;

    const rt = findRunTo(a);
    if (rt) t1 = ptNorm(ptSub(pts[a], pts[rt[0]]));
    const nextIdx = (closedSmooth && b === m - 1) ? 0 : b;
    const rfn = findRunFrom(nextIdx);
    if (rfn) t2 = ptNorm(ptSub(pts[nextIdx], pts[rfn[1]]));

    const fromIdx = segs.length;
    fitCubic(d, 0, d.length - 1, t1, t2, tol2, segs, 0);
    mergeAdjacentCubics(d, segs, fromIdx, tol2);
    straightenCubics(segs, fromIdx, d[0], p.fitTolerance * 0.10, minLineLen);
    mergeCollinearLines(segs, fromIdx, d[0], p.fitTolerance * 0.12);
  }

  mergeCollinearLines(segs, 0, pts[0], p.fitTolerance * 0.10);
  return { start: pts[0], segs };
}

/* ==================== 8. 双向复用共享链组装与 SVG 导出 ==================== */

function reverseCurve(curve) {
  const { start, segs } = curve;
  const end = segs.length ? segs[segs.length - 1].end : start;
  const out = new Array(segs.length);
  for (let i = segs.length - 1, j = 0; i >= 0; i--, j++) {
    const target = i === 0 ? start : segs[i - 1].end;
    const s = segs[i];
    out[j] = s.type === 'L'
      ? { type: 'L', end: target }
      : { type: 'C', c1: s.c2, c2: s.c1, end: target };
  }
  return { start: end, segs: out };
}

function chainEndpoints(c, rev) {
  const n = c.xs.length;
  const ax = c.xs[0], ay = c.ys[0], bx = c.xs[n - 1], by = c.ys[n - 1];
  return rev ? [bx, by, ax, ay] : [ax, ay, bx, by];
}

function chainDirs(c, rev) {
  const n = c.xs.length;
  if (!rev) {
    return [
      dirFromDelta(c.xs[1] - c.xs[0], c.ys[1] - c.ys[0]),
      dirFromDelta(c.xs[n - 1] - c.xs[n - 2], c.ys[n - 1] - c.ys[n - 2])
    ];
  }
  return [
    dirFromDelta(c.xs[n - 2] - c.xs[n - 1], c.ys[n - 2] - c.ys[n - 1]),
    dirFromDelta(c.xs[0] - c.xs[1], c.ys[0] - c.ys[1])
  ];
}

function linkLoops(graph, list) {
  const loops = [];
  const used = new Uint8Array(list.length);
  const byStart = new Map();
  const vKey = (x, y) => x * 131072 + y;

  for (let k = 0; k < list.length; k++) {
    const u = list[k];
    const c = graph.chains[u.chain];
    if (c.closed) {
      used[k] = 1;
      loops.push([u]);
    } else {
      const ep = chainEndpoints(c, u.rev);
      const key = vKey(ep[0], ep[1]);
      let arr = byStart.get(key);
      if (!arr) { arr = []; byStart.set(key, arr); }
      arr.push(k);
    }
  }

  for (let k0 = 0; k0 < list.length; k0++) {
    if (used[k0]) continue;
    used[k0] = 1;
    const ep0 = chainEndpoints(graph.chains[list[k0].chain], list[k0].rev);
    const startX = ep0[0], startY = ep0[1];
    const lp = [list[k0]];
    let cur = k0;

    for (;;) {
      const ep = chainEndpoints(graph.chains[list[cur].chain], list[cur].rev);
      const endX = ep[2], endY = ep[3];
      const inDir = chainDirs(graph.chains[list[cur].chain], list[cur].rev)[1];
      const raw = byStart.get(vKey(endX, endY)) || [];
      const cands = [];
      for (const k of raw) if (!used[k]) cands.push(k);
      if (!cands.length) break;

      const rank = (k) => {
        const outDir = chainDirs(graph.chains[list[k].chain], list[k].rev)[0];
        if (outDir === DIR_LEFT[inDir]) return 0;
        if (outDir === inDir) return 1;
        return 2;
      };

      let next = cands[0], bestR = rank(cands[0]);
      for (let i = 1; i < cands.length; i++) {
        const r = rank(cands[i]);
        if (r < bestR) { bestR = r; next = cands[i]; }
      }
      if (endX === startX && endY === startY && rank(k0) <= bestR) break;
      used[next] = 1;
      lp.push(list[next]);
      cur = next;
    }
    loops.push(lp);
  }
  return loops;
}

function loopGridArea(graph, lp) {
  let a = 0;
  for (const u of lp) {
    const c = graph.chains[u.chain];
    const n = c.xs.length;
    if (!u.rev) {
      for (let i = 0; i < n - 1; i++) a += c.xs[i] * c.ys[i + 1] - c.xs[i + 1] * c.ys[i];
      if (c.closed) a += c.xs[n - 1] * c.ys[0] - c.xs[0] * c.ys[n - 1];
    } else {
      if (c.closed) a += c.xs[0] * c.ys[n - 1] - c.xs[n - 1] * c.ys[0];
      for (let i = n - 1; i > 0; i--) a += c.xs[i] * c.ys[i - 1] - c.xs[i - 1] * c.ys[i];
    }
  }
  return a;
}

/**
 * 检查孔洞内部像素：
 * - hasTransparent：孔内包含透明像素（叠层模式下必须保留该孔，否则底色会挡住透明区）
 * - samplePixel：孔内首个不透明像素索引（用于判断该孔所属内部区域的绘制顺序）
 */
function inspectHoleInterior(seg, graph, lp) {
  const rows = new Map();
  for (const u of lp) {
    const c = graph.chains[u.chain];
    const n = c.xs.length;
    const count = c.closed ? n : n - 1;
    for (let i = 0; i < count; i++) {
      const ni = (i + 1) % n;
      if (c.xs[i] === c.xs[ni]) {
        const y = Math.min(c.ys[i], c.ys[ni]);
        let arr = rows.get(y);
        if (!arr) { arr = []; rows.set(y, arr); }
        arr.push(c.xs[i]);
      }
    }
  }
  let hasTransparent = false;
  let samplePt = null;
  for (const [y, xs] of rows.entries()) {
    xs.sort((a, b) => a - b);
    const row = y * seg.width;
    for (let i = 0; i + 1 < xs.length; i += 2) {
      for (let x = xs[i]; x < xs[i + 1]; x++) {
        const p = row + x;
        if (seg.palette[seg.labels[p]].transparent) {
          hasTransparent = true;
        } else if (!samplePt) {
          samplePt = { x: x + 0.5, y: y + 0.5, label: seg.labels[p] };
        }
        if (hasTransparent && samplePt) return { hasTransparent, samplePt };
      }
    }
  }
  return { hasTransparent, samplePt };
}

function buildPath(curves, lp) {
  let start = null;
  const segs = [];
  for (const u of lp) {
    const part = u.rev ? reverseCurve(curves[u.chain]) : curves[u.chain];
    if (!start) start = part.start;
    for (let i = 0; i < part.segs.length; i++) segs.push(part.segs[i]);
  }
  return { start: start || { x: 0, y: 0 }, segs };
}

function scalePath(path, invScale) {
  if (invScale === 1) return path;
  return {
    start: { x: path.start.x * invScale, y: path.start.y * invScale },
    segs: path.segs.map(s => s.type === 'L'
      ? { type: 'L', end: { x: s.end.x * invScale, y: s.end.y * invScale } }
      : {
          type: 'C',
          c1: { x: s.c1.x * invScale, y: s.c1.y * invScale },
          c2: { x: s.c2.x * invScale, y: s.c2.y * invScale },
          end: { x: s.end.x * invScale, y: s.end.y * invScale }
        })
  };
}

function pathBboxArea(path) {
  let minX = path.start.x, maxX = path.start.x, minY = path.start.y, maxY = path.start.y;
  const grow = (p) => {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  };
  for (const s of path.segs) {
    if (s.type === 'C') { grow(s.c1); grow(s.c2); }
    grow(s.end);
  }
  return (maxX - minX) * (maxY - minY);
}

function flattenPath(path, tol = 0.5) {
  const out = [path.start];
  let prev = path.start;
  for (const s of path.segs) {
    if (s.type === 'L') {
      out.push(s.end);
    } else {
      const est = ptDist(prev, s.c1) + ptDist(s.c1, s.c2) + ptDist(s.c2, s.end);
      const n = Math.max(1, Math.min(48, Math.ceil(Math.sqrt(est / Math.max(0.01, tol)) * 2)));
      for (let i = 1; i <= n; i++) out.push(bezierAt(prev, s.c1, s.c2, s.end, i / n));
    }
    prev = s.end;
  }
  if (out.length > 1 && ptDist(out[out.length - 1], out[0]) < 1e-9) out.pop();
  return out;
}

function pointInPoly(poly, p) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

function polyMetrics(poly) {
  let a = 0, perim = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    a += poly[j].x * poly[i].y - poly[i].x * poly[j].y;
    perim += Math.hypot(poly[i].x - poly[j].x, poly[i].y - poly[j].y);
  }
  return { area: Math.abs(a) * 0.5, perim };
}

function assembleVectorImage(seg, graph, curves, outW, outH) {
  const areas = new Uint32Array(seg.palette.length);
  for (let i = 0; i < seg.labels.length; i++) areas[seg.labels[i]]++;

  let anyTrans = false;
  for (let i = 0; i < seg.palette.length; i++) {
    if (seg.palette[i].transparent && areas[i] > 0) { anyTrans = true; break; }
  }

  const uses = Array.from({ length: seg.palette.length }, () => []);
  for (let i = 0; i < graph.chains.length; i++) {
    const c = graph.chains[i];
    if (c.left !== OUTSIDE) uses[c.left].push({ chain: i, rev: false });
    if (c.right !== OUTSIDE) uses[c.right].push({ chain: i, rev: true });
  }

  const invScale = 1 / Math.max(1, seg.scale || 1);
  const shapes = [];
  for (let label = 0; label < uses.length; label++) {
    const entry = seg.palette[label];
    if (entry.transparent || !uses[label].length) continue;
    const loops = linkLoops(graph, uses[label]);
    const outers = [], holes = [], holeInfo = [];
    for (const lp of loops) {
      const gArea = loopGridArea(graph, lp);
      const path = scalePath(buildPath(curves, lp), invScale);
      // 剔除坍缩成零面积/亚像素薄缝的退化环（面积 < 0.45 px² 或平均厚度 < 0.14 px），杜绝零面积残渣路径
      const pm = polyMetrics(flattenPath(path, 0.5));
      const avgThick = pm.perim > 1e-6 ? (2 * pm.area / pm.perim) : 0;
      if (pm.area < 0.45 || avgThick < 0.14) continue;
      if (gArea < 0) {
        outers.push(path);
      } else {
        holes.push(path);
        const info = inspectHoleInterior(seg, graph, lp);
        holeInfo.push({
          isTrans: anyTrans && info.hasTransparent,
          sample: info.samplePt ? { x: info.samplePt.x * invScale, y: info.samplePt.y * invScale, label: info.samplePt.label } : null
        });
      }
    }
    if (!outers.length) continue;
    shapes.push({
      rgb: entry.rgb,
      alpha: entry.alpha,
      gradient: entry.gradient || null,
      label,
      outers,
      holes,
      holeInfo,
      area: areas[label]
    });
  }
  shapes.sort((a, b) => b.area - a.area);
  return { width: outW, height: outH, shapes };
}

function formatNum(v, precision = 2) {
  const factor = precision === 1 ? 10 : precision === 3 ? 1000 : 100;
  const r = Math.round(v * factor) / factor;
  if (Object.is(r, -0) || r === 0) return '0';
  return String(r);
}

function pathsToD(paths, precision = 2) {
  const parts = [];
  for (const p of paths) {
    parts.push('M' + formatNum(p.start.x, precision) + ' ' + formatNum(p.start.y, precision));
    for (const s of p.segs) {
      if (s.type === 'L') {
        parts.push('L' + formatNum(s.end.x, precision) + ' ' + formatNum(s.end.y, precision));
      } else {
        parts.push(
          'C' + formatNum(s.c1.x, precision) + ' ' + formatNum(s.c1.y, precision) +
          ' ' + formatNum(s.c2.x, precision) + ' ' + formatNum(s.c2.y, precision) +
          ' ' + formatNum(s.end.x, precision) + ' ' + formatNum(s.end.y, precision)
        );
      }
    }
    parts.push('Z');
  }
  return parts.join('');
}

function vectorImageToSvg(img, opts = {}) {
  const layout = opts.layout === 'stacked' ? 'stacked' : 'cutout';
  const groupByColor = opts.groupByColor !== false;
  const precision = opts.precision ?? 2;
  const strokeWidth = Number(opts.strokeWidth || 0);

  // 统一执行外轮廓-孔洞精确归属配对：
  // cutout+groupByColor 下按颜色包入 <g id="#rrggbbff">，但每个连通图形（外轮廓 + 自身孔洞）保持独立 <path>，
  // 在 Illustrator / Figma / Inkscape 中既可按色组管理，又可单独点选拖拽每个字母、耳朵或图形而不连带整层！
  const pathBbox = (path) => {
    let minX = path.start.x, maxX = path.start.x, minY = path.start.y, maxY = path.start.y;
    const grow = (pt) => {
      if (pt.x < minX) minX = pt.x; if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y; if (pt.y > maxY) maxY = pt.y;
    };
    for (const seg of path.segs) {
      if (seg.type === 'C') { grow(seg.c1); grow(seg.c2); }
      grow(seg.end);
    }
    return { minX, maxX, minY, maxY, area: (maxX - minX) * (maxY - minY) };
  };

  const shapeMeta = img.shapes.map(s => {
    const boxes = s.outers.map(o => pathBbox(o));
    return {
      s,
      flats: s.outers.map(o => flattenPath(o, 0.5)),
      boxes,
      bboxes: boxes.map(b => b.area)
    };
  });
  const metaByLabel = new Map();
  for (const m of shapeMeta) metaByLabel.set(m.s.label, m);

  const gradDefs = [];
  const pathLines = [];

  const buildGradDef = (g) => {
    const gid = `vg${gradDefs.length}`;
    const stopsXml = g.stops
      .map(st => `<stop offset="${Math.round(st.offset * 100)}%" stop-color="${rgbToHex(st.rgb)}"/>`)
      .join('');
    if (g.type === 'radial') {
      gradDefs.push(
        `<radialGradient id="${gid}" gradientUnits="userSpaceOnUse" cx="${formatNum(g.cx, 2)}" cy="${formatNum(g.cy, 2)}" r="${formatNum(g.r, 2)}">${stopsXml}</radialGradient>`
      );
    } else {
      gradDefs.push(
        `<linearGradient id="${gid}" gradientUnits="userSpaceOnUse" x1="${formatNum(g.x1, 2)}" y1="${formatNum(g.y1, 2)}" x2="${formatNum(g.x2, 2)}" y2="${formatNum(g.y2, 2)}">${stopsXml}</linearGradient>`
      );
    }
    return gid;
  };

  const matchHoles = (m, omitSafeStacked) => {
    const { s, flats, boxes, bboxes } = m;
    const holesOf = s.outers.map(() => []);
    for (let hi = 0; hi < s.holes.length; hi++) {
      const h = s.holes[hi];
      const hInfo = s.holeInfo[hi];
      const probe = flattenPath(h, 0.5);
      if (!probe.length) continue;
      // 优先使用孔洞扫描线真实内部点 hInfo.sample（严格在孔内，绝不落于边界引发 pointInPoly 假阴性）
      const candPts = [];
      if (hInfo && hInfo.sample) candPts.push(hInfo.sample);
      if (probe.length > 1) candPts.push({ x: (probe[0].x + probe[1].x) * 0.5, y: (probe[0].y + probe[1].y) * 0.5 });
      candPts.push(probe[0]);
      let owner = -1, bestArea = Infinity;
      for (const p of candPts) {
        for (let oi = 0; oi < s.outers.length; oi++) {
          const b = boxes[oi];
          if (p.x < b.minX - 1 || p.x > b.maxX + 1 || p.y < b.minY - 1 || p.y > b.maxY + 1) continue;
          if (bboxes[oi] < bestArea && pointInPoly(flats[oi], p)) {
            bestArea = bboxes[oi];
            owner = oi;
          }
        }
        if (owner >= 0) break;
      }
      if (owner < 0) {
        if (omitSafeStacked || !s.outers.length) continue;
        // 兜底：仅在包围盒覆盖探测点 p 的外轮廓中取最小者（绝不误挂到远处无关小块）
        const p = candPts[0];
        let bestB = Infinity;
        for (let oi = 0; oi < s.outers.length; oi++) {
          const b = boxes[oi];
          if (p.x >= b.minX - 2 && p.x <= b.maxX + 2 && p.y >= b.minY - 2 && p.y <= b.maxY + 2 && bboxes[oi] < bestB) {
            bestB = bboxes[oi];
            owner = oi;
          }
        }
        if (owner < 0) continue;
      }

      if (omitSafeStacked) {
        let safeToOmit = false;
        if (!hInfo.isTrans && hInfo.sample) {
          const innerMeta = metaByLabel.get(hInfo.sample.label);
          if (innerMeta) {
            let innerOwnerArea = Infinity;
            for (let j = 0; j < innerMeta.s.outers.length; j++) {
              if (innerMeta.bboxes[j] < innerOwnerArea && pointInPoly(innerMeta.flats[j], hInfo.sample)) {
                innerOwnerArea = innerMeta.bboxes[j];
              }
            }
            if (innerOwnerArea < bboxes[owner]) safeToOmit = true;
          }
        }
        if (safeToOmit) continue;
      }
      holesOf[owner].push(h);
    }
    return holesOf;
  };

  if (layout === 'cutout' && groupByColor) {
    for (const m of shapeMeta) {
      const { s, bboxes } = m;
      if (!s.outers.length) continue;
      const holesOf = matchHoles(m, false);
      const order = s.outers.map((_, oi) => oi).sort((a, b) => bboxes[b] - bboxes[a]);
      const opAttr = s.alpha < 255 ? ` opacity="${formatNum(s.alpha / 255, 2)}"` : '';
      if (s.gradient) {
        const gid = buildGradDef(s.gradient);
        const strokeAttr = strokeWidth > 0
          ? ` stroke="url(#${gid})" stroke-width="${formatNum(strokeWidth, 2)}" stroke-linejoin="round"`
          : '';
        for (const oi of order) {
          pathLines.push(`<path fill="url(#${gid})" fill-rule="evenodd"${opAttr}${strokeAttr} d="${pathsToD([s.outers[oi], ...holesOf[oi]], precision)}"/>`);
        }
      } else {
        const hex = rgbToHex(s.rgb);
        const aHex = Math.max(0, Math.min(255, Math.round(s.alpha))).toString(16).padStart(2, '0');
        const strokeAttr = strokeWidth > 0
          ? ` stroke="${hex}" stroke-width="${formatNum(strokeWidth, 2)}" stroke-linejoin="round"`
          : '';
        // 保持直出 non-premultiplied RGB + opacity，逐独立图形发射 <path> 并归入 <g id="#rrggbbff">
        const innerPaths = order.map(oi =>
          `<path fill="${hex}" fill-rule="evenodd"${opAttr}${strokeAttr} d="${pathsToD([s.outers[oi], ...holesOf[oi]], precision)}"/>`
        );
        pathLines.push(`<g id="${hex}${aHex}">\n${innerPaths.join('\n')}\n</g>`);
      }
    }
  } else {
    const loose = [];
    for (const m of shapeMeta) {
      const { s, bboxes } = m;
      const holesOf = matchHoles(m, layout === 'stacked');
      for (let oi = 0; oi < s.outers.length; oi++) {
        loose.push({ area: bboxes[oi], rgb: s.rgb, alpha: s.alpha, gradient: s.gradient, paths: [s.outers[oi], ...holesOf[oi]] });
      }
    }
    if (layout === 'stacked') loose.sort((a, b) => b.area - a.area);
    for (const it of loose) {
      const opAttr = it.alpha < 255 ? ` opacity="${formatNum(it.alpha / 255, 2)}"` : '';
      if (it.gradient) {
        const gid = buildGradDef(it.gradient);
        const strokeAttr = strokeWidth > 0
          ? ` stroke="url(#${gid})" stroke-width="${formatNum(strokeWidth, 2)}" stroke-linejoin="round"`
          : '';
        pathLines.push(`<path fill="url(#${gid})" fill-rule="evenodd"${opAttr}${strokeAttr} d="${pathsToD(it.paths, precision)}"/>`);
      } else {
        const hex = rgbToHex(it.rgb);
        const strokeAttr = strokeWidth > 0
          ? ` stroke="${hex}" stroke-width="${formatNum(strokeWidth, 2)}" stroke-linejoin="round"`
          : '';
        pathLines.push(`<path fill="${hex}" fill-rule="evenodd"${opAttr}${strokeAttr} d="${pathsToD(it.paths, precision)}"/>`);
      }
    }
  }

  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${img.width}" height="${img.height}" viewBox="0 0 ${img.width} ${img.height}">`
  ];
  if (gradDefs.length) {
    lines.push('<defs>' + gradDefs.join('') + '</defs>');
  }
  for (const pl of pathLines) lines.push(pl);
  lines.push('</svg>');
  return lines.join('\n');
}

/* ==================== 9. 对外统一入口（含参数推演与协作式让帧） ==================== */

function deriveParams(w, h, upscale, opts) {
  const kind = opts.kind || 'art_blended';
  const quality = opts.quality || 'medium';
  const up = Math.max(1, upscale);
  const scale = Math.sqrt(Math.max(1, (w * h) / (500 * 500)));

  let area, tol, smooth;
  if (kind === 'photo') {
    if (quality === 'high') { area = 6; tol = 0.6; smooth = 2; }
    else if (quality === 'low') { area = 60; tol = 1.4; smooth = 4; }
    else { area = 20; tol = 0.9; smooth = 3; }
  } else {
    if (quality === 'high') { area = 3.5; tol = 0.36; smooth = 2.5; }
    else if (quality === 'low') { area = 24; tol = 0.95; smooth = 4.5; }
    else { area = 9; tol = 0.53; smooth = 3.2; }
  }

  if (kind === 'art_flat') { area *= 0.5; tol *= 1.8; smooth += 1; }

  const size = Math.max(w, h);
  const small = Math.max(0.35, Math.min(1.0, size / 256));
  const tolScale = Math.max(0.15, Math.min(6.0, Number(opts.toleranceScale ?? 1.0)));
  const smoothScale = Math.max(0, Math.min(4.0, Number(opts.smoothing ?? 1.0)));
  const finalTol = Math.max(0.08, opts.tolerance > 0 ? Number(opts.tolerance) : tol * small * tolScale);
  const finalArea = opts.minArea > 0 ? Number(opts.minArea) : area * scale;

  const aaRejection = opts.aaRejection || (kind === 'art_flat' ? 'none' : kind === 'photo' ? 'aggressive' : 'moderate');
  const modeFilterPasses = aaRejection === 'none' ? 0 : aaRejection === 'aggressive' ? 2 : 1;

  const aaEngine = opts.aaEngine !== undefined ? !!opts.aaEngine : (kind !== 'art_flat');
  const detectCornersOn = opts.detectCorners !== false;
  const cornerAngleDeg = detectCornersOn
    ? Math.max(60, Math.min(175, Number(opts.cornerAngle ?? 120)))
    : 0;

  return {
    minRegionArea: Math.max(1, Math.round(finalArea * up * up)),
    modeFilterPasses,
    mrfBeta: kind === 'art_flat' ? 0 : (quality === 'high' ? 3.2 : quality === 'low' ? 7.5 : 5.2),
    mrfPasses: kind === 'art_flat' ? 0 : (quality === 'low' ? 2 : 1),
    smoothPasses: Math.max(0, Math.round(smooth * smoothScale * up * up * 0.85)),
    l1Iters: kind === 'art_flat' ? 0 : Math.round((quality === 'high' ? 14 : quality === 'low' ? 24 : 18) * Math.min(1.5, smoothScale)),
    l1AngleWeight: quality === 'high' ? 0.28 : quality === 'low' ? 0.50 : 0.38,
    l1PriorWeight: quality === 'high' ? 0.10 : quality === 'low' ? 0.20 : 0.14,
    l1DeadZone: quality === 'high' ? 0.34 : quality === 'low' ? 0.60 : 0.44,
    fitTolerance: finalTol * up,
    cornerAngleDeg,
    cornerSpan: Math.round(4 * up),
    curves: opts.curves === 'lines' ? 'lines' : 'curves',
    mergeByColor: kind === 'photo',
    snapEdges: aaEngine,
    blendAware: kind !== 'photo' && aaRejection !== 'none',
    cleanLines: opts.cleanLines !== false,
    fitCircles: opts.fitCircles !== false,
    fitGradients: opts.fitGradients !== undefined ? !!opts.fitGradients : (kind === 'art_blended')
  };
}

function chooseUpscale(w, h, opts) {
  const kind = opts.kind || 'art_blended';
  const aaEngine = opts.aaEngine !== undefined ? !!opts.aaEngine : (kind !== 'art_flat');
  if (!aaEngine || kind === 'art_flat') return 1;
  if (opts.upscale && Number(opts.upscale) >= 1) {
    const req = Math.min(3, Math.round(Number(opts.upscale)));
    return (w * req * h * req <= 9000000) ? req : (w * 2 * h * 2 <= 9000000 ? 2 : 1);
  }
  const m = Math.max(w, h);
  let up = 1;
  if (kind === 'photo') up = m <= 800 ? 2 : 1;
  else if (m <= 400) up = 3;
  else if (m <= 1600) up = 2;
  else up = 1;
  while (up > 1 && w * up * h * up > 8500000) up--;
  return up;
}

const nextTick = () => new Promise(r => setTimeout(r, 0));

/**
 * 同步/异步通用核心：把 RGBA 位图矢量化为洁净亚像素共享边界 SVG
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {object} opts
 * @returns {Promise<{svg:string, colors:number, chains:number, shapes:number, upscale:number, palette:number[][], ms:number}>}
 */
export async function vectorizePrecision(rgba, width, height, opts = {}) {
  if (!rgba || !Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('无效的输入图像尺寸');
  }
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const yieldUI = opts.yieldUI !== false && typeof setTimeout === 'function';
  const maybeYield = async () => { if (yieldUI) await nextTick(); };

  const kind = opts.kind || 'art_blended';
  const quality = opts.quality || 'medium';
  const wantDenoise = opts.denoise !== undefined
    ? !!opts.denoise
    : (kind === 'photo');

  onProgress?.(8, '分析感知调色板');
  await maybeYield();
  const srcClean = wantDenoise ? medianFilterRgba(rgba, width, height, quality === 'low' ? 2 : 1) : rgba;

  const palette = (Array.isArray(opts.palette) && opts.palette.length)
    ? opts.palette
    : choosePalette(srcClean, width, height, { kind, quality, numColors: opts.numColors || 0 });

  const up = chooseUpscale(width, height, opts);
  const params = deriveParams(width, height, up, opts);

  onProgress?.(26, up > 1 ? `抗锯齿 ×${up} 超采样与分割` : '抗锯齿解混与分割');
  await maybeYield();
  const upImg = up > 1 ? upscaleRgba(srcClean, width, height, up) : { data: srcClean, width, height };
  const seg = segmentFromPalette(upImg.data, upImg.width, upImg.height, palette, params.blendAware);
  seg.scale = up;

  onProgress?.(46, '保边正则与清理碎屑');
  await maybeYield();
  if (params.blendAware && kind !== 'photo') {
    suppressSandwichedEdges(seg, upImg.data);
  }
  if (params.mrfPasses > 0 && params.mrfBeta > 0) {
    mrfRefineLabels(seg, upImg.data, params.mrfBeta, params.mrfPasses);
  }
  for (let i = 0; i < params.modeFilterPasses; i++) {
    modeFilterLabels(seg.labels, seg.width, seg.height);
  }
  for (let r = 0; r < 4; r++) {
    if (mergeSmallRegions(seg, params.minRegionArea, params.mergeByColor) === 0) break;
  }
  compactPalette(seg);

  const flexiblePalette = opts.flexiblePalette !== undefined ? !!opts.flexiblePalette : (kind === 'art_blended');
  if (flexiblePalette && !opts.palette && kind !== 'art_flat') {
    refineComponentColors(seg, upImg.data, quality, { clusterDE: opts.clusterDE });
    compactPalette(seg);
  }

  // 可选用户自定义透明色（来自 v9.5 调色板交互，允许一键去除任意彩色背景）
  let strippedBgRgb = null;
  if (Array.isArray(opts.transparentColors) && opts.transparentColors.length) {
    for (const tc of opts.transparentColors) {
      if (!Array.isArray(tc) || tc.length < 3) continue;
      for (const e of seg.palette) {
        if (e.transparent) continue;
        const dr = e.rgb[0] - tc[0], dg = e.rgb[1] - tc[1], db = e.rgb[2] - tc[2];
        if (dr * dr + dg * dg + db * db <= 16 * 16) {
          if (!strippedBgRgb) strippedBgRgb = [...e.rgb];
          e.transparent = true;
        }
      }
    }
  } else if (opts.dropWhiteBg) {
    const res = stripBorderWhiteBackground(seg, opts.whiteBgMin ?? 244);
    if (res) strippedBgRgb = res.strippedRgb;
  } else if (opts.removeBackground) {
    const dom = borderDominantLabel(seg);
    if (dom.ratio >= 0.45 && !seg.palette[dom.label].transparent) {
      strippedBgRgb = [...seg.palette[dom.label].rgb];
      seg.palette[dom.label].transparent = true;
    }
  }

  let gradStats = { total: 0, linear: 0, radial: 0 };
  if (params.fitGradients && !opts.palette) {
    onProgress?.(56, '识别与拟合线性 / 径向渐变');
    await maybeYield();
    gradStats = detectAndFitGradients(seg, srcClean, width, height);
  }

  onProgress?.(64, '构建共享边界拓扑');
  await maybeYield();
  const graph = buildBoundaryGraph(seg);

  onProgress?.(76, '亚像素反解与交汇点松弛');
  await maybeYield();
  const snapper = params.snapEdges ? createSnapper(seg, srcClean, width, height, strippedBgRgb) : null;
  const prepared = new Array(graph.chains.length);
  for (let i = 0; i < graph.chains.length; i++) {
    prepared[i] = prepareChainGeometry(graph.chains[i], params, snapper);
  }
  if (params.snapEdges) {
    relaxJunctions(graph, prepared, seg.width, seg.height, up);
  }

  onProgress?.(85, 'L1 转角精修与曲线合段');
  await maybeYield();
  const curves = new Array(graph.chains.length);
  for (let i = 0; i < graph.chains.length; i++) {
    curves[i] = finalizeChainCurve(prepared[i], params, up);
  }

  onProgress?.(92, '组装共享边界 SVG');
  await maybeYield();
  const vecImg = assembleVectorImage(seg, graph, curves, width, height);
  const layout = opts.layout === 'stacked' ? 'stacked' : 'cutout';
  const strokeWidth = opts.strokeWidth !== undefined
    ? Number(opts.strokeWidth)
    : (layout === 'cutout' && opts.strokeComp ? 0.15 : 0);

  const svg = vectorImageToSvg(vecImg, {
    layout,
    groupByColor: opts.groupByColor !== undefined ? !!opts.groupByColor : (layout === 'cutout'),
    precision: opts.precision ?? 2,
    strokeWidth
  });

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    svg,
    colors: seg.palette.filter(e => !e.transparent).length,
    gradients: gradStats.total,
    linearGradients: gradStats.linear,
    radialGradients: gradStats.radial,
    chains: graph.chains.length,
    shapes: vecImg.shapes.length,
    upscale: up,
    palette: seg.palette.filter(e => !e.transparent).map(e => e.rgb),
    ms: t1 - t0
  };
}
