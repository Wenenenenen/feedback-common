const fs=require('node:fs');
if(process.argv[2]==='build'){fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html');return}
const s=require('node:http').createServer((q,r)=>{if(q.url.startsWith('/lot/')){const n=q.url.at(-1);r.writeHead(200,{'Content-Type':'application/x-ndjson'});const rows=Array.from({length:64},(_,i)=>JSON.stringify([n+'-'+(i+1),(n==='1'?'北槽 ':'南槽 ')+(i+1)])+'\n');r.write(rows.slice(0,8).join('')+rows[8].slice(0,5));return setTimeout(()=>r.end(rows[8].slice(5)+rows.slice(9).join('')),n==='1'?900:600)}r.setHeader('Content-Type','text/html; charset=utf-8');r.end(fs.readFileSync('dist/index.html'))});
if(require.main===module)s.listen(Number(process.env.PORT||4173),'0.0.0.0');module.exports=s;
