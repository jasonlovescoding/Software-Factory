import { createRequire } from 'node:module';
import { createFeatureLifecycle } from './feature-lifecycle.mjs';
import { createLocalRegression } from './local-regression.mjs';
import { loadProjectSkills } from './project-skills.mjs';
import { createStaticBrowserVerifier } from './static-browser.mjs';
import { createCandidateExecutor } from './candidate-execution.mjs';
import { candidateWorkspace } from './candidate.mjs';
import catalog from '../config/models.json' with { type: 'json' };
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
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

export function serveFactory(ctl, runners, { instance=process.env.FACTORY_INSTANCE ?? null, candidateEnabled=false, automaticCandidate=false, readOnly=false, feedbackDemo=false }={}) {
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
    if (req.method === 'GET') {
      const asset = assets.get(req.url.split('?')[0]);
      if (asset) return res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(readFileSync(new URL('../web/' + asset[0], import.meta.url)));
      if (req.url==='/src/task-artifacts.mjs') return res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(readFileSync(new URL('./task-artifacts.mjs',import.meta.url)));
      if (req.url === '/api/health') return json({status:'ok', pid:process.pid, port:req.socket.localPort, instance, candidateEnabled, automaticCandidate});
      if (req.url === '/api/runtime') return json({delivery:candidateEnabled?'candidate':'report',candidateEnabled,automaticCandidate,handoffEnabled:false,readOnly,feedbackDemo});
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
      ['/api/archive', body => ctl.archive(body.id, body.archived)],
      ['/api/candidate', body => ctl.registerCandidate(body.id, body.planRev, body.revision, body.evidence)],
      ['/api/audit', body => ctl.audit(body.id, body.planRev, body.accepted, body.note, body.revision)],
      ['/api/confirm-merge', body => ctl.confirmMerge(body.id, body.planRev, body.revision)],
      ['/api/prepare-merge', body => ctl.prepareMerge(body.id)],
      ['/api/defer-merge', body => ctl.deferMerge(body.id)],
      ['/api/resume', body => ctl.resume(body.id)],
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
  const ctl = openController(db, runners.run, {candidateWorkspace: workspace,candidateExecutor,browserVerifier,lifecycle,
    loadSkills:skillManifest ? ()=>loadProjectSkills(skillManifest) : undefined,applyStartupDefaults:true});
  const server = serveFactory(ctl, runners, {candidateEnabled: Boolean(workspace),automaticCandidate:Boolean(candidateExecutor)});
  server.listen(port, '127.0.0.1', () => {
    console.log('Software Factory  http://127.0.0.1:' + server.address().port);
    setInterval(() => {
      ctl.tick().catch(error => console.error('Controller:', error.message));
    }, 350);
  });
}
