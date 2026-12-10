import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync('dist/data',{recursive:true});
for(const f of ['index.html','app.js']) fs.copyFileSync('src/'+f,'dist/'+f);
const rows=(n,fn)=>Array.from({length:n},(_,j)=>fn(j+1));
const write=(key,value)=>fs.writeFileSync(path.join('dist/data',String(key)+(String(key).includes('.')?'':'.json')),Buffer.isBuffer(value)||typeof value==='string'?value:JSON.stringify(value));
const max=32;
write('worker.js',"onmessage=e=>{let a=e.data.rows[e.data.index]||e.data.rows[0],s=[...a].sort((x,y)=>x-y);postMessage({med:s[s.length>>1],peak:a.indexOf(Math.max(...a))+1})}");
