import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { captureStaticCommit, createStaticBrowserVerifier, readStaticCommit } from '../src/static-browser.mjs';
import { parseBrowserEvidenceProfile } from '../src/browser-evidence.mjs';

const browserPath=process.env.FACTORY_TEST_CHROME;
const playwright=process.env.FACTORY_TEST_PLAYWRIGHT;
test('secure viewport produces frame and cannot retrieve unlisted Git paths, host files, or network data', {skip:!browserPath || !playwright}, async()=>{
  const parent=await mkdtemp(join(tmpdir(),'factory-browser-test-'));
  const repo=join(parent,'repo');
  await mkdir(repo);
  const forbidden=join(parent,'forbidden.txt');
  await writeFile(forbidden,'HOST_ONLY');
  let outsideRequests=0;
  const outside=createServer((_req,res)=>{outsideRequests++;res.end('NETWORK_ONLY');});
  await new Promise(resolve=>outside.listen(0,'127.0.0.1',resolve));
  const remote='http://127.0.0.1:'+outside.address().port+'/secret';
  const run=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  try {
    run('init','-q');
    await writeFile(join(repo,'index.html'),'<canvas id="frame" width="320" height="160"></canvas><script src="/frame.js"></script>');
    await writeFile(join(repo,'frame.js'),"const c=document.querySelector('#frame'); const g=c.getContext('2d'); g.fillStyle='#db4c22';g.fillRect(0,0,320,160); document.body.dataset.ready='yes';");
    await writeFile(join(repo,'unlisted.json'),'{"data":"UNLISTED"}');
    run('add','.');
    run('-c','user.name=Factory','-c','user.email=factory@example.invalid','-c','commit.gpgSign=false','commit','-qm','Static smoke');
    const revision=run('rev-parse','HEAD');
    // A dirty checkout must not change the bytes loaded from Git.
    await writeFile(join(repo,'frame.js'),'throw Error("dirty checkout loaded");');
    assert.throws(()=>readStaticCommit(repo,revision,['../forbidden.txt']),/allowlist/);
    const {chromium}=createRequire(import.meta.url)(playwright);
    const report=await captureStaticCommit({chromium,chrome:browserPath,repo,revision,paths:['index.html','frame.js'],
      entry:'index.html',selector:'body[data-ready=yes]',receipt:{attemptId:'actor-smoke-1',taskId:'canvas',revision},output:join(parent,'evidence'),
      verifyBrowser:async page=>{
        const data=await page.evaluate(async ({remote,file})=>{
          const read=async url=>{try{return (await fetch(url)).ok;}catch{return false;}};
          return {pixel:[...document.querySelector('canvas').getContext('2d').getImageData(2,2,1,1).data],
            unlisted:await read('/unlisted.json'),outside:await read(remote),hostFile:await read(file)};
        },{remote,file:pathToFileURL(forbidden).href});
        await assert.rejects(page.context().newPage().then(p=>p.goto(remote,{timeout:5000})));
        return data;
      }});
    const verifier=createStaticBrowserVerifier({chromium,chrome:browserPath,repo,output:join(parent,'views'),
      profile:{canvas:{entry:'index.html',paths:['index.html','frame.js'],selector:'canvas',query:'?view=A',
        recipe:{read:[],call:null,variants:[{}],compare:true}}}});
    const runId='a'.repeat(36),reviewId='b'.repeat(36);
    assert.equal(verifier.probe,undefined);
    assert.deepEqual(verifier.availableViews('canvas'),['current-1','before-1']);
    const first=await verifier.verify({runId,taskId:'canvas',attemptId:'original',revision},reviewId,undefined,{baseline:revision});
    assert.equal(first.receipt.attemptId,'original');
    assert.equal(first.observations[0].identicalPNG,true);
    for(const name of ['before-1','current-1'])assert.equal(verifier.readReference(runId,reviewId,first,'browser-screenshot:'+name).sha256,first.screenshots[name].sha256);
    assert.equal(verifier.readReference(runId,reviewId,first,'browser-receipt').sha256,first.receiptSha256);
    assert.deepEqual(report.evidence,{pixel:[219,76,34,255],unlisted:false,outside:false,hostFile:false});
    assert.equal(outsideRequests,0);
    assert.match(report.browser,/Chrome\//);
    assert.equal(report.revision,revision);
    assert.equal(report.receipt.attemptId,'actor-smoke-1');
    assert.match(report.screenshot.sha256,/^[0-9a-f]{64}$/);
    assert.ok(report.blocked.some(x=>x.kind==='unlisted-path'));
    assert.ok(report.blocked.some(x=>x.kind==='outside-origin'));
  } finally {
    await new Promise(resolve=>outside.close(resolve));
    await rm(parent,{recursive:true,force:true});
  }
});

test('checks browser overlays without expanding the original commit allowlist',()=>{
  const profile={sample:{entry:'index.html',selector:'canvas',paths:['index.html']}};
  assert.throws(()=>parseBrowserEvidenceProfile(profile,{unexpected:[{op:'screenshot',name:'box'}]}),/another task/);
  assert.throws(()=>parseBrowserEvidenceProfile(profile,{sample:{paths:['another.html']}}),/1–40/);
  assert.throws(()=>parseBrowserEvidenceProfile(profile,{sample:[{op:'evaluate',name:'unsafe',code:'alert(1)'}]}),/Invalid registered/);
  assert.throws(()=>parseBrowserEvidenceProfile(profile,{sample:[{op:'click',selector:'xpath=.//button'}]}),/Invalid registered/);
  assert.throws(()=>parseBrowserEvidenceProfile(profile,{sample:[{op:'read',name:'unsafe',global:'Reader',method:'constructor',
    values:{value:['camera']}}]}),/Invalid registered/);
  const overlay={sample:[{op:'screenshot',name:'county-view',selector:'canvas'}]};
  const parsed=parseBrowserEvidenceProfile(profile,overlay).get('sample');
  overlay.sample[0].name='changed';
  assert.equal(parsed.steps[0].name,'county-view');
  const settings={chrome:'fixture',repo:'fixture',output:'fixture',profile};
  assert.throws(()=>createStaticBrowserVerifier(settings).resolvePolicy('new-task'),/Missing registered/);
  assert.equal(createStaticBrowserVerifier({...settings,shared:true}).resolvePolicy('new-task'),'@shared');
  assert.throws(()=>createStaticBrowserVerifier({...settings,shared:true,evidenceProfile:overlay}),/共享/);
  assert.throws(()=>createStaticBrowserVerifier({...settings,shared:true,profile:{...profile,other:{...profile.sample,query:'?b'}}}),/共享/);
  assert.equal(createStaticBrowserVerifier(settings).fingerprint,
    createStaticBrowserVerifier({...settings,evidenceProfile:overlay}).fingerprint);
});

test('captures named steps, bounded readouts, console and exact commit receipts in Chrome', {skip:!browserPath || !playwright}, async()=>{
  const parent=await mkdtemp(join(tmpdir(),'factory-browser-evidence-'));
  const repo=join(parent,'repo');
  await mkdir(repo);
  const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const profile={sample:{entry:'index.html',selector:'canvas',paths:['index.html','viewer.js'],readyGlobal:'SampleAudit'}};
  const sample={path:['tiles'],key:'id',columns:['h','kind'],sampleKeys:['water','missing']};
  const overlay={sample:[
    {op:'click',selector:'#base'},{op:'check',selector:'#grid'},{op:'screenshot',name:'base-grid',selector:'canvas'},
    {op:'read',name:'base',global:'SampleAudit',method:'report',values:{camera:['camera']},table:sample},
    {op:'click',selector:'#join'},{op:'screenshot',name:'joined-grid',selector:'canvas'},
    {op:'read',name:'join',global:'SampleAudit',method:'report',table:sample},
    {op:'compare',name:'comparison',left:'base',right:'join'},
  ]};
  const runId='00000000-0000-4000-8000-000000000001', actorId='00000000-0000-4000-8000-000000000002';
  const evidenceId='00000000-0000-4000-8000-000000000003', output=join(parent,'evidence');
  try {
    git('init','-q');
    await writeFile(join(repo,'index.html'),'<button id="base">Base</button><button id="join">Join</button><input id="grid" type="checkbox"><canvas width="180" height="100"></canvas><script src="/viewer.js"></script>');
    await writeFile(join(repo,'viewer.js'),`
const grid=document.querySelector('#grid'), canvas=document.querySelector('canvas');
let joined=false;
function draw() {
  const g=canvas.getContext('2d');
  g.fillStyle=joined ? '#000044' : grid.checked ? '#444400' : '#440000';
  g.fillRect(0,0,180,100);
}
document.querySelector('#base').onclick=()=>{
  joined=false; draw(); console.error('fixture browser console error');
  setTimeout(()=>{throw Error('fixture page error');},0);
};
document.querySelector('#join').onclick=()=>{joined=true;draw()};
grid.onchange=draw;
draw();
window.SampleAudit={report:()=>({camera:[1,2,3],tiles:joined
  ? [{id:'added',h:7,kind:'shore'},{id:'water',h:3,kind:'water'}]
  : [{id:'water',h:2,kind:'water'},{id:'dry',h:4,kind:'land'}]})};
`);
    git('add','.');
    git('-c','user.name=Factory','-c','user.email=factory@example.invalid','-c','commit.gpgSign=false','commit','-qm','Commit only');
    const revision=git('rev-parse','HEAD');
    await writeFile(join(repo,'viewer.js'),'throw Error("dirty checkout must not be read");');
    const {chromium}=createRequire(import.meta.url)(playwright);
    const options={chromium,chrome:browserPath,repo,output,profile};
    const sharedVerifier=createStaticBrowserVerifier({...options,shared:true});
    const smoke=await sharedVerifier.verify({runId,attemptId:actorId,taskId:'new-task',revision,designRev:1,planRev:2},randomUUID());
    assert.equal(smoke.receipt.taskId,'new-task');
    assert.equal(smoke.receipt.revision,revision);
    const verifier=createStaticBrowserVerifier({...options,evidenceProfile:overlay});
    assert.equal(verifier.fingerprint,createStaticBrowserVerifier(options).fingerprint);
    const browser=await verifier.verify({runId,attemptId:actorId,taskId:'sample',revision,designRev:1,planRev:2},evidenceId);
    assert.equal(browser.receipt.revision,revision);
    assert.equal(browser.receipt.attemptId,actorId);
    assert.equal(browser.evidenceId,evidenceId);
    assert.equal(browser.transport,'offline-routed-https');
    assert.equal(browser.status,'observed');
    assert.match(browser.overlaySha256,/^[0-9a-f]{64}$/);
    assert.deepEqual(browser.readouts.base.values.camera,[1,2,3]);
    assert.deepEqual(browser.readouts.base.table.samples,[
      {id:'water',values:{h:2,kind:'water'}},{id:'missing',values:null},
    ]);
    assert.deepEqual(browser.readouts.join.table.samples[0],{id:'water',values:{h:3,kind:'water'}});
    assert.deepEqual(browser.comparisons.comparison,{leftCount:2,rightCount:2,changed:1,missing:1,added:1,changedKeys:['water']});
    assert.equal(browser.diagnostics.errorCount,1);
    assert.equal(browser.diagnostics.pageErrorCount,1);
    assert.equal(browser.diagnostics.blockedRequestCount,0);
    assert.match(browser.diagnostics.console[0].text,/fixture browser console error/);
    assert.match(browser.diagnostics.pageErrors[0].message,/fixture page error/);
    const a=verifier.readReference(runId,evidenceId,browser,'browser-screenshot:base-grid');
    const b=verifier.readReference(runId,evidenceId,browser,'browser-screenshot:joined-grid');
    const legacy=verifier.readReference(runId,evidenceId,browser,'browser-screenshot');
    const receipt=verifier.readReference(runId,evidenceId,browser,'browser-receipt');
    assert.equal(a.image,true);
    assert.notEqual(a.sha256,b.sha256);
    assert.equal(legacy.name,'frame.png');
    assert.equal(receipt.sha256,browser.receiptSha256);
    assert.equal(receipt.image,false);
    assert.throws(()=>verifier.readReference(runId,evidenceId,browser,'browser-screenshot:../../viewer'),/截图未登记/);
    await writeFile(join(output,runId,evidenceId,a.name),'tampered');
    assert.throws(()=>verifier.readReference(runId,evidenceId,browser,'browser-screenshot:base-grid'),/截图校验失败/);
    const changed=JSON.parse(receipt.bytes);
    changed.diagnostics.pageErrorCount=0;
    await writeFile(join(output,runId,evidenceId,'receipt.json'),JSON.stringify(changed));
    assert.throws(()=>verifier.readReference(runId,evidenceId,browser,'browser-receipt'),/回执不匹配/);

    const incompleteVerifier=createStaticBrowserVerifier({...options,evidenceProfile:{sample:[
      {op:'screenshot',name:'before'},
      {op:'read',name:'bad',global:'SampleAudit',method:'report',values:{bad:['missing']}},
      {op:'screenshot',name:'after'},
    ]}});
    const incomplete=await incompleteVerifier.verify({runId,attemptId:actorId,taskId:'sample',revision,designRev:1,planRev:2},
      '00000000-0000-4000-8000-000000000004');
    assert.equal(incomplete.status,'incomplete');
    assert.equal(incomplete.failure.name,'bad');
    assert.deepEqual(Object.keys(incomplete.screenshots),['before']);
  } finally {
    await rm(parent,{recursive:true,force:true});
  }
});

import {randomUUID} from 'node:crypto';

test('registered view recipes accept only known query keys and zero argument export names',async()=>{
 const {validateProbe}=await import('../src/static-browser.mjs');
 const recipe={variants:[{}, {view:'B'}],read:['__data'],call:'__export',compare:true};
 assert.deepEqual(validateProbe(recipe,{view:'A'}),['?view=A','?view=B']);
 for(const change of [{call:'eval'},{call:'__proto__'},{read:['document.cookie']},{script:'x'},{variants:[{url:'x'}]},{variants:[{},{}]}]){
   assert.throws(()=>validateProbe({...recipe,...change},{view:'A'}));
 }
});
