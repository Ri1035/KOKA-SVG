/* ============================================================================
 * 精绘亚像素引擎专用纯 JS Web Worker（v9.4）
 * 零 WASM、零外部依赖，彻底规避 Chromium ES Module Worker 加载 WASM 挂起缺陷，
 * 将多阶段聚类、MRF 正则、亚像素反解与 L1 转角拟合迁出主线程，保持界面 60fps 流畅。
 * ============================================================================ */

import { vectorizePrecision } from './precision-engine.js';

self.postMessage({ type: 'ready' });

self.onmessage = async (e) => {
  const { id, buffer, width, height, options } = e.data || {};
  try {
    const rgba = new Uint8ClampedArray(buffer);
    const result = await vectorizePrecision(rgba, width, height, {
      ...(options || {}),
      yieldUI: false,
      onProgress: (pct, label) => {
        self.postMessage({ type: 'progress', id, pct, label });
      }
    });
    self.postMessage({ type: 'done', id, result });
  } catch (err) {
    self.postMessage({
      type: 'error',
      id,
      message: (err && err.message) ? err.message : String(err || 'Precision worker error')
    });
  }
};
