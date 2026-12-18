import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {inspect,summary,tokens,allAttempts} from './store.mjs';

const esc=value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const fmt=n=>n.toLocaleString('en-US');
const sec=ms=>(ms/1000).toFixed(1)+' 秒';
const labels={approved:'已通过',running:'执行中',ready:'待派工',pending:'等待依赖',blocked:'受阻',
  paused:'已暂停',idle:'待启动',finished:'终验已通过',audit:'等待终验','partially blocked':'部分受阻','fully blocked':'全部受阻',
  completed:'已完成',interrupted:'已中断',error:'异常'};
const roleName=r=>r[0].toUpperCase()+r.slice(1);
function markdown(s) {
  return esc(s).split('\n').map(line=>{
    if(line.startsWith('#')) return '<b>'+line.replace(/^#+\s*/,'')+'</b>';
    return line.replace(/\*\*([^*]+)\*\*/g,'<b>$1</b>').replace(/\x60([^\x60]+)\x60/g,'<code>$1</code>');
  }).join('\n');
}
function photo(dir,a,shot,folder='probe',imageRoot) {
  if(!/^[a-f0-9-]+$/.test(a.id) || !/^(?:[\w-]+\/)?[\w-]+\.png$/i.test(shot.file)) return '';
  try {
    if(imageRoot?.startsWith('/runs/')) return '<img loading="lazy" alt="'+esc(shot.file)+'" src="'+esc(imageRoot+'/attempts/'+a.id+'/'+folder+'/'+shot.file)+'">';
    const bytes=readFileSync(join(dir,'attempts',a.id,folder,shot.file));
    if(createHash('sha256').update(bytes).digest('hex')!==shot.sha256) throw Error();
    if(imageRoot) return '<img loading="lazy" alt="'+esc(shot.file)+'" src="'+esc(imageRoot+'/attempts/'+a.id+'/'+folder+'/'+shot.file)+'">';
    return '<img loading="lazy" alt="'+esc(shot.file)+'" src="data:image/png;base64,'+bytes.toString('base64')+'">';
  } catch {return '<strong>原图不可用或摘要不符</strong>';}
}
function evidence(dir,a,imageRoot) {
  const images=a.probe?.screenshots??[];
  return images.map(s=>'<figure>'+photo(dir,a,s,'probe',imageRoot)+'<figcaption>'+esc(s.file)+' · '+
    (a.attachedImages?.some(i=>i.sha256===s.sha256)?'已作为评审输入':'已采集')+' · '+esc(s.sha256.slice(0,12))+'</figcaption></figure>').join('');
}

export function report(dir,{portal=false,imageRoot}={}) {
  const state=inspect(dir), s=summary(state);
  const rows=state.nodes.flatMap(n=>n.attempts.map(a=>({n,a}))).sort((x,y)=>x.a.start.localeCompare(y.a.start));
  const attempts=allAttempts(state);
  const start=Date.parse(rows[0]?.a.start??s.start);
  const end=rows.length?Math.max(...attempts.map(a=>Date.parse(a.end??s.updated))):start;
  const span=Math.max(1,end-start);
  const links=state.nodes.map(n=>'<a href="#task-'+n.id+'"><strong>'+esc(n.title)+'</strong><small>'+
    (n.role==='operator'?'固定编排':n.status==='approved'?'已通过':roleName(n.role)+' · '+labels[n.status])+'</small></a>');
  const audit=state.final?state.nodes.findLast(n=>n.accepted===state.final && n.review):undefined;
  const last=audit?.attempts.at(-1);
  const waiting=state.nodes.filter(n=>n.reason).map(n=>'<p><b>'+esc(n.title)+'</b> '+esc(n.reason)+'</p>').join('');
  const table=rows.map(({n,a})=>{
    const duration=Date.parse(a.end??s.updated)-Date.parse(a.start);
    const x=100*(Date.parse(a.start)-start)/span;
    return '<a class="row" href="#task-'+n.id+'"><span>'+esc(n.title)+'<small>'+roleName(a.role)+' · '+
      esc(a.route?.model)+' '+esc(a.route?.effort)+'</small></span><span class="bar"><i style="left:'+x+'%;width:'+
      (100*duration/span)+'%" class="'+a.role+'"></i></span><span>'+(a.end?sec(duration):labels.running)+
      '</span><span>'+ (a.usage?fmt(tokens(a)):'—')+'</span></a>';
  }).join('');
  const detail=state.nodes.map(n=>{
    const review=n.review;
    return '<article id="task-'+n.id+'"><h2>'+esc(n.title)+'<small>'+labels[n.status]+'</small></h2>'+
      (n.deps.length?'<p>依赖 '+n.deps.map(id=>'<a href="#task-'+id+'">'+esc(state.nodes.find(q=>q.id===id).title)+'</a>').join('、')+'</p>':'')+
      (n.plan?'<details><summary>阅读计划与编排</summary><div class="text">'+markdown(n.plan+'\n\n'+(n.report??''))+'</div></details>':'')+
      (n.spec.goal?'<p>'+esc(n.spec.goal)+'</p>':'')+
      (n.reason?'<p>'+esc(n.reason)+'</p>':'')+
      (review?'<p><b>Critic</b> '+esc(review.summary)+'</p>':'')+
      (n.spec.criteria??[]).map((c,i)=>'<p class="check">'+(review?.findings[i]?(review.findings[i].pass?'通过':'未通过'):'待核对')+
        ' · '+esc(c)+'<small>'+esc(review?.findings[i]?.evidence)+'</small></p>').join('')+
      n.attempts.map(a=>'<details><summary>'+roleName(a.role)+' · '+esc(a.result?.review?.verdict??labels[a.status])+
        ' · '+esc((a.draft??a.base??a.id).slice(0,12))+'</summary><small>'+esc(a.start)+' · '+esc(a.id)+'</small>'+
        (a.usage?'<p>输入 '+fmt(a.usage.input_tokens??0)+' · 其中缓存 '+fmt(a.usage.cached_input_tokens??0)+' · 输出 '+fmt(a.usage.output_tokens??0)+'</p>':'')+
        '<div class="text">'+markdown(a.error??a.result?.review?.summary??a.text)+'</div>'+
        evidence(dir,a,imageRoot)+(a.previews??[]).flatMap(p=>p.screenshots.map(shot=>'<figure>'+photo(dir,a,shot,'preview',imageRoot)+'<figcaption>探索 · '+esc(shot.file)+'</figcaption></figure>')).join('')+
        '</details>').join('')+'</article>';
  }).join('');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+
    esc(s.name)+' · 自主执行</title><style>'+readFileSync(new URL('../../web/autonomy.css',import.meta.url),'utf8')+'</style><body><main>'+
    '<nav>'+(portal?'<a href="/">返回工作台</a>':'<span>Software Factory</span>')+
    '<span>自主执行 · '+esc(labels[s.status])+'</span></nav><h1>'+esc(s.name)+'</h1>'+
    '<details><summary>原始设计与验收目标</summary><div class="text">'+markdown(state.config.design)+'</div></details><div class="stats"><div><small>执行跨度</small>'+sec(end-start)+'</div><div><small>角色执行次数</small>'+
    fmt(rows.length)+'</div><div><small>已记录 Token</small>'+fmt(s.tokens)+'</div></div>'+
    '<section class="links">'+links.join('')+'<a href="#audit"><strong>Audit</strong><small>'+(s.sha?labels[s.status]:'等待交付')+'</small></a></section>'+
    (state.stop?'<p>'+esc(state.stop)+'</p>':'')+waiting+
    '<section id="audit">'+(s.sha?'<h2>'+(state.audit?'终验记录':'待终验成果')+'</h2><p>'+esc(state.audit?.note??'')+'<small>Git · '+s.sha+'</small></p>'+
      (last?evidence(dir,last,imageRoot):''):'')+'</section>'+
    '<h2>会话时间轴</h2><div class="row head"><span>任务与角色</span><span>首次派工起算</span><span>耗时</span><span>Token</span></div>'+table+
    '<p><small>深蓝为执行，浅蓝为独立评审。输入已含缓存命中。执行跨度包含中途等待。</small></p>'+
    detail+'<footer>基线 '+esc(state.base)+'<br>运行 '+esc(state.id)+' · 更新于 '+esc(s.updated)+'</footer></main></body></html>';
}
