import fs from 'node:fs';
import zlib from 'node:zlib';
import { decodeCase, runTrap, scanWorstGaps, compositeRGBA } from '../src/engine.js';

function writePNG(path, rgba, W, H) {
  const raw = Buffer.alloc((W*3+0)*H);
  // RGB only
  const rows = [];
  for (let y=0;y<H;y++){
    const row = Buffer.alloc(W*3);
    for (let x=0;x<W;x++){
      const i=(y*W+x)*4;
      row[x*3]=rgba[i]; row[x*3+1]=rgba[i+1]; row[x*3+2]=rgba[i+2];
    }
    rows.push(row);
  }
  const scanlines = Buffer.concat(rows.map(r=>Buffer.concat([Buffer.from([0]),r])));
  function chunk(type,data){
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const t = Buffer.from(type);
    const crcBuf = Buffer.alloc(4);
    // implement CRC32
    let c=0xffffffff;
    const buf = Buffer.concat([t,data]);
    for(const b of buf){ c ^= b; for(let k=0;k<8;k++) c = (c>>>1) ^ (0xEDB88320 & -(c&1)); }
    crcBuf.writeUInt32BE((c^0xffffffff)>>>0);
    return Buffer.concat([len,t,data,crcBuf]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W,0); ihdr.writeUInt32BE(H,4); ihdr[8]=8; ihdr[9]=2; ihdr[10]=0; ihdr[11]=0; ihdr[12]=0;
  const png = Buffer.concat([
    Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),
    chunk('IHDR',ihdr),
    chunk('IDAT',zlib.deflateSync(scanlines)),
    chunk('IEND',Buffer.alloc(0)),
  ]);
  fs.writeFileSync(path,png);
}

const file = process.argv[2];
const raw = JSON.parse(fs.readFileSync(file,'utf8'));
const model = decodeCase(raw);
const res = runTrap(model);
writePNG(process.argv[3], compositeRGBA(res.origPlates,res.width,res.height,{inks:model.inks}), res.width, res.height);
writePNG(process.argv[4], compositeRGBA(res.outPlates,res.width,res.height,{inks:model.inks}), res.width, res.height);
// delta viz: tint magenta->green overlay
const dv = new Uint8ClampedArray(res.width*res.height*4);
for(let i=0;i<res.width*res.height;i++){
  let t=0; for(let c=0;c<res.inks.length;c++) t+=res.trapPlates[c][i];
  const base = compositeRGBA(res.outPlates,res.width,res.height,{inks:model.inks});
  const o=i*4;
  if(t>0){ dv[o]=Math.max(0,base[o]-60); dv[o+1]=255; dv[o+2]=base[o+2]; dv[o+3]=255; }
  else { dv[o]=base[o]*0.9+20; dv[o+1]=base[o+1]*0.9+20; dv[o+2]=base[o+2]*0.9+25; dv[o+3]=255; }
}
writePNG(process.argv[5], dv, res.width, res.height);
console.log('regions',res.numRegions,'trapped',res.trappedPixelCount,'gaps',scanWorstGaps(res).gapPixelCount);
