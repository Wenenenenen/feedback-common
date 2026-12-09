import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync('dist/data',{recursive:true});
for(const f of ['index.html','app.js']) fs.copyFileSync('src/'+f,'dist/'+f);
const rows=(n,fn)=>Array.from({length:n},(_,j)=>fn(j+1));
const write=(key,value)=>fs.writeFileSync(path.join('dist/data',String(key)+(String(key).includes('.')?'':'.json')),Buffer.isBuffer(value)||typeof value==='string'?value:JSON.stringify(value));
const max=40;
// 板号索引：板 -> 命中位置列表（仅拍摄日与条号，不含任何日表正文）
const boardIndex={};
for(let i=1;i<=max;i++){
  const day=rows(6,j=>({日:i,板:j===2?(i%2?'山门':'河岸'):'合场',条:j}));
  write(i,day);
  for(const r of day)(boardIndex[r.板]??=[]).push({d:i,t:r.条});
}
write('board-index',boardIndex);
