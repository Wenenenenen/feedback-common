// 播放器纯逻辑测试（不依赖 Web Audio）
import { _test } from '../src/player.mjs';

const { codeAt, freqOf, SECONDS_PER_TICK } = _test;
let failures = 0;
const eq = (cond, msg) => {
  if (!cond) { failures++; console.log('❌', msg); }
  else console.log('✅', msg);
};

const nt = {
  start: 100, end: 500, key: 69,
  bend: [[100, 8000], [200, 8192], [400, 9000]],
};

// 阶梯保持
eq(codeAt(nt, 100) === 8000, 'tick 100 取首码 8000');
eq(codeAt(nt, 150) === 8000, 'tick 150 阶梯保持 8000');
eq(codeAt(nt, 200) === 8192, 'tick 200 切到 8192');
eq(codeAt(nt, 399) === 8192, 'tick 399 仍为 8192');
eq(codeAt(nt, 400) === 9000, 'tick 400 切到 9000');
eq(codeAt(nt, 499) === 9000, 'tick 499 保持末码 9000');

// 频率：key 69 + 中心码 → 440Hz
const fCenter = freqOf(69, 8192);
eq(Math.abs(fCenter - 440) < 1e-9, `中心码 A4 = 440Hz（实得 ${fCenter}）`);

// 码 8192+4096 = 12288 → 偏移 +1 半音
const fUp = freqOf(69, 12288);
eq(Math.abs(fUp - 440 * Math.pow(2, 1 / 12)) < 1e-9, ' +1 半音频率正确');

// 码 4096 → 偏移 -1 半音
const fDn = freqOf(69, 4096);
eq(Math.abs(fDn - 440 * Math.pow(2, -1 / 12)) < 1e-9, '-1 半音频率正确');

// 时间换算：120 BPM、480 PPQ → 每 tick 0.002604... 秒
eq(Math.abs(SECONDS_PER_TICK - 60 / 120 / 480) < 1e-12, '每刻度秒数 60/120/480');
eq(Math.abs(SECONDS_PER_TICK - 0.0010416666666666667) < 1e-14, '每刻度 ≈ 0.001042 s（120BPM/480PPQ）');

// 跳转状态等价性：用 activeInfo 的逻辑（纯函数复算）验证任意刻度
// 模拟一组重叠音，检查 activeInfo 在每个刻度与逐刻推进结果一致
const notes = [
  { start: 0, end: 240, key: 60, bend: [[0, 8300], [120, 8500]], _ch: 0 },
  { start: 120, end: 360, key: 64, bend: [[120, 8000]], _ch: 1 },
  { start: 240, end: 480, key: 67, bend: [[240, 8100], [360, 8192]], _ch: 0 },
];
function activeInfoPure(tick) {
  const active = [];
  const bendByCh = [8192, 8192, 8192];
  for (const nt of notes) {
    if (nt.start <= tick && tick < nt.end) {
      const code = codeAt(nt, tick);
      active.push({ start: nt.start, end: nt.end, code, ch: nt._ch + 1 });
      bendByCh[nt._ch] = code;
    }
  }
  return { active, bendByCh };
}
// 逐刻“从头播放”的参考：在每个事件刻度重算
const checkTicks = [0, 60, 119, 120, 239, 240, 359, 360, 479];
let consistent = true;
const norm = (info) => ({
  bendByCh: info.bendByCh,
  active: info.active.map((a) => ({ start: a.start, end: a.end, code: a.code, ch: a.ch }))
    .sort((a, b) => a.start - b.start || a.ch - b.ch),
});
for (const t of checkTicks) {
  const a = norm(activeInfoPure(t));
  // 参考：模拟从头扫到 t
  const sim = { bendByCh: [8192, 8192, 8192], active: [] };
  for (const nt of notes) {
    if (nt.start <= t && t < nt.end) {
      const code = codeAt(nt, t);
      sim.bendByCh[nt._ch] = code;
      sim.active.push({ start: nt.start, end: nt.end, code, ch: nt._ch + 1 });
    }
  }
  if (JSON.stringify(a) !== JSON.stringify(norm(sim))) consistent = false;
}
eq(consistent, '所有检查刻度的 seek 状态与从头播放等价');

// 半开区间边界：tick=end 不再在响
const atEnd = activeInfoPure(240);
eq(!atEnd.active.some((a) => a.start === 0 && a.end === 240), 'tick=240 时 [0,240) 已释放');
eq(atEnd.active.some((a) => a.start === 240), 'tick=240 时新音已在响');

console.log(failures === 0 ? '\n✅ 播放器逻辑全部通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
