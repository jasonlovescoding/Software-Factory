import {operations} from './primitives.mjs';
import {confirmOnDesktop} from './operator-confirmation.mjs';
import {executionLimits,executionLimitSettings} from './execution-limits.mjs';
import {pollDesignerChatDuty,readDesignerDecision,currentChatBinding} from './designer-chat-duty.mjs';
import {createDesignerAppServerSender} from './designer-app-server.mjs';
import {startDagController,startEventService} from './dag-controller.mjs';
import {projectFactories,factoryPipePath} from './project-factories.mjs';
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
import { deliveryMarkdown, failureReport, taskDeliveries } from './task-artifacts.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/usage.mjs', ['usage.mjs', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);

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

export function serveFactory(ctl, runners, { instance=process.env.FACTORY_INSTANCE ?? null, candidateEnabled=false, automaticCandidate=false, readOnly=false, feedbackDemo=false, desktopAgentTools, designerSender, designerBridgePreview, factoryRegistry, factoryIdentity, factoryPublicBase, manageDag=false, limitSettings, refreshDesignerNames, subscribeDesignerNames, requireDesignerGrant=true, chatDuty, confirmOperator=confirmOnDesktop, pipeToken }={}) {
  requireDesignerGrant=Boolean(chatDuty) || requireDesignerGrant;
  const pendingDuty=()=>chatDuty && !readOnly ? pollDesignerChatDuty(ctl,chatDuty,factoryPublicBase)?.proposal : undefined;
  let confirmingDuty=false;
  const pages=new Map();
  const pageActions=new Set(['/api/dispatch','/api/ladder-save','/api/task-feedback']);
  async function confirmConnected(res,message) {
    if(res.destroyed) return false;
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
  const boundRunWrites=new Set(['task-feedback','designer-amendment-authorize','designer-amendment','designer-design',
    'designer-bind','designer-duty/start','designer-wake','archive','candidate','audit','confirm-merge','prepare-merge','defer-merge',
    'verify','pause','resume','retry-task','run-dispatch','submit'].map(action=>'/api/'+action));
  const operatorActions=new Map(Object.entries({
    'verify':'核验原候选或运行已登记的浏览器复验','submit':'提交独立设计并启动执行','task-feedback':'提交任务反馈','designer-design':'提交设计并开始新 epoch',
    'designer-amendment':'要求 Planner 重写计划','designer-bind':'绑定 Designer',
    'archive':'更改归档状态','candidate':'登记候选及证据','audit':'提交终验结论',
    'confirm-merge':'合入候选','prepare-merge':'准备集成','defer-merge':'推迟合入',
    'pause':'暂停后续派工，已发出的请求继续完成','resume':'恢复运行','retry-task':'恢复指定任务','run-dispatch':'采用当前全局设置',
    'designer-delegate':'向 Designer 发送主创消息','project-factories':'登记独立工厂',
  }));
  async function approveAction(path,body,res) {
    const label=operatorActions.get(path.slice('/api/'.length));
    if(!label) return false;
    if(settingsPromptOpen || confirmingDuty) throw Error('另一项操作正在等待确认');
    if(path==='/api/submit' && (body.id || body.designerThreadId ||
        (body.previousId && ctl.get(body.previousId).designerThreadId))) return false;
    const target=path==='/api/submit' ? body.previousId : body.id;
    const snapshot=()=>JSON.stringify([target ? ctl.get(target) : null,ctl.settings(),ctl.ladder()]);
    const before=snapshot();
    const lines=['仅批准这一次操作吗？',label,body.mergeAuthorized ? '终验通过后还将自动合入。' : '',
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
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'");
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
    const publicApi=name=>(factoryPublicBase ? new URL(factoryPublicBase).pathname.replace(/\/$/,'') : '')+'/api/'+name;
    if(req.method==='GET' && req.url==='/api/project-factory-identity' && factoryIdentity) {
      return json(factoryIdentity);
    }
    if(factoryRegistry && req.url==='/api/project-factories') {
      if(req.method==='GET') return json(await factoryRegistry.list());
      if(req.method==='POST' && !readOnly) {
        try {
          const input=await readJson(req);
          if(requireDesignerGrant && !await approveAction(req.url,input,res)) return json({error:'未批准登记'},403);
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
          response=await factoryRegistry.forward(designer,path,req.method,body,abort.signal,req.headers['x-factory-page']);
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
    if (req.method==='POST' && req.url==='/api/agent-tools' && desktopAgentTools) {
      if (!desktopAgentTools.authorized(req.headers.authorization)) return json({error:'智能体工具未授权'},403);
      try {return json(await desktopAgentTools.invoke(await readJson(req)));}
      catch(error) {return json({error:error.message},400);}
    }
    if (req.method === 'GET') {
      const replay=/^\/api\/browser-replay\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/(receipt|frame|[a-z0-9-]{1,48}\.png)$/.exec(req.url);
      if(replay) {
        const [,id,evidenceId,name]=replay;
        const kind=name==='receipt' ? 'browser-receipt' : name==='frame' ? 'browser-screenshot' : 'browser-screenshot:'+name.slice(0,-4);
        try {
          const {bytes}=ctl.readDesignerBrowserReplay(id,evidenceId,kind);
          return res.writeHead(200,{'Content-Type':name==='receipt'?'application/json; charset=utf-8':'image/png'}).end(bytes);
        } catch {return json({error:'复验证据不存在'},404);}
      }
      const asset = assets.get(req.url.split('?')[0]);
      if (asset) return res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(readFileSync(new URL('../web/' + asset[0], import.meta.url)));
      if (req.url==='/src/task-artifacts.mjs') return res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(readFileSync(new URL('./task-artifacts.mjs',import.meta.url)));
      if (req.url === '/api/health') return json({status:'ok', pid:process.pid, port:req.socket.localPort, instance, candidateEnabled, automaticCandidate});
      if (req.url === '/api/runtime') return json({delivery:candidateEnabled?'candidate':'report',candidateEnabled,automaticCandidate,handoffEnabled:false,readOnly,feedbackDemo,designerSender:Boolean(designerSender),automaticHandoff:requireDesignerGrant,designerBridgePreview,build:ctl.buildStatus?.(),dagEvents:Boolean(ctl.subscribeChanges),executionLimits:limitSettings?.effective ?? executionLimits});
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
          if(intakeError && run.id===chatDuty?.runId) run={...run,intakeError};
          if(run.id===dutyProposal?.runId) run={...run,dutyProposal};
          const designerName=titles?.get(run.designerThreadId);
          return designerName ? {...run,designerName} : run;
        }));
      }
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
        design:{method:'POST',path:publicApi('designer-design'),body:{id:'当前 run UUID，首次省略',designerThreadId:'thread UUID',expectedPlanRev:'plan.rev，首次为 0',design:'新版 Markdown',delivery:'首次可选 report 或 candidate'},outcome:'首次 epoch 0，后续新 epoch'}
      });
      if (req.url === '/api/catalog') return json(ctl.modelCatalog?.() ?? {...catalog,tickets:modelTickets});
      if (req.url === '/api/ladder') return json(ctl.ladder());
      if (req.url === '/api/dispatch') return json(ctl.settings());
      if (req.url === '/api/connections') return json(runners.list());
      const evidence=/^\/api\/evidence\/([a-f0-9-]+)\/([a-f0-9-]+)\/([a-f0-9]{64})$/.exec(req.url);
      if(evidence) {
        try {
          const {bytes,extension}=ctl.readEvidence(...evidence.slice(1));
          const type={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'}[extension];
          return res.writeHead(200,{'Content-Type':type}).end(bytes);
        } catch { return json({error:'证据不存在'},404); }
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
        if(requireDesignerGrant && body.message!==undefined && !await approveAction(req.url,body,res)) return json({error:'未批准发送'},403);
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
      if(confirmingDuty || settingsPromptOpen) return json({error:'正在等待桌面确认'},409);
      confirmingDuty=true;
      try {
        const body=await readJson(req);
        const proposal=pendingDuty();
        if(!proposal || Object.entries(proposal).some(([key,value])=>body[key]!==value)) {
          return json({error:'代班申请已变化，请刷新'},409);
        }
        const confirmed=await confirmConnected(res,[
          '允许绑定的 Designer 代班 '+proposal.minutes+' 分钟并执行终验和合入吗？',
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
      ['/api/submit', body => ctl.submit(body, runners.list())],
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
      ['/api/archive', body => ctl.archive(body.id, body.archived)],
      ['/api/candidate', body => ctl.registerCandidate(body.id, body.planRev, body.revision, body.evidence)],
      ['/api/audit', body => ctl.audit(body.id, body.planRev, body.accepted, body.note, body.revision,{mergeAuthorized:body.mergeAuthorized})],
      ['/api/confirm-merge', body => ctl.confirmMerge(body.id, body.planRev, body.revision)],
      ['/api/prepare-merge', body => ctl.prepareMerge(body.id)],
      ['/api/defer-merge', body => ctl.deferMerge(body.id)],
      ['/api/verify', body => ctl.verify(body)],
      ['/api/pause', body => ctl.pause(body)],
      ['/api/resume', body => ctl.resume(body.id,{pauseId:body.pauseId})],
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
      const pageKey=req.headers['x-factory-page'];
      const page=pageActions.has(req.url) ? pages.get(pageKey) : undefined;
      res.operatorPage=page;
      if(requireDesignerGrant && !page?.approved && operatorSettings.has(req.url) && !await approveSettings(req.url,body,res)) {
        return json({error:'未批准本次设置变更'},403);
      }
      if(requireDesignerGrant && !page?.approved && boundRunWrites.has(req.url)) {
        if(!await approveAction(req.url,body,res)) {
          return json({error:'此操作需要主创确认或有效的 Designer 授权。会话 ID 只用于定位。'},403);
        }
      }
      if(['/api/submit','/api/designer-design','/api/designer-bind'].includes(req.url)) {
        const designer=body.designerThreadId ?? body.threadId;
        if(factoryRegistry?.reserved(designer)) throw Error('此 Designer 必须使用登记后的独立工厂入口');
        if(factoryIdentity?.owner && designer!==factoryIdentity.owner) throw Error('此工厂仅接受登记的 Designer');
      }
      if(page && pages.get(pageKey)!==page) return json({error:'页面已断开，请重新确认'},409);
      const result=await handle(body);
      if(page) page.approved=true;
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
          await ctl.flushDesignerDutySchedule(designerSender,baseUrl);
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
  const ctl = openController(db, runners.run, {concurrency:Infinity,candidateWorkspace: workspace,candidateExecutor,candidateTaskFiles,browserVerifier,lifecycle,
    loadReportEvidence:reportEvidence ? ()=>JSON.parse(readFileSync(reportEvidence,'utf8').replace(/^\uFEFF/,'')) : undefined,
    loadSkills:skillManifest ? ()=>loadProjectSkills(skillManifest) : undefined,applyStartupDefaults:true,designerTitles});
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
  const designerSender=bridgeUrl ? async payload=>{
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
  if(factoryIdentity.owner && ctl.list().some(run=>run.designerThreadId!==factoryIdentity.owner)) {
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
  const server = serveFactory(ctl, runners, {desktopAgentTools,designerSender,factoryIdentity,factoryRegistry,factoryPublicBase:publicUrl?.href,manageDag:true,limitSettings:executionLimitSettings,refreshDesignerNames,subscribeDesignerNames,
    pipeToken,chatDuty,requireDesignerGrant:true,
    candidateEnabled:Boolean(workspace),automaticCandidate:Boolean(candidateExecutor)});
  server.listen(pipe ? {path:factoryPipePath(pipe)} : {port,host:'127.0.0.1'}, () => {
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
