import {cpSync,rmSync,writeFileSync} from 'node:fs';
rmSync('dist',{recursive:true,force:true});
cpSync('src','dist',{recursive:true});
const index=Array.from({length:4500},(_,i)=>'管廊 '+(1+i%39)+' 区 · 第 '+(i+1)+' 号铭牌');
writeFileSync('dist/register.js','export default '+JSON.stringify(index));
