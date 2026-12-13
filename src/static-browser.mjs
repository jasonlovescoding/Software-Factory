import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';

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
  return execFileSync('git',['-C',repo,...args],{encoding,timeout:10000,maxBuffer:25*1024*1024,windowsHide:true,stdio:['ignore','pipe','pipe']});
}

export function readStaticCommit(repo,revision,paths) {
  if(!sha.test(revision) || git(repo,['rev-parse','--verify',revision+'^{commit}'],'utf8').trim()!==revision) throw Error('Require exact Git commit SHA');
  if(!Array.isArray(paths) || !paths.length || paths.length>750 || !paths.every(validPath) || new Set(paths).size!==paths.length) throw Error('Invalid static allowlist');
  const blobs=new Map();
  let total=0;
  for(const path of paths) {
    const record=git(repo,['ls-tree','-z',revision,'--',':(literal)'+path],'utf8');
    const object=/^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(record)?.[1];
    if(!object || record.slice(record.indexOf('\t')+1)!==path+'\0') throw Error('Path is not a regular committed file: '+path);
    const content=git(repo,['cat-file','blob',object]);
    total+=content.length;
    if(total>400*1024*1024) throw Error('Static package exceeds limit');
    blobs.set(path,content);
  }
  return blobs;
}

export async function captureStaticCommit({chromium,chrome,repo,revision,paths,entry,query='',selector,receipt,output,expectedVersion,verifyBrowser,signal}) {
  signal?.throwIfAborted();
  const hasProvenance=receipt?.kind==='baseline-replay' ? Boolean(receipt.label) : Boolean(receipt?.attemptId && receipt.taskId);
  if(!validPath(entry) || !paths.includes(entry) || typeof selector!=='string' || selector.length>128 ||
     !hasProvenance || receipt.revision!==revision) throw Error('Require registered entry, selector and matching evidence provenance');
  const blobs=readStaticCommit(repo,revision,paths);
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
      viewport:{width:1280,height:800},timeout:15000,args:['--disable-background-networking','--no-first-run'],
    });
    signal?.throwIfAborted();
    const browserVersion=await context.newCDPSession(context.pages()[0]).then(session=>session.send('Browser.getVersion'));
    if(expectedVersion && browserVersion.product!==expectedVersion) throw Error('Browser version differs from registered browser');
    // Fail if the installed browser cannot provide WebSocket interception.
    await context.routeWebSocket('**/*',socket=>socket.close());
    const blocked=[];
    const served=new Map();
    await context.route('**/*',async route=>{
      const request=route.request();
      const url=new URL(request.url());
      let path;
      try {path=decodeURIComponent(url.pathname.slice(1));} catch {}
      const body=url.origin===origin && request.method()==='GET' && validPath(path) ? blobs.get(path) : undefined;
      if(!body) {
        if(blocked.length<30) blocked.push(url.origin===origin?{kind:'unlisted-path'}:{kind:'outside-origin',protocol:url.protocol});
        return route.abort('blockedbyclient');
      }
      served.set(path,digest(body));
      return route.fulfill({status:200,body,contentType:media[extname(path)],headers:{
        'Content-Security-Policy':"default-src 'self'; connect-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
      }});
    });
    const page=context.pages()[0];
    const url=new URL('/'+entry.split('/').map(encodeURIComponent).join('/'),origin);
    url.search=query;
    await page.goto(url.href,{timeout:18000,waitUntil:'domcontentloaded'});
    await page.locator(selector).first().waitFor({state:'visible',timeout:15000});
    const evidence=verifyBrowser ? await verifyBrowser(page) : undefined;
    const image=await page.screenshot({timeout:12000});
    await mkdir(target,{recursive:true});
    await writeFile(join(target,'frame.png'),image,{flag:'wx'});
    const result={revision,receipt,browser:browserVersion.product,entry,query,selector,staticFiles:[...served],
      screenshot:{file:'frame.png',sha256:digest(image)},evidence,blocked};
    await writeFile(join(target,'receipt.json'),JSON.stringify(result,null,2),{flag:'wx'});
    return result;
  } finally {
    signal?.removeEventListener('abort',abort);
    await context?.close();
    await rm(parent,{recursive:true,force:true});
  }
}

export function createStaticBrowserVerifier({chromium,chrome,repo,output,profile}) {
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
  return {
    fingerprint:digest(JSON.stringify({chrome,profile})),
    readReference(runId,attemptId,browser,kind) {
      if(!/^[a-f0-9-]{36}$/.test(runId) || !/^[a-f0-9-]{36}$/.test(attemptId) ||
          browser?.evidenceId!==attemptId || browser?.receipt?.runId!==runId) throw new Error('浏览器证据未登记');
      const name=kind==='browser-screenshot'?'frame.png':kind==='browser-receipt'?'receipt.json':undefined;
      if(!name) throw new Error('浏览器证据类型不受支持');
      const file=join(output,runId,attemptId,name);
      if(statSync(file).size>4*1024*1024) throw new Error('浏览器证据大小超限');
      const bytes=readFileSync(file);
      const sha256=digest(bytes);
      if(name==='frame.png' && sha256!==browser.screenshot.sha256) throw new Error('浏览器截图校验失败');
      if(name==='receipt.json') {
        const data=JSON.parse(bytes);
        if(data.revision!==browser.revision || data.screenshot?.sha256!==browser.screenshot.sha256 ||
           data.receipt?.attemptId!==browser.receipt.attemptId) throw new Error('浏览器回执不匹配');
      }
      return {name,bytes,sha256};
    },
    async verify(artifact,reviewAttempt,signal) {
      if (!Object.hasOwn(profile,artifact.taskId)) throw Error('Missing registered browser policy for '+artifact.taskId);
      if (!/^[a-f0-9-]{36}$/.test(artifact.runId) || !/^[a-f0-9-]{36}$/.test(reviewAttempt)) throw Error('Invalid browser evidence identifiers');
      const policy=profile[artifact.taskId];
      const destination=join(output,artifact.runId,reviewAttempt);
      const record=await captureStaticCommit({chromium,chrome,repo,revision:artifact.revision,paths:policy.paths,signal,
        entry:policy.entry,query:policy.query,selector:policy.selector,expectedVersion:policy.expectedVersion,receipt:{
          runId:artifact.runId,designRev:artifact.designRev,planRev:artifact.planRev,taskId:artifact.taskId,attemptId:artifact.attemptId,
          revision:artifact.revision,
        },output:destination,verifyBrowser:policy.readyGlobal ? async page=>{
          await page.waitForFunction(name=>Object.hasOwn(window,name) && Boolean(window[name]),policy.readyGlobal,{timeout:30000});
          return {readyGlobal:policy.readyGlobal};
        } : undefined});
      return {revision:record.revision,receipt:record.receipt,browser:record.browser,entry:record.entry,selector:record.selector,
        screenshot:record.screenshot,servedFiles:record.staticFiles.length,evidenceId:reviewAttempt,evidence:record.evidence};
    },
  };
}
