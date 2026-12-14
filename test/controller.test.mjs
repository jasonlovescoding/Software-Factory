import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { fixedRunner } from '../src/runners.mjs';
import { taskDisplayState } from '../src/task-artifacts.mjs';
import { paidRatesUsd } from '../web/usage.mjs';

const design = '# Feature\n\nTest evidence upload.\n\n## Success\nVerify the report.';

test('operator pause persists across in-flight delivery and restart, with exact resume',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'operator-stop-'));
  const file=join(folder,'db.sqlite');
  const phases=[];
  let release;
  const barrier=new Promise(resolve=>{release=resolve;});
  const runner=Object.assign(async phase=>{
    phases.push(phase);
    if(phase==='planner') return {plan:'Plan',tasks:[{id:'report',title:'Report',instruction:'Check',criteria:'Evidence'}]};
    if(phase==='actor') {await barrier; return {report:'Saved report'};}
    return {accepted:true,reason:'Verified'};
  },{available:()=>true});
  let ctl=openController(file,runner);
  try {
    const {id}=ctl.submit({title:'Stop',design});
    await Promise.all(ctl.dispatchReady());
    const jobs=ctl.dispatchReady();
    const pause=ctl.pause({id,planRev:1,note:'Hold at delivery'});
    release();
    await Promise.all(jobs);
    ctl.close();
    ctl=openController(file,runner);
    await ctl.drain();
    assert.deepEqual(phases,['planner','actor']);
    assert.equal(ctl.get(id).plans[0].tasks[0].state,'submitted');
    assert.throws(()=>ctl.resume(id),/暂停记录/);
    ctl.resume(id,{pauseId:pause.id});
    assert.throws(()=>ctl.resume(id,{pauseId:pause.id}),/暂停记录/);
    await ctl.drain();
    assert.deepEqual(phases,['planner','actor','critic']);
    assert.equal(ctl.get(id).state,'audit');
  } finally {ctl.close();rmSync(folder,{recursive:true,force:true});}
});

test('Actor, helper and handoff share a deadline and the handoff spends only the remaining budget',async()=>{
  const calls=[];
  const runner=Object.assign(async(phase,ctx,provider,{signal}={})=>{
    if(phase==='planner') return {plan:'Plan',tasks:[{id:'budget',title:'Budget',instruction:'Report',criteria:'Evidence'}]};
    if(phase==='critic') return {accepted:true,reason:'Verified'};
    const usage={prompt_tokens:100,completion_tokens:10};
    calls.push({signal,cap:ctx.maxOutputTokens});
    if(ctx.helperInstruction) return {report:'Evidence'.repeat(100),usage};
    if(ctx.delegatedEvidence) {
      assert.ok(JSON.stringify(ctx.delegatedEvidence).includes('Evidence'.repeat(100)));
      return {report:'Evidence',usage};
    }
    return {delegates:[{ticket:'siliconflow',instruction:'Verify source',reason:'Independent check'}],usage};
  },{available:()=>true,paidRequestShape:(_phase,ctx)=>({model:ctx.modelProfile.model,inputTokens:100,outputCap:Infinity})});
  const ctl=openController(':memory:',runner);
  try {
    const tokens=600,costMicros=350;
    ctl.configureDispatch({roles:{actor:{ticket:'deepseek',protection:{seconds:60,tokens,costMicros}}}});
    const run=ctl.submit({title:'Budget and deadline',design,mode:'live'},[
      {id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'},{id:'siliconflow',model:'zai-org/GLM-5.3-Flash'},
    ]);
    await ctl.drain();
    const done=ctl.get(run.id);
    assert.equal(done.state,'audit',done.notice);
    assert.equal(calls.length,3);
    assert.ok(calls.every(call=>call.signal===calls[0].signal));
    const attempt=done.plans[0].tasks[0].attempts[0];
    const [primary,helper,final]=attempt.costLedger;
    const rates=paidRatesUsd(final.provider,final.model,attempt.pricingSnapshot);
    const affordable=Math.floor((costMicros-primary.amountMicros-helper.amountMicros-Math.ceil(100*rates.input))/rates.output);
    assert.equal(calls[2].cap,Math.min(tokens-220-100,affordable));
    assert.equal(final.maxOutputTokens,calls[2].cap);
  } finally {ctl.close();}
});

test('rejects, recovers an interrupted attempt, runs dependencies and waits for Audit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-'));
  const db = join(dir, 'state.sqlite');
  let ctl = openController(db, fixedRunner);
  try {
    const run = ctl.submit({ title: 'Fixture', design });
    await ctl.tick();
    assert.equal(ctl.get(run.id).plans.length, 1);
    await ctl.tick();
    await ctl.tick();
    assert.equal(ctl.get(run.id).plans[0].tasks[0].redoes, 1);

    let claimed;
    const hanging = Object.assign(async () => new Promise(() => {}), { available: () => true });
    ctl.close();
    ctl = openController(db, hanging);
    void ctl.tick();
    claimed = ctl.get(run.id).plans[0].tasks.find(task => task.state === 'acting');
    assert.ok(claimed);
    ctl.close();

    ctl = openController(db, fixedRunner);
    assert.equal(ctl.get(run.id).plans[0].tasks[0].state, 'ready');
    await ctl.drain();
    const review = ctl.get(run.id);
    assert.equal(review.state, 'audit');
    assert.ok(review.plans[0].tasks.every(task => task.state === 'accepted'));
    assert.match(review.events.map(event => event.message).join(' '), /恢复/);
    assert.throws(() => ctl.audit(run.id, 1, false, ''), /验收意见/);
    ctl.audit(run.id, 1, true, 'Reports checked');
    assert.equal(ctl.get(run.id).state, 'done');
    assert.ok(ctl.archive(run.id, true).archivedAt);
    assert.throws(() => ctl.submit({ title: 'Archived', design, previousId: run.id }), /最新/);
    assert.equal(ctl.archive(run.id, false).archivedAt, undefined);
  } finally {
    ctl.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blocks a full replacement after Critic rejection and preserves the previous evidence', async () => {
  const runner = Object.assign(async (phase, context) => {
    if (phase === 'critic' && context.planRev === 1) return { accepted: false, reason: 'Missing verified citation' };
    return fixedRunner(phase, context);
  }, { available: () => true });
  const ctl = openController(':memory:', runner);
  try {
    const run = ctl.submit({ title: 'Replan', design, maxRedoes: 0 });
    await ctl.drain();
    const result = ctl.get(run.id);
    assert.equal(result.state, 'needs_design');
    assert.equal(result.plans.length, 1);
    assert.match(result.plans[0].tasks[0].deliveryFailure.reason, /Missing verified citation/);
    assert.match(result.notice,/授权重写 plan.md/);
  } finally { ctl.close(); }
});

test('a slow Planner does not block the next run from using an available slot', async () => {
  let release;
  const runner = Object.assign(async (phase, context) => {
    if (phase === 'planner' && context.title === 'Slow') await new Promise(resolve => { release = resolve; });
    return fixedRunner(phase, context);
  }, { available: () => true });
  const ctl = openController(':memory:', runner);
  try {
    const slow = ctl.submit({ title: 'Slow', design });
    const active = ctl.tick();
    const next = ctl.submit({ title: 'Next', design });
    await ctl.tick();
    assert.equal(ctl.get(next.id).state, 'executing');
    assert.equal(ctl.get(slow.id).state, 'planning');
    release();
    await active;
    assert.equal(ctl.get(slow.id).state, 'executing');
  } finally { ctl.close(); }
});

test('snapshots global model profiles and enforces role caps independently of legacy shared limits', async () => {
  const seen = [];
  const runner = Object.assign(async (phase, context) => {
    seen.push([phase, context.modelProfile]);
    return fixedRunner(phase, context);
  }, {available: () => true});
  const ctl = openController(':memory:', runner);
  try {
    ctl.configureDispatch({maxCalls:1, taskCalls:1, roles:{planner:{provider:'codex',model:'gpt-6.2-sol',effort:'medium'}}});
    const run = ctl.submit({title:'Caps',design,mode:'live'});
    ctl.configureDispatch({taskCalls:4, roles:{planner:{provider:'codex',model:'gpt-6.2-astra'}}});
    await ctl.drain();
    assert.equal(seen[0][1].model,'gpt-6.2-sol');
    assert.equal(seen[0][1].effort,'medium');
    assert.equal(ctl.get(run.id).state,'audit');
    ctl.configureDispatch({roles:{actor:{maxCalls:1}}});
    const role = ctl.submit({title:'Role cap',design,mode:'live'});
    await ctl.drain();
    assert.equal(ctl.get(role.id).state,'audit');
  } finally { ctl.close(); }
});

test('persisted block binds the current review, report, and exactly one Designer receipt',async()=>{
  const designerId='00000000-0000-7000-8000-000000000101';
  const runner=Object.assign(async phase=>{
    if(phase==='planner') return {plan:'Plan',tasks:[{id:'evidence',title:'Evidence',instruction:'Produce evidence',criteria:'Check evidence'}]};
    if(phase==='actor') return {report:'Exact evidence'};
    throw new Error('Upstream unavailable');
  },{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[designerId,'Test Designer']])});
  try {
    const run=ctl.submit({title:'Blocked test',design,designerThreadId:designerId,mode:'live'});
    await ctl.drain();
    const paused=ctl.get(run.id);
    const [issue]=paused.interventions;
    const [actor,critic]=paused.plans[0].tasks[0].attempts;
    assert.equal(issue.attemptId,critic.id);
    assert.equal(critic.actorAttemptId,actor.id);
    assert.equal(issue.evidence.attemptId,actor.id);
    assert.equal(paused.events.find(event=>event.id===issue.eventId).kind,'execution-paused');
    const sent=[];
    const send=async payload=>{sent.push(payload);return {threadId:designerId,turnId:'test-turn'};};
    const body={id:run.id,interventionId:issue.id,reason:'ignored client reason'};
    assert.equal((await ctl.delegateInbox(body,send)).state,'delivered');
    assert.equal((await ctl.delegateInbox(body,send)).turnId,'test-turn');
    assert.equal(sent.length,1);
    assert.match(sent[0].prompt,/Upstream unavailable/);
    assert.doesNotMatch(sent[0].prompt,/ignored client reason/);
    ctl.resume(run.id);
    await assert.rejects(ctl.delegateInbox(body,send),/已结束/);
  } finally {ctl.close();}
});

test('cost protection reserves before paid dispatch and enforces the provider output cap',async()=>{
  const paid=[];
  const runner=Object.assign(async(phase,ctx,provider)=>{
    if(phase==='planner') return {plan:'Plan',tasks:[{id:'cost',title:'Cost',instruction:'Report',criteria:'Evidence'}]};
    if(phase==='actor') {
      paid.push(ctx.maxOutputTokens);
      return {report:'Evidence',usage:{prompt_tokens:100,completion_tokens:10}};
    }
    return {accepted:true,reason:'Valid'};
  },{available:()=>true,paidRequestShape:(_phase,ctx)=>({model:ctx.modelProfile.model,inputTokens:100,outputCap:2300})});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:{actor:{ticket:'deepseek',protection:{costMicros:20}}}});
    const denied=ctl.submit({title:'Denied',design,mode:'live'},[{id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'}]);
    await ctl.tick();await ctl.tick();
    const rejected=ctl.get(denied.id).plans[0].tasks[0].attempts[0];
    assert.equal(rejected.diagnostic.code,'execution-protection-cost');
    assert.deepEqual(paid,[]);
    ctl.configureDispatch({roles:{actor:{ticket:'deepseek',protection:{costMicros:100}}}});
    const allowed=ctl.submit({title:'Allowed',design,mode:'live'},[{id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'}]);
    await ctl.drain();
    const attempt=ctl.get(allowed.id).plans[0].tasks[0].attempts[0];
    assert.deepEqual(paid,[58]);
    assert.equal(attempt.costLedger[0].state,'settled');
    assert.equal(attempt.costLedger[0].amountMicros,42);
  } finally {ctl.close();}
});

test('more than three delegated tasks share the configured Actor concurrency',async()=>{
  let active=0, peak=0;
  const runner=Object.assign(async (phase,context)=>{
    if(phase==='planner') return {plan:'Plan',tasks:[{id:'mesh',title:'Mesh',instruction:'Report',criteria:'Evidence'}]};
    if(phase==='critic') return {accepted:true,reason:'Verified'};
    if(context.helperInstruction) {
      peak=Math.max(peak,++active);
      await new Promise(resolve=>setImmediate(resolve));
      active--;
      return {report:context.helperInstruction};
    }
    if(context.delegatedEvidence) {
      assert.equal(context.delegatedEvidence.length,6);
      return {report:'Evidence collected'};
    }
    return {delegates:Array.from({length:6},(_,index)=>({
      ticket:'deepseek',instruction:'Inspect evidence '+index,reason:'Independent source',
    }))};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:{actor:{ticket:'sol-low',ceiling:'sol-low',maxCalls:2}}});
    const run=ctl.submit({title:'Mesh without batch limit',design,mode:'live'},[
      {id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'},
    ]);
    await ctl.drain();
    assert.equal(ctl.get(run.id).state,'audit');
    assert.equal(peak,2);
  } finally {ctl.close();}
});

test('paid helper reservations survive missing usage and share Actor cost protection',async()=>{
  const actors=[];
  const runner=Object.assign(async(phase,ctx,provider)=>{
    if(phase==='planner') return {plan:'Plan',tasks:[{id:'mesh',title:'Mesh',instruction:'Report',criteria:'Evidence'}]};
    if(phase==='critic') return {accepted:true,reason:'Sufficient'};
    if(ctx.helperInstruction) {
      actors.push(provider);
      throw new Error('provider timed out before delivering usage');
    }
    if(ctx.delegatedEvidence!==undefined) {
      actors.push(ctx.finalizeOnly?'finalize':'continue');
      return {report:'Partial evidence and explicit gap'};
    }
    const task={ticket:'deepseek',instruction:'Verify evidence',reason:'Independent check'};
    return {delegates:[task,task]};
  },{available:()=>true,paidRequestShape:(_phase,ctx)=>({model:ctx.modelProfile.model,inputTokens:100,outputCap:100})});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:{actor:{ticket:'sol-low',ceiling:'sol-low',protection:{costMicros:32}}}});
    const run=ctl.submit({title:'Mesh',design,mode:'live'},[{id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'}]);
    await ctl.drain();
    const task=ctl.get(run.id).plans[0].tasks[0];
    assert.deepEqual(actors,['deepseek','finalize']);
    assert.equal(task.state,'accepted');
    assert.equal(task.attempts[0].costLedger[0].state,'reserved');
    assert.equal(task.attempts[0].costLedger[0].amountMicros,32);
    assert.equal(task.attempts[0].protectionReached.kind,'cost');
  } finally {ctl.close();}
});

test('a paid Actor budgets primary, helper and continuation together',async()=>{
  const calls=[];
  const runner=Object.assign(async (phase,ctx,provider)=>{
    if(phase==='planner') return {plan:'Plan',tasks:[{id:'fees',title:'Fees',instruction:'Produce',criteria:'Evidence'}]};
    if(phase==='critic') return {accepted:true,reason:'Accepted'};
    calls.push([provider,ctx.helperInstruction?'helper':ctx.delegatedEvidence?'continuation':'primary',ctx.maxOutputTokens]);
    const usage={prompt_tokens:100,completion_tokens:10};
    if(ctx.helperInstruction || ctx.delegatedEvidence) return {report:'Complete',usage};
    return {delegates:[{ticket:'siliconflow',instruction:'Check evidence',reason:'Independent check'}],usage};
  },{available:()=>true,paidRequestShape:(_phase,ctx)=>({model:ctx.modelProfile.model,inputTokens:100,outputCap:2300})});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:{actor:{ticket:'deepseek',protection:{costMicros:1200}}}});
    const run=ctl.submit({title:'Paid mesh',design,mode:'live'},[
      {id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'},{id:'siliconflow',model:'zai-org/GLM-5.3-Flash'}]);
    await ctl.drain();
    const task=ctl.get(run.id).plans[0].tasks[0];
    assert.equal(task.state,'accepted');
    assert.deepEqual(calls.map(row=>row.slice(0,2)),[['deepseek','primary'],['siliconflow','helper'],['deepseek','continuation']]);
    assert.equal(task.attempts[0].costLedger.length,3);
    assert.ok(task.attempts[0].costLedger.every(item=>item.state==='settled'));
    assert.ok(task.attempts[0].costLedger.reduce((sum,item)=>sum+item.amountMicros,0)<1200);
  } finally {ctl.close();}
});

test('Designer binding supports epoch zero, repeated replanning, and a new design epoch without rotating a grant',async()=>{
  const designer='00000000-0000-7000-8000-000000000101';
  const runner=Object.assign(async phase=>phase==='planner' ?
    {plan:'# Plan',tasks:[{id:'brief',title:'Brief',instruction:'Report',criteria:'Evidence'}]} :
    phase==='actor'?{report:'Report'}:{accepted:true,reason:'Evidence verified'},{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[designer,'Test Designer']])});
  try {
    ctl.configureDispatch({plannerRevisions:4});
    const providers=[{id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'}];
    const run=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'First design'},providers);
    await ctl.drain();
    for(const expectedPlanRev of [1,2]) {
      assert.throws(()=>ctl.submitDesignerAmendment(run.id,{designerThreadId:designer,expectedPlanRev:0,note:'Stale'}),/计划已变化/);
      ctl.submitDesignerAmendment(run.id,{designerThreadId:designer,expectedPlanRev,note:'Replan '+expectedPlanRev});
      await ctl.drain();
    }
    assert.deepEqual(ctl.get(run.id).plans.at(-1).version,{epoch:0,ver:2,rev:0});
    const next=ctl.submitDesignerDesign({id:run.id,designerThreadId:designer,expectedPlanRev:3,design:'Second design'},providers);
    await ctl.drain();
    assert.equal(next.previousId,run.id);
    assert.deepEqual(ctl.get(next.id).plans.at(-1).version,{epoch:1,ver:0,rev:0});
  } finally {ctl.close();}
});

test('automatic Designer wake sends only unresolved decisions within its window and only once',async()=>{
  const designer='00000000-0000-7000-8000-000000000101';
  const runner=Object.assign(async phase=>phase==='planner' ?
    {plan:'Plan',tasks:[{id:'report',title:'Report',instruction:'Report',criteria:'Evidence'}]} :
    phase==='actor'?{report:'Report'}:{accepted:true,reason:'Valid'},{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[designer,'Test Designer']])});
  const sent=[];
  const acknowledgement=Promise.withResolvers();
  const send=async item=>{sent.push(item);return acknowledgement.promise;};
  try {
    const run=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'Design'});
    ctl.configureDesignerWake(run.id,10);
    await ctl.tick();
    assert.deepEqual(await ctl.flushDesignerWake(send,'http://127.0.0.1:4247/'),[]);
    await ctl.drain();
    const waiting=ctl.get(run.id);
    assert.equal(waiting.interventions[0].kind,'audit');
    ctl.configureDesignerWake(run.id,0);
    assert.deepEqual(await ctl.flushDesignerWake(send,'http://127.0.0.1:4247/'),[]);
    ctl.configureDesignerWake(run.id,10);
    const base='http://127.0.0.1:4247/';
    await Promise.all([ctl.flushDesignerWake(send,base,{background:true}),ctl.flushDesignerWake(send,base,{background:true})]);
    assert.equal(ctl.get(run.id).designerInboxReceipts[0].state,'unconfirmed');
    acknowledgement.resolve({threadId:designer,turnId:'test-ack'});
    await new Promise(setImmediate);
    assert.equal(sent.length,1);
    assert.match(sent[0].prompt,/最终 Audit/);
    assert.match(sent[0].prompt,/designer-capabilities/);
    assert.equal(ctl.get(run.id).designerInboxReceipts[0].key,waiting.interventions[0].id);
    assert.equal(ctl.get(run.id).designerInboxReceipts[0].state,'delivered');
    assert.equal(ctl.get(run.id).state,'audit');
  } finally {ctl.close();}
});

test('a task requiring help shares one blocked status, inbox issue and Designer receipt',async()=>{
  const designer='00000000-0000-7000-8000-000000000103';
  const runner=Object.assign(async phase=>{
    if(phase==='planner') return {plan:'Plan',tasks:[
      {id:'upstream',title:'Upstream',instruction:'Report',criteria:'Evidence'},
      {id:'downstream',title:'Downstream',instruction:'Use report',criteria:'Evidence',deps:['upstream']},
    ]};
    throw Error('Injected failure needs a human');
  },{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[designer,'Test Designer']])});
  const sent=[];
  const send=async payload=>{
    sent.push(payload);
    return {threadId:designer,turnId:'ack'};
  };
  try {
    const {id}=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design});
    await ctl.drain();
    const run=ctl.get(id);
    const tasks=run.plans.at(-1).tasks;
    const issue=run.interventions[0];
    assert.equal(issue.taskId,'upstream');
    assert.equal(taskDisplayState(tasks[0],tasks,run),'blocked');
    assert.equal(taskDisplayState(tasks[1],tasks,run),'pending');
    await ctl.flushDesignerWake(send,'http://127.0.0.1:4193/');
    await ctl.flushDesignerWake(send,'http://127.0.0.1:4193/');
    assert.deepEqual(sent.map(item=>item.key),[issue.id]);
    assert.equal(ctl.get(id).designerInboxReceipts[0].key,issue.id);
  } finally {ctl.close();}
});

test('saving global dispatch updates active runs without resuming a paused run',async()=>{
  const runner=Object.assign(async()=>{throw Error('Not dispatched');},{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    const run=ctl.submit({title:'Global settings',design,mode:'live'});
    await ctl.tick();
    assert.equal(ctl.get(run.id).state,'waiting');
    const result=ctl.saveGlobalDispatch({roles:{actor:{protection:{costMicros:50000}}}});
    const updated=ctl.get(run.id);
    assert.equal(result.updatedRuns,1);
    assert.equal(updated.state,'waiting');
    assert.equal(updated.dispatchRev,2);
    assert.equal(updated.policy.roles.actor.protection.costMicros,50000);
  } finally {ctl.close();}
});

test('duty configure checks actual protection changes, including removal, without resetting routes',()=>{
  const thread=crypto.randomUUID();
  const ctl=openController(':memory:',()=>{},{designerTitles:new Map([[thread,'Designer']])});
  try {
    const initial=ctl.configureDispatch({roles:{actor:{ticket:'sol-low',ceiling:'sol-medium',
      maxCalls:12,protection:{seconds:120,rounds:10,tokens:1000,costMicros:200}}}});
    const run=ctl.submitDesignerDesign({designerThreadId:thread,expectedPlanRev:0,design});
    const lease=ctl.startDesignerDuty({id:run.id,designerThreadId:thread});
    function apply(requestId) {
      const {rev,fingerprint}=ctl.designerDutyStatus(lease).dispatchPreview;
      return ctl.designerDutyAction({id:run.id,token:lease.token,expectedPlanRev:0,requestId,
        action:'configure',expectedDispatchRev:rev,dispatchFingerprint:fingerprint,note:'Apply lower caps',evidence:['policy']});
    }
    for(const key of ['seconds','rounds','tokens','costMicros']) {
      ctl.configureDispatch({roles:{actor:{protection:{...initial.roles.actor.protection,[key]:0}}}});
      assert.throws(()=>apply(key),/提高执行保护/);
      assert.deepEqual(ctl.get(run.id).policy,JSON.parse(JSON.stringify(initial)));
    }
    ctl.configureDispatch({roles:{actor:{protection:{...initial.roles.actor.protection,costMicros:100}}}});
    assert.equal(apply('lower').decision.operation,'configure');
    const next=ctl.get(run.id).policy.roles.actor;
    assert.deepEqual(next,{...initial.roles.actor,protection:{...initial.roles.actor.protection,costMicros:100}});
  } finally {ctl.close();}
});

test('a duty follows an approved new design but an old Audit cannot approve the next epoch',async()=>{
  const thread=crypto.randomUUID();
  const runner=Object.assign(async phase=>phase==='planner' ?
    {plan:'Plan',tasks:[{id:'result',title:'Result',instruction:'Submit evidence',criteria:'Evidence exists'}]} :
    phase==='actor' ? {report:'Evidence'} : {accepted:true,reason:'Independent'},{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[thread,'Designer']])});
  try {
    const first=ctl.submitDesignerDesign({designerThreadId:thread,expectedPlanRev:0,design});
    const lease=ctl.startDesignerDuty({id:first.id,designerThreadId:thread});
    await ctl.drain();
    const approval={id:first.id,token:lease.token,action:'audit',accepted:true,expectedPlanRev:1,
      requestId:'previous',note:'Previous evidence',evidence:['old-report']};
    const next=ctl.submitDesignerDesign({id:first.id,designerThreadId:thread,expectedPlanRev:1,design:design+' New objective.'});
    await ctl.drain();
    const status=ctl.designerDutyStatus(lease);
    assert.equal(status.id,next.id);
    assert.equal(status.deadline,lease.deadline);
    assert.equal(status.planRev,1);
    assert.throws(()=>ctl.designerDutyAction(approval),/设计已变化/);
    await assert.rejects(ctl.designerDutyBrowserReplay(approval),/设计已变化/);
    assert.equal(ctl.get(next.id).state,'audit');
    const accepted=ctl.designerDutyAction({...approval,expectedRunId:next.id,requestId:'current',
      evidence:['new-report'],note:'Current evidence'});
    assert.equal(accepted.decision.runId,next.id);
    assert.equal(ctl.get(next.id).state,'done');
  } finally {ctl.close();}
});

test('Designer duty records decisions and only finishes on Controller Audit or its deadline',async()=>{
  const thread='00000000-0000-7000-8000-000000000101';
  const runner=Object.assign(async (phase,context)=>phase==='planner' ?
    {plan:'Plan',tasks:[{id:'result',title:'Result',instruction:'Submit evidence',criteria:'Evidence exists'}]} :
    phase==='actor' ? {report:'Evidence'} : {accepted:true,reason:'Checked evidence'},{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[thread,'Designer']])});
  try {
    const run=ctl.submitDesignerDesign({designerThreadId:thread,expectedPlanRev:0,design});
    const lease=ctl.startDesignerDuty({id:run.id,designerThreadId:thread});
    assert.equal(lease.pollMinutes,5);
    assert.ok(Date.parse(lease.deadline)-Date.now()>599*60_000);
    assert.throws(()=>ctl.designerDutyStatus({id:run.id,token:'wrong'}),/不符/);
    await ctl.drain();
    assert.equal(ctl.designerDutyStatus(lease).state,'active');
    const audit={id:run.id,token:lease.token,requestId:'audit',expectedPlanRev:1,
      action:'audit',accepted:true,note:'Verified registered report',evidence:['task-result-attempt-1.md']};
    assert.throws(()=>ctl.designerDutyAction({...audit,requestId:'stale',expectedPlanRev:0}),/计划已变化/);
    const accepted=ctl.designerDutyAction(audit);
    assert.equal(accepted.decision.state,'applied');
    const result=ctl.designerDutyStatus(lease);
    assert.equal(result.state,'audit');
    assert.equal(result.audit.accepted,true);
    assert.equal(result.audit.dutyId,lease.dutyId);
    assert.match(result.report,/task-result-attempt-1.md/);
    assert.equal(ctl.get(run.id).designerWake,undefined);
    assert.deepEqual(ctl.designerDutyAction(audit),accepted);
    assert.equal(accepted.decision.operation,'audit');
    assert.throws(()=>ctl.designerDutyAction({...audit,accepted:false}),/判断 ID/);
    assert.throws(()=>ctl.designerDutyAction({...audit,requestId:'after'}),/已结束/);

    const otherThread='00000000-0000-7000-8000-000000000104';
    const timedCtl=openController(':memory:',runner,{designerTitles:new Map([[otherThread,'Timed']])});
    try {
      const other=timedCtl.submitDesignerDesign({designerThreadId:otherThread,expectedPlanRev:0,design});
      const start=Date.now;
      const timed=timedCtl.startDesignerDuty({id:other.id,designerThreadId:otherThread,minutes:1});
      try {
        Date.now=()=>Date.parse(timed.deadline)+1;
        const expired=timedCtl.designerDutyStatus(timed);
        assert.equal(expired.state,'expired');
        assert.match(expired.report,/到期/);
      } finally { Date.now=start; }
    } finally {timedCtl.close();}
  } finally {ctl.close();}
});

test('managed Designer schedule stops polling and sends one independent closeout for expiry and Audit',async()=>{
  const thread='00000000-0000-7000-8000-000000000101';
  const otherThread='00000000-0000-7000-8000-000000000104';
  const runner=Object.assign(async phase=>phase==='planner' ?
    {plan:'Plan',tasks:[{id:'result',title:'Result',instruction:'Submit evidence',criteria:'Evidence exists'}]} :
    phase==='actor' ? {report:'Evidence'} : {accepted:true,reason:'Checked evidence'},{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[thread,'Designer'],[otherThread,'Audit Designer']])});
  const realNow=Date.now;
  let now=realNow();
  const received=[];
  const sender=async message=>{
    received.push(message);
    return {threadId:message.threadId,turnId:'turn-'+received.length};
  };
  const flush=()=>ctl.flushDesignerDutySchedule(sender,'http://127.0.0.1:1/');
  try {
    Date.now=()=>now;
    const first=ctl.submitDesignerDesign({designerThreadId:thread,expectedPlanRev:0,design});
    const timed=ctl.startDesignerDuty({id:first.id,designerThreadId:thread,minutes:10},{managedHeartbeat:true});
    now+=5*60_000;
    await flush();
    await flush();
    assert.equal(received.length,1);
    assert.ok(!received[0].key.endsWith(':report'));
    now=Date.parse(timed.deadline);
    await ctl.flushDesignerDutySchedule(async message=>{
      received.push(message);
      throw new Error('bridge unavailable');
    },'http://127.0.0.1:1/');
    assert.equal(ctl.get(first.id).designerDuty.state,'expired');
    assert.equal(received.length,2);
    now+=60_000;
    await flush();
    await flush();
    assert.equal(received.length,3);
    assert.equal(received[1].key,received[2].key);
    assert.ok(received[2].key.endsWith(':report'));
    assert.equal(ctl.designerDutyStatus(timed).state,'expired');

    const second=ctl.submitDesignerDesign({designerThreadId:otherThread,expectedPlanRev:0,design});
    const audited=ctl.startDesignerDuty({id:second.id,designerThreadId:otherThread},{managedHeartbeat:true});
    await ctl.drain();
    ctl.audit(second.id,1,true,'Verified exact report');
    await flush();
    now+=10*60_000;
    await flush();
    assert.equal(received.length,4);
    assert.equal(received[3].key,'designer-duty:'+audited.dutyId+':report');
    assert.equal(ctl.get(second.id).designerDuty.state,'audit');
    assert.ok(received.every(message=>!message.prompt.includes(audited.token) && !message.prompt.includes(timed.token)));
  } finally {
    Date.now=realNow;
    ctl.close();
  }
});

test('reconciles a completed Designer turn after restart without starting another turn',async t=>{
  t.mock.timers.enable({apis:['Date']});
  const dir=mkdtempSync(join(tmpdir(),'factory-wake-reconcile-'));
  const db=join(dir,'state.sqlite');
  const designer='00000000-0000-7000-8000-000000000105';
  const runner=Object.assign(async phase=>phase==='planner' ?
    {plan:'Plan',tasks:[{id:'report',title:'Report',instruction:'Report',criteria:'Evidence'}]} :
    phase==='actor'?{report:'Report'}:{accepted:true,reason:'Valid'},{available:()=>true});
  const open=()=>openController(db,runner,{designerTitles:new Map([[designer,'Test Designer']])});
  let ctl=open();
  const base='http://127.0.0.1:4279/';
  const turnId='00000000-0000-7000-8000-000000000106';
  let starts=0,reads=0;
  const sender=Object.assign(async()=>{starts++;throw Error('Sender lost its connection after turn completion');},{
    transport:'codex-app-server',
    async reconcile({key,threadId}) {
      reads++;
      assert.equal(threadId,designer);
      assert.equal(key,ctl.get(run.id).interventions[0].id);
      return {threadId,turnId,status:'completed'};
    },
  });
  let run;
  try {
    run=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'Isolated wake test.'});
    ctl.configureDesignerWake(run.id,10);
    await ctl.drain();
    assert.deepEqual(await ctl.flushDesignerWake(sender,base),[]);
    assert.equal(ctl.get(run.id).designerInboxReceipts[0].state,'unconfirmed');
    ctl.close();
    ctl=open();
    t.mock.timers.tick(5000);
    await Promise.all([ctl.flushDesignerWake(sender,base),ctl.flushDesignerWake(sender,base)]);
    assert.equal(starts,1);
    assert.equal(reads,1);
    assert.equal(ctl.get(run.id).designerInboxReceipts[0].turnId,turnId);
    assert.equal(ctl.get(run.id).designerInboxReceipts[0].turnStatus,'completed');
    assert.deepEqual(await ctl.flushDesignerWake(sender,base),[]);
    assert.equal(ctl.get(run.id).events.filter(event=>event.kind==='designer-handoff').length,1);
  } finally {
    ctl.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

for(const phase of ['planner','actor','critic']) test('unacknowledged live '+phase+' pauses after restart and recovers only the unfinished role',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'factory-interrupted-'));
  const db=join(dir,'test.sqlite');
  const calls=[];
  let hang=true;
  const runner=Object.assign(async role=>{
    calls.push(role);
    if(hang && role===phase) return new Promise(()=>{});
    if(role==='planner') return {plan:'Plan',tasks:[{id:'t',title:'Task',instruction:'Inspect',criteria:'Evidence'}]};
    if(role==='actor') return {report:'Original delivery'};
    return {accepted:true,reason:'Checked'};
  },{available:()=>true});
  let ctl=openController(db,runner);
  try {
    const {id}=ctl.submit({title:'Test',mode:'live',design});
    for(const role of ['planner','actor','critic']) {
      if(role===phase) break;
      await ctl.tick();
    }
    ctl.dispatchReady();
    await new Promise(done=>setImmediate(done));
    assert.equal(calls.at(-1),phase);
    ctl.close();
    hang=false;
    ctl=openController(db,runner);
    const count=calls.length;
    await ctl.drain();
    const held=ctl.get(id);
    assert.equal(calls.length,count);
    assert.equal(held.interventions.length,1);
    assert.match(held.interventions[0].reason,/未保存回执/);
    if(phase==='planner') ctl.resume(id);
    else {
      const issue=held.interventions[0];
      const request={id,planRev:1,taskId:'t',attemptId:issue.attemptId};
      assert.throws(()=>ctl.retryTask({...request,attemptId:'other'}));
      ctl.retryTask(request);
      assert.throws(()=>ctl.retryTask(request));
    }
    await ctl.drain();
    const done=ctl.get(id);
    assert.equal(done.state,'audit',done.notice);
    assert.equal(calls.filter(item=>item===phase).length,2);
    if(phase==='critic') assert.equal(calls.filter(item=>item==='actor').length,1);
    if(phase!=='planner') {
      const task=done.plans[0].tasks[0];
      const before=task.attempts.find(item=>item.status==='interrupted');
      assert.equal(before.recovery.state,'received');
      assert.equal(before.recovery.receiptAttemptId,task.attempts.find(item=>item.resumesAttemptId===before.id).id);
      assert.equal(task.redoes,0);
    }
  } finally {ctl.close();rmSync(dir,{recursive:true,force:true});}
});
for(const phase of ['actor','critic']) test('integration '+phase+' with unknown receipt waits for explicit recovery on the original base',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const dir=mkdtempSync(join(tmpdir(),'integration-recovery-'));
  const db=join(dir,'test.sqlite');
  let base='original';
  const lifecycle={fingerprint:'fixture',target:()=>({base}),close(){}};
  let ctl=openController(db,fixedRunner);
  try {
    const {id}=ctl.submit({title:'Integration',design});
    const run=ctl.get(id);ctl.close();
    const repair={state:phase==='actor'?'acting':'reviewing',attempts:[{phase,id:'unfinished',status:'running'}],
      integrated:{revision:'combined',repairRevision:'source'},artifact:{revision:'source'}};
    Object.assign(run,{mode:'live',state:'integration_conflict',audit:{accepted:true,revision:'feature'},
      lifecycle:'fixture',closeout:{target:{base},repair}});
    const sql=new DatabaseSync(db);
    sql.prepare('update runs set body=? where id=?').run(JSON.stringify(run),id);
    sql.close();
    ctl=openController(db,fixedRunner,{lifecycle});
    await ctl.drain();
    assert.equal(ctl.get(id).state,'merge_blocked');
    base='different';
    assert.throws(()=>ctl.prepareMerge(id),/基线/);
    base='original';
    const next=ctl.prepareMerge(id);
    assert.equal(next.closeout.repair.state,phase==='actor'?'ready':'submitted');
    assert.equal(next.closeout.repair.attempts.length,1);
    assert.equal(next.closeout.repair.attempts[0].recovery.state,'authorized');
  }finally{ctl.close();rmSync(dir,{recursive:true,force:true})}
});
for (const [label,verdict] of [
 ['unavailable check',{accepted:null,failure:{kind:'verification_unavailable',criterion:'Git'}}],
 ['missing evidence with no Actor action',{accepted:false,failure:{kind:'evidence_missing',criterion:'Git'}}],
 ['edit outside the report role',{accepted:false,failure:{kind:'evidence_missing',criterion:'Git',actorRemedy:{kind:'edit',path:'locked.mjs',instruction:'Edit'}}}],
]) test(label+' holds the original delivery for Critic without spending Actor rework',async()=>{
 const roles=[];
 const runner=Object.assign(async phase=>{
   roles.push(phase);
   if(phase==='planner')return {plan:'Verify',tasks:[{id:'check',title:'Check',instruction:'Read',criteria:'Verify blob'}]};
   if(phase==='actor')return {report:'Index'};
   if(roles.length===3)return {...verdict,reason:'Need Git blob'};
   return {accepted:true,reason:'Checked'};
 },{available:()=>true});
 const ctl=openController(':memory:',runner);
 try{
   const {id}=ctl.submit({title:'Held',design,mode:'live'});
   await ctl.drain();
   const before=ctl.get(id),[issue]=before.interventions;
   assert.equal(issue.kind,'verification');
   assert.equal(issue.route.destination,'designer');
   assert.equal(before.plans[0].tasks[0].redoes,0);
   ctl.retryTask({id,planRev:1,taskId:'check',attemptId:issue.attemptId});
   await ctl.drain();
   assert.deepEqual(roles,['planner','actor','critic','critic']);
   assert.equal(ctl.get(id).state,'audit');
 }finally{ctl.close()}
});

for(const preflight of [true,false]) test('verified supplement preserves original task and receipts '+preflight,async()=>{
  const {createHash}=await import('node:crypto');
  const seen=[];
  const runner=Object.assign(async(phase,c)=>{
    seen.push(phase);
    if(phase==='planner')return {plan:'Collect SC-1',tasks:[{id:'inspect',title:'Inspect',instruction:'Check',criteria:'Verify',covers:['SC-1'],proof:'license report',method:preflight?'evidence':'design',missingInputs:preflight?['license']:[]}]};
    if(!c.designerEvidence)return phase==='actor'?{report:'Incomplete'}:{accepted:null,failure:{kind:'verification_unavailable',criterion:'license'},reason:'No license'};
    assert.equal(c.designerEvidence[0].text,'license text');
    return phase==='actor'?{report:'Updated'}:{accepted:true,reason:'Verified'};
  },{available:()=>true,requireEvidenceDeclaration:true});
  const ctl=openController(':memory:',runner);
  try{
    const {id}=ctl.submit({title:'Evidence',design:design+'\n- SC-1 Verify license',mode:'live'});
    await ctl.drain();
    const run=ctl.get(id),task=run.plans[0].tasks[0];
    assert.equal(run.interventions[0].kind,'verification');
    assert.equal(seen.length,preflight?1:3);
    const key={id,planRev:1,taskId:task.id,attemptId:task.evidenceBlock?.id??task.attempts.at(-1).id};
    const item={name:'license',source:'document 1',text:'license text'};
    assert.throws(()=>ctl.retryTask({...key,supplement:[item]}),/摘要/);
    item.sha256=createHash('sha256').update(item.text).digest('hex');
    ctl.retryTask({...key,supplement:[item]});
    assert.throws(()=>ctl.retryTask({...key,supplement:[item]}));
    await ctl.drain();
    const after=ctl.get(id);
    assert.equal(after.state,'audit',after.notice);
    assert.equal(after.plans.length,1);
    assert.equal(after.plans[0].tasks[0].redoes,0);
    assert.equal(after.plans[0].tasks[0].attempts.length,preflight?2:4);
    assert.deepEqual(seen.slice(-2),['actor','critic']);
  }finally{ctl.close();}
});
