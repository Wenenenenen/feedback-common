const f=require('node:fs');
if(process.argv[2]==='build'){f.mkdirSync('dist',{recursive:true});f.copyFileSync('index.html','dist/index.html');return}
module.exports=(port)=>{const saved={};return require('node:http').createServer((q,r)=>{if(q.url.startsWith('/door/')){const i=q.url.split('/').at(-1);setTimeout(()=>r.end('通道 '+i+' 步行通行'),i==='1'?650:60);return}
r.setHeader('Content-Type','text/html; charset=utf-8');r.end(f.readFileSync('dist/index.html'))}).listen(port,'127.0.0.1')};
if(require.main===module)module.exports(Number(process.env.PORT??4173));
