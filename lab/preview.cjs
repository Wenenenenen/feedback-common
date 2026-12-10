const {createServer}=require('node:http'),{readFileSync}=require('node:fs');
const server=createServer((q,r)=>{
const p=new URL(q.url,'http://localhost').pathname;
const send=(body,type='text/html; charset=utf-8',code=200)=>{r.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});r.end(body)};
if(p==='/current'){globalThis.edition??=1;if(q.method==='POST')globalThis.edition=2;return send(String(globalThis.edition),'text/plain')}
const k=/^\/edition\/(\d+).js$/.exec(p);if(k){const n=+k[1];return n>=1&&n<=(globalThis.edition??1)?send('export default '+n,'text/javascript'):send('版本不存在','text/plain',404)}
send(readFileSync(__dirname+'/dist/index.html'));
});
module.exports=server;
if(require.main===module)server.listen(Number(process.env.PORT??4173),'127.0.0.1');
