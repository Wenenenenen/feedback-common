const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');

if (process.argv[2] === 'build') {
  fs.mkdirSync(DIST, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(DIST, 'index.html'));
  console.log('已生成 dist/index.html');
} else {
  let hits = 0;
  const readDoc = () => {
    const body = fs.readFileSync(path.join(DIST, 'index.html'));
    const etag = '"' + crypto.createHash('sha1').update(body).digest('base64url') + '"';
    return { body, etag };
  };

  const server = require('node:http').createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/hits') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(String(hits));
    }

    const { body, etag } = readDoc();
    const ifNoneMatch = req.headers['if-none-match'];
    const notModified = ifNoneMatch !== undefined &&
      ifNoneMatch.split(',').some((tag) => tag.trim() === etag || tag.trim() === 'W/' + etag);

    // 这份文档是三页共用的一份静态前端：允许浏览器缓存并条件验证。
    // 前进/后退时浏览器可直接复用缓存中的文档，不必再向这里取一次。
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('ETag', etag);

    if (notModified) {
      res.statusCode = 304;
      return res.end();
    }

    // 交接板文档请求计数：/board 与 / 各算一次；说明页共用同一份文档，不重复计数。
    // 只有真正下发文档正文（200）才计数，304 条件验证不算新的一次文档请求。
    if (url.pathname === '/board' || url.pathname === '/') hits += 1;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(body);
  });

  if (require.main === module) {
    server.listen(Number(process.env.PORT || 4173), '0.0.0.0', () => {
      console.log('http://localhost:' + server.address().port + '/');
    });
  }
  module.exports = server;
}
