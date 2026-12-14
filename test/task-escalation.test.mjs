import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';

const providers=[{id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'}, {id:'siliconflow',model:'zai-org/GLM-5.3-Flash'}];
const policy={actor:{ticket:'siliconflow',ceiling:'deepseek'},critic:{ticket:'deepseek',ceiling:'sol-low'}};
async function runCase(kind,{actorLimit=6,reviewAbstains=false}={}) {
  const calls=[];
  const runner=Object.assign(async(phase,ctx)=>{
    if (phase==='planner') return {plan:'# Plan',tasks:[{id:'scene',title:'Scene',instruction:'Check the result',criteria:'Same camera'}]};
    calls.push([phase,ctx.modelProfile.id]);
    if (phase==='actor') return {report:'Result'};
    if(reviewAbstains && ctx.modelProfile.id==='deepseek') return {accepted:null,reason:'Cannot interpret available evidence',failure:{kind:'review_capability',criterion:'Fixed camera'}};
    if(reviewAbstains || (kind==='actor_capability' && ctx.task.redoes===1)) return {accepted:true,reason:'Confirmed'};
    return {accepted:false,reason:'Wrong comparison',failure:{kind,criterion:'Fixed camera',actorRemedy:{kind:'report',instruction:'Cite the supplied view.'}}};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({roles:{...policy,actor:{...policy.actor,maxCalls:actorLimit}},maxRedoes:1});
    const run=ctl.submit({title:'Trial',design:'Confirm fixed camera',mode:'live'},providers);
    for(let i=0;i<(reviewAbstains?5:8);i++) {
      if(ctl.get(run.id).plans[0]?.tasks[0].state==='failed') break;
      await ctl.tick();
    }
    return {run:ctl.get(run.id),calls};
  } finally {ctl.close();}
}

test('a released Actor slot can be reused at a higher tier after a capability rejection',async()=>{
  const {run,calls}=await runCase('actor_capability',{actorLimit:1});
  const task=run.plans[0].tasks[0];
  assert.deepEqual(calls.filter(x=>x[0]==='actor').map(x=>x[1]),['siliconflow','sf-deepseek']);
  assert.equal(task.escalations.actor.to,'sf-deepseek');
  assert.equal(task.state,'accepted');
  assert.equal(run.calls,5);
});

test('missing evidence does not raise models',async()=>{
  const {run,calls}=await runCase('evidence_missing');
  assert.equal(run.plans[0].tasks[0].escalations,undefined);
  assert.deepEqual(calls.filter(x=>x[0]==='actor').map(x=>x[1]),['siliconflow','siliconflow']);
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

