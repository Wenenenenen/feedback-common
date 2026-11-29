#!/usr/bin/env node
/*
 * 对拍：JS 引擎 vs Python 参考实现，逐样本比较 out/v/d（含定点递推量）。
 * 用法：
 *   node tools/crosscheck.js            # 全部用例（自动先跑 Python 参考）
 *   node tools/crosscheck.js case-name  # 单用例
 *   node tools/crosscheck.js --no-ref   # 跳过参考生成
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'tests-data');
const OUT = path.join(ROOT, 'out');
const engine = require(path.join(ROOT, 'web', 'engine-core.js'));

function readF64(p) {
  const b = fs.readFileSync(p);
  return new Float64Array(b.buffer, b.byteOffset, b.length / 8);
}
function readI32(p) {
  const b = fs.readFileSync(p);
  return new Int32Array(b.buffer, b.byteOffset, b.length / 4);
}
function readPcm16(p) {
  const b = fs.readFileSync(p);
  const dv = new DataView(b.buffer, b.byteOffset, b.length);
  // 跳过 44 字节 WAV 头
  const n = (b.length - 44) / 2;
  const arr = new Int16Array(n);
  for (let i = 0; i < n; i++) arr[i] = dv.getInt16(44 + i * 2, true);
  return arr;
}

function compare(name, got, want, tol, maxShow) {
  if (got.length !== want.length) {
    return [`长度不符 got=${got.length} want=${want.length}`];
  }
  const diffs = [];
  let worst = 0;
  let worstAt = -1;
  for (let i = 0; i < got.length; i++) {
    const dd = Math.abs(got[i] - want[i]);
    if (dd > worst) { worst = dd; worstAt = i; }
    if (dd > tol && diffs.length < maxShow) {
      diffs.push(`  #${i}: got=${got[i]} want=${want[i]} Δ=${dd}`);
    }
  }
  if (diffs.length) {
    diffs.unshift(`${name} 超差（tol=${tol}，共 ${got.length} 点，最差 Δ=${worst}@${worstAt}）`);
  }
  return diffs;
}

async function runCase(caseName) {
  const dir = path.join(DATA, caseName);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  const wavBytes = fs.readFileSync(path.join(dir, 'in.wav'));
  const validated = engine.validateConfig(cfg);
  const wav = engine.parseWav(new Uint8Array(wavBytes));
  for (const ev of validated.events) {
    if (ev.frame >= wav.frames) {
      throw new Error(`${caseName}: event frame ${ev.frame} 超出帧数`);
    }
  }
  const t0 = Date.now();
  // Node 里用 setImmediate 让出，保证 async 路径与浏览器一致
  const res = await engine.processAll(wav, validated, {
    yield: () => new Promise((r) => setImmediate(r)),
  });
  const ms = Date.now() - t0;

  const refDir = path.join(OUT, 'ref-' + caseName);
  const problems = [];
  for (const mode of ['integral', 'direct']) {
    const refOut = readPcm16(path.join(refDir, mode + '.wav'));
    for (let ch = 0; ch < wav.channels; ch++) {
      const off = (i) => i * wav.channels + ch;
      const gotOut = res[mode].out[ch];
      const gotLen = gotOut.length;
      const refCh = new Int16Array(gotLen);
      for (let i = 0; i < gotLen; i++) refCh[i] = refOut[off(i)];
      problems.push(...compare(`${mode}/ch${ch}/out`, gotOut, refCh, 0, 5));
      problems.push(...compare(`${mode}/ch${ch}/v`,
        res[mode].v[ch], readI32(path.join(refDir, `${mode}_${ch}_v.i32`)), 0, 5));
      // d：双语言浮点路径不同，容差按 |d| 缩放宽到 1e-9 相对误差或绝对 1e-6
      const gotD = res[mode].d[ch];
      const wantD = readF64(path.join(refDir, `${mode}_${ch}_d.f64`));
      const dDiff = [];
      for (let i = 0; i < gotD.length; i++) {
        const tol = Math.max(1e-6, Math.abs(wantD[i]) * 1e-9);
        if (Math.abs(gotD[i] - wantD[i]) > tol) {
          dDiff.push(`  #${i}: got=${gotD[i]} want=${wantD[i]}`);
          if (dDiff.length >= 5) break;
        }
      }
      if (dDiff.length) problems.push(`${mode}/ch${ch}/d 超差\n` + dDiff.join('\n'));
      const gotZ = res[mode].z[ch];
      const wantZ = readF64(path.join(refDir, `${mode}_${ch}_z.f64`));
      const zDiff = [];
      for (let i = 0; i < gotZ.length; i++) {
        const tol = Math.max(1e-9, Math.abs(wantZ[i]) * 1e-12);
        if (Math.abs(gotZ[i] - wantZ[i]) > tol) {
          zDiff.push(`  #${i}: got=${gotZ[i]} want=${wantZ[i]}`);
          if (zDiff.length >= 5) break;
        }
      }
      if (zDiff.length) problems.push(`${mode}/ch${ch}/z 超差\n` + zDiff.join('\n'));
    }
  }
  // 裁剪一致性：subarray 必须与整轨逐样本相同
  const s = Math.floor(wav.frames / 3);
  const e = Math.floor((wav.frames * 2) / 3);
  const sl = engine.sliceResult(res, 'integral', s, e);
  for (let ch = 0; ch < wav.channels; ch++) {
    for (let i = 0; i < sl.frames; i++) {
      if (sl.out[ch][i] !== res.integral.out[ch][s + i]) {
        throw new Error(`${caseName}: 裁剪区间与整轨不一致 @${i}`);
      }
    }
  }
  return { ms, frames: wav.frames, channels: wav.channels, problems };
}

async function main() {
  const args = process.argv.slice(2);
  const noRef = args.includes('--no-ref');
  const names = args.filter((a) => !a.startsWith('--'));
  const all = fs.readdirSync(DATA).filter((n) =>
    fs.statSync(path.join(DATA, n)).isDirectory()).sort();
  const picked = names.length ? names : all;

  if (!noRef) {
    for (const name of picked) {
      const dir = path.join(DATA, name);
      const refDir = path.join(OUT, 'ref-' + name);
      fs.mkdirSync(refDir, { recursive: true });
      execFileSync('python3', ['-I', path.join(ROOT, 'tools', 'reference.py'),
        path.join(dir, 'config.json'), path.join(dir, 'in.wav'), refDir],
        { stdio: 'inherit' });
    }
  }

  let failures = 0;
  for (const name of picked) {
    try {
      const r = await runCase(name);
      if (r.problems.length) {
        failures++;
        console.log(`✗ ${name} (${r.frames} 帧 × ${r.channels} 声道, ${r.ms}ms)`);
        console.log(r.problems.join('\n'));
      } else {
        console.log(`✓ ${name}  帧数=${r.frames} 声道=${r.channels} 耗时=${r.ms}ms`);
      }
    } catch (e) {
      failures++;
      console.log(`✗ ${name} 异常: ${e.stack}`);
    }
  }
  process.exit(failures ? 1 : 0);
}

main();
