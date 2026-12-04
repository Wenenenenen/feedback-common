/*!
 * polarcore.js — 偏振透看片校样台的复振幅传播核心（无 DOM 依赖）。
 *
 * 公式严格来自 samples/polarized-film.json 的 format 说明：
 *   c = cos(axis°), s = sin(axis°)
 *   p = c*ex + s*ey          （平行主轴分量，主轴方向 (c, s)）
 *   q = -s*ex + c*ey         （垂直主轴的横轴分量，方向 (-s, c)）
 *   p' = a*p, q' = b*q       （a/b 为 [实部, 虚部] 复振幅透射系数）
 *   ex' = c*p' - s*q'        （转回屏幕轴）
 *   ey' = s*p' + c*q'
 *   I = |ex|^2 + |ey|^2
 *
 * 片框为左上原点、左闭右开整数坐标 [x0,y0,x1,y1]；像素 (x,y) 取中心
 * (x+0.5, y+0.5) 做命中测试。命中片按 (z 升序, id 升序) 传播；
 * 光源框同样按中心判定，不覆盖该像素的光源不产生光束；
 * 不同光源彼此不相干，最终像素强度只相加各束光的最终强度。
 *
 * UMD：浏览器挂到 window.PolarCore，Node 下 module.exports。
 */
'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PolarCore = factory();
  }
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_FILMS = 12;
  const MAX_WIDTH = 256;
  const MAX_HEIGHT = 192;
  const MAX_SOURCES = 32;

  const DEFAULT_FORMAT =
    '框为左上原点的[x0,y0,x1,y1]，像素取中心。复数用[实部,虚部]，光源ex、ey为两个屏幕轴复振幅。' +
    '片的axis为角度，a和b为平行与垂直主轴的复振幅透射系数。c=cos(axis)，s=sin(axis)，' +
    '主轴分量为c*ex+s*ey，横轴分量为-s*ex+c*ey，分别乘a和b后转回屏幕轴。' +
    '光强为abs(ex)^2+abs(ey)^2。理想线偏振片a=1、b=0，半波片a=1、b=-1。';

  function isFiniteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function isComplexPair(v) {
    return Array.isArray(v) && v.length === 2 && isFiniteNumber(v[0]) && isFiniteNumber(v[1]);
  }

  function boxContainsCenter(box, x, y) {
    const x0 = box[0], y0 = box[1], x1 = box[2], y1 = box[3];
    const cx = x + 0.5;
    const cy = y + 0.5;
    return x0 <= cx && cx < x1 && y0 <= cy && cy < y1;
  }

  /**
   * 校验并规范化原始 JSON（不修改入参）。
   * 返回 { ok, errors: [{path, message}], warnings: [{path, message}], model }
   * model 是深拷贝，保留 format 与 role 等扩展字段。
   */
  function validate(raw) {
    const errors = [];
    const warnings = [];
    const err = (path, message) => errors.push({ path, message });
    const warn = (path, message) => warnings.push({ path, message });

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errors: [{ path: '$', message: '根节点必须是 JSON 对象' }], warnings, model: null };
    }

    let model;
    try {
      model = JSON.parse(JSON.stringify(raw));
    } catch (e) {
      return { ok: false, errors: [{ path: '$', message: 'JSON 无法序列化：' + e.message }], warnings, model: null };
    }

    // canvas
    const cv = model.canvas;
    if (!Array.isArray(cv) || cv.length !== 2 || !cv.every(isFiniteNumber)) {
      err('canvas', 'canvas 必须是 [宽, 高] 两个数字，例如 [256, 192]');
    } else {
      const [w, h] = cv;
      if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
        err('canvas', `canvas 宽高必须是正整数（收到 [${w}, ${h}]）`);
      } else {
        if (w > MAX_WIDTH) err('canvas', `画布宽 ${w} 超过上限 ${MAX_WIDTH}`);
        if (h > MAX_HEIGHT) err('canvas', `画布高 ${h} 超过上限 ${MAX_HEIGHT}`);
      }
    }

    // sources
    if (!Array.isArray(model.sources) || model.sources.length === 0) {
      err('sources', 'sources 必须是非空数组（至少一个光源）');
    } else if (model.sources.length > MAX_SOURCES) {
      err('sources', `光源数量 ${model.sources.length} 超过上限 ${MAX_SOURCES}`);
    } else {
      model.sources.forEach((src, i) => {
        const p = `sources[${i}]`;
        if (src === null || typeof src !== 'object') return err(p, '光源必须是对象');
        if (!isFiniteNumber(src.id)) err(p + '.id', '光源 id 必须是数字');
        if (!Array.isArray(src.box) || src.box.length !== 4 || !src.box.every(isFiniteNumber)) {
          err(p + '.box', '光源 box 必须是 [x0,y0,x1,y1] 四个数字');
        } else {
          checkBox(src.box, p + '.box', cv, err, warn);
        }
        if (!isComplexPair(src.ex)) err(p + '.ex', '光源 ex 必须是 [实部, 虚部]');
        if (!isComplexPair(src.ey)) err(p + '.ey', '光源 ey 必须是 [实部, 虚部]');
      });
    }

    // films
    if (!Array.isArray(model.films)) {
      err('films', 'films 必须是数组（可为空）');
      model.films = [];
    } else {
      if (model.films.length > MAX_FILMS) {
        err('films', `光学片数量 ${model.films.length} 超过上限 ${MAX_FILMS}`);
      }
      const seenIds = new Map();
      model.films.forEach((f, i) => {
        const p = `films[${i}]`;
        if (f === null || typeof f !== 'object') return err(p, '片必须是对象');
        if (!isFiniteNumber(f.id)) err(p + '.id', '片 id 必须是数字');
        else {
          if (seenIds.has(f.id)) warn(p + '.id', `片 id ${f.id} 与 films[${seenIds.get(f.id)}] 重复；同 z 时按数组稳定顺序兜底`);
          else seenIds.set(f.id, i);
        }
        if (!isFiniteNumber(f.z)) err(p + '.z', '深度 z 必须是数字');
        else if (!Number.isInteger(f.z)) warn(p + '.z', `深度 z=${f.z} 不是整数，仍按数值排序`);
        if (!Array.isArray(f.box) || f.box.length !== 4 || !f.box.every(isFiniteNumber)) {
          err(p + '.box', '片框 box 必须是 [x0,y0,x1,y1] 四个数字');
        } else {
          checkBox(f.box, p + '.box', cv, err, warn);
        }
        if (!isFiniteNumber(f.axis)) err(p + '.axis', '轴角 axis 必须是数字（度）');
        if (!isComplexPair(f.a)) err(p + '.a', '复透射系数 a 必须是 [实部, 虚部]');
        if (!isComplexPair(f.b)) err(p + '.b', '复透射系数 b 必须是 [实部, 虚部]');
      });
    }

    if (typeof model.format !== 'string' || model.format.length === 0) {
      model.format = DEFAULT_FORMAT;
    }
    return { ok: errors.length === 0, errors, warnings, model };
  }

  function checkBox(box, path, cv, err, warn) {
    const [x0, y0, x1, y1] = box;
    if (!(x0 < x1)) err(path, `框要求 x0 < x1（收到 [${x0}, ${y0}, ${x1}, ${y1}]）`);
    if (!(y0 < y1)) err(path, `框要求 y0 < y1（收到 [${x0}, ${y0}, ${x1}, ${y1}]）`);
    const ints = [x0, y0, x1, y1].every((v) => Number.isInteger(v));
    if (!ints) warn(path, '框坐标按约定应为整数；已按像素中心做左闭右开判定');
    if (Array.isArray(cv) && cv.length === 2 && cv.every(isFiniteNumber)) {
      const [w, h] = cv;
      if (x1 <= 0 || y1 <= 0 || x0 >= w || y0 >= h) {
        warn(path, '框完全在画布之外，不会命中任何像素');
      } else if (x0 < 0 || y0 < 0 || x1 > w || y1 > h) {
        warn(path, '框部分超出画布，超出部分按画布边界自然裁剪');
      }
    }
  }

  /** 某像素命中的片，已按 (z, id) 升序排列（返回新数组）。 */
  function hitFilms(model, x, y) {
    const hits = [];
    const films = model.films || [];
    for (let i = 0; i < films.length; i++) {
      const f = films[i];
      if (Array.isArray(f.box) && boxContainsCenter(f.box, x, y)) hits.push(f);
    }
    hits.sort((fa, fb) => {
      if (fa.z !== fb.z) return fa.z - fb.z;
      if (fa.id !== fb.id) return fa.id - fb.id;
      return 0; // 同 z 同 id：Array.sort 在现代引擎中稳定，保留文件顺序
    });
    return hits;
  }

  /** 光源框是否覆盖该像素中心。 */
  function sourceActive(src, x, y) {
    return Array.isArray(src.box) && boxContainsCenter(src.box, x, y);
  }

  /**
   * 两片分量一起通过一片。输入/输出均为 [ex, ey]，其中每个分量是 [re, im]。
   * 运算顺序与 Python 预言机一致（复数乘法展开为实部/虚部）。
   */
  function applyFilm(ex, ey, film) {
    const theta = (Number(film.axis) * Math.PI) / 180;
    const c = Math.cos(theta);
    const s = Math.sin(theta);

    const exr = ex[0], exi = ex[1];
    const eyr = ey[0], eyi = ey[1];

    // p = c*ex + s*ey
    const pr = c * exr + s * eyr;
    const pi = c * exi + s * eyi;
    // q = -s*ex + c*ey
    const qr = -s * exr + c * eyr;
    const qi = -s * exi + c * eyi;

    const ar = film.a[0], ai = film.a[1];
    const br = film.b[0], bi = film.b[1];

    // p' = a*p
    const p1r = ar * pr - ai * pi;
    const p1i = ar * pi + ai * pr;
    // q' = b*q
    const q1r = br * qr - bi * qi;
    const q1i = br * qi + bi * qr;

    // ex' = c*p' - s*q' ; ey' = s*p' + c*q'
    return [
      [c * p1r - s * q1r, c * p1i - s * q1i],
      [s * p1r + c * q1r, s * p1i + c * q1i],
    ];
  }

  function intensityOf(ex, ey) {
    return ex[0] * ex[0] + ex[1] * ex[1] + ey[0] * ey[0] + ey[1] * ey[1];
  }

  function stageRecord(filmId, ex, ey) {
    return {
      filmId: filmId === undefined ? null : filmId,
      ex: [ex[0], ex[1]],
      ey: [ey[0], ey[1]],
      I: intensityOf(ex, ey),
    };
  }

  /**
   * 单像素完整轨迹（结构与 tools/oracle.py 的 trace_pixel 对齐）。
   * 每个光源一条 beam；stages[0] 为光源初始分量，stages[k] 为第 k 片之后。
   */
  function tracePixel(model, x, y) {
    const hits = hitFilms(model, x, y);
    const beams = [];
    let finalTotal = 0;

    const sources = model.sources || [];
    for (let si = 0; si < sources.length; si++) {
      const src = sources[si];
      if (!sourceActive(src, x, y)) continue;
      let ex = [Number(src.ex[0]), Number(src.ex[1])];
      let ey = [Number(src.ey[0]), Number(src.ey[1])];
      const stages = [stageRecord(null, ex, ey)];
      for (let k = 0; k < hits.length; k++) {
        const out = applyFilm(ex, ey, hits[k]);
        ex = out[0];
        ey = out[1];
        stages.push(stageRecord(hits[k].id, ex, ey));
      }
      const beamFinal = intensityOf(ex, ey);
      finalTotal += beamFinal;
      beams.push({ sourceId: src.id, stages, finalIntensity: beamFinal });
    }

    const combinedIntensity = new Array(hits.length + 1).fill(0);
    for (let k = 0; k < combinedIntensity.length; k++) {
      let sum = 0;
      for (let b = 0; b < beams.length; b++) sum += beams[b].stages[k].I;
      combinedIntensity[k] = sum;
    }

    return {
      x,
      y,
      hitIds: hits.map((f) => f.id),
      hitOrder: hits.map((f) => ({ id: f.id, z: f.z, axis: f.axis })),
      beams,
      combinedIntensity,
      finalIntensity: finalTotal,
      active: beams.length > 0,
    };
  }

  /**
   * 全画布最终强度（行优先，长度 W*H）。为渲染热路径做最小分配。
   * 不同光源只累加最终强度。
   */
  function computeFinalGrid(model) {
    const w = model.canvas[0] | 0;
    const h = model.canvas[1] | 0;
    const grid = new Array(w * h);
    const sources = model.sources || [];
    const films = model.films || [];

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const hits = hitFilms(model, x, y);
        let total = 0;
        for (let si = 0; si < sources.length; si++) {
          const src = sources[si];
          if (!sourceActive(src, x, y)) continue;
          let exr = Number(src.ex[0]);
          let exi = Number(src.ex[1]);
          let eyr = Number(src.ey[0]);
          let eyi = Number(src.ey[1]);
          for (let k = 0; k < hits.length; k++) {
            const f = hits[k];
            const theta = (Number(f.axis) * Math.PI) / 180;
            const c = Math.cos(theta);
            const s = Math.sin(theta);
            const pr = c * exr + s * eyr;
            const pi = c * exi + s * eyi;
            const qr = -s * exr + c * eyr;
            const qi = -s * exi + c * eyi;
            const ar = f.a[0], ai = f.a[1];
            const br = f.b[0], bi = f.b[1];
            const p1r = ar * pr - ai * pi;
            const p1i = ar * pi + ai * pr;
            const q1r = br * qr - bi * qi;
            const q1i = br * qi + bi * qr;
            const nexr = c * p1r - s * q1r;
            const nexi = c * p1i - s * q1i;
            const neyr = s * p1r + c * q1r;
            const neyi = s * p1i + c * q1i;
            exr = nexr; exi = nexi; eyr = neyr; eyi = neyi;
          }
          total += exr * exr + exi * exi + eyr * eyr + eyi * eyi;
        }
        grid[y * w + x] = total;
      }
    }
    return { width: w, height: h, finalIntensity: grid };
  }

  /** 全画布完整轨迹（测试/导出用；大图请用 computeFinalGrid + tracePixel）。 */
  function computeAllTraces(model) {
    const w = model.canvas[0] | 0;
    const h = model.canvas[1] | 0;
    const traces = new Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) traces[y * w + x] = tracePixel(model, x, y);
    }
    return { width: w, height: h, traces };
  }

  /** 全局传播顺序：所有片按 (z, id) 排序（片在像素上的命中序列是它的子序列）。 */
  function globalOrder(model) {
    return (model.films || [])
      .map((f, i) => ({ f, i }))
      .sort((a, b) => {
        if (a.f.z !== b.f.z) return a.f.z - b.f.z;
        if (a.f.id !== b.f.id) return a.f.id - b.f.id;
        return a.i - b.i;
      })
      .map((entry, rank) => ({ rank: rank + 1, index: entry.i, film: entry.f }));
  }

  return {
    VERSION: '1.0.0',
    LIMITS: { MAX_FILMS, MAX_WIDTH, MAX_HEIGHT, MAX_SOURCES },
    DEFAULT_FORMAT,
    validate,
    hitFilms,
    sourceActive,
    applyFilm,
    intensityOf,
    tracePixel,
    computeFinalGrid,
    computeAllTraces,
    globalOrder,
    boxContainsCenter,
  };
});
