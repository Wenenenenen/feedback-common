import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync('dist/data',{recursive:true});
for(const f of ['index.html','app.js']) fs.copyFileSync('src/'+f,'dist/'+f);
const rows=(n,fn)=>Array.from({length:n},(_,j)=>fn(j+1));
const write=(key,value)=>fs.writeFileSync(path.join('dist/data',String(key)+(String(key).includes('.')?'':'.json')),Buffer.isBuffer(value)||typeof value==='string'?value:JSON.stringify(value));
const max=48;
for(let i=1;i<=max;i++)for(const side of ['左','右'])write(i+side,{页号:i*2-(side==='左'?1:0),版记:side+'版 '+i+'-'+(i*37%101)});
