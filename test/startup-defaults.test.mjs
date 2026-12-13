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
      ['sol-low','sol-medium',6],['siliconflow','sol-low',19],['deepseek','sol-low',15]]);
    assert.equal(next.maxCalls,22);
    assert.equal(next.taskCalls,10);
    assert.equal(ctl.get(before.id).policy.roles.actor.provider,'deepseek');
    ctl.configureDispatch({...next,maxCalls:23});
    ctl.close();
    ctl=openController(path,()=>{},{applyStartupDefaults:true});
    assert.equal(ctl.settings().maxCalls,23);
  } finally {ctl.close();rmSync(dir,{recursive:true,force:true});}
});
