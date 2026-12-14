import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { taskDeliveries } from '../src/task-artifacts.mjs';
import { createRunners } from '../src/runners.mjs';

const spec={id:'visual',title:'Visual',instruction:'Prepare',criteria:'Edges align'};
const submit={title:'Visual task',design:'Align the edges'};
const delivered=ctl=>taskDeliveries(ctl.list()[0].plans.at(-1).tasks[0]).findLast(item=>item.report);
const feedback=(run,attemptId,action)=>({id:run.id,planRev:1,taskId:'visual',attemptId,action,note:'Fix the west edge',evidence:'West view'});

test('Actor accepts feedback before first dispatch and Critic permits only escalation',async()=>{
  const runner=Object.assign(async(phase,context)=>{
    if(phase==='planner') return {plan:'Plan',tasks:[spec]};
    if(phase==='actor') return {report:'Candidate'};
    assert.deepEqual(context.userFeedback.map(item=>item.action),['comment']);
    return {reason:'Reviewed',accepted:true};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    const run=ctl.submit(submit);
    await ctl.tick();
    assert.equal(ctl.submitTaskFeedback(feedback(run,undefined,'comment')).state,'executing');
    await ctl.tick();
    const attemptId=delivered(ctl).actorAttemptId;
    for(const action of ['comment','modification']) {
      assert.throws(()=>ctl.submitTaskFeedback(feedback(run,attemptId,action)),/状态不允许/);
    }
    await ctl.drain();
    for(const action of ['comment','modification','escalation']) {
      assert.throws(()=>ctl.submitTaskFeedback(feedback(run,attemptId,action)),/状态不允许/);
    }
  } finally {ctl.close();}
});

test('escalation goes to Planner first and a design decision is carried to its replacement plan',async()=>{
  const referrals=[];
  const runner=Object.assign(async(phase,context)=>{
    if(phase==='planner') {
      if(context.steering) {
        referrals.push(context.steering);
        if(referrals.length===1) return {needsDesign:'Choose new criterion'};
      }
      return {plan:'Plan',tasks:[spec]};
    }
    return phase==='actor' ? {report:'Candidate'} : {reason:'Reviewed',accepted:true};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    const run=ctl.submit(submit);
    await ctl.tick();
    await ctl.tick();
    ctl.submitTaskFeedback(feedback(run,delivered(ctl).actorAttemptId,'escalation'));
    await ctl.drain();
    assert.equal(ctl.get(run.id).state,'needs_design');
    assert.equal(referrals.length,1);
    ctl.submit({...submit,previousId:run.id,design:'New west edge decision'});
    await ctl.drain();
    assert.equal(referrals.length,2);
    assert.equal(referrals[0].action,'escalation');
    assert.equal(referrals[0].evidence,'West view');
  } finally {ctl.close();}
});

test('queued Actor accepts modification without replanning or starting blocked downstream early',async()=>{
  let plannerCalls=0;
  const actors=[];
  const runner=Object.assign(async(phase,context)=>{
    if(phase==='planner') {
      plannerCalls++;
      return {plan:'Plan',tasks:[spec,{...spec,id:'downstream',deps:['visual']}]};
    }
    if(phase==='actor') actors.push(context.task.id);
    return phase==='actor' ? {report:'Candidate'} : {reason:'Reviewed',accepted:true};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    const run=ctl.submit(submit);
    await ctl.tick();
    ctl.submitTaskFeedback(feedback(run,undefined,'modification'));
    await ctl.drain();
    assert.equal(ctl.get(run.id).state,'audit');
    assert.equal(plannerCalls,1);
    assert.deepEqual(actors,['visual','downstream']);
    assert.equal(ctl.get(run.id).plans[0].tasks[1].state,'accepted');
  } finally {ctl.close();}
});

test('modification aborts running Actor and discards a late report and sends the modification to the next Critic',async()=>{
  let announce,release;
  const started=new Promise(resolve=>{announce=resolve;});
  const late=new Promise(resolve=>{release=resolve;});
  let actors=0,reviews=0;
  const runner=Object.assign(async(phase,context,_provider,{signal})=>{
    if(phase==='planner') return {plan:'Plan',tasks:[spec]};
    if(phase==='critic') {
      assert.deepEqual((context.userFeedback ?? []).map(item=>[item.action,item.note]),
        reviews===0 ? [] : [['modification','Fix the west edge']]);
      reviews++;
      return {reason:reviews===1 ? 'Try again' : 'Looks aligned',accepted:reviews>1};
    }
    if(++actors===2) {
      announce(signal);
      await late;
      return {report:'Late response must be ignored'};
    }
    if(actors===3) {
      assert.equal(context.modificationBase,'Candidate 1');
      assert.equal(context.userFeedback[0].action,'modification');
    }
    return {report:'Candidate '+actors};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try{
    const run=ctl.submit(submit);
    await ctl.tick();
    await ctl.tick();
    await ctl.tick();
    const original=delivered(ctl).actorAttemptId;
    const inFlight=ctl.tick();
    const signal=await started;
    ctl.submitTaskFeedback(feedback(run,original,'modification'));
    assert.equal(signal.aborted,true);
    await ctl.drain();
    release();
    await inFlight;
    const actual=ctl.get(run.id);
    assert.equal(actual.state,'audit');
    assert.equal(actual.plans[0].tasks[0].attempts.filter(item=>item.status==='interrupted').length,1);
    assert.doesNotMatch(JSON.stringify(actual),/Late response/);
  }finally{ release();ctl.close(); }
});

test('escalation aborts both Actor and Critic and supplies frozen work order to Planner',async()=>{
  let actorStarted,criticStarted,release;
  const actorGate=new Promise(resolve=>{actorStarted=resolve;});
  const criticGate=new Promise(resolve=>{criticStarted=resolve;});
  const late=new Promise(resolve=>{release=resolve;});
  const runner=Object.assign(async(phase,context,_provider,{signal})=>{
    if(phase==='planner') {
      if(context.steering) {
        assert.equal(context.steering.priorPlan.length,2);
        assert.match(context.steering.workOrder,/Edges align/);
        return {needsDesign:'Choose a new design'};
      }
      return {plan:'Plan',tasks:[spec,{...spec,id:'other'}]};
    }
    if(phase==='actor' && context.task.id==='visual') return {report:'First delivery'};
    if(phase==='actor') {actorStarted(signal);await late;return {report:'Late actor'};}
    criticStarted(signal);
    await late;
    return {reason:'Late critic',accepted:true};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try{
    const run=ctl.submit(submit);
    await ctl.tick();
    const batch=ctl.tick();
    const actor=await actorGate;
    await Promise.resolve();
    const review=ctl.tick();
    const critic=await criticGate;
    ctl.submitTaskFeedback(feedback(run,delivered(ctl).actorAttemptId,'escalation'));
    assert.ok(actor.aborted && critic.aborted);
    await ctl.drain();
    release();
    await Promise.all([batch,review]);
    const state=ctl.get(run.id);
    assert.equal(state.state,'needs_design');
    assert.equal(state.steering.status,'design');
    assert.doesNotMatch(JSON.stringify(state),/Late actor|Late critic/);
  }finally{release();ctl.close();}
});

test('steering cancels the HTTP transport instead of treating it as a timeout',async()=>{
  let started;
  const ready=new Promise(resolve=>{started=resolve;});
  const runners=createRunners({fetcher:(_url,{signal})=>new Promise((resolve,reject)=>{
    started(signal);
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  })});
  runners.configure('deepseek',{key:'fixture'});
  const controller=new AbortController();
  const result=runners.run('actor',{},'deepseek',{signal:controller.signal});
  const observed=await ready;
  controller.abort();
  await assert.rejects(result,error=>error.diagnostic?.code==='http-cancelled');
  assert.equal(observed.aborted,true);
});
