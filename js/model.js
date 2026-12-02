/* Access-unit grouping and POC computation (ISO/IEC 14496-10 §§7.4.1.2.4, 8.2.1). */
(function (root) {
  'use strict';
  const AVC = root.AVC || (root.AVC = {});
  const B = AVC.Bitstream;
  const P = AVC.Parser;
  const M = (AVC.Model = AVC.Model || {});

  M.POC_TYPE = { 0: 'lsb', 1: 'type1', 2: 'type2' };

  /** Does this NAL type start a new AU when seen after a VCL NAL? */
  function isNonVclAuBoundary(type) {
    return type === 9 || type === 7 || type === 8 || type === 6 || type === 14 || type === 15;
  }

  function isVcl(type) {
    return type >= 1 && type <= 5;
  }

  /**
   * Build the decoding model for one stream.
   * nals: output of Demux; opts: { streamLabel, maxNals, onParseError }
   * Returns { stream, aus, sps, ... } or throws with structured details.
   */
  M.buildStream = function (nals, opts) {
    const stream = {
      label: opts.streamLabel,
      nals,
      sps: new Map(),
      pps: new Map(),
      aus: [],
      warnings: opts.warnings || [],
      errors: [],
    };
    const spsMap = stream.sps;
    const ppsMap = stream.pps;

    // ---- First pass: collect parameter sets ----
    for (const nal of nals) {
      if (nal.type === 7) {
        let sps;
        try {
          sps = P.parseSPS(nal.rbsp);
        } catch (e) {
          throw withOffset(e, stream, nal, 'SPS 解析失败');
        }
        nal.parsed = sps;
        sps.headerByte = nal.header;
        const prev = spsMap.get(sps.seq_parameter_set_id);
        if (prev && !bytesEqual(prev.rbsp, sps.rbsp)) {
          // A stream may re-send a different SPS with the same id later; keep the
          // latest before each AU (handled in AU assembly) while flagging it here.
          stream.warnings.push({
            kind: 'SPS_REDEFINED',
            stream: stream.label,
            nalIndex: nal.index,
            byteOffset: nal.payloadStart,
            message: 'SPS id ' + sps.seq_parameter_set_id + ' 在流内被重新定义（内容不同）',
          });
        }
        // Keep a chain of definitions with NAL positions so AUs can resolve the
        // definition active at their point in the stream.
        sps.defs = prev ? prev.defs : [];
        sps.defs.push({ nal, sps });
        spsMap.set(sps.seq_parameter_set_id, sps);
      } else if (nal.type === 8) {
        let pps;
        try {
          pps = P.parsePPS(nal.rbsp);
        } catch (e) {
          throw withOffset(e, stream, nal, 'PPS 解析失败');
        }
        nal.parsed = pps;
        pps.headerByte = nal.header;
        const prev = ppsMap.get(pps.pic_parameter_set_id);
        if (prev && !bytesEqual(prev.rbsp, pps.rbsp)) {
          stream.warnings.push({
            kind: 'PPS_REDEFINED',
            stream: stream.label,
            nalIndex: nal.index,
            byteOffset: nal.payloadStart,
            message: 'PPS id ' + pps.pic_parameter_set_id + ' 在流内被重新定义（内容不同）',
          });
        }
        pps.defs = prev ? prev.defs : [];
        pps.defs.push({ nal, pps });
        ppsMap.set(pps.pic_parameter_set_id, pps);
      }
    }

    // Resolve SPS pointers for PPS (using the latest definition for validation).
    for (const [, pps] of ppsMap) {
      const sps = spsMap.get(pps.seq_parameter_set_id);
      pps.sps = sps || null;
    }

    // Enforce the supported syntax subset, pointing at the offending parameter set.
    for (const [, sps] of spsMap) {
      if (sps.pic_order_cnt_type === 1) {
        throw B.error('不支持 pic_order_cnt_type == 1（子集限制）', 'UNSUPPORTED_POC_TYPE', {
          stream: stream.label,
          nalIndex: sps.defs[0].nal.index,
          byteOffset: sps.defs[0].nal.payloadStart,
          nalType: 7,
        });
      }
      if (!sps.frame_mbs_only_flag) {
        throw B.error('不支持交错编码（frame_mbs_only_flag == 0，子集限制）', 'UNSUPPORTED_INTERLACED', {
          stream: stream.label,
          nalIndex: sps.defs[0].nal.index,
          byteOffset: sps.defs[0].nal.payloadStart,
          nalType: 7,
        });
      }
      if (sps.chroma_format_idc !== 1 || sps.separate_colour_plane_flag) {
        throw B.error('仅支持 4:2:0 逐像素平面（chroma_format_idc == 1 且 separate_colour_plane_flag == 0）', 'UNSUPPORTED_CHROMA', {
          stream: stream.label,
          nalIndex: sps.defs[0].nal.index,
          byteOffset: sps.defs[0].nal.payloadStart,
          nalType: 7,
        });
      }
    }

    // ---- Second pass: resolve active parameter sets per NAL position ----
    // Definitions are versioned by the NAL index at which they appear.
    // Definitions are sorted by NAL index; binary search the one active at a position.
    const defAt = (chain, nalIndex) => {
      const defs = chain.defs;
      let lo = 0;
      let hi = defs.length - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (defs[mid].nal.index <= nalIndex) {
          found = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (found < 0) found = 0;
      return defs[found];
    };
    const spsAt = (id, nalIndex) => {
      const chain = spsMap.get(id);
      if (!chain) return null;
      return defAt(chain, nalIndex).sps;
    };
    const ppsAt = (id, nalIndex) => {
      const chain = ppsMap.get(id);
      if (!chain) return null;
      return defAt(chain, nalIndex).pps;
    };

    stream.resolveSps = spsAt;
    stream.resolvePps = ppsAt;

    // ---- Third pass: group into access units ----
    const aus = [];
    let current = null;
    let seenVclInCurrent = false;

    const newAu = (nal) => {
      const au = {
        index: aus.length,
        streamLabel: stream.label,
        nals: [],
        vclNals: [],
        nonVclNals: [],
        firstNalIndex: nal.index,
        startByte: nal.startCodeStart,
        endByte: nal.payloadEnd,
        hasAud: false,
        hasSps: false,
        hasPps: false,
        seiPayloads: [],
        recoveryPoint: null,
      };
      aus.push(au);
      return au;
    };

    for (let i = 0; i < nals.length; i++) {
      const nal = nals[i];
      const type = nal.type;
      if (type === 0 || type > 23) {
        stream.warnings.push({
          kind: 'UNKNOWN_NAL',
          stream: stream.label,
          nalIndex: nal.index,
          byteOffset: nal.payloadStart,
          message: '未识别的 NAL 类型 ' + type + '，原样保留',
        });
        if (!current) current = newAu(nal);
        current.nals.push(nal);
        current.nonVclNals.push(nal);
        current.endByte = nal.payloadEnd;
        continue;
      }

      if (isVcl(type)) {
        // Determine whether this VCL starts a new AU.
        let startsNew = false;
        let sh = null;
        const nalIndex = nal.index;
        const parseCtx = {
          sps: { get: (id) => spsAt(id, nalIndex) },
          pps: { get: (id) => ppsAt(id, nalIndex) },
          idrFlag: type === 5,
          nal_ref_idc: nal.nal_ref_idc,
        };
        try {
          sh = P.parseSliceHeader(nal.rbsp, parseCtx);
        } catch (e) {
          throw withOffset(e, stream, nal, '条带头解析失败');
        }
        nal.sliceHeader = sh;
        nal.au = null;

        if (!current || !seenVclInCurrent) {
          startsNew = !current;
        } else {
          const prevSh = current.firstSliceHeader;
          if (sh.frame_num !== prevSh.frame_num) startsNew = true;
          else if (sh.pic_parameter_set_id !== prevSh.pic_parameter_set_id) startsNew = true;
          else if ((sh.nal_ref_idc === 0) !== (prevSh.nal_ref_idc === 0)) startsNew = true;
          else if (sh.idr !== prevSh.idr) startsNew = true;
          else if (sh.idr && prevSh.idr && sh.idr_pic_id !== prevSh.idr_pic_id) startsNew = true;
          else if (sh.sps.pic_order_cnt_type === 0 && sh.pic_order_cnt_lsb !== prevSh.pic_order_cnt_lsb) startsNew = true;
        }

        if (startsNew || !current) {
          current = newAu(nal);
          seenVclInCurrent = false;
          current.firstSliceHeader = sh;
        }
        if (!seenVclInCurrent) {
          seenVclInCurrent = true;
          current.firstSliceHeader = sh;
        }
        current.nals.push(nal);
        current.vclNals.push(nal);
        current.endByte = nal.payloadEnd;
        nal.au = current;
        continue;
      }

      // Non-VCL NAL: boundary rules.
      if (seenVclInCurrent && isNonVclAuBoundary(type)) {
        current = newAu(nal);
        seenVclInCurrent = false;
      } else if (!current) {
        current = newAu(nal);
      }
      current.nals.push(nal);
      current.nonVclNals.push(nal);
      current.endByte = nal.payloadEnd;

      if (type === 9) current.hasAud = true;
      else if (type === 7) current.hasSps = true;
      else if (type === 8) current.hasPps = true;
      else if (type === 6) {
        let payloads;
        try {
          payloads = P.parseSEI(nal.rbsp);
        } catch (e) {
          throw withOffset(e, stream, nal, 'SEI 解析失败');
        }
        nal.seiPayloads = payloads;
        current.seiPayloads = current.seiPayloads.concat(payloads);
        const rp = payloads.find((p) => p.payloadType === 6);
        if (rp) current.recoveryPoint = rp;
      }
    }

    // Finalize AU metadata
    stream.aus = aus;
    for (const au of aus) {
      au.firstSliceHeader = au.vclNals.length ? au.vclNals[0].sliceHeader : null;
      au.isVcl = au.vclNals.length > 0;
      au.isIdr = au.isVcl && au.vclNals.every((n) => n.type === 5);
      au.isI = au.isVcl && au.vclNals.every((n) => n.sliceHeader.slice_type_mod5 === 2 || n.sliceHeader.slice_type_mod5 === 4);
      au.allRef = au.vclNals.every((n) => n.nal_ref_idc !== 0);
      au.anyRef = au.vclNals.some((n) => n.nal_ref_idc !== 0);
      au.sliceCount = au.vclNals.length;
      au.hasRecoveryPoint = !!au.recoveryPoint;
      au.frame_num = au.firstSliceHeader ? au.firstSliceHeader.frame_num : null;
      au.pps_id = au.firstSliceHeader ? au.firstSliceHeader.pic_parameter_set_id : null;
      au.sps_id = au.firstSliceHeader ? au.firstSliceHeader.pps.seq_parameter_set_id : null;
      au.idr_pic_id = au.firstSliceHeader && au.firstSliceHeader.idr ? au.firstSliceHeader.idr_pic_id : null;
      au.poc = null;
      au.pocState = null;
    }

    // ---- POC computation over the stream ----
    computePoc(stream, aus);

    // ---- Display order ----
    // POC resets at every IDR, so display order is computed per POC epoch
    // (the pictures between two IDRs), POC-sorted inside each epoch.
    let epoch = -1;
    let epochMembers = [];
    let displayCounter = 0;
    const flushEpoch = () => {
      epochMembers
        .map((au, i) => ({ au, i }))
        .sort((a, b) => (a.au.poc - b.au.poc) || (a.i - b.i))
        .forEach((e, idx) => {
          e.au.displayOrder = displayCounter++;
          e.au.displayEpoch = epoch;
          e.au.displayOrderInEpoch = idx;
        });
      epochMembers = [];
    };
    for (const au of aus) {
      if (!au.isVcl) continue;
      if (au.isIdr) {
        flushEpoch();
        epoch++;
      }
      epochMembers.push(au);
    }
    flushEpoch();

    return stream;
  };

  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  M.bytesEqual = bytesEqual;

  function withOffset(e, stream, nal, prefix) {
    if (e && e.name === 'AVCError') {
      e.details = Object.assign(
        { stream: stream.label, nalIndex: nal.index, byteOffset: nal.payloadStart, nalType: nal.type },
        e.details || {}
      );
      e.message = prefix + '：' + e.message;
      return e;
    }
    return B.error(prefix + '：' + (e && e.message ? e.message : String(e)), 'PARSE_FAILED', {
      stream: stream.label,
      nalIndex: nal.index,
      byteOffset: nal.payloadStart,
      nalType: nal.type,
    });
  }
  M.withOffset = withOffset;

  /**
   * POC per §8.2.1 for pic_order_cnt_type 0 and 2 (type 1 unsupported by the
   * subset, but computed conservatively if encountered).
   */
  function computePoc(stream, aus) {
    let prevPocMsb = 0;
    let prevPocLsb = 0;
    let prevFrameNum = 0;
    let prevFrameNumOffset = 0;
    let prevTpo = 0;
    let firstAfterIdr = true;

    for (const au of aus) {
      if (!au.isVcl) continue;
      const sh = au.firstSliceHeader;
      const sps = sh.sps;
      let poc = null;
      if (sh.idr) {
        prevPocMsb = 0;
        prevPocLsb = 0;
        if (sps.pic_order_cnt_type === 0) {
          poc = 0;
          prevPocLsb = 0;
        } else if (sps.pic_order_cnt_type === 2) {
          prevFrameNumOffset = 0;
          prevFrameNum = 0;
          poc = 0;
        } else {
          prevFrameNum = 0;
          poc = 0;
        }
        firstAfterIdr = false;
        au.poc = poc;
        au.pocState = { type: sps.pic_order_cnt_type, reset: true };
        continue;
      }
      if (sps.pic_order_cnt_type === 0) {
        const maxLsb = 1 << (sps.log2_max_pic_order_cnt_lsb_minus4 + 4);
        const half = maxLsb / 2;
        let msb;
        const lsb = sh.pic_order_cnt_lsb;
        if (!firstAfterIdr) {
          if (lsb < prevPocLsb && prevPocLsb - lsb >= half) msb = prevPocMsb + maxLsb;
          else if (lsb > prevPocLsb && lsb - prevPocLsb > half) msb = prevPocMsb - maxLsb;
          else msb = prevPocMsb;
        } else {
          msb = 0;
        }
        poc = msb + lsb;
        au.poc = poc;
        au.pocState = { type: 0, msb, lsb, prevPocLsb, prevPocMsb };
        // §8.2.1.1: prevPicOrderCnt* are taken from the previous *reference* picture.
        if (au.anyRef) {
          prevPocMsb = msb;
          prevPocLsb = lsb;
        }
      } else if (sps.pic_order_cnt_type === 2) {
        const maxFrameNum = 1 << (sps.log2_max_frame_num_minus4 + 4);
        let frameNumOffset;
        if (firstAfterIdr) frameNumOffset = 0;
        else if (prevFrameNum > sh.frame_num) frameNumOffset = prevFrameNumOffset + maxFrameNum;
        else frameNumOffset = prevFrameNumOffset;
        const tempPicOrderCnt = 2 * (frameNumOffset + sh.frame_num) - (au.anyRef ? 0 : 1);
        poc = tempPicOrderCnt;
        au.poc = poc;
        au.pocState = { type: 2, frameNumOffset, tempPicOrderCnt };
        prevFrameNumOffset = frameNumOffset;
        prevFrameNum = sh.frame_num;
      } else {
        // type 1: not in the supported subset. Compute a monotonic placeholder.
        poc = firstAfterIdr ? 0 : prevTpo + 2;
        au.poc = poc;
        au.pocState = { type: 1, unsupported: true };
      }
      prevTpo = poc === null ? prevTpo : poc;
      firstAfterIdr = false;
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
