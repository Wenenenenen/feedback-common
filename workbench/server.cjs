const fs=require('node:fs');
if(process.argv[2]==='build'){fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html');return}
// 概览只给校色台巴掌大的位置用，源图必须按缩略图尺寸解码：360×360=129600，
// 覆盖 180 CSS 像素在 DPR 2 下的显示宽度，并留出预算余量；细纹仍返回
// 1280×1280 的完整原图。两档用同一图案公式按各自尺寸生成，方向和纹样一致。
const FULL=1280, THUMB=360;
const s=require('node:http').createServer((q,r)=>{
  if(q.url.startsWith('/flag/')){
    const [,,n,z]=q.url.split('/');
    const thumb=z==='0';
    const w=thumb?THUMB:FULL,k=w*w*3,b=Buffer.alloc(54+k);
    const step=n==='1'?1:3;
    for(let y=0;y<w;y++)for(let x=0;x<w;x++){
      const j=54+(y*w+x)*3;
      const a=(x+y*step)%w<w/2;
      b[j]=a?40+y%17:210;
      b[j+1]=a?84:226;
      b[j+2]=a?183:240;
    }
    b.write('BM');b.writeUInt32LE(b.length,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);
    b.writeUInt32LE(w,18);b.writeUInt32LE(w,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);
    r.setHeader('Content-Type','image/bmp');
    r.setHeader('Cache-Control','public, max-age=120');
    return setTimeout(()=>r.end(b),n==='1'?100:5);
  }
  r.setHeader('Content-Type','text/html; charset=utf-8');
  r.end(fs.readFileSync('dist/index.html'));
});
if(require.main===module)s.listen(Number(process.env.PORT||4173),'0.0.0.0');
module.exports=s;
