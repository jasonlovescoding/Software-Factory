import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { serveFactory } from '../src/server.mjs';
import {describeTaskState,taskDisplayState,canGiveTaskFeedback,featureStatus} from '../src/task-artifacts.mjs';

test('feature status follows executable paths and accepted Audit without consulting a model',()=>{
  const run={state:'executing',interventions:[{taskId:'blocked'}],plans:[{tasks:[
    {id:'blocked',state:'build_wait'},
    {id:'downstream',state:'ready',deps:['blocked']},
    {id:'independent',state:'ready',deps:[]},
  ]}]};
  assert.deepEqual(featureStatus(run),{status:'partially blocked',blockedTasks:1});
  const independent=run.plans[0].tasks[2];
  independent.state='accepted';
  assert.deepEqual(featureStatus(run),{status:'fully blocked',blockedTasks:1});
  independent.state='acting';
  independent.attempts=[{phase:'actor',status:'running'}];
  assert.equal(featureStatus({...run,state:'waiting'}).status,'partially blocked');
  independent.attempts[0].status='interrupted';
  assert.equal(featureStatus({...run,state:'waiting'}).status,'fully blocked');
  assert.equal(featureStatus({state:'planning',plans:[]}).status,'running');
  assert.equal(featureStatus({state:'needs_design',plans:[]}).status,'fully blocked');
  assert.equal(featureStatus({state:'audit',plans:[]}).status,'fully blocked');
  assert.equal(featureStatus({state:'merge_blocked',audit:{accepted:true}}).status,'finished');
});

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
  const server=serveFactory(ctl,{list:()=>[]},{confirmOperator:async()=>true});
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

test('DAG keeps the dispatched phase across delivery and rejection until the next dispatch',()=>{
  const task={id:'gate-grounding',state:'ready',deps:[],attempts:[]};
  const review={...task,id:'review',state:'submitted',attempts:[{phase:'actor',status:'finished'}]};
  const plan={tasks:[task,review]};
  const run={plans:[plan],state:'executing',interventions:[]};

  assert.equal(taskDisplayState(task,plan.tasks,run),'pending');
  assert.deepEqual(describeTaskState(review,run),{state:'actor running',detail:'Actor 已交付'});
  assert.equal(taskDisplayState({...task,state:'acting'},plan.tasks,run),'pending');
  assert.equal(taskDisplayState({...review,state:'reviewing'},plan.tasks,run),'actor running');
  assert.equal(taskDisplayState({...task,infrastructureRetry:true},plan.tasks,run),'retrying');
  assert.equal(taskDisplayState({...task,state:'ready',deps:[review.id]},plan.tasks,run),'pending');

  const acting={...task,state:'acting',infrastructureRetry:true,attempts:[...task.attempts,{phase:'actor',status:'running'}]};
  const reviewing={...review,state:'reviewing',attempts:[...review.attempts,{phase:'critic',status:'running'}]};
  assert.equal(taskDisplayState(acting,plan.tasks,run),'actor running');
  assert.equal(taskDisplayState(reviewing,plan.tasks,run),'critic running');
  const rejected={...reviewing,state:'ready',attempts:[...review.attempts,{phase:'critic',status:'finished',accepted:false}]};
  assert.deepEqual(describeTaskState(rejected,run),{state:'critic running',detail:'Critic 已退回'});
  assert.deepEqual(describeTaskState({...rejected,attempts:[...rejected.attempts,
    {phase:'actor',status:'error',requestDispatched:false}]},run),{state:'critic running',detail:'Critic 已退回'});
  assert.equal(taskDisplayState({...rejected,state:'acting',attempts:[...rejected.attempts,{phase:'actor',status:'running'}]},plan.tasks,run),'actor running');

  run.state='waiting';
  run.interventions=[{taskId:'other-task',severity:'error'}];
  assert.equal(taskDisplayState(task,plan.tasks,run),'pending');
  assert.equal(taskDisplayState(review,plan.tasks,run),'actor running');
  assert.equal(taskDisplayState(acting,plan.tasks,run),'actor running');
  assert.equal(taskDisplayState({id:'other-task',state:'ready'},plan.tasks,run),'blocked');
  assert.equal(taskDisplayState({...task,state:'accepted'},plan.tasks,run),'approved');
  run.state='needs_design';
  run.interventions=[{kind:'design',severity:'error'}];
  assert.equal(taskDisplayState(task,plan.tasks,run),'pending');
  run.state='audit';
  run.interventions=[{kind:'audit',severity:'warning'}];
  assert.equal(taskDisplayState({id:'audit',state:'audit'},plan.tasks,run),'blocked');

  run.state='executing';
  assert.equal(canGiveTaskFeedback(run,plan,task,'modification'),true);
  assert.equal(canGiveTaskFeedback(run,plan,review,'escalation'),true);
  assert.equal(canGiveTaskFeedback(run,plan,review,'modification'),false);
  run.state='waiting';
  assert.equal(canGiveTaskFeedback(run,plan,task,'modification'),false);
});
