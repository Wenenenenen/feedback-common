// 内置演示数据（纯数据/纯函数，浏览器与 Node 均可导入）。
// 页面启动时先尝试 fetch 仓库里的 samples/ensemble-tuning.json；
// 离线 / file:// /  Artifact 环境下用 SAMPLE_SPEC 兜底（内容与样例文件一致）。

export const SAMPLE_SPEC = {
  约定: [
    'slots依序连续，每槽ms为正整数时长，candidates给出−24至24的候选整体偏移。',
    'notes每项是[音编号,MIDI键号,相对音分,非负权重]，同一音编号只在连续槽内出现，键号固定。',
    '音高实际偏移为本槽整体偏移加相对音分。主费用是所有槽内各音的权重乘实际偏移平方之和。次费用是相邻槽整体偏移绝对差之和；再同分按整个偏移序列的字典序。',
    'lock可选。试听为48kHz等幅正弦，频率按440×2^((键号−69+实际偏移/100)/12)，各音起点相位为0。',
  ],
  slots: [
    { ms: 300, candidates: [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6], notes: [['a', 60, 0, 1], ['b', 64, -4, 2]] },
    { ms: 300, candidates: [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6], notes: [['b', 64, -3, 2], ['c', 67, 1, 1]] },
    { ms: 300, candidates: [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6], notes: [['d', 62, 0, 1], ['e', 65, 4, 2]] },
  ],
};

// 冲突演示：H 是贯穿 4 槽的长音（同一音编号、键号 67 固定），
// 它在各槽的相对音分不同。逐槽独立取最省时整体偏移全为 0，
// H 的实际偏移变成 [0,-4,+4,-3]，跨槽跳变 4/8/7 音分；
// 调律解在硬延续约束下做加权折中，序列 [-1,3,-5,2]，H 四槽实际偏移恒为 -1。
export const CONFLICT_DEMO = {
  id: 'conflict',
  label: '冲突演示 · 长音漂移',
  hint: '长音 H 跨 4 槽不松；逐槽最纯时整体偏移全为 0，H 实际偏移 0→-4→+4→-3（跳 4/8/7 音分）；调律解把 H 锁成恒定 -1，序列 [-1,3,-5,2]。',
  spec: {
    slots: [
      {
        ms: 600,
        candidates: [-12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        notes: [
          ['H', 67, 0, 2],
          ['z0a', 64, 0, 1],
          ['z0b', 68, 0, 1],
        ],
      },
      {
        ms: 600,
        candidates: [-12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        notes: [
          ['H', 67, -4, 2],
          ['mirror1', 61, 4, 2],
          ['z1a', 65, 0, 1],
          ['z1b', 69, 0, 1],
        ],
      },
      {
        ms: 600,
        candidates: [-12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        notes: [
          ['H', 67, 4, 2],
          ['mirror2', 62, -4, 2],
          ['z2a', 66, 0, 1],
          ['z2b', 70, 0, 1],
        ],
      },
      {
        ms: 600,
        candidates: [-12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        notes: [
          ['H', 67, -3, 2],
          ['mirror3', 63, 3, 2],
          ['z3a', 67, 0, 1],
          ['z3b', 71, 0, 1],
        ],
      },
    ],
  },
  expect: { sequence: [-1, 3, -5, 2], heldActual: -1, naiveSequence: [0, 0, 0, 0], naiveMaxJump: 8, naiveJumpEdges: [4, 8, 7] },
};

// 无解演示：前两槽延续关系正常，第 2→3 槽边界上两条延续音给出矛盾增量。
// 求解器应指出首个不可达和弦为第 3 槽（index=2）。
export const INFEASIBLE_DEMO = {
  id: 'infeasible',
  label: '无解演示 · 约束矛盾',
  hint: '第 3 槽边界上，长音 hold 要求增量 0、另一条延续音 K 要求增量 -6，无法同时满足。',
  spec: {
    slots: [
      {
        ms: 400,
        candidates: [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6],
        notes: [['hold', 60, 0, 2], ['k1', 64, 0, 1]],
      },
      {
        ms: 400,
        candidates: [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6],
        notes: [['hold', 60, 0, 2], ['K', 64, 0, 1], ['tone', 67, 1, 1]],
      },
      {
        ms: 400,
        candidates: [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6],
        notes: [['hold', 60, 0, 2], ['K', 64, 6, 1], ['tone2', 67, -1, 1]],
      },
    ],
  },
  expect: { firstUnreachableIndex: 2 },
};

// 压力演示：2400 槽 × 50ms = 恰好 120 秒；每槽 49 个候选；
// 4 条贯穿全曲的恒定延续链 + 每槽 4 个一次性音。
export function makeStressSpec() {
  const N = 2400;
  const candidates = Array.from({ length: 49 }, (_, k) => k - 24);
  const persistRels = [0, -4, 1, 4];
  const persistWeights = [1, 2, 1, 2];
  const slots = [];
  for (let i = 0; i < N; i++) {
    const notes = [];
    for (let k = 0; k < 4; k++) {
      notes.push([`persist${k}`, 60 + k * 4, persistRels[k], persistWeights[k]]);
    }
    for (let k = 0; k < 4; k++) {
      notes.push([`fresh${i}_${k}`, 72 + k, ((i + k) % 9) - 4, 1 + (k % 3)]);
    }
    slots.push({ ms: 50, candidates, notes });
  }
  return { slots };
}

export const BUILTIN_DEMOS = [
  { id: 'sample', label: '仓库样例', spec: SAMPLE_SPEC, hint: 'samples/ensemble-tuning.json 的内置副本（内容一致）。' },
  CONFLICT_DEMO,
  INFEASIBLE_DEMO,
  { id: 'stress', label: '2400 槽 / 120 秒压力', specFactory: makeStressSpec, hint: '满规模连续和弦，手写 DP 数百毫秒完成。' },
];
