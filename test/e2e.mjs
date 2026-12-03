#!/usr/bin/env node
/*
 * e2e.mjs — browser acceptance tests for the dropout repair page.
 *
 *   node test/e2e.mjs
 *
 * Starts a tiny static server for the repo root, drives real Chromium with the
 * globally installed Playwright (falls back to $REVIEW_PLAYWRIGHT / npm global
 * root), and checks: sample autoload + worker solve, exported JSON numeric
 * parity (1e-4 vs the committed numpy oracle), exported WAV known-sample
 * identity, mark/erase drags + undo, precise bad-field banner with project
 * retention, interval audition, and ZIP import.
 * Exits 0 (skipping) when Playwright/Chromium is unavailable.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const Wav = require(path.join(ROOT, "js", "wav.js"));

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".wav": "audio/wav",
  ".zip": "application/zip", ".txt": "text/plain; charset=utf-8", ".png": "image/png"
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      try {
        let urlPath = decodeURIComponent(req.url.split("?")[0]);
        if (urlPath === "/") urlPath = "/index.html";
        const filePath = path.normalize(path.join(ROOT, urlPath));
        if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end("forbidden"); return; }
        fs.readFile(filePath, (err, data) => {
          if (err) { res.writeHead(404); res.end("not found"); return; }
          res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
          res.end(data);
        });
      } catch (e) { res.writeHead(500); res.end(String(e)); }
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function loadPlaywright() {
  const candidates = [
    process.env.REVIEW_PLAYWRIGHT,
    process.env.PLAYWRIGHT_MODULE,
    "/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright",
    path.join(process.env.HOME || os.homedir(), ".nvm/versions/node/v22.23.2/lib/node_modules/playwright"),
    "playwright"
  ].filter(Boolean);
  for (const c of candidates) {
    try { return createRequire(path.join(ROOT, "package.json"))(c); } catch (_) {}
    try { return require(c); } catch (_) {}
  }
  return null;
}

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  ✓ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}

async function dragFrame(page, ch, f0, f1) {
  // Compute client coordinates through the page's own mapping so zoom/pan
  // state is always respected.
  const geom = await page.evaluate(({ ch, f0, f1 }) => {
    const w = window.__dropoutRepair.wv;
    const cv = document.querySelector("[data-testid='waveform']");
    const r = cv.getBoundingClientRect();
    return {
      rx: r.x, ry: r.y,
      x0: w.frameToX(f0), x1: w.frameToX(f1),
      y: w.layout.lanes[ch].mid
    };
  }, { ch, f0, f1 });
  const y = geom.ry + geom.y;
  const x0 = geom.rx + geom.x0, x1 = geom.rx + geom.x1;
  await page.mouse.move(x0, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x0 + (x1 - x0) * (i / 10), y);
  await page.mouse.up();
}

async function zoomToFrames(page, centerFrame, spanFrames) {
  await page.evaluate(({ centerFrame, spanFrames }) => {
    const w = window.__dropoutRepair.wv;
    const factor = spanFrames / (w.view.end - w.view.start);
    w.zoomBy(factor, centerFrame);
  }, { centerFrame, spanFrames });
  await page.waitForTimeout(180);
}

async function chRows(page, ch) {
  return page.evaluate((ch) => {
    const rows = [...document.querySelectorAll("#region-lists .region-channel.c" + ch + " .region-row")];
    return rows.map((r) => ({
      s: r.querySelector(".rv-start")?.value,
      e: r.querySelector(".rv-end")?.value
    }));
  }, ch);
}

async function waitStatusOk(page, timeoutMs = 20000) {
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="solve-status"]');
    return el && el.classList.contains("status-ok");
  }, null, { timeout: timeoutMs });
  // Let any follow-up table/render settle.
  await page.waitForTimeout(150);
}

async function main() {
  const pw = await loadPlaywright();
  if (!pw || !pw.chromium) { console.log("SKIP e2e: Playwright not available"); process.exit(0); }

  const server = await startServer();
  const port = server.address().port;
  const base = "http://127.0.0.1:" + port + "/";
  const tmpDir = path.join(ROOT, "test", ".tmp");
  fs.mkdirSync(tmpDir, { recursive: true });

  const browser = await pw.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e && e.message || e)));
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });

  try {
    console.log("E2E @ " + base);
    await page.goto(base, { waitUntil: "networkidle" });

    // 1. autoload sample + worker solve
    await waitStatusOk(page);
    const meta = await page.textContent('#project-meta-text');
    check("sample autoloaded (dropout.wav, 24000 frames)", /dropout\.wav/.test(meta) && /24000 帧/.test(meta), meta);
    const stats = await page.textContent('[data-testid="stats-grid"]');
    check("stats show M=150", stats.includes("缺失码 M150"), stats.slice(0, 200));
    const statusText = await page.textContent('[data-testid="solve-status"]');
    check("status reports solve completion + residual", /求解完成/.test(statusText) && /残差/.test(statusText), statusText);
    check("export buttons enabled", await page.isEnabled('[data-testid="export-json"]') && await page.isEnabled('[data-testid="export-wav"]'));

    // 2. export unquantized JSON and compare to oracle fixture (1e-4)
    const expected = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "fixtures", "expected-sample.json"), "utf8"));
    const refMap = new Map(expected.variables.map((v) => [v.ch + ":" + v.frame, v.unquantized]));
    const jsonPath = path.join(tmpDir, "e2e-result.json");
    const [dlJson] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      page.click('[data-testid="export-json"]')
    ]);
    await dlJson.saveAs(jsonPath);
    const payload = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    check("export JSON has 150 missing entries", Array.isArray(payload.missing) && payload.missing.length === 150, String(payload.missing && payload.missing.length));
    let maxErr = 0;
    for (const m of payload.missing) maxErr = Math.max(maxErr, Math.abs(refMap.get(m.channel + ":" + m.frame) - m.target));
    check("exported targets match numpy oracle within 1e-4", maxErr < 1e-4, "maxErr=" + maxErr);
    check("JSON includes before/target/quantized aliases", payload.missing[0].before === 0 && typeof payload.missing[0].unquantized === "number" && typeof payload.missing[0].quantized === "number");

    // 3. export WAV: known samples identical, missing quantized correctly
    const wavPath = path.join(tmpDir, "e2e-repaired.wav");
    const [dlWav] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      page.click('[data-testid="export-wav"]')
    ]);
    await dlWav.saveAs(wavPath);
    const orig = Wav.decodeWav(fs.readFileSync(path.join(ROOT, "samples", "dropout.wav")));
    const rep = Wav.decodeWav(fs.readFileSync(wavPath));
    check("export WAV same frames/rate/channels", rep.frames === orig.frames && rep.sampleRate === 48000 && rep.channels === 2);
    const missSet = new Set(payload.missing.map((m) => m.channel + ":" + m.frame));
    let changedKnown = 0;
    for (let f = 0; f < rep.frames; f++) for (let c = 0; c < 2; c++)
      if (!missSet.has(c + ":" + f) && rep.pcm[2 * f + c] !== orig.pcm[2 * f + c]) changedKnown++;
    check("known PCM codes unchanged sample-by-sample", changedKnown === 0, "changed=" + changedKnown);
    const m1800 = payload.missing.find((m) => m.channel === 0 && m.frame === 1800);
    const expectQ = Wav.quantizeHalfAway(m1800.target);
    check("missing (0,1800) quantized half-away matches WAV", rep.pcm[2 * 1800] === expectQ && m1800.quantized === expectQ,
      "wav=" + rep.pcm[2 * 1800] + " expected=" + expectQ);

    // 4. mark a new ch0 region by drag (zoom in first so the drag is pixels
    //    wide) -> row + inputs appear -> undo/redo works.
    await zoomToFrames(page, 1900, 1500);
    await page.click('[data-testid="tool-mark"]');
    await dragFrame(page, 0, 2000, 2060);
    await waitStatusOk(page);
    let c0Rows = await page.locator("#region-lists .region-channel.c0 .region-row").count();
    check("mark drag adds ch0 interval (now 2 rows)", c0Rows === 2, "rows=" + c0Rows);
    let c0InputRows = await chRows(page, 0);
    check("region rows render start/end inputs", c0InputRows.length === 2 && c0InputRows.every((r) => r.s !== undefined), JSON.stringify(c0InputRows));
    const markState = await page.evaluate(() => window.__dropoutRepair.state.regions[0]);
    const added = markState.find((iv) => iv[0] >= 1995 && iv[1] <= 2070);
    check("marked interval ~[2000,2060) in state", !!added && Math.abs(added[0] - 2000) <= 1 && Math.abs(added[1] - 2060) <= 1, JSON.stringify(markState));
    check("DOM inputs mirror marked values", c0InputRows.some((r) => Math.abs(+r.s - (added ? added[0] : -1)) <= 1 && Math.abs(+r.e - (added ? added[1] : -1)) <= 1), JSON.stringify(c0InputRows));
    check("undo enabled after edit", await page.isEnabled('[data-testid="undo"]'));
    await page.click('[data-testid="undo"]');
    await waitStatusOk(page);
    c0Rows = await page.locator("#region-lists .region-channel.c0 .region-row").count();
    check("undo restores ch0 to 1 row", c0Rows === 1, "rows=" + c0Rows);
    let c0Restored = await chRows(page, 0);
    check("undo restores original [1800,1920)", c0Restored.length === 1 && c0Restored[0].s === "1800" && c0Restored[0].e === "1920", JSON.stringify(c0Restored));
    check("redo enabled", await page.isEnabled('[data-testid="redo"]'));
    await page.click('[data-testid="redo"]');
    await waitStatusOk(page);
    c0Rows = await page.locator("#region-lists .region-channel.c0 .region-row").count();
    check("redo re-applies marked interval (2 rows)", c0Rows === 2, "rows=" + c0Rows);
    await page.click('[data-testid="undo"]');
    await waitStatusOk(page);

    // 5. erase drag inside ch1 hole splits it into two -> undo restores.
    await zoomToFrames(page, 1865, 1200);
    await page.click('[data-testid="tool-erase"]');
    await dragFrame(page, 1, 1856, 1874);
    await waitStatusOk(page);
    let c1Rows = await page.locator("#region-lists .region-channel.c1 .region-row").count();
    check("erase splits ch1 hole into 2 rows", c1Rows === 2, "rows=" + c1Rows);
    const c1AfterErase = await page.evaluate(() => window.__dropoutRepair.state.regions[1]);
    check("erased state keeps two fragments inside [1850,1880)", c1AfterErase.length === 2 &&
      c1AfterErase[0][0] === 1850 && c1AfterErase[1][1] === 1880 &&
      c1AfterErase[0][1] <= 1858 && c1AfterErase[1][0] >= 1872, JSON.stringify(c1AfterErase));
    await page.click('[data-testid="undo"]');
    await waitStatusOk(page);
    c1Rows = await page.locator("#region-lists .region-channel.c1 .region-row").count();
    check("undo restores ch1 single row", c1Rows === 1, "rows=" + c1Rows);
    let c1Restored = await chRows(page, 1);
    check("ch1 restored values [1850,1880)", c1Restored.length === 1 && c1Restored[0].s === "1850" && c1Restored[0].e === "1880", JSON.stringify(c1Restored));

    // back to select tool and full view
    await page.click('[data-testid="tool-select"]');
    await page.click('[data-testid="fit"]');
    await page.waitForTimeout(200);

    // 6. bad JSON: precise field path + project retained
    const badJson = path.join(tmpDir, "bad-fit.json");
    fs.writeFileSync(badJson, JSON.stringify({ holes: [[0, 10, 20]], a: [[[9, 0.1], [0.1, 1.45]], [[-0.55, 0], [0, -0.55]]], w: [1, 1], lambda: 0.01 }));
    await page.setInputFiles("#file-json", badJson);
    await page.waitForSelector('#banner:not([hidden]) [data-testid="error-banner"], #banner:not([hidden])', { timeout: 5000 });
    const bannerText = await page.textContent("#banner");
    check("bad file banner locates a[0][0][0]", bannerText.includes("a[0][0][0]") && bannerText.includes("9"), bannerText.slice(0, 200));
    const metaAfterBad = await page.textContent('#project-meta-text');
    check("current project kept after bad import", /dropout\.wav/.test(metaAfterBad), metaAfterBad);
    check("export JSON still enabled (result retained)", await page.isEnabled('[data-testid="export-json"]'));
    const statusAfterBad = await page.textContent('[data-testid="solve-status"]');
    check("solve status still ok from retained result", /求解完成/.test(statusAfterBad), statusAfterBad);
    await page.click("#banner-close");

    // 7. interval audition (select ch0 row flag -> loop play region -> stop).
    //    The sample ch0 hole is only 120 frames (2.5 ms), so loop it to observe.
    await page.locator("#region-lists .region-channel.c0 .region-row .sel-flag").first().click();
    await page.check('[data-testid="loop-region"]');
    await page.click('[data-testid="play-region"]');
    await page.waitForTimeout(900);
    const playLabel = await page.textContent('[data-testid="play"]');
    check("region audition starts (pause label)", /暂停/.test(playLabel), playLabel);
    const playTime = await page.textContent('[data-testid="play-time"]');
    check("playback clock advances / shows time", /\d\.\d{3}s/.test(playTime) || /0\.000/.test(playTime), playTime);
    await page.click('[data-testid="stop"]');
    await page.waitForTimeout(200);
    const stopLabel = await page.textContent('[data-testid="play"]');
    check("stop returns play label", /播放/.test(stopLabel), stopLabel);
    await page.uncheck('[data-testid="loop-region"]');

    // 8. ZIP import through the REAL input handler on a fresh page with
    //    autoload disabled, so a pre-existing status-ok cannot mask failure.
    {
      const zipPage = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
      const zipErrors = [];
      zipPage.on("pageerror", (e) => zipErrors.push(String(e && e.message || e)));
      await zipPage.goto(base + "?noautoload=1", { waitUntil: "load" });
      await zipPage.waitForFunction(() => !!window.__dropoutRepair, null, { timeout: 10000 });
      const idleStatus = await zipPage.textContent('[data-testid="solve-status"]');
      check("fresh noautoload page starts idle", /尚未加载/.test(idleStatus), idleStatus);
      await zipPage.setInputFiles("#file-zip", path.join(ROOT, "samples", "dropout-repair-cases.zip"));
      await zipPage.waitForFunction(() => document.querySelector('[data-testid="solve-status"]')?.classList.contains("status-ok"), null, { timeout: 20000 });
      await zipPage.waitForTimeout(200);
      const metaZip = await zipPage.textContent("#project-meta-text");
      const zipStats = await zipPage.textContent('[data-testid="stats-grid"]');
      const zipBannerHidden = await zipPage.$eval("#banner", (b) => b.hidden);
      const zipM = await zipPage.evaluate(() => window.__dropoutRepair.state.missing.length);
      check("ZIP import loads dropout.wav from archive", /dropout\.wav/.test(metaZip) && /24000 帧/.test(metaZip), metaZip);
      check("ZIP case solves M=150", zipStats.includes("缺失码 M150") && zipM === 150, zipStats.slice(0, 120) + " M=" + zipM);
      check("ZIP import shows no error banner", zipBannerHidden === true);
      check("ZIP page has no page errors", zipErrors.length === 0, zipErrors.join(" | "));
      await zipPage.close();
    }

    // 9. zoom controls do not error and change view
    const viewBefore = await page.evaluate(() => window.__dropoutRepair.wv.view.end - window.__dropoutRepair.wv.view.start);
    await page.click('[data-testid="zoom-in"]');
    await page.waitForTimeout(120);
    const viewAfter = await page.evaluate(() => window.__dropoutRepair.wv.view.end - window.__dropoutRepair.wv.view.start);
    check("zoom-in shrinks visible span", viewAfter < viewBefore, viewBefore + " -> " + viewAfter);
    await page.click('[data-testid="fit"]');
    await page.waitForTimeout(120);
    const viewFit = await page.evaluate(() => window.__dropoutRepair.wv.view.end - window.__dropoutRepair.wv.view.start);
    check("fit restores full N=24000 span", Math.abs(viewFit - 24000) < 1, String(viewFit));

    await page.waitForTimeout(300);
    check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
    const realConsoleErrors = consoleErrors.filter((t) => !/favicon|Failed to load resource.*favicon/i.test(t));
    check("no console errors", realConsoleErrors.length === 0, realConsoleErrors.join(" | ").slice(0, 500));
  } catch (e) {
    failed++;
    console.log("  ✗ E2E FATAL: " + (e && e.stack ? e.stack.split("\n").slice(0, 6).join("\n    ") : e));
  } finally {
    await browser.close();
    server.close();
  }

  console.log("\n" + "=".repeat(60));
  console.log(`e2e: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
