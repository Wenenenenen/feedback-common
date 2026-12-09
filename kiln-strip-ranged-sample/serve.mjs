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
    // 支持 bytes=A-B（闭区间）与 bytes=A-（开放结尾，到文件末尾）；多区间按单区间处理。
    const rangeHeader=req.headers.range||'';
    const m=/^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    let a=0,b=size-1,range=false,badRange=false;
    if(m && (m[1]!=='' || m[2]!=='')){
      range=true;
      if(m[1]===''){ // bytes=-N：最后 N 字节
        const suffix=Number(m[2]);
        if(!Number.isFinite(suffix)||suffix<=0){badRange=true;a=0;b=size-1;}
        else{a=Math.max(0,size-suffix);b=size-1;}
      }else{
        a=Number(m[1]);
        b=m[2]===''?size-1:Math.min(Number(m[2]),size-1);
      }
      if(!badRange&&(a>b||a>=size))badRange=true;
    }
    if(badRange){res.writeHead(416,{'Content-Range':'bytes */'+size});res.end();return}
    res.writeHead(range?206:200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':'no-cache','Accept-Ranges':'bytes','Content-Length':b-a+1,...(range?{'Content-Range':'bytes '+a+'-'+b+'/'+size}:{})});
    if(size)fs.createReadStream(file,{start:a,end:b}).pipe(res);else res.end()
  }catch{res.writeHead(404);res.end('无此资源')}
});
server.listen(Number(process.env.PORT??8080),'0.0.0.0',()=>console.log(server.address().port));

