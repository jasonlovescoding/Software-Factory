import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openController} from '../src/controller.mjs';
import {summarizeUsage,countAgents,roleAttemptsForRevision} from '../web/usage.mjs';

const providers=[{id:'codex',model:'gpt-6.2-sol'},{id:'deepseek',model:'deepseek-flash'},
  {id:'siliconflow',model:'zai-org/GLM-5.3-Flash'}];
const task=(id,deps=[])=>({id,title:id,instruction:'produce evidence',criteria:'check evidence',deps});

test('a scoped replan preserves unaffected work and raises replacements without changing plan version',async()=>{
  const routes=[];
  const runner=Object.assign(async(phase,ctx)=>{
    if(phase==='planner'){
      if(!ctx.previousDag) return {plan:'# original',versionChanges:{design:'Original intent',plan:'Baseline approach'},tasks:[task('good'),task('bad'),task('downstream',['bad'])]};
      return {replan:'patch',versionChanges:{plan:'Should not replace the plan summary',orchestration:'Split bad into two independent checks'},remove:['bad'],tasks:[{...task('new-a'),replaces:['bad']},{...task('new-b'),replaces:['bad']}]};
    }
    routes.push([phase,ctx.task.id,ctx.modelProfile.id]);
    if(phase==='actor') return {report:'observed '+ctx.task.id,usage:{total_tokens:10}};
    return ctx.task.id==='bad'?{accepted:false,reason:'wrong method',failure:{kind:'actor_capability',criterion:'method'}}:{accepted:true,reason:'checked'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner,{concurrency:1});
  try {
    ctl.configureDispatch({roles:{actor:{ticket:'siliconflow',ceiling:'deepseek',maxCalls:3},critic:{ticket:'deepseek',ceiling:'sol-low',maxCalls:3},planner:{maxCalls:1}},
      maxRedoes:0,plannerRevisions:3,maxCalls:40,taskCalls:10});
    const start=ctl.submit({title:'Patch',design:'Same design',mode:'live'},providers);
    await ctl.drain();
    const run=ctl.get(start.id);
    assert.equal(run.state,'audit',run.notice);
    const [before,after]=run.plans;
    assert.deepEqual(before.version,{epoch:0,ver:0,rev:0});
    assert.deepEqual(after.version,{epoch:0,ver:0,rev:1});
    assert.equal(after.markdown,before.markdown);
    assert.deepEqual(before.versionChanges,{design:'Original intent',plan:'Baseline approach'});
    assert.deepEqual(after.versionChanges,{orchestration:'Split bad into two independent checks'});
    const good=after.tasks.find(item=>item.id==='good');
    assert.deepEqual(good.attempts,before.tasks[0].attempts);
    assert.equal(good.number,before.tasks[0].number);
    assert.deepEqual(after.tasks.find(item=>item.id==='downstream').deps,['new-a','new-b']);
    const a=after.tasks.find(item=>item.id==='new-a');
    assert.deepEqual(a.replaces,['bad']);
    assert.ok(a.number>before.tasks.at(-1).number);
    assert.ok(routes.some(x=>x.join()==='actor,new-a,sf-deepseek'));
    assert.ok(routes.some(x=>x.join()==='critic,new-a,sol-low'));
    assert.equal(summarizeUsage([run]).total.total,50);
    for (const phase of ['planner','actor','critic']) {
      assert.deepEqual([before,after].map(plan=>countAgents(roleAttemptsForRevision(run,phase,plan.rev),phase)),
        phase==='planner' ? [1,1] : [2,3]);
    }
  } finally {ctl.close();}
});

test('Actor token protection does not create a new handoff budget after exhaustion',async()=>{
  const observed=[];
  const runner=Object.assign(async(phase,ctx)=>{
    if(phase==='planner') return {plan:'# p',tasks:[task('node')]};
    if(phase==='critic') {
      assert.equal(ctx.task.report,'partial but valid');
      assert.equal(ctx.actorProtection.kind,'tokens');
      return {accepted:true,reason:'adequate evidence'};
    }
    if(ctx.helperInstruction) {
      observed.push(ctx.helperInstruction);
      return {report:'evidence',usage:{total_tokens:85}};
    }
    if(ctx.delegatedEvidence!==undefined) throw new Error('A handoff must not exceed the original budget');
    const make=instruction=>({ticket:'deepseek',reason:'Independent evidence',instruction});
    return {delegates:[make('first'),make('second')],usage:{total_tokens:20}};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try{
    ctl.configureDispatch({roles:{actor:{protection:{tokens:100}}},maxCalls:20,taskCalls:10,plannerRevisions:0});
    const run=ctl.submit({title:'Tokens',design:'Token cap',mode:'live'},providers);
    await ctl.drain();
    const done=ctl.get(run.id);
    assert.equal(done.state,'waiting',done.notice);
    assert.equal(done.interventions.length,1);
    assert.deepEqual(observed,['first']);
    assert.equal(summarizeUsage([done]).total.total,105);
    assert.equal(done.plans[0].tasks[0].attempts[0].diagnostic.code,'execution-protection-tokens');
  } finally {ctl.close();}
});

test('one-time Designer amendment uses Codex to publish a new plan in the same epoch',async()=>{
  const thread='00000000-0000-7000-8000-000000000101';
  const runner=Object.assign(async(phase,ctx,provider)=>{
    if(phase==='planner'){
      assert.equal(provider,'codex');
      return ctx.designAmendment ? {plan:'# adjusted',tasks:[task('updated')]} : {plan:'# original',tasks:[task('first')]};
    }
    if(phase==='actor') return {report:'done'};
    return {accepted:false,reason:'need decision',failure:{kind:'instruction_unclear',criterion:'design'}};
  },{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[thread,'Designer']])});
  try{
    ctl.configureDispatch({plannerRevisions:2,maxCalls:20});
    const run=ctl.submit({title:'Amendment',designerThreadId:thread,design:'Unchanged design',mode:'live'},providers);
    await ctl.tick();await ctl.tick();await ctl.tick();
    const grant=ctl.authorizeDesignerAmendment(run.id);
    const note={key:grant.key,designerThreadId:thread,note:'Use the simpler documented method'};
    assert.throws(()=>ctl.submitDesignerAmendment(run.id,{...note,designerThreadId:'other'}),/授权无效/);
    ctl.submitDesignerAmendment(run.id,note);
    assert.throws(()=>ctl.submitDesignerAmendment(run.id,note),/授权无效/);
    await ctl.tick();
    const made=ctl.get(run.id);
    assert.deepEqual(made.plans.map(p=>p.version),[{epoch:0,ver:0,rev:0},{epoch:0,ver:1,rev:0}]);
    assert.equal(made.design,'Unchanged design');
    assert.equal(made.designAmendments[0].status,'applied');
  } finally {ctl.close();}
});

test('a parent continuation counts as a request but does not consume a new agent slot',async()=>{
  const runner=Object.assign(async(phase,ctx)=>{
    if(phase==='planner') return {plan:'# p',tasks:[task('node')]};
    if(phase==='critic') return {accepted:true,reason:'verified'};
    if(ctx.helperInstruction) return {report:'helper'};
    if(ctx.delegatedEvidence) {assert.equal(ctx.delegatedEvidence.length,2);return {report:'result'};}
    return {delegates:[{ticket:'deepseek',reason:'check',instruction:'Check evidence'},{ticket:'deepseek',reason:'verify',instruction:'Check source'}]};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    ctl.configureDispatch({maxCalls:4,taskCalls:3,roles:{actor:{maxCalls:1}}});
    const run=ctl.submit({title:'Agents',design:'Test counting',mode:'live'},providers);
    await ctl.drain();
    const completed=ctl.get(run.id);
    assert.equal(completed.state,'audit',completed.notice);
    assert.equal(completed.calls,6);
    assert.equal(completed.plans[0].tasks[0].attempts[0].delegation.helpers.length,2);
  } finally {ctl.close();}
});
