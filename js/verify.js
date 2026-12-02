/* Re-import verification: parse a produced bitstream and assert zero conflicts. */
(function (root) {
  'use strict';
  const AVC = root.AVC || (root.AVC = {});
  const B = AVC.Bitstream;
  const V = (AVC.Verify = AVC.Verify || {});

  function chunkString(bytes) {
    let s = '';
    const CH = 4096;
    for (let i = 0; i < bytes.length; i += CH) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
    }
    return s;
  }

  function semanticSps(sps) {
    return chunkString(sps.rbsp.subarray(0, sps.idSpan.start)) + '|' +
      chunkString(sps.rbsp.subarray(sps.idSpan.end));
  }

  function semanticPps(pps) {
    const spans = [pps.picIdSpan, pps.spsIdSpan].sort((a, b) => a.start - b.start);
    let s = '';
    let pos = 0;
    for (const sp of spans) {
      s += chunkString(pps.rbsp.subarray(pos, sp.start)) + '|';
      pos = sp.end;
    }
    s += chunkString(pps.rbsp.subarray(pos));
    return s;
  }

  /**
   * check(bytes, format, expectedAudit) -> { ok, checks:[{name,ok,detail}], auCount, nals, error }
   */
  V.check = function (bytes, format, expectedAudit) {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail || '' });
    let demuxed;
    let stream;
    try {
      demuxed = format === 'avcc' ? AVC.Demux.parseAVCC(bytes, '导出码流') : AVC.Demux.parseAnnexB(bytes, '导出码流');
      stream = AVC.Model.buildStream(demuxed.nals, { streamLabel: '导出码流', warnings: demuxed.warnings || [] });
    } catch (e) {
      add('重新解析', false, e.message + (e.details ? ' @ ' + describeDetails(e.details) : ''));
      return { ok: false, checks, error: e };
    }
    add('重新解析', true, demuxed.nals.length + ' 个 NAL，' + stream.aus.length + ' 个 AU');

    // Parameter set id conflicts: one id must have exactly one semantic.
    const spsKeys = new Map();
    let spsConflict = null;
    const ppsKeys = new Map();
    let ppsConflict = null;
    const spsIds = new Set();
    const ppsIds = new Set();
    for (const nal of demuxed.nals) {
      if (nal.type === 7) {
        const sps = nal.parsed || AVC.Parser.parseSPS(nal.rbsp);
        spsIds.add(sps.seq_parameter_set_id);
        const key = semanticSps(sps);
        if (spsKeys.has(sps.seq_parameter_set_id) && spsKeys.get(sps.seq_parameter_set_id) !== key) {
          spsConflict = sps.seq_parameter_set_id;
        }
        spsKeys.set(sps.seq_parameter_set_id, key);
      } else if (nal.type === 8) {
        const pps = nal.parsed || AVC.Parser.parsePPS(nal.rbsp);
        ppsIds.add(pps.pic_parameter_set_id);
        const key = semanticPps(pps);
        if (ppsKeys.has(pps.pic_parameter_set_id) && ppsKeys.get(pps.pic_parameter_set_id) !== key) {
          ppsConflict = pps.pic_parameter_set_id;
        }
        ppsKeys.set(pps.pic_parameter_set_id, key);
      }
    }
    add('SPS 编号唯一', !spsConflict, spsConflict === null ? 'ID ' + [...spsIds].sort((a, b) => a - b).join(', ') : 'SPS ID ' + spsConflict + ' 存在不同语义的定义');
    add('PPS 编号唯一', !ppsConflict, ppsConflict === null ? 'ID ' + [...ppsIds].sort((a, b) => a - b).join(', ') : 'PPS ID ' + ppsConflict + ' 存在不同语义的定义');

    // Every slice references declared parameter sets (buildStream would have thrown otherwise).
    let missing = false;
    for (const au of stream.aus) {
      for (const nal of au.vclNals) {
        if (!ppsIds.has(nal.sliceHeader.pic_parameter_set_id)) missing = true;
        if (!spsIds.has(nal.sliceHeader.pps.seq_parameter_set_id)) missing = true;
      }
    }
    add('参数集引用完整', !missing, missing ? '有条带引用了未声明的 SPS/PPS' : '全部条带可解析');

    // Adjacent IDR idr_pic_id must differ.
    let adjacentConflict = null;
    for (let i = 1; i < stream.aus.length; i++) {
      const a = stream.aus[i - 1];
      const b = stream.aus[i];
      if (a.isIdr && b.isIdr && a.idr_pic_id === b.idr_pic_id) {
        adjacentConflict = { first: a.index, second: b.index, id: b.idr_pic_id };
      }
    }
    add('相邻 IDR idr_pic_id 不同', !adjacentConflict,
      adjacentConflict ? 'AU ' + adjacentConflict.first + ' 与 ' + adjacentConflict.second + ' 均为 idr_pic_id=' + adjacentConflict.id : '无冲突');

    // Reference chain continuity and entry validity.
    let chainBreak = null;
    let prevRef = null;
    for (const au of stream.aus) {
      if (!au.isVcl) continue;
      if (au.isIdr) {
        prevRef = au;
        continue;
      }
      if (!au.anyRef) continue;
      if (prevRef && !au.firstSliceHeader.sps.gaps_in_frame_num_value_allowed_flag) {
        const maxFN = 1 << (prevRef.firstSliceHeader.sps.log2_max_frame_num_minus4 + 4);
        const expected = (prevRef.frame_num + 1) % maxFN;
        if (au.frame_num !== expected) {
          chainBreak = { au: au.index, frameNum: au.frame_num, expected };
        }
      }
      prevRef = au;
    }
    add('参考帧链连续', !chainBreak,
      chainBreak ? 'AU ' + chainBreak.au + ' frame_num=' + chainBreak.frameNum + '，期望 ' + chainBreak.expected : '参考帧 frame_num 连续');

    const firstVcl = stream.aus.find((a) => a.isVcl);
    const entryOk = firstVcl && (firstVcl.isIdr || (firstVcl.hasRecoveryPoint && firstVcl.isI));
    add('首 AU 可解码入点', !!entryOk, firstVcl ? (firstVcl.isIdr ? 'IDR' : entryOk ? 'Recovery Point I' : '非 IDR/Recovery Point') : '无条带');

    // Undecodable leading / dangling trailing B pictures must be absent.
    let leading = 0;
    let dangling = 0;
    if (firstVcl) {
      const entryPoc = firstVcl.poc;
      const entryEpoch = firstVcl.displayEpoch;
      const firstIdx = stream.aus.indexOf(firstVcl);
      for (let i = firstIdx + 1; i < stream.aus.length; i++) {
        const au = stream.aus[i];
        if (!au.isVcl) continue;
        if (!au.anyRef && au.displayEpoch === entryEpoch && au.poc < entryPoc) leading++;
      }
      let lastRefIdx = -1;
      for (let i = 0; i < stream.aus.length; i++) if (stream.aus[i].isVcl && stream.aus[i].anyRef) lastRefIdx = i;
      if (lastRefIdx >= 0) {
        const lastPoc = stream.aus[lastRefIdx].poc;
        for (let i = lastRefIdx + 1; i < stream.aus.length; i++) {
          const au = stream.aus[i];
          if (au.isVcl && !au.anyRef && au.poc > lastPoc) dangling++;
        }
      }
    }
    add('无可解前置/悬空 B 帧', leading === 0 && dangling === 0,
      leading || dangling ? '前置 ' + leading + ' 个，悬空 ' + dangling + ' 个' : '无');

    if (expectedAudit) {
      const expect = expectedAudit.output_aus ? expectedAudit.output_aus.length : null;
      const auCount = stream.aus.filter((a) => a.isVcl).length;
      if (expect !== null) {
        let sameSeq = expect === auCount;
        if (sameSeq && expectedAudit.output_aus) {
          const outVcl = stream.aus.filter((a) => a.isVcl);
          for (let i = 0; i < outVcl.length; i++) {
            const want = expectedAudit.output_aus[i];
            if (!want) { sameSeq = false; break; }
            if (want.is_idr !== outVcl[i].isIdr ||
                want.frame_num !== outVcl[i].frame_num ||
                want.slice_count !== outVcl[i].vclNals.length) {
              sameSeq = false;
              break;
            }
          }
        }
        add('AU 序列与审计一致', sameSeq, sameSeq ? '审计 ' + expect + ' 个 AU，逐 AU 属性匹配' : '审计 ' + expect + '，重导 ' + auCount + '（属性不一致）');
      } else {
        add('AU 数量与审计一致', true, '审计未提供 AU 列表');
      }
    }

    return {
      ok: checks.every((c) => c.ok),
      checks,
      auCount: stream.aus.filter((a) => a.isVcl).length,
      nals: demuxed.nals.length,
      stream,
    };
  };

  function describeDetails(d) {
    const parts = [];
    if (d.stream) parts.push('流 ' + d.stream);
    if (d.nalIndex !== undefined && d.nalIndex !== null) parts.push('NAL #' + d.nalIndex);
    if (d.byteOffset !== undefined && d.byteOffset !== null) parts.push('字节偏移 ' + d.byteOffset);
    return parts.join('，');
  }
  V.describeDetails = describeDetails;
})(typeof window !== 'undefined' ? window : globalThis);
