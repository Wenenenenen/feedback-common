/* 校验：用 engine.js 计算 scene，并与 Python 参考实现输出逐字段对比。
 * 用法：node tools/verify.js <scene.json> <ref_out_dir>
 */
"use strict";
const fs = require("fs");
const path = require("path");
const engine = require(path.join(__dirname, "..", "engine.js"));

const [scenePath, refDir] = process.argv.slice(2);
const scene = JSON.parse(fs.readFileSync(scenePath, "utf-8"));
const computed = engine.computeFrames(scene);

let mismatches = 0;
for (let k = 0; k < scene.frames.length; k++) {
  const ref = JSON.parse(fs.readFileSync(path.join(refDir, `frame-${k}.json`), "utf-8"));
  const got = engine.exportFrame(scene, computed, k);
  if (ref.width !== got.width || ref.height !== got.height || ref.frame !== got.frame) {
    console.error(`frame ${k}: 头部不一致`);
    mismatches++;
    continue;
  }
  for (let i = 0; i < ref.pixels.length; i++) {
    const a = JSON.stringify(ref.pixels[i]);
    const b = JSON.stringify(got.pixels[i]);
    if (a !== b) {
      if (mismatches < 5) {
        console.error(`frame ${k} pixel ${i} 不一致:\n  ref: ${a}\n  got: ${b}`);
      }
      mismatches++;
    }
  }
}
console.log(
  mismatches === 0
    ? `OK：${scene.frames.length} 帧全部一致（耗时 ${computed.elapsedMs.toFixed(1)} ms）`
    : `FAIL：${mismatches} 处不一致`
);
process.exit(mismatches === 0 ? 0 : 1);
