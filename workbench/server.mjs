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

function sendCompressed(req, res, statusCode, bodyBuf, contentType, cacheControl) {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const extMatch = contentType.split(';')[0];
  const canGzip =
    acceptEncoding.includes('gzip') &&
    (extMatch.includes('javascript') ||
      extMatch.includes('json') ||
      extMatch.includes('css') ||
      extMatch.includes('html') ||
      extMatch.includes('svg'));

  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'Vary': 'Accept-Encoding',
  };

  if (canGzip && bodyBuf.length >= 256) {
    const gz = zlib.gzipSync(bodyBuf, { level: 6 });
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

function buildAdvisoryPayload(stationId) {
  const map = {
    'east-110kv': {
      stationId: 'east-110kv',
      batchCode: 'CHK-2026-E110-08',
      dispatchNote: '迎峰度夏前复核：重点检查 I 段与 II 段母线出线配合裕度及 10kV 电缆热稳定时间。',
      dutyShift: '地调保护二班 · 主变分列运行方式',
      ambientC: 34,
      buses: [
        { name: '10kV I段母线', loadPct: 74, faultMva: 186, feeders: 8 },
        { name: '10kV II段母线', loadPct: 68, faultMva: 179, feeders: 8 },
      ],
    },
    'plant-35kv': {
      stationId: 'plant-35kv',
      batchCode: 'CHK-2026-P035-14',
      dispatchNote: '纺丝车间技改并网前复核：关注大电机回路反时限启动躲过与主变后备配合。',
      dutyShift: '厂网运维一班 · 双电源并列方式',
      ambientC: 31,
      buses: [
        { name: '35kV A段', loadPct: 81, faultMva: 245, feeders: 12 },
        { name: '35kV B段', loadPct: 77, faultMva: 238, feeders: 12 },
        { name: '10kV C段', loadPct: 64, faultMva: 154, feeders: 12 },
        { name: '10kV D段', loadPct: 72, faultMva: 162, feeders: 12 },
      ],
    },
    'metro-220kv': {
      stationId: 'metro-220kv',
      batchCode: 'CHK-2026-M220-21',
      dispatchNote: '枢纽站秋检全站定值校核：共 12 段母线 240 条馈线，改参后须复核相邻进线级差。',
      dutyShift: '网调整定组 · 220kV 双母双分段方式',
      ambientC: 28,
      buses: [
        { name: '110kV 东段', loadPct: 79, faultMva: 420, feeders: 60 },
        { name: '110kV 西段', loadPct: 83, faultMva: 435, feeders: 60 },
        { name: '35kV 牵引段', loadPct: 71, faultMva: 268, feeders: 60 },
        { name: '10kV 配出段', loadPct: 66, faultMva: 192, feeders: 60 },
      ],
    },
  };
  return (
    map[stationId] || {
      stationId,
      batchCode: 'CHK-2026-CUSTOM',
      dispatchNote: '外部导入站场定值校核模式：按 IEC 60255 与 GB 50062 规则执行全量核验。',
      dutyShift: '自定义导入方式 · 离线复核',
      ambientC: 30,
      buses: [
        { name: '导入站主母线 I段', loadPct: 70, faultMva: 210, feeders: 0 },
        { name: '导入站主母线 II段', loadPct: 65, faultMva: 195, feeders: 0 },
      ],
    }
  );
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    if (pathname === '/api/advisory') {
      const stationId = reqUrl.searchParams.get('station') || 'east-110kv';
      const payload = Buffer.from(JSON.stringify(buildAdvisoryPayload(stationId)), 'utf8');
      sendCompressed(req, res, 200, payload, 'application/json; charset=utf-8', 'no-store');
      return;
    }

    const safeRel = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(DIST_DIR, safeRel === '/' ? 'index.html' : safeRel);

    const isStaticAssetPath =
      pathname.startsWith('/assets/') ||
      pathname.startsWith('/data/') ||
      /\.(js|mjs|css|json|svg|png|ico|map)$/.test(pathname);

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (isStaticAssetPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Not Found');
        return;
      }
      filePath = path.join(DIST_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const data = await fs.promises.readFile(filePath);
    const cacheControl = 'no-store';
    if (COMPRESSIBLE.has(ext)) {
      sendCompressed(req, res, 200, data, contentType, cacheControl);
    } else {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(data.length),
        'Cache-Control': cacheControl,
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
