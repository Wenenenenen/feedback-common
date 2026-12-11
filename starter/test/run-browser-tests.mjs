// 浏览器端验证：结构校验、有符号温度、竞态隔离、同名不串档、读取字节预算。
import {spawn} from 'node:child_process'
import {cpSync, rmSync} from 'node:fs'
import {resolve, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'

// 优先用本地依赖，找不到时回退到 nvm 全局安装的 Playwright
const require=createRequire(import.meta.url)
let chromium
try{
  ;({chromium}=require('playwright'))
}catch{
  const globalRoot=resolve(dirname(process.execPath),'..','lib','node_modules')
  ;({chromium}=require(globalRoot+'/playwright'))
}
const here=dirname(fileURLToPath(import.meta.url))
const root=resolve(here,'..')
const PORT=4199, BASE=`http://127.0.0.1:${PORT}`
let passed=0
const failures=[]
function check(name,cond,detail=''){
  if(cond){passed++;console.log('  ✓',name)}
  else{failures.push(name+' '+detail);console.log('  ✗',name,detail)}
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

// 构建并把固件放进 dist，由同源静态服务提供
rmSync(resolve(root,'dist'),{recursive:true,force:true})
cpSync(resolve(root,'src'),resolve(root,'dist'),{recursive:true})
cpSync(resolve(here,'fixtures'),resolve(root,'dist/fixtures'),{recursive:true})

const server=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,PORT:String(PORT)}})
try{
  for(let i=0;i<50;i++){
    try{const r=await fetch(BASE+'/index.html');if(r.ok)break}catch{}
    await sleep(100)
  }
  const browser=await chromium.launch()
  const context=await browser.newContext()
  // 插桩：记录每次 Blob/File 的读取区间，区分切片读与整卷读
  await context.addInitScript(()=>{
    window.__reads=[]
    const origins=new WeakMap()
    const slice=Blob.prototype.slice
    Blob.prototype.slice=function(start,end,type){
      const cut=slice.call(this,start,end,type)
      origins.set(cut,{name:this.name||'(blob)',fileSize:this.size,start:start??0,end:end??this.size,len:cut.size})
      return cut
    }
    const arrayBuffer=Blob.prototype.arrayBuffer
    Blob.prototype.arrayBuffer=function(){
      const o=origins.get(this)
      window.__reads.push(o?{...o}:{name:this.name||'(blob)',fileSize:this.size,start:0,end:this.size,len:this.size,full:true})
      return arrayBuffer.call(this)
    }
  })
  const page=await context.newPage()
  page.on('pageerror',e=>failures.push('页面异常: '+e.message))
  await page.goto(BASE+'/index.html')

  const text=id=>page.$eval('#'+id,el=>el.textContent)
  const resetReads=()=>page.evaluate(()=>{window.__reads.length=0})
  const getReads=()=>page.evaluate(()=>window.__reads)
  // 在页面内取固件、构造 File 并走应用自己的 open 流程
  const openFile=(fixture,displayName=fixture)=>page.evaluate(async({fixture,displayName})=>{
    const res=await fetch('/fixtures/'+fixture)
    const file=new File([await res.arrayBuffer()],displayName)
    await window.__archiveApp.open(file)
  },{fixture,displayName})
  const totalBytes=reads=>reads.reduce((s,r)=>s+r.len,0)
  const inspect=n=>page.evaluate(n=>{
    const el=document.getElementById('index');el.value=String(n)
    document.getElementById('inspect').click()
  },n)
  const waitEntry=async want=>{
    await page.waitForFunction(want=>document.getElementById('entry').textContent===want,want,{timeout:3000})
    return text('entry')
  }

  console.log('\n[1] 最坏合法卷 64 MiB / 32 条：摘要与读取预算')
  await openFile('valid-64m-32.bin')
  check('状态就绪',(await text('state')).startsWith('就绪'))
  check('摘要显示卷号与条数',await text('summary')==='卷号 777 · 32 条',await text('summary'))
  let reads=await getReads()
  check('摘要阶段无整卷读取',reads.every(r=>!r.full))
  check('摘要阶段读取 ≤64 字节（实际 '+totalBytes(reads)+'）',totalBytes(reads)<=64)
  check('摘要阶段只读头部 16 字节',totalBytes(reads)===16&&reads.every(r=>r.len===16&&r.start===0))

  console.log('\n[2] 单条查询：有符号温度与新增读取预算')
  for(const [n,temp] of [[1,-21],[5,2147483647],[6,-2147483648],[32,-1]]){
    await resetReads()
    await inspect(n)
    const want='卷号 777 · 条 '+n+' · 温度 '+temp
    check('条 '+n+' 原始有符号温度 '+temp,await waitEntry(want)===want)
    reads=await getReads()
    check('条 '+n+' 新增读取 ≤32 字节（实际 '+totalBytes(reads)+'）',totalBytes(reads)<=32)
    check('条 '+n+' 仅 8 字节切片且无整卷读',reads.length===1&&reads[0].len===8&&!reads[0].full)
  }

  console.log('\n[3] 演示卷（页面向导按钮）')
  await resetReads()
  await page.click('#demo')
  await page.waitForFunction(()=>document.getElementById('summary').textContent.includes('32 条'),{timeout:3000})
  const sm3=await text('summary')
  check('演示卷摘要 卷号17/32条',sm3.includes('17')&&sm3.includes('32 条'),sm3)
  await inspect(1)
  check('演示卷条1温度 -21',await waitEntry('卷号 17 · 条 1 · 温度 -21')==='卷号 17 · 条 1 · 温度 -21')

  console.log('\n[4] 最小合法卷（记录区为空，32 字节）与越界条号')
  await openFile('valid-min-1.bin')
  check('最小卷摘要',await text('summary')==='卷号 1 · 1 条',await text('summary'))
  check('输入框 max 跟随条数',await page.$eval('#index',el=>el.max)==='1')
  await inspect(1)
  check('最小卷条1温度 -32768',await waitEntry('卷号 1 · 条 1 · 温度 -32768')==='卷号 1 · 条 1 · 温度 -32768')
  await inspect(2)
  const prompt=await waitEntry('条号超出当前卷范围（1 至 1）')
  check('越界条号给出提示',prompt==='条号超出当前卷范围（1 至 1）')
  check('越界后不保留旧温度',!prompt.includes('温度'))
  await inspect(99)
  check('再次越界仍是提示',await text('entry')==='条号超出当前卷范围（1 至 1）')
  await inspect(1)
  check('合法查询恢复显示温度',(await waitEntry('卷号 1 · 条 1 · 温度 -32768')).includes('温度 -32768'))

  console.log('\n[5] 非法卷：报错、清空旧结果、无残留句柄')
  const invalid=['bad-magic.bin','bad-count0.bin','bad-count33.bin','bad-trailing.bin','bad-offset-oob.bin','bad-offset-header.bin','bad-table-truncated.bin','bad-short.bin']
  for(const f of invalid){
    await openFile(f)
    const [st,sm,en]=await Promise.all([text('state'),text('summary'),text('entry')])
    check(f+' 报错',/无效|失败/.test(st),st)
    check(f+' 无旧卷摘要',sm==='')
    check(f+' 无旧卷温度',en==='')
    await inspect(1)
    check(f+' 旧句柄已清空，需重新开卷',await waitEntry('请先打开归档卷')==='请先打开归档卷')
  }

  console.log('\n[6] 超 64 MiB：拒绝且不产生读取')
  await resetReads()
  await openFile('bad-too-big.bin')
  check('超限报错',/64 MiB/.test(await text('state')))
  check('超限前零读取',(await getReads()).length===0)
  check('超限清空摘要',(await text('summary'))==='')

  console.log('\n[7] 同名文件不串档')
  await openFile('same-a.bin','同名卷.bin')
  check('同名A摘要',await text('summary')==='卷号 1001 · 2 条',await text('summary'))
  await inspect(1)
  check('同名A条1温度 -5',await waitEntry('卷号 1001 · 条 1 · 温度 -5')==='卷号 1001 · 条 1 · 温度 -5')
  await openFile('same-b.bin','同名卷.bin')
  check('同名B摘要覆盖A',await text('summary')==='卷号 2002 · 3 条',await text('summary'))
  check('切换后旧温度清空',(await text('entry'))==='')
  await inspect(1)
  check('同名B条1温度 -77（未串到A的-5）',await waitEntry('卷号 2002 · 条 1 · 温度 -77')==='卷号 2002 · 条 1 · 温度 -77')
  await inspect(3)
  check('同名B条3温度 12345',await waitEntry('卷号 2002 · 条 3 · 温度 12345')==='卷号 2002 · 条 3 · 温度 12345')

  console.log('\n[8] 竞态：旧卷延迟结果不得覆盖当前卷')
  // 连续打开两个卷，不等待前一个完成
  await page.evaluate(async()=>{
    const mk=async(f)=>new File([await (await fetch('/fixtures/'+f)).arrayBuffer()],'race.bin')
    const a=window.__archiveApp.open(await mk('same-a.bin'))
    const b=window.__archiveApp.open(await mk('same-b.bin'))
    await Promise.allSettled([a,b])
  })
  check('后打开的卷生效',await text('summary')==='卷号 2002 · 3 条',await text('summary'))
  // 先合法后非法：非法结果必须生效且清空
  await openFile('same-a.bin','race.bin')
  await page.evaluate(async()=>{
    const bad=new File([await (await fetch('/fixtures/bad-magic.bin')).arrayBuffer()],'race.bin')
    await window.__archiveApp.open(bad)
  })
  check('合法→非法：显示错误',/无效/.test(await text('state')))
  check('合法→非法：摘要清空',(await text('summary'))==='')
  // 先非法后合法：合法结果必须生效
  await page.evaluate(async()=>{
    const mk=async f=>new File([await (await fetch('/fixtures/'+f)).arrayBuffer()],'race.bin')
    const x=window.__archiveApp.open(await mk('bad-magic.bin'))
    const y=window.__archiveApp.open(await mk('same-b.bin'))
    await Promise.allSettled([x,y])
  })
  check('非法→合法：合法卷生效',await text('summary')==='卷号 2002 · 3 条',await text('summary'))

  console.log('\n[8b] 强制延迟：慢卷结果晚于快卷返回，不得覆盖')
  // 在页面上下文内构造读取可延迟的鸭子类型文件（不跨 Node 边界传递，避免方法被序列化剥掉）
  await page.evaluate(()=>{
    window.__makeDelayedFile=async(fixture,name,delayMs)=>{
      const bytes=new Uint8Array(await (await fetch('/fixtures/'+fixture)).arrayBuffer())
      return {
        name,size:bytes.length,
        slice:(s,e)=>({arrayBuffer:async()=>{
          if(delayMs>0)await new Promise(r=>setTimeout(r,delayMs))
          return bytes.slice(s,e).buffer
        }})
      }
    }
  })
  // 慢卷先开（250ms），快卷后开（0ms）；快卷先落地，慢卷回来后必须被代次守卫丢弃
  await page.evaluate(async()=>{
    window.__race=Promise.allSettled([
      window.__archiveApp.open(await window.__makeDelayedFile('same-a.bin','延迟卷A.bin',250)),
      window.__archiveApp.open(await window.__makeDelayedFile('same-b.bin','即时卷B.bin',0))
    ])
  })
  await page.waitForFunction(()=>document.getElementById('summary').textContent.includes('2002'),{timeout:5000})
  check('快卷先就绪',await text('summary')==='卷号 2002 · 3 条',await text('summary'))
  await page.evaluate(()=>window.__race)
  await sleep(350) // 越过慢卷延迟，确认它返回后没有回写
  check('慢卷返回后当前卷仍是快卷',await text('summary')==='卷号 2002 · 3 条',await text('summary'))
  check('状态未被慢卷改回 A',!(await text('state')).includes('延迟卷A'),await text('state'))

  // 单条查询的延迟：对旧卷发起查询后切到新卷，旧温度不得落界面
  await page.evaluate(async()=>window.__archiveApp.open(
    await window.__makeDelayedFile('same-a.bin','查询延迟卷A.bin',250)))
  await sleep(350)
  check('延迟卷A就绪',await text('summary')==='卷号 1001 · 2 条',await text('summary'))
  await inspect(1) // 对 A 发起查询（250ms 后才返回）
  await page.evaluate(async()=>window.__archiveApp.open(
    await window.__makeDelayedFile('same-b.bin','查询即时卷B.bin',0)))
  await page.waitForFunction(()=>document.getElementById('summary').textContent.includes('2002'),{timeout:5000})
  check('查询期间已切到快卷B',await text('summary')==='卷号 2002 · 3 条')
  await sleep(350) // 等 A 的旧温度查询返回
  check('旧卷延迟温度未覆盖（entry 仍为空）',(await text('entry'))==='',await text('entry'))

  console.log('\n[9] 全程无任何整卷 arrayBuffer 读取（64 MiB 卷）')
  await resetReads()
  await openFile('valid-64m-32.bin')
  await inspect(7)
  await waitEntry('卷号 777 · 条 7 · 温度 42')
  reads=await getReads()
  check('所有读取均为小切片',reads.every(r=>r.len<=16))
  check('最大单次读取 16 字节',Math.max(...reads.map(r=>r.len))===16)
  check('总读取 24 字节（16 头 + 8 条目）',totalBytes(reads)===24)

  await browser.close()
}finally{
  server.kill()
  rmSync(resolve(root,'dist/fixtures'),{recursive:true,force:true})
}
console.log('\n通过 '+passed+' 项；失败 '+failures.length+' 项')
if(failures.length){for(const f of failures)console.log('  FAIL:',f);process.exit(1)}
