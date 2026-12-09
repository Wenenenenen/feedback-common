import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync('dist/data',{recursive:true});
for(const f of ['index.html','app.js']) fs.copyFileSync('src/'+f,'dist/'+f);
const rows=(n,fn)=>Array.from({length:n},(_,j)=>fn(j+1));
const write=(key,value)=>fs.writeFileSync(path.join('dist/data',String(key)+(String(key).includes('.')?'':'.json')),Buffer.isBuffer(value)||typeof value==='string'?value:JSON.stringify(value));
const max=48;
for(let i=1;i<=max;i++){let pcm=Buffer.alloc(8192);for(let j=0;j<4096;j++)pcm.writeInt16LE(Math.round(Math.sin(j*(0.1+i/300))*((Math.floor(j/128)+i)%32+1)*750),j*2);write(i+'.bin',pcm)}
