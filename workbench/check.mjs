// 验收脚本：真实 Chromium 里核对概览解码预算、参照独立、快速换旗竞态与细纹原图。
// 用法：node check.mjs（自动构建 dist 并在随机端口起服务）。
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright"
  ].filter(Boolean);
  let lastErr;
  for (const c of candidates) {
    try { return require(c); } catch (e) { lastErr = e; }
  }
  throw new Error("无法加载 playwright: " + (lastErr && lastErr.message));
}
const { chromium } = loadPlaywright();

const here = path.dirname(new URL(import.meta.url).pathname);
process.chdir(here);
fs.mkdirSync("dist", { recursive: true });
fs.copyFileSync("index.html", "dist/index.html");
const srv = require("./server.cjs");
await new Promise(r => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}/`;

const BUDGET = 147456;
const OVERVIEW = 360;
const DETAIL = 1280;
const fails = [];
const ok = (cond, msg) => {
  console.log((cond ? "ok  - " : "FAIL - ") + msg);
  if (!cond) fails.push(msg);
};

const browser = await chromium.launch();

async function open(dpr = 1) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 900 }, deviceScaleFactor: dpr });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(base);
  await page.waitForFunction(() => pic.complete && pic.naturalWidth > 0);
  return { ctx, page, errors };
}

const natural = page => page.evaluate(() => ({
  w: pic.naturalWidth,
  h: pic.naturalHeight,
  label: document.getElementById("out").textContent,
  src: new URL(pic.src).pathname
}));

const labelIs = (page, text) =>
  page.waitForFunction(t => document.getElementById("out").textContent === t, text, { timeout: 6000 });

// 读取 <img> 的实际像素指纹，用来分辨旗号/图案是否错配。
async function fingerprint(page, sel = "#pic") {
  return page.evaluate(async sel => {
    const img = document.querySelector(sel);
    if (!img || img.hidden || !img.naturalWidth) return null;
    try { await img.decode(); } catch (_) { return null; }
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let hash = 2166136261;
    for (let i = 0; i < d.length; i += 4) hash = Math.imul(hash ^ d[i + 2], 16777619) >>> 0;
    return { w: c.width, h: c.height, hash };
  }, sel);
}

// 1) 空缓存首屏：只请求并解码单张概览，DPR 1/2 各两轮都守预算。
for (const dpr of [1, 2]) {
  for (let round = 1; round <= 2; round++) {
    const { ctx, page, errors } = await open(dpr);
    const n = await natural(page);
    ok(n.w * n.h <= BUDGET,
      `DPR ${dpr} 第 ${round} 轮：首屏概览解码 ${n.w}×${n.h}=${n.w * n.h} ≤ ${BUDGET}`);
    ok(n.label === "1 概览", `DPR ${dpr} 第 ${round} 轮：首屏标签 ${n.label}`);
    ok(errors.length === 0, `DPR ${dpr} 第 ${round} 轮：无脚本错误`);
    await ctx.close();
  }
}

{
  // 空缓存下只应拿到概览，不能预取细纹
  const ctx = await browser.newContext({ viewport: { width: 900, height: 900 } });
  const page = await ctx.newPage();
  const reqs = [];
  page.on("request", r => { if (r.url().includes("/flag/")) reqs.push(r.url().split("/").slice(-2).join("/")); });
  await page.goto(base);
  await page.waitForFunction(() => pic.complete && pic.naturalWidth > 0);
  await page.waitForTimeout(150);
  ok(reqs.length === 1 && reqs[0] === "1/0", `空缓存首屏只请求一张概览 (${reqs.join(",")})`);
  await ctx.close();
}

// 2) 参照独立：乙旗留参照后切甲旗、开关细纹，参照旗号与像素都不变。
{
  const { ctx, page, errors } = await open(1);
  await page.click("#flag2");
  await labelIs(page, "2 概览");
  await page.click("#pinBtn");
  await page.waitForFunction(() => document.getElementById("pin").textContent === "2" && !refPic.hidden);
  const refBefore = await fingerprint(page, "#refPic");
  ok(!!refBefore, "参照已显示");

  await page.click("#flag1");
  await labelIs(page, "1 概览");
  await page.click("#detailBtn");
  await labelIs(page, "1 细纹");
  await page.waitForFunction(w => pic.naturalWidth === w, DETAIL);

  const refAfter = await fingerprint(page, "#refPic");
  ok((await page.textContent("#pin")) === "2", "开关细纹后参照旗号仍为乙旗");
  ok(JSON.stringify(refBefore) === JSON.stringify(refAfter), "开关细纹后参照像素完全未变");
  ok(refAfter.w === OVERVIEW, `参照保持概览解码 ${refAfter.w}×${refAfter.h}`);

  const main = await fingerprint(page, "#pic");
  ok(main.w === DETAIL, `当前主图切到细纹原图 ${main.w}×${main.h}`);
  ok((await page.textContent("#out")) === "1 细纹", "主图标签与甲旗细纹一致");
  ok(errors.length === 0, "参照流程无脚本错误");
  await ctx.close();
}

// 3) 快速换旗：人为拖慢甲旗，先点甲旗再立刻点乙旗，晚到的甲旗图不得覆盖乙旗。
{
  const { ctx, page } = await open(1);
  await page.click("#flag2");
  await labelIs(page, "2 概览");
  await page.route("**/flag/1/*", async route => {
    await new Promise(r => setTimeout(r, 500));
    route.continue();
  });
  await page.click("#flag1");   // 慢
  await page.click("#flag2");   // 快，应胜出
  await page.waitForTimeout(1200); // 等慢图确实返回
  const n = await natural(page);
  ok(n.label === "2 概览", `晚到的甲旗图未盖住乙旗 (${n.label})`);
  ok(n.src === "/flag/2/0", `主图仍指向乙旗概览 (${n.src})`);
  ok(n.w * n.h <= BUDGET, `竞态后主图仍在预算内 ${n.w}×${n.h}`);
  await ctx.close();
}

// 4) 细纹开合：乙旗 打开→收起→再打开，原图保持 1280，概览回到预算内。
{
  const { ctx, page } = await open(1);
  await page.click("#flag2");
  await labelIs(page, "2 概览");

  await page.click("#detailBtn");
  await labelIs(page, "2 细纹");
  await page.waitForFunction(w => pic.naturalWidth === w, DETAIL);
  let n = await natural(page);
  ok(n.w === DETAIL && n.h === DETAIL, `细纹原图 ${n.w}×${n.h}`);

  await page.click("#detailBtn");
  await labelIs(page, "2 概览");
  await page.waitForFunction(w => pic.naturalWidth === w, OVERVIEW);
  n = await natural(page);
  ok(n.w * n.h <= BUDGET, `收起后回到概览 ${n.w}×${n.h} ≤ ${BUDGET}`);

  await page.click("#detailBtn");
  await labelIs(page, "2 细纹");
  await page.waitForFunction(w => pic.naturalWidth === w, DETAIL);
  n = await natural(page);
  ok(n.w === DETAIL, `再次打开仍是完整原图 ${n.w}×${n.h}`);
  await ctx.close();
}

// 5) 交叉复测：钉乙旗后用较慢甲旗触发细纹，细纹未到就切回乙旗。
{
  const { ctx, page } = await open(1);
  await page.click("#flag2");
  await labelIs(page, "2 概览");
  await page.click("#pinBtn");
  await page.waitForFunction(() => document.getElementById("pin").textContent === "2");
  const refPrint = await fingerprint(page, "#refPic");

  await page.route("**/flag/1/*", async route => {
    await new Promise(r => setTimeout(r, 500));
    route.continue();
  });
  await page.click("#flag1");
  await page.click("#detailBtn"); // 甲旗细纹，慢
  await page.click("#flag2");     // 未到即切回乙旗
  await page.waitForTimeout(1200);

  const n = await natural(page);
  ok(n.label === "2 概览", `交叉后主图为乙旗概览 (${n.label})`);
  ok(n.w * n.h <= BUDGET, `交叉后主图解码 ${n.w}×${n.h} ≤ ${BUDGET}`);
  const mainPrint = await fingerprint(page, "#pic");
  const refNow = await fingerprint(page, "#refPic");
  ok(mainPrint.hash === refNow.hash, "主图与参照图案一致（均为乙旗）");
  ok(JSON.stringify(refNow) === JSON.stringify(refPrint), "参照像素自始至终未变");
  ok((await page.textContent("#pin")) === "2", "参照仍标记乙旗");
  ok(!(await page.evaluate(() => refPic.hidden)), "参照图案仍显示");
  await ctx.close();
}

// 6) 窄屏 + DPR 2：显示仍是 180 CSS 像素，解码不得随 DPR 放大。
{
  const ctx = await browser.newContext({ viewport: { width: 375, height: 720 }, deviceScaleFactor: 2, isMobile: true });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.waitForFunction(() => pic.complete && pic.naturalWidth > 0);
  const r = await page.evaluate(() => ({
    cssW: pic.getBoundingClientRect().width,
    nw: pic.naturalWidth,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
  }));
  ok(Math.round(r.cssW) === 180, `窄屏 DPR 2 下显示宽 ${r.cssW} CSS 像素`);
  ok(r.nw * r.nw <= BUDGET, `窄屏 DPR 2 下解码 ${r.nw}×${r.nw} ≤ ${BUDGET}`);
  ok(r.overflow === 0, "窄屏无横向溢出");
  await ctx.close();
}

await browser.close();
srv.closeAllConnections();
srv.close();

if (fails.length) {
  console.error("\n未通过：\n - " + fails.join("\n - "));
  process.exit(1);
}
console.log("\n全部通过");
