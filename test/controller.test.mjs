import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { fixedRunner } from '../src/runners.mjs';

const design = '# Feature\n\nTest evidence upload.\n\n## Success\nVerify the report.';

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

test('replans after failed task and preserves previous evidence', async () => {
  const runner = Object.assign(async (phase, context) => {
    if (phase === 'critic' && context.planRev === 1) return { accepted: false, reason: 'Missing verified citation' };
    return fixedRunner(phase, context);
  }, { available: () => true });
  const ctl = openController(':memory:', runner);
  try {
    const run = ctl.submit({ title: 'Replan', design, maxRedoes: 0 });
    await ctl.drain();
    const result = ctl.get(run.id);
    assert.equal(result.state, 'audit');
    assert.equal(result.plans.length, 2);
    assert.match(result.plans[0].tasks[0].deliveryFailure.reason, /Missing verified citation/);
    assert.throws(() => ctl.audit(run.id, 1, true, 'Stale'), /版本/);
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
    assert.match(ctl.get(role.id).notice,/actor.*智能体上限/);
  } finally { ctl.close(); }
});

test('persisted block binds the current review, report, and exactly one Designer receipt',async()=>{
  const designerId='01a26943-ec4c-76d2-9843-464a162881b0';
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
