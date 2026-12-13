import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizedUsage, summarizeUsage, observedColumns, budgetStatus } from '../web/usage.mjs';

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

test('same Planner model and effort aggregate, distinct efforts produce separate rows',()=>{
  const source={provider:'codex',phase:'planner',model:'gpt-6.2-sol'};
  const {roleModels,roles}=summarizeUsage([{plans:[],plannerAttempts:[
    {...source,effort:'medium'},{...source,effort:'medium'},{...source,effort:'low'}
  ]}]);
  assert.deepEqual(roleModels.map(row=>[row.effort,row.calls]),[['medium',2],['low',1]]);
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
