/*
 * Matroska 解析：元素树、Block/四种 lacing、引用与 Cues/SeekHead 校验。
 * 所有错误按 { code, byteOffset, elementId, message } 收集；结构性损坏时立即抛出。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./ebml.js'));
  } else {
    root.Matroska = factory(root.EBML);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (EBML) {
  'use strict';

  const {
    MkvError, readVint, readId, readElementHeader, readUint, readInt, readFloat,
    elementName, isMasterId, toHex, idBytesToHex,
  } = EBML;

  const MAX_FILE_BYTES = 128 * 1024 * 1024;
  const MAX_TRACKS = 8;
  const MAX_FRAMES = 200000;

  const ID = {
    EBML: '1a45dfa3', SEGMENT: '18538067', VOID: 'ec',
    SEEKHEAD: '114d9b74', SEEK: '4dbb', SEEKID: '53ab', SEEKPOSITION: '53ac',
    INFO: '1549a966', TIMESTAMPSCALE: '2ad7b1', DURATION: '4489',
    TRACKS: '1654ae6b', TRACKENTRY: 'ae', TRACKNUMBER: 'd7', TRACKUID: '73c5',
    TRACKTYPE: '83', CODECID: '86', CODECPRIVATE: '63a2', DEFAULTDURATION: '23e383',
    CODECDELAY: '56aa', SEEKPREROLL: '56bb',
    CLUSTER: '1f43b675', TIMESTAMP: 'e7', SIMPLEBLOCK: 'a3',
    BLOCKGROUP: 'a0', BLOCK: 'a1', BLOCKDURATION: '9b', REFERENCEBLOCK: 'fb',
    DISCARDPADDING: '75a2',
    CUES: '1c53bb6b', CUEPOINT: 'bb', CUETIME: 'b3', CUETRACKPOSITIONS: 'b7',
    CUETRACK: 'f7', CUECLUSTERPOSITION: 'f1', CUERELATIVEPOSITION: 'f0',
  };

  const SEGMENT_LEVEL_IDS = new Set([
    ID.SEEKHEAD, ID.INFO, ID.TRACKS, ID.CLUSTER, ID.CUES, ID.VOID, ID.EBML,
  ]);

  class MkvParseError extends Error {
    constructor(errors, message) {
      const list = errors || [];
      super(message || (list[0] ? list[0].message : '解析失败'));
      this.name = 'MkvParseError';
      this.errors = list;
      this.code = list[0] ? list[0].code : 'PARSE_ERROR';
      this.byteOffset = list[0] ? list[0].byteOffset : 0;
      this.elementId = list[0] ? list[0].elementId : null;
    }
    toJSON() { return { code: this.code, byteOffset: this.byteOffset, elementId: this.elementId, message: this.message, errors: this.errors }; }
  }

  function err(code, byteOffset, elementId, message) {
    return { code, byteOffset, elementId: elementId == null ? null : elementId, message };
  }

  function valueOf(bytes, start, size, idHex) {
    if (size === 0) return null;
    if (size > 8) {
      if (idHex === ID.CODECPRIVATE || idHex === ID.CODECID) return null;
      return null;
    }
    if (idHex === ID.DURATION) return readFloat(bytes, start, size);
    if (idHex === ID.CODECID) return new TextDecoder('utf-8').decode(bytes.subarray(start, start + size));
    if (size === 1) return readUint(bytes, start, size);
    return readUint(bytes, start, size);
  }

  function signedValue(bytes, start, size) {
    return readInt(bytes, start, size);
  }

  function makeNode(bytes, el, idHex) {
    const node = {
      id: idHex,
      name: elementName(idHex) || null,
      offset: el.idStart,
      idLength: el.idLength,
      sizeLength: el.sizeLength,
      dataOffset: el.dataStart,
      dataSize: el.unknown ? null : el.size,
      unknown: !!el.unknown,
      children: null,
      value: null,
      valueKind: 'uint',
    };
    if (!isMasterId(idHex) && !el.unknown) {
      node.value = valueOf(bytes, el.dataStart, el.size, idHex);
      if (idHex === ID.DURATION) node.valueKind = 'float';
      if (idHex === ID.REFERENCEBLOCK || idHex === ID.DISCARDPADDING) {
        node.value = signedValue(bytes, el.dataStart, el.size);
        node.valueKind = 'int';
      }
      if (idHex === ID.TIMESTAMPSCALE || idHex === ID.DEFAULTDURATION || idHex === ID.CODECDELAY ||
          idHex === ID.SEEKPREROLL || idHex === ID.TRACKNUMBER || idHex === ID.TRACKUID ||
          idHex === ID.TRACKTYPE || idHex === ID.TIMESTAMP || idHex === ID.BLOCKDURATION ||
          idHex === ID.SEEKPOSITION || idHex === ID.CUETIME || idHex === ID.CUETRACK ||
          idHex === ID.CUECLUSTERPOSITION || idHex === ID.CUERELATIVEPOSITION) {
        node.valueKind = 'uint';
      }
      if (idHex === ID.SEEKID) {
        node.value = '0x' + idBytesToHex(bytes.subarray(el.dataStart, el.dataStart + el.size)).toUpperCase();
        node.valueKind = 'hex';
      }
    }
    return node;
  }

  function parse(bytes, options) {
    const opts = options || {};
    const errors = [];
    const doc = {
      byteLength: bytes.length,
      source: bytes,
      timestampScale: 1000000,
      durationNs: null,
      infoNode: null,
      tracks: [],
      trackMap: Map,
      clusters: [],
      blocks: [],
      cues: null,
      seekHead: null,
      tree: { ebml: null, segment: null },
      warnings: [],
      errors,
      limits: { maxFileBytes: MAX_FILE_BYTES, maxTracks: MAX_TRACKS, maxFrames: MAX_FRAMES },
    };

    if (bytes.length > MAX_FILE_BYTES) {
      errors.push(err('LIMIT_EXCEEDED', 0, null,
        '文件大小 ' + bytes.length + ' 字节超过上限 128 MiB (' + MAX_FILE_BYTES + ' 字节)'));
    }

    let pos = 0;
    const end = bytes.length;
    let segmentInfo = null;
    let ebmlNode = null;

    while (pos < end) {
      let el;
      try {
        el = readElementHeader(bytes, pos, end, { allowUnknown: true });
      } catch (e) {
        errors.push(err(e.code || 'PARSE_ERROR', e.byteOffset == null ? pos : e.byteOffset, e.elementId, e.message));
        throw new MkvParseError(errors);
      }
      const idHex = el.id;
      if (idHex === ID.EBML) {
        ebmlNode = makeNode(bytes, el, idHex);
        if (!el.unknown) {
          ebmlNode.children = [];
          parseMasterChildren(bytes, el.dataStart, el.end, ebmlNode.children, errors, 0);
        }
        pos = el.unknown ? end : el.end;
      } else if (idHex === ID.SEGMENT) {
        if (segmentInfo) {
          errors.push(err('DUPLICATE_SEGMENT', el.idStart, idHex, '文件包含多个 Segment 元素'));
        }
        segmentInfo = el;
        pos = el.unknown ? end : el.end;
      } else if (idHex === ID.VOID) {
        pos = el.unknown ? end : el.end;
      } else {
        errors.push(err('UNEXPECTED_TOP_LEVEL', el.idStart, idHex,
          '顶层出现未预期的元素 ' + (elementName(idHex) || '0x' + idHex.toUpperCase())));
        pos = el.unknown ? end : el.end;
      }
      if (el.unknown && idHex !== ID.SEGMENT) {
        // 顶层未知长度除 Segment 外都不允许
        errors.push(err('UNKNOWN_SIZE_NOT_ALLOWED', el.sizePos, idHex,
          '元素 ' + (elementName(idHex) || idHex) + ' 使用了未知长度'));
      }
    }

    if (!ebmlNode) errors.push(err('MISSING_EBML', 0, null, '缺少 EBML 文件头'));
    if (!segmentInfo) {
      errors.push(err('MISSING_SEGMENT', 0, null, '缺少 Segment 元素'));
      throw new MkvParseError(errors);
    }
    doc.tree.ebml = ebmlNode;
    doc.segmentStart = segmentInfo.idStart;
    doc.segmentDataStart = segmentInfo.dataStart;
    doc.segmentDataSize = segmentInfo.unknown ? end - segmentInfo.dataStart : segmentInfo.size;
    doc.segmentUnknownSize = !!segmentInfo.unknown;

    const segStart = segmentInfo.dataStart;
    const segEnd = segmentInfo.unknown ? end : segmentInfo.end;
    const segmentNode = {
      id: ID.SEGMENT, name: 'Segment', offset: segmentInfo.idStart,
      idLength: segmentInfo.idLength, sizeLength: segmentInfo.sizeLength,
      dataOffset: segStart, dataSize: segmentInfo.unknown ? null : segmentInfo.size,
      unknown: !!segmentInfo.unknown, children: [], value: null, valueKind: 'uint',
    };
    doc.tree.segment = segmentNode;

    // 顺序解析 Segment 直接子元素，Cluster 单独处理。
    pos = segStart;
    let clusterIndex = 0;
    let infoEl = null;
    let tracksEl = null;
    let cuesEl = null;
    let seekHeadEl = null;
    const trackEntries = [];
    const clusterRanges = [];

    while (pos < segEnd) {
      let el;
      try {
        el = readElementHeader(bytes, pos, segEnd, { allowUnknown: true });
      } catch (e) {
        errors.push(err(e.code || 'PARSE_ERROR', e.byteOffset == null ? pos : e.byteOffset, e.elementId, e.message));
        throw new MkvParseError(errors);
      }
      const idHex = el.id;
      if (idHex === ID.SEEKHEAD) {
        if (seekHeadEl) errors.push(err('DUPLICATE_ELEMENT', el.idStart, idHex, '重复的 SeekHead'));
        seekHeadEl = el;
        const node = makeNode(bytes, el, idHex);
        node.children = [];
        segmentNode.children.push(node);
        doc.seekHead = doc.seekHead || { node, entries: [] };
        doc.seekHead.node = node;
        parseSeekHead(bytes, el, doc.seekHead.entries, node.children, errors);
        pos = el.unknown ? segEnd : el.end;
      } else if (idHex === ID.INFO) {
        if (infoEl) errors.push(err('DUPLICATE_ELEMENT', el.idStart, idHex, '重复的 Info'));
        infoEl = el;
        const node = makeNode(bytes, el, idHex);
        node.children = [];
        segmentNode.children.push(node);
        doc.infoNode = node;
        pos = parseInfo(bytes, el, doc, node.children, errors);
      } else if (idHex === ID.TRACKS) {
        if (tracksEl) errors.push(err('DUPLICATE_ELEMENT', el.idStart, idHex, '重复的 Tracks'));
        tracksEl = el;
        const node = makeNode(bytes, el, idHex);
        node.children = [];
        segmentNode.children.push(node);
        doc.tracksNode = node;
        pos = parseTracks(bytes, el, doc, trackEntries, node.children, errors);
      } else if (idHex === ID.CLUSTER) {
        const cluster = {
          index: clusterIndex++,
          offset: el.idStart,
          dataStart: el.dataStart,
          dataSize: el.unknown ? null : el.size,
          unknown: !!el.unknown,
          timestampTicks: 0,
          timestampOffset: null,
          blocks: [],
          node: null,
        };
        const childNodes = [];
        const node = {
          id: ID.CLUSTER, name: 'Cluster', offset: el.idStart, idLength: el.idLength,
          sizeLength: el.sizeLength, dataOffset: el.dataStart,
          dataSize: el.unknown ? null : el.size, unknown: !!el.unknown,
          children: null, lazyCluster: cluster.index, value: null, valueKind: 'uint',
        };
        cluster.node = node;
        segmentNode.children.push(node);
        const result = parseCluster(bytes, el, cluster, doc, childNodes, errors, segEnd);
        pos = result.end;
        clusterRanges.push({ offset: el.idStart, dataStart: el.dataStart, end: result.end });
        doc.clusters.push(cluster);
      } else if (idHex === ID.CUES) {
        if (cuesEl) errors.push(err('DUPLICATE_ELEMENT', el.idStart, idHex, '重复的 Cues'));
        cuesEl = el;
        const node = makeNode(bytes, el, idHex);
        node.children = [];
        segmentNode.children.push(node);
        doc.cues = { node, points: [] };
        pos = parseCues(bytes, el, doc.cues, node.children, errors);
      } else if (idHex === ID.VOID) {
        segmentNode.children.push(makeNode(bytes, el, idHex));
        pos = el.unknown ? segEnd : el.end;
      } else {
        segmentNode.children.push(makeNode(bytes, el, idHex));
        errors.push(err('UNEXPECTED_ELEMENT', el.idStart, idHex,
          'Segment 中出现未支持的顶层元素 ' + (elementName(idHex) || '0x' + idHex.toUpperCase())));
        pos = el.unknown ? segEnd : el.end;
      }
      if (el.unknown && idHex !== ID.CLUSTER) {
        errors.push(err('UNKNOWN_SIZE_NOT_ALLOWED', el.sizePos, idHex,
          '元素 ' + (elementName(idHex) || idHex) + ' 使用了未知长度'));
      }
    }

    if (!infoEl) errors.push(err('MISSING_INFO', segStart, null, '缺少 Info 元素'));
    if (!tracksEl) errors.push(err('MISSING_TRACKS', segStart, null, '缺少 Tracks 元素'));

    finalizeTracks(doc, trackEntries, errors);
    finalizeBlocks(doc, errors);
    validateLimits(doc, errors);
    validateReferences(doc, errors);
    validateSeekHead(doc, errors);
    validateCues(doc, errors);

    if (errors.length > 0 && !opts.allowErrors) throw new MkvParseError(errors);
    return doc;
  }

  function parseMasterChildren(bytes, start, end, nodes, errors, depth) {
    let pos = start;
    while (pos < end) {
      let el;
      try {
        el = readElementHeader(bytes, pos, end, { allowUnknown: false });
      } catch (e) {
        errors.push(err(e.code || 'PARSE_ERROR', e.byteOffset == null ? pos : e.byteOffset, e.elementId, e.message));
        return;
      }
      nodes.push(makeNode(bytes, el, el.id));
      if (isMasterId(el.id)) {
        const child = nodes[nodes.length - 1];
        child.children = [];
        parseMasterChildren(bytes, el.dataStart, el.end, child.children, errors, depth + 1);
      }
      pos = el.end;
    }
  }

  function parseSeekHead(bytes, el, entries, nodes, errors) {
    let pos = el.dataStart;
    while (pos < el.end) {
      let child;
      try { child = readElementHeader(bytes, pos, el.end, {}); }
      catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); return; }
      const node = makeNode(bytes, child, child.id);
      nodes.push(node);
      if (child.id === ID.SEEK) {
        const entry = { node, offset: child.idStart, seekIdHex: null, position: null, seekIdNode: null, positionNode: null };
        let p = child.dataStart;
        while (p < child.end) {
          let c;
          try { c = readElementHeader(bytes, p, child.end, {}); }
          catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); break; }
          const cn = makeNode(bytes, c, c.id);
          node.children = node.children || [];
          node.children.push(cn);
          if (c.id === ID.SEEKID) {
            entry.seekIdHex = idBytesToHex(bytes.subarray(c.dataStart, c.dataStart + c.size));
            entry.seekIdNode = cn;
          } else if (c.id === ID.SEEKPOSITION) {
            entry.position = readUint(bytes, c.dataStart, c.size);
            entry.positionNode = cn;
          }
          p = c.end;
        }
        entries.push(entry);
      }
      pos = child.end;
    }
  }

  function parseInfo(bytes, el, doc, nodes, errors) {
    let pos = el.dataStart;
    while (pos < el.end) {
      let child;
      try { child = readElementHeader(bytes, pos, el.end, {}); }
      catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); return el.end; }
      const node = makeNode(bytes, child, child.id);
      nodes.push(node);
      if (child.id === ID.TIMESTAMPSCALE) {
        const scale = readUint(bytes, child.dataStart, child.size);
        if (scale > 0) doc.timestampScale = scale;
        else errors.push(err('INVALID_TIMESTAMP_SCALE', child.idStart, child.id, 'TimestampScale 必须大于 0'));
      } else if (child.id === ID.DURATION) {
        const d = readFloat(bytes, child.dataStart, child.size);
        if (Number.isFinite(d)) doc.durationNs = d * doc.timestampScale;
      }
      pos = child.end;
    }
    return el.end;
  }

  function parseTracks(bytes, el, doc, trackEntries, nodes, errors) {
    let pos = el.dataStart;
    while (pos < el.end) {
      let child;
      try { child = readElementHeader(bytes, pos, el.end, {}); }
      catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); return el.end; }
      const node = makeNode(bytes, child, child.id);
      nodes.push(node);
      if (child.id === ID.TRACKENTRY) {
        node.children = [];
        const track = {
          number: null, uid: null, type: null, codecId: '', codecPrivate: null,
          defaultDurationNs: 0, codecDelayNs: 0, seekPreRollNs: 0,
          offset: child.idStart, node, children: node.children,
        };
        let p = child.dataStart;
        while (p < child.end) {
          let c;
          try { c = readElementHeader(bytes, p, child.end, {}); }
          catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); break; }
          const cn = makeNode(bytes, c, c.id);
          node.children.push(cn);
          if (c.id === ID.TRACKNUMBER) track.number = readUint(bytes, c.dataStart, c.size);
          else if (c.id === ID.TRACKUID) track.uid = readUint(bytes, c.dataStart, c.size);
          else if (c.id === ID.TRACKTYPE) track.type = readUint(bytes, c.dataStart, c.size);
          else if (c.id === ID.CODECID) track.codecId = new TextDecoder('utf-8').decode(bytes.subarray(c.dataStart, c.dataStart + c.size));
          else if (c.id === ID.CODECPRIVATE) track.codecPrivate = bytes.subarray(c.dataStart, c.dataStart + c.size);
          else if (c.id === ID.DEFAULTDURATION) track.defaultDurationNs = readUint(bytes, c.dataStart, c.size);
          else if (c.id === ID.CODECDELAY) track.codecDelayNs = readUint(bytes, c.dataStart, c.size);
          else if (c.id === ID.SEEKPREROLL) track.seekPreRollNs = readUint(bytes, c.dataStart, c.size);
          else if (isMasterId(c.id)) {
            cn.children = [];
            const tmp = [];
            parseMasterChildren(bytes, c.dataStart, c.end, tmp, errors, 0);
            cn.children = tmp;
          }
          p = c.end;
        }
        if (track.number == null) {
          errors.push(err('MISSING_TRACK_NUMBER', child.idStart, child.id, 'TrackEntry 缺少 TrackNumber'));
        }
        trackEntries.push(track);
      } else if (child.id === ID.VOID) {
        // 忽略
      }
      pos = child.end;
    }
    return el.end;
  }

  function parseCluster(bytes, el, cluster, doc, nodes, errors, segEnd) {
    let pos = el.dataStart;
    const end = el.unknown ? segEnd : el.end;
    while (pos < end) {
      let child;
      try {
        child = readElementHeader(bytes, pos, end, { allowUnknown: false });
      } catch (e) {
        errors.push(err(e.code, e.byteOffset == null ? pos : e.byteOffset, e.elementId, e.message));
        return { end };
      }
      const idHex = child.id;
      if (el.unknown && SEGMENT_LEVEL_IDS.has(idHex)) {
        return { end: pos };
      }
      if (idHex === ID.TIMESTAMP) {
        cluster.timestampTicks = readUint(bytes, child.dataStart, child.size);
        cluster.timestampOffset = child.idStart;
        nodes.push(makeNode(bytes, child, idHex));
      } else if (idHex === ID.SIMPLEBLOCK) {
        parseBlockElement(bytes, child, cluster, doc, true, nodes, errors);
      } else if (idHex === ID.BLOCKGROUP) {
        parseBlockGroup(bytes, child, cluster, doc, nodes, errors);
      } else if (idHex === ID.VOID) {
        nodes.push(makeNode(bytes, child, idHex));
      } else {
        nodes.push(makeNode(bytes, child, idHex));
        if (isMasterId(idHex)) {
          const node = nodes[nodes.length - 1];
          node.children = [];
          parseMasterChildren(bytes, child.dataStart, child.end, node.children, errors, 0);
        }
      }
      pos = child.end;
    }
    return { end: el.unknown ? pos : el.end };
  }

  function parseBlockGroup(bytes, el, cluster, doc, nodes, errors) {
    const groupNode = {
      id: ID.BLOCKGROUP, name: 'BlockGroup', offset: el.idStart, idLength: el.idLength,
      sizeLength: el.sizeLength, dataOffset: el.dataStart, dataSize: el.size,
      unknown: false, children: [], value: null, valueKind: 'uint',
    };
    nodes.push(groupNode);
    let blockEl = null;
    let blockDurationTicks = null;
    let discardPaddingNs = null;
    const refs = [];
    let pos = el.dataStart;
    while (pos < el.end) {
      let c;
      try { c = readElementHeader(bytes, pos, el.end, {}); }
      catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); break; }
      const cn = makeNode(bytes, c, c.id);
      groupNode.children.push(cn);
      if (c.id === ID.BLOCK) blockEl = c;
      else if (c.id === ID.BLOCKDURATION) blockDurationTicks = readUint(bytes, c.dataStart, c.size);
      else if (c.id === ID.DISCARDPADDING) discardPaddingNs = readInt(bytes, c.dataStart, c.size);
      else if (c.id === ID.REFERENCEBLOCK) refs.push({ value: readInt(bytes, c.dataStart, c.size), offset: c.idStart });
      pos = c.end;
    }
    if (!blockEl) {
      errors.push(err('MISSING_BLOCK', el.idStart, ID.BLOCKGROUP, 'BlockGroup 缺少 Block 元素'));
      return;
    }
    parseBlockElement(bytes, blockEl, cluster, doc, false, null, errors, {
      groupElementOffset: el.idStart,
      groupElementSize: el.size,
      groupNode,
      referenceBlocks: refs,
      blockDurationTicks,
      discardPaddingNs,
    });
  }

  function parseBlockElement(bytes, el, cluster, doc, simple, nodes, errors, group) {
    const ordinal = doc.blocks.length;
    const block = {
      ordinal,
      trackNumber: null,
      clusterIndex: cluster.index,
      clusterTimestampTicks: cluster.timestampTicks,
      relTicks: 0,
      ticks: 0,
      ptsNs: 0,
      simple: !!simple,
      elementOffset: group ? group.groupElementOffset : el.idStart,
      elementSize: group ? group.groupElementSize : (el.end - el.idStart),
      blockElementOffset: el.idStart,
      blockElementSize: el.end - el.idStart,
      flags: 0,
      keyframe: false,
      invisible: false,
      discardable: false,
      lacing: 0,
      frames: [],
      referenceBlocks: group ? group.referenceBlocks : [],
      blockDurationTicks: group ? group.blockDurationTicks : null,
      discardPaddingNs: group ? group.discardPaddingNs : null,
      groupNode: group ? group.groupNode : null,
      headerStart: el.dataStart,
      payloadEnd: el.end,
      invalid: false,
      parseErrors: [],
      track: null,
      depth: 0,
    };
    const blockError = (code, off, msg) => {
      const e = err(code, off, simple ? ID.SIMPLEBLOCK : ID.BLOCK, msg);
      errors.push(e);
      block.parseErrors.push(e);
      block.invalid = true;
    };
    let pos = el.dataStart;
    try {
      if (pos >= el.end) {
        blockError('TRUNCATED_BLOCK', el.idStart, 'Block 数据为空');
        doc.blocks.push(block);
        cluster.blocks.push(block);
        return;
      }
      const tn = readVint(bytes, pos, el.end, 'size');
      if (tn.unknown) throw new MkvError('INVALID_BLOCK', pos, null, 'Block 轨道号不能为未知长度 VINT');
      block.trackNumber = tn.value;
      pos += tn.length;
      if (pos + 2 > el.end) {
        blockError('TRUNCATED_BLOCK', el.idStart, 'Block 头部不足，缺少 RelativeTimestamp');
        doc.blocks.push(block);
        cluster.blocks.push(block);
        return;
      }
      block.relTicks = readInt(bytes, pos, 2);
      pos += 2;
      if (pos >= el.end) {
        blockError('TRUNCATED_BLOCK', el.idStart, 'Block 头部不足，缺少 Flags');
        doc.blocks.push(block);
        cluster.blocks.push(block);
        return;
      }
      block.flags = bytes[pos];
      pos += 1;
      block.lacing = (block.flags >> 1) & 0x03;
      block.invisible = (block.flags & 0x08) !== 0;
      block.discardable = (block.flags & 0x01) !== 0;
      block.keyframe = simple ? (block.flags & 0x80) !== 0 : block.referenceBlocks.length === 0;
      block.ticks = cluster.timestampTicks + block.relTicks;

      try {
        parseLacing(bytes, pos, el.end, block, blockError);
      } catch (e) {
        blockError(e.code || 'INVALID_LACING', e.byteOffset == null ? pos : e.byteOffset, e.message);
      }
    } catch (e) {
      blockError(e.code || 'INVALID_BLOCK', e.byteOffset == null ? pos : e.byteOffset, e.message);
    }
    if (nodes) nodes.push(makeNode(bytes, el, el.id));
    doc.blocks.push(block);
    cluster.blocks.push(block);
  }

  function parseLacing(bytes, pos, end, block, fail) {
    const flags = block.lacing;
    if (flags === 0) {
      block.frames.push({ index: 0, start: pos, end, bytes: bytes.subarray(pos, end) });
      return;
    }
    if (pos >= end) {
      fail('TRUNCATED_BLOCK', pos, '声明 lacing 但 Block 缺少 lacing 头');
      return;
    }
    const countMinus1 = bytes[pos++];
    const count = countMinus1 + 1;
    if (count < 1) {
      fail('INVALID_LACING', pos - 1, 'lacing 帧数非法');
      return;
    }
    if (flags === 1) {
      // Xiph
      const sizes = [];
      for (let i = 0; i < count - 1; i++) {
        let size = 0;
        let guard = 0;
        while (true) {
          if (pos >= end) {
            fail('INVALID_XIPH_LACE', pos, 'Xiph lacing 长度字节在 Block 末尾被截断');
            return;
          }
          const b = bytes[pos++];
          size += b;
          if (b !== 0xff) break;
          if (++guard > 8 * 1024 * 1024) {
            fail('INVALID_XIPH_LACE', pos, 'Xiph lacing 长度累计异常');
            return;
          }
        }
        sizes.push(size);
      }
      let used = 0;
      for (const s of sizes) used += s;
      const last = end - pos - used;
      if (last < 0) {
        fail('LACING_OVERFLOW', pos, 'Xiph lacing 声明长度之和 ' + used + ' 超过剩余字节 ' + (end - pos));
        return;
      }
      sizes.push(last);
      let p = pos;
      for (let i = 0; i < sizes.length; i++) {
        block.frames.push({ index: i, start: p, end: p + sizes[i], bytes: bytes.subarray(p, p + sizes[i]) });
        p += sizes[i];
      }
    } else if (flags === 2) {
      // Fixed
      const remaining = end - pos;
      if (remaining % count !== 0) {
        fail('INVALID_FIXED_LACE', pos, 'Fixed lacing 剩余 ' + remaining + ' 字节不能被帧数 ' + count + ' 整除');
        return;
      }
      const size = remaining / count;
      let p = pos;
      for (let i = 0; i < count; i++) {
        block.frames.push({ index: i, start: p, end: p + size, bytes: bytes.subarray(p, p + size) });
        p += size;
      }
    } else {
      // EBML
      if (pos >= end) {
        fail('INVALID_EBML_LACE', pos, 'EBML lacing 缺少首帧长度');
        return;
      }
      let first;
      try { first = readVint(bytes, pos, end, 'size'); }
      catch (e) { fail('INVALID_EBML_LACE', e.byteOffset == null ? pos : e.byteOffset, e.message); return; }
      pos += first.length;
      const sizes = [first.value];
      for (let i = 1; i <= count - 2; i++) {
        let raw;
        try { raw = readVint(bytes, pos, end, 'size'); }
        catch (e) { fail('INVALID_EBML_LACE', e.byteOffset == null ? pos : e.byteOffset, e.message); return; }
        pos += raw.length;
        const bias = Math.pow(2, 7 * raw.length - 1) - 1;
        const delta = raw.value - bias;
        const next = sizes[sizes.length - 1] + delta;
        if (next < 0) {
          fail('INVALID_EBML_LACE', pos - raw.length, 'EBML lacing 第 ' + i + ' 帧长度差 ' + delta + ' 导致负长度');
          return;
        }
        sizes.push(next);
      }
      let used = 0;
      for (const s of sizes) used += s;
      const last = end - pos - used;
      if (last < 0) {
        fail('LACING_OVERFLOW', pos, 'EBML lacing 声明长度之和 ' + used + ' 超过剩余字节 ' + (end - pos));
        return;
      }
      sizes.push(last);
      let p = pos;
      for (let i = 0; i < sizes.length; i++) {
        block.frames.push({ index: i, start: p, end: p + sizes[i], bytes: bytes.subarray(p, p + sizes[i]) });
        p += sizes[i];
      }
    }
  }

  function finalizeTracks(doc, trackEntries, errors) {
    doc.trackMap = new Map();
    const seen = new Set();
    for (const t of trackEntries) {
      if (t.number == null) continue;
      if (seen.has(t.number)) {
        errors.push(err('DUPLICATE_TRACK', t.offset, null, '轨道号 ' + t.number + ' 重复'));
        continue;
      }
      seen.add(t.number);
      doc.trackMap.set(t.number, t);
      doc.tracks.push(t);
    }
  }

  function finalizeBlocks(doc, errors) {
    const scale = doc.timestampScale;
    for (const t of doc.tracks) {
      t.frames = [];
      t.keyframes = [];
      t.blockList = [];
    }
    for (const block of doc.blocks) {
      const track = doc.trackMap.get(block.trackNumber);
      if (!track) {
        errors.push(err('UNKNOWN_TRACK', block.blockElementOffset, null,
          'Block 引用不存在的轨道号 ' + block.trackNumber + '（簇 @' + block.clusterIndex + '）'));
        continue;
      }
      block.track = track;
      track.blockList.push(block);
      const dd = track.defaultDurationNs;
      const frameCount = block.frames.length;
      const blockDurationNs = block.blockDurationTicks != null ? block.blockDurationTicks * scale : null;
      for (const f of block.frames) {
        f.track = track;
        f.block = block;
        f.ticks = block.ticks + (dd > 0 ? Math.round((f.index * dd) / scale) : 0);
        f.ptsNs = block.ticks * scale + f.index * dd;
        f.durationNs = blockDurationNs != null && frameCount > 0
          ? blockDurationNs / frameCount
          : dd;
        f.keyframe = block.keyframe;
        track.frames.push(f);
        if (block.keyframe) track.keyframes.push(f);
      }
    }
    for (const t of doc.tracks) {
      t.frames.sort((a, b) => a.ptsNs - b.ptsNs || a.block.ordinal - b.block.ordinal || a.index - b.index);
      t.keyframes.sort((a, b) => a.ptsNs - b.ptsNs || a.block.ordinal - b.block.ordinal || a.index - b.index);
    }
  }

  function validateLimits(doc, errors) {
    if (doc.tracks.length > MAX_TRACKS) {
      errors.push(err('LIMIT_EXCEEDED', doc.tracksNode ? doc.tracksNode.offset : 0, ID.TRACKS,
        '轨道数 ' + doc.tracks.length + ' 超过上限 ' + MAX_TRACKS));
    }
    let frameCount = 0;
    for (const t of doc.tracks) frameCount += t.frames.length;
    doc.totalFrames = frameCount;
    if (frameCount > MAX_FRAMES) {
      errors.push(err('LIMIT_EXCEEDED', 0, null,
        '展开后的帧数 ' + frameCount + ' 超过上限 ' + MAX_FRAMES));
    }
  }

  function validateReferences(doc, errors) {
    const scale = doc.timestampScale;
    const ptsMaps = new Map();
    for (const t of doc.tracks) {
      if (!ptsMaps.has(t.number)) ptsMaps.set(t.number, new Map());
      const m = ptsMaps.get(t.number);
      for (const f of t.frames) if (!m.has(f.ptsNs)) m.set(f.ptsNs, f);
    }
    for (const block of doc.blocks) {
      if (!block.track || block.referenceBlocks.length === 0) continue;
      const blockPtsNs = block.ticks * scale;
      const map = ptsMaps.get(block.trackNumber);
      for (const ref of block.referenceBlocks) {
        const targetPts = blockPtsNs + ref.value * scale;
        const found = map ? map.get(targetPts) : null;
        if (!found) {
          errors.push(err('DANGLING_REFERENCE', ref.offset, ID.REFERENCEBLOCK,
            '轨道 ' + block.trackNumber + ' 的 ReferenceBlock=' + ref.value +
            ' 指向时间戳 ' + targetPts + ' ns，同轨不存在该帧'));
        } else {
          ref.targetPtsNs = targetPts;
          ref.targetFrame = found;
        }
      }
    }
  }

  function validateSeekHead(doc, errors) {
    if (!doc.seekHead) return;
    const segStart = doc.segmentDataStart;
    for (const entry of doc.seekHead.entries) {
      if (entry.seekIdHex == null || entry.position == null) {
        errors.push(err('SEEK_MISALIGNED', entry.offset, ID.SEEK,
          'Seek 条目缺少 SeekID 或 SeekPosition'));
        continue;
      }
      const target = segStart + entry.position;
      if (target < segStart || target >= doc.byteLength) {
        errors.push(err('SEEK_OUT_OF_RANGE', entry.positionNode ? entry.positionNode.offset : entry.offset, ID.SEEKPOSITION,
          'SeekPosition=' + entry.position + ' 指向 Segment 载荷之外（绝对偏移 ' + target + '）'));
        continue;
      }
      let actual = null;
      try {
        const el = readElementHeader(doc.source, target, doc.byteLength, { allowUnknown: true });
        actual = el.id;
      } catch (e) {
        errors.push(err('SEEK_MISALIGNED', entry.positionNode ? entry.positionNode.offset : entry.offset, ID.SEEKPOSITION,
          'SeekPosition=' + entry.position + ' 处的元素头无法解析：' + e.message));
        continue;
      }
      if (actual !== entry.seekIdHex) {
        errors.push(err('SEEK_MISALIGNED', entry.positionNode ? entry.positionNode.offset : entry.offset, ID.SEEKPOSITION,
          'SeekPosition=' + entry.position + ' 实际指向 0x' + actual.toUpperCase() +
          '，但 SeekID 声明 0x' + entry.seekIdHex.toUpperCase()));
      }
    }
  }

  function findClusterAt(doc, elementOffset) {
    if (!doc.clusterByOffset) {
      doc.clusterByOffset = new Map();
      for (const c of doc.clusters) doc.clusterByOffset.set(c.offset, c);
    }
    return doc.clusterByOffset.get(elementOffset) || null;
  }

  function findBlockInCluster(cluster, elementOffset) {
    if (!cluster.blockByOffset) {
      cluster.blockByOffset = new Map();
      for (const b of cluster.blocks) cluster.blockByOffset.set(b.elementOffset, b);
    }
    return cluster.blockByOffset.get(elementOffset) || null;
  }

  function validateCues(doc, errors) {
    if (!doc.cues) return;
    const segStart = doc.segmentDataStart;
    doc.cues.points.forEach((point, pointIdx) => {
      if (point.timeTicks == null) {
        errors.push(err('CUE_MISMATCH', point.offset, ID.CUEPOINT, 'CuePoint 缺少 CueTime'));
        return;
      }
      if (point.trackPositions.length === 0) {
        errors.push(err('CUE_MISMATCH', point.offset, ID.CUEPOINT, 'CuePoint 缺少 CueTrackPositions'));
      }
      for (const tp of point.trackPositions) {
        if (tp.track == null || tp.clusterPosition == null) {
          errors.push(err('CUE_MISMATCH', tp.offset, ID.CUETRACKPOSITIONS,
            'CueTrackPositions 缺少 CueTrack 或 CueClusterPosition'));
          continue;
        }
        const clusterAbs = segStart + tp.clusterPosition;
        const cluster = findClusterAt(doc, clusterAbs);
        if (!cluster) {
          errors.push(err('CUE_OUT_OF_RANGE', tp.clusterNode ? tp.clusterNode.offset : tp.offset, ID.CUECLUSTERPOSITION,
            'CueClusterPosition=' + tp.clusterPosition + '（绝对 ' + clusterAbs + '）不是任何 Cluster 元素起点'));
          continue;
        }
        if (tp.relativePosition == null) {
          errors.push(err('CUE_MISMATCH', tp.offset, ID.CUETRACKPOSITIONS,
            'CueTrackPositions 缺少 CueRelativePosition'));
          continue;
        }
        const blockAbs = cluster.dataStart + tp.relativePosition;
        const block = findBlockInCluster(cluster, blockAbs);
        if (!block) {
          errors.push(err('CUE_OUT_OF_RANGE', tp.relativeNode ? tp.relativeNode.offset : tp.offset, ID.CUERELATIVEPOSITION,
            'CueRelativePosition=' + tp.relativePosition + '（绝对 ' + blockAbs + '）未指向该 Cluster 中的块起始'));
          continue;
        }
        if (block.trackNumber !== tp.track) {
          errors.push(err('CUE_MISMATCH', tp.offset, ID.CUETRACK,
            'CueTrack=' + tp.track + ' 但目标块属于轨道 ' + block.trackNumber));
          continue;
        }
        if (block.ticks !== point.timeTicks) {
          errors.push(err('CUE_MISMATCH', point.offset, ID.CUETIME,
            'CueTime=' + point.timeTicks + ' 但目标块时间戳为 ' + block.ticks));
          continue;
        }
        if (!block.keyframe) {
          errors.push(err('CUE_MISMATCH', point.offset, ID.CUEPOINT,
            'CueTime=' + point.timeTicks + ' 指向非关键帧块（轨道 ' + tp.track + '）'));
          continue;
        }
        tp.block = block;
        tp.cluster = cluster;
        point.resolved = true;
      }
    });
  }

  function parseCues(bytes, el, cues, nodes, errors) {
    let pos = el.dataStart;
    while (pos < el.end) {
      let child;
      try { child = readElementHeader(bytes, pos, el.end, {}); }
      catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); return el.end; }
      const node = makeNode(bytes, child, child.id);
      nodes.push(node);
      if (child.id === ID.CUEPOINT) {
        node.children = [];
        const point = { node, offset: child.idStart, timeTicks: null, trackPositions: [], resolved: false };
        let p = child.dataStart;
        while (p < child.end) {
          let c;
          try { c = readElementHeader(bytes, p, child.end, {}); }
          catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); break; }
          const cn = makeNode(bytes, c, c.id);
          node.children.push(cn);
          if (c.id === ID.CUETIME) point.timeTicks = readUint(bytes, c.dataStart, c.size);
          else if (c.id === ID.CUETRACKPOSITIONS) {
            cn.children = [];
            const tp = {
              offset: c.idStart, track: null, clusterPosition: null, relativePosition: null,
              node: cn, clusterNode: null, relativeNode: null, block: null, cluster: null,
            };
            let q = c.dataStart;
            while (q < c.end) {
              let cc;
              try { cc = readElementHeader(bytes, q, c.end, {}); }
              catch (e) { errors.push(err(e.code, e.byteOffset, e.elementId, e.message)); break; }
              const ccn = makeNode(bytes, cc, cc.id);
              cn.children.push(ccn);
              if (cc.id === ID.CUETRACK) tp.track = readUint(bytes, cc.dataStart, cc.size);
              else if (cc.id === ID.CUECLUSTERPOSITION) { tp.clusterPosition = readUint(bytes, cc.dataStart, cc.size); tp.clusterNode = ccn; }
              else if (cc.id === ID.CUERELATIVEPOSITION) { tp.relativePosition = readUint(bytes, cc.dataStart, cc.size); tp.relativeNode = ccn; }
              q = cc.end;
            }
            point.trackPositions.push(tp);
          }
          p = c.end;
        }
        cues.points.push(point);
      }
      pos = child.end;
    }
    return el.end;
  }

  /** 从元素树节点取出懒加载的 Cluster 子元素。 */
  function clusterChildren(doc, cluster) {
    const children = [];
    if (cluster.timestampOffset != null) {
      const el = readElementHeader(doc.source, cluster.timestampOffset, doc.byteLength, {});
      children.push(makeNode(doc.source, el, el.id));
    }
    for (const block of cluster.blocks) {
      if (block.simple) {
        const el = readElementHeader(doc.source, block.blockElementOffset, doc.byteLength, {});
        const node = makeNode(doc.source, el, el.id);
        node.block = block;
        children.push(node);
      } else {
        const node = {
          id: ID.BLOCKGROUP, name: 'BlockGroup', offset: block.elementOffset,
          idLength: 3, sizeLength: 0, dataOffset: block.elementOffset + 3,
          dataSize: block.elementSize - 3, unknown: false, children: [], value: null,
          valueKind: 'uint', block,
        };
        // 复用解析时构建的 groupNode 子节点
        if (block.groupNode) {
          node.children = block.groupNode.children;
          node.idLength = block.groupNode.idLength;
          node.sizeLength = block.groupNode.sizeLength;
          node.dataOffset = block.groupNode.dataOffset;
          node.dataSize = block.groupNode.dataSize;
        }
        children.push(node);
      }
    }
    return children;
  }

  return {
    ID,
    MAX_FILE_BYTES,
    MAX_TRACKS,
    MAX_FRAMES,
    MkvParseError,
    parse,
    clusterChildren,
    valueOf,
  };
});
