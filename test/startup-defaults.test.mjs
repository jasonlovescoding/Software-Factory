import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
test('next launch stages new defaults once and preserves existing design and total limits',()=>{
  const dir=mkdtempSync(join(tmpdir(),'factory-startup-'));
  const path=join(dir,'state.sqlite');
  let ctl=openController(path,()=>{});
  try {
    ctl.configureDispatch({maxCalls:22,taskCalls:10});
    const before=ctl.submit({title:'Existing',design:'Check',mode:'live'});
    ctl.close();
    ctl=openController(path,()=>{},{applyStartupDefaults:true});
    const next=ctl.settings();
    assert.deepEqual(Object.values(next.roles).map(r=>[r.ticket,r.ceiling,r.maxCalls]),[
      ['sol-low','codex-api-7330bfd1dc0cb895d2c0',30],['siliconflow-low','sol-low',20],['deepseek-low','sol-low',10]]);
    assert.deepEqual(ctl.ladder(),['codex-api-7330bfd1dc0cb895d2c0','codex-api-abce272d1fb11d7005e4','sol-low','deepseek-max','deepseek-high','deepseek-low',
      'siliconflow-low']);
    assert.equal(next.roles.actor.model,'zai-org/GLM-5.3-Flash');
    assert.equal(next.maxCalls,22);
    assert.equal(next.taskCalls,10);
    assert.equal(ctl.get(before.id).policy.roles.actor.provider,'deepseek');
    ctl.configureDispatch({...next,maxCalls:23});
    ctl.close();
    ctl=openController(path,()=>{},{applyStartupDefaults:true});
    assert.equal(ctl.settings().maxCalls,23);
  } finally {ctl.close();rmSync(dir,{recursive:true,force:true});}
});

test('fresh factory starts with the approved execution protection',()=>{
  const ctl=openController(':memory:',()=>{},{applyStartupDefaults:true});
  try {
    const policy=ctl.settings();
    assert.deepEqual(Object.fromEntries(Object.entries(policy.roles).map(([role,{protection,maxCalls}])=>[role,{...protection,maxCalls}])),{
      planner:{seconds:1800,rounds:300,tokens:30000000,costMicros:9000000,maxCalls:30},
      actor:{seconds:1200,rounds:200,tokens:20000000,costMicros:6000000,maxCalls:20},
      critic:{seconds:600,rounds:100,tokens:10000000,costMicros:3000000,maxCalls:10},
    });
    assert.equal(policy.plannerRevisions,9);
    assert.equal(policy.maxRedoes,6);
  } finally {ctl.close();}
});
