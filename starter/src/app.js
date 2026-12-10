const input=document.querySelector('#code'), draft=document.querySelector('#draft');
const status=document.querySelector('#result'), retry=document.querySelector('#retry');
const mode=new URLSearchParams(location.search).get('speed');
let attempt=0, index;
async function boot(){
  attempt++;
  retry.hidden=true;
  status.textContent='正在准备原登记';
  try{
    const path=mode==='slow'||mode==='retry'?'/register-'+mode+'.js?attempt='+attempt:'/register.js';
    index=(await import(path)).default;
    input.value='K-007';
    status.textContent='待核查';
    document.querySelector('#retain').onclick=()=>{draft.textContent='草稿 '+input.value.trim()};
    document.querySelector('#check').onclick=()=>{
      const code=input.value.trim().toUpperCase(), match=/^K-(\d{1,4})$/.exec(code);
      const entry=match&&index[Number(match[1])-1];
      status.textContent=code+' · '+(entry||'无登记');
    };
  }catch{
    status.textContent='原登记暂不可用';
    retry.hidden=false;
  }
}
retry.onclick=boot;
boot();
