// 校验导出 JSON / VTT 的内容。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');

const BASE = 'http://127.0.0.1:8099';
const SAMPLE = '/home/wendy/jianzhi/feedback-tasks/phoneme-lock-aligner/samples/extracted/score.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const check = (n, c, e = '') => { if (c) { pass++; console.log('  ✓', n); } else { console.error('  ✗', n, e); process.exitCode = 1; } };

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(BASE);
await sleep(200);
await page.setInputFiles('#fileScore', SAMPLE);
await page.waitForFunction(() => document.querySelector('#status').className.includes('ok'), { timeout: 8000 });

async function downloadText(btnId) {
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click(btnId)]);
  const path = await dl.path();
  return readFileSync(path, 'utf8');
}

const jsonText = await downloadText('#btnJson');
const j = JSON.parse(jsonText);
check('JSON 含 totalCost', typeof j.totalCost === 'number' && j.totalCost === 0);
check('JSON 含 stateFlow 且长度=帧数', Array.isArray(j.stateFlow) && j.stateFlow.length === 36);
check('stateFlow 项含 state/label', j.stateFlow[0].state === 0 && j.stateFlow[0].label === '_');
check('JSON 每音素含半开区间', j.phones.length === 2 &&
  j.phones[0].startFrame === 4 && j.phones[0].endFrame === 12);
check('JSON 含最早/最晚起帧', j.phones[1].earliestStartFrame === 17 && j.phones[1].latestStartFrame === 17);
check('秒值按 10ms 帧换算', j.phones[0].startSeconds === 0.04 && j.phones[0].endSeconds === 0.12);
check('JSON 含 locks 字段', Object.prototype.hasOwnProperty.call(j, 'locks'));

const vtt = await downloadText('#btnVtt');
console.log('--- VTT 内容 ---\n' + vtt);
check('VTT 以 WEBVTT 开头', vtt.startsWith('WEBVTT'));
// 样本唯一一行 from0 to2：首音素起帧4=0.040s，最后音素结束帧26=0.260s
check('VTT 时间戳取实际首尾音素', vtt.includes('00:00:00.040 --> 00:00:00.260'), vtt);
check('VTT 含行文本', vtt.includes('试唱'));

// 与引擎结果交叉核对
const st = await page.evaluate(() => {
  const s = window.__app.state;
  return {
    intervals: s.result.intervals,
    earliest: s.result.earliest,
    latest: s.result.latest,
    lines: s.score.lines,
  };
});
const line = st.lines[0];
const expectStart = st.intervals[line.from][0];
const expectEnd = st.intervals[line.to - 1][1];
check('VTT 区间与引擎一致', expectStart === 4 && expectEnd === 26, `${expectStart},${expectEnd}`);

await browser.close();
console.log(`\n${pass} 项导出内容检查通过`);
if (process.exitCode) process.exit(process.exitCode);
