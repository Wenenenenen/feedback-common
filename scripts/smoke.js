#!/usr/bin/env node
/* Functional smoke test: seeks, edits, exports, benchmark, audio start. */
'use strict';
const path = require('path');
const { chromium } = require('playwright');

(async () => {
  const file = 'file://' + path.resolve(__dirname, '..', 'dist', 'index.html');
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, colorScheme: 'light' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(file);
  await page.waitForTimeout(600);

  const read = (sel) => page.locator(sel).innerText();
  console.log('now:', await read('#nowSeg'), await read('#roFrame'), 'beat', await read('#roBeat'));

  await page.fill('#seekFrame', '30000');
  await page.press('#seekFrame', 'Enter');
  await page.dispatchEvent('#seekFrame', 'change');
  await page.waitForTimeout(150);
  console.log('at 30000:', await read('#nowSeg'), 'mix', await read('#roMix'), 'fade', await page.locator('#fadeMeter').isVisible());

  await page.fill('#seekFrame', '66044');
  await page.dispatchEvent('#seekFrame', 'change');
  await page.waitForTimeout(150);
  console.log('at 66044:', await read('#nowSeg'), 'mix', await read('#roMix'));

  // edit first request frame via table input
  const firstFrame = page.locator('#reqBody tr').first().locator('input[data-edit="frame"]');
  await firstFrame.fill('1000');
  await firstFrame.dispatchEvent('change');
  await page.waitForTimeout(300);
  console.log('after edit rows:', await page.locator('#reqBody tr').count());
  console.log('chip switches:', await read('#statSwitches'), 'ms', await read('#statMs'));

  // add a request at the playhead, then delete
  await page.click('#btnAddReq');
  await page.waitForTimeout(200);
  console.log('rows after add:', await page.locator('#reqBody tr').count());
  await page.click('#btnDelReq');
  await page.waitForTimeout(200);
  console.log('rows after del:', await page.locator('#reqBody tr').count());

  // exports tab
  await page.click('#tabRequests');
  await page.waitForTimeout(100);
  const exText = await read('#exportOut');
  console.log('export len', exText.length, 'has decision', exText.includes('decision'));

  // benchmark
  await page.click('#btnBench');
  await page.waitForFunction(() => document.querySelector('#benchResult').textContent.includes('ms'), null, { timeout: 60000 });
  console.log('bench:', await read('#benchResult'));

  // step buttons
  await page.fill('#seekFrame', '0');
  await page.dispatchEvent('#seekFrame', 'change');
  await page.click('#btnStep');
  await page.click('#btnStep');
  console.log('after two steps:', await read('#roFrame'));
  await page.click('#btnNextEvent');
  console.log('after next event:', await read('#roFrame'));

  // play + audio
  await page.click('#btnPlay');
  await page.waitForTimeout(900);
  const frame1 = Number((await read('#roFrame')).replace(/,/g, ''));
  await page.waitForTimeout(700);
  const frame2 = Number((await read('#roFrame')).replace(/,/g, ''));
  console.log('playing advanced', frame2 - frame1, 'audio label', await read('#audioState'));
  await page.click('#btnPlay');
  await page.waitForTimeout(200);

  // import invalid score keeps old
  await page.fill('#scoreInput', '{"segments":[]}');
  await page.click('#btnApply');
  await page.waitForTimeout(200);
  console.log('invalid msg:', await read('#scoreMsg'), '| segments still', await read('#statReqs'));

  // import a valid score with a same-frame conflict
  const score = {
    initial: 'A',
    segments: [
      { id: 'A', bpm: [120, 1], beatsPerBar: 4, toneHz: 330 },
      { id: 'B', bpm: [90, 1], beatsPerBar: 3, toneHz: 550 },
    ],
    edges: [
      { from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] },
      { from: 'B', to: 'A', grid: 'beat', entryBeat: 2, fadeBeats: [1, 2] },
    ],
    requests: [
      { frame: 100, priority: 1, to: 'B' },
      { frame: 100, priority: 2, to: 'A' },
      { frame: 100, priority: 2, to: 'B' },
      { frame: 200, priority: 5, to: 'Z' },
      { frame: 300, priority: 5, to: 'B' },
    ],
  };
  await page.fill('#scoreInput', JSON.stringify(score));
  await page.click('#btnApply');
  await page.waitForTimeout(300);
  console.log('import msg:', await read('#scoreMsg'));
  const rows = await page.locator('#reqBody tr').evaluateAll((trs) => trs.map((tr) => ({
    frame: tr.querySelector('input[data-edit="frame"]').value,
    pri: tr.querySelector('input[data-edit="priority"]').value,
    to: tr.querySelector('select').value,
    dec: tr.querySelector('.decision').textContent,
    reason: tr.querySelector('.reason').textContent,
  })));
  console.log(JSON.stringify(rows, null, 1));

  await page.screenshot({ path: path.join(__dirname, '..', '.shots', 'after-import.png'), fullPage: true });
  console.log(errors.length ? errors.join('\n') : 'no errors');
  await browser.close();
})();
