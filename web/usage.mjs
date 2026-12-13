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
    if (!provider || ['operator','fixed'].includes(provider)) continue;
    const snapshot=run.dispatchHistory?.find(item=>item.rev===(attempt.dispatchRev ?? 1));
    const settings=snapshot ?? (run.dispatchRev>1 ? {} : run);
    const expected=settings.policy?.roles?.[attempt.phase]?.provider ?? settings.routes?.[attempt.phase];
    const track=(service,usage,request,model,outcome,effort)=>calls.push({provider:service ?? 'unknown',phase:attempt.phase,expected,model,outcome,effort,
      tokens:normalizedUsage(usage),request});
    track(provider,attempt.usage,attempt.request,attempt.model,attempt.primaryOutcome ?? attempt.status,attempt.effort);
    const child=attempt.delegation;
    if (!child) continue;
    const helper=child.helperStarted ?? Boolean(child.model || child.usage);
    if (helper) {
      const order=run.dispatchHistory?.find(item=>item.rev===child.dispatchRev)?.ticketOrder ?? run.ticketOrder;
      track(child.provider ?? order?.find(item=>item.id===child.ticket)?.provider,child.usage,child.request,child.model,child.status,child.effort);
    }
    if (child.continuationStarted ?? (helper ? child.calls>1 : child.calls>0)) track(provider,child.continuationUsage,child.continuationRequest,attempt.model,attempt.status,attempt.effort);
  }
  return calls;
}

export function countRequests(requests) {
  const stats={calls:requests.length,withTotal:0,input:null,cached:null,output:null,total:null,durationMs:null,
    withDuration:0,promptChars:null,turnsStarted:null,turnsCompleted:null,turnsFailed:null,toolItems:null,errored:0};
  for (const request of requests) {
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
    for (const plan of run.plans) {
      const rows=plan.tasks.map(task=>{
        const requests=modelRequests(task.attempts,run);
        calls.push(...requests);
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
    const key=JSON.stringify([call.phase,call.provider,call.model,call.effort]);
    if (!byRoleModel.has(key)) byRoleModel.set(key,{phase:call.phase,provider:call.provider,model:call.model,effort:call.effort,requests:[]});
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
