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
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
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
    if (body.length > 125000) throw new Error('输入过长');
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

export function serveFactory(ctl, runners, { instance=process.env.FACTORY_INSTANCE ?? null, candidateEnabled=false, automaticCandidate=false, readOnly=false, feedbackDemo=false, desktopAgentTools, designerSender, designerBridgePreview }={}) {
  return createServer(async (req, res) => {
    const host = '127.0.0.1:' + req.socket.localPort;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'");
    function json(value, status = 200) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
    }
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
      return json({ error: '仅允许本机操作台访问' }, 403);
    }
    if (req.method==='POST' && req.url==='/api/agent-tools' && desktopAgentTools) {
      if (!desktopAgentTools.authorized(req.headers.authorization)) return json({error:'智能体工具未授权'},403);
      try {return json(await desktopAgentTools.invoke(await readJson(req)));}
      catch(error) {return json({error:error.message},400);}
    }
    if (req.method === 'GET') {
      const asset = assets.get(req.url.split('?')[0]);
      if (asset) return res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(readFileSync(new URL('../web/' + asset[0], import.meta.url)));
      if (req.url==='/src/task-artifacts.mjs') return res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(readFileSync(new URL('./task-artifacts.mjs',import.meta.url)));
      if (req.url === '/api/health') return json({status:'ok', pid:process.pid, port:req.socket.localPort, instance, candidateEnabled, automaticCandidate});
      if (req.url === '/api/runtime') return json({delivery:candidateEnabled?'candidate':'report',candidateEnabled,automaticCandidate,handoffEnabled:false,readOnly,feedbackDemo,designerSender:Boolean(designerSender),designerBridgePreview,build:ctl.buildStatus?.()});
      if (req.url === '/api/model-pricing') return json(await modelPricing());
      if (req.url === '/api/runs') return json(ctl.list());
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
        if(readOnly && (!designerBridgePreview || ctl.get(body.id).designerThreadId!==designerBridgePreview)) throw new Error('只读实例仅允许向专用测试会话交接');
        return json(await ctl.delegateInbox(body,designerSender));
      }
      catch(error) { return json({error:error.message},409); }
    }
    if(readOnly && !(feedbackDemo && req.method==='POST' && req.url==='/api/task-feedback')) {
      return json({error:'此工厂示例为只读快照'},req.method==='GET'?404:405);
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
      ['/api/model-catalog-refresh', async body => ctl.updateModelCatalog(body.provider,await runners.discoverModels(body.provider))],
      ['/api/probe', body => runners.probe(body.id, body.model)],
      ['/api/designer-amendment-authorize', body => ctl.authorizeDesignerAmendment(body.id)],
      ['/api/designer-amendment', body => ctl.submitDesignerAmendment(body.id,body)],
      ['/api/designer-bind', body => ctl.bindDesigner(body.id,body.threadId)],
      ['/api/archive', body => ctl.archive(body.id, body.archived)],
      ['/api/candidate', body => ctl.registerCandidate(body.id, body.planRev, body.revision, body.evidence)],
      ['/api/audit', body => ctl.audit(body.id, body.planRev, body.accepted, body.note, body.revision)],
      ['/api/confirm-merge', body => ctl.confirmMerge(body.id, body.planRev, body.revision)],
      ['/api/prepare-merge', body => ctl.prepareMerge(body.id)],
      ['/api/defer-merge', body => ctl.deferMerge(body.id)],
      ['/api/resume', body => ctl.resume(body.id)],
      ['/api/retry-task', body => ctl.retryTask(body)],
      ['/api/run-dispatch', body => ctl.applyDispatch(body.id, body, runners.list())],
      ['/api/dispatch', body => ctl.configureDispatch(body)],
      ['/api/connections', body => runners.configure(body.id, body)],
      ['/api/codex/status', () => codexLoginStatus()],
    ]);
    const handle = routes.get(req.url);
    if (req.method !== 'POST' || !handle) return json({ error: '入口不存在' }, 404);
    try { json(await handle(await readJson(req))); }
    catch (error) { json({ error: error.message }, 400); }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const db = resolve(process.env.FACTORY_DB || '.local/state.sqlite');
  const port = Number(process.env.FACTORY_PORT || 4191);
  mkdirSync(dirname(db), { recursive: true });
  const runners = createRunners();
  const workspace = candidateWorkspace(process.env.FACTORY_CANDIDATE_WORKSPACE);
  const profilePath=process.env.FACTORY_CANDIDATE_PROFILE;
  if (profilePath && !workspace) throw new Error('候选 profile 还需要指定独立工作区');
  const candidateExecutor=profilePath ? createCandidateExecutor(workspace,JSON.parse(readFileSync(profilePath,'utf8').replace(/^\uFEFF/,''))) : undefined;
  const browserPath=process.env.FACTORY_STATIC_BROWSER_PROFILE;
  let browserVerifier;
  if (browserPath) {
    if (!candidateExecutor || !process.env.FACTORY_CHROME || !process.env.FACTORY_PLAYWRIGHT) throw new Error('静态浏览器验收需要候选执行器、Chrome 和 Playwright');
    const {chromium}=createRequire(import.meta.url)(resolve(process.env.FACTORY_PLAYWRIGHT));
    const profile=JSON.parse(readFileSync(browserPath,'utf8').replace(/^\uFEFF/,''));
    browserVerifier=createStaticBrowserVerifier({chromium,chrome:resolve(process.env.FACTORY_CHROME),repo:workspace,profile,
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
  const ctl = openController(db, runners.run, {candidateWorkspace: workspace,candidateExecutor,browserVerifier,lifecycle,
    loadReportEvidence:reportEvidence ? ()=>JSON.parse(readFileSync(reportEvidence,'utf8').replace(/^\uFEFF/,'')) : undefined,
    loadSkills:skillManifest ? ()=>loadProjectSkills(skillManifest) : undefined,applyStartupDefaults:true,designerTitles:readDesignerTitles(process.env.FACTORY_DESIGNER_THREAD_INDEX)});
  ctl.syncDesignerNames();
  const desktopKeyPath=process.env.FACTORY_DESKTOP_AGENT_KEY_FILE;
  const desktopAgentTools=desktopKeyPath ? createDesktopAgentTools({
    secret:readFileSync(desktopKeyPath,'utf8').trim(),runners,tickets:()=>ctl.modelCatalog().tickets,
  }) : undefined;
  const bridge=process.env.FACTORY_DESIGNER_BRIDGE;
  const bridgeToken=process.env.FACTORY_DESIGNER_BRIDGE_TOKEN;
  const bridgeUrl=bridge ? new URL(bridge) : null;
  if(bridgeUrl && (bridgeUrl.protocol!=='http:' || bridgeUrl.hostname!=='127.0.0.1' || !bridgeToken)) {
    throw new Error('Designer 桥接需要本机 HTTP 地址和访问令牌');
  }
  const designerSender=bridgeUrl ? async payload=>{
    const response=await fetch(bridgeUrl,{method:'POST',headers:{'Authorization':'Bearer '+bridgeToken,'Content-Type':'application/json'},
      body:JSON.stringify(payload),signal:AbortSignal.timeout(45_000),redirect:'error'});
    if(!response.ok) throw new Error('桌面消息桥接返回 HTTP '+response.status);
    return response.json();
  } : undefined;
  void modelPricing();
  setInterval(()=>void modelPricing(),21_600_000).unref();
  const server = serveFactory(ctl, runners, {desktopAgentTools,designerSender,candidateEnabled: Boolean(workspace),automaticCandidate:Boolean(candidateExecutor)});
  server.listen(port, '127.0.0.1', () => {
    console.log('Software Factory  http://127.0.0.1:' + server.address().port);
    setInterval(() => {
      ctl.tick().catch(error => console.error('Controller:', error.message));
    }, 350);
  });
}
