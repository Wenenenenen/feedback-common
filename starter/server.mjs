import http from 'node:http'
import {readFile} from 'node:fs/promises'
import {resolve, extname} from 'node:path'
const home = resolve('dist')
const types = {'.html':'text/html;charset=utf-8','.js':'text/javascript;charset=utf-8','.png':'image/png','.bin':'application/octet-stream'}
const uploads = new Set()
const server = http.createServer(async (req,res) => {
  const u = new URL(req.url,'http://localhost')
  if (req.method === 'POST' && u.pathname === '/receive') {
    let bytes=0
    for await (const part of req) bytes+=part.length
    const id=u.searchParams.get('id')
    await new Promise(done=>setTimeout(done, Number(u.searchParams.get('delay'))||320))
    const fail=u.searchParams.get('fault')==='1' && !uploads.has(id)
    uploads.add(id)
    res.writeHead(fail?503:200,{'Content-Type':'application/json'}).end(JSON.stringify({id,bytes}))
    return
  }
  const p = resolve(home, '.' + u.pathname)
  if (!p.startsWith(home+'/') && p!==home) return res.writeHead(404).end()
  const file = extname(p) ? p : resolve(home,'index.html')
  try {
    const body=await readFile(file)
    const delay=Number(u.searchParams.get('wait'))||0
    if(delay) await new Promise(done=>setTimeout(done,delay))
    res.writeHead(200,{'Content-Type':types[extname(file)]||'application/octet-stream','Content-Length':body.length,'Cache-Control':'no-store'}).end(body)
  } catch {
    res.writeHead(404).end()
  }
})
server.listen(Number(process.env.PORT ?? 4173),'0.0.0.0',()=>console.log(server.address().port))
