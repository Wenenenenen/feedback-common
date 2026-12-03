#!/usr/bin/env node
/*
 * solve-cli.js — command-line entry for the dropout-covariance-repair core.
 *
 * Usage:
 *   node js/solve-cli.js <dropout.wav> <fit.json> <result.json> [repaired.wav]
 *
 * Prints timing and the max normal-equation residual; writes the same
 * unquantized-results JSON the page exports, and optionally the repaired WAV
 * (known codes copied sample-by-sample; missing values round-half-away from
 * zero and clamp to int16).
 */
"use strict";
const fs = require("fs");
const path = require("path");
const Wav = require("./wav.js");
const Solver = require("./solver.js");

function main() {
  const [, , wavPath, fitPath, outJson, outWav] = process.argv;
  if (!wavPath || !fitPath || !outJson) {
    process.stderr.write("用法: node js/solve-cli.js <dropout.wav> <fit.json> <result.json> [repaired.wav]\n");
    process.exit(2);
  }

  const wavBuf = fs.readFileSync(wavPath);
  const wav = Wav.decodeWav(new Uint8Array(wavBuf.buffer, wavBuf.byteOffset, wavBuf.byteLength));
  const parsed = Solver.parseCaseJson(fs.readFileSync(fitPath, "utf8"));
  const model = parsed.model;
  const regions = [[], []];
  for (const h of parsed.holes) regions[h[0]].push([h[1], h[2]]);
  const normRegions = [Solver.unionIntervals(regions[0]), Solver.unionIntervals(regions[1])];

  const result = Solver.solveCase({
    pcm: wav.pcm,
    frames: wav.frames,
    regions: normRegions,
    a: model.a,
    w: model.w,
    lambda: model.lambda
  });

  const payload = Solver.buildExportPayload(
    {
      name: path.basename(wavPath),
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      frames: wav.frames,
      bitsPerSample: wav.bitsPerSample,
      a: model.a, w: model.w, lambda: model.lambda,
      regions: result.regions
    },
    result
  );
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(payload, null, 2));

  if (outWav) {
    const outPcm = new Int16Array(wav.pcm); // known codes stay byte-identical
    for (const m of result.missing) outPcm[2 * m.frame + m.ch] = m.quantized;
    const bytes = Wav.encodeWav(outPcm, wav.sampleRate, wav.channels);
    fs.writeFileSync(outWav, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  const s = result.stats;
  console.log(JSON.stringify({
    wav: wavPath, fit: fitPath,
    frames: wav.frames, seconds: wav.frames / wav.sampleRate,
    order: result.p, missingCodes: result.M,
    solveMs: Math.round(s.totalMs * 100) / 100,
    assembleMs: Math.round(s.assembleMs * 100) / 100,
    factorMs: Math.round(s.factorMs * 100) / 100,
    maxNormalResidual: s.maxNormalResidual,
    objectiveTotal: s.total,
    outJson, outWav: outWav || null
  }, null, 2));
}

main();
