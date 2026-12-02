/* H.264 parameter-set / SEI / slice-header parsing (ISO/IEC 14496-10 subset). */
(function (root) {
  'use strict';
  const AVC = root.AVC || (root.AVC = {});
  const B = AVC.Bitstream;

  const P = (AVC.Parser = AVC.Parser || {});

  P.SCALING_LIST_4X4 = 0;
  P.SCALING_LIST_8X8 = 1;

  function readScalingList(r, size) {
    let lastScale = 8;
    let nextScale = 8;
    const out = [];
    for (let j = 0; j < size; j++) {
      if (nextScale !== 0) {
        const delta = r.readSE();
        nextScale = (lastScale + delta + 256) % 256;
      }
      out.push(nextScale === 0 ? lastScale : nextScale);
      lastScale = out[j];
    }
    return out;
  }

  function parseHRD(r) {
    const cpbCntMinus1 = r.readUE();
    r.readBits(4);
    r.readBits(4);
    for (let i = 0; i <= cpbCntMinus1; i++) {
      r.readUE();
      r.readUE();
      r.readBit();
    }
    r.readBits(5);
    r.readBits(5);
    r.readBits(5);
    r.readBits(5);
  }

  function parseVUI(r) {
    const vui = { present: true };
    if (r.readBit()) {
      vui.aspect_ratio_idc = r.readBits(8);
      if (vui.aspect_ratio_idc === 255) {
        vui.sar_width = r.readBits(16);
        vui.sar_height = r.readBits(16);
      }
    }
    if (r.readBit()) r.readBit(); // overscan_appropriate_flag
    if (r.readBit()) {
      r.readBits(3);
      r.readBit();
      if (r.readBit()) r.readBits(24);
    }
    if (r.readBit()) {
      r.readUE();
      r.readUE();
    }
    if (r.readBit()) {
      vui.num_units_in_tick = r.readBits(32);
      vui.time_scale = r.readBits(32);
      vui.fixed_frame_rate_flag = r.readBit();
    }
    const nalHrd = r.readBit();
    if (nalHrd) parseHRD(r);
    const vclHrd = r.readBit();
    if (vclHrd) parseHRD(r);
    if (nalHrd || vclHrd) r.readBit(); // low_delay_hrd_flag
    vui.pic_struct_present_flag = r.readBit();
    if (r.readBit()) {
      r.readBit();
      r.readUE();
      r.readUE();
      r.readUE();
      r.readUE();
    }
    return vui;
  }

  /** Parse an SPS RBSP (starting at profile_idc; NAL header already stripped). */
  P.parseSPS = function (rbsp) {
    const r = new B.BitReader(rbsp);
    const sps = { rbsp };
    sps.profile_idc = r.readBits(8);
    sps.constraint_set_flags = r.readBits(8);
    sps.level_idc = r.readBits(8);
    const idStart = r.pos;
    sps.seq_parameter_set_id = r.readUE();
    const idEnd = r.pos;
    sps.idSpan = { start: idStart, end: idEnd };

    sps.chroma_format_idc = 1;
    sps.separate_colour_plane_flag = 0;
    sps.bit_depth_luma_minus8 = 0;
    sps.bit_depth_chroma_minus8 = 0;
    const HIGH = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];
    if (HIGH.indexOf(sps.profile_idc) >= 0) {
      sps.chroma_format_idc = r.readUE();
      if (sps.chroma_format_idc === 3) sps.separate_colour_plane_flag = r.readBit();
      sps.bit_depth_luma_minus8 = r.readUE();
      sps.bit_depth_chroma_minus8 = r.readUE();
      r.readBit(); // qpprime_y_zero_transform_bypass_flag
      if (r.readBit()) {
        const count = sps.chroma_format_idc !== 3 ? 8 : 12;
        sps.scalingList = [];
        for (let i = 0; i < count; i++) {
          if (r.readBit()) {
            sps.scalingList[i] = readScalingList(r, i < 6 ? 16 : 64);
          }
        }
      }
    }
    sps.log2_max_frame_num_minus4 = r.readUE();
    sps.pic_order_cnt_type = r.readUE();
    sps.offset_for_non_ref_pic = 0;
    sps.delta_pic_order_always_zero_flag = 0;
    if (sps.pic_order_cnt_type === 0) {
      sps.log2_max_pic_order_cnt_lsb_minus4 = r.readUE();
    } else if (sps.pic_order_cnt_type === 1) {
      sps.delta_pic_order_always_zero_flag = r.readBit();
      sps.offset_for_non_ref_pic = r.readSE();
      sps.offset_for_top_to_bottom_field = r.readSE();
      const n = r.readUE();
      sps.offset_for_ref_frame = [];
      for (let i = 0; i < n; i++) sps.offset_for_ref_frame.push(r.readSE());
    }
    sps.max_num_ref_frames = r.readUE();
    sps.gaps_in_frame_num_value_allowed_flag = r.readBit();
    sps.pic_width_in_mbs_minus1 = r.readUE();
    sps.pic_height_in_map_units_minus1 = r.readUE();
    sps.frame_mbs_only_flag = r.readBit();
    sps.mb_adaptive_frame_field_flag = 0;
    if (!sps.frame_mbs_only_flag) sps.mb_adaptive_frame_field_flag = r.readBit();
    sps.direct_8x8_inference_flag = r.readBit();
    sps.frame_cropping_flag = r.readBit();
    sps.crop = { left: 0, right: 0, top: 0, bottom: 0 };
    if (sps.frame_cropping_flag) {
      sps.crop.left = r.readUE();
      sps.crop.right = r.readUE();
      sps.crop.top = r.readUE();
      sps.crop.bottom = r.readUE();
    }
    sps.vui = null;
    if (r.readBit()) sps.vui = parseVUI(r);
    sps.width = (sps.pic_width_in_mbs_minus1 + 1) * 16;
    sps.height = (sps.pic_height_in_map_units_minus1 + 1) * 16 * (2 - sps.frame_mbs_only_flag);
    return sps;
  };

  /** Parse a PPS RBSP. */
  P.parsePPS = function (rbsp) {
    const r = new B.BitReader(rbsp);
    const pps = { rbsp };
    pps.num_slice_groups_minus1 = 0;
    pps.redundant_pic_cnt_present_flag = 0;
    pps.transform_8x8_mode_flag = 0;
    let s = r.pos;
    pps.pic_parameter_set_id = r.readUE();
    pps.picIdSpan = { start: s, end: r.pos };
    s = r.pos;
    pps.seq_parameter_set_id = r.readUE();
    pps.spsIdSpan = { start: s, end: r.pos };
    pps.entropy_coding_mode_flag = r.readBit();
    pps.bottom_field_pic_order_in_frame_present_flag = r.readBit();
    pps.num_slice_groups_minus1 = r.readUE();
    if (pps.num_slice_groups_minus1 > 0) {
      // Parse enough to stay spec-compliant for rejection reporting.
      throw B.error('不支持 num_slice_groups_minus1 > 0 的 PPS（子集限制）', 'UNSUPPORTED_SLICE_GROUPS');
    }
    pps.num_ref_idx_l0_default_active_minus1 = r.readUE();
    pps.num_ref_idx_l1_default_active_minus1 = r.readUE();
    pps.weighted_pred_flag = r.readBit();
    pps.weighted_bipred_idc = r.readBits(2);
    pps.pic_init_qp_minus26 = r.readSE();
    pps.pic_init_qs_minus26 = r.readSE();
    pps.chroma_qp_index_offset = r.readSE();
    pps.deblocking_filter_control_present_flag = r.readBit();
    pps.constrained_intra_pred_flag = r.readBit();
    pps.redundant_pic_cnt_present_flag = r.readBit();
    if (pps.redundant_pic_cnt_present_flag) {
      throw B.error('不支持 redundant_pic_cnt_present_flag == 1 的 PPS（子集限制）', 'UNSUPPORTED_REDUNDANT');
    }
    pps.transform_8x8_mode_flag = 0;
    pps.second_chroma_qp_index_offset = pps.chroma_qp_index_offset;
    if (r.moreRbspData()) {
      pps.transform_8x8_mode_flag = r.readBit();
      if (r.readBit()) {
        const count = 6 + (pps.transform_8x8_mode_flag ? 6 : 0);
        for (let i = 0; i < count; i++) {
          if (r.readBit()) {
            pps.scalingList = pps.scalingList || [];
            pps.scalingList[i] = readScalingList(r, i < 6 ? 16 : 64);
          }
        }
      }
      pps.second_chroma_qp_index_offset = r.readSE();
    }
    return pps;
  };

  /** Parse SEI NAL RBSP into payload descriptors. */
  P.parseSEI = function (rbsp) {
    const out = [];
    let i = 0;
    while (i < rbsp.length) {
      let payloadType = 0;
      while (i < rbsp.length && rbsp[i] === 0xff) {
        payloadType += 255;
        i++;
      }
      if (i >= rbsp.length) break;
      payloadType += rbsp[i++];
      let payloadSize = 0;
      while (i < rbsp.length && rbsp[i] === 0xff) {
        payloadSize += 255;
        i++;
      }
      if (i >= rbsp.length) break;
      payloadSize += rbsp[i++];
      if (i + payloadSize > rbsp.length) {
        throw B.error('SEI 载荷长度越界', 'SEI_TRUNCATED', { payloadType, payloadSize });
      }
      const body = rbsp.subarray(i, i + payloadSize);
      const payload = { payloadType, payloadSize, body };
      if (payloadType === 6 && payloadSize > 0) {
        const r = new B.BitReader(body);
        payload.recovery_frame_cnt = r.readUE();
        payload.exact_match_flag = r.readBit();
        payload.broken_link_flag = r.readBit();
        payload.changing_slice_group_idc = r.readBits(2);
      }
      out.push(payload);
      i += payloadSize;
    }
    return out;
  };

  /**
   * Parse a slice header. `rbsp` excludes NAL header. `ctx` supplies SPS/PPS.
   * Returns parsed fields plus headerEndBit (bit offset within RBSP).
   */
  P.parseSliceHeader = function (rbsp, ctx) {
    const r = new B.BitReader(rbsp);
    const sh = { rbsp };
    sh.first_mb_in_slice = r.readUE();
    sh.slice_type = r.readUE();
    sh.slice_type_mod5 = sh.slice_type % 5;
    const ppsStart = r.pos;
    sh.pic_parameter_set_id = r.readUE();
    sh.ppsIdSpan = { start: ppsStart, end: r.pos };
    const pps = ctx.pps.get(sh.pic_parameter_set_id);
    if (!pps) throw B.error('条带引用了不存在的 PPS ' + sh.pic_parameter_set_id, 'MISSING_PPS', { ppsId: sh.pic_parameter_set_id });
    const sps = ctx.sps.get(pps.seq_parameter_set_id);
    if (!sps) throw B.error('PPS ' + pps.pic_parameter_set_id + ' 引用了不存在的 SPS ' + pps.seq_parameter_set_id, 'MISSING_SPS', { spsId: pps.seq_parameter_set_id });
    sh.pps = pps;
    sh.sps = sps;
    sh.entropy_coding_mode_flag = pps.entropy_coding_mode_flag;
    sh.idr = ctx.idrFlag;
    sh.nal_ref_idc = ctx.nal_ref_idc;

    if (sps.separate_colour_plane_flag) sh.colour_plane_id = r.readBits(2);
    sh.frame_num = r.readBits(sps.log2_max_frame_num_minus4 + 4);
    sh.field_pic_flag = 0;
    sh.bottom_field_flag = 0;
    if (!sps.frame_mbs_only_flag) {
      sh.field_pic_flag = r.readBit();
      if (sh.field_pic_flag) sh.bottom_field_flag = r.readBit();
    }
    if (sh.idr) {
      const s = r.pos;
      sh.idr_pic_id = r.readUE();
      sh.idrPicIdSpan = { start: s, end: r.pos };
    } else {
      sh.idr_pic_id = null;
    }
    sh.pic_order_cnt_lsb = 0;
    sh.delta_pic_order_cnt_bottom = 0;
    if (sps.pic_order_cnt_type === 0) {
      sh.pic_order_cnt_lsb = r.readBits(sps.log2_max_pic_order_cnt_lsb_minus4 + 4);
      if (pps.bottom_field_pic_order_in_frame_present_flag && !sh.field_pic_flag) {
        sh.delta_pic_order_cnt_bottom = r.readSE();
      }
    }
    sh.delta_pic_order_cnt = [0, 0];
    if (sps.pic_order_cnt_type === 1 && !sps.delta_pic_order_always_zero_flag) {
      sh.delta_pic_order_cnt[0] = r.readSE();
      if (pps.bottom_field_pic_order_in_frame_present_flag && !sh.field_pic_flag) {
        sh.delta_pic_order_cnt[1] = r.readSE();
      }
    }
    sh.redundant_pic_cnt = 0;
    if (pps.redundant_pic_cnt_present_flag) sh.redundant_pic_cnt = r.readUE();
    if (sh.slice_type_mod5 === 1) sh.direct_spatial_mv_pred_flag = r.readBit();
    sh.num_ref_idx_l0_active_minus1 = pps.num_ref_idx_l0_default_active_minus1;
    sh.num_ref_idx_l1_active_minus1 = pps.num_ref_idx_l1_default_active_minus1;
    // P (0), SP (3) and B (1) all carry num_ref_idx_active_override_flag.
    if (sh.slice_type_mod5 === 0 || sh.slice_type_mod5 === 1 || sh.slice_type_mod5 === 3) {
      if (r.readBit()) {
        sh.num_ref_idx_l0_active_minus1 = r.readUE();
        if (sh.slice_type_mod5 === 1) sh.num_ref_idx_l1_active_minus1 = r.readUE();
      }
    }
    // ref_pic_list_modification
    if (sh.slice_type_mod5 !== 2 && sh.slice_type_mod5 !== 4) {
      if (r.readBit()) {
        let idc;
        do {
          idc = r.readUE();
          if (idc !== 3) r.readUE();
        } while (idc !== 3);
      }
    }
    if (sh.slice_type_mod5 === 1) {
      if (r.readBit()) {
        let idc;
        do {
          idc = r.readUE();
          if (idc !== 3) r.readUE();
        } while (idc !== 3);
      }
    }
    // pred_weight_table
    const isP = sh.slice_type_mod5 === 0;
    const isB = sh.slice_type_mod5 === 1;
    const isSP = sh.slice_type_mod5 === 3;
    if ((pps.weighted_pred_flag && (isP || isSP)) || (pps.weighted_bipred_idc === 1 && isB)) {
      const lumaDenom = r.readUE();
      const chromaDenom = sps.chroma_format_idc !== 0 ? r.readUE() : 0;
      const readWeights = (idxCount) => {
        for (let i = 0; i <= idxCount; i++) {
          if (r.readBit()) {
            r.readSE();
            r.readSE();
          }
          if (sps.chroma_format_idc !== 0 && r.readBit()) {
            for (let j = 0; j < 4; j++) r.readSE();
          }
        }
      };
      readWeights(sh.num_ref_idx_l0_active_minus1);
      if (isB) readWeights(sh.num_ref_idx_l1_active_minus1);
      void lumaDenom;
      void chromaDenom;
    }
    // dec_ref_pic_marking
    sh.adaptive_ref_pic_marking_mode_flag = 0;
    if (ctx.nal_ref_idc !== 0) {
      if (sh.idr) {
        sh.no_output_of_prior_pics_flag = r.readBit();
        sh.long_term_reference_flag = r.readBit();
      } else {
        sh.adaptive_ref_pic_marking_mode_flag = r.readBit();
        if (sh.adaptive_ref_pic_marking_mode_flag) {
          let op;
          do {
            op = r.readUE();
            if (op === 1 || op === 3) r.readUE();
            if (op === 2) r.readUE();
            if (op === 3 || op === 6) r.readUE();
            if (op === 4) r.readUE();
          } while (op !== 0);
        }
      }
    }
    if (pps.entropy_coding_mode_flag && sh.slice_type_mod5 !== 2 && sh.slice_type_mod5 !== 4) {
      sh.cabac_init_idc = r.readUE();
    }
    sh.slice_qp_delta = r.readSE();
    if (isSP || sh.slice_type_mod5 === 4) {
      if (isSP) sh.sp_for_switch_flag = r.readBit();
      r.readSE(); // slice_qs_delta
    }
    sh.disable_deblocking_filter_idc = 0;
    if (pps.deblocking_filter_control_present_flag) {
      sh.disable_deblocking_filter_idc = r.readUE();
      if (sh.disable_deblocking_filter_idc !== 1) {
        sh.slice_alpha_c0_offset_div2 = r.readSE();
        sh.slice_beta_offset_div2 = r.readSE();
      }
    }
    if (pps.num_slice_groups_minus1 > 0) {
      // unreachable in supported subset
      r.readUE();
    }
    sh.headerEndBit = r.pos;
    return sh;
  };

  /** Splice a bit range in an RBSP, replacing it with the exp-Golomb code of `newValue`. */
  P.replaceUE = function (rbsp, span, newValue) {
    const w = new B.BitWriter();
    B.copyBits(w, rbsp, 0, span.start);
    w.writeUE(newValue);
    B.copyBits(w, rbsp, span.end, rbsp.length * 8);
    return w.finish();
  };

  /** Build a whole SPS/PPS RBSP with multiple UE spans replaced (all at once). */
  P.replaceSpans = function (rbsp, replacements) {
    const sorted = replacements.slice().sort((a, b) => a.span.start - b.span.start);
    const w = new B.BitWriter();
    let pos = 0;
    for (const rep of sorted) {
      B.copyBits(w, rbsp, pos, rep.span.start);
      w.writeUE(rep.value);
      pos = rep.span.end;
    }
    B.copyBits(w, rbsp, pos, rbsp.length * 8);
    return w.finish();
  };
})(typeof window !== 'undefined' ? window : globalThis);
