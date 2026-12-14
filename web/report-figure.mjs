export function drawReportFigure(parent,source,add) {
  let spec;
  try{spec=JSON.parse(source)}catch{return false}
  const {kind,title,items}=spec??{};
  if(typeof title!=='string'||!title.trim()||!Array.isArray(items)||!items.length)return false;
  const bars=kind==='bars';
  if(bars?!items.every(v=>Array.isArray(v)&&typeof v[0]==='string'&&Number.isFinite(v[1])&&v[1]>=0):
     kind!=='flow'||!items.every(v=>typeof v==='string'))return false;
  const fig=add(parent,'figure','','report-figure');
  add(fig,'figcaption',(bars?'数据图 · ':'示意图 · ')+title);
  const plot=add(fig,'div','',bars?'report-bars':'report-flow');
  const max=bars?items.reduce((m,v)=>Math.max(m,v[1]),0):0;
  items.forEach((item,i)=>{
    if(bars){
      add(plot,'span',item[0]);
      const bar=add(plot,'meter');bar.max=max||1;bar.value=item[1];bar.setAttribute('aria-label',item[0]);
      add(plot,'strong',String(item[1]));
    }else{
      if(i)add(plot,'span','→');
      add(plot,'strong',item);
    }
  });
  return true;
}

export function markImage(img,marks){
  if(!marks?.length)return;
  const box=document.createElement('span');box.className='marked-photo';
  img.replaceWith(box);box.append(img);
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 1000 1000');svg.setAttribute('preserveAspectRatio','none');
  box.append(svg);
  for(const m of marks){
    const rect=document.createElementNS(svg.namespaceURI,'rect');
    for(const k of ['x','y','width','height'])rect.setAttribute(k,String(m[k]));
    svg.append(rect);
  }
  const legend=document.createElement('small');
  legend.textContent='模型标注 · '+marks.map(m=>m.label).join(' / ');
  box.after(legend);
}
