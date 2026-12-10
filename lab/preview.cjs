const {createServer}=require('node:http'),{readFileSync}=require('node:fs');
let feedConnections=0;
const server=createServer((q,r)=>{
const p=new URL(q.url,'http://localhost').pathname;
const send=(body,type='text/html; charset=utf-8',code=200)=>{r.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});r.end(body)};
if(p==='/connections')return send(JSON.stringify({connections:feedConnections}),'application/json');
if(p==='/feed'){
r.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
// 渲染进程崩溃时浏览器不会立即发 FIN，socket 会半开数秒到数小时（取决于系统默认值）。
// 开启主动 keepalive 探测，让内核及时发现死对端并触发 close，避免连接计数与资源泄漏。
const sock=r.socket;
if(typeof sock.setKeepAlive==='function'){
// 渲染进程崩溃时浏览器不会立即发 FIN，socket 会半开；开启主动探测让内核及时回收死对端。
// 各参数为秒级下限，实际探测粒度受内核 tcp_keepalive_* 限制。
sock.setKeepAlive(true,2000);
try{sock.setKeepAliveInterval?.(1000);sock.setKeepAliveProbes?.(3)}catch{/* 旧版本 Node 不支持每套接字参数 */}
}
feedConnections++;
const tick=()=>{globalThis.seq=(globalThis.seq??0)+1;r.write('data: '+JSON.stringify([seq,-20+seq%3])+'\n\n')};tick();const id=setInterval(tick,160);r.on('close',()=>{clearInterval(id);feedConnections--});return
}
send(readFileSync(__dirname+'/dist/index.html'));
});
module.exports=server;
if(require.main===module)server.listen(Number(process.env.PORT??4173),'127.0.0.1');
