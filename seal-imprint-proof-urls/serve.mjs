import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const root=path.resolve('dist');
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json','.svg':'image/svg+xml','.css':'text/css','.bin':'application/octet-stream'};
const server=http.createServer((req,res)=>{
  try{
    const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
    const file=path.resolve(root,'.'+(pathname==='/'?'/index.html':pathname));
    if(!file.startsWith(root+path.sep)||!fs.statSync(file).isFile())throw Error();
    const size=fs.statSync(file).size;
    const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range||'');
    const a=range?Number(range[1]):0,b=range?Math.min(Number(range[2]),size-1):size-1;
    if(range&&(a>b||a>=size)){res.writeHead(416);res.end();return}
    res.writeHead(range?206:200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':'no-cache','Accept-Ranges':'bytes','Content-Length':b-a+1,...(range?{'Content-Range':'bytes '+a+'-'+b+'/'+size}:{})});
    if(size)fs.createReadStream(file,{start:a,end:b}).pipe(res);else res.end()
  }catch{res.writeHead(404);res.end('无此资源')}
});
server.listen(Number(process.env.PORT??8080),'0.0.0.0',()=>console.log(server.address().port));

