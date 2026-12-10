const {createServer}=require('node:http'),{readFileSync}=require('node:fs');
const server=createServer((q,r)=>{
const p=new URL(q.url,'http://localhost').pathname;
const send=(body,type='text/html; charset=utf-8',code=200)=>{r.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});r.end(body)};
const m=/^\/(latin|east)\.js$/.exec(p);
if(m){const east=m[1]==='east',n=east?8192:256;const list=Array.from({length:n},(_,i)=>east?String.fromCodePoint(0x4e00+i):String.fromCharCode(65+i%26)+i);return setTimeout(()=>send('export default '+JSON.stringify(list),'text/javascript'),east?320:0)}
send(readFileSync(__dirname+'/dist/index.html'));
});
module.exports=server;
if(require.main===module)server.listen(Number(process.env.PORT??4173),'127.0.0.1');
