const {createServer}=require('node:http'),{readFileSync}=require('node:fs');
const server=createServer((q,r)=>{
const p=new URL(q.url,'http://localhost').pathname;
const send=(body,type='text/html; charset=utf-8',code=200)=>{r.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});r.end(body)};
const m=/^\/plan\/(\d+)\/(\d+)\.svg$/.exec(p);
if(m){const [,i,w]=m,n=w==='400'?120:1320;const lines=Array.from({length:n},(_,k)=>{const x=(k*61)%400,y=(k*17)%200;return '<path d="M'+x+' '+y+'l3 2" stroke="#91b8d2"/>'}).join('');return send('<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+(+w/2)+'" viewBox="0 0 400 200"><rect width="400" height="200" fill="#d7ebfa"/>'+lines+'<path d="M40 120H360M150 30V160" stroke="navy" stroke-width="4"/><text x="180" y="90" font-size="32">'+i+'</text></svg>','image/svg+xml')}
send(readFileSync(__dirname+'/dist/index.html'));
});
module.exports=server;
if(require.main===module)server.listen(Number(process.env.PORT??4173),'127.0.0.1');
