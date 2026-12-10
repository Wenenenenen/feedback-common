const view=document.querySelector('#view'), result=document.querySelector('#count');
const size={rows:40,cols:60}, inputs=new Map();
function cell(row,text,axis=false){
  const item=document.createElement('span');
  item.className='cell'+(axis?' axis':'');
  item.textContent=text;
  row.append(item);
  return item;
}
const header=document.createElement('header');
header.className='row';cell(header,'排／列',true);
for(let c=1;c<=size.cols;c++)cell(header,String(c));
view.append(header);
for(let r=1;r<=size.rows;r++){
  const row=document.createElement('div');
  row.className='row';cell(row,String(r),true);
  for(let c=1;c<=size.cols;c++){
    const key=r+','+c, input=document.createElement('input');
    input.dataset.cell=key;
    input.setAttribute('aria-label','端子 '+key);
    input.value='T'+r+'-'+c;
    cell(row,'').append(input);
    inputs.set(key,input);
  }
  view.append(row);
}
const address=id=>document.querySelector(id).value.trim();
document.querySelector('#go').onclick=()=>{
  const input=inputs.get(address('#from'));
  if(!input){result.textContent='没有这个端子';return}
  input.scrollIntoView({block:'center',inline:'center'});input.focus();
  result.textContent='正在核对 '+input.dataset.cell;
};
document.querySelector('#apply').onclick=()=>{
  let count=0;
  for(const key of new Set([address('#from'),address('#to')])){
    const input=inputs.get(key);
    if(input){input.value=address('#mark');count++}
  }
  result.textContent='已填 '+count+' 格';
};
