import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {initialize,drive,audit} from '../src/autonomy/controller.mjs';
import {verifyRun} from '../src/autonomy/verify.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'factory-verification-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const source=join(root,'input'), dir=join(root,'run');
  mkdirSync(source);
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',...args],{cwd:source,encoding:'utf8'}).trim();
  git('init','-q','--template=');
  writeFileSync(join(source,'index.html'),'<h1>Test</h1>');
  git('add','index.html');
  git('-c','user.name=Test','-c','user.email=t@localhost','commit','-qm','input');
  const route={model:'sim',effort:'low',seconds:60,tokens:1000,rounds:1};
  const config={version:1,name:'Verify',source,sha:git('rev-parse','HEAD'),design:'Two outcomes.',
    limits:{tokens:100000,seconds:600,concurrency:2,redos:1},roles:{actor:route,critic:route},
    tasks:['left','right'].map(id=>({id,title:id,goal:id,criteria:['tested'],allow:[id],deps:[],visual:false})),
    integration:{criteria:['together'],visual:false}};
  async function corrupt(file,pattern) {
    const original=readFileSync(file);
    writeFileSync(file,'forged');
    try { await assert.rejects(verifyRun(dir),pattern); }
    finally { writeFileSync(file,original); }
  }
  async function alter(change,pattern) {
    const db=new DatabaseSync(join(dir,'autonomy.sqlite'));
    const old=db.prepare('SELECT body FROM state WHERE id=1').get().body;
    const store=db.prepare('UPDATE state SET body=? WHERE id=1');
    try {
      const state=JSON.parse(old);
      change(state);
      store.run(JSON.stringify(state));
      await assert.rejects(verifyRun(dir),pattern);
    } finally { store.run(old); db.close(); }
  }
  return {dir,config,corrupt,alter};
}
function answer(body,images=[]) {
  return {text:typeof body==='string'?body:JSON.stringify(body),turns:1,
    usage:{input_tokens:10,output_tokens:5},attachedImages:images};
}
function review(prompt,images=[],pass=true) {
  const sha=prompt.match(/当前提交 (\w+)/)[1];
  return answer({sha,verdict:pass?'approve':'reject',summary:'seen',findings:[{index:1,pass,evidence:'inspected'}]},images);
}

test('Audit checks registered git lineage, plan, rework, journal and immutable documents offline',async t=>{
  const {config,dir,corrupt,alter}=fixture(t);
  config.roles.planner=config.roles.conductor=config.roles.actor;
  await initialize(dir,config);
  await assert.rejects(verifyRun(dir),/Audit/);
  let failed=false,first=true;
  const invoke=({prompt,workspace})=>{
    if(prompt.includes('独立的 planner')) return answer('Plan');
    if(prompt.includes('独立的 conductor')) return answer({accepted:true,report:'OK',
      tasks:config.tasks.map(({id,deps})=>({id,deps,guidance:'test'}))});
    const left=prompt.includes('"outcome": "left"');
    if(prompt.includes('独立的 critic')) {
      if(left && !failed) {failed=true; throw Error('lost');}
      if(left && first) {first=false;return review(prompt,[],false);}
      return review(prompt);
    }
    writeFileSync(join(workspace,left?'left':'right'),first?'one':'two');
    return answer('delivery');
  };
  const blocked=await drive(dir,{invoke});
  const state=await drive(dir,{invoke,recovery:{attempt:blocked.nodes[1].attempts.at(-1).id,note:'resolved'}});
  assert.ok(state.final);
  rmSync(config.source,{recursive:true});
  rmSync(join(dir,'work'),{recursive:true});
  const checked=await verifyRun(dir);
  assert.equal(checked.sha,state.final);
  assert.ok(checked.ok && checked.checks>0);
  await alter(s=>{s.final=s.base;},/最终提交/);
  await alter(s=>{s.nodes[1].attempts.at(-1).delivery='other';},/交付编号/);
  await alter(s=>{s.nodes[2].spec.criteria=['changed'];},/验收条件/);
  await alter(s=>{s.nodes.at(-1).attempts.at(-1).base=s.base;},/派出|输入/);
  await alter(s=>{s.nodes[1].attempts[0].result.delivery.files=['other'];},/文件清单/);
  await corrupt(join(dir,'documents','audit.md'),/文档/);
  const id=state.nodes[1].attempts[0].id;
  await corrupt(join(dir,'attempts',id,'request.md'),/请求摘要/);
  await corrupt(join(dir,'attempts',id,'answer.md'),/答复摘要/);
  await audit(dir,state.final,'checked');
  assert.equal((await verifyRun(dir)).sha,checked.sha);
  await corrupt(join(dir,'repo.git','refs','factory','snapshots',state.final));
});

const chrome=process.env.FACTORY_TEST_CHROME,playwright=process.env.FACTORY_TEST_PLAYWRIGHT;
test('hashes real exploratory, probe and integration regression evidence, including retained inputs',
  {skip:!chrome||!playwright},async t=>{
  const {dir,config,alter,corrupt}=fixture(t);
  config.browser={chrome,playwright};
  config.tasks.length=1;
  const steps=[['open','index.html'],['shot','frame'],['eval','()=>document.querySelector("h1").innerText==="Test"']];
  Object.assign(config.tasks[0],{probe:steps,visual:true});
  await initialize(dir,config);
  const state=await drive(dir,{invoke:({workspace,prompt,images})=>{
    if(prompt.includes('独立的 critic')) return review(prompt,images);
    writeFileSync(join(workspace,'left'),'yes');
    writeFileSync(join(workspace,'.factory','inbox','explore.json'),JSON.stringify({steps}));
    return answer('done');
  }});
  assert.ok(state.final,state.nodes.map(n=>n.reason).join(' '));
  const [actor,critic]=state.nodes[1].attempts;
  const combined=state.nodes[2].attempts[0];
  assert.equal((await verifyRun(dir)).sha,state.final);
  await alter(s=>{s.nodes[1].attempts[1].attachedImages=[];},/图片输入/);
  await corrupt(join(dir,'attempts',actor.id,'preview','explore','frame.png'),/截图摘要/);
  await corrupt(join(dir,'attempts',critic.id,'probe','request.json'),/请求摘要/);
  await corrupt(join(dir,'attempts',combined.id,'regression','left','frame.png'),/截图摘要/);
  await corrupt(join(dir,'attempts',combined.id,'regression','left','result.json'));
});
