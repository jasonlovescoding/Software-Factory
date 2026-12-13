import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openController } from '../src/controller.mjs';

const runner = Object.assign(async phase => {
  if (phase==='planner') return {plan:'# Review',tasks:[{id:'review',title:'Review',instruction:'Check design',criteria:'Evidence'}]};
  if (phase==='actor') return {report:'Design reviewed'};
  return {accepted:true,reason:'Report checked'};
}, {available:()=>true});
const design = {title:'Candidate gate',design:'Deliver candidate code.',mode:'live',delivery:'candidate'};

test('candidate Audit requires a new immutable Git revision and human validation evidence', async () => {
  const workspace=mkdtempSync(join(tmpdir(),'factory-candidate-'));
  const git=(...args)=>execFileSync('git',['-C',workspace,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const ctl=openController(':memory:',runner,{candidateWorkspace:workspace});
  try {
    git('init','-q');
    git('config','user.name','Factory Test');
    git('config','user.email','factory-test@example.invalid');
    git('config','commit.gpgsign','false');
    writeFileSync(join(workspace,'example.mjs'),'export const version = 1;\n');
    git('add','example.mjs');
    git('commit','-qm','Baseline');
    const base=git('rev-parse','HEAD');
    const run=ctl.submit(design);
    await ctl.drain();
    assert.equal(ctl.get(run.id).state,'awaiting_candidate');
    assert.throws(()=>ctl.audit(run.id,1,true,'Looks good'),/验收状态/);
    assert.throws(()=>ctl.registerCandidate(run.id,1,base,'Evidence'),/新提交/);
    writeFileSync(join(workspace,'example.mjs'),'export const version = 2;\n');
    git('add','example.mjs');
    git('commit','-qm','Candidate');
    const revision=git('rev-parse','HEAD');
    assert.throws(()=>ctl.registerCandidate(run.id,1,revision,''),/复验证据/);
    const registered=ctl.registerCandidate(run.id,1,revision,'Replayed candidate and checked version 2.');
    assert.equal(registered.state,'audit');
    assert.equal(registered.candidate.changeCount,1);
    assert.throws(()=>ctl.audit(run.id,1,true,'Wrong SHA',base),/同一候选/);
    writeFileSync(join(workspace,'example.mjs'),'export const version = 3;\n');
    assert.throws(()=>ctl.audit(run.id,1,true,'Drifted worktree',revision),/干净工作区/);
    git('restore','--','example.mjs');
    const done=ctl.audit(run.id,1,true,'Verified this exact revision',revision);
    assert.equal(done.state,'done');
    assert.equal(done.audit.revision,revision);
    assert.throws(()=>ctl.submit({...design,previousId:run.id,delivery:'report'}),/改变交付类型/);
  } finally {ctl.close(); rmSync(workspace,{recursive:true,force:true});}
});

test('report-only instance rejects a candidate delivery request before dispatch',()=>{
  const ctl=openController(':memory:',runner);
  try {assert.throws(()=>ctl.submit(design),/工作区/);} finally {ctl.close();}
});
