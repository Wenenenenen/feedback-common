const release=Number(location.pathname.match(/v([123])\.html$/)?.[1]||1);
document.querySelector('#release').textContent='巡检第 '+release+' 版';
const input=document.querySelector('#code'), result=document.querySelector('#result');
document.querySelector('#check').onclick=async()=>{
  const code=input.value.trim().toUpperCase();
  const match=/^([FR])-(\d{1,4})$/.exec(code);
  if(!match){result.textContent=code+' · 无此设备';return}
  const catalog=(await import('/catalog-'+release+'.js')).default;
  const entry=catalog[match[1]][Number(match[2])-1];
  result.textContent=entry?code+' · '+entry+' · 第 '+release+' 版 · 上限 '+(30+release*5)+' 分':'无此设备 · '+code;
};
