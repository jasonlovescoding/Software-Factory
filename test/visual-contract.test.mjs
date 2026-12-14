import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openController} from '../src/controller.mjs';
import {applyVisualRequirements,visualResult,figureRegister,visualRequirements} from '../src/visual-evidence.mjs';

test('design requires views even if planner omits visualCriteria before dispatching an impossible report task',async()=>{
 const runner=Object.assign(async phase=>phase==='planner'?{plan:'SC-1 check',tasks:[{id:'inspect',title:'Inspect',instruction:'Check',criteria:'Verify',covers:['SC-1'],proof:'report',missingInputs:[]}]}:phase==='actor'?{report:'![concept](sample.png)'}:{accepted:true,reason:'great'}, {available:()=>true});
 const ctl=openController(':memory:',runner);
 try{
  const {id}=ctl.submit({title:'Views',design:'# Example\n- SC-1 [visual:current-1,before-1] Compare roofs',mode:'live'});
  await ctl.drain();
  const run=ctl.get(id);
  assert.equal(run.plans.length,0);
  assert.match(JSON.stringify(run),/未登记所需实机视图/);
  const tasks=[{covers:['SC-1']}];
  const plan=applyVisualRequirements(tasks,run.criteria,'SC-1');
  assert.match(plan,/Compare roofs/);
  assert.deepEqual(tasks[0].requiredViews,['current-1','before-1']);
 }finally{ctl.close();}
});

test('visual approval requires matching captures and observations for every declared view',()=>{
 const task={visualCriteria:'compare',requiredViews:['current-1','before-1']};
 const browser={screenshots:{'current-1':{sha256:'a',revision:'new'},'before-1':{sha256:'b',revision:'old'}},observations:[{current:{screenshot:'a'},before:{screenshot:'b'}}]};
 const helper={status:'finished',observed:true,visualSources:[{id:'current-1',sha256:'a',revision:'new'}],marks:[{id:'current-1',sha256:'a'}]};
 const a={browser,reviewImages:[{id:'concept'}],delegation:{helpers:[helper]}};
 const ok=()=>visualResult({accepted:true},task,a).accepted;
 assert.equal(ok(),null);
 helper.visualSources.push({id:'before-1',sha256:'b',revision:'new'});
 assert.equal(ok(),null);
 helper.visualSources[1].revision='old';
 assert.equal(ok(),true);
 assert.throws(()=>visualRequirements([{id:'SC-1',text:'[visual:] empty'}]));
 const text=['flow','bars'].map(kind=>'```factory-figure\n'+JSON.stringify({kind})+'\n```').join('\n')+'\n![ref](design.png)';
 assert.deepEqual(figureRegister('critic',text,a).map(f=>f.type),['diagram','chart','illustration','capture','capture','comparison','annotation']);
});
