/*!
 * venue-page-reel 核心引擎
 * ---------------------------------------------------------------
 * 场馆图文播出记录的自纠错与时间回放状态机。
 * 规则全部来自 samples/venue-pages.json 的「约定」：
 *   1. m ∈ 0..7 为频道；每频道独立记当前页，并按页保存 24×40 字符。
 *   2. page/row 含两个码字，先高半字节；以 codebook 下标还原半字节；
 *      码字可按码表纠正单比特错（汉明距离 ≤1 且唯一命中），
 *      无法纠正的地址整包丢弃。行号从 0 起（合法行 0..23）。
 *   3. hex 为 40 字节十六进制串；逐字节做奇校验：
 *      - 校验失败的字节【不覆盖】对应格子（保留旧字符与旧包号）；
 *      - 校验通过取低 7 位，32..126 直接显示，其余写空格。
 *   4. records 按 (ms, 原文件下标) 排序演算；查询时刻含等时刻记录；
 *      包号 = 原 records 数组下标，从 0 起。
 *   5. 空页 / 清页（erase）后，页内全部字符的最后写入包号为空。
 *
 * 本文件无 DOM 依赖、无任何现成图文解码器；浏览器经典脚本与 Node CJS
 * 均可使用（浏览器挂 window.VenueReel，Node 走 module.exports）。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.VenueReel = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  var ROWS = 24;
  var COLS = 40;
  var CHANNEL_COUNT = 8;
  var CELL_COUNT = ROWS * COLS;
  var SKIP = 0; // payload 中 0 表示该字节奇校验失败、不覆盖格子（可写字符码只可能是 32..126）

  // samples/venue-pages.json 附带的码表（16 个奇校验码字，两两汉明距离 ≥ 4）。
  // 若导入数据自带 codebook，则以数据为准；此常量仅作缺省兜底。
  var CANONICAL_CODEBOOK = [21, 2, 73, 94, 100, 115, 56, 47, 208, 199, 140, 155, 161, 182, 253, 234];

  /** 丢包原因码 -> 中文说明（界面与测试共用） */
  var DROP_REASONS = {
    'bad-record': '记录不是对象',
    'bad-ms': '时间戳 ms 不是有限数字',
    'bad-channel': '频道号 m 不是 0–7 的整数',
    'bad-address-shape': '页号/行号字段不是两个码字',
    'bad-codeword': '地址码字不是 0–255 的整数',
    'address-uncorrectable': '地址码字无法按码表纠正单比特错，整包丢弃',
    'address-ambiguous': '地址码字同时接近多个码表项，无法唯一纠正，整包丢弃',
    'bad-hex': 'hex 不是恰好 40 字节（80 个十六进制字符）的串',
    'empty-packet': '记录既无 page 也无 row',
    'row-out-of-range': '纠正后的行号超出 0–23',
    'row-no-current-page': '行包到达时本频道还没有目标页（此前无有效页地址包）'
  };

  /* ---------------- 基础位运算 ---------------- */

  function popcount8(x) {
    x = x & 0xff;
    var n = 0;
    while (x) { n += x & 1; x >>>= 1; }
    return n;
  }

  /** 奇校验：字节中 1 的个数为奇数（含最高位在内） */
  function oddParityOk(b) { return (popcount8(b) & 1) === 1; }

  function hamming8(a, b) { return popcount8((a ^ b) & 0xff); }

  /* ---------------- 地址码字纠错 ---------------- */

  /**
   * 还原一个地址码字对应的半字节（码表下标）。
   * 精确命中 -> 不纠正；与唯一码表项汉明距离 1 -> 单比特纠正；
   * 距离 ≥2 或同时接近多项 -> 不可纠正。
   */
  function decodeNibble(codebook, word) {
    if (!Number.isInteger(word) || word < 0 || word > 255) {
      return { ok: false, reason: 'bad-codeword', word: word };
    }
    var hits = [];
    var nearest = Infinity;
    for (var i = 0; i < codebook.length; i++) {
      var d = hamming8(word, codebook[i]);
      if (d < nearest) nearest = d;
      if (d <= 1) hits.push({ index: i, distance: d, value: codebook[i] });
    }
    if (hits.length === 1) {
      var h = hits[0];
      return {
        ok: true,
        nibble: h.index,                 // 码表下标即半字节值 0..15
        corrected: h.distance === 1,      // 0 = 原本正确；1 = 纠正了一个比特
        distance: h.distance,
        tableValue: h.value,
        word: word
      };
    }
    if (hits.length === 0) {
      return { ok: false, reason: 'address-uncorrectable', word: word, minDistance: nearest };
    }
    return { ok: false, reason: 'address-ambiguous', word: word, hits: hits, minDistance: nearest };
  }

  /** 解码 [高半字节码字, 低半字节码字] -> 合成字节地址 0..255 */
  function decodeAddress(codebook, pair) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      return { ok: false, reason: 'bad-address-shape', pair: pair };
    }
    var hi = decodeNibble(codebook, pair[0]);
    var lo = decodeNibble(codebook, pair[1]);
    if (!hi.ok) return { ok: false, reason: hi.reason, part: 'high', pair: pair, detail: hi };
    if (!lo.ok) return { ok: false, reason: lo.reason, part: 'low', pair: pair, detail: lo };
    var corrections = [];
    if (hi.corrected) corrections.push({ part: 'high', word: pair[0], nibble: hi.nibble, tableValue: hi.tableValue });
    if (lo.corrected) corrections.push({ part: 'low', word: pair[1], nibble: lo.nibble, tableValue: lo.tableValue });
    return {
      ok: true,
      value: ((hi.nibble << 4) | lo.nibble) & 0xff,
      highNibble: hi.nibble,
      lowNibble: lo.nibble,
      corrections: corrections
    };
  }

  /* ---------------- 行数据 hex 解码（逐字节奇校验门控） ---------------- */

  /**
   * 把 80 个十六进制字符编译成 40 个单元格写入码：
   *   payload[c] = 0   -> 该字节奇校验失败，本包不覆盖第 c 列；
   *   payload[c] = 32..126 -> 要写入的字符码（校验通过但低 7 位越界时归一为空格 32）。
   */
  function decodeHexPayload(hex) {
    if (typeof hex !== 'string') return { ok: false, reason: 'bad-hex', length: null };
    var s = hex.replace(/\s+/g, ''); // 容忍字节间空白；规格本体为连续 80 个十六进制字符
    if (!/^[0-9a-fA-F]{80}$/.test(s)) return { ok: false, reason: 'bad-hex', length: s.length };
    var payload = new Uint8Array(COLS);
    var parityFailed = 0;
    var outOfRangeSpaces = 0;
    for (var c = 0; c < COLS; c++) {
      var b = parseInt(s.substr(c * 2, 2), 16) & 0xff;
      if (!oddParityOk(b)) { parityFailed++; payload[c] = SKIP; continue; }
      var v = b & 0x7f;
      if (v >= 32 && v <= 126) {
        payload[c] = v;
      } else {
        payload[c] = 32; // 其余显示空格
        outOfRangeSpaces++;
      }
    }
    return {
      ok: true,
      payload: payload,
      parityFailed: parityFailed,
      outOfRangeSpaces: outOfRangeSpaces,
      acceptedBytes: COLS - parityFailed
    };
  }

  function normalizeCodebook(input) {
    var cb = Array.isArray(input) ? input : null;
    if (cb && cb.length === 16 && cb.every(function (v) {
      return Number.isInteger(v) && v >= 0 && v <= 255;
    }) && new Set(cb).size === 16) {
      return cb.slice();
    }
    return CANONICAL_CODEBOOK.slice();
  }

  function dropInfo(ev) {
    return {
      pkt: ev.i,
      ms: ev.ms,
      m: (Number.isInteger(ev.m) && ev.m >= 0 && ev.m < CHANNEL_COUNT) ? ev.m : null,
      reason: ev.dropReason,
      label: DROP_REASONS[ev.dropReason] || ev.dropReason,
      detail: ev.dropDetail || null
    };
  }

  /* ---------------- 数据集编译（排序 + 逐条纠错/分类） ---------------- */

  /**
   * 把导入的 JSON 编译为演算数据集。
   * 返回：
   *   codebook      使用的码表
   *   events        按【原文件下标】排列的编译后记录（events[i].i === i，包号即 i）
   *   order         演算顺序：原下标按 (ms, i) 排序
   *   msSorted      与 order 对齐的 ms 升序数组
   *   uniqueMs      去重升序时刻
   *   staticDrops   编译期即可判定的整包丢弃（地址/结构/范围/频道）
   *   runtimeDrops  全量顺播一遍后产生的运行期丢弃（如行包找不到当前页）
   *   corrected     发生单比特纠正的包清单
   *   stats         汇总计数
   */
  function prepareDataset(input) {
    if (!input || typeof input !== 'object') throw new Error('导入内容不是 JSON 对象');
    if (!Array.isArray(input.records)) throw new Error('JSON 中缺少 records 数组');
    var codebook = normalizeCodebook(input.codebook);
    var raw = input.records;
    var n = raw.length;

    var events = new Array(n);
    var staticDrops = [];
    var corrected = [];
    var correctedNibbles = 0;
    var parityFailedBytes = 0;
    var acceptedBytes = 0;

    for (var i = 0; i < n; i++) {
      var r = raw[i];
      var ev = {
        i: i,
        ms: null,
        m: null,
        kind: 'noop',          // 'page' | 'row' | 'mixed' | 'noop'
        page: null,
        erase: false,
        row: null,
        payload: null,
        parityFailed: 0,
        dropReason: null,
        dropDetail: null,
        corrections: []
      };

      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        ev.ms = 0; ev.m = 0;
        ev.dropReason = 'bad-record';
        events[i] = ev; staticDrops.push(dropInfo(ev));
        continue;
      }

      if (typeof r.ms !== 'number' || !Number.isFinite(r.ms)) {
        ev.dropReason = 'bad-ms';
        ev.dropDetail = { ms: r.ms };
      } else {
        ev.ms = r.ms;
      }

      if (!Number.isInteger(r.m) || r.m < 0 || r.m >= CHANNEL_COUNT) {
        if (!ev.dropReason) ev.dropReason = 'bad-channel';
        ev.dropDetail = { m: r.m };
      }
      ev.m = r.m;

      var hasPage = r.page !== undefined && r.page !== null;
      var hasRow = r.row !== undefined && r.row !== null;
      var pageDec = hasPage ? decodeAddress(codebook, r.page) : null;
      var rowDec = hasRow ? decodeAddress(codebook, r.row) : null;

      if (hasPage && pageDec && !pageDec.ok && !ev.dropReason) {
        ev.dropReason = pageDec.reason;
        ev.dropDetail = { field: 'page', pair: r.page, part: pageDec.part, minDistance: pageDec.detail && pageDec.detail.minDistance };
      }
      if (hasRow && rowDec && !rowDec.ok && !ev.dropReason) {
        ev.dropReason = rowDec.reason;
        ev.dropDetail = { field: 'row', pair: r.row, part: rowDec.part, minDistance: rowDec.detail && rowDec.detail.minDistance };
      }

      // 行包必须带合法 hex；hex 自身结构错误 -> 整包丢弃
      var hexDec = null;
      if (hasRow) {
        hexDec = (r.hex === undefined || r.hex === null)
          ? { ok: false, reason: 'bad-hex', length: null }
          : decodeHexPayload(r.hex);
        if (!hexDec.ok && !ev.dropReason) {
          ev.dropReason = 'bad-hex';
          ev.dropDetail = { length: hexDec.length };
        }
      }

      if (!hasPage && !hasRow && !ev.dropReason) ev.dropReason = 'empty-packet';

      if (rowDec && rowDec.ok && rowDec.value >= ROWS && !ev.dropReason) {
        ev.dropReason = 'row-out-of-range';
        ev.dropDetail = { row: rowDec.value, maxRow: ROWS - 1 };
      }

      if (ev.dropReason) {
        events[i] = ev;
        staticDrops.push(dropInfo(ev));
        continue;
      }

      // —— 整包通过校验，编译可执行内容 ——
      if (pageDec && pageDec.ok) {
        ev.page = pageDec.value;
        ev.erase = r.erase === true;
        ev.corrections = ev.corrections.concat(pageDec.corrections);
        ev.kind = hasRow ? 'mixed' : 'page';
      }
      if (rowDec && rowDec.ok) {
        ev.row = rowDec.value;
        ev.payload = hexDec.payload;
        ev.parityFailed = hexDec.parityFailed;
        parityFailedBytes += hexDec.parityFailed;
        acceptedBytes += hexDec.acceptedBytes;
        ev.corrections = ev.corrections.concat(rowDec.corrections);
        if (ev.kind === 'noop') ev.kind = 'row';
      }
      if (ev.corrections.length) {
        correctedNibbles += ev.corrections.length;
        // 每条纠正明细标注来自 page 还是 row 的哪个半字节
        var pageCorr = pageDec && pageDec.ok ? pageDec.corrections : [];
        var rowCorr = rowDec && rowDec.ok ? rowDec.corrections : [];
        var items = ev.corrections.map(function (c) {
          var where = pageCorr.indexOf(c) >= 0 ? 'page' : 'row';
          return { where: where, part: c.part, word: c.word, nibble: c.nibble, tableValue: c.tableValue };
        });
        corrected.push({ pkt: i, ms: ev.ms, m: ev.m, items: items });
      }

      events[i] = ev;
    }

    // 演算顺序：ms 升序，同 ms 按原文件下标（包号）升序
    var order = events.map(function (_, idx) { return idx; });
    order.sort(function (a, b) {
      var ma = events[a].ms == null ? 0 : events[a].ms;
      var mb = events[b].ms == null ? 0 : events[b].ms;
      return (ma - mb) || (a - b);
    });
    var msSorted = order.map(function (idx) { return events[idx].ms == null ? 0 : events[idx].ms; });
    var uniqueMs = [];
    for (var j = 0; j < msSorted.length; j++) {
      if (j === 0 || msSorted[j] !== msSorted[j - 1]) uniqueMs.push(msSorted[j]);
    }

    var channelCounts = new Array(CHANNEL_COUNT).fill(0);
    for (var ci = 0; ci < events.length; ci++) {
      var em = events[ci].m;
      if (Number.isInteger(em) && em >= 0 && em < CHANNEL_COUNT) channelCounts[em]++;
    }

    var ds = {
      codebook: codebook,
      events: events,
      order: order,
      msSorted: msSorted,
      uniqueMs: uniqueMs,
      count: n,
      staticDrops: staticDrops,
      runtimeDrops: [],
      corrected: corrected,
      stats: {
        total: n,
        channelCounts: channelCounts,
        staticDropped: staticDrops.length,
        correctedPackets: corrected.length,
        correctedNibbles: correctedNibbles,
        parityFailedBytes: parityFailedBytes,
        acceptedBytes: acceptedBytes
      }
    };

    // 全量顺播一遍，收集运行期丢包（行包找不到频道当前页）
    var probe = createSession(ds);
    probe.seekEnd();
    ds.runtimeDrops = probe.runtimeDrops.slice();
    ds.stats.runtimeDropped = ds.runtimeDrops.length;
    ds.stats.dropped = ds.staticDrops.length + ds.runtimeDrops.length;
    ds.stats.applied = n - ds.stats.dropped;

    return ds;
  }

  /* ---------------- 回放状态机 ---------------- */

  function blankPage() {
    return {
      ch: new Uint8Array(CELL_COUNT).fill(32),   // 字符码，初始全空格
      pkt: new Int32Array(CELL_COUNT).fill(-1)   // 最后写入包号，-1 = 空
    };
  }

  function createState() {
    var channels = new Array(CHANNEL_COUNT);
    for (var m = 0; m < CHANNEL_COUNT; m++) channels[m] = { currentPage: null, pages: new Map() };
    return { channels: channels };
  }

  function getPage(chState, pageId, create) {
    var p = chState.pages.get(pageId);
    if (!p && create) { p = blankPage(); chState.pages.set(pageId, p); }
    return p || null;
  }

  /** 应用一条已编译事件（dropped 事件为空操作）。 */
  function applyEvent(state, ev, runtimeDrops) {
    if (ev.dropReason) return;
    var ch = state.channels[ev.m];
    if (!ch) return;

    if (ev.kind === 'page' || ev.kind === 'mixed') {
      // 页地址包：只切换本频道当前页；erase 时才清空【目标页】
      ch.currentPage = ev.page;
      if (ev.erase) {
        var pg = getPage(ch, ev.page, true);
        pg.ch.fill(32);
        pg.pkt.fill(-1); // 清页后所有字符的最后写入包号为空
      }
    }

    if (ev.kind === 'row' || ev.kind === 'mixed') {
      if (ch.currentPage == null) {
        if (runtimeDrops) {
          runtimeDrops.push({
            pkt: ev.i, ms: ev.ms, m: ev.m,
            reason: 'row-no-current-page', label: DROP_REASONS['row-no-current-page'],
            detail: { row: ev.row }
          });
        }
        return;
      }
      var page = getPage(ch, ch.currentPage, true);
      var base = ev.row * COLS;
      var payload = ev.payload;
      for (var c = 0; c < COLS; c++) {
        var code = payload[c];
        if (code === SKIP) continue; // 奇校验失败字节：不覆盖，保留旧字与旧包号
        var idx = base + c;
        page.ch[idx] = code;
        page.pkt[idx] = ev.i;
      }
    }
  }

  /** 从头演算 order[0..k-1]，返回全新状态（跳看的基准实现）。 */
  function replayTo(ds, k) {
    var state = createState();
    var end = Math.max(0, Math.min(k | 0, ds.order.length));
    for (var j = 0; j < end; j++) applyEvent(state, ds.events[ds.order[j]], null);
    return state;
  }

  /** ms 升序数组中 <= t 的元素个数（查询含等时刻记录）。 */
  function boundaryAtTime(msSorted, t) {
    var lo = 0, hi = msSorted.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (msSorted[mid] <= t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  /**
   * 增量会话：顺播时逐条前进；向后跳看时整体重放前缀。
   * 两条路径都走同一个 applyEvent，因此跳看结果与顺播严格一致。
   */
  function createSession(ds) {
    return {
      ds: ds,
      k: 0,
      state: createState(),
      runtimeDrops: [],
      seekK: function (target) {
        target = Math.max(0, Math.min(target | 0, ds.order.length));
        if (target < this.k) {
          this.state = replayTo(ds, target);
          this.k = target;
        } else {
          while (this.k < target) {
            applyEvent(this.state, ds.events[ds.order[this.k]], this.runtimeDrops);
            this.k++;
          }
        }
        return this.k;
      },
      seekTime: function (t) {
        return this.seekK(boundaryAtTime(ds.msSorted, t));
      },
      seekEnd: function () { return this.seekK(ds.order.length); }
    };
  }

  /* ---------------- 视图查询 ---------------- */

  var BLANK_CHARS = new Uint8Array(CELL_COUNT).fill(32);
  var BLANK_PKTS = new Int32Array(CELL_COUNT).fill(-1);

  /**
   * 解析某频道在给定状态下要查看的页。
   * viewPage === null 表示跟随该频道当前页；否则查看指定页号（可能尚未写入 -> 全空格）。
   */
  function resolveView(state, m, viewPage) {
    var ch = state.channels[m];
    var id = (viewPage == null) ? ch.currentPage : viewPage;
    if (id == null) return { m: m, id: null, exists: false, chars: BLANK_CHARS, pkts: BLANK_PKTS, channel: ch };
    var p = ch.pages.get(id);
    if (!p) return { m: m, id: id, exists: false, chars: BLANK_CHARS, pkts: BLANK_PKTS, channel: ch };
    return { m: m, id: id, exists: true, chars: p.ch, pkts: p.pkt, channel: ch };
  }

  /** 24 行 × 40 列字符文本（每行恰好 40 字符，空格保留），行之间 \n。 */
  function pageToText(chars) {
    var lines = new Array(ROWS);
    for (var r = 0; r < ROWS; r++) {
      var s = '';
      for (var c = 0; c < COLS; c++) s += String.fromCharCode(chars[r * COLS + c]);
      lines[r] = s;
    }
    return lines.join('\n');
  }

  function cellInfo(view, r, c) {
    var idx = r * COLS + c;
    var code = view.chars[idx] & 0xff;
    var pkt = view.pkts[idx] | 0;
    return {
      r: r, c: c,
      code: code,
      ch: code >= 32 && code <= 126 ? String.fromCharCode(code) : ' ',
      pkt: pkt >= 0 ? pkt : null
    };
  }

  /** 某频道在当前状态下已知的全部页号（含当前页），升序。 */
  function listPages(state, m) {
    var ch = state.channels[m];
    var ids = new Set(ch.pages.keys());
    if (ch.currentPage != null) ids.add(ch.currentPage);
    return Array.from(ids).sort(function (a, b) { return a - b; });
  }

  /** 合并静态 + 运行期丢包，按包号排序。 */
  function allDrops(ds) {
    return ds.staticDrops.concat(ds.runtimeDrops).sort(function (a, b) { return a.pkt - b.pkt; });
  }

  /** 页号的两种展示形式：两位十六进制（按双半字节合成）与十进制。 */
  function formatPageHex(id) {
    if (id == null) return '——';
    return ('0' + (id & 0xff).toString(16).toUpperCase()).slice(-2);
  }

  return {
    ROWS: ROWS,
    COLS: COLS,
    CHANNEL_COUNT: CHANNEL_COUNT,
    CELL_COUNT: CELL_COUNT,
    CANONICAL_CODEBOOK: CANONICAL_CODEBOOK,
    DROP_REASONS: DROP_REASONS,
    popcount8: popcount8,
    oddParityOk: oddParityOk,
    hamming8: hamming8,
    decodeNibble: decodeNibble,
    decodeAddress: decodeAddress,
    decodeHexPayload: decodeHexPayload,
    normalizeCodebook: normalizeCodebook,
    prepareDataset: prepareDataset,
    createState: createState,
    applyEvent: applyEvent,
    replayTo: replayTo,
    boundaryAtTime: boundaryAtTime,
    createSession: createSession,
    resolveView: resolveView,
    pageToText: pageToText,
    cellInfo: cellInfo,
    listPages: listPages,
    allDrops: allDrops,
    formatPageHex: formatPageHex
  };
});
