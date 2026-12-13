import { createCandidateExecutor } from './candidate-execution.mjs';
import { candidateWorkspace } from './candidate.mjs';
import catalog from '../config/models.json' with { type: 'json' };
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openController, modelTickets } from './controller.mjs';
import { createRunners, codexLoginStatus } from './runners.mjs';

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

export function serveFactory(ctl, runners, { instance=process.env.FACTORY_INSTANCE ?? null, candidateEnabled=false, automaticCandidate=false }={}) {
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
      const asset = assets.get(req.url);
      if (asset) return res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(readFileSync(new URL('../web/' + asset[0], import.meta.url)));
      if (req.url === '/api/health') return json({status:'ok', pid:process.pid, port:req.socket.localPort, instance, candidateEnabled, automaticCandidate});
      if (req.url === '/api/runtime') return json({delivery:candidateEnabled?'candidate':'report',candidateEnabled,automaticCandidate,handoffEnabled:false});
      if (req.url === '/api/runs') return json(ctl.list());
      if (req.url === '/api/catalog') return json({...catalog,tickets:modelTickets});
      if (req.url === '/api/ladder') return json(ctl.ladder());
      if (req.url === '/api/dispatch') return json(ctl.settings());
      if (req.url === '/api/connections') return json(runners.list());
      const artifact = /^\/api\/artifact\/([a-f0-9-]+)\/(design\.md|[1-9][0-9]*\/(?:plan|orchestration)\.md)$/.exec(req.url);
      if (artifact) {
        try {
          const run = ctl.get(artifact[1]);
          const [revision, file] = artifact[2].split('/');
          const plan = run.plans.find(item => item.rev === Number(revision));
          const value = file === undefined ? run.design : file === 'plan.md' ? plan?.markdown : plan?.orchestration;
          if (!value) return json({ error: '产物不存在' }, 404);
          return res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': 'attachment; filename="' + (file ?? 'design.md') + '"',
          }).end(value);
        } catch { return json({ error: '产物不存在' }, 404); }
      }
    }
    const routes = new Map([
      ['/api/submit', body => ctl.submit(body, runners.list())],
      ['/api/ladder', body => ctl.reorder(body.order)],
      ['/api/probe', body => runners.probe(body.id, body.model)],
      ['/api/archive', body => ctl.archive(body.id, body.archived)],
      ['/api/candidate', body => ctl.registerCandidate(body.id, body.planRev, body.revision, body.evidence)],
      ['/api/audit', body => ctl.audit(body.id, body.planRev, body.accepted, body.note, body.revision)],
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
  const ctl = openController(db, runners.run, {candidateWorkspace: workspace,candidateExecutor,applyStartupDefaults:true});
  const server = serveFactory(ctl, runners, {candidateEnabled: Boolean(workspace),automaticCandidate:Boolean(candidateExecutor)});
  server.listen(port, '127.0.0.1', () => {
    console.log('Software Factory  http://127.0.0.1:' + server.address().port);
    setInterval(() => {
      ctl.tick().catch(error => console.error('Controller:', error.message));
    }, 350);
  });
}
