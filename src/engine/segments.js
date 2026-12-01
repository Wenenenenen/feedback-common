// 整数半开区间 [lo, hi) 工具：校验、排序合并、逐柱合并、高度查询。
// 所有高度均为整数；区间满足 lo < hi，合并时相接（前.hi === 后.lo）也合并。

export class ValidationError extends Error {
  constructor(message, path) {
    super(path ? `${message}（${path}）` : message);
    this.name = 'ValidationError';
    this.path = path || '';
  }
}

/** 校验单个区间，返回规范化后的 [lo, hi]。 */
export function validateSegment(seg, path) {
  if (!Array.isArray(seg) || seg.length !== 2) {
    throw new ValidationError('高度段必须是 [lo, hi) 二元数组', path);
  }
  const [lo, hi] = seg;
  if (!Number.isInteger(lo) || !Number.isInteger(hi)) {
    throw new ValidationError('高度段端点必须是整数', path);
  }
  if (lo < 0) {
    throw new ValidationError('高度段端点不能为负', path);
  }
  if (lo >= hi) {
    throw new ValidationError('高度段必须满足 lo < hi', path);
  }
  return [lo, hi];
}

/**
 * 合并一组区间：先排序，再合并重叠与相接的区间。
 * 输入会被复制，不修改原数组。返回新的排序后数组。
 */
export function mergeSegments(segments) {
  const n = segments.length;
  if (n <= 1) return segments.map((s) => [s[0], s[1]]);
  const sorted = segments.map((s) => [s[0], s[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [sorted[0]];
  for (let i = 1; i < n; i++) {
    const cur = sorted[i];
    const top = out[out.length - 1];
    if (cur[0] <= top[1]) {
      // 重叠或相接（半开区间下 cur.lo === top.hi 即相接）
      if (cur[1] > top[1]) top[1] = cur[1];
    } else {
      out.push(cur);
    }
  }
  return out;
}

/** 逐柱合并整个网格的所有柱，返回新的列数组（行优先，长度 width*height）。 */
export function normalizeColumns(columns, width, height, ceiling) {
  const total = width * height;
  if (!Array.isArray(columns) || columns.length !== total) {
    throw new ValidationError(`columns 长度应为 ${total}，实际 ${Array.isArray(columns) ? columns.length : typeof columns}`);
  }
  const out = new Array(total);
  for (let i = 0; i < total; i++) {
    const col = columns[i];
    if (!Array.isArray(col)) {
      throw new ValidationError('每根柱必须是区间数组', `columns[${i}]`);
    }
    const segs = new Array(col.length);
    for (let j = 0; j < col.length; j++) {
      segs[j] = validateSegment(col[j], `columns[${i}][${j}]`);
      if (segs[j][1] > ceiling) {
        throw new ValidationError(`高度段顶端 ${segs[j][1]} 超过天花板 ${ceiling}`, `columns[${i}][${j}]`);
      }
    }
    out[i] = mergeSegments(segs);
  }
  return out;
}

/** 在已合并的柱中，找高度 h 落在哪个实心段内（lo <= h < hi），没有则返回 -1。 */
export function segmentIndexAt(mergedColumn, h) {
  // 段按 lo 排序；用二分找最后一个 lo <= h 的段
  let lo = 0;
  let hi = mergedColumn.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (mergedColumn[mid][0] <= h) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (ans >= 0 && h < mergedColumn[ans][1]) return ans;
  return -1;
}
