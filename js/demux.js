/* Demux Annex B / AVCC input into NAL units with exact byte offsets. */
(function (root) {
  'use strict';
  const AVC = root.AVC || (root.AVC = {});
  const B = AVC.Bitstream;
  const D = (AVC.Demux = AVC.Demux || {});

  const LIMITS = (D.LIMITS = {
    maxStreams: 4,
    maxTotalBytes: 64 * 1024 * 1024,
    maxNals: 200000,
  });

  D.NAL_NAMES = {
    1: '非 IDR 条带',
    2: '分区 A',
    3: '分区 B',
    4: '分区 C',
    5: 'IDR 条带',
    6: 'SEI',
    7: 'SPS',
    8: 'PPS',
    9: 'AUD',
    10: '序列结束',
    11: '流结束',
    12: '填充',
    13: 'SPS 扩展',
    14: '前缀 NAL',
    15: '子集 SPS',
    19: '辅助条带',
  };

  function isStartCodeAt(b, i) {
    return b[i] === 0 && b[i + 1] === 0 && (b[i + 2] === 1 || (b[i + 2] === 0 && b[i + 3] === 1));
  }

  function makeNal(fileBytes, startCodeStart, startCodeLen, payloadStart, payloadEnd, index) {
    const header = fileBytes[payloadStart];
    const nal = {
      index,
      startCodeStart,
      startCodeLen,
      payloadStart,
      payloadEnd,
      header,
      forbidden: (header >>> 7) & 1,
      nal_ref_idc: (header >>> 5) & 3,
      type: header & 0x1f,
      length: payloadEnd - payloadStart,
    };
    nal.ebsp = fileBytes.subarray(payloadStart + 1, payloadEnd);
    nal.rbsp = B.unescape(nal.ebsp);
    return nal;
  }

  /**
   * Annex B scan. Returns { nals, warnings }.
   * Throws AVCError with byte offset details on structurally unusable input.
   */
  D.parseAnnexB = function (bytes, streamLabel) {
    const nals = [];
    const warnings = [];
    const starts = [];
    let i = 0;
    const n = bytes.length;
    while (i + 2 < n) {
      if (bytes[i] === 0 && bytes[i + 1] === 0) {
        if (bytes[i + 2] === 1) {
          starts.push({ pos: i, len: 3 });
          i += 3;
          continue;
        }
        if (bytes[i + 2] === 0 && i + 3 < n && bytes[i + 3] === 1) {
          starts.push({ pos: i, len: 4 });
          i += 4;
          continue;
        }
      }
      i++;
    }
    if (!starts.length) {
      throw B.error('未找到 Annex B 起始码（00 00 01 / 00 00 00 01）', 'NO_START_CODE', {
        stream: streamLabel,
        byteOffset: 0,
      });
    }
    if (starts[0].pos !== 0) {
      warnings.push({
        kind: 'LEADING_GARBAGE',
        stream: streamLabel,
        byteOffset: 0,
        message: '文件开头有 ' + starts[0].pos + ' 字节位于首个起始码之前，已忽略',
      });
    }
    for (let k = 0; k < starts.length; k++) {
      const sc = starts[k];
      const payloadStart = sc.pos + sc.len;
      let payloadEnd = k + 1 < starts.length ? starts[k + 1].pos : n;
      // Trailing zero bytes before the next start code are zero_byte / trailing_zero_8bits.
      while (payloadEnd > payloadStart && bytes[payloadEnd - 1] === 0) payloadEnd--;
      if (payloadEnd <= payloadStart) {
        warnings.push({
          kind: 'EMPTY_NAL',
          stream: streamLabel,
          nalIndex: k,
          byteOffset: sc.pos,
          message: '空 NAL 单元（起始码后无数据）',
        });
        continue;
      }
      if (nals.length >= LIMITS.maxNals) {
        throw B.error('NAL 数量超过上限 ' + LIMITS.maxNals, 'TOO_MANY_NALS', {
          stream: streamLabel,
          nalIndex: nals.length,
          byteOffset: sc.pos,
        });
      }
      const nal = makeNal(bytes, sc.pos, sc.len, payloadStart, payloadEnd, nals.length);
      if (nal.forbidden) {
        throw B.error('NAL 头 forbidden_zero_bit 非 0', 'BAD_NAL_HEADER', {
          stream: streamLabel,
          nalIndex: nal.index,
          byteOffset: payloadStart,
        });
      }
      nals.push(nal);
    }
    return { nals, warnings };
  };

  /** Parse AVCDecoderConfigurationRecord, returning { lengthSize, spsList, ppsList, warnings }. */
  D.parseAvcC = function (bytes, streamLabel) {
    if (bytes.length < 7) {
      throw B.error('AVCDecoderConfigurationRecord 过短', 'AVCC_CFG_SHORT', { stream: streamLabel, byteOffset: 0 });
    }
    if (bytes[0] !== 1) {
      throw B.error('configurationVersion 必须为 1，实际 ' + bytes[0], 'AVCC_VERSION', {
        stream: streamLabel,
        byteOffset: 0,
      });
    }
    const lengthSizeMinusOne = bytes[4] & 3;
    if (![0, 1, 3].includes(lengthSizeMinusOne)) {
      throw B.error('不支持的 lengthSizeMinusOne=' + lengthSizeMinusOne, 'AVCC_LENGTH_SIZE', {
        stream: streamLabel,
        byteOffset: 4,
      });
    }
    let p = 5;
    const numSps = bytes[p++] & 0x1f;
    const spsList = [];
    for (let i = 0; i < numSps; i++) {
      if (p + 2 > bytes.length) throw B.error('avcC SPS 长度越界', 'AVCC_CFG_SHORT', { stream: streamLabel, byteOffset: p });
      const len = (bytes[p] << 8) | bytes[p + 1];
      p += 2;
      if (p + len > bytes.length) throw B.error('avcC SPS 数据越界', 'AVCC_CFG_SHORT', { stream: streamLabel, byteOffset: p });
      spsList.push({ bytes: bytes.subarray(p, p + len), offset: p, length: len });
      p += len;
    }
    if (p >= bytes.length) throw B.error('avcC 缺少 PPS 数量字段', 'AVCC_CFG_SHORT', { stream: streamLabel, byteOffset: p });
    const numPps = bytes[p++];
    const ppsList = [];
    for (let i = 0; i < numPps; i++) {
      if (p + 2 > bytes.length) throw B.error('avcC PPS 长度越界', 'AVCC_CFG_SHORT', { stream: streamLabel, byteOffset: p });
      const len = (bytes[p] << 8) | bytes[p + 1];
      p += 2;
      if (p + len > bytes.length) throw B.error('avcC PPS 数据越界', 'AVCC_CFG_SHORT', { stream: streamLabel, byteOffset: p });
      ppsList.push({ bytes: bytes.subarray(p, p + len), offset: p, length: len });
      p += len;
    }
    return { lengthSize: lengthSizeMinusOne + 1, spsList, ppsList, trailing: bytes.subarray(p) };
  };

  /**
   * Parse the project's AVCC container:
   *   "AVCC" | u32be avcC_len | AVCDecoderConfigurationRecord | length-prefixed NALs
   */
  D.parseAVCC = function (bytes, streamLabel) {
    if (bytes.length < 8) {
      throw B.error('AVCC 文件过短（不足文件头）', 'AVCC_SHORT', { stream: streamLabel, byteOffset: 0 });
    }
    if (!(bytes[0] === 0x41 && bytes[1] === 0x56 && bytes[2] === 0x43 && bytes[3] === 0x43)) {
      throw B.error('缺少 AVCC 魔数', 'AVCC_MAGIC', { stream: streamLabel, byteOffset: 0 });
    }
    const cfgLen = ((bytes[4] << 24) >>> 0) + (bytes[5] << 16) + (bytes[6] << 8) + bytes[7];
    if (cfgLen === 0 || cfgLen > bytes.length - 8) {
      throw B.error('avcC_len=' + cfgLen + ' 超出文件范围', 'AVCC_CFG_LEN', { stream: streamLabel, byteOffset: 4 });
    }
    const cfg = D.parseAvcC(bytes.subarray(8, 8 + cfgLen), streamLabel);
    const nals = [];
    const warnings = [];
    // Prepend SPS/PPS from the config record as synthetic NALs at offset 0.
    for (const item of cfg.spsList) {
      const header = item.bytes[0];
      nals.push({
        index: nals.length,
        fromConfig: true,
        configOffset: item.offset,
        startCodeStart: 0,
        startCodeLen: 0,
        payloadStart: item.offset,
        payloadEnd: item.offset + item.length,
        header,
        forbidden: (header >>> 7) & 1,
        nal_ref_idc: (header >>> 5) & 3,
        type: header & 0x1f,
        length: item.length,
        ebsp: item.bytes.subarray(1),
        rbsp: B.unescape(item.bytes.subarray(1)),
      });
    }
    for (const item of cfg.ppsList) {
      const header = item.bytes[0];
      nals.push({
        index: nals.length,
        fromConfig: true,
        configOffset: item.offset,
        startCodeStart: 0,
        startCodeLen: 0,
        payloadStart: item.offset,
        payloadEnd: item.offset + item.length,
        header,
        forbidden: (header >>> 7) & 1,
        nal_ref_idc: (header >>> 5) & 3,
        type: header & 0x1f,
        length: item.length,
        ebsp: item.bytes.subarray(1),
        rbsp: B.unescape(item.bytes.subarray(1)),
      });
    }
    let p = 8 + cfgLen;
    const lenSize = cfg.lengthSize;
    while (p < bytes.length) {
      if (p + lenSize > bytes.length) {
        warnings.push({
          kind: 'TRUNCATED_LENGTH',
          stream: streamLabel,
          nalIndex: nals.length,
          byteOffset: p,
          message: '文件末尾存在不完整的 NAL 长度前缀，已忽略',
        });
        break;
      }
      let len = 0;
      for (let i = 0; i < lenSize; i++) len = len * 256 + bytes[p + i];
      const payloadStart = p + lenSize;
      const payloadEnd = payloadStart + len;
      if (len === 0) {
        warnings.push({
          kind: 'EMPTY_NAL',
          stream: streamLabel,
          nalIndex: nals.length,
          byteOffset: p,
          message: '长度为 0 的 NAL，已忽略',
        });
        p = payloadStart;
        continue;
      }
      if (payloadEnd > bytes.length) {
        throw B.error('NAL 长度 ' + len + ' 超出文件末尾', 'AVCC_NAL_OVERRUN', {
          stream: streamLabel,
          nalIndex: nals.length,
          byteOffset: p,
        });
      }
      if (nals.length >= LIMITS.maxNals) {
        throw B.error('NAL 数量超过上限 ' + LIMITS.maxNals, 'TOO_MANY_NALS', {
          stream: streamLabel,
          nalIndex: nals.length,
          byteOffset: p,
        });
      }
      const nal = makeNal(bytes, p, lenSize, payloadStart, payloadEnd, nals.length);
      if (nal.forbidden) {
        throw B.error('NAL 头 forbidden_zero_bit 非 0', 'BAD_NAL_HEADER', {
          stream: streamLabel,
          nalIndex: nal.index,
          byteOffset: payloadStart,
        });
      }
      // AVCC payload must already be escaped per the sample convention.
      nal.avccLengthOffset = p;
      nals.push(nal);
      p = payloadEnd;
    }
    if (!nals.some((x) => x.type === 7) || !nals.some((x) => x.type === 8)) {
      warnings.push({
        kind: 'NO_PARAMSET',
        stream: streamLabel,
        message: 'AVCC 文件未包含 SPS/PPS（avcC 与码流均为空）',
      });
    }
    return { nals, warnings, lengthSize: lenSize, cfg };
  };

  /** Detect container format from filename / content. */
  D.detectFormat = function (name, bytes) {
    if (bytes.length >= 4 && bytes[0] === 0x41 && bytes[1] === 0x56 && bytes[2] === 0x43 && bytes[3] === 0x43) {
      return 'avcc';
    }
    if (/\.(avcc|avc|mp4v)$/i.test(name || '')) return 'avcc';
    return 'annexb';
  };
})(typeof window !== 'undefined' ? window : globalThis);
