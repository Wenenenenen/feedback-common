#!/usr/bin/env node
/*!
 * 极简本地静态服务器（仅绑定 127.0.0.1），用于预览 parade-slot-stagger 页面。
 * 用法：node tools/serve.mjs [port]   （默认 8931）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || process.env.PORT || 8931);
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function send404(res, urlPath) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found: ' + urlPath);
}

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { send404(res, req.url || ''); return; }

  // 防路径穿越：规范化后必须仍在 ROOT 内
  const rel = path.normalize(urlPath.replace(/^\/+/, ''));
  const filePath = path.join(ROOT, rel);
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) { send404(res, urlPath); return; }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // 目录 → index.html
      const index = path.join(filePath, 'index.html');
      fs.readFile(index, (e2, data) => {
        if (e2) { send404(res, urlPath); return; }
        res.writeHead(200, { 'content-type': MIME['.html'] });
        res.end(data);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-store'
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`parade-slot-stagger 预览： http://${HOST}:${PORT}/`);
  console.log(`样例数据：                 http://${HOST}:${PORT}/samples/parade-slots.json`);
});

function shutdown() { server.close(() => process.exit(0)); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
