const fs=require('node:fs'),api=require('node:http');
const mime={'html':'text/html;charset=utf-8','js':'text/javascript','css':'text/css'};
const file=__dirname+'/dist/index.html';
if(process.argv[2]==='build'){
fs.mkdirSync(__dirname+'/dist',{recursive:true});
fs.copyFileSync(__dirname+'/index.html',file);
}else{

const server=api.createServer((req,res)=>{
const q=new URL(req.url,'http://localhost');
const asset=/^\/(meter|clause)-([abc])\.mjs$/.exec(q.pathname);if(asset){const [,type,ed]=asset;const source=(type==='meter'?'export const check=n=>n*'+(ed==='c'?3:2):'export const adjust=n=>n-'+(ed==='a'?0:1))+';\n/*'+'.'.repeat(32768)+'*/';res.writeHead(200,{'Content-Type':'text/javascript','Cache-Control':'public, max-age=31536000, immutable'}).end(source);return}
res.writeHead(200,{'Content-Type':mime.html,'Cache-Control':'no-store'}).end(fs.readFileSync(file));
});
module.exports=server;
if(require.main===module)server.listen(+(process.env.PORT||4173),'127.0.0.1');
}
