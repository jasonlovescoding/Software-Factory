export const usdCnyReference={date:'2026-12-11',rate:7.2284/1.082,source:'https://www.ecb.europa.eu/stats/exchange/eurofxref/shared/pdf/2026/12/20261211.pdf'};

export const pricingSources={
  codex:'https://developers.openai.com/api/docs/pricing#latest-models',
  deepseek:'https://api-docs.deepseek.com/quick_start/pricing/',
  siliconflow:'https://www.siliconflow.cn/pricing',
};

// Rows are input, output, and cached input per million tokens.
export const bundledPricing={
  codex:{'gpt-6.2-sol':[[2,10,.1]],'gpt-6.2-astra':[[8,40,.4]],'gpt-6.3-astra':[[8,40,.4]]},
  deepseek:{'deepseek-flash':[[.15,.6,.003],[.3,1.2,.006]]},
  siliconflow:{
    'zai-org/GLM-5.3-Flash':[[.8,2.8,.23]],
    'deepseek-ai/DeepSeek-V4.1-Flash':[[1,4,.02],[2,8,.04]],
    'Qwen/Qwen3.8-27B':[[3,12,null]],
    'Qwen/Qwen3.5-35B-A3B':[[.4,3.2,null],[1.6,12.8,null]],
  },
};
let pricing=bundledPricing;
export function setUsagePricing(models) { pricing={...bundledPricing,...models}; }

function requestCost({provider,model,tokens:{input,cached,output}},catalog=pricing) {
  const quotes=catalog[provider]?.[model];
  if(!quotes?.length || input==null || output==null) return null;
  const cache=cached==null ? null : Math.min(input,cached);
  const longCodex=provider==='codex' && input>272_000;
  const values=quotes.flatMap(([shortInput,shortOutput,shortCache])=>{
    const ordinary=shortInput*(longCodex?2:1);
    const generated=shortOutput*(longCodex?1.5:1);
    const discount=shortCache===null ? null : shortCache*(longCodex?2:1);
    const cachedRate=discount ?? ordinary;
    if(cache==null) return [ordinary*input+generated*output,cachedRate*input+generated*output];
    return [ordinary*(input-cache)+cachedRate*cache+generated*output];
  });
  return {currency:provider==='siliconflow'?'CNY':'USD',min:Math.min(...values)/1e6,max:Math.max(...values)/1e6};
}

export function paidRatesUsd(provider,model,snapshot) {
  if(!['deepseek','siliconflow'].includes(provider)) return null;
  const rows=snapshot?.models?.[provider]?.[model];
  if(!rows?.length) return null;
  const scale=provider==='siliconflow' ? (snapshot.usdCny ?? usdCnyReference.rate) : 1;
  return {input:Math.max(...rows.map(rate=>rate[0]))/scale,output:Math.max(...rows.map(rate=>rate[1]))/scale};
}

export function paidUsageMicros(provider,model,usage,snapshot) {
  if(!snapshot?.models) return null;
  const cost=requestCost({provider,model,tokens:normalizedUsage(usage)},snapshot.models);
  return cost ? Math.ceil(cost.max*1_000_000/(cost.currency==='CNY' ? (snapshot.usdCny ?? usdCnyReference.rate) : 1)) : null;
}

export function formatRecordedCost(stats) {
  return formatEstimatedCost({...stats,costs:stats.recordedCosts,unpriced:stats.recordedUnpriced});
}

export function formatEstimatedCost(stats) {
  const format=n=>n>0 && n<.0001 ? '<0.0001' : n.toFixed(4);
  const amounts=Object.entries(stats.costs ?? {}).map(([currency,{min,max}])=>
    currency+' '+(Math.abs(max-min)<1e-10 ? format(max) : format(min)+'–'+format(max)));
  const codex=stats.subscriptionCosts?.USD;
  if(codex) amounts.push('USD '+format(codex.max)+'（订阅等值）');
  if(stats.local) amounts.push('本机');
  return amounts.join(' · ') || '—';
}

const token = value => Number.isSafeInteger(value) && value>=0 ? value : null;
export function normalizedUsage(value) {
  value ??= {};
  const cached=token(value.cached_input_tokens) ?? token(value.prompt_cache_hit_tokens) ?? token(value.prompt_tokens_details?.cached_tokens);
  const misses=token(value.prompt_cache_miss_tokens);
  const input=token(value.input_tokens) ?? token(value.prompt_tokens) ?? (cached!==null && misses!==null ? cached+misses : null);
  const output=token(value.output_tokens) ?? token(value.completion_tokens);
  const total=token(value.total_tokens) ?? (input!==null && output!==null ? input+output : null);
  return {input,cached,output,total};
}

export function modelRequests(attempts, run) {
  const calls=[];
  for (const attempt of attempts) {
    const provider=attempt.provider;
    if (!provider || attempt.requestDispatched===false || ['operator','fixed'].includes(provider)) continue;
    const snapshot=run.dispatchHistory?.find(item=>item.rev===(attempt.dispatchRev ?? 1));
    const settings=snapshot ?? (run.dispatchRev>1 ? {} : run);
    const expected=settings.policy?.roles?.[attempt.phase]?.provider ?? settings.routes?.[attempt.phase];
    const track=(service,usage,request,model,outcome,effort)=>calls.push({provider:service ?? 'unknown',phase:attempt.phase,expected,model,outcome,effort,
      tokens:normalizedUsage(usage),request,pricingSnapshot:attempt.pricingSnapshot});
    track(provider,attempt.usage,attempt.request,attempt.model,attempt.primaryOutcome ?? attempt.status,attempt.effort);
    const child=attempt.delegation;
    if (!child) continue;
    const helper=child.helperStarted ?? Boolean(child.model || child.usage);
    if (Array.isArray(child.helpers)) {
      for (const item of child.helpers.filter(entry=>entry.requestDispatched!==false)) track(item.provider,item.usage,item.request,item.model,item.status,item.effort,'helper');
    } else if (helper) {
      const order=run.dispatchHistory?.find(item=>item.rev===child.dispatchRev)?.ticketOrder ?? run.ticketOrder;
      track(child.provider ?? order?.find(item=>item.id===child.ticket)?.provider,child.usage,child.request,child.model,child.status,child.effort,'helper');
    }
    if (child.continuationStarted ?? (helper ? child.calls>1 : child.calls>0)) track(provider,child.continuationUsage,child.continuationRequest,attempt.model,attempt.status,attempt.effort,'continuation');
  }
  return calls;
}

function addCost(totals,cost) {
  const amount=totals[cost.currency] ??= {min:0,max:0};
  amount.min+=cost.min; amount.max+=cost.max;
}

export function countRequests(requests) {
  const stats={calls:requests.length,withTotal:0,input:null,cached:null,output:null,total:null,durationMs:null,
    withDuration:0,promptChars:null,turnsStarted:null,turnsCompleted:null,turnsFailed:null,toolItems:null,errored:0,costs:{},recordedCosts:{},recordedUnpriced:0,unpriced:0,subscription:0,subscriptionCosts:{},local:0};
  for (const request of requests) {
    const reserved=request.reservation==null ? null : {currency:'USD',min:request.reservation/1e6,max:request.reservation/1e6};
    const historical=request.request?.transport==='http' && !reserved && (request.tokens.input==null || request.tokens.output==null) ?
      requestCost({...request,tokens:{
        input:request.tokens.input ?? request.request.promptBytes ?? (request.request.promptChars!=null ? request.request.promptChars*4 : 32_000),
        cached:request.tokens.cached ?? 0,output:request.tokens.output ?? request.request.maxTokens ?? 2300,
      }}) : null;
    const cost=requestCost(request) ?? reserved ?? historical;
    if(request.pricingSnapshot || !['codex','local'].includes(request.provider)) {
      const recorded=(request.pricingSnapshot ? requestCost(request,request.pricingSnapshot.models) : null) ?? reserved;
      if(recorded && request.provider!=='codex') addCost(stats.recordedCosts,recorded);
      else if(!['codex','local'].includes(request.provider)) stats.recordedUnpriced++;
    }
    if(request.provider==='codex') {
      stats.subscription++;
      if(cost) addCost(stats.subscriptionCosts,cost);
    } else if(cost) addCost(stats.costs,cost);
    else if(request.provider==='local') stats.local++;
    else stats.unpriced++;
    if (request.tokens.total!==null) stats.withTotal++;
    if (request.outcome==='error') stats.errored++;
    const metrics=request.request;
    if (Number.isSafeInteger(metrics?.durationMs)) stats.withDuration++;
    for (const key of ['durationMs','promptChars','turnsStarted','turnsCompleted','turnsFailed']) {
      if (Number.isSafeInteger(metrics?.[key])) stats[key]=(stats[key] ?? 0)+metrics[key];
    }
    if (metrics?.toolItems) stats.toolItems=(stats.toolItems ?? 0)+Object.values(metrics.toolItems).reduce((sum,value)=>sum+value,0);
    for (const key of ['input','cached','output','total']) {
      if (request.tokens[key]!==null) stats[key]=(stats[key] ?? 0)+request.tokens[key];
    }
  }
  return stats;
}

function medianUsage(rows) {
  const values=rows.filter(row=>row.calls>0 && row.calls===row.withTotal).map(row=>row.total).sort((a,b)=>a-b);
  const middle=Math.floor(values.length/2);
  if (values.length<2) return null;
  return values.length%2 ? values[middle] : (values[middle-1]+values[middle])/2;
}

export function summarizeUsage(runs) {
  const calls=[], tasks=[];
  for (const run of runs) {
    calls.push(...modelRequests(run.plannerAttempts ?? [],run));
    const counted=new Set();
    for (const plan of run.plans) {
      const rows=plan.tasks.map(task=>{
        const requests=modelRequests(task.attempts,run);
        const distinct=task.attempts.filter(item=>{
          if (counted.has(item.id ?? item)) return false;
          counted.add(item.id ?? item);
          return true;
        });
        calls.push(...modelRequests(distinct,run));
        return {run,plan,task,...countRequests(requests)};
      });
      const median=medianUsage(rows);
      for (const row of rows) if (row.calls) tasks.push({...row,median,reference:median===null ? null : 'plan'});
    }
  }
  const scopeMedian=medianUsage(tasks);
  for (const row of tasks) if (row.median===null && scopeMedian!==null) {
    row.median=scopeMedian;
    row.reference='scope';
  }
  const providers = new Map();
  const get=provider=>{
    if (!providers.has(provider)) providers.set(provider,{provider,expected:0,requests:[],roles:{}});
    return providers.get(provider);
  };
  for (const call of calls) {
    const row=get(call.provider);
    row.requests.push(call);
    row.roles[call.phase]=(row.roles[call.phase] ?? 0)+1;
    if (call.expected) get(call.expected).expected++;
  }
  const byRoleModel=new Map();
  for (const call of calls) {
    const key=JSON.stringify([call.phase,call.provider,call.model]);
    if (!byRoleModel.has(key)) byRoleModel.set(key,{phase:call.phase,provider:call.provider,model:call.model,requests:[]});
    byRoleModel.get(key).requests.push(call);
  }
  const roles=Object.entries(Object.groupBy(calls,call=>call.phase)).map(([phase,requests])=>({phase,...countRequests(requests)}));
  return {total:countRequests(calls),roles,
    roleModels:[...byRoleModel.values()].map(({requests,...row})=>({...row,...countRequests(requests)})).sort((a,b)=>b.calls-a.calls),
    expectedKnown:calls.filter(call=>call.expected).length,
    providers:[...providers.values()].map(({requests,...row})=>({...row,...countRequests(requests)})).sort((a,b)=>b.calls-a.calls),
    tasks:tasks.sort((a,b)=>(b.total ?? -1)-(a.total ?? -1))};
}

export function budgetStatus(stats, budget) {
  if (!budget) return null;
  if (stats.total >= budget) return {label:'已触线', tone:'attention'};
  if (stats.total === null) return {label:'未上报', tone:'muted'};
  if (stats.withTotal < stats.calls) return {label:'已知值未触线 · 数据不全', tone:'muted'};
  return {label:'未触线', tone:'muted'};
}

export function observedColumns(rows, columns) {
  return columns.filter(({key})=>rows.some(row=>row[key]!=null));
}


export function plannerAttemptsForPlan(run,plan) {
  const attempts=run.plannerAttempts ?? [];
  const explicit=attempts.filter(attempt=>attempt.targetPlanVer===plan.rev || attempt.planVer===plan.rev);
  const legacy=attempts.filter(attempt=>attempt.status==='finished' && attempt.planVer==null && attempt.targetPlanVer==null);
  const unlinked=run.plans.filter(item=>!attempts.some(attempt=>attempt.planVer===item.rev));
  // Old records omitted the link. Attribute by order only when the mapping is unambiguous.
  const index=unlinked.findIndex(item=>item.rev===plan.rev);
  if (legacy.length===unlinked.length && index>=0) return [...explicit,legacy[index]];
  return explicit;
}

export function countAgents(attempts, phase) {
  const unique=new Map(attempts.filter(item=>item.phase===phase && item.provider && item.requestDispatched!==false && !['operator','fixed'].includes(item.provider)).map(item=>[item.id,item]));
  return [...unique.values()].reduce((count,item)=>{
    const trace=item.delegation;
    const helpers=trace?.helpers?.filter(item=>item.requestDispatched!==false).length ?? Number(trace?.helperStarted ?? Boolean(trace?.model || trace?.usage));
    return count+1+helpers;
  },0);
}

export function taskAttemptsForPlan(run,plan,attempts) {
  const earlierIds=new Set(run.plans.filter(item=>item.rev<plan.rev)
    .flatMap(item=>item.tasks.flatMap(task=>task.attempts.map(attempt=>attempt.id))));
  return attempts.filter(attempt=>attempt.planSeq==null ? !earlierIds.has(attempt.id) : attempt.planSeq===plan.rev);
}

export function roleAttemptsForRevision(run,phase,revision) {
  const plan=run.plans.find(item=>item.rev===revision);
  if (phase==='planner') return plan ? plannerAttemptsForPlan(run,plan) :
    run.plannerAttempts.filter(item=>(item.targetPlanVer ?? ((item.planSeq ?? 0)+1))===revision);
  if (!plan) return [];
  const repair=plan===run.plans.at(-1) ? (run.closeout?.repair?.attempts ?? []) : [];
  return taskAttemptsForPlan(run,plan,[...plan.tasks.flatMap(task=>task.attempts),...repair]);
}

// Prefer the dispatch receipt. Legacy events only have the time and sometimes a task prefix.
export function logOrigin(run,e){
  if(e.kind==='resumed'&&!e.attemptId&&run.events){
    const i=run.events.indexOf(e);
    const previous=i>0&&run.events.slice(0,i).findLast(x=>['resumed','execution-paused'].includes(x.kind));
    if(previous?.kind==='execution-paused'&&previous.attemptId)e={...e,taskId:previous.taskId,attemptId:previous.attemptId,role:previous.role};
  }
  const plans=run.plans??[], planners=run.plannerAttempts??[];
  const planner=e.attemptId&&planners.find(a=>a.id===e.attemptId);
  const seq=planner?.planVer??planner?.targetPlanVer??e.planSeq;
  let plan=plans.find(p=>p.rev===seq),task,attempt;
  if(e.attemptId&&!planner){
    for(const p of plans){
      const t=p.tasks.find(t=>t.attempts?.some(a=>a.id===e.attemptId));
      if(!t)continue;
      attempt=t.attempts.find(a=>a.id===e.attemptId);
      plan=plans.find(v=>v.rev===attempt.planSeq)??p;
      task=plan.tasks.find(x=>x.id===t.id);
      break;
    }
  }
  if(!plan && seq==null){
    const published=planners.filter(a=>a.planVer!=null&&Date.parse(a.finishedAt)<=Date.parse(e.at)).at(-1);
    plan=plans.find(p=>p.rev===published?.planVer);
  }
  const prefix=e.message?.split(' · ')[0];
  task??=plan?.tasks.find(t=>t.id===(e.taskId??prefix));
  const role=e.role??(e.kind?.startsWith('designer-')?'Designer':planner?'planner':attempt?.phase??
    (task&&e.message?.startsWith(task.id+' · Actor 候选 ')?'actor':/^激活计划 /.test(e.message)?'planner':'Controller'));
  const c=plan?.version??e.version;
  const version=c?'epoch '+c.epoch+' / ver '+c.ver+' / rev '+c.rev:'epoch '+(run.designRev-1)+(planner?' · 待发布':'');
  return {plan,task,role,version};
}
