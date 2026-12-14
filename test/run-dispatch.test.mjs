import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';

const providers=[
  {id:'codex',model:'gpt-6.2-sol'}, {id:'deepseek',model:'deepseek-flash'},
  {id:'siliconflow',model:'zai-org/GLM-5.3-Flash'},
];
const description=(id,deps=[])=>({id,deps,title:id,instruction:'Prepare report',criteria:'Evidence'});
const design={title:'Switch dispatch',design:'Deliver two reports.',mode:'live'};
const actor=ticket=>({provider:ticket==='deepseek'?'deepseek':'siliconflow',ticket,ceiling:ticket});
function apply(ctl,id) {
  const preview=ctl.applyDispatch(id,{preview:true},providers);
  return ctl.applyDispatch(id,{expectedRev:preview.rev,fingerprint:preview.fingerprint},providers);
}

test('apply preserves the in-flight model, then uses the new Actor for queued tasks and redo',async()=>{
  let release, entered;
  const firstEntered=new Promise(resolve=>{entered=resolve;});
  const hold=new Promise(resolve=>{release=resolve;});
  const seen=[];
  const runner=Object.assign(async(phase,context)=>{
    if (phase==='planner') return {plan:'# Plan',tasks:[description('a'),description('b',['a'])]};
    if (phase==='critic') return {accepted:context.task.report!=='first report',reason:'Evidence check'};
    seen.push([context.task.id,context.task.redoes,context.modelProfile.id]);
    if (seen.length===1) {
      entered();
      await hold;
      return {report:'first report'};
    }
    return {report:'final report'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner,{concurrency:1});
  try {
    ctl.configureDispatch({roles:{actor:actor('deepseek')}});
    const run=ctl.submit(design,providers);
    await ctl.tick();
    const pending=ctl.tick();
    await firstEntered;

    ctl.configureDispatch({roles:{actor:actor('siliconflow')}});
    assert.equal(ctl.get(run.id).policy.roles.actor.ticket,'deepseek');
    const preview=ctl.applyDispatch(run.id,{preview:true},providers);
    assert.equal(preview.current.policy.roles.actor.ticket,'deepseek');
    assert.equal(ctl.get(run.id).dispatchRev,1);
    const applied=apply(ctl,run.id);
    assert.equal(applied.designRev,1);
    assert.equal(applied.dispatchRev,2);
    assert.equal(applied.calls,2);
    assert.deepEqual(applied.plans[0].tasks.map(task=>task.state),['acting','ready']);
    assert.throws(()=>ctl.applyDispatch(run.id,{expectedRev:preview.rev,fingerprint:preview.fingerprint},providers),/重新预检/);

    release();
    await pending;
    await ctl.drain();
    const end=ctl.get(run.id);
    assert.equal(end.state,'audit');
    assert.equal(end.calls,7);
    assert.deepEqual(seen,[['a',0,'deepseek'],['a',1,'siliconflow'],['b',0,'siliconflow']]);
    assert.deepEqual(end.plans[0].tasks[0].attempts.map(attempt=>attempt.dispatchRev),[1,2,2,2]);
    assert.deepEqual(end.dispatchHistory.map(rev=>rev.policy.roles.actor.ticket),['deepseek','siliconflow']);
    assert.equal(end.plans[0].tasks[1].deps[0],'a');
  } finally {release();ctl.close();}
});

test('a full Actor role queues independent work and releases slots while preserving attempt history',async()=>{
  let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const hold=new Promise(resolve=>{release=resolve;});
  const runner=Object.assign(async(phase,context)=>{
    if(phase==='planner') return {plan:'# Plan',tasks:[description('a'),description('b')]};
    if(phase==='critic') return {accepted:true,reason:'Evidence check'};
    if(context.task.id==='a') {entered();await hold;}
    return {report:'valid report'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner,{concurrency:3});
  try {
    ctl.configureDispatch({roles:{actor:{...actor('siliconflow'),maxCalls:1}}});
    const run=ctl.submit(design,providers);
    await ctl.tick();
    const active=ctl.tick();
    await started;
    assert.equal(await ctl.tick(),0);
    const queued=ctl.get(run.id);
    assert.equal(queued.state,'executing');
    assert.deepEqual(queued.plans[0].tasks.map(task=>task.state),['acting','ready']);
    assert.equal(queued.plans[0].tasks[1].attempts.length,0);

    release();
    await active;
    await ctl.drain();
    const done=ctl.get(run.id);
    assert.equal(done.state,'audit');
    assert.equal(done.calls,5);
    assert.equal(done.policy.roles.actor.maxCalls,1);
    assert.equal(done.plans[0].tasks[0].report,'valid report');
    assert.equal(done.plans[0].tasks[1].report,'valid report');
  } finally {release();ctl.close();}
});
