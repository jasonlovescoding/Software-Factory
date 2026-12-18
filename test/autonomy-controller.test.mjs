import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {drive,initialize,audit} from '../src/autonomy/controller.mjs';
import {openStore,inspect,summary} from '../src/autonomy/store.mjs';
import {contract} from '../src/autonomy/contract.mjs';
import {materialize} from '../src/autonomy/snapshot.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'factory-independent-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const source=join(root,'source'),dir=join(root,'run');
  mkdirSync(source);
  const git=(...args)=>execFileSync('git',args,{cwd:source,encoding:'utf8'}).trim();
  git('init','-q','--template=');
  writeFileSync(join(source,'base'),'unchanged');
  git('add','base');git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','start');
  const route={model:'sim',effort:'low',seconds:60,tokens:1000,rounds:1};
  const config={version:1,name:'Parallel',source,sha:git('rev-parse','HEAD'),design:'Two outcomes.',
    limits:{tokens:100000,seconds:600,concurrency:2,redos:1},roles:{actor:route,critic:route},
    integration:{criteria:['combined'],visual:false},
    tasks:['left','right','end'].map(id=>({id,title:id,goal:id,criteria:['functional'],allow:[id],deps:id==='end'?['left','right']:[],visual:false}))};
  return {config,dir,root};
}
const response=text=>({text,turns:1,usage:{input_tokens:10,output_tokens:5,cached_input_tokens:6}});
function judge(prompt,pass=true){
  const sha=prompt.match(/当前提交 (\w+)/)[1];
  return response(JSON.stringify({sha,verdict:pass?'approve':'reject',summary:pass?'yes':'fix me',findings:[{index:1,pass,evidence:'tested'}]}));
}
function invoke({prompt,workspace}){
  if(prompt.includes('独立的 critic'))return judge(prompt);
  const key=JSON.parse(prompt.match(/"outcome": (".*")/)[1]);
  writeFileSync(join(workspace,key),key);
  return response('done');
}
test('parallel isolated branches, explicit rejection, integrated downstream, exact manual Audit',async t=>{
  const {dir,config,root}=fixture(t);
  await initialize(dir,config);
  let active=0,peak=0,first=true;
  const state=await drive(dir,{invoke:async o=>{
    const {prompt,workspace}=o;
    if (prompt.includes('独立的 actor')) {
      peak=Math.max(peak,++active);
      await wait(80);active--;
      if(prompt.includes('"outcome": "end"')) {
        assert.equal(readFileSync(join(workspace,'left'),'utf8'),'corrected');
        assert.equal(readFileSync(join(workspace,'right'),'utf8'),'right');
        assert.equal(existsSync(join(workspace,'critic')),false);
      }
      if(prompt.includes('fix me')){
        assert.equal(readFileSync(join(workspace,'left'),'utf8'),'left');
        writeFileSync(join(workspace,'left'),'corrected');
        return response('confirmed');
      }
      return invoke(o);
    }
    writeFileSync(join(workspace,'critic'),'not a candidate');
    if(first && prompt.includes('"outcome": "left"')) {first=false;return judge(prompt,false);}
    return judge(prompt);
  }});
  assert.equal(summary(state).status,'audit');
  assert.equal(summary(state).tokens,135);
  assert.equal(peak,2);
  assert.equal(state.nodes[1].redos,1);
  const out=join(root,'out');
  await materialize({repo:join(dir,'repo.git'),sha:state.final,workspace:out});
  assert.deepEqual(['end','left','right'].map(k=>readFileSync(join(out,k),'utf8')),['end','corrected','right']);
  await assert.rejects(audit(dir,config.sha,'wrong'));
  assert.equal(summary(await audit(dir,state.final,'checked')).status,'finished');
  await assert.rejects(audit(dir,state.final,'again'));
});
test('failure blocks only one branch, stale recovery rejected, resume only exact critic',async t=>{
  const {dir,config}=fixture(t);
  await initialize(dir,config);
  const state=await drive(dir,{invoke:o=>{
    if(o.prompt.includes('独立的 critic') && o.prompt.includes('"outcome": "left"'))throw Error('stream lost');
    return invoke(o);
  }});
  assert.equal(state.nodes[2].status,'approved');
  const left=state.nodes[1], id=left.attempts.at(-1).id;
  assert.equal(left.redos,0);assert.equal(left.role,'critic');
  await drive(dir,{invoke:()=>assert.fail()});
  await assert.rejects(drive(dir,{invoke,recovery:{attempt:'bad',note:'test'}}));
  const fixed=await drive(dir,{invoke,recovery:{attempt:id,note:'back up'}});
  assert.equal(fixed.nodes[1].accepted,left.candidate);
  assert.equal(fixed.nodes[1].attempts.length,3);
  assert.ok(fixed.final);
  assert.equal(inspect(dir).final,fixed.final);
});
test('planner and conductor publish a coverage-preserving graph',async t=>{
  const {dir,config}=fixture(t);
  config.roles.planner=config.roles.conductor=config.roles.actor;
  await initialize(dir,config);
  const result=await drive(dir,{invoke:o=>{
    if(o.prompt.includes('独立的 planner'))return response('Plan!');
    if(o.prompt.includes('独立的 conductor'))return response(JSON.stringify({accepted:true,report:'OK',tasks:config.tasks.map(({id,deps})=>({id,deps,guidance:'Build.'}))}));
    return invoke(o);
  }});
  assert.equal(result.nodes[0].attempts.length,2);
  assert.ok(result.final);
});
test('one writer, failed infrastructure, no implicit restart of unreceipted dispatch',async t=>{
  const {dir,config}=fixture(t);
  config.tasks.length=1;
  await initialize(dir,config);
  const store=openStore(dir),n=store.state.nodes[1];
  assert.throws(()=>openStore(dir),/持有/);
  n.status='running';n.attempts.push({id:'lost',sent:true,status:'running'});
  store.save(store.state,{kind:'dispatch'});store.close();
  const s=await drive(dir,{invoke});
  assert.equal(s.nodes[1].attempts.length,1);
  assert.equal(s.nodes[1].status,'blocked');
  assert.match(s.nodes[1].reason,/回执不明/);
});
test('invalid plans, hidden privileges and missing gates refused before work',t=>{
  const {config}=fixture(t);
  for (const patch of [{deps:['left']},{allow:['../']},{allow:['.git/']},{visual:true},{authority:true}]) {
    const c=structuredClone(config);Object.assign(c.tasks[0],patch);
    assert.throws(()=>contract(c));
  }
  delete config.integration;
  config.tasks.pop();
  assert.throws(()=>contract(config));
});
test('reserve before launch, no overspend released into Audit',async t=>{
  const {dir,config}=fixture(t);
  config.tasks.length=1;
  delete config.integration;
  config.limits.tokens=25;
  await initialize(dir,config);
  const state=await drive(dir,{invoke});
  assert.equal(state.nodes[1].attempts[1].reservation,10);
  assert.equal(state.final,undefined);
  assert.match(state.stop,/额度/);
});
test('another process cannot steal reserved capacity, consume a pause or clear it on invalid recovery',async t=>{
  const {dir,config}=fixture(t);
  config.roles.actor.tokens=80; config.limits.tokens=100;
  await initialize(dir,config);
  const pause=join(dir,'pause.request');
  const state=await drive(dir,{invoke:async o=>{
    writeFileSync(pause,'please pause');
    await assert.rejects(drive(dir,{invoke}),/持有/);
    return invoke(o);
  }});
  assert.equal(state.paused,true);
  assert.equal(state.nodes[1].attempts[0].reservation,80);
  assert.equal(state.nodes[2].attempts.length,0);
  await assert.rejects(drive(dir,{invoke,recovery:{attempt:'unknown',note:'oops'}}));
  assert.equal(existsSync(pause),true);
});
test('rejecting unchanged work, protecting original criteria and failed review context',async t=>{
  const {dir,config}=fixture(t);
  config.tasks.length=1;delete config.integration;
  await initialize(dir,config);
  const s=await drive(dir,{invoke:o=>o.prompt.includes('独立的 critic')?judge(o.prompt,false):
    o.prompt.includes('fix me')?response('already fixed'):invoke(o)});
  assert.match(s.nodes[1].reason,/新代码候选/);
  assert.equal(s.nodes[1].redos,1);
  assert.equal(s.nodes[1].attempts.length,3);
});
test('cannot waive a required dependency during planning',async t=>{
  const {dir,config}=fixture(t);
  config.roles.planner=config.roles.conductor=config.roles.actor;
  await initialize(dir,config);
  const s=await drive(dir,{invoke:o=>o.prompt.includes('独立的 planner')?response('test'):
    response(JSON.stringify({accepted:true,report:'OK',tasks:config.tasks.map(({id})=>({id,deps:[],guidance:'go'}))}))});
  assert.equal(s.nodes.length,1);
  assert.match(s.nodes[0].reason,/依赖/);
});
test('report and workbench opt-in route escape all model text; no query controlled paths',async t=>{
  const {dir,config}=fixture(t);
  const {serveFactory}=await import('../src/server.mjs');
  config.design='<script>alert(1)</script>'; config.tasks.length=1;delete config.integration;
  await initialize(dir,config);
  const server=serveFactory({}, {}, {autonomyDir:dir});
  t.after(()=>server.close());
  await new Promise(res=>server.listen(0,'127.0.0.1',res));
  const url='http://127.0.0.1:'+server.address().port+'/autonomy';
  const r=await fetch(url);
  assert.equal(r.status,200);
  assert.match(r.headers.get('content-security-policy'),/default-src 'none'/);
  const html=await r.text();
  assert.ok(html.includes('&lt;script&gt;') && !html.includes('<script>'));
  assert.equal((await fetch(url+'?file=other')).status,404);
});
test('process loss mid-review releases the lease and never silently repeats a model request',async t=>{
  const {dir,config}=fixture(t);
  config.tasks.length=1;delete config.integration;
  await initialize(dir,config);
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const code=`
    import {drive} from '${new URL('../src/autonomy/controller.mjs',import.meta.url)}';
    import {join} from 'node:path';
    import {writeFileSync} from 'node:fs';
    await drive(process.argv[1],{invoke:async ({workspace,prompt})=>{
      if (prompt.includes('独立的 critic')) {
        process.send('reviewing');
        await new Promise(()=>setInterval(()=>{},1000));
      }
      writeFileSync(join(workspace,'left'),'work');
      return {text:'done',turns:1,usage:{input_tokens:4,output_tokens:2}};
    }});
  `;
  const child=spawn(process.execPath,['--input-type=module','-e',code,dir],{stdio:['ignore','ignore','inherit','ipc'],windowsHide:true});
  t.after(()=>{if(child.exitCode===null && !child.signalCode) child.kill();});
  const exited=once(child,'exit');
  const [msg]=await Promise.race([once(child,'message'),exited]);
  assert.equal(msg,'reviewing');
  const old=inspect(dir).nodes[1], last=old.attempts.at(-1);
  assert.equal(last.role,'critic');assert.equal(last.sent,true);
  child.kill('SIGKILL');await exited;
  assert.equal(inspect(dir).nodes[1].status,'blocked');
  const noReplay=await drive(dir,{invoke});
  assert.equal(noReplay.nodes[1].attempts.length,2);
  const result=await drive(dir,{invoke,recovery:{attempt:last.id,note:'operator confirmed loss'}});
  assert.equal(result.final,old.candidate);
  assert.deepEqual(result.nodes[1].attempts.map(a=>a.role),['actor','critic','critic']);
  await audit(dir,result.final,'verified');
});
test('audit can never repair or overwrite corrupted documentation',async t=>{
  const {dir,config}=fixture(t);
  config.tasks.length=1;delete config.integration;
  await initialize(dir,config);
  const s=await drive(dir,{invoke});
  const file=join(dir,'documents','audit.md');
  writeFileSync(file,'wrong');
  await assert.rejects(audit(dir,s.final,'confirm'),/文档/);
  await drive(dir,{invoke});
  assert.equal(readFileSync(file,'utf8'),'wrong');
  assert.equal(inspect(dir).audit,undefined);
});

test('workspace lists a read-only run, requires explicit registration and same-origin intent to start',async t=>{
  const {register,workspace}=await import('../src/autonomy/workspace.mjs');
  const {dir,root,config}=fixture(t);
  await initialize(dir,config);
  let starts=0;
  const server=workspace(root,{run:async()=>{starts++}});
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const id=register(root,dir),path='/runs/'+id;
  const post=(url,o=origin)=>fetch(origin+url,{method:'POST',headers:{Origin:o},redirect:'manual'}).then(r=>r.status);
  assert.equal((await fetch(origin+path)).status,200);
  assert.doesNotMatch(await (await fetch(origin)).text(),/<form/);
  assert.equal(await post(path+'/start'),403);
  register(root,dir,true);
  const url=(await (await fetch(origin)).text()).match(/action="([^"]+)"/)[1];
  assert.equal(await post(url,'https://example.com'),403);
  assert.equal(await post(url),303);
  register(root,dir);
  assert.equal(await post(url),403);
  assert.equal(starts,1);
});
