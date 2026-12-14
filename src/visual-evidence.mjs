import {createHash} from 'node:crypto';

export function visualContext(sources) {
  if(!sources.length)return {};
  const records=new Map();
  for(const {id,revision,sha256,read} of sources){
    const load=()=>{
      const bytes=Buffer.from(read().bytes);
      if(createHash('sha256').update(bytes).digest('hex')!==sha256 ||
        bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a') throw Error('视觉凭据不匹配');
      return {bytes};
    };
    const {bytes}=load();
    // Reserve one input token per pixel conservatively, settle from actual usage.
    const reserve=bytes.readUInt32BE(16)*bytes.readUInt32BE(20);
    if(!Number.isSafeInteger(reserve)||reserve<=0||records.has(id))throw Error('图证尺寸或编号无效');
    records.set(id,{meta:{id,revision,sha256,reserve},load});
  }
  return {visualSources:Array.from(records.values(),r=>r.meta),loadVisual:meta=>{
    const record=records.get(meta.id);
    if(!record||record.meta.sha256!==meta.sha256)throw Error('图证未登记');
    return record.load();
  }};
}

export function browserSources(browser,read) {
  if(!browser)return [];
  const shots=Object.entries(browser.screenshots??{});
  if(browser.screenshot)shots.unshift(['',browser.screenshot]);
  return shots.map(([name,shot])=>({id:name||'default-frame',revision:shot.revision??browser.revision,
    sha256:shot.sha256,read:()=>read(browser,'browser-screenshot'+(name?':'+name:''))}));
}
export function mentionsImage(text,id){
  if(typeof text!=='string'||!id)return false;
  for(let pos=text.indexOf(id);pos>=0;pos=text.indexOf(id,pos+1)){
    if(!/[A-Za-z0-9_-]/.test(text[pos-1]??'')&&!/[A-Za-z0-9_-]/.test(text[pos+id.length]??''))return true;
  }
  return false;
}

export function visualResult(output,task,attempt) {
  if(!task.visualCriteria||output.accepted!==true)return output;
  if(task.requiredViews?.length){
    const shots=browserSources(attempt.browser);
    const missing=task.requiredViews.filter(id=>{
      const shot=shots.find(s=>s.id===id);
      return !shot||!attempt.delegation?.helpers?.some(h=>h.status==='finished'&&h.observed&&
        h.visualSources?.some(s=>s.id===id&&s.sha256===shot.sha256&&s.revision===shot.revision));
    });
    if(missing.length)return {...output,accepted:null,references:[],reason:'缺少对应实机截图或逐图核对回执：'+missing.join('、'),
      failure:{kind:'verification_unavailable',criterion:'visual-proof'}};
    return output;
  }
  if(attempt.reviewImages?.length || attempt.delegation?.helpers?.some(h=>h.status==='finished'&&h.observed&&h.visualSources?.length))return output;
  return {...output,accepted:null,references:[],reason:'缺少本次独立看图回执，无法确认：'+task.visualCriteria,
    failure:{kind:'verification_unavailable',criterion:'visual-proof'}};
}

export function validMarks(marks,sources){
  if(!Array.isArray(marks))return [];
  return marks.flatMap(m=>{
    if(!m||typeof m.label!=='string'||!m.label.trim()||
      ![m.x,m.y,m.width,m.height].every(Number.isFinite)||m.x<0||m.y<0||m.width<=0||m.height<=0||
      m.x+m.width>1000||m.y+m.height>1000)return [];
    const s=sources.find(s=>s.id===m.id);
    return s?[{id:s.id,sha256:s.sha256,label:m.label,x:m.x,y:m.y,width:m.width,height:m.height}]:[];
  });
}

// Only the design can declare mandatory screenshot IDs. Never infer them from a caption.
export function visualRequirements(criteria){
  return criteria.flatMap(({id,text})=>{
    if(!/^\[visual\b/i.test(text))return [];
    const match=/^\[visual:([^\]]+)\]\s+(.+)$/i.exec(text);
    const views=match?.[1].split(',').map(x=>x.trim());
    if(!views?.every(v=>/^[a-z0-9-]+$/.test(v))||new Set(views).size!==views.length)
      throw Error(id+' 视觉标准格式应为 [visual:current-1,before-1] 验收条件');
    return [{id,views,text}];
  });
}

export function applyVisualRequirements(tasks,criteria,markdown){
  const requirements=visualRequirements(criteria);
  for(const task of tasks){
    const matched=requirements.filter(v=>task.covers.includes(v.id));
    if(!matched.length)continue;
    task.requiredViews=[...new Set(matched.flatMap(v=>v.views))];
    task.visualCriteria=[...new Set([...matched.map(v=>v.id+' '+v.text),...(task.visualCriteria??'').split('\n').filter(Boolean)])].join('\n');
  }
  const missing=requirements.map(v=>v.id+' '+v.text).filter(line=>!markdown.includes(line));
  return missing.length?markdown+'\n\n## 视觉验收\n\n'+missing.map(line=>'- '+line).join('\n'):markdown;
}

// Author-provided content is explanatory only. Captures originate in the verifier.
export function figureRegister(author,text,attempt={}){
  const figures=[];
  for(const m of (text??'').matchAll(/^`{3}factory-figure\s*\n([\s\S]*?)^`{3}\s*$/gm)){
    let spec;
    try{spec=JSON.parse(m[1]);}catch{continue;}
    if(['flow','bars'].includes(spec?.kind))figures.push({type:spec.kind==='flow'?'diagram':'chart',offset:m.index});
  }
  for(const m of (text??'').matchAll(/!\[[^\]]*\]\(([^)\s]+)\)|<img\b[^>]*?\ssrc=["']([^"']+)["']/gi)){
    const path=m[1]??m[2];
    figures.push({type:'illustration',offset:m.index,sha256:attempt.references?.find(r=>r.path===path)?.sha256});
  }
  const browser=attempt.browser;
  const shots=browserSources(browser);
  for(const {id,revision,sha256} of shots)figures.push({type:'capture',id,revision,sha256,evidenceId:browser.evidenceId});
  browser?.observations?.forEach((v,i)=>{
    if(v.before)figures.push({type:'comparison',before:v.before.screenshot,current:v.current.screenshot,evidenceId:browser.evidenceId});
  });
  for(const helper of attempt.delegation?.helpers??[]){
    if(helper.status!=='finished'||!helper.observed)continue;
    for(const mark of helper.marks??[])if(shots.some(s=>s.id===mark.id&&s.sha256===mark.sha256))
      figures.push({type:'annotation',...mark,model:helper.model});
  }
  return figures.length?figures.map(f=>({...f,author:f.type==='capture'||f.type==='comparison'?'verify':author,attemptId:attempt.id})):undefined;
}
