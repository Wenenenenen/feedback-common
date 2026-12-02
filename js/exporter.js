/* Splicing engine: validation, pruning, conflict resolution, bit-exact rewriting, export. */
(function (root) {
  'use strict';
  const AVC = root.AVC || (root.AVC = {});
  const B = AVC.Bitstream;
  const P = AVC.Parser;
  const X = (AVC.Exporter = AVC.Exporter || {});

  const START_CODE = new Uint8Array([0, 0, 0, 1]);

  X.ueBits = function (v) {
    const n = v + 1;
    const bits = Math.floor(Math.log2(n)) + 1;
    return 2 * bits - 1;
  };

  function bytesKey(bytes, prefix) {
    let s = prefix || '';
    const chunk = 4096;
    for (let i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
    }
    return s;
  }

  /** SPS semantic key: RBSP with the seq_parameter_set_id field removed. */
  function semanticSpsKey(sps) {
    return 'S|' + bytesKey(sps.rbsp.subarray(0, sps.idSpan.start)) + '|' + bytesKey(sps.rbsp.subarray(sps.idSpan.end));
  }

  /** PPS semantic key: RBSP without ids, qualified by the remapped SPS id. */
  function semanticPpsKey(pps, newSpsId) {
    const spans = [pps.picIdSpan, pps.spsIdSpan].sort((a, b) => a.start - b.start);
    let key = 'P' + newSpsId + '|';
    let pos = 0;
    for (const sp of spans) {
      key += bytesKey(pps.rbsp.subarray(pos, sp.start)) + '|';
      pos = sp.end;
    }
    key += bytesKey(pps.rbsp.subarray(pos));
    return key;
  }

  function maxFrameNumFor(au) {
    const sps = au.firstSliceHeader.sps;
    return 1 << (sps.log2_max_frame_num_minus4 + 4);
  }

  function expectedNextFrameNum(prevRef, au) {
    const maxFN = maxFrameNumFor(prevRef);
    const next = (prevRef.frame_num + 1) % maxFN;
    // If the current picture's SPS uses a different maxFrameNum the modulus
    // differs too; recompute against the current stream's SPS for the check.
    const maxCur = maxFrameNumFor(au);
    if (maxCur !== maxFN) return (prevRef.frame_num + 1) % maxCur;
    return next;
  }

  /**
   * Validate clips and construct the export plan.
   * clips: [{ streamIndex, startAu, endAu }]
   * opts: { autoPrune: boolean }
   */
  X.plan = function (streams, clips, opts) {
    const autoPrune = !!(opts && opts.autoPrune);
    const errors = [];
    const conflicts = [];
    const pruned = [];
    const segments = [];

    if (!clips.length) {
      errors.push({ code: 'NO_CLIPS', message: '没有可导出的片段' });
      return { ok: false, errors, conflicts, pruned, segments };
    }

    clips.forEach((clip, clipIndex) => {
      const stream = streams[clip.streamIndex];
      if (!stream || stream.error || !stream.aus) {
        errors.push({ code: 'BAD_STREAM', clipIndex, message: '片段 ' + (clipIndex + 1) + ' 引用了未成功载入的码流' });
        return;
      }
      const auCount = stream.aus.length;
      if (!Number.isInteger(clip.startAu) || !Number.isInteger(clip.endAu) ||
          clip.startAu < 0 || clip.endAu >= auCount || clip.startAu > clip.endAu) {
        errors.push({
          code: 'BAD_RANGE', clipIndex,
          message: '片段 ' + (clipIndex + 1) + ' 的 AU 区间无效 [' + clip.startAu + ', ' + clip.endAu + ']（流共 ' + auCount + ' 个 AU）',
        });
        return;
      }
      const startAu = stream.aus[clip.startAu];
      let endAu = stream.aus[clip.endAu];
      if (!startAu.isVcl) {
        errors.push({ code: 'ENTRY_NOT_VCL', clipIndex, au: clip.startAu, message: '片段 ' + (clipIndex + 1) + ' 的入点 AU ' + clip.startAu + ' 不含条带' });
        return;
      }
      const recoveryI = startAu.hasRecoveryPoint && startAu.isI;
      if (!startAu.isIdr && !recoveryI) {
        errors.push({
          code: 'ENTRY_INVALID', clipIndex, au: clip.startAu,
          message: '片段 ' + (clipIndex + 1) + ' 的入点 AU ' + clip.startAu + ' 不是 IDR，也不是紧随 Recovery Point SEI 的全 I 条带 AU，拒绝导出',
        });
        return;
      }
      if (!endAu.isVcl) {
        // A trailing non-picture AU (e.g. parameter sets after the last frame)
        // is folded into the clip: the range ends at the last picture before it.
        let idx = clip.endAu;
        while (idx >= clip.startAu && !stream.aus[idx].isVcl) idx--;
        if (idx < clip.startAu) {
          errors.push({ code: 'END_NOT_VCL', clipIndex, au: clip.endAu, message: '片段 ' + (clipIndex + 1) + ' 的 AU 区间内没有任何条带' });
          return;
        }
        endAu = stream.aus[idx];
      }

      const aus = [];
      for (let i = clip.startAu; i <= clip.endAu; i++) {
        const au = stream.aus[i];
        if (au.isVcl) aus.push(au);
      }
      const entryPoc = startAu.poc;
      const entryEpoch = startAu.displayEpoch;

      // Undecodable leading (RASL) pictures: non-reference, displayed before the
      // entry, within the same POC epoch (POC resets at each IDR).
      const rasl = aus.filter((au) =>
        au !== startAu && !au.anyRef && au.displayEpoch === entryEpoch && au.poc < entryPoc);
      const raslSet = new Set(rasl);

      // Dangling trailing B pictures: non-reference pictures after the last reference.
      let lastRefIndex = -1;
      for (let i = 0; i < aus.length; i++) if (aus[i].anyRef) lastRefIndex = i;
      const lastRefPoc = lastRefIndex >= 0 ? aus[lastRefIndex].poc : entryPoc;
      const dangling = [];
      for (let i = aus.length - 1; i > lastRefIndex; i--) {
        const au = aus[i];
        if (au.poc > lastRefPoc) dangling.push(au);
        else break;
      }
      const removed = new Set([...rasl, ...dangling]);

      if (removed.size && !autoPrune) {
        for (const au of removed) {
          const isRasl = raslSet.has(au);
          conflicts.push({
            code: isRasl ? 'RASL_LEADING' : 'DANGLING_B',
            clipIndex,
            sourceAu: au.index,
            poc: au.poc,
            message: '片段 ' + (clipIndex + 1) + ' 的 AU ' + au.index +
              (isRasl
                ? ' 为不可解前置 B 帧（POC ' + au.poc + ' < 入点 POC ' + entryPoc + '）'
                : ' 为悬空尾 B 帧（POC ' + au.poc + ' > 最后参考 POC ' + lastRefPoc + '）'),
          });
        }
        return;
      }

      const kept = aus.filter((au) => !removed.has(au));
      if (autoPrune) {
        for (const au of removed) {
          pruned.push({
            clip_index: clipIndex,
            source_au: au.index,
            reason: raslSet.has(au) ? 'rasl_leading' : 'dangling_b',
            poc: au.poc,
          });
        }
      }
      if (!kept.length) {
        errors.push({ code: 'EMPTY_AFTER_PRUNE', clipIndex, message: '片段 ' + (clipIndex + 1) + ' 在裁剪后没有可导出图像' });
        return;
      }

      // Reference-chain continuity: every reference picture must be able to
      // reference the previous one (frame_num advances by exactly one, IDR resets).
      // A non-reference entry picture does not establish a chain, so the check
      // starts at the first reference picture that follows it.
      let prevRef = kept[0].anyRef ? kept[0] : null;
      for (let i = 1; i < kept.length; i++) {
        const au = kept[i];
        if (au.isIdr) {
          prevRef = au;
          continue;
        }
        if (!au.anyRef) continue;
        if (!prevRef) {
          prevRef = au;
          continue;
        }
        const sps = au.firstSliceHeader.sps;
        const expected = expectedNextFrameNum(prevRef, au);
        if (au.frame_num !== expected && !sps.gaps_in_frame_num_value_allowed_flag) {
          errors.push({
            code: 'REF_CHAIN_BREAK',
            clipIndex,
            au: au.index,
            frame_num: au.frame_num,
            expectedFrameNum: expected,
            message: '片段 ' + (clipIndex + 1) + ' 的参考帧链断裂：AU ' + au.index + ' frame_num=' + au.frame_num +
              '，按前一参考帧（AU ' + prevRef.index + ' frame_num=' + prevRef.frame_num + '）应为 ' + expected + '，拒绝导出',
          });
          return;
        }
        prevRef = au;
      }

      segments.push({
        clipIndex,
        stream,
        streamIndex: clip.streamIndex,
        startAu: clip.startAu,
        endAu: clip.endAu,
        entryAu: startAu,
        entryPoc,
        kept,
        removed,
        recoveryI,
      });
    });

    if (errors.length || conflicts.length) {
      return { ok: false, errors, conflicts, pruned, segments };
    }
    return { ok: true, errors, conflicts, pruned, segments };
  };

  function gatherRefs(segments) {
    const spsRefs = [];
    const ppsRefs = [];
    const spsSeen = new Set();
    const ppsSeen = new Set();
    for (const seg of segments) {
      for (const au of seg.kept) {
        for (const nal of au.vclNals) {
          const sh = nal.sliceHeader;
          if (!ppsSeen.has(sh.pps)) {
            ppsSeen.add(sh.pps);
            ppsRefs.push({ stream: seg.stream, pps: sh.pps, sps: sh.sps, nalIndex: nal.index });
          }
          if (!spsSeen.has(sh.sps)) {
            spsSeen.add(sh.sps);
            spsRefs.push({ stream: seg.stream, sps: sh.sps, nalIndex: nal.index });
          }
        }
      }
    }
    return { spsRefs, ppsRefs };
  }

  /**
   * Assign output ids per convention §5.1: identical semantics (id removed) reuse
   * an id; different semantics with a colliding id take the smallest free id.
   */
  X.assignIds = function (segments) {
    const { spsRefs, ppsRefs } = gatherRefs(segments);
    const spsByObj = new Map();
    const ppsByObj = new Map();
    const spsSem = new Map();
    const ppsSem = new Map();
    const spsUsed = new Set();
    const ppsUsed = new Set();
    const spsRemap = [];
    const ppsRemap = [];
    const spsSource = new Map(); // newId -> source sps object
    const ppsSource = new Map(); // newId -> source pps object
    const ppsSpsTarget = new Map(); // new pps id -> new sps id
    const spsRecorded = new Set();
    const ppsRecorded = new Set();

    for (const ref of spsRefs) {
      const key = semanticSpsKey(ref.sps);
      let newId = spsSem.get(key);
      if (newId === undefined) {
        newId = ref.sps.seq_parameter_set_id;
        if (spsUsed.has(newId)) {
          newId = 0;
          while (spsUsed.has(newId)) newId++;
        }
        if (newId > 31) throw B.error('SPS 编号空间耗尽（0..31）', 'SPS_ID_EXHAUSTED');
        spsUsed.add(newId);
        spsSem.set(key, newId);
        spsSource.set(newId, ref.sps);
      }
      spsByObj.set(ref.sps, newId);
      // Audit every referenced (stream, old id) pair, including ones that reuse
      // an id already allocated by an earlier stream.
      const rec = ref.stream.label + '|' + ref.sps.seq_parameter_set_id + '|' + newId;
      if (!spsRecorded.has(rec)) {
        spsRecorded.add(rec);
        spsRemap.push({ stream: ref.stream.label, old_id: ref.sps.seq_parameter_set_id, new_id: newId });
      }
    }

    for (const ref of ppsRefs) {
      const newSpsId = spsByObj.get(ref.sps);
      if (newSpsId === undefined) throw B.error('PPS 引用的 SPS 未登记', 'PPS_SPS_UNMAPPED');
      const key = semanticPpsKey(ref.pps, newSpsId);
      let newId = ppsSem.get(key);
      if (newId === undefined) {
        newId = ref.pps.pic_parameter_set_id;
        if (ppsUsed.has(newId)) {
          newId = 0;
          while (ppsUsed.has(newId)) newId++;
        }
        if (newId > 255) throw B.error('PPS 编号空间耗尽（0..255）', 'PPS_ID_EXHAUSTED');
        ppsUsed.add(newId);
        ppsSem.set(key, newId);
        ppsSource.set(newId, ref.pps);
        ppsSpsTarget.set(newId, newSpsId);
      }
      ppsByObj.set(ref.pps, { newId, newSpsId });
      const rec = ref.stream.label + '|' + ref.pps.pic_parameter_set_id + '|' + newId + '|' + newSpsId;
      if (!ppsRecorded.has(rec)) {
        ppsRecorded.add(rec);
        ppsRemap.push({
          stream: ref.stream.label,
          old_id: ref.pps.pic_parameter_set_id,
          new_id: newId,
          new_sps_id: newSpsId,
        });
      }
    }

    const outSps = new Map();
    for (const [newId, src] of spsSource) {
      outSps.set(newId, {
        rbsp: P.replaceSpans(src.rbsp, [{ span: src.idSpan, value: newId }]),
        header: src.headerByte,
      });
    }
    const outPps = new Map();
    for (const [newId, src] of ppsSource) {
      const newSpsId = ppsSpsTarget.get(newId);
      outPps.set(newId, {
        rbsp: P.replaceSpans(src.rbsp, [
          { span: src.picIdSpan, value: newId },
          { span: src.spsIdSpan, value: newSpsId },
        ]),
        header: src.headerByte,
      });
    }
    return { spsByObj, ppsByObj, spsRemap, ppsRemap, outSps, outPps, spsSource, ppsSource };
  };

  /** Rewrite one VCL NAL and rebuild its data layout bit-exactly (§5.3). */
  X.rewriteSliceNal = function (nal, newPpsId, newIdrPicId) {
    const sh = nal.sliceHeader;
    const reps = [];
    let delta = 0;
    if (newPpsId !== sh.pic_parameter_set_id) {
      reps.push({ span: sh.ppsIdSpan, value: newPpsId });
      delta += X.ueBits(newPpsId) - X.ueBits(sh.pic_parameter_set_id);
    }
    if (newIdrPicId !== null && newIdrPicId !== undefined && sh.idr && newIdrPicId !== sh.idr_pic_id) {
      reps.push({ span: sh.idrPicIdSpan, value: newIdrPicId });
      delta += X.ueBits(newIdrPicId) - X.ueBits(sh.idr_pic_id);
    }
    if (!reps.length) return { header: nal.header, ebsp: nal.ebsp, changed: false };

    const rbsp2 = P.replaceSpans(nal.rbsp, reps);
    const oldHeaderEnd = sh.headerEndBit;
    const newHeaderEnd = oldHeaderEnd + delta;
    const w = new B.BitWriter();
    B.copyBits(w, rbsp2, 0, newHeaderEnd);
    if (sh.entropy_coding_mode_flag) {
      w.fillOnesToByteAlign();
      const dataStart = Math.ceil(oldHeaderEnd / 8);
      for (let i = dataStart; i < nal.rbsp.length; i++) w.writeBits(8, nal.rbsp[i]);
    } else {
      // CAVLC: shift the whole slice_data + rbsp_trailing_bits by the header delta.
      B.copyBits(w, rbsp2, newHeaderEnd, rbsp2.length * 8);
    }
    const newRbsp = w.finish();
    return { header: nal.header, ebsp: B.escape(newRbsp), changed: true };
  };

  function pushAnnexBNal(chunks, header, ebsp) {
    chunks.push(START_CODE);
    chunks.push(new Uint8Array([header]));
    chunks.push(ebsp);
  }

  function prepareNal(nal, ids, rw) {
    if (nal.type === 1 || nal.type === 5) {
      const info = ids.ppsByObj.get(nal.sliceHeader.pps);
      const newPpsId = info ? info.newId : nal.sliceHeader.pic_parameter_set_id;
      const newIdr = rw && nal.type === 5 ? rw.new : null;
      const out = X.rewriteSliceNal(nal, newPpsId, newIdr);
      return { header: out.header, ebsp: out.ebsp, changed: out.changed };
    }
    return { header: nal.header, ebsp: nal.ebsp, changed: false };
  }

  function buildAvcCRecord(ids) {
    const spsIds = [...ids.outSps.keys()].sort((a, b) => a - b);
    const ppsIds = [...ids.outPps.keys()].sort((a, b) => a - b);
    if (spsIds.length > 31) throw B.error('AVCC avcC 的 SPS 数量超过 31 个', 'AVCC_TOO_MANY_SPS');
    if (ppsIds.length > 255) throw B.error('AVCC avcC 的 PPS 数量超过 255 个', 'AVCC_TOO_MANY_PPS');
    let len = 7;
    for (const id of spsIds) len += 2 + 1 + B.escape(ids.outSps.get(id).rbsp).length;
    for (const id of ppsIds) len += 2 + 1 + B.escape(ids.outPps.get(id).rbsp).length;
    const cfg = new Uint8Array(len);
    let p = 0;
    cfg[p++] = 1;
    const firstId = spsIds.length ? spsIds[0] : null;
    const src = firstId !== null ? ids.spsSource.get(firstId) : null;
    cfg[p++] = src ? src.profile_idc : 66;
    cfg[p++] = src ? src.constraint_set_flags : 0;
    cfg[p++] = src ? src.level_idc : 30;
    cfg[p++] = 0xff; // lengthSizeMinusOne = 3
    cfg[p++] = 0xe0 | spsIds.length;
    for (const id of spsIds) {
      const entry = ids.outSps.get(id);
      const ebsp = B.escape(entry.rbsp);
      cfg[p++] = ((ebsp.length + 1) >>> 8) & 0xff;
      cfg[p++] = (ebsp.length + 1) & 0xff;
      cfg[p++] = entry.header;
      cfg.set(ebsp, p);
      p += ebsp.length;
    }
    cfg[p++] = ppsIds.length;
    for (const id of ppsIds) {
      const entry = ids.outPps.get(id);
      const ebsp = B.escape(entry.rbsp);
      cfg[p++] = ((ebsp.length + 1) >>> 8) & 0xff;
      cfg[p++] = (ebsp.length + 1) & 0xff;
      cfg[p++] = entry.header;
      cfg.set(ebsp, p);
      p += ebsp.length;
    }
    return cfg;
  }

  function appendAvccNal(chunks, header, ebsp) {
    const len = 1 + ebsp.length;
    const buf = new Uint8Array(4);
    buf[0] = (len >>> 24) & 0xff;
    buf[1] = (len >>> 16) & 0xff;
    buf[2] = (len >>> 8) & 0xff;
    buf[3] = len & 0xff;
    chunks.push(buf, new Uint8Array([header]), ebsp);
  }

  /**
   * Execute the export. Returns { ok, plan, chunks, audit } or { ok:false, plan }.
   */
  X.exportStream = function (streams, clips, opts) {
    const plan = X.plan(streams, clips, opts);
    if (!plan.ok) return { ok: false, plan };
    const ids = X.assignIds(plan.segments);
    const format = opts.format === 'avcc' ? 'avcc' : 'annexb';
    const chunks = [];

    const flat = [];
    for (const seg of plan.segments) for (const au of seg.kept) flat.push({ au, seg });

    // Adjacent IDR idr_pic_id conflict resolution (§5.2), over the output order.
    // Keyed by output slot (the same source AU may appear in several clips).
    const rewrittenBySlot = new Array(flat.length).fill(null);
    let prevIdrId = null;
    let prevWasIdr = false;
    for (let i = 0; i < flat.length; i++) {
      const au = flat[i].au;
      if (au.isIdr) {
        let newId = au.idr_pic_id;
        if (prevWasIdr && prevIdrId === newId) {
          newId = prevIdrId === 0 ? 1 : 0;
          rewrittenBySlot[i] = { old: au.idr_pic_id, new: newId, sliceCount: au.vclNals.length };
        }
        prevIdrId = newId;
        prevWasIdr = true;
      } else {
        prevWasIdr = false;
      }
    }

    if (format === 'annexb') {
      let activeKey = null;
      for (let slot = 0; slot < flat.length; slot++) {
        const item = flat[slot];
        const au = item.au;
        const ppsInfos = [];
        for (const nal of au.vclNals) {
          const info = ids.ppsByObj.get(nal.sliceHeader.pps);
          if (info && !ppsInfos.some((x) => x.newId === info.newId)) {
            ppsInfos.push({ newId: info.newId, newSpsId: info.newSpsId });
          }
        }
        const spsIds = [];
        for (const pi of ppsInfos) {
          if (!spsIds.includes(pi.newSpsId)) spsIds.push(pi.newSpsId);
        }
        const key = JSON.stringify([spsIds.slice().sort(), ppsInfos.map((x) => x.newId).sort()]);
        const needParams = au.isIdr || activeKey === null || key !== activeKey;
        let paramsEmitted = false;
        const emitParams = () => {
          if (paramsEmitted) return;
          paramsEmitted = true;
          for (const sid of spsIds) {
            const entry = ids.outSps.get(sid);
            if (entry) pushAnnexBNal(chunks, entry.header, B.escape(entry.rbsp));
          }
          for (const pi of ppsInfos) {
            const entry = ids.outPps.get(pi.newId);
            if (entry) pushAnnexBNal(chunks, entry.header, B.escape(entry.rbsp));
          }
          activeKey = key;
        };
        // SPS/PPS placement: after an AUD when present; otherwise new parameter
        // sets precede the AU's SEI and slices. SEI that sits inside an AU which
        // does not re-emit parameter sets stays before the slices it belongs to.
        if (needParams) {
          const hasAud = au.nals.some((n) => n.type === 9);
          if (!hasAud) emitParams();
        }
        for (const nal of au.nals) {
          if (nal.type === 7 || nal.type === 8) continue;
          if (nal.type === 9) {
            pushAnnexBNal(chunks, nal.header, nal.ebsp);
            if (needParams) emitParams();
            continue;
          }
          const out = prepareNal(nal, ids, rewrittenBySlot[slot]);
          pushAnnexBNal(chunks, out.header, out.ebsp);
        }
        if (needParams && !paramsEmitted) emitParams();
      }
    } else {
      const cfg = buildAvcCRecord(ids);
      chunks.push(new Uint8Array([0x41, 0x56, 0x43, 0x43]));
      const lenBuf = new Uint8Array(4);
      lenBuf[0] = (cfg.length >>> 24) & 0xff;
      lenBuf[1] = (cfg.length >>> 16) & 0xff;
      lenBuf[2] = (cfg.length >>> 8) & 0xff;
      lenBuf[3] = cfg.length & 0xff;
      chunks.push(lenBuf, cfg);
      for (let slot = 0; slot < flat.length; slot++) {
        const au = flat[slot].au;
        for (const nal of au.nals) {
          if (nal.type === 7 || nal.type === 8) continue;
          const out = prepareNal(nal, ids, rewrittenBySlot[slot]);
          appendAvccNal(chunks, out.header, out.ebsp);
        }
      }
    }

    const audit = {
      format,
      sps_remap: ids.spsRemap,
      pps_remap: ids.ppsRemap,
      rewritten_idrs: [],
      pruned_aus: plan.pruned.map((p) => ({
        clip_index: p.clip_index,
        source_au: p.source_au,
        reason: p.reason,
        poc: p.poc,
      })),
      output_aus: [],
      // Extra traceability (not part of the required schema).
      output_au_sources: [],
    };
    flat.forEach((item, idx) => {
      const au = item.au;
      const sh = au.firstSliceHeader;
      const info = ids.ppsByObj.get(sh.pps);
      const rw = rewrittenBySlot[idx];
      audit.output_aus.push({
        index: idx,
        is_idr: au.isIdr,
        slice_count: au.vclNals.length,
        pps_id: info ? info.newId : sh.pic_parameter_set_id,
        frame_num: au.frame_num,
        idr_pic_id: au.isIdr ? (rw ? rw.new : au.idr_pic_id) : null,
        poc: au.poc,
      });
      audit.output_au_sources.push({
        index: idx,
        stream: item.seg.stream.label,
        source_au: au.index,
        sps_id: info ? info.newSpsId : sh.sps.seq_parameter_set_id,
      });
      if (rw) {
        audit.rewritten_idrs.push({
          output_au: idx,
          old_idr_pic_id: rw.old,
          new_idr_pic_id: rw.new,
          slice_count: rw.sliceCount,
        });
      }
    });

    return { ok: true, plan, ids, chunks, audit };
  };

  X.concat = function (chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let p = 0;
    for (const c of chunks) {
      out.set(c, p);
      p += c.length;
    }
    return out;
  };
})(typeof window !== 'undefined' ? window : globalThis);
