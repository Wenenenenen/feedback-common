const http=require('http'),fs=require('fs'),path=require('path');
const {chromium}=require('playwright');
const ROOT=path.join(__dirname,'..','..');
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css','.json':'application/json'};
const server=http.createServer((req,res)=>{const p=decodeURIComponent(req.url.split('?')[0]);const f=path.normalize(path.join(ROOT,p==='/'?'/index.html':p));fs.readFile(f,(e,d)=>{if(e){res.writeHead(404);res.end('nf '+p);return;}res.writeHead(200,{'Content-Type':MIME[path.extname(f)]||'application/octet-stream'});res.end(d);});});
server.listen(0,'127.0.0.1',async()=>{const port=server.address().port;
const b=await chromium.launch({headless:true,args:['--no-sandbox']});
const pg=await b.newPage();
pg.on('console',m=>console.log('CONSOLE',m.type(),m.text()));
pg.on('pageerror',e=>console.log('PAGEERROR',e.message));
pg.on('requestfailed',r=>console.log('REQFAIL',r.url(),r.failure()?.errorText));
try{
 await pg.goto(`http://127.0.0.1:${port}/index.html`,{waitUntil:'load',timeout:15000});
 await pg.waitForTimeout(3000);
 const info=await pg.evaluate(()=>({
   title:document.title,
   hasCore:!!window.PolarCore,
   hasApi:!!window.__POLARIZED_FILM__,
   dataset:document.getElementById('dataset-name')?.textContent,
   loadingHidden:document.getElementById('stage-loading')?.hidden,
   loadingText:document.getElementById('stage-loading')?.textContent,
   filmCards:document.querySelectorAll('.film-card').length,
   cvW:document.getElementById('cv-main')?.width,
   bodyLen:document.body.innerHTML.length,
 }));
 console.log('INFO',JSON.stringify(info,null,2));
}catch(e){console.log('GOTO/WAIT ERR',e.message);}
await b.close();server.close();process.exit(0);});
