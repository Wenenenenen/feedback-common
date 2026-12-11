const f = require('node:fs');
const path = require('node:path');
const z = require('node:zlib');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');

const LINES = 2048;

if (process.argv[2] === 'build') {
  f.mkdirSync(DIST, { recursive: true });
  f.copyFileSync(path.join(ROOT, 'index.html'), path.join(DIST, 'index.html'));
  return;
}

function briefFor(shift) {
  const lines = Array.from({ length: LINES }, (_, i) =>
    String(i + 1).padStart(4, '0') + ' ' + shift + '班 核对照明、挂牌、复位与工具编号');
  return JSON.stringify({ shift, lines });
}

// 按 Accept-Encoding 的 q 值挑选压缩方式；客户端没声明支持压缩就发原文。
// 说明：identity 除非被 q=0 明确拒绝，否则总是可接受；这里优先给出压缩表示。
function chooseEncoding(header) {
  if (!header) return 'identity';
  const q = new Map();
  let star;
  for (const part of String(header).split(',')) {
    const tokens = part.split(';');
    const name = tokens[0].trim().toLowerCase();
    if (!name) continue;
    let quality = 1;
    for (const param of tokens.slice(1)) {
      const m = /^\s*q\s*=\s*([0-9]*\.?[0-9]+)\s*$/i.exec(param);
      if (m) quality = Number(m[1]);
    }
    if (!Number.isFinite(quality) || quality < 0) quality = 0;
    if (name === '*') star = quality;
    else q.set(name, quality);
  }
  const quality = (name) => {
    if (q.has(name)) return q.get(name);
    if (star !== undefined) return star;
    // 未列出的编码默认不可接受；identity 是例外，始终可接受。
    return name === 'identity' ? 1 : 0;
  };
  const br = quality('br');
  const gzip = quality('gzip');
  const deflate = quality('deflate');
  const zstd = typeof z.zstdCompressSync === 'function' ? quality('zstd') : 0;
  if (br > 0 && br >= gzip && br >= deflate && br >= zstd) return 'br';
  if (zstd > 0 && zstd >= gzip && zstd >= deflate) return 'zstd';
  if (gzip > 0 && gzip >= deflate) return 'gzip';
  if (deflate > 0) return 'deflate';
  return 'identity';
}

function encode(body, encoding) {
  const buf = Buffer.from(body, 'utf8');
  if (encoding === 'br') return z.brotliCompressSync(buf, {
    params: {
      [z.constants.BROTLI_PARAM_QUALITY]: 9,
      [z.constants.BROTLI_PARAM_SIZE_HINT]: buf.length
    }
  });
  if (encoding === 'gzip') return z.gzipSync(buf, { level: 9 });
  if (encoding === 'deflate') return z.deflateSync(buf, { level: 9 });
  if (encoding === 'zstd') return z.zstdCompressSync(buf, { params: { [z.constants.ZSTD_c_compressionLevel]: 19 } });
  return buf;
}

// 简报内容只随班次变化，按 班次|编码 缓存压缩结果，重复核对不必重算。
const cache = new Map();
function payloadFor(shift, encoding) {
  const key = shift + '|' + encoding;
  let body = cache.get(key);
  if (!body) {
    body = encode(briefFor(shift), encoding);
    cache.set(key, body);
  }
  return body;
}

module.exports = (port) => require('node:http').createServer((q, r) => {
  const url = q.url || '/';
  if (url === '/brief' || url.startsWith('/brief?')) {
    const query = url.startsWith('/brief?') ? url.slice(7) : '';
    let shift = '东';
    try { shift = decodeURIComponent(query) || '东'; } catch (_) { shift = '东'; }

    const encoding = chooseEncoding(q.headers['accept-encoding']);
    const wire = payloadFor(shift, encoding);

    r.setHeader('Content-Type', 'application/json; charset=utf-8');
    r.setHeader('Cache-Control', 'no-store');
    r.setHeader('Vary', 'Accept-Encoding');
    r.setHeader('Content-Length', wire.length);
    if (encoding !== 'identity') r.setHeader('Content-Encoding', encoding);
    // 东班慢、其余快：保留旧回复晚于新回复的时序，供核对时验先后。
    setTimeout(() => r.end(wire), shift === '东' ? 300 : 20);
    return;
  }

  r.setHeader('Content-Type', 'text/html; charset=utf-8');
  r.setHeader('Cache-Control', 'no-store');
  // 未执行构建时直接回退到源页面，预览不至于 500。
  const built = path.join(DIST, 'index.html');
  r.end(f.readFileSync(f.existsSync(built) ? built : path.join(ROOT, 'index.html')));
}).listen(port, '127.0.0.1');

if (require.main === module) module.exports(Number(process.env.PORT ?? 4173));
