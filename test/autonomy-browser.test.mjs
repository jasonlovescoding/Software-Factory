import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {runProbe,startBrowser} from '../src/autonomy/browser.mjs';

const chrome = process.env.FACTORY_TEST_CHROME;
const playwright = process.env.FACTORY_TEST_PLAYWRIGHT;
const real = {skip:!chrome || !playwright,timeout:60000};
const hash = body => createHash('sha256').update(body).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'factory-interactive-'));
  const workspace = join(root,'agent'), archive = join(root,'archive'), source = join(root,'source');
  await mkdir(workspace);
  await mkdir(source);
  t.after(()=>rm(root,{recursive:true,force:true}));
  const post = async (id,steps) => {
    const file = join(workspace,'.factory','inbox',id);
    await writeFile(file+'.tmp',JSON.stringify({steps}));
    await rename(file+'.tmp',file+'.json');
  };
  const result = async id => {
    for (;;) {
      try { return JSON.parse(await readFile(join(workspace,'.factory','out',id,'result.json'),'utf8')); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      await delay(50);
    }
  };
  return {workspace,archive,source,root,config:{chrome,playwright},post,result};
}

test('browser authority, static root, workspace and receipts must be separate',async t=>{
  const opts = await fixture(t);
  await assert.rejects(startBrowser({...opts,archive:join(opts.workspace,'proof')}),/Separate browser archive/);
  const config = {chrome:process.execPath,playwright:opts.workspace};
  await assert.rejects(startBrowser({...opts,config}),/External browser tools/);
  await assert.rejects(startBrowser({...opts,config:{...config,staticRoot:opts.root}}),/Separate static root/);
});

async function mockTools(opts) {
  const fake = join(opts.root,'mock.cjs');
  await writeFile(fake,'exports.chromium = { launch() { throw Error("Unexpected launch"); } };');
  opts.config = {chrome:process.execPath,playwright:fake};
  return startBrowser(opts);
}

test('malformed requests get an actionable receipt and cannot replace a previous one', {timeout:5000}, async t=>{
  const opts = await fixture(t);
  const tool = await mockTools(opts);
  t.after(()=>tool.close());
  const name = join(opts.workspace,'.factory','inbox','bad');
  await writeFile(name+'.tmp','{');
  await rename(name+'.tmp',name+'.json');
  assert.equal((await opts.result('bad')).ok,false);
  await writeFile(name+'.json',JSON.stringify({steps:[['open','file:///tmp/drop.html']]}));
  await opts.post('next',[['open','../secret.html']]);
  const results = await tool.close();
  assert.deepEqual(results.map(r=>r.id),['bad','next']);
  assert.equal(await readFile(join(opts.archive,'bad','request.json'),'utf8'),'{');
  assert.match((await opts.result('next')).error,/HTML path/);
});

test('real Chrome gives the Actor interactive, offline, isolated previews with pinned bytes', real, async t=>{
  const opts = await fixture(t);
  const {workspace,source,archive,post,result} = opts;
  let outside = 0;
  const server = createServer((_req,res)=>{outside++;res.end('outside');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const remote = 'http://127.0.0.1:'+server.address().port+'/probe';
  const forbidden = join(source,'secret.txt');
  await writeFile(forbidden,'outside');
  await link(forbidden,join(workspace,'hard.txt'));
  await symlink(source,join(workspace,'escape'),'junction');
  const html = '<button id="x" onclick="this.innerText=42">start</button><script type="module" src="./run.mjs"></script>';
  await writeFile(join(workspace,'场景.html'),html);
  await writeFile(join(workspace,'run.mjs'),'setTimeout(()=>{window.ready=true},100);');
  const browser = await startBrowser(opts);
  t.after(()=>browser.close());
  assert.match(browser.instructions,/\.factory\/inbox/);
  const targets = JSON.stringify([remote,pathToFileURL(forbidden).href,'/.factory/inbox/actor.json',
    '/escape/secret.txt','/hard.txt','/%2efactory/inbox/actor.json','/%2e%2e/secret.txt','/escape%2Fsecret.txt']);
  await post('actor',[
    ['open','场景.html?v=1'],['ready','()=>window.ready'],['click','#x'],
    ['eval','document.querySelector("button").innerText'],
    ['eval','async ()=>Promise.all('+targets+'.map(async u=>{try{return await(await fetch(u)).text()}catch{return "denied"}}))'],
    ['shot','frame'],['reload'],['eval','()=>document.querySelector("button").innerText'],
    ['eval','async ()=> (await fetch(URL.createObjectURL(new Blob(["texture"])))).text()'],
  ]);
  const first = await result('actor');
  assert.ok(first.ok,first.error);
  assert.equal(first.data[3],'42');
  assert.equal(first.data[7],'start');
  assert.equal(first.data[8],'texture');
  assert.deepEqual(first.data[4],JSON.parse(targets).map(()=>'denied'));
  assert.equal(outside,0);
  assert.ok(first.denied>=4);
  assert.ok(first.served.some(f=>f.file==='场景.html' && f.sha256===hash(html)));
  assert.equal(first.screenshots[0].file,'actor/frame.png');
  await writeFile(join(workspace,'.factory','out','actor','frame.png'),'tampered');
  await post('second',[['open','../source/test.html']]);
  const receipts = await browser.close();
  assert.deepEqual(await browser.close(),receipts);
  assert.deepEqual(receipts.map(r=>r.ok),[true,false]);
  for (const r of receipts) {
    const json = await readFile(join(archive,r.file));
    assert.equal(hash(json),r.sha256);
    assert.equal(JSON.parse(json).requestSha256,hash(await readFile(join(archive,r.id,'request.json'))));
  }
  const image = await readFile(join(archive,receipts[0].screenshots[0].file));
  assert.equal(hash(image),first.screenshots[0].sha256);
  assert.equal(image.subarray(1,4).toString(),'PNG');
});

test('Critic opens the registered static copy, even when its own scratch files differ', real, async t=>{
  const opts = await fixture(t);
  const {workspace,source,post} = opts;
  await writeFile(join(workspace,'index.html'),'<title>modified</title>');
  await writeFile(join(source,'index.html'),'<title>committed</title>');
  opts.config.staticRoot = source;
  const browser = await startBrowser(opts);
  await post('proof',[['open','index.html'],['eval','()=>document.title'],['shot','review']]);
  assert.ok((await browser.close())[0].ok);
  assert.equal((await opts.result('proof')).data[1],'committed');
  assert.deepEqual(await readdir(source),['index.html']);
});

test('a pinned probe requires a final boolean true and cannot read the agent copy', real, async t=>{
  const {workspace,root,source,config} = await fixture(t);
  await writeFile(join(source,'index.html'),'<title>candidate</title>');
  await writeFile(join(workspace,'index.html'),'<title>scratch</title>');
  config.staticRoot = workspace;
  for (const [id,step,pass] of [
    ['yes',['eval','document.title==="candidate"'],true],
    ['no',['eval','false'],false],
    ['truthy',['eval','"true"'],false],
    ['noassert',['shot','last'],false],
    ['error',['eval','await xxxxx'],false],
    ['missing-textures',['eval','console.error("missing texture"); true'],false],
  ]) {
    const archive = join(root,id),request = {steps:[['open','index.html'],['shot','first'],step]};
    const record = await runProbe({root:source,config,request,archive});
    assert.equal(record.passed,pass,id+' '+record.error);
    assert.equal(record.kind,'probe');
    assert.equal(hash(await readFile(join(archive,record.file))),record.sha256);
    assert.equal(record.requestSha256,hash(JSON.stringify(request)));
    assert.equal(record.screenshots[0].file,'first.png');
  }
  assert.deepEqual(await readdir(source),['index.html']);
});

test('mailbox rejects hard-linked requests and output junctions',async t=>{
  const opts = await fixture(t);
  const browser = await mockTools(opts);
  const secret = join(opts.source,'request.json');
  await writeFile(secret,'{}');
  await link(secret,join(opts.workspace,'.factory','inbox','hidden.json'));
  await assert.rejects(browser.close(),/Not a local file/);
  assert.deepEqual(await readdir(opts.archive),[]);
  const next = await fixture(t);
  const service = await mockTools(next);
  await symlink(next.source,join(next.workspace,'.factory','out','reply'),'junction');
  await next.post('reply',[]);
  await assert.rejects(service.close(),/Unsafe browser directory/);
  assert.deepEqual(await readdir(next.source),[]);
});

test('canceling a long browser request returns an error receipt and closes the browser',real,async t=>{
  const opts = await fixture(t);
  const controller = new AbortController();
  const browser = await startBrowser({...opts,signal:controller.signal});
  await writeFile(join(opts.workspace,'index.html'),'<title>pending</title>');
  await opts.post('pending',[['open','index.html'],['eval','new Promise(()=>{})']]);
  const closing = browser.close();
  setTimeout(()=>controller.abort(),1000);
  const [record] = await closing;
  assert.equal(record.ok,false);
  assert.match((await opts.result('pending')).error,/abort/i);
});

test('fixed Chrome checks overrule mistaken approvals and force work on the same candidate',real,async t=>{
  const {initialize,drive} = await import('../src/autonomy/controller.mjs');
  const {execFileSync} = await import('node:child_process');
  const {root,config,source} = await fixture(t);
  const git = (...args)=>execFileSync('git',args,{cwd:source,encoding:'utf8'}).trim();
  git('init','--template=','-q');
  await writeFile(join(source,'index.html'),'<p>Unimplemented</p>');
  git('add','index.html');
  git('-c','user.name=Factory','-c','user.email=test@example.invalid','commit','-qm','start');
  const run = join(root,'run');
  const route = {model:'stub',effort:'low',seconds:30,tokens:1000,rounds:1};
  const probe = [['open','index.html'],['click','button'],['shot','pressed'],
    ['eval','document.querySelector("button").innerText==="42"']];
  await initialize(run,{
    name:'Button',version:1,design:'Button shows 42 when clicked.',source,sha:git('rev-parse','HEAD'),
    limits:{tokens:5000,seconds:60,concurrency:1,redos:1},roles:{actor:route,critic:route},browser:config,
    tasks:[{id:'button',title:'Click',goal:'show 42',criteria:['visible number'],deps:[],allow:['index.html'],visual:true,probe}]
  });
  let actors = 0;
  const state = await drive(run,{invoke: async ({workspace,prompt,images})=>{
    const usage = {input_tokens:5,output_tokens:5};
    if (prompt.includes('独立的 actor')) {
      ++actors;
      if (actors===2) assert.match(await readFile(join(workspace,'index.html'),'utf8'),/41/);
      await writeFile(join(workspace,'index.html'),'<button onclick="this.innerText='+(40+actors)+'">start</button>');
      const inbox = join(workspace,'.factory','inbox');
      await writeFile(join(inbox,'test.tmp'),JSON.stringify({steps:probe.slice(0,3)}));
      await rename(join(inbox,'test.tmp'),join(inbox,'test.json'));
      return {text:'submitted',usage,turns:1};
    }
    assert.equal(images.length,1);
    const text = JSON.stringify({sha:prompt.match(/当前提交 (\w+)/)[1],verdict:'approve',summary:'looks OK',
      findings:[{index:1,pass:true,evidence:'pressed.png'}]});
    return {text,usage,turns:1,attachedImages:images};
  }});
  const task = state.nodes[1];
  assert.equal(task.status,'approved',task.reason);
  assert.equal(task.redos,1);
  const [initial,incorrect,fixed,final] = task.attempts;
  assert.equal(initial.draft,incorrect.base);
  assert.equal(incorrect.probe.passed,false);
  assert.equal(incorrect.result.review.verdict,'reject');
  assert.equal(fixed.base,initial.draft);
  assert.notEqual(fixed.draft,initial.draft);
  assert.equal(final.probe.passed,true);
  assert.equal(final.probe.sha,state.final);
  assert.notEqual(incorrect.attachedImages[0].sha256,final.attachedImages[0].sha256);
});

test('integration replays each upstream probe on the merged SHA before Audit',real,async t=>{
  const {initialize,drive,audit} = await import('../src/autonomy/controller.mjs');
  const {execFileSync} = await import('node:child_process');
  const {root,config,source} = await fixture(t);
  const git = (...args)=>execFileSync('git',args,{cwd:source,encoding:'utf8'}).trim();
  git('init','--template=','-q');
  // No file conflict. The second script erases the first outcome only after the merge.
  await writeFile(join(source,'index.html'),
    '<p id="left"></p><p id="right"></p><script src="left.js"></script><script src="right.js"></script>');
  for (const id of ['left','right']) await writeFile(join(source,id+'.js'),'// empty');
  git('add','.');
  git('-c','user.name=Factory','-c','user.email=test@example.invalid','commit','-qm','start');
  const run = join(root,'run');
  const route = {model:'stub',effort:'low',seconds:30,tokens:1000,rounds:1};
  const tasks = ['right','left'].map(id=>({
    id,title:id,goal:id,criteria:['visible'],deps:[],allow:[id+'.js'],visual:false,
    probe:[['open','index.html'],['eval','document.getElementById("'+id+'").innerText==="ok"']],
  }));
  await initialize(run,{
    name:'Two panels',version:1,design:'Both panels must work.',source,sha:git('rev-parse','HEAD'),
    limits:{tokens:5000,seconds:60,concurrency:2,redos:1},roles:{actor:route,critic:route},browser:config,
    tasks,integration:{criteria:['both panels visible'],visual:false},
  });
  const state = await drive(run,{invoke:async ({workspace,prompt})=>{
    const usage = {input_tokens:5,output_tokens:5};
    if (prompt.includes('独立的 actor')) {
      const id = prompt.includes('"outcome": "left"')?'left':'right';
      const script = 'document.getElementById("'+id+'").innerText="ok";'+
        (id==='right'?'document.getElementById("left").innerText="";':'');
      await writeFile(join(workspace,id+'.js'),script);
      return {text:'submitted',usage,turns:1};
    }
    const text = JSON.stringify({sha:prompt.match(/当前提交 (\w+)/)[1],verdict:'approve',summary:'OK',
      findings:[{index:1,pass:true,evidence:'verified'}]});
    return {text,usage,turns:1};
  }});
  const [right,left,merged] = state.nodes.slice(1);
  for (const branch of [left,right]) {
    assert.equal(branch.status,'approved',branch.reason);
    assert.equal(branch.attempts.at(-1).probe.passed,true);
    assert.notEqual(branch.accepted,merged.attempts.at(-1).base);
  }
  assert.equal(merged.id,'integration');
  assert.equal(merged.status,'blocked',merged.reason);
  const regression = merged.attempts.at(-1);
  assert.equal(regression.code,'REGRESSION');
  assert.ok(!regression.sent,'do not dispatch a Critic when a fixed regression failed');
  assert.deepEqual(regression.regressions.map(r=>[r.id,r.sha,r.passed]),
    [['right',regression.base,true],['left',regression.base,false]]);
  assert.match(merged.reason,/left/);
  assert.equal(state.final,undefined);
  await assert.rejects(audit(run,merged.attempts.at(-1).base,'must not sign'));
});
