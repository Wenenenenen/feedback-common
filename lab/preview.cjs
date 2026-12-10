const {createServer}=require('node:http'),{readFileSync}=require('node:fs');
const server=createServer((q,r)=>{
const p=new URL(q.url,'http://localhost').pathname;
const send=(body,type='text/html; charset=utf-8',code=200)=>{r.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});r.end(body)};
const m=/^\/label\/(\d+)$/.exec(p);if(m)return send('<meta charset=utf-8><h2>箱签 '+m[1]+'</h2><label>收件备注 <input value="待核"></label>');
send(readFileSync(__dirname+'/dist/index.html'));
});
module.exports=server;
if(require.main===module)server.listen(Number(process.env.PORT??4173),'127.0.0.1');
