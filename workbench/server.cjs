const fs=require('node:fs');
if(process.argv[2]==='build'){fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html');return}
const s=require('node:http').createServer((q,r)=>{if(/^\/(adult|group)\.js$/.test(q.url)){r.setHeader('Content-Type','text/javascript');return r.end('export const rate='+(q.url==='/adult.js'?18:14)+';export const matrix="'+Array.from({length:4096},(_,i)=>String(i*(q.url==='/adult.js'?17:13)+101).padStart(12,'0')).join('')+'";')}r.setHeader('Content-Type','text/html; charset=utf-8');r.end(fs.readFileSync('dist/index.html'))});
if(require.main===module)s.listen(Number(process.env.PORT||4173),'0.0.0.0');module.exports=s;
