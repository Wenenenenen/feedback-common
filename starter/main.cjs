const fs = require('node:fs'), api = require('node:http');
const mime = { html: 'text/html;charset=utf-8', js: 'text/javascript', css: 'text/css' };
const file = __dirname + '/dist/index.html';
const N = 64, MIN_V = -9999, MAX_V = 9999;

if (process.argv[2] === 'build') {
  fs.mkdirSync(__dirname + '/dist', { recursive: true });
  fs.copyFileSync(__dirname + '/index.html', file);
} else {
  const peers = new Set();
  const values = Array(N).fill(100);
  // 改订日志：每条 {seq, pool(1..64), v}，同一池连改两次也各占一条
  const journal = [];
  let seq = 0; // 记录号：初表为 0，之后每次改订 +1

  const frame = (id, data) => `id: ${id}\ndata: ${data}\n\n`;

  const server = api.createServer((req, res) => {
    const q = new URL(req.url, 'http://localhost');

    if (q.pathname === '/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
      });
      // 恢复追踪：优先 ?from=，其次浏览器原生重连自带的 Last-Event-ID
      const raw = q.searchParams.get('from') ?? req.headers['last-event-id'];
      const from = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
      if (!Number.isInteger(from) || from < 0) {
        // 新值班页：发 64 池全量初表（快照），id 为当前记录号
        res.write(frame(seq, JSON.stringify(values)));
      } else {
        // 恢复追踪：按原记录号逐条补齐漏看的改订
        let missed = 0;
        for (const rec of journal) {
          if (rec.seq > from) {
            res.write(frame(rec.seq, JSON.stringify({ pool: rec.pool, v: rec.v })));
            missed++;
          }
        }
        // 无新记录：0 B 更新正文（SSE 注释帧，不产生 message）
        if (missed === 0) res.write(`: caught-up ${seq}\n\n`);
      }
      peers.add(res);
      res.on('close', () => peers.delete(res));
      return;
    }

    if (q.pathname === '/edit' && req.method === 'POST') {
      const pool = Number(q.searchParams.get('pool'));
      const v = Number(q.searchParams.get('v'));
      // 读数必须是 -9999..9999 的整数，池号 1..64，非法请求不改不广播
      if (!Number.isInteger(pool) || pool < 1 || pool > N ||
          !Number.isInteger(v) || v < MIN_V || v > MAX_V) {
        res.writeHead(400).end();
        return;
      }
      const rec = { seq: ++seq, pool, v };
      journal.push(rec);
      values[pool - 1] = v;
      // 单池增量：正文仅含池号与新读数，最坏 21 B（{"pool":64,"v":-9999}）
      const out = frame(seq, JSON.stringify({ pool, v }));
      for (const peer of peers) peer.write(out);
      res.writeHead(204).end();
      return;
    }

    res.writeHead(200, { 'Content-Type': mime.html, 'Cache-Control': 'no-store' })
      .end(fs.readFileSync(file));
  });

  module.exports = server;
  if (require.main === module) server.listen(+(process.env.PORT || 4173), '127.0.0.1');
}
