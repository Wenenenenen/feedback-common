const f = require('node:fs');
const http = require('node:http');

const MAX_BYTES = 256 * 1024; // 货签正文上限 256 KiB

if (process.argv[2] === 'build') {
  f.mkdirSync('dist', { recursive: true });
  f.copyFileSync('index.html', 'dist/index.html');
  return;
}

module.exports = (port) => http.createServer((q, r) => {
  if (q.url === '/' || q.url === '/index.html') {
    r.setHeader('Content-Type', 'text/html; charset=utf-8');
    r.end(f.readFileSync('dist/index.html'));
    return;
  }
  if (q.url.startsWith('/send')) {
    // 文件名只走查询串，请求体始终是货签原始字节，正文不产生额外开销
    const name = new URL(q.url, 'http://127.0.0.1').searchParams.get('name') || '未命名货签';
    let n = 0;
    let tooLarge = false;
    q.on('data', (b) => {
      n += b.length;
      if (n > MAX_BYTES && !tooLarge) {
        tooLarge = true;
        r.statusCode = 413;
        r.setHeader('Connection', 'close'); // 正文超限即终止连接，客户端不得复用该套接字
        r.setHeader('Content-Type', 'text/plain; charset=utf-8');
        r.end(`货签《${name}》超过 256 KiB 上限，已拒收`);
        r.on('finish', () => q.destroy());
      }
    });
    q.on('end', () => {
      if (tooLarge) return;
      setTimeout(() => {
        r.setHeader('Content-Type', 'text/plain; charset=utf-8');
        r.end(`回执：货签《${name}》${n} 字节已受理`);
      }, 150);
    });
    q.on('error', () => { /* 客户端中断，无需回复 */ });
    return;
  }
  r.statusCode = 404;
  r.end('not found');
}).listen(port, '127.0.0.1');

if (require.main === module) module.exports(Number(process.env.PORT ?? 4173));
