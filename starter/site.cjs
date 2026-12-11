const f=require('node:fs');
if(process.argv[2]==='build'){f.mkdirSync('dist',{recursive:true});f.copyFileSync('index.html','dist/index.html');return}
module.exports=(port)=>{const saved={};return require('node:http').createServer((q,r)=>{if(q.url.startsWith('/name?')){const term=decodeURIComponent(q.url.slice(6));const id={'银杏':'GY-17','银叶菊':'SY-28','榆树':'YS-14','银杏叶':'GY-31'}[term];setTimeout(()=>r.end(JSON.stringify({text:id?term+' '+id:'无结果 '+term})),/^[a-z]/i.test(term)?350:30);return}
r.setHeader('Content-Type','text/html; charset=utf-8');r.end(f.readFileSync('dist/index.html'))}).listen(port,'127.0.0.1')};
if(require.main===module)module.exports(Number(process.env.PORT??4173));
