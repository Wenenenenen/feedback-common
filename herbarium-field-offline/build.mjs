import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync('dist/data',{recursive:true});
for(const f of ['index.html','app.js','sw.js']) fs.copyFileSync('src/'+f,'dist/'+f);
const rows=(n,fn)=>Array.from({length:n},(_,j)=>fn(j+1));
const write=(key,value)=>fs.writeFileSync(path.join('dist/data',String(key)+(String(key).includes('.')?'':'.json')),Buffer.isBuffer(value)||typeof value==='string'?value:JSON.stringify(value));
const max=48;
for(let i=1;i<=max;i++)write(i,{夹号:i,采集地:['河谷','丘岗','林缘'][i%3]+i,叶序:rows(8,j=>i+'-'+j)});
