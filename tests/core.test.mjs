// 数值核心测试：
//  1) 半整数远离零的精确舍入（含负 tie）
//  2) 手算小案例逐条码（含 zero/loop 边界、对齐 D、残差中频）
//  3) 用 Python 独立 oracle 生成的夹具逐码对拍（samples/crossover-cases.zip）
//  4) JS 导出的 PCM32 WAV 与 Python oracle 产物逐字节一致
//  5) 选区 [a,b) 与整轨同位置逐码相同
//  6) 案例校验 / ZIP / WAV 解析
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Core = require(path.join(ROOT, 'src/core.js'));
const Wav = require(path.join(ROOT, 'src/wav.js'));
const Zip = require(path.join(ROOT, 'src/zip.js'));

const SAMPLE_ZIP = path.join(ROOT, 'samples', 'crossover-cases.zip');
const EXPECTED_JSON = path.join(ROOT, 'tools', 'expected', 'case-expected.json');
const ORACLE_WAV_DIR = path.join(ROOT, 'tools', 'expected', 'wav');

async function loadSampleCase() {
  const zip = await Zip.readZip(fs.readFileSync(SAMPLE_ZIP));
  const wavEntry = Zip.findEntry(zip, '.wav');
  const jsonEntry = Zip.findEntry(zip, 'filters.json');
  const wav = Wav.parsePcm16Wav(wavEntry.data);
  const filters = JSON.parse(new TextDecoder().decode(jsonEntry.data));
  return { ...wav, filters };
}

test('roundHalfAway: 就近取整且半整数远离零（精确整数判定）', () => {
  const r = Core.roundHalfAway;
  assert.equal(r(0, 32768), 0);
  assert.equal(r(16383, 32768), 0);   // 0.49995
  assert.equal(r(16384, 32768), 1);   // +0.5 -> 远离零 => +1
  assert.equal(r(16385, 32768), 1);   // 0.50003
  assert.equal(r(32768, 32768), 1);
  assert.equal(r(49152, 32768), 2);
  assert.equal(r(-16384, 32768), -1); // -0.5 -> 远离零 => -1（不是 JS Math.round 的 0 倾向）
  assert.equal(r(-16383, 32768), 0);
  assert.equal(r(-16385, 32768), -1);
  assert.equal(r(-49152, 32768), -2);
  // 任意分母也正确
  assert.equal(r(1, 2), 1);
  assert.equal(r(-1, 2), -1);
  assert.equal(r(3, 2), 2);
  assert.equal(r(-3, 2), -2);
  assert.throws(() => r(1.5, 2), /整数/);
});

test('手算案例 A：1 抽头低通 + 3 抽头高通，zero 边界逐码', () => {
  // low=[32768] (dL=0)，high=[8192,16384,8192] (dH=1) => D=1
  const input = {
    samples: Int16Array.from([100, -200, 300, -400]),
    sampleRate: 48000, channels: 1,
    filters: { low: [32768], high: [8192, 16384, 8192] },
    boundary: 'zero',
  };
  const t = Core.computeTrack(input);
  assert.equal(t.D, 1);
  assert.deepEqual(Array.from(t.dry), [0, 100, -200, 300]);
  assert.deepEqual(Array.from(t.low), [0, 100, -200, 300]);
  assert.deepEqual(Array.from(t.high), [-25, 100, -200, 300]);
  assert.deepEqual(Array.from(t.mid), [25, -100, 200, -300]);
  assert.deepEqual(Array.from(t.sum), Array.from(t.dry));
  assert.ok(Core.identityCheck(t).ok);
});

test('手算案例 A：loop 边界按原轨长度取非负模', () => {
  const input = {
    samples: Int16Array.from([100, -200, 300, -400]),
    sampleRate: 48000, channels: 1,
    filters: { low: [32768], high: [8192, 16384, 8192] },
    boundary: 'loop',
  };
  const t = Core.computeTrack(input);
  assert.deepEqual(Array.from(t.dry), [-400, 100, -200, 300]);
  assert.deepEqual(Array.from(t.low), [-400, 100, -200, 300]);
  assert.deepEqual(Array.from(t.high), [-300, 200, -200, 300]);
  assert.deepEqual(Array.from(t.mid), [300, -200, 200, -300]);
  assert.ok(Core.identityCheck(t).ok);
});

test('精确 tie：+0.5 进 +1、-0.5 进 -1（剪辑点 ±1 码的根源）', () => {
  const mk = (x1) => ({
    samples: Int16Array.from([0, x1, 0, 0]),
    sampleRate: 48000, channels: 1,
    // low d=1：n=1 时唯一非零读取是 k=0 -> 坐标 1 的 x1，系数 4096
    filters: { low: [4096, 24576, 4096], high: [32768] },
    boundary: 'zero',
  });
  const pos = Core.computeTrack(mk(4));   // lowNum = 4096*4 = 16384 = 0.5*32768
  assert.equal(pos.low[1], 1);
  assert.equal(pos.mid[1], -1);
  const fpos = Core.inspectFrame(mk(4), 1);
  assert.equal(fpos.low.isTie, true);
  assert.equal(fpos.low.remainder, 16384);
  assert.equal(fpos.low.raw, 0.5);
  assert.equal(fpos.low.code, 1);

  const neg = Core.computeTrack(mk(-4)); // lowNum = -16384 = -0.5*32768
  assert.equal(neg.low[1], -1);
  assert.equal(neg.mid[1], 1);
  const fneg = Core.inspectFrame(mk(-4), 1);
  assert.equal(fneg.low.code, -1);
  assert.equal(fneg.low.raw, -0.5);
});

test('校验：偶长 / 超 257 / 不对称 / 和不为 32768 / 非整数 均报错', () => {
  const base = {
    samples: Int16Array.from([1, 2, 3]), sampleRate: 48000, channels: 1,
    filters: { low: [32768], high: [4096, 24576, 4096] }, boundary: 'zero',
  };
  const bad = (patch) => Core.validateCase({ ...base, filters: { ...base.filters, ...patch } }).errors;
  assert.ok(bad({ low: [1, 2] }).some((e) => /偶数/.test(e)));
  assert.ok(bad({ low: new Array(259).fill(0).map((_, i) => (i === 129 ? 32768 : 0)) }).some((e) => /257/.test(e)));
  assert.ok(bad({ low: [1, 2, 1] }).some((e) => /整数和为 4.*32768|32768/.test(e)));
  assert.ok(bad({ low: [1, 2, 3] }).some((e) => /不对称/.test(e)));
  assert.ok(bad({ low: [1.5, 29768, 1.5] }).some((e) => /非整数|整数数组/.test(e)));
  const v = Core.validateCase({ ...base, sampleRate: 44100 });
  assert.ok(v.errors.some((e) => /48000/.test(e)));
  const v2 = Core.validateCase({ ...base, channels: 2 });
  assert.ok(v2.errors.some((e) => /单声道/.test(e)));
  assert.throws(() => Core.computeTrack({ ...base, filters: { low: [1, 2], high: [1, 2] } }), /校验失败/);
});

test('时间格式化：帧级秒与分秒毫秒', () => {
  assert.equal(Core.formatFrameSeconds(1, 48000), '0.000021');
  assert.equal(Core.formatFrameSeconds(12000, 48000), '0.250000');
  assert.equal(Core.formatFrameTime(12000, 48000), '00:00.250');
  assert.equal(Core.formatFrameTime(48000, 48000), '00:01.000');
});

test('示例包：ZIP 读取 + PCM16 解析 + 与 Python oracle 逐码一致（两种边界）', async () => {
  const c = await loadSampleCase();
  assert.equal(c.sampleRate, 48000);
  assert.equal(c.channels, 1);
  assert.equal(c.bitsPerSample, 16);
  assert.equal(c.samples.length, 12000);
  assert.deepEqual(c.filters, { low: [4096, 8192, 8192, 8192, 4096], high: [4096, 24576, 4096] });

  const expected = JSON.parse(fs.readFileSync(EXPECTED_JSON, 'utf8'));
  for (const boundary of ['zero', 'loop']) {
    const t = Core.computeTrack({ samples: c.samples, sampleRate: 48000, channels: 1, filters: c.filters, boundary });
    const e = expected.boundaries[boundary];
    assert.equal(t.N, e.N);
    assert.equal(t.D, e.D);
    assert.deepEqual(Array.from(t.dry), e.dry, `${boundary} dry`);
    assert.deepEqual(Array.from(t.low), e.low, `${boundary} low`);
    assert.deepEqual(Array.from(t.mid), e.mid, `${boundary} mid`);
    assert.deepEqual(Array.from(t.high), e.high, `${boundary} high`);
    assert.deepEqual(Array.from(t.lowTieFrames), e.lowTieFrames, `${boundary} low ties`);
    assert.deepEqual(Array.from(t.highTieFrames), e.highTieFrames, `${boundary} high ties`);
    assert.ok(Core.identityCheck(t).ok, `${boundary} identity`);
    // 合计列就是对齐干声
    for (let n = 0; n < t.N; n += 997) assert.equal(t.sum[n], t.dry[n]);
  }
});

test('导出 PCM32 WAV 与 Python oracle 产物逐字节相同', async () => {
  const c = await loadSampleCase();
  for (const boundary of ['zero', 'loop']) {
    const t = Core.computeTrack({ samples: c.samples, filters: c.filters, boundary });
    for (const ch of ['low', 'mid', 'high']) {
      const buf = Buffer.from(Wav.encodePcm32Wav(t[ch], 48000));
      const ref = fs.readFileSync(path.join(ORACLE_WAV_DIR, `desk.${boundary}.${ch}.pcm32.wav`));
      assert.ok(buf.equals(ref), `WAV bytes differ: ${boundary}/${ch}`);
      // 回读校验头与码
      const back = Wav.parsePcm32Wav(buf);
      assert.equal(back.sampleRate, 48000);
      assert.equal(back.channels, 1);
      assert.equal(back.bitsPerSample, 32);
      assert.equal(back.frames, t.N);
      assert.deepEqual(Array.from(back.samples), Array.from(t[ch]));
    }
  }
});

test('选区 [a,b) 与整轨同位置逐码相同（含边界附近与末尾区间）', async () => {
  const c = await loadSampleCase();
  for (const boundary of ['zero', 'loop']) {
    const input = { samples: c.samples, filters: c.filters, boundary };
    const t = Core.computeTrack(input);
    const intervals = [[0, 1], [0, 3], [0, 4], [1, 5], [9, 20], [100, 300], [11995, 12000], [11999, 12000]];
    for (const [a, b] of intervals) {
      const v = Core.verifySelection(input, t, a, b);
      assert.ok(v.identical, `区间 [${a},${b}) 不一致 diffs=${v.fullRecomputeDiffs} probes=${v.probeDiffs}`);
      // 导出选区切片即整轨同位置切片
      const slice = t.low.subarray(a, b);
      const probe = Core.inspectFrame(input, a);
      assert.equal(probe.low.code, slice[0]);
    }
  }
});

test('内嵌示例 base64 与 samples/crossover-cases.zip 内容一致', () => {
  const sampleB64 = require(path.join(ROOT, 'src', 'sample-b64.js'));
  const embedded = Buffer.from(sampleB64.zipBase64, 'base64');
  assert.ok(embedded.equals(fs.readFileSync(SAMPLE_ZIP)));
});
