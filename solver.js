/*
 * 播出消隐行排包核心逻辑：格式校验、全局排法搜索、10位字编码。
 * 浏览器（window.BlankingSolver）与 Node（module.exports）均可使用。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BlankingSolver = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_FRAME_WORDS = 65536;
  var MAX_PACKETS = 512;
  var SEARCH_STEP_CAP = 1000000;

  function isInt(v) {
    return typeof v === 'number' && isFinite(v) && Math.floor(v) === v;
  }

  /* 校验 layout 对象，返回 { errors: [..], rows, packets, rowById } */
  function validateLayout(layout) {
    var errors = [];
    var rows = [];
    var packets = [];
    var rowById = {};

    if (!layout || typeof layout !== 'object') {
      return { errors: ['文件不是有效的 JSON 对象'], rows: rows, packets: packets, rowById: rowById };
    }

    if (!Array.isArray(layout.rows) || layout.rows.length === 0) {
      errors.push('rows 缺失或为空');
    } else {
      var totalWords = 0;
      layout.rows.forEach(function (r, i) {
        var where = 'rows[' + i + ']';
        if (!r || typeof r !== 'object') { errors.push(where + ' 不是对象'); return; }
        if (typeof r.id !== 'string' || r.id === '') { errors.push(where + ' 缺少行编号'); return; }
        if (rowById[r.id]) { errors.push('行编号重复: ' + r.id); return; }
        if (r.field !== 1 && r.field !== 2) { errors.push('行 ' + r.id + ' 的场编号须为 1 或 2'); return; }
        if (!isInt(r.words) || r.words <= 0) { errors.push('行 ' + r.id + ' 的行长须为正整数'); return; }
        var reserved = [];
        if (r.reserved === undefined) r.reserved = [];
        if (!Array.isArray(r.reserved)) { errors.push('行 ' + r.id + ' 的 reserved 须为数组'); return; }
        for (var k = 0; k < r.reserved.length; k++) {
          var seg = r.reserved[k];
          if (!Array.isArray(seg) || seg.length !== 2 || !isInt(seg[0]) || !isInt(seg[1]) ||
              seg[0] < 0 || seg[1] > r.words || seg[0] >= seg[1]) {
            errors.push('行 ' + r.id + ' 的保留区间 [' + seg + ') 非法（半开区间，须在行内且起点小于终点）');
            return;
          }
          reserved.push([seg[0], seg[1]]);
        }
        totalWords += r.words;
        var row = { id: r.id, field: r.field, words: r.words, reserved: reserved };
        rows.push(row);
        rowById[r.id] = row;
      });
      if (totalWords > MAX_FRAME_WORDS) {
        errors.push('单帧总字数 ' + totalWords + ' 超过上限 ' + MAX_FRAME_WORDS);
      }
    }

    if (!Array.isArray(layout.packets)) {
      errors.push('packets 缺失或不是数组');
    } else {
      if (layout.packets.length > MAX_PACKETS) {
        errors.push('必发包数量 ' + layout.packets.length + ' 超过上限 ' + MAX_PACKETS);
      }
      layout.packets.forEach(function (p, i) {
        var where = 'packets[' + i + ']';
        if (!p || typeof p !== 'object') { errors.push(where + ' 不是对象'); return; }
        var id = typeof p.id === 'string' && p.id !== '' ? p.id : where;
        if (!isInt(p.tag) || p.tag < 0 || p.tag > 255) { errors.push('包 ' + id + ' 的 tag 须为 0..255'); return; }
        if (!Array.isArray(p.payload) || p.payload.length > 255 ||
            !p.payload.every(function (b) { return isInt(b) && b >= 0 && b <= 255; })) {
          errors.push('包 ' + id + ' 的 payload 须为 0..255 字节的数组，长度不超过 255');
          return;
        }
        if (p.copies !== 1 && p.copies !== 2) { errors.push('包 ' + id + ' 的副本数须为 1 或 2'); return; }
        if (!Array.isArray(p.plans) || p.plans.length !== 2) { errors.push('包 ' + id + ' 须含主备两个方案'); return; }
        var plans = [];
        for (var k = 0; k < 2; k++) {
          var plan = p.plans[k];
          if (!Array.isArray(plan) || plan.length !== p.copies) {
            errors.push('包 ' + id + ' 的方案 ' + k + ' 须包含全部 ' + p.copies + ' 个副本');
            return;
          }
          var copies = [];
          for (var c = 0; c < plan.length; c++) {
            var cp = plan[c];
            if (!Array.isArray(cp) || cp.length !== 2 || typeof cp[0] !== 'string' ||
                !rowById[cp[0]] || !isInt(cp[1]) || cp[1] < 0) {
              errors.push('包 ' + id + ' 方案 ' + k + ' 的副本 ' + c + ' 非法（须为 [已定义行编号, 非负整数起字]）');
              return;
            }
            copies.push([cp[0], cp[1]]);
          }
          plans.push(copies);
        }
        if (p.lock !== undefined && p.lock !== 0 && p.lock !== 1) {
          errors.push('包 ' + id + ' 的 lock 须为 0 或 1');
          return;
        }
        packets.push({
          id: id,
          tag: p.tag,
          payload: p.payload.slice(),
          copies: p.copies,
          plans: plans,
          lock: p.lock === undefined ? null : p.lock,
          length: p.payload.length + 3
        });
      });
    }

    return { errors: errors, rows: rows, packets: packets, rowById: rowById };
  }

  function overlaps(aStart, aEnd, bStart, bEnd) {
    return aStart < bEnd && bStart < aEnd;
  }

  /* 候选方案预检：越界、踩保留区、方案内副本互叠、双副本同场均不可选 */
  function planValid(packet, plan, rowById) {
    var seenFields = {};
    for (var i = 0; i < plan.length; i++) {
      var row = rowById[plan[i][0]];
      var s = plan[i][1];
      var e = s + packet.length;
      if (s < 0 || e > row.words) return false;
      for (var k = 0; k < row.reserved.length; k++) {
        if (overlaps(s, e, row.reserved[k][0], row.reserved[k][1])) return false;
      }
      for (var j = 0; j < i; j++) {
        if (plan[j][0] === plan[i][0] && overlaps(s, e, plan[j][1], plan[j][1] + packet.length)) return false;
      }
      if (seenFields[row.field]) return false;
      seenFields[row.field] = true;
    }
    return true;
  }

  /*
   * 全局排法：按文件包序回溯，每包先试主位（0）再试备位（1），
   * 首个完整解即字典序最小的主备序列。lock 为 0/1 时强制对应方案。
   * 返回 { ok, selections, reason, failPacketId }
   */
  function solve(rows, packets, rowById) {
    var occupancy = {}; // rowId -> [[s,e], ...]
    rows.forEach(function (r) { occupancy[r.id] = []; });

    var candidates = packets.map(function (p) {
      var list = [];
      for (var k = 0; k < 2; k++) {
        if (p.lock !== null && p.lock !== k) continue;
        if (planValid(p, p.plans[k], rowById)) list.push(k);
      }
      return list;
    });

    var selections = new Array(packets.length);
    var steps = 0;
    var deepest = -1;

    function fits(packet, plan) {
      for (var i = 0; i < plan.length; i++) {
        var s = plan[i][1];
        var e = s + packet.length;
        var occ = occupancy[plan[i][0]];
        for (var k = 0; k < occ.length; k++) {
          if (overlaps(s, e, occ[k][0], occ[k][1])) return false;
        }
      }
      return true;
    }

    function place(packet, plan, undo) {
      for (var i = 0; i < plan.length; i++) {
        var occ = occupancy[plan[i][0]];
        if (undo) occ.pop();
        else occ.push([plan[i][1], plan[i][1] + packet.length]);
      }
    }

    function dfs(idx) {
      if (++steps > SEARCH_STEP_CAP) return 'overflow';
      if (idx === packets.length) return 'ok';
      if (idx > deepest) deepest = idx;
      var p = packets[idx];
      var cand = candidates[idx];
      for (var i = 0; i < cand.length; i++) {
        var planIdx = cand[i];
        var plan = p.plans[planIdx];
        if (!fits(p, plan)) continue;
        place(p, plan, false);
        selections[idx] = { plan: planIdx, copies: plan };
        var r = dfs(idx + 1);
        if (r !== 'fail') return r;
        place(p, plan, true);
      }
      selections[idx] = null;
      return 'fail';
    }

    var result = dfs(0);
    if (result === 'ok') return { ok: true, selections: selections };
    if (result === 'overflow') {
      return { ok: false, reason: '搜索超出步数上限，未能判定（可尝试锁定部分包后重试）' };
    }
    var failId = deepest >= 0 && deepest < packets.length ? packets[deepest].id : null;
    var lockedNote = packets.some(function (p) { return p.lock !== null; }) ? '（当前存在锁定包，可先解锁再试）' : '';
    return {
      ok: false,
      reason: '所有主备组合均冲突，无法排下全部必发包' + lockedNote,
      failPacketId: failId
    };
  }

  function popcount8(b) {
    b = b - ((b >> 1) & 0x55);
    b = (b & 0x33) + ((b >> 2) & 0x33);
    return (b + (b >> 4)) & 0x0f;
  }

  /* 数据字：低8位为原字节，位8使低9位有奇数个1，位9为位8的反值 */
  function dataWord(byte) {
    var bit8 = popcount8(byte) % 2 === 0 ? 1 : 0;
    return byte | (bit8 << 8) | ((bit8 ^ 1) << 9);
  }

  /* 包尾：低9位与前面各字低9位相加为512的倍数，位9为位8的反值 */
  function trailerWord(precedingWords) {
    var sum = 0;
    for (var i = 0; i < precedingWords.length; i++) sum += precedingWords[i] & 0x1ff;
    var low9 = (512 - (sum % 512)) % 512;
    var bit8 = (low9 >> 8) & 1;
    return low9 | ((bit8 ^ 1) << 9);
  }

  /* 一个副本的完整字序列：tag、载荷字节数、载荷、包尾 */
  function encodePacket(packet) {
    var bytes = [packet.tag, packet.payload.length].concat(packet.payload);
    var words = bytes.map(dataWord);
    words.push(trailerWord(words));
    return words;
  }

  /* 按解生成逐行字数组，未写位置填 0 */
  function buildRowWords(rows, packets, selections) {
    var arrays = {};
    rows.forEach(function (r) {
      arrays[r.id] = new Array(r.words).fill(0);
    });
    packets.forEach(function (p, i) {
      var words = encodePacket(p);
      selections[i].copies.forEach(function (cp) {
        var arr = arrays[cp[0]];
        for (var k = 0; k < words.length; k++) arr[cp[1] + k] = words[k];
      });
    });
    return arrays;
  }

  /* 导出对象：按行编号标识的逐行字数组 + 按文件包序的选位 */
  function buildExport(rows, packets, selections) {
    return {
      rows: buildRowWords(rows, packets, selections),
      selections: packets.map(function (p, i) {
        return {
          id: p.id,
          plan: selections[i].plan,
          copies: selections[i].copies.map(function (cp) {
            return { row: cp[0], start: cp[1] };
          })
        };
      })
    };
  }

  return {
    MAX_FRAME_WORDS: MAX_FRAME_WORDS,
    MAX_PACKETS: MAX_PACKETS,
    validateLayout: validateLayout,
    planValid: planValid,
    solve: solve,
    dataWord: dataWord,
    trailerWord: trailerWord,
    encodePacket: encodePacket,
    buildRowWords: buildRowWords,
    buildExport: buildExport
  };
});
