/* rng-core.js — xorshift64 (13,7,17) constraint engine.
 *
 * State is 64 bits, stored as [lo, hi] uint32 words. Draw d is the state
 * after d steps from the initial state (draw 0 = initial state).
 *
 * The step is linear over GF(2), so T^d is a 64x64 matrix. We build byte
 * lookup tables for T^(2^k) (k < 60) and use them to jump to any draw, and
 * the transposed tables to get the row functional for a single output bit.
 * Observations are added as GF(2) rows; the kernel basis is maintained as a
 * set of free directions (64 - rank vectors).
 *
 * No external libraries. Works as a classic browser script (window.RNGCore)
 * and as a CommonJS module for tests.
 */
(function (global) {
  'use strict';

  var POW = 60;                 // draws <= 1e18 < 2^60
  var LIMIT = 1000000000000000000n;
  var _tables = null;

  function clz(x) { return Math.clz32(x); }
  function parity(x) { x ^= x >>> 16; x ^= x >>> 8; x ^= x >>> 4; x ^= x >>> 2; x ^= x >>> 1; return x & 1; }
  function parity2(lo, hi) { return parity((lo ^ hi) >>> 0); }
  function xorv(a, b) { return [((a[0] ^ b[0]) >>> 0), ((a[1] ^ b[1]) >>> 0)]; }
  function bitOf(v, b) { return b < 32 ? ((v[0] >>> b) & 1) : ((v[1] >>> (b - 32)) & 1); }

  /* One xorshift step on two words. */
  function stepW(lo, hi) {
    var xl = lo, xh = hi, t;
    t = (xl << 13) >>> 0; xh = (xh ^ (xh << 13) ^ (xl >>> 19)) >>> 0; xl = (xl ^ t) >>> 0;
    t = (xh << 25) >>> 0; xh = (xh ^ (xh >>> 7)) >>> 0; xl = (xl ^ (xl >>> 7) ^ t) >>> 0;
    t = (xl << 17) >>> 0; xh = (xh ^ (xh << 17) ^ (xl >>> 15)) >>> 0; xl = (xl ^ t) >>> 0;
    return [xl >>> 0, xh >>> 0];
  }

  function byteTables(vLo, vHi) {
    var tl = new Array(8), th = new Array(8);
    for (var pos = 0; pos < 8; pos++) {
      var ao = new Uint32Array(256), ah = new Uint32Array(256), base = pos * 8;
      for (var b = 1; b < 256; b++) {
        var low = b & -b, idx = 31 - clz(low), prev = b ^ low;
        ao[b] = (ao[prev] ^ vLo[base + idx]) >>> 0;
        ah[b] = (ah[prev] ^ vHi[base + idx]) >>> 0;
      }
      tl[pos] = ao; th[pos] = ah;
    }
    return [tl, th];
  }

  function buildTables() {
    var colsLo = new Uint32Array(64), colsHi = new Uint32Array(64);
    for (var j = 0; j < 64; j++) {
      var v = stepW(j < 32 ? (1 << j) >>> 0 : 0, j >= 32 ? (1 << (j - 32)) >>> 0 : 0);
      colsLo[j] = v[0]; colsHi[j] = v[1];
    }
    var colL = new Array(POW), colH = new Array(POW), rowL = new Array(POW), rowH = new Array(POW);
    for (var k = 0; k < POW; k++) {
      var ct = byteTables(colsLo, colsHi);
      colL[k] = ct[0]; colH[k] = ct[1];

      var rLo = new Uint32Array(64), rHi = new Uint32Array(64);
      for (var i = 0; i < 64; i++) {
        var lo = 0, hi = 0;
        for (var jj = 0; jj < 64; jj++) {
          var bit = i < 32 ? ((colsLo[jj] >>> i) & 1) : ((colsHi[jj] >>> (i - 32)) & 1);
          if (bit) {
            if (jj < 32) lo = (lo | (1 << jj)) >>> 0;
            else hi = (hi | (1 << (jj - 32))) >>> 0;
          }
        }
        rLo[i] = lo; rHi[i] = hi;
      }
      var rt = byteTables(rLo, rHi);
      rowL[k] = rt[0]; rowH[k] = rt[1];

      if (k + 1 < POW) {
        var nLo = new Uint32Array(64), nHi = new Uint32Array(64);
        for (var c = 0; c < 64; c++) {
          var xl = colsLo[c], xh = colsHi[c], ol = 0, oh = 0, pp, bb;
          for (pp = 0; pp < 4; pp++) { bb = (xl >>> (pp * 8)) & 255; ol ^= colL[k][pp][bb]; oh ^= colH[k][pp][bb]; }
          for (pp = 0; pp < 4; pp++) { bb = (xh >>> (pp * 8)) & 255; ol ^= colL[k][pp + 4][bb]; oh ^= colH[k][pp + 4][bb]; }
          nLo[c] = ol >>> 0; nHi[c] = oh >>> 0;
        }
        colsLo = nLo; colsHi = nHi;
      }
    }
    return { colL: colL, colH: colH, rowL: rowL, rowH: rowH };
  }

  function applyVec(tl, th, lo, hi) {
    var ol = 0, oh = 0, p, b;
    for (p = 0; p < 4; p++) { b = (lo >>> (p * 8)) & 255; ol ^= tl[p][b]; oh ^= th[p][b]; }
    for (p = 0; p < 4; p++) { b = (hi >>> (p * 8)) & 255; ol ^= tl[p + 4][b]; oh ^= th[p + 4][b]; }
    return [ol >>> 0, oh >>> 0];
  }

  function Engine(t) { this.t = t; }

  Engine.prototype.advance = function (lo, hi, dLo, dHi) {
    var v = [lo >>> 0, hi >>> 0], k;
    for (k = 0; k < 32; k++) if ((dLo >>> k) & 1) v = applyVec(this.t.colL[k], this.t.colH[k], v[0], v[1]);
    for (k = 32; k < POW; k++) if ((dHi >>> (k - 32)) & 1) v = applyVec(this.t.colL[k], this.t.colH[k], v[0], v[1]);
    return v;
  };

  Engine.prototype.row = function (dLo, dHi, bit) {
    var lo = bit < 32 ? (1 << bit) >>> 0 : 0;
    var hi = bit >= 32 ? (1 << (bit - 32)) >>> 0 : 0, k, a;
    for (k = 0; k < 32; k++) if ((dLo >>> k) & 1) { a = applyVec(this.t.rowL[k], this.t.rowH[k], lo, hi); lo = a[0]; hi = a[1]; }
    for (k = 32; k < POW; k++) if ((dHi >>> (k - 32)) & 1) { a = applyVec(this.t.rowL[k], this.t.rowH[k], lo, hi); lo = a[0]; hi = a[1]; }
    return [lo, hi];
  };

  function engine() {
    if (!_tables) _tables = buildTables();
    return new Engine(_tables);
  }

  /* ------------------------------------------------------------------ */
  /* Hex / decimal helpers                                              */
  /* ------------------------------------------------------------------ */

  function hex16(lo, hi) {
    return ('00000000' + (hi >>> 0).toString(16)).slice(-8) +
           ('00000000' + (lo >>> 0).toString(16)).slice(-8);
  }
  function hexPairToWords(s) { // "hhhhhhhhhhhhhhhh"
    return [parseInt(s.slice(8, 16), 16) >>> 0, parseInt(s.slice(0, 8), 16) >>> 0];
  }
  function parseHex16(s) {
    if (typeof s !== 'string') return null;
    var t = s.trim().toLowerCase();
    if (t.indexOf('0x') === 0) t = t.slice(2);
    if (!/^[0-9a-f]{16}$/.test(t)) return null;
    return hexPairToWords(t);
  }
  function parseDrawString(s) {
    if (typeof s !== 'string') return null;
    var t = s.trim();
    if (!/^\d{1,25}$/.test(t)) return null;
    var b = BigInt(t);
    if (b > LIMIT) return null;
    return { lo: Number(b & 0xffffffffn) >>> 0, hi: Number(b >> 32n) >>> 0, text: b.toString() };
  }
  function drawWords(d) {
    return [Number(d & 0xffffffffn) >>> 0, Number(d >> 32n) >>> 0];
  }

  /* ------------------------------------------------------------------ */
  /* Parsing and validation                                             */
  /* ------------------------------------------------------------------ */

  /* Returns:
   * { ok, fatal, records, queries, errors, warnings, stats }
   * records keep file order and original text; invalid records carry
   * errors [{field, message}] and are skipped by solve().
   */
  function parseInput(input) {
    var text = null, data = input;
    if (typeof input === 'string') { text = input; data = null; }
    var fatal = [];
    if (typeof input === 'string') {
      try { data = JSON.parse(input); }
      catch (e) { return { ok: false, fatal: ['JSON 解析失败：' + e.message], records: [], queries: [], errors: [], warnings: [] }; }
    }
    if (Array.isArray(data)) {
      data = { observations: data, queries: [] };
      fatal.push('顶层是数组，已按 observations 处理（缺少 queries 字段）。');
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, fatal: ['顶层必须是对象，包含 observations 与 queries。'], records: [], queries: [], errors: [], warnings: [] };
    }
    if (!Array.isArray(data.observations)) {
      return { ok: false, fatal: ['缺少 observations 数组。'], records: [], queries: [], errors: [], warnings: [] };
    }
    if (data.queries !== undefined && !Array.isArray(data.queries)) {
      fatal.push('queries 不是数组，已忽略。');
    }

    var records = [], warnings = [], seen = new Map();
    var obs = data.observations;

    for (var i = 0; i < obs.length; i++) {
      var item = obs[i];
      var rec = {
        index: i,
        drawText: '', maskText: '', valueText: '',
        dLo: 0, dHi: 0, maskLo: 0, maskHi: 0, valLo: 0, valHi: 0,
        valid: false, errors: [], warnings: [], duplicateOf: -1
      };
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        rec.errors.push({ field: '记录', message: '不是对象' });
        records.push(rec);
        continue;
      }

      // draw
      if (item.draw === undefined) rec.errors.push({ field: 'draw', message: '缺少 draw 字段' });
      else if (typeof item.draw !== 'string') rec.errors.push({ field: 'draw', message: 'draw 应为十进制字符串' });
      else {
        var dr = parseDrawString(item.draw);
        if (!dr) rec.errors.push({ field: 'draw', message: '抽取编号需为 0–10¹⁸ 的十进制字符串：' + JSON.stringify(item.draw).slice(0, 40) });
        else { rec.dLo = dr.lo; rec.dHi = dr.hi; rec.drawText = dr.text; }
      }

      // mask
      if (item.mask === undefined) rec.errors.push({ field: 'mask', message: '缺少 mask 字段' });
      else {
        var mw = parseHex16(item.mask);
        if (!mw) rec.errors.push({ field: 'mask', message: 'mask 需为 16 位十六进制：' + JSON.stringify(item.mask).slice(0, 40) });
        else { rec.maskLo = mw[0]; rec.maskHi = mw[1]; rec.maskText = hex16(mw[0], mw[1]); }
      }

      // value
      if (item.value === undefined) rec.errors.push({ field: 'value', message: '缺少 value 字段' });
      else {
        var vw = parseHex16(item.value);
        if (!vw) rec.errors.push({ field: 'value', message: 'value 需为 16 位十六进制：' + JSON.stringify(item.value).slice(0, 40) });
        else { rec.valLo = vw[0]; rec.valHi = vw[1]; rec.valueText = hex16(vw[0], vw[1]); }
      }

      if (!rec.errors.length) {
        rec.valid = true;
        if (rec.maskLo === 0 && rec.maskHi === 0) rec.warnings.push('空掩码，不约束任何位');
        if (((rec.valLo & ~rec.maskLo) >>> 0) || ((rec.valHi & ~rec.maskHi) >>> 0)) {
          rec.warnings.push('value 含掩码外的位，计算时按掩码忽略');
        }
        var key = rec.drawText + '|' + rec.maskText + '|' + rec.valueText;
        if (seen.has(key)) {
          rec.duplicateOf = seen.get(key);
          rec.warnings.push('与第 ' + (seen.get(key) + 1) + ' 条完全相同（重拍）');
        } else seen.set(key, i);
      }
      for (var w = 0; w < rec.warnings.length; w++) warnings.push({ index: i, message: rec.warnings[w] });
      records.push(rec);
    }

    var queries = [];
    if (Array.isArray(data.queries)) {
      for (var q = 0; q < data.queries.length; q++) {
        var qv = data.queries[q];
        var entry = { index: q, text: '', valid: false, lo: 0, hi: 0, error: '' };
        if (typeof qv !== 'string') entry.error = '查询编号应为十进制字符串';
        else {
          var qd = parseDrawString(qv);
          if (!qd) entry.error = '查询编号需为 0–10¹⁸ 的十进制字符串';
          else { entry.valid = true; entry.text = qd.text; entry.lo = qd.lo; entry.hi = qd.hi; }
        }
        queries.push(entry);
      }
    }

    var validCount = 0;
    for (var r = 0; r < records.length; r++) if (records[r].valid) validCount++;
    return {
      ok: true, fatal: fatal, records: records, queries: queries, warnings: warnings,
      stats: { total: records.length, valid: validCount, invalid: records.length - validCount }
    };
  }

  /* ------------------------------------------------------------------ */
  /* GF(2) solving                                                      */
  /* ------------------------------------------------------------------ */

  var MAX_ROWS = 64;

  function identityKernel() {
    var K = new Array(64);
    for (var b = 0; b < 64; b++) {
      K[b] = b < 32 ? [(1 << b) >>> 0, 0] : [0, (1 << (b - 32)) >>> 0];
    }
    return K;
  }

  function maskBits(rec) {
    var bits = [];
    var lo = rec.maskLo, hi = rec.maskHi, b;
    while (lo) { b = 31 - clz(lo); bits.push(b); lo = (lo & ~(1 << b)) >>> 0; }
    while (hi) { b = 32 + 31 - clz(hi); bits.push(b); hi = (hi & ~(1 << (b - 32))) >>> 0; }
    return bits;
  }

  function solve(records, opts) {
    opts = opts || {};
    var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var eng = engine();
    var P = [0, 0];
    var K = identityKernel();
    var statuses = new Array(records.length);
    var contradiction = null;
    var processed = 0;             // number of records actually examined
    var countNew = 0, countDup = 0, countEmpty = 0, countInvalid = 0;

    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      processed = i + 1;
      if (!rec.valid) {
        statuses[i] = { kind: 'invalid' };
        countInvalid++;
        continue;
      }
      if (opts.limit !== undefined && opts.limit >= 0 && i >= opts.limit) {
        statuses[i] = { kind: 'skipped' };
        continue;
      }
      if (!rec.maskLo && !rec.maskHi) {
        statuses[i] = { kind: 'empty' };
        countEmpty++;
        continue;
      }

      var dLo = rec.dLo, dHi = rec.dHi, mLo = rec.maskLo, mHi = rec.maskHi;
      var vLo = rec.valLo, vHi = rec.valHi;

      /* Rank 64: the state is fully known. One advance answers the record. */
      if (K.length === 0) {
        var s = eng.advance(P[0], P[1], dLo, dHi);
        var mmLo = mLo, mmHi = mHi, bad = -1, bb;
        while (mmLo || mmHi) {
          if (mmLo) { bb = 31 - clz(mmLo); if (((s[0] >>> bb) & 1) !== ((vLo >>> bb) & 1)) { bad = bb; break; } mmLo = (mmLo & ~(1 << bb)) >>> 0; }
          else { bb = 32 + 31 - clz(mmHi); if (((s[1] >>> (bb - 32)) & 1) !== ((vHi >>> (bb - 32)) & 1)) { bad = bb; break; } mmHi = (mmHi & ~(1 << (bb - 32))) >>> 0; }
        }
        if (bad >= 0) {
          contradiction = { index: i, bit: bad, observed: bitOf([vLo, vHi], bad), implied: bitOf(s, bad) };
          statuses[i] = { kind: 'contradiction' };
          processed = i + 1;
          break;
        }
        statuses[i] = { kind: 'dup', added: 0 };
        countDup++;
        continue;
      }

      /* Work on a copy so a contradictory record leaves no trace. */
      var Q = [P[0], P[1]];
      var KK = K.slice();
      var bits = maskBits(rec);
      var useStates = bits.length * (1000 + 4 * KK.length) > (KK.length + 1) * 520;
      var advP = null, advK = null;
      if (useStates) {
        advP = eng.advance(Q[0], Q[1], dLo, dHi);
        advK = new Array(KK.length);
        for (var a = 0; a < KK.length; a++) advK[a] = eng.advance(KK[a][0], KK[a][1], dLo, dHi);
      }

      var added = 0, failed = false;
      for (var bi = 0; bi < bits.length; bi++) {
        var bit = bits[bi];
        var rhs = bit < 32 ? ((vLo >>> bit) & 1) : ((vHi >>> (bit - 32)) & 1);
        var pred, j, j0 = -1, coeffs = null;

        if (useStates) {
          pred = bitOf(advP, bit);
          coeffs = new Uint8Array(KK.length);
          for (j = 0; j < KK.length; j++) { coeffs[j] = bitOf(advK[j], bit); if (coeffs[j] && j0 < 0) j0 = j; }
        } else {
          var r = eng.row(dLo, dHi, bit);
          pred = parity2((r[0] & Q[0]) >>> 0, (r[1] & Q[1]) >>> 0);
          coeffs = new Uint8Array(KK.length);
          for (j = 0; j < KK.length; j++) { coeffs[j] = parity2((r[0] & KK[j][0]) >>> 0, (r[1] & KK[j][1]) >>> 0); if (coeffs[j] && j0 < 0) j0 = j; }
        }

        if (j0 < 0) {
          if (pred !== rhs) {
            contradiction = { index: i, bit: bit, observed: rhs, implied: pred };
            failed = true;
            break;
          }
          continue;
        }

        /* Promise the new equation and pivot it out of the kernel. */
        if (pred !== rhs) Q = xorv(Q, KK[j0]);
        var base = KK[j0], nk = [];
        for (j = 0; j < KK.length; j++) {
          if (j === j0) continue;
          nk.push(coeffs[j] ? xorv(KK[j], base) : KK[j]);
        }
        KK = nk;
        added++;
        if (useStates) {
          /* advK no longer matches KK; fall back to rows for the remaining bits. */
          useStates = false;
        }
      }

      if (failed) {
        statuses[i] = { kind: 'contradiction' };
        processed = i + 1;
        break;
      }
      P = Q; K = KK;
      statuses[i] = { kind: added ? 'new' : 'dup', added: added };
      if (added) countNew++; else countDup++;
    }

    var t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    return {
      rank: 64 - K.length,
      freeDims: K.length,
      P: P,
      K: K,
      statuses: statuses,
      contradiction: contradiction,
      processed: processed,
      adopted: countNew + countDup + countEmpty,
      total: records.length,
      countNew: countNew,
      countDup: countDup,
      countEmpty: countEmpty,
      countInvalid: countInvalid,
      ms: t1 - t0
    };
  }

  /* ------------------------------------------------------------------ */
  /* Queries and witness export                                         */
  /* ------------------------------------------------------------------ */

  /* For a draw: per-bit determined/unknown plus useable state values. */
  function inspect(result, dLo, dHi) {
    var eng = engine();
    var advP = eng.advance(result.P[0], result.P[1], dLo, dHi);
    var advK = new Array(result.K.length);
    for (var j = 0; j < result.K.length; j++) advK[j] = eng.advance(result.K[j][0], result.K[j][1], dLo, dHi);
    var determined = new Uint8Array(64), vals = new Uint8Array(64);
    var hexMask = [0, 0], hexVal = [0, 0];
    for (var b = 0; b < 64; b++) {
      var free = false;
      for (var q = 0; q < advK.length; q++) if (bitOf(advK[q], b)) { free = true; break; }
      vals[b] = bitOf(advP, b);
      if (!free) {
        determined[b] = 1;
        if (b < 32) { hexMask[0] = (hexMask[0] | (1 << b)) >>> 0; if (vals[b]) hexVal[0] = (hexVal[0] | (1 << b)) >>> 0; }
        else { hexMask[1] = (hexMask[1] | (1 << (b - 32))) >>> 0; if (vals[b]) hexVal[1] = (hexVal[1] | (1 << (b - 32))) >>> 0; }
      }
    }
    var known = 0;
    for (b = 0; b < 64; b++) known += determined[b];
    return {
      determined: determined, vals: vals, known: known,
      hexMask: hex16(hexMask[0], hexMask[1]),
      hexVal: hex16(hexVal[0], hexVal[1]),
      advP: advP, advK: advK, dLo: dLo, dHi: dHi
    };
  }

  /* Two initial states, both satisfying the analysed observation prefix,
   * that differ at bit `bit` of the given draw. Returns null if the bit is
   * determined (no witness exists).
   */
  function witness(result, info, bit) {
    if (info.determined[bit]) return null;
    var pick = -1;
    for (var j = 0; j < info.advK.length; j++) if (bitOf(info.advK[j], bit)) { pick = j; break; }
    if (pick < 0) return null;
    var k = result.K[pick];
    var second = xorv(result.P, k);
    var verify = verifyStates(result, [result.P, second]);
    var drawsDiffer = [];
    for (var b = 0; b < 64; b++) if (bitOf(info.advK[pick], b)) drawsDiffer.push(b);
    return {
      first: { lo: result.P[0], hi: result.P[1], hex: hex16(result.P[0], result.P[1]) },
      second: { lo: second[0], hi: second[1], hex: hex16(second[0], second[1]) },
      kernelIndex: pick,
      differsAtDraw: drawsDiffer,
      verify: verify
    };
  }

  /* Replay every record of the analysed prefix against the given states. */
  function verifyStates(result, states) {
    var eng = engine();
    for (var r = 0; r < result.processed; r++) {
      var st = result.statuses[r];
      if (!st || st.kind === 'invalid' || st.kind === 'skipped' || st.kind === 'contradiction') continue;
      var rec = result.records[r];
      if (!rec || !rec.valid) continue;
      if (!rec.maskLo && !rec.maskHi) continue;
      for (var s = 0; s < states.length; s++) {
        var v = eng.advance(states[s][0], states[s][1], rec.dLo, rec.dHi);
        if (((v[0] & rec.maskLo) >>> 0) !== ((rec.valLo & rec.maskLo) >>> 0) ||
            ((v[1] & rec.maskHi) >>> 0) !== ((rec.valHi & rec.maskHi) >>> 0)) {
          return { ok: false, state: s, index: r };
        }
      }
    }
    return { ok: true };
  }

  /* Convenience: attach the checked record list for verifyStates. */
  function attachRecords(result, records) {
    result.records = records;
    return result;
  }

  /* Full 64-bit state at draw d for one initial state (for display/replay). */
  function stateAt(lo, hi, dLo, dHi) {
    return engine().advance(lo, hi, dLo, dHi);
  }

  var api = {
    LIMIT: LIMIT,
    POW: POW,
    engine: engine,
    stepW: stepW,
    buildTables: buildTables,
    parity2: parity2,
    hex16: hex16,
    parseHex16: parseHex16,
    parseDrawString: parseDrawString,
    drawWords: drawWords,
    parseInput: parseInput,
    solve: solve,
    inspect: inspect,
    witness: witness,
    verifyStates: verifyStates,
    attachRecords: attachRecords,
    stateAt: stateAt
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.RNGCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
