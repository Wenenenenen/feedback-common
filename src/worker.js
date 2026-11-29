// Worker: parses PGM/mask, builds the lifecycle, and computes threshold
// frames off the main thread. The model stays here; each frame reply carries
// an RGBA overlay and a pore-id map (for click hit-testing) as transferable
// buffers, plus per-pore region stats for the current threshold.

import { parsePGM, parseMask, buildLifecycle, computeFrame, poreRegion } from './engine.js';
import {
  birthTable, deathTable, absorbTable, externalTerminationTable, fullLedger,
} from './csv.js';

let model = null;

function postProgress(frac, phase) {
  self.postMessage({ kind: 'progress', frac, phase });
}

self.onmessage = (ev) => {
  const msg = ev.data;
  try {
    if (msg.kind === 'load') {
      const parsed = parsePGM(msg.pgm);
      const { width, height, gray, maxval } = parsed;
      const valid = msg.mask
        ? parseMask(msg.mask, width, height)
        : new Uint8Array(width * height).fill(1);

      postProgress(0, 'build');
      const t0 = performance.now();
      model = buildLifecycle(gray, width, height, valid, {
        onProgress: (frac) => postProgress(frac, 'build'),
      });
      const buildMs = performance.now() - t0;

      const firstUpTo = model.levels.length ? 0 : -1;
      const first = model.levels.length
        ? renderFrame(computeFrame(model, firstUpTo))
        : null;

      self.postMessage({
        kind: 'loaded',
        width, height, maxval,
        levelCount: model.levels.length,
        levels: model.levels.slice(),
        poreCount: model.pores.length - 1,
        buildMs,
        firstUpTo,
        first,
      }, first ? [first.overlay.buffer, first.poreMap.buffer] : []);
      return;
    }

    if (!model) throw new Error('尚未加载图像');

    if (msg.kind === 'frame') {
      const frame = computeFrame(model, msg.upTo);
      const payload = renderFrame(frame);
      payload.upTo = msg.upTo;
      payload.level = model.levels[msg.upTo];
      self.postMessage({ kind: 'frame', ...payload },
        [payload.overlay.buffer, payload.poreMap.buffer]);
      return;
    }

    if (msg.kind === 'poreRegion') {
      const frame = computeFrame(model, msg.upTo);
      const region = poreRegion(frame.label, msg.poreId, model.width, model.height);
      self.postMessage({ kind: 'poreRegion', poreId: msg.poreId, region });
      return;
    }

    if (msg.kind === 'poreDetail') {
      const p = model.pores[msg.poreId];
      if (!p) throw new Error(`孔 ${msg.poreId} 不存在`);
      self.postMessage({ kind: 'poreDetail', pore: serializePore(p, model) });
      return;
    }

    if (msg.kind === 'poreList') {
      self.postMessage({
        kind: 'poreList',
        pores: model.pores.slice(1).map((p) => serializePore(p, model)),
      });
      return;
    }

    if (msg.kind === 'csv') {
      self.postMessage({
        kind: 'csv',
        tables: {
          births: birthTable(model),
          deaths: deathTable(model),
          absorbs: absorbTable(model),
          external: externalTerminationTable(model),
          ledger: fullLedger(model),
        },
      });
      return;
    }
  } catch (err) {
    self.postMessage({ kind: 'error', message: err.message, stack: err.stack });
  }
};

// Stable, well-spread pore color from its id (golden-angle hue, fixed
// saturation/lightness so the overlay stays readable on the grayscale base).
function poreColor(id) {
  const hue = (id * 137.508) % 360;
  return hslToRgb(hue, 0.62, 0.55);
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0, g = 0, b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

const EXT_RGBA = [255, 255, 255]; // external-connected dark region shown white

function renderFrame(frame) {
  const { label, activeCount, width, height } = frame;
  const n = label.length;
  // Fresh buffers each frame; transferred to the main thread zero-copy.
  const overlay = new Uint8ClampedArray(n * 4);
  const poreMap = new Int32Array(n);
  const colorCache = new Map();
  const stats = new Map();

  for (let i = 0; i < n; i++) {
    const v = label[i];
    const o = i * 4;
    if (v === 0) {
      overlay[o] = 0; overlay[o + 1] = 0; overlay[o + 2] = 0; overlay[o + 3] = 0;
      poreMap[i] = 0;
      continue;
    }
    if (v === -1) {
      overlay[o] = EXT_RGBA[0]; overlay[o + 1] = EXT_RGBA[1];
      overlay[o + 2] = EXT_RGBA[2]; overlay[o + 3] = 170;
      poreMap[i] = -1;
      continue;
    }
    let rgb = colorCache.get(v);
    if (!rgb) { rgb = poreColor(v); colorCache.set(v, rgb); }
    overlay[o] = rgb[0]; overlay[o + 1] = rgb[1]; overlay[o + 2] = rgb[2];
    overlay[o + 3] = 200;
    poreMap[i] = v;

    let st = stats.get(v);
    if (!st) {
      st = { poreId: v, area: 0, minR: height, minC: width, maxR: -1, maxC: -1 };
      stats.set(v, st);
    }
    st.area++;
    const r = (i / width) | 0;
    const c = i % width;
    if (r < st.minR) st.minR = r;
    if (r > st.maxR) st.maxR = r;
    if (c < st.minC) st.minC = c;
    if (c > st.maxC) st.maxC = c;
  }

  return {
    overlay,
    poreMap,
    regions: [...stats.values()],
    activeCount,
    width, height,
  };
}

function serializePore(p, m) {
  return {
    id: p.id,
    birthLevel: p.birthLevel,
    birthLevelIndex: p.birthLevelIndex,
    birthRow: (p.birthCell / m.width) | 0,
    birthCol: p.birthCell % m.width,
    deathLevel: p.deathLevel,
    deathLevelIndex: p.deathLevelIndex,
    deathReason: p.deathReason,
    absorbedBy: p.absorbedBy,
    absorbedAtLevel: p.absorbedAtLevel,
    absorbedAtLevelIndex: p.absorbedAtLevelIndex,
    peakArea: p.peakArea,
  };
}
