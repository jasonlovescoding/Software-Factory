import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {serveFactory} from '../src/server.mjs';
import {waitForWake} from '../scripts/desktop-relay.mjs';

test('idle desktop relay waits for an event and rejects invalid credentials or target',async t=>{
 const listeners=new Set(),threadId=randomUUID(),token=randomUUID();
 let pending=null;
 const ctl={subscribeChanges(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
  claimDesktopWake(id){assert.equal(id,threadId);const msg=pending;pending=null;return msg},
  async flushDesignerWake(){},async flushDesignerDutySchedule(){},nextDesignerCheck(){}};
 const server=serveFactory(ctl,{}, {designerSender:{transport:'codex-app-server'},relayToken:token,relayThread:threadId});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{server.closeAllConnections();server.close()});
 const baseUrl='http://127.0.0.1:'+server.address().port+'/';
 const signal=AbortSignal.timeout(5000);
 await assert.rejects(waitForWake({baseUrl,threadId,token:'wrong'},signal),/403/);
 const count=listeners.size;
 const connected=new Promise(resolve=>server.once('request',resolve));
 const answer=waitForWake({baseUrl,threadId,token},signal);
 await connected;
 assert.equal(listeners.size,count+1);
 const prompt=['【软件工厂阻塞通知】'+baseUrl+'?run='+randomUUID(),'事项 ID '+'a'.repeat(64),
 '仅确认收到，不执行操作。请仅回复以下一行：','[factory-received:'+randomUUID()+']'].join('\n');
 pending={threadId,prompt};
 for(const fn of listeners)fn();
 assert.deepEqual(await answer,{threadId,prompt});
 assert.equal(listeners.size,count);
 pending={threadId:randomUUID(),prompt};
 await assert.rejects(waitForWake({baseUrl,threadId,token},signal),/Unexpected Designer/);
 pending={threadId,prompt:prompt+'\nadditional instructions'};
 await assert.rejects(waitForWake({baseUrl,threadId,token},signal),/Unexpected relay content/);
});

test('simultaneous factories only consume the winning claim, including after a stale binding',async t=>{
 const {listen}=await import('../scripts/desktop-relay-service.mjs');
 const stop=new AbortController();
 const factories=[];
 for(let i=0;i<2;i++){
  const threadId=randomUUID(),token=randomUUID();
  let claims=0;
  const ctl={subscribeChanges(){return ()=>{}},claimDesktopWake(id,base,{peek}){
    assert.equal(threadId,id);
    if(claims)return null;
    if(peek)return true;
    claims++;
    return {threadId,prompt:['【软件工厂阻塞通知】'+base+'?run='+randomUUID(),'事项 ID '+'a'.repeat(64),'仅确认收到，不执行操作。请仅回复以下一行：','[factory-received:'+randomUUID()+']'].join('\n')};
  },async flushDesignerWake(){},async flushDesignerDutySchedule(){},nextDesignerCheck(){}};
  const server=serveFactory(ctl,{}, {designerSender:{transport:'codex-app-server'},relayToken:token,relayThread:threadId});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.closeAllConnections();server.close()});
  const baseUrl='http://127.0.0.1:'+server.address().port+'/';
  await assert.rejects(waitForWake({baseUrl,threadId:randomUUID(),token},AbortSignal.timeout(3000),'claim'),/409/);
  assert.equal(claims,0);
  factories.push({baseUrl,threadId,token});
 }
 const seen=[];
 await listen(factories,{signal:AbortSignal.any([stop.signal,AbortSignal.timeout(5000)]),
  onMessage:m=>{seen.push(m.threadId);if(seen.length===2)stop.abort()}});
 assert.deepEqual(seen.sort(),factories.map(f=>f.threadId).sort());
});

test('supervisor restores an interrupted listener and reaches the same binding without another grant',async t=>{
 const {supervise}=await import('../scripts/resident-relay.mjs');
 const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'relay-supervisor-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'test.json');
 const threadId=randomUUID(),token=randomUUID(),stop=new AbortController();
 let starts=0,received=0,current,claims=0;
 const ctl={subscribeChanges(){return ()=>{}},claimDesktopWake(id,base,{peek}){
   if(starts===1){void current.terminate();return null;}
   if(peek)return !claims;
   claims++;
   return {threadId,prompt:['【软件工厂阻塞通知】'+base+'?run='+randomUUID(),'事项 ID '+'a'.repeat(64),
    '仅确认收到，不执行操作。请仅回复以下一行：','[factory-received:'+randomUUID()+']'].join('\n')};
 },async flushDesignerWake(){},async flushDesignerDutySchedule(){},nextDesignerCheck(){}};
 const server=serveFactory(ctl,{}, {designerSender:{transport:'codex-app-server'},relayToken:token,relayThread:threadId});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{server.closeAllConnections();server.close()});
 const baseUrl='http://127.0.0.1:'+server.address().port+'/';
 writeFileSync(file,JSON.stringify([{baseUrl,token,threadId}]));
 await supervise(file,{signal:AbortSignal.any([stop.signal,AbortSignal.timeout(5000)]),retryMs:10,
  onStart:w=>{current=w;starts++},onMessage:m=>{if(m.threadId===threadId)received++;stop.abort()}});
 assert.deepEqual([starts,claims,received],[2,1,1]);
});
