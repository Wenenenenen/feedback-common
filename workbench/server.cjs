const fs=require('node:fs');
if(process.argv[2]==='build'){fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html');return}
const s=require('node:http').createServer((q,r)=>{if(q.url==='/notes'){r.setHeader('Content-Type','application/json');return setTimeout(()=>r.end(JSON.stringify(Array.from({length:4},(_,i)=>'补记 '+(i+1)+'　复检水尺'))),650)}r.setHeader('Content-Type','text/html; charset=utf-8');r.end(fs.readFileSync('dist/index.html'))});
if(require.main===module)s.listen(Number(process.env.PORT||4173),'0.0.0.0');module.exports=s;
