import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openController} from '../src/controller.mjs';
import {standingProof} from '../src/designer-chat-duty.mjs';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const threadId='00000000-0000-7000-8000-000000000102';
const design='# Goal\n- SC-1 correct';
const plan={plan:'SC-1 correctness',tasks:[{id:'a',title:'A',instruction:'inspect',criteria:'verify',covers:['SC-1'],proof:'report',missingInputs:[]},{id:'b',title:'B',instruction:'use',criteria:'test',deps:['a'],missingInputs:[]}]};
function fixture(t,override){
 const runner=Object.assign(async(phase,c)=>({...((await override?.(phase,c))??(phase==='planner'?plan:phase==='actor'?{report:'result'}:{reason:'verified',accepted:true})),usage:{total_tokens:12}}),{available:()=>true});
 const ctl=openController(':memory:',runner,{designerTitles:new Map([[threadId,'Designer']])});
 t.after(()=>ctl.close());
 const start=()=>ctl.submitDesignerDesign({designerThreadId:threadId,expectedPlanRev:0,design}).id;
 return {ctl,start};
}
test('the same original SC is enforced on planning and per-item audit',async t=>{
 const {ctl,start}=fixture(t);
 const id=start();await ctl.drain();
 const run=ctl.get(id);
 assert.equal(run.state,'audit',run.notice);
 assert.throws(()=>ctl.audit(id,1,true,'ok'),/SC-1/);
 ctl.audit(id,1,true,'ok',undefined,{findings:{'SC-1':'Read A'}});
 assert.equal(ctl.get(id).audit.auditEvidence[0].evidence.length,1);
 const other=fixture(t,phase=>phase==='planner'?{...plan,tasks:plan.tasks.slice(1).map(a=>({...a,deps:[]}))}:undefined);
 const bad=other.start();await other.ctl.drain();
 assert.equal(other.ctl.get(bad).plans.length,0);
});
test('reopen preserves receipts and invalidates downstream approval, standing cannot audit',async t=>{
 const {ctl,start}=fixture(t);
 const id=start();await ctl.drain();
 const before=ctl.get(id);
 const command={id,action:'reopen',taskId:'a',attemptId:before.plans[0].tasks[0].attempts.at(-1).id,planRev:1,dispatchRev:1,note:'wrong appearance',requestId:'1'};
 const proof={threadId,messageId:'m1'};
 await ctl.standingAction(command,proof);
 const run=ctl.get(id);
 assert.deepEqual(run.plans[0].tasks.map(x=>[x.state,x.invalidated.length]),[['ready',1],['ready',1]]);
 await assert.rejects(ctl.standingAction(command,proof));
 await ctl.drain();
 assert.equal(ctl.get(id).state,'audit');
 await assert.rejects(ctl.standingAction({...command,requestId:'2',action:'audit'},{threadId,messageId:'m2'}));
 assert.equal(ctl.get(id).state,'audit');
});
test('token ceiling spans epochs, does not reset on resume',async t=>{
 const {ctl,start}=fixture(t);
 ctl.configureDispatch({feature:{tokens:70}});
 const first=start();await ctl.drain();
 assert.equal(ctl.featureMeter(ctl.get(first)).tokens,60);
 const second=ctl.submitDesignerDesign({designerThreadId:threadId,id:first,expectedPlanRev:1,design:design+' again'});
 await ctl.drain();
 ctl.dispatchReady();
 const latest=ctl.get(second.id);
 assert.equal(latest.calls,1);
 assert.equal(latest.featureBlock.hit,'tokens');
 assert.throws(()=>ctl.resume(latest.id),/上限/);
 assert.equal(ctl.featureMeter(latest).start,Date.parse(ctl.get(first).events[0].at));
});
test('wall clock keeps running during operator pause',async t=>{
 const {ctl,start}=fixture(t);
 ctl.configureDispatch({feature:{seconds:100}});
 const id=start();
 ctl.pause({id,planRev:0,note:'operator'});
 const now=Date.now;
 try{Date.now=()=>now()+101000;ctl.dispatchReady();assert.equal(ctl.get(id).featureBlock.hit,'seconds');}
 finally{Date.now=now;}
});
test('standing proof requires bound assistant output and ignores injected user messages',t=>{
 const dir=mkdtempSync(join(tmpdir(),'standing-'));
 t.after(()=>rmSync(dir,{force:true,recursive:true}));
 const source=join(dir,'log');
 const config={source,designerThreadId:threadId,runId:'r',enabledAt:new Date(0).toISOString()};
 const meta={type:'session_meta',payload:{id:threadId,originator:'Codex Desktop',account_scoped:true,creator_user_id:'owner',creator_account_id:'account'}};
 const check=(role,id=threadId)=>{
   const message={type:'response_item',timestamp:new Date().toISOString(),payload:{type:'message',id:'msg_010',phase:'commentary',role,content:[{type:'output_text',text:'key'}]}};
   writeFileSync(source,[meta,message].map(JSON.stringify).join('\n'));
   return standingProof(config,{id:'r',designerThreadId:id},'key',Date.now()-1000);
 };
 assert.equal(check('user'),null);assert.equal(check('assistant','fake'),null);assert.equal(check('assistant').messageId,'msg_010');
});

test('temporary window is explicit, bounded, revocable, and cannot silently extend itself',async t=>{
 const {ctl,start}=fixture(t);
 ctl.configureDispatch({feature:{seconds:3600,costMicros:4000000}});
 const id=start();await ctl.drain();
 const grant=ctl.windowAuthority({id,threadId,minutes:5,scopes:['featureLimits'],featureCeiling:{costMicros:7000000}});
 const request={id,planRev:1,dispatchRev:1,action:'featureLimits',note:'approved',grantId:grant.id,limits:{costMicros:7000001}};
 const act=(n,x={})=>ctl.standingAction({...request,...x,requestId:String(n)},{messageId:'m'+n,threadId});
 await assert.rejects(act(1),/超出授权/);
 await assert.rejects(act(2,{action:'audit'}),/专项/);
 await act(3,{limits:{costMicros:6000000}});
 assert.equal(ctl.get(id).policy.feature.costMicros,6000000);
 ctl.windowAuthority({id,threadId,revocationId:grant.id});
 await assert.rejects(act(4,{dispatchRev:2,limits:{costMicros:7000000}}),/专项/);
 const exp=ctl.windowAuthority({id,threadId,minutes:1,scopes:['audit']});
 const now=Date.now;
 try{Date.now=()=>now()+61000;await assert.rejects(act(5,{dispatchRev:2,action:'audit',grantId:exp.id}),/专项/);}
 finally{Date.now=now;}
});
test('writer busy before send can retry once writer releases, never repeats an acknowledged wake',async t=>{
 const {ctl,start}=fixture(t);
 const id=start();await ctl.drain();
 let sends=0;
 const send=Object.assign(async()=>{
   if(!sends++)throw Object.assign(Error('busy'),{code:'designer-writer-busy'});
   return {threadId,turnId:'receipt'};
 },{transport:'codex-app-server',reconcile:async()=>undefined});
 const now=Date.now;
 try{
  await ctl.flushDesignerWake(send);
  assert.equal(ctl.get(id).designerInboxReceipts[0].writerBusy,true);
  Date.now=()=>now()+301000;
  await ctl.flushDesignerWake(send);
  await ctl.flushDesignerWake(send);
  assert.equal(ctl.get(id).designerInboxReceipts[0].state,'delivered');
  assert.equal(sends,2);
 }finally{Date.now=now;}
});
test('standing inspection uses changed approved artifacts only and does not require duty',async t=>{
 const {ctl,start}=fixture(t);
 const id=start();
 for(let i=0;i<3;i++) await Promise.all(ctl.dispatchReady());
 const run=ctl.get(id);
 assert.equal(run.plans[0].tasks[0].state,'accepted');
 let notices=0;
 const send=async()=>{notices++;return {threadId,turnId:'review'}};
 const now=Date.now();
 for(const offset of [0,1000,300000,600000])await ctl.flushStandingChecks(send,'http://localhost',now+offset);
 assert.equal(notices,1);
 assert.equal(ctl.get(id).standingCheck.turnId,'review');
});
test('production defaults expose $100, separate reservations and include every counted token',async t=>{
 const actor=Object.assign(async phase=>phase==='planner'?plan:{report:'missing usage'},{available:()=>true});
 const ctl=openController(':memory:',actor,{applyStartupDefaults:true});
 t.after(()=>ctl.close());
 assert.deepEqual(ctl.settings().feature,{seconds:259200,tokens:100000000,costMicros:100000000,concurrency:30});
 const {id}=ctl.submit({title:'defaults',design,mode:'live'});
 await ctl.drain();ctl.dispatchReady();
 const totals=ctl.featureMeter(ctl.get(id));
 assert.equal(totals.tokens,0);assert.equal(totals.heldTokens,30000000);
 assert.equal(totals.hit,undefined);
});
test('paid API budget reserves then settles at reported rates and persists across restart',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'feature-cost-'));
 const file=join(dir,'test.sqlite');
 let cap;
 const runner=Object.assign(async(phase,c)=>{
   if(phase==='actor')cap=c.maxOutputTokens;
   return {...(phase==='planner'?plan:phase==='actor'?{report:'verified'}:{accepted:true,reason:'OK'}),
     usage:{prompt_tokens:5,completion_tokens:10,total_tokens:15}};
 },{available:()=>true,paidRequestShape:()=>({model:'deepseek-flash',inputTokens:5,outputCap:Infinity})});
 let ctl=openController(file,runner);
 ctl.configureDispatch({feature:{costMicros:100000,tokens:5000,concurrency:1}});
 const {id}=ctl.submit({title:'cost',design,mode:'live'});
 await ctl.drain();
 const before=ctl.featureMeter(ctl.get(id));ctl.close();
 ctl=openController(file,runner);t.after(()=>{ctl.close();rmSync(dir,{recursive:true,force:true});});
 assert.equal(ctl.get(id).state,'audit',ctl.get(id).notice);
 assert.ok(cap<5000);assert.ok(before.costMicros>0);assert.equal(before.heldCost,0);
 assert.equal(ctl.featureMeter(ctl.get(id)).costMicros,before.costMicros);
 assert.equal(before.tokens,75);
});
test('two eligible actors share remaining protection without serializing or doubling it',async t=>{
 const {ctl,start}=fixture(t,phase=>phase==='planner'?{...plan,tasks:plan.tasks.map(a=>({...a,deps:[]}))}:undefined);
 ctl.configureDispatch({feature:{tokens:10000,concurrency:2}});
 const id=start();
 await Promise.all(ctl.dispatchReady());
 const jobs=ctl.dispatchReady();
 const meter=ctl.featureMeter(ctl.get(id));
 assert.equal(jobs.length,2);assert.equal(meter.concurrency,2);
 assert.equal(meter.reservedTokens,9988);
 await Promise.all(jobs);await ctl.drain();
 assert.equal(ctl.featureMeter(ctl.get(id)).tokens,60);
});

test('desktop relay only claims a current writer conflict once and never resends while awaiting proof',async t=>{
 const {ctl,start}=fixture(t);
 const id=start();await ctl.drain();
 let sends=0,checks=0;
 const send=Object.assign(async()=>{
   sends++;throw Object.assign(Error('busy'),{code:'designer-writer-busy'});
 },{transport:'codex-app-server',reconcile:async ({relayDigest})=>{
   assert.match(relayDigest,/^[0-9a-f]{64}$/);
   if(++checks===2)return {threadId,turnId:'confirmed',status:'completed'};
 }});
 const claim=(target=threadId)=>ctl.claimDesktopWake(target,'http://127.0.0.1:9999/');
 assert.equal(claim(),null);
 await ctl.flushDesignerWake(send);
 assert.equal(claim('other'),null);
 const notice=claim();
 assert.equal(notice.threadId,threadId);
 assert.match(notice.prompt,/factory-received:/);
 assert.equal(claim(),null);
 const now=Date.now;
 try{
   Date.now=()=>now()+301000;
   await ctl.flushDesignerWake(send);
   assert.equal(ctl.get(id).designerInboxReceipts[0].state,'unconfirmed');
   Date.now=()=>now()+602000;
   await ctl.flushDesignerWake(send);
   assert.equal(ctl.get(id).designerInboxReceipts[0].turnId,'confirmed');
   assert.equal(claim(),null);
   assert.equal(sends,1);
 }finally{Date.now=now;}
});

test('late desktop reply is reconciled after the issue closed without replaying it',async t=>{
 const {ctl,start}=fixture(t);
 const id=start();await ctl.drain();
 let sends=0;
 const send=Object.assign(async()=>{sends++;throw Object.assign(Error('busy'),{code:'designer-writer-busy'})},
 {transport:'codex-app-server',reconcile:async ({relayDigest})=>relayDigest?{threadId,turnId:'late-reply',status:'completed'}:undefined});
 await ctl.flushDesignerWake(send);
 const wake=ctl.claimDesktopWake(threadId,'http://127.0.0.1:9999/',{maintenance:true});
 assert.match(wake.prompt,/常驻权限/);
 ctl.audit(id,1,true,'ok',undefined,{findings:{'SC-1':'Read A'}});
 const now=Date.now;
 try{
  Date.now=()=>now()+301000;
  await ctl.flushDesignerWake(send);
  assert.equal(ctl.get(id).designerInboxReceipts[0].turnId,'late-reply');
  assert.equal(sends,1);
 }finally{Date.now=now;}
});
