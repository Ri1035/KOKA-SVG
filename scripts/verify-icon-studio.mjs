#!/usr/bin/env node
/* 单元测试：校验 icon-studio.js 的纯像素/几何构图与 Windows .ico 二进制封装 */

import {
  ICO_SIZES,
  ICNS_SIZES,
  ICNS_CHUNKS,
  ZIP_PNG_SIZES,
  sampleBorderColor,
  findSubjectBounds,
  computeSquarePlan,
  protectInteriorFromMatte,
  buildIcoBytes,
  buildIcnsBytes,
  applySvgMonochrome,
  buildSquircleSvgPath,
  buildZipBytes,
  buildIconManifestJson,
  parseSvgViewBox,
  buildSquareSvg
} from '../icon-studio.js';

let fail = 0;
const ok = (cond, msg) => {
  console.log((cond ? '  ✓ ' : '  ✗ ') + msg);
  if (!cond) fail++;
};

/* 1. 构造 100x60 图像：白底 + 偏心蓝色块 [20..59, 10..49] */
{
  const w = 100, h = 60;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = 255;
  }
  for (let y = 10; y < 50; y++) {
    for (let x = 20; x < 60; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 60; rgba[i + 1] = 100; rgba[i + 2] = 230; rgba[i + 3] = 255;
    }
  }
  const bg = sampleBorderColor(rgba, w, h);
  ok(bg[0] === 255 && bg[1] === 255 && bg[2] === 255, `边缘底色采样正确（${bg.join(',')}）`);

  const bColor = findSubjectBounds(rgba, w, h, { mode: 'color', bgColor: bg, colorTol: 20 });
  ok(!bColor.empty && bColor.x === 20 && bColor.y === 10 && bColor.w === 40 && bColor.h === 40,
    `不去白底主体包围盒精确（${bColor.x},${bColor.y} ${bColor.w}×${bColor.h}）`);
}

/* 2. 透明底主体扫描 + 空画布安全回退 */
{
  const w = 80, h = 40;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const emptyB = findSubjectBounds(rgba, w, h, { mode: 'alpha' });
  ok(emptyB.empty && emptyB.w === w && emptyB.h === h, '全透明图安全回退整幅边界');

  for (let y = 8; y < 28; y++) {
    for (let x = 15; x < 55; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 120; rgba[i + 1] = 80; rgba[i + 2] = 240; rgba[i + 3] = 255;
    }
  }
  const bAlpha = findSubjectBounds(rgba, w, h, { mode: 'alpha' });
  ok(!bAlpha.empty && bAlpha.x === 15 && bAlpha.y === 8 && bAlpha.w === 40 && bAlpha.h === 20,
    `透明底主体包围盒精确（${bAlpha.x},${bAlpha.y} ${bAlpha.w}×${bAlpha.h}）`);

  /* 3. 严格 1:1 构图规划（40×20 主体放入 512×512，留白 8%）：等比不拉伸且严格居中 */
  const planCrop = computeSquarePlan(w, h, bAlpha, 512, { fitMode: 'crop', paddingPct: 8 });
  const expectedInner = 512 * 0.84;
  ok(planCrop.size === 512 && Math.abs(planCrop.dw - expectedInner) < 0.01 && Math.abs(planCrop.dh - expectedInner / 2) < 0.01,
    `1:1 紧贴裁切等比缩放无变形（${planCrop.dw.toFixed(1)}×${planCrop.dh.toFixed(1)}）`);
  ok(Math.abs(planCrop.dx - (512 - planCrop.dw) / 2) < 0.01 && Math.abs(planCrop.dy - (512 - planCrop.dh) / 2) < 0.01,
    '1:1 主体水平/垂直严格居中');

  const planContain = computeSquarePlan(800, 400, bAlpha, 256, { fitMode: 'contain', paddingPct: 0 });
  ok(planContain.sx === 0 && planContain.sy === 0 && planContain.sw === 800 && planContain.sh === 400
    && Math.abs(planContain.dw - 256) < 0.01 && Math.abs(planContain.dh - 128) < 0.01,
    '保持原构图模式不裁切原图且无拉伸');
}

/* 4. Windows .ico 二进制封装校验 */
{
  const frames = ICO_SIZES.map((sz, idx) => ({
    size: sz,
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, idx, sz & 0xff])
  }));
  const ico = buildIcoBytes(frames);
  const view = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);
  const expectedLen = 6 + frames.length * 16 + frames.reduce((s, f) => s + f.bytes.length, 0);
  ok(ico.length === expectedLen, `ICO 总字节数精确（${ico.length} B）`);
  ok(view.getUint16(0, true) === 0 && view.getUint16(2, true) === 1 && view.getUint16(4, true) === ICO_SIZES.length,
    `ICO 文件头魔数与帧数正确（type=1, count=${ICO_SIZES.length}）`);
  const lastEntry = 6 + (frames.length - 1) * 16;
  ok(ico[lastEntry] === 0 && ico[lastEntry + 1] === 0, '256×256 目录项按 ICO 规范写 0×0');
  const firstOffset = view.getUint32(6 + 12, true);
  ok(firstOffset === 6 + frames.length * 16 && ico[firstOffset] === 0x89 && ico[firstOffset + 1] === 0x50,
    'ICO 首帧偏移与 PNG 魔数对齐');
}

/* 5. 外部连通去白底保护测试：外围白底透明，图标内部封闭白星保持不透明 */
{
  const w = 60, h = 60;
  const src = new Uint8ClampedArray(w * h * 4);
  const matte = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const inBox = x >= 10 && x < 50 && y >= 10 && y < 50;
      const inStar = x >= 24 && x < 36 && y >= 24 && y < 36;
      if (inStar) {
        // 图标内部白色图形：原始为不透明白，全局去白底会把它抠成 alpha=0
        src[i] = 255; src[i + 1] = 255; src[i + 2] = 255; src[i + 3] = 255;
        matte[i] = 255; matte[i + 1] = 255; matte[i + 2] = 255; matte[i + 3] = 0;
      } else if (inBox) {
        // 图标紫色主体
        src[i] = 139; src[i + 1] = 111; src[i + 2] = 240; src[i + 3] = 255;
        matte[i] = 139; matte[i + 1] = 111; matte[i + 2] = 240; matte[i + 3] = 255;
      } else {
        // 外围白底：原始不透明白，全局去白底已抠透明
        src[i] = 255; src[i + 1] = 255; src[i + 2] = 255; src[i + 3] = 255;
        matte[i] = 255; matte[i + 1] = 255; matte[i + 2] = 255; matte[i + 3] = 0;
      }
    }
  }
  protectInteriorFromMatte(src, matte, w, h, 3);
  const cornerA = matte[(2 * w + 2) * 4 + 3];
  const centerIdx = (30 * w + 30) * 4;
  ok(cornerA === 0, `外围白底保持透明（alpha=${cornerA}）`);
  ok(matte[centerIdx + 3] === 255 && matte[centerIdx] === 255,
    `图标内部封闭白块受保护不被误抠（rgba=${matte[centerIdx]},${matte[centerIdx + 1]},${matte[centerIdx + 2]},${matte[centerIdx + 3]}）`);
}

/* 6. 1:1 纯矢量 SVG 图标封装校验（绝不用 <image> 套壳） */
{
  const srcSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="460" viewBox="0 0 640 460"><path fill="#8b6ff0" d="M160 60h320v320H160z"/></svg>';
  const vb = parseSvgViewBox(srcSvg, 640, 460);
  ok(vb.x === 0 && vb.y === 0 && vb.w === 640 && vb.h === 460, 'parseSvgViewBox 正确解析矩形视口');

  const bounds = { x: 160, y: 60, w: 320, h: 320, empty: false };
  const sqRemove = buildSquareSvg(srcSvg, 640, 460, bounds, {
    size: 512, fitMode: 'crop', paddingPct: 8, bgMode: 'remove', plateBg: 'transparent', radiusPct: 22
  });
  ok(sqRemove.svg.includes('width="512" height="512" viewBox="0 0 512 512"'), '1:1 SVG 根尺寸与 viewBox 严格为 512×512');
  ok(!/<image\b/i.test(sqRemove.svg) && /<path\b/i.test(sqRemove.svg), '1:1 SVG 为纯矢量路径，不含 <image> 位图套壳');
  ok(sqRemove.svg.includes('clipPath id="vk-icon-clip"') && sqRemove.svg.includes('rx="112.64"'), '圆角 22% 注入合法 <clipPath>');
  ok(!sqRemove.svg.includes('<rect width="512" height="512" fill='), '去白底透明模式不添加底板矩形');

  const sqKeep = buildSquareSvg(srcSvg, 640, 460, bounds, {
    size: 256, fitMode: 'crop', paddingPct: 10, bgMode: 'keep', plateBg: 'transparent',
    borderColor: [255, 255, 255], radiusPct: 50
  });
  ok(sqKeep.svg.includes('viewBox="0 0 256 256"') && sqKeep.svg.includes('<rect width="256" height="256" fill="#ffffff"/>'),
    '不去白底模式自动补齐 1:1 纯白底板');
  ok(sqKeep.svg.includes('<circle cx="128" cy="128" r="128"/>'), '50% 圆角输出正圆 clipPath');

  /* 7. v9.5 Apple/Figma 连续曲率超椭圆（Squircle）+ 零依赖全套 ZIP 归档 */
  const sqD = buildSquircleSvgPath(512, 22, 0.6);
  const cSegs = (sqD.match(/C/g) || []).length;
  ok(sqD.startsWith('M') && sqD.endsWith('Z') && cSegs === 12,
    `超椭圆 Squircle 生成 4 角 × 3 段平滑三次贝塞尔（C=${cSegs}）`);
  const sqIcon = buildSquareSvg(srcSvg, 640, 460, bounds, {
    size: 512, fitMode: 'crop', paddingPct: 8, bgMode: 'remove',
    plateBg: 'transparent', radiusPct: 22, cornerShape: 'squircle'
  });
  ok(sqIcon.svg.includes('<clipPath id="vk-icon-clip"><path d="M'),
    '超椭圆模式在 1:1 SVG 中注入连续曲率 <path> clipPath');

  const manifest = buildIconManifestJson('my-app', ZIP_PNG_SIZES);
  const parsedManifest = JSON.parse(manifest);
  ok(parsedManifest.icons.length === ZIP_PNG_SIZES.length + 1 && parsedManifest.icons[0].type === 'image/svg+xml',
    `manifest-icons.json 清单格式合法（${parsedManifest.icons.length} 项）`);

  const zip = buildZipBytes([
    { name: 'icon.svg', bytes: sqIcon.svg },
    { name: 'png/icon-32x32.png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]) },
    { name: 'manifest-icons.json', bytes: manifest }
  ]);
  const zv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocdOff = zip.length - 22;
  ok(zv.getUint32(0, true) === 0x04034b50, 'ZIP 首个 Local File Header 魔数正确');
  ok(zv.getUint32(eocdOff, true) === 0x06054b50 && zv.getUint16(eocdOff + 10, true) === 3,
    `ZIP EOCD 尾标与文件条目数精确（entries=${zv.getUint16(eocdOff + 10, true)}，${zip.length} B）`);
  const cdOff = zv.getUint32(eocdOff + 16, true);
  ok(zv.getUint32(cdOff, true) === 0x02014b50, 'ZIP Central Directory 偏移与魔数对齐');

  /* 8. v9.6 macOS .icns 零依赖封装 + 单色 currentColor 开发者图标 */
  const icnsFrames = ICNS_SIZES.map((sz, idx) => ({
    size: sz,
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, idx, sz & 0xff])
  }));
  const icns = buildIcnsBytes(icnsFrames);
  const iv = new DataView(icns.buffer, icns.byteOffset, icns.byteLength);
  const magic = String.fromCharCode(icns[0], icns[1], icns[2], icns[3]);
  ok(magic === 'icns' && iv.getUint32(4, false) === icns.length,
    `macOS ICNS 文件头魔数与大端总长精确（magic=${magic}, ${icns.length} B）`);
  let chunkCount = 0, pos = 8;
  const types = [];
  while (pos + 8 <= icns.length) {
    types.push(String.fromCharCode(icns[pos], icns[pos + 1], icns[pos + 2], icns[pos + 3]));
    const len = iv.getUint32(pos + 4, false);
    pos += len;
    chunkCount++;
  }
  ok(pos === icns.length && chunkCount === ICNS_CHUNKS.length && types.includes('icp4') && types.includes('ic10'),
    `macOS ICNS 完整写入 ${chunkCount} 个 PNG OSType 块（含 icp4..ic10）`);

  const monoSvg = buildSquareSvg(srcSvg, 640, 460, bounds, {
    size: 512, fitMode: 'crop', paddingPct: 8, bgMode: 'remove',
    plateBg: '#8b6ff0', colorMode: 'current', radiusPct: 22, cornerShape: 'squircle'
  });
  ok(monoSvg.svg.includes('fill="currentColor"') && monoSvg.svg.includes('fill="#8b6ff0"'),
    '开发单色 currentColor 仅替换主体填充且保留彩色底板');
  ok(applySvgMonochrome('<path fill="#123456" d="M0 0"/>', 'light').includes('fill="#ffffff"'),
    'applySvgMonochrome 纯白模式替换正确');
}

process.exit(fail ? 1 : 0);
