const fs=require('node:fs'),api=require('node:http');
const mime={'html':'text/html;charset=utf-8','js':'text/javascript','css':'text/css'};
const file=__dirname+'/dist/index.html';
if(process.argv[2]==='build'){
fs.mkdirSync(__dirname+'/dist',{recursive:true});
fs.copyFileSync(__dirname+'/index.html',file);
}else{

const server=api.createServer((req,res)=>{
const q=new URL(req.url,'http://localhost');
if(q.pathname.startsWith('/wave/')){const r=q.pathname.endsWith('B')?10000:0,m=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range||'');const a=m?+m[1]:0,z=m?+m[2]:8191;if(z>=8192||a>z){res.writeHead(416).end();return}const b=Buffer.alloc(8192);for(let i=0;i<4096;i++)b.writeInt16LE(r+i,i*2);res.writeHead(m?206:200,{'Content-Range':'bytes '+a+'-'+z+'/8192','Cache-Control':'no-store'});setTimeout(()=>res.end(b.subarray(a,z+1)),a===0?260:20);return}
res.writeHead(200,{'Content-Type':mime.html,'Cache-Control':'no-store'}).end(fs.readFileSync(file));
});
module.exports=server;
if(require.main===module)server.listen(+(process.env.PORT||4173),'127.0.0.1');
}
