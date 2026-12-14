import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizedUsage, summarizeUsage, observedColumns, budgetStatus, plannerAttemptsForPlan } from '../web/usage.mjs';

test('counts input once and preserves unknown token totals',()=>{
  assert.deepEqual(normalizedUsage({input_tokens:120,cached_input_tokens:90,output_tokens:35,reasoning_output_tokens:15}),
    {input:120,cached:90,output:35,total:155});
  assert.deepEqual(normalizedUsage({prompt_tokens:200,completion_tokens:80,prompt_tokens_details:{cached_tokens:50},total_tokens:280}),
    {input:200,cached:50,output:80,total:280});
  assert.equal(normalizedUsage({input_tokens:100}).total,null);
  assert.equal(normalizedUsage(null).total,null);
});

test('groups requests by actual provider and by the historic role default and ranks tasks',()=>{
  const usage=n=>({input_tokens:n,output_tokens:0});
  const run={
    mode:'live',dispatchRev:2,routes:{actor:'codex',critic:'codex'},
    dispatchHistory:[
      {rev:1,routes:{actor:'deepseek',critic:'codex'}},
      {rev:2,routes:{actor:'codex',critic:'codex'}},
    ],
    plannerAttempts:[],
    plans:[{rev:1,tasks:[
      {id:'small',attempts:[{provider:'deepseek',phase:'actor',dispatchRev:1,usage:usage(10)}]},
      {id:'large',attempts:[{provider:'operator',phase:'actor'},{provider:'siliconflow',phase:'actor',dispatchRev:1,usage:usage(40),
        delegation:{provider:'local',helperStarted:true,continuationStarted:true,usage:usage(30),continuationUsage:usage(15)}}]},
      {id:'missing',attempts:[{provider:'codex',phase:'critic',dispatchRev:2}]},
    ]}],
  };
  const report=summarizeUsage([run]);
  assert.equal(report.total.calls,5);
  assert.equal(report.total.withTotal,4);
  assert.equal(report.total.total,95);
  assert.equal(report.providers.find(p=>p.provider==='deepseek').expected,4);
  assert.equal(report.providers.find(p=>p.provider==='local').total,30);
  assert.deepEqual(report.tasks.map(row=>[row.task.id,row.total,row.median]),[['large',85,47.5],['small',10,47.5],['missing',null,47.5]]);
});
test('metrics aggregate across a task with partial coverage and break down by actual role and model',()=>{
  const run={plans:[{rev:1,tasks:[{id:'example',attempts:[
    {provider:'codex',phase:'critic',model:'sol',status:'finished',usage:{total_tokens:50},request:{durationMs:100,
      promptChars:25,turnsCompleted:1,toolItems:{command_execution:2}}},
    {provider:'deepseek',phase:'actor',model:'flash',status:'error'},
  ]}]}]};
  const result=summarizeUsage([run]);
  assert.equal(result.total.calls,2);
  assert.equal(result.total.withDuration,1);
  assert.equal(result.total.durationMs,100);
  assert.equal(result.total.turnsCompleted,1);
  assert.equal(result.total.toolItems,2);
  assert.equal(result.total.errored,1);
  assert.deepEqual(result.roleModels.map(row=>[row.phase,row.model,row.promptChars]),[['critic','sol',25],['actor','flash',null]]);
});

test('empty metrics are omitted and legitimate zeroes are retained',()=>{
  const columns=[{key:'durationMs'},{key:'turnsStarted'}];
  assert.deepEqual(observedColumns([{durationMs:null}],columns),[]);
  assert.deepEqual(observedColumns([{durationMs:0,turnsStarted:0}],columns),columns);
});

test('same Planner model aggregates across reasoning efforts',()=>{
  const source={provider:'codex',phase:'planner',model:'gpt-6.2-sol'};
  const {roleModels,roles}=summarizeUsage([{plans:[],plannerAttempts:[
    {...source,effort:'medium',usage:{total_tokens:100}},{...source,effort:'medium',usage:{total_tokens:50}},{...source,effort:'low',usage:{total_tokens:25}}
  ]}]);
  assert.deepEqual(roleModels.map(row=>[row.model,row.calls,row.total]),[['gpt-6.2-sol',3,175]]);
  assert.deepEqual(roles.map(row=>[row.phase,row.calls]),[['planner',3]]);
});

test('observation distinguishes confirmed threshold hits from incomplete or missing usage',()=>{
  const budget=100;
  assert.equal(budgetStatus({total:100,withTotal:1,calls:2},budget).label,'已触线');
  assert.equal(budgetStatus({total:40,withTotal:1,calls:2},budget).label,'已知值未触线 · 数据不全');
  assert.equal(budgetStatus({total:null,withTotal:0,calls:2},budget).label,'未上报');
  assert.equal(budgetStatus({total:0,withTotal:2,calls:2},budget).label,'未触线');
  assert.equal(budgetStatus({total:200,withTotal:2,calls:2},0),null);
});


test('Planner attempts follow the DAG they publish, with safe legacy attribution',()=>{
  const plans=[{rev:1},{rev:2}];
  const first={status:'finished'},second={status:'finished'};
  const known={status:'finished',planVer:2,targetPlanVer:2};
  const error={status:'error',targetPlanVer:2};
  assert.deepEqual(plannerAttemptsForPlan({plans,plannerAttempts:[first,second]},plans[1]),[second]);
  assert.deepEqual(plannerAttemptsForPlan({plans,plannerAttempts:[first]},plans[1]),[]);
  assert.deepEqual(plannerAttemptsForPlan({plans,plannerAttempts:[first,error,known]},plans[1]),[error,known]);
  assert.deepEqual(plannerAttemptsForPlan({plans,plannerAttempts:[first,error,known]},plans[0]),[first]);
});

test('estimates token fees by actual provider, retaining currencies and excluding subscription usage',()=>{
  const attempts=[
    {id:'a',phase:'actor',provider:'siliconflow',model:'zai-org/GLM-5.3-Flash',usage:{prompt_tokens:1_000_000,prompt_cache_hit_tokens:500_000,completion_tokens:1_000_000}},
    {id:'b',phase:'critic',provider:'deepseek',model:'deepseek-flash',usage:{prompt_tokens:0,completion_tokens:1_000_000}},
    {id:'c',phase:'planner',provider:'codex',model:'gpt-6.2-sol',usage:{input_tokens:1_000_000,output_tokens:1_000_000}},
    {id:'d',phase:'actor',provider:'siliconflow',model:'unknown'},
  ];
  const stats=summarizeUsage([{id:'run',plans:[{tasks:[{id:'task',attempts}]}]}]).total;
  assert.deepEqual(stats.costs.USD,{min:.6,max:1.2});
  assert.equal(stats.costs.CNY.min,3.315);
  assert.equal(stats.costs.CNY.max,3.315);
  assert.equal(stats.subscription,1);
  assert.equal(stats.unpriced,1);
});

test('price at dispatch remains reproducible when current prices differ',()=>{
  const older={id:'old-price',models:{deepseek:{'deepseek-flash':[[10,20,2]]}}};
  const attempt={id:'pricing',phase:'critic',provider:'deepseek',model:'deepseek-flash',pricingSnapshot:older,
    usage:{prompt_tokens:1_000_000,prompt_cache_hit_tokens:500_000,completion_tokens:0}};
  const {total}=summarizeUsage([{id:'run',plans:[{tasks:[{id:'task',attempts:[attempt]}]}]}]);
  assert.deepEqual(total.recordedCosts.USD,{min:6,max:6});
  assert.notDeepEqual(total.costs.USD,total.recordedCosts.USD);
});

test('logs bind retries and resumes to the original revision even if a task ID is reused',async()=>{
  const {logOrigin}=await import('../web/usage.mjs');
  const first={id:'x',number:1,attempts:[{id:'a',phase:'actor',planSeq:1}]};
  const run={plans:[{rev:1,version:{epoch:0,ver:0,rev:0},tasks:[first]},{rev:2,version:{epoch:0,ver:0,rev:1},tasks:[{...first,number:2}]}],
    events:[{kind:'execution-paused',attemptId:'a'},{kind:'resumed'}]};
  for(const e of run.events){
    const x=logOrigin(run,e);
    assert.equal(x.task.number,1);assert.equal(x.version,'epoch 0 / ver 0 / rev 0');assert.equal(x.role,'actor');
  }
});
