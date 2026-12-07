/*
 * Opacity micro-triangle classification core.
 *
 * Exact integer geometry only: UV values from `uv256` are converted to units
 * of 1/262144 texel (SCALE = 2^18), which is exactly divisible by 256 and by
 * every midpoint denominator up to the maximum depth of 4.  No floats are
 * involved in any cell decision.
 *
 * Cell (i, j) is the half-open square [i, i+1) x [j, j+1) and the triangle is
 * closed, so the visited cells are exactly
 *     { (floor(x), floor(y)) : (x, y) in the closed triangle }.
 * A vertex or an edge therefore contributes its own cell, but a point on the
 * right/top boundary belongs to the neighbouring cell instead.
 *
 * Works in the browser (global `OpacityTree`) and in Node (CommonJS).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.OpacityTree = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Exact integer geometry.  Coordinates are scaled so that a texel is SCALE
  // units wide; UV input is multiplied by UV_TO_SCALED.  Because 2^MAX_DEPTH
  // divides UV_TO_SCALED, every vertex and every edge midpoint down to the
  // depth limit is an integer, and every intermediate stays below 2^53.
  const SCALE = 4096;              // 256 * 2^4 units per texel
  const UV_TO_SCALED = 16;         // 2^4; uv256 -> scaled units
  const MAX_FACES = 1024;
  const MAX_TEXELS = 256;
  const MAX_DEPTH = 4;
  const MAX_UV = 4096 * 256;

  class InputError extends Error {}

  function isInt(v) {
    return typeof v === 'number' && Number.isInteger(v);
  }

  function requireInt(value, what, lo, hi) {
    if (!isInt(value)) throw new InputError(`${what} 必须是整数`);
    if (lo !== undefined && value < lo) throw new InputError(`${what} 不能小于 ${lo}`);
    if (hi !== undefined && value > hi) throw new InputError(`${what} 不能大于 ${hi}`);
    return value;
  }

  function validate(doc) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new InputError('顶层必须是 JSON 对象');
    }
    const alpha = doc.alpha;
    if (!Array.isArray(alpha) || alpha.length === 0) {
      throw new InputError('alpha 必须是非空二维数组');
    }
    if (alpha.length > MAX_TEXELS) throw new InputError(`alpha 行数不能超过 ${MAX_TEXELS}`);
    let width = null;
    const rows = [];
    for (let j = 0; j < alpha.length; j++) {
      const row = alpha[j];
      if (!Array.isArray(row) || row.length === 0) {
        throw new InputError(`alpha 第 ${j} 行必须是非空数组`);
      }
      if (width === null) width = row.length;
      if (row.length !== width) throw new InputError('alpha 各行长度必须一致');
      if (row.length > MAX_TEXELS) throw new InputError(`alpha 列数不能超过 ${MAX_TEXELS}`);
      const clean = new Array(row.length);
      for (let i = 0; i < row.length; i++) {
        clean[i] = requireInt(row[i], `alpha[${j}][${i}]`, 0, 255);
      }
      rows.push(clean);
    }
    const height = rows.length;

    const threshold = requireInt(doc.threshold, 'threshold', 0, 255);
    const depth = requireInt(doc.depth, 'depth', 0, MAX_DEPTH);

    const triangles = doc.triangles;
    if (!Array.isArray(triangles) || triangles.length === 0) {
      throw new InputError('triangles 必须是非空数组');
    }
    if (triangles.length > MAX_FACES) throw new InputError(`triangles 不能超过 ${MAX_FACES} 个`);

    const faces = [];
    const seen = new Set();
    for (let index = 0; index < triangles.length; index++) {
      const tri = triangles[index];
      const where = `triangles[${index}]`;
      if (!tri || typeof tri !== 'object' || Array.isArray(tri)) {
        throw new InputError(`${where} 必须是对象`);
      }
      const id = requireInt(tri.id, `${where}.id`, 0);
      if (seen.has(id)) throw new InputError(`三角形 id ${id} 重复`);
      seen.add(id);
      const uv = tri.uv256;
      if (!Array.isArray(uv) || uv.length !== 3) {
        throw new InputError(`${where}.uv256 必须正好有 3 个顶点`);
      }
      const verts = [];
      for (let k = 0; k < 3; k++) {
        const p = uv[k];
        if (!Array.isArray(p) || p.length !== 2) {
          throw new InputError(`${where}.uv256[${k}] 必须是两个整数的数组`);
        }
        const x = requireInt(p[0], `${where}.uv256[${k}][0]`, -MAX_UV, MAX_UV);
        const y = requireInt(p[1], `${where}.uv256[${k}][1]`, -MAX_UV, MAX_UV);
        verts.push([x * UV_TO_SCALED, y * UV_TO_SCALED]);
      }
      const [a, b, c] = verts;
      const area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (area2 === 0) throw new InputError(`${where} 三角形退化（面积为零）`);
      const spanX = Math.max(a[0], b[0], c[0]) - Math.min(a[0], b[0], c[0]);
      const spanY = Math.max(a[1], b[1], c[1]) - Math.min(a[1], b[1], c[1]);
      if (spanX > width * SCALE || spanY > height * SCALE) {
        throw new InputError(
          `${where} 每轴跨度必须不超过该轴一个纹理周期` +
          `（跨度 ${spanX / SCALE} × ${spanY / SCALE} 纹素，周期 ${width} × ${height}）`
        );
      }
      faces.push({ id, verts });
    }
    return { alpha: rows, width, height, threshold, depth, faces };
  }

  function modelKey(model) {
    return `${model.width}x${model.height}:${model.threshold}:${model.depth}` +
      model.faces.map((f) => `|${f.id}:${f.verts.map((v) => v.join(',')).join(';')}`).join('');
  }

  /* ---- exact helpers ---------------------------------------------------- */

  // floor(a / b) for integers with b > 0; a may be negative or large.
  function floorDiv(a, b) {
    let q = Math.floor(a / b);
    let r = a - q * b;
    if (r < 0) { q -= 1; r += b; }
    else if (r >= b) { q += 1; r -= b; }
    return q;
  }

  function wrapIndex(value, size) {
    return ((value % size) + size) % size;
  }

  function texelAlpha(model, i, j) {
    const wi = wrapIndex(i, model.width);
    const wj = wrapIndex(j, model.height);
    return { wi, wj, alpha: model.alpha[wj][wi] };
  }

  /*
   * Visited cells of the closed triangle, column-major (i ascending, then j).
   *
   * For every cell column we collect the extremal points of the closed
   * triangle inside the closed strip [i, i+1]: the vertices whose x lies in
   * the strip and the intersections of the three edges with x = i and x = i+1.
   * Their y values bound the rows, and the top boundary row is dropped unless
   * the maximum y is actually attained with x < i+1 (half-open rule).
   */
  function triangleCells(a, b, c) {
    const cells = [];
    forEachCell(a, b, c, (i, j) => { cells.push({ i, j }); });
    return cells;
  }

  /*
   * Enumerate the visited half-open cells, calling `visit(i, j)` for each in
   * column-major order.  Returning `false` from `visit` stops the walk, which
   * classification uses to short-circuit as soon as a node is known mixed.
   */
  function forEachCell(a, b, c, visit) {
    const xMin = Math.min(a[0], b[0], c[0]);
    const xMax = Math.max(a[0], b[0], c[0]);
    const colFirst = floorDiv(xMin, SCALE);
    const colLast = floorDiv(xMax, SCALE);
    // Endpoints a,b,c laid out flat; the three edges are (a,b), (b,c), (c,a).
    const edges = [a[0], a[1], b[0], b[1], c[0], c[1]];
    const vx = [a[0], b[0], c[0]];
    const vy = [a[1], b[1], c[1]];
    // 3 vertices + up to 2 endpoints for each of up to 3 non-vertical edges.
    const ysFloor = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    const ysIntegral = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    const ysInside = [0, 0, 0, 0, 0, 0, 0, 0, 0];

    for (let i = colFirst; i <= colLast; i++) {
      const lo = i * SCALE;
      const hi = (i + 1) * SCALE;
      let k = 0;

      for (let t = 0; t < 3; t++) {
        if (vx[t] >= lo && vx[t] <= hi) {
          ysFloor[k] = floorDiv(vy[t], SCALE);
          ysIntegral[k] = vy[t] % SCALE === 0 ? 1 : 0;
          ysInside[k] = vx[t] < hi ? 1 : 0;
          k++;
        }
      }
      for (let e = 0; e < 3; e++) {
        // Vertices are flattened as vx[i], vy[i] at slots i, i+3, i+6 ...
        // Here `edges` holds a,b,c flattened as x,y pairs; edge k runs from
        // vertex k to vertex k+1.
        const px = edges[2 * e], py = edges[2 * e + 1];
        const nx = edges[2 * ((e + 1) % 3)];
        const ny = edges[2 * ((e + 1) % 3) + 1];
        const dx = nx - px;
        if (dx === 0) continue; // vertical: endpoints already counted
        const dy = ny - py;
        const edgeLo = Math.min(px, nx);
        const edgeHi = Math.max(px, nx);
        for (let which = 0; which < 2; which++) {
          // Slot capacity is 3 vertex candidates + 2 per non-vertical edge
          // (max 3 edges) = 9; the scratch arrays must hold that many.
          const m = which === 0 ? lo : hi;
          if (m < edgeLo || m > edgeHi) continue;
          // Exact intersection y = py + dy * (m - px) / dx, as numY / denY.
          // Its texel-row floor is floor(numY / (denY * SCALE)); integrality
          // is numY divisible by denY * SCALE.  Both exact integer tests.
          let numY = py * dx + dy * (m - px);
          let denY = dx;
          if (denY < 0) { numY = -numY; denY = -denY; }
          const scaledDen = denY * SCALE;
          ysFloor[k] = floorDiv(numY, scaledDen);
          ysIntegral[k] = numY % scaledDen === 0 ? 1 : 0;
          ysInside[k] = m < hi ? 1 : 0;
          k++;
        }
      }
      if (k === 0) continue;

      // The half-open column [i, i+1) must actually contain a point of the
      // triangle, not merely touch it along x = i + 1.
      let hasInside = false;
      for (let t = 0; t < k; t++) if (ysInside[t]) { hasInside = true; break; }
      if (!hasInside) continue;

      let rowFirst = ysFloor[0];
      let maxFloor = ysFloor[0];
      let maxIntegral = ysIntegral[0];
      let attainedInside = ysIntegral[0] && ysInside[0];
      for (let t = 1; t < k; t++) {
        const row = ysFloor[t];
        if (row < rowFirst) rowFirst = row;
        if (row > maxFloor) {
          maxFloor = row;
          maxIntegral = ysIntegral[t];
          attainedInside = ysIntegral[t] && ysInside[t];
        } else if (row === maxFloor) {
          if (!ysIntegral[t]) maxIntegral = 0;
          if (ysIntegral[t] && ysInside[t]) attainedInside = true;
        }
      }
      let rowLast = maxFloor;
      if (maxIntegral) {
        // The maximum y is exactly an integer: half-open top/right rule.
        rowLast = attainedInside ? maxFloor : maxFloor - 1;
      }
      for (let j = rowFirst; j <= rowLast; j++) {
        if (visit(i, j) === false) return;
      }
    }
  }

  /* ---- classification ---------------------------------------------------- */

  function classifyCells(cells, model) {
    let transparent = 0;
    let opaque = 0;
    for (const { i, j } of cells) {
      const t = texelAlpha(model, i, j);
      if (t.alpha >= model.threshold) opaque++;
      else transparent++;
    }
    const kind = opaque === 0 ? 'T' : transparent === 0 ? 'O' : 'M';
    return { kind, transparent, opaque };
  }

  /*
   * Decide a node's kind without building the cell list.  The walk stops as
   * soon as a transparent and an opaque cell have both been seen, because the
   * node is then mixed for certain.  Pure leaves get exact counts for free;
   * mixed nodes keep none (`nodeCounts` fills them in on demand for display).
   */
  function nodeKind(model, a, b, c) {
    let transparent = 0;
    let opaque = 0;
    let cellCount = 0;
    const threshold = model.threshold;
    const width = model.width;
    const height = model.height;
    const alpha = model.alpha;
    let mixed = false;
    forEachCell(a, b, c, (i, j) => {
      cellCount++;
      const value = alpha[wrapIndex(j, height)][wrapIndex(i, width)];
      if (value >= threshold) opaque++;
      else transparent++;
      if (transparent && opaque) {
        mixed = true;
        return false;
      }
    });
    if (mixed) return { kind: 'M', transparent: null, opaque: null, cellCount: null };
    const kind = opaque ? 'O' : 'T';
    return { kind, transparent, opaque, cellCount };
  }

  /*
   * Exact per-node counts, computed lazily for the nodes the UI actually
   * shows and memoised on the node object.
   */
  function nodeCounts(model, node) {
    if (node.transparent !== null) {
      return { transparent: node.transparent, opaque: node.opaque, cellCount: node.cellCount };
    }
    let transparent = 0;
    let opaque = 0;
    let cellCount = 0;
    const threshold = model.threshold;
    const width = model.width;
    const height = model.height;
    const alpha = model.alpha;
    const [a, b, c] = node.verts;
    forEachCell(a, b, c, (i, j) => {
      cellCount++;
      if (alpha[wrapIndex(j, height)][wrapIndex(i, width)] >= threshold) opaque++;
      else transparent++;
    });
    node.transparent = transparent;
    node.opaque = opaque;
    node.cellCount = cellCount;
    return { transparent, opaque, cellCount };
  }

  function midpoint(p, q) {
    return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  }

  /*
   * Build the classification tree for one triangle.
   *
   * Mixed nodes are split at the edge midpoints in the conventional child
   * order (a,ab,ca), (ab,b,bc), (ca,bc,c), (ab,bc,ca); at the depth limit a
   * mixed node stays 'U'.  Only counts are stored per node; the cell list is
   * generated on demand (`nodeCells`) for whichever node the UI is showing,
   * which keeps a full rebuild at the same cost as exporting.
   */
  function buildTree(model, verts, depth) {
    const [a, b, c] = verts;
    const state = nodeKind(model, a, b, c);
    const node = {
      depth,
      verts,
      kind: state.kind,
      transparent: state.transparent,
      opaque: state.opaque,
      cellCount: state.cellCount,
      children: null,
    };
    if (node.kind === 'T' || node.kind === 'O') return node;
    if (depth >= model.depth) {
      node.kind = 'U';
      return node;
    }
    const ab = midpoint(a, b);
    const bc = midpoint(b, c);
    const ca = midpoint(c, a);
    node.children = [
      buildTree(model, [a, ab, ca], depth + 1),
      buildTree(model, [ab, b, bc], depth + 1),
      buildTree(model, [ca, bc, c], depth + 1),
      buildTree(model, [ab, bc, ca], depth + 1),
    ];
    return node;
  }

  function treeValue(node) {
    if (node.kind === 'T' || node.kind === 'O' || node.kind === 'U') return node.kind;
    return node.children.map(treeValue);
  }

  // Rebuilds are triggered by the threshold slider, which can fire many times
  // for what ends up being the same model; memoise the last tree per face.
  const treeCache = new Map();
  const TREE_CACHE_LIMIT = 64;

  function buildFaceTree(model, face) {
    const key = `${modelKey(model)}|${face.id}`;
    const hit = treeCache.get(key);
    if (hit) return hit;
    const tree = buildTree(model, face.verts, 0);
    if (treeCache.size >= TREE_CACHE_LIMIT) treeCache.clear();
    treeCache.set(key, tree);
    return tree;
  }

  function treeValueFor(model, face) {
    return treeValue(buildTree(model, face.verts, 0));
  }

  function exportDocument(model) {
    const faces = model.faces.map((face) => ({
      id: face.id,
      tree: treeValueFor(model, face),
    }));
    return { threshold: model.threshold, depth: model.depth, faces };
  }

  function cellRows(model, node) {
    return triangleCells(node.verts[0], node.verts[1], node.verts[2]).map(({ i, j }) => {
      const t = texelAlpha(model, i, j);
      return { i, j, wi: t.wi, wj: t.wj, alpha: t.alpha, opaque: t.alpha >= model.threshold };
    });
  }

  return {
    SCALE,
    MAX_DEPTH,
    MAX_FACES,
    MAX_TEXELS,
    InputError,
    validate,
    floorDiv,
    wrapIndex,
    texelAlpha,
    triangleCells,
    forEachCell,
    midpoint,
    classifyCells,
    nodeKind,
    nodeCounts,
    buildTree,
    buildFaceTree,
    treeValueFor,
    treeValue,
    exportDocument,
    cellRows,
  };
});
