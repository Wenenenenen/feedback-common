// Capture screenshots of the page in a few states for visual inspection.
import { writeFileSync } from 'node:fs';
import { CDP, pageWsUrl } from './cdp.mjs';

const CDP_HTTP = process.argv[2] || 'http://127.0.0.1:9330';
const APP = process.argv[3] || 'http://localhost:8010/';
const OUT = process.argv[4] || '/tmp/omt-shots';

const wsUrl = await pageWsUrl(CDP_HTTP);
const cdp = await CDP.connect(wsUrl);
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

const loaded = cdp.waitFor('Page.loadEventFired', () => true, 15000);
await cdp.send('Page.navigate', { url: APP });
await loaded;
await waitForLoaded();

async function evaluate(expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  return res.result.value;
}

async function waitForLoaded() {
  for (let i = 0; i < 80; i++) {
    try {
      if (await evaluate('window.opacityMicrotree && window.opacityMicrotree.loaded() && window.opacityMicrotree.getState().faces.length')) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('page did not load');
}

async function shot(name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`${OUT}-${name}.png`, Buffer.from(data, 'base64'));
  console.log(`saved ${OUT}-${name}.png`);
}

await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
await new Promise((r) => setTimeout(r, 400));
await shot('default');
await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
await new Promise((r) => setTimeout(r, 400));
await shot('dark');

await evaluate('window.opacityMicrotree.selectFace(7); window.opacityMicrotree.selectNode([1,2]); document.getElementById("expand-all").click()');
await new Promise((r) => setTimeout(r, 400));
await shot('face7-node');

await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
await new Promise((r) => setTimeout(r, 400));
await shot('light');

await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
await new Promise((r) => setTimeout(r, 500));
await shot('mobile');

// overflow check
const overflow = await evaluate(`(() => {
  const bad = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.right > document.documentElement.clientWidth + 1) bad.push(el.tagName + '.' + el.className);
  }
  return { docW: document.documentElement.clientWidth, scrollW: document.documentElement.scrollWidth, bad: bad.slice(0, 6) };
})()`);
console.log(JSON.stringify(overflow));

cdp.close();
process.exit(0);
