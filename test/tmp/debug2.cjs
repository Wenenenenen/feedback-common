const http=require('http'),fs=require('fs'),path=require('path');
const {chromium}=require('playwright');
const ROOT=path.join(__dirname,'..','..');
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css','.json':'application/json'};
const server=http.createServer((req,res)=>{const p=decodeURIComponent(req.url.split('?')[0]);const f=path.normalize(path.join(ROOT,p==='/'?'/index.html':p));fs.readFile(f,(e,d)=>{if(e){res.writeHead(404);res.end('nf '+p);return;}res.writeHead(200,{'Content-Type':MIME[path.extname(f)]||'application/octet-stream'});res.end(d);});});
server.listen(0,'127.0.0.1',async()=>{const port=server.address().port;
const b=await chromium.launch({headless:true,args:['--no-sandbox']});
const pg=await b.newPage();
pg.on('pageerror',e=>console.log('PAGEERROR',e.stack||e.message));
await pg.goto(`http://127.0.0.1:${port}/index.html`,{waitUntil:'load'});
await pg.waitForTimeout(1500);
const out=await pg.evaluate(()=>{
  const banner=document.getElementById('banner');
  let stack='';
  try {
    const raw=JSON.parse(document.getElementById('builtin-sample').textContent);
    const ok=window.__POLARIZED_FILM__.loadModel(raw,'dbg.json');
    stack='loadModel returned '+ok+' cards='+document.querySelectorAll('.film-card').length;
  } catch(e){ stack='THROW: '+(e.stack||e.message); }
  return {bannerHidden:banner.hidden,bannerClass:banner.className,bannerText:banner.textContent.slice(0,600),stack};
});
console.log(JSON.stringify(out,null,2));
await b.close();server.close();process.exit(0);});
