const fs=require('node:fs');
if(process.argv[2]==='build'){fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html');return}
const s=require('node:http').createServer((q,r)=>{if(q.url.endsWith('.css')){r.setHeader('Content-Type','text/css');return r.end((q.url==='/proof.css'?'.label{background:gold}':'.label{background:lightblue}')+'/*样式表*/'+Array.from({length:700},(_,i)=>'.finish-'+i+' .label{border-radius:'+i%12+'px}').join(''))}r.setHeader('Content-Type','text/html; charset=utf-8');r.end(fs.readFileSync('dist/index.html'))});
if(require.main===module)s.listen(Number(process.env.PORT||4173),'0.0.0.0');module.exports=s;
