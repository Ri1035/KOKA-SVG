#!/usr/bin/env node
/* 单元测试：校验 ai-runtime.js 与 ai-upscale.js 的分块无缝覆盖、透明边色彩外溢、张量提取/回填与推荐启发式 */

import {
  AI_R2_ROOT,
  AI_RUNTIME_BASE,
  AI_ORT_WEBGPU_URL,
  AI_ORT_WASM_URL
} from '../ai-runtime.js';
import {
  AI_UPSCALE_BASE,
  AI_UPSCALE_MODEL_URL,
  AI_UPSCALE_SCALE,
  shouldRecommendAiUpscale,
  computeTiles,
  bleedTransparentRgb,
  extractTileNchw,
  blitTileOutput
} from '../ai-upscale.js';

let fail = 0;
const ok = (cond, msg) => {
  console.log((cond ? '  ✓ ' : '  ✗ ') + msg);
  if (!cond) fail++;
};

// 1. R2 托管地址与版本路径校验
ok(AI_R2_ROOT.startsWith('https://') && AI_R2_ROOT.includes('.r2.dev/'), 'AI R2 根域名合法');
ok(AI_ORT_WEBGPU_URL.endsWith('ort.webgpu.min.mjs') && AI_ORT_WASM_URL.endsWith('ort.wasm.min.mjs'),
  `ORT 1.22.0 WebGPU/WASM 运行时地址齐全（${AI_RUNTIME_BASE}）`);
ok(AI_UPSCALE_MODEL_URL.startsWith(AI_UPSCALE_BASE) && AI_UPSCALE_MODEL_URL.endsWith('.onnx'),
  `AI 2× 超分模型路径正确（${AI_UPSCALE_MODEL_URL}）`);
ok(AI_UPSCALE_SCALE === 2, '超分倍率为 2×');

// 2. 分块网格无缝全覆盖校验（覆盖小图、恰好整除、微超块长、非对称尺寸与上限尺寸）
{
  const cases = [
    [10, 10, 256, 16],
    [128, 128, 256, 16],
    [256, 256, 256, 16],
    [257, 257, 256, 16],
    [300, 270, 256, 16],
    [354, 326, 256, 16],
    [500, 500, 256, 16],
    [708, 653, 192, 16],
    [960, 720, 256, 16]
  ];
  let allCovered = true;
  let badCase = '';
  for (const [w, h, ts, ov] of cases) {
    const tiles = computeTiles(w, h, ts, ov, 2);
    const dw = w * 2, dh = h * 2;
    const hit = new Uint8Array(dw * dh);
    for (const t of tiles) {
      if (t.x0 < 0 || t.y0 < 0 || t.x1 > w || t.y1 > h || t.tw <= 0 || t.th <= 0) {
        allCovered = false; badCase = `${w}x${h} 越界`; break;
      }
      for (let r = t.cropT; r < t.cropB; r++) {
        const dy = t.y0 * 2 + r;
        for (let c = t.cropL; c < t.cropR; c++) {
          const dx = t.x0 * 2 + c;
          if (dx < 0 || dx >= dw || dy < 0 || dy >= dh) {
            allCovered = false; badCase = `${w}x${h} 目标越界 (${dx},${dy})`; break;
          }
          hit[dy * dw + dx] = 1;
        }
        if (!allCovered) break;
      }
      if (!allCovered) break;
    }
    if (allCovered) {
      for (let i = 0; i < hit.length; i++) {
        if (hit[i] === 0) { allCovered = false; badCase = `${w}x${h} 漏像素 idx=${i}`; break; }
      }
    }
    if (!allCovered) break;
  }
  ok(allCovered, 'computeTiles 9 组边界尺寸 100% 无缝覆盖无漏点' + (badCase ? `（失败：${badCase}）` : ''));
}

// 3. 透明像素色彩外溢填充（防止透明 PNG 黑底污染边缘）
{
  // 4×4 图像：中心 2×2 为纯红不透明 (220, 40, 60, 255)，外圈全透明黑 (0, 0, 0, 0)
  const w = 4, h = 4;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 1; y <= 2; y++) {
    for (let x = 1; x <= 2; x++) {
      const p = (y * w + x) * 4;
      rgba[p] = 220; rgba[p + 1] = 40; rgba[p + 2] = 60; rgba[p + 3] = 255;
    }
  }
  const { rgb, hasAlpha } = bleedTransparentRgb(rgba, w, h, 3);
  ok(hasAlpha === true, '透明 PNG 检测 hasAlpha=true');
  // 原先 (0,1) 为全透明黑 (0,0,0,0)，外溢后应被邻域纯红填满而非保持黑色
  const adj = (1 * w + 0) * 4;
  ok(rgb[adj] === 220 && rgb[adj + 1] === 40 && rgb[adj + 2] === 60,
    `透明邻域颜色外溢精确（[${rgb[adj]},${rgb[adj + 1]},${rgb[adj + 2]}]）`);

  // 不透明图应零拷贝返回原数组
  const opaque = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255]);
  const resOp = bleedTransparentRgb(opaque, 2, 1, 2);
  ok(resOp.hasAlpha === false && resOp.rgb === opaque, '不透明图像零拷贝直通');
}

// 4. NCHW 张量提取与 2× 块写回精度校验
{
  const src = new Uint8ClampedArray([
    255, 0, 128, 255,
    0, 255, 64, 255,
    128, 64, 0, 255,
    32, 96, 192, 255
  ]);
  const nchw = extractTileNchw(src, 2, 0, 0, 2, 2);
  ok(nchw.length === 12 && Math.abs(nchw[0] - 1) < 1e-5 && Math.abs(nchw[4 + 1] - 1) < 1e-5 && Math.abs(nchw[8 + 3] - 192 / 255) < 1e-5,
    'extractTileNchw [0,1] NCHW 通道排布精确');

  const tile = computeTiles(2, 2, 256, 16, 2)[0];
  const outPlane = tile.ow * tile.oh; // 4*4 = 16
  const fakeOut = new Float32Array(3 * outPlane);
  // 第 (0,0) 像素 R=1.2(截断255), G=-0.1(截断0), B=0.5(128)
  fakeOut[0] = 1.2; fakeOut[outPlane] = -0.1; fakeOut[outPlane * 2] = 0.5;
  const dst = new Uint8ClampedArray(4 * 4 * 4);
  blitTileOutput(fakeOut, tile, dst, 4, 2);
  ok(dst[0] === 255 && dst[1] === 0 && dst[2] === 128 && dst[3] === 255,
    `blitTileOutput 越界夹逼与通道回写精确（[${dst[0]},${dst[1]},${dst[2]},${dst[3]}]）`);
}

// 5. 低清/高压缩 JPEG 智能推荐启发式校验
{
  ok(shouldRecommendAiUpscale(256, 256, 20000, 'logo.png') === true, '256×256 小图触发 AI 修复建议');
  ok(shouldRecommendAiUpscale(708, 653, 45000, 'cat.jpg') === true, '低比特率压缩 JPEG 触发 AI 修复建议');
  ok(shouldRecommendAiUpscale(1024, 1024, 650000, 'hd-icon.png') === false, '高分辨率无损 PNG 不误触发建议');
}

process.exit(fail ? 1 : 0);
