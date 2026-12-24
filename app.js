/* KOKA-VectorKit —— 纯前端矢量转换器
 * 引擎在主线程按需加载（见下方「引擎（懒加载）」章节） */

import { restoreBackgroundColor, restoreProtectedColors } from './svg-compat.js';
import { removeSolidBackground, detectBackgroundColor, flattenOnto, opaqueRatio, protectInteriorFromMatte } from './matte.js';
import { mergeSameColorPaths, restoreLostDetails, snapAdjacentBoundaries, unifyEqualRadiiInSvg } from './merge-paths.js';
import { snapFillColors, dropBackgroundLayer, addStrokeCompensation } from './svg-enhance.js';
import { preprocess, countColors } from './preprocess.js';
import { vectorizePrecision } from './precision-engine.js';
import { ICO_SIZES, ICNS_SIZES, ZIP_PNG_SIZES, rgbArrToHex, findSubjectBounds, prepareIconWorkImage, renderSquareIconFromPrepared, buildIcoBlob, buildIcnsBlob, buildSquareSvg, buildZipBlob, buildIconManifestJson } from './icon-studio.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

function showNotice(msg, kind = 'err') {
  const bar = $('#noticeBar');
  const txt = $('#noticeMsg');
  if (!bar || !txt) { console.warn(msg); return; }
  txt.textContent = String(msg || '');
  bar.classList.remove('hidden', 'err', 'info');
  if (kind === 'err' || kind === 'info') bar.classList.add(kind);
}
function hideNotice() {
  const bar = $('#noticeBar');
  if (bar) bar.classList.add('hidden');
}

/* 上传时的解码上限：留出足够余量供「转换尺寸上限」做降采样 */
const MAX_SIDE = 2400;

/* ============================ 引擎（懒加载） ============================
 * 说明：曾尝试把引擎放进 Web Worker，但实测 module worker 内的模块加载
 * 会永久挂起（静态与动态 import 均如此，Chromium/Edge 复现），
 * 因此改为主线程懒加载 + 结果缓存 + 让出帧的方式保证流畅度。
 * 引擎只在首次真正用到时才下载，首屏不加载任何 wasm。
 */

const ENGINES = {
  precision: { mod: { vectorizePrecision }, loading: null },
  vtracer: { mod: null, loading: null },
  potrace: { mod: null, loading: null },
  resvg: { mod: null, loading: null },
  svgo: { mod: null, loading: null },
  imagetracer: { mod: null, loading: null }
};

/* 引擎加载超时：网络抖动/代理拦截时避免永久挂起（曾表现为"卡在加载中"） */
const ENGINE_TIMEOUT = 20000;

function withTimeout(promise, label, ms = ENGINE_TIMEOUT) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' 加载超时（' + Math.round(ms / 1000) + 's）')), ms);
    })
  ]);
}

function loadEngine(name) {
  const slot = ENGINES[name];
  if (slot.mod) return Promise.resolve(slot.mod);
  if (slot.loading) return slot.loading;

  slot.loading = (async () => {
    try {
      if (name === 'vtracer') {
        const m = await import('./vendor/vtracer.js');
        if (typeof m.initVtracerWasm === 'function') await m.initVtracerWasm();
        slot.mod = m;
      } else if (name === 'potrace') {
        const m = await import('./vendor/potrace.js');
        if (typeof m.init === 'function') await m.init();
        slot.mod = m;
      } else if (name === 'resvg') {
        const m = await import('./vendor/resvg.mjs');
        /* AbortController：超时真正中断下载（2.4MB，弱网下最易挂起） */
        const ac = new AbortController();
        const to = setTimeout(() => ac.abort(), ENGINE_TIMEOUT);
        const resp = await fetch('./vendor/resvg_bg.wasm', { signal: ac.signal })
          .finally(() => clearTimeout(to));
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const buf = await resp.arrayBuffer();
        await m.initWasm(new Response(buf, { headers: { 'Content-Type': 'application/wasm' } }));
        slot.mod = m;
      } else if (name === 'imagetracer') {
        slot.mod = await import('./vendor/imagetracer.js');
      } else if (name === 'svgo') {
        slot.mod = await import('./vendor/svgo.js');
      }
      return slot.mod;
    } catch (e) {
      slot.loading = null;
      throw e;
    }
  })();

  return slot.loading;
}

/* 默认精绘引擎为纯前端零依赖模块，首屏瞬时就绪；
   VTracer / Potrace / resvg / SVGO 均按需懒加载，显著降低首屏负载 */
async function warmup() {
  setChip('ready', '精绘引擎就绪');
}

const yieldFrame = () => new Promise(r => setTimeout(r, 0));

function dataUrlToBlob(dataUrl) {
  const head = dataUrl.slice(0, dataUrl.indexOf(','));
  const mime = (head.match(/:(.*?);/) || [])[1] || 'application/octet-stream';
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: mime });
}

/* canvas.toBlob 在部分环境（无头/虚拟时间）不会回调，这里做同步回退：
   1.5s 内 toBlob 没结果就改走同步的 toDataURL，保证一定能出图。 */
function canvasToBlob(canvas, format, quality) {
  return new Promise(resolve => {
    let settled = false;
    const fallback = () => {
      if (settled) return;
      settled = true;
      try { resolve(dataUrlToBlob(canvas.toDataURL(format, quality))); }
      catch (e) { resolve(null); }
    };
    const timer = setTimeout(fallback, 1500);
    try {
      canvas.toBlob(b => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(b || fallback());
      }, format, quality);
    } catch (e) {
      clearTimeout(timer);
      fallback();
    }
  });
}

/* 转换链路专用的加载：带超时，超时后清掉缓存槽，允许用户重试。
   背景：loadEngine 本身不设超时，若同源请求被代理/弱网挂起，await 会永久等待，
   按钮一直停在「转换中…」且不可点 —— 表现为卡死（2026-11-07 审查）。 */
async function loadEngineWithTimeout(name, label) {
  try {
    return await withTimeout(loadEngine(name), label);
  } catch (e) {
    const slot = ENGINES[name];
    if (slot) { slot.loading = null; slot.mod = null; }
    throw e;
  }
}

/* ---- 纯 JS Web Worker 调度器（精绘亚像素引擎专用，零 WASM，带 1.5s 握手超时自动降级主线程） ---- */
const PREC_WORKER = {
  worker: null,
  ready: false,
  failed: false,
  readyPromise: null,
  seq: 0,
  jobs: new Map()
};

function disablePrecisionWorker(reason) {
  if (reason) console.warn('精绘 Worker 降级到主线程：', reason);
  PREC_WORKER.failed = true;
  PREC_WORKER.ready = false;
  PREC_WORKER.readyPromise = null;
  if (PREC_WORKER.worker) {
    try { PREC_WORKER.worker.terminate(); } catch {}
    PREC_WORKER.worker = null;
  }
  for (const job of PREC_WORKER.jobs.values()) {
    job.reject(new Error('__FALLBACK_MAIN__'));
  }
  PREC_WORKER.jobs.clear();
}

function ensurePrecisionWorker() {
  if (PREC_WORKER.failed || typeof Worker === 'undefined') return Promise.resolve(null);
  if (PREC_WORKER.worker && PREC_WORKER.ready) return Promise.resolve(PREC_WORKER.worker);
  if (PREC_WORKER.readyPromise) return PREC_WORKER.readyPromise;

  PREC_WORKER.readyPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (w) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(w);
    };
    const timer = setTimeout(() => {
      disablePrecisionWorker('握手超时（1.5s）');
      finish(null);
    }, 1500);
    try {
      const w = new Worker(new URL('./precision-worker.js', import.meta.url), { type: 'module' });
      PREC_WORKER.worker = w;
      w.onmessage = (e) => {
        const msg = e.data || {};
        if (msg.type === 'ready') {
          PREC_WORKER.ready = true;
          finish(w);
          return;
        }
        const job = PREC_WORKER.jobs.get(msg.id);
        if (!job) return;
        if (msg.type === 'progress') {
          job.onProgress?.(msg.pct, msg.label);
        } else if (msg.type === 'done') {
          PREC_WORKER.jobs.delete(msg.id);
          job.resolve(msg.result);
        } else if (msg.type === 'error') {
          PREC_WORKER.jobs.delete(msg.id);
          job.reject(new Error(msg.message || 'Precision worker failed'));
        }
      };
      w.onerror = (err) => {
        disablePrecisionWorker(err && err.message ? err.message : 'Worker 启动异常');
        finish(null);
      };
    } catch (err) {
      disablePrecisionWorker(err && err.message ? err.message : err);
      finish(null);
    }
  });
  return PREC_WORKER.readyPromise;
}

async function runPrecisionInWorker(rgba, w, h, options = {}) {
  const { onProgress, ...serialOpts } = options || {};
  const worker = await ensurePrecisionWorker();
  if (!worker) {
    return await vectorizePrecision(rgba, w, h, options);
  }
  const id = ++PREC_WORKER.seq;
  const copy = new Uint8ClampedArray(rgba);
  try {
    return await new Promise((resolve, reject) => {
      PREC_WORKER.jobs.set(id, { resolve, reject, onProgress });
      worker.postMessage({ id, buffer: copy.buffer, width: w, height: h, options: serialOpts }, [copy.buffer]);
    });
  } catch (err) {
    if (err && err.message === '__FALLBACK_MAIN__') {
      return await vectorizePrecision(rgba, w, h, options);
    }
    throw err;
  }
}

async function vectorize(opts) {
  if (opts.engine === 'precision') {
    const res = await runPrecisionInWorker(opts.rgba, opts.w, opts.h, opts.options);
    if (opts.returnMeta) return res;
    return res.svg;
  }
  if (opts.engine === 'imagetracer') {
    const m = await loadEngineWithTimeout('imagetracer', 'ImageTracer');
    const IT = m.default || m.ImageTracer;
    if (!IT || typeof IT.imagedataToSVG !== 'function') throw new Error('ImageTracer 加载失败');
    /* 注意：ImageTracer 是"调色板量化 + 逐色区描摹"，对全彩插画会产出**极多路径**（实测 bc 1024²
       在 16 色下约 2.9 万条路径 / 5.8MB，32 色下达 6.4 万条 / 10.9MB）。故界面上标注为"实验"。 */
    return IT.imagedataToSVG({ width: opts.w, height: opts.h, data: new Uint8ClampedArray(opts.rgba) }, opts.options);
  }
  if (opts.engine === 'potrace') {
    const m = await loadEngineWithTimeout('potrace', 'Potrace');
    const imgData = new ImageData(new Uint8ClampedArray(opts.rgba), opts.w, opts.h);
    return await m.potrace(imgData, opts.options);
  }
  const m = await loadEngineWithTimeout('vtracer', 'VTracer');
  return m.vectorize_rgba(opts.rgba, opts.w, opts.h, opts.options);
}

async function svgoOptimize(svg, config) {
  const m = await loadEngineWithTimeout('svgo', 'SVGO');
  const res = m.optimize(svg, config);
  return res && res.data ? res.data : svg;
}

/* 把 SVG 栅格化为指定宽度的 RGBA（供「重栅格化精修」评估误差） */
async function renderRgba(svg, width) {
  const { png, width: w, height: h } = await renderWithResvg(svg, width);
  const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
  try {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    return { data: ctx.getImageData(0, 0, w, h).data, width: w, height: h };
  } finally {
    bmp.close && bmp.close();
  }
}

async function renderWithResvg(svg, width, background) {
  const m = await loadEngine('resvg');
  const o = { fitTo: { mode: 'width', value: width } };
  if (background && background !== 'transparent') o.background = background;
  const inst = new m.Resvg(svg, o);
  let rendered = null;
  try {
    rendered = inst.render();
    return { png: new Uint8Array(rendered.asPng()), width: rendered.width, height: rendered.height };
  } finally {
    if (rendered && typeof rendered.free === 'function') rendered.free();
    if (inst && typeof inst.free === 'function') inst.free();
  }
}

/* ============================ 通用工具 ============================ */

function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function makeUrl(prev, payload, mime) {
  if (prev && typeof prev === 'string' && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
  const blob = mime ? new Blob([payload], { type: mime }) : payload;
  return URL.createObjectURL(blob);
}

function revoke(u) {
  if (u && typeof u === 'string' && u.startsWith('blob:')) URL.revokeObjectURL(u);
}

const stripExt = n => n.replace(/\.[^.]+$/, '');

/* 判断 SVG 是否有可绘制内容：空 <svg> 会被 resvg/canvas 渲染成一张空白图，
   却一路"成功"到下载 —— 用户只会看到白图，不知道是文件本身没内容（审查 2026-11-07）。 */
const hasDrawable = text =>
  /<(path|rect|circle|ellipse|line|polyline|polygon|text|image|use)\b/i.test(text);

/* 实验性开关（默认全关，避免影响既有质量基线） */
/* 细节补点（眼白/高光还原）：判据与渲染比对逻辑已实现，但在纹理密集的插画
   （Baby Happy 蕨叶）上仍会补出多余元素——采样单点不够稳健。
   保持关闭，待改用多点采样 + 更严判据并通过多图验证后再启用。 */
const DETAIL_RESTORE = false;

/* w/h = 导出尺寸（width/height 属性）；viewW/viewH = 几何所在网格（viewBox）。
   小图自动 ×2 上采样时两者不同：几何在 2 倍网格上，显示尺寸要回到原图。
   旧实现只传一个尺寸，引擎输出又没有 viewBox → 给 2 倍几何配了 1 倍 viewBox，
   等于只导出左上角 1/4（小图丢失/错位的真正原因，2026-11-07 定位）。 */
function ensureSvgSize(svgText, w, h, force = false, viewW = w, viewH = h) {
  try {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    if (doc.querySelector('parsererror')) return svgText;
    const el = doc.documentElement;
    if (!el.getAttribute('xmlns')) el.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    if (!el.getAttribute('viewBox')) el.setAttribute('viewBox', `0 0 ${viewW} ${viewH}`);
    if (force || !el.getAttribute('width')) el.setAttribute('width', String(w));
    if (force || !el.getAttribute('height')) el.setAttribute('height', String(h));
    return new XMLSerializer().serializeToString(el);
  } catch {
    return svgText;
  }
}

function parseSvgMeta(text) {
  let w = 0, h = 0;
  try {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const el = doc.documentElement;
    const vb = (el.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) { w = vb[2]; h = vb[3]; }
    if (!w) {
      w = parseFloat(el.getAttribute('width')) || 300;
      h = parseFloat(el.getAttribute('height')) || 150;
    }
  } catch { w = 300; h = 150; }
  return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
}

async function readSvgFile(file) {
  const buf = await file.arrayBuffer();
  const u8 = new Uint8Array(buf);
  if (u8[0] === 0x1f && u8[1] === 0x8b) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }
  return new TextDecoder('utf-8').decode(buf);
}

async function gzipBlob(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Blob([await new Response(stream).arrayBuffer()], { type: 'image/svg+xml' });
}

function fileTag(host, file, onRemove) {
  host.innerHTML = '';
  const row = document.createElement('div');
  row.className = 'filetag';
  row.innerHTML = `<span class="nm"></span><span class="sz"></span><button class="rm" type="button" title="移除" aria-label="移除文件">×</button>`;
  $('.nm', row).textContent = file.name;
  $('.sz', row).textContent = fmtBytes(file.size);
  $('.rm', row).addEventListener('click', onRemove);
  host.appendChild(row);
}

const ICON_UPLOAD = `<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/></svg>`;

function emptyUploadState({ dropId, title, sub, pickId, pickLabel, extraActions = '' }) {
  return `<div class="empty empty-drop" id="${dropId}">
    <div class="big">${ICON_UPLOAD}</div>
    <div>${title}</div>
    ${sub ? `<div class="sub">${sub}</div>` : ''}
    <div class="empty-actions">
      <button class="btn sm" id="${pickId}" data-pick="1" type="button">${pickLabel}</button>
      ${extraActions}
    </div>
  </div>`;
}

/** 右侧舞台统一文件入口：空态点击选择、全程拖拽换图、阶段头部「换图」按钮 */
function createStageFilePicker(stageSelector, importBtnSelector, accept, onFile, opts = {}) {
  const stageEl = $(stageSelector);
  const stageCard = stageEl ? stageEl.closest('.stage') : null;
  const pick = document.createElement('input');
  pick.type = 'file';
  if (accept) pick.accept = accept;
  if (opts.multiple) pick.multiple = true;
  pick.style.display = 'none';
  document.body.appendChild(pick);
  const dispatchFiles = (fileList) => {
    const arr = Array.from(fileList || []).filter(Boolean);
    if (!arr.length) return;
    if (opts.onFiles && arr.length > 1) opts.onFiles(arr);
    else onFile(arr[0]);
  };
  pick.addEventListener('change', () => {
    dispatchFiles(pick.files);
    pick.value = '';
  });

  if (stageEl) {
    const dropHost = stageCard || stageEl;
    ['dragenter', 'dragover'].forEach(ev =>
      dropHost.addEventListener(ev, e => { e.preventDefault(); dropHost.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev =>
      dropHost.addEventListener(ev, e => { e.preventDefault(); dropHost.classList.remove('over'); }));
    dropHost.addEventListener('drop', e => {
      dispatchFiles(e.dataTransfer && e.dataTransfer.files);
    });
    stageEl.addEventListener('click', e => {
      const dropZone = e.target.closest('.empty-drop');
      if (!dropZone) return;
      if (e.target.closest('button') && !e.target.closest('[data-pick]')) return;
      pick.click();
    });
  }
  const importBtn = $(importBtnSelector);
  if (importBtn) importBtn.addEventListener('click', () => pick.click());
  return pick;
}

function setStageButtons(ids, visible) {
  ids.forEach(sel => {
    const el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  });
}

function statCard(items) {
  const wrap = document.createElement('div');
  wrap.className = 'stats';
  wrap.innerHTML = items.map(([k, v, u]) =>
    `<div class="stat"><div class="k">${k}</div><div class="v">${v}${u ? `<small>${u}</small>` : ''}</div></div>`
  ).join('');
  return wrap;
}

function setStats(oldId, items) {
  const card = statCard(items);
  card.id = oldId;
  const prev = $('#' + oldId);
  if (prev && prev.parentNode) prev.replaceWith(card);
  else $('#stage' + oldId.slice(-1)).parentNode.appendChild(card);
  return card;
}

function busy(btn, label) {
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span>${escapeHtml(label)}`;
  return () => { btn.disabled = false; btn.innerHTML = old; };
}

function emptyState(icon, title, sub) {
  return `<div class="empty">
    <div class="big">${icon}</div>
    <div>${title}</div>
    ${sub ? `<div class="sub">${sub}</div>` : ''}
  </div>`;
}

const ICON_IMAGE = `<svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.6"/><path d="M21 15l-5-5L5 21"/></svg>`;
const ICON_SQUEEZE = `<svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M5 8l7-5 7 5v8l-7 5-7-5z"/></svg>`;

/* ============================ 出图进度条 ============================
 * 引擎的 wasm 调用是同步阻塞的，拿不到真实百分比，因此采用「阶段式推进」：
 * 每个阶段映射到一个进度锚点，用定时器平滑插值靠近，不做假匀速动画。
 * 详见 docs/DESIGN.md 第八节。
 */

function createProgress(id) {
  const el = document.getElementById(id);
  if (!el) return null;
  const fill = el.querySelector('.progress-fill');
  const label = el.querySelector('.progress-label');

  let target = 0;
  let current = 0;
  let timer = null;
  let hideTimer = null;

  function paint() {
    fill.style.width = current.toFixed(2) + '%';
    el.setAttribute('aria-valuenow', String(Math.round(current)));
  }

  function step() {
    const diff = target - current;
    if (Math.abs(diff) < 0.4) {
      current = target;
      paint();
      timer = null;
      return;
    }
    current += diff * 0.2;
    paint();
    timer = setTimeout(step, 16);
  }

  function run() {
    if (timer === null) timer = setTimeout(step, 16);
  }

  function reset() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (hideTimer !== null) { clearTimeout(hideTimer); hideTimer = null; }
    current = 0;
    target = 0;
    paint();
    el.classList.remove('on', 'done', 'error');
    el.setAttribute('aria-valuenow', '0');
  }

  return {
    /** 开始：显示进度条并进入「准备」阶段 */
    start(text) {
      reset();
      el.classList.add('on');
      if (label) label.textContent = text || '准备中';
      target = 6;
      run();
    },
    /** 推进到指定阶段 */
    stage(pct, text) {
      if (pct > target) target = pct;
      if (label && text) label.textContent = text + ' ' + Math.round(target) + '%';
      run();
    },
    /** 完成：填满变绿，显示耗时，1.4s 后淡出 */
    done(text) {
      target = 100;
      if (label && text) label.textContent = text;
      el.classList.add('done');
      run();
      hideTimer = setTimeout(() => {
        el.classList.remove('on');
        hideTimer = null;
      }, 1400);
    },
    /** 失败：变红并保留，直到下次操作 */
    fail(text) {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (hideTimer !== null) { clearTimeout(hideTimer); hideTimer = null; }
      el.classList.add('error');
      if (label) label.textContent = text || '失败';
      target = Math.max(current, 12);
      run();
    },
    reset
  };
}

const PROG = {
  1: createProgress('prog1'),
  2: createProgress('prog2'),
  3: createProgress('prog3'),
  4: createProgress('prog4'),
  5: createProgress('prog5')
};

/* ============================ Tab 切换 ============================ */

$$('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.tab;
    $$('.tab').forEach(t => {
      const on = t.dataset.tab === target;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $$('.panel').forEach(p => p.classList.toggle('active', p.id === 'panel-' + target));
    try { S1.lastKey = ''; } catch (e) { /* 尚未初始化 */ }
    /* 按需预加载：切到对应页面时后台开始下载引擎，用户操作时已就绪 */
    if (target === 'v2r' || target === 'icon') loadEngine('resvg').catch(() => {});
    else if (target === 'opt') loadEngine('svgo').catch(() => {});
    else if (target === 'r2v') loadEngine('vtracer').catch(() => {});
    if (target === 'icon') try { syncIconFromR2vBtn(); } catch {}
  });
});

/* ============================ 引擎初始化 ============================ */

function setChip(state, text) {
  const chip = $('#engineChip');
  chip.classList.remove('busy', 'ready', 'err');
  if (state) chip.classList.add(state);
  $('#engineText').textContent = text;
}

/* ============================ 右上角开发者面板 ============================
 * 默认收起，点击按钮展开；支持点击外部关闭与 Esc 关闭。
 */

function wireDevPanel() {
  const btn = document.getElementById('devBtn');
  const panel = document.getElementById('devPanel');
  if (!btn || !panel) return;

  const setOpen = (open) => {
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    panel.hidden = !open;
  };

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(panel.hidden);
  });

  document.addEventListener('click', (e) => {
    if (panel.hidden) return;
    if (panel.contains(e.target) || btn.contains(e.target)) return;
    setOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.hidden) {
      setOpen(false);
      btn.focus();
    }
  });

  setOpen(false);
}

/* ---------- 图像预处理设置 ============================ */

const PRE_UI = {
  size: '#preSize', denoise: '#preDenoise', cdenoise: '#preContrast', smooth: '#preSmooth',
  smoothV: '#preSmoothV', colors: '#preColors', status: '#preStatus', sum: '#sumPre',
  res: '#preRes'
};

function collectPreOptions() {
  const size = parseInt($(PRE_UI.size).value, 10) || 0;
  const colors = parseInt($(PRE_UI.colors).value, 10) || 0;
  const denoise = $(PRE_UI.denoise).checked;
  const contrastDenoise = !!(PRE_UI.cdenoise && $(PRE_UI.cdenoise) && $(PRE_UI.cdenoise).checked);
  const smooth = parseInt($(PRE_UI.smooth).value, 10) || 0;
  /* 描摹分辨率：'auto' = 预算内一律 ×2（v8.8）；'2'/'3' = 强制倍数；'0' = 关闭 */
  const resEl = $(PRE_UI.res);
  const resRaw = resEl ? resEl.value : 'auto';
  const upsample = resRaw === 'auto';
  const upsampleFactor = resRaw === 'auto' || resRaw === '0' ? 0 : (parseInt(resRaw, 10) || 0);
  return {
    maxSide: size, denoise, contrastDenoise, smooth, maxColors: colors, upsample, upsampleFactor,
    active: !!size || denoise || contrastDenoise || !!smooth || colors >= 2 || upsample || upsampleFactor >= 2
  };
}

/** 摘要文字：折叠状态下也能看到当前设置 */
function updatePreSummary() {
  const o = collectPreOptions();
  const parts = [o.maxSide ? o.maxSide + 'px' : '原始尺寸'];
  if (o.contrastDenoise) parts.push('对比度降噪');
  if (o.upsampleFactor >= 2) parts.push('描摹 ×' + o.upsampleFactor);
  else if (o.upsample) parts.push('描摹 自动×2');
  if (o.denoise) parts.push('去噪');
  if (o.smooth) parts.push('平滑' + o.smooth);
  parts.push(o.maxColors >= 2 ? o.maxColors + ' 色' : '不限色');
  const el = $(PRE_UI.sum);
  if (el) el.textContent = parts.join(' · ');
}

function showPreStatus(stats) {
  const el = $(PRE_UI.status);
  if (!el || !stats) return;
  const lines = [];
  const cut = stats.colorsBefore - stats.colorsAfter;
  lines.push(`输出 ${stats.width}×${stats.height} · 颜色 <b>${stats.colorsBefore} → ${stats.colorsAfter}</b>`
    + (cut > 0 ? `（减少 ${cut}）` : '') + ` · 耗时 ${Math.round(stats.ms)}ms`);
  if (stats.steps.length) lines.push(stats.steps.map(s => escapeHtml(s)).join(' → '));
  el.innerHTML = lines.map((s, i) => `<div${i ? ' style="margin-top:3px"' : ''}>${s}</div>`).join('');
  el.classList.remove('hidden');
}

$(PRE_UI.smooth).addEventListener('input', e => {
  $(PRE_UI.smoothV).textContent = e.target.value;
  updatePreSummary();
  S1.lastKey = '';
});
[PRE_UI.size, PRE_UI.colors, PRE_UI.denoise, PRE_UI.cdenoise, PRE_UI.res].forEach(sel => {
  const el = $(sel);
  if (!el) return;
  el.addEventListener('change', () => {
    updatePreSummary();
    S1.lastKey = '';              // 预处理设置变化必须重新转换
  });
});
updatePreSummary();

const ENGINE_LABEL = { precision: '精绘亚像素', vtracer: 'VTracer', potrace: 'Potrace', imagetracer: 'ImageTracer' };

/* ============================ 预设与参数 ============================ */

const PRESETS = {
  precision: {
    balanced: { name: '默认均衡', desc: '抗锯齿解混 · 亚像素共享边界', opts: { kind: 'art_blended', quality: 'medium', layout: 'cutout', numColors: 0, toleranceScale: 1.0, smoothing: 1.0, cornerAngle: 120, minArea: 0, aaRejection: 'moderate', cleanLines: 1, fitCircles: 1, fitGradients: 1 } },
    cartoon:  { name: '卡通插画', desc: '保护浅色云朵、高光与小按钮', opts: { kind: 'art_blended', quality: 'high', layout: 'cutout', numColors: 0, toleranceScale: 0.9, smoothing: 1.0, cornerAngle: 120, minArea: 0, aaRejection: 'moderate', cleanLines: 1, fitCircles: 1, fitGradients: 1 } },
    minimal:  { name: '极简少节点', desc: '极致压缩节点 · 轮廓更圆润', opts: { kind: 'art_blended', quality: 'low', layout: 'cutout', numColors: 0, toleranceScale: 1.35, smoothing: 1.3, cornerAngle: 115, minArea: 0, aaRejection: 'aggressive', cleanLines: 1, fitCircles: 1, fitGradients: 1 } },
    detail:   { name: '高保真细节', desc: '保留细微高光、渐变与丰富层次', opts: { kind: 'art_blended', quality: 'high', layout: 'cutout', numColors: 0, toleranceScale: 0.85, smoothing: 0.85, cornerAngle: 125, minArea: 0, aaRejection: 'moderate', cleanLines: 1, fitCircles: 1, fitGradients: 1 } },
    stacked:  { name: '分层叠加', desc: '完整色块叠层 · 拖拽不露白缝', opts: { kind: 'art_blended', quality: 'medium', layout: 'stacked', numColors: 0, toleranceScale: 1.0, smoothing: 1.0, cornerAngle: 120, minArea: 0, aaRejection: 'moderate', cleanLines: 1, fitCircles: 1, fitGradients: 1 } },
    flat:     { name: '硬边扁平', desc: '无抗锯齿像素图与纯平图标', opts: { kind: 'art_flat', quality: 'medium', layout: 'cutout', numColors: 0, toleranceScale: 1.0, smoothing: 1.0, cornerAngle: 120, minArea: 0, aaRejection: 'none', cleanLines: 1, fitCircles: 1, fitGradients: 0 } }
  },
  imagetracer: {
    std:    { name: '标准（16色）', desc: '节点极多 · 体积大（实验）', opts: { numberofcolors: 16, ltres: 1, qtres: 1, pathomit: 8 } },
    detail: { name: '高细节（32色）', desc: '最保真 · 体积可达数十 MB', opts: { numberofcolors: 32, ltres: 0.5, qtres: 0.5, pathomit: 2 } },
    lean:   { name: '少节点（12色）', desc: '体积优先 · 细节让步', opts: { numberofcolors: 12, ltres: 2, qtres: 2, pathomit: 64 } },
    blur:   { name: '选择性模糊', desc: '按对比度去噪（blurdelta）', opts: { numberofcolors: 16, ltres: 1, qtres: 1, pathomit: 8, blurradius: 2, blurdelta: 30 } }
  },
  vtracer: {
    /* v7.1 参数寻优实测（bc.png 2048² → 1024² 栅格，逐区域 MSE + 3× 放大肉眼核对）：
       去噪 8→10（+0.22dB）、层差 16→32（+0.38dB）、路径精度 2→1（PSNR 持平、体积 -15%）。
       三项互不冲突、可叠加：PSNR 36.53→37.05，体积 78.6KB→39.6KB（减半）。
       逐区域 MSE 全部下降（眼睛高光 64.5→59.4），确认**未丢失高光/鼻孔等细节**。
       扫描另证实：cornerThreshold 60 / colorPrecision 6 / lengthThreshold 4 已是最优，保持不变。 */
    /* v8.2 修正：去噪 10 → 8。实测 bc-test（1280²，含 3×3 中值去噪）：
       去噪 10 = PSNR 32.63 / 白缺失 9551 px；去噪 8 = 33.23 / 8805 px；
       去噪 6 = 34.01 / 7914。10 是"丢细节最多"的一档，用户实测抱怨"丢失"。
       取 8：+0.60 dB、白缺失 −8%，对象数只从 67 增到 95（不像 6 那样翻倍）。 */
    /* v8.7：颜色精度 6→8、层差 32→16。依据 VM EPS 对照实测（bc / winter / sunflower / mandala 四图）：
       6/32 → 8/16 分别 +0.27 / +3.44 / +0.66 / +0.33 dB，白缝与观感代理不回归。
       旧值 6/32 是 v7.1 在旧管线上测得；当前管线（近似色合并 + 描边补偿）下会丢掉浅色带。 */
    logo:   { name: 'Logo 图标', desc: '默认均衡 · 细节与节点兼顾', opts: { clustering: 'color-cluster', hierarchical: 'cutout', filterSpeckle: 8, simplify: 1, colorPrecision: 8, layerDifference: 16, cornerThreshold: 60, lengthThreshold: 4, maxIterations: 10, mode: 'spline', pathPrecision: 1 } },
    detail: { name: '高细节', desc: '保留高光与细小结构', opts: { clustering: 'color-cluster', hierarchical: 'cutout', filterSpeckle: 4, simplify: 0, colorPrecision: 8, layerDifference: 16, cornerThreshold: 60, lengthThreshold: 4, maxIterations: 10, mode: 'spline', pathPrecision: 2 } },
    photo:  { name: '照片', desc: '连续色调 · 保留色彩过渡', opts: { preset: 'photo', hierarchical: 'cutout', filterSpeckle: 4, simplify: 1, colorPrecision: 8, layerDifference: 16, cornerThreshold: 60, lengthThreshold: 4, maxIterations: 10, mode: 'spline', pathPrecision: 1 } },
    line:   { name: '线稿 / 签名', desc: '黑白线条与轮廓', opts: { clustering: 'bw', adaptive: true, hierarchical: 'stacked', filterSpeckle: 2, cornerThreshold: 60, lengthThreshold: 4, maxIterations: 10, mode: 'spline', pathPrecision: 2 } },
    poster: { name: '海报扁平', desc: '自动减色 · 体积更精简', opts: { preset: 'poster', maxColors: 12, hierarchical: 'stacked', simplify: 1.5, optimize: 2, filterSpeckle: 4, colorPrecision: 8, layerDifference: 16, cornerThreshold: 60, lengthThreshold: 4, maxIterations: 10, mode: 'spline', pathPrecision: 2 } },
    pixel:  { name: '像素画', desc: '保留硬边方格', opts: { clustering: 'color-cluster', hierarchical: 'stacked', mode: 'pixel', filterSpeckle: 0, colorPrecision: 8, maxIterations: 0, pathPrecision: 0 } },
    /* vmde 档的 pathPrecision 同步降为 1：与 logo 同族，路径精度只影响坐标小数位数，
       PSNR 实测完全持平（锚点数逐位相同）、体积更小 → 无条件更优 */
    vmde:   { name: '最高保真', desc: '保留更多细微层次', opts: { clustering: 'color-cluster', hierarchical: 'cutout', mode: 'spline', filterSpeckle: 6, simplify: 1, colorPrecision: 8, layerDifference: 16, cornerThreshold: 60, lengthThreshold: 4, maxIterations: 10, pathPrecision: 1 } }
  },
  potrace: {
    sharp:  { name: '锐利线条', desc: '拐角保留，几何图形', opts: { turdsize: 2, alphamax: 0, opticurve: 1, opttolerance: 0.2, extractcolors: 0, turnpolicy: 4 } },
    smooth: { name: '圆润曲线', desc: '平滑，适合手绘', opts: { turdsize: 4, alphamax: 1.334, opticurve: 1, opttolerance: 0.4, extractcolors: 0, turnpolicy: 4 } },
    clean:  { name: '强去噪', desc: '忽略零碎斑点', opts: { turdsize: 16, alphamax: 1, opticurve: 1, opttolerance: 0.3, extractcolors: 0, turnpolicy: 4 } },
    poster: { name: '海报分层', desc: '多色调分色输出', opts: { turdsize: 2, alphamax: 1, opticurve: 1, opttolerance: 0.2, extractcolors: 1, posterizelevel: 8, posterizationalgorithm: 1, turnpolicy: 4 } }
  }
};

const SCHEMA = {
  precision: [
    { key: 'numColors', label: '最大色数（0 自动）', min: 0, max: 64, step: 1, def: 0 },
    { key: 'toleranceScale', label: '曲线宽松度（越大节点越少）', min: 0.4, max: 3.0, step: 0.1, def: 1.0 },
    { key: 'smoothing', label: '轮廓平滑度', min: 0, max: 2.5, step: 0.1, def: 1.0 },
    { key: 'cornerAngle', label: '锐角保留阈值（°）', min: 60, max: 165, step: 5, def: 120 },
    { key: 'minArea', label: '忽略碎块面积（0 自动）', min: 0, max: 80, step: 2, def: 0 }
  ],
  vtracer: [
    { key: 'filterSpeckle', label: '去噪强度（越小越细）', min: 0, max: 32, step: 1, def: 8 },
    { key: 'layerDifference', label: '色层差异（越大越少）', min: 0, max: 64, step: 1, def: 16 },
    { key: 'maxColors', label: '最大色数（0 不限）', min: 0, max: 64, step: 1, def: 0 },
    { key: 'cornerThreshold', label: '拐角阈值', min: 0, max: 180, step: 1, def: 60 },
    { key: 'lengthThreshold', label: '细节保留度', min: 0, max: 20, step: 1, def: 4 }
  ],
  imagetracer: [
    { key: 'numberofcolors', label: '颜色数（越少越省）', min: 2, max: 64, step: 1, def: 16 },
    { key: 'pathomit', label: '丢弃短路径（去噪）', min: 0, max: 128, step: 1, def: 8 },
    { key: 'ltres', label: '直线拟合容差', min: 0.1, max: 4, step: 0.1, def: 1 },
    { key: 'qtres', label: '曲线拟合容差', min: 0.1, max: 4, step: 0.1, def: 1 }
  ],
  potrace: [
    { key: 'turdsize', label: '去噪（忽略斑点）', min: 0, max: 32, step: 1, def: 2 },
    { key: 'alphamax', label: '拐角平滑', min: 0, max: 1.334, step: 0.001, def: 1 },
    { key: 'opttolerance', label: '曲线容差', min: 0, max: 1, step: 0.01, def: 0.2 },
    { key: 'posterizelevel', label: '色调分层数', min: 1, max: 16, step: 1, def: 8 }
  ]
};

const ADV = {
  precision: [
    { key: 'kind', label: '图像类型', type: 'select', options: [['art_blended', '抗锯齿图标 / 插画'], ['art_flat', '像素硬边 / 平涂'], ['photo', '连续色调 / 渐变']] },
    { key: 'quality', label: '精细档位', type: 'select', options: [['medium', '均衡（推荐）'], ['high', '高细节保高光'], ['low', '极简少节点']] },
    { key: 'layout', label: '层级模式', type: 'select', options: [['cutout', '无缝共享边界（紧凑）'], ['stacked', '完整叠层（易拖拽编辑）']] },
    { key: 'aaRejection', label: '抗锯齿去灰边', type: 'select', options: [['moderate', '标准（推荐）'], ['aggressive', '强力去灰边'], ['none', '关闭']] },
    { key: 'cleanLines', label: '直边与圆角还原', type: 'select', options: [['1', '开启'], ['0', '关闭']] },
    { key: 'fitCircles', label: '正圆/椭圆图元还原', type: 'select', options: [['1', '开启'], ['0', '关闭']] },
    { key: 'fitGradients', label: '微渐变拟合', type: 'select', options: [['1', '自动识别'], ['0', '纯平色块']] }
  ],
  imagetracer: [],
  vtracer: [
    { key: 'clustering', label: '分区算法', type: 'select', options: [['color-cluster', '色彩聚类（通用）'], ['bw', '黑白二值'], ['watershed', '分水岭']] },
    { key: 'hierarchical', label: '层级模式', type: 'select', options: [['stacked', '堆叠（上层覆盖下层）'], ['cutout', '无缝共用边界（马赛克）']] },
    { key: 'mode', label: '曲线模式', type: 'select', options: [['spline', '平滑样条'], ['polygon', '多边形'], ['pixel', '像素不简化']] },
    { key: 'colorPrecision', label: '颜色精度', type: 'range', min: 1, max: 8, step: 1, def: 8 },
    { key: 'pathPrecision', label: '路径精度', type: 'range', min: 0, max: 8, step: 1, def: 1 },
    { key: 'simplify', label: '曲线简化容差（0 关闭）', type: 'range', min: 0, max: 5, step: 0.5, def: 0 },
    { key: 'watershedDetail', label: '分水岭细节（仅分水岭生效）', type: 'range', min: 16, max: 512, step: 16, def: 128 },
    { key: 'optimize', label: '输出优化（0 关 / 1 清理 / 2 压缩）', type: 'range', min: 0, max: 2, step: 1, def: 0 }
  ],
  potrace: [
    { key: 'turnpolicy', label: '拐角策略', type: 'select', options: [['4', '少数派（推荐）'], ['0', '黑色优先'], ['1', '白色优先'], ['5', '多数派']] },
    { key: 'opticurve', label: '曲线优化', type: 'select', options: [['1', '开启'], ['0', '关闭']] },
    { key: 'extractcolors', label: '彩色分层', type: 'select', options: [['0', '关闭（纯黑白）'], ['1', '开启（海报化）']] }
  ]
};

const S1 = {
  imageData: null, file: null, srcUrl: '', outUrl: '', svgUrl: '', wireUrl: '',
  engine: 'precision', preset: 'balanced', template: 'daily',
  svg: '', rawSvgBeforeRemap: '', outBlob: null, outName: '', w: 0, h: 0,
  lastKey: '', lastResult: null, aiUpscaled: null,
  palette: [], customPalette: null, transparentColors: [], colorRemap: {}, palEditIdx: -1,
  viewMode: 'side', zoom: 1, panX: 0, panY: 0, splitPos: 0.5
};

function rgbKey(rgb) {
  return rgbArrToHex(rgb).toLowerCase();
}

function isRgbTransparent(rgb) {
  return S1.transparentColors.some(tc =>
    Math.abs(tc[0] - rgb[0]) <= 6 && Math.abs(tc[1] - rgb[1]) <= 6 && Math.abs(tc[2] - rgb[2]) <= 6
  );
}

function applySvgColorRemap(svgText, remap) {
  const entries = Object.entries(remap || {});
  if (!entries.length) return svgText;
  let out = svgText;
  for (const [fromHex, toHex] of entries) {
    if (!fromHex || !toHex || fromHex.toLowerCase() === toHex.toLowerCase()) continue;
    const fLow = fromHex.toLowerCase();
    const tLow = toHex.toLowerCase();
    const variants = [fLow];
    if (/^#[0-9a-f]{6}$/.test(fLow) && fLow[1] === fLow[2] && fLow[3] === fLow[4] && fLow[5] === fLow[6]) {
      variants.push('#' + fLow[1] + fLow[3] + fLow[5]);
    }
    for (const v of variants) {
      const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(fill|stroke|stop-color)=["']${esc}["']`, 'gi');
      out = out.replace(re, `$1="${tLow}"`);
    }
    const escFull = fLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const reG = new RegExp(`(<g\\b[^>]*\\bid=["'])${escFull}([0-9a-f]{2}["'])`, 'gi');
    out = out.replace(reG, `$1${tLow}$2`);
  }
  return out;
}

function renderPaletteBar() {
  const bar = $('#paletteBar');
  if (!bar) return;
  if (S1.engine !== 'precision' || !S1.svg || !S1.palette.length) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  const hasCustom = !!(S1.customPalette || S1.transparentColors.length || Object.keys(S1.colorRemap).length);
  const activeCount = S1.palette.filter(c => !isRgbTransparent(c)).length;

  const dotsHtml = S1.palette.map((rgb, idx) => {
    const baseHex = rgbKey(rgb);
    const shownHex = (S1.colorRemap[baseHex] || baseHex).toUpperCase();
    const isTrans = isRgbTransparent(rgb);
    const on = idx === S1.palEditIdx;
    return `<button type="button" class="pal-dot${on ? ' on' : ''}${isTrans ? ' trans' : ''}" data-pidx="${idx}" style="background:${shownHex}" title="${shownHex}${isTrans ? '（已设为透明）' : ' · 点击改色 / 合并 / 设透明'}"></button>`;
  }).join('');

  let popHtml = '';
  if (S1.palEditIdx >= 0 && S1.palEditIdx < S1.palette.length) {
    const rgb = S1.palette[S1.palEditIdx];
    const baseHex = rgbKey(rgb);
    const shownHex = (S1.colorRemap[baseHex] || baseHex).toLowerCase();
    const isTrans = isRgbTransparent(rgb);
    const canRemove = S1.palette.filter(c => !isRgbTransparent(c)).length > 2;
    popHtml = `
      <div class="pal-pop" id="palPop">
        <input type="color" id="palPick" value="${shownHex}" title="修改该色块颜色（品牌色）">
        <span class="pal-hex" id="palHexLbl">${shownHex.toUpperCase()}</span>
        <button type="button" class="btn ghost xs" id="palToggleTrans">${isTrans ? '恢复显示' : '设为透明'}</button>
        ${canRemove && !isTrans ? '<button type="button" class="btn ghost xs" id="palMergeBtn" title="从调色板移除该色并归入邻近主色">移除并归并</button>' : ''}
        <button type="button" class="btn ghost xs" id="palClosePop" title="关闭">×</button>
      </div>`;
  }

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <span class="palette-lbl">色板 ${activeCount} 色${hasCustom ? ' · 已微调' : ''}</span>
    <div class="palette-swatches">${dotsHtml}</div>
    <div class="pal-actions">
      ${hasCustom ? '<button type="button" class="pal-reset" id="palResetBtn">重置色板</button>' : ''}
    </div>
    ${popHtml}
  `;
}

if ($('#paletteBar')) {
  $('#paletteBar').addEventListener('click', e => {
    const dot = e.target.closest('.pal-dot');
    if (dot) {
      const idx = parseInt(dot.dataset.pidx, 10);
      S1.palEditIdx = (S1.palEditIdx === idx) ? -1 : idx;
      renderPaletteBar();
      return;
    }
    if (e.target.closest('#palClosePop')) {
      S1.palEditIdx = -1;
      renderPaletteBar();
      return;
    }
    if (e.target.closest('#palResetBtn')) {
      S1.customPalette = null;
      S1.transparentColors = [];
      S1.colorRemap = {};
      S1.palEditIdx = -1;
      S1.lastKey = '';
      runVectorize(true);
      return;
    }
    if (e.target.closest('#palToggleTrans') && S1.palEditIdx >= 0) {
      const rgb = S1.palette[S1.palEditIdx];
      if (!rgb) return;
      if (isRgbTransparent(rgb)) {
        S1.transparentColors = S1.transparentColors.filter(tc =>
          !(Math.abs(tc[0] - rgb[0]) <= 6 && Math.abs(tc[1] - rgb[1]) <= 6 && Math.abs(tc[2] - rgb[2]) <= 6)
        );
      } else {
        S1.transparentColors.push([...rgb]);
      }
      S1.palEditIdx = -1;
      S1.lastKey = '';
      runVectorize(true);
      return;
    }
    if (e.target.closest('#palMergeBtn') && S1.palEditIdx >= 0) {
      if (S1.palette.length <= 2) {
        showNotice('至少保留 2 种颜色才可合并', 'info');
        return;
      }
      const nextPal = S1.palette.filter((_, j) => j !== S1.palEditIdx).map(c => [...c]);
      S1.customPalette = nextPal;
      S1.palEditIdx = -1;
      S1.lastKey = '';
      runVectorize(true);
    }
  });
  $('#paletteBar').addEventListener('input', e => {
    if (e.target && e.target.id === 'palPick' && S1.palEditIdx >= 0 && S1.rawSvgBeforeRemap) {
      const rgb = S1.palette[S1.palEditIdx];
      if (!rgb) return;
      const baseHex = rgbKey(rgb);
      const nextHex = e.target.value.toLowerCase();
      S1.colorRemap[baseHex] = nextHex;
      const lbl = $('#palHexLbl');
      if (lbl) lbl.textContent = nextHex.toUpperCase();
      const dot = $(`#paletteBar .pal-dot[data-pidx="${S1.palEditIdx}"]`);
      if (dot) dot.style.background = nextHex;
      const updated = applySvgColorRemap(S1.rawSvgBeforeRemap, S1.colorRemap);
      showVectorResult(updated, 0, S1.lastKey);
    }
  });
}

function renderPresets() {
  const host = $('#presets');
  const showGrid = S1.engine !== 'vtracer' && S1.engine !== 'precision';
  host.classList.toggle('hidden', !showGrid);
  host.innerHTML = '';
  if (showGrid) {
    Object.entries(PRESETS[S1.engine]).forEach(([id, p]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'preset' + (id === S1.preset ? ' on' : '');
      b.innerHTML = `<span class="p1"></span><span class="p2"></span>`;
      $('.p1', b).textContent = p.name;
      $('.p2', b).textContent = p.desc;
      b.addEventListener('click', () => {
        S1.preset = id;
        S1.lastKey = '';              // 切预设必须让下次转换重新计算（否则会复用上次结果 → "不切换"的观感）
        renderPresets();
        renderParams();
      });
      host.appendChild(b);
    });
  }
}

function sliderRow(def, val, onChange) {
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = `<label></label><input type="range" min="${def.min}" max="${def.max}" step="${def.step}"><output></output>`;
  $('label', row).textContent = def.label;
  const input = $('input', row);
  const out = $('output', row);
  input.value = val;
  out.textContent = val;
  input.addEventListener('input', () => { out.textContent = input.value; if (onChange) onChange(); });
  return row;
}

function renderParams() {
  /* 防御：引擎与预设必须匹配（引擎切换会重建预设按钮，若外部持有旧引用可能传入过期 id） */
  const _P = PRESETS[S1.engine] && PRESETS[S1.engine][S1.preset];
  if (!_P) { console.warn('预设与引擎不匹配，已忽略渲染：', S1.engine, S1.preset); return; }
  const opts = _P.opts;
  const host = $('#params');
  host.innerHTML = '';

  SCHEMA[S1.engine].forEach(def => {
    const val = opts[def.key] !== undefined ? opts[def.key] : (def.def !== undefined ? def.def : def.min);
    host.appendChild(sliderRow(def, val));
  });

  const advHost = $('#advBox');
  advHost.innerHTML = '';
  ADV[S1.engine].forEach(def => {
    if (def.type === 'select') {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `<label></label><select>${def.options.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>`;
      $('label', row).textContent = def.label;
      const val = opts[def.key] !== undefined ? opts[def.key] : def.options[0][0];
      $('select', row).value = String(val);
      advHost.appendChild(row);
    } else {
      const val = opts[def.key] !== undefined ? opts[def.key] : (def.def !== undefined ? def.def : def.min);
      advHost.appendChild(sliderRow(def, val));
    }
  });
}

function collectOptions() {
  const _P = PRESETS[S1.engine] && PRESETS[S1.engine][S1.preset];
  if (!_P) { console.warn('预设与引擎不匹配，已回退到该引擎首个预设：', S1.engine, S1.preset); S1.preset = Object.keys(PRESETS[S1.engine])[0]; }
  const base = Object.assign({}, PRESETS[S1.engine][S1.preset].opts);
  const rows = $$('#params .row');
  SCHEMA[S1.engine].forEach((def, i) => {
    base[def.key] = parseFloat($('input', rows[i]).value);
  });
  const advRows = $$('#advBox .row');
  ADV[S1.engine].forEach((def, i) => {
    const el = $('select', advRows[i]) || $('input', advRows[i]);
    if (def.type === 'select') {
      const raw = el.value;
      base[def.key] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
    } else {
      base[def.key] = parseFloat(el.value);
    }
  });
  if (S1.engine === 'precision') {
    base.cleanLines = !!Number(base.cleanLines);
    base.fitCircles = !!Number(base.fitCircles);
    base.fitGradients = base.fitGradients === undefined ? true : !!Number(base.fitGradients);
  } else if (S1.engine === 'vtracer') {
    if (!base.maxColors) delete base.maxColors;
    if (!base.simplify) delete base.simplify;
    /* watershedDetail 仅分水岭分区下有意义；optimize=0 等同于不传（保持引擎默认），避免改变现有档位行为 */
    if (base.clustering !== 'watershed') delete base.watershedDetail;
    if (!base.optimize) delete base.optimize;
    if (base.clustering === 'bw') {
      delete base.colorPrecision;
      delete base.layerDifference;
      delete base.palette;
      delete base.maxColors;
    }
  } else if (!base.extractcolors) {
    delete base.posterizelevel;
    delete base.posterizationalgorithm;
  }
  return base;
}

/* ============================ Tab1 · 位图转矢量 ============================ */

async function loadRaster(file) {
  if (!file.type.startsWith('image/')) throw new Error('请选择图片文件');
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  return { imageData: ctx.getImageData(0, 0, w, h), w, h };
}

/** 从 SVG 路径 d 中抽取锚点坐标（用于线框节点检视） */
function extractPathAnchors(d, out, cap = 6000) {
  const re = /[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g;
  const toks = d.match(re) || [];
  let i = 0, cmd = '', cx = 0, cy = 0, sx = 0, sy = 0;
  const num = () => parseFloat(toks[i++]);
  const hasNum = () => i < toks.length && !/^[A-Za-z]$/.test(toks[i]);
  const push = (x, y) => {
    if (isFinite(x) && isFinite(y) && out.length < cap) out.push([x, y]);
  };
  while (i < toks.length && out.length < cap) {
    if (/^[A-Za-z]$/.test(toks[i])) {
      cmd = toks[i++];
      if (cmd === 'Z' || cmd === 'z') { cx = sx; cy = sy; continue; }
    }
    if (!cmd) { i++; continue; }
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    if (C === 'M') {
      let x = num(), y = num();
      if (rel) { x += cx; y += cy; }
      cx = sx = x; cy = sy = y;
      push(cx, cy);
      while (hasNum()) {
        let lx = num(), ly = num();
        if (rel) { lx += cx; ly += cy; }
        cx = lx; cy = ly;
        push(cx, cy);
      }
      cmd = rel ? 'l' : 'L';
    } else if (C === 'L') {
      while (hasNum()) {
        let x = num(), y = num();
        if (rel) { x += cx; y += cy; }
        cx = x; cy = y;
        push(cx, cy);
      }
    } else if (C === 'H') {
      while (hasNum()) {
        let x = num();
        cx = rel ? cx + x : x;
        push(cx, cy);
      }
    } else if (C === 'V') {
      while (hasNum()) {
        let y = num();
        cy = rel ? cy + y : y;
        push(cx, cy);
      }
    } else if (C === 'C') {
      while (hasNum()) {
        num(); num(); num(); num();
        let x = num(), y = num();
        if (rel) { x += cx; y += cy; }
        cx = x; cy = y;
        push(cx, cy);
      }
    } else if (C === 'S' || C === 'Q') {
      while (hasNum()) {
        num(); num();
        let x = num(), y = num();
        if (rel) { x += cx; y += cy; }
        cx = x; cy = y;
        push(cx, cy);
      }
    } else if (C === 'T') {
      while (hasNum()) {
        let x = num(), y = num();
        if (rel) { x += cx; y += cy; }
        cx = x; cy = y;
        push(cx, cy);
      }
    } else if (C === 'A') {
      while (hasNum()) {
        num(); num(); num(); num(); num();
        let x = num(), y = num();
        if (rel) { x += cx; y += cy; }
        cx = x; cy = y;
        push(cx, cy);
      }
    } else {
      i++;
    }
  }
}

/** 生成「线框 + 锚点」SVG 字符串，用于检视曲线顺滑度与节点密度 */
function buildWireframeSvg(svgText) {
  try {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    if (doc.querySelector('parsererror')) return svgText;
    doc.querySelectorAll('script').forEach(el => el.remove());
    const root = doc.documentElement;
    if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    if (!root.getAttribute('viewBox') && S1.w && S1.h) {
      root.setAttribute('viewBox', `0 0 ${S1.w} ${S1.h}`);
    }
    const anchors = [];
    doc.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line').forEach(el => {
      if (el.closest('defs, clipPath, mask')) return;
      el.setAttribute('fill', 'rgba(139, 111, 240, 0.06)');
      el.setAttribute('stroke', '#6D28D9');
      el.setAttribute('stroke-width', '1.15');
      el.setAttribute('vector-effect', 'non-scaling-stroke');
      el.setAttribute('stroke-linejoin', 'round');
      if (el.tagName.toLowerCase() === 'path') {
        extractPathAnchors(el.getAttribute('d') || '', anchors, 6000);
      }
    });
    if (anchors.length) {
      const dotPath = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      const cmds = anchors.map(([x, y]) => `M${Math.round(x * 100) / 100} ${Math.round(y * 100) / 100}h0.001`).join('');
      dotPath.setAttribute('d', cmds);
      dotPath.setAttribute('fill', 'none');
      dotPath.setAttribute('stroke', '#EC4899');
      dotPath.setAttribute('stroke-width', '4.2');
      dotPath.setAttribute('stroke-linecap', 'round');
      dotPath.setAttribute('vector-effect', 'non-scaling-stroke');
      root.appendChild(dotPath);
    }
    return new XMLSerializer().serializeToString(root);
  } catch {
    return svgText;
  }
}

function updateInspectControls() {
  const hasSrc = !!S1.imageData;
  const hasSvg = !!S1.svgUrl;
  const bar = $('#inspectBar');
  if (bar) bar.classList.toggle('hidden', !hasSrc);
  $$('#viewSeg button').forEach(b => {
    const v = b.dataset.view;
    b.disabled = v === 'side' ? !hasSrc : !hasSvg;
    b.classList.toggle('on', v === S1.viewMode);
  });
  ['#zoomOut', '#zoomReset', '#zoomIn', '#zoomFit'].forEach(sel => {
    const el = $(sel);
    if (el) el.disabled = !hasSrc;
  });
  const zr = $('#zoomReset');
  if (zr) zr.textContent = Math.round(S1.zoom * 100) + '%';
}

function computeBaseDisplaySize(box) {
  const cw = Math.max(120, (box ? box.clientWidth : 460) - 24);
  const ch = Math.max(160, (box ? box.clientHeight : 420) - 24);
  const sw = S1.w || 400, sh = S1.h || 400;
  const scale = Math.min(cw / sw, ch / sh);
  return { w: Math.max(1, sw * scale), h: Math.max(1, sh * scale) };
}

function applyViewportTransform() {
  const stage = $('#stage1');
  if (!stage) return;
  const box = stage.querySelector('.canvas-wrap.zoomable, .split-box');
  if (!box) return;
  const base = computeBaseDisplaySize(box);
  const dw = (base.w * S1.zoom).toFixed(2) + 'px';
  const dh = (base.h * S1.zoom).toFixed(2) + 'px';
  stage.querySelectorAll('.vp-layer').forEach(layer => {
    layer.style.transform = `translate(${S1.panX.toFixed(1)}px, ${S1.panY.toFixed(1)}px)`;
    const img = layer.querySelector('img');
    if (img) {
      img.style.width = dw;
      img.style.height = dh;
      if (img.dataset.raster === '1') img.classList.toggle('pixelated', S1.zoom >= 2);
    }
  });
  const zr = $('#zoomReset');
  if (zr) zr.textContent = Math.round(S1.zoom * 100) + '%';
}

function wirePanZoom(container) {
  if (!container) return;
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  container.addEventListener('pointerdown', e => {
    if (e.target.closest('.split-divider')) return;
    dragging = true;
    sx = e.clientX; sy = e.clientY;
    ox = S1.panX; oy = S1.panY;
    container.classList.add('grabbing');
    container.setPointerCapture && container.setPointerCapture(e.pointerId);
  });
  container.addEventListener('pointermove', e => {
    if (!dragging) return;
    S1.panX = ox + (e.clientX - sx);
    S1.panY = oy + (e.clientY - sy);
    applyViewportTransform();
  });
  const stop = () => { dragging = false; container.classList.remove('grabbing'); };
  container.addEventListener('pointerup', stop);
  container.addEventListener('pointercancel', stop);
  container.addEventListener('wheel', e => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    S1.zoom = Math.max(0.5, Math.min(8, S1.zoom * factor));
    applyViewportTransform();
  }, { passive: false });
}

function renderStage1() {
  const stage = $('#stage1');
  if (!S1.imageData) return;
  if (!S1.svgUrl && S1.viewMode !== 'side') S1.viewMode = 'side';

  if (S1.viewMode === 'split' && S1.svgUrl) {
    const pct = (S1.splitPos * 100).toFixed(2);
    stage.innerHTML = `
      <div class="split-box" id="splitBox">
        <div class="vp-layer"><img src="${S1.svgUrl}" alt="矢量结果"></div>
        <div class="split-clip" id="splitClip" style="clip-path:inset(0 ${(100 - parseFloat(pct)).toFixed(2)}% 0 0)">
          <div class="vp-layer"><img src="${S1.srcUrl}" alt="原图" data-raster="1"></div>
        </div>
        <span class="split-badge left">原图位图</span>
        <span class="split-badge right">矢量 SVG</span>
        <div class="split-divider" id="splitDiv" style="left:${pct}%"><div class="split-knob">⇄</div></div>
      </div>`;
    const box = $('#splitBox');
    wirePanZoom(box);
    const div = $('#splitDiv');
    const clip = $('#splitClip');
    let sliding = false;
    div.addEventListener('pointerdown', e => {
      e.stopPropagation();
      sliding = true;
      div.setPointerCapture && div.setPointerCapture(e.pointerId);
    });
    div.addEventListener('pointermove', e => {
      if (!sliding) return;
      const r = box.getBoundingClientRect();
      S1.splitPos = Math.max(0.03, Math.min(0.97, (e.clientX - r.left) / Math.max(1, r.width)));
      const p = (S1.splitPos * 100).toFixed(2);
      div.style.left = p + '%';
      clip.style.clipPath = `inset(0 ${(100 - parseFloat(p)).toFixed(2)}% 0 0)`;
    });
    div.addEventListener('pointerup', () => { sliding = false; });
    div.addEventListener('pointercancel', () => { sliding = false; });
  } else if (S1.viewMode === 'vector' && S1.svgUrl) {
    stage.innerHTML = `
      <div class="pane">
        <div class="pane-head"><span>矢量结果（SVG）</span><span class="hint">${S1.w} × ${S1.h}</span></div>
        <div class="canvas-wrap zoomable"><div class="vp-layer"><img src="${S1.svgUrl}" alt="矢量结果"></div></div>
      </div>`;
    wirePanZoom(stage.querySelector('.canvas-wrap.zoomable'));
  } else if (S1.viewMode === 'wire' && S1.wireUrl) {
    stage.innerHTML = `
      <div class="pane">
        <div class="pane-head"><span>线框与锚点检视（粉点为锚点）</span><span class="hint">可滚轮放大至 800% 细看节点</span></div>
        <div class="canvas-wrap zoomable"><div class="vp-layer"><img src="${S1.wireUrl}" alt="线框与锚点"></div></div>
      </div>`;
    wirePanZoom(stage.querySelector('.canvas-wrap.zoomable'));
  } else {
    const outPane = S1.svgUrl
      ? `<div class="canvas-wrap zoomable"><div class="vp-layer"><img src="${S1.svgUrl}" alt="矢量化结果"></div></div>`
      : `<div class="canvas-wrap" id="wrap1">${emptyState('', '点击「开始转换」', '支持放大、拉链叠加与线框节点检视')}</div>`;
    stage.innerHTML = `
      <div class="pane" data-pane="src">
        <div class="pane-head"><span>原图</span><span class="hint">${S1.w} × ${S1.h}</span></div>
        <div class="canvas-wrap zoomable"><div class="vp-layer"><img id="imgSrc" src="${S1.srcUrl}" alt="原图" data-raster="1"></div></div>
      </div>
      <div class="pane" data-pane="out">
        <div class="pane-head"><span>矢量化结果</span><span class="hint" id="outPaneHint">${S1.svgUrl ? '可拖拽平移 / 滚轮缩放' : '等待转换'}</span></div>
        ${outPane}
      </div>`;
    stage.querySelectorAll('.canvas-wrap.zoomable').forEach(wirePanZoom);
  }
  updateInspectControls();
  requestAnimationFrame(applyViewportTransform);
}

function showVectorResult(svgText, ms, key) {
  const bytes = new Blob([svgText]).size;
  const paths = (svgText.match(/<path/gi) || []).length;
  const nodes = (svgText.match(/[MmLlCcSsQqTtAaZz]/g) || []).length;

  S1.svgUrl = makeUrl(S1.svgUrl, svgText, 'image/svg+xml');
  S1.wireUrl = makeUrl(S1.wireUrl, buildWireframeSvg(svgText), 'image/svg+xml');
  S1.svg = svgText;
  S1.outBlob = new Blob([svgText], { type: 'image/svg+xml' });
  S1.lastKey = key;

  renderStage1();
  $('#hint1').textContent = ms.toFixed(0) + ' ms';

  setStats('stats1', [
    ['输出体积', fmtBytes(bytes)],
    ['路径数', paths],
    ['路径节点', nodes],
    ['耗时', ms.toFixed(0), 'ms']
  ]);

  $('#dl1').disabled = false;
  $('#copy1').disabled = false;
  try { syncIconFromR2vBtn(); } catch {}
}

/* 并发保护：模板点击会在转换进行中再排一次 runVectorize（见 applyTemplate），
   两次并发跑会让「后完成的」覆盖结果（可能是旧配置），且 busy() 的 innerHTML
   还原顺序也会出错。这里改成「进行中则挂起一次，结束后补跑最新配置」（审查 2026-11-07）。 */
let vectorRunActive = false;
let vectorRunPending = false;

function resizeImageDataMaxSide(imgData, maxSide) {
  const { width: w, height: h } = imgData;
  if (!maxSide || Math.max(w, h) <= maxSide) return imgData;
  const scale = maxSide / Math.max(w, h);
  const nw = Math.max(1, Math.round(w * scale));
  const nh = Math.max(1, Math.round(h * scale));
  const srcC = document.createElement('canvas');
  srcC.width = w; srcC.height = h;
  srcC.getContext('2d').putImageData(imgData, 0, 0);
  const dstC = document.createElement('canvas');
  dstC.width = nw; dstC.height = nh;
  const ctx = dstC.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(srcC, 0, 0, nw, nh);
  return ctx.getImageData(0, 0, nw, nh);
}

async function runVectorize(force) {
  if (!S1.imageData) return;
  if (vectorRunActive) { vectorRunPending = true; return; }
  vectorRunActive = true;
  const btn = $('#run1');
  const prog = PROG[1];
  const restore = busy(btn, '转换中…');
  prog.start('准备中');

  try {
    hideNotice();
    const options = collectOptions();
    const wantSvgo = $('#svgoOn').checked;
    const preOpts = collectPreOptions();
    const post1 = collectPostOptions(1);
    const wantAiUpscale = !!($('#aiUpscale1') && $('#aiUpscale1').checked);
    const isPrecision = S1.engine === 'precision';
    const key = JSON.stringify({
      e: S1.engine, o: options, s: wantSvgo,
      p: preOpts, q: post1, au: wantAiUpscale,
      cp: isPrecision ? S1.customPalette : null,
      tc: isPrecision ? S1.transparentColors : null,
      w: S1.w, h: S1.h, f: S1.file && S1.file.name
    });

    if (!force && key === S1.lastKey && S1.svg) {
      restore();
      prog.done('已复用上次结果');
      $('#hint1').textContent = '已复用上次结果';
      return;
    }

    /* 可选外挂：AI 2× 超分去噪清晰化（2.3 MB R2 轻量模型，WebGPU 优先加速，同图结果缓存复用） */
    let workSource = S1.imageData;
    let aiUpMeta = null;
    if (wantAiUpscale) {
      if (S1.aiUpscaled && S1.aiUpscaled.imageData) {
        aiUpMeta = S1.aiUpscaled;
        workSource = aiUpMeta.imageData;
      } else {
        prog.stage(8, '准备 AI 高清修复模型');
        const { upscaleImageAi } = await import('./ai-upscale.js');
        aiUpMeta = await upscaleImageAi(S1.imageData, {
          onProgress: (p, label) => prog.stage(Math.min(34, Math.max(6, Math.round(p * 0.34))), label)
        });
        S1.aiUpscaled = aiUpMeta;
        workSource = aiUpMeta.imageData;
        refreshAiModelStatus();
      }
    }

    /* 图像预处理：
       - 精绘亚像素引擎自带预乘 Alpha 超采样与抗锯齿解混，直接吃原图/AI 修复图原始梯度（仅遵循尺寸上限）；
       - VTracer / Potrace / ImageTracer 走传统预处理（降采样/×2 上采样/去噪/色数压制）。 */
    const baseStage = wantAiUpscale ? 36 : 14;
    prog.stage(baseStage, isPrecision ? '准备原始梯度图' : '图像预处理');
    let pw = workSource.width, ph = workSource.height, rgba;
    let upsampled = 0, bgShift = null, protectedEls = null;
    if (isPrecision) {
      $(PRE_UI.status).classList.add('hidden');
      const capLimit = aiUpMeta && preOpts.maxSide ? Math.max(preOpts.maxSide, 1920) : preOpts.maxSide;
      const capped = capLimit ? resizeImageDataMaxSide(workSource, capLimit) : workSource;
      pw = capped.width;
      ph = capped.height;
      rgba = new Uint8Array(capped.data);
      if (aiUpMeta && pw > S1.w) upsampled = pw / Math.max(1, S1.w);
    } else if (preOpts.active) {
      await yieldFrame();
      const effPre = aiUpMeta
        ? { ...preOpts, upsample: false, upsampleFactor: 1, maxSide: preOpts.maxSide ? Math.max(preOpts.maxSide, 1920) : 0 }
        : preOpts;
      const pre = preprocess(workSource, {
        ...effPre,
        protectElements: true,        // 方案 E：保护被引擎吞掉的前景小元素（眼白/高光）
        onProgress: (p, label) => prog.stage(baseStage + Math.round(p * 0.12), label)
      });
      showPreStatus(pre.stats);
      pw = pre.stats.width;
      ph = pre.stats.height;
      upsampled = aiUpMeta && pw > S1.w ? (pw / Math.max(1, S1.w)) : (pre.stats.upsampled || 0);
      bgShift = pre.stats.bgShift || null;
      protectedEls = pre.stats.protectedElements || null;
      rgba = new Uint8Array(pre.imageData.data);
    } else {
      $(PRE_UI.status).classList.add('hidden');
      rgba = new Uint8Array(workSource.data);
      if (aiUpMeta && pw > S1.w) upsampled = pw / Math.max(1, S1.w);
    }

    const vecStage = wantAiUpscale ? 42 : 22;
    prog.stage(vecStage, isPrecision ? '精绘亚像素引擎' : '加载引擎');
    const t0 = performance.now();
    let svgText = '';
    let precMeta = null;
    if (isPrecision) {
      precMeta = await vectorize({
        engine: 'precision',
        rgba,
        w: pw,
        h: ph,
        returnMeta: true,
        options: {
          ...options,
          palette: S1.customPalette && S1.customPalette.length ? S1.customPalette : undefined,
          transparentColors: S1.transparentColors.length ? S1.transparentColors : undefined,
          dropWhiteBg: S1.transparentColors.length ? false : post1.dropBg,
          strokeComp: post1.strokeComp,
          onProgress: (p, label) => prog.stage(vecStage + Math.round(p * (0.86 - vecStage / 100)), label)
        }
      });
      svgText = precMeta.svg;
    } else {
      prog.stage(Math.max(vecStage + 8, 36), '图像分析');
      svgText = await vectorize({ engine: S1.engine, rgba, w: pw, h: ph, options });
    }
    prog.stage(86, '矢量化');
    let svgoMs = 0;
    let refineRx = null;

    /* 重栅格化误差优化（v5.3 引入，默认关闭）—— 放在 SVGO 之前，
       这样 SVGO 会再把坐标优化一遍（避免绝对坐标导致的体积膨胀）。
       fail-safe：误差没下降就不写回。 */
    const refineOn = !!(POST_UI[1].refine && $(POST_UI[1].refine) && $(POST_UI[1].refine).checked);
    if (refineOn && S1.engine === 'vtracer' && rgba && pw && ph) {
      try {
        prog.stage(84, '重栅格化精修');
        const { refineByRaster } = await import('./refine.js');
        const tgt = new ImageData(new Uint8ClampedArray(rgba), pw, ph);
        const px = pw * ph;
        const res = await refineByRaster(svgText, tgt, {
          render: (s) => renderRgba(s, pw),
          maxAnchors: px > 4e6 ? 8 : 16,
          trials: px > 4e6 ? 8 : 12,
          maxShift: 1.0,
          timeBudgetMs: 8000,
          precision: 2
        });
        if (res.improved) svgText = res.svg;
        refineRx = res;
        console.info('[精修] MSE', res.mseBefore.toFixed(2), '→', res.mseAfter.toFixed(2),
          '| 采用', res.accepted, '| 渲染', res.renders, '次 |', Math.round(res.ms) + 'ms');
      } catch (e) {
        console.warn('重栅格化精修跳过', e);
      }
    }

    /* v8.6 ①：剥离白色背景层必须在 SVGO 与同色合并**之前**执行。
       精绘亚像素引擎已在分割阶段按四边连通安全剥离外部白底（且完整保护内部白衣/眼白）。 */
    if (post1.dropBg) {
      if (!isPrecision) {
        try {
          const bg = dropBackgroundLayer(svgText, { minChannel: 250, minNodes: 80 });
          if (bg.dropped) svgText = bg.svg;
        } catch (e) { console.warn('背景层剥离跳过', e); }
      }
    }

    /* v8.9 起移除 CorelDRAW X4 老软件兼容，统一走标准 SVG + SVGO 清洁输出 */
    if (wantSvgo) {
      prog.stage(90, 'SVG 优化');
      try {
        const t1 = performance.now();
        svgText = await svgoOptimize(svgText, {
          multipass: true,
          floatPrecision: isPrecision ? 2 : 3,
          plugins: isPrecision
            ? [{ name: 'preset-default', params: { overrides: { collapseGroups: false, mergePaths: false, cleanupIds: false } } }]
            : ['preset-default']
        });
        svgoMs = performance.now() - t1;
      } catch (e) {
        console.warn('SVGO 优化跳过', e);
      }
    }

    /* 矢量后处理（同色合并 / 碎块清理 / 边缘平滑）：放在 SVGO 之后，
       精绘亚像素引擎原生输出交汇点共享边界曲线与精确图元，严禁经 Paper.js 改写撕裂共享边。 */
    const isCutout = options.hierarchical === 'cutout';
    const isHeavyEngine = S1.engine === 'imagetracer';
    if (isPrecision) {
      const info = precMeta ? [`精绘亚像素：${precMeta.colors} 色 · ${precMeta.chains} 条共享边界链${precMeta.upscale > 1 ? ` · ×${precMeta.upscale} 亚像素反解` : ''}`] : [];
      showMergeStatus(1, null, info);
    } else if (isHeavyEngine) {
      showMergeStatus(1, null, ['ImageTracer 为实验引擎：已跳过矢量后处理（避免数万路径卡死）']);
    } else if (post1.enabled || post1.minArea > 0) {
      prog.stage(92, '矢量后处理');
      try {
        /* v8.6 ②：近似色归并只服务于「同色合并」——合并关闭时必须跳过，
           否则只会白白改动颜色、降低与原图的一致性。 */
        let snapInfo = null;
        if (post1.enabled && post1.fillSnap) {
          try {
            snapInfo = snapFillColors(svgText, { tol: 12 });
            if (snapInfo.changed) svgText = snapInfo.svg;
          } catch (e) { console.warn('近似色归并跳过', e); }
        }
        const mr = await mergeSameColorPaths(svgText, {
          tolerance: post1.tolerance,
          minArea: post1.minArea,
          edgeSmooth: post1.edgeSmooth,
          merge: post1.enabled,
          geometry: !isCutout,
          /* 方案 C：把像素图交给碎块清理，用「与周围的对比度」区分设计细节与噪点 */
          imgData: (rgba && pw && ph) ? new ImageData(new Uint8ClampedArray(rgba), pw, ph) : null,
          onProgress: (p, label) => prog.stage(90 + Math.round(p * 0.04), label)
        });
        svgText = mr.svg;
        if (isCutout) mr.warnings.push('无缝模式：已跳过几何后处理（保共用边界）');
        showMergeStatus(1, mr.stats, mr.warnings);
        /* 以下两步都会移动/替换路径几何 → cutout 下必须跳过，否则破坏共享边界。
           同时只在「同色合并」开启时执行：用户关掉合并却仍被悄悄改几何，属于语义不一致
           （审查 2026-11-07）。顺序也必须是「先统一半径、再吸附边界」——反过来会让
           半径统一把刚吸附好的锚点再次移开。 */
        if (!isCutout && post1.enabled) {
          /* 方案 D：等半径统一——把尺寸相近的成组圆点（蘑菇帽白点、装饰点）统一半径，
             还原设计稿里"同一尺寸"的整齐感 */
          try {
            const radRes = unifyEqualRadiiInSvg(svgText, { tolRatio: 0.18, minCount: 3 });
            if (radRes.unified > 0) svgText = radRes.svg;
          } catch (e) {
            console.warn('等半径统一跳过', e);
          }
          /* 方案 B：相邻色块边界一致化——把错位 ≤1.2px 的相邻锚点吸附到同一位置，
             消除「碎边」（相邻色块各自独立拟合导致的公共边界错位） */
          try {
            const snapRes = snapAdjacentBoundaries(svgText, { snapTol: 1.2 });
            if (snapRes.snapped > 0) svgText = snapRes.svg;
          } catch (e) {
            console.warn('边界吸附跳过', e);
          }
        }
      } catch (e) {
        console.warn('矢量后处理失败，使用原 SVG', e);
        showMergeStatus(1, null, ['矢量后处理失败：' + (e.message || e)]);
      }
    } else {
      hideMergeStatus(1);
    }

    /* v8.5 ③：同色描边补偿（精绘引擎已在导出时内置精确描边，不重复叠描） */
    if (!isPrecision && post1.strokeComp) {
      try {
        const strokeW = 0.7 * (upsampled > 1 ? upsampled : 1);
        const st = addStrokeCompensation(svgText, { width: strokeW });
        if (st.stroked) svgText = st.svg;
      } catch (e) { console.warn('描边补偿跳过', e); }
    }

    prog.stage(96, '整理输出');
    if (DETAIL_RESTORE && !isPrecision && rgba && pw && ph) {
      try {
        prog.stage(97, '细节补点');
        const srcImg = new ImageData(new Uint8ClampedArray(rgba), pw, ph);
        svgText = await restoreLostDetails(svgText, srcImg);
      } catch (e) {
        console.warn('细节补点跳过', e);
      }
    }
    /* 方案 E 收尾：把保护阶段偏移过的前景元素颜色改回原色（用户拿到的颜色与素材一致） */
    if (protectedEls && protectedEls.length) {
      svgText = restoreProtectedColors(svgText, protectedEls);
    }
    /* 内部同色保护的收尾：把偏移过的背景色改回原色（矢量阶段同色不影响显示） */
    if (bgShift) {
      svgText = restoreBackgroundColor(svgText, bgShift.from, bgShift.shade);
    }
    if (upsampled > 1) {
      svgText = ensureSvgSize(svgText, pw / upsampled, ph / upsampled, true, pw, ph);
    } else {
      svgText = ensureSvgSize(svgText, pw, ph);
    }
    const ms = performance.now() - t0;
    S1.rawSvgBeforeRemap = svgText;
    if (isPrecision && precMeta && Array.isArray(precMeta.palette)) {
      // 保留本次提取色板 + 用户手动标透明的背景色，方便随时点击恢复显示
      const merged = precMeta.palette.map(c => [...c]);
      for (const tc of S1.transparentColors) {
        if (!merged.some(c => Math.abs(c[0] - tc[0]) <= 6 && Math.abs(c[1] - tc[1]) <= 6 && Math.abs(c[2] - tc[2]) <= 6)) {
          merged.push([...tc]);
        }
      }
      S1.palette = merged;
      if (Object.keys(S1.colorRemap).length) {
        svgText = applySvgColorRemap(svgText, S1.colorRemap);
      }
    } else {
      S1.palette = [];
    }
    showVectorResult(svgText, ms, key);
    renderPaletteBar();
    {
      const parts = [];
      if (aiUpMeta) {
        const epTag = aiUpMeta.backend === 'webgpu' ? 'WebGPU' : 'WASM';
        parts.push(`AI ×2（${epTag} ${Math.round(aiUpMeta.ms)}ms）`);
      }
      if (isPrecision && precMeta) {
        let gTag = '';
        if (precMeta.gradients) {
          const lin = precMeta.linearGradients || 0;
          const rad = precMeta.radialGradients || 0;
          if (lin && rad) gTag = `（含 ${lin} 线性 + ${rad} 径向渐变）`;
          else if (rad) gTag = `（含 ${rad} 径向渐变）`;
          else if (lin) gTag = `（含 ${lin} 线性渐变）`;
          else gTag = `（含 ${precMeta.gradients} 渐变）`;
        }
        parts.push(`精绘 · ${precMeta.colors} 色${gTag}`);
      }
      parts.push(`${ms.toFixed(0)} ms`);
      if (svgoMs > 0) parts.push(`SVGO ${svgoMs.toFixed(0)} ms`);
      if (refineRx) parts.push(refineRx.improved
        ? `精修 MSE ${refineRx.mseBefore.toFixed(1)}→${refineRx.mseAfter.toFixed(1)}（${Math.round(refineRx.ms)}ms）`
        : '精修无改善（已回滚）');
      $('#hint1').textContent = parts.join(' · ');
    }
    prog.done('完成 · ' + ms.toFixed(0) + 'ms');
  } catch (err) {
    console.error(err);
    prog.fail('转换失败');
    showNotice('转换失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    restore();
    btn.textContent = S1.svg ? '重新转换' : '开始转换';
    vectorRunActive = false;
    if (vectorRunPending) {
      vectorRunPending = false;
      /* 补跑期间用户可能已换图/清空 → runVectorize 内部会自行判断 */
      setTimeout(() => { runVectorize(false); }, 0);
    }
  }
}

const EMPTY_STAGE_ARGS = {
  r2v: {
    dropId: 'emptyDrop1',
    title: '点击选择，或拖拽图片到此处开始转换',
    sub: '支持 PNG · JPG · WebP · 推荐扁平 Logo、图标文字或卡通插画',
    pickId: 'pick1Btn',
    pickLabel: '选择图片',
    extraActions: `<button class="btn ghost sm" id="demo1Color" type="button">彩色图形示例</button><button class="btn ghost sm" id="demo1Line" type="button">黑白线稿示例</button>`
  },
  v2r: {
    dropId: 'emptyDrop2',
    title: '点击选择，或拖拽 SVG 到此处生成位图',
    sub: '支持 .svg · .svgz · resvg 引擎提供跨设备一致的抗锯齿质量',
    pickId: 'pick2Btn',
    pickLabel: '选择 SVG'
  },
  opt: {
    dropId: 'emptyDrop3',
    title: '点击选择，或拖拽 SVG 到此处开始优化',
    sub: '支持 .svg · .svgz · SVGO 在本地压缩，不改变矢量外观',
    pickId: 'pick3Btn',
    pickLabel: '选择 SVG'
  },
  matte: {
    dropId: 'emptyDrop4',
    title: '点击选择，或拖拽图片到此处去除背景',
    sub: 'PNG · JPG · WebP · GIF · BMP · 支持纯色快速去底与 R2 本地 AI 复杂背景抠图',
    pickId: 'pick4Btn',
    pickLabel: '选择图片',
    extraActions: `<button class="btn ghost sm" id="demo4" type="button">载入示例图</button>`
  },
  icon: {
    dropId: 'emptyDrop5',
    title: '点击选择，或拖拽图片 / SVG 到此处制作 1:1 图标',
    sub: '支持 PNG · JPG · WebP · SVG（可一次多选批量处理）· 严格 1:1 输出 SVG、PNG、ICO、ICNS 与全套 ZIP',
    pickId: 'pick5Btn',
    pickLabel: '选择图片 / SVG',
    extraActions: `<button class="btn ghost sm hidden" id="fromR2v5" type="button">导入「位图→矢量」结果</button><button class="btn ghost sm" id="demo5" type="button">载入示例图标</button>`
  }
};

function clearS1() {
  revoke(S1.srcUrl); revoke(S1.svgUrl); revoke(S1.wireUrl);
  S1.imageData = null; S1.file = null; S1.srcUrl = ''; S1.svgUrl = ''; S1.wireUrl = '';
  S1.svg = ''; S1.rawSvgBeforeRemap = ''; S1.outBlob = null; S1.lastKey = ''; S1.aiUpscaled = null;
  S1.palette = []; S1.customPalette = null; S1.transparentColors = []; S1.colorRemap = {}; S1.palEditIdx = -1;
  S1.viewMode = 'side'; S1.zoom = 1; S1.panX = 0; S1.panY = 0; S1.splitPos = 0.5;
  renderPaletteBar();
  PROG[1].reset();
  $('#file1').innerHTML = '';
  $('#run1').disabled = true;
  $('#run1').textContent = '开始转换';
  setStageButtons(['#import1', '#dl1', '#copy1'], false);
  $('#dl1').disabled = true;
  $('#copy1').disabled = true;
  $('#hint1').textContent = '等待导入图片';
  $('#stats1').classList.add('hidden');
  $('#stage1').innerHTML = emptyUploadState(EMPTY_STAGE_ARGS.r2v);
  const reco = $('#recoBox');
  if (reco) reco.classList.add('hidden');
  updateInspectControls();
  try { syncIconFromR2vBtn(); } catch {}
}

const onFile1 = async file => {
  try {
    hideNotice();
    const res = await loadRaster(file);
    S1.imageData = res.imageData;
    S1.w = res.w; S1.h = res.h;
    S1.file = file;
    S1.outName = stripExt(file.name) + '.svg';
    S1.lastKey = '';
    S1.aiUpscaled = null;
    S1.palette = []; S1.customPalette = null; S1.transparentColors = []; S1.colorRemap = {}; S1.palEditIdx = -1;
    S1.rawSvgBeforeRemap = '';
    S1.zoom = 1; S1.panX = 0; S1.panY = 0;
    renderPaletteBar();
    if (S1.viewMode !== 'side') S1.viewMode = 'side';
    revoke(S1.srcUrl); revoke(S1.svgUrl); revoke(S1.wireUrl);
    S1.svgUrl = ''; S1.wireUrl = ''; S1.svg = ''; S1.outBlob = null;
    S1.srcUrl = URL.createObjectURL(file);
    renderStage1();
    PROG[1].reset();
    fileTag($('#file1'), file, clearS1);
    $('#run1').disabled = false;
    $('#run1').textContent = '开始转换';
    setStageButtons(['#import1', '#dl1', '#copy1'], true);
    $('#dl1').disabled = true;
    $('#copy1').disabled = true;
    $('#hint1').textContent = `${S1.w} × ${S1.h} · 待转换`;
    $('#stats1').classList.add('hidden');
    /* 智能推荐：异步检测图像类型（不阻塞预览） */
    setTimeout(updateRecommendation, 60);
  } catch (err) {
    showNotice('无法读取该图片：' + (err.message || err), 'err');
  }
};

/* 右侧舞台作为唯一上传与换图入口 */
createStageFilePicker('#stage1', '#import1', 'image/*', onFile1);
$('#stage1').addEventListener('click', async e => {
  const btn = e.target.closest('#demo1Color, #demo1Line');
  if (!btn) return;
  const isColor = btn.id === 'demo1Color';
  const blob = await canvasToBlob(makeDemo(isColor ? 'color' : 'line'), 'image/png');
  if (blob) await onFile1(new File([blob], isColor ? 'demo-logo.png' : 'demo-line.png', { type: 'image/png' }));
});

$('#engineSeg').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b || b.disabled) return;
  S1.engine = b.dataset.engine;
  /* 按需加载：首次切到该引擎时下载（Potrace 仅 74KB，VTracer 已预热） */
  loadEngine(S1.engine).catch(err => {
    console.warn('引擎加载失败', err);
    setChip('err', '引擎加载失败，点此重试');
    const chip = $('#engineChip');
    if (chip) { chip.style.cursor = 'pointer'; chip.onclick = () => { chip.onclick = null; chip.style.cursor = ''; warmup(); }; }
  });
  S1.preset = Object.keys(PRESETS[S1.engine])[0];
  S1.lastKey = '';
  $$('#engineSeg button').forEach(x => {
    const on = x === b;
    x.classList.toggle('on', on);
    x.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  renderPresets();
  renderParams();
});

/* ============================ 参数模板 ============================
 * 整套参数组合（引擎参数 + 预处理 + 后处理），一键套用。
 * 放在「设置」大卡片的「模板」页，点击会覆盖当前所有相关设置。
 */

/* v7.1 修正两处实测发现的模板缺陷：
   ① **adv 缺失导致残留** —— applyTemplate 只覆盖模板里写出的 key，
      原先 lean/tiny/faithful/photo/line 都没写 hierarchical → 会沿用「上一次选择的层级模式」，
      同一模板在不同用户/不同点击顺序下结果不同。现每个模板都显式写全 adv。
   ② **post.edge 在 cutout 下是死配置** —— cutout 已被 app.js 强制跳过几何后处理
      （实测 cutout 开边缘平滑 = MSE ×46），故 cutout 模板不再写 edge；
      唯一 stacked 模板（line）保留。同时 applyTemplate 对未写出的 edge 显式置 0，杜绝残留。 */
/* ---- 模板与预设同源（v8.0 配置系统合并）----
 * 问题是"同一份实测最优值存在三处入口"：预设 PRESETS、模板 TEMPLATES、面板兜底 SCHEMA/ADV。
 * v7.1/v7.2 曾靠手工对齐，一旦再改预设，模板就会悄悄落后。
 * 这里让**与 logo 档同值**的模板直接引用日志源头，不再复制数字；
 * 有意不同的模板（lean/tiny/faithful/artwork 的部分项）保留字面量，并写清理由。 */
function presetParams(id) {
  const o = PRESETS.vtracer[id].opts;
  return {
    filterSpeckle: o.filterSpeckle,
    layerDifference: o.layerDifference,
    maxColors: 0,
    cornerThreshold: o.cornerThreshold,
    lengthThreshold: o.lengthThreshold
  };
}
function presetAdv(id) {
  const o = PRESETS.vtracer[id].opts;
  return { clustering: o.clustering, hierarchical: o.hierarchical };
}

const TEMPLATES = [
  {
    id: 'daily', name: '默认均衡', desc: '亚像素精绘 · 节点减 80%',
    engine: 'precision', precPreset: 'balanced',
    params: presetParams('logo'),
    adv: presetAdv('logo'),
    pre: { size: 1600, denoise: true, smooth: 0, colors: 0, upsample: true },
    post: { merge: true, tol: 50, frag: true, fragTol: 6, fillSnap: true }
  },
  {
    id: 'artwork', name: '卡通插画', desc: '高细节抗锯齿 · 保小高光',
    engine: 'precision', precPreset: 'cartoon',
    params: { ...presetParams('logo'), filterSpeckle: 6 },
    adv: presetAdv('logo'),
    pre: { size: 1600, denoise: true, smooth: 0, colors: 0, upsample: true },
    post: { merge: true, tol: 150, frag: true, fragTol: 6, fillSnap: true }
  },
  {
    id: 'lean', name: '极简少节点', desc: '极致精简锚点 · 轮廓顺滑',
    engine: 'precision', precPreset: 'minimal',
    params: { filterSpeckle: 14, layerDifference: 16, maxColors: 0, cornerThreshold: 60, lengthThreshold: 8 },
    adv: presetAdv('logo'),
    pre: { size: 1600, denoise: true, smooth: 0, colors: 0, upsample: false },
    post: { merge: true, tol: 200, frag: true, fragTol: 8, fillSnap: true }
  },
  {
    id: 'faithful', name: '高保真细节', desc: '连续色调与丰富层次保留',
    engine: 'precision', precPreset: 'detail',
    params: { filterSpeckle: 4, layerDifference: 16, maxColors: 0, cornerThreshold: 60, lengthThreshold: 4 },
    adv: presetAdv('logo'),
    pre: { size: 2400, denoise: false, smooth: 0, colors: 0, upsample: true },
    post: { merge: false, tol: 30, frag: false, fragTol: 4, fillSnap: false }
  },
  {
    id: 'editable', name: '分层叠加', desc: '完整叠层 · 拖拽不露白缝',
    engine: 'precision', precPreset: 'stacked',
    params: presetParams('logo'),
    adv: { clustering: 'color-cluster', hierarchical: 'stacked' },
    pre: { size: 1600, denoise: true, smooth: 0, colors: 0, upsample: true },
    post: { merge: true, tol: 50, frag: true, fragTol: 6, fillSnap: true }
  },
  {
    id: 'line', name: '黑白线稿', desc: '纯黑白轮廓 · 文字与印章',
    engine: 'vtracer', precPreset: 'balanced',
    params: { filterSpeckle: 2, layerDifference: 16, maxColors: 0, cornerThreshold: 60, lengthThreshold: 4 },
    adv: { clustering: 'bw', hierarchical: 'stacked' },
    pre: { size: 1600, denoise: true, smooth: 0, colors: 0, upsample: true },
    post: { merge: false, tol: 50, frag: true, fragTol: 4, edge: 1, fillSnap: false }
  }
];

function setCtlValue(sel, value, evt) {
  const el = $(sel);
  if (!el || value === undefined) return;
  el.value = String(value);
  el.dispatchEvent(new Event(evt));
}

function setCtlCheck(sel, on) {
  const el = $(sel);
  if (!el || on === undefined) return;
  el.checked = !!on;
  el.dispatchEvent(new Event('change'));
}

function applyTemplate(tpl) {
  const targetEngine = tpl.engine || 'precision';
  const targetPreset = targetEngine === 'precision'
    ? (tpl.precPreset || 'balanced')
    : (tpl.id === 'line' ? 'line' : 'logo');

  if (S1.engine !== targetEngine || S1.preset !== targetPreset) {
    S1.engine = targetEngine;
    S1.preset = targetPreset;
    if (targetEngine !== 'precision') loadEngine(targetEngine).catch(() => {});
    $$('#engineSeg button').forEach(x => {
      const on = x.dataset.engine === targetEngine;
      x.classList.toggle('on', on);
      x.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    renderPresets();
    renderParams();
  }
  S1.template = tpl.id;

  if (targetEngine === 'vtracer') {
    const rows = $$('#params .row');
    SCHEMA.vtracer.forEach((def, i) => {
      if (!tpl.params || tpl.params[def.key] === undefined) return;
      const input = $('input', rows[i]);
      if (!input) return;
      input.value = tpl.params[def.key];
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new Event('change'));
    });
    const advRows = $$('#advBox .row');
    ADV.vtracer.forEach((def, i) => {
      if (!tpl.adv || tpl.adv[def.key] === undefined) return;
      const el = $('select', advRows[i]) || $('input', advRows[i]);
      if (!el) return;
      el.value = tpl.adv[def.key];
      el.dispatchEvent(new Event('change'));
    });
  }

  if (tpl.pre) {
    setCtlValue('#preSize', tpl.pre.size, 'change');
    setCtlCheck('#preDenoise', tpl.pre.denoise);
    setCtlValue('#preSmooth', tpl.pre.smooth, 'input');
    setCtlValue('#preColors', tpl.pre.colors, 'change');
    setCtlValue('#preRes', tpl.pre.upsample ? 'auto' : '0', 'change');
  }
  if (tpl.post) {
    setCtlCheck('#mergeOn', tpl.post.merge);
    setCtlValue('#mergeTol', tpl.post.tol, 'input');
    setCtlCheck('#fragOn', tpl.post.frag);
    setCtlValue('#fragTol', tpl.post.fragTol, 'input');
    /* 未写 edge 的模板显式置 0（cutout 下本就被跳过，但 UI 滑块不能残留上一个模板的值） */
    setCtlValue('#smoothEdge', tpl.post.edge || 0, 'input');
    /* v8.6：近似色合并按模板类型显式设置（插画类开、线稿/保真类关），避免残留上一个模板的状态 */
    setCtlCheck('#fillSnap', tpl.post.fillSnap);
  }

  S1.lastKey = '';
  /* 参数已变：若已载入图片则自动重算 —— 否则用户会看到'结果还是上一个模板' */
  if (S1.imageData) setTimeout(() => { runVectorize(false); }, 0);
  $$('#templates .preset').forEach(b => b.classList.toggle('on', b.dataset.tpl === tpl.id));
  const st = $('#tplStatus');
  if (st) {
    st.classList.remove('hidden');
    st.innerHTML = '当前风格：<b>' + escapeHtml(tpl.name) + '</b>';
  }
}

function renderTemplates() {
  const host = $('#templates');
  if (!host) return;
  host.innerHTML = '';
  TEMPLATES.forEach(tpl => {
    const b = document.createElement('button');
    b.className = 'preset' + (tpl.id === S1.template ? ' on' : '');
    b.type = 'button';
    b.dataset.tpl = tpl.id;
    b.innerHTML = '<span class="p1">' + escapeHtml(tpl.name) + '</span>'
      + '<span class="p2">' + escapeHtml(tpl.desc) + '</span>';
    b.addEventListener('click', () => applyTemplate(tpl));
    host.appendChild(b);
  });
}

/* ============================ 智能推荐 ============================
 * 对标 Vector Magic 的图像分类学（官方公开教程）：照片 / 带融合边缘的作品 /
 * 无融合边缘的作品。纯规则检测，全部在本地完成：
 *   - 唯一色数（采样 4bit/通道 箱）
 *   - 过渡像素占比（与相邻像素色差 12–100）→ 高 = 抗锯齿混合边缘
 *   - 锐利边界占比（色差 ≥ 100）→ 高 = 色块分明
 *   - 微渐变占比（色差 6–30）→ 高 = 连续色调（照片）
 */

const TYPE_LABELS = {
  photo: '照片 / 连续色调图像',
  blend: '带融合边缘的图标（抗锯齿）',
  flat: '色块分明的图标（无融合）'
};
const QUALITY_LABELS = { low: '分辨率偏低', mid: '分辨率中等', high: '分辨率充足' };

function analyzeImage(imgData) {
  const { width: w, height: h, data } = imgData;
  const step = Math.max(1, Math.round(Math.min(w, h) / 420));
  let opaque = 0, soft = 0, sharp = 0, grad = 0, events = 0, satSum = 0;
  const seen = new Map();
  for (let y = 0; y < h - 1; y += step) {
    for (let x = 0; x < w - 1; x += step) {
      const i = (y * w + x) * 4;
      if (data[i + 3] < 8) continue;
      opaque++;
      const mx = Math.max(data[i], data[i + 1], data[i + 2]);
      const mn = Math.min(data[i], data[i + 1], data[i + 2]);
      satSum += mx - mn;
      const key = ((data[i] >> 3) << 9) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
      seen.set(key, (seen.get(key) || 0) + 1);
      let d = 0;
      if (x + 1 < w) {
        const j = (y * w + x + 1) * 4;
        if (data[j + 3] >= 8) {
          const dr = data[i] - data[j], dg = data[i + 1] - data[j + 1], db = data[i + 2] - data[j + 2];
          const dd = Math.sqrt(dr * dr + dg * dg + db * db);
          if (dd > d) d = dd;
        }
      }
      if (y + 1 < h) {
        const j = ((y + 1) * w + x) * 4;
        if (data[j + 3] >= 8) {
          const dr = data[i] - data[j], dg = data[i + 1] - data[j + 1], db = data[i + 2] - data[j + 2];
          const dd = Math.sqrt(dr * dr + dg * dg + db * db);
          if (dd > d) d = dd;
        }
      }
      if (d >= 12 && d < 100) soft++;
      else if (d >= 100) sharp++;
      if (d >= 6 && d < 30) grad++;
      events++;
    }
  }
  const colors = seen.size;
  const softRatio = events ? soft / events : 0;
  const sharpRatio = events ? sharp / events : 0;
  const gradRatio = events ? grad / events : 0;
  const satAvg = opaque ? satSum / opaque / 255 : 0;
  /* 边界事件中「渐变过渡」的占比：抗锯齿混合边缘的标志
     （色块内部相邻像素差异为 0 不计入；全图无强边界 = 连续色调） */
  const edgeEvents = soft + sharp;
  const edgeBlendRatio = edgeEvents ? soft / edgeEvents : 0;

  let type;
  if (edgeEvents / (events || 1) < 0.005 && colors > 100) type = 'photo';
  else if (colors <= 2) type = 'line';
  else if (edgeBlendRatio > 0.25) type = 'blend';
  else type = 'flat';

  const minSide = Math.min(w, h);
  const quality = minSide < 600 ? 'low' : minSide <= 1400 ? 'mid' : 'high';
  return {
    type, quality, colors, satAvg, softRatio, sharpRatio, gradRatio,
    edgeBlendRatio, edgeEvents: edgeEvents / (events || 1),
    opaque, sampled: events
  };
}

function recommendFromAnalysis(a) {
  if (a.type === 'photo') {
    return { tplId: 'faithful', reason: '连续色调或渐变较多——建议用「高保真细节」保留浅色过渡与细腻轮廓。' };
  }
  if (a.type === 'blend') {
    return { tplId: 'artwork', reason: '检测到抗锯齿混合边缘——「卡通插画」能更好保护高光与圆润轮廓。' };
  }
  if (a.type === 'line') {
    return { tplId: 'line', reason: '极少色数的线条图形——「黑白线稿」描摹最干净。' };
  }
  return { tplId: 'daily', reason: '色块分明的扁平图形——「默认均衡」兼顾细节还原与整洁度。' };
}

function updateRecommendation() {
  const box = $('#recoBox');
  if (!box) return;
  if (!S1.imageData) { box.classList.add('hidden'); return; }
  let a, reco;
  try {
    a = analyzeImage(S1.imageData);
    reco = recommendFromAnalysis(a);
  } catch (e) {
    box.classList.add('hidden');
    return;
  }
  const tpl = TEMPLATES.find(t => t.id === reco.tplId);
  if (!tpl) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const meta = [];
  meta.push(QUALITY_LABELS[a.quality]);
  meta.push(a.colors + ' 色');
  meta.push('采样 ' + a.sampled + ' px');
  $('#recoType').textContent = '检测到：' + (TYPE_LABELS[a.type] || a.type);
  $('#recoMeta').textContent = meta.join(' · ');
  let reasonText = reco.reason;
  const maxS = Math.max(S1.w || 0, S1.h || 0), minS = Math.min(S1.w || 0, S1.h || 0);
  const fName = S1.file ? S1.file.name : '';
  const fBytes = S1.file ? S1.file.size : 0;
  const suggestAiUp = (maxS > 0 && (maxS <= 480 || minS <= 320)) ||
    (maxS <= 960 && /\.jpe?g$/i.test(fName) && fBytes > 0 && (fBytes / Math.max(1, S1.w * S1.h)) < 0.48);
  if (suggestAiUp && !($('#aiUpscale1') && $('#aiUpscale1').checked)) {
    reasonText += ' 原图偏小或有压缩噪点，建议勾选下方「AI 高清修复 ×2」再转换。';
  }
  $('#recoReason').textContent = reasonText;
  const btn = $('#recoApply');
  btn.querySelector('.p1').textContent = '套用：' + tpl.name;
  btn.onclick = () => applyTemplate(tpl);
}

/** 供测试直接调用（生产流程走 updateRecommendation） */
export { analyzeImage, recommendFromAnalysis };

$('#advToggle').addEventListener('click', () => {
  const t = $('#advToggle');
  t.classList.toggle('open');
  $('#advBox').classList.toggle('open');
});

$('#run1').addEventListener('click', () => runVectorize(!!S1.svg));
$('#svgoOn').addEventListener('change', () => { S1.lastKey = ''; });
if ($('#aiUpscale1')) $('#aiUpscale1').addEventListener('change', () => { S1.lastKey = ''; });

$('#viewSeg').addEventListener('click', e => {
  const b = e.target.closest('button[data-view]');
  if (!b || b.disabled) return;
  S1.viewMode = b.dataset.view;
  renderStage1();
});

$('#zoomIn').addEventListener('click', () => {
  if (!S1.imageData) return;
  S1.zoom = Math.min(8, S1.zoom * 1.35);
  applyViewportTransform();
});
$('#zoomOut').addEventListener('click', () => {
  if (!S1.imageData) return;
  S1.zoom = Math.max(0.5, S1.zoom / 1.35);
  applyViewportTransform();
});
$('#zoomReset').addEventListener('click', () => {
  if (!S1.imageData) return;
  S1.zoom = 1; S1.panX = 0; S1.panY = 0;
  applyViewportTransform();
});
$('#zoomFit').addEventListener('click', () => {
  if (!S1.imageData) return;
  S1.zoom = 1; S1.panX = 0; S1.panY = 0;
  applyViewportTransform();
});

$('#dl1').addEventListener('click', () => {
  if (S1.outBlob) download(S1.outBlob, S1.outName || 'vector.svg');
});

/* ---------- 矢量后处理（同色合并 / 碎块清理 / 边缘平滑） ---------- */

const POST_UI = {
  1: {
    on: '#mergeOn', tol: '#mergeTol', tolV: '#mergeTolV', row: '#mergeTolRow',
    fragOn: '#fragOn', fragTol: '#fragTol', fragTolV: '#fragTolV', fragRow: '#fragRow',
    smooth: '#smoothEdge', smoothV: '#smoothEdgeV',
    refine: '#refineOn',
    fillSnap: '#fillSnap', dropBg: '#dropBg', strokeComp: '#strokeComp',
    status: '#mergeStatus', sum: '#sumPost'
  },
  3: {
    on: '#mergeOn3', tol: '#mergeTol3', tolV: '#mergeTolV3', row: '#mergeTolRow3',
    fragOn: '#fragOn3', fragTol: '#fragTol3', fragTolV: '#fragTolV3', fragRow: '#fragRow3',
    smooth: '#smoothEdge3', smoothV: '#smoothEdgeV3',
    status: '#mergeStatus3', sum: '#sumPost3'
  }
};

const escapeHtml = s => String(s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const EDGE_LABELS = ['关闭', '轻度', '标准', '强化'];

/** 读取后处理设置 */
function collectPostOptions(i) {
  const ui = POST_UI[i];
  return {
    enabled: $(ui.on).checked,
    tolerance: parseInt($(ui.tol).value, 10) / 100,
    minArea: $(ui.fragOn).checked ? parseInt($(ui.fragTol).value, 10) : 0,
    edgeSmooth: parseInt($(ui.smooth).value, 10) || 0,
    refine: ui.refine && $(ui.refine) ? $(ui.refine).checked : false,
    /* v8.6：近似色合并已修复「合并后复合路径挖空」（根因是未参与并集的元素被整组删除）。
       默认开启；faithful / tiny / line 模板会显式关闭（见 TEMPLATES）。 */
    fillSnap: ui.fillSnap && $(ui.fillSnap) ? $(ui.fillSnap).checked : false,
    dropBg: ui.dropBg && $(ui.dropBg) ? $(ui.dropBg).checked : true,
    strokeComp: ui.strokeComp && $(ui.strokeComp) ? $(ui.strokeComp).checked : true
  };
}

/** 折叠状态下的摘要 */
function updatePostSummary(i) {
  const ui = POST_UI[i];
  const o = collectPostOptions(i);
  const parts = [];
  parts.push(o.enabled ? '合并' : '不合并');
  if (o.minArea) parts.push('碎块<' + o.minArea + 'px²');
  parts.push(o.edgeSmooth ? '平滑·' + (EDGE_LABELS[o.edgeSmooth] || o.edgeSmooth) : '不平滑');
  const el = $(ui.sum);
  if (el) el.textContent = parts.join(' · ');
  // 后处理设置变化必须重新转换（S1 在模块稍后定义，初始化阶段忽略）
  try { S1.lastKey = ''; } catch (e) { /* 尚未初始化 */ }
}

[1, 3].forEach(i => {
  const ui = POST_UI[i];
  const on = $(ui.on), tol = $(ui.tol), tolV = $(ui.tolV), row = $(ui.row);
  if (!on || !tol) return;
  const syncMerge = () => {
    tolV.textContent = (tol.value / 100).toFixed(2);
    row.style.opacity = on.checked ? '1' : '.5';
    row.style.pointerEvents = on.checked ? '' : 'none';
    updatePostSummary(i);
  };
  tol.addEventListener('input', syncMerge);
  on.addEventListener('change', () => { syncMerge(); if (!on.checked) hideMergeStatus(i); });

  const fragOn = $(ui.fragOn), fragTol = $(ui.fragTol), fragTolV = $(ui.fragTolV), fragRow = $(ui.fragRow);
  const syncFrag = () => {
    if (!fragTolV) return;
    fragTolV.textContent = fragTol.value;
    fragRow.style.opacity = fragOn.checked ? '1' : '.5';
    fragRow.style.pointerEvents = fragOn.checked ? '' : 'none';
    updatePostSummary(i);
  };
  fragTol.addEventListener('input', syncFrag);
  fragOn.addEventListener('change', syncFrag);

  const sm = $(ui.smooth);
  const syncSmooth = () => {
    $(ui.smoothV).textContent = EDGE_LABELS[parseInt(sm.value, 10)] || sm.value;
    updatePostSummary(i);
  };
  sm.addEventListener('input', syncSmooth);

  syncMerge();
  syncFrag();
  syncSmooth();
});

function hideMergeStatus(i) {
  const el = $(POST_UI[i].status);
  if (el) { el.classList.add('hidden'); el.textContent = ''; }
}

/**
 * 展示矢量后处理结果与颜色检测告警
 * @param {number} i 1=位图转矢量 3=优化压缩
 */
function showMergeStatus(i, stats, warnings) {
  const el = $(POST_UI[i].status);
  if (!el) return;
  if (!stats && (!warnings || !warnings.length)) { hideMergeStatus(i); return; }

  const lines = [];
  if (stats) {
    const before = stats.beforeShapes;
    const after = stats.afterShapes;
    const cut = before - after;
    const pct = before ? Math.round(cut / before * 100) : 0;
    const bits = [`图形 <b>${before} → ${after}</b> 个（减少 ${cut}，${pct}%）`];
    if (stats.mergeGroupsDone) bits.push(`合并 ${stats.mergeGroupsDone} 组`);
    if (stats.droppedFragments) bits.push(`清除碎块 ${stats.droppedFragments}`);
    if (stats.anchorsPruned) bits.push(`优化锚点 ${stats.anchorsPruned}`);
    lines.push('矢量后处理：' + bits.join(' · '));

    const shown = stats.colors.slice(0, 8).map(escapeHtml).join(' ');
    lines.push(`检测到 <b>${stats.colorCount}</b> 种颜色：${shown}`
      + (stats.colorCount > 8 ? ` 等 ${stats.colorCount} 种` : ''));
  }
  if (warnings && warnings.length) {
    lines.push('⚠ ' + warnings.map(escapeHtml).join('；'));
  }
  el.innerHTML = lines.map((s, idx) =>
    `<div${idx ? ' style="margin-top:3px"' : ''}>${s}</div>`).join('');
  el.classList.remove('hidden');
}

$('#copy1').addEventListener('click', async () => {
  const b = $('#copy1');
  try {
    await navigator.clipboard.writeText(S1.svg);
    b.textContent = '已复制';
    b.classList.add('done');
    setTimeout(() => { b.textContent = '复制源码'; b.classList.remove('done'); }, 1400);
  } catch {
    showNotice('浏览器拒绝了剪贴板访问，请使用「下载 SVG」保存文件', 'err');
  }
});

/* ---------- 示例图 ---------- */

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function makeDemo(kind) {
  const S = 480;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const ctx = c.getContext('2d');

  if (kind === 'color') {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, S, S);
    ctx.fillStyle = '#F97316';
    ctx.beginPath(); ctx.arc(170, 175, 100, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#2563EB';
    roundRect(ctx, 245, 205, 155, 150, 26); ctx.fill();
    ctx.fillStyle = '#111827';
    ctx.beginPath(); ctx.moveTo(120, 400); ctx.lineTo(205, 265); ctx.lineTo(290, 400); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = '#10B981';
    ctx.lineWidth = 16;
    ctx.beginPath(); ctx.arc(330, 120, 58, 0, Math.PI * 2); ctx.stroke();
  } else {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, S, S);
    ctx.strokeStyle = '#111111';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.moveTo(50, 390);
    ctx.bezierCurveTo(120, 280, 150, 340, 215, 235);
    ctx.bezierCurveTo(275, 140, 330, 300, 425, 175);
    ctx.stroke();
    ctx.lineWidth = 9;
    ctx.beginPath(); ctx.arc(355, 108, 46, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(70, 425);
    ctx.lineTo(410, 425);
    ctx.stroke();
  }
  return c;
}

/* ============================ Tab2 · 矢量转位图 ============================ */

const S2 = { svgText: '', svgUrl: '', outUrl: '', file: null, w: 0, h: 0, out: null, ext: 'png' };

function clearS2() {
  revoke(S2.svgUrl); revoke(S2.outUrl);
  S2.svgText = ''; S2.svgUrl = ''; S2.outUrl = ''; S2.file = null; S2.out = null;
  PROG[2].reset();
  $('#file2').innerHTML = '';
  $('#run2').disabled = true;
  $('#dl2').disabled = true;
  setStageButtons(['#import2', '#dl2'], false);
  $('#stats2').classList.add('hidden');
  $('#stage2').innerHTML = emptyUploadState(EMPTY_STAGE_ARGS.v2r);
}

async function loadSvgForRaster(file) {
  const text = await readSvgFile(file);
  if (!/<svg[\s>]/i.test(text)) throw new Error('这不是一个有效的 SVG 文件');
  if (!hasDrawable(text)) throw new Error('这个 SVG 里没有任何可绘制内容（path / rect / text 等）');
  const meta = parseSvgMeta(text);
  S2.svgText = text;
  S2.file = file;
  S2.w = meta.w; S2.h = meta.h;
  S2.svgUrl = makeUrl(S2.svgUrl, text, 'image/svg+xml');

  $('#stage2').innerHTML = `
    <div class="pane">
      <div class="pane-head"><span>已载入 SVG · 点击「生成位图」输出</span><span class="hint">${meta.w} × ${meta.h}</span></div>
      <div class="canvas-wrap plain"><img src="${S2.svgUrl}" alt="SVG 预览"></div>
    </div>`;
  $('#run2').disabled = false;
  $('#dl2').disabled = true;
  setStageButtons(['#import2', '#dl2'], true);
  $('#stats2').classList.add('hidden');
  PROG[2].reset();
}

/* 用 onload + 超时替代 img.decode()：decode() 在个别环境会不 resolve，
   而 onload 是更传统、更可靠的路径。 */
function loadImage(url, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error('图像解码超时')), timeout);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); reject(new Error('图像解码失败')); };
    img.src = url;
  });
}

async function rasterizeViaCanvas(svgUrl, w, h, bg, format) {
  const img = await loadImage(svgUrl);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  if (bg && bg !== 'transparent') {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
  } else if (format === 'image/jpeg') {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
  }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  return c;
}

function downsample(srcCanvas, w, h) {
  if (srcCanvas.width === w && srcCanvas.height === h) return srcCanvas;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(srcCanvas, 0, 0, w, h);
  return c;
}

async function runRasterize() {
  const btn = $('#run2');
  const restore = busy(btn, '渲染中…');
  const prog = PROG[2];
  prog.start('准备中');

  const t0 = performance.now();
  try {
    const scale = parseFloat($('#outScale').value);
    const format = $('#outFormat').value;
    const quality = parseFloat($('#outQuality').value) / 100;
    const engine = $('#outEngine').value;
    const ss = parseInt($('#outSS').value, 10) || 0;
    let bg = $('#outBg').value;
    if (bg === 'custom') bg = $('#outBgColor').value;

    const w = Math.max(1, Math.round(S2.w * scale));
    const h = Math.max(1, Math.round(S2.h * scale));

    /* 超采样有像素上限：防止大图 × 大倍率 × 超采样叠加后渲染过慢或内存溢出。
       上限约 1600 万像素（≈4000×4000），超过则自动放弃超采样。 */
    const MAX_RENDER_PX = 16 * 1024 * 1024;
    let ssW = w, ssH = h;
    if (ss > 1 && w * h * ss * ss <= MAX_RENDER_PX) {
      ssW = w * ss;
      ssH = h * ss;
    }

    let blob = null;
    let canvas = null;

    if (engine === 'resvg') {
      prog.stage(28, '加载引擎');
      try {
        prog.stage(58, 'resvg 渲染');
        const res = await renderWithResvg(S2.svgText, ssW, bg);
        if (format === 'image/png' && ssW === w) {
          /* 最优路径：resvg 直出 PNG 字节，不经过 canvas，保留精确抗锯齿 */
          prog.stage(90, '编码输出');
          blob = new Blob([res.png], { type: 'image/png' });
        } else {
          const pngUrl = URL.createObjectURL(new Blob([res.png], { type: 'image/png' }));
          let img;
          try {
            img = await loadImage(pngUrl);
          } finally {
            URL.revokeObjectURL(pngUrl);
          }
          const c = document.createElement('canvas');
          c.width = ssW; c.height = ssH;
          const ctx = c.getContext('2d');
          if (bg && bg !== 'transparent') {
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, ssW, ssH);
          } else if (format === 'image/jpeg') {
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, ssW, ssH);
          }
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, ssW, ssH);
          prog.stage(82, '缩放合成');
          canvas = downsample(c, w, h);
        }
      } catch (e) {
        console.warn('resvg 失败，回退 canvas', e);
      }
    }

    if (!blob && !canvas) {
      prog.stage(50, '浏览器渲染');
      canvas = await rasterizeViaCanvas(S2.svgUrl, ssW, ssH, bg, format);
      canvas = downsample(canvas, w, h);
    }
    if (!blob) {
      prog.stage(90, '编码输出');
      blob = await canvasToBlob(canvas, format, quality);
    }
    if (!blob) throw new Error('浏览器不支持该输出格式');
    prog.stage(97, '整理输出');
    const ms = performance.now() - t0;

    S2.out = blob;
    S2.ext = format === 'image/png' ? 'png' : format === 'image/webp' ? 'webp' : 'jpg';

    $('#stage2').innerHTML = `
      <div class="pane">
        <div class="pane-head"><span>SVG 源</span><span class="hint">${S2.w} × ${S2.h}</span></div>
        <div class="canvas-wrap plain"><img alt="源 SVG"></div>
      </div>
      <div class="pane">
        <div class="pane-head"><span>渲染输出</span><span class="hint">${ms.toFixed(0)} ms</span></div>
        <div class="canvas-wrap"><img alt="输出位图"></div>
      </div>`;
    const imgs = $$('#stage2 img');
    imgs[0].src = S2.svgUrl;
    S2.outUrl = makeUrl(S2.outUrl, blob);
    imgs[1].src = S2.outUrl;

    setStats('stats2', [
      ['输出尺寸', `${w} × ${h}`],
      ['输出体积', fmtBytes(blob.size)],
      ['引擎', engine === 'resvg' ? 'resvg' : 'canvas'],
      ['耗时', ms.toFixed(0), 'ms']
    ]);

    $('#dl2').disabled = false;
    prog.done('完成 · ' + ms.toFixed(0) + 'ms');
  } catch (err) {
    console.error(err);
    prog.fail('渲染失败');
    showNotice('渲染失败：' + (err.message || err), 'err');
  } finally {
    restore();
  }
}

createStageFilePicker('#stage2', '#import2', '.svg,.svgz,image/svg+xml', async file => {
  try {
    hideNotice();
    await loadSvgForRaster(file);
    fileTag($('#file2'), file, clearS2);
  } catch (err) { showNotice(err.message || err, 'err'); }
});

$('#outBg').addEventListener('change', e => {
  $('#bgColorRow').classList.toggle('hidden', e.target.value !== 'custom');
});
$('#outQuality').addEventListener('input', e => { $('#outQualityV').textContent = e.target.value; });
$('#outFormat').addEventListener('change', e => {
  $('#qualityRow').style.opacity = e.target.value === 'image/png' ? '.45' : '1';
});
$('#run2').addEventListener('click', runRasterize);
$('#dl2').addEventListener('click', () => {
  if (S2.out && S2.file) download(S2.out, stripExt(S2.file.name) + '.' + S2.ext);
});

/* ============================ Tab3 · 优化压缩 ============================ */

const S3 = { src: '', out: '', gz: null, file: null, srcSize: 0, srcUrl: '', outUrl: '' };

function localOptimize(src, opt) {
  let s = src;
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<\?xml[\s\S]*?\?>/gi, '');
  s = s.replace(/<!DOCTYPE[\s\S]*?>/gi, '');
  if (opt.meta) {
    s = s.replace(/<(metadata|title|desc)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    s = s.replace(/<(metadata|title|desc)\b[^>]*\/>/gi, '');
    s = s.replace(/\s(?:xmlns:xlink|xmlns:dc|xmlns:cc|xmlns:rdf)="[^"]*"/g, '');
  }
  if (opt.empty) {
    let prev;
    do {
      prev = s;
      s = s.replace(/<g\b[^>]*>\s*<\/g>/gi, '');
      s = s.replace(/<defs\b[^>]*>\s*<\/defs>/gi, '');
    } while (s !== prev);
  }
  if (opt.precision < 6) {
    const p = opt.precision;
    s = s.replace(/-?\d+\.\d+/g, m => {
      const fixed = parseFloat(m).toFixed(p).replace(/\.?0+$/, '');
      return fixed === '' || fixed === '-' ? '0' : fixed;
    });
  }
  return s.replace(/>\s+</g, '><').replace(/\s{2,}/g, ' ').trim();
}

function clearS3() {
  S3.src = ''; S3.out = ''; S3.gz = null; S3.file = null;
  revoke(S3.srcUrl); revoke(S3.outUrl);
  S3.srcUrl = ''; S3.outUrl = '';
  PROG[3].reset();
  $('#file3').innerHTML = '';
  $('#run3').disabled = true;
  $('#dl3').disabled = true;
  $('#dl3z').disabled = true;
  setStageButtons(['#import3', '#dl3', '#dl3z'], false);
  $('#stats3').classList.add('hidden');
  $('#stage3').innerHTML = emptyUploadState(EMPTY_STAGE_ARGS.opt);
}

createStageFilePicker('#stage3', '#import3', '.svg,.svgz,image/svg+xml', async file => {
  try {
    hideNotice();
    const text = await readSvgFile(file);
    if (!/<svg[\s>]/i.test(text)) throw new Error('这不是一个有效的 SVG 文件');
    if (!hasDrawable(text)) throw new Error('这个 SVG 里没有任何可绘制内容（path / rect / text 等）');
    S3.src = text;
    S3.file = file;
    S3.srcSize = new Blob([text]).size;
    S3.srcUrl = makeUrl(S3.srcUrl, text, 'image/svg+xml');
    $('#stage3').innerHTML = `
      <div class="pane">
        <div class="pane-head"><span>原始 SVG · 点击「开始优化」生成结果</span><span class="hint">${fmtBytes(S3.srcSize)}</span></div>
        <div class="canvas-wrap plain"><img src="${S3.srcUrl}" alt="原始 SVG"></div>
      </div>`;
    $('#run3').disabled = false;
    $('#dl3').disabled = true;
    $('#dl3z').disabled = true;
    setStageButtons(['#import3', '#dl3', '#dl3z'], true);
    $('#stats3').classList.add('hidden');
    PROG[3].reset();
    fileTag($('#file3'), file, clearS3);
  } catch (err) { showNotice(err.message || err, 'err'); }
});

$('#optPrec').addEventListener('input', e => { $('#optPrecV').textContent = e.target.value; });

$('#run3').addEventListener('click', async () => {
  const btn = $('#run3');
  const restore = busy(btn, '优化中…');
  const prog = PROG[3];
  prog.start('准备中');

  const t0 = performance.now();
  try {
    const precision = parseInt($('#optPrec').value, 10);
    const useSvgo = $('#optSvgo').checked;
    const meta = $('#optMeta').checked;
    const empty = $('#optEmpty').checked;

    prog.stage(18, '解析结构');
    let out = S3.src;

    /* 矢量后处理作为预处理：先做几何合并、碎块清理与边缘平滑，再交给 SVGO 压缩 */
    const post3 = collectPostOptions(3);
    if (post3.enabled || post3.minArea > 0) {
      prog.stage(30, '矢量后处理');
      try {
        const mr = await mergeSameColorPaths(out, {
          tolerance: post3.tolerance,
          minArea: post3.minArea,
          edgeSmooth: post3.edgeSmooth,
          merge: post3.enabled,
          onProgress: (p, label) => prog.stage(28 + Math.round(p * 0.22), label)
        });
        out = mr.svg;
        S3.mergeStats = mr.stats;
        showMergeStatus(3, mr.stats, mr.warnings);
      } catch (e) {
        console.warn('矢量后处理失败，使用原 SVG', e);
        S3.mergeStats = null;
        showMergeStatus(3, null, ['矢量后处理失败：' + (e.message || e)]);
      }
    } else {
      S3.mergeStats = null;
      hideMergeStatus(3);
    }

    if (useSvgo) {
      prog.stage(60, 'SVGO 优化');
      try {
        const svgoOverrides = {};
        if (!meta) {
          svgoOverrides.removeMetadata = false;
          svgoOverrides.removeComments = false;
          svgoOverrides.removeDesc = false;
        }
        if (!empty) {
          svgoOverrides.removeEmptyContainers = false;
        }
        const svgoPlugins = Object.keys(svgoOverrides).length
          ? [{ name: 'preset-default', params: { overrides: svgoOverrides } }]
          : ['preset-default'];
        out = await svgoOptimize(out, {
          multipass: true,
          floatPrecision: precision,
          plugins: svgoPlugins
        });
      } catch (e) {
        console.warn('SVGO 失败，回退本地优化', e);
        out = localOptimize(out, { meta, empty, precision });
      }
    } else {
      prog.stage(60, '本地优化');
      out = localOptimize(out, { meta, empty, precision });
    }

    S3.out = out;
    prog.stage(88, '统计结果');
    const ms = performance.now() - t0;
    const outSize = new Blob([out]).size;
    const saved = S3.srcSize > 0 ? (1 - outSize / S3.srcSize) * 100 : 0;

    if ($('#optGzip').checked) {
      prog.stage(93, '生成 SVGZ');
      S3.gz = await gzipBlob(out);
    } else {
      S3.gz = null;
    }

    S3.srcUrl = makeUrl(S3.srcUrl, S3.src, 'image/svg+xml');
    S3.outUrl = makeUrl(S3.outUrl, out, 'image/svg+xml');

    $('#stage3').innerHTML = `
      <div class="pane">
        <div class="pane-head"><span>原始</span><span class="hint">${fmtBytes(S3.srcSize)}</span></div>
        <div class="canvas-wrap plain"><img alt="原始"></div>
      </div>
      <div class="pane">
        <div class="pane-head"><span>优化后</span><span class="hint">${fmtBytes(outSize)}</span></div>
        <div class="canvas-wrap plain"><img alt="优化后"></div>
      </div>`;
    const imgs = $$('#stage3 img');
    imgs[0].src = S3.srcUrl;
    imgs[1].src = S3.outUrl;

    setStats('stats3', [
      ['原始体积', fmtBytes(S3.srcSize)],
      ['优化后', fmtBytes(outSize)],
      ['节省', (saved > 0 ? saved.toFixed(1) : '0') + '%'],
      [S3.gz ? 'SVGZ' : '耗时', S3.gz ? fmtBytes(S3.gz.size) : ms.toFixed(1), S3.gz ? '' : 'ms']
    ]);

    $('#dl3').disabled = false;
    $('#dl3z').disabled = !S3.gz;
    prog.done('完成 · ' + ms.toFixed(0) + 'ms');
  } catch (err) {
    console.error(err);
    prog.fail('优化失败');
    showNotice('优化失败：' + (err.message || err), 'err');
  } finally {
    restore();
  }
});

$('#dl3').addEventListener('click', () => {
  if (S3.out && S3.file) download(new Blob([S3.out], { type: 'image/svg+xml' }), stripExt(S3.file.name) + '.min.svg');
});
$('#dl3z').addEventListener('click', () => {
  if (S3.gz && S3.file) download(S3.gz, stripExt(S3.file.name) + '.min.svgz');
});

/* ============================ Tab4 · 去背景（纯色底） ============================
 * 走颜色阈值 + 软边 + 去色溢出的经典抠图算法（见 matte.js），不依赖 AI 模型：
 * 对白底商品图 / Logo / 印章这类纯色背景，速度快且边缘比 AI 更干净可控。
 */

const S4 = {
  imageData: null, w: 0, h: 0, file: null, srcUrl: '',
  outUrl: '', outBlob: null, ext: 'png', ratio: 0,
  singleView: false, engine: 'solid', keyMode: 'auto', detected: null
};

const hexToRgb = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return [255, 255, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const rgbToHex = ([r, g, b]) =>
  '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

function imageDataToCanvas(imageData) {
  const c = document.createElement('canvas');
  c.width = imageData.width;
  c.height = imageData.height;
  c.getContext('2d').putImageData(imageData, 0, 0);
  return c;
}

function collectMatteOpts() {
  return {
    key: S4.keyMode === 'pick' ? hexToRgb($('#matteKey').value) : null,
    tolerance: +$('#mTol').value,
    softness: +$('#mSoft').value,
    erode: +$('#mErode').value,
    feather: +$('#mFeather').value,
    despill: +$('#mDespill').value / 100,
    despeckle: +$('#mDespeckle').value,
    keepInner: $('#mKeepInner') ? !!$('#mKeepInner').checked : true
  };
}

/** 自动检测背景色并刷新色块显示 */
function detectKey() {
  if (!S4.imageData) return;
  S4.detected = detectBackgroundColor(S4.imageData);
  const hex = rgbToHex(S4.detected);
  $('#matteSwatch').style.background = hex;
  $('#matteKeyV').textContent = hex.toUpperCase();
  if (S4.keyMode === 'pick') $('#matteKey').value = hex;
}

function renderStage4() {
  const stage = $('#stage4');
  stage.innerHTML = `
    <div class="pane" data-pane="src">
      <div class="pane-head"><span>原图</span><span class="hint"></span></div>
      <div class="canvas-wrap"><img id="imgSrc4" alt="原图"></div>
    </div>
    <div class="pane" data-pane="out">
      <div class="pane-head"><span>去背景结果</span><span class="hint" id="hint4">等待处理</span></div>
      <div class="canvas-wrap" id="wrap4">
        ${emptyState('', '点击「开始去背景」', '')}
      </div>
    </div>`;
  $('#imgSrc4').src = S4.srcUrl;
  applyMatteView();
}

function applyMatteView() {
  const stage = $('#stage4');
  if (!stage.querySelector('[data-pane]')) return;
  stage.querySelector('[data-pane="src"]').style.display = S4.singleView ? 'none' : '';
  $('#viewToggle4').style.display = '';
  $('#viewToggle4').textContent = S4.singleView ? '查看原图' : '只看结果';
}

function clearMatteResult() {
  revoke(S4.outUrl);
  S4.outUrl = ''; S4.outBlob = null;
  $('#dl4').disabled = true;
  const hint = $('#hint4');
  if (hint) hint.textContent = '等待处理';
  const wrap = $('#wrap4');
  if (wrap) wrap.innerHTML = emptyState('', '点击「开始去背景」', '');
  $('#stats4').classList.add('hidden');
  PROG[4].reset();
}

/** 检测浏览器是否真的支持该格式编码（不支持时 toDataURL 会静默退回 PNG） */
const FMT_SUPPORT = {};
function supportsFormat(mime) {
  if (mime in FMT_SUPPORT) return FMT_SUPPORT[mime];
  let ok = false;
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    ok = c.toDataURL(mime).indexOf('data:' + mime) === 0;
  } catch { ok = false; }
  return (FMT_SUPPORT[mime] = ok);
}

/** 按输出底设置把抠出的主体合成到画布上 */
function composeMatte(imageData) {
  const w = S4.w, h = S4.h;
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const ctx = out.getContext('2d');
  const bgVal = $('#mBg').value;

  if (bgVal === 'checker') {
    // 保留原图作为底，方便对照检查边缘
    ctx.drawImage(imageDataToCanvas(S4.imageData), 0, 0);
  } else if (bgVal !== 'transparent') {
    ctx.fillStyle = bgVal === 'custom' ? $('#mBgColor').value : bgVal;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.drawImage(imageDataToCanvas(imageData), 0, 0);
  return out;
}

async function refreshAiModelStatus() {
  try {
    const [{ isAiModelCached }, { isAiUpscaleCached }, { detectWebGpuSupport }] = await Promise.all([
      import('./ai-matte.js'),
      import('./ai-upscale.js'),
      import('./ai-runtime.js')
    ]);
    const [matteCached, upCached, hasWebGpu] = await Promise.all([
      isAiModelCached(),
      isAiUpscaleCached(),
      detectWebGpuSupport()
    ]);
    const st = $('#aiModelStatus');
    if (st) {
      st.textContent = matteCached
        ? '✓ IS-Net 模型已缓存在本地浏览器，无需重复下载'
        : '按需从 Cloudflare R2 加载 · 首次约 42 MB 后永久本地缓存';
    }
    const hint5 = $('#iconAiHint');
    if (hint5) {
      hint5.textContent = matteCached
        ? 'AI 复杂抠图（IS-Net · 模型已缓存在本地浏览器，纯本地推理不上传图片）'
        : 'AI 复杂抠图：首次从 R2 拉取约 42 MB（本地永久缓存），纯本地推理不上传图片';
    }
    const epTag = hasWebGpu ? 'WebGPU' : 'WASM';
    const b1 = $('#aiUpscaleBadge1');
    if (b1) b1.textContent = upCached ? `已缓存 · ${epTag}` : `2.3 MB · ${epTag}`;
    const b5 = $('#aiUpscaleBadge5');
    if (b5) b5.textContent = upCached ? `已缓存 · ${epTag}` : `2.3 MB · ${epTag}`;
  } catch {}
}

async function processMatte() {
  if (!S4.imageData) return;
  const restore = busy($('#run4'), S4.engine === 'ai' ? 'AI 抠图中…' : '处理中…');
  const t0 = performance.now();
  PROG[4].start(S4.engine === 'ai' ? '准备 AI 抠图引擎' : '分析背景');

  try {
    hideNotice();
    await yieldFrame();
    let imageData;
    let hintLabel = '';

    if (S4.engine === 'ai') {
      const { removeBackgroundAi } = await import('./ai-matte.js');
      const aiRes = await removeBackgroundAi(S4.imageData, {
        onProgress: (pct, lbl) => PROG[4].stage(Math.min(76, Math.max(8, pct)), lbl)
      });
      imageData = aiRes.imageData;
      hintLabel = `AI 复杂抠图（IS-Net · ${aiRes.fromCache ? '本地缓存' : 'R2 首次加载'}）`;
      refreshAiModelStatus();
    } else {
      const opts = collectMatteOpts();
      PROG[4].stage(22, '检测背景色');
      await yieldFrame();
      if (S4.keyMode === 'auto') detectKey();

      PROG[4].stage(40, '生成蒙版');
      await yieldFrame();
      const res = removeSolidBackground(S4.imageData, opts);
      if (opts.keepInner) {
        const band = Math.max(3, (opts.erode ?? 1) + (opts.feather ?? 0) + 2);
        protectInteriorFromMatte(S4.imageData.data, res.imageData.data, S4.w, S4.h, band);
      }
      imageData = res.imageData;
      hintLabel = '背景 ' + rgbToHex(res.key).toUpperCase();
    }
    S4.ratio = opaqueRatio(imageData);

    PROG[4].stage(82, '合成输出');
    await yieldFrame();
    const canvas = composeMatte(imageData);

    // 浏览器不支持 WebP 编码时静默回退 PNG，避免产出「扩展名 .webp 实为 PNG」的文件
    let format = $('#mFormat').value;
    if (!supportsFormat(format)) format = 'image/png';
    S4.ext = format === 'image/webp' ? 'webp' : 'png';
    const blob = await canvasToBlob(canvas, format, 0.95) || await canvasToBlob(canvas, 'image/png');
    if (!blob) throw new Error('图片编码失败');

    revoke(S4.outUrl);
    S4.outBlob = blob;
    S4.outUrl = URL.createObjectURL(blob);

    const ms = performance.now() - t0;
    const wrap = $('#wrap4');
    wrap.innerHTML = '<img id="imgOut4" alt="去背景结果">';
    $('#imgOut4').src = S4.outUrl;
    $('#hint4').textContent = hintLabel;
    $('#dl4').disabled = false;

    setStats('stats4', [
      ['输出体积', fmtBytes(blob.size)],
      ['尺寸', `${S4.w}×${S4.h}`],
      ['主体占比', Math.round(S4.ratio * 100) + '', '%'],
      ['耗时', Math.round(ms) + '', 'ms']
    ]).classList.remove('hidden');

    PROG[4].done('完成 · ' + Math.round(ms) + 'ms');
  } catch (e) {
    console.error(e);
    PROG[4].fail(e.message || '处理失败');
    showNotice('去背景失败：' + (e && e.message ? e.message : e), 'err');
  } finally {
    restore();
  }
}

function clearS4() {
  S4.imageData = null; S4.file = null;
  revoke(S4.srcUrl); S4.srcUrl = '';
  $('#file4').innerHTML = '';
  $('#run4').disabled = true;
  setStageButtons(['#import4', '#dl4'], false);
  $('#viewToggle4').style.display = 'none';
  clearMatteResult();
  $('#stage4').innerHTML = emptyUploadState(EMPTY_STAGE_ARGS.matte);
}

async function loadMatteFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    PROG[4].fail('请选择图片文件');
    return;
  }
  try {
    const { imageData, w, h } = await loadRaster(file);
    S4.imageData = imageData;
    S4.w = w; S4.h = h;
    S4.file = file;
    const pngBlob = await canvasToBlob(imageDataToCanvas(imageData), 'image/png');
    S4.srcUrl = makeUrl(S4.srcUrl, pngBlob || new Blob(), 'image/png');

    detectKey();
    renderStage4();
    setStageButtons(['#import4', '#dl4'], true);
    fileTag($('#file4'), file, clearS4);
    $('#run4').disabled = false;
    clearMatteResult();
  } catch (e) {
    console.error(e);
    PROG[4].fail('图片读取失败');
  }
}

createStageFilePicker('#stage4', '#import4', 'image/*', loadMatteFile);
$('#stage4').addEventListener('click', async e => {
  if (!e.target.closest('#demo4')) return;
  const c = makeMatteDemo();
  const blob = await canvasToBlob(c, 'image/png');
  if (blob) await loadMatteFile(new File([blob], 'demo-product.png', { type: 'image/png' }));
});

if ($('#matteEngineSeg')) {
  $('#matteEngineSeg').addEventListener('click', e => {
    const b = e.target.closest('button[data-eng]');
    if (!b) return;
    S4.engine = b.dataset.eng;
    $$('#matteEngineSeg button').forEach(x => x.classList.toggle('on', x === b));
    const isAi = S4.engine === 'ai';
    if ($('#matteAiBox')) $('#matteAiBox').classList.toggle('hidden', !isAi);
    if ($('#matteSolidBox')) $('#matteSolidBox').classList.toggle('hidden', isAi);
    if (isAi) refreshAiModelStatus();
  });
}

if ($('#clearAiCacheBtn')) {
  $('#clearAiCacheBtn').addEventListener('click', async () => {
    try {
      const { clearAiModelCache } = await import('./ai-matte.js');
      await clearAiModelCache();
      await refreshAiModelStatus();
      showNotice('已清除浏览器本地 AI 模型缓存，下次使用时将按需从 R2 重新加载', 'info');
    } catch (err) {
      showNotice('清理 AI 缓存失败：' + (err && err.message ? err.message : err), 'err');
    }
  });
}

$('#matteKeyMode').addEventListener('click', e => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  S4.keyMode = b.dataset.mode;
  $$('#matteKeyMode button').forEach(x => x.classList.toggle('on', x === b));
  const manual = S4.keyMode === 'pick';
  $('#matteKeyRow').style.display = manual ? '' : 'none';
  $('#matteAutoRow').style.display = manual ? 'none' : '';
  if (manual && S4.detected) $('#matteKey').value = rgbToHex(S4.detected);
});

/* 滑块数值回显 */
[['mTol', 'mTolV'], ['mSoft', 'mSoftV'], ['mErode', 'mErodeV'],
 ['mFeather', 'mFeatherV'], ['mDespill', 'mDespillV'], ['mDespeckle', 'mDespeckleV']]
  .forEach(([id, out]) => {
    const el = $('#' + id), o = $('#' + out);
    const sync = () => { o.textContent = el.value; };
    el.addEventListener('input', sync);
    sync();
  });

$('#mReset').addEventListener('click', () => {
  const defs = { mTol: 28, mSoft: 16, mErode: 1, mFeather: 0, mDespill: 70, mDespeckle: 12 };
  if ($('#mKeepInner')) $('#mKeepInner').checked = true;
  Object.entries(defs).forEach(([id, v]) => {
    $('#' + id).value = v;
    $('#' + id).dispatchEvent(new Event('input'));
  });
});

$('#mBg').addEventListener('change', () => {
  $('#mBgColorRow').classList.toggle('hidden', $('#mBg').value !== 'custom');
});

$('#run4').addEventListener('click', processMatte);

$('#viewToggle4').addEventListener('click', () => {
  S4.singleView = !S4.singleView;
  applyMatteView();
});

$('#dl4').addEventListener('click', () => {
  if (!S4.outBlob) return;
  const base = S4.file ? stripExt(S4.file.name) : 'image';
  download(S4.outBlob, base + '-nobg.' + S4.ext);
});

/** 去背景示例图：白底 + 彩色主体，便于直接看到效果 */
function makeMatteDemo() {
  const S = 480;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, S, S);

  // 主体：橙色圆 + 蓝色圆角方块 + 深色三角 + 绿色描边圆环
  ctx.fillStyle = '#F97316';
  ctx.beginPath(); ctx.arc(170, 175, 100, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#2563EB';
  roundRect(ctx, 245, 205, 155, 150, 26); ctx.fill();
  ctx.fillStyle = '#111827';
  ctx.beginPath(); ctx.moveTo(120, 400); ctx.lineTo(205, 265); ctx.lineTo(290, 400); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = '#10B981';
  ctx.lineWidth = 16;
  ctx.beginPath(); ctx.arc(330, 120, 58, 0, Math.PI * 2); ctx.stroke();
  return c;
}

/* ============================ Tab5 · 图标生成（1:1 软件图标） ============================ */

const S5 = {
  file: null, isSvg: false, svgText: '', svgRenderW: 0,
  imageData: null, w: 0, h: 0, aiUpscaled: null,
  bgMode: 'remove', fitMode: 'crop', backdrop: 'checker',
  cornerShape: 'round', viewMode: 'png',
  prepared: null, prepKey: '',
  outBlob: null, outUrl: '', miniUrls: [], outSize: 512,
  icoBlob: null, outSvgText: '', outSvgKey: '',
  svgPreviewUrl: '', wirePreviewUrl: '',
  batch: [], batchIdx: 0
};

const ICON_MINI_SIZES = [64, 48, 32, 16];

function syncIconFromR2vBtn() {
  const btn = $('#fromR2v5');
  if (btn) btn.classList.toggle('hidden', !S1.svg);
}

function getIconTargetSize() {
  const sel = $('#iSize');
  if (!sel) return 512;
  if (sel.value === 'custom') {
    const raw = parseInt($('#iCustomSize').value, 10);
    return Math.max(16, Math.min(2048, Number.isFinite(raw) ? raw : 512));
  }
  return parseInt(sel.value, 10) || 512;
}

function collectIconOpts() {
  const plateSel = $('#iPlateBg').value;
  const plateBg = plateSel === 'custom' ? $('#iPlateColor').value : plateSel;
  return {
    bgMode: S5.bgMode,
    fitMode: S5.fitMode,
    paddingPct: parseInt($('#iPad').value, 10) || 0,
    size: getIconTargetSize(),
    plateBg,
    colorMode: $('#iColorMode') ? $('#iColorMode').value : 'color',
    radiusPct: parseInt($('#iRadius').value, 10) || 0,
    cornerShape: S5.cornerShape || 'round',
    cornerSmoothing: 0.6,
    tolerance: parseInt($('#iTol').value, 10) || 0,
    softness: parseInt($('#iSoft').value, 10) || 0,
    erode: parseInt($('#iErode').value, 10) || 0,
    feather: parseInt($('#iFeather').value, 10) || 0,
    despill: (parseInt($('#iDespill').value, 10) || 0) / 100,
    despeckle: parseInt($('#iDespeckle').value, 10) || 0,
    keepInnerWhite: $('#iKeepInnerWhite') ? !!$('#iKeepInnerWhite').checked : true,
    forceMatte: !!$('#iForceMatte').checked,
    aiUpscale: !!($('#iAiUpscale') && $('#iAiUpscale').checked)
  };
}

function revokeIconUrls() {
  revoke(S5.outUrl);
  S5.outUrl = '';
  revoke(S5.svgPreviewUrl);
  S5.svgPreviewUrl = '';
  revoke(S5.wirePreviewUrl);
  S5.wirePreviewUrl = '';
  S5.miniUrls.forEach(revoke);
  S5.miniUrls = [];
}

function clearS5() {
  revokeIconUrls();
  S5.file = null; S5.isSvg = false; S5.svgText = ''; S5.svgRenderW = 0;
  S5.imageData = null; S5.w = 0; S5.h = 0; S5.aiUpscaled = null;
  S5.viewMode = 'png';
  S5.prepared = null; S5.prepKey = ''; S5.outBlob = null; S5.icoBlob = null;
  S5.outSvgText = ''; S5.outSvgKey = '';
  S5.batch = []; S5.batchIdx = 0;
  PROG[5].reset();
  $('#file5').innerHTML = '';
  $('#run5').disabled = true;
  $('#run5').textContent = '生成图标';
  setStageButtons(['#import5', '#dl5Svg', '#dl5', '#dl5Ico', '#dl5Icns', '#dl5Zip'], false);
  $('#dl5Svg').disabled = true;
  $('#dl5').disabled = true;
  $('#dl5Ico').disabled = true;
  $('#dl5Icns').disabled = true;
  $('#dl5Zip').disabled = true;
  $$('#iconViewSeg button').forEach(b => b.classList.toggle('on', b.dataset.iview === 'png'));
  $('#iconPreviewBar').classList.add('hidden');
  $('#iconBatchBar').classList.add('hidden');
  $('#iconBatchBar').innerHTML = '';
  $('#stats5').classList.add('hidden');
  $('#hint5').textContent = '等待导入图片或 SVG';
  $('#iconBgKeyHint').textContent = '自动检测底色';
  $('#stage5').innerHTML = emptyUploadState(EMPTY_STAGE_ARGS.icon);
  syncIconFromR2vBtn();
}

/** 将 SVG 矢量图按高工作分辨率光栅化为透明 RGBA（用于图标生成无损直出） */
async function rasterizeSvgForIcon(svgText, workWidth) {
  const w = Math.max(512, Math.min(2048, Math.round(workWidth)));
  try {
    const { png, width, height } = await renderWithResvg(svgText, w, 'transparent');
    const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    try {
      const c = document.createElement('canvas');
      c.width = width; c.height = height;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0, width, height);
      return { imageData: ctx.getImageData(0, 0, width, height), w: width, h: height };
    } finally {
      bmp.close && bmp.close();
    }
  } catch (e) {
    console.warn('resvg 渲染图标失败，回退浏览器原生渲染', e);
    const meta = parseSvgMeta(svgText);
    const scale = w / Math.max(1, meta.w);
    const rw = Math.max(1, Math.round(meta.w * scale));
    const rh = Math.max(1, Math.round(meta.h * scale));
    const u = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml' }));
    try {
      const c = await rasterizeViaCanvas(u, rw, rh, 'transparent', 'image/png');
      const ctx = c.getContext('2d', { willReadFrequently: true });
      return { imageData: ctx.getImageData(0, 0, rw, rh), w: rw, h: rh };
    } finally {
      URL.revokeObjectURL(u);
    }
  }
}

function applyIconBackdrop() {
  const cls = 'icon-bg-' + S5.backdrop;
  $$('#stage5 .icon-main-box, #stage5 .icon-mini-box').forEach(el => {
    el.classList.remove('icon-bg-checker', 'icon-bg-light', 'icon-bg-dark');
    el.classList.add(cls);
  });
}

let iconRunActive = false;
let iconRunPending = false;
let iconRefreshTimer = null;
function scheduleIconRefresh() {
  if (!S5.imageData && !S5.svgText) return;
  clearTimeout(iconRefreshTimer);
  iconRefreshTimer = setTimeout(() => { generateIcon(); }, 110);
}

async function prepareIconWorkWithAi(imageData, opts, onProgress, cacheSlot = null) {
  let workSrc = imageData;
  let aiUpMeta = null;
  if (opts.aiUpscale && !opts.isSvg) {
    if (cacheSlot && cacheSlot.aiUpscaled && cacheSlot.aiUpscaled.imageData) {
      aiUpMeta = cacheSlot.aiUpscaled;
      workSrc = aiUpMeta.imageData;
    } else {
      const { upscaleImageAi } = await import('./ai-upscale.js');
      aiUpMeta = await upscaleImageAi(imageData, {
        onProgress: (p, lbl) => onProgress?.(opts.bgMode === 'ai' ? Math.round(p * 0.45) : p, lbl)
      });
      if (cacheSlot) cacheSlot.aiUpscaled = aiUpMeta;
      workSrc = aiUpMeta.imageData;
      refreshAiModelStatus();
    }
  }

  if (opts.bgMode !== 'ai') {
    const prep = prepareIconWorkImage(workSrc, opts);
    prep.usedAiUpscale = !!aiUpMeta;
    prep.aiUpscaleBackend = aiUpMeta ? aiUpMeta.backend : '';
    return prep;
  }
  const { removeBackgroundAi } = await import('./ai-matte.js');
  const ai = await removeBackgroundAi(workSrc, {
    onProgress: (p, lbl) => onProgress?.(aiUpMeta ? 45 + Math.round(p * 0.55) : p, lbl)
  });
  const workData = ai.imageData;
  const bounds = findSubjectBounds(workData.data, workData.width, workData.height, {
    mode: 'alpha',
    alphaThreshold: 16
  });
  const workCanvas = imageDataToCanvas(workData);
  refreshAiModelStatus();
  return {
    workCanvas,
    workData,
    bounds,
    bgMode: 'remove',
    borderColor: [255, 255, 255],
    detectedKey: [255, 255, 255],
    hadSourceAlpha: true,
    usedAi: true,
    aiFromCache: ai.fromCache,
    usedAiUpscale: !!aiUpMeta,
    aiUpscaleBackend: aiUpMeta ? aiUpMeta.backend : ''
  };
}

async function generateIcon() {
  if (!S5.imageData && !S5.svgText) return;
  if (iconRunActive) { iconRunPending = true; return; }
  iconRunActive = true;
  const btn = $('#run5');
  const restore = busy(btn, '生成中…');
  const prog = PROG[5];
  prog.start('准备画布');
  const t0 = performance.now();

  try {
    hideNotice();
    const opts = collectIconOpts();
    const wantSvgW = Math.max(1024, Math.min(2048, opts.size * 2));

    if (S5.isSvg && S5.svgText && (!S5.imageData || S5.svgRenderW < wantSvgW)) {
      prog.stage(25, '高精度渲染 SVG');
      await yieldFrame();
      const rendered = await rasterizeSvgForIcon(S5.svgText, wantSvgW);
      S5.imageData = rendered.imageData;
      S5.w = rendered.w; S5.h = rendered.h;
      S5.svgRenderW = wantSvgW;
      S5.prepared = null; S5.prepKey = '';
    }

    const prepKey = opts.bgMode === 'ai'
      ? JSON.stringify({ bgMode: 'ai', aiUpscale: !!opts.aiUpscale && !S5.isSvg, w: S5.w, h: S5.h })
      : JSON.stringify({
        bgMode: opts.bgMode,
        aiUpscale: !!opts.aiUpscale && !S5.isSvg,
        tolerance: opts.tolerance,
        softness: opts.softness,
        erode: opts.erode,
        feather: opts.feather,
        despill: opts.despill,
        despeckle: opts.despeckle,
        keepInnerWhite: opts.keepInnerWhite,
        forceMatte: opts.forceMatte,
        w: S5.w, h: S5.h
      });

    if (!S5.prepared || S5.prepKey !== prepKey) {
      prog.stage(opts.bgMode === 'ai' || (opts.aiUpscale && !S5.isSvg) ? 12 : 48,
        opts.aiUpscale && !S5.isSvg ? 'AI 高清修复 ×2 处理中'
          : (opts.bgMode === 'ai' ? '加载 AI 复杂抠图模型' : (opts.bgMode === 'remove' ? '去除背景与扫描主体' : '分析构图边界')));
      await yieldFrame();
      S5.prepared = await prepareIconWorkWithAi(S5.imageData, { ...opts, isSvg: S5.isSvg },
        (pct, lbl) => prog.stage(Math.min(72, Math.max(10, pct)), lbl), S5);
      S5.prepKey = prepKey;
    }

    prog.stage(76, `生成 ${opts.size}×${opts.size} PNG`);
    await yieldFrame();
    const main = renderSquareIconFromPrepared(S5.prepared, opts.size, opts);
    const pngBlob = await canvasToBlob(main.canvas, 'image/png');
    if (!pngBlob) throw new Error('PNG 编码失败');

    const miniItems = [];
    for (const ms of ICON_MINI_SIZES) {
      const m = renderSquareIconFromPrepared(S5.prepared, ms, opts);
      const b = await canvasToBlob(m.canvas, 'image/png');
      if (b) miniItems.push({ size: ms, url: URL.createObjectURL(b) });
    }

    revokeIconUrls();
    S5.outBlob = pngBlob;
    S5.outUrl = URL.createObjectURL(pngBlob);
    S5.outSize = opts.size;
    S5.miniUrls = miniItems.map(x => x.url);
    S5.icoBlob = null;
    S5.outSvgText = '';
    S5.outSvgKey = '';

    const bgCls = 'icon-bg-' + S5.backdrop;
    $('#stage5').innerHTML = `
      <div class="icon-stage">
        <div class="icon-main-box ${bgCls}">
          <img src="${S5.outUrl}" alt="1:1 图标预览">
        </div>
        <div class="icon-sizes-col">
          <div class="icon-sizes-title">实际像素检视</div>
          ${miniItems.map(item => `
            <div class="icon-mini">
              <div class="icon-mini-box ${bgCls}">
                <img src="${item.url}" width="${item.size}" height="${item.size}" alt="${item.size}×${item.size}">
              </div>
              <span class="icon-mini-lbl">${item.size}×${item.size}</span>
            </div>`).join('')}
        </div>
      </div>`;

    const ms = performance.now() - t0;
    const keyHex = rgbArrToHex(S5.prepared.detectedKey).toUpperCase();
    $('#iconBgKeyHint').textContent = opts.bgMode === 'ai'
      ? `AI 抠图完成（${S5.prepared.aiFromCache ? '本地缓存' : 'R2'}）`
      : (opts.bgMode === 'remove'
        ? (S5.prepared.hadSourceAlpha && !opts.forceMatte ? '保留原透明通道' : `已去底 ${keyHex}`)
        : `保留原底 ${keyHex}`);
    const aiUpTag = S5.prepared.usedAiUpscale
      ? `AI ×2（${S5.prepared.aiUpscaleBackend === 'webgpu' ? 'WebGPU' : 'WASM'}） · `
      : '';
    $('#iconSizeBadge').textContent = `${opts.size} × ${opts.size} px · 1:1 PNG / SVG / ICO / ICNS`;
    $('#hint5').textContent = `${aiUpTag}${opts.size} × ${opts.size} · ${Math.round(ms)} ms`;
    $('#dl5Svg').disabled = false;
    $('#dl5').disabled = false;
    $('#dl5Ico').disabled = false;
    $('#dl5Icns').disabled = false;
    $('#dl5Zip').disabled = false;
    $('#iconPreviewBar').classList.remove('hidden');

    setStats('stats5', [
      ['输出尺寸', `${opts.size} × ${opts.size}`],
      ['PNG 体积', fmtBytes(pngBlob.size)],
      ['背景模式', opts.bgMode === 'ai' ? 'AI 复杂抠图（透明）' : (opts.bgMode === 'remove' ? '去白底（透明）' : '保留原底')],
      ['耗时', Math.round(ms) + '', 'ms']
    ]).classList.remove('hidden');

    prog.done('完成 · ' + Math.round(ms) + 'ms');
    if (S5.viewMode !== 'png') {
      applyIconMainView().catch(e => console.warn('图标 SVG 实时预览更新失败', e));
    }
  } catch (err) {
    console.error(err);
    prog.fail('生成失败');
    showNotice('图标生成失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    restore();
    if (S5.imageData || S5.svgText) btn.textContent = S5.outBlob ? '重新生成' : '生成图标';
    iconRunActive = false;
    if (iconRunPending) {
      iconRunPending = false;
      setTimeout(() => { generateIcon(); }, 0);
    }
  }
}

async function loadIconFile(file) {
  if (!file) return;
  try {
    hideNotice();
    const isSvg = file.type === 'image/svg+xml' || /\.svgz?$/i.test(file.name || '');
    S5.prepared = null; S5.prepKey = ''; S5.icoBlob = null; S5.outBlob = null; S5.aiUpscaled = null;
    if (isSvg) {
      const text = await readSvgFile(file);
      if (!/<svg[\s>]/i.test(text)) throw new Error('这不是一个有效的 SVG 文件');
      if (!hasDrawable(text)) throw new Error('这个 SVG 里没有任何可绘制内容');
      S5.isSvg = true;
      S5.svgText = text;
      S5.svgRenderW = 0;
      S5.imageData = null;
    } else {
      const res = await loadRaster(file);
      S5.isSvg = false;
      S5.svgText = '';
      S5.svgRenderW = 0;
      S5.imageData = res.imageData;
      S5.w = res.w; S5.h = res.h;
    }
    S5.file = file;
    fileTag($('#file5'), file, clearS5);
    $('#run5').disabled = false;
    setStageButtons(['#import5', '#dl5Svg', '#dl5', '#dl5Ico', '#dl5Icns', '#dl5Zip'], true);
    $('#dl5Svg').disabled = true;
    $('#dl5').disabled = true;
    $('#dl5Ico').disabled = true;
    $('#dl5Icns').disabled = true;
    $('#dl5Zip').disabled = true;
    await generateIcon();
  } catch (err) {
    showNotice('无法读取图标源图：' + (err && err.message ? err.message : err), 'err');
  }
}

/** 图标生成示例：刻意使用非 1:1 白底（640×460）以直观演示自动 1:1 居中与去白底切换 */
function makeIconDemo() {
  const c = document.createElement('canvas');
  c.width = 640; c.height = 460;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, 640, 460);

  // 偏心放置一个圆角紫色软件图标主体，测试紧贴主体裁切居中效果
  const gx = 160, gy = 60, gs = 320;
  const grad = ctx.createLinearGradient(gx, gy, gx + gs, gy + gs);
  grad.addColorStop(0, '#8B6FF0');
  grad.addColorStop(1, '#EC4899');
  ctx.fillStyle = grad;
  roundRect(ctx, gx, gy, gs, gs, 72);
  ctx.fill();

  // 内部高光与星标
  ctx.fillStyle = 'rgba(255,255,255,0.22)';
  roundRect(ctx, gx + 24, gy + 20, gs - 48, 110, 48);
  ctx.fill();

  ctx.fillStyle = '#FFFFFF';
  const cx = gx + gs / 2, cy = gy + gs / 2;
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 === 0 ? 88 : 34;
    const a = (i * Math.PI) / 4 - Math.PI / 2;
    const px = cx + Math.cos(a) * r, py = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
  return c;
}

function renderIconBatchBar() {
  const bar = $('#iconBatchBar');
  if (!bar) return;
  if (!S5.batch || S5.batch.length <= 1) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = `
    <span class="palette-lbl">批量 ${S5.batch.length} 项</span>
    <div class="batch-list">
      ${S5.batch.map((f, i) => `<button type="button" class="batch-pill${i === S5.batchIdx ? ' on' : ''}" data-bidx="${i}" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</button>`).join('')}
    </div>
    <div class="batch-actions">
      <button type="button" class="btn sm" id="dl5BatchZip">批量打包 ZIP</button>
      <button type="button" class="pal-reset" id="clearBatch5">清空队列</button>
    </div>
  `;
}

async function loadIconFiles(files) {
  const arr = Array.from(files || []).filter(Boolean);
  if (!arr.length) return;
  if (arr.length === 1) {
    S5.batch = [];
    S5.batchIdx = 0;
    renderIconBatchBar();
    await loadIconFile(arr[0]);
    return;
  }
  S5.batch = arr;
  S5.batchIdx = 0;
  renderIconBatchBar();
  await loadIconFile(arr[0]);
}

createStageFilePicker('#stage5', '#import5', 'image/*,.svg,.svgz', f => loadIconFiles([f]), {
  multiple: true,
  onFiles: loadIconFiles
});

if ($('#iconBatchBar')) {
  $('#iconBatchBar').addEventListener('click', async e => {
    const pill = e.target.closest('.batch-pill[data-bidx]');
    if (pill) {
      const idx = parseInt(pill.dataset.bidx, 10);
      if (idx >= 0 && idx < S5.batch.length) {
        S5.batchIdx = idx;
        renderIconBatchBar();
        await loadIconFile(S5.batch[idx]);
      }
      return;
    }
    if (e.target.closest('#clearBatch5')) {
      S5.batch = [];
      S5.batchIdx = 0;
      renderIconBatchBar();
      return;
    }
    if (e.target.closest('#dl5BatchZip')) {
      const btn = $('#dl5BatchZip');
      const restore = busy(btn, '批量打包中…');
      const prog = PROG[5];
      prog.start('开始批量规范化图标');
      try {
        hideNotice();
        const opts = collectIconOpts();
        const entries = [];
        const usedNames = new Set();
        for (let i = 0; i < S5.batch.length; i++) {
          const f = S5.batch[i];
          const pct = Math.round(((i + 0.2) / S5.batch.length) * 90);
          prog.stage(pct, `批量处理 ${i + 1}/${S5.batch.length}：${f.name}`);
          let base = stripExt(f.name).replace(/[^\w\-\u4e00-\u9fa5]/g, '_') || `icon_${i + 1}`;
          let uniq = base, seq = 2;
          while (usedNames.has(uniq)) uniq = `${base}_${seq++}`;
          usedNames.add(uniq);

          const isSvg = f.type === 'image/svg+xml' || /\.svgz?$/i.test(f.name || '');
          let imgData, svgSrc = '';
          if (isSvg) {
            svgSrc = await readSvgFile(f);
            const r = await rasterizeSvgForIcon(svgSrc, Math.max(1024, opts.size * 2));
            imgData = r.imageData;
          } else {
            const r = await loadRaster(f);
            imgData = r.imageData;
          }
          const prep = await prepareIconWorkWithAi(imgData, { ...opts, isSvg },
            (p, lbl) => prog.stage(pct, `${i + 1}/${S5.batch.length} · ${lbl}`));
          const { canvas: mainCanvas } = renderSquareIconFromPrepared(prep, opts.size, opts);
          const mainBlob = await canvasToBlob(mainCanvas, 'image/png');
          if (mainBlob) entries.push({ name: `${uniq}/${uniq}-${opts.size}x${opts.size}.png`, bytes: new Uint8Array(await mainBlob.arrayBuffer()) });

          // ICO + ICNS 多帧
          const icoFrames = [];
          const icnsFrames = [];
          const allBatchSizes = Array.from(new Set([...ICO_SIZES, ...ICNS_SIZES])).sort((a, b) => a - b);
          for (const sz of allBatchSizes) {
            const { canvas } = renderSquareIconFromPrepared(prep, sz, opts);
            const b = await canvasToBlob(canvas, 'image/png');
            if (!b) continue;
            const bytes = new Uint8Array(await b.arrayBuffer());
            if (ICO_SIZES.includes(sz)) icoFrames.push({ size: sz, bytes });
            if (ICNS_SIZES.includes(sz)) icnsFrames.push({ size: sz, bytes });
          }
          if (icoFrames.length) entries.push({ name: `${uniq}/${uniq}.ico`, bytes: new Uint8Array(await buildIcoBlob(icoFrames).arrayBuffer()) });
          if (icnsFrames.length) entries.push({ name: `${uniq}/${uniq}.icns`, bytes: new Uint8Array(await buildIcnsBlob(icnsFrames).arrayBuffer()) });

          // 1:1 真矢量 SVG
          let rawSvg = svgSrc;
          if (isSvg && (opts.bgMode === 'remove' || opts.bgMode === 'ai')) {
            try {
              const bg = dropBackgroundLayer(rawSvg, { minChannel: 244, minNodes: 4 });
              if (bg.dropped) rawSvg = bg.svg;
            } catch {}
          } else if (!isSvg) {
            const vec = await runPrecisionInWorker(prep.workData.data, prep.workData.width, prep.workData.height, {
              kind: 'art_blended', quality: 'medium', layout: 'cutout', groupByColor: true,
              strokeComp: true, cleanLines: true, fitCircles: true, fitGradients: true, dropWhiteBg: false
            });
            rawSvg = vec.svg;
          }
          let sqSvg = buildSquareSvg(rawSvg, prep.workData.width, prep.workData.height, prep.bounds, {
            ...opts, borderColor: prep.borderColor
          }).svg;
          try {
            sqSvg = await svgoOptimize(sqSvg, {
              multipass: true, floatPrecision: 2,
              plugins: [{ name: 'preset-default', params: { overrides: { collapseGroups: false, mergePaths: false, cleanupIds: false } } }]
            });
          } catch {}
          entries.push({ name: `${uniq}/${uniq}.svg`, bytes: sqSvg });
        }
        prog.stage(96, '封装批量 ZIP');
        const zipBlob = buildZipBlob(entries);
        download(zipBlob, `vectorkit-batch-${S5.batch.length}-icons.zip`);
        $('#iconSizeBadge').textContent = `批量打包完成（${S5.batch.length} 个图标 · ${entries.length} 文件 · ${fmtBytes(zipBlob.size)}）`;
        prog.done(`批量完成 · ${S5.batch.length} 个图标`);
      } catch (err) {
        console.error(err);
        prog.fail('批量打包失败');
        showNotice('批量打包失败：' + (err && err.message ? err.message : err), 'err');
      } finally {
        restore();
      }
    }
  });
}
$('#stage5').addEventListener('click', async e => {
  if (e.target.closest('#demo5')) {
    const blob = await canvasToBlob(makeIconDemo(), 'image/png');
    if (blob) await loadIconFile(new File([blob], 'demo-app-icon.png', { type: 'image/png' }));
    return;
  }
  if (e.target.closest('#fromR2v5') && S1.svg) {
    const base = S1.file ? stripExt(S1.file.name) : 'vector-icon';
    const f = new File([S1.svg], base + '.svg', { type: 'image/svg+xml' });
    await loadIconFile(f);
  }
});

$('#iconBgMode').addEventListener('click', e => {
  const b = e.target.closest('button[data-val]');
  if (!b) return;
  S5.bgMode = b.dataset.val;
  $$('#iconBgMode button').forEach(x => x.classList.toggle('on', x === b));
  $('#iconMatteOpts').classList.toggle('hidden', S5.bgMode !== 'remove');
  if ($('#iconAiHint')) $('#iconAiHint').classList.toggle('hidden', S5.bgMode !== 'ai');
  if (S5.bgMode === 'ai') refreshAiModelStatus();
  scheduleIconRefresh();
});

$('#iconFitMode').addEventListener('click', e => {
  const b = e.target.closest('button[data-val]');
  if (!b) return;
  S5.fitMode = b.dataset.val;
  $$('#iconFitMode button').forEach(x => x.classList.toggle('on', x === b));
  scheduleIconRefresh();
});

function syncRadiusPresetButtons() {
  const curR = $('#iRadius') ? $('#iRadius').value : '0';
  const curShape = S5.cornerShape || 'round';
  $$('#iRadiusPreset button').forEach(b => {
    const match = b.dataset.r === curR && (curR === '0' || curR === '50' || (b.dataset.shape || 'round') === curShape);
    b.classList.toggle('on', match);
  });
}

/** 统一按需生成并缓存 1:1 真矢量 SVG（及其预览 / 线框 Blob URL），供实时预览、下载 SVG 与全套 ZIP 复用 */
async function ensureIconSvg(opts) {
  if (!S5.prepared) throw new Error('尚未载入图标素材');
  const svgKey = JSON.stringify({
    prepKey: S5.prepKey,
    fitMode: opts.fitMode,
    paddingPct: opts.paddingPct,
    size: opts.size,
    plateBg: opts.plateBg,
    colorMode: opts.colorMode,
    radiusPct: opts.radiusPct,
    cornerShape: opts.cornerShape,
    bgMode: opts.bgMode
  });
  if (S5.outSvgText && S5.outSvgKey === svgKey) return S5.outSvgText;

  const wd = S5.prepared.workData;
  let rawSvg;
  const refW = wd.width, refH = wd.height;
  if (S5.isSvg && S5.svgText) {
    rawSvg = S5.svgText;
    if (opts.bgMode === 'remove' || opts.bgMode === 'ai') {
      try {
        const bg = dropBackgroundLayer(rawSvg, { minChannel: 244, minNodes: 4 });
        if (bg.dropped) rawSvg = bg.svg;
      } catch {}
    }
  } else {
    const vec = await runPrecisionInWorker(wd.data, wd.width, wd.height, {
      kind: 'art_blended',
      quality: 'medium',
      layout: 'cutout',
      groupByColor: true,
      strokeComp: true,
      cleanLines: true,
      fitCircles: true,
      fitGradients: true,
      dropWhiteBg: false
    });
    rawSvg = vec.svg;
  }
  const framed = buildSquareSvg(rawSvg, refW, refH, S5.prepared.bounds, {
    ...opts,
    borderColor: S5.prepared.borderColor
  });
  let svgText = framed.svg;
  try {
    svgText = await svgoOptimize(svgText, {
      multipass: true,
      floatPrecision: 2,
      plugins: [{ name: 'preset-default', params: { overrides: { collapseGroups: false, mergePaths: false, cleanupIds: false } } }]
    });
  } catch (e) {
    console.warn('图标 SVG 压缩跳过', e);
  }
  S5.outSvgText = svgText;
  S5.outSvgKey = svgKey;
  S5.svgPreviewUrl = makeUrl(S5.svgPreviewUrl, svgText, 'image/svg+xml');
  S5.wirePreviewUrl = makeUrl(S5.wirePreviewUrl, buildWireframeSvg(svgText), 'image/svg+xml');
  return svgText;
}

function buildIconSceneHtml(iconUrl, appTitle) {
  const safeName = escapeHtml(appTitle || 'MyApp');
  return `
    <div class="icon-scene">
      <div class="scene-card">
        <div class="scene-ttl"><span>macOS Dock 视觉重心</span><span>42 pt</span></div>
        <div class="mac-dock">
          <span class="dock-ph" style="background:linear-gradient(135deg,#60A5FA,#2563EB)"></span>
          <span class="dock-ph" style="background:linear-gradient(135deg,#34D399,#059669)"></span>
          <span class="dock-self"><img src="${iconUrl}" alt="macOS Dock"></span>
          <span class="dock-ph" style="background:linear-gradient(135deg,#FBBF24,#D97706)"></span>
          <span class="dock-ph" style="background:linear-gradient(135deg,#F472B6,#DB2777)"></span>
        </div>
      </div>
      <div class="scene-row">
        <div class="scene-card">
          <div class="scene-ttl"><span>Windows 浅色任务栏</span><span>22 px</span></div>
          <div class="win-bar">
            <span class="win-ph" style="background:#3B82F6"></span>
            <span class="win-ph" style="background:#10B981"></span>
            <span class="win-self"><img src="${iconUrl}" alt="Win Light"></span>
            <span class="win-ph" style="background:#F59E0B"></span>
          </div>
          <div class="home-grid">
            <div class="home-app"><img src="${iconUrl}" alt="Home Light"><span>${safeName}</span></div>
          </div>
        </div>
        <div class="scene-card dark">
          <div class="scene-ttl"><span>Windows 深色任务栏</span><span>22 px</span></div>
          <div class="win-bar">
            <span class="win-ph" style="background:#60A5FA"></span>
            <span class="win-ph" style="background:#34D399"></span>
            <span class="win-self"><img src="${iconUrl}" alt="Win Dark"></span>
            <span class="win-ph" style="background:#FBBF24"></span>
          </div>
          <div class="home-grid">
            <div class="home-app"><img src="${iconUrl}" alt="Home Dark"><span>${safeName}</span></div>
          </div>
        </div>
      </div>
    </div>`;
}

let iconViewSeq = 0;

async function applyIconMainView() {
  const seq = ++iconViewSeq;
  const box = $('#stage5 .icon-main-box');
  if (!box || !S5.prepared) return;
  const opts = collectIconOpts();
  if (S5.viewMode === 'scene') {
    const title = S5.file ? stripExt(S5.file.name) : 'MyApp';
    box.innerHTML = buildIconSceneHtml(S5.outUrl, title);
    $('#iconSizeBadge').textContent = `真实系统桌面场景预览（留白 ${opts.paddingPct}% · ${opts.cornerShape === 'squircle' ? '超椭圆' : opts.radiusPct + '% 圆角'}）`;
    return;
  }
  let img = box.querySelector(':scope > img');
  if (!img) {
    box.innerHTML = `<img src="${S5.outUrl}" alt="1:1 图标预览">`;
    img = box.querySelector(':scope > img');
  }
  if (S5.viewMode === 'png') {
    if (S5.outUrl) img.src = S5.outUrl;
    $('#iconSizeBadge').textContent = `${opts.size} × ${opts.size} px · 1:1 PNG / SVG / ICO / ICNS`;
    return;
  }
  $('#iconSizeBadge').textContent = '后台生成 1:1 矢量预览…';
  try {
    const svgText = await ensureIconSvg(opts);
    if (seq !== iconViewSeq) return;
    const curBox = $('#stage5 .icon-main-box');
    const curImg = curBox && curBox.querySelector(':scope > img');
    if (!curImg || S5.viewMode === 'png' || S5.viewMode === 'scene') return;
    const bytes = new Blob([svgText]).size;
    const paths = (svgText.match(/<path\b/gi) || []).length;
    const nodes = (svgText.match(/[MmLlCcSsQqTtAaZz]/g) || []).length;
    curImg.src = S5.viewMode === 'wire' ? S5.wirePreviewUrl : S5.svgPreviewUrl;
    const label = S5.viewMode === 'wire' ? '1:1 线框节点' : '1:1 真矢量 SVG';
    $('#iconSizeBadge').textContent = `${opts.size} × ${opts.size} · ${label}（${fmtBytes(bytes)} · ${paths} 路径 · ${nodes} 节点）`;
  } catch (err) {
    if (seq !== iconViewSeq) return;
    console.error(err);
    showNotice('图标矢量预览生成失败：' + (err && err.message ? err.message : err), 'err');
    S5.viewMode = 'png';
    $$('#iconViewSeg button').forEach(b => b.classList.toggle('on', b.dataset.iview === 'png'));
    const curImg = $('#stage5 .icon-main-box > img');
    if (curImg && S5.outUrl) curImg.src = S5.outUrl;
  }
}

$('#iconViewSeg').addEventListener('click', e => {
  const b = e.target.closest('button[data-iview]');
  if (!b) return;
  S5.viewMode = b.dataset.iview;
  $$('#iconViewSeg button').forEach(x => x.classList.toggle('on', x === b));
  applyIconMainView();
});

$('#iconBackdropSeg').addEventListener('click', e => {
  const b = e.target.closest('button[data-bg]');
  if (!b) return;
  S5.backdrop = b.dataset.bg;
  $$('#iconBackdropSeg button').forEach(x => x.classList.toggle('on', x === b));
  applyIconBackdrop();
});

[['iTol', 'iTolV', ''], ['iErode', 'iErodeV', ''], ['iDespill', 'iDespillV', ''],
 ['iPad', 'iPadV', '%'], ['iRadius', 'iRadiusV', '%'],
 ['iSoft', 'iSoftV', ''], ['iFeather', 'iFeatherV', ''], ['iDespeckle', 'iDespeckleV', '']]
  .forEach(([id, out, unit]) => {
    const el = $('#' + id), o = $('#' + out);
    if (!el || !o) return;
    const sync = () => {
      o.textContent = el.value + unit;
      if (id === 'iRadius') syncRadiusPresetButtons();
    };
    el.addEventListener('input', () => { sync(); scheduleIconRefresh(); });
    sync();
  });

$('#iRadiusPreset').addEventListener('click', e => {
  const b = e.target.closest('button[data-r]');
  if (!b) return;
  S5.cornerShape = b.dataset.shape || 'round';
  $('#iRadius').value = b.dataset.r;
  $('#iRadius').dispatchEvent(new Event('input'));
});

$('#iSize').addEventListener('change', () => {
  const isCustom = $('#iSize').value === 'custom';
  $('#iCustomSizeRow').classList.toggle('hidden', !isCustom);
  scheduleIconRefresh();
});
$('#iCustomSize').addEventListener('change', scheduleIconRefresh);
$('#iPlateBg').addEventListener('change', () => {
  $('#iPlateColorRow').classList.toggle('hidden', $('#iPlateBg').value !== 'custom');
  scheduleIconRefresh();
});
if ($('#iColorMode')) $('#iColorMode').addEventListener('change', scheduleIconRefresh);
$('#iPlateColor').addEventListener('input', scheduleIconRefresh);
$('#iKeepInnerWhite').addEventListener('change', scheduleIconRefresh);
$('#iForceMatte').addEventListener('change', scheduleIconRefresh);
if ($('#iAiUpscale')) $('#iAiUpscale').addEventListener('change', scheduleIconRefresh);

$('#iReset').addEventListener('click', () => {
  S5.bgMode = 'remove';
  S5.fitMode = 'crop';
  S5.cornerShape = 'round';
  $$('#iconBgMode button').forEach(b => b.classList.toggle('on', b.dataset.val === 'remove'));
  $$('#iconFitMode button').forEach(b => b.classList.toggle('on', b.dataset.val === 'crop'));
  $('#iconMatteOpts').classList.remove('hidden');
  if ($('#iconAiHint')) $('#iconAiHint').classList.add('hidden');
  $('#iSize').value = '512';
  $('#iCustomSizeRow').classList.add('hidden');
  $('#iPlateBg').value = 'transparent';
  if ($('#iColorMode')) $('#iColorMode').value = 'color';
  $('#iPlateColorRow').classList.add('hidden');
  $('#iKeepInnerWhite').checked = true;
  $('#iForceMatte').checked = false;
  if ($('#iAiUpscale')) $('#iAiUpscale').checked = false;
  const defs = { iTol: 28, iErode: 1, iDespill: 70, iPad: 8, iRadius: 0, iSoft: 16, iFeather: 0, iDespeckle: 12 };
  Object.entries(defs).forEach(([id, v]) => {
    $('#' + id).value = v;
    $('#' + id).dispatchEvent(new Event('input'));
  });
  scheduleIconRefresh();
});

$('#run5').addEventListener('click', generateIcon);

$('#dl5Svg').addEventListener('click', async () => {
  if (!S5.prepared) return;
  const btn = $('#dl5Svg');
  const restore = busy(btn, '生成 SVG…');
  try {
    hideNotice();
    const opts = collectIconOpts();
    const svgText = await ensureIconSvg(opts);
    const base = S5.file ? stripExt(S5.file.name) : 'icon';
    const blob = new Blob([svgText], { type: 'image/svg+xml' });
    const paths = (svgText.match(/<path\b/gi) || []).length;
    $('#iconSizeBadge').textContent = `${opts.size} × ${opts.size} · 1:1 SVG（${fmtBytes(blob.size)} · ${paths} 路径）`;
    download(blob, `${base}-${opts.size}x${opts.size}.svg`);
  } catch (err) {
    console.error(err);
    showNotice('图标 SVG 生成失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    restore();
  }
});

$('#dl5').addEventListener('click', () => {
  if (!S5.outBlob) return;
  const base = S5.file ? stripExt(S5.file.name) : 'icon';
  download(S5.outBlob, `${base}-${S5.outSize}x${S5.outSize}.png`);
});

$('#dl5Ico').addEventListener('click', async () => {
  if (!S5.prepared) return;
  const btn = $('#dl5Ico');
  const restore = busy(btn, '打包中…');
  try {
    const opts = collectIconOpts();
    const frames = [];
    for (const sz of ICO_SIZES) {
      const { canvas } = renderSquareIconFromPrepared(S5.prepared, sz, opts);
      const blob = await canvasToBlob(canvas, 'image/png');
      if (blob) frames.push({ size: sz, bytes: new Uint8Array(await blob.arrayBuffer()) });
    }
    const icoBlob = buildIcoBlob(frames);
    S5.icoBlob = icoBlob;
    const base = S5.file ? stripExt(S5.file.name) : 'icon';
    download(icoBlob, `${base}.ico`);
  } catch (err) {
    showNotice('ICO 打包失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    restore();
  }
});

$('#dl5Icns').addEventListener('click', async () => {
  if (!S5.prepared) return;
  const btn = $('#dl5Icns');
  const restore = busy(btn, '打包 ICNS…');
  try {
    const opts = collectIconOpts();
    const frames = [];
    for (const sz of ICNS_SIZES) {
      const { canvas } = renderSquareIconFromPrepared(S5.prepared, sz, opts);
      const blob = await canvasToBlob(canvas, 'image/png');
      if (blob) frames.push({ size: sz, bytes: new Uint8Array(await blob.arrayBuffer()) });
    }
    const icnsBlob = buildIcnsBlob(frames);
    const base = S5.file ? stripExt(S5.file.name) : 'icon';
    download(icnsBlob, `${base}.icns`);
  } catch (err) {
    showNotice('ICNS 打包失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    restore();
  }
});

$('#dl5Zip').addEventListener('click', async () => {
  if (!S5.prepared) return;
  const btn = $('#dl5Zip');
  const restore = busy(btn, '打包全套…');
  try {
    hideNotice();
    const opts = collectIconOpts();
    const base = (S5.file ? stripExt(S5.file.name) : 'icon').replace(/[^\w\-\u4e00-\u9fa5]/g, '_') || 'icon';
    const svgText = await ensureIconSvg(opts);
    const entries = [{ name: `${base}.svg`, bytes: svgText }];

    const icoSet = new Set(ICO_SIZES);
    const icnsSet = new Set(ICNS_SIZES);
    const icoFrames = [];
    const icnsFrames = [];
    for (const sz of ZIP_PNG_SIZES) {
      const { canvas } = renderSquareIconFromPrepared(S5.prepared, sz, opts);
      const blob = await canvasToBlob(canvas, 'image/png');
      if (!blob) continue;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      entries.push({ name: `png/${base}-${sz}x${sz}.png`, bytes });
      if (icoSet.has(sz)) icoFrames.push({ size: sz, bytes });
      if (icnsSet.has(sz)) icnsFrames.push({ size: sz, bytes });
    }
    if (icoFrames.length) {
      const icoBlob = buildIcoBlob(icoFrames);
      entries.push({ name: 'favicon.ico', bytes: new Uint8Array(await icoBlob.arrayBuffer()) });
    }
    if (icnsFrames.length) {
      const icnsBlob = buildIcnsBlob(icnsFrames);
      entries.push({ name: `${base}.icns`, bytes: new Uint8Array(await icnsBlob.arrayBuffer()) });
    }
    entries.push({ name: 'manifest-icons.json', bytes: buildIconManifestJson(base, ZIP_PNG_SIZES) });

    const zipBlob = buildZipBlob(entries);
    $('#iconSizeBadge').textContent = `全套图标包已生成（${entries.length} 文件 · ${fmtBytes(zipBlob.size)}）`;
    download(zipBlob, `${base}-icon-pack.zip`);
  } catch (err) {
    console.error(err);
    showNotice('图标全套 ZIP 打包失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    restore();
  }
});

/* ============================ 启动 ============================ */

/** 通用侧栏/子面板切换 helper：共用同一切换逻辑与 ARIA 同步 */
function wirePaneTabs(tabSelector, paneSelector, tabKey, paneKey) {
  const tabs = $$(tabSelector);
  const panes = $$(paneSelector);
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const target = tab.dataset[tabKey];
      tabs.forEach(t => {
        const on = t === tab;
        t.classList.toggle('on', on);
        if (t.hasAttribute('aria-selected')) t.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      panes.forEach(p => p.classList.toggle('on', p.dataset[paneKey] === target));
    });
  });
}

wireDevPanel();
const nClose = $('#noticeClose');
if (nClose) nClose.addEventListener('click', hideNotice);

wirePaneTabs('#modeTabs .set-tab', '#r2vSidebar .mode-pane', 'mode', 'mpane');
wirePaneTabs('#setTabs .set-tab', '#foldAdv .set-pane', 'set', 'pane');
wirePaneTabs('#matteModeTabs .set-tab', '#matteSidebar .mode-pane', 'mode', 'mpane');
wirePaneTabs('#optModeTabs .set-tab', '#optSidebar .mode-pane', 'mode', 'mpane');
wirePaneTabs('#iconModeTabs .set-tab', '#iconSidebar .mode-pane', 'mode', 'mpane');
syncIconFromR2vBtn();
renderPresets();
renderParams();
renderTemplates();
updateInspectControls();

/* 告知看门狗：模块脚本已成功执行 */
window.__vkBooted = true;

function scheduleWarmup() {
  /* 关键：不等 window load。模块图（约 237KB）在弱网下加载慢甚至挂起时，
     load 事件可能长时间不触发，引擎状态会一直停在「引擎加载中…」。
     改为 DOM 就绪即开始预热，并把状态反馈交给 warmup 内部。 */
  setTimeout(() => { warmup(); refreshAiModelStatus(); }, 0);
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', scheduleWarmup, { once: true });
} else {
  scheduleWarmup();
}
