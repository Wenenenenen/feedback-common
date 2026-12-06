/* End-to-end smoke test for the built page using Playwright chromium. */
const path = require("node:path");
const { chromium } = require("/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright");

const pageUrl = "file://" + path.resolve(__dirname, "../index.html");
const failures = [];
function check(name, cond, detail = "") {
  if (cond) console.log(`  ok - ${name}`);
  else { failures.push(name); console.log(`  FAIL - ${name} ${detail}`); }
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("PAGEERROR: " + e.message));

  await page.goto(pageUrl);
  await page.waitForFunction(() => document.querySelectorAll("#stats .tile").length >= 8, { timeout: 8000 });
  check("no console errors on boot", consoleErrors.length === 0, consoleErrors.join(" | "));

  // RLE sample audit tiles
  const tileText = await page.locator("#stats").innerText();
  // tiles render value first, then label
  const tileValue = (label) => {
    const m = tileText.match(new RegExp("(\\d[\\d.,]*)\\s*\\n?\\s*" + label));
    return m ? Number(m[1].replace(/,/g, "")) : NaN;
  };
  check("NaN tile shows 1", tileValue("NaN") === 1, tileText);
  check("subnormal tile shows 1", tileValue("次正规数") === 1);
  check("Inf tile shows 1", tileValue("±Inf") === 1 || tileValue("Inf") === 1);
  check("bad chunks tile shows 0", tileValue("坏块") === 0);

  // canvas rendered with non-uniform pixels
  const canvasInfo = await page.evaluate(() => {
    const c = document.getElementById("view");
    const ctx = c.getContext("2d");
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const colors = new Set();
    for (let i = 0; i < d.length; i += 4) colors.add(d[i] + "," + d[i + 1] + "," + d[i + 2]);
    return { w: c.width, h: c.height, colors: colors.size };
  });
  check("canvas is 32x32", canvasInfo.w === 32 && canvasInfo.h === 32, JSON.stringify(canvasInfo));
  check("canvas has multiple colors", canvasInfo.colors > 3, String(canvasInfo.colors));

  // NaN marker pixel present (pink) at data coords (5,5)
  const nanPixel = await page.evaluate(() => {
    const c = document.getElementById("view");
    const p = c.getContext("2d").getImageData(5, 5, 1, 1).data;
    return [p[0], p[1], p[2]];
  });
  check("NaN pixel at (5,5) is pink marker", nanPixel[0] === 255 && nanPixel[1] === 45 && nanPixel[2] === 120, JSON.stringify(nanPixel));

  // inspector hover
  await page.locator("#view").hover({ position: { x: 100, y: 100 } });
  const inspector = await page.locator("#inspector").innerText();
  check("inspector shows data coordinates", /数据坐标/.test(inspector), inspector.slice(0, 80));
  check("inspector lists B/G/R channels", /B[\s\S]*G[\s\S]*R/.test(inspector));

  // repair flow
  await page.click("#repair-all");
  await page.waitForTimeout(300);
  const afterRepair = await page.locator("#stats").innerText();
  const tvAfter = (label) => {
    const m = afterRepair.match(new RegExp("(\\d[\\d.,]*)\\s*\\n?\\s*" + label));
    return m ? Number(m[1].replace(/,/g, "")) : NaN;
  };
  check("NaN count zero after repair", tvAfter("NaN") === 0);
  check("Inf count zero after repair", tvAfter("±Inf") === 0 || tvAfter("Inf") === 0);
  const repairedPixel = await page.evaluate(() => {
    const c = document.getElementById("view");
    return [...c.getContext("2d").getImageData(5, 5, 1, 1).data];
  });
  check("NaN marker gone after repair", !(repairedPixel[0] === 255 && repairedPixel[1] === 45), JSON.stringify(repairedPixel));

  // JSON audit panel
  await page.click("#exp-json");
  await page.waitForSelector("#json-panel:not([hidden])");
  const jsonText = await page.locator("#json-pre").innerText();
  const json = JSON.parse(jsonText);
  check("JSON has totals", json.totals && json.totals.nan === 0 && json.totals.inf === 0);
  check("JSON records repairs", Array.isArray(json.repairs) && json.repairs.length === 2, String(json.repairs?.length));
  check("JSON repair coords", json.repairs.some((r) => r.x === 5 && r.y === 5 && r.channel === "R"));

  // reset repairs restores anomalies
  await page.click("#reset-repairs");
  await page.waitForTimeout(200);
  const resetText = await page.locator("#stats").innerText();
  const tvReset = (() => {
    const m = resetText.match(/(\d[\d.,]*)\s*\n?\s*NaN/);
    return m ? Number(m[1].replace(/,/g, "")) : NaN;
  })();
  check("reset restores NaN=1", tvReset === 1, String(tvReset));

  // EXR export: capture download
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 8000 }),
    page.click("#exp-rle"),
  ]);
  check("RLE EXR download triggered", !!download && download.suggestedFilename().endsWith(".exr"), download?.suggestedFilename());
  const dlPath = await download.path();
  const fs = require("node:fs");
  const exported = fs.readFileSync(dlPath);
  check("exported file starts with EXR magic", exported.readUInt32LE(0) === 0x01312f76);
  check("exported file is non-trivial", exported.length > 500, String(exported.length));

  // load second sample: negative window + layers
  await page.click("#load-zip");
  await page.waitForFunction(() => {
    const c = document.getElementById("view");
    return c.width === 64 && c.height === 48;
  }, { timeout: 8000 });
  const zipMeta = await page.locator("#file-meta").innerText();
  check("overscan window shown", /\(-8, -4\).*55, 43/.test(zipMeta), zipMeta);
  const layerOptions = await page.locator("#layer-select option").allInnerTexts();
  check("three layers listed", layerOptions.length === 3, layerOptions.join("|"));
  check("layers include depth and mask", layerOptions.some((t) => t.includes("depth")) && layerOptions.some((t) => t.includes("mask")));
  // displayWindow frame drawn (dashed stroke) — verify audit table has 6 channels
  const auditRows = await page.locator("#channel-audit tbody tr").count();
  check("audit table lists 6 channels", auditRows === 6, String(auditRows));
  // subsampled mask channel row shows 2/2 sampling
  const maskRow = await page.locator("#channel-audit tbody tr", { hasText: "mask.M" }).innerText();
  check("mask.M sampling shown as 2/2", /2\/2/.test(maskRow), maskRow);

  // exposure slider changes pixels
  const before = await page.evaluate(() => [...document.getElementById("view").getContext("2d").getImageData(20, 20, 1, 1).data]);
  await page.locator("#exposure").fill("3");
  await page.waitForTimeout(150);
  const after = await page.evaluate(() => [...document.getElementById("view").getContext("2d").getImageData(20, 20, 1, 1).data]);
  check("exposure slider changes rendering", JSON.stringify(before) !== JSON.stringify(after), `${before} vs ${after}`);

  // phone width: no horizontal overflow
  await page.setViewportSize({ width: 400, height: 900 });
  await page.waitForTimeout(200);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("no horizontal scroll at 400px", overflow <= 1, String(overflow));

  check("no console errors throughout", consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));

  await browser.close();
  console.log(failures.length ? `\n${failures.length} FAILURE(S)` : "\nALL SMOKE CHECKS PASSED");
  process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
