/* Synthetic H.264 stream builder for tests (headers only; payload bits are filler). */
'use strict';

function loadAVC() {
  const root = globalThis;
  for (const f of ['bitstream', 'parser', 'demux', 'model', 'exporter', 'verify']) {
    require('../js/' + f + '.js');
  }
  return root.AVC;
}

const AVC = loadAVC();
const B = AVC.Bitstream;

function rbspFromWriter(w, trailing) {
  // trailing=true appends rbsp_stop_one_bit + zero alignment.
  if (trailing) {
    w.writeBit(1);
    w.byteAlignZero();
  }
  return w.finish();
}

function buildSps(opts) {
  const o = Object.assign({
    id: 0,
    profile: 66,
    level: 31,
    log2MaxFrameNumMinus4: 0,
    pocType: 0,
    log2MaxPocLsbMinus4: 2,
    maxRefFrames: 2,
    widthMbs: 2,
    heightMapUnits: 2,
    vui: false,
  }, opts);
  const w = new B.BitWriter();
  w.writeBits(8, o.profile);
  w.writeBits(8, 0);
  w.writeBits(8, o.level);
  w.writeUE(o.id);
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(o.profile)) {
    w.writeUE(1); // chroma_format_idc
    w.writeUE(0);
    w.writeUE(0);
    w.writeBit(0);
    w.writeBit(0);
  }
  w.writeUE(o.log2MaxFrameNumMinus4);
  w.writeUE(o.pocType);
  if (o.pocType === 0) w.writeUE(o.log2MaxPocLsbMinus4);
  w.writeUE(o.maxRefFrames);
  w.writeBit(0); // gaps_in_frame_num_value_allowed_flag
  w.writeUE(o.widthMbs - 1);
  w.writeUE(o.heightMapUnits - 1);
  w.writeBit(1); // frame_mbs_only_flag
  w.writeBit(1); // direct_8x8_inference_flag
  w.writeBit(0); // frame_cropping_flag
  w.writeBit(o.vui ? 1 : 0);
  if (o.vui) {
    w.writeBit(0); // aspect_ratio_info_present_flag
    w.writeBit(0); // overscan_info_present_flag
    w.writeBit(0); // video_signal_type_present_flag
    w.writeBit(0); // chroma_loc_info_present_flag
    w.writeBit(1); // timing_info_present_flag
    w.writeBits(32, 1);
    w.writeBits(32, 50);
    w.writeBit(1); // fixed_frame_rate_flag
    w.writeBit(0); // nal_hrd
    w.writeBit(0); // vcl_hrd
    w.writeBit(0); // pic_struct_present_flag
    w.writeBit(0); // bitstream_restriction_flag
  }
  const rbsp = rbspFromWriter(w, true);
  return { header: 0x67, rbsp };
}

function buildPps(opts) {
  const o = Object.assign({
    id: 0,
    spsId: 0,
    entropy: 0,
    bottomField: 0,
    numRefL0: 0,
    numRefL1: 0,
    weightedPred: 0,
    weightedBipred: 0,
    deblock: 1,
    constrainedIntra: 0,
  }, opts);
  const w = new B.BitWriter();
  w.writeUE(o.id);
  w.writeUE(o.spsId);
  w.writeBit(o.entropy);
  w.writeBit(o.bottomField);
  w.writeUE(0); // num_slice_groups_minus1
  w.writeUE(o.numRefL0);
  w.writeUE(o.numRefL1);
  w.writeBit(o.weightedPred);
  w.writeBits(2, o.weightedBipred);
  w.writeSE(0); // pic_init_qp_minus26
  w.writeSE(0);
  w.writeSE(0);
  w.writeBit(o.deblock);
  w.writeBit(o.constrainedIntra);
  w.writeBit(0); // redundant_pic_cnt_present_flag
  const rbsp = rbspFromWriter(w, true);
  return { header: 0x68, rbsp };
}

/**
 * Build one slice NAL. `dataBytes` is filler payload.
 * opts: { idr, refIdc, sliceType, ppsId, frameNum, idrPicId, pocLsb,
 *         entropy, headerBitsExtra, dataBytes }
 */
function buildSlice(opts) {
  const o = Object.assign({
    idr: false, refIdc: 2, sliceType: 5, ppsId: 0, frameNum: 0, idrPicId: 0,
    pocLsb: 0, entropy: 0, dataBytes: 8, firstMb: 0,
    frameNumBits: 4, pocLsbBits: 6, pocType: 0,
  }, opts);
  const mod5 = o.sliceType % 5;
  const w = new B.BitWriter();
  w.writeUE(o.firstMb);
  w.writeUE(o.sliceType);
  w.writeUE(o.ppsId);
  w.writeBits(o.frameNumBits || 4, o.frameNum); // log2_max_frame_num_minus4 + 4
  if (o.idr) w.writeUE(o.idrPicId);
  if (o.pocType !== 2) w.writeBits(o.pocLsbBits || 6, o.pocLsb);
  if (mod5 === 1) w.writeBit(1); // direct_spatial_mv_pred_flag
  if (mod5 === 0 || mod5 === 1) w.writeBit(0); // num_ref_idx_active_override_flag
  if (mod5 !== 2 && mod5 !== 4) w.writeBit(0); // ref_pic_list_modification_flag_l0
  if (mod5 === 1) w.writeBit(0); // ref_pic_list_modification_flag_l1
  if (o.refIdc !== 0) {
    if (o.idr) {
      w.writeBit(0); // no_output_of_prior_pics_flag
      w.writeBit(0); // long_term_reference_flag
    } else {
      w.writeBit(0); // adaptive_ref_pic_marking_mode_flag
    }
  }
  if (o.entropy && mod5 !== 2 && mod5 !== 4) w.writeUE(0); // cabac_init_idc
  w.writeSE(0); // slice_qp_delta
  if (!o.noDeblockFields) w.writeUE(1); // disable_deblocking_filter_idc (deblock present in generated PPS)
  if (o.entropy) {
    w.fillOnesToByteAlign();
    for (let i = 0; i < o.dataBytes; i++) w.writeBits(8, (i * 37 + 11) & 0xff);
  } else {
    for (let i = 0; i < o.dataBytes; i++) w.writeBits(8, (i * 53 + 7) & 0xff);
    w.writeBit(1);
    w.byteAlignZero();
  }
  const rbsp = w.finish();
  return {
    header: (o.refIdc << 5) | (o.idr ? 5 : 1),
    rbsp,
  };
}

function buildAud() {
  const w = new B.BitWriter();
  w.writeBits(8, 0x10);
  w.writeBit(1);
  w.byteAlignZero();
  return { header: 0x09, rbsp: w.finish() };
}

function buildSeiRecovery(opts) {
  const o = Object.assign({ recoveryFrameCnt: 0, exact: 0, broken: 0, changing: 0 }, opts);
  const w = new B.BitWriter();
  w.writeUE(o.recoveryFrameCnt);
  w.writeBit(o.exact);
  w.writeBit(o.broken);
  w.writeBits(2, o.changing);
  w.byteAlignZero();
  const body = w.finish();
  const out = new Uint8Array(body.length + 2);
  out[0] = 6; // payloadType
  out[1] = body.length; // payloadSize
  out.set(body, 2);
  return { header: 0x06, rbsp: out };
}

/** Build an Annex B byte stream from NAL descriptors. */
function annexB(nals) {
  const parts = [];
  for (const nal of nals) {
    const ebsp = B.escape(nal.rbsp);
    parts.push(new Uint8Array([0, 0, 0, 1, nal.header]));
    parts.push(ebsp);
  }
  return AVC.Exporter.concat(parts);
}

/** Build the project's AVCC container from parameter sets + NALs. */
function avcc(spsList, ppsList, bodyNals, lengthSize) {
  const ls = lengthSize || 4;
  const lsMinus1 = ls - 1;
  // avcC
  const spsEntries = spsList.map((p) => {
    const ebsp = B.escape(p.rbsp);
    return { header: p.header, bytes: new Uint8Array([p.header, ...ebsp]) };
  });
  const ppsEntries = ppsList.map((p) => {
    const ebsp = B.escape(p.rbsp);
    return { header: p.header, bytes: new Uint8Array([p.header, ...ebsp]) };
  });
  let cap = 7;
  for (const e of spsEntries) cap += 2 + e.bytes.length;
  for (const e of ppsEntries) cap += 2 + e.bytes.length;
  const cfg = new Uint8Array(cap);
  let p = 0;
  cfg[p++] = 1;
  cfg[p++] = 66;
  cfg[p++] = 0;
  cfg[p++] = 31;
  cfg[p++] = 0xfc | lsMinus1;
  cfg[p++] = 0xe0 | spsEntries.length;
  for (const e of spsEntries) {
    cfg[p++] = (e.bytes.length >> 8) & 0xff;
    cfg[p++] = e.bytes.length & 0xff;
    cfg.set(e.bytes, p);
    p += e.bytes.length;
  }
  cfg[p++] = ppsEntries.length;
  for (const e of ppsEntries) {
    cfg[p++] = (e.bytes.length >> 8) & 0xff;
    cfg[p++] = e.bytes.length & 0xff;
    cfg.set(e.bytes, p);
    p += e.bytes.length;
  }
  const head = new Uint8Array(8);
  head.set([0x41, 0x56, 0x43, 0x43], 0);
  head[4] = (cfg.length >>> 24) & 0xff;
  head[5] = (cfg.length >>> 16) & 0xff;
  head[6] = (cfg.length >>> 8) & 0xff;
  head[7] = cfg.length & 0xff;
  const parts = [head, cfg];
  for (const nal of bodyNals) {
    const ebsp = B.escape(nal.rbsp);
    const len = 1 + ebsp.length;
    const lb = new Uint8Array(ls);
    for (let i = 0; i < ls; i++) {
      lb[ls - 1 - i] = Math.floor(len / Math.pow(256, i)) & 0xff;
    }
    parts.push(lb, new Uint8Array([nal.header]), ebsp);
  }
  return AVC.Exporter.concat(parts);
}

function buildStream(spec) {
  const nals = [];
  const spsList = spec.sps || [];
  const ppsList = spec.pps || [];
  for (const s of spsList) nals.push(s);
  for (const p of ppsList) nals.push(p);
  nals.push(...(spec.nals || []));
  return annexB(nals);
}

function buildModel(bytes, label) {
  const d = AVC.Demux.parseAnnexB(bytes, label || 's');
  return AVC.Model.buildStream(d.nals, { streamLabel: label || 's', warnings: d.warnings });
}

function buildModelAvcc(bytes, label) {
  const d = AVC.Demux.parseAVCC(bytes, label || 's');
  return AVC.Model.buildStream(d.nals, { streamLabel: label || 's', warnings: d.warnings });
}

module.exports = {
  AVC,
  B,
  buildSps,
  buildPps,
  buildSlice,
  buildAud,
  buildSeiRecovery,
  annexB,
  avcc,
  buildStream,
  buildModel,
  buildModelAvcc,
};
