const http=require('http'),fs=require('fs'),path=require('path');
const {chromium}=require('playwright');
const ROOT=path.join(__dirname,'..','..');
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css','.json':'application/json'};
const server=http.createServer((req,res)=>{const p=decodeURIComponent(req.url.split('?')[0]);const f=path.normalize(path.join(ROOT,p==='/'?'/index.html':p));fs.readFile(f,(e,d)=>{if(e){res.writeHead(404);res.end('nf');return;}res.writeHead(200,{'Content-Type':MIME[path.extname(f)]||'application/octet-stream'});res.end(d);});});
server.listen(0,'127.0.0.1',async()=>{const port=server.address().port;
const b=await chromium.launch({headless:true,args:['--no-sandbox']});
const pg=await b.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:2});
await pg.goto(`http://127.0.0.1:${port}/index.html`,{waitUntil:'networkidle'});
await pg.waitForFunction(()=>window.__POLARIZED_FILM__&&document.getElementById('stage-loading').hidden);
await pg.waitForTimeout(500);
const bb=await pg.locator('#cv-main').boundingBox();
await pg.mouse.click(bb.x+(5.5/12)*bb.width, bb.y+(3.5/8)*bb.height);
await pg.waitForTimeout(300);
await pg.locator('.inspector-card').screenshot({path:path.join(__dirname,'closeup-inspector.png')});
// 也截一张画面区域
await pg.locator('.stage-card').screenshot({path:path.join(__dirname,'closeup-stage.png')});
console.log('done');
await b.close();server.close();process.exit(0);});
