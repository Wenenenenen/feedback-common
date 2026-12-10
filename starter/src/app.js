const well=document.querySelector('#well'), code=document.querySelector('#code');
const panels=new Map(), drafts=new Map();
const levels={S01:'1.40',S02:'1.55',S03:'1.70',S04:'1.85'};
function layout(){
  const width=Math.round(well.getBoundingClientRect().width);
  const text=(width<640?'窄排':'宽排')+' · '+width+' px';
  for(const view of panels.values()) view.output.textContent=text;
}
const observer=new ResizeObserver(layout);
function watch(){
  if(panels.size) observer.observe(well);
  else observer.disconnect();
}
function close(slot){
  const view=panels.get(slot);
  if(!view) return;
  view.el.remove();
  panels.delete(slot);
  watch();
}
function open(slot){
  const section=code.value;
  close(slot);
  const panel=document.createElement('article');
  panel.dataset.slot=slot;
  panel.innerHTML='<h2></h2><p></p><label>备注<input></label><output></output><button>关闭</button>';
  panel.querySelector('h2').textContent=(slot==='main'?'主图':'参照')+' '+section;
  panel.querySelector('p').textContent='水位 '+levels[section]+' m';
  const input=panel.querySelector('input'), output=panel.querySelector('output');
  const view={el:panel,section,input,output};
  input.value=drafts.get(section)||'';
  input.oninput=()=>{
    drafts.set(section,input.value);
    for(const other of panels.values()){
      if(other!==view&&other.section===section&&other.input!==document.activeElement)
        other.input.value=input.value;
    }
  };
  panel.querySelector('button').onclick=()=>close(slot);
  well.append(panel);
  panels.set(slot,view);
  watch();
  layout();
}
for(const slot of ['main','ref']) document.querySelector('#'+slot).onclick=()=>open(slot);
open('main');
