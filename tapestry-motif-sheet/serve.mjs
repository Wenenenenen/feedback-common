import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve('dist');
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.css': 'text/css',
  '.bin': 'application/octet-stream',
  '.ico': 'image/x-icon',
};

// 母纹 URL 稳定且内容随构建固化：允许长期不可变缓存，刷新/重开页面时
// 直接命中本地缓存（Resource Timing transferSize 为 0、无响应正文）；
// 同时保留 ETag/Last-Modified 条件请求兜底。HTML/JS 每次校验，便于更新。
const cacheControlFor = (ext) =>
  ext === '.svg' ? 'public, max-age=31536000, immutable' : 'no-cache';

const server = http.createServer((req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(root + path.sep) || !fs.statSync(file).isFile()) throw new Error('not found');

    const stat = fs.statSync(file);
    const size = stat.size;
    const ext = path.extname(file);
    const etag = '"' + crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex') + '"';
    const lastModified = stat.mtime.toUTCString();
    const baseHeaders = {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': cacheControlFor(ext),
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Last-Modified': lastModified,
    };

    // 条件请求：命中则 304，不传输正文。
    const inm = req.headers['if-none-match'];
    const ims = req.headers['if-modified-since'];
    const notModified =
      !/^bytes=/.test(req.headers.range || '') &&
      (inm === etag || (!inm && !!ims && new Date(ims).getTime() >= Math.floor(stat.mtimeMs / 1000) * 1000));
    if (notModified) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }

    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    const a = range ? Number(range[1]) : 0;
    const b = range ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (range && (a > b || a >= size)) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      res.end();
      return;
    }

    res.writeHead(range ? 206 : 200, {
      ...baseHeaders,
      'Content-Length': b - a + 1,
      ...(range ? { 'Content-Range': 'bytes ' + a + '-' + b + '/' + size } : {}),
    });
    if (size) fs.createReadStream(file, { start: a, end: b }).pipe(res);
    else res.end();
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('无此资源');
  }
});

server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0', () => console.log(server.address().port));
