// Node 对等测试：JS 核心 vs Python 参考实现，硬阈值 2e-5。
import { readFileSync } from "node:fs";
import { computeProbe, rayHit, vnorm, vsub } from "./hemisphere.js";

const TOL = 2e-5;
const data = JSON.parse(readFileSync("/tmp/cross_cases.json", "utf8"));
let fails = 0;
let checks = 0;

function cmp(name, got, want, tol) {
  checks++;
  const ok = Math.abs(got - want) <= tol;
  if (!ok) {
    fails++;
    console.log(`FAIL ${name}: got ${got} want ${want} d=${Math.abs(got - want)}`);
  }
  return ok;
}

for (const tc of data.cases) {
  for (const pr of tc.probes) {
    const r = computeProbe(pr.p, pr.normal, tc.triangles);
    const ex = tc.expected.find((e) => e.probeId === pr.id);
    cmp(`${pr.id} ratio`, r.visibleRatio, ex.ratio, TOL);
    cmp(`${pr.id} omega`, r.omega, ex.omega, TOL);
    for (let k = 0; k < 3; k++) {
      cmp(`${pr.id} integ[${k}]`, r.vectorIntegral[k], ex.integ[k], TOL);
    }
    if (ex.bent === null) {
      checks++;
      if (r.bentNormal !== null) {
        fails++;
        console.log(`FAIL ${pr.id} bent should be null, got ${r.bentNormal}`);
      }
    } else {
      for (let k = 0; k < 3; k++) {
        cmp(`${pr.id} bent[${k}]`, r.bentNormal[k], ex.bent[k], TOL);
      }
    }
    // 守恒：比例在 [0,1]
    checks++;
    if (r.visibleRatio < -1e-12 || r.visibleRatio > 1 + 1e-12) {
      fails++;
      console.log(`FAIL ${pr.id} ratio out of range: ${r.visibleRatio}`);
    }
  }
}

// 射线查询
for (const rc of data.rays) {
  const got = rayHit(rc.triangles, rc.p, rc.d);
  checks++;
  const wantId = rc.expect ? rc.expect.triangle_id : null;
  const gotId = got ? got.triangleId : null;
  if (gotId !== wantId) {
    fails++;
    console.log(`FAIL ray p=${rc.p} d=${rc.d}: got id ${gotId} want ${wantId}`);
  } else if (got) {
    cmp("ray t", got.t, rc.expect.t, 1e-9);
  }
}

// 性能：满额场景计时
const full = data.cases[data.cases.length - 1];
const t0 = performance.now();
for (const pr of full.probes) computeProbe(pr.p, pr.normal, full.triangles);
const dt = performance.now() - t0;
console.log(`满额 ${full.triangles.length} 片 / ${full.probes.length} 点耗时 ${dt.toFixed(1)}ms`);

console.log(`\n${checks} 项检查，${fails} 项失败（阈值 ${TOL}）`);
process.exit(fails ? 1 : 0);
