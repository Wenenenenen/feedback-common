#!/usr/bin/env node
// 用浏览器同源的 src 模块跑完整管线并导出 PCM32 WAV，供与 Python oracle 逐字节/逐码对拍。
// 用法: node tools/run-core.mjs <case.zip|case-dir> <outdir> [zero|loop|both]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Core = require(path.join(root, 'src/core.js'));
const Wav = require(path.join(root, 'src/wav.js'));
const Zip = require(path.join(root, 'src/zip.js'));

async function loadCase(p) {
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    const wavName = fs.readdirSync(p).find((n) => n.toLowerCase().endsWith('.wav'));
    const wav = Wav.parsePcm16Wav(fs.readFileSync(path.join(p, wavName)));
    const filters = JSON.parse(fs.readFileSync(path.join(p, 'filters.json'), 'utf8'));
    return { wavName, ...wav, filters };
  }
  const zip = await Zip.readZip(fs.readFileSync(p));
  const wavEntry = Zip.findEntry(zip, '.wav');
  const jsonEntry = Zip.findEntry(zip, 'filters.json') || Zip.findEntry(zip, '.json');
  if (!wavEntry || !jsonEntry) throw new Error('zip 中缺少 wav/filters.json');
  const wav = Wav.parsePcm16Wav(new Uint8Array(wavEntry.data));
  const filters = JSON.parse(new TextDecoder().decode(jsonEntry.data));
  return { wavName: path.basename(wavEntry.name), ...wav, filters };
}

const [, , casePath, outDir, modeArg] = process.argv;
if (!casePath || !outDir) {
  console.error('用法: node tools/run-core.mjs <case.zip|dir> <outdir> [zero|loop|both]');
  process.exit(64);
}
fs.mkdirSync(outDir, { recursive: true });
const c = await loadCase(path.resolve(casePath));
const modes = modeArg === 'zero' || modeArg === 'loop' ? [modeArg] : ['zero', 'loop'];
const base = c.wavName.replace(/\.wav$/i, '');
for (const boundary of modes) {
  const track = Core.computeTrack({
    samples: c.samples, sampleRate: c.sampleRate, channels: c.channels,
    filters: c.filters, boundary,
  }, (done, total) => { if (done % 200000 === 0 || done === total) process.stderr.write(`\r${boundary} ${done}/${total}`); });
  process.stderr.write('\n');
  const id = Core.identityCheck(track);
  console.log(`[${boundary}] N=${track.N} D=${track.D} ms=${track.stats.ms.toFixed(1)} identity=${id.ok} ` +
    `ties low=${track.stats.low.tieCount} high=${track.stats.high.tieCount}`);
  for (const ch of ['low', 'mid', 'high']) {
    const buf = Wav.encodePcm32Wav(track[ch], track.sampleRate);
    const out = path.join(outDir, `${base}.${boundary}.${ch}.pcm32.wav`);
    fs.writeFileSync(out, Buffer.from(buf));
    console.log(' wrote', out, buf.byteLength, 'bytes');
  }
}
