import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { serveFactory } from '../src/server.mjs';

const execute=promisify(execFile);
const command=fileURLToPath(new URL('../scripts/submit-design.mjs',import.meta.url));
test('chat CLI previews without writing, submits files, and appends a design revision',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'factory-cli-'));
  const doc=join(dir,'设计.md'), evidence=join(dir,'复验证据.md');
  const ctl=openController(':memory:',()=>{});
  const server=serveFactory(ctl,{list:()=>[]},{confirmOperator:async()=>true});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const args=['--port',String(server.address().port),'--doc',doc,'--evidence',evidence];
  const invoke=async(...extra)=>JSON.parse((await execute(process.execPath,[command,...args,...extra])).stdout);
  try {
    await writeFile(doc,'# Design from chat\n\nAcceptance criteria.');
    await writeFile(evidence,'Source evidence.');
    const preview=await invoke();
    assert.equal(preview.submitted,false);
    assert.equal(preview.designRev,1);
    assert.equal(ctl.list().length,0);
    const first=await invoke('--submit');
    assert.equal(ctl.get(first.id).evidence,'Source evidence.');
    assert.equal(ctl.get(first.id).mode,'live');
    await writeFile(doc,'# Revisions\nUpdated design.');
    const changed=await invoke('--feature',first.id,'--submit');
    assert.equal(changed.designRev,2);
    assert.equal(changed.title,'Design from chat');
    assert.equal(ctl.get(first.id).state,'superseded');
    await assert.rejects(invoke('--feature',first.id,'--submit'),/最新设计/);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    ctl.close();
    await rm(dir,{recursive:true,force:true});
  }
});

test('first design via bound Designer uses the protected endpoint',async()=>{
  const thread='00000000-0000-7000-8000-000000000099';
  const ctl=openController(':memory:',()=>{},{designerTitles:new Map([[thread,'Test Designer']])});
  let prompts=0;
  const server=serveFactory(ctl,{list:()=>[]},{factoryIdentity:{owner:thread},confirmOperator:async()=>{prompts++;return true;}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const dir=await mkdtemp(join(tmpdir(),'factory-owner-'));
  try {
    const doc=join(dir,'design.md');
    await writeFile(doc,'# First design\nVerify first design.');
    await assert.rejects(execute(process.execPath,[command,'--port',String(server.address().port),'--doc',doc,'--submit']),/designer-design/);
    assert.equal(prompts,0);
    const {stdout}=await execute(process.execPath,[command,'--port',String(server.address().port),'--designer',thread,'--doc',doc,'--submit']);
    assert.equal(prompts,1);
    assert.equal(ctl.get(JSON.parse(stdout).id).designerThreadId,thread);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    ctl.close();
    await rm(dir,{recursive:true,force:true});
  }
});
