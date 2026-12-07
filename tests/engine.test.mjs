// 引擎回归测试：与独立 Python 参考实现（tools/ref_engine.py）的摘要比对 + 性能预算
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { decodeCase, runTrap, scanWorstGaps, shiftPlates, exportAuditJSON, normalizeParams, manualGapScan } from '../src/engine.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');

// 与 tools/ref_engine.py 逐像素比对得出的摘要（labels/out/delta/gaps 全一致）
const GOLDEN = {
  'label_plates.json': { h: '9d3fb535e95f0bb75334428e4f7a62c46aaf75ae4f6d1ba971b36ff85514953b', gaps: 734, regions: 6, trapped: 424 },
  'thinline.json': { h: '9450121d6863d1e86a3034954f10ad0ce05ac528f5dc8c9bee17fbca469b8251', gaps: 0, trapped: 96 },
  'opaque.json': { h: 'ab564c9675758e74dc79734627eb1e517dc8f3b9a9ab0fa41825d49ed0264574', gaps: 74, trapped: 400 },
  'centerline.json': { h: '88b9637cdd1a20317f6204e5cb89f40749dc8d502fe88918a0cf135a741a4983', gaps: 0, trapped: 320 },
  'tac.json': { h: '7d6cfaa23ef4e902d287075f4a665beccbb02116e5d9d3cf77b79bb8f975c2d0', gaps: 0, trapped: 0 },
  'smallstep.json': { h: 'db3684a7247b2f39be159ca277a2209440fcb5573626bb118b93e79851c8afef', gaps: 0, trapped: 0 },
  'nonsquare.json': { h: '4c5d925675e94b4d2b6c9e3f595ecbc121179897472c243c17c2a03994772254', gaps: 5494, trapped: 205 },
};

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`✓ ${name}`);
  else { failures++; console.log(`✗ ${name} ${detail}`); }
}

for (const [file, g] of Object.entries(GOLDEN)) {
  const raw = JSON.parse(fs.readFileSync(path.join(fixtures, file), 'utf8'));
  const model = decodeCase(raw);
  const res = runTrap(model);
  const scan = scanWorstGaps(res);
  const h = crypto.createHash('sha256');
  for (let c = 0; c < res.inks.length; c++) {
    h.update(Buffer.from(res.outPlates[c]));
    h.update(Buffer.from(res.trapPlates[c]));
  }
  const hex = h.digest('hex');
  check(`${file} out+delta 摘要`, hex === g.h, hex);
  check(`${file} 漏白点计数`, scan.gapPixelCount === g.gaps, `${scan.gapPixelCount} vs ${g.gaps}`);
  check(`${file} 陷印像素数`, res.trappedPixelCount === g.trapped, `${res.trappedPixelCount} vs ${g.trapped}`);
  if (g.regions) check(`${file} 连通区数`, res.numRegions === g.regions, `${res.numRegions} vs ${g.regions}`);
}

// —— 专项规则 ——
const raw = JSON.parse(fs.readFileSync(path.join(fixtures, 'thinline.json'), 'utf8'));
const model = decodeCase(raw);
const res = runTrap(model);
const W = res.width;
// 细线门控：扩张只允许写入「目标连通区」。
// 该图自左至右为 Y(0) / M(1) / 1px K线(2) / C(3)。C 版只与 K线 相邻（3->2），
// 不得穿透 1px K 线写入 M(1) 或 Y(0)。K 线内可合法接收相邻源区的陷印。
let penetration = 0;
for (let i = 0; i < W * res.height; i++) {
  if (res.labels[i] === 1 || res.labels[i] === 0) {
    if (res.trapPlates[0][i]) penetration++; // C 墨出现在线左侧
  }
}
check('细线门控：C 墨不穿透 1px K 线进入左侧区域', penetration === 0, `穿透像素 ${penetration}`);
// 所有陷印增量只出现在「某个扩张的 dst 区域」
const dstRegions = new Set();
for (const d of res.decisions) for (const e of d.expansions) dstRegions.add(e.dst);
let wrongRegion = 0;
for (let i = 0; i < W * res.height; i++) {
  let hasTrap = false;
  for (let c = 0; c < res.inks.length; c++) if (res.trapPlates[c][i]) { hasTrap = true; break; }
  if (hasTrap && !dstRegions.has(res.labels[i])) wrongRegion++;
}
check('陷印仅落在扩张目标连通区', wrongRegion === 0, `越界像素 ${wrongRegion}`);
// 纸区不得被陷印
let paperTrapped = 0;
for (let i = 0; i < W * res.height; i++) {
  if (res.isPaper[res.labels[i]]) {
    for (let c = 0; c < res.inks.length; c++) if (res.trapPlates[c][i]) { paperTrapped++; break; }
  }
}
check('纸白不接收陷印', paperTrapped === 0, `纸白陷印像素 ${paperTrapped}`);

// TAC 案例：任何像素 out 总墨量不超过上限且原墨不减少
const tacRaw = JSON.parse(fs.readFileSync(path.join(fixtures, 'tac.json'), 'utf8'));
const tacModel = decodeCase(tacRaw);
const tacRes = runTrap(tacModel);
let overTac = 0, origCut = 0, addedOverLimit = 0;
for (let i = 0; i < tacRes.width * tacRes.height; i++) {
  let sOrig = 0, sOut = 0;
  for (let c = 0; c < tacRes.inks.length; c++) {
    sOrig += tacRes.origPlates[c][i];
    sOut += tacRes.outPlates[c][i];
    if (tacRes.outPlates[c][i] < tacRes.origPlates[c][i]) origCut++;
  }
  // 原墨已超上限的像素仅保留原墨；其余任何像素不得超上限
  if (sOrig < tacRes.params.tac_limit && sOut > tacRes.params.tac_limit) overTac++;
  if (sOrig >= tacRes.params.tac_limit && sOut > sOrig) addedOverLimit++;
}
check('TAC 上限不被突破（原墨未满额像素）', overTac === 0, `超限像素 ${overTac}`);
check('原墨已满额时不再新增陷印', addedOverLimit === 0, `新增像素 ${addedOverLimit}`);
check('原墨量绝不削减', origCut === 0, `被削减通道像素 ${origCut}`);

// 不透明专色优先：opaque 案例中 GOLD 不向 C 扩，C 向 GOLD 扩
const opRes = runTrap(decodeCase(JSON.parse(fs.readFileSync(path.join(fixtures, 'opaque.json'), 'utf8'))));
const opDec = opRes.decisions.find((d) => d.kind === 'opaque');
check('专色优先判决存在', !!opDec, JSON.stringify(opDec && opDec.expansions));
if (opDec) {
  const e = opDec.expansions[0];
  check('专色优先方向：透明区 -> 不透明区', opRes.hasOpaque[e.dst] === 1 && opRes.hasOpaque[e.src] === 0, JSON.stringify(e));
  check('专色优先半径 = 陷印宽', e.r === opRes.params.trap_width, `r=${e.r}`);
}

// 手工偏移：shiftPlates 越界取 0（dx=1 时最左列无源，取 0；最右列来自原图倒数第二列）
const shifted = shiftPlates(res.outPlates, res.inks.map(() => [1, 0]), W, res.height);
check('手工偏移越界置 0', shifted[0][0] === 0, `left ${shifted[0][0]}`);
check('手工偏移位移正确', shifted[0][W - 1] === res.outPlates[0][W - 2], `${shifted[0][W - 1]} vs ${res.outPlates[0][W - 2]}`);

// 导出审计 JSON 字段齐全
const audit = exportAuditJSON(res, scanWorstGaps(res));
for (const k of ['width', 'height', 'params', 'trapped_pixel_count', 'gap_pixel_count', 'out_plates', 'trap_delta_plates', 'worst_gaps']) {
  check(`审计字段 ${k}`, k in audit);
}
check('worst_gaps 含各版偏移向量', audit.worst_gaps.length === 0 || Array.isArray(audit.worst_gaps[0].offsets), '');

// —— 性能预算：512×512、8 色、满额陷印 6px + 半径 3 扫描 ——
const worstRaw = JSON.parse(fs.readFileSync(path.join(fixtures, 'worst512.json'), 'utf8'));
const wModel = decodeCase(worstRaw);
const t0 = performance.now();
const wRes = runTrap(wModel);
const t1 = performance.now();
const wScan = scanWorstGaps(wRes);
const t2 = performance.now();
check('最坏 512 案例陷印 ≤ 2500ms', t1 - t0 <= 2500, `${(t1 - t0).toFixed(0)}ms`);
check('最坏 512 案例扫描 ≤ 1500ms', wScan.scanMs <= 1500, `${wScan.scanMs.toFixed(0)}ms`);
check('陷印+扫描总计 ≤ 3000ms（Node 上限）', t2 - t0 <= 3000, `${(t2 - t0).toFixed(0)}ms`);

// 参数边界被钳制
check('参数钳制 trap_width', normalizeParams({ trap_width: 99, misreg_radius: 9 }).trap_width === 6 && normalizeParams({ misreg_radius: 9 }).misreg_radius === 3);

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n全部通过');

// —— 手工偏移漏白扫描与暴力枚举一致 ——
{
  const rawM = JSON.parse(fs.readFileSync(path.join(fixtures, 'label_plates.json'), 'utf8'));
  const mM = decodeCase(rawM);
  const rM = runTrap(mM);
  const offs = rM.inks.map((_, c) => [(c % 2 === 0 ? 2 : -2), (c % 3 === 0 ? 1 : -1)]);
  const manual = manualGapScan(rM.outPlates, offs, rM.width, rM.height, rM.params, rM.origSum);
  const C = rM.inks.length, W2 = rM.width, Ht = rM.height;
  const maxAbs = Math.max(...offs.map((o) => Math.max(Math.abs(o[0]), Math.abs(o[1]))));
  const inset = Math.max(rM.params.misreg_radius, maxAbs);
  let brute = 0;
  for (let y = inset; y <= Ht - 1 - inset; y++) {
    for (let x = inset; x <= W2 - 1 - inset; x++) {
      const i = y * W2 + x;
      if (rM.origSum[i] < rM.params.paper_threshold) continue;
      let total = 0;
      for (let c = 0; c < C; c++) total += rM.outPlates[c][(y - offs[c][1]) * W2 + (x - offs[c][0])];
      if (total < rM.params.gap_threshold) brute++;
    }
  }
  check('手工偏移漏白与暴力枚举一致', manual.gapPixelCount === brute, `${manual.gapPixelCount} vs ${brute}`);
  check('手工偏移安全内区 = max(R, max|偏移|)', manual.inset === inset, `${manual.inset} vs ${inset}`);
}
