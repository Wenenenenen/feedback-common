const fs=require('node:fs');
if(process.argv[2]==='build'){fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html');return}
const rev={A:1,B:1};
const s=require('node:http').createServer((q,r)=>{if(q.url.startsWith('/publish/')&&q.method==='POST'){const k=q.url.at(-1);rev[k]++;r.statusCode=204;return r.end()}if(q.url.startsWith('/board/')){const k=q.url.at(-1),tag='"'+k+'-'+rev[k]+'"';r.setHeader('ETag',tag);r.setHeader('Cache-Control','no-cache');if(q.headers['if-none-match']===tag){r.statusCode=304;return r.end()}return setTimeout(()=>r.end((k+' 版 '+rev[k]).padEnd(32766,'.')),k==='A'?75:0)}r.setHeader('Content-Type','text/html; charset=utf-8');r.end(fs.readFileSync('dist/index.html'))});
if(require.main===module)s.listen(Number(process.env.PORT||4173),'0.0.0.0');module.exports=s;
