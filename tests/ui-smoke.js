'use strict';
/* Browser smoke test: load the page, import samples via the UI, export, verify. */
const path = require('path');
const fs = require('fs');
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');

const ROOT = path.join(__dirname, '..');

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text());
  });

  await page.goto('file://' + path.join(ROOT, 'index.html'));
  await page.waitForLoadState('domcontentloaded');

  // Load samples.
  await page.click('#loadSamplesBtn');
  await page.waitForTimeout(400);

  const streamCount = await page.$$eval('.stream-card', (els) => els.length);
  if (streamCount !== 4) throw new Error('expected 4 stream cards, got ' + streamCount);

  // Import an extra stream to check the 4-stream limit message.
  const fileInput = await page.$('#fileInput');
  const sample = path.join(__dirname, '..', 'samples', 'avc-slice-cases.zip');

  // Ensure seed clips loaded (loadSamples adds two clips).
  let clipCount = await page.$$eval('.clip-item', (els) => els.length);
  if (clipCount < 1) throw new Error('expected seeded clips, got ' + clipCount);

  // Export Annex B.
  await page.click('#exportBtn');
  await page.waitForTimeout(300);
  const exportStatus = await page.textContent('#exportStatus');
  if (!/已生成/.test(exportStatus)) throw new Error('export failed: ' + exportStatus);
  const checks = await page.$$eval('#checks .check', (els) => els.map((e) => e.className));
  if (checks.some((c) => c.includes('fail'))) throw new Error('verification checks failed: ' + checks.join(','));

  // Switch to AVCC and export again.
  await page.click('#formatSeg .seg-btn[data-format="avcc"]');
  await page.click('#exportBtn');
  await page.waitForTimeout(300);
  const avccStatus = await page.textContent('#exportStatus');
  if (!/已生成/.test(avccStatus)) throw new Error('avcc export failed: ' + avccStatus);

  // Toggle audit panel.
  await page.click('#toggleAuditBtn');
  const auditVisible = await page.isVisible('#auditPre');
  if (!auditVisible) throw new Error('audit panel did not open');
  const auditText = await page.textContent('#auditPre');
  const audit = JSON.parse(auditText);
  for (const k of ['format', 'sps_remap', 'pps_remap', 'rewritten_idrs', 'pruned_aus', 'output_aus']) {
    if (!(k in audit)) throw new Error('audit missing ' + k);
  }

  // Add a clip from the AU table: select first row, shift-click later row.
  const rowCount = await page.$$eval('#auTbody tr', (els) => els.length);
  if (rowCount > 2) {
    await page.click('#auTbody tr:nth-child(1)');
    await page.click('#auTbody tr:nth-child(3)', { modifiers: ['Shift'] });
    await page.click('#addClipBtn');
    const n = await page.$$eval('.clip-item', (els) => els.length);
    if (n < 3) throw new Error('clip add did not append');
    // Undo it.
    await page.click('#undoBtn');
    const after = await page.$$eval('.clip-item', (els) => els.length);
    if (after !== n - 1) throw new Error('undo did not remove the clip');
    await page.click('#redoBtn');
  }

  await page.screenshot({ path: '/tmp/avc-ui.png', fullPage: false });

  // Responsive check at phone width.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 2) throw new Error('horizontal overflow at 390px: ' + overflow);

  await page.screenshot({ path: '/tmp/avc-ui-mobile.png', fullPage: false });

  if (errors.length) throw new Error('page errors:\n' + errors.join('\n'));

  await browser.close();
  console.log('browser smoke test passed');
})().catch(async (e) => {
  console.error('SMOKE FAIL:', e.message);
  process.exit(1);
});
