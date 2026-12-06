// 套底展开 + 多轨遮挡 + 短缺核算 + 拉片清单。
// 全程精确有理数（Fr/BigInt），仅在生成页面显示数据时转浮点。

import { Fr, maxFr, minFr } from './fraction.js';
import { FPS_KEYS, ConformError, parseTC, formatTC, fpsRateFr } from './timecode.js';

export const LIMITS = {
  maxTracks: 16,
  maxItems: 80000,   // 片段 + 转场总数上限
  maxDepth: 16,      // 嵌套深度上限
  maxAtoms: 5000000, // 展开后原子片段安全上限
};

// ---------- 图层顺序：轨道索引数组字典序，前缀短者更低 ----------
function layerCompare(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}
function layerEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// ---------- 有理数半开区间表操作（表内区间有序、互不重叠） ----------
function mergeIntervalList(list) {
  list.sort((p, q) => p[0].cmp(q[0]) || p[1].cmp(q[1]));
  const out = [];
  for (const [s, e] of list) {
    const last = out[out.length - 1];
    if (last && s.cmp(last[1]) <= 0) {
      if (e.cmp(last[1]) > 0) last[1] = e;
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

// [s, e) 减去有序不重叠区间表 occ，返回剩余半开区间数组
function subtractFr(s, e, occ) {
  const pieces = [];
  let lo = 0, hi = occ.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (occ[mid][1].cmp(s) > 0) hi = mid; else lo = mid + 1;
  }
  let cur = s;
  for (let i = lo; i < occ.length; i++) {
    const [os, oe] = occ[i];
    if (os.cmp(e) >= 0) break;
    if (os.cmp(cur) > 0) pieces.push([cur, minFr(os, e)]);
    if (oe.cmp(cur) > 0) cur = oe;
    if (cur.cmp(e) >= 0) break;
  }
  if (cur.cmp(e) < 0) pieces.push([cur, e]);
  return pieces;
}

// ---------- 主入口 ----------
// input: 套底 JSON 对象；opts: { handleFrames, gapMerge }（缺省取文件内默认值）
export function conform(input, opts = {}) {
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const errors = [];
  const err = (code, message, ids = []) => { errors.push({ code, message, ids }); };
  const fail = () => ({ ok: false, errors });

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    err('input', '输入不是有效的 JSON 对象');
    return fail();
  }

  const targetFps = input.target_fps;
  if (!FPS_KEYS.includes(targetFps)) {
    err('target_fps', `target_fps 非法: ${JSON.stringify(input.target_fps)}，须为 ${FPS_KEYS.join(' / ')}`);
  }

  const handleFrames = opts.handleFrames !== undefined ? opts.handleFrames : input.default_handle_frames;
  const gapMerge = opts.gapMerge !== undefined ? opts.gapMerge : input.default_gap_merge;
  if (!Number.isInteger(handleFrames) || handleFrames < 0) {
    err('param', `handle_frames 须为非负整数: ${JSON.stringify(handleFrames)}`);
  }
  if (!Number.isInteger(gapMerge) || gapMerge < 0) {
    err('param', `gap_merge 须为非负整数: ${JSON.stringify(gapMerge)}`);
  }

  const tryParseTC = (tc, fpsKey, ctxLabel, ids) => {
    try {
      return parseTC(tc, fpsKey, ctxLabel);
    } catch (e) {
      if (e instanceof ConformError) err('timecode', e.message, ids);
      else throw e;
      return null;
    }
  };

  // ---------- 原卷 ----------
  const reels = new Map();
  if (!Array.isArray(input.reels)) {
    err('reels', 'reels 缺失或不是数组');
  } else {
    for (const r of input.reels) {
      const rid = r && r.id;
      if (!r || typeof rid !== 'string' || !FPS_KEYS.includes(r.fps)) {
        err('reel', `原卷定义非法（id/fps）: ${JSON.stringify(rid)}`, typeof rid === 'string' ? [rid] : []);
        continue;
      }
      if (reels.has(rid)) { err('reel', `原卷 id 重复: ${rid}`, [rid]); continue; }
      const minF = tryParseTC(r.min_tc, r.fps, `原卷 ${rid} 的 min_tc`, [rid]);
      const maxF = tryParseTC(r.max_tc_exclusive, r.fps, `原卷 ${rid} 的 max_tc_exclusive`, [rid]);
      if (minF === null || maxF === null) continue;
      if (minF >= maxF) {
        err('reel_range', `原卷 ${rid} 区间非法: min_tc 须小于 max_tc_exclusive`, [rid]);
        continue;
      }
      reels.set(rid, { id: rid, fps: r.fps, minF, maxF });
    }
  }

  // ---------- 序列（第一遍：骨架与帧率） ----------
  const seqs = new Map();
  const seqObj = input.sequences;
  if (!seqObj || typeof seqObj !== 'object' || Array.isArray(seqObj)) {
    err('sequences', 'sequences 缺失或不是对象');
    return fail();
  }
  for (const [seqId, seq] of Object.entries(seqObj)) {
    if (!seq || typeof seq !== 'object' || !FPS_KEYS.includes(seq.fps) || !Array.isArray(seq.tracks)) {
      err('sequence', `序列 ${seqId} 定义非法（fps/tracks）`, [seqId]);
      continue;
    }
    if (seq.tracks.length > LIMITS.maxTracks) {
      err('sequence', `序列 ${seqId} 轨道数 ${seq.tracks.length} 超过上限 ${LIMITS.maxTracks}`, [seqId]);
      continue;
    }
    seqs.set(seqId, {
      id: seqId,
      fps: seq.fps,
      tracks: seq.tracks.map((t, i) => ({
        id: (t && typeof t.id === 'string') ? t.id : `T${i}`,
        clips: [],
        transitions: [],
        rawClips: (t && Array.isArray(t.clips)) ? t.clips : [],
        rawTransitions: (t && Array.isArray(t.transitions)) ? t.transitions : [],
      })),
    });
  }
  if (!seqs.has('main')) err('sequences', 'sequences 中缺少 "main" 序列');

  // ---------- 片段与转场（第二遍：解析时间码与速率） ----------
  let totalItems = 0;
  for (const [seqId, seq] of seqs) {
    for (const track of seq.tracks) {
      totalItems += track.rawClips.length + track.rawTransitions.length;
      const seenClip = new Set();
      for (const c of track.rawClips) {
        const cid = c && c.id;
        const ctx = (f) => `序列 ${seqId} 片段 ${cid} 的 ${f}`;
        const ids = typeof cid === 'string' ? [cid] : [];
        if (!c || typeof cid !== 'string' || (c.kind !== 'media' && c.kind !== 'nested') ||
            typeof c.ref_id !== 'string' || typeof c.has_alpha !== 'boolean' ||
            !Number.isInteger(c.speed_num) || c.speed_num === 0 ||
            !Number.isInteger(c.speed_den) || c.speed_den <= 0) {
          err('clip', `序列 ${seqId} 片段定义非法（id/kind/ref_id/has_alpha/speed）: ${JSON.stringify(cid)}`, ids);
          continue;
        }
        if (seenClip.has(cid)) { err('clip', `序列 ${seqId} 片段 id 重复: ${cid}`, [cid]); continue; }
        seenClip.add(cid);
        const recIn = tryParseTC(c.rec_in, seq.fps, ctx('rec_in'), ids);
        const recOut = tryParseTC(c.rec_out, seq.fps, ctx('rec_out'), ids);
        if (recIn === null || recOut === null) continue;
        if (recOut <= recIn) {
          err('clip_range', `序列 ${seqId} 片段 ${cid} 的 rec_out 须大于 rec_in`, [cid]);
          continue;
        }
        let clip = {
          id: cid, kind: c.kind, refId: c.ref_id,
          recIn: new Fr(recIn), recOut: new Fr(recOut),
          speedNum: BigInt(c.speed_num), speedDen: BigInt(c.speed_den),
          hasAlpha: c.has_alpha, rate: null, srcIn: null,
        };
        if (c.kind === 'media') {
          const reel = reels.get(c.ref_id);
          if (!reel) { err('clip_ref', `片段 ${cid} 引用的原卷不存在: ${c.ref_id}`, [cid, c.ref_id]); continue; }
          const srcIn = tryParseTC(c.src_in, reel.fps, ctx('src_in'), ids);
          if (srcIn === null) continue;
          clip.srcIn = new Fr(srcIn);
          clip.rate = new Fr(clip.speedNum, clip.speedDen)
            .mul(fpsRateFr(reel.fps)).div(fpsRateFr(seq.fps));
        } else {
          const sub = seqs.get(c.ref_id);
          if (!sub) { err('clip_ref', `片段 ${cid} 引用的子序列不存在: ${c.ref_id}`, [cid, c.ref_id]); continue; }
          const srcIn = tryParseTC(c.src_in, sub.fps, ctx('src_in'), ids);
          if (srcIn === null) continue;
          clip.srcIn = new Fr(srcIn);
          clip.rate = new Fr(clip.speedNum, clip.speedDen)
            .mul(fpsRateFr(sub.fps)).div(fpsRateFr(seq.fps));
        }
        track.clips.push(clip);
      }
      const seenTr = new Set();
      for (const tr of track.rawTransitions) {
        const tid = tr && tr.id;
        const ids = typeof tid === 'string' ? [tid] : [];
        if (!tr || typeof tid !== 'string' ||
            typeof tr.left_clip_id !== 'string' || typeof tr.right_clip_id !== 'string' ||
            (tr.kind !== 'dissolve' && tr.kind !== 'wipe') ||
            !Number.isInteger(tr.duration) || tr.duration <= 0 ||
            (tr.align !== 'start' && tr.align !== 'center' && tr.align !== 'end')) {
          err('transition', `序列 ${seqId} 转场定义非法: ${JSON.stringify(tid)}`, ids);
          continue;
        }
        if (seenTr.has(tid)) { err('transition', `序列 ${seqId} 转场 id 重复: ${tid}`, [tid]); continue; }
        seenTr.add(tid);
        track.transitions.push({
          id: tid, leftId: tr.left_clip_id, rightId: tr.right_clip_id,
          kind: tr.kind, duration: tr.duration, align: tr.align,
        });
      }
    }
  }
  if (totalItems > LIMITS.maxItems) {
    err('limit', `片段与转场总数 ${totalItems} 超过上限 ${LIMITS.maxItems}`);
  }

  // ---------- 转场延展与合法性 ----------
  for (const [seqId, seq] of seqs) {
    for (const track of seq.tracks) {
      const byId = new Map(track.clips.map((c) => [c.id, c]));
      const leftWinOf = new Map();  // 片段左端（作为 right clip）的转场窗
      const rightWinOf = new Map(); // 片段右端（作为 left clip）的转场窗
      for (const tr of track.transitions) {
        const left = byId.get(tr.leftId);
        const right = byId.get(tr.rightId);
        if (!left || !right) {
          err('transition_ref', `转场 ${tr.id} 引用的片段不存在于本轨: ${tr.leftId} / ${tr.rightId}`, [tr.id]);
          continue;
        }
        if (left.recOut.cmp(right.recIn) !== 0) {
          err('transition_adjacent',
            `转场 ${tr.id} 两侧片段不相邻（left.rec_out != right.rec_in）`, [tr.id, left.id, right.id]);
          continue;
        }
        const cut = left.recOut.n; // 整数帧
        const D = BigInt(tr.duration);
        let ws, we;
        if (tr.align === 'start') { ws = cut; we = cut + D; }
        else if (tr.align === 'end') { ws = cut - D; we = cut; }
        else { const half = D / 2n; ws = cut - half; we = cut + (D - half); }
        if (ws < left.recIn.n || we > right.recOut.n) {
          err('transition_range',
            `转场 ${tr.id} 窗口 [${ws}, ${we}) 越出两侧片段可延展范围`, [tr.id, left.id, right.id]);
          continue;
        }
        if (rightWinOf.has(left.id) || leftWinOf.has(right.id)) {
          err('transition_dup', `转场 ${tr.id} 与既有转场挂在同一片段同一端`, [tr.id, left.id, right.id]);
          continue;
        }
        const win = { s: new Fr(ws), e: new Fr(we), tid: tr.id };
        rightWinOf.set(left.id, win);
        leftWinOf.set(right.id, win);
      }
      for (const clip of track.clips) {
        const lw = leftWinOf.get(clip.id) || null;
        const rw = rightWinOf.get(clip.id) || null;
        if (lw && rw && lw.s.cmp(rw.e) < 0 && rw.s.cmp(lw.e) < 0) {
          err('transition_overlap',
            `片段 ${clip.id} 左右两端转场窗口重叠（转场 ${lw.tid} 与 ${rw.tid}）`,
            [clip.id, lw.tid, rw.tid]);
          continue;
        }
        clip.leftWin = lw;
        clip.rightWin = rw;
      }
    }
  }

  // ---------- 嵌套循环引用 / 深度 ----------
  {
    const visited = new Set();
    const dfs = (seqId, stack) => {
      const at = stack.indexOf(seqId);
      if (at !== -1) {
        const cyc = [...stack.slice(at), seqId];
        err('nest_cycle', `嵌套循环引用: ${cyc.join(' → ')}`, cyc);
        return;
      }
      if (stack.length >= LIMITS.maxDepth) {
        const path = [...stack, seqId];
        err('nest_depth', `嵌套深度超过 ${LIMITS.maxDepth}: ${path.join(' → ')}`, path);
        return;
      }
      if (visited.has(seqId)) return;
      visited.add(seqId);
      const seq = seqs.get(seqId);
      if (!seq) return;
      for (const track of seq.tracks) {
        for (const clip of track.clips) {
          if (clip.kind === 'nested') dfs(clip.refId, [...stack, seqId]);
        }
      }
    };
    if (seqs.has('main')) dfs('main', []);
  }

  if (errors.length) return fail();

  // ---------- 展开：序列 -> 原子片段（该序列自身时间线） ----------
  // atom: { tin, tout (Fr), A, B (Fr, 源帧 = A*t + B), reelId, path, layer, transparent }
  const expandCache = new Map();
  let atomCount = 0;
  let atomOverflow = false;

  const clipPieces = (clip) => {
    // 活跃区间经转场延展，并按转场窗切分；返回 [{tin, tout, transparent}]
    const aIn = clip.leftWin ? clip.leftWin.s : clip.recIn;
    const aOut = clip.rightWin ? clip.rightWin.e : clip.recOut;
    const bounds = [aIn, aOut];
    for (const w of [clip.leftWin, clip.rightWin]) {
      if (!w) continue;
      if (w.s.cmp(aIn) > 0 && w.s.cmp(aOut) < 0) bounds.push(w.s);
      if (w.e.cmp(aIn) > 0 && w.e.cmp(aOut) < 0) bounds.push(w.e);
    }
    bounds.sort((a, b) => a.cmp(b));
    const pieces = [];
    for (let i = 0; i + 1 < bounds.length; i++) {
      const s = bounds[i], e = bounds[i + 1];
      if (s.cmp(e) >= 0) continue;
      const mid = new Fr(s.n * e.d + e.n * s.d, s.d * e.d * 2n);
      let inWin = false;
      for (const w of [clip.leftWin, clip.rightWin]) {
        if (w && mid.cmp(w.s) >= 0 && mid.cmp(w.e) < 0) { inWin = true; break; }
      }
      pieces.push({ tin: s, tout: e, transparent: clip.hasAlpha || inWin });
    }
    return pieces;
  };

  const expandSeq = (seqId) => {
    if (expandCache.has(seqId)) return expandCache.get(seqId);
    const seq = seqs.get(seqId);
    const atoms = [];
    expandCache.set(seqId, atoms); // 先占位（循环引用已在前面拒收）
    seq.tracks.forEach((track, k) => {
      for (const clip of track.clips) {
        if (!clip.rate) continue; // 校验失败的片段已记录错误
        for (const piece of clipPieces(clip)) {
          if (clip.kind === 'media') {
            atoms.push({
              tin: piece.tin, tout: piece.tout,
              A: clip.rate, B: clip.srcIn.sub(clip.rate.mul(clip.recIn)),
              reelId: clip.refId, path: clip.id,
              layer: [k], transparent: piece.transparent,
            });
            atomCount++;
          } else {
            const childAtoms = expandSeq(clip.refId);
            const beta = clip.srcIn.sub(clip.rate.mul(clip.recIn)); // 子时间 = rate*t + beta
            for (const ca of childAtoms) {
              let t1, t2;
              if (clip.rate.sign() > 0) {
                t1 = ca.tin.sub(beta).div(clip.rate);
                t2 = ca.tout.sub(beta).div(clip.rate);
              } else {
                t1 = ca.tout.sub(beta).div(clip.rate);
                t2 = ca.tin.sub(beta).div(clip.rate);
              }
              const lo = maxFr(t1, piece.tin);
              const hi = minFr(t2, piece.tout);
              if (lo.cmp(hi) < 0) {
                atoms.push({
                  tin: lo, tout: hi,
                  A: ca.A.mul(clip.rate), B: ca.A.mul(beta).add(ca.B),
                  reelId: ca.reelId, path: `${clip.id}/${ca.path}`,
                  layer: [k, ...ca.layer],
                  transparent: piece.transparent || ca.transparent,
                });
                atomCount++;
                if (atomCount > LIMITS.maxAtoms && !atomOverflow) {
                  atomOverflow = true;
                  err('limit', `嵌套展开后原子片段数超过安全上限 ${LIMITS.maxAtoms}`);
                }
              }
            }
          }
        }
      }
    });
    return atoms;
  };

  const atoms = expandSeq('main');
  if (errors.length) return fail();

  // ---------- 多轨遮挡：上层不透明非转场区裁剪下层 ----------
  const sorted = [...atoms].sort((a, b) => layerCompare(b.layer, a.layer));
  let occluders = []; // 更高层不透明区间的有序并集
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && layerEqual(sorted[j].layer, sorted[i].layer)) j++;
    const groupNew = [];
    for (let g = i; g < j; g++) {
      const a = sorted[g];
      a.visible = subtractFr(a.tin, a.tout, occluders);
      if (!a.transparent) groupNew.push([a.tin, a.tout]);
    }
    if (groupNew.length) occluders = mergeIntervalList(occluders.concat(groupNew));
    i = j;
  }

  // ---------- 源帧折算、短缺核算、拉片区间 ----------
  // 同一展开实例（同路径、同源线性映射）的相邻可见段先合并为最大连续区间，
  // 再按 §3 对每个连续可见区间折算源帧覆盖。
  const H = BigInt(handleFrames);
  const gap = BigInt(gapMerge);
  const shortages = [];
  const pullsByReel = new Map();
  let fullyOccluded = 0;

  const runGroups = new Map(); // key -> { A, B, reelId, path, intervals }
  for (const a of atoms) {
    if (!a.visible || a.visible.length === 0) { fullyOccluded++; continue; }
    const key = `${a.path}|${a.A.n}/${a.A.d}|${a.B.n}/${a.B.d}`;
    a.runKey = key;
    let g = runGroups.get(key);
    if (!g) {
      g = { A: a.A, B: a.B, reelId: a.reelId, path: a.path, intervals: [] };
      runGroups.set(key, g);
    }
    for (const [s, e] of a.visible) g.intervals.push([s, e]);
  }

  for (const g of runGroups.values()) {
    const reel = reels.get(g.reelId);
    const handleSrc = new Fr(H, 1n).mul(g.A.abs()).ceil(); // ceil(H * |rate|)
    g.runs = [];
    for (const [x, y] of mergeIntervalList(g.intervals)) {
      const s1 = g.A.mul(x).add(g.B);
      const s2 = g.A.mul(y).add(g.B);
      const covIn = g.A.sign() > 0 ? s1.floor() : s2.floor();
      const covOut = g.A.sign() > 0 ? s2.ceil() : s1.ceil();
      const reqIn = covIn - handleSrc;
      const reqOut = covOut + handleSrc;
      const headShort = reel.minF > reqIn ? reel.minF - reqIn : 0n;
      const tailShort = reqOut > reel.maxF ? reqOut - reel.maxF : 0n;
      const run = { tin: x, tout: y, reqIn, reqOut, shortage: headShort > 0n || tailShort > 0n };
      g.runs.push(run);
      if (run.shortage) {
        shortages.push({
          clip_id: g.path,
          reel_id: g.reelId,
          head_short: Number(headShort),
          tail_short: Number(tailShort),
          req_in: Number(reqIn),
          req_out: Number(reqOut),
        });
      }
      const pIn = reel.minF > reqIn ? reel.minF : reqIn;
      const pOut = reel.maxF < reqOut ? reel.maxF : reqOut;
      if (pIn < pOut) {
        if (!pullsByReel.has(g.reelId)) pullsByReel.set(g.reelId, []);
        pullsByReel.get(g.reelId).push({ inF: pIn, outF: pOut, path: g.path });
      }
    }
  }

  // 把连续可见区间的核算结果回挂到各原子片段（页面提示用）
  for (const a of atoms) {
    if (!a.visible || a.visible.length === 0) continue;
    const g = runGroups.get(a.runKey);
    a.pieces = a.visible.map(([x, y]) => {
      const run = g.runs.find((r) => r.tin.cmp(x) <= 0 && r.tout.cmp(y) >= 0);
      return { tin: x, tout: y, reqIn: run.reqIn, reqOut: run.reqOut, shortage: run.shortage };
    });
  }

  // ---------- 拉片清单合并 ----------
  const pullList = [];
  for (const reelId of [...pullsByReel.keys()].sort()) {
    const reel = reels.get(reelId);
    const items = pullsByReel.get(reelId).sort((p, q) =>
      p.inF < q.inF ? -1 : p.inF > q.inF ? 1 : p.outF < q.outF ? -1 : p.outF > q.outF ? 1 : 0);
    let cur = null;
    const flush = () => {
      if (!cur) return;
      pullList.push({
        reel_id: reelId,
        in_frame: Number(cur.inF),
        out_frame: Number(cur.outF),
        in_tc: formatTC(cur.inF, reel.fps),
        out_tc: formatTC(cur.outF, reel.fps),
        source_clips: cur.clips,
      });
    };
    for (const it of items) {
      if (cur && it.inF <= cur.outF + gap) {
        if (it.outF > cur.outF) cur.outF = it.outF;
        if (!cur.clips.includes(it.path)) cur.clips.push(it.path);
      } else {
        flush();
        cur = { inF: it.inF, outF: it.outF, clips: [it.path] };
      }
    }
    flush();
  }

  // ---------- 页面显示数据（仅此步骤转浮点） ----------
  const mainSeq = seqs.get('main');
  let duration = 0;
  const displayItems = atoms.map((a) => {
    const tin = a.tin.toNumber();
    const tout = a.tout.toNumber();
    if (tout > duration) duration = tout;
    return {
      track: a.layer[0],
      tin, tout,
      transparent: a.transparent,
      reelId: a.reelId,
      path: a.path,
      visible: (a.pieces || []).map((p) => ({
        tin: p.tin.toNumber(),
        tout: p.tout.toNumber(),
        reqIn: Number(p.reqIn),
        reqOut: Number(p.reqOut),
        shortage: !!p.shortage,
      })),
    };
  });

  const t1 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  return {
    ok: true,
    errors: [],
    targetFps,
    handleFrames,
    gapMerge,
    shortages,
    pullList,
    display: {
      trackIds: mainSeq.tracks.map((t) => t.id),
      duration,
      items: displayItems,
    },
    stats: {
      atoms: atoms.length,
      fullyOccluded,
      shortageCount: shortages.length,
      pullCount: pullList.length,
      ms: Math.round((t1 - t0) * 10) / 10,
    },
  };
}
