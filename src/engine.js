// Pore lifecycle engine.
//
// Model: as threshold rises, valid cells whose gray value <= threshold enter
// the image in whole-level batches. Cells join by 4-connectivity. Anything
// outside the image rectangle or inside a mask hole is "external". A dark
// component not touching external is a pore.
//
// Identity decisions happen AFTER each whole level batch is unioned:
//   - birth: post-batch component with no surviving old identity and not
//            touching external; new ids within the level are ordered by the
//            component's smallest row-major cell.
//   - merge: several old pores become one component; earliest-born survives
//            (smaller id breaks ties), others are absorbed into it.
//   - death: every identity on an external-touching component dies at that
//            level, reason "border" or "mask-gap".
//
// DSU union order and tie rules are deterministic, so checkpoint replay
// reproduces identical root numbering. Checkpoints hold flat typed arrays
// only, keeping both snapshot cost and frame replay cheap.
//
// ES module, no DOM: shared by the web worker and Node tests.

export const EXTERNAL = -1; // frame label for exterior-connected dark regions

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function isWhitespace(b) {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0b || b === 0x0c;
}

function readHeader(bytes) {
  const tokens = [];
  let pos = 0;
  while (tokens.length < 4) {
    while (pos < bytes.length && isWhitespace(bytes[pos])) pos++;
    if (pos >= bytes.length) throw new Error('PGM 头部不完整');
    if (bytes[pos] === 0x23) {
      while (pos < bytes.length && bytes[pos] !== 0x0a && bytes[pos] !== 0x0d) pos++;
      continue;
    }
    const start = pos;
    while (pos < bytes.length && !isWhitespace(bytes[pos])) pos++;
    tokens.push(new TextDecoder().decode(bytes.subarray(start, pos)));
  }
  return { tokens, rasterStart: pos + 1 }; // exactly one whitespace ends header
}

// Parse binary PGM (P5), 8-bit or 16-bit big-endian, up to 2048x2048.
export function parsePGM(buffer) {
  const bytes = new Uint8Array(buffer);
  const { tokens, rasterStart } = readHeader(bytes);
  const [magic, wStr, hStr, maxStr] = tokens;
  if (magic !== 'P5') throw new Error(`仅支持二进制 PGM (P5)，收到 ${magic}`);
  const width = Number(wStr);
  const height = Number(hStr);
  const maxval = Number(maxStr);
  if (!(maxval >= 1 && maxval <= 65535)) throw new Error(`非法 maxval: ${maxval}`);
  if (width > 2048 || height > 2048) throw new Error(`尺寸 ${width}×${height} 超过 2048×2048`);
  const n = width * height;
  const gray = new Uint16Array(n);
  if (maxval < 256) {
    if (rasterStart + n > bytes.length) throw new Error('光栅数据不完整（8 位 PGM）');
    gray.set(bytes.subarray(rasterStart, rasterStart + n));
  } else {
    let p = rasterStart;
    for (let i = 0; i < n; i++, p += 2) {
      if (p + 1 >= bytes.length) throw new Error('光栅数据不完整（16 位 PGM）');
      gray[i] = (bytes[p] << 8) | bytes[p + 1];
    }
  }
  return { width, height, maxval, gray };
}

// Optional mask PGM, same dimensions; nonzero raster = valid cell.
export function parseMask(buffer, width, height) {
  const parsed = parsePGM(buffer);
  if (parsed.width !== width || parsed.height !== height) {
    throw new Error(`掩膜尺寸 ${parsed.width}×${parsed.height} 与图像 ${width}×${height} 不一致`);
  }
  const valid = new Uint8Array(width * height);
  for (let i = 0; i < valid.length; i++) valid[i] = parsed.gray[i] > 0 ? 1 : 0;
  return valid;
}

// ---------------------------------------------------------------------------
// Deterministic DSU primitives
// ---------------------------------------------------------------------------

// Deterministic union: the smaller root id always wins. Combined with the
// fixed activation/union order, replay reproduces identical root numbering,
// and replay needs no size array at all. external[] uses 0=internal,
// 1=border, 2=mask-gap; on merge border outranks mask-gap.
function linkRoot(parent, external, a, b) {
  let ra = a, rb = b;
  if (ra > rb) { const t = ra; ra = rb; rb = t; }
  parent[rb] = ra;
  if (external[rb] === 1 || external[ra] === 1) external[ra] = 1;
  else if (external[rb] === 2) external[ra] = 2;
  return ra;
}

function findRoot(parent, x) {
  let r = x;
  while (parent[r] !== r) r = parent[r];
  while (parent[x] !== x) {
    const nx = parent[x];
    parent[x] = r;
    x = nx;
  }
  return r;
}

// ---------------------------------------------------------------------------
// Lifecycle build
// ---------------------------------------------------------------------------

export function buildLifecycle(gray, width, height, valid, opts = {}) {
  const n = width * height;
  // Checkpoints bound the replay distance for a frame. A snapshot costs
  // 9 bytes/cell; the cap keeps total checkpoint memory bounded while the
  // cell budget keeps per-frame replay under the 500 ms requirement.
  const replayCellBudget = opts.replayCellBudget ?? 600_000;
  const maxCheckpoints = opts.maxCheckpoints ?? 16;

  // Distinct gray levels among valid cells (gray <= 65535, bucket directly).
  const present = new Uint8Array(65536);
  for (let i = 0; i < n; i++) if (valid[i]) present[gray[i]] = 1;
  const levels = [];
  for (let g = 0; g < 65536; g++) if (present[g]) levels.push(g);

  // Row-major cell lists per level.
  const levelCells = levels.map(() => []);
  const levelIndexOf = new Int16Array(65536).fill(-1);
  for (let k = 0; k < levels.length; k++) levelIndexOf[levels[k]] = k;
  for (let i = 0; i < n; i++) {
    if (valid[i]) levelCells[levelIndexOf[gray[i]]].push(i);
  }

  const parent = new Int32Array(n + 1).fill(-1);
  const size = new Int32Array(n + 1);
  // External state per DSU node: 0 = internal, 1 = touches image border,
  // 2 = touches external only through a mask gap. Border outranks mask-gap.
  // Cell nodes are 0..n-1; slot n is simply unused (no reserved root, so the
  // exterior can never collide with cell 0's node id).
  const external = new Uint8Array(n + 1);
  // Alive pore id on each root: -1 none, -2 external-only.
  const rootPore = new Int32Array(n + 1).fill(-1);

  // Pore records (id = array index; 0 unused).
  const pores = [null];
  const events = [];
  const logEvent = (ev) => events.push(ev);

  // Checkpoints snapshot replay state at level boundaries (flat arrays).
  // `size` is build-only (event areas) and is not stored; replay unions by
  // smaller root id, so 9 bytes/cell per snapshot: parent + external + pore.
  const checkpoints = [];
  const takeCheckpoint = (levelIndex) => ({
    levelIndex,
    parent: parent.slice(),
    external: external.slice(),
    rootPore: rootPore.slice(),
  });
  checkpoints.push(takeCheckpoint(-1));

  // Pore ids born at each level, in min-cell (= id) order for frame replay.
  const bornAtLevel = levels.map(() => []);
  let cellsSinceCheckpoint = 0;
  let checkpointCount = 0;

  for (let li = 0; li < levels.length; li++) {
    const g = levels[li];
    const cells = levelCells[li];
    // Per-root pore ids gathered during this batch's unions. A root carries
    // several only transiently; resolution below collapses them post-batch.
    const attached = new Map();

    // 1) activate the batch; detect direct external adjacency.
    for (const id of cells) {
      parent[id] = id;
      size[id] = 1;
      const r = id % width;
      const q = (id / width) | 0;
      if (q === 0 || q === height - 1 || r === 0 || r === width - 1) {
        external[id] = 1; // border
      }
      if ((r > 0 && !valid[id - 1]) || (r < width - 1 && !valid[id + 1]) ||
          (q > 0 && !valid[id - width]) || (q < height - 1 && !valid[id + width])) {
        if (external[id] !== 1) external[id] = 2; // mask-gap
      }
    }

    // 2) union the batch with every active 4-neighbor (batch + older cells).
    for (const id of cells) {
      const r = id % width;
      const q = (id / width) | 0;
      if (q > 0) join(id, id - width);
      if (r > 0) join(id, id - 1);
      if (r < width - 1) join(id, id + 1);
      if (q < height - 1) join(id, id + width);
    }

    function join(id, nb) {
      if (parent[nb] === -1) return;
      const ra = findRoot(parent, id);
      const rb = findRoot(parent, nb);
      if (ra === rb) return;
      const root = linkRoot(parent, external, ra, rb);
      const dead = root === ra ? rb : ra;
      size[root] += size[dead]; // component size tracked only for event areas
      // Gather pore identities from both sides; no decision until post-batch.
      const list = attached.get(root) ?? [];
      if (!attached.has(root)) attached.set(root, list);
      const pa = rootPore[root];
      const pb = rootPore[dead];
      if (pa >= 1 && !list.includes(pa)) list.push(pa);
      if (pb >= 1 && !list.includes(pb)) list.push(pb);
      rootPore[dead] = -1;
      if (attached.has(dead) && dead !== root) {
        for (const pid of attached.get(dead)) if (!list.includes(pid)) list.push(pid);
        attached.delete(dead);
      }
    }

    // 3) post-batch identity resolution over every root touched by the batch.
    const rootsSeen = new Set();
    for (const id of cells) rootsSeen.add(findRoot(parent, id));
    const roots = [...rootsSeen];

    const minCell = new Map();
    for (const root of roots) minCell.set(root, Number.MAX_SAFE_INTEGER);
    for (const id of cells) {
      const root = findRoot(parent, id);
      if (id < minCell.get(root)) minCell.set(root, id);
    }

    // Births: internal roots with no alive identity, ordered by min cell.
    const birthRoots = roots
      .filter((root) => !external[root])
      .filter((root) => {
        const hasOld = rootPore[root] >= 1 || (attached.get(root) ?? []).length > 0;
        return !hasOld;
      })
      .sort((a, b) => minCell.get(a) - minCell.get(b));
    for (const root of birthRoots) {
      const pid = pores.length;
      pores.push({
        id: pid,
        birthLevel: g,
        birthLevelIndex: li,
        birthCell: minCell.get(root),
        deathLevel: null,
        deathLevelIndex: null,
        deathReason: null,
        absorbedBy: null,
        absorbedAtLevel: null,
        absorbedAtLevelIndex: null,
        peakArea: size[root],
      });
      rootPore[root] = pid;
      bornAtLevel[li].push(pid);
      logEvent({ type: 'birth', levelIndex: li, level: g, poreId: pid, cell: minCell.get(root), area: size[root] });
    }

    // Collapse gathered identities: external -> all die; otherwise earliest wins.
    for (const root of roots) {
      const ids = attached.get(root);
      if (!ids || ids.length === 0) {
        // Singleton old root that merely grew: still evaluate external death.
        if (external[root] && rootPore[root] >= 1) {
          const reason = external[root] === 1 ? 'border' : 'mask-gap';
          const p = pores[rootPore[root]];
          p.deathLevel = g; p.deathLevelIndex = li; p.deathReason = reason;
          logEvent({ type: 'death', levelIndex: li, level: g, poreId: p.id, reason, area: size[root] });
          rootPore[root] = -2;
        } else if (!external[root] && rootPore[root] >= 1) {
          const sp = pores[rootPore[root]];
          if (size[root] > sp.peakArea) sp.peakArea = size[root];
        }
        continue;
      }
      ids.sort((a, b) => {
        const pa = pores[a], pb = pores[b];
        if (pa.birthLevel !== pb.birthLevel) return pa.birthLevel - pb.birthLevel;
        return a - b;
      });
      const survivor = ids[0];
      if (external[root]) {
        // External wins over merging: every attached identity dies here.
        const reason = external[root] === 1 ? 'border' : 'mask-gap';
        for (const pid of ids) {
          const p = pores[pid];
          p.deathLevel = g; p.deathLevelIndex = li; p.deathReason = reason;
          logEvent({ type: 'death', levelIndex: li, level: g, poreId: pid, reason, area: size[root] });
        }
        rootPore[root] = -2;
      } else {
        for (const pid of ids.slice(1)) {
          const p = pores[pid];
          p.absorbedBy = survivor;
          p.absorbedAtLevel = g;
          p.absorbedAtLevelIndex = li;
          logEvent({ type: 'absorb', levelIndex: li, level: g, poreId: pid, absorbedBy: survivor, area: size[root] });
        }
        rootPore[root] = survivor;
        const sp = pores[survivor];
        if (size[root] > sp.peakArea) sp.peakArea = size[root];
      }
    }
    attached.clear();

    // Adaptive checkpoint: snapshot once replay work since the previous one
    // exceeds the cell budget, up to maxCheckpoints. This bounds both frame
    // latency and total checkpoint memory.
    cellsSinceCheckpoint += cells.length;
    if (li < levels.length - 1 &&
        checkpointCount < maxCheckpoints &&
        cellsSinceCheckpoint >= replayCellBudget) {
      checkpoints.push(takeCheckpoint(li));
      checkpointCount++;
      cellsSinceCheckpoint = 0;
    }
    if (opts.onProgress && (li % 32 === 0 || li === levels.length - 1)) {
      opts.onProgress((li + 1) / levels.length);
    }
  }

  return {
    width, height, n,
    levels,
    levelCells,
    levelIndexOf,
    bornAtLevel,
    pores,
    events,
    checkpoints,
    gray,
    valid,
  };
}

// ---------------------------------------------------------------------------
// Threshold frame
// ---------------------------------------------------------------------------

// Lazily allocated, frame-reused scratch buffers. Keeping them on the model
// means repeated slider moves allocate nothing after the first frame.
function getFrameScratch(model) {
  const { n } = model;
  let s = model._frameScratch;
  if (!s) {
    s = model._frameScratch = {
      parent: new Int32Array(n + 1),
      external: new Uint8Array(n + 1),
      rootPore: new Int32Array(n + 1),
      mark: new Int32Array(n + 1).fill(-1),
      touched: new Int32Array(n),
      label: new Int32Array(n),
      stamp: 0,
    };
  }
  return s;
}

// Replay DSU state up to level index `upTo` (inclusive) from the nearest
// checkpoint and label every cell with its visible pore id.
// Returns { label: Int32Array (0 = inactive, -1 = exterior-connected dark
//           region, >=1 = pore id), activeCount, upTo }. The label buffer is
//           reused across calls; consume it before the next call.
export function computeFrame(model, upTo) {
  const { width, height, n, levels, levelCells, checkpoints, valid, pores, bornAtLevel } = model;
  const s = getFrameScratch(model);
  const { parent, external, rootPore, mark, touched, label } = s;

  let cpIdx = 0;
  while (cpIdx + 1 < checkpoints.length && checkpoints[cpIdx + 1].levelIndex <= upTo) cpIdx++;
  const cp = checkpoints[cpIdx];

  parent.set(cp.parent);
  external.set(cp.external);
  rootPore.set(cp.rootPore);
  if (s.stamp > 2_000_000_000) { mark.fill(-1); s.stamp = 0; }

  for (let li = cp.levelIndex + 1; li <= upTo; li++) {
    const cells = levelCells[li];
    const stamp = ++s.stamp;
    let touchedN = 0;

    // Activate the batch and detect direct external adjacency (inlined).
    for (let k = 0; k < cells.length; k++) {
      const id = cells[k];
      parent[id] = id;
      const r = id % width;
      const q = (id / width) | 0;
      if (q === 0 || q === height - 1 || r === 0 || r === width - 1) {
        external[id] = 1;
      }
      if ((r > 0 && !valid[id - 1]) || (r < width - 1 && !valid[id + 1]) ||
          (q > 0 && !valid[id - width]) || (q < height - 1 && !valid[id + width])) {
        if (external[id] !== 1) external[id] = 2;
      }
    }

    // Union with active 4-neighbors (inlined, no per-cell array allocation).
    for (let k = 0; k < cells.length; k++) {
      const id = cells[k];
      const r = id % width;
      const q = (id / width) | 0;
      if (q > 0) tryMerge(id, id - width);
      if (r > 0) tryMerge(id, id - 1);
      if (r < width - 1) tryMerge(id, id + 1);
      if (q < height - 1) tryMerge(id, id + width);
    }

    function tryMerge(id, nb) {
      if (parent[nb] === -1) return;
      const ra = findRoot(parent, id);
      const rb = findRoot(parent, nb);
      if (ra === rb) return;
      const root = linkRoot(parent, external, ra, rb);
      const dead = root === ra ? rb : ra;
      const pa = rootPore[root];
      const pb = rootPore[dead];
      if (pb >= 1) {
        if (pa < 1) rootPore[root] = pb;
        else {
          const poreA = pores[pa], poreB = pores[pb];
          const aFirst = poreA.birthLevel < poreB.birthLevel ||
            (poreA.birthLevel === poreB.birthLevel && pa < pb);
          rootPore[root] = aFirst ? pa : pb;
        }
      }
      rootPore[dead] = -1;
    }

    for (let k = 0; k < cells.length; k++) {
      const root = findRoot(parent, cells[k]);
      if (mark[root] !== stamp) { mark[root] = stamp; touched[touchedN++] = root; }
    }

    // Births in precomputed min-cell order; roots without any old identity.
    const born = bornAtLevel[li];
    let bi = 0;
    for (let t = 0; t < touchedN; t++) {
      const root = touched[t];
      if (!external[root] && rootPore[root] === -1) rootPore[root] = born[bi++];
    }
    // External roots lose every pore identity at this level.
    for (let t = 0; t < touchedN; t++) {
      const root = touched[t];
      if (external[root] && rootPore[root] >= 1) rootPore[root] = -2;
    }
  }

  let activeCount = 0;
  for (let i = 0; i < n; i++) {
    if (parent[i] === -1) { label[i] = 0; continue; } // inactive background
    activeCount++;
    const root = findRoot(parent, i);
    // -1 = dark region connected to exterior; >=1 = pore id. Label buffer is
    // reused across frames, so every cell must be written explicitly.
    label[i] = external[root] ? -1 : rootPore[root];
  }

  return { label, activeCount, upTo, width, height };
}

// Area and bounding box of one pore within a frame label image.
export function poreRegion(label, poreId, width, height) {
  let area = 0;
  let minR = height, minC = width, maxR = -1, maxC = -1;
  for (let i = 0; i < label.length; i++) {
    if (label[i] !== poreId) continue;
    area++;
    const r = (i / width) | 0;
    const c = i % width;
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (c < minC) minC = c;
    if (c > maxC) maxC = c;
  }
  return area === 0 ? null : { area, minR, minC, maxR, maxC };
}
