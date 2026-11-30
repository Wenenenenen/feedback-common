/*
 * 无损裁切与重打包：预卷回溯、引用闭包、基准平移、DiscardPadding 调整、
 * 四种 lacing 写出、分簇、Segment 相对 SeekHead/Cues 迭代收敛。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./ebml.js'), require('./matroska.js'));
  } else {
    root.MkvExport = factory(root.EBML, root.Matroska);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (EBML, Matroska) {
  'use strict';

  const {
    encodeVintSize, vintSize, encodeId, encodeUint, encodeInt, encodeFloat64,
    readElementHeader, toHex,
  } = EBML;
  const { ID, MkvParseError } = Matroska;

  const MAX_CLUSTER_SPAN_TICKS = 5000;
  const INT16_MIN = -32768;
  const INT16_MAX = 32767;

  class ExportError extends Error {
    constructor(errors, message) {
      const list = errors || [];
      super(message || (list[0] ? list[0].message : '裁切失败'));
      this.name = 'ExportError';
      this.errors = list;
      this.code = list[0] ? list[0].code : 'EXPORT_ERROR';
      this.byteOffset = list[0] ? list[0].byteOffset : 0;
      this.elementId = list[0] ? list[0].elementId : null;
    }
    toJSON() { return { code: this.code, byteOffset: this.byteOffset, elementId: this.elementId, message: this.message, errors: this.errors }; }
  }

  function fail(code, byteOffset, elementId, message) {
    return { code, byteOffset, elementId: elementId == null ? null : elementId, message };
  }

  class ByteWriter {
    constructor(capacity) {
      this.buffer = new Uint8Array(capacity || 1 << 16);
      this.length = 0;
    }
    ensure(extra) {
      const need = this.length + extra;
      if (need <= this.buffer.length) return;
      let cap = this.buffer.length * 2;
      while (cap < need) cap *= 2;
      const next = new Uint8Array(cap);
      next.set(this.buffer.subarray(0, this.length));
      this.buffer = next;
    }
    bytes(arr) {
      this.ensure(arr.length);
      this.buffer.set(arr, this.length);
      this.length += arr.length;
    }
    raw(src, start, end) {
      this.ensure(end - start);
      this.buffer.set(src.subarray(start, end), this.length);
      this.length += end - start;
    }
    byte(b) {
      this.ensure(1);
      this.buffer[this.length++] = b & 0xff;
    }
    uint(value, minLen) { this.bytes(encodeUint(value, minLen)); }
    int(value) { this.bytes(encodeInt(value)); }
    float64(v) { this.bytes(encodeFloat64(v)); }
    element(id, payloadBytes) {
      this.bytes(encodeId(id));
      this.bytes(encodeVintSize(payloadBytes.length));
      this.bytes(payloadBytes);
    }
    toUint8() { return this.buffer.slice(0, this.length); }
    view() { return this.buffer.subarray(0, this.length); }
  }

  function uintBytes(value, minLen) { return encodeUint(value, minLen); }
  function signedBytes(value) { return encodeInt(value); }
  function elementBytes(id, payload) {
    const idB = encodeId(id);
    const sizeB = encodeVintSize(payload.length);
    const out = new Uint8Array(idB.length + sizeB.length + payload.length);
    out.set(idB, 0);
    out.set(sizeB, idB.length);
    out.set(payload, idB.length + sizeB.length);
    return out;
  }

  function concat(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) { out.set(p, pos); pos += p.length; }
    return out;
  }

  /** 将帧按 lacing 类型编码为 Block 载荷（不含元素头）。 */
  function encodeBlockPayload(trackNumber, relTicks, flags, lacing, frameList) {
    const parts = [];
    const trackVint = encodeVintSize(trackNumber);
    parts.push(trackVint);
    const ts = new Uint8Array(2);
    const v = relTicks < 0 ? relTicks + 65536 : relTicks;
    ts[0] = (v >> 8) & 0xff;
    ts[1] = v & 0xff;
    parts.push(ts);
    const flagsByte = new Uint8Array([flags & 0xff]);
    parts.push(flagsByte);
    const n = frameList.length;
    if (lacing === 0 || n === 1) {
      parts.push(frameList[0].bytes);
    } else if (lacing === 1) {
      // Xiph
      parts.push(new Uint8Array([n - 1]));
      for (let i = 0; i < n - 1; i++) {
        let size = frameList[i].bytes.length;
        const enc = [];
        while (size >= 255) { enc.push(255); size -= 255; }
        enc.push(size);
        parts.push(new Uint8Array(enc));
      }
      for (const f of frameList) parts.push(f.bytes);
    } else if (lacing === 2) {
      // Fixed
      const first = frameList[0].bytes.length;
      for (const f of frameList) {
        if (f.bytes.length !== first) throw new Error('Fixed lacing 帧长不一致');
      }
      parts.push(new Uint8Array([n - 1]));
      for (const f of frameList) parts.push(f.bytes);
    } else {
      // EBML
      parts.push(new Uint8Array([n - 1]));
      const sizes = frameList.map((f) => f.bytes.length);
      parts.push(encodeVintSize(sizes[0]));
      for (let i = 1; i <= n - 2; i++) {
        const delta = sizes[i] - sizes[i - 1];
        const width = Math.max(1, Math.ceil((32 - Math.clz32(Math.abs(delta) + 1)) / 7));
        let w = 1;
        while (w < 8) {
          const bias = Math.pow(2, 7 * w - 1) - 1;
          const raw = delta + bias;
          if (raw >= 0 && raw < Math.pow(2, 7 * w)) break;
          w++;
        }
        const bias = Math.pow(2, 7 * w - 1) - 1;
        const raw = delta + bias;
        if (raw < 0 || raw >= Math.pow(2, 7 * w)) throw new Error('EBML lacing 差值无法编码');
        const enc = new Uint8Array(w);
        let x = raw;
        for (let j = w - 1; j >= 0; j--) { enc[j] = x & 0xff; x = Math.floor(x / 256); }
        enc[0] |= Math.pow(2, 8 - w);
        parts.push(enc);
      }
      for (const f of frameList) parts.push(f.bytes);
    }
    return concat(parts);
  }

  function ddTicks(track, scale) {
    const unit = scale || 1000000;
    return track.defaultDurationNs > 0 ? Math.round(track.defaultDurationNs / unit) : 0;
  }

  /**
   * 计算裁切计划。
   * options: { selectedTracks:[numbers], t0Ns, t1Ns, repack:{mode, framesPerBlock} }
   */
  function planCut(doc, options) {
    const errors = [];
    const scale = doc.timestampScale;
    const t0 = options.t0Ns;
    const t1 = options.t1Ns;
    if (!(t0 >= 0)) errors.push(fail('INVALID_RANGE', 0, null, 't0 必须 >= 0'));
    if (!(t1 > t0)) errors.push(fail('INVALID_RANGE', 0, null, '必须满足 t0 < t1'));
    if (t1 > Number.MAX_SAFE_INTEGER) errors.push(fail('INVALID_RANGE', 0, null, 't1 超出安全范围'));
    const selected = options.selectedTracks && options.selectedTracks.length
      ? options.selectedTracks.slice()
      : doc.tracks.map((t) => t.number);
    for (const n of selected) {
      if (!doc.trackMap.has(n)) errors.push(fail('UNKNOWN_TRACK', 0, null, '勾选了不存在的轨道 ' + n));
    }
    if (errors.length) throw new ExportError(errors);

    const repackMode = (options.repack && options.repack.mode) || 'none';
    const framesPerBlock = Math.max(1, Math.min(8, (options.repack && options.repack.framesPerBlock) || 1));
    if (!['none', 'xiph', 'fixed', 'ebml'].includes(repackMode)) {
      throw new ExportError([fail('INVALID_REPACK', 0, null, '未知音频重打包模式 ' + repackMode)]);
    }
    if (repackMode !== 'none' && (framesPerBlock < 1 || framesPerBlock > 8)) {
      throw new ExportError([fail('INVALID_REPACK', 0, null, '每块帧数必须在 1..8')]);
    }

    const trackPlans = [];
    let baseTick = Infinity;

    for (const number of selected) {
      const track = doc.trackMap.get(number);
      if (!track.frames.length) {
        errors.push(fail('EMPTY_TRACK', track.offset, null, '轨道 ' + number + ' 没有任何帧'));
        continue;
      }
      // 预卷回溯：pts <= t0 - SeekPreRoll 的最近关键帧
      const targetNs = t0 - track.seekPreRollNs;
      let keyframe = null;
      for (const f of track.keyframes) {
        if (f.ptsNs <= targetNs) keyframe = f;
        else break;
      }
      if (!keyframe) keyframe = track.keyframes.length ? track.keyframes[0] : null;
      if (!keyframe) {
        errors.push(fail('NO_KEYFRAME', track.offset, null, '轨道 ' + number + ' 没有关键帧，无法裁切'));
        continue;
      }
      const retained = new Map();
      for (const f of track.frames) {
        if (f.ptsNs >= keyframe.ptsNs && f.ptsNs < t1) retained.set(f, true);
      }
      // 引用闭包
      let changed = true;
      while (changed) {
        changed = false;
        for (const f of Array.from(retained.keys())) {
          const block = f.block;
          if (!block.referenceBlocks || block.referenceBlocks.length === 0) continue;
          for (const ref of block.referenceBlocks) {
            const target = ref.targetFrame;
            if (!target) {
              errors.push(fail('DANGLING_REFERENCE', ref.offset, ID.REFERENCEBLOCK,
                '轨道 ' + number + ' 的 ReferenceBlock 指向的帧不存在'));
              continue;
            }
            if (!retained.has(target)) { retained.set(target, true); changed = true; }
          }
        }
      }
      const frameList = Array.from(retained.keys());
      frameList.sort((a, b) => a.ptsNs - b.ptsNs || a.block.ordinal - b.block.ordinal || a.index - b.index);
      for (const f of frameList) if (f.ticks < baseTick) baseTick = f.ticks;
      trackPlans.push({
        track,
        number,
        keyframe,
        retainedFrames: frameList,
        retainedSet: retained,
        isAudio: track.type === 2,
      });
    }

    if (errors.length) throw new ExportError(errors);
    if (baseTick === Infinity) throw new ExportError([fail('EMPTY_SELECTION', 0, null, '没有可导出的帧')]);

    // 基准平移后的时间信息
    for (const tp of trackPlans) {
      for (const f of tp.retainedFrames) {
        f.outTicks = f.ticks - baseTick;
        f.outPtsNs = f.outTicks * scale + f.index * tp.track.defaultDurationNs;
      }
    }

    // DiscardPadding：音频轨最末保留帧跨过 t1 时调整
    for (const tp of trackPlans) {
      if (!tp.isAudio) continue;
      const dd = tp.track.defaultDurationNs;
      if (!tp.retainedFrames.length) continue;
      const last = tp.retainedFrames[tp.retainedFrames.length - 1];
      if (dd > 0 && last.ptsNs + dd > t1) {
        const original = last.block.discardPaddingNs != null ? last.block.discardPaddingNs : 0;
        let discard = original + (last.ptsNs + dd - t1);
        if (discard > dd) discard = dd;
        if (discard < 0) discard = 0;
        last.forcedDiscardNs = discard;
        last.forceBlockGroup = true;
        last.repackable = false;
      }
    }

    // 生成每轨输出条目
    const items = [];
    const cueItems = [];
    for (const tp of trackPlans) {
      let trackItems;
      if (tp.isAudio && repackMode !== 'none') {
        trackItems = buildRepackedItems(tp, repackMode, framesPerBlock, scale);
      } else {
        trackItems = buildPlainItems(tp, scale);
      }
      for (const item of trackItems) {
        item.track = tp.track;
        item.scale = scale;
        item.trackNumber = tp.number;
        item.isAudio = tp.isAudio;
        items.push(item);
      }
    }

    // 全局按时间排序
    items.sort((a, b) => a.ticks - b.ticks || a.trackNumber - b.trackNumber || a.seq - b.seq);
    items.forEach((item, idx) => { item.order = idx; });
    // 基准平移：所有条目的时间戳刻统一减去 base_tick
    for (const item of items) item.ticks -= baseTick;

    // 分簇
    const clusters = [];
    let current = null;
    for (const item of items) {
      if (!current) {
        current = { startTick: item.ticks, items: [] };
        clusters.push(current);
      } else {
        const rel = item.ticks - current.startTick;
        if (rel > INT16_MAX || rel < INT16_MIN || rel > MAX_CLUSTER_SPAN_TICKS) {
          current = { startTick: item.ticks, items: [] };
          clusters.push(current);
        }
      }
      item.cluster = current;
      item.relTicks = item.ticks - current.startTick;
      current.items.push(item);
    }

    // 计算条目内帧的最终输出时间戳（基准平移后）
    for (const item of items) {
      const dd = item.track.defaultDurationNs;
      for (let i = 0; i < item.frames.length; i++) {
        const f = item.frames[i];
        f.finalTicks = item.ticks + (dd > 0 ? Math.round((i * dd) / scale) : 0);
        f.finalPtsNs = f.finalTicks * scale;
        f.finalIndex = i;
      }
    }

    const plan = {
      doc,
      options: {
        selectedTracks: selected.slice(),
        t0Ns: t0,
        t1Ns: t1,
        repack: { mode: repackMode, framesPerBlock },
      },
      scale,
      baseTick,
      baseNs: baseTick * scale,
      trackPlans,
      items,
      clusters,
      errors,
    };
    return plan;
  }

  let seqCounter = 0;

  function newItem(track, frames, lacing, flagsBase) {
    return {
      seq: seqCounter++,
      track,
      trackNumber: track.number,
      frames,
      lacing,
      keyframe: frames.length > 0 ? !!(frames[0].block.keyframe) : false,
      referenceTargets: [],
      blockDurationTicks: null,
      discardPaddingNs: null,
      ticks: frames[0].ticks,
      flagsBase: flagsBase || 0,
      hasRefs: false,
      hasDiscard: false,
    };
  }

  function buildPlainItems(tp, scale) {
    const frames = tp.retainedFrames;
    const byBlock = new Map();
    for (const f of frames) {
      if (!byBlock.has(f.block)) byBlock.set(f.block, []);
      byBlock.get(f.block).push(f);
    }
    const items = [];
    const orderedBlocks = Array.from(byBlock.keys()).sort((a, b) => a.ticks - b.ticks || a.ordinal - b.ordinal);
    for (const block of orderedBlocks) {
      const group = byBlock.get(block).sort((a, b) => a.index - b.index);
      // 拆分为帧索引连续段
      const runs = [];
      let run = [group[0]];
      for (let i = 1; i < group.length; i++) {
        if (group[i].index === group[i - 1].index + 1 && group[i].block === group[i - 1].block) run.push(group[i]);
        else { runs.push(run); run = [group[i]]; }
      }
      runs.push(run);
      for (const runFrames of runs) {
        let lacing = block.lacing;
        if (runFrames.length === 1) lacing = 0;
        if (lacing === 2) {
          const size0 = runFrames[0].bytes.length;
          if (runFrames.some((f) => f.bytes.length !== size0)) lacing = 3;
        }
        const item = newItem(tp.track, runFrames, lacing, block.flags & 0x09);
        item.keyframe = block.keyframe;
        item.sourceBlock = block;
        item.originalLacing = block.lacing;
        // 引用：目标相对块时间戳
        item.referenceTargets = [];
        for (const ref of block.referenceBlocks || []) {
          item.referenceTargets.push({ frame: ref.targetFrame, value: ref.value });
        }
        if (item.referenceTargets.length) { item.hasRefs = true; item.keyframe = false; }
        // 块时长
        if (block.blockDurationTicks != null) {
          if (runFrames.length === group.length) item.blockDurationTicks = block.blockDurationTicks;
          else {
            const perFrameTicks = ddTicks(tp.track, scale);
            item.blockDurationTicks = perFrameTicks > 0 ? perFrameTicks * runFrames.length : null;
          }
        } else if (runFrames.length > 1) {
          item.blockDurationTicks = null;
        }
        // DiscardPadding 仅用于块内末帧
        const blockLast = group[group.length - 1];
        const runLast = runFrames[runFrames.length - 1];
        let discard = null;
        if (blockLast === runLast) {
          if (runLast.forcedDiscardNs != null) discard = runLast.forcedDiscardNs;
          else if (block.discardPaddingNs != null) discard = block.discardPaddingNs;
        }
        item.discardPaddingNs = discard;
        item.hasDiscard = discard != null;
        if (item.hasDiscard || item.hasRefs || runFrames.some((f) => f.forceBlockGroup)) {
          item.forceBlockGroup = true;
        }
        items.push(item);
      }
    }
    return items;
  }

  function isMergeable(frame) {
    const block = frame.block;
    if (frame.forceBlockGroup) return false;
    if (block.referenceBlocks && block.referenceBlocks.length) return false;
    if (block.discardPaddingNs != null) return false;
    return true;
  }

  function buildRepackedItems(tp, mode, L, scale) {
    const frames = tp.retainedFrames;
    const ddNs = tp.track.defaultDurationNs;
    const items = [];
    let group = [];
    let groupSizes = [];
    const flush = () => {
      if (!group.length) return;
      let lacing = 0;
      if (group.length > 1) {
        if (mode === 'fixed') {
          const size0 = group[0].bytes.length;
          if (group.every((f) => f.bytes.length === size0)) lacing = 2;
          else lacing = 3;
        } else if (mode === 'xiph') lacing = 1;
        else lacing = 3;
      }
      const item = newItem(tp.track, group.slice(), lacing, group[0].block.flags & 0x09);
      item.keyframe = group.every((f) => f.block.keyframe);
      item.repacked = true;
      item.sourceBlock = group[0].block;
      items.push(item);
      group = [];
      groupSizes = [];
    };
    for (const f of frames) {
      const mergeable = isMergeable(f);
      if (!mergeable) {
        flush();
        const item = newItem(tp.track, [f], 0, f.block.flags & 0x09);
        item.keyframe = f.block.keyframe;
        item.sourceBlock = f.block;
        item.referenceTargets = (f.block.referenceBlocks || []).map((ref) => ({ frame: ref.targetFrame, value: ref.value }));
        item.hasRefs = item.referenceTargets.length > 0;
        if (item.hasRefs) item.keyframe = false;
        if (f.block.discardPaddingNs != null) {
          item.discardPaddingNs = f.block.discardPaddingNs;
          item.hasDiscard = true;
        }
        if (f.forcedDiscardNs != null) {
          item.discardPaddingNs = f.forcedDiscardNs;
          item.hasDiscard = true;
        }
        if (item.hasRefs || item.hasDiscard || f.forceBlockGroup) item.forceBlockGroup = true;
        if (f.block.blockDurationTicks != null) {
          // 源块可能是多帧 lacing，单帧输出时按帧数折算
          const srcCount = f.block.frames.length;
          item.blockDurationTicks = srcCount > 1
            ? Math.max(1, Math.round(f.block.blockDurationTicks / srcCount))
            : f.block.blockDurationTicks;
        }
        items.push(item);
        continue;
      }
      if (group.length > 0) {
        const prev = group[group.length - 1];
        const contiguous = prev.ptsNs + ddNs === f.ptsNs;
        const sameKey = !!prev.block.keyframe === !!f.block.keyframe;
        let fixedOk = true;
        if (mode === 'fixed') {
          const size0 = group[0].bytes.length;
          fixedOk = f.bytes.length === size0;
        }
        if (contiguous && sameKey && group.length < L && fixedOk) {
          group.push(f);
        } else {
          flush();
          group.push(f);
        }
      } else {
        group.push(f);
      }
      if (group.length >= L) flush();
    }
    flush();
    return items;
  }

  /** 将计划中的若干条目编码成 Cluster 元素字节。 */
  function buildCluster(cluster) {
    const parts = [];
    const tsPayload = uintBytes(cluster.startTick, 1);
    const tsBytes = elementBytes(ID.TIMESTAMP, tsPayload);
    parts.push(tsBytes);
    // 一次性编码每个块并记录相对载荷偏移
    const blockBytes = [];
    const blockPayloadOffsets = [];
    let offset = tsBytes.length;
    for (const item of cluster.items) {
      const bytes = buildBlockElement(item);
      blockBytes.push(bytes);
      blockPayloadOffsets.push({ item, offset, bytes });
      offset += bytes.length;
    }
    const payload = concat([tsBytes, ...blockBytes]);
    return {
      bytes: elementBytes(ID.CLUSTER, payload),
      payloadLength: payload.length,
      blockBytes,
      blockPayloadOffsets,
      timestampLength: tsBytes.length,
    };
  }

  function buildBlockElement(item) {
    const frames = item.frames;
    const keyframeFlag = item.keyframe ? 0x80 : 0;
    const lacingBits = item.lacing << 1;
    const baseFlags = (item.flagsBase & 0x09) | lacingBits;
    const useGroup = item.forceBlockGroup || item.hasRefs || item.hasDiscard;
    const dd = item.track.defaultDurationNs;
    const rel = item.relTicks;
    if (rel < INT16_MIN || rel > INT16_MAX) {
      throw new Error('块相对时间戳 ' + rel + ' 超出 int16 范围');
    }
    if (!useGroup) {
      const payload = encodeBlockPayload(item.trackNumber, rel, keyframeFlag | baseFlags, item.lacing, frames);
      return elementBytes(ID.SIMPLEBLOCK, payload);
    }
    const blockPayload = encodeBlockPayload(item.trackNumber, rel, baseFlags, item.lacing, frames);
    const children = [elementBytes(ID.BLOCK, blockPayload)];
    let durationTicks = item.blockDurationTicks;
    if (durationTicks == null && frames.length > 1 && dd > 0) {
      durationTicks = Math.round((frames.length * dd) / item.scale);
    }
    if (durationTicks != null) children.push(elementBytes(ID.BLOCKDURATION, uintBytes(durationTicks, 1)));
    for (const ref of item.referenceTargets) {
      const target = ref.frame;
      if (!target || target.finalTicks == null) throw new Error('引用目标缺少输出时间戳');
      const refValue = target.finalTicks - item.ticks;
      children.push(elementBytes(ID.REFERENCEBLOCK, signedBytes(refValue)));
    }
    if (item.discardPaddingNs != null) {
      children.push(elementBytes(ID.DISCARDPADDING, signedBytes(item.discardPaddingNs)));
    }
    return elementBytes(ID.BLOCKGROUP, concat(children));
  }

  function buildSeekHead(positions) {
    const parts = [];
    for (const entry of positions) {
      const seekPayload = concat([
        elementBytes(ID.SEEKID, encodeId(entry.id)),
        elementBytes(ID.SEEKPOSITION, uintBytes(entry.position, 1)),
      ]);
      parts.push(elementBytes(ID.SEEK, seekPayload));
    }
    return elementBytes(ID.SEEKHEAD, concat(parts));
  }

  function buildInfo(doc, durationTicks) {
    const parts = [];
    const scaleBytes = uintBytes(doc.timestampScale, 1);
    parts.push(elementBytes(ID.TIMESTAMPSCALE, scaleBytes));
    // MuxingApp / WritingApp
    const app = new TextEncoder().encode('mkv-lace-conformer');
    parts.push(elementBytes('4d80', app));
    parts.push(elementBytes('5741', app));
    if (durationTicks != null && Number.isFinite(durationTicks)) {
      parts.push(elementBytes(ID.DURATION, encodeFloat64(durationTicks)));
    }
    return elementBytes(ID.INFO, concat(parts));
  }

  function buildTracks(doc, selectedNumbers) {
    const source = doc.source;
    const parts = [];
    for (const number of selectedNumbers) {
      const track = doc.trackMap.get(number);
      const node = track.node;
      if (!node) continue;
      // 原样复制 TrackEntry 元素字节（含头），保持 CodecDelay/CodecPrivate 等不变
      const el = readElementHeader(source, node.offset, doc.byteLength, {});
      parts.push(source.subarray(el.idStart, el.end));
    }
    return elementBytes(ID.TRACKS, concat(parts));
  }

  function buildCues(cueEntries) {
    // cueEntries: {timeTicks, trackNumber, clusterPosition, relativePosition}
    const points = [];
    for (const cue of cueEntries) {
      const tpPayload = concat([
        elementBytes(ID.CUETRACK, uintBytes(cue.trackNumber, 1)),
        elementBytes(ID.CUECLUSTERPOSITION, uintBytes(cue.clusterPosition, 1)),
        elementBytes(ID.CUERELATIVEPOSITION, uintBytes(cue.relativePosition, 1)),
      ]);
      const pointPayload = concat([
        elementBytes(ID.CUETIME, uintBytes(cue.timeTicks, 1)),
        elementBytes(ID.CUETRACKPOSITIONS, tpPayload),
      ]);
      points.push(elementBytes(ID.CUEPOINT, pointPayload));
    }
    return elementBytes(ID.CUES, concat(points));
  }

  /**
   * 写出完整 MKV。返回 { bytes, layout, warnings }。
   * layout 包含每个元素在输出中的字节偏移，供界面核对。
   */
  function buildOutput(plan) {
    const doc = plan.doc;
    const errors = [];

    // 1. 解析头部（复制原 EBML 头）
    let ebmlBytes;
    const ebmlNode = doc.tree.ebml;
    if (ebmlNode) {
      const el = readElementHeader(doc.source, ebmlNode.offset, doc.byteLength, {});
      ebmlBytes = doc.source.subarray(el.idStart, el.end);
    } else {
      ebmlBytes = elementBytes(ID.EBML, new Uint8Array(0));
    }

    // 2. Info / Tracks
    // 先算时长：最大结束 tick（相对基准）
    let maxEndTick = 0;
    const scale = plan.scale;
    for (const item of plan.items) {
      const dd = item.track.defaultDurationNs;
      const last = item.frames[item.frames.length - 1];
      const perTick = dd > 0 ? Math.round(dd / scale) : 0;
      const endTick = item.ticks + (item.frames.length - 1) * perTick + perTick;
      if (endTick > maxEndTick) maxEndTick = endTick;
    }
    const infoBytes = buildInfo(doc, maxEndTick);
    const tracksBytes = buildTracks(doc, plan.options.selectedTracks);

    // 3. 构建 Cluster 原始字节
    const clusterBytes = [];
    const clusterInfo = [];
    for (const cluster of plan.clusters) {
      const built = buildCluster(cluster);
      clusterBytes.push(built.bytes);
      clusterInfo.push({
        startTick: cluster.startTick,
        bytes: built.bytes,
        items: cluster.items,
        built,
        dataStartInCluster: 4 + vintSize(built.payloadLength),
        timestampLength: built.timestampLength,
      });
    }

    // 4. 迭代收敛 SeekHead 大小
    let seekHeadSize = 0;
    let layout = null;
    for (let iter = 0; iter < 16; iter++) {
      const infoPos = seekHeadSize;
      const tracksPos = infoPos + infoBytes.length;
      let clusterPos = tracksPos + tracksBytes.length;
      const clusterStarts = [];
      for (const ci of clusterInfo) {
        clusterStarts.push(clusterPos);
        clusterPos += ci.bytes.length;
      }
      const cuesPos = clusterPos;
      const seekHead = buildSeekHead([
        { id: ID.INFO, position: infoPos },
        { id: ID.TRACKS, position: tracksPos },
        { id: ID.CUES, position: cuesPos },
      ]);
      if (seekHead.length === seekHeadSize) {
        layout = { seekHead, infoPos, tracksPos, clusterStarts, cuesPos };
        break;
      }
      seekHeadSize = seekHead.length;
      layout = { seekHead, infoPos, tracksPos, clusterStarts, cuesPos };
    }

    // 5. Cues（使用最终布局）
    const cueEntries = [];
    const cueDebug = [];
    for (let ci = 0; ci < clusterInfo.length; ci++) {
      const info = clusterInfo[ci];
      const clusterStart = layout.clusterStarts[ci];
      for (const entry of info.built.blockPayloadOffsets) {
        const item = entry.item;
        if (item.keyframe && item.frames.length > 0) {
          cueEntries.push({
            timeTicks: item.ticks,
            trackNumber: item.trackNumber,
            clusterPosition: clusterStart,
            relativePosition: entry.offset,
          });
          cueDebug.push({ item, clusterIndex: ci, blockOffset: entry.offset });
        }
      }
    }
    const cuesBytes = buildCues(cueEntries);

    // 6. 组装 Segment 载荷
    const payloadParts = [layout.seekHead, infoBytes, tracksBytes];
    for (const ci of clusterInfo) payloadParts.push(ci.bytes);
    payloadParts.push(cuesBytes);
    const payload = concat(payloadParts);

    // 7. Segment 元素
    const segId = encodeId(ID.SEGMENT);
    const segSize = encodeVintSize(payload.length);
    const out = new Uint8Array(ebmlBytes.length + segId.length + segSize.length + payload.length);
    let p = 0;
    out.set(ebmlBytes, p); p += ebmlBytes.length;
    out.set(segId, p); p += segId.length;
    out.set(segSize, p); p += segSize.length;
    out.set(payload, p); p += payload.length;

    const segmentDataStart = ebmlBytes.length + segId.length + segSize.length;
    const layoutReport = {
      bytes: out,
      ebml: { offset: 0, length: ebmlBytes.length },
      segment: {
        offset: ebmlBytes.length,
        dataOffset: segmentDataStart,
        dataLength: payload.length,
        idLength: segId.length,
        sizeLength: segSize.length,
      },
      seekHead: { offset: segmentDataStart + 0, length: layout.seekHead.length },
      info: { offset: segmentDataStart + layout.infoPos, length: infoBytes.length },
      tracks: { offset: segmentDataStart + layout.tracksPos, length: tracksBytes.length },
      cues: { offset: segmentDataStart + layout.cuesPos, length: cuesBytes.length },
      clusters: clusterInfo.map((ci, idx) => ({
        offset: segmentDataStart + layout.clusterStarts[idx],
        length: ci.bytes.length,
        startTick: ci.startTick,
        timestampLength: ci.timestampLength,
        blocks: ci.items.length,
      })),
      cueEntries: cueEntries.length,
    };
    return { bytes: out, layout: layoutReport, cueEntries };
  }

  function exportCut(doc, options) {
    const plan = planCut(doc, options);
    const built = buildOutput(plan);
    return { plan, ...built };
  }

  return {
    exportCut,
    planCut,
    buildOutput,
    encodeBlockPayload,
    ByteWriter,
    ExportError,
    MAX_CLUSTER_SPAN_TICKS,
  };
});
