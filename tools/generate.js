#!/usr/bin/env node
/*
 * 合成 Matroska 测试样例：覆盖四种 lacing、有符号相对时间、B 帧引用、
 * 8 轨/20 万帧压力，以及截断 VINT、非法 lacing、悬空引用、错位 Cues 等错误样例。
 * 用法: node tools/generate.js <outDir>
 */
'use strict';

const fs = require('fs');
const path = require('path');

const E = require('../src/ebml.js');

function idBytes(id) { return E.encodeId(id); }
function vint(value) { return E.encodeVintSize(value); }
function u(value, min) { return E.encodeUint(value, min); }
function i(value) { return E.encodeInt(value); }
function f64(value) { return E.encodeFloat64(value); }
function cat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const o = new Uint8Array(n); let p = 0;
  for (const x of parts) { o.set(x, p); p += x.length; }
  return o;
}
function el(id, payload) { return cat([idBytes(id), vint(payload.length), payload]); }

class Buffer {
  constructor() { this.parts = []; this.len = 0; }
  add(b) { this.parts.push(b); this.len += b.length; return this; }
  bytes() { return cat(this.parts); }
}

// 确定性伪随机载荷（便于重复生成与哈希比较）
function makePayload(size, seed) {
  const out = new Uint8Array(size);
  let x = seed >>> 0 || 0x9e3779b9;
  for (let i = 0; i < size; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

function blockPayload(trackNumber, relTicks, flags, frames, lacing) {
  const parts = [vint(trackNumber)];
  const ts = new Uint8Array(2);
  const r = relTicks < 0 ? relTicks + 65536 : relTicks;
  ts[0] = r >> 8; ts[1] = r & 0xff;
  parts.push(ts, new Uint8Array([flags]));
  const n = frames.length;
  if (lacing === 0 || n === 1) {
    parts.push(frames[0]);
  } else if (lacing === 1) {
    parts.push(new Uint8Array([n - 1]));
    for (let k = 0; k < n - 1; k++) {
      let s = frames[k].length;
      const enc = [];
      while (s >= 255) { enc.push(255); s -= 255; }
      enc.push(s);
      parts.push(new Uint8Array(enc));
    }
    for (const fr of frames) parts.push(fr);
  } else if (lacing === 2) {
    parts.push(new Uint8Array([n - 1]));
    for (const fr of frames) parts.push(fr);
  } else {
    parts.push(new Uint8Array([n - 1]));
    const sizes = frames.map((x) => x.length);
    parts.push(vint(sizes[0]));
    for (let k = 1; k <= n - 2; k++) {
      const delta = sizes[k] - sizes[k - 1];
      let w = 1;
      while (w < 8) {
        const bias = Math.pow(2, 7 * w - 1) - 1;
        const raw = delta + bias;
        if (raw >= 0 && raw < Math.pow(2, 7 * w)) break;
        w++;
      }
      const bias = Math.pow(2, 7 * w - 1) - 1;
      let raw = delta + bias;
      const enc = new Uint8Array(w);
      for (let j = w - 1; j >= 0; j--) { enc[j] = raw & 0xff; raw = Math.floor(raw / 256); }
      enc[0] |= Math.pow(2, 8 - w);
      parts.push(enc);
    }
    for (const fr of frames) parts.push(fr);
  }
  return cat(parts);
}

/**
 * 生成完整 MKV。
 * opts: { tracks, framesPerTrack, frameSize, lacingCycle, keyEvery, bframes,
 *         timestampScale, corrupt: {seekOffset, cueOffset, dangling, truncatedVint, badLacing} }
 */
function generate(opts) {
  const tracks = opts.tracks;
  const framesPerTrack = opts.framesPerTrack;
  const frameSize = opts.frameSize || 256;
  const keyEvery = opts.keyEvery || 10;
  const scale = opts.timestampScale || 1000000;
  const corrupt = opts.corrupt || {};

  // 每轨帧：pts tick = k * ddTicks
  const trackFrames = [];
  for (let ti = 0; ti < tracks; ti++) {
    const t = opts.trackDefs ? opts.trackDefs[ti] : {
      number: ti + 1, type: ti === 0 ? 1 : 2, defaultDurationNs: ti === 0 ? 40000000 : 20000000,
      codecDelayNs: ti === 0 ? 0 : 3120000, seekPreRollNs: ti === 0 ? 0 : 80000000,
      codecId: ti === 0 ? 'V_MPEG4/ISO/AVC' : 'A_OPUS',
    };
    const ddTicks = Math.max(1, Math.round(t.defaultDurationNs / scale));
    const list = [];
    for (let k = 0; k < framesPerTrack; k++) {
      const ptsTicks = k * ddTicks;
      const key = k % keyEvery === 0;
      let refs = [];
      if (t.type === 1 && !key && opts.bframes && k % keyEvery !== 1) {
        refs = [-ddTicks];
        if (k % 2 === 0 && k > 1) refs.push(-2 * ddTicks);
      }
      list.push({ k, ptsTicks, key, refs, payload: makePayload(frameSize + ((k * 37) % 128), ti * 1000 + k + 1) });
    }
    trackFrames.push({ track: t, frames: list, ddTicks });
  }

  // 按块分组：视频每块一帧；音频每块 lacingCycle 帧（1..8）
  const lacingCycle = opts.lacingCycle || 4;
  const blocks = [];
  let audioBlockSeq = 0;
  for (const tf of trackFrames) {
    let k = 0;
    while (k < tf.frames.length) {
      const per = tf.track.type === 2 ? lacingCycle : 1;
      const frameGroup = tf.frames.slice(k, k + per);
      const lacing = frameGroup.length === 1
        ? 0
        : (opts.lacingModes
          ? opts.lacingModes[(tf.track.type === 2 ? audioBlockSeq : Math.floor(k / per)) % opts.lacingModes.length]
          : 3);
      let finalFrames = frameGroup;
      let finalLacing = frameGroup.length === 1 ? 0 : (lacing === 0 ? 3 : lacing);
      if (finalLacing === 2) {
        // Fixed lacing 要求等长：统一裁到最短长度（仅测试样例）
        const minSize = Math.min(...frameGroup.map((f) => f.payload.length));
        finalFrames = frameGroup.map((f) => Object.assign({}, f, { payload: f.payload.slice(0, minSize) }));
      } else if (finalLacing === 2) {
        finalLacing = 3;
      }
      blocks.push({
        track: tf.track,
        frames: finalFrames,
        lacing: finalLacing,
        ddTicks: tf.ddTicks,
      });
      if (tf.track.type === 2) audioBlockSeq++;
      k += per;
    }
  }
  blocks.sort((a, b) => a.frames[0].ptsTicks - b.frames[0].ptsTicks || a.track.number - b.track.number);

  // 分簇：rel 超范围或跨度 > 5000
  const clusters = [];
  let cur = null;
  for (const b of blocks) {
    if (!cur || b.frames[0].ptsTicks - cur.base > 5000 ||
        b.frames[0].ptsTicks - cur.base > 32767 || b.frames[0].ptsTicks - cur.base < -32768) {
      cur = { base: b.frames[0].ptsTicks, blocks: [] };
      clusters.push(cur);
    }
    cur.blocks.push(b);
  }

  // 构建帧的最终 key/ref 显示
  for (const tf of trackFrames) {
    for (const f of tf.frames) {
      f.refTargets = f.refs.map((d) => tf.frames.find((x) => x.ptsTicks === f.ptsTicks + d));
      for (const r of f.refTargets) if (!r) throw new Error('bad ref target');
    }
  }

  // 先构建 Cluster 字节（不含 Cues/SeekHead）
  const clusterBytes = [];
  const clusterBlockOffsets = [];
  for (const c of clusters) {
    const parts = [el('e7', u(c.base, 1))];
    const offs = [];
    let off = parts[0].length;
    for (const b of c.blocks) {
      // 计算块元素字节
      let payload;
      const rel = b.frames[0].ptsTicks - c.base;
      const hasRefs = b.frames[0].refTargets && b.frames[0].refTargets.length > 0;
      if (b.lacing === 0 && !hasRefs) {
        const keyFlag = b.frames[0].key ? 0x80 : 0;
        payload = el('a3', blockPayload(b.track.number, rel, keyFlag, [b.frames[0].payload], 0));
      } else {
        payload = el('a0', cat([
          el('a1', blockPayload(b.track.number, rel, b.lacing << 1, b.frames.map((f) => f.payload), b.lacing)),
          el('9b', u(b.ddTicks * b.frames.length, 1)),
          ...(b.frames[0].refTargets || []).map((r) => el('fb', i(r.ptsTicks - b.frames[0].ptsTicks))),
        ]));
      }
      offs.push(off);
      parts.push(payload);
      off += payload.length;
    }
    const payload = cat(parts);
    const bytes = el('1f43b675', payload);
    clusterBytes.push(bytes);
    clusterBlockOffsets.push({ bytes, offsets: offs, cluster: c, payloadLen: payload.length });
  }

  // Cues 条目：每个关键块
  const cueList = [];
  for (const cb of clusterBlockOffsets) {
    cb.cluster.blocks.forEach((b, idx) => {
      if (b.frames[0].key && b.lacing === 0) {
        cueList.push({ ticks: b.frames[0].ptsTicks, track: b.track.number, cluster: cb, rel: cb.offsets[idx] });
      }
    });
  }

  // Info / Tracks
  const info = el('1549a966', cat([
    el('2ad7b1', u(scale, 1)),
    el('4d80', new TextEncoder().encode('mkv-lace-conformer-gen')),
    el('5741', new TextEncoder().encode('mkv-lace-conformer-gen')),
    el('4489', f64(trackFrames[0].frames.length * (trackFrames[0].frames[0] ? trackFrames[0].ddTicks : 1))),
  ]));
  const trackParts = [];
  for (const tf of trackFrames) {
    const t = tf.track;
    const children = [
      el('d7', u(t.number, 1)),
      el('73c5', u(1000 + t.number, 2)),
      el('83', u(t.type, 1)),
      el('86', new TextEncoder().encode(t.codecId)),
      el('23e383', u(t.defaultDurationNs, 4)),
    ];
    if (t.type === 2) {
      children.push(el('56aa', u(t.codecDelayNs, 1)));
      children.push(el('56bb', u(t.seekPreRollNs, 1)));
      children.push(el('e1', cat([el('b5', f64(48000)), el('9f', u(2, 1))])));
    } else {
      children.push(el('e0', cat([el('b0', u(0, 1)), el('ba', u(0, 1))])));
    }
    trackParts.push(el('ae', cat(children)));
  }
  const tracksEl = el('1654ae6b', cat(trackParts));

  // 迭代收敛 SeekHead/Cues
  let cuesBytes = new Uint8Array(0);
  let seekBytes = new Uint8Array(0);
  let layout = null;
  for (let iter = 0; iter < 16; iter++) {
    const infoPos = seekBytes.length;
    const tracksPos = infoPos + info.length;
    let pos = tracksPos + tracksEl.length;
    const clusterStarts = [];
    for (const cb of clusterBytes) { clusterStarts.push(pos); pos += cb.length; }
    const cuesPos = pos;
    const seekEntries = [
      { id: '1549a966', position: infoPos },
      { id: '1654ae6b', position: tracksPos },
      { id: '1c53bb6b', position: cuesPos },
    ];
    if (corrupt.seekOffset != null) seekEntries[0].position += corrupt.seekOffset;
    const seek = el('114d9b74', cat(seekEntries.map((e) => el('4dbb', cat([
      el('53ab', idBytes(e.id)), el('53ac', u(e.position, 1)),
    ])))));
    // Cues 使用当前 clusterStarts
    const cueParts = [];
    for (const q of cueList) {
      const clusterIdx = clusterBlockOffsets.indexOf(q.cluster);
      let clusterPos = clusterStarts[clusterIdx];
      if (corrupt.cueOffset != null) clusterPos += corrupt.cueOffset;
      cueParts.push(el('bb', cat([
        el('b3', u(q.ticks, 1)),
        el('b7', cat([
          el('f7', u(q.track, 1)),
          el('f1', u(clusterPos, 1)),
          el('f0', u(q.rel, 1)),
        ])),
      ])));
    }
    const cues = el('1c53bb6b', cat(cueParts));
    const converged = seek.length === seekBytes.length;
    seekBytes = seek;
    cuesBytes = cues;
    layout = { infoPos, tracksPos, clusterStarts, cuesPos, seekBytes, cuesBytes };
    if (converged) break;
  }

  const payload = cat([layout.seekBytes, info, tracksEl, ...clusterBytes, layout.cuesBytes]);

  // EBML 头
  const ebml = el('1a45dfa3', cat([
    el('4286', u(1, 1)), el('42f7', u(1, 1)), el('42f2', u(4, 1)), el('42f3', u(8, 1)),
    el('4282', new TextEncoder().encode('matroska')), el('4287', u(4, 1)), el('4285', u(2, 1)),
  ]));
  let segment = cat([ebml, idBytes('18538067'), vint(payload.length), payload]);

  // 错误注入（字节级）
  if (corrupt.truncatedVint != null) {
    // 把指定偏移处元素长度 VINT 的首字节改为 0x00（非法/截断）
    const off = corrupt.truncatedVint;
    segment[off] = 0x00;
  }
  if (corrupt.badLacing != null) {
    segment[corrupt.badLacing] = 0x02; // 把某块 flags 改为 fixed lacing 但长度不整除
  }
  if (corrupt.dangling != null) {
    // 将 ReferenceBlock 偏移处改为指向不存在的时间
    segment[corrupt.dangling] = 0x7f;
  }
  return { bytes: segment, layout, clusters, trackFrames };
}

function main() {
  const outDir = process.argv[2] || path.join(__dirname, '..', 'tests', 'generated');
  fs.mkdirSync(outDir, { recursive: true });
  const cases = [];

  // 小型：四种 lacing 循环 + B 帧引用
  {
    const g = generate({
      tracks: 2, framesPerTrack: 40, frameSize: 200, keyEvery: 10, bframes: true,
      lacingCycle: 4, lacingModes: [1, 2, 3, 0],
    });
    cases.push(['synth_lacing.mkv', g.bytes]);
  }

  // 长跨度：每簇只能容纳 5000 刻，跨度大
  {
    const g = generate({
      tracks: 2, framesPerTrack: 300, frameSize: 120, keyEvery: 20, bframes: true,
      lacingCycle: 2, timestampScale: 1000000,
    });
    cases.push(['synth_long_clusters.mkv', g.bytes]);
  }

  // 压力：8 轨、20 万帧、接近 128MiB
  if (process.argv.includes('--big')) {
    const g = generate({
      tracks: 8, framesPerTrack: 25000, frameSize: 320, keyEvery: 50, bframes: false,
      lacingCycle: 4,
    });
    cases.push(['stress_200k.mkv', g.bytes]);
    console.log('stress bytes', g.bytes.length, (g.bytes.length / 1048576).toFixed(1), 'MiB');
  }

  // 错误样例：错位 SeekHead
  {
    const g = generate({ tracks: 2, framesPerTrack: 20, frameSize: 100, corrupt: { seekOffset: 7 } });
    cases.push(['err_seek_shift.mkv', g.bytes]);
  }
  // 错误样例：悬空引用（生成含引用，再破坏）
  {
    // 找到第一个 ReferenceBlock 数据偏移：直接改写其值
    const base = generate({ tracks: 2, framesPerTrack: 20, frameSize: 100, bframes: true, keyEvery: 5 });
    const idx = findRefBlockOffset(base.bytes);
    if (idx >= 0) base.bytes[idx] = 0x7f;
    cases.push(['err_dangling_ref.mkv', base.bytes]);
  }

  for (const [name, bytes] of cases) {
    fs.writeFileSync(path.join(outDir, name), bytes);
    console.log(name, bytes.length);
  }
}

function findRefBlockOffset(bytes) {
  // 简单扫描：ReferenceBlock 元素 ID 0xFB + 长度 0x81，返回数据字节偏移
  for (let p = 0; p + 3 < bytes.length; p++) {
    if (bytes[p] === 0xfb && bytes[p + 1] === 0x81) return p + 2;
  }
  return -1;
}

if (require.main === module) main();

module.exports = { generate, makePayload };
