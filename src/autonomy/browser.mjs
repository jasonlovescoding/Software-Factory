import {createHash, randomUUID} from 'node:crypto';
import {constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, watch, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {extname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {executionLimits as limits, operationTimeout} from '../execution-limits.mjs';

// Interactive, untrusted previews. Do not reuse as independent proof of a Git commit.
const origin = 'https://factory-preview.invalid';
const digest = body => createHash('sha256').update(body).digest('hex');
const contentTypes = {
  '.html':'text/html;charset=utf-8', '.htm':'text/html;charset=utf-8',
  '.js':'text/javascript;charset=utf-8', '.mjs':'text/javascript;charset=utf-8',
  '.json':'application/json', '.css':'text/css', '.txt':'text/plain;charset=utf-8',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif',
  '.svg':'image/svg+xml', '.webp':'image/webp', '.ico':'image/x-icon', '.avif':'image/avif',
  '.glb':'model/gltf-binary', '.gltf':'model/gltf+json', '.bin':'application/octet-stream',
  '.woff':'font/woff', '.woff2':'font/woff2', '.ttf':'font/ttf', '.webm':'video/webm',
  '.mp4':'video/mp4', '.ogg':'audio/ogg', '.mp3':'audio/mpeg', '.wasm':'application/wasm',
};
const headers = {
  'Content-Security-Policy': "default-src 'self'; connect-src 'self' blob: data:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer',
  'X-DNS-Prefetch-Control':'off',
};
const instructions = [
  '离线 Chrome，1440×940。用唯一英文数字或 - _ 作 id，把 JSON 写入 .factory/inbox/ID.tmp 后改名为 ID.json。',
  '例如 {"steps":[["open","index.html?case=A"],["ready","()=>document.querySelector(\\"canvas\\")"],["eval","document.title"],["shot","first"]]}。',
  '等 .factory/out/ID/result.json 出现，逐步结果在 data，截图在同目录 first.png，请用看图工具检查。每次请求是全新会话。',
  '首步 open 只用项目内 HTML 相对路径。另可用 ["click","CSS"], ["press","Enter"], ["mouse",x,y], ["move",x,y], ["wheel",dy], ["drag",[x,y],[x,y],"left"], ["back"], ["reload"], ["wait",毫秒]。eval 支持 async ()=>...，仅在页面内执行，返回 JSON。',
  '页面在离线 HTTPS 下访问本副本非隐藏静态文件，不能访问网络或 file:。探索记录不替代独立验收。',
].join('\n');

function inside(parent, path) {
  const name = relative(parent, path);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..'+sep);
}
function validSegment(value) {
  return typeof value === 'string' && value && !/^[.]|[. ]$|[<>:"|?*%#\\/\x00-\x1f]/.test(value)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[.]|$)/i.test(value);
}
const validId = value => validSegment(value) && /^[a-z0-9_-]+$/i.test(value);
function directory(path, create=false) {
  if (create) {
    try { mkdirSync(path); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!lstatSync(path).isDirectory() || relative(path,realpathSync(path))) throw Error('Unsafe browser directory');
  return path;
}

// Never use Playwright file://, serve from one synthetic origin. Refuse links,
// hard links, device names and hidden directories (including the tool mailbox).
function readLocal(root, file, maxBytes) {
  const segments = file.split('/');
  let parent = directory(root);
  for (const piece of segments.slice(0,-1)) parent = directory(join(parent,piece));
  const path = join(parent,segments.at(-1));
  const before = lstatSync(path,{bigint:true});
  if (!before.isFile() || before.nlink !== 1n || relative(path,realpathSync(path))) throw Error('Not a local file');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd,{bigint:true});
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.nlink !== 1n ||
        stat.size > maxBytes || relative(path,realpathSync(path))) throw Error('Changed file or size limit');
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes) throw Error('Size limit');
    return bytes;
  } finally { closeSync(fd); }
}

function entryUrl(path) {
  if (typeof path !== 'string') throw Error('Expected a relative HTML path');
  const file = path.split(/[?#]/,1)[0];
  if (!/\.html?$/i.test(file) || !file.split('/').every(validSegment)) throw Error('Invalid HTML path');
  return new URL('/'+path,origin).href;
}

async function configureRoutes(context, root, receipt) {
  const cache = new Map();
  let remaining = limits.browserPackageBytes;
  await context.routeWebSocket('**/*', socket => {
    receipt.denied++;
    return socket.close().catch(()=>{});
  });
  await context.route('**/*', async route => {
    let body, type;
    try {
      const request = route.request(), url = new URL(request.url());
      const file = decodeURIComponent(url.pathname.slice(1));
      type = contentTypes[extname(file).toLowerCase()];
      if (url.origin !== origin || request.method() !== 'GET' || !type ||
          !file.split('/').every(validSegment)) throw Error('Unsupported path');
      if (!cache.has(file)) {
        const bytes = readLocal(root,file,remaining);
        remaining -= bytes.length;
        cache.set(file,bytes);
        receipt.served.push({file,sha256:digest(bytes)});
      }
      body = cache.get(file);
    } catch {
      receipt.denied++;
      return route.abort('blockedbyclient').catch(()=>{});
    }
    await route.fulfill({status:200,headers,contentType:type,body}).catch(()=>{});
  });
}

function expression(value) {
  if (typeof value !== 'string') throw Error('Expected a JS expression');
  const source = value.trim().replace(/;$/,'');
  return /^(?:async\s*)?(?:\(\s*\)\s*=>|function\s*\()/.test(source) ? '('+source+')()' : source;
}

async function execute(page, step, save, signal) {
  if (!Array.isArray(step)) throw Error('Invalid browser step');
  const [op,a,b,c] = step;
  switch (op) {
    case 'open': await page.goto(entryUrl(a)); break;
    // Playwright waitForFunction on a string uses in-page eval on later frames,
    // which the preview CSP disallows. Poll through CDP without relaxing the CSP.
    case 'ready': {
      const predicate = 'Boolean(\n'+expression(a)+'\n)';
      while (!await page.evaluate(predicate)) {
        signal.throwIfAborted();
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve())));
      }
      break;
    }
    case 'wait':
      if (!Number.isSafeInteger(a) || a<0 || a>0x7fffffff) throw Error('Invalid wait');
      await delay(a,undefined,{signal}); break;
    case 'click': await page.locator(a).first().click(); break;
    case 'back': await page.goBack(); break;
    case 'reload': await page.reload(); break;
    case 'press': await page.keyboard.press(a); break;
    case 'mouse': await page.mouse.click(a,b); break;
    case 'move': await page.mouse.move(a,b); break;
    case 'wheel': await page.mouse.wheel(0,a); break;
    case 'drag':
      await page.mouse.move(a[0],a[1]);
      await page.mouse.down({button:c??'left'});
      await page.mouse.move(b[0],b[1],{steps:10});
      await page.mouse.up({button:c??'left'}); break;
    case 'shot':
      if (!validId(a)) throw Error('Invalid screenshot name');
      save(a+'.png',await page.screenshot({type:'png'})); break;
    case 'eval': {
      const value = await page.evaluate(expression(a));
      // Keep BigInt, NaN, cycles and similar values out of the receipt writer.
      const json = JSON.stringify(value??null,(_,item) => {
        if (typeof item === 'number' && !Number.isFinite(item)) throw Error('eval must return JSON');
        return item;
      });
      return JSON.parse(json);
    }
    default: throw Error('Unknown browser step');
  }
  return null;
}

async function replay({chromium,chrome,root,request,receipt,save,signal}) {
  if (!Array.isArray(request?.steps) || request.steps[0]?.[0] !== 'open') throw Error('First step must be open');
  entryUrl(request.steps[0][1]);
  const timeout = operationTimeout(limits.browserReplayTimeoutMs);
  const cancel = AbortSignal.any([signal,AbortSignal.timeout(timeout)].filter(Boolean));
  cancel.throwIfAborted();
  const browser = await chromium.launch({
    executablePath:chrome,chromiumSandbox:true,headless:true,timeout,
    env:Object.fromEntries(Object.entries(process.env).filter(([name])=>
      /^(HOME|USER|USERPROFILE|LOCALAPPDATA|APPDATA|PATH|TEMP|TMP|TMPDIR|SYSTEMROOT|WINDIR|PROGRAMFILES|PROGRAMDATA|LANG|LC_ALL|XDG_RUNTIME_DIR)$/i.test(name))),
    args:['--disable-background-networking','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
  });
  const stop = () => { void browser.close().catch(()=>{}); };
  cancel.addEventListener('abort',stop,{once:true});
  try {
    cancel.throwIfAborted();
    receipt.chrome = browser.version();
    const context = await browser.newContext({
      offline:true,acceptDownloads:false,serviceWorkers:'block',viewport:{width:1440,height:940},
    });
    context.setDefaultTimeout(timeout);
    await configureRoutes(context,root,receipt);
    const page = await context.newPage();
    page.on('console', event => {
      if (event.type()==='error' && receipt.errors.length<limits.browserDiagnosticSamples)
        receipt.errors.push(event.text().slice(0,limits.browserDiagnosticCharacters));
      if (['warning','error'].includes(event.type()) && receipt.console.length<limits.browserDiagnosticSamples)
        receipt.console.push({type:event.type(),text:event.text().slice(0,limits.browserDiagnosticCharacters)});
    });
    page.on('pageerror', error => {
      if (receipt.errors.length < limits.browserDiagnosticSamples)
        receipt.errors.push(error.message.slice(0,limits.browserDiagnosticCharacters));
    });
    for (const step of request.steps) {
      cancel.throwIfAborted();
      const value = await execute(page,step,save,cancel);
      receipt.data.push(value??null);
    }
    cancel.throwIfAborted();
  } catch (error) {
    cancel.throwIfAborted();
    throw error;
  } finally {
    cancel.removeEventListener('abort',stop);
    await browser.close();
  }
}

// The external receipt is authoritative; files inside .factory are disposable.
// Publish result.json last so the model never sees a partial success.
function publish(root,id,archive,names) {
  const out = directory(join(root,'.factory','out'));
  const folder = directory(join(out,id),true);
  for (const name of names) {
    const path = join(directory(folder),name);
    const tmp = path+'.'+randomUUID();
    writeFileSync(tmp,readFileSync(join(archive,id,name)),{flag:'wx'});
    directory(folder);
    renameSync(tmp,path);
  }
}

function prepare({workspace,archive,config,signal}) {
  signal?.throwIfAborted();
  const root = directory(resolve(workspace));
  const staticRoot = config.staticRoot === undefined ? root : directory(resolve(config.staticRoot));
  if (staticRoot !== root && (inside(root,staticRoot) || inside(staticRoot,root))) throw Error('Separate static root required');
  if ([root,staticRoot].some(r=>inside(r,resolve(archive))||inside(resolve(archive),r)))
    throw Error('Separate browser archive required');
  mkdirSync(archive,{recursive:true});
  archive = realpathSync(archive);
  if ([root,staticRoot].some(r=>inside(r,archive)||inside(archive,r)) || readdirSync(archive).length)
    throw Error('Separate empty browser archive required');
  for (const path of [config.chrome,config.playwright]) {
    if (!isAbsolute(path) || inside(root,realpathSync(path)) || inside(staticRoot,realpathSync(path)))
      throw Error('External browser tools required');
  }
  const chrome = realpathSync(config.chrome);
  const {chromium} = createRequire(import.meta.url)(realpathSync(config.playwright));
  if (!chromium?.launch) throw Error('Playwright Chromium is unavailable');
  return {archive,root,engine:{root:staticRoot,chromium,chrome,signal}};
}

// External archives are owned by the controller. Agent requests and owner-defined
// checks deliberately use separate entry points and different receipt kinds.
async function record(engine, dest, bytes, id) {
  const prefix = id ? id+'/' : '';
  writeFileSync(join(dest,'request.json'),bytes,{flag:'wx'});
  const receipt = {id,kind:id?'exploration':'probe',ok:false,startedAt:new Date().toISOString(),
    requestSha256:digest(bytes),served:[],errors:[],console:[],denied:0,data:[],screenshots:[]};
  function save(name,body) {
    if (body.length>limits.browserScreenshotBytes) throw Error('Screenshot exceeds limit');
    if (receipt.screenshots.some(s=>s.file.toLowerCase()===(prefix+name).toLowerCase()))
      throw Error('Duplicate screenshot name');
    writeFileSync(join(dest,name),body,{flag:'wx'});
    receipt.screenshots.push({file:prefix+name,sha256:digest(body)});
  }
  let request;
  try {
    request = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
    await replay({...engine,request,receipt,save});
    receipt.ok = true;
  } catch (error) {
    receipt.error = error.message;
  }
  if (!id) receipt.passed = receipt.ok && receipt.errors.length===0 && receipt.denied===0 &&
    request.steps.at(-1)[0]==='eval' && receipt.data.at(-1)===true;
  receipt.endedAt = new Date().toISOString();
  const json = JSON.stringify(receipt,null,2);
  writeFileSync(join(dest,'result.json'),json,{flag:'wx'});
  return {...receipt,file:prefix+'result.json',sha256:digest(json)};
}

export async function runProbe({root,config,request,archive,signal}) {
  const setup = prepare({workspace:root,archive,config:{chrome:config.chrome,playwright:config.playwright},signal});
  return record(setup.engine,setup.archive,JSON.stringify(request));
}

export async function startBrowser(options) {
  const {signal} = options;
  const {engine,root,archive} = prepare(options);
  const tools = directory(join(root,'.factory'),true);
  const inbox = directory(join(tools,'inbox'),true);
  const out = directory(join(tools,'out'),true);
  if (readdirSync(inbox).length || readdirSync(out).length) throw Error('Browser mailbox must start empty');
  const seen = new Set(), receipts = [];
  let tail = Promise.resolve(), failure, closing;
  async function run(id,bytes) {
    signal?.throwIfAborted();
    const dest = join(archive,id);
    mkdirSync(dest);
    const {ok,file,sha256,screenshots} = await record(engine,dest,bytes,id);
    receipts.push({id,ok,file,sha256,screenshots});
    publish(root,id,archive,[...screenshots.map(s=>s.file.slice(id.length+1)),'result.json']);
  }
  function scan(final=false) {
    if (signal?.aborted || failure) return;
    try {
      for (const name of readdirSync(directory(inbox))) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0,-5);
        if (!validId(id)) throw Error('Unsafe browser request filename');
        if (seen.has(id.toLowerCase())) continue;
        let bytes;
        try {
          bytes = readLocal(root,'.factory/inbox/'+name,limits.browserPackageBytes);
        } catch (e) {
          if (!final && ['ENOENT','EBUSY','EPERM'].includes(e.code)) continue;
          throw e;
        }
        seen.add(id.toLowerCase());
        tail = tail.then(()=>run(id,bytes)).catch(error=>{failure??=error;});
      }
    } catch (error) { failure??=error; }
  }
  const watcher = watch(inbox,()=>scan());
  watcher.on('error',error=>{failure??=error;});
  async function drain() {
    watcher.close();
    scan(true);
    await tail;
    if (failure) throw failure;
    return receipts;
  }
  return {instructions,close:()=>closing??=drain()};
}
