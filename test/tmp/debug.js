const { spawn } = require('child_process');
const path = require('path');
const { chromium } = require('playwright');
const ROOT = path.join(__dirname, '..', '..');
const server = spawn('python3', ['-I','-m','http.server','8139','--bind','127.0.0.1'], { cwd: ROOT, stdio:'ignore' });
(async () => {
  await new Promise(r=>setTimeout(r,800));
  const browser = await chromium.launch({ headless: true, args:['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('console', m => console.log('[console.'+m.type()+']', m.text().slice(0,500)));
  page.on('pageerror', e => console.log('[pageerror]', e.message, e.stack?.split('\n')[1]||''));
  await page.goto('http://127.0.0.1:8139/index.html', { waitUntil:'load' });
  await page.waitForTimeout(3000);
  const info = await page.evaluate(() => ({
    hasApp: !!window.__BS_APP__,
    hasBS: !!window.BacklightSolver,
    state: window.__BS_APP__ ? { hasModel: !!window.__BS_APP__.state.model, sol: !!window.__BS_APP__.state.solution, frame: window.__BS_APP__.state.frame } : null,
    bodyLen: document.body.innerHTML.length,
    badge: document.getElementById('feas-badge')?.textContent,
  }));
  console.log('INFO', JSON.stringify(info, null, 2));
  await browser.close(); server.kill();
})().catch(e=>{console.error(e);process.exit(1)});
