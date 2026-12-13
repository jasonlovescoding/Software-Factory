import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunners } from '../src/runners.mjs';
import { openController, modelTickets } from '../src/controller.mjs';

test('model catalog, ordered tickets and role selections agree',()=>{
  const ctl=openController(':memory:',()=>{});
  try {
    const preferred=modelTickets.map(item=>item.id).reverse();
    assert.deepEqual(ctl.reorder(preferred),preferred);
    assert.deepEqual(ctl.ladder(),preferred);
    assert.throws(()=>ctl.reorder(preferred.slice(1)));
    assert.throws(()=>ctl.configureDispatch({roles:{actor:{provider:'deepseek',model:'gpt-6.2-sol'}}}));
  } finally {ctl.close();}
});

test('probe checks authenticated catalog without running inference',async()=>{
  let code=200;
  const runners=createRunners({fetcher:async(url, options)=>{
    assert.equal(url,'https://api.deepseek.com/models');
    assert.equal(options.headers.Authorization,'Bearer test-key');
    return Response.json({data:[{id:'deepseek-flash'}]},{status:code});
  }});
  runners.configure('deepseek',{key:'test-key'});
  assert.equal((await runners.probe('deepseek','deepseek-flash')).state,'ok');
  assert.equal((await runners.probe('deepseek','absent')).state,'warning');
  code=401;
  assert.equal((await runners.probe('deepseek','deepseek-flash')).state,'error');
});
test('routes lighter tasks, delegates below the role ceiling, and counts every request',async()=>{
  const calls=[];
  const runner=Object.assign(async(phase, context, provider)=>{
    calls.push([phase,provider,context.modelProfile?.id]);
    if(context.helperInstruction) return {report:'helper evidence',usage:{total_tokens:12}};
    if(phase==='planner') return {plan:'# Test',tasks:[
      {id:'extract',title:'Extract',instruction:'Extract',criteria:'Has sources',
        routing:{actor:{ticket:'siliconflow',reason:'Short excerpt'}}},
      {id:'review',title:'Review',instruction:'Review',criteria:'Has evidence',deps:['extract'],
        routing:{actor:{ticket:'astra-xhigh',reason:'Not allowed'}}},
    ]};
    if(phase==='critic') return {accepted:true,reason:'Evidence checked'};
    if(context.task.id==='review') return {report:'Final report'};
    if(context.delegatedEvidence) {
      assert.equal(context.delegatedEvidence.report,'helper evidence');
      return {report:'Final report using helper evidence',usage:{total_tokens:13}};
    }
    return {delegate:{ticket:'local',instruction:'Summarize supplied text',reason:'A simple extraction'},usage:{total_tokens:11}};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:{actor:{ticket:'deepseek',ceiling:'deepseek'}},maxCalls:10});
    const run=ctl.submit({title:'Routes',design:'Verify source evidence.',mode:'live'},[{id:'codex',model:'gpt-6.2-sol'}]);
    await ctl.drain();
    const state=ctl.get(run.id);
    assert.equal(state.state,'audit');
    assert.equal(state.calls,7);
    const [extract,review]=state.plans[0].tasks;
    assert.equal(extract.attempts[0].ticket,'siliconflow');
    assert.match(extract.attempts[0].routingReason,/工单覆盖/);
    assert.match(state.plans[0].orchestration,/"routing"/);
    assert.equal(extract.attempts.at(-1).routingReason,'全局默认');
    assert.equal(extract.attempts[0].delegation.ticket,'local');
    assert.equal(extract.attempts[0].usage.total_tokens,11);
    assert.equal(extract.attempts[0].delegation.usage.total_tokens,12);
    assert.equal(extract.attempts[0].delegation.continuationUsage.total_tokens,13);
    assert.equal(review.attempts[0].ticket,'deepseek');
    assert.equal(calls.filter(call=>call[1]==='local').length,1);
    assert.ok(calls.every(call=>call[2]!=='astra-xhigh'));
  } finally {ctl.close();}
});

test('denies a helper above the role ceiling and returns reason to the parent',async()=>{
  const providers=[];
  const runner=Object.assign(async(phase,context,provider)=>{
    providers.push(provider);
    if(phase==='planner' && !context.delegatedEvidence) return {delegate:{ticket:'astra-xhigh',instruction:'Try',reason:'Try'}};
    assert.match(context.delegatedEvidence.error,/超过上限/);
    return {needsDesign:'Insufficient evidence'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    const run=ctl.submit({title:'Denied',design:'Check the evidence.',mode:'live'},[{id:'codex',model:'gpt-6.2-sol'}]);
    await ctl.drain();
    const state=ctl.get(run.id);
    assert.equal(state.calls,2);
    assert.equal(state.plannerAttempts[0].delegation.status,'denied');
    assert.equal(state.plannerAttempts[0].ticket,'sol-medium');
    assert.deepEqual(providers,['codex','codex']);
  } finally {ctl.close();}
});
