const f=require('node:fs');
if(process.argv[2]==='build'){f.mkdirSync('dist',{recursive:true});f.copyFileSync('index.html','dist/index.html');return}
module.exports=(port)=>{const saved={};return require('node:http').createServer((q,r)=>{if(q.url==='/worker.js'){r.setHeader('Content-Type','text/javascript');r.end('onmessage=e=>{const k=e.data;let s=k.charCodeAt(0);for(let i=0;i<65536;i++)s+=(i+k.charCodeAt(0))%1024;setTimeout(()=>postMessage(k+" "+s),k==="A"?340:30)}');return}
r.setHeader('Content-Type','text/html; charset=utf-8');r.end(f.readFileSync('dist/index.html'))}).listen(port,'127.0.0.1')};
if(require.main===module)module.exports(Number(process.env.PORT??4173));
