import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initRepo, materialize, freeze, integrate} from '../src/autonomy/snapshot.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'factory snapshots '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source = join(root,'样例项目'), repo = join(root,'objects.git');
  mkdirSync(source);
  const git = (cwd,...args)=>execFileSync('git',[
    '-c','user.name=Test','-c','user.email=test@localhost','-c','commit.gpgSign=false',
    '-c','core.autocrlf=false','-c','core.hooksPath=/dev/null',...args,
  ],{cwd,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const save = ()=>{git(source,'add','-f','.');git(source,'commit','-qm','input');return git(source,'rev-parse','HEAD');};
  git(source,'init','--template=','-q');
  writeFileSync(join(source,'past'),'history');
  const previous = save();
  unlinkSync(join(source,'past'));
  mkdirSync(join(source,'art'));
  writeFileSync(join(source,'art','城.txt'),'same\n');
  writeFileSync(join(source,'art','binary'),Buffer.from([0,255,13,10]));
  writeFileSync(join(source,'.gitattributes'),'*.txt text eol=crlf merge=union\n');
  writeFileSync(join(source,'locked.txt'),'immutable\n');
  writeFileSync(join(source,'.gitignore'),'*.scratch\n');
  const base = save();
  writeFileSync(join(source,'locked.txt'),'dirty');
  writeFileSync(join(source,'.env'),'private');
  const checkout = async (name,sha=base)=>{
    const workspace = join(root,name);
    await materialize({repo,sha,workspace});
    return workspace;
  };
  return {root,source,repo,base,previous,git,save,checkout,
    init:()=>initRepo({source,sha:base,repo})};
}

test('fixed source only, private bare objects, checkout preserves binary and LF, no hooks or filters', async t=>{
  const {repo,base,source,git,init,checkout,previous,root} = fixture(t);
  git(source,'config','core.hooksPath',join(root,'hooks'));
  mkdirSync(join(root,'hooks'));
  writeFileSync(join(root,'hooks','post-checkout'),'#!/bin/sh\necho danger > invoked\n',{mode:0o755});
  assert.equal(await init(),base);
  assert.equal(git(repo,'rev-parse','--is-bare-repository'),'true');
  assert.equal(git(repo,'remote'),'');
  assert.throws(()=>git(repo,'cat-file','-t',previous));
  const workspace = await checkout('candidate');
  assert.equal(existsSync(join(workspace,'.git')),false);
  assert.equal(existsSync(join(workspace,'.env')),false);
  assert.equal(existsSync(join(workspace,'invoked')),false);
  assert.equal(readFileSync(join(workspace,'locked.txt'),'utf8'),'immutable\n');
  assert.deepEqual(readFileSync(join(workspace,'art','binary')),Buffer.from([0,255,13,10]));
  assert.equal(readFileSync(join(source,'locked.txt'),'utf8'),'dirty');
  mkdirSync(join(workspace,'.factory'));
  writeFileSync(join(workspace,'.factory','trace'),'not tracked');
  mkdirSync(join(workspace,'art','node_modules'));
  writeFileSync(join(workspace,'art','node_modules','temp.js'),'ignored');
  assert.deepEqual(await freeze({repo,base,workspace,allow:[]}),{sha:base,files:[]});
  await assert.rejects(materialize({repo,sha:base,workspace}),/empty/);
  await assert.rejects(materialize({repo,sha:'HEAD',workspace}),/SHA/);
});

test('parallel isolated snapshots, additions and deletions, deterministic integration and conflict refusal', async t=>{
  const {repo,base,init,checkout,git} = fixture(t);
  await init();
  const [a,b,c] = await Promise.all(['a','b','c'].map(name=>checkout(name)));
  writeFileSync(join(a,'art','城.txt'),'A\n');
  unlinkSync(join(a,'art','binary'));
  writeFileSync(join(b,'art','x y.scratch'),'B\n');
  writeFileSync(join(c,'art','城.txt'),'C\n');
  const [left,right,other] = await Promise.all([a,b,c].map(workspace=>freeze({repo,base,workspace,allow:['art/']})));
  assert.deepEqual(left.files,['art/binary','art/城.txt']);
  assert.deepEqual(right.files,['art/x y.scratch']);
  const shas = [base,left.sha,right.sha,right.sha];
  const result = await integrate({repo,shas});
  assert.equal(await integrate({repo,shas}),result);
  assert.equal(await integrate({repo,shas:[result,left.sha]}),result);
  const combined = await checkout('review',result);
  assert.deepEqual(readdirSync(join(combined,'art')).sort(),['x y.scratch','城.txt']);
  assert.equal(readFileSync(join(combined,'art','城.txt'),'utf8'),'A\n');
  assert.equal(git(repo,'log','-1','--format=%P',result),left.sha+' '+right.sha);
  await assert.rejects(integrate({repo,shas:[left.sha,other.sha]}),{
    code:'MERGE_CONFLICT',files:['art/城.txt'],
  });
  await assert.rejects(integrate({repo,shas:['a'.repeat(40)]}));
});

test('closed scope covers ignored files, modifications, deletes, credentials and Git metadata',async t=>{
  const {repo,base,init,checkout} = fixture(t);
  await init();
  const workspace = await checkout('copy');
  const freezeCopy = (allow=['art/'])=>freeze({repo,base,workspace,allow});
  for(const rule of ['','/','../','art/../','art\\','art//','art/.git/','art/.codex/','art/node_modules/','art/NUL.txt']) {
    await assert.rejects(freezeCopy([rule]),/Unsafe/);
  }
  for(const path of ['art/.git','art/.ENV','art/.CoDeX','art/example.key','example.scratch','artist.scratch']) {
    writeFileSync(join(workspace,path),'data');
    await assert.rejects(freezeCopy(),/Unsafe|scope/);
    unlinkSync(join(workspace,path));
  }
  writeFileSync(join(workspace,'locked.txt'),'changed');
  await assert.rejects(freezeCopy(),{code:'OUTSIDE_SCOPE',path:'locked.txt'});
  unlinkSync(join(workspace,'locked.txt'));
  await assert.rejects(freezeCopy(),{code:'OUTSIDE_SCOPE',path:'locked.txt'});
  assert.deepEqual((await freezeCopy(['locked.txt'])).files,['locked.txt']);
});

test('junctions and hard links are refused even inside a writable directory',async t=>{
  const {repo,base,init,checkout,source} = fixture(t);
  await init();
  const workspace = await checkout('copy');
  const bad = join(workspace,'art','bad');
  const freezeCopy = ()=>freeze({repo,base,workspace,allow:['art/']});
  symlinkSync(source,bad,process.platform === 'win32'?'junction':'dir');
  await assert.rejects(freezeCopy(),/Link/);
  unlinkSync(bad);
  linkSync(join(source,'locked.txt'),bad);
  await assert.rejects(freezeCopy(),/private/);
});

test('reject reserved names in committed inputs, enforce exact repository roots',async t=>{
  const {source,repo,base,save} = fixture(t);
  await assert.rejects(initRepo({source:join(source,'art'),sha:base,repo}),/root/);
  await assert.rejects(initRepo({source,sha:base,repo:join(source,'sub')}),/separate/);
  const sha = save();
  await assert.rejects(initRepo({source,sha,repo}),/Unsafe/);
  assert.equal(existsSync(repo),false);
});

test('handles large binary files and fails closed on committed links, dependencies and session config',async t=>{
  const {source,repo,base,save,checkout,init,git} = fixture(t);
  unlinkSync(join(source,'.env'));
  for(const name of ['node_modules','.codex']) {
    mkdirSync(join(source,name));
    writeFileSync(join(source,name,'config.toml'),'never export');
    await assert.rejects(initRepo({source,sha:save(),repo}),/Unsafe/);
    rmSync(join(source,name),{recursive:true});
  }
  const blob = git(source,'rev-parse',base+':locked.txt');
  git(source,'add','-u');
  git(source,'update-index','--add','--cacheinfo','120000,'+blob+',link');
  git(source,'commit','-qm','invalid link');
  await assert.rejects(initRepo({source,sha:git(source,'rev-parse','HEAD'),repo}),/Links/);
  // Original SHA stays available even after moving the source's current branch.
  await init();
  const workspace=await checkout('binary'), bytes=Buffer.alloc(1024*1024+1,0xff);
  writeFileSync(join(workspace,'art','binary'),bytes);
  const result = await freeze({repo,base,workspace,allow:['art/binary']});
  assert.deepEqual(readFileSync(join(await checkout('readback',result.sha),'art','binary')),bytes);
});
