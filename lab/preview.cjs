const {createServer}=require('node:http'),{readFileSync}=require('node:fs');
const server=createServer((q,r)=>{
const p=new URL(q.url,'http://localhost').pathname;
const send=(body,type='text/html; charset=utf-8',code=200)=>{r.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});r.end(body)};
const k=/^\/reading\/(\d+)\/(level|salt|note)$/.exec(p);if(k)return setTimeout(()=>{const [,n,t]=k;globalThis.failed??=false;if(n==='4'&&t==='salt'&&!failed){globalThis.failed=true;return send('盐度暂不可用','text/plain',503)}send(n+'号 '+t+' '+(Number(n)*7+(t==='salt'?2:1)),'text/plain')},k[1]==='2'?520:280);
send(readFileSync(__dirname+'/dist/index.html'));
});
module.exports=server;
if(require.main===module)server.listen(Number(process.env.PORT??4173),'127.0.0.1');
