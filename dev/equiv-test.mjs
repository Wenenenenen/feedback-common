import path from 'node:path';
import fs from 'node:fs';
import { normalizeDoc, solve } from './solver.mjs';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');

function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function makeDoc(rng) {
  const W = 2 + Math.floor(rng() * 14), H = 2 + Math.floor(rng() * 14);
  const nf = 1 + Math.floor(rng() * 6);
  const shots = ['A', 'B', 'C'].slice(0, 1 + Math.floor(rng() * 3));
  const frames = [];
  for (let i = 0; i < nf; i++) {
    const shot = shots[Math.floor(rng() * shots.length)];
    const offset = [Math.floor(rng() * 5) - 2, Math.floor(rng() * 5) - 2];
    const base = Math.floor(rng() * 200);
    const gray = [], bad = [];
    const badRate = rng() * 0.35;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (rng() < badRate) { gray.push(Math.floor(rng() * 256)); bad.push([x, y]); }
      else gray.push(Math.max(0, Math.min(255, base + x * 3 + y * 5 + Math.floor(rng() * 7) - 3 + (shot.charCodeAt(0) - 65) * 40)));
    }
    frames.push({ shot, offset, gray, bad });
  }
  return { width: W, height: H, frames, ringLimit: Math.floor(rng() * 12), blockTolerance: Math.floor(rng() * 8) };
}

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(400);
let fails = 0;
for (let s = 0; s < 300; s++) {
  const rng = mulberry32(s + 999);
  const raw = makeDoc(rng);
  const ti = Math.floor(rng() * raw.frames.length);
  const rl = Math.floor(rng() * 12), bt = Math.floor(rng() * 8);
  const { doc, errors } = normalizeDoc(raw);
  if (!doc) { console.log('normfail', s, errors); fails++; continue; }
  const mine = solve(doc, ti, rl, bt);
  const inPage = await page.evaluate(({ raw, ti, rl, bt }) => {
    const { doc, errors } = window.__sq.normalizeDoc(raw);
    if (!doc) return { errors };
    const r = window.__sq.solve(doc, ti, rl, bt);
    const sel = r.results.map((b) => b.selected);
    return { out: Array.from(r.corrected), sel, stats: r.stats, errors };
  }, { raw, ti, rl, bt });
  if (inPage.errors && inPage.errors.length) { console.log('inpage normfail', s, inPage.errors); fails++; continue; }
  const ref = Array.from(mine.corrected);
  let bad = false;
  for (let i = 0; i < ref.length; i++) if (ref[i] !== inPage.out[i]) { console.log('pixel mismatch', s, i, ref[i], inPage.out[i]); bad = true; break; }
  const sel = mine.results.map((b) => b.selected);
  for (let i = 0; i < sel.length; i++) if (sel[i] !== inPage.sel[i]) { console.log('sel mismatch', s, i, sel[i], inPage.sel[i]); bad = true; }
  if (bad) fails++;
}
await browser.close();
console.log(`${fails} failures / 300 docs`);
process.exit(fails ? 1 : 0);
