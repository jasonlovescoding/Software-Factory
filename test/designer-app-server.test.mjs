import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDesignerAppServerSender} from '../src/designer-app-server.mjs';

const threadId='00000000-0000-7000-8000-000000000105';
const turnId='00000000-0000-7000-8000-000000000106';
const payload={threadId,key:'blocked:issue',prompt:'Review the isolated issue.'};

function fixture({status='completed',locked=false,reply}={}) {
  const history=[],calls=[];
  let closed=0;
  const open=()=>({
    async request(method,params) {
      calls.push(method);
      if(params.threadId) assert.equal(params.threadId,threadId);
      if(method==='thread/read') return {thread:{id:threadId,turns:history}};
      if(method==='thread/resume') {
        if(locked) throw Error('thread already has an active writer');
        assert.equal(params.sandbox,'read-only');
        return {thread:{id:threadId}};
      }
      if(method==='turn/start') {
        assert.equal(params.approvalPolicy,'never');
        assert.deepEqual(params.sandboxPolicy,{type:'readOnly'});
        assert.match(params.input[0].text,/^\[software-factory-wake:[a-f0-9]{64}\]\nReview/);
        const turn={id:turnId,status:'inProgress',items:[{type:'userMessage',content:params.input}]};
        history.push(turn);
        return {turn};
      }
    },
    notify(method) {assert.equal(method,'initialized');},
    async waitForTurn(owner,id) {
      assert.equal(owner,threadId);
      assert.equal(id,turnId);
      history.at(-1).status=status;
      if(reply) history.at(-1).items.push({type:'agentMessage',phase:'final_answer',text:JSON.stringify(reply)});
      return history.at(-1);
    },
    close(){closed++;},
  });
  return {calls,history,get closed(){return closed;},create:()=>createDesignerAppServerSender({threadId,cwd:'.',model:'model',open})};
}

test('serializes duplicate wake delivery and reads the same completed marker after restart',async()=>{
  const host=fixture();
  const send=host.create();
  const [first,duplicate]=await Promise.all([send(payload),send(payload)]);
  assert.deepEqual(first,{threadId,turnId,status:'completed'});
  assert.deepEqual(duplicate,first);
  const restarted=host.create();
  assert.deepEqual(await restarted.reconcile(payload),first);
  assert.deepEqual(await restarted(payload),first);
  assert.equal(await restarted.reconcile({...payload,key:'missing'}),undefined);
  assert.equal(host.calls.filter(method=>method==='turn/start').length,1);
  assert.equal(host.calls.filter(method=>method==='thread/resume').length,1);
  assert.equal(host.closed,5);
});

test('only the current marker can return data-only Designer advice, including after restart',async()=>{
  const key='a'.repeat(64);
  const reply={interventionId:key,analysis:'Evidence',suggestion:'Check revision'};
  const host=fixture({reply:{...reply,action:'audit',accepted:true}});
  const receipt=await host.create()({...payload,key});
  assert.deepEqual(receipt.advice,reply);
  assert.deepEqual(await host.create().reconcile({...payload,key}),receipt);
  assert.equal(host.calls.filter(method=>method==='turn/start').length,1);
  const stale=fixture({reply});
  assert.equal((await stale.create()({...payload,key:'b'.repeat(64)})).advice,undefined);
});

test('writer ownership, other bound threads and unsuccessful turns fail closed',async()=>{
  const locked=fixture({locked:true});
  const send=locked.create();
  await assert.rejects(send({...payload,threadId:turnId}),/Invalid bound Designer/);
  assert.equal(locked.calls.length,0);
  await assert.rejects(send(payload),/active writer/);
  assert.equal(locked.calls.includes('turn/start'),false);
  const interrupted=fixture({status:'interrupted'});
  await assert.rejects(interrupted.create()(payload),/interrupted/);
  await assert.rejects(interrupted.create()(payload),/interrupted/);
  assert.equal(interrupted.calls.filter(method=>method==='turn/start').length,1);
});

test('desktop relay requires a matching completed Designer reply and never opens another writer',async()=>{
  const {createHash}=await import('node:crypto');
  const host=fixture({locked:true});
  const relayDigest=createHash('sha256').update(turnId).digest('hex');
  const check=()=>host.create().reconcile({...payload,relayDigest});
  const text='[factory-received:'+turnId+']';
  const item={type:'userMessage',text};
  const turn={id:turnId,status:'completed',items:[item]};
  host.history.push(turn);
  assert.equal(await check(),undefined);
  Object.assign(item,{type:'agentMessage',phase:'commentary'});
  assert.equal(await check(),undefined);
  item.phase='final_answer';turn.status='inProgress';
  assert.equal(await check(),undefined);
  turn.status='completed';item.text='[factory-received:'+threadId+']';
  assert.equal(await check(),undefined);
  item.text=text;
  assert.equal((await check()).turnId,turnId);
  assert.ok(!host.calls.includes('thread/resume'));
});
