/*
 * 零依赖构建：把 src 下的引擎、Worker、应用与样式内联进单个 HTML。
 * Worker 源码包装为 Blob URL，因此产物用 file:// 双击打开也能运行
 * （不依赖同源脚本加载，避免本地文件的 Worker 限制）。
 * 同时把样图复制到 dist/samples 供 fetch 自动载入。
 */
const fs = require('fs');
const path = require('path');

const root = __dirname;
const src = path.join(root, 'src');
const dist = path.join(root, 'dist');

fs.mkdirSync(dist, { recursive: true });
fs.mkdirSync(path.join(dist, 'samples'), { recursive: true });

const read = function (f) { return fs.readFileSync(path.join(src, f), 'utf8'); };
const css = read('styles.css');
const engine = read('engine.js');
const worker = read('worker.js');
const app = read('app.js');

// Worker 引导：engine.js + worker.js 合并为一个模块字符串，经 Blob 启动
const workerBootstrap = `
(function () {
  'use strict';
  const workerSource = ${JSON.stringify(engine + '\n' + worker)};
  const blob = new Blob([workerSource], { type: 'application/javascript' });
  const workerUrl = URL.createObjectURL(blob);
  const RealWorker = window.Worker;
  window.Worker = function (ignoredUrl, opts) {
    return new RealWorker(workerUrl, opts);
  };
  window.Worker.prototype = RealWorker.prototype;
  // 让 app.js 能直接访问 TileEngine（解析主图/掩膜在主线程完成）
  ${engine}
})();
`;

let html = read('index.template.html');
html = html.replace('/*__CSS__*/', css);
html = html.replace('/*__ENGINE__*/', '/* engine 已随 Worker 引导注入 window.TileEngine */');
html = html.replace('/*__WORKER_BOOTSTRAP__*/', workerBootstrap);
html = html.replace('/*__APP__*/', app);

const out = path.join(dist, 'index.html');
fs.writeFileSync(out, html, 'utf8');

const sampleSrc = path.join(root, 'samples', 'isometric-copies.pgm');
if (fs.existsSync(sampleSrc)) {
  fs.copyFileSync(sampleSrc, path.join(dist, 'samples', 'isometric-copies.pgm'));
}

const kb = (fs.statSync(out).size / 1024).toFixed(1);
console.log('构建完成: dist/index.html (' + kb + ' KiB)');
