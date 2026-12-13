import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { serveFactory } from '../src/server.mjs';

test('Actor and Critic share an immutable task brief; Planner receives terminal post-mortem only',async()=>{
  let original, reviews=0, terminal;
  const runner=Object.assign(async(phase,context)=>{
    if(phase==='planner') {
      if(context.failures?.length) {
        terminal=context.failures[0];
        return {needsDesign:'Review terminal failure'};
      }
      return {plan:'# Plan',tasks:[{id:'baseline',title:'Baseline',instruction:'Verify the input',criteria:'Cite the source'}]};
    }
    assert.equal(context.workOrder.name,'task-baseline.md');
    original??=context.workOrder.markdown;
    assert.equal(context.workOrder.markdown,original);
    assert.match(original,/epoch 0 \/ ver 0 \/ rev 0/);
    assert.equal(context.failures,undefined);
    if(phase==='critic') return {accepted:false,reason:'Rejection '+(++reviews)};
    if(reviews) {
      assert.equal(context.reviewArtifact.name,'review-task-baseline-'+reviews+'.md');
      assert.match(context.reviewArtifact.markdown,new RegExp('Rejection '+reviews));
    }
    return {report:'Artifact'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  const server=serveFactory(ctl,{list:()=>[]});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const run=ctl.submit({title:'Artifact flow',design:'Check evidence',maxRedoes:2});
    await ctl.drain();
    assert.equal(reviews,3);
    const base='http://127.0.0.1:'+server.address().port+'/api/artifact/'+run.id+'/1/';
    assert.equal(await fetch(base+'task-baseline.md').then(response=>response.text()),original);
    const manifest=await fetch(base+'orchestration.md').then(response=>response.text());
    assert.match(manifest,/\[task-baseline.md\]\(task-baseline.md\)/);
    const postMortem=await fetch(base+'post-mortem-task-baseline.md').then(response=>response.text());
    assert.equal(terminal.artifact,'post-mortem-task-baseline.md');
    assert.equal(terminal.postMortem,postMortem);
    assert.equal(await fetch(base+'deliveries/task-baseline-attempt-3.md').then(response=>response.text()),postMortem);
    const first=await fetch(base+'deliveries/task-baseline-attempt-1.md').then(response=>response.text());
    assert.match(first,/Rejection 1/);
    assert.doesNotMatch(first,/Rejection 3/);
    assert.match(postMortem,/最新独立评审\nRejection 3/);
    assert.equal((await fetch(base+'task-unknown.md')).status,404);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    ctl.close();
  }
});

test('late review remains attached to the explicitly identified Actor delivery',async()=>{
  const {taskDeliveries}=await import('../src/task-artifacts.mjs');
  const task={id:'reviewed',attempts:[
    {id:'first',phase:'actor',report:'First',revision:'sha-first'},
    {id:'second',phase:'actor',report:'Second',revision:'sha-second'},
    {id:'late-review',phase:'critic',actorAttemptId:'first',reviewedRevision:'sha-first',reason:'First review'},
    {id:'stale-sha',phase:'critic',actorAttemptId:'second',reviewedRevision:'sha-first',reason:'Wrong candidate'},
  ]};
  const [first,second]=taskDeliveries(task);
  assert.equal(first.review.id,'late-review');
  assert.equal(second.review,undefined);
});
