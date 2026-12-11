const f=require('node:fs');
if(process.argv[2]==='build'){f.mkdirSync('dist',{recursive:true});f.copyFileSync('index.html','dist/index.html');return}
module.exports=(port)=>{const saved={};return require('node:http').createServer((q,r)=>{if(q.url.startsWith('/core/')){const i=Number(q.url.split('/').at(-1));const b=Buffer.alloc(54+128*64*3);b.write('BM');b.writeUInt32LE(b.length,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);b.writeInt32LE(128,18);b.writeInt32LE(64,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);for(let p=54;p<b.length;p+=3){b[p]=i*17;b[p+1]=90;b[p+2]=200-i*8}r.setHeader('Content-Type','image/bmp');r.end(b);return}
r.setHeader('Content-Type','text/html; charset=utf-8');r.end(f.readFileSync('dist/index.html'))}).listen(port,'127.0.0.1')};
if(require.main===module)module.exports(Number(process.env.PORT??4173));
