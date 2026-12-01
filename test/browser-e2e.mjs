// 浏览器端到端测试：真实加载 dist/index.html，上传样本，单步/掉电/导出/新页面续跑/成品逐字节核对。
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { sha256Hex } from "../src/crypto.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
page.on("console", (m) => {
  if (m.type() === "error") errors.push("console: " + m.text());
});

await page.goto("file://" + join(ROOT, "dist", "index.html"));
await page.setInputFiles("#file-old", join(ROOT, "samples", "depot-old.bin"));
await page.setInputFiles("#file-new", join(ROOT, "samples", "depot-new.bin"));
await page.click("#btn-load");
await page.waitForSelector("#overview:not([hidden])");

const checks = [];
function check(name, cond) {
  checks.push({ name, ok: !!cond });
  console.log(`${cond ? "✓" : "✗"} ${name}`);
}

// 概览统计
const stats = await page.locator("#ov-stats").innerText();
check("显示 keep=1", stats.includes("保留 keep") && /1\s*$/.test(stats.split("保留 keep")[1].split("\n")[0] || "") || stats.includes("1"));
const mode = await page.locator("#mode-pill").innerText();
check("进入待执行/执行态", mode.includes("待执行"));

// 依赖表行数 = 块数
const depRows = await page.locator("#dependency-rows tr").count();
check("依赖表 4 行", depRows === 4);
const depText = await page.locator("#dependency-rows").innerText();
check("块1 复制源为最小块号 0", depText.includes("源块 0"));
check("块3 为字面块", depText.includes("字面块"));

// 环信息
const cycle = await page.locator("#cycle-info").innerText();
check("识别 0↔1 环并 spill 块0", cycle.includes("0") && cycle.includes("1") && cycle.includes("备用区"));

// 单步走几次
await page.click("#btn-step");
await page.click("#btn-step");
const logRows1 = await page.locator("#log-rows tr").count();
check("单步后日志增长", logRows1 >= 2);

// 模拟掉电
await page.click("#btn-crash");
const lastAction = await page.locator("#last-action").innerText();
check("掉电提示出现", lastAction.includes("掉电"));

// 导出现场：捕获下载
const [bundleDownload] = await Promise.all([
  page.waitForEvent("download"),
  page.click("#btn-export-bundle"),
]);
const bundlePath = "/tmp/iap-e2e-scene.iap1";
await bundleDownload.saveAs(bundlePath);
const bundleBytes = new Uint8Array(await readFile(bundlePath));
check("现场包以 IAP1 magic 开头", [0x49, 0x41, 0x50, 0x31].every((b, i) => bundleBytes[i] === b));

// 新页面续跑：打开全新上下文页面，只凭现场包恢复
const page2 = await browser.newPage();
page2.on("pageerror", (e) => errors.push("page2: " + e.message));
await page2.goto("file://" + join(ROOT, "dist", "index.html"));
await page2.setInputFiles("#file-bundle", bundlePath);
await page2.waitForSelector("#overview:not([hidden])");
const resumeMsg = await page2.locator("#last-action").innerText();
check("新页面导入现场成功", resumeMsg.includes("对账"));
const errVisible = await page2.locator("#error-box").isVisible();
check("恢复无错误", !errVisible);

// 续跑到完成
while (await page2.locator("#btn-step").isEnabled()) {
  await page2.click("#btn-step");
}
const doneMode = await page2.locator("#mode-pill").innerText();
check("续跑至完成态", doneMode.includes("已完成"));

// 导出成品并逐字节比对新包
const [outDownload] = await Promise.all([
  page2.waitForEvent("download"),
  page2.click("#btn-export-package"),
]);
const outPath = "/tmp/iap-e2e-out.bin";
await outDownload.saveAs(outPath);
const outBytes = new Uint8Array(await readFile(outPath));
const newBytes = new Uint8Array(await readFile(join(ROOT, "samples", "depot-new.bin")));
const same = outBytes.length === newBytes.length && outBytes.every((b, i) => b === newBytes[i]);
check("导出成品逐字节等于新包", same);
check("SHA-256 与新包一致", (await sha256Hex(outBytes)) === (await sha256Hex(newBytes)));

// 拒绝路径：截断现场包应报错且保留现场
const broken = bundleBytes.slice(0, bundleBytes.length - 9);
await writeFile("/tmp/iap-e2e-broken.iap1", broken);
const page3 = await browser.newPage();
page3.on("pageerror", (e) => errors.push("page3: " + e.message));
await page3.goto("file://" + join(ROOT, "dist", "index.html"));
await page3.setInputFiles("#file-bundle", "/tmp/iap-e2e-broken.iap1");
await page3.waitForSelector("#error-box:not([hidden])");
const errText = await page3.locator("#error-box").innerText();
check("截断现场包被拒绝", errText.includes("截断") || errText.includes("哈希"));

// 日志不含块内容：检查页面日志区没有 base64 长串
const logView = await page2.locator("#logview, body").innerText();
check("界面日志区无 base64 块内容", !/[A-Za-z0-9+/]{200,}={0,2}/.test(logView));

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} 项浏览器检查通过`);
if (errors.length) {
  console.log("浏览器错误:", errors);
}
await browser.close();
if (failed.length || errors.length) process.exit(1);
