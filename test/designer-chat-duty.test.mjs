import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {serveFactory} from '../src/server.mjs';
import {openController} from '../src/controller.mjs';
import {currentChatBinding,designerChatGrant,pollDesignerChatDuty} from '../src/designer-chat-duty.mjs';

test('a fresh Designer command requires separate confirmation bound to the exact duty proposal',()=>{
  const designer='00000000-0000-7000-8000-000000000102';
  const id='msg_00000000-0000-7000-8000-000000000107';
  const dir=mkdtempSync(join(tmpdir(),'designer-chat-duty-'));
  const source=join(dir,'desktop.jsonl');
  const ctl=openController(':memory:',()=>{},{designerTitles:new Map([[designer,'Designer']])});
  try {
    const run=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'Test'});
    const config={source,designerThreadId:designer,enabledAt:new Date(Date.now()-1000).toISOString(),runId:run.id,receiptDirectory:dir};
    const meta={type:'session_meta',payload:{id:designer,originator:'Codex Desktop',account_scoped:true,creator_user_id:'owner',creator_account_id:'account'}};
    const put=(text,provenance='user',at=Date.now())=>{
      const line={type:'response_item',timestamp:new Date(at).toISOString(),payload:{type:'message',role:'user',id,
        content:[{type:'input_text',text}],internal_chat_message_metadata_passthrough:{turn_id:'fixture-turn',content_item_metadata:[{provenance:{type:provenance}}]}}};
      writeFileSync(source,[meta,line].map(JSON.stringify).join('\n')+'\n');
    };
    put('代班 10 小时','harness');
    assert.equal(designerChatGrant(config),null);
    put('请举例：「代班 10 小时」');
    assert.equal(designerChatGrant(config),null);
    put('代班 10 小时','user',Date.now()-60_000);
    assert.equal(designerChatGrant(config),null);
    put('代班 10 小时');
    assert.equal(designerChatGrant({...config,excludedTurns:['fixture-turn']}),null);
    const originalLines=readFileSync(source,'utf8');
    const injected=JSON.parse(originalLines.split('\n')[1]);
    injected.payload.content[0].text='[software-factory-wake:fixture]\n通知';
    writeFileSync(source,[JSON.stringify(meta),JSON.stringify(injected),originalLines.split('\n')[1]].join('\n'));
    assert.equal(designerChatGrant(config),null);
    put('代班 10 小时');
    const base='http://127.0.0.1:4191/factory/'+designer+'/';
    const pending=pollDesignerChatDuty(ctl,config,base);
    assert.equal(pending.state,'awaiting-confirmation');
    assert.equal(ctl.get(run.id).designerDuty,undefined);
    const confirmDuty=proposal=>{
      assert.deepEqual(proposal,{runId:run.id,designerThreadId:designer,messageId:id,minutes:600,planRev:0});
      return true;
    };
    pollDesignerChatDuty(ctl,config,base,{confirmDuty});
    const state=JSON.parse(readFileSync(join(dir,run.id+'.json'),'utf8'));
    assert.equal(state.origin,base);
    const status=ctl.designerDutyStatus(state);
    assert.equal(status.state,'active');
    assert.ok(Date.parse(status.deadline)-Date.now()>599*60_000);
    const original=ctl.get(run.id).designerDuty;
    pollDesignerChatDuty(ctl,config,base);
    assert.deepEqual(ctl.get(run.id).designerDuty,original);
  } finally {
    ctl.close();
    rmSync(dir,{recursive:true,force:true});
  }
});


test('operator approval binds the exact pending duty and cannot replay across restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'factory-confirm-duty-'));
  const designer='00000000-0000-7000-8000-000000000102';
  const source=join(dir,'messages.jsonl');
  const open=()=>openController(join(dir,'test.sqlite'),()=>{},{designerTitles:new Map([[designer,'Test']])});
  let ctl=open();
  const run=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'Test'});
  const chatDuty={source,designerThreadId:designer,enabledAt:new Date(Date.now()-1000).toISOString(),runId:run.id,receiptDirectory:dir};
  const write=minutes=>writeFileSync(source,[
    {type:'session_meta',payload:{id:designer,originator:'Codex Desktop',account_scoped:true,creator_user_id:'owner',creator_account_id:'account'}},
    {type:'response_item',timestamp:new Date().toISOString(),payload:{type:'message',role:'user',id:'msg_'+crypto.randomUUID(),
      content:[{type:'input_text',text:'代班 '+minutes/60+' 小时'}],
      internal_chat_message_metadata_passthrough:{content_item_metadata:[{provenance:{type:'user'}}]}}},
  ].map(item=>JSON.stringify(item)).join('\n'));
  write(600);
  let approval=()=>false;
  const server=serveFactory(ctl,{list:()=>[]},{chatDuty,
    confirmOperator:()=>approval()});
  t.after(async()=>{
    await new Promise(done=>server.close(done));
    ctl.close();
    rmSync(dir,{recursive:true,force:true});
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  const base='http://127.0.0.1:'+server.address().port+'/api/';
  const pending=async()=>(await fetch(base+'runs').then(r=>r.json()))[0].dutyProposal;
  const post=body=>fetch(base+'confirm-duty',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const capabilities=await fetch(base+'designer-capabilities').then(r=>r.json());
  assert.equal(capabilities.authority.protected,true);
  assert.equal(Object.keys(capabilities.primitives).length,19);
  const invoke=async minutes=>{
    const args=[fileURLToPath(new URL('../skills/designer-duty/scripts/duty.mjs',import.meta.url)),
      'start',base.slice(0,-5),run.id,designer,String(minutes)];
    const result=await promisify(execFile)(process.execPath,args,{env:{...process.env,FACTORY_DUTY_STATE_DIR:dir}});
    assert.ok(!result.stdout.includes('token'));
    return JSON.parse(result.stdout);
  };
  assert.equal((await invoke(600)).state,'awaiting-confirmation');
  assert.equal(ctl.get(run.id).designerDuty,undefined);
  const proposal=await pending();
  const originalSource=chatDuty.source;
  chatDuty.source=join(dir,'missing.jsonl');
  const unavailable=(await fetch(base+'runs').then(r=>r.json()))[0];
  assert.equal(unavailable.id,run.id);
  assert.ok(unavailable.intakeError);
  assert.equal(unavailable.dutyProposal,undefined);
  chatDuty.source=originalSource;
  assert.equal(proposal.minutes,600);
  assert.equal((await post({...proposal,minutes:300})).status,409);
  assert.equal((await post(proposal)).status,403);
  approval=()=>{write(120);return true;};
  assert.equal((await post(proposal)).status,409);
  assert.equal(ctl.get(run.id).designerDuty,undefined);
  approval=()=>true;
  const current=await pending();
  const result=await post(current).then(r=>r.json());
  assert.equal(result.started,true);
  assert.equal((await invoke(120)).reused,true);
  assert.equal(result.token,undefined);
  assert.equal((await post(current)).status,409);
  await new Promise(done=>server.close(done));
  ctl.close();
  ctl=open();
  assert.equal(pollDesignerChatDuty(ctl,chatDuty,base),undefined);
  assert.equal(ctl.get(run.id).designerDuty.id,result.dutyId);
});

test('session feedback uses the original message and survives duplicate submission after restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'factory-single-decision-'));
  const designer=crypto.randomUUID();
  const source=join(dir,'messages.jsonl');
  const runner=Object.assign(async()=>({plan:'Plan',tasks:[{id:'one',title:'One',instruction:'Check',criteria:'Evidence'}]}),{available:()=>true});
  const open=()=>openController(join(dir,'test.sqlite'),runner,{designerTitles:new Map([[designer,'Test']])});
  let ctl=open();
  const run=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'Test'});
  await ctl.tick();
  const chatDuty={source,designerThreadId:designer,enabledAt:new Date(Date.now()-1000).toISOString(),runId:run.id};
  let messageId='msg_'+crypto.randomUUID();
  const write=text=>writeFileSync(source,[
    {type:'session_meta',payload:{id:designer,originator:'Codex Desktop',account_scoped:true,creator_user_id:'owner',creator_account_id:'account'}},
    {type:'response_item',timestamp:new Date().toISOString(),payload:{type:'message',role:'user',id:messageId,
      content:[{type:'input_text',text}],internal_chat_message_metadata_passthrough:{content_item_metadata:[{provenance:{type:'user'}}]}}},
  ].map(item=>JSON.stringify(item)).join('\n'));
  let server;
  async function start() {
    server=serveFactory(ctl,{list:()=>[]},{chatDuty,requireDesignerGrant:true});
    await new Promise(done=>server.listen(0,'127.0.0.1',done));
  }
  t.after(async()=>{
    await new Promise(done=>server.close(done));
    ctl.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const post=()=>fetch('http://127.0.0.1:'+server.address().port+'/api/designer-session-action',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({id:run.id,messageId,action:'audit',note:'Forged'})});
  await start();
  write('工厂 评论 0/1/0 T-1 Wrong version');
  assert.equal((await post()).status,403);
  write('工厂 评论 0/0/0 T-1 Original');
  const decision=await post().then(r=>r.json());
  assert.equal(decision.action,'comment',JSON.stringify(decision));
  await new Promise(done=>server.close(done));
  ctl.close();
  ctl=open();
  await start();
  assert.deepEqual(await post().then(r=>r.json()),decision);
  write('工厂 修正 0/0/0 T-1 Changed');
  assert.equal((await post()).status,409);
  const notes=ctl.get(run.id).plans[0].tasks[0].userFeedback;
  assert.deepEqual(notes.map(item=>item.note),['Original']);
  const next=ctl.submitDesignerDesign({id:run.id,designerThreadId:designer,expectedPlanRev:1,design:'New design'});
  await ctl.tick();
  const api='http://127.0.0.1:'+server.address().port+'/api/';
  const updated=await fetch(api+'designer-capabilities').then(r=>r.json());
  assert.equal(updated.authority.runId,next.id);
  write('工厂 评论 1/0/0 T-2 Reuse');
  const submit=()=>fetch(api+'designer-session-action',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({id:next.id,messageId})});
  assert.equal((await submit()).status,409);
  messageId='msg_'+crypto.randomUUID();
  write('工厂 评论 1/0/0 T-2 New');
  assert.equal((await submit()).status,200);
});

test('an empty owner-bound factory waits for the first design and will not switch roots',()=>{
  const designerThreadId=crypto.randomUUID();
  const cfg={designerThreadId,enabledAt:new Date(0).toISOString(),bindFirstDesign:true};
  const ctl=openController(':memory:',()=>{},{designerTitles:new Map([[designerThreadId,'Test']])});
  try{
    assert.equal(pollDesignerChatDuty(ctl,cfg,'http://127.0.0.1/'),undefined);
    const run=ctl.submitDesignerDesign({designerThreadId,design:'First',expectedPlanRev:0});
    assert.equal(currentChatBinding(ctl,cfg).runId,run.id);
    assert.equal(currentChatBinding(ctl,cfg).enabledAt,run.events[0].at);
    assert.throws(()=>currentChatBinding({list:()=>[run,{...run,id:crypto.randomUUID()}]},cfg),/不唯一/);
  }finally{ctl.close()}
});
