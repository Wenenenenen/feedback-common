import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

async function serve(req,res){
  const u=new URL(req.url,'http://localhost');
  const name=u.pathname==='/'?'index.html':decodeURIComponent(u.pathname.slice(1));
  // 只允许 dist 根目录下的静态 html/js，文件名严格白名单，杜绝路径穿越。
  if(!/^[A-Za-z0-9._-]+\.(html|js)$/.test(name)||name.includes('..')){
    res.writeHead(404).end();return;
  }
  try {
    const body=await readFile(new URL('./dist/'+name,import.meta.url));
    const isJs=name.endsWith('.js');
    // 目录分片与整份目录均按内容发布、文件名稳定且跨版本共用，
    // 允许浏览器长期不可变缓存；页面与 app 脚本始终校验/不缓存，保证版本即时生效。
    const cache=name.startsWith('catalog-')
      ?'public, max-age=31536000, immutable'
      :'no-store';
    res.writeHead(200,{
      'Content-Type':isJs?'text/javascript; charset=utf-8':'text/html; charset=utf-8',
      'Cache-Control':cache,
      'X-Content-Type-Options':'nosniff',
      'Content-Length':body.length,
    }).end(body);
  } catch {
    res.writeHead(404,{'Cache-Control':'no-store'}).end();
  }
}
export const server=createServer((req,res)=>{serve(req,res).catch(()=>{
  if(!res.headersSent)res.writeHead(500).end();else res.end();
})});
const invokedPath=process.argv[1]?resolve(process.argv[1]):'';
if(import.meta.url===pathToFileURL(invokedPath).href){
  server.listen(Number(process.env.PORT||4173),'127.0.0.1',()=>console.log('http://localhost:'+server.address().port));
}
