import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidateHandoff, latestCriticReview } from '../web/app.mjs';
import { openController } from '../src/controller.mjs';

test('last Critic rejection replaces stale feedback when redo is exhausted',async()=>{
  const runner=Object.assign(async (phase,context)=>{
    if (phase==='planner') return {plan:'# Plan',tasks:[{id:'runtime',title:'Runtime',instruction:'Check',criteria:'Verify'}]};
    if (phase==='actor') return {report:'Candidate review'};
    return {accepted:false,reason:context.task.redoes===0?'Previous issue':'Current issue after changes'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    const run=ctl.submit({title:'Review',design:'Check candidate',maxRedoes:1});
    for(let i=0;i<5;i++) await ctl.tick();
    const task=ctl.get(run.id).plans[0].tasks[0];
    assert.equal(task.state,'failed');
    assert.equal(task.feedback,'Current issue after changes');
    assert.match(failureReport(task),/最新独立评审\nCurrent issue after changes\n\n## 历史评审\n- Previous issue/);
    const older={...task,feedback:'Previous issue'};
    assert.equal(latestCriticReview(older),'Current issue after changes');
    older.attempts.push({phase:'critic',status:'error',reason:'Malformed response'});
    assert.equal(latestCriticReview(older),'Current issue after changes');
  } finally {ctl.close();}
});

const ready = {
  delivery:'candidate',state:'waiting',supervisedActor:true,notice:'等待受审候选工作区交接：runtime',
  plans:[{rev:2,tasks:[{id:'runtime',title:'Runtime',state:'ready',deps:[],proposal:'Actor evidence',attempts:[]}]}],
};
test('candidate handoff requires capable instance, matching plan and ready task',()=>{
  assert.equal(candidateHandoff(ready,{}),null);
  const view=candidateHandoff(ready,{supervised:true});
  assert.equal(view.owner,'Designer');
  assert.equal(view.planRev,2);
  assert.equal(view.canSubmit,true);
  assert.equal(candidateHandoff(ready,{supervised:true,deadline:1000},1000).canSubmit,false);
  const withOwner={...ready,handoff:{taskId:'runtime',planRev:2,owner:'Release engineer'}};
  assert.equal(candidateHandoff(withOwner,{handoffEnabled:true}).owner,'Release engineer');
  assert.equal(candidateHandoff({...withOwner,handoff:{...withOwner.handoff,planRev:1}},{handoffEnabled:true}),null);
  const noProposal=structuredClone(ready);
  delete noProposal.plans[0].tasks[0].proposal;
  assert.equal(candidateHandoff(noProposal,{supervised:true}).canSubmit,false);
});
import { failureReport } from '../src/task-artifacts.mjs';
