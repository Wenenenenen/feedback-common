const fs=require('node:fs'),api=require('node:http');
const mime={'html':'text/html;charset=utf-8','js':'text/javascript','css':'text/css'};
const file=__dirname+'/dist/index.html';
if(process.argv[2]==='build'){
fs.mkdirSync(__dirname+'/dist',{recursive:true});
fs.copyFileSync(__dirname+'/index.html',file);
}else{

const server=api.createServer((req,res)=>{
const q=new URL(req.url,'http://localhost');

res.writeHead(200,{'Content-Type':mime.html,'Cache-Control':'no-store'}).end(fs.readFileSync(file));
});
module.exports=server;
if(require.main===module)server.listen(+(process.env.PORT||4173),'127.0.0.1');
}
