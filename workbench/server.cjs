const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');

if (process.argv[2] === 'build') {
  fs.mkdirSync(DIST, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(DIST, 'index.html'));
  console.log('已生成 dist/index.html');
} else {
  const notesAt = (url) => {
    const rawCount = url.searchParams.get('count');
    const rawDelay = url.searchParams.get('delay');
    const count = rawCount === null ? NaN : Number(rawCount);
    const delay = rawDelay === null ? NaN : Number(rawDelay);
    const n = Number.isInteger(count) && count >= 0 && count <= 64 ? count : 4;
    const wait = Number.isFinite(delay) && delay >= 0 && delay <= 30000 ? delay : 650;
    return {
      wait,
      notes: Array.from({ length: n }, (_, i) => '补记 ' + (i + 1) + '　复检水尺'),
    };
  };

  const server = require('node:http').createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/notes') {
      const { wait, notes } = notesAt(url);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      const timer = setTimeout(() => res.end(JSON.stringify(notes)), wait);
      // 浏览器在撤回时中止请求，别让计时器拖住连接
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(fs.readFileSync(path.join(DIST, 'index.html')));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('无此资源');
  });

  if (require.main === module) {
    server.listen(Number(process.env.PORT || 4173), '0.0.0.0', () => {
      console.log('http://localhost:' + server.address().port + '/');
    });
  }
  module.exports = server;
}
