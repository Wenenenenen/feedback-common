import fs from 'node:fs';
import path from 'node:path';

const dir = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(dir, '../..');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const devMode = process.argv.includes('--dev');

const demoRaw = JSON.parse(fs.readFileSync(path.join(root, 'dev/demo.json'), 'utf8'));
const originalRaw = JSON.parse(fs.readFileSync(path.join(root, 'samples/scratch-quorum.json'), 'utf8'));
const demo = { ...demoRaw, __target: 2 };
const original = { ...originalRaw, __target: 2 };
const sampleJs = `const SAMPLE_DOCS = {\n  demo: ${JSON.stringify(demo)},\n  original: ${JSON.stringify(original)},\n};\n`;

let app = read('app.js') + '\n' + read('app2.js') + '\n' + read('app3.js');
if (devMode) app += '\n/* 测试钩子（仅开发构建） */\nwindow.__sq = { normalizeDoc, solve, state };\n';
const css = read('styles.css');
const body = read('body.html');

const head = `<title>划痕补片台</title>
<meta name="claude:viewport-fit-sides" content="cover">
<meta name="description" content="按块逐像素从同镜头前后几帧拼回划痕补片，只收两帧以上互相印证的来源。">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans+Condensed:wght@500;600;700&family=IBM+Plex+Sans:wght@400;500&family=Noto+Sans+SC:wght@400;500;700&display=swap">
<style>
${css}
</style>`;
const content = `${head}
${body}
<script>
${sampleJs}
${app}
</script>
`;
const wrapped = `<!doctype html>
<html lang="zh-Hans">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${head}
</head>
<body>
${body}
<script>
${sampleJs}
${app}
</script>
</body>
</html>
`;
if (devMode) {
  fs.writeFileSync(path.join(dir, 'index-dev.html'), wrapped);
} else {
  fs.writeFileSync(path.join(root, 'scratch-quorum-reel.html'), content);
  fs.writeFileSync(path.join(dir, 'index-check.html'), wrapped);
}
console.log('built content', content.length, 'bytes, wrapped', wrapped.length, 'bytes');
