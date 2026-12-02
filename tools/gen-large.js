#!/usr/bin/env node
'use strict';
/* 生成满额测试输入：node tools/gen-large.js out.json [N]
 * 默认 120000 条命令，每条 put 两段；最后几条落在 1e12 附近。
 * 每 977 条 put 后插入静音与恢复，命令总数仍为 N。 */
const fs = require('fs');
const out = process.argv[2] || 'large-callout-queue.json';
const N = Number(process.argv[3] || 120000);
const cmds = [];
let puts = 0;
for (let i = 0; i < N; i++) {
  if (i % 977 === 500 && cmds.length + 2 <= N) {
    cmds.push({ at: i * 6000 + 1, op: 'mute' });
    cmds.push({ at: i * 6000 + 1500, op: 'unmute' });
    i += 1;
    continue;
  }
  const last = N - cmds.length <= 3;
  const at = last ? 1000000000000 - (N - cmds.length) * 4000 : i * 6000;
  cmds.push({
    at,
    op: 'put',
    key: 'k' + (puts % 5000),
    priority: puts % 9,
    until: Math.min(at + 4000 + (puts % 13) * 500, 1000000000000),
    parts: [
      ['第' + puts + '条第一句', 400 + (puts % 7) * 50],
      ['第' + puts + '条第二句', 400 + (puts % 5) * 80],
    ],
  });
  puts++;
}
fs.writeFileSync(out, JSON.stringify({ commands: cmds }));
console.log(out, cmds.length, 'commands,', puts * 2, 'parts');
