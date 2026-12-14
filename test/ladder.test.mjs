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
  await assert.rejects(runners.discoverModels('local'),/不支持/);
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
    assert.match(extract.attempts[0].routingReason,/任务覆盖/);
    assert.match(state.plans[0].orchestration,/"routing"/);
    assert.equal(extract.attempts.at(-1).routingReason,'全局默认');
    assert.equal(extract.attempts[0].delegation.ticket,'local');
    assert.equal(extract.attempts[0].usage.total_tokens,11);
    assert.equal(extract.attempts[0].delegation.helpers[0].usage.total_tokens,12);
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

test('GLM low uses the shared ladder while the original ticket keeps provider defaults',async()=>{
  const requests=[];
  const runners=createRunners({glmFlash:{},fetcher:async(url,options)=>{
    assert.equal(url,'https://api.siliconflow.cn/v1/chat/completions');
    requests.push(JSON.parse(options.body));
    const content=JSON.stringify({report:'test'});
    if(requests.at(-1).stream) {
      const frame={choices:[{index:0,delta:{content},finish_reason:'stop'}]};
      return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
    }
    return Response.json({choices:[{message:{content}}]});
  }});
  const ctl=openController(':memory:',runners.run);
  try {
    runners.configure('siliconflow',{key:'test-key'});
    assert.ok(ctl.ladder().includes('siliconflow'));
    assert.ok(!ctl.ladder().includes('siliconflow-low'));
    ctl.changeLadder({action:'add',id:'siliconflow-low'});
    const low=modelTickets.find(ticket=>ticket.id==='siliconflow-low');
    const actor={ticket:low.id,provider:low.provider,model:low.model,effort:low.effort,ceiling:'sol-low'};
    assert.equal(ctl.configureDispatch({roles:{actor}}).roles.actor.effort,'low');
    assert.throws(()=>ctl.configureDispatch({roles:{actor:{...actor,effort:'medium'}}}),/未知推理强度/);
    await runners.run('actor',{helperInstruction:'Fixture',modelProfile:low},'siliconflow');
    await runners.run('actor',{helperInstruction:'Fixture',modelProfile:modelTickets.find(ticket=>ticket.id==='siliconflow')},'siliconflow');
    assert.equal(requests[0].reasoning_effort,'low');
    assert.equal(requests[0].stream,true);
    assert.equal(requests[1].stream,false);
    assert.equal(requests[0].enable_thinking,true);
    assert.equal(requests[1].reasoning_effort,undefined);
  } finally {ctl.close();}
});


test('ladder save allows distinct efforts but rejects duplicate variants and stale drafts',()=>{
  const ctl=openController(':memory:',()=>{});
  try {
    const previous=ctl.ladder();
    const {tickets}=ctl.updateModelCatalog('codex',[{model:'gpt-fixture',label:'Fixture',efforts:['low','max']}]);
    const [low,max]=tickets.filter(item=>item.model==='gpt-fixture');
    assert.throws(()=>ctl.replaceLadder({previous,order:[...previous,low.id,low.id]}),/不能重复/);
    assert.deepEqual(ctl.ladder(),previous);
    const order=[...previous,max.id,low.id];
    ctl.replaceLadder({previous,order});
    assert.deepEqual(ctl.ladder(),order);
    assert.throws(()=>ctl.replaceLadder({previous,order}),/已被修改/);
    assert.equal(ctl.configureDispatch({roles:{actor:{...max,ticket:max.id,ceiling:max.id}}}).roles.actor.effort,'max');
  } finally { ctl.close(); }
});

test('effort probe skips published variants, coalesces unknown models, and caches the result',async()=>{
  const bodies=[];
  let verifies=true;
  const runners=createRunners({fetcher:async(_url,request)=>{
    const body=JSON.parse(request.body);
    bodies.push(body);
    const reasoning=body.reasoning_effort && verifies?8:64;
    return Response.json({usage:{completion_tokens_details:{reasoning_tokens:reasoning}},
      choices:[{finish_reason:'stop',message:{content:'{"answer":7}'}}]});
  }});
  const ctl=openController(':memory:',runners.run);
  try {
    runners.configure('siliconflow',{key:'test-key'});
    ctl.updateModelCatalog('siliconflow',[{model:'fixture/observed'},{model:'fixture/unknown'}]);
    const resolve=model=>ctl.resolveEffort('siliconflow',model,runners.probeEffort);
    assert.equal((await resolve('zai-org/GLM-5.3-Flash')).status,'known');
    assert.equal(bodies.length,0);
    const results=await Promise.all([resolve('fixture/observed'),resolve('fixture/observed')]);
    assert.deepEqual(results.map(item=>item.status),['observed','observed']);
    assert.equal(bodies.length,2);
    assert.equal(bodies[1].reasoning_effort,'low');
    assert.equal((await resolve('fixture/observed')).status,'observed');
    assert.equal(bodies.length,2);
    const ticket=ctl.modelCatalog().tickets.find(item=>item.model==='fixture/observed' && item.effort==='low');
    ctl.changeLadder({action:'add',id:ticket.id});
    ctl.updateModelCatalog('siliconflow',[{model:'fixture/unknown'}]);
    assert.ok(ctl.ladder().includes(ticket.id));
    verifies=false;
    assert.equal((await resolve('fixture/unknown')).status,'inconclusive');
    assert.equal((await resolve('fixture/unknown')).status,'inconclusive');
    assert.equal(bodies.length,4);
    assert.ok(!ctl.modelCatalog().tickets.some(item=>item.model==='fixture/unknown' && item.effort));
  } finally {ctl.close();}
});

test('saving the ladder atomically migrates global role defaults and ceilings by rank',()=>{
  const ctl=openController(':memory:',()=>{});
  try {
    const previous=ctl.ladder();
    const previousRole=ctl.settings().roles.critic;
    const oldDefault=previous.indexOf('sol-low');
    const oldCeiling=previous.indexOf('sol-high');
    ctl.configureDispatch({roles:{critic:{...previousRole,model:'gpt-6.2-sol',ticket:'sol-low',ceiling:'sol-high'}},taskTokenBudget:100000});
    const original=ctl.submit({title:'Historical',design:'Frozen routing',mode:'live'},[{id:'codex',model:'gpt-6.2-sol'}]);
    const next=['deepseek','siliconflow'];
    ctl.replaceLadder({previous,order:next});
    const policy=ctl.settings();
    const critic=policy.roles.critic;
    assert.equal(critic.ticket,next[Math.min(oldDefault,next.length-1)]);
    assert.equal(critic.ceiling,next[Math.min(oldCeiling,next.length-1)]);
    const selected=modelTickets.find(ticket=>ticket.id===critic.ticket);
    assert.equal(critic.provider,selected.provider);
    assert.equal(critic.model,selected.model);
    assert.equal(critic.effort,selected.effort);
    assert.equal(policy.taskTokenBudget,100000);
    assert.equal(ctl.get(original.id).policy.roles.critic.ticket,'sol-low');
  } finally {ctl.close();}
});

test('Actor at its round cap hands its report to Critic through normal review',async()=>{
  const runner=Object.assign(async(phase,context)=>{
    if (phase==='planner') return {plan:'# Plan',tasks:[{id:'first',title:'First',instruction:'Collect',criteria:'Evidence'}]};
    if (phase==='actor') return {report:'Saved evidence',request:{turnsCompleted:1},usage:{total_tokens:300}};
    assert.equal(context.task.report,'Saved evidence');
    assert.deepEqual(context.actorProtection,{kind:'rounds',limit:1});
    return {accepted:true,reason:'Verified'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:{actor:{protection:{rounds:1,tokens:400}}}});
    const run=ctl.submit({title:'Protection',design:'Test handoff',mode:'live'},[]);
    await ctl.drain();
    const result=ctl.get(run.id);
    const task=result.plans.at(-1).tasks[0];
    assert.equal(task.state,'accepted');
    assert.equal(task.redoes,0);
    assert.equal(task.attempts[0].usage.total_tokens,300);
    assert.ok(task.attempts[0].startedAt && task.attempts[0].finishedAt);
  } finally {ctl.close();}
});

test('Critic protection preserves Actor evidence and pauses for Designer without a redo',async()=>{
  const runner=Object.assign(async(phase,context)=>{
    if (phase==='planner' && context.failures?.length) {
      assert.fail('Critic execution protection must not redispatch Planner');
    }
    if (phase==='planner') return {plan:'# Plan',tasks:[{id:'first',title:'First',instruction:'Collect',criteria:'Evidence'}]};
    if (phase==='actor') return {report:'Saved evidence'};
    return {accepted:true,reason:'Unfinished',request:{turnsCompleted:1}};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:{critic:{protection:{rounds:1}}}});
    const run=ctl.submit({title:'Review guard',design:'Test replan',mode:'live'},[]);
    await ctl.drain();
    const result=ctl.get(run.id);
    assert.equal(result.state,'waiting');
    assert.equal(result.plans[0].tasks[0].redoes,0);
    assert.equal(result.plans[0].tasks[0].report,'Saved evidence');
    assert.equal(result.interventions[0].role,'critic');
  } finally {ctl.close();}
});

test('Planner wall limit is a precise Designer escalation',async()=>{
  const runner=Object.assign(async(_phase,_context,{},{signal}={})=>{
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  const keepAlive=setInterval(()=>{},100);
  try {
    ctl.configureDispatch({roles:{planner:{protection:{seconds:1}}}});
    const run=ctl.submit({title:'Wall guard',design:'Wait',mode:'live'},[]);
    await ctl.drain();
    const result=ctl.get(run.id);
    assert.equal(result.state,'waiting');
    assert.equal(result.plannerAttempts[0].diagnostic.code,'execution-protection-time');
  } finally {clearInterval(keepAlive);ctl.close();}
});

test('accepts a node redo limit above three for both live and fixed runs',()=>{
  const ctl=openController(':memory:',()=>{});
  try {
    assert.equal(ctl.configureDispatch({maxRedoes:6}).maxRedoes,6);
    assert.equal(ctl.submit({title:'Live',design:'Check redo settings',mode:'live'},[]).maxRedoes,6);
    assert.equal(ctl.submit({title:'Fixed',design:'Check redo settings',mode:'fixed',maxRedoes:6}).maxRedoes,6);
    assert.throws(()=>ctl.configureDispatch({maxRedoes:-1}),/不小于/);
  } finally {ctl.close();}
});

test('Designer names are resolved by stable session ID and refresh across design revisions',()=>{
  const id='00000000-0000-7000-8000-000000000101';
  const other='10000000-0000-7000-8000-000000000001';
  const titles=new Map([[id,'First title'],[other,'Other thread']]);
  const ctl=openController(':memory:',()=>{}, {designerTitles:titles});
  try {
    const first=ctl.submit({title:'Design title',design:'Draft'});
    const bound=ctl.bindDesigner(first.id,id);
    assert.equal(bound.designerName,'First title');
    const second=ctl.submit({title:'Updated design title',design:'Next',previousId:first.id});
    assert.equal(second.designerThreadId,id);
    assert.throws(()=>ctl.bindDesigner(second.id,other),/已绑定/);
    titles.set(id,'Latest title');
    ctl.syncDesignerNames();
    assert.equal(ctl.get(first.id).designerName,'Latest title');
    assert.equal(ctl.get(second.id).designerName,'Latest title');
    assert.equal(ctl.get(second.id).title,'Updated design title');
  } finally {ctl.close();}
});

test('visual choices use explicit image inputs and preserve Codex effort',()=>{
 const ctl=openController(':memory:',Object.assign(async()=>({}),{available:()=>true}));
 try{
  ctl.updateModelCatalog('codex',[{model:'gpt-test',efforts:['low','high'],imageInput:true},{model:'unknown'}]);
  const choices=ctl.visualOptions().filter(x=>x.provider==='codex');
  assert.deepEqual(choices.map(x=>x.value),['codex:gpt-test:low','codex:gpt-test:high']);
  ctl.configureDispatch({visionModel:choices[0].value});
  assert.equal(ctl.settings().visionModel,'codex:gpt-test:low');
  ctl.updateModelCatalog('codex',[{model:'gpt-test',efforts:['low'],imageInput:false}]);
  assert.ok(!ctl.visualOptions().some(x=>x.provider==='codex'));
 }finally{ctl.close()}
});
