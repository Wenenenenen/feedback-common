/* Verify browser-produced EXR exports reparse losslessly, and corrupt files isolate in-page. */
const path = require("node:path");
const fs = require("node:fs");
const zlib = require("node:zlib");
const { promisify } = require("node:util");
const { chromium } = require("/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright");
const EXR = require("../src/exr-core.js");
EXR.setZlib({ inflate: promisify(zlib.inflate), deflate: promisify(zlib.deflate) });

const failures = [];
const check = (n, c, d = "") => { console.log((c ? "  ok - " : "  FAIL - ") + n + (c ? "" : " " + d)); if (!c) failures.push(n); };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto("file://" + path.resolve(__dirname, "../index.html"));
  await page.waitForFunction(() => document.querySelectorAll("#stats .tile").length >= 8);

  for (const [btn, comp] of [["#exp-none", 0], ["#exp-rle", 1], ["#exp-zips", 2]]) {
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 8000 }), page.click(btn)]);
    const bytes = new Uint8Array(fs.readFileSync(await download.path()));
    const reparsed = await EXR.parseEXR(bytes);
    check(`browser ${["NONE", "RLE", "ZIPS"][comp]} export reparses clean`, reparsed.corrupt.length === 0, JSON.stringify(reparsed.corrupt));
    check(`reparsed compression field = ${comp}`, reparsed.header.compression === comp);
    // compare every sample against the in-page original parse
    const origBytes = new Uint8Array(fs.readFileSync(path.resolve(__dirname, "../samples/unpacked/half_rle_demo.exr")));
    const orig = await EXR.parseEXR(origBytes);
    let identical = true, checked = 0;
    for (const ch of orig.header.channels) {
      const a = orig.stores.get(ch.name), b = reparsed.stores.get(ch.name);
      if (a.length !== b.length) { identical = false; break; }
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { identical = false; break; }
      checked += a.length;
    }
    check(`${["NONE", "RLE", "ZIPS"][comp]} export bit-identical samples (${checked} bytes)`, identical);
  }

  // repair then export: anomaly replaced, rest preserved
  await page.click("#repair-all");
  await page.waitForTimeout(200);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#exp-rle")]);
  const repairedBytes = new Uint8Array(fs.readFileSync(await dl.path()));
  const reparsedRepaired = await EXR.parseEXR(repairedBytes);
  check("repaired export has no NaN/Inf", reparsedRepaired.audit.totals.nonFinite === 0);
  check("repaired export keeps subnormal", reparsedRepaired.audit.totals.subnormal === 1);
  check("repaired R@5,5 = 0.5", EXR.getSampleRaw(reparsedRepaired, "R", 5, 5).value === 0.5);
  check("repaired G@12,8 = half(0.3)", EXR.getSampleRaw(reparsedRepaired, "G", 12, 8).value === 0.300048828125);
  check("untouched B@2,2 subnormal bits preserved", EXR.getSampleRaw(reparsedRepaired, "B", 2, 2).bits === 0x0007);

  // corrupt file injection through the page
  const broken = fs.readFileSync(path.resolve(__dirname, "../samples/unpacked/half_rle_demo.exr"));
  const probe = await EXR.parseEXR(new Uint8Array(broken));
  const tableStart = probe.header.headerEnd;
  const dv = new DataView(broken.buffer, broken.byteOffset);
  const off = Number(dv.getBigUint64(tableStart + 10 * 8, true));
  const packed = dv.getInt32(off + 4, true);
  for (let i = 0; i < Math.min(8, packed); i++) broken[off + 8 + i] ^= 0xff;
  await page.setInputFiles("#file-input", { name: "broken.exr", mimeType: "application/x-exr", buffer: broken });
  await page.waitForTimeout(400);
  const corruptVisible = await page.locator("#corrupt-section:not([hidden])").count();
  check("corrupt section appears for broken file", corruptVisible === 1);
  const corruptText = await page.locator("#corrupt-list").innerText();
  check("corrupt row names chunk 10 and row [10,10]", /块 #10/.test(corruptText) && /\[10, 10\]/.test(corruptText), corruptText);
  const tileBroken = await page.locator("#stats").innerText();
  check("bad chunk tile shows 1", /1\s*\n?\s*坏块/.test(tileBroken));
  // good rows still render & export works despite the bad block
  const [dl2] = await Promise.all([page.waitForEvent("download"), page.click("#exp-rle")]);
  const salvageBytes = new Uint8Array(fs.readFileSync(await dl2.path()));
  const salvage = await EXR.parseEXR(salvageBytes);
  check("salvage export still flags the same corrupt block", salvage.corrupt.length === 1 && salvage.corrupt[0].chunk === 10);

  await browser.close();
  console.log(failures.length ? `\n${failures.length} FAILURE(S)` : "\nALL EXPORT/CORRUPT CHECKS PASSED");
  process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
