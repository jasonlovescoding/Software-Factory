import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunners } from '../src/runners.mjs';
import { openController, modelTickets } from '../src/controller.mjs';

test('model catalog, ordered tickets and role selections agree',()=>{
  const ctl=openController(':memory:',()=>{});
  try {
    const preferred=ctl.ladder().reverse();
    assert.deepEqual(ctl.reorder(preferred),preferred);
    assert.deepEqual(ctl.ladder(),preferred);
    assert.throws(()=>ctl.reorder(preferred.slice(1)));
    assert.throws(()=>ctl.configureDispatch({roles:{actor:{provider:'deepseek',model:'gpt-6.2-sol'}}}));
  } finally {ctl.close();}
});

test('model pool adds once, protects role references and removes a model without changing snapshots',()=>{
  const ctl=openController(':memory:',()=>{});
  try {
    assert.ok(modelTickets.some(item=>item.id==='sf-qwen35' && item.provider==='siliconflow'));
    assert.ok(!ctl.ladder().includes('sf-qwen35'));
    ctl.changeLadder({action:'add',id:'sf-qwen35'});
    assert.throws(()=>ctl.changeLadder({action:'add',id:'sf-qwen35'}),/已在梯度/);
    const run=ctl.submit({title:'Frozen list',design:'Check registry',mode:'live'},[{id:'deepseek',model:'deepseek-flash'}]);
    assert.throws(()=>ctl.changeLadder({action:'remove',id:'deepseek'}),/仍使用/);
    ctl.changeLadder({action:'remove',id:'sf-qwen35'});
    assert.ok(!ctl.ladder().includes('sf-qwen35'));
    assert.ok(ctl.get(run.id).ticketOrder.some(item=>item.id==='sf-qwen35'));
    assert.throws(()=>ctl.reorder([...ctl.ladder(),'sf-qwen35']),/每张票卡/);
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

test('authenticated catalog refresh filters chat models and lets users add a deduplicated model explicitly',async()=>{
  let models=['Qwen/Qwen3.5-35B-A3B','test/chat-model','test/chat-model'];
  const runners=createRunners({fetcher:async(url,options)=>{
    if (url.includes('siliconflow')) {
      assert.equal(url,'https://api.siliconflow.cn/v1/models?type=text&sub_type=chat');
      assert.equal(options.headers.Authorization,'Bearer fixture-key');
      return Response.json({data:models.map(id=>({id}))});
    }
    assert.equal(url,'https://api.deepseek.com/models');
    return Response.json({data:[{id:'deepseek-v4-pro',name:'DeepSeek V4 Pro',output_modalities:['text']},
      {id:'not-chat',output_modalities:['audio']}]});
  }});
  await assert.rejects(runners.discoverModels('siliconflow'),/API Key/);
  await assert.rejects(runners.discoverModels('codex'),/不支持/);
  runners.configure('siliconflow',{key:'fixture-key'});
  runners.configure('deepseek',{key:'fixture-key'});
  const ctl=openController(':memory:',runners.run);
  try {
    const prior=ctl.ladder();
    const first=ctl.updateModelCatalog('siliconflow',await runners.discoverModels('siliconflow'));
    assert.deepEqual(ctl.ladder(),prior);
    assert.equal(first.tickets.filter(ticket=>ticket.model==='Qwen/Qwen3.5-35B-A3B').length,1);
    const candidates=first.tickets.filter(ticket=>ticket.model==='test/chat-model');
    assert.equal(candidates.length,1);
    const ticket=candidates[0];
    ctl.changeLadder({action:'add',id:ticket.id});
    ctl.configureDispatch({roles:{actor:{ticket:ticket.id,provider:ticket.provider,model:ticket.model}}});
    const {id}=ctl.submit({title:'Discovered model',design:'Validate catalog route',mode:'live'},runners.list());
    assert.equal(ctl.get(id).policy.roles.actor.model,'test/chat-model');
    models=[];
    ctl.updateModelCatalog('siliconflow',await runners.discoverModels('siliconflow'));
    assert.ok(ctl.ladder().includes(ticket.id));
    assert.ok(ctl.modelCatalog().tickets.some(item=>item.id===ticket.id));
    const deepseek=await runners.discoverModels('deepseek');
    assert.deepEqual(deepseek,[{model:'deepseek-v4-pro',label:'DeepSeek V4 Pro'}]);
  } finally {ctl.close();}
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
