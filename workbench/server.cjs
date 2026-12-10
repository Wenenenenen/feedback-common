const fs=require('node:fs');
if(process.argv[2]==='build'){fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html');return}
let hits=0;
const s=require('node:http').createServer((q,r)=>{if(q.url==='/hits')return r.end(String(hits));if(q.url==='/board'||q.url==='/')hits++;r.setHeader('Cache-Control','no-store');r.setHeader('Content-Type','text/html; charset=utf-8');r.end(fs.readFileSync('dist/index.html'))});
if(require.main===module)s.listen(Number(process.env.PORT||4173),'0.0.0.0');module.exports=s;
