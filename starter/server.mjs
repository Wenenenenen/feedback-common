import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
async function serve(req,res){
  const u=new URL(req.url,'http://localhost');
  if(/^\/register-(slow|retry)\.js$/.test(u.pathname)){
    if(u.pathname.includes('retry')&&u.searchParams.get('attempt')==='1'){
      res.writeHead(503,{'Cache-Control':'no-store'}).end('暂不可用');
      return;
    }
    const body=await readFile(new URL('./dist/register.js',import.meta.url));
    const timer=setTimeout(()=>res.writeHead(200,{'Content-Type':'text/javascript','Cache-Control':'no-store','Content-Length':body.length}).end(body),950);
    res.on('close',()=>clearTimeout(timer));
    return;
  }
  const name=u.pathname==='/'?'index.html':u.pathname.slice(1);
  if(!/^[a-z0-9.-]+\.(html|js)$/.test(name)){res.writeHead(404).end();return}
  try {
    const body=await readFile(new URL('./dist/'+name,import.meta.url));
    res.writeHead(200,{'Content-Type':name.endsWith('.js')?'text/javascript':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Length':body.length}).end(body);
  } catch {res.writeHead(404).end()}
}
export const server=createServer((req,res)=>{serve(req,res).catch(()=>res.writeHead(500).end())});
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){
  server.listen(Number(process.env.PORT||4173),'127.0.0.1',()=>console.log('http://localhost:'+server.address().port));
}
