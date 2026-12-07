// Zero-dependency CDP client used by the end-to-end check.
// Talks to an endpoint that looks like a Chrome DevTools HTTP/WebSocket server;
// in WSL that endpoint is the relay front port.

const TOKEN = Symbol('cdp-request');

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => this._onMessage(ev.data));
    ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('socket closed'));
      this.pending.clear();
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error(`cannot open ${wsUrl}`)), { once: true });
    });
    return new CDP(ws);
  }

  _onMessage(raw) {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
      return;
    }
    if (msg.method) {
      const list = this.listeners.get(msg.method) || [];
      for (const fn of list.slice()) fn(msg.params, msg);
    }
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  waitFor(method, predicate = () => true, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.listeners.get(method) || [];
        const at = list.indexOf(handler);
        if (at >= 0) list.splice(at, 1);
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      const handler = (params) => {
        if (!predicate(params)) return;
        clearTimeout(timer);
        const list = this.listeners.get(method) || [];
        const at = list.indexOf(handler);
        if (at >= 0) list.splice(at, 1);
        resolve(params);
      };
      this.on(method, handler);
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

// Resolve the DevTools websocket URL for the first page target at `httpBase`.
export async function pageWsUrl(httpBase) {
  const res = await fetch(`${httpBase}/json/list`);
  if (!res.ok) throw new Error(`target list HTTP ${res.status}`);
  const targets = await res.json();
  const page = targets.find((t) => t.type === 'page') || targets[0];
  if (!page || !page.webSocketDebuggerUrl) throw new Error('no page target');
  return page.webSocketDebuggerUrl.replace(/^ws(s?):/, 'ws$1:');
}
