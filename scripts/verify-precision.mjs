#!/usr/bin/env node
/* 单元测试：校验 precision-engine.js 的色彩空间、抗锯齿解混、外白底剥离保护与叠层孔洞安全 */

import { rgbToLab, labToRgb, vectorizePrecision } from '../precision-engine.js';

let fail = 0;
const ok = (cond, msg) => {
  console.log((cond ? '  ✓ ' : '  ✗ ') + msg);
  if (!cond) fail++;
};

/* 1. CIE Lab 往返精度 */
{
  const samples = [[0, 0, 0], [255, 255, 255], [220, 40, 60], [60, 120, 230], [122, 91, 83]];
  let maxErr = 0;
  for (const [r, g, b] of samples) {
    const [l, a, bb] = rgbToLab(r, g, b);
    const [r2, g2, b2] = labToRgb(l, a, bb);
    maxErr = Math.max(maxErr, Math.abs(r - r2), Math.abs(g - g2), Math.abs(b - b2));
  }
  ok(maxErr <= 1, `CIE Lab 往返误差 ≤ 1（实测 ${maxErr}）`);
}

/* 2. 白底 + 抗锯齿黑环 + 封闭白内圆 + 红点 + 棕色块：
   - 验证 dropWhiteBg 剥离外部白底但保留封闭白内圆
   - 验证空间内点保护不误删棕色块与小红点
   - 验证低节点高效拟合 */
{
  const w = 160, h = 160;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const dx = x - 80, dy = y - 80;
      const dist = Math.hypot(dx, dy);
      let r = 255, g = 255, b = 255;

      // 外黑环（半径 44..56，带 1px 抗锯齿灰边）
      if (dist <= 56.5 && dist >= 43.5) {
        const outerEdge = Math.max(0, Math.min(1, 56.5 - dist));
        const innerEdge = Math.max(0, Math.min(1, dist - 43.5));
        const cov = Math.min(outerEdge, innerEdge);
        const v = Math.round(255 * (1 - cov));
        r = v; g = v; b = v;
      }
      // 环内右侧棕色实体色块（落在黑/米色之间，测试空间厚度保护不被误删）
      if (x >= 86 && x <= 112 && y >= 72 && y <= 98 && dist < 42) {
        r = 122; g = 91; b = 83;
      }
      // 环内左侧小红点（小面积高对比点缀，测试不被吞）
      if (Math.hypot(x - 62, y - 78) <= 6.5) {
        r = 225; g = 45; b = 55;
      }
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
    }
  }

  const res = await vectorizePrecision(rgba, w, h, {
    kind: 'art_blended',
    quality: 'medium',
    layout: 'cutout',
    dropWhiteBg: true,
    yieldUI: false
  });
  const paths = (res.svg.match(/<path\b/gi) || []).length;
  const nodes = (res.svg.match(/[MmLlCcZz]/g) || []).length;
  const hasWhite = /fill="#f[0-9a-f]{5}"/i.test(res.svg);
  const hasRed = res.palette.some(([r, g, b]) => r > 180 && g < 90 && b < 90);
  const hasBrown = res.palette.some(([r, g, b]) => Math.abs(r - 122) < 25 && Math.abs(g - 91) < 25 && Math.abs(b - 83) < 25);

  ok(res.svg.includes('viewBox="0 0 160 160"'), 'precision 输出合法 viewBox');
  ok(hasWhite, 'dropWhiteBg 剥离外部白底后仍保留封闭内部白色区域');
  ok(hasRed, '小面积高对比红点未被吞并');
  ok(hasBrown, '空间厚度保护成功保留棕色实体色块（不误判为抗锯齿灰边）');
  ok(paths <= 10 && nodes < 120, `低节点精简输出（${paths} 路径，${nodes} 命令）`);
}

/* 3. 叠层模式孔洞安全测试：
   3a) 透明底字母 O / 圆环：中心透明孔洞必须保留（Z >= 2），绝不能被填实挡住透明区
   3b) 大蓝脸上的实心黑圆环（内含浅蓝眼白）：浅蓝眼白小圆必须在黑圆环之后绘制，视觉不误盖 */
{
  const w = 120, h = 120;
  // 3a: 透明底黑圆环
  const rgbaT = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const d = Math.hypot(x - 60, y - 60);
      if (d >= 16 && d <= 28) {
        rgbaT[i] = 10; rgbaT[i + 1] = 12; rgbaT[i + 2] = 15; rgbaT[i + 3] = 255;
      }
    }
  }
  const stkT = await vectorizePrecision(rgbaT, w, h, {
    kind: 'art_flat', quality: 'medium', layout: 'stacked', yieldUI: false
  });
  const ringMatch = stkT.svg.match(/<path\b[^>]*d="([^"]+)"/i);
  const zCount = ringMatch ? (ringMatch[1].match(/Z/g) || []).length : 0;
  ok(zCount >= 2, `叠层模式透明孔洞环安全保留内孔（Z 数=${zCount}）`);

  // 3b: 大蓝脸上的黑圆环，内部同色眼白小圆应在黑环之后绘制
  const rgbaO = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = 255, g = 255, b = 255;
      if (x >= 10 && x < 110 && y >= 10 && y < 110) { r = 225; g = 235; b = 242; }
      const d = Math.hypot(x - 60, y - 60);
      if (d >= 14 && d <= 22) { r = 10; g = 12; b = 15; }
      rgbaO[i] = r; rgbaO[i + 1] = g; rgbaO[i + 2] = b; rgbaO[i + 3] = 255;
    }
  }
  const stkO = await vectorizePrecision(rgbaO, w, h, {
    kind: 'art_flat', quality: 'medium', layout: 'stacked', yieldUI: false
  });
  const fills = [...stkO.svg.matchAll(/<path fill="(#[0-9a-f]{6})"/gi)].map(m => m[1].toLowerCase());
  const blackIdx = fills.findIndex(c => c === '#0a0c0f');
  const innerBlueAfterBlack = fills.slice(blackIdx + 1).some(c => c === '#e1ebf2');
  ok(blackIdx >= 0 && innerBlueAfterBlack, `叠层模式内部眼白小圆排在黑环之后绘制（fills=${fills.join('→')}）`);
}

/* 4. v9.4 旋转椭圆图元还原 + 极简少节点保色 + 自定义透明背景色 */
{
  const w = 160, h = 160;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const cosA = Math.cos(0.45), sinA = Math.sin(0.45);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const dx = x - 80, dy = y - 80;
      const u = dx * cosA + dy * sinA;
      const v = -dx * sinA + dy * cosA;
      const f = (u * u) / (46 * 46) + (v * v) / (28 * 28) - 1;
      const grad = 2 * Math.hypot(u / (46 * 46), v / (28 * 28));
      const cov = Math.max(0, Math.min(1, 0.5 - f / (grad || 1)));
      rgba[i] = Math.round(210 * (1 - cov) + 36 * cov);
      rgba[i + 1] = Math.round(232 * (1 - cov) + 60 * cov);
      rgba[i + 2] = Math.round(250 * (1 - cov) + 110 * cov);
      rgba[i + 3] = 255;
    }
  }
  const res = await vectorizePrecision(rgba, w, h, {
    kind: 'art_blended',
    quality: 'low',
    layout: 'cutout',
    transparentColors: [[210, 232, 250]],
    yieldUI: false
  });
  const cCount = (res.svg.match(/C/g) || []).length;
  const hasNavy = res.palette.some(([r, g, b]) => r < 70 && b > 80);
  const hasBg = res.palette.some(([r, g, b]) => r > 190 && g > 215 && b > 235);
  ok(hasNavy && !hasBg, `自定义 transparentColors 成功剥离彩色背景并保留椭圆主体（colors=${res.colors}）`);
  ok(cCount === 4, `旋转椭圆精确拟合为 4 段三次贝塞尔（实测 C=${cCount}）`);
}

/* 5. v9.7 现代线性渐变图标自动识别与拟合（<linearGradient>），平涂图 0 误触发 */
{
  const w = 200, h = 200;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = 255, g = 255, b = 255;
      const cx = Math.max(56, Math.min(144, x));
      const cy = Math.max(56, Math.min(144, y));
      const d = Math.hypot(x - cx, y - cy) - 32;
      const cov = Math.max(0, Math.min(1, 0.5 - d));
      if (cov > 0) {
        const t = Math.max(0, Math.min(1, ((x - 24) + (y - 24)) / 304));
        const gr = Math.round(139 * (1 - t) + 236 * t);
        const gg = Math.round(111 * (1 - t) + 72 * t);
        const gb = Math.round(240 * (1 - t) + 153 * t);
        r = Math.round(255 * (1 - cov) + gr * cov);
        g = Math.round(255 * (1 - cov) + gg * cov);
        b = Math.round(255 * (1 - cov) + gb * cov);
      }
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
    }
  }
  const gRes = await vectorizePrecision(rgba, w, h, {
    kind: 'art_blended', quality: 'medium', layout: 'cutout',
    dropWhiteBg: true, fitGradients: true, yieldUI: false
  });
  const pathCount = (gRes.svg.match(/<path\b/g) || []).length;
  ok(gRes.gradients >= 1 && gRes.svg.includes('<linearGradient ') && gRes.svg.includes('fill="url(#vg0)"'),
    `现代线性渐变图标成功拟合原生 <linearGradient>（gradients=${gRes.gradients}）`);
  ok(pathCount <= 2, `相邻渐变带无碎条合并为精简路径（实测 ${pathCount} 路径）`);
}

/* 6. v9.9 径向渐变球体自动识别与拟合（<radialGradient>），精确圆心 + 4 段正圆 */
{
  const w = 220, h = 220;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = 255, g = 255, b = 255;
      const dist = Math.hypot(x - 110, y - 110) - 82;
      const cov = Math.max(0, Math.min(1, 0.5 - dist));
      if (cov > 0) {
        const t = Math.min(1, Math.hypot(x - 90, y - 84) / 112);
        let gr, gg, gb;
        if (t <= 0.42) {
          const f = t / 0.42;
          gr = 255 * (1 - f) + 56 * f;
          gg = 255 * (1 - f) + 189 * f;
          gb = 255 * (1 - f) + 248 * f;
        } else {
          const f = (t - 0.42) / 0.58;
          gr = 56 * (1 - f) + 30 * f;
          gg = 189 * (1 - f) + 58 * f;
          gb = 248 * (1 - f) + 138 * f;
        }
        r = Math.round(255 * (1 - cov) + gr * cov);
        g = Math.round(255 * (1 - cov) + gg * cov);
        b = Math.round(255 * (1 - cov) + gb * cov);
      }
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
    }
  }
  const rRes = await vectorizePrecision(rgba, w, h, {
    kind: 'art_blended', quality: 'medium', layout: 'cutout',
    dropWhiteBg: true, fitGradients: true, yieldUI: false
  });
  ok(rRes.radialGradients >= 1 && rRes.svg.includes('<radialGradient '),
    `3D 偏心光泽球成功拟合原生 <radialGradient>（rad=${rRes.radialGradients}）`);
  ok(!rRes.svg.includes('<linearGradient '), '径向渐变未被线性模型错误拆带');
}

/* 7. v10.3 回归：直出 #RRGGBBAA 颜色分组 + 隔离实体中间色保全（防 okBlend 误吞触控板类色块） */
{
  const w = 160, h = 160;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = 255, g = 255, b = 255;
      // 深蓝机身 + 浅青屏幕 + 黑框隔开的共线浅天蓝触控板（RGB 落在机身与屏幕连线上）
      if (x >= 18 && x <= 142 && y >= 18 && y <= 142) { r = 36; g = 137; b = 229; }
      if (x >= 28 && x <= 132 && y >= 28 && y <= 84) { r = 177; g = 231; b = 241; }
      if (x >= 50 && x <= 110 && y >= 94 && y <= 132) { r = 5; g = 5; b = 5; }
      if (x >= 55 && x <= 105 && y >= 99 && y <= 127) { r = 78; g = 171; b = 242; }
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
    }
  }
  const res = await vectorizePrecision(rgba, w, h, {
    kind: 'art_blended', quality: 'medium', layout: 'cutout',
    dropWhiteBg: true, strokeComp: true, yieldUI: false
  });
  const hasTrackpad = res.palette.some(([r, g, b]) => Math.hypot(r - 78, g - 171, b - 242) < 16);
  const hasGroup = /<g id="#[0-9a-f]{6}ff">/i.test(res.svg);
  const hasStroke015 = res.svg.includes('stroke-width="0.15"');
  ok(hasTrackpad, 'v10.3 空间感知调色板保全与两主色共线的隔离实心色块（触控板）');
  ok(hasGroup && hasStroke015, 'v10.3 cutout 输出 <g id="#rrggbbff"> 分组与默认 0.15 描边补偿');
}

/* 8. v10.4 回归：同色多独立图形（含带孔图形）按单图形发射独立 <path> 并归入同一 <g id="#rrggbbff">，方便 AI/Figma 单独拖拽 */
{
  const w = 180, h = 120;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = 255, g = 255, b = 255;
      // 左侧带孔圆环（深红棕 #4b221c）
      const d1 = Math.hypot(x - 50, y - 60);
      if (d1 <= 28 && d1 >= 14) { r = 75; g = 34; b = 28; }
      // 右侧独立实心圆（同色 #4b221c）
      const d2 = Math.hypot(x - 130, y - 60);
      if (d2 <= 22) { r = 75; g = 34; b = 28; }
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
    }
  }
  const res = await vectorizePrecision(rgba, w, h, {
    kind: 'art_blended', quality: 'medium', layout: 'cutout',
    dropWhiteBg: true, strokeComp: true, yieldUI: false
  });
  const brownGroup = res.svg.match(/<g id="#[0-9a-f]{6}ff">([\s\S]*?)<\/g>/gi) || [];
  const targetG = brownGroup.find(g => !/id="#f[0-9a-f]{5}ff"/i.test(g)) || '';
  const innerPaths = targetG.match(/<path\b[^>]*>/gi) || [];
  const hasHolePath = innerPaths.some(p => (p.match(/M/g) || []).length >= 2);
  const hasSolidPath = innerPaths.some(p => (p.match(/M/g) || []).length === 1);
  ok(innerPaths.length === 2 && hasHolePath && hasSolidPath,
    `v10.4 同色双图形拆分为 2 条独立 <path>（带孔圆环 + 实心圆）并归入同一 <g>（实得 ${innerPaths.length}）`);
}

process.exit(fail ? 1 : 0);
