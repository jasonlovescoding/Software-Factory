import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {SessionManager} from '../src/session-manager.mjs';

function setup(t){
  const directory=mkdtempSync(join(tmpdir(),'factory-host-'));
  const threads=new Map(),starts=[],instances=[];
  const open=({onClose})=>{
    let reject;
    return {notify(){},close(){onClose();reject?.(Error('offline'));},
      async request(method,p){
        if(method==='initialize') return {};
        if(method==='thread/start'){
          const thread={id:randomUUID(),turns:[]};threads.set(thread.id,thread);return {thread};
        }
        const thread=threads.get(p.threadId);
        if(!thread) throw Error('no rollout found for thread id '+p.threadId);
        if(method==='thread/resume'||method==='thread/read') return {thread};
        assert.equal(method,'turn/start');
        const turn={id:randomUUID(),status:'inProgress',items:[{type:'userMessage',content:p.input}]};
        thread.turns.push(turn);turn.params=p;starts.push(turn);
        return {turn};
      },
      waitForTurn(id,turnId){
        const turn=threads.get(id).turns.find(t=>t.id===turnId);
        return new Promise((ok,fail)=>{reject=fail;turn.finish=(text,lost=false)=>{
          turn.status='completed';turn.items.push({type:'agentMessage',text});
          if(!lost) ok({id:turn.id,status:'completed'});
        };});
      }};
  };
  t.after(()=>{instances.forEach(m=>m.close());rmSync(directory,{recursive:true,force:true});});
  return {starts,threads,make:()=>{const m=new SessionManager({directory,model:'fake',open});instances.push(m);return m;}};
}
const spec={key:'a',title:'A',role:'Designer'};
test('one writer per conversation, independent queues, user cannot impersonate a factory event',async t=>{
  const {make,starts}=setup(t),m=make();
  const {threadId}=await m.ensure(spec),other=await m.createDiscussion('B');
  const msg={id:randomUUID(),text:'first',source:'factory'};
  m.enqueue(threadId,msg);m.enqueue(threadId,msg);
  assert.throws(()=>m.enqueue(threadId,{...msg,text:'changed'}));
  assert.equal(m.get(threadId).messages[0].source,'user');
  const event={key:'blocked',threadId,prompt:'test'};
  const receipts=Promise.all([m.sender(event),m.sender(event)]);
  await assert.rejects(m.sender({...event,threadId:other.threadId}));
  m.enqueue(other.threadId,{id:randomUUID(),text:'other'});
  await tick();assert.equal(starts.length,2);
  starts[1].finish('B');starts[0].finish('A');await tick();
  assert.equal(starts.length,3);starts[2].finish('ack');
  const [one,two]=await receipts;assert.equal(one.turnId,two.turnId);
  assert.equal((await m.sender.reconcile(event)).turnId,one.turnId);
  assert.deepEqual(m.get(threadId).messages.map(m=>m.answer),['A','ack']);
  assert.equal(m.get(other.threadId).messages.length,1);
});
test('restart recovers the exact provider turn after a lost callback, never replays unknown sends',async t=>{
  const {make,starts}=setup(t);const m=make(),{threadId}=await m.ensure(spec);
  const event={threadId,key:'a',prompt:'wake'};
  const pending=m.sender(event).catch(()=>null);await tick();
  starts[0].finish('received',true);m.close();await pending;
  const m2=make();await m2.ensure(spec);
  assert.equal((await m2.sender.reconcile(event)).turnId,starts[0].id);
  m2.enqueue(threadId,{id:'id',text:'no callback'});await tick();m2.close();await tick();
  const m3=make();await m3.ensure(spec);
  assert.equal(m3.get(threadId).messages[1].status,'uncertain');
  assert.equal(starts.length,2);
});
test('empty session retains its address and cannot silently replace a populated thread',async t=>{
  const {make,starts,threads}=setup(t);const m=make(),{threadId}=await m.ensure(spec);m.close();threads.clear();
  const m2=make();await m2.ensure(spec);m2.enqueue(threadId,{id:'one',text:'hi'});await tick();
  starts[0].finish('welcome');await tick();m2.close();threads.clear();
  await assert.rejects(make().ensure(spec),/no rollout/);
});
test('handover keeps the original owner and only imports unresolved delivered events once',async t=>{
  const {make,starts}=setup(t),m=make();
  const run={id:randomUUID(),designerThreadId:randomUUID(),title:'A',plans:[],interventions:[{id:'a',title:'a'}],
    designerInboxReceipts:[{key:'a',state:'delivered',transport:'codex-app-server'}]};
  const id=await m.attach(run);
  m.handover(run);m.handover(run);await tick();assert.equal(starts.length,1);
  assert.equal(m.get(run.designerThreadId).threadId,id);
  starts[0].finish('handover');await tick();
  assert.throws(()=>m.bind(id,randomUUID()));
  await assert.rejects(m.sender({threadId:run.designerThreadId,runId:'wrong',key:'b',prompt:'bad'}));
});
test('discussion forwards only an existing answer to the same run, never as authority',async t=>{
 const {make,starts}=setup(t),m=make(),owner=await m.ensure(spec);
 m.bind(owner.threadId,'r');
 const run={id:'r',designerThreadId:owner.threadId};
 const d=await m.createDiscussion('B','r'),id=randomUUID();
 m.enqueue(d.threadId,{id,text:'analysis'});
 await tick();
 assert.throws(()=>m.advise(d.threadId,id,run));
 starts[0].finish('approve audit');
 await tick();
 assert.throws(()=>m.advise(d.threadId,id,{...run,id:'other'}));
 assert.throws(()=>m.advise(owner.threadId,id,run));
 const sent=m.advise(d.threadId,id,run);
 assert.equal(m.advise(d.threadId,id,run).id,sent.id);
 const messages=m.get(owner.threadId).messages;
 assert.equal(messages.length,1);
 assert.equal(messages[0].source,'advice');
 assert.equal(messages[0].text,'approve audit');
 await tick();
 assert.match(starts[1].items[0].content[0].text,/无操作权限/);
 starts[1].finish('建议已读');
 await tick();
 assert.equal(m.get(owner.threadId).messages[0].action,undefined);
 assert.equal(m.get(d.threadId).messages[0].adviceStatus,'completed');
});
test('queued messages retain the selected Codex model and effort when switching',async t=>{
 const {make,starts}=setup(t),m=make(),s=await m.ensure(spec);
 m.enqueue(s.threadId,{id:randomUUID(),text:'first'});
 await tick();
 assert.throws(()=>m.switchModel(s.threadId,{provider:'other',model:'x',effort:'low'}));
 m.switchModel(s.threadId,{provider:'codex',model:'next',effort:'medium'});
 m.enqueue(s.threadId,{id:randomUUID(),text:'second'});
 assert.deepEqual(m.get(s.threadId).messages.map(x=>[x.model,x.effort]),[['fake','low'],['next','medium']]);
 starts[0].finish('ok');await tick();starts[1].finish('ok');await tick();
});

test('one bounded upgrade per question, manual pin wins, wake receipt waits for final turn',async t=>{
 const {make,starts}=setup(t),m=make(),s=await m.ensure(spec);
 const [top,mid,base]=['high','medium','low'].map(id=>({id,provider:'codex',model:'fake',effort:id}));
 m.tickets=()=>[top,mid,base];
 m.switchModel(s.threadId,base,mid);
 const wake=m.wake({threadId:s.threadId,key:'a',text:'event'});
 await tick();
 const req=id=>JSON.stringify({upgradeTicket:id,reason:'complex'});
 starts[0].finish(req('medium'));await tick();
 assert.equal(starts[1].params.effort,'medium');
 starts[1].finish('final');
 assert.equal((await wake).turnId,starts[1].id);
 assert.equal(m.get(s.threadId).messages[0].upgrade.reason,'complex');
 m.enqueue(s.threadId,{id:'b',text:'next'});await tick();
 assert.equal(starts[2].params.effort,'low');
 starts[2].finish(req('high'));await tick();
 assert.equal(m.get(s.threadId).messages[1].status,'failed');
 m.enqueue(s.threadId,{id:'c',text:'next'});await tick();
 m.switchModel(s.threadId,base);
 starts[3].finish(req('medium'));await tick();
 assert.equal(starts.length,4);
});
