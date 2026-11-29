// 输入校验：严格按 samples/bend-channel-score.json 的约定
// 失败时返回 { ok:false, errors:[{noteIndex, field, message}] }
// noteIndex 为 null 表示文件级错误

const TICK_MAX = 345600;

function isInt(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

function inRange(v, lo, hi) {
  return isInt(v) && v >= lo && v <= hi;
}

export function validateScore(input) {
  const errors = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [{ noteIndex: null, field: '(根)', message: '根节点必须是对象' }] };
  }
  const rawNotes = input.notes;
  if (!Array.isArray(rawNotes)) {
    return { ok: false, errors: [{ noteIndex: null, field: 'notes', message: 'notes 必须是数组' }] };
  }
  if (rawNotes.length === 0) {
    return { ok: false, errors: [{ noteIndex: null, field: 'notes', message: 'notes 不能为空' }] };
  }
  if (rawNotes.length > 6000) {
    return {
      ok: false,
      errors: [{ noteIndex: null, field: 'notes', message: `音符数 ${rawNotes.length} 超过上限 6000` }],
    };
  }

  const notes = [];
  rawNotes.forEach((raw, i) => {
    const push = (field, message) => errors.push({ noteIndex: i, field, message });
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      push('(音符)', '音符必须是对象');
      return;
    }
    const { start, end, key, velocity, score, required, channels, bend } = raw;

    if (!inRange(start, 0, TICK_MAX)) push('start', '必须是 0..345600 的整数');
    if (!inRange(end, 0, TICK_MAX)) push('end', '必须是 0..345600 的整数');
    if (isInt(start) && isInt(end) && !(start < end)) push('end', '必须满足 start < end');

    if (!inRange(key, 0, 127)) push('key', '必须是 0..127 的整数');
    if (!inRange(velocity, 1, 127)) push('velocity', '必须是 1..127 的整数');
    if (!inRange(score, 0, 10000)) push('score', '必须是 0..10000 的整数');
    if (typeof required !== 'boolean') push('required', '必须是布尔值');

    if (!Array.isArray(channels) || channels.length === 0) {
      push('channels', '必须是非空数组');
    } else {
      const seen = new Set();
      let bad = false;
      for (const c of channels) {
        if (!inRange(c, 1, 3) || seen.has(c)) { bad = true; break; }
        seen.add(c);
      }
      if (bad) push('channels', '必须是 1..3 的不重复非空列表');
    }

    if (!Array.isArray(bend) || bend.length === 0 || bend.length > 16) {
      push('bend', '必须是 1..16 个点的数组');
    } else {
      let bad = false;
      let prevTick = null;
      for (let k = 0; k < bend.length; k++) {
        const pt = bend[k];
        if (!Array.isArray(pt) || pt.length !== 2 || !inRange(pt[1], 0, 16383)) { bad = true; break; }
        const t = pt[0];
        if (!isInt(t)) { bad = true; break; }
        if (k === 0) {
          if (t !== start) { bad = true; break; }
        } else if (!(t > prevTick && t < end)) { bad = true; break; }
        prevTick = t;
      }
      if (bad) push('bend', '首点须在 start，后续严格递增且小于 end，码为 0..16383 整数');
    }

    // 字段都过关才收录，保证求解器拿到干净数据
    if (errors.every((e) => e.noteIndex !== i)) {
      notes.push({
        start, end, key, velocity, score, required,
        channels: [...channels].sort((a, b) => a - b),
        bend: bend.map(([t, c]) => [t, c]),
        firstCode: bend[0][1],
        lastCode: bend[bend.length - 1][1],
      });
    }
  });

  if (errors.length) return { ok: false, errors };

  // 起拍非降（同拍保留文件顺序，数组本身即文件顺序）
  for (let i = 1; i < notes.length; i++) {
    if (notes[i].start < notes[i - 1].start) {
      errors.push({ noteIndex: i, field: 'start', message: '音符必须按 start 非降排列' });
    }
  }
  if (errors.length) return { ok: false, errors };

  // 半开区间重叠上限 6（含所有音符）
  const ends = notes.map((nt) => [nt.end, -1]).concat(notes.map((nt) => [nt.start, 1]));
  ends.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1])); // 同刻先结束（-1）再起音（+1）
  let active = 0;
  let overTick = null;
  for (const [tick, delta] of ends) {
    active += delta;
    if (active > 6 && overTick === null) overTick = tick;
  }
  if (overTick !== null) {
    return {
      ok: false,
      errors: [{ noteIndex: null, field: 'notes', message: `刻度 ${overTick} 附近同时重叠音超过 6 个上限` }],
    };
  }

  return { ok: true, notes };
}

// 解析文件文本；JSON 语法错误尽量给出位置
export function parseScoreText(text) {
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch (e) {
    const m = /position (\d+)/.exec(e.message);
    const where = m ? `（位置 ${m[1]}）` : '';
    return {
      ok: false,
      errors: [{ noteIndex: null, field: '(JSON)', message: `JSON 语法错误${where}：${e.message}` }],
    };
  }
}
