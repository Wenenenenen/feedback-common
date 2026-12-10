import {cpSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
rmSync('dist',{recursive:true,force:true});
cpSync('src','dist',{recursive:true});
const base=readFileSync('src/index.html','utf8');
for(const release of [1,2,3]){
  writeFileSync('dist/v'+release+'.html',base);
  const catalog={};
  for(const group of ['F','R']) catalog[group]=Array.from({length:3600},(_,i)=>group+'设备-'+(i+1)+'-段'+(10+i%90)+(release===3&&group==='R'?'-修订':''));
  writeFileSync('dist/catalog-'+release+'.js','export default '+JSON.stringify(catalog));
}
