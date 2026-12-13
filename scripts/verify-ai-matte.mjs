#!/usr/bin/env node
/* 单元测试：校验 ai-matte.js 的张量预处理、logits/概率蒙版归一化与 R2 模型地址契约 */

import {
  AI_MATTE_BASE,
  AI_MATTE_MODEL_URL,
  AI_MATTE_ORT_URL,
  rgbaToIsnetTensor,
  normalizeMaskToAlpha
} from '../ai-matte.js';

let fail = 0;
const ok = (cond, msg) => {
  console.log((cond ? '  ✓ ' : '  ✗ ') + msg);
  if (!cond) fail++;
};

ok(AI_MATTE_BASE.startsWith('https://') && AI_MATTE_BASE.includes('.r2.dev/'), `R2 模型托管地址合法（${AI_MATTE_BASE}）`);
ok(AI_MATTE_MODEL_URL.endsWith('.onnx') && AI_MATTE_ORT_URL.endsWith('.mjs'), 'R2 ONNX 模型与 ORT 运行时路径正确');

// 1. NCHW 张量归一化范围校验（0 -> -0.5, 255 -> +0.5）
{
  const rgba = new Uint8ClampedArray([
    0, 128, 255, 255,
    255, 0, 128, 255,
    128, 255, 0, 255,
    0, 0, 0, 255
  ]);
  const t = rgbaToIsnetTensor(rgba, 2);
  ok(t.length === 3 * 4, `IS-Net NCHW 张量长度精确（${t.length}）`);
  ok(Math.abs(t[0] - (-0.5)) < 1e-5 && Math.abs(t[1] - 0.5) < 1e-5, 'R 通道归一化至 [-0.5, +0.5]');
  ok(Math.abs(t[4 + 2] - 0.5) < 1e-5 && Math.abs(t[8 + 0] - 0.5) < 1e-5, 'G/B 通道 NCHW 平面布局正确');
}

// 2. 概率输出 [0,1] 与原始 logits 输出 [-8,+8] 自动归一校验
{
  const prob = new Float32Array([0.0, 0.02, 0.5, 0.98, 1.0]);
  const a1 = normalizeMaskToAlpha(prob);
  ok(a1[0] === 0 && a1[1] === 0 && a1[2] > 115 && a1[2] < 140 && a1[3] === 255 && a1[4] === 255,
    `概率图蒙版归一精确（${Array.from(a1).join(',')}）`);

  const logits = new Float32Array([-8, -4, 0, 4, 8]);
  const a2 = normalizeMaskToAlpha(logits);
  ok(a2[0] === 0 && a2[2] > 115 && a2[2] < 140 && a2[4] === 255,
    `Logits 自动 Sigmoid 归一精确（${Array.from(a2).join(',')}）`);
}

process.exit(fail ? 1 : 0);
