/*
 * 耳返校准台 —— 引擎测试（无第三方依赖）
 *
 *   node test/run-tests.js            手工语义用例 + case1 与 Python 参考逐帧比对
 *   node test/run-tests.js --stress   额外跑 60s / 20k 事件压力案件（需 Python，numpy 可选）
 *
 * Python 参考：tools/ref_render.py（独立实现 rules.txt）。
 * 可用 PYTHON=/path/to/python 指定解释器（压力比对优先用带 numpy 的解释器）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const os = require('os');
const E = require('../js/return-engine.js');

const root = path.join(__dirname, '..');
const stress = process.argv.includes('--stress');
let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log('  ok   ' + name);
  } else {
    failed++;
    failures.push(name);
    console.error('  FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}

function readS16le(p) {
  const b = fs.readFileSync(p);
  return new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}

function runPython(args, pyOverride) {
  const py = pyOverride || process.env.PYTHON || 'python3';
  const r = cp.spawnSync(py, args, { cwd: root, encoding: 'utf8', timeout: 300000 });
  if (r.status !== 0) {
    throw new Error('Python 参考运行失败: ' + py + ' ' + args.join(' ') +
      '\nstatus=' + r.status + (r.error ? ' error=' + r.error.message : '') +
      '\n' + (r.stderr || '') + (r.stdout || ''));
  }
  return r;
}

function pythonHasNumpy(py) {
  const r = cp.spawnSync(py, ['-I', '-c', 'import numpy'], { encoding: 'utf8' });
  return r.status === 0;
}

/* 构造内存 WAV 包（引擎接受 ArrayBuffer）。 */
function wavPack(sources, sends, returns, events, frames) {
  const files = {};
  const srcSpecs = [];
  for (const [id, samples, delay] of sources) {
    const file = id + '.wav';
    files[file] = E.encodeWavPcm16(Int16Array.from(samples), E.SAMPLE_RATE);
    srcSpecs.push({ id, file, delay });
  }
  return {
    json: { frames, sources: srcSpecs, sends, returns, events },
    files,
  };
}

console.log('\n[1] 舍入：半格远离零（Q8 /256）');
{
  const r = E.roundDiv256HalfAway;
  check('0 -> 0', r(0) === 0);
  check('+1 -> 0', r(1) === 0);
  check('+127 -> 0', r(127) === 0);
  check('+128 半格 -> +1（远离零）', r(128) === 1, 'got ' + r(128));
  check('+129 -> 1', r(129) === 1);
  check('+255 -> 1', r(255) === 1);
  check('+256 -> 1', r(256) === 1);
  check('+384 (1.5) -> 2', r(384) === 2);
  check('-127 -> 0', r(-127) === 0);
  check('-128 半格 -> -1（远离零）', r(-128) === -1, 'got ' + r(-128));
  check('-129 -> -1', r(-129) === -1);
  check('-255 -> -1', r(-255) === -1);
  check('-384 (-1.5) -> -2', r(-384) === -2);
}

console.log('\n[2] 手工合成案件：延时/补零、floor 渐变、链式接上、同帧末条、零长、omit 全同源');
{
  // 源 a：a[i]=(i+1)*100（32 样本），delay=2 => 输出 n 取 a[n-2]，n∈[2,33] 非零
  const a = Array.from({ length: 32 }, (_, i) => (i + 1) * 100);
  // 源 b：b[i]=(i+1)*10（8 样本），delay=-3 => n 取 b[n+3]，n∈[0,4]
  const b = Array.from({ length: 8 }, (_, i) => (i + 1) * 10);
  // 源 c：近满幅单样本，gain=512 => 累加后舍入 65534，应被钳到 32767
  const c = [32767];
  // 源 h：单样本 1，gain=±128 制造精确半格
  const h = [1];
  const pack = wavPack(
    [['a', a, 2], ['b', b, -3], ['c', c, 0], ['h', h, 0]],
    [
      { id: 'a-dry', source: 'a', gain: 256 },
      { id: 'a-aux', source: 'a', gain: 256 },
      { id: 'b-send', source: 'b', gain: 0 },
      { id: 'c-loud', source: 'c', gain: 512 },
      { id: 'h-pos', source: 'h', gain: 128 },
      { id: 'h-neg', source: 'h', gain: -128 },
    ],
    [
      { id: 'r-all', omit: [] },
      { id: 'r-minus-a', omit: ['a', 'c', 'h'] },
      { id: 'r-minus-b', omit: ['b'] },
      { id: 'r-loud', omit: [] },
      { id: 'r-half', omit: ['a', 'b', 'c'] },
    ],
    [
      // a-aux：10 起 256->0 /10 帧（含负数 floor）；15 起在旧渐变当帧值 128 上接 128->512 /5
      { frame: 10, send: 'a-aux', target: 0, length: 10 },
      { frame: 15, send: 'a-aux', target: 512, length: 5 },
      // a-dry 同帧两条：文件中末条 target=64 胜
      { frame: 20, send: 'a-dry', target: 128, length: 0 },
      { frame: 20, send: 'a-dry', target: 64, length: 0 },
      // b-send 零长：第 3 帧直接 256
      { frame: 3, send: 'b-send', target: 256, length: 0 },
    ],
    64
  );
  const m = E.compileCase(pack);
  check('编译成功，事件 5 条、去重后时间线 4 个键', m.eventCount === 5 &&
    m.sends.find((s) => s.id === 'a-dry').automation.length === 1 &&
    m.sends.find((s) => s.id === 'a-aux').automation.length === 2,
    'events=' + m.eventCount);

  // --- 增益曲线关键值（手工预算）---
  const g = (sid, n) => E.sendGainAt(m, sid, n);
  check('a-aux n=9 仍为初值 256', g('a-aux', 9) === 256);
  check('a-aux n=10 起帧取旧增益 256', g('a-aux', 10) === 256);
  check('a-aux n=11 = 256+floor(-256/10)=230（负数 floor）', g('a-aux', 11) === 230, 'got ' + g('a-aux', 11));
  check('a-aux n=12 = 204', g('a-aux', 12) === 204, 'got ' + g('a-aux', 12));
  check('a-aux n=14 = 153', g('a-aux', 14) === 153, 'got ' + g('a-aux', 14));
  check('a-aux n=15 新渐变从旧值 128 接上（链式）', g('a-aux', 15) === 128, 'got ' + g('a-aux', 15));
  check('a-aux n=16 = 128+floor(384/5)=204', g('a-aux', 16) === 204, 'got ' + g('a-aux', 16));
  check('a-aux n=17 = 281', g('a-aux', 17) === 281, 'got ' + g('a-aux', 17));
  check('a-aux n=19 = 435', g('a-aux', 19) === 435, 'got ' + g('a-aux', 19));
  check('a-aux n=20 达到 512 并保持', g('a-aux', 20) === 512 && g('a-aux', 63) === 512);
  check('a-dry 同帧末条胜：n=19 还是 256', g('a-dry', 19) === 256);
  check('a-dry n=20 起为末条 target 64（零长当帧生效）', g('a-dry', 20) === 64 && g('a-dry', 63) === 64);
  check('b-send n=2 增益 0', g('b-send', 2) === 0);
  check('b-send n=3 零长跳到 256', g('b-send', 3) === 256);

  // --- 源取样：整数延时 + 轨外补零 ---
  {
    const f0 = E.inspectFrame(m, 'r-all', 0);
    const aRow = f0.sends.find((s) => s.id === 'a-dry');
    const bRow = f0.sends.find((s) => s.id === 'b-send');
    check('a delay=2：n=0 源帧 -2 补零', aRow.sampleIndex === -2 && aRow.sample === 0 && aRow.inRange === false);
    check('b delay=-3：n=0 取 b[3]=40', bRow.sampleIndex === 3 && bRow.sample === 40, 'got ' + bRow.sample);
    const f2 = E.inspectFrame(m, 'r-all', 2);
    check('a n=2 取 a[0]=100', f2.sends.find((s) => s.id === 'a-dry').sample === 100);
    check('b n=2 取 b[5]=60', f2.sends.find((s) => s.id === 'b-send').sample === 60);
    const f34 = E.inspectFrame(m, 'r-all', 34);
    check('a n=34 源帧 32 越界补零', f34.sends.find((s) => s.id === 'a-dry').sample === 0);
    const f5 = E.inspectFrame(m, 'r-all', 5);
    check('b n=5 源帧 8 越界补零', f5.sends.find((s) => s.id === 'b-send').sample === 0);
  }

  // --- 返送混合：omit 按源排除全部同源发送；只除一次 256；末步舍入+限幅 ---
  {
    const at = (rid, n) => E.inspectFrame(m, rid, n);
    // r-minus-a：只剩 b-send
    let q = at('r-minus-a', 3);
    check('r-minus-a n=3 仅 b：acc=70*256=17920 -> 70', q.acc === 17920 && q.rounded === 70 && q.clipped === 70,
      JSON.stringify({ acc: q.acc, r: q.rounded, c: q.clipped }));
    q = at('r-minus-a', 4);
    check('r-minus-a n=4 -> 80', q.clipped === 80);
    q = at('r-minus-a', 0);
    check('r-minus-a n=0 b 增益 0 -> 0', q.clipped === 0);
    // r-minus-b：a-dry + a-aux 都在
    q = at('r-minus-b', 11);
    // a@11=1000；dry 256 -> 256000；aux 230 -> 230000；acc 486000；/256=1898.4375 -> 1898
    check('r-minus-b n=11 两路同源累加 acc=486000 -> 舍入 1898', q.acc === 486000 && q.rounded === 1898 && q.clipped === 1898,
      JSON.stringify({ acc: q.acc, r: q.rounded }));
    q = at('r-minus-b', 15);
    // a@15=1400；dry 256=358400；aux 128=179200；acc 537600 /256=2100
    check('r-minus-b n=15 链式接点处 acc=537600 -> 2100', q.acc === 537600 && q.clipped === 2100);
    q = at('r-minus-b', 20);
    // a@20=1900；dry 64=121600；aux 512=972800；acc 1094400 /256=4275
    check('r-minus-b n=20 acc=1094400 -> 4275', q.acc === 1094400 && q.clipped === 4275);
    // r-all n=3：a@3=200 两路各 256 => 51200+51200；b 70*256=17920；总 120320 /256=470
    q = at('r-all', 3);
    check('r-all n=3 三路 acc=120320 -> 470', q.acc === 120320 && q.clipped === 470, 'acc=' + q.acc);
    // 限幅：c-loud 单独返送（r-loud omit 为空但包含全部发送！）—— r-loud 含所有路，
    // 这里用专用返送 r-half 之外再验直接渲染 c 路：改用 inspect r-loud 只验证限幅上界存在；
    // 精确单路限幅由下面直接构造的模型验证。
    const loud = E.renderReturn(m, 'r-loud');
    check('r-loud 渲染长度 64 且出现 +32767 限幅', loud.length === 64 && loud.some((v) => v === 32767),
      'max=' + Math.max(...loud));
    // r-half 排除 a/b/c，只剩 h-pos(+128) 与 h-neg(-128)：n=0 h 样本=1
    q = at('r-half', 0);
    // acc = 1*128 + 1*(-128) = 0 -> 0（两路抵消）
    check('r-half 正负增益同源? 不同源 h 两路都保留：128-128=0', q.acc === 0 && q.clipped === 0);
  }

  // 精确半格/限幅的单路模型
  {
    const pack2 = wavPack(
      [['h', [1], 0], ['loud', [32767], 0]],
      [
        { id: 'hp', source: 'h', gain: 128 },
        { id: 'hn', source: 'h', gain: -128 },
        { id: 'lx', source: 'loud', gain: 512 },
      ],
      [
        { id: 'pos', omit: [] },          // 含 hp+hn+lx
        { id: 'hp-only', omit: ['loud'] }, // 仍含 h 的两路
        { id: 'lx-only', omit: ['h'] },
      ],
      [], 1
    );
    const m2 = E.compileCase(pack2);
    const hpOnly = E.inspectFrame(m2, 'hp-only', 0);
    // acc = 128 + (-128) = 0
    check('半格模型 h 两路抵消 acc=0', hpOnly.acc === 0);
    const lx = E.inspectFrame(m2, 'lx-only', 0);
    check('限幅前 rounded=65534，clipped=32767', lx.rounded === 65534 && lx.clipped === 32767,
      JSON.stringify({ r: lx.rounded, c: lx.clipped }));
    const rendered = E.renderReturn(m2, 'lx-only');
    check('渲染输出即钳位 PCM16 = 32767', rendered[0] === 32767);
  }

  // --- 区间渲染 == 整段切片（中段起播等价性）---
  {
    const full = E.renderReturn(m, 'r-minus-b');
    const intervals = [[0, 1], [1, 2], [3, 17], [10, 20], [15, 16], [30, 64], [7, 63]];
    let allOk = true;
    for (const [a, b] of intervals) {
      const part = E.renderReturn(m, 'r-minus-b', a, b);
      let ok = part.length === b - a;
      for (let i = 0; ok && i < part.length; i++) if (part[i] !== full[a + i]) ok = false;
      if (!ok) { allOk = false; console.error('   区间不一致 [' + a + ',' + b + ')'); }
    }
    check('任意半开区间直接渲染 == 整段切片', allOk);
    const pc = E.parityCheck(m, ['r-all', 'r-minus-a', 'r-minus-b'], [[0, 64], [3, 17], [20, 64]]);
    check('parityCheck 全部通过', pc.ok, JSON.stringify(pc.results.filter((r) => !r.ok)));
  }

  // --- WAV 编码头与往返 ---
  {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768, 12345]);
    const buf = E.encodeWavPcm16(samples, 48000);
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    const ascii = (o, n) => String.fromCharCode(...u8.slice(o, o + n));
    check('WAV RIFF/WAVE 头', ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE' && ascii(12, 4) === 'fmt ' && ascii(36, 4) === 'data');
    check('WAV PCM16 单声道 48k', dv.getUint16(20, true) === 1 && dv.getUint16(22, true) === 1 &&
      dv.getUint32(24, true) === 48000 && dv.getUint16(34, true) === 16);
    check('WAV data 长度 = n*2', dv.getUint32(40, true) === 12 && dv.getUint32(4, true) === 36 + 12);
    const parsed = E.parseWavPcm16(buf, 'test');
    check('WAV 往返样本逐位一致', parsed.samples.length === 6 &&
      [...parsed.samples].every((v, i) => v === samples[i]));
  }

  // --- 校验拒绝 ---
  {
    const bad = wavPack([['a', [1], 0]], [{ id: 's', source: 'a', gain: 999 }], [{ id: 'r', omit: [] }], [], 4);
    let threw = null;
    try { E.compileCase(bad); } catch (e) { threw = e; }
    check('Q8 越界 gain 被拒绝（code=gain-range）', threw && threw.code === 'gain-range', threw && threw.message);
    const bad2 = wavPack([['a', [1], 0]], [{ id: 's', source: 'nope', gain: 256 }], [{ id: 'r', omit: [] }], [], 4);
    threw = null;
    try { E.compileCase(bad2); } catch (e) { threw = e; }
    check('未知源引用被拒绝（code=send-source）', threw && threw.code === 'send-source');
    const bad3 = wavPack([['a', [1], 0]], [{ id: 's', source: 'a', gain: 256 }], [{ id: 'r', omit: ['ghost'] }], [], 4);
    threw = null;
    try { E.compileCase(bad3); } catch (e) { threw = e; }
    check('omit 未知源被拒绝（code=omit）', threw && threw.code === 'omit');
    const badWav = E.encodeWavPcm16(Int16Array.from([1, 2, 3]), 44100);
    threw = null;
    try { E.parseWavPcm16(badWav); } catch (e) { threw = e; }
    check('非 48k WAV 被拒绝（code=wav-rate）', threw && threw.code === 'wav-rate');
  }
}

console.log('\n[3] 内置案件数据 js/default-case-data.js 与 cases/case1 一致');
{
  const dp = require('../js/default-case-data.js');
  check('内置包 id=case1', dp.id === 'case1' && dp.json && Array.isArray(dp.json.sources));
  let ok = true;
  for (const src of dp.json.sources) {
    const embedded = E.base64ToBytes(dp.filesB64[src.file]);
    const disk = fs.readFileSync(path.join(root, 'cases', 'case1', src.file));
    if (embedded.length !== disk.length || !embedded.every((v, i) => v === disk[i])) ok = false;
  }
  check('内嵌 WAV 与 cases/case1 逐字节一致', ok);
  const pack = { json: dp.json, files: {} };
  for (const [name, b64] of Object.entries(dp.filesB64)) pack.files[name] = E.base64ToBytes(b64);
  const m = E.compileCase(pack);
  check('内置包可编译且 96000 帧', m.frames === 96000);
  check('内置包 guest-dry@57000 零长事件增益=192', E.sendGainAt(m, 'guest-dry', 57000) === 192);
  check('内置包 host-aux@25600 渐变增益=48', E.sendGainAt(m, 'host-aux', 25600) === 48);
}

console.log('\n[4] case1 与 Python 独立参考实现逐帧比对');
{
  const caseDir = path.join(root, 'cases', 'case1');
  const outDir = path.join(root, 'work', 'oracle', 'case1');
  const probes = ['0', '1', '11', '12', '13', '23999', '24000', '24001', '25600', '27199', '27200',
    '56999', '57000', '57001', '95999'];
  runPython(['-I', path.join('tools', 'ref_render.py'), caseDir, outDir, ...probes]);
  const json = JSON.parse(fs.readFileSync(path.join(caseDir, 'case.json'), 'utf8'));
  const files = {};
  for (const s of json.sources) files[s.file] = fs.readFileSync(path.join(caseDir, s.file));
  const m = E.compileCase({ json, files });

  const trace = JSON.parse(fs.readFileSync(path.join(outDir, 'trace.json'), 'utf8'));
  let traceMismatch = 0;
  let probeCount = 0;
  for (const p of trace.probes) {
    for (const rid of Object.keys(p.returns)) {
      probeCount++;
      const got = E.inspectFrame(m, rid, p.frame);
      const exp = p.returns[rid];
      if (got.acc !== exp.acc || got.rounded !== exp.rounded || got.clipped !== exp.clipped) {
        traceMismatch++; console.error('   mix trace mismatch', p.frame, rid);
      }
      for (let i = 0; i < got.sends.length; i++) {
        const a = got.sends[i];
        const b = exp.sends[i];
        if (a.id !== b.id || a.gain !== b.gain || a.sampleIndex !== b.source_frame ||
          a.sample !== b.sample || a.product !== b.product || a.included !== b.included) {
          traceMismatch++;
          console.error('   send trace mismatch', p.frame, rid, a.id, JSON.stringify({
            g: a.gain, si: a.sampleIndex, s: a.sample, p: a.product, inc: a.included,
          }), JSON.stringify(b));
        }
      }
    }
  }
  check('15 探针帧 × 3 返送的完整探针数据与参考一致（' + probeCount + ' 组）', traceMismatch === 0,
    traceMismatch + ' 处不一致');

  let rawDiffs = 0;
  for (const sd of m.sends) {
    const ref = readS16le(path.join(outDir, 'gain-' + sd.id + '.s16le'));
    const cur = E.gainCurve(m, sd.id);
    let d = 0;
    for (let i = 0; i < cur.length; i++) if (cur[i] !== ref[i]) d++;
    if (d) { rawDiffs += d; console.error('   gain 曲线不一致', sd.id, d); }
  }
  check('3 路发送 × 96000 帧增益曲线与参考逐位一致', rawDiffs === 0, rawDiffs + ' diffs');

  let mixDiffs = 0;
  for (const r of m.returns) {
    const out = E.renderReturn(m, r.id);
    const refPath = path.join(outDir, 'mix-' + r.id + '.s16le');
    const ref = readS16le(refPath);
    let d = 0;
    for (let i = 0; i < out.length; i++) if (out[i] !== ref[i]) d++;
    if (d) { mixDiffs += d; console.error('   mix 不一致', r.id, d); }
    // 导出 WAV 的 PCM 载荷（44 字节头之后）应与参考 raw s16le 逐字节相同
    const wavBytes = Buffer.from(E.encodeWavPcm16(out, 48000));
    const oracleBytes = fs.readFileSync(refPath);
    const payload = wavBytes.subarray(44);
    let bd = payload.length === oracleBytes.length ? 0 : 1;
    if (bd === 0) {
      for (let i = 0; i < payload.length; i++) if (payload[i] !== oracleBytes[i]) bd++;
    }
    if (bd) { mixDiffs += bd; console.error('   WAV 载荷不一致', r.id, bd); }
  }
  check('3 个返送 × 96000 帧 PCM16 与参考逐位一致（含 WAV 载荷）', mixDiffs === 0, mixDiffs + ' diffs');
}

if (stress) {
  console.log('\n[5] 压力案件 60s / 20k 事件 与 numpy 参考全量比对');
  const stressDir = path.join(root, 'work', 'stress');
  const oracleDir = path.join(root, 'work', 'oracle', 'stress');
  if (!fs.existsSync(path.join(stressDir, 'case.json'))) {
    console.log('  生成压力案件（合成 8×60s WAV，约 30-60s）...');
    runPython(['-I', path.join('tools', 'make_stress_case.py'), stressDir, '20261207']);
  }
  let py = process.env.PYTHON || 'python3';
  if (!pythonHasNumpy(py)) {
    const venvPy = path.join(root, '..', '_untrusted', 'oracle-venv', 'bin', 'python');
    if (fs.existsSync(venvPy) && pythonHasNumpy(venvPy)) py = venvPy;
  }
  console.log('  使用解释器: ' + py + ' (numpy=' + pythonHasNumpy(py) + ')');
  runPython(['-I', path.join('tools', 'ref_render.py'), stressDir, oracleDir,
    '0', '1', '2879999', '100000', '1440000', '2700000'], py);

  const t0 = Date.now();
  const sj = JSON.parse(fs.readFileSync(path.join(stressDir, 'case.json'), 'utf8'));
  check('压力案件 frames=2880000 且 events=20000', sj.frames === 2880000 && sj.events.length === 20000);
  const sfiles = {};
  for (const s of sj.sources) sfiles[s.file] = fs.readFileSync(path.join(stressDir, s.file));
  const m = E.compileCase({ json: sj, files: sfiles });
  const compileMs = Date.now() - t0;
  console.log('  编译耗时 ' + compileMs + ' ms；去重后时间线段 ' +
    m.sends.reduce((a, s) => a + s.automation.length, 0));
  check('20k 事件编译完成且时间线约 19.7k 段', m.eventCount === 20000 &&
    m.sends.reduce((a, s) => a + s.automation.length, 0) > 19000);

  let gd = 0;
  const tg = Date.now();
  for (const sd of m.sends) {
    const ref = readS16le(path.join(oracleDir, 'gain-' + sd.id + '.s16le'));
    const cur = E.gainCurve(m, sd.id);
    for (let i = 0; i < cur.length; i++) if (cur[i] !== ref[i]) gd++;
  }
  console.log('  24 条增益曲线（6912 万样本）比对耗时 ' + (Date.now() - tg) + ' ms');
  check('压力案件 24 路 × 2880000 增益全量逐位一致', gd === 0, gd + ' diffs');

  let md = 0;
  let worst = 0;
  for (const r of m.returns) {
    const t = Date.now();
    const out = E.renderReturn(m, r.id);
    const dt = Date.now() - t;
    worst = Math.max(worst, dt);
    const ref = readS16le(path.join(oracleDir, 'mix-' + r.id + '.s16le'));
    for (let i = 0; i < out.length; i++) if (out[i] !== ref[i]) md++;
  }
  console.log('  8 个返送渲染最重 ' + worst + ' ms');
  check('压力案件 8 返送 × 2880000 PCM 全量逐位一致', md === 0, md + ' diffs');
  check('最重返送（24 路全纳入）渲染 < 5000 ms', worst < 5000, worst + ' ms');

  const tr = JSON.parse(fs.readFileSync(path.join(oracleDir, 'trace.json'), 'utf8'));
  let tm = 0;
  for (const p of tr.probes) for (const rid of Object.keys(p.returns)) {
    const got = E.inspectFrame(m, rid, p.frame);
    const exp = p.returns[rid];
    if (got.acc !== exp.acc || got.clipped !== exp.clipped) tm++;
  }
  check('压力案件探针一致', tm === 0, tm + ' mismatches');
  const pc = E.parityCheck(m, ['ret0', 'ret7'], [[0, 1], [12345, 200000], [1440000, 1441000], [2875000, 2880000]]);
  check('压力案件中段区间与整段切片一致', pc.ok, JSON.stringify(pc.results.filter((x) => !x.ok)));
}

console.log('\n========================================');
console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');
if (failed) {
  console.error('失败项: ' + failures.join(' | '));
  process.exit(1);
}
console.log('ALL TESTS PASSED');
