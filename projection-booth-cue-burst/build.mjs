import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync('dist/data',{recursive:true});
for(const f of ['index.html','app.js']) fs.copyFileSync('src/'+f,'dist/'+f);
const rows=(n,fn)=>Array.from({length:n},(_,j)=>fn(j+1));
const write=(key,value)=>fs.writeFileSync(path.join('dist/data',String(key)+(String(key).includes('.')?'':'.json')),Buffer.isBuffer(value)||typeof value==='string'?value:JSON.stringify(value));
const max=72;
for(let i=1;i<=max;i++)for(const l of ['底','字'])write(l+i,{片号:l+i,亮度:(i*(l==='底'?7:3))%101});
