#!/usr/bin/env node
'use strict';
/*
 * 浏览器级页面测试入口（与 feedback-verify 工作流约定一致）。
 * 实际场景与断言在 tools/verify-page.cjs；需要本机可用的 playwright + chromium。
 * 运行：npm run test:page   （或 node tests/page.test.js）
 */
const { spawnSync, execSync } = require('node:child_process');
const path = require('node:path');

let globalRoot = '';
try {
  globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
} catch (_) { /* 忽略，交给子脚本报错 */ }

const env = { ...process.env };
env.NODE_PATH = [globalRoot, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);

const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'verify-page.cjs')], {
  stdio: 'inherit',
  env,
});
if (r.error) { console.error(r.error); process.exit(1); }
process.exit(r.status == null ? 1 : r.status);
