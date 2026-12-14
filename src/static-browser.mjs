import {samplePreview} from './preview-sampling.mjs';
import {executionLimits,operationTimeout,withOperationDeadline} from './execution-limits.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { parseBrowserEvidenceProfile, captureBrowserSteps, validBrowserScreenshotName } from './browser-evidence.mjs';

const origin='https://factory-preview.invalid';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const sha=/^[a-f0-9]{40}$/;
const media={
  '.html':'text/html; charset=utf-8','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css',
  '.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.webp':'image/webp',
  '.bin':'application/octet-stream','.glb':'model/gltf-binary','.gltf':'model/gltf+json','.woff2':'font/woff2',
};
function validPath(path) {
  return typeof path==='string' && path.length<300 && !/[\\:%?#\u0000-\u001f]/.test(path) &&
    path.split('/').every(part=>part && part!=='.' && part!=='..') && Object.hasOwn(media,extname(path));
}
function git(repo,args,encoding) {
  return execFileSync('git',['-C',repo,...args],{encoding,timeout:operationTimeout(executionLimits.gitTimeoutMs),maxBuffer:25*1024*1024,windowsHide:true,stdio:['ignore','pipe','pipe']});
}

export function readStaticCommit(repo,revision,paths) {
  if(!sha.test(revision) || git(repo,['rev-parse','--verify',revision+'^{commit}'],'utf8').trim()!==revision) throw Error('Require exact Git commit SHA');
  if(!Array.isArray(paths) || !paths.length || !paths.every(validPath) || new Set(paths).size!==paths.length) throw Error('Invalid static allowlist');
  const blobs=new Map();
  let total=0;
  for(const path of paths) {
    const record=git(repo,['ls-tree','-z',revision,'--',':(literal)'+path],'utf8');
    const object=/^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(record)?.[1];
    if(!object || record.slice(record.indexOf('\t')+1)!==path+'\0') throw Error('Path is not a regular committed file: '+path);
    const content=git(repo,['cat-file','blob',object]);
    total+=content.length;
    if(total>executionLimits.browserPackageBytes) throw Error('Static package exceeds limit');
    blobs.set(path,content);
  }
  return blobs;
}

export async function captureStaticCommit({chromium,chrome,repo,revision,paths,entry,query='',selector,receipt,output,expectedVersion,verifyBrowser,afterScreenshot,evidenceOverlay,evidenceId,signal,expiresAt}) {
  if(expiresAt===undefined) {
    const budget=executionLimits.browserReplayTimeoutMs;
    expiresAt=performance.now()+budget;
    signal=AbortSignal.any([signal,AbortSignal.timeout(budget)].filter(Boolean));
  }
  const remaining=()=>{
    signal?.throwIfAborted();
    const milliseconds=Math.ceil(expiresAt-performance.now());
    if(milliseconds<=0) throw Error('Browser verification exceeded its time budget');
    return milliseconds;
  };
  signal?.throwIfAborted();
  const hasProvenance=receipt?.kind==='baseline-replay' ? Boolean(receipt.label) : Boolean(receipt?.attemptId && receipt.taskId);
  if(!validPath(entry) || !paths.includes(entry) || typeof selector!=='string' || selector.length>128 ||
     !hasProvenance || receipt.revision!==revision) throw Error('Require registered entry, selector and matching evidence provenance');
  const blobs=withOperationDeadline(expiresAt,()=>readStaticCommit(repo,revision,paths));
  const target=resolve(output);
  const source=await realpath(repo);
  if(normalize(target).toLowerCase()===normalize(source).toLowerCase() ||
    normalize(target).toLowerCase().startsWith(normalize(source+sep).toLowerCase())) throw Error('Evidence output must be outside checkout');
  const parent=await mkdtemp(join(tmpdir(),'factory-browser-'));
  let context;
  const abort=()=>{void context?.close().catch(()=>{});};
  signal?.addEventListener('abort',abort,{once:true});
  try {
    signal?.throwIfAborted();
    context=await chromium.launchPersistentContext(join(parent,'profile'),{
      executablePath:chrome,chromiumSandbox:true,headless:true,offline:true,serviceWorkers:'block',acceptDownloads:false,
      viewport:{width:1280,height:800},timeout:remaining(),args:['--disable-background-networking','--no-first-run'],
    });
    signal?.throwIfAborted();
    const browserVersion=await context.newCDPSession(context.pages()[0]).then(session=>session.send('Browser.getVersion'));
    if(expectedVersion && browserVersion.product!==expectedVersion) throw Error('Browser version differs from registered browser');
    // Fail if the installed browser cannot provide WebSocket interception.
    await context.routeWebSocket('**/*',socket=>socket.close());
    const blocked=[];
    const diagnostics={consoleCount:0,errorCount:0,pageErrorCount:0,blockedRequestCount:0,console:[],pageErrors:[]};
    const served=new Map();
    await context.route('**/*',async route=>{
      const request=route.request();
      const url=new URL(request.url());
      let path;
      try {path=decodeURIComponent(url.pathname.slice(1));} catch {}
      const body=url.origin===origin && request.method()==='GET' && validPath(path) ? blobs.get(path) : undefined;
      if(!body) {
        diagnostics.blockedRequestCount++;
        if(blocked.length<executionLimits.browserDiagnosticSamples) blocked.push(url.origin===origin?{kind:'unlisted-path'}:{kind:'outside-origin',protocol:url.protocol});
        return route.abort('blockedbyclient');
      }
      served.set(path,digest(body));
      return route.fulfill({status:200,body,contentType:media[extname(path)],headers:{
        'Content-Security-Policy':"default-src 'self'; connect-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
      }});
    });
    const page=context.pages()[0];
    page.on('console',message=>{
      diagnostics.consoleCount++;
      if(message.type()==='error' || message.type()==='assert') diagnostics.errorCount++;
      if(diagnostics.console.length<executionLimits.browserDiagnosticSamples) diagnostics.console.push({level:message.type(),text:message.text().slice(0,executionLimits.browserDiagnosticCharacters)});
    });
    page.on('pageerror',error=>{
      diagnostics.pageErrorCount++;
      if(diagnostics.pageErrors.length<executionLimits.browserDiagnosticSamples) diagnostics.pageErrors.push({name:String(error.name).slice(0,executionLimits.browserDiagnosticCharacters),message:String(error.message).slice(0,executionLimits.browserDiagnosticCharacters)});
    });
    const url=new URL('/'+entry.split('/').map(encodeURIComponent).join('/'),origin);
    url.search=query;
    await page.goto(url.href,{timeout:remaining(),waitUntil:'domcontentloaded'});
    await page.locator(selector).first().waitFor({state:'visible',timeout:remaining()});
    const evidence=verifyBrowser ? await verifyBrowser(page,remaining) : undefined;
    await mkdir(target,{recursive:true});
    const saveScreenshot=async(file,bytes)=>{
      if(bytes.length>executionLimits.browserScreenshotBytes) throw Error('Browser screenshot exceeds size limit');
      await writeFile(join(target,file),bytes,{flag:'wx'});
      return {file,sha256:digest(bytes)};
    };
    const screenshot=await saveScreenshot('frame.png',await page.screenshot({timeout:remaining()}));
    if(afterScreenshot)await afterScreenshot(page,remaining,evidence);
    const observed=evidenceOverlay ? await captureBrowserSteps(page,evidenceOverlay.steps,
      (name,bytes)=>saveScreenshot('frame-'+name+'.png',bytes),signal,remaining) : undefined;
    signal?.throwIfAborted();
    const result={revision,receipt,browser:browserVersion.product,entry,query,selector,staticFiles:[...served],
      transport:'offline-routed-https',screenshot,evidence,blocked,diagnostics,
      ...(evidenceId ? {evidenceId} : {}),...(observed ? {overlaySha256:evidenceOverlay.sha256,...observed} : {})};
    const receiptJSON=JSON.stringify(result,null,2);
    await writeFile(join(target,'receipt.json'),receiptJSON,{flag:'wx'});
    return {...result,receiptSha256:digest(receiptJSON)};
  } finally {
    signal?.removeEventListener('abort',abort);
    await context?.close();
    await rm(parent,{recursive:true,force:true});
  }
}

export function createStaticBrowserVerifier({chromium,chrome,repo,output,profile,evidenceProfile,shared=false}) {
  if (!profile || typeof profile!=='object' || Array.isArray(profile) || !Object.keys(profile).length) {
    throw Error('Browser profile requires policies keyed by task ID');
  }
  for (const [id,policy] of Object.entries(profile)) {
    if (!/^[a-z0-9-]+$/.test(id) || !Array.isArray(policy?.paths) || !policy.paths.every(validPath) ||
      !policy.paths.includes(policy.entry) || typeof policy.selector!=='string' || !policy.selector ||
      (policy.readyGlobal!==undefined && !/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(policy.readyGlobal))) {
      throw Error('Invalid registered browser policy for '+id);
    }
  }
  const overlays=parseBrowserEvidenceProfile(profile,evidenceProfile);
  const ids=Object.keys(profile);
  if(shared && (overlays.size || new Set(Object.values(profile).map(v=>JSON.stringify(v))).size!==1))
    throw Error('共享浏览器验证要求所有场景完全一致且没有专属证据');
  function resolvePolicy(taskId){
    if(Object.hasOwn(profile,taskId))return taskId;
    if(shared && /^[a-z0-9-]+$/.test(taskId))return '@shared';
    throw Error('Missing registered browser policy for '+taskId);
  }
  for(const [id,policy] of Object.entries(profile)){
    if(policy.sampling&&!policy.recipe)throw Error('Sampling requires a registered browser recipe');
    if(!policy.recipe)continue;
    if(overlays.has(id))throw Error('Register either a browser recipe or overlay per task');
    validateProbe(policy.recipe,Object.fromEntries(new URLSearchParams(policy.query)));
  }
  async function captureViews(artifact,evidenceId,policy,key,baseline,signal,expiresAt){
    const recipe=policy.recipe,queries=validateProbe(recipe,Object.fromEntries(new URLSearchParams(policy.query)));
    if((recipe.compare&&!sha.test(baseline))||!sha.test(artifact.revision))throw Error('Invalid browser comparison revision');
    expiresAt??=performance.now()+executionLimits.browserReplayTimeoutMs;
      const dest=join(output,artifact.runId,evidenceId);
      const receipt={runId:artifact.runId,designRev:artifact.designRev,planRev:artifact.planRev,taskId:artifact.taskId,attemptId:artifact.attemptId,revision:artifact.revision};
      const result={receipt,evidenceId,revision:artifact.revision,policyKey:key,sharedScene:shared,entry:policy.entry,recipe,transport:'offline-routed-https',viewport:[1280,800],screenshots:{},observations:[]};
      for(const [i,query] of queries.entries()){
        const view={query};
        for(const side of recipe.compare?['current','before']:['current']){
          const name=side+'-'+(i+1),dir=join(dest,name),revision=side==='current'?artifact.revision:baseline;
          const frame=await captureStaticCommit({chromium,chrome,repo,revision,paths:policy.paths,entry:policy.entry,selector:policy.selector,
            query,output:dir,signal,expiresAt,expectedVersion:policy.expectedVersion,evidenceId,
            receipt:side==='current'?receipt:{kind:'baseline-replay',label:name,revision,comparedTo:receipt},
            afterScreenshot:side==='current'&&policy.sampling?async(page,remaining,evidence)=>{
              evidence.preview=await samplePreview(page,policy.sampling,remaining);
            }:undefined,
            verifyBrowser:async(page,remaining)=>{
              if(policy.readyGlobal)await page.waitForFunction(k=>Object.hasOwn(window,k)&&Boolean(window[k]),policy.readyGlobal,{timeout:remaining()});
              if(side==='before')return {};
              const measured=await page.evaluate(({read,call})=>{
                const own=k=>Object.getOwnPropertyDescriptor(globalThis,k)?.value;
                const values={};
                let callStatus='not-requested';
                if(call){
                  const fn=own(call);
                  if(typeof fn==='function'&&fn.length===0){
                    try{fn();callStatus='returned';}catch{callStatus='threw';}
                  }else callStatus='unavailable';
                }
                for(const k of read){
                  const value=own(k);
                  values[k]=value===undefined?{missing:true}:JSON.parse(JSON.stringify(value));
                }
                return {values,callStatus};
              },recipe);
              if(policy.sampling)measured.observedReadyMs=await page.evaluate(()=>performance.now());
              return measured;
            }});
          if(frame.evidence?.preview){
            const preview=frame.evidence.preview;
            preview.candidateSha256=new Map(frame.staticFiles).get(policy.sampling.bundle);
            if(!preview.candidateSha256)throw Error('Preview bundle not served');
            preview.revision=revision;
          }
          const file='frame-'+name+'.png';
          await writeFile(join(dest,file),readFileSync(join(dir,'frame.png')),{flag:'wx'});
          result.screenshots[name]={file,revision,sha256:frame.screenshot.sha256};
          view[side]={revision,browser:frame.browser,entry:frame.entry,screenshot:frame.screenshot.sha256,receiptSha256:frame.receiptSha256,...frame.evidence};
        }
        if(view.before)view.identicalPNG=view.before.screenshot===view.current.screenshot;
        result.observations.push(view);
      }
      const json=JSON.stringify(result,null,2);
      await writeFile(join(dest,'receipt.json'),json,{flag:'wx'});
      return {...result,receiptSha256:digest(json)};
    }
  function availableViews(taskId){
    const key=resolvePolicy(taskId),p=profile[key==='@shared'?ids[0]:key];
    if(p.recipe)return p.recipe.variants.flatMap((_,i)=>p.recipe.compare?['current-'+(i+1),'before-'+(i+1)]:['current-'+(i+1)]);
    return ['default-frame',...(overlays.get(taskId)?.steps??[]).filter(s=>s.op==='screenshot').map(s=>s.name)];
  }
  return {
    availableViews,resolvePolicy, browserScope:shared?{shared:true,views:availableViews(ids[0]),entry:profile[ids[0]].entry,query:profile[ids[0]].query}:{taskIds:ids,views:Object.fromEntries(ids.map(id=>[id,availableViews(id)]))},
    fingerprint:digest(JSON.stringify({chrome,profile})),
    readReference(runId,attemptId,browser,kind) {
      if(!/^[a-f0-9-]{36}$/.test(runId) || !/^[a-f0-9-]{36}$/.test(attemptId) ||
          browser?.evidenceId!==attemptId || browser?.receipt?.runId!==runId) throw new Error('浏览器证据未登记');
      const screenshotName=typeof kind==='string' && kind.startsWith('browser-screenshot:') ?
        kind.slice('browser-screenshot:'.length) : undefined;
      const named=validBrowserScreenshotName(screenshotName) && Object.hasOwn(browser.screenshots ?? {},screenshotName)
        ? browser.screenshots[screenshotName] : undefined;
      const name=kind==='browser-screenshot'?'frame.png':kind==='browser-receipt'?'receipt.json':
        named?.file==='frame-'+screenshotName+'.png' ? named.file : undefined;
      if(!name) throw new Error('浏览器证据类型不受支持或截图未登记');
      const file=join(output,runId,attemptId,name);
      if(statSync(file).size>4*1024*1024) throw new Error('浏览器证据大小超限');
      const bytes=readFileSync(file);
      const sha256=digest(bytes);
      const image=name.endsWith('.png');
      if(image && sha256!==(named ?? browser.screenshot)?.sha256) throw new Error('浏览器截图校验失败');
      if(!image) {
        const data=JSON.parse(bytes);
        if(data.revision!==browser.revision || data.screenshot?.sha256!==browser.screenshot?.sha256 ||
           data.receipt?.attemptId!==browser.receipt.attemptId ||
           (browser.receiptSha256 && (data.evidenceId!==attemptId || sha256!==browser.receiptSha256))) {
          throw new Error('浏览器回执不匹配');
        }
      }
      return {name,bytes,sha256,image};
    },
    async verify(artifact,reviewAttempt,signal,{expiresAt,baseline}={}) {
      const key=resolvePolicy(artifact.taskId);
      if (!/^[a-f0-9-]{36}$/.test(artifact.runId) || !/^[a-f0-9-]{36}$/.test(reviewAttempt)) throw Error('Invalid browser evidence identifiers');
      const policy=profile[key==='@shared'?ids[0]:key];
      if(policy.recipe)return captureViews(artifact,reviewAttempt,policy,key,baseline,signal,expiresAt);
      const destination=join(output,artifact.runId,reviewAttempt);
      const record=await captureStaticCommit({chromium,chrome,repo,revision:artifact.revision,paths:policy.paths,signal,expiresAt,
        entry:policy.entry,query:policy.query,selector:policy.selector,expectedVersion:policy.expectedVersion,receipt:{
          runId:artifact.runId,designRev:artifact.designRev,planRev:artifact.planRev,taskId:artifact.taskId,attemptId:artifact.attemptId,
          revision:artifact.revision,
        },output:destination,evidenceOverlay:overlays.get(artifact.taskId),evidenceId:reviewAttempt,
        verifyBrowser:policy.readyGlobal ? async (page,remaining)=>{
          await page.waitForFunction(name=>Object.hasOwn(window,name) && Boolean(window[name]),policy.readyGlobal,{timeout:remaining()});
          return {readyGlobal:policy.readyGlobal};
        } : undefined});
      const {staticFiles,query,blocked,...summary}=record;
      return {...summary,servedFiles:staticFiles.length,policyKey:key,sharedScene:shared,entry:policy.entry,query};
    },
  };
}

export function validateProbe(recipe,parameters){
  const validName=k=>typeof k==='string'&&/^__[a-zA-Z][a-zA-Z0-9_]*$/.test(k)&&k!=='__proto__';
  if(!recipe||Object.keys(recipe).some(k=>!['read','call','variants','compare'].includes(k))||
     !Array.isArray(recipe.read)||!recipe.read.every(validName)|| (recipe.call!=null&&!validName(recipe.call))||
     typeof recipe.compare!=='boolean'||!Array.isArray(recipe.variants)||!recipe.variants.length)throw Error('Invalid browser evidence recipe');
  const queries=recipe.variants.map(overrides=>{
    if(!overrides||typeof overrides!=='object'||Array.isArray(overrides))throw Error('Invalid query');
    const query=new URLSearchParams(parameters);
    for(const [k,v] of Object.entries(overrides)){
      if(!Object.hasOwn(parameters,k)||typeof v!=='string'||!/^[-a-zA-Z0-9_]+$/.test(v))throw Error('Unregistered browser parameter');
      query.set(k,v);
    }
    return '?'+query;
  });
  if(new Set(queries).size!==queries.length)throw Error('Duplicate browser view');
  return queries;
}
