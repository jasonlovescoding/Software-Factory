import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deliver,reviewTarget,operationFor,operations,escalate} from '../src/primitives.mjs';
import {taskDeliveries} from '../src/task-artifacts.mjs';
import {checkDesktopPrompt} from '../src/operator-confirmation.mjs';

test('formal review requires the last finished Actor, unchanged artifacts and the exact commit',()=>{
  const actor={phase:'actor',status:'running',id:'a',report:'Evidence',references:[{name:'Frame'}],revision:'A'};
  const task={id:'t',state:'acting',attempts:[actor],candidateArtifact:{revision:'A',attemptId:'a'}};
  assert.throws(()=>deliver(task,{...actor,provider:'operator'}));
  assert.throws(()=>deliver(task,{...actor,phase:'critic'}));
  deliver(task,actor);
  const review={phase:'critic',id:'c',actorAttemptId:'a',reviewedRevision:'A',status:'running'};
  task.attempts.push(review);
  task.state='reviewing';
  assert.throws(()=>reviewTarget(task,review),/正式/);
  actor.status='finished';
  assert.deepEqual(reviewTarget(task,review),actor.delivery);
  actor.references[0].name='Different';
  assert.throws(()=>reviewTarget(task,review),/不一致/);
  actor.references[0].name='Frame';
  task.candidateArtifact.revision='B';
  assert.throws(()=>reviewTarget(task,review),/候选/);
  Object.assign(review,{status:'error',accepted:true,reason:'Early verdict'});
  assert.equal(taskDeliveries(task)[0].review,undefined);
});

test('escalations are typed and do not accept arbitrary recipients',()=>{
  assert.equal(escalate('critic','quality','review').destination,'planner');
  assert.equal(escalate('controller','infrastructure','receipt').destination,'designer');
  assert.throws(()=>escalate('actor','quality','attempt'));
  assert.throws(()=>escalate('critic','quality',''));
  assert.throws(()=>escalate('planner','quality','attempt'));
});

test('wire compatibility does not add extra public primitives',()=>{
  assert.equal(Object.keys(operations).length,19);
  assert.equal(operationFor('retry'),'resume');
  assert.equal(operationFor('apply-settings'),'configure');
  assert.equal(operationFor('replan'),'plan');
  assert.throws(()=>operationFor('constructor'));
});

test('Windows confirmation renders long text without approving anything',{skip:process.platform!=='win32'},async()=>{
  assert.equal(await checkDesktopPrompt('文件内容及证据\n'.repeat(10000)),true);
});
