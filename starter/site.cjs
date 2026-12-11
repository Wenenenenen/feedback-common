const f=require('node:fs');
if(process.argv[2]==='build'){f.mkdirSync('dist',{recursive:true});f.copyFileSync('index.html','dist/index.html');return}
module.exports=(port)=>{const saved={};return require('node:http').createServer((q,r)=>{if(q.url.startsWith('/brief?')){const shift=decodeURIComponent(q.url.slice(7));const lines=Array.from({length:2048},(_,i)=>String(i+1).padStart(4,'0')+' '+shift+'班 核对照明、挂牌、复位与工具编号');r.setHeader('Content-Type','application/json; charset=utf-8');r.setHeader('Cache-Control','no-store');setTimeout(()=>r.end(JSON.stringify({shift,lines})),shift==='东'?300:20);return}
r.setHeader('Content-Type','text/html; charset=utf-8');r.end(f.readFileSync('dist/index.html'))}).listen(port,'127.0.0.1')};
if(require.main===module)module.exports(Number(process.env.PORT??4173));
