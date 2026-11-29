// Correctness tests for the pore lifecycle engine.
// Oracle: independent brute-force per-threshold flood fills with the same
// semantics, plus exhaustive frame-label checks across every level.
// Run: node --test tests/engine.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLifecycle, computeFrame, poreRegion, parsePGM, EXTERNAL } from '../src/engine.js';

// ---------------------------------------------------------------------------
// Brute-force reference implementation
// ---------------------------------------------------------------------------

function referenceLifecycle(gray, width, height, valid) {
  const n = width * height;
  const levels = [...new Set(gray.filter((_, i) => valid[i]))].sort((a, b) => a - b);
  // pore identity state carried between thresholds
  const alive = new Map(); // root-key -> pore id
  const pores = [null];
  const events = [];

  function flood(active) {
    const comp = new Int32Array(n).fill(-1);
    const ext = [];
    const members = [];
    let cid = 0;
    for (let start = 0; start < n; start++) {
      if (!active[start] || comp[start] !== -1) continue;
      const stack = [start];
      comp[start] = cid;
      const list = [];
      let touchesExternal = false;
      while (stack.length) {
        const id = stack.pop();
        list.push(id);
        const r = id % width, q = (id / width) | 0;
        if (q === 0 || q === height - 1 || r === 0 || r === width - 1) touchesExternal = true;
        const nbs = [];
        if (q > 0) nbs.push(id - width);
        if (r > 0) nbs.push(id - 1);
        if (r < width - 1) nbs.push(id + 1);
        if (q < height - 1) nbs.push(id + width);
        for (const nb of nbs) {
          if (!valid[nb]) { touchesExternal = true; continue; }
          if (active[nb] && comp[nb] === -1) { comp[nb] = cid; stack.push(nb); }
        }
      }
      ext.push(touchesExternal);
      members.push(list);
      cid++;
    }
    return { comp, ext, members, cid };
  }

  const active = new Uint8Array(n);
  let nextPore = 1;
  const prevPoresByComp = new Map(); // cid -> pore ids, rebuilt each level

  for (let li = 0; li < levels.length; li++) {
    const g = levels[li];
    for (let i = 0; i < n; i++) if (valid[i] && gray[i] === g) active[i] = 1;

    const { comp, ext, members, cid } = flood(active);

    // which old pore ids touch each new component
    const compOld = Array.from({ length: cid }, () => new Set());
    for (let i = 0; i < n; i++) {
      if (comp[i] === -1) continue;
      // old identity from previous level frame is tracked via cell->pid map
    }
    // Use the previous level's cell labels to gather old identities.
    if (li === 0) {
      // no old identities
    } else {
      for (let i = 0; i < n; i++) {
        const pid = prevCellPid[i];
        if (pid > 0) compOld[comp[i]].add(pid);
      }
    }

    // births: internal comps without old identity, ordered by min cell;
    // pore ids follow min-cell order within the level (spec numbering rule)
    const births = [];
    for (let c = 0; c < cid; c++) {
      if (!ext[c] && compOld[c].size === 0) {
        births.push({ c, min: Math.min(...members[c]) });
      }
    }
    births.sort((a, b) => a.min - b.min);
    for (const { c, min } of births) {
      const pid = nextPore++;
      pores.push({
        id: pid, birthLevel: g, birthLevelIndex: li, birthCell: min,
        deathLevel: null, deathLevelIndex: null, deathReason: null,
        absorbedBy: null, absorbedAtLevel: null, absorbedAtLevelIndex: null,
        peakArea: members[c].length,
      });
      compOld[c].add(pid);
      events.push({ type: 'birth', levelIndex: li, level: g, poreId: pid, cell: min, area: members[c].length });
    }

    const cellPid = new Int32Array(n);
    for (let c = 0; c < cid; c++) {
      const ids = [...compOld[c]];
      if (ids.length === 0) continue; // external only
      ids.sort((a, b) => {
        const pa = pores[a], pb = pores[b];
        if (pa.birthLevel !== pb.birthLevel) return pa.birthLevel - pb.birthLevel;
        return a - b;
      });
      const survivor = ids[0];
      if (ext[c]) {
        // reason: border if any member on image edge, else mask-gap
        let reason = 'mask-gap';
        for (const id of members[c]) {
          const r = id % width, q = (id / width) | 0;
          if (q === 0 || q === height - 1 || r === 0 || r === width - 1) { reason = 'border'; break; }
        }
        for (const pid of ids) {
          const p = pores[pid];
          p.deathLevel = g; p.deathLevelIndex = li; p.deathReason = reason;
          events.push({ type: 'death', levelIndex: li, level: g, poreId: pid, reason, area: members[c].length });
        }
        for (const id of members[c]) cellPid[id] = EXTERNAL;
      } else {
        for (const pid of ids.slice(1)) {
          const p = pores[pid];
          p.absorbedBy = survivor;
          p.absorbedAtLevel = g; p.absorbedAtLevelIndex = li;
          events.push({ type: 'absorb', levelIndex: li, level: g, poreId: pid, absorbedBy: survivor, area: members[c].length });
        }
        pores[survivor].peakArea = Math.max(pores[survivor].peakArea, members[c].length);
        for (const id of members[c]) cellPid[id] = survivor;
      }
    }
    var prevCellPid = cellPid;
  }

  return { pores, events, levels };
}

// ---------------------------------------------------------------------------
// Random grid generation
// ---------------------------------------------------------------------------

function makeGrid(w, h, distinctLevels, rng, { maskHoles = 0 } = {}) {
  const n = w * h;
  const palette = [];
  while (palette.length < distinctLevels) {
    const v = 1 + Math.floor(rng() * 60000);
    if (!palette.includes(v)) palette.push(v);
  }
  palette.sort((a, b) => a - b);
  const gray = new Uint16Array(n);
  for (let i = 0; i < n; i++) gray[i] = palette[Math.floor(rng() * distinctLevels)];
  const valid = new Uint8Array(n).fill(1);
  for (let k = 0; k < maskHoles; k++) {
    const x = 1 + Math.floor(rng() * (w - 2));
    const y = 1 + Math.floor(rng() * (h - 2));
    valid[y * w + x] = 0;
  }
  return { gray, valid };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizePore(p) {
  return {
    id: p.id,
    birth: p.birthLevel, birthIdx: p.birthLevelIndex, birthCell: p.birthCell,
    death: p.deathLevel, deathIdx: p.deathLevelIndex, reason: p.deathReason,
    absorbedBy: p.absorbedBy, absorbLevel: p.absorbedAtLevel, peakArea: p.peakArea,
  };
}

function assertLifecycleMatches(actual, expected) {
  assert.equal(actual.pores.length, expected.pores.length, 'pore count');
  for (let pid = 1; pid < expected.pores.length; pid++) {
    assert.deepEqual(normalizePore(actual.pores[pid]), normalizePore(expected.pores[pid]), `pore ${pid}`);
  }
  const sig = (ev) => `${ev.type}:${ev.levelIndex}:${ev.poreId ?? ''}:${ev.absorbedBy ?? ''}:${ev.reason ?? ''}`;
  // Event ordering within one level batch is not semantically significant;
  // compare per-level multisets.
  const group = (evs) => {
    const m = new Map();
    for (const ev of evs) {
      const key = ev.levelIndex;
      if (!m.has(key)) m.set(key, []);
      m.get(key).push(sig(ev));
    }
    for (const list of m.values()) list.sort();
    return m;
  };
  const a = group(actual.events);
  const b = group(expected.events);
  assert.deepEqual([...a.keys()], [...b.keys()], 'event level indices');
  for (const key of a.keys()) assert.deepEqual(a.get(key), b.get(key), `events at level ${key}`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('single pixel born then dies at border', () => {
  // 3x3, center pixel dark then everything floods
  const w = 3, h = 3, n = 9;
  const gray = new Uint16Array(n).fill(100);
  gray[4] = 10;
  const valid = new Uint8Array(n).fill(1);
  const model = buildLifecycle(gray, w, h, valid, { replayCellBudget: 1 });
  const ref = referenceLifecycle(gray, w, h, valid);
  assertLifecycleMatches(model, ref);
  const p = model.pores[1];
  assert.equal(p.birthLevel, 10);
  assert.equal(p.deathLevel, 100);
  assert.equal(p.deathReason, 'border');
});

test('two pores merge, survivor is earlier born', () => {
  const w = 7, h = 5, n = 35;
  const gray = new Uint16Array(n).fill(100);
  // two interior seeds at low levels; a bridge pixel at mid level
  const left = 1 * w + 2;   // row 1, col 2
  const right = 1 * w + 4;  // row 1, col 4
  const bridge = 1 * w + 3;
  gray[left] = 10;
  gray[right] = 20;
  gray[bridge] = 50;
  const valid = new Uint8Array(n).fill(1);
  const model = buildLifecycle(gray, w, h, valid, { replayCellBudget: 1 });
  const ref = referenceLifecycle(gray, w, h, valid);
  assertLifecycleMatches(model, ref);
  assert.equal(model.pores[1].absorbedBy, null);
  assert.equal(model.pores[2].absorbedBy, 1);
  assert.equal(model.pores[2].absorbedAtLevel, 50);
});

test('mask-gap death reason', () => {
  // interior pore born away from border and gap, then killed via a mask hole
  const w = 9, h = 9, n = 81;
  const gray = new Uint16Array(n).fill(100);
  const seed = 4 * w + 4;
  const bridge = 4 * w + 5;
  gray[seed] = 10;   // seed is interior, fully surrounded by high pixels
  gray[bridge] = 50; // growing into the mask-hole neighbor kills the pore
  const valid = new Uint8Array(n).fill(1);
  valid[4 * w + 6] = 0; // mask hole beyond the bridge, not adjacent to seed
  const model = buildLifecycle(gray, w, h, valid, { replayCellBudget: 1 });
  const ref = referenceLifecycle(gray, w, h, valid);
  assertLifecycleMatches(model, ref);
  const p = model.pores[1];
  assert.equal(p.deathReason, 'mask-gap');
  assert.equal(p.deathLevel, 50);
});

test('same-level births numbered by min row-major cell', () => {
  const w = 9, h = 9, n = 81;
  const gray = new Uint16Array(n).fill(100);
  const a = 2 * w + 6; // index 24
  const b = 4 * w + 2; // index 38
  gray[a] = 10;
  gray[b] = 10; // same level; a has the smaller row-major index
  const valid = new Uint8Array(n).fill(1);
  const model = buildLifecycle(gray, w, h, valid, { replayCellBudget: 1 });
  assert.equal(model.pores[1].birthCell, a);
  assert.equal(model.pores[2].birthCell, b);
});

test('random grids vs brute force oracle', () => {
  const rng = mulberry32(20261130);
  for (let trial = 0; trial < 40; trial++) {
    const w = 4 + Math.floor(rng() * 14);
    const h = 4 + Math.floor(rng() * 14);
    const levels = 2 + Math.floor(rng() * 6);
    const holes = rng() < 0.5 ? Math.floor(rng() * 4) : 0;
    const { gray, valid } = makeGrid(w, h, levels, rng, { maskHoles: holes });
    const model = buildLifecycle(gray, w, h, valid, { replayCellBudget: 50 });
    const ref = referenceLifecycle(gray, w, h, valid);
    assertLifecycleMatches(model, ref);
  }
});

test('frame labels match lifecycle state at every level', () => {
  const rng = mulberry32(777);
  for (let trial = 0; trial < 20; trial++) {
    const w = 5 + Math.floor(rng() * 12);
    const h = 5 + Math.floor(rng() * 12);
    const levels = 2 + Math.floor(rng() * 7);
    const holes = rng() < 0.5 ? Math.floor(rng() * 3) : 0;
    const { gray, valid } = makeGrid(w, h, levels, rng, { maskHoles: holes });
    const model = buildLifecycle(gray, w, h, valid, { replayCellBudget: 100 });

    // expected per-cell label per level, derived from pore records + flood
    const n = w * h;
    for (let li = 0; li < model.levels.length; li++) {
      const frame = computeFrame(model, li);
      // independent flood at this threshold
      const active = new Uint8Array(n);
      const t = model.levels[li];
      for (let i = 0; i < n; i++) active[i] = valid[i] && gray[i] <= t ? 1 : 0;
      const seen = new Uint8Array(n);
      for (let start = 0; start < n; start++) {
        if (!active[start] || seen[start]) continue;
        const stack = [start];
        seen[start] = 1;
        const list = [];
        let ext = false;
        while (stack.length) {
          const id = stack.pop();
          list.push(id);
          const r = id % w, q = (id / w) | 0;
          if (q === 0 || q === h - 1 || r === 0 || r === w - 1) ext = true;
          const nbs = [];
          if (q > 0) nbs.push(id - w);
          if (r > 0) nbs.push(id - 1);
          if (r < w - 1) nbs.push(id + 1);
          if (q < h - 1) nbs.push(id + w);
          for (const nb of nbs) {
            if (!valid[nb]) { ext = true; continue; }
            if (active[nb] && !seen[nb]) { seen[nb] = 1; stack.push(nb); }
          }
        }
        for (const id of list) {
          if (ext) assert.equal(frame.label[id], -1, `cell ${id} ext at li ${li}`);
          else assert.ok(frame.label[id] >= 1, `cell ${id} pore label at li ${li}`);
        }
        if (!ext) {
          const pid = frame.label[list[0]];
          for (const id of list) assert.equal(frame.label[id], pid, 'same component same pore');
          const pore = model.pores[pid];
          assert.ok(pore.birthLevelIndex <= li);
          const goneByDeath = pore.deathLevelIndex !== null && pore.deathLevelIndex <= li;
          const goneByAbsorb = pore.absorbedAtLevelIndex !== null && pore.absorbedAtLevelIndex <= li;
          assert.ok(!goneByDeath && !goneByAbsorb, 'labeled pore must be alive at this level');
        }
      }
      for (let i = 0; i < n; i++) {
        if (!active[i]) assert.equal(frame.label[i], 0, 'inactive cell unlabeled');
      }
    }
  }
});

test('poreRegion computes area and bbox', () => {
  const w = 5, h = 3, n = 15;
  const gray = new Uint16Array(n).fill(100);
  gray[7] = 10; gray[8] = 10;
  const valid = new Uint8Array(n).fill(1);
  const model = buildLifecycle(gray, w, h, valid);
  const frame = computeFrame(model, 0);
  const region = poreRegion(frame.label, 1, w, h);
  assert.deepEqual(region, { area: 2, minR: 1, minC: 2, maxR: 1, maxC: 3 });
});

test('dense and sparse checkpoints produce identical frames', () => {
  const rng = mulberry32(424242);
  const { gray, valid } = makeGrid(18, 14, 8, rng, { maskHoles: 3 });
  const dense = buildLifecycle(gray, 18, 14, valid, { replayCellBudget: 1 });
  const sparse = buildLifecycle(gray, 18, 14, valid, { replayCellBudget: 200 });
  for (let li = 0; li < dense.levels.length; li++) {
    const a = computeFrame(dense, li).label;
    const b = computeFrame(sparse, li).label;
    assert.deepEqual(Array.from(a), Array.from(b), `labels at li ${li}`);
  }
});

test('all-masked image yields no pores and empty frames', () => {
  const w = 6, h = 6, n = 36;
  const gray = new Uint16Array(n).fill(100);
  const valid = new Uint8Array(n); // every cell is a mask gap
  const model = buildLifecycle(gray, w, h, valid);
  assert.equal(model.levels.length, 0);
  assert.equal(model.pores.length, 1); // only the null slot
  const frame = computeFrame(model, -1);
  assert.equal(frame.activeCount, 0);
  assert.deepEqual(Array.from(frame.label), new Array(n).fill(0));
});

test('many pores merge in one batch; single earliest survivor', () => {
  // Four interior single-cell pores at distinct low levels, kept apart by
  // high-gray walls. Level-500 connector cells (which do not overwrite the
  // seeds) link all four in one batch well inside the image border.
  const w = 13, h = 13, n = 169;
  const gray = new Uint16Array(n).fill(9000);
  const seeds = [3 * w + 3, 3 * w + 9, 9 * w + 3, 9 * w + 9];
  seeds.forEach((s, i) => { gray[s] = 10 + i * 10; });
  // Horizontal connectors on rows 3 and 9, skipping the seed columns.
  for (let c = 4; c <= 8; c++) { gray[3 * w + c] = 500; gray[9 * w + c] = 500; }
  // Vertical connector down the middle column (6), rows 3..9.
  for (let r = 4; r <= 8; r++) { gray[r * w + 6] = 500; }
  // Tie the two seed columns into the middle column at both seed rows.
  gray[3 * w + 6] = 500; gray[9 * w + 6] = 500;
  const valid = new Uint8Array(n).fill(1);
  const model = buildLifecycle(gray, w, h, valid);
  const ref = referenceLifecycle(gray, w, h, valid);
  assertLifecycleMatches(model, ref);
  // the four seeds are born independently at their own levels
  assert.equal(model.pores.length - 1, 4);
  // exactly one survivor, the other three absorbed
  const absorbed = model.pores.slice(1).filter((p) => p.absorbedBy !== null);
  assert.equal(absorbed.length, 3);
  const survivors = new Set(absorbed.map((p) => p.absorbedBy));
  assert.equal(survivors.size, 1);
  assert.equal([...survivors][0], 1); // earliest-born pore wins
});

test('16-bit maxval near 65535 parses and builds', () => {
  // engine should handle the full gray range without level-bucket overflow
  const w = 4, h = 4, n = 16;
  const gray = new Uint16Array(n);
  for (let i = 0; i < n; i++) gray[i] = [0, 1, 32768, 65535][i % 4];
  const valid = new Uint8Array(n).fill(1);
  const model = buildLifecycle(gray, w, h, valid);
  assert.deepEqual(model.levels, [0, 1, 32768, 65535]);
  const frame = computeFrame(model, model.levels.length - 1);
  assert.ok(frame.activeCount === n);
});

test('parsePGM handles both 8-bit and 16-bit binary raster', () => {
  const enc = new TextEncoder();
  // 8-bit: 4x1, maxval 255
  const head8 = enc.encode('P5\n4 1\n255\n');
  const body8 = new Uint8Array([0, 16, 200, 255]);
  const buf8 = new Uint8Array(head8.length + body8.length);
  buf8.set(head8, 0); buf8.set(body8, head8.length);
  const p8 = parsePGM(buf8.buffer);
  assert.equal(p8.maxval, 255);
  assert.deepEqual(Array.from(p8.gray), [0, 16, 200, 255]);

  // 16-bit big-endian: 2x1, maxval 65535
  const head16 = enc.encode('P5\n2 1\n65535\n');
  const body16 = new Uint8Array([0x01, 0x00, 0xff, 0xff]); // 256, 65535
  const buf16 = new Uint8Array(head16.length + body16.length);
  buf16.set(head16, 0); buf16.set(body16, head16.length);
  const p16 = parsePGM(buf16.buffer);
  assert.deepEqual(Array.from(p16.gray), [256, 65535]);
});

test('parsePGM rejects non-P5 and oversized images', () => {
  const enc = new TextEncoder();
  assert.throws(() => parsePGM(enc.encode('P2\n1 1\n1\n0').buffer), /P5/);
  assert.throws(() => parsePGM(enc.encode('P5\n2049 1\n1\n').buffer), /2048/);
});
