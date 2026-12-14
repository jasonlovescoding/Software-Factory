import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {designDisposition,proposal,applyDecision} from '../src/hosted-standing.mjs';

function scenario(){
  const issue={id:'issue',taskId:'a',attemptId:'last',kind:'verification'};
  const run={id:'r',designerThreadId:'owner',dispatchRev:3,candidateHead:'base',state:'executing',interventions:[issue],
    plans:[{rev:2,tasks:[{id:'a',state:'transport_wait',attempts:[{id:'last'}]}]}]};
  const entry={s:{runId:'r',threadId:'host',boundThreadId:'owner',role:'Designer'}};
  const packet={...proposal(run,issue).key,items:[{name:'receipt',source:'authorized',text:'verified',sha256:createHash('sha256').update('verified').digest('hex')}]};
  const plan=proposal(run,issue,packet);
  const message={source:'factory',status:'completed',turnId:'t',id:plan.id,answer:JSON.stringify({action:'execute',note:'new proof'})};
  const calls=[];
  const ctl={get:()=>run,standingAction:(input,proof)=>{calls.push({input,proof});return {state:'applied'};}};
  return {run,issue,entry,packet,plan,message,calls,ctl};
}
test('hosted action uses the registered packet and a completed, bound provider turn',async()=>{
  const {ctl,entry,message,plan,calls,packet}=scenario();
  await applyDecision(ctl,entry,message,plan);
  assert.deepEqual(calls[0].input.supplement,packet.items);
  assert.deepEqual(calls[0].proof,{threadId:'owner',messageId:'hosted:host:t'});
});
test('stale, revoked, user, discussion, invalid and elevated proposals cannot change the factory',async()=>{
  for(const change of [s=>s.run.candidateHead='changed',s=>s.run.dispatchRev++,s=>s.run.operatorPause={},s=>s.run.designerWakeDisabled=true,
    s=>s.run.interventions=[],s=>s.run.designerThreadId='other',s=>s.message.source='user',s=>s.message.status='running',s=>s.entry.s.role='讨论',
    s=>s.message.answer='{}',s=>s.message.answer='{"action":"audit","note":"yes"}',s=>s.message.answer='{"action":"execute","note":"yes","supplement":[]}']){
    const s=scenario();change(s);
    await assert.rejects(applyDecision(s.ctl,s.entry,s.message,s.plan));assert.equal(s.calls.length,0);
  }
});
test('wrong, corrupted or previously submitted packet never offers execute',()=>{
  for(const change of [s=>s.packet.planRev++,s=>s.packet.items[0].text='fake',s=>s.run.plans[0].tasks[0].inputReceipts=[s.packet]]){
    const s=scenario();change(s);
    assert.equal(proposal(s.run,s.issue,s.packet).options.includes('execute'),false);
  }
});
import {createRunners} from '../src/runners.mjs';
import {openController} from '../src/controller.mjs';
import {randomUUID} from 'node:crypto';
test('report recovery is exact, rejects truncation and cannot produce code edits or critic decisions',async()=>{
  let content='BEGIN_FACTORY_REPORT\n# 核对\nEND_FACTORY_REPORT',finish_reason='stop';
  const runners=createRunners({fetcher:async(_,o)=>{
    const body=JSON.parse(o.body);
    return Response.json({choices:[{message:{content},finish_reason}],usage:{prompt_tokens:1,completion_tokens:6}});
  }});
  runners.configure('deepseek',{key:'fixture-key'});
  const ctx={reportEnvelope:true,task:{output:'report'}};
  assert.equal((await runners.run('actor',ctx,'deepseek')).report,'# 核对');
  await assert.rejects(runners.run('critic',ctx,'deepseek'));
  await assert.rejects(runners.run('actor',{...ctx,candidate:{editable:[]}},'deepseek'));
  finish_reason='length';await assert.rejects(runners.run('actor',ctx,'deepseek'));
  finish_reason='stop';content='BEGIN_FACTORY_REPORT\nno end';await assert.rejects(runners.run('actor',ctx,'deepseek'));
});
test('invalid report on a real Controller accepts one exact recovery, retaining actor and critic boundaries',async t=>{
  let actors=0;
  const runner=Object.assign(async(phase,ctx)=>{
    if(phase==='planner')return {plan:'SC-1 核实',tasks:[{id:'a',title:'核实',instruction:'核实证据',criteria:'核实',output:'report',covers:['SC-1'],proof:'报告',missingInputs:[]}]};
    if(phase==='critic'){
      assert.equal(ctx.designerDecisions.at(-1).note,'new proof');
      return {accepted:true,reason:'证据核实'};
    }
    if(!actors++)throw Object.assign(Error('bad JSON'),{diagnostic:{code:'http-invalid-output'}});
    assert.equal(ctx.reportEnvelope,true);
    assert.equal(ctx.designerDecisions.at(-1).note,'new proof');
    return {report:'已核实'.repeat(10000)};
  },{available:()=>true});
  const owner=randomUUID(),ctl=openController(':memory:',runner,{designerTitles:new Map([[owner,'Tester']])});
  t.after(()=>ctl.close());
  const id=ctl.submitDesignerDesign({designerThreadId:owner,expectedPlanRev:0,design:'# 试验\n- SC-1 核实'}).id;
  await ctl.drain();
  const r=ctl.get(id),i=r.interventions[0];
  assert.equal(r.state,'waiting');
  const k=proposal(r,i).key;
  const plan=proposal(r,i,{...k,items:scenario().packet.items});
  await applyDecision(ctl,{s:{runId:id,threadId:owner,role:'Designer'}},{...scenario().message,id:plan.id},plan);
  await ctl.drain();
  assert.equal(ctl.get(id).plans[0].tasks[0].state,'accepted');
  assert.equal(actors,2);
});
import {investigate,loadLibrary} from '../src/hosted-standing.mjs';
test('investigation binds evidence to the original issue, rejects invented indices and excludes consumed sources',async()=>{
 const {run,issue,entry,packet,message,ctl,calls}=scenario();
 run.standingDecisions=[{interventionId:issue.id,state:'applied',outcome:'investigate'}];
 const plan=investigate(run,issue,packet);
 message.id=plan.id;
 message.answer=JSON.stringify({action:'execute',indices:[1],note:'test'});
 await assert.rejects(applyDecision(ctl,entry,message,plan),/超出/);
 message.answer=JSON.stringify({action:'execute',indices:[0],note:'test'});
 await applyDecision(ctl,entry,message,plan);
 assert.deepEqual(calls[0].input.supplement,packet.items);
 assert.equal(investigate(run,issue,{...packet,candidateHead:'other'}),undefined);
 run.plans[0].tasks[0].inputReceipts=[packet];
 assert.equal(investigate(run,issue,packet),undefined);
 assert.throws(()=>loadLibrary({...packet,candidateHead:'a'.repeat(40),repository:'.',files:['../private']}),/路径/);
});

test('before the first DAG a Designer can register a maintenance issue without resuming or changing design',async()=>{
 const {run,issue,entry,message,ctl,calls}=scenario();
 Object.assign(run,{plans:[],state:'needs_design'});
 Object.assign(issue,{kind:'design',reason:'Only default-frame registered',taskId:undefined,attemptId:undefined});
 const plan=designDisposition(run,issue);
 message.id=plan.id;
 await assert.rejects(applyDecision(ctl,entry,message,plan));
 message.answer=JSON.stringify({action:'report_defect',note:'Missing camera profiles'});
 await applyDecision(ctl,entry,message,plan);
 assert.equal(calls.length,1);
 const {input}=calls[0];
 assert.equal(input.planRev,0);
 assert.equal(input.action,'disposition');
 assert.equal(input.evidence,issue.reason);
 run.standingDecisions=[{...input,state:'applied'}];
 assert.equal(designDisposition(run,issue),undefined);
 run.state='executing';
 await assert.rejects(applyDecision(ctl,entry,message,plan));
});

test('first DAG recovery requires an installed profile on this design issue and a new Designer turn',async()=>{
 const {run,issue,entry,message,calls,ctl}=scenario();
 Object.assign(run,{plans:[],state:'needs_design',browserProfile:'new'});
 Object.assign(issue,{kind:'design',reason:'missing views'});
 run.standingDecisions=[{interventionId:issue.id,state:'applied',outcome:'report_defect'}];
 run.maintenanceFixes=[{interventionId:issue.id,browserProfile:'old',release:'r1'}];
 assert.equal(designDisposition(run,issue),undefined);
 run.maintenanceFixes[0].browserProfile='new';
 const plan=designDisposition(run,issue);
 Object.assign(message,{id:plan.id,answer:JSON.stringify({action:'plan',note:'independent first task'})});
 await applyDecision(ctl,entry,message,plan);
 assert.equal(calls[0].input.release,'r1');
 assert.equal(calls[0].input.planRev,0);
 assert.equal(calls[0].input.requireCandidateStart,true);
 run.standingDecisions.push({requestId:plan.id,state:'applied'});
 assert.equal(designDisposition(run,issue).previous.state,'applied');
});

test('new window revisits an earlier escalation once, with no new write authority',async()=>{
 const {run,issue,entry,message,calls,ctl}=scenario();
 Object.assign(run,{state:'needs_design',authorityWindow:{id:'g',scopes:[],threadId:'owner',startedAt:new Date(Date.now()-500).toISOString(),deadline:new Date(Date.now()+60000).toISOString()}});
 Object.assign(issue,{kind:'design',reason:'unknown source'});
 run.standingDecisions=[{state:'applied',outcome:'escalate',interventionId:issue.id,at:new Date(Date.now()-5000).toISOString()}];
 const plan=designDisposition(run,issue);
 assert.deepEqual(plan.options,['report_defect','escalate']);
 Object.assign(message,{id:plan.id,answer:JSON.stringify({action:'escalate',note:'missing'})});
 run.authorityWindow.revokedAt=new Date().toISOString();
 await assert.rejects(applyDecision(ctl,entry,message,plan),/授权已变化/);
 assert.equal(calls.length,0);
 delete run.authorityWindow.revokedAt;
 await applyDecision(ctl,entry,message,plan);
 run.standingDecisions.push({...calls[0].input,state:'applied',at:new Date().toISOString()});
 assert.equal(designDisposition(run,issue),undefined);
});

test('live window permits a same-design plan on an exact rejected review before maintenance',async()=>{
 const {run,issue,entry,message,calls,ctl}=scenario();
 Object.assign(run,{state:'needs_design',acceptedCandidateHead:'accepted',authorityWindow:{id:'w',threadId:'owner',scopes:[],startedAt:new Date(Date.now()-1000),deadline:new Date(Date.now()+60000)}});
 issue.kind='design';
 const attempt=run.plans[0].tasks[0].attempts[0];
 Object.assign(attempt,{phase:'critic',reviewedRevision:'base',status:'finished',accepted:false});
 const plan=designDisposition(run,issue);
 assert.ok(plan.options.includes('plan'));
 Object.assign(message,{id:plan.id,answer:JSON.stringify({action:'plan',note:'isolate source mapping'})});
 await applyDecision(ctl,entry,message,plan);
 assert.equal(calls[0].input.recoveryWindow,'w');
 attempt.reviewedRevision='old';
 assert.ok(!designDisposition(run,issue).options.includes('plan'));
});
