const f=require('node:fs');
if(process.argv[2]==='build'){f.mkdirSync('dist',{recursive:true});f.copyFileSync('index.html','dist/index.html');return}
module.exports=(port)=>{const saved={};return require('node:http').createServer((q,r)=>{const k=q.url.at(-1);if(q.url.startsWith('/save?')){let text='';q.setEncoding('utf8');q.on('data',b=>text+=b);q.on('end',()=>setTimeout(()=>{saved[k]=text;r.end('ok')},text.length===1?450:20));return}if(q.url.startsWith('/saved?')){r.end(saved[k]??'');return}
r.setHeader('Content-Type','text/html; charset=utf-8');r.end(f.readFileSync('dist/index.html'))}).listen(port,'127.0.0.1')};
if(require.main===module)module.exports(Number(process.env.PORT??4173));
