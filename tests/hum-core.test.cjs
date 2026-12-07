'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Hum = require('../js/hum-core.js');
const Zip = require('../js/zipio.js');
const SAMPLE_REF = require('./fixtures/reference-sample.json');
const B = SAMPLE_REF.basis;

const ROOT = path.join(__dirname, '..');
const SAMPLE_ZIP = path.join(ROOT, 'samples', 'hum-phase-cases.zip');
const GOLDEN_WAV = path.join(__dirname, 'fixtures', 'sample-expected.wav');

async function loadSampleCase() {
  const zipBuf = fs.readFileSync(SAMPLE_ZIP);
  const packed = await Zip.loadCaseFromZipBuffer(new Uint8Array(zipBuf));
  const wav = Hum.decodeWav(packed.wavBytes);
  return { packed, wav };
}

test('样例包：ZIP 条目与 WAV/JSON 解析', async () => {
  const { packed, wav } = await loadSampleCase();
  const names = packed.entries.map((e) => e.name);
  assert.ok(names.some((n) => n.endsWith('transfer.wav')));
  assert.ok(names.some((n) => n.endsWith('reference.json')));
  assert.equal(packed.ref.harmonics, 2);
  assert.equal(wav.sampleRate, 8000);
  assert.equal(wav.channels, 1);
  assert.equal(wav.bitsPerSample, 16);
  assert.equal(wav.samples.length, 8000);
});

test('样例包：JS 核心输出与 Python Fraction 黄金 WAV 逐码一致', async () => {
  const { packed, wav } = await loadSampleCase();
  const res = Hum.processCase({ samples: wav.samples, sampleRate: 8000, ref: packed.ref });
  assert.equal(res.harmonics, 2);
  assert.equal(res.segments.length, 1);
  const seg = res.segments[0];
  assert.equal(seg.status, 'ok');
  assert.equal(seg.rank, 5);
  assert.deepEqual(seg.beta.map((v) => Math.round(v * 1e9) / 1e9), [500, 2, 0, 0, 1]);
  assert.equal(seg.tieFrames, 4);

  // 四个刻意构造的半整数舍入点：半整数远离零
  const expectedTies = { 20: 964, 60: 346, 72: 435, 7959: 173 };
  for (const [k, v] of Object.entries(expectedTies)) {
    assert.equal(res.output[Number(k)], v, `tie frame ${k}`);
  }
  // 端点与 interior 关键帧
  assert.equal(res.output[0], 1012); // w=0 -> 原码
  assert.equal(res.output[100], 500); // 标定起点附近 interior：y=394 - H(-106) = 500
  assert.equal(res.output[1300], 500);
  assert.equal(res.output[7999], 500); // 右端 w=0

  // 与黄金 WAV 的 PCM 载荷逐样本一致
  const golden = Hum.decodeWav(new Uint8Array(fs.readFileSync(GOLDEN_WAV)));
  assert.equal(golden.samples.length, res.output.length);
  for (let i = 0; i < res.output.length; i++) {
    assert.equal(res.output[i], golden.samples[i], `sample ${i}`);
  }
  // 编码出的 WAV 与 Python 黄金文件整文件逐字节相同（头也一致）
  const encoded = Buffer.from(Hum.encodeWav16(res.output, 8000));
  const goldenBytes = fs.readFileSync(GOLDEN_WAV);
  assert.ok(encoded.equals(goldenBytes), 'encoded WAV must equal golden byte-for-byte');
});

test('舍入规则：半整数远离零 + 限幅', () => {
  assert.equal(Hum.roundHalfAwayRat(Hum.rat(1927n, 2n)), 964n);
  assert.equal(Hum.roundHalfAwayRat(Hum.rat(-1927n, 2n)), -964n);
  assert.equal(Hum.roundHalfAwayRat(Hum.rat(9634n, 10n)), 963n); // 963.4 -> 963
  assert.equal(Hum.roundHalfAwayRat(Hum.rat(-9636n, 10n)), -964n); // -963.6 -> -964
});

/* ---------- 合成用例工具 ---------- */

function synthCase({ n = 1600, phase, segments, h = 2, coeffs = [500, 2, 0, 0, 1], music = null }) {
  const ph = phase || Array.from({ length: n }, (_, i) => Math.floor(i / 10) % 16);
  const samples = new Int16Array(n);
  for (let k = 0; k < n; k++) {
    const row = B[ph[k]];
    let v = coeffs[0]; // DC
    for (let j = 0; j < 2 * h; j++) v += coeffs[1 + j] * row[j];
    if (music) v += music[k];
    samples[k] = Math.max(-32768, Math.min(32767, Math.round(v)));
  }
  const ref = { basis: B, phase: ph, harmonics: h, segments };
  return { samples, ref };
}

test('奇异段：标定只含单一相位 -> 秩不足 -> 标记且整段原样保留', () => {
  const n = 400;
  const phase = new Array(n).fill(0); // 全程同一相位行
  const original = synthCase({
    n, phase, h: 2,
    segments: [{ start: 0, end: n, fade: 80, calibration: [[0, 200]] }],
  }).samples;
  const res = Hum.processCase({ samples: original, sampleRate: 8000, ref: { basis: B, phase, harmonics: 2, segments: [{ start: 0, end: n, fade: 80, calibration: [[0, 200]] }] } });
  assert.equal(res.segments[0].status, 'singular');
  assert.ok(res.segments[0].reason.includes('无唯一解'));
  for (let i = 0; i < n; i++) assert.equal(res.output[i], original[i], `singular frame ${i} untouched`);
});

test('空标定回退整段；重叠区间并集只计一次，与合并区间等价', () => {
  const n = 1600;
  const ph = Array.from({ length: n }, (_, i) => Math.floor(i / 10) % 16);
  const made = synthCase({ n, phase: ph, h: 2, segments: [] });
  const baseSeg = { start: 0, end: n, fade: 0, calibration: [[100, 900]] };
  const refA = { basis: B, phase: ph, harmonics: 2, segments: [baseSeg] };
  const resA = Hum.processCase({ samples: made.samples, ref: refA });
  // 重叠区间 [100,500) 与 [300,900) 并集 = [100,900)，重叠帧只计一次
  const refB = { basis: B, phase: ph, harmonics: 2, segments: [{ start: 0, end: n, fade: 0, calibration: [[100, 500], [300, 900]] }] };
  const resB = Hum.processCase({ samples: made.samples, ref: refB });
  assert.deepEqual(resB.segments[0].calibration, [[100, 900]]);
  assert.deepEqual(resA.output, resB.output);
  // mergeIntervals 直接覆盖：空区间过滤、乱序、相邻合并、重叠合并
  assert.deepEqual(Hum.mergeIntervals([[900, 900], [100, 500], [300, 900], [500, 600]]), [[100, 900]]);
  assert.deepEqual(Hum.mergeIntervals([[0, 10], [20, 30]]), [[0, 10], [20, 30]]);
  // 干净合成数据应被完美扣除（fade=0，w=1；输出只剩 DC=500）
  for (let i = 0; i < n; i++) assert.equal(resB.output[i], 500, `frame ${i} residual DC only`);
  // 空 calibration -> 整段标定，同样完美
  const refC = { basis: B, phase: ph, harmonics: 2, segments: [{ start: 0, end: n, fade: 0, calibration: [] }] };
  const resC = Hum.processCase({ samples: made.samples, ref: refC });
  assert.deepEqual(resC.segments[0].calibration, [[0, n]]);
  for (let i = 0; i < n; i++) assert.equal(resC.output[i], 500);
});

test('多段独立联合拟合 + 段间未锁相帧原样通过', () => {
  const n = 1600;
  const ph = Array.from({ length: n }, (_, i) => Math.floor(i / 10) % 16);
  // 段 A [0,400) 用 coeff A；段 B [600,1200) 用完全不同的 coeff B；[400,600) 与 [1200,1600) 是未锁相
  const coeffA = [0, 1, 0, 0, 0];          // 只有 h1cos 系数 1（基表单位）
  const coeffB = [0, 0, 0, 0, 2];          // 只有 h2sin 系数 2
  const samples = new Int16Array(n);
  for (let k = 0; k < n; k++) {
    const row = B[ph[k]];
    let v = 123; // 任意底噪
    if (k < 400) v += coeffA[1] * row[0];
    else if (k >= 600 && k < 1200) v += coeffB[4] * row[3];
    samples[k] = v;
  }
  const ref = {
    basis: B, phase: ph, harmonics: 2,
    segments: [
      { start: 0, end: 400, fade: 0, calibration: [[0, 400]] },
      { start: 600, end: 1200, fade: 0, calibration: [[600, 1200]] },
    ],
  };
  const res = Hum.processCase({ samples, ref });
  assert.equal(res.segments[0].status, 'ok');
  assert.equal(res.segments[1].status, 'ok');
  assert.ok(Math.abs(res.segments[0].beta[1] - 1) < 1e-9);
  assert.ok(Math.abs(res.segments[1].beta[4] - 2) < 1e-9);
  // 段内谐波扣净 -> 剩底噪 123
  for (let k = 0; k < 400; k++) assert.equal(res.output[k], 123, `A frame ${k}`);
  for (let k = 600; k < 1200; k++) assert.equal(res.output[k], 123, `B frame ${k}`);
  // 未锁相间隙原样
  for (let k = 400; k < 600; k++) assert.equal(res.output[k], samples[k]);
  for (let k = 1200; k < n; k++) assert.equal(res.output[k], samples[k]);
});

test('fade 权重公式：端点权重 0、fade 外权重 1、线性淡变', () => {
  const n = 200;
  const ph = Array.from({ length: n }, (_, i) => Math.floor(i / 10) % 16);
  // 合成信号就是 H=1 的 h1cos 项：y[k] = B[ph[k]][0]，拟合应精确恢复系数 1。
  // 于是扣除后 pre = H(k)*(1-w(k))，可逐点验证权重公式。
  const samples = new Int16Array(n);
  for (let k = 0; k < n; k++) samples[k] = B[ph[k]][0];
  const ref = { basis: B, phase: ph, harmonics: 1, segments: [{ start: 0, end: n, fade: 10, calibration: [[0, n]] }] };
  const res = Hum.processCase({ samples, ref });
  assert.equal(res.segments[0].status, 'ok');
  // k=0=end 端? 左端点：w=min(1,0,19.9...)=0；ph[0]=0 -> H=256 -> pre=256
  assert.equal(res.output[0], 256);
  // k=5：w=0.5；ph[5]=0 -> H=256 -> pre=128
  assert.equal(res.output[5], 128);
  // k=10：w=min(1,1,(199-10)/10)=1；ph[10]=1 -> H=237 -> pre=0
  assert.equal(res.output[10], 0);
  // 中段 k=100：w=1；ph[100]=10 -> B[10][0]=-181 -> pre=0
  assert.equal(res.output[100], 0);
  // k=199=end-1：w=(199-199)/10=0；ph[199]=3 -> H=98 -> out=98
  assert.equal(res.output[199], 98);
  // k=190：w=(199-190)/10=0.9；ph[190]=3 -> H=98 -> pre=9.8 -> 远离零舍入 10
  assert.equal(res.output[190], 10);
  // k=195：w=(199-195)/10=0.4；ph[195]=19%16=3 -> H=98 -> pre=58.8 -> 59
  assert.equal(res.output[195], 59);
});

test('fade=0 时权重恒为 1（含端点帧）', () => {
  const n = 160;
  const ph = Array.from({ length: n }, (_, i) => Math.floor(i / 10) % 16);
  const samples = new Int16Array(n);
  for (let k = 0; k < n; k++) samples[k] = 7 + B[ph[k]][0] + B[ph[k]][1]; // DC=7 + h1cos + h1sin
  const ref = { basis: B, phase: ph, harmonics: 1, segments: [{ start: 0, end: n, fade: 0, calibration: [[0, n]] }] };
  const res = Hum.processCase({ samples, ref });
  assert.equal(res.segments[0].status, 'ok');
  for (let k = 0; k < n; k++) assert.equal(res.output[k], 7, `frame ${k} 只剩 DC`);
});

test('WAV 编码对越界样本做 PCM16 限幅', () => {
  const bytes = Hum.encodeWav16(new Int16Array([1, 2]), 8000); // 正常往返见下测
  assert.equal(bytes.length, 48);
  const clamped = Hum.encodeWav16([40000, -40000, 32767.6, -32768.6], 8000);
  const dv = new DataView(clamped.buffer);
  assert.equal(dv.getInt16(44, true), 32767);
  assert.equal(dv.getInt16(46, true), -32768);
  assert.equal(dv.getInt16(48, true), 32767); // 32767.6 先四舍五入 32768 再钳到 32767
  assert.equal(dv.getInt16(50, true), -32768);
});

test('输入校验：采样率 / 时长 / phase 长度 / 段重叠', () => {
  const n = 100;
  const samples = new Int16Array(n);
  const goodRef = { basis: B, phase: new Array(n).fill(0), harmonics: 1, segments: [{ start: 0, end: n, fade: 0 }] };
  assert.throws(() => Hum.processCase({ samples, sampleRate: 44100, ref: goodRef }), /8000/);
  const longN = 480001; // 8000 Hz * 60 s = 480000 帧上限
  const longSamples = new Int16Array(longN);
  const longRef = { basis: B, phase: new Array(longN).fill(0), harmonics: 1, segments: [{ start: 0, end: longN, fade: 0 }] };
  assert.throws(() => Hum.processCase({ samples: longSamples, ref: longRef }), /60 秒/);
  const badPhase = { ...goodRef, phase: new Array(n - 1).fill(0) };
  assert.throws(() => Hum.processCase({ samples, ref: badPhase }), /phase 长度/);
  const overlap = {
    basis: B, phase: new Array(n).fill(0), harmonics: 1,
    segments: [{ start: 0, end: 60, fade: 0 }, { start: 50, end: 100, fade: 0 }],
  };
  assert.throws(() => Hum.processCase({ samples, ref: overlap }), /重叠/);
  const badCal = {
    basis: B, phase: new Array(n).fill(0), harmonics: 1,
    segments: [{ start: 0, end: n, fade: 0, calibration: [[10, 200]] }],
  };
  assert.throws(() => Hum.processCase({ samples, ref: badCal }), /标定区间/);
});

test('WAV 编解码往返', () => {
  const s = new Int16Array([0, 1, -1, 32767, -32768, 1234, -5678]);
  const bytes = Hum.encodeWav16(s, 8000);
  assert.equal(bytes.length, 44 + s.length * 2);
  const dec = Hum.decodeWav(bytes);
  assert.equal(dec.sampleRate, 8000);
  assert.deepEqual(Array.from(dec.samples), Array.from(s));
});

test('性能预算：60 秒（480000 帧）/ H=3 / 3 段在 Node 中快速完成', () => {
  const n = Hum.MAX_FRAMES; // 480000 = 8000 * 60
  const ph = Array.from({ length: n }, (_, i) => Math.floor(i / 10) % 16);
  const samples = new Int16Array(n);
  for (let k = 0; k < n; k++) {
    const row = B[ph[k]];
    samples[k] = (500 + 2 * row[0] + row[3] + 0.5 * row[5]) | 0;
  }
  const ref = {
    basis: B, phase: ph, harmonics: 3,
    segments: [
      { start: 0, end: 160000, fade: 80, calibration: [[100, 4000]] },
      { start: 160000, end: 320000, fade: 120, calibration: [[160100, 180000], [180000, 200000]] },
      { start: 320000, end: 480000, fade: 0, calibration: [[320000, 480000]] },
    ],
  };
  const t0 = Date.now();
  const res = Hum.processCase({ samples, ref });
  const ms = Date.now() - t0;
  assert.equal(res.segments.length, 3);
  assert.ok(res.segments.every((s) => s.status === 'ok'));
  assert.ok(ms < 3000, `60s H=3 处理耗时 ${ms}ms 超预算`);
  console.log(`[perf] 480000 frames H=3 3 segments: ${ms} ms`);
});
