import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { createRunners } from '../src/runners.mjs';
import { plannerContract } from '../src/plan-contract.mjs';

const item={id:'baseline',title:'Omitted from diagnostics',instruction:'Sensitive design data',criteria:'Check sources'};
const cases=[
  [{plan:'Private report'},/缺少顶层/,{type:'missing'}],
  [{tasks:{},plan:'Private report'},/必须是数组/,{type:'object'}],
  [{tasks:[],plan:'Private report'},/空数组/,{type:'array',length:0}],
  [{tasks:Array(9).fill(item),plan:'Private report'},/有 9 项/,{type:'array',length:9}],
  [{tasks:[{...item,id:'audit'}],plan:'Private report'},/保留给 Audit/,{type:'array',length:1}],
  [{tasks:[{...item,instruction:'x'.repeat(4001)}],plan:'Private report'},/执行要求.*超长/,{type:'array',length:1}],
];
test('planner validation keeps versioned structure without including model contents',async()=>{
  for (const [reply,message,structure] of cases) {
    const runModel=Object.assign(async()=>reply,{available:()=>true});
    const ctl=openController(':memory:',runModel);
    try {
      const prior=ctl.submit({title:'Plan',design:'First design'});
      const next=ctl.submit({title:'Plan',design:'Changed design',previousId:prior.id});
      await ctl.drain();
      const state=ctl.get(next.id);
      const failure=state.plannerAttempts[0].validation;
      assert.equal(state.state,'waiting');
      assert.equal(failure.designRev,2);
      assert.equal(failure.planRev,1);
      assert.match(failure.error,message);
      assert.deepEqual(failure.structure.tasks,structure);
      assert.doesNotMatch(JSON.stringify(failure),/Private report|Omitted from diagnostics|Sensitive design data/);
      assert.ok((failure.structure.sample?.length ?? 0)<=8);
    } finally {ctl.close();}
  }
});

test('planner receives the same contract that validation uses',async()=>{
  const runners=createRunners({fetcher:async(url,request)=>{
    const prompt=JSON.parse(request.body).messages[0].content;
    assert.ok(prompt.includes(plannerContract));
    for (const rule of ['1 to 8','up to 50','up to 180','up to 4000','up to 2000','Do not generate an audit task']) assert.ok(prompt.includes(rule));
    return Response.json({choices:[{message:{content:JSON.stringify({plan:'# Draft',tasks:[item]})}}]});
  }});
  runners.configure('deepseek',{key:'mock-only'});
  assert.equal((await runners.run('planner',{title:'Draft'},'deepseek')).tasks.length,1);
});
