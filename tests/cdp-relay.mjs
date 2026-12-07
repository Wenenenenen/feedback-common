// WSL-side TCP relay (zero dependencies).
//
// Topology: Windows cannot reach listeners inside WSL (NAT + firewall) while
// WSL *can* reach the Windows host, so the Windows bridge dials out to us.
//
//   front   : local CDP client connects here (127.0.0.1)
//   manager : the Windows bridge keeps one long-lived control connection here
//   data    : for each "CONN:<id>" the bridge dials in here and starts its
//             byte stream with "ID:<id>\n"; we pair it with that front socket
//             and pump both directions.
import net from 'node:net';

const FRONT_PORT = Number(process.env.FRONT_PORT || 9310);
const MANAGER_PORT = Number(process.env.MANAGER_PORT || 9311);
const DATA_PORT = Number(process.env.DATA_PORT || 9312);
const TIMEOUT_MS = 20000;

const pending = new Map();
let nextId = 1;
let manager = null;
const managerQueue = [];

function sendManager(line) {
  if (manager && !manager.destroyed) manager.write(line + '\n');
  else managerQueue.push(line);
}

function pump(src, dst) {
  src.on('data', (d) => { if (!dst.destroyed) dst.write(d); });
  src.on('end', () => { try { dst.end(); } catch {} });
  src.on('error', () => { try { dst.destroy(); } catch {} });
}

net.createServer((sock) => {
  sock.on('error', () => {});
  manager = sock;
  for (const line of managerQueue) sock.write(line + '\n');
  managerQueue.length = 0;
  sock.on('close', () => { if (manager === sock) manager = null; });
}).listen(MANAGER_PORT, '0.0.0.0');

net.createServer((sock) => {
  sock.on('error', () => {});
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const nl = buf.indexOf(0x0a);
    if (nl < 0) return;
    const header = buf.subarray(0, nl).toString('utf8').trim();
    const rest = buf.subarray(nl + 1);
    sock.removeListener('data', onData);
    const match = /^ID:(\d+)$/.exec(header);
    if (!match) { sock.destroy(); return; }
    const front = pending.get(Number(match[1]));
    if (!front) { sock.destroy(); return; }
    pending.delete(Number(match[1]));
    front.setTimeout(0);
    if (rest.length) front.write(rest);
    pump(sock, front);
    pump(front, sock);
    const close = () => {
      try { front.destroy(); } catch {}
      try { sock.destroy(); } catch {}
    };
    front.on('close', close);
    sock.on('close', close);
  };
  sock.on('data', onData);
}).listen(DATA_PORT, '0.0.0.0');

net.createServer((sock) => {
  sock.on('error', () => {});
  const id = nextId++;
  sock.connId = id;
  pending.set(id, sock);
  sock.setTimeout(TIMEOUT_MS, () => {
    if (pending.delete(id)) sock.destroy();
  });
  sendManager(`CONN:${id}`);
}).listen(FRONT_PORT, '127.0.0.1', () => {
  console.log(`relay: front=127.0.0.1:${FRONT_PORT} manager=0.0.0.0:${MANAGER_PORT} data=0.0.0.0:${DATA_PORT}`);
});
