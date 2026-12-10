const {createServer}=require('node:http'),{readFileSync}=require('node:fs');
const server=createServer((q,r)=>{
const p=new URL(q.url,'http://localhost').pathname;
const send=(body,type='text/html; charset=utf-8',code=200)=>{r.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});r.end(body)};
if(p==='/feed'){
r.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
const tick=()=>{globalThis.seq=(globalThis.seq??0)+1;r.write('data: '+JSON.stringify([seq,-20+seq%3])+'\n\n')};tick();const id=setInterval(tick,160);r.on('close',()=>clearInterval(id));return
}
send(readFileSync(__dirname+'/dist/index.html'));
});
module.exports=server;
if(require.main===module)server.listen(Number(process.env.PORT??4173),'127.0.0.1');
