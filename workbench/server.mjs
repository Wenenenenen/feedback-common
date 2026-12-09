import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, 'dist');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT ?? 4173);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);

const gzipCache = new Map();

function gzipped(bodyBuf) {
  let gz = gzipCache.get(bodyBuf);
  if (!gz) {
    gz = zlib.gzipSync(bodyBuf, { level: 6 });
    gzipCache.set(bodyBuf, gz);
  }
  return gz;
}

function etagFor(stat) {
  return `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
}

function isFresh(req, etag) {
  const inm = req.headers['if-none-match'];
  return inm && inm.split(',').some((tag) => tag.trim() === etag);
}

function cachePolicy(pathname) {
  // Vite content-hashes everything under /assets/, so it can be cached forever.
  if (pathname.startsWith('/assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  // Everything else (index.html, /data/) keeps a short revalidating cache so a
  // normal refresh re-uses the stored copy instead of re-downloading it.
  return 'no-cache';
}

function sendCompressed(req, res, statusCode, bodyBuf, contentType, cacheControl, etag) {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const bare = contentType.split(';')[0];
  const canGzip =
    acceptEncoding.includes('gzip') &&
    (bare.includes('javascript') ||
      bare.includes('json') ||
      bare.includes('css') ||
      bare.includes('html') ||
      bare.includes('svg'));

  if (etag && isFresh(req, etag)) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl, Vary: 'Accept-Encoding' });
    res.end();
    return;
  }

  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    Vary: 'Accept-Encoding',
  };
  if (etag) headers.ETag = etag;

  if (canGzip && bodyBuf.length >= 256) {
    const gz = gzipped(bodyBuf);
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = String(gz.length);
    res.writeHead(statusCode, headers);
    res.end(gz);
  } else {
    headers['Content-Length'] = String(bodyBuf.length);
    res.writeHead(statusCode, headers);
    res.end(bodyBuf);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    const safeRel = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(DIST_DIR, safeRel === '/' ? 'index.html' : safeRel);

    const isStaticAssetPath =
      pathname.startsWith('/assets/') ||
      pathname.startsWith('/data/') ||
      /\.(js|mjs|css|json|svg|png|ico|map)$/.test(pathname);

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (isStaticAssetPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end('Not Found');
        return;
      }
      filePath = path.join(DIST_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const stat = await fs.promises.stat(filePath);
    const etag = etagFor(stat);
    const data = await fs.promises.readFile(filePath);
    const cacheControl = cachePolicy(pathname);
    if (COMPRESSIBLE.has(ext)) {
      sendCompressed(req, res, 200, data, contentType, cacheControl, etag);
    } else {
      if (isFresh(req, etag)) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(data.length),
        'Cache-Control': cacheControl,
        ETag: etag,
      });
      res.end(data);
    }
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Internal Error: ${err.message}`);
  }
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
  console.log(`READY http://${HOST}:${actualPort}`);
});
