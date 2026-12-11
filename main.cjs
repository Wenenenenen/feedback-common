'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const TOTAL_SAMPLES = 4096;
const TOTAL_BYTES = TOTAL_SAMPLES * 2;
const ROLLS = { A: 0, B: 10000 };

const MIME = {
  '.html': 'text/html;charset=utf-8',
  '.js': 'text/javascript;charset=utf-8',
  '.css': 'text/css;charset=utf-8',
  '.json': 'application/json;charset=utf-8',
};

if (process.argv[2] === 'build') {
  fs.mkdirSync(DIST, { recursive: true });
  for (const name of ['index.html', 'app.js']) {
    fs.copyFileSync(path.join(ROOT, 'public', name), path.join(DIST, name));
  }
  console.log('build: public/ -> dist/');
} else {
  function synthesize(rollOffset, byteStart, byteEndExclusive) {
    const length = (byteEndExclusive - byteStart) / 2;
    const buf = Buffer.alloc(length * 2);
    for (let i = 0; i < length; i++) {
      buf.writeInt16LE(rollOffset + byteStart / 2 + i, i * 2);
    }
    return buf;
  }

  function serveWave(req, res, roll) {
    // 合成一卷 4096 个 Int16LE：A 卷值为采样号，B 卷为采样号 + 10000。
    const rollOffset = ROLLS[roll];
    const rangeMatch = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    const start = rangeMatch ? Number(rangeMatch[1]) : 0;
    const end = rangeMatch ? Number(rangeMatch[2]) : TOTAL_BYTES - 1;

    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start > end || end >= TOTAL_BYTES) {
      res.writeHead(416, {
        'Content-Type': 'text/plain;charset=utf-8',
        'Content-Range': `bytes */${TOTAL_BYTES}`,
        'Cache-Control': 'no-store',
      });
      res.end(`416 Range Not Satisfiable: 每卷共 ${TOTAL_SAMPLES} 点（${TOTAL_BYTES} 字节）`);
      return;
    }

    // 夹具：每卷首个字节段延迟到达，用于复现“迟到响应盖回显示”。
    const delay = start === 0 ? 260 : 20;
    const body = synthesize(rollOffset, start, end + 1);
    const timer = setTimeout(() => {
      res.writeHead(rangeMatch ? 206 : 200, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${end}/${TOTAL_BYTES}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    }, delay);
    req.on('close', () => clearTimeout(timer));
  }

  function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? '/index.html' : pathname;
    const filePath = path.normalize(path.join(DIST, rel));
    if (!filePath.startsWith(DIST + path.sep) || !fs.existsSync(filePath) ||
        !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain;charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(filePath).pipe(res);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const waveMatch = /^\/wave\/([AB])$/.exec(url.pathname);
    if (waveMatch) {
      serveWave(req, res, waveMatch[1]);
      return;
    }
    serveStatic(req, res, url.pathname);
  });

  module.exports = server;
  if (require.main === module) {
    server.listen(Number(process.env.PORT || 4173), '127.0.0.1');
  }
}
