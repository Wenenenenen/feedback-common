import {createServer} from 'node:http';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {once} from 'node:events';
const directory = 'dist';
function write(name, body) {
  const file = join(directory,name);
  mkdirSync(file.slice(0,file.lastIndexOf('/')), {recursive:true});
  writeFileSync(file, body);
}
function send(response, body, type = 'text/html', code = 200) {
  response.writeHead(code, {'Content-Type': type+'; charset=utf-8', 'Cache-Control':'no-store'});
  response.end(body);
}
function asset(response, name, type) {
  try { send(response,readFileSync(join(directory,name)),type); }
  catch { send(response,'资源不存在','text/plain',404); }
}
async function listen(handle, port = 0) {
  const server = createServer(handle).listen(port,'127.0.0.1');
  await once(server,'listening');
  return {server,url:'http://127.0.0.1:'+server.address().port};
}
import {createHash} from 'node:crypto';

// 页面内联的核验闸门：每次核算前按发布单（manifest.json）登记的
// 两项摘要核对页面实际拿到的 rate.js / ink.css 字节。
const gateSource = `
(function () {
  var EDITION = {{EDITION}};
  function $(id) { return document.getElementById(id); }
  var qty = $('qty'), result = $('result'), statusEl = $('status'), banner = $('banner');
  banner.textContent = '当前版次：' + EDITION;
  banner.dataset.state = 'pending';

  // 重试（含整页刷新）后保留刚录入的份数
  var storeKey = 'proof-qty:' + EDITION;
  try {
    var saved = localStorage.getItem(storeKey);
    if (saved !== null && qty.value === '3') qty.value = saved;
    qty.addEventListener('input', function () {
      try { localStorage.setItem(storeKey, qty.value); } catch (e) {}
    });
  } catch (e) {}

  function toBase64(buf) {
    var bytes = new Uint8Array(buf), bin = '', CHUNK = 0x8000;
    for (var i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }
  async function digestOf(url) {
    var r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    var buf = await r.arrayBuffer();
    return 'sha256-' + toBase64(await crypto.subtle.digest('SHA-256', buf));
  }

  // 拉取当版发布单，并核对页面实际加载的两项文件摘要
  async function verify() {
    var manifest;
    try {
      var mr = await fetch('/' + EDITION + '/manifest.json', { cache: 'no-store' });
      if (!mr.ok) throw new Error('HTTP ' + mr.status);
      manifest = await mr.json();
    } catch (e) {
      return { ok: false, bad: [{ file: 'manifest.json', detail: '发布单读取失败（' + (e.message || e) + '）' }] };
    }
    // 取浏览器实际拿到的资源地址（串版时会带 ?mix=1，hash 的就是实际到货字节）
    var targets = [
      { file: 'rate.js', url: document.getElementById('rate-tag').src },
      { file: 'ink.css', url: document.getElementById('ink-tag').href }
    ];
    var bad = [];
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i], want = manifest[t.file];
      try {
        var got = await digestOf(t.url);
        if (!want || got !== want) bad.push({ file: t.file, detail: '摘要不符' });
      } catch (e) {
        bad.push({ file: t.file, detail: '文件读取失败（' + (e.message || e) + '）' });
      }
    }
    return { ok: bad.length === 0, bad: bad };
  }

  function paint(ok) { banner.dataset.state = ok ? 'ok' : 'bad'; }
  function showBad(report) {
    statusEl.className = 'st bad';
    statusEl.textContent = '核验失败：' + report.bad.map(function (b) {
      return b.file + '（' + b.detail + '）';
    }).join('；');
    paint(false);
  }

  // 打开即核验，让任一入口都能看到当前版次与核验状态
  verify().then(function (report) {
    if (report.ok) {
      statusEl.className = 'st ok';
      statusEl.textContent = '核验通过：两项文件摘要与 ' + EDITION + ' 发布单一致';
      paint(true);
    } else {
      showBad(report);
    }
  });

  $('confirm').addEventListener('click', async function () {
    // 先清空先前金额，杜绝旧结果冒充本次核算
    result.textContent = '';
    result.classList.remove('fail');
    var report = await verify();
    if (!report.ok) {
      showBad(report);
      result.classList.add('fail');
      result.textContent = '成功 0 条';
      return;
    }
    statusEl.className = 'st ok';
    statusEl.textContent = '核验通过：按 ' + EDITION + ' 当版费率与颜色核算';
    paint(true);
    var pricing = window.__RATE__;
    if (!pricing || pricing.edition !== EDITION || typeof pricing.multiplier !== 'number') {
      showBad({ bad: [{ file: 'rate.js', detail: '缺少当版费率' }] });
      result.classList.add('fail');
      result.textContent = '成功 0 条';
      return;
    }
    result.textContent = EDITION + ' / ' + (Number(qty.value) * pricing.multiplier);
  });

  $('retry').addEventListener('click', function () { location.reload(); });
})();
`;

function build() {
  for (const [version,multiplier,color] of [['v1',7,'navy'],['v2',9,'teal']]) {
    // 费率文件只登记当版费率，不再自带核算动作；核算统一走核验闸门
    const script = 'window.__RATE__={edition:'+JSON.stringify(version)+',multiplier:'+multiplier+'};';
    const sheet = 'output{display:block;color:'+color+'}';
    const digest = body => 'sha256-'+createHash('sha256').update(body).digest('base64');
    write(version+'/rate.js',script);
    write(version+'/ink.css',sheet);
    write(version+'/manifest.json',JSON.stringify({'rate.js':digest(script),'ink.css':digest(sheet)}));
    const page = '<!doctype html><meta charset=utf-8>'
      + '<style>'
      + '.banner{display:inline-block;font-weight:700;padding:6px 10px;border-radius:6px;background:#eef2f7;color:#334155}'
      + '.banner[data-state="ok"]{background:#dcfce7;color:#166534}'
      + '.banner[data-state="bad"]{background:#fee2e2;color:#991b1b}'
      + '.st{font-weight:600}.st.ok{color:#166534}.st.bad{color:#991b1b}.st.pending{color:#475569}'
      + 'output.fail{color:#b91c1c !important}'
      + '</style>'
      + '<h1>校样费用 '+version+'</h1>'
      + '<p><span class="banner" id="banner" data-state="pending">当前版次：'+version+'</span></p>'
      + '<p class="st pending" id="status">待核验</p>'
      + '<label>校样份数 <input id="qty" value="3" type="number"></label>'
      + '<button id="confirm">核算</button> '
      + '<button id="retry" type="button">本版重试</button> '
      + '<a href="/'+version+'">重试</a>'
      + '<output id="result"></output>'
      + '<script>'+gateSource.replaceAll('{{EDITION}}', JSON.stringify(version))+'<\/script>';
    write(version+'/index.html',page);
  }
}
export function start(port=0) {
  return listen((req,res) => {
    const request = new URL(req.url,'http://local');
    const [,version,file] = request.pathname.split('/');
    if (!['v1','v2'].includes(version)) return send(res,'版次不存在','text/plain',404);
    const types = {'rate.js':'text/javascript','ink.css':'text/css','manifest.json':'application/json'};
    if (Object.hasOwn(types,file)) return asset(res,(request.searchParams.has('mix')?'v1':version)+'/'+file,types[file]);
    if (file) return send(res,'文件不存在','text/plain',404);
    const mix = request.searchParams.get('fixture');
    const base = '/'+version+'/';
    const ref = (file,kind) => base+file+(mix===kind || mix==='both'?'?mix=1':'');
    // 标签带 id，闸门据此读取页面实际加载的资源地址并核验字节摘要
    send(res,readFileSync(join(directory,version,'index.html'),'utf8')
      +'<link id="ink-tag" rel="stylesheet" href="'+ref('ink.css','style')+'">'
      +'<script id="rate-tag" defer src="'+ref('rate.js','script')+'"><\/script>');
  },port);
}
if (process.argv[1]?.endsWith('/lab.mjs')) {
  if (process.argv[2] === 'build') build();
  else console.log((await start(Number(process.env.PORT || 4173))).url);
}
