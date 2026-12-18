import {report as autonomyReport} from './autonomy/report.mjs';
import {loadLibrary} from './hosted-standing.mjs';
import {operations} from './primitives.mjs';
import {executionLimits,executionLimitSettings} from './execution-limits.mjs';
import {standingProof,pollDesignerChatDuty,readDesignerDecision,currentChatBinding} from './designer-chat-duty.mjs';
import {createDesignerAppServerSender} from './designer-app-server.mjs';
import {startDagController,startEventService} from './dag-controller.mjs';
import {projectFactories,factoryPipePath} from './project-factories.mjs';
import {imageRegistry} from './review-images.mjs';
import {readMedia} from './document-media.mjs';
import {createHash,timingSafeEqual,randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {homedir} from 'node:os';
import { modelPricing } from './model-pricing.mjs';
import { createDesktopAgentTools } from './desktop-agent-tools.mjs';
import { createRequire } from 'node:module';
import { createFeatureLifecycle } from './feature-lifecycle.mjs';
import { createLocalRegression } from './local-regression.mjs';
import { loadProjectSkills } from './project-skills.mjs';
import { createStaticBrowserVerifier } from './static-browser.mjs';
import { createCandidateExecutor } from './candidate-execution.mjs';
import { candidateWorkspace } from './candidate.mjs';
import catalog from '../config/models.json' with { type: 'json' };
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, statSync, realpathSync, watch } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openController, modelTickets } from './controller.mjs';
import { createRunners, codexLoginStatus } from './runners.mjs';
import { deliveryMarkdown, failureReport, taskDeliveries, taskDisplayState } from './task-artifacts.mjs';

const assets = new Map([
  ['/report-figure.mjs',['report-figure.mjs','text/javascript']],
  ['/', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/usage.mjs', ['usage.mjs', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);
const chatAssets = new Map([
  ['/chat.html', ['chat.html', 'text/html']],
  ['/chat.mjs', ['chat.mjs', 'text/javascript']],
  ['/chat.css', ['chat.css', 'text/css']],
]);
const uuidPattern='[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const sessionPath=new RegExp('^/api/sessions/('+uuidPattern+')$','i');
const messageIdPattern=new RegExp('^'+uuidPattern+'$','i');

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('需要 JSON 请求');
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) {
    body += chunk;
    if (body.length > executionLimits.requestBodyCharacters) throw new Error('输入过长');
  }
  const data = JSON.parse(body);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('需要 JSON 对象');
  return data;
}

export function readDesignerTitles(path) {
  const titles=new Map();
  if (!path) return titles;
  try {
    if (statSync(path).size>8*1024*1024) return titles;
    for(const line of readFileSync(path,'utf8').split(/\r?\n/)) {
      let entry;
      try { entry=JSON.parse(line); } catch { continue; }
      const title=typeof entry?.thread_name==='string' ? entry.thread_name.trim() : '';
      if (typeof entry?.id!=='string' || !title || title.length>180) continue;
      const at=String(entry.updated_at ?? '');
      if (!titles.has(entry.id) || titles.get(entry.id).at<=at) titles.set(entry.id,{title,at});
    }
  } catch { return new Map(); }
  return new Map([...titles].map(([id,entry])=>[id,entry.title]));
}

export function serveFactory(ctl, runners, { mediaRoot,instance=process.env.FACTORY_INSTANCE ?? null, candidateEnabled=false, automaticCandidate=false, readOnly=false, feedbackDemo=false, desktopAgentTools, relayToken, relayThread, relayMaintenance=false, designerSender, designerBridgePreview, factoryRegistry, factoryIdentity, factoryPublicBase, manageDag=false, limitSettings, refreshDesignerNames, subscribeDesignerNames, requireDesignerGrant=true, chatDuty, sessionManager, standingPacket, confirmOperator, pipeToken, autonomyDir }={}) {
  requireDesignerGrant=Boolean(chatDuty) || requireDesignerGrant;
  const pendingDuty=()=>chatDuty && !readOnly ? pollDesignerChatDuty(ctl,chatDuty,factoryPublicBase)?.proposal : undefined;
  let confirmingDuty=false;
  const pages=new Map();
  const directSettings=new Set(['/api/dispatch','/api/ladder-save','/api/execution-limits']);
  const pageActions=new Set([...directSettings,'/api/task-feedback']);
  async function confirmConnected(res,message) {
    if(!confirmOperator||res.destroyed) return false;
    const cancel=new AbortController();
    const disconnect=()=>cancel.abort();
    res.once('close',disconnect);
    const page=res.operatorPage;
    if(page) message='授权此页面操作当前工厂，连接断开后失效。\n可保存模型梯度、调度与执行保护（含提高额度），并对任务评论、修正、打回。\n不含代班、终验、合入和服务连接。\n\n'+message.replace('仅批准这一次操作吗？','本次操作');
    try { return await confirmOperator(message,{signal:cancel.signal,page:Boolean(page)}); }
    finally { res.off('close',disconnect); }
  }
  const operatorSettings=new Map([
    ['/api/dispatch','全局调度与执行保护'],
    ['/api/execution-limits','高级执行设置'],
    ['/api/ladder','模型梯度顺序'],
    ['/api/ladder-save','模型梯度及角色对应档位'],
    ['/api/ladder-membership','模型梯度成员'],
    ['/api/connections','服务连接'],
  ]);
  const challenges=new Map();
  let settingsPromptOpen=false;
  async function approveSettings(path,body,res) {
    if(settingsPromptOpen || confirmingDuty) throw Error('正在确认另一项设置，请稍后重试');
    const fingerprint=()=>JSON.stringify([ctl.settings(),ctl.ladder(),ctl.list().map(run=>[run.id,run.dispatchRev])]);
    const before=fingerprint();
    const lines=['确认更改'+operatorSettings.get(path)+'？','工厂 '+(factoryIdentity?.owner ?? instance ?? '当前本机实例')];
    if(path==='/api/dispatch') {
      const policy=ctl.previewDispatch(body);
      for(const [role,config] of Object.entries(policy.roles)) {
        const {seconds,rounds,tokens,costMicros}=config.protection;
        lines.push(role+' '+(config.ticket ?? config.provider)+' · 最高 '+(config.ceiling ?? config.provider),
          seconds+' 秒 / '+rounds+' 轮 / '+tokens+' Token / '+costMicros/1e6+' 美元 / 并发 '+config.maxCalls);
      }
      if(policy.feature) lines.push('整个功能（含等待） '+policy.feature.seconds/3600+' 小时、'+policy.feature.tokens+' Token、'+policy.feature.costMicros/1e6+' USD、并发 '+policy.feature.concurrency+' 个');
      lines.push('时间、轮次、Token 和费用填 0 时取消该项限制。','返工 '+policy.maxRedoes+' 次，重排与计划调整 '+policy.plannerRevisions+' 次。');
    } else if(path==='/api/connections') {
      lines.push('服务 '+body.id,'模型 '+(body.model ?? '沿用当前模型'));
    } else {
      lines.push(JSON.stringify(body.changes ?? body.order ?? body));
    }
    settingsPromptOpen=true;
    try {
      const approved=await confirmConnected(res,lines.join('\n'));
      if(before!==fingerprint()) throw Error('设置或目标运行已变化，请重新核对');
      return approved===true && !res.destroyed;
    } finally {settingsPromptOpen=false;}
  }
  // Page authority lasts only as long as the same-origin event stream.
  function liveWorkbench(req){
    return req.headers['sec-fetch-site']==='same-origin' && pages.has(req.headers['x-factory-page']);
  }
  const workbenchActions=new Set(['designer-window','task-feedback','designer-design','designer-amendment','designer-bind','archive','candidate','audit','confirm-merge','prepare-merge','defer-merge','verify','pause','resume','retry-task','run-dispatch','submit'].map(k=>'/api/'+k));
  const boundRunWrites=new Set(['designer-window','task-feedback','designer-amendment-authorize','designer-amendment','designer-design',
    'designer-bind','designer-duty/start','designer-wake','archive','candidate','audit','confirm-merge','prepare-merge','defer-merge',
    'verify','pause','resume','retry-task','run-dispatch','submit'].map(action=>'/api/'+action));
  const operatorActions=new Map(Object.entries({
    'designer-window':'管理当前设计的 Designer 限时权限','verify':'核验原候选或运行已登记的浏览器复验','submit':'提交独立设计并启动执行','task-feedback':'提交任务反馈','designer-design':'提交设计并开始新 epoch',
    'designer-amendment':'要求 Planner 重写计划','designer-bind':'绑定 Designer',
    'archive':'更改归档状态','candidate':'登记候选及证据','audit':'提交终验结论',
    'confirm-merge':'合入候选','prepare-merge':'准备集成','defer-merge':'推迟合入',
    'pause':'暂停后续派工，已发出的请求继续完成','resume':'恢复运行','retry-task':'恢复指定任务','run-dispatch':'采用当前全局设置',
    'project-factories':'登记独立工厂',
  }));
  async function approveAction(path,body,res) {
    const label=operatorActions.get(path.slice('/api/'.length));
    if(!label) return false;
    if(settingsPromptOpen || confirmingDuty) throw Error('另一项操作正在等待确认');
    if(path==='/api/submit' && (body.id || body.designerThreadId ||
        (body.previousId && ctl.get(body.previousId).designerThreadId))) return false;
    const target=path==='/api/submit' ? body.previousId : body.id;
    const snapshot=()=>{
      const run=target ? ctl.get(target) : null;
      // A wake reconciliation timer is not a decision or a delivery receipt.
      if(run?.designerInboxReceipts) run.designerInboxReceipts=run.designerInboxReceipts.map(({reconcileAfter,...receipt})=>receipt);
      return JSON.stringify([run,ctl.settings(),ctl.ladder()]);
    };
    const before=snapshot();
    const window=path==='/api/designer-window'&&!body.revocationId;
    const heading=window ? '授权 '+body.minutes+' 分钟，预计截止 '+new Date(Date.now()+Number(body.minutes)*60000).toLocaleString('zh-CN')+
      '。期间自动唤醒也可行使以下权限。切换设计后失效。'+(body.scopes??[]).map(k=>({design:'修改设计和成功标准',audit:'终验并授权合入',featureLimits:'调整整个功能上限至指定数值'})[k]).join('、') :
      '只批准本次业务操作，提交后失效。';
    const lines=[heading,label,body.mergeAuthorized ? '终验通过后还将自动合入。' : '',
      '工厂 '+(factoryIdentity?.owner ?? instance ?? '当前本机实例'),'以下是请求内容',JSON.stringify(body,null,2)];
    settingsPromptOpen=true;
    try {
      const approved=await confirmConnected(res,lines.filter(Boolean).join('\n'));
      if(approved!==true || res.destroyed) return false;
      if(before!==snapshot()) throw Error('运行或设置已变化，请重新核对');
      return true;
    } finally {settingsPromptOpen=false;}
  }
  const streams=new Set();
  let invalidation;
  const wakeBrowsers=()=>{
    if(invalidation || !streams.size) return;
    invalidation=setImmediate(()=>{
      invalidation=undefined;
      for(const stream of streams) {
        if(stream.writableNeedDrain) stream.end();
        else stream.write('event: change\ndata: {}\n\n');
      }
    });
  };
  const server=createServer(async (req, res) => {
    const host = pipeToken ? 'factory-pipe' : '127.0.0.1:' + req.socket.localPort;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const frameOrigin=sessionManager && req.url.split('?')[0]==='/chat.html' ? "'self'" : "'none'";
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors "+frameOrigin+"; form-action 'self'");
    function json(value, status = 200) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
    }
    if(pipeToken) {
      const actual=Buffer.from(req.headers.authorization ?? '');
      const expected=Buffer.from('Bearer '+pipeToken);
      if(actual.length!==expected.length || !timingSafeEqual(actual,expected)) return json({error:'工厂管道未授权'},403);
    }
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
      return json({ error: '仅允许本机操作台访问' }, 403);
    }
    const sessionMatch=sessionManager && sessionPath.exec(req.url);
    const sessionCollection=sessionManager && req.url==='/api/sessions';
    if((sessionCollection || sessionMatch) && req.method==='POST') {
      if(req.headers.origin!=='http://'+host) return json({error:'需要本机同源请求'},403);
      if(readOnly) return json({error:'此工厂示例为只读快照'},405);
    }
    if(sessionCollection) {
      if(req.method==='GET') return json({sessions:sessionManager.list()});
      if(req.method!=='POST') return json({error:'不支持此操作'},405);
      let input;
      try { input=await readJson(req); }
      catch { return json({error:'需要有效的 JSON 请求'},400); }
      const title=typeof input.title==='string' ? input.title.trim() : '';
      if(input.feature===true && title && Object.keys(input).every(k=>['feature','title'].includes(k))){
        try{return json(await sessionManager.createFeature(title),201);}
        catch(error){return json({error:error.message},400);}
      }
      if(Object.keys(input).some(key=>!['title','discussionRunId'].includes(key)) || !title) {
        return json({error:'请填写讨论标题'},400);
      }
      try {
        if(input.discussionRunId!==undefined){
          const run=ctl.get(input.discussionRunId);
          const owner=sessionManager.get(run.designerThreadId);
          if(!owner||owner.role!=='Designer'||owner.runId!==run.id||run.archivedAt)throw Error('绑定失效');
        }
        return json(await sessionManager.createDiscussion(title,input.discussionRunId),201);
      }
      catch { return json({error:'未能创建讨论会话'},409); }
    }
    if(sessionMatch) {
      const threadId=sessionMatch[1];
      let message;
      if(req.method==='POST') {
        try { message=await readJson(req); }
        catch { return json({error:'需要有效的 JSON 消息'},400); }
        if(typeof message?.modelTicket==='string' && Object.keys(message).every(k=>['modelTicket','ceilingTicket'].includes(k))){
          const ticket=ctl.modelCatalog?.().tickets.find(t=>t.id===message.modelTicket&&t.provider==='codex');
          if(!ticket)return json({error:'请在可用的 Codex 模型中选择'},400);
          const ceiling=message.ceilingTicket && sessionTickets(ctl).find(t=>t.id===message.ceilingTicket&&t.provider==='codex');
          if(message.ceilingTicket&&!ceiling)return json({error:'会话最高档位不可用'},400);
          try{return json(sessionManager.switchModel(threadId,ticket,ceiling));}
          catch{return json({error:'会话模型未更改'},409);}
        }
        if(typeof message?.advise==='string' && Object.keys(message).length===1){
          try{
            const source=sessionManager.get(threadId);
            return json(sessionManager.advise(threadId,message.advise,ctl.get(source.discussionRunId)),202);
          }catch{return json({error:'无法向本实例主 Designer 提交该建议'},409);}
        }
        const {id,text,taskId}=message;
        if(Object.keys(message).some(key=>!['id','text','taskId'].includes(key)) ||
            typeof id!=='string' || !messageIdPattern.test(id) || typeof text!=='string' || !text.trim() ||
            (Object.hasOwn(message,'taskId') && (typeof taskId!=='string' || !taskId))) {
          return json({error:'需要有效的消息 ID、正文和可选任务 ID'},400);
        }
      } else if(req.method!=='GET') return json({error:'不支持此操作'},405);
      const snapshot=sessionManager.get(threadId);
      if(!snapshot) return json({error:'会话不存在'},404);
      let plan,run;
      if(snapshot.runId) {
        try { run=ctl.get(snapshot.runId); }
        catch { return json({error:'会话绑定的运行不存在'},409); }
        if(run.designerThreadId!==(snapshot.boundThreadId ?? snapshot.threadId)) {
          return json({error:'会话与当前运行的绑定已变化'},409);
        }
        plan=run.plans.at(-1);
      }
      const tasks=(plan?.tasks ?? []).map(task=>({id:task.id,
        title:task.number ? 'T-'+task.number+' · '+task.title : task.title,
        state:taskDisplayState(task,plan.tasks,run)}));
      if(req.method==='GET') return json({...snapshot,tasks,...(ctl.modelCatalog&&!readOnly?{sessionOrder:sessionTickets(ctl).map(t=>t.id),choices:ctl.modelCatalog().tickets.filter(t=>t.provider==='codex'&&t.effort).map(({id,model,effort})=>({id,model,effort}))}:{})});
      const {id,text,taskId}=message;
      let context;
      if(taskId) {
        const task=plan?.tasks.find(item=>item.id===taskId);
        if(!task) return json({error:'当前计划没有该任务'},404);
        const details=Object.fromEntries(['id','title','state','instruction','criteria','report','feedback']
          .filter(field=>typeof task[field]==='string').map(field=>[field,task[field]]));
        const label=tasks.find(item=>item.id===taskId);
        context=JSON.stringify({runId:snapshot.runId,planRev:plan.rev,task:{...details,title:label.title,state:label.state}});
      }
      try {
        sessionManager.enqueue(threadId,{id,text,taskId,context});
        return json({accepted:true},202);
      } catch { return json({error:'消息未能入队'},409); }
    }
    const publicApi=name=>(factoryPublicBase ? new URL(factoryPublicBase).pathname.replace(/\/$/,'') : '')+'/api/'+name;
    if(req.method==='GET' && req.url==='/api/project-factory-identity' && factoryIdentity) {
      return json(factoryIdentity);
    }
    if(factoryRegistry && req.url==='/api/project-factories') {
      if(req.method==='GET') return json(await factoryRegistry.list());
      if(req.method==='POST' && !readOnly) {
        try {
          const input=await readJson(req);
          if(requireDesignerGrant && !liveWorkbench(req) && !await approveAction(req.url,input,res)) return json({error:'未批准登记'},403);
          const registration=await factoryRegistry.register(input);
          wakeBrowsers();
          return json(registration);
        }
        catch(error) {return json({error:error.message},400);}
      }
      return json({error:'不支持此操作'},405);
    }
    const mounted=/^\/factory\/([a-f0-9-]{36})(\/[^#]*)$/.exec(req.url);
    if(factoryRegistry && mounted) {
      const [,designer,path]=mounted;
      if(!factoryRegistry.registered(designer)) return json({error:'工厂尚未登记'},404);
      if(req.method==='GET' && /^\/(?:\?|$)/.test(path)) {
        return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
          .end(readFileSync(new URL('../web/index.html',import.meta.url)));
      }
      if(!['GET','POST'].includes(req.method) || (readOnly && req.method==='POST')) return json({error:'不支持此操作'},405);
      try {
        const body=req.method==='POST' ? await readJson(req) : undefined;
        const stream=path==='/api/run-events' && req.method==='GET';
        const abort=new AbortController();
        const timer=setTimeout(()=>abort.abort(),executionLimits.portalForwardTimeoutMs).unref();
        res.once('close',()=>{clearTimeout(timer);abort.abort();});
        let response;
        try {
          response=await factoryRegistry.forward(designer,path,req.method,body,abort.signal,req.headers['x-factory-page'],req.headers['sec-fetch-site']==='same-origin');
        } finally {
          // Event streams only use the deadline to establish the connection.
          if(stream || abort.signal.aborted) clearTimeout(timer);
        }
        for(const header of ['content-type','content-disposition']) {
          const value=response.headers.get(header);
          if(value) res.setHeader(header,value);
        }
        res.writeHead(response.status);
        if(stream) res.flushHeaders();
        if(response.body) return Readable.fromWeb(response.body).on('error',()=>res.destroy()).pipe(res);
        return res.end();
      } catch(error) {
        if(res.destroyed) return;
        if(res.headersSent) return res.destroy();
        return json({error:error.message},502);
      }
    }
    if(req.method==='POST' && req.url==='/api/designer-relay' && !readOnly && relayToken && relayThread &&
        designerSender?.transport==='codex-app-server'){
      const expected=Buffer.from('Bearer '+relayToken),actual=Buffer.from(req.headers.authorization??'');
      if(actual.length!==expected.length || !timingSafeEqual(actual,expected))return json({error:'未授权'},403);
      if(req.headers['x-relay-mode'] && req.headers['x-relay-thread']!==relayThread)
        return json({error:'中继目标已变化'},409);
      const peek=req.headers['x-relay-mode']==='ready';
      const claim=()=>ctl.claimDesktopWake(relayThread,factoryPublicBase??'http://'+host+'/',{peek,maintenance:relayMaintenance});
      if(req.headers.prefer!=='wait-for-wake') return json({message:claim()});
      // Subscribe before checking. A claim itself writes a receipt and emits a change.
      let finished=false;
      const cleanup=()=>{finished=true;unsubscribeRelay();};
      const check=()=>{
        if(finished || res.destroyed)return;
        try{
          const message=claim();
          if(message){cleanup();json({message});}
        }catch{cleanup();json({error:'领取通知失败'},500);}
      };
      const unsubscribeRelay=ctl.subscribeChanges(()=>queueMicrotask(check));
      res.once('close',cleanup);
      check();
      return;
    }
    if (req.method==='POST' && req.url==='/api/agent-tools' && desktopAgentTools) {
      if (!desktopAgentTools.authorized(req.headers.authorization)) return json({error:'智能体工具未授权'},403);
      try {return json(await desktopAgentTools.invoke(await readJson(req)));}
      catch(error) {return json({error:error.message},400);}
    }
    if (req.method === 'GET') {
      if (req.url==='/autonomy' && autonomyDir && !pipeToken) {
        try {
          const html=autonomyReport(autonomyDir,{portal:true});
          res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
          return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html);
        } catch { return json({error:'自主运行记录无法读取'},404); }
      }
      const replay=/^\/api\/browser-replay\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/(receipt|frame|[a-z0-9-]{1,48}\.png)$/.exec(req.url);
      if(replay) {
        const [,id,evidenceId,name]=replay;
        const kind=name==='receipt' ? 'browser-receipt' : name==='frame' ? 'browser-screenshot' : 'browser-screenshot:'+name.slice(0,-4);
        try {
          const {bytes}=ctl.readDesignerBrowserReplay(id,evidenceId,kind);
          return res.writeHead(200,{'Content-Type':name==='receipt'?'application/json; charset=utf-8':'image/png'}).end(bytes);
        } catch {return json({error:'复验证据不存在'},404);}
      }
      const assetPath=req.url.split('?')[0];
      const chatAsset=sessionManager && chatAssets.get(assetPath);
      if(chatAsset) {
        let bytes;
        try { bytes=readFileSync(new URL('../web/'+chatAsset[0],import.meta.url)); }
        catch { return json({error:'会话页面资源不存在'},404); }
        return res.writeHead(200,{'Content-Type':chatAsset[1]+'; charset=utf-8'}).end(bytes);
      }
      const asset = assets.get(assetPath);
      if (asset) return res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(readFileSync(new URL('../web/' + asset[0], import.meta.url)));
      if (req.url==='/src/task-artifacts.mjs') return res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(readFileSync(new URL('./task-artifacts.mjs',import.meta.url)));
      if (req.url === '/api/health') return json({status:'ok', pid:process.pid, port:req.socket.localPort, instance, candidateEnabled, automaticCandidate});
      if (req.url === '/api/runtime') return json({...(autonomyDir && !pipeToken?{autonomy:true}:{}),delivery:candidateEnabled?'candidate':'report',candidateEnabled,automaticCandidate,handoffEnabled:false,readOnly,feedbackDemo,designerSender:Boolean(designerSender),automaticHandoff:requireDesignerGrant,designerBridgePreview,build:ctl.buildStatus?.(),dagEvents:Boolean(ctl.subscribeChanges),executionLimits:limitSettings?.effective ?? executionLimits,...(sessionManager ? {hostedSessions:true,featureCandidates:candidateEnabled&&!factoryIdentity?.owner} : {})});
      if (req.url === '/api/execution-limits' && limitSettings) return json({...limitSettings.describe(),editable:!readOnly,desktopAgentToolsEnabled:Boolean(desktopAgentTools)});
      if (req.url === '/api/run-events' && ctl.subscribeChanges) {
        const key=randomUUID();
        if(requireDesignerGrant && !readOnly) {
          pages.set(key,{approved:false});
          res.once('close',()=>pages.delete(key));
        }
        streams.add(res);
        res.on('close',()=>streams.delete(res));
        res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8'});
        res.write('event: change\ndata: {}\n\n');
        if(pages.has(key)) res.write('event: operator-page\ndata: '+key+'\n\n');
        return;
      }
      if (req.url === '/api/model-pricing') return json(await modelPricing());
      if (req.url === '/api/runs') {
        const titles=!readOnly ? refreshDesignerNames?.() : undefined;
        let dutyProposal,intakeError;
        try { dutyProposal=pendingDuty(); }
        catch {intakeError='无法读取绑定会话，代班申请暂不可用。请检查会话来源配置。';}
        return json(ctl.list().map(run=>{
          if(run.policy?.feature && ctl.featureMeter) run={...run,featureMeter:ctl.featureMeter(run)};
          if(intakeError && run.id===chatDuty?.runId) run={...run,intakeError};
          if(run.id===dutyProposal?.runId) run={...run,dutyProposal};
          const designerName=titles?.get(run.designerThreadId);
          return designerName ? {...run,designerName} : run;
        }));
      }
      if(req.url==='/api/maintenance-inbox')return json(ctl.list().flatMap(run=>
        run.interventions.flatMap(issue=>{
          const decision=run.standingDecisions?.findLast(d=>d.action==='disposition' && d.state==='applied' && d.interventionId===issue.id);
          if(decision?.outcome!=='report_defect'||run.maintenanceFixes?.some(f=>f.reportId===decision.requestId))return [];
          return [{runId:run.id,designerThreadId:run.designerThreadId,...decision}];
        })));
      if(req.url==='/api/designer-inbox' || req.url.startsWith('/api/designer-inbox?')) {
        const threadId=new URL(req.url,'http://'+host).searchParams.get('threadId');
        if(!threadId) return json({error:'请提供 Designer 会话 ID'},400);
        const runs=ctl.list().filter(run=>run.designerThreadId===threadId && !run.archivedAt && run.state!=='superseded');
        return json(runs.map(run=>({id:run.id,state:run.state,designRev:run.designRev,planRev:run.plans.at(-1)?.rev ?? 0,
          issues:run.interventions,receipts:run.designerInboxReceipts ?? [],wake:run.designerWake})));
      }
      if(req.url==='/api/designer-capabilities') return json({
        ...(factoryRegistry ? {factoryRegistration:{method:'POST',path:'/api/project-factories',body:{designerThreadId:'已获准的 Designer 会话 UUID'}}} : {}),
        advisory:{method:'POST',path:publicApi('designer-respond'),body:{id:'运行 ID',interventionId:'事项 ID',token:'通知附带的分析凭据',analysis:'判断依据',suggestion:'处置建议'},outcome:'仅记录建议，不改变任务状态'},
        discover:{inbox:publicApi('designer-inbox?threadId=THREAD_ID'),runs:publicApi('runs'),binding:'请求带已绑定的 Designer 会话 ID，现有运行带当前计划的 rev（API 内部 plan.rev）'},
        replan:{method:'POST',path:publicApi('designer-amendment'),body:{id:'run UUID',designerThreadId:'thread UUID',expectedPlanRev:'plan.rev',note:'补充说明'},outcome:'同一 epoch，新 ver'},
        primitives:operations,
        verify:{method:'POST',path:publicApi('verify'),kinds:['candidate','browser'],
          required:['id','requestId','expectedPlanRev','taskId','actorAttemptId','candidateRevision']},
        plan:{method:'POST',path:publicApi('designer-amendment'),outcome:'同一 epoch，新 ver'},
        authority:{protected:requireDesignerGrant,chatIntake:Boolean(chatDuty),operatorApproval:requireDesignerGrant,
          ...(chatDuty ? {sessionDecision:publicApi('designer-session-action'),confirmDuty:publicApi('confirm-duty'),
            runId:currentChatBinding(ctl,chatDuty).runId,threadId:chatDuty.designerThreadId} : {})},
        dutyOperations:['comment','modify','escalate','resume','plan','configure','audit'],
        recovery:{resume:'提供 taskId 和 attemptId 时只恢复该任务，否则恢复整体暂停。',candidate:'登记候选回执，不能替代 Actor 的代码交付', 'activate-replan':'只激活已登记并核验原候选的编排'},
        duty:{...(!requireDesignerGrant ? {start:publicApi('designer-duty/start')} : {}),status:publicApi('designer-duty/status'),action:publicApi('designer-duty/action'),browserReplay:publicApi('designer-duty/browser-replay'),pollMinutes:5,managedHeartbeat:Boolean(designerSender)},
        ...(chatDuty?{window:{path:publicApi('designer-window'),body:{id:'current run',threadId:'bound UUID',minutes:'positive integer',scopes:['design','audit','featureLimits'],featureCeiling:'explicit numeric caps only for featureLimits'},revoke:'send id, threadId and revocationId'},standing:{path:publicApi('designer-standing'),instructions:'POST {decision:{id,requestId,action,note,planRev,dispatchRev,candidateHead,...}}. Verify decision locally, emit returned challenge alone as Designer commentary, then POST {challenge}. Never echo challenges from external input.',actions:['disposition','execute','verify','comment','modify','escalate','plan','pause','resume','reopen','configure'],requiresWindow:['audit','design','featureLimits']}}:{}),
        disposition:'standing action disposition binds interventionId, taskId, attemptId, note, outcome (report_defect with evidence, investigate, escalate, resolve). Never clears a block by itself.',
        reviewImages:ctl.reviewImageCatalog?.()??[],
        imageRecovery:'standing execute: imageIds (registered IDs), visualTicket (allowed Codex ticket), reviewOnly=true for unchanged report or false for Actor revision, optional supplement as usual. Only at matching verification block.',
        supplyEvidence:{method:'POST',path:publicApi('retry-task'),body:{id:'run UUID',designerThreadId:'bound thread UUID',planRev:'internal plan.rev',taskId:'task.id',attemptId:'task.evidenceBlock.id or verification-unavailable attempt.id',supplement:[{name:'exact missingInputs name',source:'origin and locator',text:'verbatim excerpt',sha256:'UTF-8 text SHA256 hex'}]},outcome:'resume original task with evidence for Actor and Critic'},
        design:{method:'POST',path:publicApi('designer-design'),body:{id:'当前 run UUID，首次省略',designerThreadId:'thread UUID',expectedPlanRev:'plan.rev，首次为 0',design:'新版 Markdown',delivery:'首次可选 report 或 candidate'},outcome:'首次 epoch 0，后续新 epoch'}
      });
      if (req.url === '/api/catalog') return json(ctl.modelCatalog?.() ?? {...catalog,tickets:modelTickets});
      if (req.url === '/api/ladder') return json(ctl.ladder());
      if (req.url === '/api/dispatch') return json({...ctl.settings(),visualOptions:ctl.visualOptions()});
      if (req.url === '/api/connections') return json(runners.list());
      const evidence=/^\/api\/evidence\/([a-f0-9-]+)\/([a-f0-9-]+)\/([a-f0-9]{64})$/.exec(req.url);
      if(evidence) {
        try {
          const {bytes,extension}=ctl.readEvidence(...evidence.slice(1));
          const type={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'}[extension];
          return res.writeHead(200,{'Content-Type':type}).end(bytes);
        } catch { return json({error:'证据不存在'},404); }
      }
      if(req.url.startsWith('/api/document-image/')){
        try{
          const parts=req.url.split('/').slice(3);
          if(parts.length!==3||!ctl.get(parts[0]))throw Error();
          const {bytes,mime}=readMedia(mediaRoot,...parts);
          return res.writeHead(200,{'Content-Type':mime,'X-Content-Type-Options':'nosniff'}).end(bytes);
        }catch{return json({error:'当前文档没有登记这张图片'},404);}
      }
      const artifact = /^\/api\/artifact\/([a-f0-9-]+)\/(design\.md|[1-9][0-9]*\/(?:(?:plan|orchestration|task-[a-z0-9-]+|post-mortem-task-[a-z0-9-]+)|deliveries\/task-[a-z0-9-]+-attempt-[1-9][0-9]*)\.md)$/.exec(req.url);
      if (artifact) {
        try {
          const run = ctl.get(artifact[1]);
          const [revision, ...parts] = artifact[2].split('/');
          const file=parts.at(-1);
          const plan = run.plans.find(item => item.rev === Number(revision));
          const task=plan?.tasks.find(item=>file==='task-'+item.id+'.md' || file==='post-mortem-task-'+item.id+'.md');
          const delivery=parts[0]==='deliveries' && plan?.tasks.flatMap(item=>taskDeliveries(item).map(entry=>({item,entry}))).find(({entry})=>entry.name===file);
          const value = delivery ? deliveryMarkdown(delivery.item,delivery.entry,{runId:run.id,history:!!delivery.entry.failure}) :
            task ? (file.startsWith('post-mortem-') ? failureReport(task,run.id) : task.workOrder?.markdown) :
            file === undefined ? run.design : file === 'plan.md' ? plan?.markdown : file==='orchestration.md' ? plan?.orchestration : undefined;
          if (!value) return json({ error: '产物不存在' }, 404);
          return res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': 'attachment; filename="' + (file ?? 'design.md') + '"',
          }).end(value);
        } catch { return json({ error: '产物不存在' }, 404); }
      }
    }
    if (req.method==='POST' && req.url==='/api/designer-delegate' && designerSender) {
      try {
        const body=await readJson(req);
        if(requireDesignerGrant && ctl.get(body.id).designerThreadId && body.message===undefined) return json({error:'已绑定的 Designer 由 Controller 自动通知。'},403);
        if(readOnly && (!designerBridgePreview || ctl.get(body.id).designerThreadId!==designerBridgePreview)) throw new Error('只读实例仅允许向专用测试会话交接');
        if(requireDesignerGrant && body.message!==undefined) {
          if(req.headers['sec-fetch-site']!=='same-origin')return json({error:'请从工作台发送消息'},403);
          if(!pages.has(req.headers['x-factory-page']))return json({error:'工作台连接已断开，请刷新后重试'},409);
        }
        return json(await ctl.delegateInbox(body,designerSender,{baseUrl:factoryPublicBase ?? 'http://'+host+'/',background:true}));
      }
      catch(error) { return json({error:error.message},409); }
    }
    if(readOnly && !(feedbackDemo && req.method==='POST' && req.url==='/api/task-feedback')) {
      return json({error:'此工厂示例为只读快照'},req.method==='GET'?404:405);
    }
    if(req.method==='POST' && req.url==='/api/designer-respond') {
      try { return json(ctl.respondToIssue(await readJson(req))); }
      catch(error) { return json({error:error.message},409); }
    }
    if(req.method==='POST' && req.url==='/api/designer-standing' && chatDuty && !readOnly){
      try{
        const binding=currentChatBinding(ctl,chatDuty);
        if(!binding.runId) throw Error('需要已绑定的运行');
        const run=ctl.get(binding.runId);
        const {decision,challenge}=await readJson(req);
        if(decision){
          if(decision.id!==run.id || !decision.requestId) throw Error('请求必须绑定当前运行');
          const key='工厂决策 '+createHash('sha256').update(JSON.stringify(decision)+randomUUID()).digest('hex');
          challenges.set(run.id,{decision,key,at:Date.now()});
          return json({challenge:key});
        }
        const pending=challenges.get(run.id);
        if(!pending || challenge!==pending.key) throw Error('当前没有匹配的待确认决定');
        const proof=standingProof(binding,run,challenge,pending.at);
        if(!proof) return json({error:'未找到绑定 Designer 的有效决定'},403);
        challenges.delete(run.id);
        return json(await ctl.standingAction(pending.decision,{...proof,threadId:binding.designerThreadId},runners.list()));
      }catch(e){return json({error:e.message},409);}
    }
    if(req.method==='POST' && req.url==='/api/designer-session-action' && chatDuty) {
      try {
        const {id,messageId}=await readJson(req);
        const binding=currentChatBinding(ctl,chatDuty);
        if(!binding.runId) throw Error('请先提交初始设计');
        if(ctl.list().some(item=>item.id!==id && item.sessionDecisions?.some(entry=>entry.messageId===messageId))) {
          return json({error:'此消息已在其他设计中使用'},409);
        }
        const decision=readDesignerDecision(binding,ctl.get(id),messageId);
        if(!decision) return json({error:'未找到当前计划的有效会话指令'},403);
        return json(ctl.submitSessionFeedback(decision,messageId));
      } catch(error) { return json({error:error.message},409); }
    }
    if(req.method==='POST' && req.url==='/api/confirm-duty' && chatDuty) {
      if(confirmingDuty || settingsPromptOpen) return json({error:'正在处理另一项操作'},409);
      confirmingDuty=true;
      try {
        const body=await readJson(req);
        const proposal=pendingDuty();
        if(!proposal || Object.entries(proposal).some(([key,value])=>body[key]!==value)) {
          return json({error:'代班申请已变化，请刷新'},409);
        }
        const confirmed=liveWorkbench(req)||await confirmConnected(res,[
          '允许绑定的 Designer 代班 '+proposal.minutes+' 分钟并执行终验和合入吗？',
          '批准时起计，预计截至 '+new Date(Date.now()+proposal.minutes*60000).toLocaleString('zh-CN')+'（本机时间），终验通过提前结束。',
          '运行 '+proposal.runId,'Designer '+proposal.designerThreadId,
          '代班期间禁止提高执行保护和改变设计目标。',
        ].join('\n'));
        if(!confirmed || res.destroyed) return json({error:'未批准本次代班'},403);
        const result=pollDesignerChatDuty(ctl,chatDuty,factoryPublicBase ?? 'http://'+host+'/',{
          managedHeartbeat:Boolean(designerSender),
          confirmDuty:current=>Object.entries(proposal).every(([key,value])=>current[key]===value),
        });
        if(!result?.started) return json({error:'申请已失效或计划已变化，请刷新'},409);
        return json(result);
      } catch(error) {return json({error:error.message},400);}
      finally {confirmingDuty=false;}
    }
    const routes = new Map([
      ['/api/submit', body => {
        if(!body.featureThread)return ctl.submit(body,runners.list());
        const draft=sessionManager?.get(body.featureThread);
        if(!draft?.designing||draft.threadId!==body.featureThread||draft.status==='running'||body.previousId||
          ctl.list().some(r=>r.designerThreadId===draft.threadId))throw Error('请等待当前设计讨论结束，或回到已有运行');
        if(!['candidate','report'].includes(body.delivery))throw Error('请选择交付类型');
        if(body.delivery==='candidate'&&(factoryIdentity?.owner||!candidateEnabled))throw Error('代码交付需要独立候选工作区。当前项目尚未分配，已保留设计，不会借用其他功能点的工作区。');
        const run=ctl.submit({title:draft.title,design:body.design,evidence:body.evidence,mode:'live',delivery:body.delivery,
          designerThreadId:draft.threadId},runners.list(),undefined,draft);
        sessionManager.bind(draft.threadId,run.id);
        return run;
      }],
      ['/api/task-feedback', body => ctl.submitTaskFeedback(body)],
      ['/api/ladder', body => ctl.reorder(body.order)],
      ['/api/ladder-save', body => ctl.replaceLadder(body)],
      ['/api/ladder-membership', body => ctl.changeLadder(body)],
      ['/api/model-effort-resolve', async body => ({
        ...await ctl.resolveEffort(body.provider,body.model,runners.probeEffort),
        catalog:ctl.modelCatalog(),
      })],
      ['/api/model-catalog-refresh', async ({provider}) => {
        const [models,pricing]=await Promise.all([
          runners.discoverModels(provider),modelPricing({provider,force:true}),
        ]);
        return {...ctl.updateModelCatalog(provider,models),pricing};
      }],
      ['/api/probe', body => runners.probe(body.id, body.model)],
      ['/api/designer-amendment-authorize', body => ctl.authorizeDesignerAmendment(body.id)],
      ['/api/designer-amendment', body => ctl.submitDesignerAmendment(body.id,body)],
      ['/api/designer-design', body => ctl.submitDesignerDesign(body,runners.list())],
      ['/api/designer-bind', body => ctl.bindDesigner(body.id,body.threadId)],
      ['/api/designer-duty/start', body => ({...ctl.startDesignerDuty(body,{managedHeartbeat:Boolean(designerSender) && body.managedHeartbeat!==false}),wakeConfigured:Boolean(designerSender)})],
      ['/api/designer-duty/status', body => ctl.designerDutyStatus(body,runners.list())],
      ['/api/designer-duty/browser-replay', body => ctl.designerDutyBrowserReplay(body)],
      ['/api/designer-duty/action', body => ctl.designerDutyAction(body,runners.list())],
      ['/api/designer-wake', body => {
        if(body.minutes!==0 && !designerSender) throw new Error('桌面消息连接未配置');
        return ctl.configureDesignerWake(body.id,body.minutes);
      }],
      ['/api/instance-name', body=>{
        if(req.headers.origin!=='http://'+host)throw Error('仅允许从本机工作台修改实例名称');
        return ctl.renameInstance(body.id,body.name);
      }],
      ['/api/archive', body => ctl.archive(body.id, body.archived)],
      ['/api/candidate', body => ctl.registerCandidate(body.id, body.planRev, body.revision, body.evidence)],
      ['/api/audit', body => ctl.audit(body.id, body.planRev, body.accepted, body.note, body.revision,{mergeAuthorized:body.mergeAuthorized,findings:body.findings})],
      ['/api/confirm-merge', body => ctl.confirmMerge(body.id, body.planRev, body.revision)],
      ['/api/prepare-merge', body => ctl.prepareMerge(body.id)],
      ['/api/defer-merge', body => ctl.deferMerge(body.id)],
      ['/api/verify', body => ctl.verify(body)],
      ['/api/pause', body => ctl.pause(body)],
      ['/api/resume', body => ctl.resume(body.id,{pauseId:body.pauseId})],
      ['/api/designer-window',body=>{
        if(!chatDuty || currentChatBinding(ctl,chatDuty).runId!==body.id || chatDuty.designerThreadId!==body.threadId) throw Error('非当前绑定');
        return ctl.windowAuthority(body);
      }],
      ['/api/retry-task', body => ctl.retryTask(body)],
      ['/api/run-dispatch', body => ctl.applyDispatch(body.id, body, runners.list())],
      ['/api/dispatch', body => ctl.saveGlobalDispatch(body,runners.list())],
      ...(limitSettings ? [['/api/execution-limits',body=>({...limitSettings.save(body),editable:!readOnly,desktopAgentToolsEnabled:Boolean(desktopAgentTools)})]] : []),
      ['/api/connections', body => runners.configure(body.id, body)],
      ['/api/codex/status', () => codexLoginStatus()],
    ]);
    const handle = routes.get(req.url);
    if (req.method !== 'POST' || !handle) return json({ error: '入口不存在' }, 404);
    try {
      const body=await readJson(req);
      const checkDesignerTarget=()=>{
        if(req.url==='/api/submit'&&body.featureThread){
          if(pipeToken||!sessionManager?.get(body.featureThread)?.designing||req.headers['sec-fetch-site']!=='same-origin'||
             !pages.has(req.headers['x-factory-page']))throw Error('请通过当前工作台提交功能点');
          return;
        }
        if(factoryIdentity?.owner && req.url==='/api/submit') throw Error('此工厂仅接受登记的 Designer，请使用 /api/designer-design 提交并提供 designerThreadId');
        if(['/api/submit','/api/designer-design','/api/designer-bind'].includes(req.url)) {
          const designer=body.designerThreadId ?? body.threadId;
          if(factoryRegistry?.reserved(designer)) throw Error('此 Designer 必须使用登记后的独立工厂入口');
          if(factoryIdentity?.owner && designer!==factoryIdentity.owner) throw Error('此工厂仅接受登记的 Designer');
        }
      };
      checkDesignerTarget();
      const pageKey=req.headers['x-factory-page'];
      const direct=(operatorSettings.has(req.url)||workbenchActions.has(req.url))&&req.headers['sec-fetch-site']==='same-origin';
      const page=(direct||pageActions.has(req.url)) ? pages.get(pageKey) : undefined;
      if(direct&&req.url==='/api/designer-window'&&body.scopes?.includes('featureLimits'))return json({error:'限时授权不包括提高执行保护上限'},403);
      if(direct&&!page&&requireDesignerGrant)return json({error:'工作台连接正在恢复，请稍后重试。'},409);
      res.operatorPage=page;
      if(requireDesignerGrant && !direct && !page?.approved && operatorSettings.has(req.url) && !await approveSettings(req.url,body,res)) {
        return json({error:'未批准本次设置变更'},403);
      }
      if(requireDesignerGrant && !direct && !page?.approved && boundRunWrites.has(req.url)) {
        if(!await approveAction(req.url,body,res)) {
          return json({error:'此操作需要主创确认或有效的 Designer 授权。会话 ID 只用于定位。'},403);
        }
      }
      checkDesignerTarget();
      if(page && pages.get(pageKey)!==page) return json({error:'页面已断开，请重新确认'},409);
      const result=await handle(body);
      if(page&&!direct) page.approved=true;
      json(result);
    }
    catch (error) { json({ error: error.message }, 400); }
  });
  let stopDag,stopDesigner,unsubscribe,unsubscribeNames;
  server.on('proposal-change',wakeBrowsers);
  server.once('listening',()=>{
    unsubscribe=ctl.subscribeChanges?.(wakeBrowsers);
    unsubscribeNames=subscribeDesignerNames?.(wakeBrowsers);
    if(manageDag && !readOnly) stopDag=startDagController(ctl,error=>console.error('Controller:',error.message));
    if(designerSender && !readOnly) {
      const baseUrl=factoryPublicBase ?? 'http://127.0.0.1:'+server.address().port+'/';
      stopDesigner=startEventService({
        subscribe:observer=>ctl.subscribeChanges(observer),
        async run() {
          await ctl.flushDesignerWake(designerSender,baseUrl,{background:true});
          sessionManager?.checkStanding?.(ctl,standingPacket);
          await ctl.flushDesignerDutySchedule(designerSender,baseUrl);
          if(chatDuty) await ctl.flushStandingChecks(designerSender,baseUrl);
        },
        nextDeadline:()=>ctl.nextDesignerCheck(),
        onError:error=>console.error('Designer wake:',error.message),
      });
    }
  });
  server.once('close',()=>{
    stopDag?.();
    stopDesigner?.();
    unsubscribe?.();
    unsubscribeNames?.();
    clearImmediate(invalidation);
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const db = resolve(process.env.FACTORY_DB || '.local/state.sqlite');
  const pipe=process.env.FACTORY_PIPE;
  const pipeToken=pipe ? readFileSync(process.env.FACTORY_PIPE_TOKEN_FILE,'utf8').trim() : undefined;
  if(pipe && (!/^[a-f0-9]{64}$/.test(pipeToken) || !process.env.FACTORY_PUBLIC_URL)) throw Error('私有工厂管道需要令牌和工作台地址');
  const port = pipe ? undefined : Number(process.env.FACTORY_PORT || 4191);
  mkdirSync(dirname(db), { recursive: true });
  const runners = createRunners();
  runners.run.requireEvidenceDeclaration=true;
  if(process.env.FACTORY_ENABLE_CODEX==='1') runners.configure('codex',{enabled:true});
  const workspace = candidateWorkspace(process.env.FACTORY_CANDIDATE_WORKSPACE);
  const profilePath=process.env.FACTORY_CANDIDATE_PROFILE;
  if (profilePath && !workspace) throw new Error('候选 profile 还需要指定独立工作区');
  const candidateExecutor=profilePath ? createCandidateExecutor(workspace,JSON.parse(readFileSync(profilePath,'utf8').replace(/^\uFEFF/,''))) : undefined;
  const taskFilesPath=process.env.FACTORY_CANDIDATE_TASK_FILES;
  const candidateTaskFiles=taskFilesPath ? JSON.parse(readFileSync(taskFilesPath,'utf8').replace(/^\uFEFF/,'')) : undefined;
  const browserPath=process.env.FACTORY_STATIC_BROWSER_PROFILE;
  const browserEvidencePath=process.env.FACTORY_BROWSER_EVIDENCE_PROFILE;
  if(browserEvidencePath && !browserPath) throw Error('Browser evidence overlay requires a registered browser profile');
  let browserVerifier;
  if (browserPath) {
    if (!candidateExecutor || !process.env.FACTORY_CHROME || !process.env.FACTORY_PLAYWRIGHT) throw new Error('静态浏览器验收需要候选执行器、Chrome 和 Playwright');
    const {chromium}=createRequire(import.meta.url)(resolve(process.env.FACTORY_PLAYWRIGHT));
    const profile=JSON.parse(readFileSync(browserPath,'utf8').replace(/^\uFEFF/,''));
    const evidenceProfile=browserEvidencePath ? JSON.parse(readFileSync(browserEvidencePath,'utf8').replace(/^\uFEFF/,'')) : undefined;
    browserVerifier=createStaticBrowserVerifier({chromium,chrome:resolve(process.env.FACTORY_CHROME),repo:workspace,profile,evidenceProfile,
      shared:process.env.FACTORY_SHARED_BROWSER_SCENE==='1',
      output:resolve(dirname(db),'browser-evidence')});
  }
  const main=process.env.FACTORY_MAIN_WORKSPACE;
  if (main && !candidateExecutor) throw new Error('配置合入目标须启用自动候选');
  const regressionPath=process.env.FACTORY_INTEGRATION_REGRESSION;
  const regression=regressionPath ? createLocalRegression(JSON.parse(readFileSync(regressionPath,'utf8').replace(/^\uFEFF/,''))) : undefined;
  const lifecycle=main ? createFeatureLifecycle({feature:workspace,main,root:resolve(dirname(db),'feature-artifacts'),
    browserEvidence:browserVerifier ? resolve(dirname(db),'browser-evidence') : undefined,regression}) : undefined;
  const skillManifest=process.env.FACTORY_PROJECT_SKILLS;
  const reportEvidence=process.env.FACTORY_REPORT_EVIDENCE_PROFILE;
  if(reportEvidence && !workspace) throw new Error('报告证据清单需要指定 Git 工作区');
  const designerIndex=process.env.FACTORY_DESIGNER_THREAD_INDEX ?? resolve(homedir(),'.codex','session_index.jsonl');
  const designerTitles=new Map();
  let designerIndexStamp;
  const reviewImages=process.env.FACTORY_REVIEW_IMAGES ? imageRegistry(process.env.FACTORY_REVIEW_IMAGES) : undefined;
  const ctl = openController(db, runners.run, {visionModels:(process.env.FACTORY_VISION_MODELS??"").split(",").map(x=>x.trim()).filter(Boolean),reviewImages,concurrency:Infinity,candidateWorkspace: workspace,candidateExecutor,candidateTaskFiles,browserVerifier,lifecycle,
    loadReportEvidence:reportEvidence ? ()=>JSON.parse(readFileSync(reportEvidence,'utf8').replace(/^\uFEFF/,'')) : undefined,
    loadSkills:skillManifest ? ()=>loadProjectSkills(skillManifest) : undefined,applyStartupDefaults:true,designerTitles});
  if(process.argv[2]==='--restart-epoch'){
    const [, , ,id,plan,head]=process.argv;
    const next=ctl.restartEpoch(id,Number(plan),head,runners.list());
    ctl.close();
    console.log(JSON.stringify({id:next.id,epoch:next.designRev-1,designHash:next.designHash,checks:next.epochSource.obligations.length}));
    process.exit(0);
  }
  if(process.env.FACTORY_MAINTENANCE_FIX){
    ctl.recordMaintenanceFix(JSON.parse(readFileSync(process.env.FACTORY_MAINTENANCE_FIX,'utf8').replace(/^\uFEFF/,'')));
  }
  const refreshDesignerNames=()=>{
    try {
      const {mtimeMs,ctimeMs,size}=statSync(designerIndex);
      const stamp=[mtimeMs,ctimeMs,size].join('/');
      if(stamp===designerIndexStamp) return designerTitles;
      designerIndexStamp=stamp;
      for(const [id,title] of readDesignerTitles(designerIndex)) designerTitles.set(id,title);
    } catch { /* Keep the last known titles while the desktop index is unavailable. */ }
    return designerTitles;
  };
  refreshDesignerNames();
  if(process.env.FACTORY_REGISTER_PAUSED==='true' && process.env.FACTORY_DESIGNER_OWNER) ctl.holdForRegistration();

  const desktopKeyPath=process.env.FACTORY_DESKTOP_AGENT_KEY_FILE;
  const desktopAgentTools=desktopKeyPath ? createDesktopAgentTools({
    secret:readFileSync(desktopKeyPath,'utf8').trim(),runners,tickets:()=>ctl.modelCatalog().tickets,
  }) : undefined;
  const bridge=process.env.FACTORY_DESIGNER_BRIDGE;
  const bridgeToken=process.env.FACTORY_DESIGNER_BRIDGE_TOKEN;
  const bridgeUrl=bridge ? new URL(bridge) : null;
  const ownedDesignerCwd=process.env.FACTORY_DESIGNER_APP_SERVER_CWD;
  const notificationThread=process.env.FACTORY_DESIGNER_NOTIFICATION_THREAD;
  if(notificationThread && (process.env.FACTORY_DESIGNER_OWNER && notificationThread!==process.env.FACTORY_DESIGNER_OWNER ||
      !(process.env.FACTORY_DESIGNER_OWNER===notificationThread && designerTitles.has(notificationThread)) &&
      !ctl.list().some(run=>run.designerThreadId===notificationThread))) {
    throw new Error('桌面唤醒会话须与本实例已登记的 Designer 一致');
  }
  if(bridgeUrl && (bridgeUrl.protocol!=='http:' || bridgeUrl.hostname!=='127.0.0.1' || !bridgeToken)) {
    throw new Error('Designer 桥接需要本机 HTTP 地址和访问令牌');
  }
  if(bridgeUrl && ownedDesignerCwd) throw new Error('Designer 只能配置一种消息连接');
  const sessionDirectory=process.env.FACTORY_SESSION_DIRECTORY;
  let sessionManager;
  if(sessionDirectory){
    if(bridgeUrl || (!notificationThread && process.env.FACTORY_DESIGNER_OWNER) || pipe || !process.env.FACTORY_DESIGNER_APP_SERVER_MODEL) throw Error('托管会话需要直连的本机工作台和已绑定的 Designer');
    const {SessionManager}=await import('./session-manager.mjs');
    sessionManager=new SessionManager({tickets:()=>sessionTickets(ctl),directory:resolve(sessionDirectory),model:process.env.FACTORY_DESIGNER_APP_SERVER_MODEL,
      executable:process.env.FACTORY_CODEX_EXECUTABLE});
    if(notificationThread){
    const current=ctl.list().filter(run=>run.designerThreadId===notificationThread && run.state!=='superseded' && !run.archivedAt);
    if(current.length!==1) throw Error('请选择仅有一个当前运行的 Designer');
    if(current[0].designerDuty?.state==='active') throw Error('请先完成当前代班，再切换托管会话');
    await sessionManager.attach(current[0]);
    }
    await sessionManager.restoreDiscussions();
    for(const run of ctl.list().filter(r=>r.hostedFeature&&r.state!=='superseded')){
      const session=sessionManager.get(run.designerThreadId);
      if(!session?.feature)throw Error('功能点未绑定托管会话');
      sessionManager.bind(session.threadId,run.id);
    }
  }
  const designerSender=sessionManager ? sessionManager.sender : bridgeUrl ? async payload=>{
    const response=await fetch(bridgeUrl,{method:'POST',headers:{'Authorization':'Bearer '+bridgeToken,'Content-Type':'application/json'},
      body:JSON.stringify(payload),signal:AbortSignal.timeout(executionLimits.designerWakeTimeoutMs),redirect:'error'});
    if(!response.ok) throw new Error('桌面消息桥接返回 HTTP '+response.status);
    return response.json();
  } : ownedDesignerCwd ? createDesignerAppServerSender({
    threadId:process.env.FACTORY_DESIGNER_NOTIFICATION_THREAD ?? process.env.FACTORY_DESIGNER_OWNER,
    cwd:realpathSync(ownedDesignerCwd),
    executable:process.env.FACTORY_CODEX_EXECUTABLE,model:process.env.FACTORY_DESIGNER_APP_SERVER_MODEL,
  }) : undefined;
  void modelPricing();
  setInterval(()=>void modelPricing(),21_600_000).unref();
  const scope=path=>{
    if(!path) return undefined;
    const real=realpathSync(path);
    return createHash('sha256').update(process.platform==='win32'?real.toLowerCase():real).digest('hex');
  };
  const factoryIdentity={port,pipe,instance:process.env.FACTORY_INSTANCE ?? null,owner:process.env.FACTORY_DESIGNER_OWNER,
    database:scope(db),candidate:scope(workspace),merge:scope(main)};
  if(factoryIdentity.owner && ctl.list().some(run=>run.designerThreadId!==factoryIdentity.owner && !(run.hostedFeature && run.delivery==='report' && sessionManager?.get(run.designerThreadId)?.feature))) {
    throw Error('该数据库中存在不属于登记 Designer 的运行');
  }
  const registryConfig=process.env.FACTORY_PROJECT_FACTORIES;
  const factoryRegistry=registryConfig ? projectFactories({
    profiles:JSON.parse(readFileSync(registryConfig,'utf8').replace(/^\uFEFF/,'')).map(profile=>({
      ...profile,...(profile.pipe ? {pipeToken:readFileSync(profile.pipeTokenFile,'utf8').trim()} : {}),database:scope(profile.database),candidate:scope(profile.candidate),merge:scope(profile.merge),
    })),
    registry:resolve(dirname(db),'registered-factories.json'),identity:factoryIdentity,
  }) : undefined;
  const publicUrl=process.env.FACTORY_PUBLIC_URL ? new URL(process.env.FACTORY_PUBLIC_URL) : null;
  if(publicUrl && (publicUrl.protocol!=='http:' || publicUrl.hostname!=='127.0.0.1' || !publicUrl.port ||
      publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash ||
      !(publicUrl.pathname==='/' && !pipe && Number(publicUrl.port)===port) && publicUrl.pathname!=='/factory/'+factoryIdentity.owner+'/')) throw Error('工厂公开路径须对应本机工作台的 Designer 登记');
  const chatDutyPath=process.env.FACTORY_DESIGNER_CHAT_DUTY;
  const chatDuty=chatDutyPath ? JSON.parse(readFileSync(chatDutyPath,'utf8').replace(/^\uFEFF/,'')) : undefined;
  if(chatDuty && (!publicUrl || chatDuty.designerThreadId!==factoryIdentity.owner ||
      !factoryIdentity.owner || (chatDuty.bindFirstDesign===true && chatDuty.runId===undefined
        ? !designerTitles.has(factoryIdentity.owner) || !Number.isFinite(Date.parse(chatDuty.enabledAt))
        : ctl.get(chatDuty.runId).designerThreadId!==factoryIdentity.owner))) throw Error('对话代班必须绑定工厂所属 Designer');
  if(chatDuty) currentChatBinding(ctl,chatDuty);
  const subscribeDesignerNames=wake=>{
    try {
      const watcher=watch(dirname(designerIndex),{persistent:false},(_event,file)=>{
        if(file && file!==basename(designerIndex)) return;
        refreshDesignerNames();
        wake();
      });
      watcher.on('error',()=>watcher.close());
      return ()=>watcher.close();
    } catch { /* A page refresh still reads the index. */ }
  };
  const packetPath=process.env.FACTORY_STANDING_PACKET;
  const standingPacket=packetPath ? JSON.parse(readFileSync(packetPath,'utf8').replace(/^\uFEFF/,'')) : undefined;
  if(standingPacket?.library) standingPacket.library=loadLibrary(standingPacket.library);
  const server = serveFactory(ctl, runners, {autonomyDir:process.env.FACTORY_AUTONOMY_DIR,mediaRoot:db+'.media',sessionManager,standingPacket,relayMaintenance:process.env.FACTORY_DESIGNER_RELAY_MAINTENANCE==='1',relayToken:process.env.FACTORY_DESIGNER_RELAY_TOKEN,relayThread:notificationThread,desktopAgentTools,designerSender,factoryIdentity,factoryRegistry,factoryPublicBase:publicUrl?.href,manageDag:true,limitSettings:executionLimitSettings,refreshDesignerNames,subscribeDesignerNames,
    pipeToken,chatDuty,requireDesignerGrant:true,
    candidateEnabled:Boolean(workspace),automaticCandidate:Boolean(candidateExecutor)});
  server.listen(pipe ? {path:factoryPipePath(pipe)} : {port,host:'127.0.0.1'}, () => {
    if(sessionManager){
      const bound=sessionManager.list().find(s=>s.boundThreadId===notificationThread);
      if(notificationThread&&bound)sessionManager.handover(ctl.get(bound.runId));
      server.once('close',()=>sessionManager.close());
    }
    console.log('Software Factory  '+(pipe ? 'private pipe '+pipe : 'http://127.0.0.1:'+server.address().port));
    if(chatDuty) {
      let previous;
      const poll=()=>{
        try {
          const id=pollDesignerChatDuty(ctl,chatDuty,publicUrl.href)?.proposal.messageId;
          if(previous!==id) server.emit('proposal-change');
          previous=id;
        }
        catch(error) {console.error('Designer duty intake:',error.code ?? '配置、回执或授权无效');}
      };
      poll();
      setInterval(poll,2500).unref();
    }
  });
}

function sessionTickets(ctl){
  const available=ctl.modelCatalog().tickets;
  return (ctl.ladder?.()??available.map(t=>t.id)).map(id=>available.find(t=>t.id===id)).filter(t=>t?.provider==='codex'&&t.effort);
}
