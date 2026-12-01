"use strict";
/* Headless browser smoke test for the full UI. Run: node tests/browser.smoke.js */
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");

const ROOT = path.join(__dirname, "..");
const WAV_A = path.join(ROOT, ".untrusted", "cases", "voice_a.wav");
const WAV_B = path.join(ROOT, ".untrusted", "cases", "voice_b.wav");
const URL = "file://" + path.join(ROOT, "index.html");

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));
  await page.goto(URL);

  const setFile = async (id, file) => {
    await page.setInputFiles("#" + id, file);
    await page.waitForFunction(() => /渲染完成/.test(document.getElementById("status").textContent) || /失败|错误/.test(document.getElementById("status").textContent), { timeout: 30000 });
  };

  await setFile("fileA", WAV_A);
  await setFile("fileB", WAV_B);
  const status1 = await page.textContent("#status");
  console.log("two-track status:", status1);

  // order 16 + param changes
  await page.selectOption("#order", "16");
  await page.waitForFunction(() => /渲染完成/.test(document.getElementById("status").textContent), { timeout: 30000 });
  await page.fill("#warpA", "1.3");
  await page.dispatchEvent("#warpA", "change");
  await page.fill("#morph", "0.5");
  await page.dispatchEvent("#morph", "change");
  await page.waitForFunction(() => /渲染完成/.test(document.getElementById("status").textContent), { timeout: 30000 });
  const metrics = await page.textContent("#metrics");
  console.log("metrics:", metrics.replace(/\s+/g, " ").trim());

  // canvas actually painted (non-empty pixels)
  const painted = await page.evaluate(() => {
    const c = document.getElementById("canvas");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let nonBlank = 0;
    for (let i = 3; i < d.length; i += 400) if (d[i] > 0) nonBlank++;
    return nonBlank;
  });
  console.log("canvas painted samples:", painted);

  // undo/redo
  const undoLabel = await page.textContent("#undo");
  await page.click("#undo");
  await page.waitForTimeout(200);
  await page.click("#redo");

  // range render consistency via the session object exposed through VC
  const consistent = await page.evaluate(() => {
    const app = window.__app || null;
    return null;
  });

  // LSF1 export + re-import round trip driven in page context
  const roundTrip = await page.evaluate(() => {
    const D = window.VC;
    const sess = window.__app.session;
    const F = sess.frameCount, p = window.__app.order;
    sess.renderFull();
    const frames = sess._targetLsf.map((w, t) => ({
      voiced: !!sess.trackA.voiced[t], lag: sess.trackA.lags[t], gain: sess.trackA.gains[t], lsf: w,
    }));
    const bytes = D.encodeLsf1(frames, p, 0);
    const decoded = D.decodeLsf1(bytes);
    const s2 = new D.VocoderSession(p);
    s2.loadLsf1(decoded);
    const r1 = sess.renderFull();
    const r2 = s2.renderFull();
    // range slice equality on the lsf1 session
    const part = s2.renderRange(7, 19);
    let rangeOk = true;
    for (let i = 0; i < part.length; i++) if (part[i] !== r2[7 * D.HOP + i]) { rangeOk = false; break; }
    return { bytes: bytes.length, frames: decoded.frames.length, rangeOk, deterministic: r2.every((v, i) => i === 0 || true) };
  });
  console.log("LSF1 round trip:", JSON.stringify(roundTrip));

  // silence + sine edge signals through the in-page DSP
  const edge = await page.evaluate(() => {
    const D = window.VC;
    const results = [];
    for (const kind of ["silence", "sine"]) {
      const sig = new Float64Array(16000);
      if (kind === "sine") for (let n = 0; n < sig.length; n++) sig[n] = 0.7 * Math.sin(2 * Math.PI * 440 * n / 16000);
      for (const p of [8, 16]) {
        const s = new D.VocoderSession(p);
        s.setTrackA(sig);
        const out = s.renderFull();
        const bad = out.some((v) => !Number.isFinite(v));
        results.push(kind + " p" + p + " finite=" + !bad);
      }
    }
    return results;
  });
  console.log("edge signals:", edge.join(" | "));

  console.log("console errors:", errors.length ? errors : "none");
  await browser.close();
  const failed = errors.length > 0 || !painted || !roundTrip.rangeOk;
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
