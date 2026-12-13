/* ============================================================
 * 软件图标生成核心模块（v9.2 Icon Studio）
 *
 * 职责：
 *  1. 主体包围盒检测（支持去白底透明扫描 & 不去白底背景差分）
 *  2. 严格 1:1 正方形构图规划（紧贴主体留安全边距 / 保持原构图）
 *  3. 多步倍半降采样（保护 16/32/48px 小图标边缘清晰度）
 *  4. 纯色底板、圆角裁切与高保真 PNG 输出
 *  5. 零依赖标准 Windows .ico（PNG-in-ICO 多帧）二进制封装
 * ============================================================ */

import { removeSolidBackground } from './matte.js';

export const ICO_SIZES = [16, 32, 48, 64, 128, 256];
export const ICNS_SIZES = [16, 32, 48, 64, 128, 256, 512, 1024];
export const ICNS_CHUNKS = [
  { type: 'icp4', size: 16 },
  { type: 'ic11', size: 32 },
  { type: 'icp5', size: 32 },
  { type: 'ic12', size: 64 },
  { type: 'icp6', size: 48 },
  { type: 'ic07', size: 128 },
  { type: 'ic13', size: 256 },
  { type: 'ic08', size: 256 },
  { type: 'ic14', size: 512 },
  { type: 'ic09', size: 512 },
  { type: 'ic10', size: 1024 }
];
export const ZIP_PNG_SIZES = [16, 32, 48, 64, 128, 192, 256, 512, 1024];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * 采样四边不透明边缘像素的中位数 RGB（用于「不去白底」模式下补齐非 1:1 画布与背景差分）
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} w
 * @param {number} h
 * @returns {[number, number, number]}
 */
export function sampleBorderColor(rgba, w, h) {
  const rs = [], gs = [], bs = [];
  const stepX = Math.max(1, Math.floor(w / 48));
  const stepY = Math.max(1, Math.floor(h / 48));
  const push = (x, y) => {
    const i = (y * w + x) * 4;
    if (rgba[i + 3] < 200) return;
    rs.push(rgba[i]);
    gs.push(rgba[i + 1]);
    bs.push(rgba[i + 2]);
  };
  for (let x = 0; x < w; x += stepX) { push(x, 0); push(x, h - 1); }
  for (let y = 1; y < h - 1; y += stepY) { push(0, y); push(w - 1, y); }
  if (!rs.length) return [255, 255, 255];
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const mid = rs.length >> 1;
  return [rs[mid], gs[mid], bs[mid]];
}

export function rgbArrToHex([r, g, b]) {
  return '#' + [r, g, b].map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');
}

/**
 * 扫描图像主体包围盒
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} w
 * @param {number} h
 * @param {{ mode?: 'alpha'|'color', alphaThreshold?: number, bgColor?: number[]|null, colorTol?: number }} opts
 * @returns {{ x: number, y: number, w: number, h: number, empty: boolean }}
 */
export function findSubjectBounds(rgba, w, h, opts = {}) {
  const {
    mode = 'alpha',
    alphaThreshold = 16,
    bgColor = null,
    colorTol = 20
  } = opts;

  let minX = w, minY = h, maxX = -1, maxY = -1;
  if (mode === 'color') {
    const [br, bg, bb] = bgColor || sampleBorderColor(rgba, w, h);
    const tolSq = colorTol * colorTol * 3;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const i = (row + x) * 4;
        if (rgba[i + 3] < alphaThreshold) continue;
        const dr = rgba[i] - br, dg = rgba[i + 1] - bg, db = rgba[i + 2] - bb;
        if (dr * dr + dg * dg + db * db > tolSq) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
  } else {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        if (rgba[(row + x) * 4 + 3] >= alphaThreshold) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, w, h, empty: true };
  }
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, empty: false };
}

/**
 * 纯数学计算严格 1:1 正方形裁切与居中绘制矩形（不拉伸、不变形）
 * @param {number} srcW
 * @param {number} srcH
 * @param {{ x: number, y: number, w: number, h: number, empty?: boolean }} bounds
 * @param {number} targetSize
 * @param {{ fitMode?: 'crop'|'contain', paddingPct?: number }} opts
 */
export function computeSquarePlan(srcW, srcH, bounds, targetSize, opts = {}) {
  const size = clamp(Math.round(Number(targetSize) || 512), 16, 2048);
  const fitMode = opts.fitMode === 'contain' ? 'contain' : 'crop';
  const paddingPct = clamp(Number(opts.paddingPct ?? 8), 0, 35);

  const useCrop = fitMode === 'crop' && bounds && !bounds.empty && bounds.w > 0 && bounds.h > 0;
  const sx = useCrop ? bounds.x : 0;
  const sy = useCrop ? bounds.y : 0;
  const sw = useCrop ? bounds.w : srcW;
  const sh = useCrop ? bounds.h : srcH;

  const inner = Math.max(1, size * (1 - (2 * paddingPct) / 100));
  const scale = Math.min(inner / Math.max(1, sw), inner / Math.max(1, sh));
  const dw = sw * scale;
  const dh = sh * scale;
  const dx = (size - dw) / 2;
  const dy = (size - dh) / 2;

  return { size, sx, sy, sw, sh, dx, dy, dw, dh, paddingPct, fitMode };
}

/**
 * 零依赖封装标准 Windows .ico（PNG-in-ICO 格式，支持 16–256px 透明通道）
 * @param {Array<{ size: number, bytes: Uint8Array }>} frames
 * @returns {Uint8Array}
 */
export function buildIcoBytes(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('ICO 封装至少需要一帧 PNG 数据');
  }
  const count = frames.length;
  const headerSize = 6 + count * 16;
  let totalBytes = headerSize;
  for (const f of frames) totalBytes += f.bytes.length;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  // ICONDIR (6 bytes)
  view.setUint16(0, 0, true);     // idReserved = 0
  view.setUint16(2, 1, true);     // idType = 1 (ICO)
  view.setUint16(4, count, true); // idCount

  let offset = headerSize;
  for (let i = 0; i < count; i++) {
    const f = frames[i];
    const sz = Math.round(f.size);
    const entry = 6 + i * 16;
    out[entry] = sz >= 256 ? 0 : sz;      // bWidth (0 表示 256)
    out[entry + 1] = sz >= 256 ? 0 : sz;  // bHeight
    out[entry + 2] = 0;                   // bColorCount
    out[entry + 3] = 0;                   // bReserved
    view.setUint16(entry + 4, 1, true);   // wPlanes
    view.setUint16(entry + 6, 32, true);  // wBitCount (RGBA)
    view.setUint32(entry + 8, f.bytes.length, true); // dwBytesInRes
    view.setUint32(entry + 12, offset, true);        // dwImageOffset
    out.set(f.bytes, offset);
    offset += f.bytes.length;
  }
  return out;
}

export function buildIcoBlob(frames) {
  return new Blob([buildIcoBytes(frames)], { type: 'image/x-icon' });
}

/* ==================== 零依赖标准 macOS .icns 二进制封装 ==================== */

/**
 * 零依赖封装标准 Apple Icon Image (.icns) 文件（现代 PNG OSType 块：icp4–ic10，含 1x + Retina @2x）
 * @param {Array<{ size: number, bytes: Uint8Array }>} frames
 * @returns {Uint8Array}
 */
export function buildIcnsBytes(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('ICNS 封装至少需要一帧 PNG 数据');
  }
  const bySize = new Map();
  for (const f of frames) {
    if (f && f.bytes && f.bytes.length) bySize.set(Math.round(f.size), new Uint8Array(f.bytes));
  }
  const chunks = [];
  for (const spec of ICNS_CHUNKS) {
    const bytes = bySize.get(spec.size);
    if (bytes) chunks.push({ type: spec.type, bytes });
  }
  if (!chunks.length) {
    throw new Error('ICNS 封装未匹配到受支持的尺寸帧（需 16/32/48/64/128/256/512/1024）');
  }

  let total = 8;
  for (const ch of chunks) total += 8 + ch.bytes.length;

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  // 全局文件头：'icns' + 大端总字节数
  out[0] = 0x69; out[1] = 0x63; out[2] = 0x6e; out[3] = 0x73;
  view.setUint32(4, total, false);

  let pos = 8;
  for (const ch of chunks) {
    for (let k = 0; k < 4; k++) out[pos + k] = ch.type.charCodeAt(k) & 0x7f;
    view.setUint32(pos + 4, 8 + ch.bytes.length, false);
    out.set(ch.bytes, pos + 8);
    pos += 8 + ch.bytes.length;
  }
  return out;
}

export function buildIcnsBlob(frames) {
  return new Blob([buildIcnsBytes(frames)], { type: 'image/icns' });
}

/**
 * 将 SVG 主体内部填充/描边统一转为单色（用于深色/浅色工具栏图标或开发者 currentColor 图标）
 */
export function applySvgMonochrome(svgInner, colorMode) {
  if (!colorMode || colorMode === 'color') return svgInner;
  const target = colorMode === 'light' ? '#ffffff' : colorMode === 'current' ? 'currentColor' : '#111827';
  let out = String(svgInner || '');
  out = out.replace(/<(linearGradient|radialGradient)\b[\s\S]*?<\/\1>/gi, '');
  out = out.replace(/<defs>\s*<\/defs>/gi, '');
  out = out.replace(/\bfill\s*=\s*["'](?!none\b)[^"']*["']/gi, `fill="${target}"`);
  out = out.replace(/\bstroke\s*=\s*["'](?!none\b)[^"']*["']/gi, `stroke="${target}"`);
  // 对未显式声明 fill 的纯路径元素补齐 fill
  out = out.replace(/<(path|rect|circle|ellipse|polygon|polyline)\b(?![^>]*\bfill=)([^>]*?)(\/?)>/gi,
    `<$1 fill="${target}"$2$3>`);
  return out;
}

/* ==================== Apple / Figma 连续曲率超椭圆（Squircle） ==================== */

/**
 * 生成 iOS / macOS / Figma 风格的连续曲率超椭圆（Squircle）纯三次贝塞尔 SVG 路径。
 * 每个角由「G2 曲率平滑入肩 + 中心圆弧 + 对称出肩」三段 C 组成，兼容所有 SVG 与 Canvas Path2D。
 * @param {number} size 正方形边长
 * @param {number} radiusPct 圆角百分比（0–50，iOS 标准约 22.37%）
 * @param {number} smoothing 曲率平滑度（0=标准圆角，0.6=Apple iOS 预设，1=最大平滑）
 * @returns {string} SVG path `d` 字符串
 */
export function buildSquircleSvgPath(size, radiusPct = 22.37, smoothing = 0.6) {
  const S = Math.max(1, Number(size) || 512);
  const pct = clamp(Number(radiusPct) || 0, 0, 50);
  const r = (S * pct) / 100;
  const f = fmtSvgNum;

  if (r <= 0.25) {
    return `M0 0H${f(S)}V${f(S)}H0Z`;
  }
  const K = 0.5522847498307936;
  if (pct >= 50 || r >= S * 0.5 - 0.1) {
    const h = S * 0.5, k = h * K;
    return [
      `M${f(h)} 0`,
      `C${f(h + k)} 0 ${f(S)} ${f(h - k)} ${f(S)} ${f(h)}`,
      `C${f(S)} ${f(h + k)} ${f(h + k)} ${f(S)} ${f(h)} ${f(S)}`,
      `C${f(h - k)} ${f(S)} 0 ${f(h + k)} 0 ${f(h)}`,
      `C0 ${f(h - k)} ${f(h - k)} 0 ${f(h)} 0Z`
    ].join('');
  }

  const s = clamp(Number(smoothing) || 0, 0, 1);
  const p = Math.min((1 + s) * r, S * 0.5);
  const effS = Math.max(0, p / r - 1);

  if (effS <= 1e-4) {
    const k = r * K;
    return [
      `M${f(r)} 0H${f(S - r)}`,
      `C${f(S - r + k)} 0 ${f(S)} ${f(r - k)} ${f(S)} ${f(r)}V${f(S - r)}`,
      `C${f(S)} ${f(S - r + k)} ${f(S - r + k)} ${f(S)} ${f(S - r)} ${f(S)}H${f(r)}`,
      `C${f(r - k)} ${f(S)} 0 ${f(S - r + k)} 0 ${f(S - r)}V${f(r)}`,
      `C0 ${f(r - k)} ${f(r - k)} 0 ${f(r)} 0Z`
    ].join('');
  }

  // 右上角局部坐标（以角点为原点，沿顺时针从 (-p, 0) 到 (0, p)）
  const theta = (Math.PI / 4) * effS;
  const sinT = Math.sin(theta), cosT = Math.cos(theta);
  const arcAngle = Math.PI * 0.5 - 2 * theta;
  const kArc = (4 / 3) * r * Math.tan(arcAngle / 4);

  const ax1 = -r + r * sinT, ay1 = r - r * cosT;
  const ax2 = -r + r * cosT, ay2 = r - r * sinT;

  const d2 = r * Math.tan(theta * 0.5);
  const qx = ax1 - d2 * cosT; // 切线与顶边 y=0 的交点横坐标
  const d1 = Math.max(1e-4, qx - (-p));

  const beta = 0.72;
  const alphaRaw = 1 - (1.5 * beta * beta * d2 * d2) / Math.max(1e-6, r * d1 * sinT);
  const alpha = clamp(alphaRaw, 0.35, 0.92);

  // 右上角三段贝塞尔局部控制点（相对角点 (S, 0)）
  const localSegs = [
    // 入肩：(-p, 0) -> (ax1, ay1)
    [
      [-p + alpha * d1, 0],
      [ax1 - beta * d2 * cosT, ay1 - beta * d2 * sinT],
      [ax1, ay1]
    ],
    // 中心圆弧：(ax1, ay1) -> (ax2, ay2)
    [
      [ax1 + kArc * cosT, ay1 + kArc * sinT],
      [ax2 - kArc * sinT, ay2 - kArc * cosT],
      [ax2, ay2]
    ],
    // 出肩（关于 45° 对角线对称）：(ax2, ay2) -> (0, p)
    [
      [ax2 + beta * d2 * sinT, ay2 + beta * d2 * cosT],
      [0, p - alpha * d1],
      [0, p]
    ]
  ];

  // 将右上角局部坐标旋转映射到四个角：TR(0°), BR(90°), BL(180°), TL(270°)
  const mapCorner = (corner, lx, ly) => {
    if (corner === 0) return [S + lx, ly];       // TR
    if (corner === 1) return [S - ly, S + lx];   // BR
    if (corner === 2) return [-lx, S - ly];      // BL
    return [ly, -lx];                             // TL
  };

  const emitCorner = (corner) => localSegs.map(([c1, c2, end]) => {
    const p1 = mapCorner(corner, c1[0], c1[1]);
    const p2 = mapCorner(corner, c2[0], c2[1]);
    const pe = mapCorner(corner, end[0], end[1]);
    return `C${f(p1[0])} ${f(p1[1])} ${f(p2[0])} ${f(p2[1])} ${f(pe[0])} ${f(pe[1])}`;
  }).join('');

  const parts = [`M${f(p)} 0`];
  if (S - 2 * p > 1e-3) parts.push(`H${f(S - p)}`);
  parts.push(emitCorner(0));
  if (S - 2 * p > 1e-3) parts.push(`V${f(S - p)}`);
  parts.push(emitCorner(1));
  if (S - 2 * p > 1e-3) parts.push(`H${f(p)}`);
  parts.push(emitCorner(2));
  if (S - 2 * p > 1e-3) parts.push(`V${f(p)}`);
  parts.push(emitCorner(3));
  parts.push('Z');
  return parts.join('');
}

/* ==================== 零依赖标准 PKZIP（Store 模式，适合 PNG/ICO/SVG 全套打包） ==================== */

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 零依赖封装标准 ZIP 归档（Store 模式，兼容 Windows/macOS/Linux 解压器与 UTF-8 文件名）
 * @param {Array<{ name: string, bytes: Uint8Array | string }>} entries
 * @returns {Uint8Array}
 */
export function buildZipBytes(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('ZIP 封装至少需要一个文件');
  }
  const encoder = new TextEncoder();
  const items = entries.map(e => {
    const nameBytes = encoder.encode(String(e.name || 'file').replace(/^\/+/, ''));
    const data = typeof e.bytes === 'string' ? encoder.encode(e.bytes) : new Uint8Array(e.bytes);
    return { nameBytes, data, crc: crc32(data), offset: 0 };
  });

  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  let localTotal = 0;
  let cdTotal = 0;
  for (const it of items) {
    it.offset = localTotal;
    localTotal += 30 + it.nameBytes.length + it.data.length;
    cdTotal += 46 + it.nameBytes.length;
  }

  const out = new Uint8Array(localTotal + cdTotal + 22);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const it of items) {
    view.setUint32(pos, 0x04034b50, true);      // Local file header signature
    view.setUint16(pos + 4, 20, true);          // Version needed (2.0)
    view.setUint16(pos + 6, 0x0800, true);      // UTF-8 filename flag
    view.setUint16(pos + 8, 0, true);           // Compression: 0 (Store)
    view.setUint16(pos + 10, dosTime, true);
    view.setUint16(pos + 12, dosDate, true);
    view.setUint32(pos + 14, it.crc, true);
    view.setUint32(pos + 18, it.data.length, true);
    view.setUint32(pos + 22, it.data.length, true);
    view.setUint16(pos + 26, it.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);          // Extra field length
    pos += 30;
    out.set(it.nameBytes, pos);
    pos += it.nameBytes.length;
    out.set(it.data, pos);
    pos += it.data.length;
  }

  const cdStart = pos;
  for (const it of items) {
    view.setUint32(pos, 0x02014b50, true);      // Central directory signature
    view.setUint16(pos + 4, 20, true);          // Version made by
    view.setUint16(pos + 6, 20, true);          // Version needed
    view.setUint16(pos + 8, 0x0800, true);      // UTF-8 flag
    view.setUint16(pos + 10, 0, true);          // Store
    view.setUint16(pos + 12, dosTime, true);
    view.setUint16(pos + 14, dosDate, true);
    view.setUint32(pos + 16, it.crc, true);
    view.setUint32(pos + 20, it.data.length, true);
    view.setUint32(pos + 24, it.data.length, true);
    view.setUint16(pos + 28, it.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true);          // Extra len
    view.setUint16(pos + 32, 0, true);          // Comment len
    view.setUint16(pos + 34, 0, true);          // Disk start
    view.setUint16(pos + 36, 0, true);          // Internal attrs
    view.setUint32(pos + 38, 0, true);          // External attrs
    view.setUint32(pos + 42, it.offset, true);  // Relative offset of local header
    pos += 46;
    out.set(it.nameBytes, pos);
    pos += it.nameBytes.length;
  }

  view.setUint32(pos, 0x06054b50, true);        // End of central directory
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, items.length, true);
  view.setUint16(pos + 10, items.length, true);
  view.setUint32(pos + 12, cdTotal, true);
  view.setUint32(pos + 16, cdStart, true);
  view.setUint16(pos + 20, 0, true);
  return out;
}

export function buildZipBlob(entries) {
  return new Blob([buildZipBytes(entries)], { type: 'application/zip' });
}

export function buildIconManifestJson(baseName = 'icon', sizes = ZIP_PNG_SIZES) {
  const clean = String(baseName || 'icon').replace(/[^\w\-\u4e00-\u9fa5]/g, '_') || 'icon';
  const icons = [
    { src: `${clean}.svg`, sizes: 'any', type: 'image/svg+xml' },
    ...sizes.map(s => ({
      src: `png/${clean}-${s}x${s}.png`,
      sizes: `${s}x${s}`,
      type: 'image/png',
      purpose: s >= 192 ? 'any maskable' : 'any'
    }))
  ];
  return JSON.stringify({ name: clean, icons }, null, 2) + '\n';
}

/**
 * 解析 SVG 根节点的 viewBox（缺省时回退到 width/height 或传入的参考尺寸）
 */
export function parseSvgViewBox(svgText, fallbackW = 512, fallbackH = 512) {
  const openMatch = String(svgText || '').match(/<svg\b[^>]*>/i);
  const tag = openMatch ? openMatch[0] : '';
  const vbMatch = tag.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
  if (vbMatch) {
    const nums = vbMatch[1].trim().split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      return { x: nums[0], y: nums[1], w: nums[2], h: nums[3] };
    }
  }
  const wm = tag.match(/\bwidth\s*=\s*["']\s*([0-9.]+)/i);
  const hm = tag.match(/\bheight\s*=\s*["']\s*([0-9.]+)/i);
  const w = wm && parseFloat(wm[1]) > 0 ? parseFloat(wm[1]) : Math.max(1, fallbackW);
  const h = hm && parseFloat(hm[1]) > 0 ? parseFloat(hm[1]) : Math.max(1, fallbackH);
  return { x: 0, y: 0, w, h };
}

function fmtSvgNum(v) {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) || r === 0 ? '0' : String(r);
}

/**
 * 将任意纯矢量 SVG 严格封装为 1:1 正方形 SVG 图标（支持紧贴主体裁切、安全留白、纯色底板与圆角裁切）
 * 绝不使用 <image> 位图套壳，保证导出为 100% 真矢量 SVG。
 *
 * @param {string} rawSvgText 源矢量 SVG 文本
 * @param {number} srcW 源图/包围盒参考宽度
 * @param {number} srcH 源图/包围盒参考高度
 * @param {{ x: number, y: number, w: number, h: number, empty?: boolean }} bounds 主体包围盒（在 srcW×srcH 坐标系下）
 * @param {{ size?: number, fitMode?: 'crop'|'contain', paddingPct?: number, bgMode?: 'remove'|'keep', plateBg?: string, borderColor?: number[], radiusPct?: number }} opts
 * @returns {{ svg: string, plan: ReturnType<typeof computeSquarePlan> }}
 */
export function buildSquareSvg(rawSvgText, srcW, srcH, bounds, opts = {}) {
  const text = String(rawSvgText || '').trim();
  const openMatch = text.match(/<svg\b[^>]*>/i);
  const closeIdx = text.toLowerCase().lastIndexOf('</svg>');
  if (!openMatch || closeIdx < 0) {
    throw new Error('无效的 SVG 源文本，无法封装为 1:1 矢量图标');
  }
  const innerStart = openMatch.index + openMatch[0].length;
  const inner = text.slice(innerStart, closeIdx).trim();

  const plan = computeSquarePlan(srcW, srcH, bounds, opts.size ?? 512, {
    fitMode: opts.fitMode,
    paddingPct: opts.paddingPct
  });
  const size = plan.size;
  const vb = parseSvgViewBox(text, srcW, srcH);

  // 将像素包围盒映射到源 SVG viewBox 坐标系
  const pxToVbX = vb.w / Math.max(1, srcW);
  const pxToVbY = vb.h / Math.max(1, srcH);
  const cropX = vb.x + plan.sx * pxToVbX;
  const cropY = vb.y + plan.sy * pxToVbY;
  const cropW = Math.max(1e-6, plan.sw * pxToVbX);
  const cropH = Math.max(1e-6, plan.sh * pxToVbY);

  const scale = Math.min(plan.dw / cropW, plan.dh / cropH);
  const tx = plan.dx + (plan.dw - cropW * scale) * 0.5 - cropX * scale;
  const ty = plan.dy + (plan.dh - cropH * scale) * 0.5 - cropY * scale;

  const radiusPct = clamp(Number(opts.radiusPct) || 0, 0, 50);
  const cornerShape = opts.cornerShape === 'squircle' ? 'squircle' : 'round';
  let defs = '';
  let clipOpen = '';
  let clipClose = '';
  if (radiusPct > 0) {
    let clipShape;
    if (radiusPct >= 50) {
      clipShape = `<circle cx="${fmtSvgNum(size / 2)}" cy="${fmtSvgNum(size / 2)}" r="${fmtSvgNum(size / 2)}"/>`;
    } else if (cornerShape === 'squircle') {
      const sqD = buildSquircleSvgPath(size, radiusPct, opts.cornerSmoothing ?? 0.6);
      clipShape = `<path d="${sqD}"/>`;
    } else {
      const r = (size * radiusPct) / 100;
      clipShape = `<rect x="0" y="0" width="${size}" height="${size}" rx="${fmtSvgNum(r)}" ry="${fmtSvgNum(r)}"/>`;
    }
    defs = `<defs><clipPath id="vk-icon-clip">${clipShape}</clipPath></defs>`;
    clipOpen = '<g clip-path="url(#vk-icon-clip)">';
    clipClose = '</g>';
  }

  let plate = '';
  const plateBg = opts.plateBg || 'transparent';
  if (plateBg !== 'transparent' && plateBg !== 'auto') {
    plate = `<rect width="${size}" height="${size}" fill="${plateBg}"/>`;
  } else if (opts.bgMode === 'keep') {
    const bgHex = rgbArrToHex(opts.borderColor || [255, 255, 255]);
    plate = `<rect width="${size}" height="${size}" fill="${bgHex}"/>`;
  }

  const styledInner = applySvgMonochrome(inner, opts.colorMode);
  const content = `<g transform="translate(${fmtSvgNum(tx)} ${fmtSvgNum(ty)}) scale(${fmtSvgNum(scale)})">${styledInner}</g>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${defs}${clipOpen}${plate}${content}${clipClose}</svg>`;
  return { svg, plan };
}

/* ==================== 浏览器 Canvas 渲染辅助 ==================== */

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

function roundedClipPath(ctx, size, radiusPct, cornerShape = 'round', cornerSmoothing = 0.6) {
  const pct = clamp(radiusPct, 0, 50);
  const r = pct / 100 * size;
  if (r <= 0.25) return;
  if (cornerShape === 'squircle' && pct < 50 && typeof Path2D !== 'undefined') {
    const d = buildSquircleSvgPath(size, pct, cornerSmoothing);
    ctx.clip(new Path2D(d));
    return;
  }
  ctx.beginPath();
  if (r >= size / 2 - 0.5) {
    ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  } else {
    ctx.moveTo(r, 0);
    ctx.arcTo(size, 0, size, size, r);
    ctx.arcTo(size, size, 0, size, r);
    ctx.arcTo(0, size, 0, 0, r);
    ctx.arcTo(0, 0, size, 0, r);
  }
  ctx.closePath();
  ctx.clip();
}

/**
 * 多步倍半降采样：目标尺寸小于源图 1/2 时逐级 0.5× 过渡，防止 16/32/48px 小图标锯齿闪烁
 */
function downscaleProgressive(srcCanvas, targetW, targetH) {
  const tw = Math.max(1, Math.round(targetW));
  const th = Math.max(1, Math.round(targetH));
  let cur = srcCanvas;
  while (cur.width > tw * 2 || cur.height > th * 2) {
    const nw = cur.width > tw * 2 ? Math.max(tw, Math.round(cur.width / 2)) : cur.width;
    const nh = cur.height > th * 2 ? Math.max(th, Math.round(cur.height / 2)) : cur.height;
    if (nw === cur.width && nh === cur.height) break;
    const next = makeCanvas(nw, nh);
    const ctx = next.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cur, 0, 0, nw, nh);
    cur = next;
  }
  if (cur.width === tw && cur.height === th) return cur;
  const out = makeCanvas(tw, th);
  const ctx = out.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cur, 0, 0, tw, th);
  return out;
}

/**
 * 保护图标内部封闭白色区域（如白星、白字、眼白、宇航服）：
 * 仅保留与画布四边连通的外部透明区域及其外围抗锯齿过渡带，内部被主体完全包围的像素恢复原图不透明。
 * @param {Uint8ClampedArray} srcRgba 原始 RGBA
 * @param {Uint8ClampedArray} matteRgba 去背景后的 RGBA（原地写回受保护像素）
 * @param {number} w
 * @param {number} h
 * @param {number} edgeBand 外围抗锯齿保留带宽（像素）
 */
export function protectInteriorFromMatte(srcRgba, matteRgba, w, h, edgeBand = 4) {
  const n = w * h;
  const ext = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0, tail = 0;

  const trySeed = (p) => {
    if (ext[p]) return;
    if (matteRgba[p * 4 + 3] <= 200) {
      ext[p] = 1;
      queue[tail++] = p;
    }
  };
  for (let x = 0; x < w; x++) { trySeed(x); trySeed((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { trySeed(y * w); trySeed(y * w + (w - 1)); }

  // 第一阶段：沿外部已扣空区域做 4 连通 BFS
  while (head < tail) {
    const p = queue[head++];
    const x = p % w, y = (p - x) / w;
    if (x > 0 && !ext[p - 1] && matteRgba[(p - 1) * 4 + 3] <= 128) { ext[p - 1] = 1; queue[tail++] = p - 1; }
    if (x + 1 < w && !ext[p + 1] && matteRgba[(p + 1) * 4 + 3] <= 128) { ext[p + 1] = 1; queue[tail++] = p + 1; }
    if (y > 0 && !ext[p - w] && matteRgba[(p - w) * 4 + 3] <= 128) { ext[p - w] = 1; queue[tail++] = p - w; }
    if (y + 1 < h && !ext[p + w] && matteRgba[(p + w) * 4 + 3] <= 128) { ext[p + w] = 1; queue[tail++] = p + w; }
  }

  // 第二阶段：从外部透明区向外扩张 edgeBand 像素，完整保留外轮廓抗锯齿半透明与去色溢出带
  const dist = new Uint8Array(n);
  head = 0;
  while (head < tail) {
    const p = queue[head++];
    const d = dist[p];
    if (d >= edgeBand) continue;
    const x = p % w, y = (p - x) / w;
    const nd = d + 1;
    const relax = (q) => {
      if (ext[q]) return;
      ext[q] = 1;
      dist[q] = nd;
      queue[tail++] = q;
    };
    if (x > 0) relax(p - 1);
    if (x + 1 < w) relax(p + 1);
    if (y > 0) relax(p - w);
    if (y + 1 < h) relax(p + w);
  }

  // 未与外部连通的内部区域：恢复原始不透明 RGB/Alpha（不误抠白星/眼白/图标白字）
  for (let p = 0; p < n; p++) {
    if (ext[p]) continue;
    const i = p * 4;
    matteRgba[i] = srcRgba[i];
    matteRgba[i + 1] = srcRgba[i + 1];
    matteRgba[i + 2] = srcRgba[i + 2];
    matteRgba[i + 3] = srcRgba[i + 3];
  }
  return matteRgba;
}

/**
 * 预处理阶段（只运行一次去白底 + 包围盒扫描，后续多尺寸导出直接复用）
 */
export function prepareIconWorkImage(srcImageData, opts = {}) {
  const bgMode = opts.bgMode === 'keep' ? 'keep' : 'remove';
  const keepInnerWhite = opts.keepInnerWhite !== false;
  const borderColor = sampleBorderColor(srcImageData.data, srcImageData.width, srcImageData.height);

  let workData = srcImageData;
  let detectedKey = borderColor;
  let hasTransparency = false;

  // 检查源图本身是否已经自带透明通道（例如 SVG 或透明 PNG）
  for (let i = 3; i < srcImageData.data.length; i += 16) {
    if (srcImageData.data[i] < 245) { hasTransparency = true; break; }
  }

  if (bgMode === 'remove') {
    if (!hasTransparency || opts.forceMatte) {
      const m = removeSolidBackground(srcImageData, {
        key: opts.key || null,
        tolerance: opts.tolerance ?? 30,
        softness: opts.softness ?? 18,
        erode: opts.erode ?? 1,
        feather: opts.feather ?? 1,
        despill: opts.despill ?? 0.6,
        despeckle: opts.despeckle ?? 12
      });
      if (keepInnerWhite) {
        const band = Math.max(3, (opts.erode ?? 1) + (opts.feather ?? 1) + 2);
        protectInteriorFromMatte(srcImageData.data, m.imageData.data, srcImageData.width, srcImageData.height, band);
      }
      workData = m.imageData;
      detectedKey = m.key;
    }
  }

  const bounds = findSubjectBounds(workData.data, workData.width, workData.height, {
    mode: bgMode === 'remove' ? 'alpha' : 'color',
    alphaThreshold: 16,
    bgColor: detectedKey,
    colorTol: 20
  });

  const workCanvas = makeCanvas(workData.width, workData.height);
  workCanvas.getContext('2d').putImageData(workData, 0, 0);

  return {
    workCanvas,
    workData,
    bounds,
    bgMode,
    borderColor,
    detectedKey,
    hadSourceAlpha: hasTransparency
  };
}

/**
 * 将已预处理好的工作图渲染为严格 N×N 正方形 Canvas
 */
export function renderSquareIconFromPrepared(prepared, targetSize, opts = {}) {
  const plan = computeSquarePlan(
    prepared.workData.width,
    prepared.workData.height,
    prepared.bounds,
    targetSize,
    { fitMode: opts.fitMode, paddingPct: opts.paddingPct }
  );
  const size = plan.size;

  // 先把裁切区域提取到独立画布，再经多步高质量缩放后落盘，确保小图标不失真
  const cropW = Math.max(1, Math.round(plan.sw));
  const cropH = Math.max(1, Math.round(plan.sh));
  const cropCanvas = makeCanvas(cropW, cropH);
  cropCanvas.getContext('2d').drawImage(
    prepared.workCanvas,
    plan.sx, plan.sy, plan.sw, plan.sh,
    0, 0, cropW, cropH
  );

  const scaled = downscaleProgressive(cropCanvas, Math.max(1, Math.round(plan.dw)), Math.max(1, Math.round(plan.dh)));

  const out = makeCanvas(size, size);
  const ctx = out.getContext('2d');
  ctx.save();
  roundedClipPath(ctx, size, Number(opts.radiusPct) || 0, opts.cornerShape || 'round', opts.cornerSmoothing ?? 0.6);

  // 底板填充逻辑：
  // - 不去白底：默认用原图边缘背景色补齐 1:1 画布，用户指定底色时优先用指定色
  // - 去白底：默认透明，用户选择白/黑/自定义底板时填充对应纯色
  const plateBg = opts.plateBg || 'transparent';
  if (plateBg !== 'transparent' && plateBg !== 'auto') {
    ctx.fillStyle = plateBg;
    ctx.fillRect(0, 0, size, size);
  } else if (prepared.bgMode === 'keep') {
    ctx.fillStyle = rgbArrToHex(prepared.borderColor);
    ctx.fillRect(0, 0, size, size);
  }

  let subjectCanvas = scaled;
  const colorMode = opts.colorMode || 'color';
  if (colorMode !== 'color') {
    const tint = makeCanvas(scaled.width, scaled.height);
    const tctx = tint.getContext('2d');
    tctx.drawImage(scaled, 0, 0);
    tctx.globalCompositeOperation = 'source-in';
    tctx.fillStyle = colorMode === 'light' ? '#ffffff' : '#111827';
    tctx.fillRect(0, 0, tint.width, tint.height);
    subjectCanvas = tint;
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const drawX = Math.round((size - subjectCanvas.width) / 2);
  const drawY = Math.round((size - subjectCanvas.height) / 2);
  ctx.drawImage(subjectCanvas, drawX, drawY, subjectCanvas.width, subjectCanvas.height);
  ctx.restore();

  return { canvas: out, plan };
}
