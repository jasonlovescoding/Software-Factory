import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {checkedPlan,priorInputs} from '../src/plan-evidence.mjs';
import {requestPlan,applyDecision} from '../src/hosted-standing.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');
function fixture(){
 const old={id:'old',state:'transport_wait',criteria:'甲。乙。',attempts:[{id:'a'}],inputReceipts:[{items:[{name:'raw',text:'raw',sha256:hash('raw')}]}]};
 const issue={taskId:'old',attemptId:'a',id:'i',kind:'verification'};
 const run={candidateExecution:'x',acceptedCandidateHead:'base',candidateHead:'base',id:'r',dispatchRev:2,designerThreadId:'owner',design:'original',state:'executing',plans:[{rev:1,tasks:[old]}],interventions:[issue],designAmendment:{status:'planning',requireCandidateStart:true}};
 const tasks=[{id:'code',deps:[],method:'candidate',output:'both',proof:'check',missingInputs:[],reuse:['E1'],checks:['old.1']},{id:'read',deps:['code'],requires:{code:'checked receipt'},method:'evidence',output:'report',proof:'compare',checks:['old.2'],missingInputs:[],evidenceIds:[]}];
 const request={id:'r',candidateHead:'base',planRev:1,dispatchRev:2,taskId:'old',attemptId:'a',interventionId:'i',designHash:hash(run.design),instruction:'plan'};
 return {run,issue,tasks,old,request};
}
test('handoff keeps original clauses and validates registered material again',()=>{
 const {tasks,run,old}=fixture();
 const graph=structuredClone(tasks);
 assert.equal(checkedPlan(graph,tasks,run,run.plans[0]).length,2);
 assert.equal(graph[1].inherited[0].text,'乙。');
 assert.equal(priorInputs(run,graph[0])[0].text,'raw');
 old.inputReceipts[0].items[0].text='tamper';
 assert.throws(()=>priorInputs(run,graph[0]));
});
test('reject dropped obligations, arbitrary reuse, hollow dependency, unavailable evidence and fake runtime checks',()=>{
 for(const change of [t=>t[0].checks=[],t=>t[0].reuse=['E2'],t=>t[1].requires={},t=>Object.assign(t[1],{deps:[],requires:{}}),t=>t[1].method='candidate',t=>t[0].missingInputs=['missing']]){
  const {tasks,run}=fixture();change(tasks);
  assert.throws(()=>checkedPlan(structuredClone(tasks),tasks,run,run.plans[0]));
 }
});
test('only exact bound designer turn can plan once against frozen design and issue',async()=>{
 const {run,issue,request}=fixture();
 assert.equal(requestPlan(run,issue,{...request,attemptId:'wrong'}),undefined);
 const plan=requestPlan(run,issue,request);
 const m={source:'factory',status:'completed',turnId:'turn',id:plan.id,answer:JSON.stringify({action:'plan',note:'keep'})};
 const entry={s:{role:'Designer',runId:'r',threadId:'owner'}};
 const ctl={get:()=>run,standingAction:input=>{assert.equal(input.action,'plan');assert.equal(input.requireCandidateStart,true);run.standingDecisions=[input];return {state:'applied'}}};
 await applyDecision(ctl,entry,m,plan);
 assert.ok(requestPlan(run,issue,request).previous);
 run.design='changed';
 await assert.rejects(applyDecision(ctl,entry,m,plan));
});
