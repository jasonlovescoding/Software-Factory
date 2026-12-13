import startupDefaults from '../config/dispatch-defaults.json' with { type: 'json' };
import { deliveryLinks, failureReport, latestTaskReview, postMortemFilename, taskFeedbackRecord, taskWorkOrder } from './task-artifacts.mjs';
import { registerReferences, reviewReferences, readRegisteredImage } from './report-evidence.mjs';
import { mountProjectSkills } from './project-skills.mjs';
import { planLimits, plannerStructure } from './plan-contract.mjs';
import { captureCandidateBase, captureEvidenceBase, verifyCandidate, candidateHandoffReceipt } from './candidate.mjs';
import catalog from '../config/models.json' with { type: 'json' };
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

const ACTIVE = new Set(['planning', 'executing']);
const ROUTES = ['codex', 'deepseek', 'siliconflow', 'local'];
const recoverState = { acting: 'ready', reviewing: 'submitted' };

export function required(value, label, limit = 24000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(label + ' 缺失或超长');
  }
  return value.trim();
}

function bounded(value, fallback, max, min = 0) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new Error('预算超出允许范围');
  return value;
}

const phases = ['planner', 'actor', 'critic'];

export const modelTickets = catalog.models.flatMap(model => {
  const efforts = catalog.providers[model.provider].efforts;
  const variant = effort => ({...model, id:model.id+'-'+effort, effort, label:model.label+' · '+effort});
  if (efforts.length) return [...efforts].reverse().map(variant);
  return [{...model,effort:null},...(model.optionalEfforts ?? []).map(effort=>({...variant(effort),poolOnly:true}))];
});
const defaultTicket = {planner:'sol-medium', actor:'deepseek', critic:'sol-low'};

function configureRoleTickets(role, phase, order, connections = [], tickets=modelTickets) {
  const configuredModel = role.model || connections.find(item=>item.id===role.provider)?.model;
  const direct = tickets.find(ticket=>order.includes(ticket.id) && ticket.provider===role.provider && ticket.model===configuredModel && ticket.effort===role.effort);
  const fallbackModel = role.provider==='codex' ? catalog.models.find(model=>model.id==='sol') : catalog.models.find(model=>model.provider===role.provider);
  const fallback = modelTickets.find(ticket=>ticket.model===fallbackModel?.model && ticket.provider===role.provider && ticket.effort===role.effort);
  const ticket = role.ticket ?? direct?.id ?? fallback?.id ?? defaultTicket[phase];
  const ceiling = role.ceiling ?? ticket;
  if (!order.includes(ticket) || !order.includes(ceiling) || order.indexOf(ticket)<order.indexOf(ceiling)) {
    throw new Error('默认模型必须位于角色最高档位或以下');
  }
  return {...role,ticket,ceiling};
}

function dispatchPolicy(input = {}, available=modelTickets) {
  const roles = Object.fromEntries(phases.map(phase => {
    const role = input.roles?.[phase] ?? {};
    const provider = role.provider ?? (phase === 'actor' ? 'deepseek' : 'codex');
    if (!ROUTES.includes(provider)) throw new Error('未知模型路由');
    const model = role.model?.trim() || '';
    if (model && !/^[a-zA-Z0-9./:_-]{1,120}$/.test(model)) throw new Error('模型 ID 格式错误');
    const levels = catalog.providers[provider].efforts;
    const optionalEfforts=catalog.models.find(item=>item.provider===provider && item.model===model)?.optionalEfforts ?? [];
    const defaultEffort = phase === 'planner' ? 'medium' : 'low';
    const effort = role.effort || (levels.length ? (levels.includes(defaultEffort) ? defaultEffort : levels[0]) : null);
    if (effort && !levels.includes(effort) && !optionalEfforts.includes(effort) &&
        !available.some(item=>item.provider===provider && item.model===model && item.effort===effort)) throw new Error('未知推理强度');
    const protection={
      seconds:bounded(role.protection?.seconds,0,3600),
      rounds:bounded(role.protection?.rounds,0,100),
      tokens:bounded(role.protection?.tokens,0,100_000_000),
    };
    return [phase, { provider, model, effort, ticket:role.ticket, ceiling:role.ceiling, protection,
      maxCalls: bounded(role.maxCalls, phase === 'planner' ? 2 : 8, 40, 1) }];
  }));
  return {
    roles,
    maxCalls: bounded(input.maxCalls, 10, 40, 1),
    taskCalls: bounded(input.taskCalls, 4, 40, 1),
    taskTokenBudget: bounded(input.taskTokenBudget, 0, 100_000_000),
    maxRedoes: bounded(input.maxRedoes, 1, Number.MAX_SAFE_INTEGER),
  };
}

function parsePlan(result, rev, run) {
  if (!result || !Object.hasOwn(result,'tasks')) throw new Error('缺少顶层 tasks');
  if (!Array.isArray(result.tasks)) throw new Error('顶层 tasks 必须是数组');
  if (!result.tasks.length) throw new Error('顶层 tasks 是空数组');
  if (result.tasks.length>planLimits.tasks) throw new Error('顶层 tasks 有 '+result.tasks.length+' 项，上限 '+planLimits.tasks+' 项');
  const markdown = required(result.plan, 'plan.md',planLimits.plan);
  const tasks = new Map();
  for (const [index,item] of result.tasks.entries()) {
    const label='任务 '+(index+1)+' ';
    if (!item || typeof item!=='object' || Array.isArray(item)) throw new Error(label+'必须是对象');
    const id = required(item.id, label+'ID', planLimits.id);
    if (!/^[a-z0-9-]+$/.test(id) || tasks.has(id) || id === 'audit') throw new Error(label+'ID 非法、重复或保留给 Audit');
    const deps = item.deps === undefined ? [] : item.deps;
    if (!Array.isArray(deps) || deps.some(dep => typeof dep !== 'string') || new Set(deps).size !== deps.length) {
      throw new Error('任务依赖格式错误');
    }
    const title = required(item.title, label+'名称', planLimits.title);
    const instruction = required(item.instruction, label+'工单', planLimits.instruction);
    const criteria = required(item.criteria, label+'验收标准', planLimits.criteria);
    const routing = {};
    for (const phase of ['actor','critic']) {
      const choice = item.routing?.[phase];
      if (typeof choice?.ticket !== 'string' || !choice.ticket.trim() || choice.ticket.length>80 ||
          typeof choice.reason !== 'string' || !choice.reason.trim() || choice.reason.length>500) continue;
      routing[phase] = {ticket:choice.ticket.trim(),reason:choice.reason.trim()};
    }
    const output=item.output ?? (run.candidateExecution ? 'candidate' : 'report');
    if (!['candidate','report','both'].includes(output) || (output!=='report' && !run.candidateExecution)) throw new Error('任务交付类型与 Feature 能力不匹配');
    const mountedSkills=mountProjectSkills(run.projectSkills ?? [],item.skills);
    tasks.set(id, { id, title, instruction, criteria, deps, output, mountedSkills, routing:Object.keys(routing).length ? routing : undefined, state: 'ready', redoes: 0, attempts: [] });
  }
  const path = new Set(), visited = new Set();
  function visit(id) {
    if (path.has(id)) throw new Error('DAG 有环');
    if (visited.has(id)) return;
    if (!tasks.has(id)) throw new Error('DAG 引用了不存在的任务');
    path.add(id);
    for (const dep of tasks.get(id).deps) visit(dep);
    path.delete(id);
    visited.add(id);
  }
  for (const id of tasks.keys()) visit(id);
  const graph = [...tasks.values()];
  const consumed = new Set(graph.flatMap(task => task.deps));
  const auditDeps = graph.filter(task => !consumed.has(task.id)).map(task => task.id);
  if (run.candidateExecution && graph.every(task=>task.output==='report')) throw new Error('代码 Feature 至少需要一项候选交付');
  for(const task of graph) task.workOrder=taskWorkOrder(run,{rev},task);
  const spec = graph.map(({id, title, instruction, criteria, deps, routing, output}) => ({id, title, instruction, criteria, deps, routing, output}));
  spec.push({ id: 'audit', title: '人工终验', deps: auditDeps, output: 'audit' });
  const orchestration = '# Orchestration\n\n' + spec.map(item =>
    '- ' + (item.output==='audit' ? item.id : '[task-'+item.id+'.md](task-'+item.id+'.md)') +
    ' · ' + item.title + ' · 依赖 ' + (item.deps.join(', ') || '无')
  ).join('\n') + '\n\n```json\n' + JSON.stringify({ schemaVersion: 1, tasks: spec }, null, 2) + '\n```\n';
  return { rev, markdown, orchestration, tasks: graph, auditDeps };
}

function event(run, message) {
  run.events.push({ at: new Date().toISOString(), message });
}

export function openController(filename, runner, { concurrency = 2, candidateWorkspace, candidateExecutor, browserVerifier, lifecycle, loadSkills, applyStartupDefaults = false } = {}) {
  // One Controller process owns the database. All in-flight operations are report-only.
  if (browserVerifier && !candidateExecutor) throw new Error('浏览器验收需要自动候选执行器');
  if (candidateExecutor && candidateExecutor.workspace!==candidateWorkspace) throw new Error('候选执行器与实例工作区不匹配');
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS dispatch_settings (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS discovered_models (provider TEXT PRIMARY KEY, body TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS effort_probes (provider TEXT NOT NULL, model TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(provider,model))');
  const settings = () => dispatchPolicy(JSON.parse(db.prepare('SELECT body FROM dispatch_settings WHERE id=1').get()?.body ?? '{}'),tickets());
  const readDiscovered=db.prepare('SELECT body FROM discovered_models');
  const readProbes=db.prepare('SELECT body FROM effort_probes');
  const tickets=()=>{
    const known=[...modelTickets,...readDiscovered.all().flatMap(row=>JSON.parse(row.body))];
    const observed=readProbes.all().flatMap(row=>JSON.parse(row.body).ticket ?? []);
    return [...known,...observed.filter(probe=>known.some(ticket=>ticket.provider===probe.provider && ticket.model===probe.model) &&
      !known.some(ticket=>ticket.provider===probe.provider && ticket.model===probe.model && ticket.effort===probe.effort))];
  };
  const pendingEffortProbes=new Map();
  const allTicketIds=()=>tickets().map(ticket=>ticket.id);
  const defaultOrder = modelTickets.filter(ticket=>!ticket.poolOnly).map(ticket => ticket.id);
  const ladder = () => {
    const available=allTicketIds();
    const saved = JSON.parse(db.prepare('SELECT body FROM dispatch_settings WHERE id=2').get()?.body ?? '[]');
    if(!Array.isArray(saved)) return [...new Set(saved.selected)].filter(id=>available.includes(id));
    return [...new Set([...saved.flatMap(id=>available.includes(id)?[id]:available.filter(ticket=>ticket.startsWith(id+'-'))),...defaultOrder])];
  };
  const saveLadder=order=>db.prepare('INSERT OR REPLACE INTO dispatch_settings VALUES (2, ?)').run(JSON.stringify({selected:order}));
  if (applyStartupDefaults && db.prepare('SELECT body FROM dispatch_settings WHERE id=3').get()?.body!==startupDefaults.id) {
    const policy=settings();
    for (const [phase,role] of Object.entries(startupDefaults.roles)) {
      const ticket=modelTickets.find(item=>item.id===role.ticket);
      policy.roles[phase]={...role,provider:ticket.provider,model:ticket.model,effort:ticket.effort};
    }
    const saveSetting=db.prepare('INSERT OR REPLACE INTO dispatch_settings VALUES (?, ?)');
    db.exec('BEGIN IMMEDIATE');
    try {
      const order=ladder();
      if (Object.values(startupDefaults.roles).some(role=>order.indexOf(role.ticket)<order.indexOf(role.ceiling))) {
        saveLadder([...new Set([...defaultOrder,...order])]);
      }
      saveSetting.run(1,JSON.stringify(dispatchPolicy(policy,tickets())));
      saveSetting.run(3,startupDefaults.id);
      db.exec('COMMIT');
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function dispatchSnapshot(providers) {
    const policy=settings();
    const order=ladder();
    const registry=tickets();
    for (const phase of phases) {
      const role=policy.roles[phase];
      role.model ||= providers.find(item=>item.id===role.provider)?.model ?? '';
      if (!providers.length) continue;
      const effective=configureRoleTickets(role,phase,order,providers,registry);
      const ticket=registry.find(item=>item.id===effective.ticket);
      policy.roles[phase]={...effective,provider:ticket.provider,model:ticket.model,effort:ticket.effort};
    }
    return {
      policy,
      routes:Object.fromEntries(phases.map(phase=>[phase,policy.roles[phase].provider])),
      ticketOrder:providers.length ? order.map(id=>registry.find(ticket=>ticket.id===id)) : undefined,
      maxCalls:policy.maxCalls,
      maxRedoes:policy.maxRedoes,
    };
  }
  const dispatchHash=snapshot=>createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  const activeDispatch=({policy,routes,ticketOrder,maxCalls,maxRedoes})=>({policy,routes,ticketOrder,maxCalls,maxRedoes});

  const select = db.prepare('SELECT body FROM runs WHERE id = ?');
  const all = db.prepare('SELECT body FROM runs ORDER BY rowid DESC');
  const upsert = db.prepare('INSERT INTO runs VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body');
  const list = () => all.all().map(row => JSON.parse(row.body));
  const save = run => upsert.run(run.id, JSON.stringify(run));
  const get = id => {
    const row = select.get(id);
    if (!row) throw new Error('没有该运行');
    return JSON.parse(row.body);
  };

  for (const run of list().filter(run => ACTIVE.has(run.state) || run.steering?.status==='pending')) {
    if (run.plannerInFlight) {
      run.plannerInFlight = null;
      event(run, '恢复：重新排队未完成的规划请求');
    }
    for (const task of run.plans.at(-1)?.tasks ?? []) {
      if (!recoverState[task.state]) continue;
      task.attempts.at(-1).status = 'interrupted';
      task.state = recoverState[task.state];
      event(run, '恢复：' + task.id + ' 重新排队');
    }
    save(run);
  }
  for(const run of list().filter(run=>run.state==='integration_conflict')) {
    const repair=run.closeout?.repair;
    if(!recoverState[repair?.state]) continue;
    repair.attempts.at(-1).status='interrupted';
    if(repair.state==='acting' && repair.artifact && repair.artifact.revision!==repair.integrated?.repairRevision) {
      run.state='merge_blocked';
      run.notice='集成检查中断，可对已有修复重新验证';
    } else repair.state=recoverState[repair.state];
    save(run);
  }

  function roleChoices(run, phase) {
    if (!run.ticketOrder) return [];
    const role = run.policy.roles[phase];
    return run.ticketOrder.slice(run.ticketOrder.findIndex(ticket=>ticket.id===role.ceiling));
  }

  function nextEscalation(run, phase, task, attempt, failure) {
    if (task.escalations?.[phase] || !attempt?.ticket || limitScope(run,phase,task)) return null;
    const allowed=roleChoices(run,phase);
    const index=allowed.findIndex(ticket=>ticket.id===attempt.ticket);
    const next=index>0 ? allowed.slice(0,index).reverse().find(ticket=>runner.available(ticket.provider)) : undefined;
    if (!next) return null;
    const escalation={from:attempt.ticket,to:next.id,kind:failure.kind,criterion:failure.criterion,
      reason:failure.reason,dispatchRev:run.dispatchRev ?? 1};
    (task.escalations ??= {})[phase]=escalation;
    event(run,task.id+' · '+phase+' 提档 '+escalation.from+' → '+escalation.to+' · '+escalation.criterion);
    return escalation;
  }

  function reviewFailure(value, reason) {
    if (!['actor_capability','review_capability','evidence_missing','instruction_unclear','other'].includes(value?.kind)) return undefined;
    const criterion=typeof value.criterion==='string'?value.criterion.trim():'';
    return criterion && criterion.length<=250 ? {kind:value.kind,criterion,reason} : undefined;
  }

  function claim(run, phase, task) {
    const role=run.policy?.roles[phase];
    const allowed=roleChoices(run,phase);
    const override=task?.routing?.[phase];
    const candidate=typeof override?.reason==='string' && override.reason.trim() && allowed.find(ticket=>ticket.id===override.ticket && ticket.id!==role.ticket && runner.available(ticket.provider));
    const escalation=task?.escalations?.[phase];
    const raised=allowed.find(ticket=>ticket.id===escalation?.to && runner.available(ticket.provider));
    const profile=raised || candidate || allowed.find(ticket=>ticket.id===role.ticket) || role;
    const routingReason=raised ? '失败后提档 · '+escalation.reason : candidate ? '工单覆盖 · ' + override.reason.trim().slice(0,500) : override && override.ticket!==role?.ticket ? '工单覆盖未采用（超出角色上限或连接未配置），使用本 Feature 默认' : run.dispatchRev>1 ? '本 Feature 调度默认' : '全局默认';
    const provider=run.mode==='fixed' ? 'fixed' : profile?.provider ?? run.routes[phase];
    if (!runner.available(provider)) {
      run.resumeState = run.state;
      run.state = 'waiting';
      run.notice = '等待 ' + provider + ' 配置';
      event(run, run.notice);
      save(run);
      return null;
    }
    const scope = limitScope(run, phase, task);
    if (scope) {
      run.dispatchHold = run.state;
      run.state = 'needs_design';
      run.notice = scope + ' 已到调用上限，可调整本 Feature 调度后继续';
      event(run, run.notice);
      save(run);
      return null;
    }
    const protection=run.policy?.roles?.[phase]?.protection;
    const attempt = { id: randomUUID(), startedAt:new Date().toISOString(), protection, phase, provider, model:profile?.model, effort:profile?.effort, ticket:profile?.id, routingReason, dispatchRev:run.dispatchRev ?? 1, status: 'running' };
    run.calls++;
    if (phase === 'planner') {
      run.plannerInFlight = attempt.id;
      run.plannerAttempts.push(attempt);
    } else {
      task.attempts.push(attempt);
      task.state = phase === 'actor' ? 'acting' : 'reviewing';
      if(phase==='actor' && run.steering?.taskId===task.id && run.steering.status==='repair') run.steering.status='repairing';
    }
    save(run);
    return { id: run.id, phase, provider, profile, attempt: attempt.id, taskId: task?.id, planRev: run.plans.at(-1)?.rev ?? 0, protection };
  }

  function limitScope(run, phase, task, additional = 1, sharedAdditional = additional) {
    const attempts = phase==='planner' ? run.plannerAttempts :
      [...run.plans.flatMap(plan=>plan.tasks.flatMap(item=>item.attempts)),...(run.closeout?.repair?.attempts ?? [])].filter(item=>item.phase===phase);
    const count = items => items.reduce((sum,item)=>sum+1+(item.delegation?.calls ?? 0),0);
    if (run.calls+sharedAdditional>run.maxCalls) return 'Feature';
    if (count(attempts)+additional>(run.policy?.roles[phase].maxCalls ?? Infinity)) return phase;
    if (task && count(task.attempts)+sharedAdditional>(run.policy?.taskCalls ?? Infinity)) return '任务 ' + task.id;
    return '';
  }

  async function delegate(job, context, request, initialUsage, initialRequest) {
    const run=get(job.id);
    job.signal?.throwIfAborted();
    if (!ACTIVE.has(run.state) && run.state!=='steering_pending') throw new Error('当前版本已暂停，取消子任务');
    const task=run.plans.at(-1)?.tasks.find(item=>item.id===job.taskId);
    const attempt=(task?.attempts ?? run.plannerAttempts).at(-1);
    if (attempt?.id!==job.attempt) throw new Error('当前会话已失效');
    const profile=roleChoices(run,job.phase).find(ticket=>ticket.id===request.ticket && runner.available(ticket.provider));
    const scope=limitScope(run,job.phase,task,2);
    const instruction=typeof request.instruction==='string'?request.instruction.trim():'';
    const reason=typeof request.reason==='string'?request.reason.trim():'';
    const denied=!profile ? '模型超过上限或连接未配置' : scope ? scope+' 剩余调用不足' :
      !instruction || instruction.length>1500 || !reason || reason.length>500 ? '子任务说明无效' : '';
    const trace={ticket:typeof request.ticket==='string'?request.ticket.slice(0,80):'',reason:reason.slice(0,500),dispatchRev:run.dispatchRev ?? 1,calls:0,status:'denied',error:denied};
    attempt.delegation=trace;
    attempt.primaryOutcome='finished';
    if (initialUsage) attempt.usage=initialUsage;
    if (initialRequest) attempt.request=initialRequest;
    if (denied) {
      save(run);
      if (limitScope(run,job.phase,task)) throw new Error(denied);
      run.calls++; trace.calls++; trace.continuationStarted=true; save(run);
      return runProtected(job,{...context,choices:[],delegatedEvidence:{error:denied}});
    }
    run.calls+=2; trace.calls=2; trace.status='running';
    trace.model=profile.model; trace.effort=profile.effort; trace.provider=profile.provider; trace.helperStarted=true; trace.continuationStarted=false;
    save(run);
    let evidence;
    try {
      const result=await runProtected(job,{...context,modelProfile:profile,choices:[],mountedSkills:undefined,helperInstruction:instruction},profile.provider);
      trace.usage=result.usage;
      trace.request=result.request;
      evidence={report:required(result.report,'子任务报告',5000)};
      trace.status='finished';
    } catch(error) {
      job.signal?.throwIfAborted();
      evidence={error:error.message};
      trace.usage ??= error.usage;
      trace.request ??= error.request;
      if (error.diagnostic) trace.diagnostic=error.diagnostic;
      trace.error=error.message; trace.status='error';
    }
    job.signal?.throwIfAborted();
    const latest=get(job.id);
    const latestTask=latest.plans.at(-1)?.tasks.find(item=>item.id===job.taskId);
    const parent=(latestTask?.attempts ?? latest.plannerAttempts).at(-1);
    if (parent?.id!==job.attempt) throw new Error('当前会话已失效');
    if (!ACTIVE.has(latest.state) && latest.state!=='steering_pending') {
      latest.calls--; trace.calls--; parent.delegation=trace; save(latest);
      throw new Error('当前版本已暂停，取消后续调用');
    }
    trace.continuationStarted=true;
    parent.delegation=trace; save(latest);
    job.signal?.throwIfAborted();
    return runProtected(job,{...context,choices:[],delegatedEvidence:evidence});
  }

  function reviewedCandidate(run,plan,task) {
    const artifact=task?.candidateArtifact;
    if (!artifact || artifact.runId!==run.id || artifact.designRev!==run.designRev ||
        artifact.planRev!==plan.rev || artifact.taskId!==task.id ||
        !task.attempts.some(attempt=>attempt.id===artifact.attemptId && attempt.phase==='actor' &&
          attempt.status==='finished' && attempt.provider!== 'operator' && attempt.revision===artifact.revision)) {
      throw new Error('找不到当前工单的工厂 Actor 执行回执');
    }
    return artifact;
  }

  function protectionFailure(kind, limit, metrics={}) {
    const label=kind==='time' ? '时间限制 '+limit+' 秒' : '轮次限制 '+limit+' 轮';
    const diagnostic={code:'execution-protection-'+kind,message:'达到'+label};
    return Object.assign(new Error(diagnostic.message),metrics,{diagnostic});
  }

  function roleProtectionNotice(phase,message) {
    return ({
      actor:'Actor 未能交付可验收产物',
      critic:'Critic 未完成独立评审，已有产物留给 Planner 裁决',
      planner:'Planner 未完成规划，等待 Designer 裁决',
    })[phase]+' · '+message;
  }

  function runProtected(job, context, provider=job.provider) {
    if (!job.protection?.seconds) return runner(job.phase,context,provider,{signal:job.signal});
    return runTimed(job,context,provider,job.protection.seconds);
  }

  async function runTimed(job, context, provider, seconds) {
    const remaining=seconds ? seconds*1000-(performance.now()-job.executionStarted) : null;
    if (remaining!==null && remaining<=0) throw protectionFailure('time',seconds);
    const deadline=remaining===null ? undefined : AbortSignal.timeout(Math.ceil(remaining));
    const signal=deadline ? AbortSignal.any([job.signal,deadline]) : job.signal;
    try {
      const result=await runner(job.phase,context,provider,{signal});
      if (deadline?.aborted && !(job.phase==='actor' && result?.report && !result.delegate)) {
        throw protectionFailure('time',seconds,result);
      }
      return deadline?.aborted ? {...result,protectionReached:{kind:'time',limit:seconds}} : result;
    } catch(error) {
      if (deadline?.aborted && !job.signal.aborted) throw protectionFailure('time',seconds,{usage:error.usage,request:error.request});
      throw error;
    }
  }

  async function execute(job) {
    const start = get(job.id);
    const plan = start.plans.at(-1);
    const task = plan?.tasks.find(item => item.id === job.taskId);
    const receipt=job.phase==='critic' ? candidateHandoffReceipt(start,plan,task) : undefined;
    const context = {
      candidate:receipt ? {revision:receipt.revision,handoffReceipt:receipt} : undefined,
      modelProfile: job.profile, choices:roleChoices(start,job.phase).filter(ticket=>runner.available(ticket.provider)).map(({id,label})=>({id,label})), title: start.title, design: start.design, evidence: start.evidence, planRev: job.planRev,
      routingOptions:job.phase==='planner' ? Object.fromEntries(['actor','critic'].map(phase=>[phase,roleChoices(start,phase)
        .filter(ticket=>runner.available(ticket.provider)).map(({id,label})=>({id,label}))])) : undefined,
      task, actorProtection:job.phase==='critic' ? task?.attempts.findLast(item=>item.phase==='actor' && item.status==='finished')?.protectionReached : undefined,
      workOrder:task?.workOrder, reviewArtifact:job.phase==='actor' && task ? latestTaskReview(task) : undefined,
      userFeedback:task?.userFeedback?.filter(item=>(job.phase==='critic' && item.action==='comment' && !item.deliveredTo) ||
        (job.phase==='actor' && item.action==='modification' && item.id===start.steering?.id)).slice(-8)
        .map(({id,action,note,evidence,version,revision})=>({id,action,note,evidence,version,revision})),
      modificationBase:job.phase==='actor' && start.steering?.taskId===task?.id && start.steering?.status==='repairing' ?
        task.attempts.find(item=>item.id===start.steering.attemptId)?.report?.slice(0,4000) : undefined,
      steering:job.phase==='planner' ? runSteering(start) : undefined,
      skillCatalog:job.phase==='planner' ? start.projectSkills?.map(({id,summary,byRole})=>({id,summary,roles:Object.keys(byRole)})) : undefined,
      mountedSkills:task?.mountedSkills?.[job.phase],
      evidenceRevision:task ? start.evidenceBase?.baseline : undefined,
      upstream: task?.deps.map(id => {
        const upstream = plan.tasks.find(item => item.id === id);
        return { id, report: upstream.report, revision:upstream.candidateArtifact?.revision };
      }),
      failures: job.phase === 'planner' ? plan?.tasks.filter(item => item.deliveryFailure || item.postMortem)
        .map(item => ({
          id:item.id,artifact:postMortemFilename(item.id),planRev:plan.rev,designRev:start.designRev,postMortem:failureReport(item,start.id,{compact:true}),
          references:reviewReferences(item).map(ref=>({...ref,...(ref.kind==='image' ? {
            url:'/api/evidence/'+start.id+'/'+ref.source+'/'+ref.sha256,
          } : {})})),
        })) : undefined,
    };
    if(context.failures) context.loadImage=ref=>readImage(start,ref);
    if (task && start.lifecycle) {
      delete context.design;
      delete context.evidence;
      context.choices=[];
    }
    let output, error, delegated=false, checkout;
    let taskExecutor=candidateExecutor;
    try {
      if (start.lifecycle && lifecycle?.fingerprint!==start.lifecycle) throw new Error('原 Feature 生命周期配置未启用');
      if (start.candidateExecution) {
        if (!candidateExecutor || start.candidateExecution!==candidateExecutor.fingerprint || start.browserProfile!==browserVerifier?.fingerprint) throw new Error('原候选执行 profile 未启用');
        context.choices=[];
        if(job.phase==='planner') {
          context.candidate={mode:'automatic',files:candidateExecutor.files};
        } else if(task.output!=='report' && job.phase==='actor') {
          if (start.lifecycle) {
            if(task.reopenCheckout && task.checkout &&
                ![task.checkout.baseline,task.candidateArtifact?.revision].includes(start.candidateHead)) {
              (task.previousCheckouts ??= []).push(task.checkout);
              (task.previousCandidates ??= []).push(...(task.candidateArtifact ? [task.candidateArtifact] : []));
              delete task.checkout;
              delete task.candidateArtifact;
            }
            delete task.reopenCheckout;
            task.checkout=lifecycle.taskCheckout(start,plan,task);
            save(start);
            taskExecutor=candidateExecutor.inWorkspace(task.checkout.path);
          }
          const head=task.checkout ? (task.candidateArtifact?.revision ?? task.checkout.baseline) : start.candidateHead;
          checkout=taskExecutor.input(task.checkout ?? start.candidateBase,head);
          context.candidate={editable:checkout.editable,head:checkout.head,editMode:taskExecutor.editMode};
        } else if(task.output!=='report') {
          const artifact=reviewedCandidate(start,plan,task);
          if(task.checkout) taskExecutor=candidateExecutor.inWorkspace(task.checkout.path);
          const browser=await browserVerifier?.verify(artifact,job.attempt,job.signal);
          job.signal?.throwIfAborted();
          context.candidate={artifact:{...taskExecutor.evidence(task.checkout ?? start.candidateBase,artifact),browser}};
          if (browser) {
            const live=get(job.id);
            if (!['executing','steering_pending'].includes(live.state) || live.plans.at(-1)?.rev!==job.planRev) throw new Error('浏览器取证后该派工已失效');
            const current=live.plans.at(-1).tasks.find(item=>item.id===job.taskId)?.attempts.at(-1);
            if(current?.id!==job.attempt) throw new Error('浏览器证据对应的派工已变化');
            current.browser=browser;
            save(live);
          }
        }
      }
      const limits=job.protection ?? {};
      job.executionStarted=performance.now();
      output = await runProtected(job,{...context,executionProtection:limits});
      job.signal?.throwIfAborted();
      let rounds=output.request?.turnsCompleted ?? 0;
      if (limits.rounds && rounds>=limits.rounds && output.delegate) throw protectionFailure('rounds',limits.rounds,output);
      if (task && start.lifecycle && output?.delegate) throw new Error('受控工单只允许提交本工单产物或独立评审');
      if (output.delegate && start.ticketOrder && !start.candidateExecution) {
        delegated=true;
        output = await delegate(job,{...context,executionProtection:limits},output.delegate,output.usage,output.request);
        rounds+=output.request?.turnsCompleted ?? 0;
      }
      if (limits.rounds && rounds>=limits.rounds) {
        if (job.phase!=='actor' || !output.report || output.delegate) throw protectionFailure('rounds',limits.rounds,output);
        output.protectionReached ??= {kind:'rounds',limit:limits.rounds};
      }
    }
    catch (failure) { error = failure; }

    if(job.signal?.aborted) return;
    const run = get(job.id);
    const current = run.plans.at(-1);
    const currentTask = current?.tasks.find(item => item.id === job.taskId);
    const attempt = job.taskId ? currentTask?.attempts.at(-1) : run.plannerAttempts.at(-1);
    if (attempt?.id !== job.attempt || (current?.rev ?? 0) !== job.planRev) return;
    attempt.finishedAt=new Date().toISOString();
    if (output?.protectionReached) attempt.protectionReached=output.protectionReached;
    const usage = error ? error.usage : output?.usage;
    const request=(error ?? output)?.request;
    if (delegated && attempt.delegation?.continuationStarted) {
      if (usage) attempt.delegation.continuationUsage=usage;
      if (request) attempt.delegation.continuationRequest=request;
    } else if (!delegated) {
      if (usage) attempt.usage=usage;
      if (request) attempt.request=request;
    }
    if (['done', 'superseded'].includes(run.state)) {
      attempt.status = error ? 'error' : 'finished';
      if (error) attempt.error = error.message;
      save(run);
      return;
    }
    if (job.phase === 'planner') run.plannerInFlight = null;
    try {
      if (error) throw error;
      if (job.phase!=='actor' && output?.edits!==undefined) throw new Error('只有 Actor 可提交代码编辑');
      if (job.phase === 'planner') {
        if (output && Object.hasOwn(output,'needsDesign')) {
          run.state = 'needs_design';
          run.notice = required(output.needsDesign, '设计变更请求', planLimits.needsDesign);
          if(run.steering?.status==='planning') run.steering.status='design';
        } else {
          run.plans.push(parsePlan(output, job.planRev + 1,run));
          run.state = 'executing';
          if(run.steering?.status==='planning') run.steering.status='replanned';
          run.notice = '';
          event(run, '激活计划 rev ' + (job.planRev + 1));
        }
      } else if (job.phase === 'actor') {
        const report=required(output.report,'任务报告');
        attempt.report=report;
        attempt.deliveryLinks=deliveryLinks(output.deliverables);
        if (checkout) {
          const result=taskExecutor.apply(checkout,output.edits,currentTask.id);
          const artifact={...result,runId:run.id,designRev:run.designRev,planRev:current.rev,taskId:currentTask.id,attemptId:attempt.id};
          currentTask.candidateArtifact=artifact;
          currentTask.revision=attempt.revision=artifact.revision;
          if (!run.lifecycle) run.candidateHead=artifact.revision;
        } else if (output.edits!==undefined) {
          throw new Error('当前工单不允许代码编辑');
          event(run,currentTask.id+' · Actor 候选 '+artifact.revision.slice(0,12)+' 已通过预登记检查');
        }
        captureReferences(run,current,currentTask,attempt,output.references,currentTask.candidateArtifact?.revision);
        currentTask.report=attempt.report=report;
        currentTask.state='submitted';
        if (attempt.protectionReached) event(run,currentTask.id+' · Actor 达到'+(attempt.protectionReached.kind==='time'?'时间':'轮次')+'限制，当前产物已交 Critic');
      } else {
        const reason=required(output.reason,'审查意见',4000);
        captureReferences(run,current,currentTask,attempt,output.references,context.candidate?.artifact?.revision);
        const failure=reviewFailure(output.failure,reason);
        if (typeof output.accepted!=='boolean' && !(output.accepted===null && failure?.kind==='review_capability')) {
          throw new Error('独立评审必须给出明确结论，或按协议说明无法判断的能力缺口');
        }
        for(const note of currentTask.userFeedback ?? []) {
          if(context.userFeedback?.some(item=>item.id===note.id)) note.deliveredTo=attempt.id;
        }
        attempt.reason=reason;
        attempt.accepted=output.accepted;
        attempt.failure=failure;
        currentTask.feedback=reason;
        if (output.accepted===true) {
          if (run.candidateExecution && currentTask.output!=='report' && reviewedCandidate(run,current,currentTask).revision!==context.candidate?.artifact?.revision) {
            throw new Error('独立评审对应的候选已变化');
          }
          if (context.candidate?.artifact) {
            attempt.reviewedRevision=context.candidate.artifact.revision;
            const held=run.steering?.status==='pending' && run.steering.affected?.includes(currentTask.id);
            if (run.lifecycle && !held) {
              if (lifecycle?.fingerprint!==run.lifecycle) throw new Error('原 Feature 生命周期配置未启用');
              run.candidateHead=lifecycle.integrate({...run.candidateBase,baseline:run.candidateHead},attempt.reviewedRevision);
            }
            if(!held) run.acceptedCandidateHead=attempt.reviewedRevision;
          }
          currentTask.state='accepted';
          if(run.steering?.taskId===currentTask.id && run.steering.status==='repairing') run.steering.status='resolved';
        }
        else if (output.accepted===null) {
          if (nextEscalation(run,'critic',currentTask,attempt,failure)) currentTask.state='submitted';
          else throw new Error('独立评审无法判断，当前没有可用的更高档位：'+reason);
        } else {
          const previous=currentTask.attempts.slice(0,-1).findLast(item=>item.phase==='critic' && item.status==='finished' && item.accepted===false);
          const actors=currentTask.attempts.filter(item=>item.phase==='actor' && item.status==='finished').slice(-2);
          const repeated=failure?.kind==='actor_capability' && previous?.failure?.kind===failure.kind &&
            previous.failure.criterion===failure.criterion && actors.length===2 && actors[0].ticket===actors[1].ticket &&
            currentTask.attempts.indexOf(actors[0])<currentTask.attempts.indexOf(previous) &&
            currentTask.attempts.indexOf(previous)<currentTask.attempts.indexOf(actors[1]);
          const raised=repeated && !limitScope(run,'critic',currentTask) && !limitScope(run,'actor',currentTask,1,2) &&
            nextEscalation(run,'actor',currentTask,actors[1],failure);
          if (raised || (failure?.kind!=='instruction_unclear' && currentTask.redoes < run.maxRedoes)) {
            currentTask.redoes++;
            currentTask.state='ready';
            event(run,currentTask.id+' · 返工 '+currentTask.redoes);
          } else {
            currentTask.state = 'failed';
            currentTask.deliveryFailure={stage:'Critic 评审',reason};
            if(run.steering?.taskId===currentTask.id && run.steering.status==='repairing') run.steering.status='blocked';
            event(run, currentTask.id + ' · 已生成 '+postMortemFilename(currentTask.id));
          }
        }
      }
      attempt.status = 'finished';
    } catch (failure) {
      attempt.status = 'error';
      attempt.error = failure.message;
      if (failure.diagnostic) attempt.diagnostic = failure.diagnostic;
      if (failure.diagnostic?.code.startsWith('execution-protection-')) {
        const reason=roleProtectionNotice(job.phase,failure.message);
        if (currentTask) {
          currentTask.state='failed';
          currentTask.deliveryFailure={stage:job.phase+' 执行保护',reason};
          currentTask.postMortem='# '+currentTask.title+'\n\n'+reason;
        } else {
          run.state='needs_design';
          run.notice=reason;
          if(run.steering?.status==='planning') run.steering.status='design';
        }
        event(run,(currentTask ? currentTask.id+' · ' : '')+reason);
        save(run);
        return;
      }
      if (job.phase==='planner' && output!==undefined && !error) {
        attempt.validation={designRev:run.designRev,planRev:job.planRev+1,error:failure.message,structure:plannerStructure(output)};
      }
      if (checkout && failure.code==='candidate-proposal-rejected') {
        currentTask.feedback=failure.message;
        if (currentTask.redoes<run.maxRedoes) {
          currentTask.redoes++;
          currentTask.state='ready';
          event(run,currentTask.id+' · 候选检查退回 Actor：'+failure.message);
        } else {
          currentTask.state='failed';
          currentTask.deliveryFailure={stage:'候选检查',reason:failure.message};
          if(run.steering?.taskId===currentTask.id && run.steering.status==='repairing') run.steering.status='blocked';
          event(run,currentTask.id+' · 候选检查返工额度已用完');
        }
        save(run);
        return;
      }
      if (currentTask) currentTask.state = recoverState[currentTask.state] ?? currentTask.state;
      run.resumeState = job.phase === 'planner' ? 'planning' : 'executing';
      run.state = 'waiting';
      run.notice = failure.message;
      event(run, '暂停：' + failure.message);
    }
    save(run);
  }

  const inFlight = new Map();
  const activeJobs = new Map();
  function runSteering(run) {
    if(run.steering?.status==='planning') {
      const plan=run.plans.at(-1);
      const task=plan.tasks.find(item=>item.id===run.steering.taskId);
      return {...run.steering,priorPlan:plan.tasks.map(({id,title,state,deps})=>({id,title,state,deps})),
        workOrder:task?.workOrder?.markdown,latestReview:task ? latestTaskReview(task) : undefined};
    }
    return run.steeringInput;
  }

  function affectedTasks(plan,taskId) {
    const affected=new Set([taskId]);
    for(let changed=true;changed;) {
      changed=false;
      for(const item of plan.tasks) if(!affected.has(item.id) && item.deps.some(id=>affected.has(id))) {
        affected.add(item.id);
        changed=true;
      }
    }
    return [...affected];
  }

  function settleSteering(run) {
    const pending=run.steering;
    delete run.candidate;
    if(pending.action==='escalation') {
      pending.status='planning';
      run.state='planning';
      run.notice='已打回 Planner 重排。原计划的交付和评审仍可查看。';
    } else {
      pending.status='repair';
      for(const task of run.plans.at(-1).tasks.filter(item=>pending.affected.includes(item.id))) {
        const actor=task.attempts.findLast(item=>item.phase==='actor');
        if(actor && task.deliveryFailure) actor.deliveryFailure=task.deliveryFailure;
        task.state='ready';
        task.reopenCheckout=true;
        delete task.deliveryFailure;
        delete task.postMortem;
      }
      run.state='executing';
      run.notice='已修正派工：Actor 按用户反馈重新执行，再按原标准评审。';
    }
    event(run,run.notice);
    save(run);
  }

  async function tick() {
    const capacity = concurrency - inFlight.size;
    if (capacity <= 0) return 0;
    const jobs = [];
    for (const run of list().reverse()) {
        if (jobs.length>=capacity) break;
        if (run.steering?.status==='pending') {
          if ([...activeJobs.values()].some(job=>job.id===run.id && run.steering.affected?.includes(job.taskId))) continue;
          settleSteering(run);
        }
        if (run.state==='merge_queued' && run.lifecycle===lifecycle?.fingerprint) prepareCloseout(run);
        if (run.state==='integration_conflict' && run.lifecycle===lifecycle?.fingerprint && ![...inFlight.values()].includes(run.id)) {
          const repair=run.closeout.repair;
          const phase=repair.state==='ready' ? 'actor' : repair.state==='submitted' ? 'critic' : undefined;
          if (phase) {
            const job=claim(run,phase,repair);
            if (job) jobs.push({...job,integration:true});
          }
        }
        if (!ACTIVE.has(run.state) || jobs.length >= capacity) continue;
        const plan = run.plans.at(-1);
        if (run.state === 'executing') {
          if (plan.tasks.every(task => task.state === 'accepted')) {
            if (run.candidateExecution) {
              try {
                if (!candidateExecutor || run.candidateExecution!==candidateExecutor.fingerprint) throw new Error('原候选执行 profile 未启用');
                const codeTasks=plan.tasks.filter(task=>task.output!=='report');
                const artifacts=codeTasks.map(task=>reviewedCandidate(run,plan,task));
                for (const [index,task] of codeTasks.entries()) {
                  if (!task.attempts.some(attempt=>attempt.phase==='critic' && attempt.accepted===true && attempt.reviewedRevision===artifacts[index].revision)) {
                    throw new Error('候选缺少同一 Git 提交的独立评审');
                  }
                }
                run.candidate={...verifyCandidate(candidateWorkspace,run.candidateBase,run.candidateHead),planRev:plan.rev,
                  evidence:artifacts.map(artifact=>artifact.taskId+' · '+artifact.revision+' · '+artifact.checks.map(check=>check.name).join('、')).join('\n'),
                  at:new Date().toISOString()};
                run.state='audit';
                event(run,'所有候选已独立评审，等待人工 Audit');
              } catch(error) {
                run.resumeState='executing';
                run.state='waiting';
                run.notice=error.message;
                event(run,run.notice);
              }
            } else if (run.delivery === 'candidate') {
              run.state = 'awaiting_candidate';
              event(run, '报告任务通过，等待登记实际候选提交');
            } else {
              run.state = 'audit';
              event(run, '所有任务通过，等待人工 Audit');
            }
            save(run);
            continue;
          }
          if (plan.tasks.some(task => task.state === 'failed')) {
            if ([...inFlight.values()].includes(run.id)) continue;
            const rejectedCandidate=run.candidateExecution && run.candidateHead!==run.acceptedCandidateHead;
            run.state = run.plans.length < 2 && !rejectedCandidate ? 'planning' : 'needs_design';
            run.notice = rejectedCandidate ? '未获评审通过的候选保留在独立分支，请裁决后从已验收检查点另行启动' :
              run.state === 'needs_design' ? '改道后仍有失败任务，请查看复盘并修订设计' : 'Planner 根据失败分析重排';
            event(run, run.notice);
            save(run);
          }
        }
        if (run.state === 'planning' && !run.plannerInFlight) {
          const job = claim(run, 'planner');
          if (job) jobs.push(job);
        } else if (run.state === 'executing') {
          if (run.candidateExecution && [...inFlight.values()].includes(run.id)) continue;
          for (const task of plan.tasks) {
            if (jobs.length >= capacity || run.state !== 'executing') break;
            const ready = task.state === 'ready' && task.deps.every(id => plan.tasks.some(dep => dep.id === id && dep.state === 'accepted'));
            if (!ready && task.state !== 'submitted') continue;
            const job = claim(run, ready ? 'actor' : 'critic', task);
            if (job) jobs.push(job);
            if (run.candidateExecution) break;
          }
        }
    }
    for (const job of jobs) {
      job.cancel=new AbortController();
      job.signal=job.cancel.signal;
      activeJobs.set(job.attempt,job);
      inFlight.set(job.attempt, job.id);
    }
    await Promise.all(jobs.map(async job => {
      try { await (job.integration ? executeIntegration(job) : execute(job)); }
      finally { inFlight.delete(job.attempt);activeJobs.delete(job.attempt); }
    }));
    return jobs.length;
  }

  function finishCloseout(run) {
    if (run.closeout.target && !run.closeout.mergedRevision) {
      run.closeout.mergedRevision=lifecycle.merge(run.id,run.closeout.target);
      save(run);
    }
    if(run.closeout.mergedRevision) lifecycle.complete(run.id,run.closeout.mergedRevision,{
      title:run.title,revision:run.closeout.mergedRevision,featureRevision:run.audit.revision,
      audit:run.audit.note.slice(0,1200),
      criteria:run.plans.at(-1).tasks.map(task=>({id:task.id,criteria:task.criteria.slice(0,400)})),
      checks:run.closeout.target.checks,
    });
    run.closeout.archive=lifecycle.seal(run);
    save(run);
    run.closeout.retained=lifecycle.collect(run);
    run.state='done';
    event(run,'归档及工作区回收检查完成');
    save(run);
    return run;
  }

  function prepareCloseout(run) {
    try {
      const draft=lifecycle.prepare(run.id,run.audit.revision,run.closeout.target);
      if(draft.queued) return run;
      run.closeout.target=draft;
      if(draft.conflicts && !draft.revision) {
        const instruction='Resolve the listed conflicts, preserving the accepted behavior of both the main branch and the feature. Edit only approved conflict files.';
        const criteria='No unresolved markers. Registered local checks pass on the exact integration commit, and both sides retain their accepted behavior.';
        run.closeout.repair={id:'integration-conflict',title:'集成冲突',instruction,criteria,attempts:[],redoes:0,state:'ready'};
        run.state='integration_conflict';
      } else run.state='awaiting_merge';
      run.notice='';
    } catch(error) {
      if(error.integrationDraft) run.closeout.target=error.integrationDraft;
      run.state='merge_blocked';
      run.notice=error.message;
    }
    save(run);
    return run;
  }

  async function executeIntegration(job) {
    let run=get(job.id);
    const draft=run.closeout.target;
    let task=run.closeout.repair;
    let attempt=task.attempts.at(-1);
    try {
      const executor=candidateExecutor.conflictWorkspace(draft.repairCheckout.path,draft.conflicts);
      const base=draft.repairCheckout;
      const checkout=executor.input(base,task.artifact?.revision ?? base.baseline);
      const context={title:run.title,task,modelProfile:job.profile,planRev:job.planRev,choices:[],
        integration:{main:draft.base,feature:draft.featureRevision,conflicts:draft.conflicts,priorFeature:draft.previousFeature,
          criteria:run.plans.at(-1).tasks.map(item=>({id:item.id,criteria:item.criteria.slice(0,400)}))},
        workOrder:taskWorkOrder(run,{rev:job.planRev},{...task,deps:[],output:'candidate'}),
        candidate:job.phase==='actor' ? {...checkout,base:undefined,editMode:executor.editMode} : {
          artifact:{...executor.evidence(base,task.artifact),integrationRevision:task.integrated.revision,checks:task.integrated.checks},
        }};
      job.executionStarted=performance.now();
      const output=await runProtected(job,{...context,executionProtection:job.protection});
      const current=get(job.id);
      if (current.state!=='integration_conflict' || current.closeout.repair.attempts.at(-1)?.id!==job.attempt) {
        return;
      }
      run=current;
      task=run.closeout.repair;
      attempt=task.attempts.at(-1);
      attempt.finishedAt=new Date().toISOString();
      attempt.usage=output.usage;
      attempt.request=output.request;
      if(output.delegate || (job.phase==='critic' && output.edits!==undefined)) throw new Error('集成工单响应超出角色权限');
      if(job.phase==='actor') {
        task.report=required(output.report,'集成修复说明',4000);
        task.artifact=executor.apply(checkout,output.edits,task.id);
        save(run);
        task.integrated=lifecycle.publishRepair(run.id,draft,task.artifact.revision);
        task.state='submitted';
      } else {
        attempt.reason=required(output.reason,'集成评审意见',4000);
        if(typeof output.accepted!=='boolean') throw new Error('集成评审须明确通过或退回');
        attempt.accepted=output.accepted;
        attempt.reviewedRevision=task.integrated.revision;
        if (output.accepted) {
          task.state='accepted';
          run.closeout.target=task.integrated;
          run.state='awaiting_merge';
        } else {
          task.feedback=attempt.reason;
          task.redoes++;
          task.state=task.redoes<=run.maxRedoes ? 'ready' : 'failed';
          if(task.state==='failed') {
            run.state='merge_blocked';
            run.notice=attempt.reason;
          }
        }
      }
      attempt.status='finished';
    } catch(error) {
      const current=get(job.id);
      if(current.state!=='integration_conflict' || current.closeout.repair.attempts.at(-1)?.id!==job.attempt) return;
      run=current;
      task=run.closeout.repair;
      attempt=task.attempts.at(-1);
      attempt.status='error';
      attempt.finishedAt=new Date().toISOString();
      attempt.error=error.message;
      if (error.diagnostic) attempt.diagnostic=error.diagnostic;
      attempt.usage ??= error.usage;
      attempt.request ??= error.request;
      if(error.code==='candidate-proposal-rejected' && task.redoes<run.maxRedoes) {
        task.redoes++;
        task.feedback=error.message;
        task.state='ready';
      } else {
        if(error.code==='candidate-proposal-rejected') task.state='failed';
        run.notice=error.message;
        run.state='merge_blocked';
      }
    }
    save(run);
  }

  function captureReferences(run,plan,task,attempt,input,revision) {
    if(input===undefined) return;
    const upstream=task.deps.map(id=>plan.tasks.find(item=>item.id===id)?.candidateArtifact?.revision).filter(Boolean);
    try {
      if(!Array.isArray(input) || input.length>4) throw new Error('报告最多登记四项引用');
      attempt.references=input.flatMap(ref=>{
        if(ref?.artifact) {
          if(!browserVerifier || attempt.phase!=='critic' || !attempt.browser) throw new Error('本次评审没有已登记的浏览器产物');
          const record=browserVerifier.readReference(run.id,attempt.id,attempt.browser,ref.artifact);
          const common={revision:attempt.browser.revision,path:record.name,sha256:record.sha256,bytes:record.bytes.length,
            source:attempt.id,browserArtifact:ref.artifact};
          return [ref.artifact==='browser-screenshot' ? {...common,kind:'image'} :
            {...common,kind:'text',excerpt:record.bytes.toString('utf8').slice(0,3000)}];
        }
        const requested=ref?.revision ?? revision ?? run.evidenceBase?.baseline;
        if(!requested || ![revision,run.evidenceBase?.baseline,...upstream].includes(requested)) throw new Error('引用必须指向已登记的基线、候选或依赖');
        return registerReferences([ref],{repo:run.candidateBase?.path ?? run.evidenceBase?.path,revision:requested,source:attempt.id});
      });
    } catch(error) {
      attempt.referenceError=error.message;
    }
  }

  function readImage(run,ref) {
    if(ref.browserArtifact) {
      const attempt=run.plans.flatMap(plan=>plan.tasks.flatMap(task=>task.attempts)).find(item=>item.id===ref.source);
      const data=browserVerifier?.readReference(run.id,ref.source,attempt?.browser,ref.browserArtifact);
      if(data?.sha256!==ref.sha256) throw new Error('浏览器资产已变化');
      return {bytes:data.bytes,extension:'.png'};
    }
    return readRegisteredImage(run.candidateBase?.path ?? run.evidenceBase?.path,ref);
  }

  return {
    get, list, tick, settings, ladder,
    modelCatalog() {
      const available=tickets();
      const models=new Map(catalog.models.map(model=>[JSON.stringify([model.provider,model.model]),model]));
      for (const ticket of available) {
        const key=JSON.stringify([ticket.provider,ticket.model]);
        if (!models.has(key)) models.set(key,{provider:ticket.provider,model:ticket.model,
          label:ticket.modelLabel ?? ticket.label,discovered:true});
      }
      return {...catalog,models:[...models.values()],tickets:available};
    },
    async resolveEffort(provider,model,probe) {
      const matching=tickets().filter(ticket=>ticket.provider===provider && ticket.model===model);
      if (!matching.length) throw new Error('请选择模型池中的模型');
      if (matching.some(ticket=>ticket.effort && !ticket.probed)) return {status:'known'};
      const cached=JSON.parse(db.prepare('SELECT body FROM effort_probes WHERE provider=? AND model=?')
        .get(provider,model)?.body ?? 'null');
      if (cached?.ticket || (cached && Date.now()-cached.at<24*60*60*1000)) return {status:cached.status};
      const key=JSON.stringify([provider,model]);
      if (pendingEffortProbes.has(key)) return pendingEffortProbes.get(key);
      const pending=(async ()=>{
        const result=await probe(provider,model);
        if (!['observed','inconclusive'].includes(result.status)) return result;
        const base=matching[0];
        if (result.status==='observed') {
          const id=provider+'-api-'+createHash('sha256').update(JSON.stringify([model,'low'])).digest('hex').slice(0,20);
          result.ticket={...base,id,effort:'low',label:base.label+' · low',poolOnly:true,probed:true};
        }
        db.prepare('INSERT OR REPLACE INTO effort_probes VALUES (?,?,?)')
          .run(provider,model,JSON.stringify({...result,at:Date.now()}));
        return {status:result.status};
      })();
      pendingEffortProbes.set(key,pending);
      try { return await pending; }
      finally { pendingEffortProbes.delete(key); }
    },
    updateModelCatalog(provider,models) {
      if(!['codex','siliconflow','deepseek'].includes(provider) || !Array.isArray(models)) throw new Error('无效服务商模型目录');
      const current=ladder();
      const available=tickets();
      const activeModels=new Set(available.filter(item=>item.provider===provider && item.probed && current.includes(item.id)).map(item=>item.model));
      const discovered=new Map(available.filter(item=>item.provider===provider && item.discovered && !item.probed &&
        (current.includes(item.id) || activeModels.has(item.model))).map(item=>[item.id,item]));
      for(const {model,label,efforts} of models) {
        const variants=provider==='codex' && efforts?.length ? efforts : [null];
        for (const effort of variants) {
          if (modelTickets.some(ticket=>ticket.provider===provider && ticket.model===model && ticket.effort===effort)) continue;
          const key=effort===null ? model : JSON.stringify([model,effort]);
          const id=provider+'-api-'+createHash('sha256').update(key).digest('hex').slice(0,20);
          const name=typeof label==='string' ? label : model;
          discovered.set(id,{id,provider,model,label:effort ? name+' · '+effort : name,modelLabel:name,effort,discovered:true,poolOnly:true});
        }
      }
      db.prepare('INSERT OR REPLACE INTO discovered_models VALUES (?, ?)').run(provider,JSON.stringify([...discovered.values()]));
      return this.modelCatalog();
    },
    submitTaskFeedback(input) {
      const run=get(input.id);
      const {task,record}=taskFeedbackRecord(run,input,{id:randomUUID(),at:new Date().toISOString()});
      (task.userFeedback ??= []).push(record);
      if(record.action!=='comment') {
        const plan=run.plans.at(-1);
        const affected=record.action==='escalation' ? plan.tasks.map(item=>item.id) : affectedTasks(plan,task.id);
        run.steering={...record,affected,status:'pending'};
        run.state='steering_pending';
        run.notice=record.action==='escalation' ? '已中断在途执行与评审，准备交 Planner 重排。' : '已提交修正。正在运行的目标 Actor 将被中断，评审保持原流程。';
        for(const job of activeJobs.values()) {
          if(job.id!==run.id || !['actor','critic'].includes(job.phase) ||
             (record.action==='modification' && (job.phase!=='actor' || job.taskId!==task.id))) continue;
          const target=plan.tasks.find(item=>item.id===job.taskId);
          const attempt=target?.attempts.find(item=>item.id===job.attempt);
          if(!attempt || attempt.status!=='running') continue;
          attempt.status='interrupted';
          attempt.finishedAt=new Date().toISOString();
          attempt.interruptedBy=record.id;
          if(attempt.delegation?.status==='running') {
            const trace=attempt.delegation;
            if(!trace.continuationStarted) { run.calls--;trace.calls--; }
            trace.status='interrupted';
          }
          target.state=recoverState[target.state] ?? target.state;
          job.cancel.abort();
          activeJobs.delete(job.attempt);
          inFlight.delete(job.attempt);
        }
      }
      event(run,task.id+' · 已登记用户反馈');
      save(run);
      return {record,state:run.state,notice:run.notice};
    },
    readEvidence(id,source,hash) {
      const run=get(id);
      const attempt=run.plans.flatMap(plan=>plan.tasks.flatMap(task=>task.attempts)).find(item=>item.id===source);
      const reference=attempt?.references?.find(item=>item.sha256===hash);
      if(!reference) throw new Error('证据未登记');
      return readImage(run,reference);
    },
    replaceLadder({order,previous}) {
      const active=ladder();
      if (!Array.isArray(previous) || JSON.stringify(previous)!==JSON.stringify(active)) {
        throw new Error('梯度已被修改，请重新打开后再编辑');
      }
      const available=new Map(tickets().map(ticket=>[ticket.id,ticket]));
      if (!Array.isArray(order) || !order.length || order.some(id=>!available.has(id))) {
        throw new Error('请选择目录中的模型和推理强度');
      }
      const keys=order.map(id=>{
        const {provider,model,effort}=available.get(id);
        return JSON.stringify([provider,model,effort ?? null]);
      });
      if (new Set(keys).size!==keys.length) throw new Error('同一服务商、模型和推理强度不能重复');
      const policy=settings();
      const atNewRank=id=>order[Math.min(active.indexOf(id),order.length-1)];
      for (const [phase,role] of Object.entries(policy.roles)) {
        const effective=configureRoleTickets(role,phase,active,[],[...available.values()]);
        const ticket=available.get(atNewRank(effective.ticket));
        policy.roles[phase]={...role,ticket:ticket.id,ceiling:atNewRank(effective.ceiling),
          provider:ticket.provider,model:ticket.model,effort:ticket.effort};
      }
      const next=dispatchPolicy(policy,[...available.values()]);
      db.exec('BEGIN IMMEDIATE');
      try {
        saveLadder(order);
        db.prepare('INSERT OR REPLACE INTO dispatch_settings VALUES (1, ?)').run(JSON.stringify(next));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return order;
    },
    reorder(order) {
      const active=ladder();
      if (!Array.isArray(order) || order.length !== active.length || !active.every(id => order.includes(id))) {
        throw new Error('梯度顺序必须包含每张票卡一次');
      }
      for (const [phase,role] of Object.entries(settings().roles)) {
        if (role.ticket || role.ceiling) configureRoleTickets(role,phase,order,[],tickets());
      }
      saveLadder(order);
      return order;
    },
    changeLadder({action,id}) {
      const active=ladder();
      if(!['add','remove'].includes(action) || !allTicketIds().includes(id)) throw new Error('请选择目录中的模型');
      if(action==='add' && active.includes(id)) throw new Error('此票卡已在梯度中');
      if(action==='remove' && !active.includes(id)) throw new Error('此票卡已移出梯度');
      const next=action==='add' ? [...active,id] : active.filter(item=>item!==id);
      if(action==='remove') for(const [phase,role] of Object.entries(settings().roles)) {
        const effective=configureRoleTickets(role,phase,active,[],tickets());
        if(effective.ticket===id || effective.ceiling===id) throw new Error(phase+' 仍使用此票卡作为默认或最高档，请先调整角色');
      }
      saveLadder(next);
      return next;
    },
    configureDispatch(input) {
      const saved=settings();
      const roles=Object.fromEntries(phases.map(phase=>[phase,{
        protection:saved.roles[phase].protection,...input.roles?.[phase],
      }]));
      const policy = dispatchPolicy({taskTokenBudget:saved.taskTokenBudget,...input,roles},tickets());
      for (const role of Object.values(policy.roles)) {
        if (role.model && !tickets().some(item => item.provider === role.provider && item.model === role.model)) {
          throw new Error('请从该服务商的模型目录选择模型');
        }
      }
      for (const phase of phases) {
        const role=policy.roles[phase];
        if (role.ticket || role.ceiling) configureRoleTickets(role,phase,ladder(),[],tickets());
      }
      db.prepare('INSERT OR REPLACE INTO dispatch_settings VALUES (1, ?)').run(JSON.stringify(policy));
      return policy;
    },
    close: () => { lifecycle?.close(); db.close(); },
    async drain() {
      for (let i = 0; i < 128 && list().some(run => ACTIVE.has(run.state) || ['merge_queued','integration_conflict','steering_pending'].includes(run.state)); i++) {
        if(!await tick() && !list().some(run=>ACTIVE.has(run.state) || run.state==='integration_conflict')) break;
      }
    },
    submit(input, providers = []) {
      const mode = input.mode ?? 'fixed';
      if (!['fixed', 'live'].includes(mode)) throw new Error('未知运行模式');
      const prior = input.previousId ? get(input.previousId) : null;
      if (prior?.lifecycle && lifecycle?.fingerprint!==prior.lifecycle) throw new Error('原 Feature 生命周期配置未启用');
      if (prior?.state==='closing' || prior?.steering?.status==='pending' ||
          (prior && [...inFlight.values()].includes(prior.id))) throw new Error('先完成上一版在途工作');
      const delivery=input.delivery ?? prior?.delivery ?? 'report';
      if (!['report','candidate'].includes(delivery)) throw new Error('未知交付类型');
      if (delivery==='candidate' && (!candidateWorkspace || mode!=='live')) throw new Error('候选交付需要已配置的工作区和真实运行模式');
      if (prior && delivery!==(prior.delivery ?? 'report')) throw new Error('需要改变交付类型时请新建 Feature');
      if (prior?.candidateBase && prior.candidateBase.path!==candidateWorkspace) throw new Error('候选工作区与原设计不一致');
      const candidateBase=delivery==='candidate' ? (prior?.candidateBase ?? captureCandidateBase(candidateWorkspace)) : undefined;
      const evidenceBase=delivery==='report' && mode==='live' && candidateWorkspace ? captureEvidenceBase(candidateWorkspace) : undefined;
      const candidateExecution=candidateBase && (prior ? prior.candidateExecution : candidateExecutor?.fingerprint);
      if (prior?.candidateExecution && prior.candidateExecution!==candidateExecutor?.fingerprint) throw new Error('原候选执行 profile 未启用');
      if (prior?.candidateExecution && prior.candidateHead!==prior.acceptedCandidateHead) {
        throw new Error('先解决旧设计的未验收候选，之后再派新设计');
      }
      if (candidateExecution && list().some(run=>run.candidateExecution &&
          ((run.id!==prior?.id && !['done','superseded'].includes(run.state)) || [...inFlight.values()].includes(run.id)))) {
        throw new Error('候选工作区已有在途的自动候选任务');
      }
      const candidateHead=candidateExecution ? (prior?.candidateHead ?? captureCandidateBase(candidateWorkspace).baseline) : undefined;
      const dispatch = mode === 'live' ? dispatchSnapshot(providers) : {
        policy:null,routes:{planner:'codex',actor:'deepseek',critic:'codex'},
        maxCalls:bounded(input.maxCalls,40,40,1),maxRedoes:bounded(input.maxRedoes,3,Number.MAX_SAFE_INTEGER),
      };
      if (prior && (prior.archivedAt || list().some(run => run.previousId === prior.id))) throw new Error('请从最新设计修订');
      const run = {
        id: randomUUID(), title: required(input.title, 'Feature 标题', 180), design: required(input.design, 'design.md'),
        evidence: typeof input.evidence === 'string' ? input.evidence.slice(0, 18000) : '',
        state: 'planning', mode, ...dispatch, delivery, candidateBase, evidenceBase, candidateExecution, candidateHead, acceptedCandidateHead:candidateHead,
        projectSkills:loadSkills?.(),
        steeringInput:prior?.steering?.status==='design' ? prior.steering : undefined,
        browserProfile:candidateExecution ? browserVerifier?.fingerprint : undefined,
        lifecycle:lifecycle?.fingerprint,
        dispatchRev:1, dispatchHistory:mode==='live' ? [{rev:1,at:new Date().toISOString(),...dispatch}] : [],
        designRev: (prior?.designRev ?? 0) + 1, previousId: prior?.id,
        calls: 0, plans: [], events: [], plannerAttempts: [],
      };
      event(run, '提交设计 rev ' + run.designRev);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (prior && prior.state !== 'done') {
          prior.state = 'superseded';
          event(prior, '停止新派工，已有新版设计');
          save(prior);
        }
        save(run);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      if(prior?.lifecycle && prior.audit?.revision) lifecycle.drop(prior.id);
      return run;
    },
    applyDispatch(id, request, providers=[]) {
      const run=get(id);
      if (run.mode!=='live' || !['planning','executing','waiting','needs_design'].includes(run.state)) {
        throw new Error('当前 Feature 没有可调整的后续派工');
      }
      const rev=run.dispatchRev ?? 1;
      const current=activeDispatch(run);
      const next=dispatchSnapshot(providers);
      const fingerprint=dispatchHash(next);
      if (request.preview===true) return {rev,current,next,fingerprint};
      if (request.expectedRev!==rev || request.fingerprint!==fingerprint) throw new Error('调度或全局默认已变化，请重新预检');
      if (dispatchHash(current)===fingerprint) return run;
      run.dispatchHistory ??= [{rev,at:null,...current}];
      Object.assign(run,next,{dispatchRev:rev+1});
      run.dispatchHistory.push({rev:run.dispatchRev,at:new Date().toISOString(),...next});
      if (run.dispatchHold && run.state==='needs_design') {
        run.state=run.dispatchHold;
        delete run.dispatchHold;
        run.notice='';
      }
      event(run,'应用全局调度到本 Feature · 调度 rev '+rev+' → '+run.dispatchRev);
      save(run);
      return run;
    },
    resume(id) {
      const run = get(id);
      if ([...inFlight.values()].includes(id) || run.state !== 'waiting') throw new Error('当前不能恢复');
      run.state = run.resumeState;
      run.notice = '';
      event(run, '恢复派工');
      save(run);
      return run;
    },
    archive(id, archived) {
      const run = get(id);
      if (typeof archived !== 'boolean') throw new Error('请明确归档决定');
      if (run.state !== 'done' || list().some(item => item.previousId === id)) throw new Error('只能归档已完成 Feature 的最新版本');
      if (Boolean(run.archivedAt) === archived) return run;
      if (archived) run.archivedAt = new Date().toISOString();
      else delete run.archivedAt;
      event(run, archived ? '归档 Feature' : '取消归档');
      save(run);
      return run;
    },
    registerCandidate(id, planRev, revision, evidence) {
      const run=get(id);
      if (run.candidateExecution) throw new Error('自动候选只接受已派发 Actor 的执行回执');
      if (run.delivery!=='candidate' || !['awaiting_candidate','audit'].includes(run.state) || run.plans.at(-1)?.rev!==planRev) {
        throw new Error('候选登记状态或版本不匹配');
      }
      if (!candidateWorkspace) throw new Error('候选工作区未配置');
      run.candidate={...verifyCandidate(candidateWorkspace,run.candidateBase,revision),
        evidence:required(evidence,'候选复验证据',8000), planRev, at:new Date().toISOString()};
      run.state='audit';
      event(run,'登记候选 '+revision.slice(0,12)+'，等待人工验收');
      save(run);
      return run;
    },
    audit(id, planRev, accepted, note, revision) {
      const run = get(id);
      if (run.state !== 'audit' || run.plans.at(-1)?.rev !== planRev) throw new Error('验收状态或版本不匹配');
      if (typeof accepted !== 'boolean') throw new Error('请明确验收决定');
      if (accepted && run.delivery==='candidate') {
        if (!candidateWorkspace || !run.candidate || run.candidate.planRev!==planRev || revision!==run.candidate.revision) {
          throw new Error('终验必须明确确认已登记的同一候选提交');
        }
        verifyCandidate(candidateWorkspace,run.candidateBase,revision);
      }
      run.audit = { revision:accepted ? run.candidate?.revision : undefined, accepted, note: required(note, '验收意见', 4000), at: new Date().toISOString(), planRev };
      run.state = accepted ? (run.lifecycle ? (run.candidate ? 'merge_queued' : 'closing') : 'done') : 'needs_design';
      if (accepted && run.lifecycle) {
        if (lifecycle?.fingerprint!==run.lifecycle) throw new Error('原 Feature 生命周期配置未启用');
        run.closeout={};
      }
      event(run, accepted ? '人工验收通过' : '人工验收退回设计');
      save(run);
      return run.state==='closing' ? finishCloseout(run) : run.state==='merge_queued' ? prepareCloseout(run) : run;
    },
    confirmMerge(id,planRev,revision) {
      const run=get(id);
      if (!['awaiting_merge','closing'].includes(run.state) || !run.lifecycle ||
          lifecycle?.fingerprint!==run.lifecycle || run.audit?.planRev!==planRev || run.closeout.target?.revision!==revision) {
        throw new Error('合入确认需要当前已验收的计划与候选 SHA');
      }
      if(run.state==='awaiting_merge') {
        lifecycle.checkMerge(run.closeout.target);
        run.closeout.approvedAt=new Date().toISOString();
        run.state='closing';
        save(run);
      }
      return finishCloseout(run);
    },
    prepareMerge(id) {
      const run=get(id);
      if (!['merge_queued','merge_blocked','merge_deferred','awaiting_merge'].includes(run.state) || lifecycle?.fingerprint!==run.lifecycle) {
        throw new Error('当前 Feature 无法重新准备集成');
      }
      if(run.closeout.repair?.state==='failed' && lifecycle.target(run.audit.revision).base===run.closeout.target?.base) {
        throw new Error('当前冲突的返工额度已用完，需要新的设计裁决');
      }
      const repair=run.closeout.repair;
      if(repair?.artifact && repair.state==='acting' && lifecycle.target(run.audit.revision).base===run.closeout.target?.base) {
        repair.integrated=lifecycle.publishRepair(run.id,run.closeout.target,repair.artifact.revision);
        repair.state='submitted';
        run.state='integration_conflict';
        run.notice='';
        save(run);
        return run;
      }
      run.state='merge_queued';
      return prepareCloseout(run);
    },
    deferMerge(id) {
      const run=get(id);
      if (!['awaiting_merge','merge_queued','merge_blocked'].includes(run.state) ||
          run.lifecycle!==lifecycle?.fingerprint || !run.audit?.revision) throw new Error('当前 Feature 无法移出队列');
      lifecycle.drop(id);
      run.state='merge_deferred';
      run.notice='已退出队列，可重新排队';
      save(run);
      return run;
    },
  };
}
