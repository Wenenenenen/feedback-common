const root=document.querySelector('#panes');
for(const name of ['本次列检','旁路复核']){
  const panel=document.createElement('section');
  panel.innerHTML='<h2>'+name+'</h2><label>车厢<select><option value="">未选</option></select></label><output>请选择车厢</output>';
  const select=panel.querySelector('select'), output=panel.querySelector('output');
  for(const code of ['W01','W02','W03','W04','W05','W06']) select.add(new Option(code,code));
  select.onchange=async()=>{
    const code=select.value;
    output.textContent=code?'读取 '+code:'请选择车厢';
    if(!code)return;
    try{
      const response=await fetch('/feed/'+code,{cache:'no-store'});
      const data=await response.json();
      output.textContent=data.code+' · '+data.mm+' mm';
    }catch{output.textContent='读取失败'}
  };
  root.append(panel);
}
