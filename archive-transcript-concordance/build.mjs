import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync('dist/data',{recursive:true});
for(const f of ['index.html','app.js']) fs.copyFileSync('src/'+f,'dist/'+f);
const rows=(n,fn)=>Array.from({length:n},(_,j)=>fn(j+1));
const write=(key,value)=>fs.writeFileSync(path.join('dist/data',String(key)+(String(key).includes('.')?'':'.json')),Buffer.isBuffer(value)||typeof value==='string'?value:JSON.stringify(value));
const max=24;
for(let i=1;i<=max;i++)write(i,rows(8,j=>'卷'+i+' 段'+j+' '+['渡口','旧桥','石阶'][(i+j)%3]+(i===max?' 尾声':'')));
