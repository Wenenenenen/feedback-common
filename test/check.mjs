// 用 decoder.js 解码同一份样本，与 test/ref.py 的独立实现逐点对比。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { decode, encodeWav } from '../decoder.js';

const spec = JSON.parse(readFileSync(new URL('../samples/loop-adpcm.json', import.meta.url)));
const [ls, le] = spec.loop;

let fail = 0;
for (const mode of ['restore', 'tail']) {
  const ref = JSON.parse(execFileSync('python3', ['-I', 'test/ref.py', mode]).toString());
  const r = decode(spec, { loopStart: ls, loopEnd: le, wraps: spec.wraps, mode });

  const eq = (name, a, b) => {
    const ok = JSON.stringify(a) === JSON.stringify(b);
    if (!ok) { fail++; console.error(`✗ [${mode}] ${name}: js=${JSON.stringify(a)} ref=${JSON.stringify(b)}`); }
    else console.log(`✓ [${mode}] ${name}`);
  };

  eq('总帧数', r.frames, ref.frames);
  eq('首次起点状态', [r.firstState.p, r.firstState.i], ref.firstState);
  eq('sha256(PCM16)', createHash('sha256').update(Buffer.from(r.samples.buffer, 0, r.frames * 2)).digest('hex'), ref.sha256);

  for (const [c, [src, code, preP, preI, ev, sample]] of Object.entries(ref.checkpoints)) {
    const o = Number(c);
    eq(`帧${o} [源帧,码,前p,前i,事件,样本]`,
       [r.srcFrame[o], r.code[o], r.preP[o], r.preI[o], r.event[o], r.samples[o]],
       [src, code, preP, preI, ev, sample]);
  }

  // WAV 导出的数据段必须与解码样本逐字节一致（任意试听区间一致性的基础）
  const wav = new DataView(encodeWav(r.samples));
  let wavOk = wav.getUint32(24, true) === 48000 && wav.getUint16(34, true) === 16;
  for (let k = 0; k < r.frames && wavOk; k += 997)
    wavOk = wav.getInt16(44 + k * 2, true) === r.samples[k];
  eq('WAV 头与抽样数据段一致', wavOk, true);
}

process.exit(fail ? 1 : 0);
