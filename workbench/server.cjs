const fs=require('node:fs');
if(process.argv[2]==='build'){fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html');return}
let active=0,peak=0;
const s=require('node:http').createServer((q,r)=>{if(q.url.startsWith('/events')){active++;peak=Math.max(peak,active);r.writeHead(200,{'Content-Type':'text/event-stream'});let n=0;const tick=()=>r.write('id: '+(++n)+'\ndata: 第 '+n+' 拍\n\n');tick();const t=setInterval(tick,160);r.on('close',()=>{clearInterval(t);active--});return}if(q.url==='/counts')return r.end(active+','+peak);r.setHeader('Content-Type','text/html; charset=utf-8');r.end(fs.readFileSync('dist/index.html'))});
if(require.main===module)s.listen(Number(process.env.PORT||4173),'0.0.0.0');module.exports=s;
