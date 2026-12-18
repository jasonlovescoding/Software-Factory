import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,unlinkSync} from 'node:fs';
import {initRepo} from './snapshot.mjs';
import {execute,deadline} from './execution.mjs';
import {contract,digest,leaves,levels} from './contract.mjs';
import {openStore,summary,writeArtifact,allAttempts,tokens} from './store.mjs';

const now=()=>new Date().toISOString();
const node=(spec,role)=>({id:spec.id,title:spec.title,spec,deps:spec.deps,role,status:'pending',attempts:[],redos:0});
function publish(state,tasks) {
  const nodes=tasks.map(t=>node(t,'actor'));
  if (state.config.integration) nodes.push(node({id:'integration',title:'整合复验',deps:leaves(tasks),
    goal:'独立验证合并后各成果可同时工作。',...state.config.integration},'critic'));
  state.nodes.push(...nodes);
  state.order=levels(nodes);
  state.nodes[0].status='approved';
  state.nodes[0].accepted=state.base;
}
export function documents(state) {
  const files={};
  const put=(file,content)=>{files[file]=content+'\n';};
  const head=state.nodes[0];
  put('design.md',state.config.design);
  if(head.plan) put('plan.md',head.plan);
  if(!state.order) return files;
  const lines=['# '+state.config.name,head.report,''];
  for (const id of state.order.flat()) {
    const n=state.nodes.find(x=>x.id===id), t=n.spec;
    const path='task-'+n.id+'.md';
    put(path,['# '+t.title,t.goal,t.guidance,'## 验收条件',...t.criteria.map((c,i)=>(i+1)+'. '+c),
      '## 范围',n.deps.length?'依赖 '+n.deps.join('、'):'从冻结基线开始',...(t.allow??[]).map(x=>'- '+x)].filter(Boolean).join('\n\n'));
    lines.push('- ['+t.title+']('+path+') ← '+(n.deps.join(', ')||'orchestrate'));
  }
  put('orchestration.md',lines.join('\n'));
  if (state.final) put('audit.md',['# 待终验 · '+state.config.name,'目标提交 `'+state.final+'`',
    '[原始设计](design.md) · [编排](orchestration.md)',...state.nodes.slice(1).map(n=>[
      '## '+n.title,'`'+n.accepted+'`',n.delivery?.report,n.review.summary,
      ...n.spec.criteria.map((c,i)=>'- '+c+' — '+n.review.findings[i].evidence),
      ...n.attempts.filter(a=>a.status==='completed' && a.result?.review?.verdict==='approve' && a.base===n.accepted)
        .flatMap(a=>[
          ...(a.probe?.screenshots??[]).map(s=>'![指定视图](../attempts/'+a.id+'/probe/'+s.file+')'),
          ...(a.previews??[]).flatMap(p=>p.screenshots.map(s=>'![评审探索](../attempts/'+a.id+'/preview/'+s.file+')')),
        ]),
    ].filter(Boolean).join('\n\n'))].join('\n\n'));
  return files;
}
function artifacts(dir,state) {
  const home=join(dir,'documents');
  mkdirSync(home,{recursive:true});
  for (const [file,text] of Object.entries(documents(state))) writeArtifact(join(home,file),text);
}
export async function initialize(dir,input) {
  const config=contract(input);
  const store=openStore(dir,{create:true});
  try {
    const base=await initRepo({...config,repo:join(dir,'repo.git')});
    const head=node({id:'orchestrate',title:'编排',deps:[]},'planner');
    const state={id:randomUUID(),config,digest:digest(config),startedAt:now(),base,nodes:[head]};
    if (config.roles.planner) head.status='ready';
    else {
      head.role='operator';
      head.plan=config.tasks.map(t=>'## '+t.title+'\n\n'+t.goal).join('\n\n');
      head.report='操作员提供的固定任务图，未调用规划模型。';
      publish(state,config.tasks);
    }
    refresh(state);
    store.save(state,{kind:'create',digest:state.digest});
    artifacts(dir,state);
    return state;
  } finally {store.close();}
}

// A CLI may only report usage at turn end. Reserve the full role allowance.
// Incomplete, previously dispatched turns keep their reservation, including after restart.
export function committed(state) {
  return allAttempts(state).reduce((count,a)=>{
    const uncertain=a.status==='running' || (a.sent && a.usage?.input_tokens==null);
    return count+(uncertain?Math.max(a.reservation??0,tokens(a)):tokens(a));
  },0);
}
function refresh(state) {
  const {limits}=state.config;
  if (!state.final && limits.tokens && committed(state)>limits.tokens) {
    state.stop='执行超过全局 Token 额度'; return;
  }
  if (state.nodes.every(n=>n.status==='approved')) {
    const [id]=leaves(state.nodes.slice(1));
    state.final=state.nodes.find(n=>n.id===id).accepted;
    return;
  }
  for (const n of state.nodes) {
    if (n.status==='pending' && n.deps.every(d=>state.nodes.some(t=>t.id===d && t.status==='approved'))) n.status='ready';
  }
  if (Date.now()>=deadline(state.startedAt,limits.seconds)) state.stop='全局时限已到';
  if (limits.tokens && committed(state)>=limits.tokens && !state.nodes.some(n=>n.status==='running'))
    state.stop='全局 Token 已使用或预留完毕';
}

function completed(state,n,a,result) {
  switch(a.role) {
    case 'planner':
      n.plan=result.plan;
      n.role='conductor'; n.status='ready';
      break;
    case 'conductor':
      n.report=result.report;
      publish(state,result.tasks);
      break;
    case 'actor':
      n.delivery=result.delivery;
      n.candidate=result.delivery.sha;
      n.status='ready'; n.role='critic';
      break;
    case 'critic':
      n.review=result.review;
      if (result.review.verdict==='approve') {
        n.accepted=a.base;
        n.status='approved';
      } else if (n.id==='integration' || n.redos>=state.config.limits.redos) {
        n.status='blocked';
        n.reason=(n.id==='integration'?'集成未通过，需要调整计划':'返工用尽，需要调整计划')+'。'+n.review.summary;
        n.needsPlan=true;
      } else {
        n.redos++;
        n.status='ready'; n.role='actor';
      }
      break;
  }
  a.status='completed'; a.result=result;
}
function recover(state) {
  for(const n of state.nodes.filter(n=>n.status==='running')) {
    const a=n.attempts.at(-1);
    a.status='interrupted'; a.end=now();
    n.status='blocked';
    n.reason='执行进程中断，'+(a.sent?'回执不明':'尚未登记派出')+'。核对存档后才能授权继续。';
  }
}
function authorize(state,{attempt,note}) {
  const n=state.nodes.find(n=>n.attempts.at(-1)?.id===attempt && n.status==='blocked');
  if(!n || !attempt || !note?.trim() || n.needsPlan || state.stop || state.final) throw Error('只允许明确说明原因并针对当前可恢复的受阻尝试');
  n.note=note;
  n.attempts.at(-1).recovery={at:now(),note};
  n.status='ready'; delete n.reason;
}
export async function drive(dir,{invoke,signal,recovery,onUpdate}={}) {
  const store=openStore(dir), {state}=store, jobs=new Set();
  const save=event=>{store.save(state,event);onUpdate?.(summary(state),event);};
  try {
    if (state.final) {
      if (recovery) throw Error('已交付终验，不能恢复派工');
      return state;
    }
    state.workerPid=process.pid;
    recover(state);
    refresh(state);
    save({kind:'reconcile'});
    if (recovery) {authorize(state,recovery); save({kind:'resume',...recovery});}
    const pauseFile=join(dir,'pause.request');
    if (existsSync(pauseFile)) unlinkSync(pauseFile);
    if (state.paused && !signal?.aborted) {state.paused=false; save({kind:'continue'});}
    const launch=(n,reservation)=>{
      const a={id:randomUUID(),reservation,role:n.role,start:now(),status:'running',route:state.config.roles[n.role]};
      n.attempts.push(a); n.status='running';
      save({kind:'claim',task:n.id,attempt:a.id});
      const job=execute({dir,state,node:n,attempt:a,invoke,signal,save}).then(result=>{
        completed(state,n,a,result);
        delete n.note;
      }).catch(error=>{
        n.status='blocked';
        a.status='error'; a.code=error.code??'execution';
        a.error=n.reason=error.message;
        if (['MERGE_CONFLICT','REGRESSION'].includes(error.code)) n.needsPlan=true;
      }).then(()=>{
        a.end=now();
        refresh(state);
        if (n.id==='orchestrate' || state.final) artifacts(dir,state);
        save({kind:'receipt',task:n.id,attempt:a.id,status:a.status});
      }).finally(()=>jobs.delete(job));
      jobs.add(job);
    };
    for (;;) {
      refresh(state);
      if (signal?.aborted || existsSync(join(dir,'pause.request'))) state.paused=true;
      while (!state.paused && !state.stop && !state.final && jobs.size<state.config.limits.concurrency) {
        const ready=state.nodes.find(n=>n.status==='ready');
        if (!ready) break;
        const total=state.config.limits.tokens;
        const available=total?total-committed(state):Infinity;
        const cap=state.config.roles[ready.role].tokens||Infinity;
        if (available<=0 || (jobs.size && cap>available)) break;
        launch(ready,Math.min(available,cap)===Infinity?0:Math.min(available,cap));
      }
      if(!jobs.size) break;
      await Promise.race(jobs);
    }
    delete state.workerPid;
    if (!state.final) artifacts(dir,state);
    save({kind:'idle'});
    return state;
  } finally {await Promise.allSettled(jobs);store.close();}
}

export async function audit(dir,sha,note) {
  const store=openStore(dir), {state}=store;
  try {
    if(!state.final || state.final!==sha || !note?.trim() || state.audit) throw Error('终验需精确的待验提交和明确结论');
    const {verifyRun}=await import('./verify.mjs');
    await verifyRun(dir);
    state.audit={sha,note,at:now()};
    store.save(state,{kind:'audit',...state.audit});
    return state;
  } finally {store.close();}
}
