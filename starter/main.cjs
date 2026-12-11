const fs=require('node:fs'),api=require('node:http');
const mime={'html':'text/html;charset=utf-8','js':'text/javascript','css':'text/css'};
const file=__dirname+'/dist/index.html';
if(process.argv[2]==='build'){
fs.mkdirSync(__dirname+'/dist',{recursive:true});
fs.copyFileSync(__dirname+'/index.html',file);
}else{
const peers=new Set(),values=Array(64).fill(100);let seq=0;
const server=api.createServer((req,res)=>{
const q=new URL(req.url,'http://localhost');
const write=()=>{const body='id: '+(++seq)+'\ndata: '+JSON.stringify(values)+'\n\n';for(const out of peers)out.write(body)};if(q.pathname==='/stream'){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});peers.add(res);res.write('id: '+seq+'\ndata: '+JSON.stringify(values)+'\n\n');res.on('close',()=>peers.delete(res));return}if(q.pathname==='/edit'&&req.method==='POST'){const i=+q.searchParams.get('pool')-1;if(i>=0&&i<64){values[i]=+q.searchParams.get('v');write()}res.writeHead(204).end();return}
res.writeHead(200,{'Content-Type':mime.html,'Cache-Control':'no-store'}).end(fs.readFileSync(file));
});
module.exports=server;
if(require.main===module)server.listen(+(process.env.PORT||4173),'127.0.0.1');
}
