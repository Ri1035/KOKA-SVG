#!/usr/bin/env node
/* 回归守护：断言关键默认值不被误改，并校验 index.html 与 app.js 的 UI 契约。
   用法：npm test
   基线（2026-10-13 v5.3 起，双图实测确定）：默认 去噪8 + cutout + 无 simplify。 */

const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');

const src = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

function slice(startMark, endMark) {
  const i = src.indexOf(startMark);
  if (i < 0) throw new Error('未找到起点: ' + startMark);
  const j = src.indexOf(endMark, i);
  if (j < 0) throw new Error('未找到终点: ' + endMark);
  return src.slice(i, j);
}

const sandbox = {};
new Function('exports',
  [slice('const PRESETS = {', 'const SCHEMA = {'),
   slice('const SCHEMA = {', 'const ADV = {'),
   slice('const ADV = {', 'const S1 = {')].join('\n') +
  '\nexports.PRESETS=PRESETS;exports.SCHEMA=SCHEMA;exports.ADV=ADV;')(sandbox);
const { PRESETS, SCHEMA, ADV } = sandbox;

let fail = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fail++; };

/* 模拟生产逻辑：预设值 → 滑杆/下拉默认值 → 下发守卫 */
function collect(engine, presetId) {
  const o = Object.assign({}, PRESETS[engine][presetId].opts);
  SCHEMA[engine].forEach(d => { o[d.key] = o[d.key] !== undefined ? o[d.key] : d.def; });
  ADV[engine].forEach(d => { o[d.key] = o[d.key] !== undefined ? o[d.key] : (d.type === 'select' ? d.options[0][0] : d.def); });
  if (!o.maxColors) delete o.maxColors;
  if (!o.simplify) delete o.simplify;
  if (o.clustering !== 'watershed') delete o.watershedDetail;
  if (!o.optimize) delete o.optimize;
  return o;
}

console.log('=== 预设集合 ===');
console.log('  vtracer: ' + Object.keys(PRESETS.vtracer).join(', '));
console.log('  potrace: ' + Object.keys(PRESETS.potrace).join(', '));

console.log('\n=== v5.3 默认基线（双图实测确定，不得随意回退）===');
ok(JSON.stringify(Object.keys(PRESETS.vtracer)) === JSON.stringify(['logo', 'detail', 'photo', 'line', 'poster', 'pixel', 'vmde']),
  'vtracer 预设 = logo/detail/photo/line/poster/pixel/vmde');

/* v6.8b 实测（VM 对照 + 局部放大肉眼核对）发现 filterSpeckle=8 会丢掉眼睛高光与鼻孔，
   故新增 detail 档（filterSpeckle=4 + simplify=0）—— 但**既有档位一律不动**（用户决定两个都留）。 */
ok(collect('vtracer', 'detail').filterSpeckle === 4, 'detail 使用去噪 4（实测保留眼睛高光/鼻孔）');
/* collectOptions 会 delete 掉 falsy 的 simplify；VTracer 官方语义为 "omit = off"，
   故 undefined 与 simplify:0 等价（都已实测：命令数 2746，细节保留）。 */
ok(collect('vtracer', 'detail').simplify === undefined, 'detail 不下发 simplify（= 不简化，官方 omit=off）');
ok(collect('vtracer', 'detail').hierarchical === 'cutout', 'detail 使用 cutout');
/* v7.1 参数寻优实测（用户追问"模版和参数都是最优了吗？"后做的全档位 + 单变量 + 组合扫描）：
   去噪 8→10 / 层差 16→32 / 路径精度 2→1，三项可叠加 → PSNR 36.53→37.05、体积 78.6→39.6KB。
   验收条件含**逐区域 MSE 不得上升**（防"PSNR 涨了但细节被丢"）——实测眼睛高光区 64.5→59.4。
   v8.7 重新在四图（bc/winter/sunflower/mandala）上复测颜色精度与层差：
   6/32 → 8/16 分别 +0.27 / +3.44 / +0.66 / +0.33 dB，旧的 6/32 结论不再适用于当前管线。 */
ok(collect('vtracer', 'logo').filterSpeckle === 8, 'logo 使用去噪 8（v8.2：用户实测"丢失"后从 10 回调）');
ok(collect('vtracer', 'logo').layerDifference === 16, 'logo 使用层差 16（v8.7 四图复测：浅色带不再被吞）');
ok(collect('vtracer', 'logo').pathPrecision === 1, 'logo 使用路径精度 1（PSNR 持平、体积 -15%）');
/* 扫描证明确为最优、必须保持不变的项（回退即等于放弃实测结论） */
ok(collect('vtracer', 'logo').cornerThreshold === 60, 'logo 拐角 60 实测最优（30~110 全在 ±0.25dB 内，60 为峰）');
ok(collect('vtracer', 'logo').colorPrecision === 8, 'logo 颜色精度 8（v8.7 四图复测：6 会丢浅色带）');
ok(collect('vtracer', 'logo').lengthThreshold === 4, 'logo 细节保留 4（实测 8 反而变差，保持 4）');
ok(collect('vtracer', 'vmde').pathPrecision === 1, 'vmde 路径精度 1（与 logo 同族，无条件更优）');
ok(SCHEMA.vtracer.find(d => d.key === 'filterSpeckle').def === 8, '面板「去噪」兜底默认 = 8（与 logo 档对齐）');
ok(SCHEMA.vtracer.find(d => d.key === 'layerDifference').def === 16, '面板「层间差异」兜底默认 = 16（与 logo 档对齐）');
ok(ADV.vtracer.find(d => d.key === 'colorPrecision').def === 8, 'ADV 颜色精度兜底默认 = 8（与 logo 档对齐）');
ok(ADV.vtracer.find(d => d.key === 'pathPrecision').def === 1, 'ADV 路径精度兜底默认 = 1');
ok(collect('vtracer', 'logo').hierarchical === 'cutout', 'logo 使用 cutout（实测优于 stacked）');
ok(collect('vtracer', 'logo').simplify === 1, 'logo 使用 simplify 1（体积不设约束后仍保留：+0.58dB 需体积 ×2.9，取舍见 CHANGELOG 7.1）');
ok(collect('vtracer', 'vmde').filterSpeckle === 6, 'vmde（最高保真）使用去噪 6');
ok(collect('vtracer', 'vmde').hierarchical === 'cutout', 'vmde 使用 cutout');
ok(collect('vtracer', 'vmde').simplify === 1, 'vmde 使用 simplify 1');
ok(collect('vtracer', 'photo').hierarchical === 'cutout', 'photo 使用 cutout');
ok(collect('vtracer', 'line').simplify === undefined && collect('vtracer', 'line').hierarchical === 'stacked', 'line 仍为 stacked 且无 simplify');
ok(collect('vtracer', 'pixel').simplify === undefined && collect('vtracer', 'pixel').hierarchical === 'stacked', 'pixel 仍为 stacked 且无 simplify');
ok(collect('vtracer', 'poster').simplify === 1.5, 'poster 保持 simplify = 1.5（"少节点"取向）');

console.log('\n=== v7.1 模板健壮性（两处实测发现的缺陷）===');
{
  /* v8.0：模板改为「部分引用预设」后，正则切块不再可靠 → 直接求值 TEMPLATES，
     断言解析后的真实对象（比正则更贴近运行时行为）。 */
  const src2 = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const tplM = src2.match(/const TEMPLATES = \[[\s\S]*?\n\];/);
  ok(!!tplM, '能找到 TEMPLATES 定义');
  if (tplM) {
    const helpers = (src2.match(/function presetParams\(id\)[\s\S]*?function presetAdv\(id\)[\s\S]*?\n\}/) || [''])[0];
    ok(!!helpers, '模板参数同源辅助函数 presetParams / presetAdv 存在');
    const box = {};
    new Function('exports',
      [slice('const PRESETS = {', 'const SCHEMA = {'), helpers, tplM[0],
       'exports.TEMPLATES=TEMPLATES;exports.PRESETS=PRESETS;'].join('\n'))(box);
    const { TEMPLATES: T, PRESETS: P } = box;
    const ids = T.map(t => t.id);
    ok(T.length === 6, `TEMPLATES 共 6 条（实得 ${T.length}）`);
    ok(JSON.stringify(ids) === JSON.stringify(['daily', 'artwork', 'lean', 'faithful', 'editable', 'line']),
      '模板 id 与顺序正确：' + ids.join(','));

    /* 缺陷①：adv 必须解析出 clustering / hierarchical（否则会沿用上一次的选择） */
    const noHier = T.filter(t => !t.adv || !t.adv.hierarchical).map(t => t.id);
    const noClu = T.filter(t => !t.adv || !t.adv.clustering).map(t => t.id);
    ok(noHier.length === 0, `每个模板都解析出 adv.hierarchical（缺失：${noHier.join(',') || '无'}）`);
    ok(noClu.length === 0, `每个模板都解析出 adv.clustering（缺失：${noClu.join(',') || '无'}）`);
    /* 缺陷②：cutout 模板写 post.edge 是死配置 */
    const cutoutEdge = T.filter(t => t.adv.hierarchical === 'cutout' && t.post && t.post.edge > 0).map(t => t.id);
    ok(cutoutEdge.length === 0, `cutout 模板不应写 post.edge（实得：${cutoutEdge.join(',') || '无'}）`);
    ok(/setCtlValue\('#smoothEdge', tpl\.post\.edge \|\| 0/.test(src2), 'applyTemplate 对未写 edge 的模板显式置 0，杜绝滑块残留');

    /* 实测数值：钉死每个模板实际生效的参数（引用预设的模板同样要等于该值） */
    const EXPECT_TPL = {
      daily:    { filterSpeckle: 8,  layerDifference: 16 },
      artwork:  { filterSpeckle: 6,  layerDifference: 16 },
      lean:     { filterSpeckle: 14, layerDifference: 16 },
      faithful: { filterSpeckle: 4,  layerDifference: 16 },
      editable: { filterSpeckle: 8,  layerDifference: 16 },
      line:     { filterSpeckle: 2,  layerDifference: 16 },
    };
    for (const id of Object.keys(EXPECT_TPL)) {
      const t = T.find(x => x.id === id) || { params: {} };
      const e = EXPECT_TPL[id];
      ok(t.params.filterSpeckle === e.filterSpeckle && t.params.layerDifference === e.layerDifference,
        `模板 ${id} 生效参数 = 去噪${t.params.filterSpeckle}/层差${t.params.layerDifference}（期望 ${e.filterSpeckle}/${e.layerDifference}）`);
    }

    /* v8.0 新增：与预设同源的模板必须**始终**等于该预设（改预设不会让模板落后） */
    const logo = P.vtracer.logo.opts;
    const daily = T.find(x => x.id === 'daily');
    ok(daily.params.filterSpeckle === logo.filterSpeckle
      && daily.params.layerDifference === logo.layerDifference
      && daily.params.cornerThreshold === logo.cornerThreshold
      && daily.params.lengthThreshold === logo.lengthThreshold,
      '模板 daily 与 logo 预设同源（去噪/层差/拐角/细节四项一致）');
    const art = T.find(x => x.id === 'artwork');
    ok(art.params.filterSpeckle === 6 && art.params.layerDifference === logo.layerDifference,
      'artwork 仅去噪有意不同（6），其余与 logo 同源');
    const lean = T.find(x => x.id === 'lean');
    ok(lean.params.filterSpeckle === 14 && lean.params.layerDifference === 16,
      'lean 有意保持 14/16（少节点档，不跟随 logo）');
    const edit = T.find(x => x.id === 'editable');
    ok(edit && edit.adv.hierarchical === 'stacked',
      'editable 模板为 stacked（移动单块不露白）');
  }
}

const advSimplify = ADV.vtracer.find(d => d.key === 'simplify');
ok(advSimplify && advSimplify.def === 0, 'ADV simplify 默认值 = 0');

console.log('\n=== 下发守卫 ===');
ok(collect('vtracer', 'logo').watershedDetail === undefined, '非分水岭档不下发 watershedDetail');
ok(collect('vtracer', 'logo').optimize === undefined, 'optimize = 0 时不下发');
ok(ADV.vtracer.some(d => d.key === 'watershedDetail' && d.def === 128), 'ADV watershedDetail 存在（默认 128）');

console.log('\n=== 版本一致性（防止文档版本号漂移）===');
{ const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const cl = fs.readFileSync(path.join(root, 'docs/CHANGELOG.md'), 'utf8');
  const heads = [...cl.matchAll(/^## \[(\d+\.\d+)\]/gm)].map(m => m[1]);
  ok(heads.length > 0 && heads[0] === pkg, 'CHANGELOG 最新条目 [' + (heads[0] || '-') + '] == package.json ' + pkg);
  /* 只检查**标题行**的小数位数（正文里的示例、历史记录、SVG 路径坐标不算） */
  const docs = ['docs/CHANGELOG.md', 'docs/PLAN_ROADMAP_V9.md', 'docs/PLAN_ENGINE_V93.md', 'docs/PLAN_ICON_STUDIO.md',
    'docs/PLAN_HIGH_FIDELITY.md', 'docs/PLAN_PARALLEL_ENGINE.md', 'docs/PLAN_JOINT_OPTIMIZATION.md', 'docs/COMPARISON_DESKTOP_VS_WEB.md'];
  const bad = [];
  for (const d of docs) {
    const fp = path.join(root, d);
    if (!fs.existsSync(fp)) continue;
    const txt = fs.readFileSync(fp, 'utf8');
    for (const m of txt.matchAll(/^#{2,3} \[?v?(\d+)\.(\d+)\]?/gm)) if (m[2].length > 1) bad.push(d + ' → ' + m[0].trim());
  }
  ok(bad.length === 0, '所有文档的版本**标题**均为一维小数' + (bad.length ? '（违规: ' + bad.join(' | ') + '）' : ''));
}

console.log('\n=== 切换预设必须清结果缓存 ===');
ok(/S1\.preset = id;[\s\S]{0,120}S1\.lastKey = ''/.test(src), "预设点击处理里有 S1.lastKey = ''");

console.log('\n=== UI 契约（index.html 元素必须存在）===');
for (const id of ['preRes', 'preSize', 'preDenoise', 'preSmooth', 'preColors']) {
  ok(html.includes('id="' + id + '"'), '#' + id + ' 存在');
}
ok(!html.includes('id="preUpsample"'), '旧「小图自动上采样」复选框不得残留');
{
  /* v8.8：自动描摹 = 预算内一律 ×2（旧行为只在短边 <800 时生效，1280² 插画会错失增益） */
  const pre = fs.readFileSync(path.join(root, 'preprocess.js'), 'utf8');
  ok(/\(upsample \? 2 : 0\)/.test(pre), '自动描摹 = 预算内一律 ×2');
  ok(/MAX_UP_PIXELS = 8000000/.test(pre), '上采样像素预算保护仍在（>8M 自动降级）');
}

console.log('\n=== 观感指标方向验证（纪律：指标先验方向再用）===');
{ /* perceptual.js 的三个指标必须保持方向正确；一旦被改坏，立即拦下 */
  const r = require('child_process').spawnSync(process.execPath,
    [path.join(root, 'scripts/verify-perceptual.mjs')], { encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  const lines = out.split('\n').filter(l => l.includes('✓') || l.includes('✗'));
  for (const l of lines) ok(l.includes('✓'), l.replace(/^\s*[✓✗]\s*/, ''));
  if (r.status !== 0) ok(false, 'perceptual 方向验证脚本非零退出（stdout 见上）');
  /* perceptual.js 是测量模块，生产管线不引用 → 不得被打进线上包 */
  const build = fs.readFileSync(path.join(root, 'scripts/build.mjs'), 'utf8');
  ok(/DEV_ONLY[\s\S]{0,160}perceptual\.js/.test(build), 'perceptual.js 已列入 DEV_ONLY（不进线上包）');
  /* v7.7：ssimEdge 的均值与二阶矩必须同窗 —— 混窗会破坏柯西-施瓦茨，
     方差算出负数，局部 SSIM 可到 195412（实测均值 1.97）。 */
  const pj = fs.readFileSync(path.join(root, 'perceptual.js'), 'utf8');
  ok(/const maa = gaussBlur\(saa/.test(pj) && !/boxBlur\(s[abc][ab]/.test(pj),
    'ssimEdge 均值与二阶矩同窗（二阶矩不得用盒式模糊）');
  ok(!/function boxBlur/.test(pj), 'perceptual.js 不再保留盒式模糊（避免被误用为异窗口）');
}

console.log('\n=== 卡死防护（2026-11-07 审查）===');
{
  /* ① 引擎加载必须有超时：loadEngine 自身不设超时，弱网/代理挂起时会永久 await */
  const vec = (src.match(/async function vectorize\(opts\)[\s\S]*?\n\}/) || [''])[0];
  const svg = (src.match(/async function svgoOptimize\(svg, config\)[\s\S]*?\n\}/) || [''])[0];
  ok(/loadEngineWithTimeout/.test(vec) && !/[^h]await loadEngine\(/.test(vec),
    'vectorize 走带超时的加载（超出即报错并可重试）');
  ok(/loadEngineWithTimeout/.test(svg), 'svgoOptimize 走带超时的加载');
  ok(/async function loadEngineWithTimeout/.test(src), 'loadEngineWithTimeout 存在（超时后清缓存槽）');

  /* ② Paper.js 的 script 标签加载必须有超时 */
  const mp = fs.readFileSync(path.join(root, 'merge-paths.js'), 'utf8');
  ok(/PAPER_LOAD_TIMEOUT/.test(mp) && /setTimeout\(\(\) => fail\(/.test(mp),
    'loadPaper 带超时并在超时后清空缓存');

  /* ③ 转换不可并发重入（模板点击会在转换中再排一次） */
  ok(/vectorRunActive/.test(src) && /vectorRunPending/.test(src),
    'runVectorize 有重入保护与挂起补跑');
}

console.log('\n=== 质量修复三件套（v8.5）===');
{
  for (const id of ['fillSnap', 'dropBg', 'strokeComp']) ok(html.includes('id="' + id + '"'), '#' + id + ' 存在');
  ok(/id="fillSnap" checked/.test(html), '近似色合并默认开启（v8.6 已修复挖空）');
  ok(/id="dropBg" checked/.test(html) && /id="strokeComp" checked/.test(html),
    '剥离背景 / 同色描边补偿默认开启');
  const en = fs.readFileSync(path.join(root, 'svg-enhance.js'), 'utf8');
  ok(/export function snapFillColors/.test(en) && /export function dropBackgroundLayer/.test(en)
    && /export function addStrokeCompensation/.test(en), 'svg-enhance.js 三个函数齐全');
  ok(/stroke-linejoin', 'round'/.test(en), '描边补偿设置 round 连接');
}

console.log('\n=== 管线冲突修复（v8.6）===');
{
  const mp = fs.readFileSync(path.join(root, 'merge-paths.js'), 'utf8');
  /* ① 回插只允许动真正参与并集的元素；旧实现按颜色整组删除 → 未并集元素被删出白洞 */
  ok(/firstEl/.test(mp) && /new Set\(included\.map\(c => c\.el\)\)/.test(mp),
    '同色合并回插只替换/删除参与并集的元素（防白洞）');
  ok(!/groupIndex/.test(mp), '不再按颜色整组回插');
  /* ② 退化子路径（<3 段）单独剔除，不拖累整条复合路径 */
  ok(/退化子路径/.test(mp) && /valid\+\+/.test(mp), '退化子路径被单独剔除');
  /* ③ 合并开关真正生效：merge=false 时只做碎块清理/平滑 */
  ok(/merge = true/.test(mp) && /const doMerge = merge && mergeable\.length > 0/.test(mp),
    'mergeSameColorPaths 支持 merge=false');
  ok(/merge: post1\.enabled/.test(src) && /merge: post3\.enabled/.test(src),
    '页面 1/3 都把「同色路径合并」开关传给合并器');
  /* ④ 边界吸附重建必须保留每个子路径的 M/Z（旧实现把复合路径连成一条） */
  const snapFn = mp.slice(mp.indexOf('export function snapAdjacentBoundaries'), mp.indexOf('export function unifyEqualRadiiInSvg'));
  ok(/start: true/.test(snapFn) && /a\.start/.test(snapFn) && /a\.close/.test(snapFn),
    '边界吸附保留子路径结构（M/Z 逐个重建）');
  /* ⑤ 背景剥离必须在 SVGO / 同色合并之前，否则白背景会和白细节并成一条被整条删除 */
  const dropIdx = src.indexOf("if (post1.dropBg)");
  const svgoIdx = src.indexOf("if (wantSvgo) {");
  const mergeIdx = src.indexOf('await mergeSameColorPaths(svgText');
  ok(dropIdx > 0 && dropIdx < svgoIdx && dropIdx < mergeIdx, '背景剥离顺序在 SVGO / 同色合并之前');
  ok(/const bg = dropBackgroundLayer\(svgText/.test(src), '背景剥离调用保留');
  const en = fs.readFileSync(path.join(root, 'svg-enhance.js'), 'utf8');
  ok(/minCover = 0\.9/.test(en) && /bw >= canvasW \* minCover/.test(en),
    '背景剥离要求覆盖 ≥90% 画布（不误删白色主体）');
  /* ⑥ 上采样：width/height 与 viewBox 分离，禁止把 2 倍几何塞进 1 倍 viewBox */
  ok(/function ensureSvgSize\(svgText, w, h, force = false, viewW = w, viewH = h\)/.test(src)
    && /ensureSvgSize\(svgText, pw \/ upsampled, ph \/ upsampled, true, pw, ph\)/.test(src),
    '上采样输出 width/height 与 viewBox 分离');
  const dxf = fs.readFileSync(path.join(root, 'dxf-export.js'), 'utf8');
  ok(/const pxToMm = mmPerPx \*/.test(dxf) && /viewBox/.test(dxf), 'DXF 按 viewBox/width 比例换算毫米');
  /* ⑦ 颜色还原同时还原描边，避免描边补偿留下偏移色轮廓 */
  const compat = fs.readFileSync(path.join(root, 'svg-compat.js'), 'utf8');
  ok(/setAttribute\('stroke', back\)/.test(compat) && /setAttribute\('stroke', hex\(e\.from\)\)/.test(compat),
    '背景/保护色还原同步描边颜色');
  /* ⑧ 近似色合并按模板类型下发：插画类开，线稿/保真/极小文件关 */
  const tplSrc = src.slice(src.indexOf('const TEMPLATES = ['), src.indexOf('function setCtlValue'));
  const tplRows = [...tplSrc.matchAll(/id: '([a-z]+)'[\s\S]*?post: \{([^}]*)\}/g)]
    .map(m => ({ id: m[1], post: m[2] }));
  ok(tplRows.length === 6, '解析到 6 个模板的 post 配置（实得 ' + tplRows.length + '）');
  const missingSnap = tplRows.filter(r => !/fillSnap:\s*(true|false)/.test(r.post)).map(r => r.id);
  ok(missingSnap.length === 0, '每个模板都显式声明 fillSnap（缺失：' + (missingSnap.join(',') || '无') + '）');
  const snapOn = tplRows.filter(r => /fillSnap:\s*true/.test(r.post)).map(r => r.id);
  const snapOff = tplRows.filter(r => /fillSnap:\s*false/.test(r.post)).map(r => r.id);
  for (const id of ['daily', 'artwork', 'lean', 'editable']) {
    ok(snapOn.includes(id), '模板 ' + id + ' 近似色合并开启');
  }
  for (const id of ['faithful', 'line']) ok(snapOff.includes(id), '模板 ' + id + ' 近似色合并关闭');
}

console.log('\n=== v9.3 亚像素精绘引擎 + 一屏五页工作台与 1:1 图标 SVG 契约 ===');
{
  const navCount = (html.match(/<nav class="tabs"/g) || []).length;
  ok(navCount === 1, `全局导航栏唯一（实得 ${navCount}）`);
  ok(/<header class="topbar">[\s\S]*?<nav class="tabs"/.test(html) && !html.includes('class="nav-row"'),
    '功能导航已并入顶部 .topbar，移除独立 .nav-row');
  for (const tab of ['r2v', 'v2r', 'matte', 'opt', 'icon']) {
    ok(html.includes(`data-tab="${tab}"`), `保留顶层标签页 ${tab}`);
  }
  for (const id of ['drop1', 'drop2', 'drop3', 'drop4', 'rerun1']) {
    ok(!html.includes(`id="${id}"`), `已移除冗余元素 #${id}`);
  }
  for (const id of [
    'modeTabs', 'matteModeTabs', 'optModeTabs', 'iconModeTabs',
    'matteEngineSeg', 'matteAiBox', 'aiModelStatus', 'clearAiCacheBtn',
    'aiUpscale1', 'aiUpscaleBadge1', 'iAiUpscale', 'aiUpscaleBadge5',
    'iconBgMode', 'iconFitMode', 'emptyDrop1', 'emptyDrop5', 'pick1Btn', 'pick5Btn',
    'demo1Color', 'demo1Line', 'demo5', 'fromR2v5', 'import1', 'import5',
    'dl5Svg', 'dl5', 'dl5Ico', 'dl5Icns', 'dl5Zip', 'iconPreviewBar', 'iconViewSeg',
    'iColorMode', 'iconBatchBar', 'paletteBar', 'foldAdv', 'inspectBar',
    'viewSeg', 'zoomOut', 'zoomReset', 'zoomIn', 'zoomFit', 'noticeBar'
  ]) {
    ok(html.includes(`id="${id}"`), `#${id} 存在`);
  }
  ok(html.includes('data-shape="squircle"'), '图标生成圆角预设包含 Apple/Figma 超椭圆');
  ok(html.includes('data-val="ai"'), '图标生成背景处理包含按需 AI 复杂抠图');
  ok(fs.existsSync(path.join(root, 'precision-worker.js')), '纯 JS 精绘 Worker precision-worker.js 存在');
  ok(fs.existsSync(path.join(root, 'ai-runtime.js')), '共享 AI WebGPU/WASM 运行时 ai-runtime.js 存在');
  ok(fs.existsSync(path.join(root, 'ai-matte.js')), 'R2 按需 AI 复杂抠图模块 ai-matte.js 存在');
  ok(fs.existsSync(path.join(root, 'ai-upscale.js')), 'R2 按需 AI 2× 超分修复模块 ai-upscale.js 存在');
  ok(html.includes('data-engine="precision"'), '引擎切换栏包含精绘亚像素引擎');
  ok(/engine:\s*'precision'/.test(src), 'Tab 1 默认引擎已切换为 precision 亚像素精绘');
  ok(/class="stage-head"[\s\S]{0,650}id="dl5Svg"/.test(html), '#dl5Svg 已置于图标生成 .stage-head');
  for (const runId of ['run1', 'run2', 'run3', 'run4', 'run5']) {
    ok(new RegExp(`class="stage-head"[\\s\\S]{0,600}id="${runId}"`).test(html), `#${runId} 已置于右侧 .stage-head`);
  }
  ok((src.match(/#demo1Color/g) || []).length <= 1, '#demo1Color 无重复事件绑定');
  ok(/S1\.engine !== 'vtracer'/.test(src), 'VTracer 模式下隐藏高级区重复 #presets 网格');
  ok(/function buildWireframeSvg/.test(src), '线框与锚点检视构建函数存在');
  ok(!/(dlEps|dlDxf|exportMode|epsTransparent|foldEps3|toLegacySvg)/.test(html + src),
    'CorelDRAW X4 / CMYK EPS / DXF 已从界面彻底移除');
  const build = fs.readFileSync(path.join(root, 'scripts/build.mjs'), 'utf8');
  ok(/eps-export\.js/.test(build) && /dxf-export\.js/.test(build) && /cmyk\.js/.test(build),
    '已将废弃导出模块列入 build DEV_ONLY');
  ok(!/icon-studio\.js/.test(build), 'icon-studio.js 未被误排除出线上包');
  ok(!/precision-engine\.js/.test(build), 'precision-engine.js 未被误排除出线上包');
  ok(!/ai-matte\.js/.test(build), 'ai-matte.js 未被误排除出线上包');
  ok(!/ai-runtime\.js/.test(build) && !/ai-upscale\.js/.test(build), 'ai-runtime.js / ai-upscale.js 未被误排除出线上包');

  /* v10.0 全面审查守护断言（防止内存泄漏、默认参数退化与重复 DOM ID 复发） */
  const idSeen = new Set();
  const dupIds = [];
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    if (idSeen.has(m[1])) dupIds.push(m[1]);
    idSeen.add(m[1]);
  }
  ok(dupIds.length === 0, 'index.html 无重复 id（实得：' + (dupIds.join(',') || '无') + '）');
  ok(/rendered\.free\(\)/.test(src) && /inst\.free\(\)/.test(src), 'renderWithResvg 正确释放 resvg WASM 内存');
  ok(!/removeViewBox:\s*false/.test(src), '已清除 SVGO v4 废弃配置 removeViewBox 告警');
  ok(!/id="mergeOn3" checked/.test(html) && /id="smoothEdge3" min="0" max="3" value="0"/.test(html),
    'Tab 4 优化压缩默认无损（有损几何后处理默认关闭）');
  ok(PRESETS.precision.detail.opts.kind === 'art_blended',
    '高保真细节预设使用 art_blended 抗锯齿模式（避免 18 万节点退化）');
  const precSrc = fs.readFileSync(path.join(root, 'precision-engine.js'), 'utf8');
  ok(/opts\.strokeComp \? 0\.15 : 0/.test(precSrc), '精绘引擎 cutout 默认描边补偿宽度为四图扫参最优 0.15');
  ok(/function suppressSandwichedEdges/.test(precSrc) && /function hasMissedSolidPatch/.test(precSrc)
    && /function refineComponentColors/.test(precSrc) && /<g id="\$\{hex\}\$\{aHex\}">/.test(precSrc),
    '空间感知调色板 / 面积归一化逐区域重估聚类 / 夹层伪边消除 / #RRGGBBAA 分组已就位');
  ok(/canAbsorbInto/.test(precSrc) && /function polyMetrics/.test(precSrc) && /matchHoles/.test(precSrc),
    'v10.4 DAG 防震荡碎块吸收 / 零面积退化环过滤 / 逐图形独立 <path> 孔洞配对已就位');
  ok(/collapseGroups:\s*false[\s\S]{0,60}mergePaths:\s*false[\s\S]{0,60}cleanupIds:\s*false/.test(src),
    'v10.4 SVGO 对精绘与图标输出保留 <g id="#rrggbbff"> 与独立 <path>（不焊死路径）');
  const matteSrc = fs.readFileSync(path.join(root, 'matte.js'), 'utf8');
  ok(!/\(b - kb\) \* 0\.11/.test(matteSrc) && /export function protectInteriorFromMatte/.test(matteSrc),
    'matte.js 已修复蓝色通道色差低估并内置内部同色保护');
  ok(/id="mKeepInner" checked/.test(html), 'Tab 3 去背景默认开启保护主体内部同色');

  /* 执行 icon-studio.js、precision-engine.js、ai-matte.js 与 ai-upscale.js 纯逻辑单测 */
  for (const scriptName of ['scripts/verify-icon-studio.mjs', 'scripts/verify-precision.mjs', 'scripts/verify-ai-matte.mjs', 'scripts/verify-ai-upscale.mjs']) {
    const r = require('child_process').spawnSync(process.execPath,
      [path.join(root, scriptName)], { encoding: 'utf8' });
    const out = (r.stdout || '') + (r.stderr || '');
    const lines = out.split('\n').filter(l => l.includes('✓') || l.includes('✗'));
    for (const l of lines) ok(l.includes('✓'), l.replace(/^\s*[✓✗]\s*/, ''));
    if (r.status !== 0) ok(false, scriptName + ' 非零退出');
  }
}

console.log('\n' + (fail ? `✗ 失败 ${fail} 项` : '✓ 全部通过'));
process.exit(fail ? 1 : 0);

