import { chromium } from "/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs";
import { readFileSync } from "node:fs";

const pageUrl = "file:///home/wendy/jianzhi/feedback-tasks/hemisphere-visibility-proof/web/index.html";
const full = JSON.parse(readFileSync("/tmp/full_scene.json", "utf8"));
let failures = 0;
const ok = (cond, name, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name} ${extra}`);
  if (!cond) failures++;
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

await page.goto(pageUrl);
await page.waitForFunction(() => document.getElementById("ratio").textContent !== "–");

// 1. 示例场景首帧
const ratio = await page.textContent("#ratio");
ok(Math.abs(parseFloat(ratio) - 0.82897195) < 2e-5, "示例 up 可见比例", ratio);
const rowCount = await page.locator("#probeTable tbody tr").count();
ok(rowCount === 2, "示例表格 2 行", `got ${rowCount}`);

// 2. 切换到 down，应无遮挡
await page.selectOption("#probeSelect", "1");
await page.waitForTimeout(50);
const ratioDown = parseFloat(await page.textContent("#ratio"));
ok(Math.abs(ratioDown - 1) < 1e-9, "down 无遮挡比例=1", String(ratioDown));

// 3. 射线查询（up 测点 +z 方向应命中片 #1，样例片 z=2）
await page.selectOption("#probeSelect", "0");
await page.fill("#dx", "0"); await page.fill("#dy", "0"); await page.fill("#dz", "1");
await page.click("#queryBtn");
const hitText = await page.textContent("#hitBox");
ok(hitText.includes("#1"), "+z 命中片 #1", hitText.trim().slice(0, 40));

// 4. 无命中方向
await page.fill("#dx", "10"); await page.fill("#dy", "0"); await page.fill("#dz", "0");
await page.click("#queryBtn");
const missText = await page.textContent("#hitBox");
ok(missText.includes("未命中"), "侧向方向未命中", missText.trim().slice(0, 30));

// 5. 满额载入与计时、逐点 2e-5 精度（走与文件导入相同的 loadScene 校验路径）
await page.evaluate((data) => window.loadHemisphereScene(
  { triangles: data.triangles, probes: data.probes }
), full);
await page.waitForFunction(() => {
  const meta = document.getElementById("sceneMeta").textContent;
  return meta.startsWith("128 片");
});
const meta = await page.textContent("#sceneMeta");
const ms = parseFloat(meta.match(/计算 ([\d.]+) ms/)[1]);
ok(ms < 10000, "满额计算 <10s", `${ms}ms`);

// 逐点比对
const exportJson = JSON.parse(await page.inputValue("#exportArea"));
ok(exportJson.length === 64, "导出 64 条");
let maxErr = 0, nullMismatch = 0;
full.expected.forEach((ex, i) => {
  const got = exportJson[i];
  maxErr = Math.max(maxErr, Math.abs(got.visibleRatio - ex.ratio));
  for (let k = 0; k < 3; k++) maxErr = Math.max(maxErr, Math.abs(got.vectorIntegral[k] - ex.integ[k]));
  if ((ex.bent === null) !== (got.bentNormal === null)) nullMismatch++;
  if (ex.bent && got.bentNormal)
    for (let k = 0; k < 3; k++) maxErr = Math.max(maxErr, Math.abs(got.bentNormal[k] - ex.bent[k]));
});
ok(maxErr <= 2e-5, "满额逐点各分量误差 ≤2e-5", `maxErr=${maxErr.toExponential(2)}`);
ok(nullMismatch === 0, "弯曲法线 null 判定一致", `mismatch=${nullMismatch}`);

// 6. 无方向阈值：极大片使积分向量长度 < 1e-8，应显示无方向且导出 null
const covered = JSON.parse(readFileSync("/tmp/covered.json", "utf8"));
await page.evaluate((d) => window.loadHemisphereScene(d), covered);
await page.waitForFunction(() => document.getElementById("sceneMeta").textContent.includes("2 片"));
const bentNote = await page.textContent("#bentVec");
ok(bentNote.includes("无方向"), "积分向量 <1e-8 显示无方向", bentNote.trim().slice(0, 30));
const expCovered = JSON.parse(await page.inputValue("#exportArea"));
ok(expCovered[0].bentNormal === null, "无方向导出 bentNormal=null", String(expCovered[0].bentNormal));

// 7. 截图：浅/深 + 手机宽（重新载入满额场景作为代表性画面）
await page.evaluate((d) => window.loadHemisphereScene(
  { triangles: d.triangles, probes: d.probes }
), full);
await page.waitForFunction(() => document.getElementById("sceneMeta").textContent.startsWith("128 片"));
await page.screenshot({ path: "/tmp/shot_light.png", fullPage: false });
await page.emulateMedia({ colorScheme: "dark" });
await page.waitForTimeout(80);
await page.evaluate(() => location.reload());
await page.waitForFunction(() => document.getElementById("ratio").textContent !== "–");
await page.screenshot({ path: "/tmp/shot_dark.png" });
await ctx.close();
const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
const p2 = await ctx2.newPage();
await p2.goto(pageUrl);
await p2.waitForFunction(() => document.getElementById("ratio").textContent !== "–");
await p2.screenshot({ path: "/tmp/shot_mobile.png" });

ok(errors.length === 0, "无控制台错误", errors.join(" | ").slice(0, 120));

await browser.close();
console.log(`\n${failures ? failures + " 项失败" : "全部通过"}`);
process.exit(failures ? 1 : 0);
