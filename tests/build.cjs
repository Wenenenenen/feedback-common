#!/usr/bin/env node
/* 构建：把 page.fragment.html 包装成完整、可直接 file:// 打开的 index.html。
   发布 Artifact 时直接使用 page.fragment.html（发布器会自行包骨架）。 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const fragment = fs.readFileSync(path.join(root, 'page.fragment.html'), 'utf8');

const skeleton = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;500;700&family=Noto+Serif+SC:wght@700&family=JetBrains+Mono:wght@400;600;700&display=swap">
<style>
:root { color-scheme: light; padding-top: env(safe-area-inset-top, 0px); padding-bottom: env(safe-area-inset-bottom, 0px); }
body { margin: 0; font-size: 14px; }
img { max-width: 100%; }
[hidden] { display: none !important; }
</style>
__FRAGMENT__
</body>
</html>
`;

fs.writeFileSync(path.join(root, 'index.html'), skeleton.replace('__FRAGMENT__', fragment));
console.log('已生成 index.html（' + fs.statSync(path.join(root, 'index.html')).size + ' 字节）');
