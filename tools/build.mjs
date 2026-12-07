// 构建自包含页面 dist/index.html（本地预览/离线打开）与 dist/artifact.html（Artifact 发布用）
// 把 CSS 与各模块（去 import/export 后）内联进同一作用域。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const ui = path.join(root, 'src/ui');

const read = (p) => fs.readFileSync(p, 'utf8');

// 去掉 import 语句（单行或多行）与 export 关键字
function stripModule(src) {
  const lines = src.split('\n');
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (skipping) {
      if (/['"];?$/.test(line.trim()) || line.trim().endsWith('"')) skipping = false;
      continue;
    }
    const t = line.trim();
    if (t.startsWith('import ')) {
      if (!t.endsWith(';')) skipping = true;
      continue;
    }
    out.push(line.replace(/^(\s*)export\s+/, '$1'));
  }
  return out.join('\n');
}

// 组装脚本：引擎 -> 案例数据 -> 渲染 -> 应用
const engineSrc = stripModule(read(path.join(root, 'src/engine.js')));
const casesSrc = stripModule(read(path.join(ui, 'cases.js')));
const renderSrc = stripModule(read(path.join(ui, 'render.js')));
const appSrc = stripModule(read(path.join(ui, 'app.js')));

const appFixed = appSrc
  .replace(/\bpaintLoupe\s*\(/g, 'drawLoupe(')
  .replace(/\bdocument\.currentScript/g, 'document.currentScript');
const script = [
  '/* ---- engine ---- */', engineSrc,
  '/* ---- builtin cases ---- */', casesSrc,
  '/* ---- render ---- */', renderSrc,
  '/* ---- app ---- */', appFixed,
].join('\n');

const main = read(path.join(ui, 'main.html'));
const styles = read(path.join(ui, 'styles.css'));

const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Condensed:wght@500;600;700&family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">`;

// main.html 去掉 <title>、字体链接与外部 css/js 引用，只保留正文
const body = main
  .replace(/<title>[\s\S]*?<\/title>/, '')
  .replace(/<meta name="claude:viewport-fit-sides"[\s\S]*?>/g, '')
  .replace(/<link rel="preconnect"[\s\S]*?>/g, '')
  .replace(/<link rel="stylesheet" href="[^"]*">/g, '')
  .replace(/<script type="module" src="\.\/app\.js"><\/script>/, '');

const styleBlock = `<style>\n${styles}\n</style>`;
const scriptBlock = `<script type="module">\n${script}\n</script>`;

// 片段版：供 Artifact 发布（宿主补 html/head/body 骨架，故只含 title/meta/style/正文）
const fragment = `<title>陷印校样台</title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="claude:viewport-fit-sides" content="cover">
${FONTS}
${styleBlock}
${body}
${scriptBlock}`;

// 独立完整文档：本地/离线直接打开
const doc = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="claude:viewport-fit-sides" content="cover">
<title>陷印校样台</title>
${FONTS}
${styleBlock}
</head>
<body>
${body}
${scriptBlock}
</body>
</html>`;

const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'index.html'), doc);
fs.writeFileSync(path.join(outDir, 'page.html'), fragment);
console.log('built dist/index.html', (doc.length / 1024).toFixed(0) + ' KB · dist/page.html', (fragment.length / 1024).toFixed(0) + ' KB');
