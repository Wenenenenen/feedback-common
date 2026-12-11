const fs=require('node:fs'),api=require('node:http');
const mime={'html':'text/html;charset=utf-8','js':'text/javascript','css':'text/css'};
const file=__dirname+'/dist/index.html';
if(process.argv[2]==='build'){
fs.mkdirSync(__dirname+'/dist',{recursive:true});
fs.copyFileSync(__dirname+'/index.html',file);
}else{
// 规则脚本按口径而非版次命名：口径相同的版次共用同一地址，
// 浏览器按 immutable 缓存复用正文，换版次/退回旧版次都不必重传。
const rules={
 'meter-m1':'export const check=n=>n*2;\n',   // 甲、乙共用计量口径
 'meter-m2':'export const check=n=>n*3;\n',   // 丙计量口径
 'clause-a1':'export const adjust=n=>n-0;\n', // 甲审定口径
 'clause-a2':'export const adjust=n=>n-1;\n', // 乙、丙共用审定口径
};
const server=api.createServer((req,res)=>{
const q=new URL(req.url,'http://localhost');
const asset=/^\/(meter-m[12]|clause-a[12])\.mjs$/.exec(q.pathname);
if(asset){const body=rules[asset[1]]+'/*'+'.'.repeat(32768)+'*/';res.writeHead(200,{'Content-Type':mime.js,'Cache-Control':'public, max-age=31536000, immutable'}).end(body);return}
res.writeHead(200,{'Content-Type':mime.html,'Cache-Control':'no-store'}).end(fs.readFileSync(file));
});
module.exports=server;
if(require.main===module)server.listen(+(process.env.PORT||4173),'127.0.0.1');
}
