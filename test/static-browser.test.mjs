import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { captureStaticCommit, readStaticCommit } from '../src/static-browser.mjs';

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
