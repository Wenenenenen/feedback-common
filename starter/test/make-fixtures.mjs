// 生成 BLR1 测试固件。所有文件由本脚本构造，放在 test/fixtures 下。
import {mkdirSync, writeFileSync} from 'node:fs'
import {resolve, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'

const here=dirname(fileURLToPath(import.meta.url))
const out=resolve(here,'fixtures')
mkdirSync(out,{recursive:true})

function u32(n){const b=Buffer.alloc(4);b.writeUInt32LE(n>>>0,0);return b}
function header(serial,start,count){
  return Buffer.concat([Buffer.from('BLR1','ascii'),u32(serial),u32(start),u32(count)])
}
// 条目：条号 u32、有符号温度 i32、保留位 u32 x2
function entry(no,temp){
  const b=Buffer.alloc(16)
  b.writeUInt32LE(no>>>0,0)
  b.writeInt32LE(temp|0,4)
  return b
}
function validVolume({serial,count,paddingBytes,temps}){
  const start=16+paddingBytes
  const total=start+count*16
  const buf=Buffer.alloc(total,0)
  header(serial,start,count).copy(buf,0)
  for(let i=0;i<count;i++)entry(i+1,temps[i]??(i*7-20)).copy(buf,start+i*16)
  return buf
}
function save(name,buf){writeFileSync(resolve(out,name),buf);console.log(name,buf.length)}

// 1. 最坏情况：64 MiB、32 条，温度覆盖负数/零/正数/极值
const temps=[]
for(let i=0;i<32;i++)temps.push([-21,-1,0,1,2147483647,-2147483648,42,-55,1000000,-1000000][i%10])
save('valid-64m-32.bin',validVolume({serial:777,count:32,paddingBytes:64*1024*1024-16-32*16,temps}))

// 2. 最小合法卷：16 头 + 1 条目 = 32 字节，记录区为空
save('valid-min-1.bin',validVolume({serial:1,count:1,paddingBytes:0,temps:[-32768]}))

// 3. 同名义卷 A/B：同名、不同卷号、不同条数、不同温度，验证不串档
save('same-a.bin',validVolume({serial:1001,count:2,paddingBytes:64,temps:[-5,99]}))
save('same-b.bin',validVolume({serial:2002,count:3,paddingBytes:128,temps:[-77,0,12345]}))

// 4. 非法 magic
{
  const buf=validVolume({serial:9,count:1,paddingBytes:0,temps:[1]})
  buf.write('XXXX',0,'ascii')
  save('bad-magic.bin',buf)
}
// 5. 条数 0
save('bad-count0.bin',( ()=>{
  const start=16,buf=Buffer.alloc(start+16,0)
  header(5,start,0).copy(buf,0);entry(1,3).copy(buf,start);return buf
})())
// 6. 条数 33（超 32 上限）
save('bad-count33.bin',( ()=>{
  const start=16,buf=Buffer.alloc(start+16,0)
  header(5,start,33).copy(buf,0);entry(1,3).copy(buf,start);return buf
})())
// 7. 表尾未贴 EOF：表后多 4 字节
{
  const buf=validVolume({serial:8,count:1,paddingBytes:0,temps:[3]})
  save('bad-trailing.bin',Buffer.concat([buf,Buffer.from([9,9,9,9])]))
}
// 8. 表偏移越界：偏移指向文件末尾之后
{
  const buf=Buffer.alloc(48,0)
  header(6,64,1).copy(buf,0)
  save('bad-offset-oob.bin',buf)
}
// 9. 表偏移指向头部内部（start < 16）
{
  const buf=Buffer.alloc(32,0)
  header(6,8,1).copy(buf,0)
  save('bad-offset-header.bin',buf)
}
// 10. 声明条数 2，但文件只放得下 1 条
{
  const buf=Buffer.alloc(16+16,0)
  header(6,16,2).copy(buf,0);entry(1,3).copy(buf,16)
  save('bad-table-truncated.bin',buf)
}
// 11. 短于头部
save('bad-short.bin',Buffer.from('BLR1','ascii'))
// 12. 超过 64 MiB
{
  const buf=validVolume({serial:3,count:1,paddingBytes:64*1024*1024-16+4,temps:[1]})
  save('bad-too-big.bin',buf)
}
