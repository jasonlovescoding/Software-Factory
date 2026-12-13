import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';

const providers=[{id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'}, {id:'siliconflow',model:'zai-org/GLM-5.3-Flash'}];
const policy={actor:{ticket:'siliconflow',ceiling:'deepseek'},critic:{ticket:'deepseek',ceiling:'sol-low'}};
async function runCase(kind,{taskCalls=6,reviewAbstains=false}={}) {
  const calls=[];
  const runner=Object.assign(async(phase,ctx)=>{
    if (phase==='planner') return {plan:'# Plan',tasks:[{id:'scene',title:'Scene',instruction:'Check the result',criteria:'Same camera'}]};
    calls.push([phase,ctx.modelProfile.id]);
    if (phase==='actor') return {report:'Result'};
    if(reviewAbstains && ctx.modelProfile.id==='deepseek') return {accepted:null,reason:'Cannot interpret available evidence',failure:{kind:'review_capability',criterion:'Fixed camera'}};
    if(reviewAbstains || ctx.task.redoes===2) return {accepted:true,reason:'Confirmed'};
    return {accepted:false,reason:'Wrong comparison',failure:{kind,criterion:'Fixed camera'}};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:policy,maxRedoes:1,taskCalls});
    const run=ctl.submit({title:'Trial',design:'Confirm fixed camera',mode:'live'},providers);
    for(let i=0;i<(reviewAbstains?5:8);i++) {
      if(ctl.get(run.id).plans[0]?.tasks[0].state==='failed') break;
      await ctl.tick();
    }
    return {run:ctl.get(run.id),calls};
  } finally {ctl.close();}
}

test('repeated same concrete capability failure raises only Actor, once, within ceiling',async()=>{
  const {run,calls}=await runCase('actor_capability');
  const task=run.plans[0].tasks[0];
  assert.deepEqual(calls.filter(x=>x[0]==='actor').map(x=>x[1]),['siliconflow','siliconflow','sf-deepseek']);
  assert.equal(task.escalations.actor.to,'sf-deepseek');
  assert.equal(task.state,'accepted');
  assert.equal(run.calls,7);
});

test('missing evidence and exhausted call budget do not raise models',async()=>{
  for(const [kind,opts] of [['evidence_missing',{}],['actor_capability',{taskCalls:4}]]) {
    const {run,calls}=await runCase(kind,opts);
    assert.equal(run.plans[0].tasks[0].escalations,undefined);
    assert.equal(calls.filter(x=>x[0]==='actor').length,2);
  }
});

test('an unclear instruction leaves the Actor retry loop for replanning',async()=>{
  const {run,calls}=await runCase('instruction_unclear');
  assert.equal(run.plans[0].tasks[0].state,'failed');
  assert.equal(calls.filter(x=>x[0]==='actor').length,1);
});

test('explicit review abstention switches only Critic and reviews the same artifact',async()=>{
  const {run,calls}=await runCase('other',{reviewAbstains:true});
  assert.deepEqual(calls,[['actor','siliconflow'],['critic','deepseek'],['critic','sol-low']]);
  assert.equal(run.plans[0].tasks[0].redoes,0);
  assert.equal(run.state,'audit');
});

