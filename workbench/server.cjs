const fs = require('node:fs');
const http = require('node:http');

if (process.argv[2] === 'build') {
  fs.mkdirSync('dist', { recursive: true });
  fs.copyFileSync('index.html', 'dist/index.html');
  return;
}

// 三区各自按自己的节拍出拍；拍号由服务端统一维护，跨连接连续递增，
// 不会再因为一条新流而从头编号。
const ZONES = [
  { name: '苗床', interval: 170 },
  { name: '雾化', interval: 260 },
  { name: '顶窗', interval: 330 },
];

const zones = new Map(ZONES.map((zone) => [zone.name, { name: zone.name, interval: zone.interval, beat: 0 }]));

let frozen = false;     // 验收时暂停自动出拍，便于注入确定的拍号
let seq = 0;            // SSE 事件序号（Last-Event-ID 补拍用）
let active = 0;         // 当前告警长连接数
let peak = 0;           // 历史峰值
const clients = new Set();
const perSid = new Map(); // sid -> {active, peak}，页面重连前用它确认旧连接已退场
const history = [];       // 最近若干拍，断线后按 Last-Event-ID 补发
const HISTORY_MAX = 512;

function frame(zone, beat) {
  return 'data: ' + JSON.stringify({ zone, beat }) + '\n\n';
}

function broadcast(zone, beat) {
  seq += 1;
  const rec = { seq, zone, beat };
  history.push(rec);
  if (history.length > HISTORY_MAX) history.shift();
  const line = 'id: ' + rec.seq + '\n' + frame(rec.zone, rec.beat);
  for (const client of clients) {
    const res = client.res;
    if (res.writableEnded || res.destroyed) continue;
    try { res.write(line); } catch { /* 连接正在关闭 */ }
  }
  return rec;
}

function advance(zoneName) {
  if (frozen) return null;
  const zone = zones.get(zoneName);
  if (!zone) return null;
  zone.beat += 1;
  return broadcast(zone.name, zone.beat);
}

for (const zone of ZONES) {
  const timer = setInterval(() => advance(zone.name), zone.interval);
  if (typeof timer.unref === 'function') timer.unref();
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0;
    let body = '';
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1 << 20) { req.destroy(); resolve(null); return; }
      body += chunk;
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function serveEvents(req, res, sid) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 400\n\n');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const client = { res, sid };
  clients.add(client);
  active += 1;
  peak = Math.max(peak, active);
  let sidState = null;
  if (sid) {
    sidState = perSid.get(sid) || { active: 0, peak: 0 };
    sidState.active += 1;
    sidState.peak = Math.max(sidState.peak, sidState.active);
    perSid.set(sid, sidState);
  }

  // 断线重连时先补发漏掉的拍。主动换连的 EventSource 不会带 Last-Event-ID，
  // 页面会把自己收到的最大序号放进 last 参数；浏览器自动重连时则读标准头。
  const lastParam = new URL(req.url, 'http://localhost').searchParams.get('last');
  const lastSource = lastParam !== null ? lastParam : req.headers['last-event-id'];
  const lastId = lastSource === undefined ? NaN : Number(lastSource);
  if (Number.isFinite(lastId)) {
    for (const rec of history) {
      if (rec.seq > lastId) res.write('id: ' + rec.seq + '\n' + frame(rec.zone, rec.beat));
    }
  }
  // 再给一份当前快照。它可能和刚补来的最后一拍相同，由页面按区去重。
  for (const zone of zones.values()) {
    if (zone.beat > 0) res.write(frame(zone.name, zone.beat));
  }

  res.on('close', () => {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    active = Math.max(0, active - 1);
    if (sidState) sidState.active = Math.max(0, sidState.active - 1);
  });
}

function serveInject(req, res) {
  readJson(req).then((msg) => {
    if (!msg) { res.writeHead(400); return res.end('bad json'); }
    const items = Array.isArray(msg.records) ? msg.records : (msg.zone ? [msg] : []);
    let pushed = 0;
    for (const item of items) {
      const zone = zones.get(item.zone);
      const beat = Number(item.beat);
      if (!zone || !Number.isFinite(beat)) continue;
      // 注入的新拍抬高该区水位；注入的旧拍/同拍只作为一次迟到推送发出去。
      if (beat > zone.beat) zone.beat = beat;
      broadcast(zone.name, beat);
      pushed += 1;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, pushed }));
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (pathname === '/counts') {
    const sid = url.searchParams.get('sid');
    // 指定 sid 时只看本页的连接：本页还没连过就是 0，别被其他标签页的全局计数挡住。
    const counts = sid === null ? active + ',' + peak
      : (perSid.has(sid) ? perSid.get(sid).active + ',' + perSid.get(sid).peak : '0,0');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(counts);
  }

  if (pathname === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      active,
      peak,
      frozen,
      zones: [...zones.values()].map((zone) => ({ name: zone.name, beat: zone.beat, interval: zone.interval })),
    }));
  }

  if (pathname === '/inject' && req.method === 'POST') return serveInject(req, res);

  if (pathname === '/freeze' || pathname === '/thaw') {
    frozen = pathname === '/freeze';
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(frozen ? '1' : '0');
  }

  // 模拟线路中断：服务端主动结束现有长连接，浏览器按 retry 自动重连。
  if (pathname === '/drop') {
    for (const client of [...clients]) {
      try { client.res.end(); } catch { /* 已关闭 */ }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('0');
  }

  if (pathname === '/events') return serveEvents(req, res, url.searchParams.get('sid') || '');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.end(fs.readFileSync('dist/index.html'));
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('尚未构建：先运行 node server.cjs build');
  }
});

if (require.main === module) server.listen(Number(process.env.PORT || 4173), '0.0.0.0');
module.exports = server;
