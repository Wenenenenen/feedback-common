import {cpSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
rmSync('dist',{recursive:true,force:true});
cpSync('src','dist',{recursive:true});
const base=readFileSync('src/index.html','utf8');
for(const release of [1,2,3]){
  writeFileSync('dist/v'+release+'.html',base);
}

// 合成目录数据（保持原题数据公式不变）：
// 两个设备类 F / R，各 3600 条；第 1、2 版目录完全相同，
// 第 3 版只修订 R 类（条目末尾加「-修订」），F 类三版不变。
function groupEntries(group,release){
  return Array.from({length:3600},(_,i)=>
    group+'设备-'+(i+1)+'-段'+(10+i%90)+(release===3&&group==='R'?'-修订':''));
}
const data={
  F:{1:groupEntries('F',1),2:groupEntries('F',2),3:groupEntries('F',3)},
  R:{1:groupEntries('R',1),2:groupEntries('R',2),3:groupEntries('R',3)},
};

// 兼容旧契约：仍产出每版整份目录（页面不再整体加载，仅作静态资产保留）。
for(const release of [1,2,3]){
  writeFileSync('dist/catalog-'+release+'.js',
    'export default '+JSON.stringify({F:data.F[release],R:data.R[release]}));
}

// 增量发布的核心：按「设备类 + 内容」切分目录分片，内容相同的版本共用同一个
// URL。配合服务器对 catalog-*.js 的 immutable 缓存，旧版查过某类后，
// 新版再查同一类时：未修订的类直接命中缓存（几乎零新下载），
// 已修订的类只下载该类的新分片（约 97 KiB 正文，而非整份 174 KiB）。
const chunks=[
  ['catalog-f.js',data.F[1]],        // F 类：第 1/2/3 版正文一致，三版共用
  ['catalog-r-12.js',data.R[1]],     // R 类：第 1、2 版一致，共用
  ['catalog-r-3.js',data.R[3]],     // R 类：第 3 版修订分片
];
for(const [file,entries] of chunks){
  writeFileSync('dist/'+file,'export default '+JSON.stringify(entries));
}
