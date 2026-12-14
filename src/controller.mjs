import {figureRegister,visualRequirements,applyVisualRequirements,mentionsImage,visualContext,browserSources,visualResult,validMarks} from './visual-evidence.mjs';
import {plannerRepair,checkedPlan,obligations,sources,priorInputs} from './plan-evidence.mjs';
import {legacyReportBlock} from './hosted-standing.mjs';
import {interventionVersion,reconcileInterventions} from './interventions.mjs';
import {operationFor,dutyRequest,decisionHash,deliver,reviewTarget,escalate} from './primitives.mjs';
import {checkDutySettings} from './designer-authority.mjs';
import {executionLimits,withExecutionLimits,withOperationDeadline} from './execution-limits.mjs';
import { pricingSnapshotForAttempt } from './model-pricing.mjs';
import { paidRatesUsd, paidUsageMicros, modelRequests } from '../web/usage.mjs';
import { createAgentPool, createRoleSlots } from './agent-pool.mjs';
import { dagCoordinates, nextDagCoordinates, orchestrationPatch, numberDagTasks } from './dag-versions.mjs';
import startupDefaults from '../config/dispatch-defaults.json' with { type: 'json' };
import { effectiveTaskState, fillLegacyTaskNumbers, taskDeliveries, deliveryLinks, failureReport, latestTaskReview, postMortemFilename, taskFeedbackRecord, taskWorkOrder, pendingAutomaticPatch } from './task-artifacts.mjs';
import { registerReferences, registerReportEvidence, reviewReferences, readRegisteredImage } from './report-evidence.mjs';
import { mountProjectSkills } from './project-skills.mjs';
import { plannerStructure } from './plan-contract.mjs';
import { captureCandidateBase, captureEvidenceBase, verifyCandidate, candidateHandoffReceipt, checkReplanCheckpoint, activateReplanCheckpoint } from './candidate.mjs';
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

function settingCount(value, fallback, min = 0) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min) throw new Error('设置须为可精确保存且不小于 '+min+' 的整数');
  return value;
}

const phases = ['planner', 'actor', 'critic'];

export const modelTickets = catalog.models.flatMap(model => {
  const efforts = catalog.providers[model.provider].efforts;
  const variant = effort => ({...model, id:model.ticketIds?.[effort] ?? model.id+'-'+effort, effort, label:model.label+' · '+effort});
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
      seconds:settingCount(role.protection?.seconds,0),
      rounds:settingCount(role.protection?.rounds,0),
      tokens:settingCount(role.protection?.tokens,0),
      costMicros:settingCount(role.protection?.costMicros,0),
    };
    return [phase, { provider, model, effort, ticket:role.ticket, ceiling:role.ceiling, protection,
      maxCalls: settingCount(role.maxCalls, phase === 'planner' ? 2 : 8, 1) }];
  }));
  return {
    roles,
    ...(input.visionModel!==undefined?{visionModel:input.visionModel}:{}),
    ...(input.feature ? {feature:Object.fromEntries(['seconds','tokens','costMicros','concurrency'].map(key=>[key,settingCount(input.feature[key],0)]))} : {}),
    maxCalls: settingCount(input.maxCalls, 10, 1),
    taskCalls: settingCount(input.taskCalls, 4, 1),
    taskTokenBudget: settingCount(input.taskTokenBudget,0),
    maxRedoes: settingCount(input.maxRedoes, 1),
    plannerRevisions: settingCount(input.plannerRevisions, 1),
  };
}

function designCriteria(design) {
  const rows=[...design.matchAll(/^\s*[-*]\s+(SC-[1-9]\d*)\s+([^\r\n]+)/gm)].map(([,id,text])=>({id,text:text.trim()}));
  if(new Set(rows.map(r=>r.id)).size!==rows.length) throw Error('design.md 成功标准编号重复');
  return rows;
}

function parsePlan(result, rev, run,strict=false) {
  if (!result || !Object.hasOwn(result,'tasks')) throw new Error('缺少顶层 tasks');
  if (!Array.isArray(result.tasks)) throw new Error('顶层 tasks 必须是数组');
  if (!result.tasks.length) throw new Error('顶层 tasks 是空数组');
  let markdown = required(result.plan, 'plan.md',Infinity);
  const tasks = new Map();
  for (const [index,item] of result.tasks.entries()) {
    const label='任务 '+(index+1)+' ';
    if (!item || typeof item!=='object' || Array.isArray(item)) throw new Error(label+'必须是对象');
    const id = required(item.id, label+'ID', Infinity);
    if (!/^[a-z0-9-]+$/.test(id) || tasks.has(id) || id === 'audit') throw new Error(label+'ID 非法、重复或保留给 Audit');
    const deps = item.deps === undefined ? [] : item.deps;
    if (!Array.isArray(deps) || deps.some(dep => typeof dep !== 'string') || new Set(deps).size !== deps.length) {
      throw new Error('任务依赖格式错误');
    }
    const title = required(item.title, label+'名称', Infinity);
    const instruction = required(item.instruction, label+'执行要求', Infinity);
    const criteria = required(item.criteria, label+'验收标准', Infinity);
    const routing = {};
    for (const phase of ['actor','critic']) {
      const choice = item.routing?.[phase];
      if (typeof choice?.ticket !== 'string' || !choice.ticket.trim() || choice.ticket.length>80 ||
          typeof choice.reason !== 'string' || !choice.reason.trim()) continue;
      routing[phase] = {ticket:choice.ticket.trim(),reason:choice.reason.trim()};
    }
    const output=item.output ?? (run.candidateExecution ? 'candidate' : 'report');
    if (!['candidate','report','both'].includes(output) || (output!=='report' && !run.candidateExecution)) throw new Error('任务交付类型与 Feature 能力不匹配');
    const mountedSkills=mountProjectSkills(run.projectSkills ?? [],item.skills);
    const evidenceIds=item.evidenceIds ?? [];
    if(!Array.isArray(evidenceIds) || new Set(evidenceIds).size!==evidenceIds.length ||
        evidenceIds.some(id=>!run.reportEvidence?.items.some(entry=>entry.id===id))) throw new Error('任务证据须使用已登记且不重复的 ID');
    const covers=item.covers??[];
    if(!Array.isArray(covers)||covers.some(id=>!run.criteria?.some(c=>c.id===id))||new Set(covers).size!==covers.length) throw Error(label+'成功标准编号无效');
    if(covers.length) required(item.proof,'验收证据要求',Infinity);
    const missingInputs=item.missingInputs ?? (run.requireEvidenceDeclaration ? ['Planner 未声明外部输入是否齐全'] : []);
    if(!Array.isArray(missingInputs) || missingInputs.some(x=>typeof x!=='string'||!x.trim())) throw Error(label+'缺失资料须为名称列表');
    tasks.set(id, { id, title, instruction, criteria, ...(item.visualCriteria===undefined?{}:{visualCriteria:required(item.visualCriteria,label+"视觉验收",Infinity)}), deps, output, mountedSkills,evidenceIds,missingInputs,covers,proof:item.proof, routing:Object.keys(routing).length ? routing : undefined, state: 'ready', redoes: 0, attempts: [] });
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
  const graph = [...visited].map(id=>tasks.get(id));
  for(const criterion of run.criteria??[]) {
    if(!graph.some(t=>t.covers.includes(criterion.id))) throw Error('任务未覆盖原设计 '+criterion.id);
    if(!markdown.split(/[^A-Za-z0-9-]+/).includes(criterion.id)) throw Error('plan.md 未列出 '+criterion.id);
  }
  markdown=applyVisualRequirements(graph,run.criteria??[],markdown);
  const ledger=strict?checkedPlan(graph,result.tasks,run,run.plans.at(-1)??run.epochSource):undefined;
  const consumed = new Set(graph.flatMap(task => task.deps));
  const auditDeps = graph.filter(task => !consumed.has(task.id)).map(task => task.id);
  if (run.candidateExecution && graph.every(task=>task.output==='report')) throw new Error('代码 Feature 至少需要一项候选交付');
  const version=result.version ?? {epoch:run.designRev-1,ver:0,rev:0};
  const numbering={tasks:graph};
  numberDagTasks(run,numbering,run.plans.at(-1),version.rev>0);
  for(const task of graph) task.workOrder=taskWorkOrder(run,{rev,version},task);
  const spec = graph.map(({id,number,title,instruction,criteria,visualCriteria,requiredViews,deps,routing,output,covers,proof,requires,method,checks,reuse}) => ({id,number,title,instruction,criteria,visualCriteria,requiredViews,deps,routing,output,covers,proof,requires,method,checks,reuse}));
  spec.push({ id: 'audit', title: '人工终验', deps: auditDeps, output: 'audit' });
  const orchestration = '# Orchestration\n\n' + spec.map(item =>
    '- ' + (item.output==='audit' ? item.id : '[task-'+item.id+'.md](task-'+item.id+'.md)') +
    (item.covers?.length?' · '+item.covers.join(', ')+' · '+item.proof:'')+
    ' · ' + (item.number ? 'T-'+item.number+' · ' : '') + item.title + ' · 依赖 ' + (item.deps.join(', ') || '无')
  ).join('\n') + '\n\n```json\n' + JSON.stringify({ schemaVersion: 1, tasks: spec }, null, 2) + '\n```\n';
  return { rev, version, markdown, orchestration, tasks: graph, auditDeps, ...(strict?{evidencePolicy:true,obligations:ledger.length?ledger:undefined}:{}) };
}

function event(run, message, fields={}) {
  const entry={id:randomUUID(),at:new Date().toISOString(),kind:'note',severity:'info',message,...fields};
  const plan=run.plans?.at(-1);
  if(plan){
    entry.planSeq=plan.rev;
    entry.version=plan.version;
    entry.taskId??=plan.tasks.find(t=>message.startsWith(t.id+' · '))?.id;
  }
  run.events.push(entry);
  return entry;
}

export function openController(filename, runner, { concurrency = 2, candidateWorkspace, candidateExecutor, candidateTaskFiles = {}, visionModels = [], browserVerifier, lifecycle, loadSkills, loadReportEvidence, reviewImages, applyStartupDefaults = false, designerTitles = new Map() } = {}) {
  // One Controller process owns the database. All in-flight operations are report-only.
  if(!candidateTaskFiles || Array.isArray(candidateTaskFiles) || typeof candidateTaskFiles!=='object') throw new Error('候选任务路径须按任务 ID 登记');
  const candidateTaskScopes=new Map(Object.entries(candidateTaskFiles).map(([id,value])=>
    [id,Array.isArray(value) ? {files:value} : value]));
  for(const [taskId,scope] of candidateTaskScopes) {
    if(!candidateExecutor || !/^[a-z0-9-]+$/.test(taskId)) throw new Error('候选任务路径需要已登记的候选执行器和任务 ID');
    candidateExecutor.scoped(scope?.files,scope?.anchorBytes);
  }
  if (browserVerifier && !candidateExecutor) throw new Error('浏览器验收需要自动候选执行器');
  if (candidateExecutor && candidateExecutor.workspace!==candidateWorkspace) throw new Error('候选执行器与实例工作区不匹配');
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS dispatch_settings (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS discovered_models (provider TEXT PRIMARY KEY, body TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS effort_probes (provider TEXT NOT NULL, model TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(provider,model))');
  const settings = () => dispatchPolicy({...(applyStartupDefaults ? {feature:startupDefaults.dispatch.feature} : {}),
    ...JSON.parse(db.prepare('SELECT body FROM dispatch_settings WHERE id=1').get()?.body ?? '{}')},tickets());
  const readDiscovered=db.prepare('SELECT body FROM discovered_models');
  const readProbes=db.prepare('SELECT body FROM effort_probes');
  const tickets=()=>{
    const staticIds=new Set(modelTickets.map(ticket=>ticket.id));
    const known=[...modelTickets,...readDiscovered.all().flatMap(row=>JSON.parse(row.body))
      .filter(ticket=>!staticIds.has(ticket.id))];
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
    const existingDispatch=db.prepare('SELECT id FROM dispatch_settings WHERE id=1').get();
    const existingLadder=db.prepare('SELECT id FROM dispatch_settings WHERE id=2').get();
    const existingRoutes=Object.values(policy.roles).some(role=>role.ticket || role.ceiling || role.model);
    const saveSetting=db.prepare('INSERT OR REPLACE INTO dispatch_settings VALUES (?, ?)');
    db.exec('BEGIN IMMEDIATE');
    try {
      if(!existingLadder && !existingRoutes) {
        if(!existingDispatch) {
          Object.assign(policy,startupDefaults.dispatch);
          if(!visionModels.length&&!db.prepare('SELECT 1 FROM runs LIMIT 1').get())policy.visionModel='deepseek-flash';
        }
        for(const [phase,role] of Object.entries(startupDefaults.roles)) {
          const ticket=modelTickets.find(item=>item.id===role.ticket);
          policy.roles[phase]={...policy.roles[phase],...role,provider:ticket.provider,model:ticket.model,effort:ticket.effort};
          configureRoleTickets(policy.roles[phase],phase,startupDefaults.ladder);
        }
        saveLadder(startupDefaults.ladder);
        saveSetting.run(1,JSON.stringify(dispatchPolicy(policy,tickets())));
      }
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
  const normalize=row=>{
    const run=fillLegacyTaskNumbers(JSON.parse(row.body));
    return run.interventionsVersion===interventionVersion ? run : reconcileInterventions(run);
  };
  for(const row of all.all()) {
    const run=JSON.parse(row.body);
    const uncertain=(run.designerInboxReceipts ?? []).filter(item=>item.state==='sending');
    if(run.interventionsVersion!==interventionVersion || uncertain.length) {
      for(const receipt of uncertain) receipt.state='unconfirmed';
      fillLegacyTaskNumbers(run);
      reconcileInterventions(run);
      upsert.run(run.id,JSON.stringify(run));
    }
  }
  const list = () => all.all().map(normalize);
  const observers=new Set();
  const notify=()=>{for(const observer of observers) observer();};
  const save = run => {
    const saved=upsert.run(run.id,JSON.stringify(reconcileInterventions(run)));
    notify();
    return saved;
  };
  const get = id => {
    const row = select.get(id);
    if (!row) throw new Error('没有该运行');
    return normalize(row);
  };

  let candidateBuildStatus;
  function checkCandidateBuild() {
    if(!candidateExecutor?.preflight) return;
    try {
      candidateExecutor.preflight();
      candidateBuildStatus={ok:true};
    } catch(error) {
      candidateBuildStatus={ok:false,...(error.diagnostic ?? {code:'candidate-build-runtime',message:error.message})};
      throw error;
    }
  }
  try { checkCandidateBuild(); } catch { /* keep the console available for diagnosis */ }

  for (const run of list().filter(run => ACTIVE.has(run.state) || run.steering?.status==='pending' ||
    (run.state==='waiting' && run.plans.at(-1)?.tasks.some(task=>recoverState[task.state])))) {
    if (run.plannerInFlight) {
      const attempt=run.plannerAttempts.find(item=>item.id===run.plannerInFlight);
      run.plannerInFlight = null;
      if(attempt?.status==='running') {
        attempt.status='interrupted';
        attempt.finishedAt=new Date().toISOString();
      }
      if(run.mode==='live' && attempt?.requestDispatched!==false) {
        run.state='waiting';
        run.resumeState='planning';
        run.notice='Planner 派工后未保存回执，原请求可能已计费。核对后再恢复规划。';
        run.humanBlock={id:randomUUID(),code:'planner-receipt-unknown',role:'planner',attemptId:attempt?.id,reason:run.notice};
        event(run,run.notice,{kind:'execution-paused',severity:'error',role:'planner',attemptId:attempt?.id});
      } else event(run, '恢复：重新排队未完成的规划请求');
    }
    for (const task of run.plans.at(-1)?.tasks ?? []) {
      if (!recoverState[task.state]) continue;
      const attempt=task.attempts.at(-1);
      attempt.status = 'interrupted';
      task.infrastructureRetry=true;
      task.state = recoverState[task.state];
      const retry=task.criticOutputRetry;
      if(attempt.phase==='critic' && retry?.dispatchedAttemptId===attempt.id) {
        retry.state='receipt-unknown';
        run.state='waiting';
        run.resumeState='executing';
        run.notice='Critic 已登记派工，重启前未保存回执。候选保留，等待确认是否重新评审。';
        run.humanBlock={id:retry.id,kind:'execution-paused',code:'critic-receipt-unknown',
          reason:run.notice,taskId:task.id,attemptId:attempt.id,role:'critic'};
        event(run,run.notice,{kind:'execution-paused',severity:'error',taskId:task.id,attemptId:attempt.id,role:'critic'});
        continue;
      }
      if(run.mode==='live' && attempt.requestDispatched!==false) {
        task.state='transport_wait';
        attempt.finishedAt=new Date().toISOString();
        attempt.diagnostic={code:'dispatch-receipt-unknown'};
        attempt.error=(attempt.phase==='critic'?'Critic':'Actor')+' 派工后未保存回执，原请求可能已计费。';
        attempt.recovery={state:'receipt-unknown',actorAttemptId:attempt.actorAttemptId,revision:attempt.reviewedRevision};
        event(run,attempt.error,{kind:'execution-paused',severity:'error',taskId:task.id,attemptId:attempt.id,role:attempt.phase});
      } else event(run, '恢复：' + task.id + ' 重新排队');
    }
    save(run);
  }
  for(const run of list().filter(run=>run.state==='integration_conflict')) {
    const repair=run.closeout?.repair;
    if(!recoverState[repair?.state]) continue;
    const attempt=repair.attempts.at(-1);
    attempt.status='interrupted';
    attempt.finishedAt=new Date().toISOString();
    if(repair.state==='acting' && repair.artifact && repair.artifact.revision!==repair.integrated?.repairRevision) {
      run.state='merge_blocked';
      run.notice='集成检查中断，可对已有修复重新验证';
    } else if(run.mode==='live' && attempt.requestDispatched!==false) {
      run.state='merge_blocked';
      run.notice='集成修复 '+(attempt.phase==='critic'?'Critic':'Actor')+' 派工后未保存回执，核对原请求后再继续集成。';
      attempt.recovery={state:'receipt-unknown',base:run.closeout.target.base,revision:repair.integrated?.revision};
      event(run,run.notice,{kind:'execution-paused',severity:'error',attemptId:attempt.id,role:attempt.phase});
    } else repair.state=recoverState[repair.state];
    save(run);
  }

  function roleChoices(run, phase) {
    if (!run.ticketOrder) return [];
    const role = run.policy.roles[phase];
    return run.ticketOrder.slice(run.ticketOrder.findIndex(ticket=>ticket.id===role.ceiling));
  }

  function nextEscalation(run, phase, task, attempt, failure, {inherit=false}={}) {
    if (!attempt?.ticket) return null;
    const allowed=roleChoices(run,phase);
    const index=allowed.findIndex(ticket=>ticket.id===attempt.ticket);
    const next=index>0 ? allowed.slice(0,index).reverse().find(ticket=>runner.available(ticket.provider)) : undefined;
    const selected=next ?? (inherit ? allowed.find(ticket=>ticket.id===attempt.ticket && runner.available(ticket.provider)) : undefined);
    if (!selected) return null;
    const escalation={from:attempt.ticket,to:selected.id,kind:failure.kind,criterion:failure.criterion,
      reason:failure.reason,dispatchRev:run.dispatchRev ?? 1};
    (task.escalations ??= {})[phase]=escalation;
    if (selected.id!==attempt.ticket) event(run,task.id+' · '+phase+' 提档 '+escalation.from+' → '+escalation.to+' · '+escalation.criterion,{kind:'model-escalation',severity:'warning',taskId:task.id,role:phase});
    return escalation;
  }

  function helpersFor(run,job) {
    const allowed=roleChoices(run,job.phase);
    const parent=allowed.findIndex(ticket=>ticket.id===job.profile?.id);
    return parent<0 ? [] : allowed.slice(parent).filter(ticket=>runner.available(ticket.provider));
  }

  function reviewFailure(value, reason) {
    if (!['actor_capability','review_capability','verification_unavailable','evidence_missing','instruction_unclear','other'].includes(value?.kind)) return undefined;
    const criterion=typeof value.criterion==='string'?value.criterion.trim():'';
    return criterion && criterion.length<=250 ? {kind:value.kind,criterion,reason} : undefined;
  }

  const actorCandidateHead=(run,task)=>task.checkout ?
    (task.candidateArtifact?.revision ?? task.checkout.baseline) : run.candidateHead;

  function activeActorRecovery(run,task) {
    const recovery=task?.actorRecovery;
    if(recovery && recovery.planRev===run.plans.at(-1)?.rev && !recovery.acceptedAttemptId) return recovery;
  }

  function checkActorRetryCandidate(run,task,candidateRevision) {
    if(run.candidateExecution && task.output!=='report') {
      const head=actorCandidateHead(run,task);
      const checkout=task.checkout ?? run.candidateBase;
      if(!/^[a-f0-9]{40}$/.test(candidateRevision ?? '') || candidateRevision!==head) {
        throw new Error('一次性重试必须绑定当前候选的完整提交 SHA');
      }
      const current=captureCandidateBase(checkout.path);
      if(current.baseline!==head || current.branch!==checkout.branch) throw new Error('一次性重试的候选工作区或分支已变化');
    } else if(candidateRevision!==undefined) {
      throw new Error('报告任务没有可绑定的候选提交');
    }
  }

  function approvedPaidOutputRetry(run,phase,failed,input,{allowSameCap=false}={}) {
    const ticket=roleChoices(run,phase).find(item=>item.id===failed.ticket &&
      item.provider===failed.provider && item.model===failed.model && item.effort===failed.effort);
    const lastCap=failed.request?.maxTokens ?? failed.outputRetry?.effectiveOutputTokens ?? failed.usage?.completion_tokens;
    const limit=ticket && runner.paidOutputRecoveryLimit?.(ticket.provider,ticket.model);
    if(run.mode!=='live' || !ticket || !paidProvider(ticket.provider) || !runner.available(ticket.provider)) {
      throw new Error('一次性扩容要求当前可用且梯度允许的原付费模型');
    }
    if(!Number.isSafeInteger(input.retryOutputTokens) || !Number.isSafeInteger(limit) || input.retryOutputTokens<1 ||
        (lastCap!==undefined && (input.retryOutputTokens<lastCap || (!allowSameCap && input.retryOutputTokens===lastCap))) || input.retryOutputTokens>limit) {
      throw new Error('本次输出上限须高于原上限且不超过已验证的模型恢复上限');
    }
    return {from:ticket.id,ticket:ticket.id,candidateRevision:input.candidateRevision,
      outputTokens:input.retryOutputTokens,previousOutputTokens:lastCap};
  }

  function outputEnvelopeRetry(run,task,input) {
    const retry=approvedPaidOutputRetry(run,'actor',task.attempts.at(-1),input);
    const pin=activeActorRecovery(run,task);
    if(pin && pin.ticket!==retry.ticket) throw new Error('一次性扩容不能改变任务的 Actor 恢复档');
    checkActorRetryCandidate(run,task,input.candidateRevision);
    return retry;
  }

  function ownsCriticWireRecovery(run,dutyId) {
    return Boolean(dutyId && run.designerDuty?.id===dutyId && run.designerDuty.state==='active' &&
      Date.parse(run.designerDuty.deadline)>Date.now());
  }

  function matchesCriticRecovery(run,plan,task,retry) {
    if(retry?.disableDeepSeekThinking && !ownsCriticWireRecovery(run,retry.dutyId)) return false;
    if(!retry || retry.planRev!==plan?.rev || task?.candidateArtifact?.attemptId!==retry.actorAttemptId ||
        task?.candidateArtifact?.revision!==retry.candidateRevision) return false;
    try {
      reviewedCandidate(run,plan,task);
      return true;
    } catch {return false;}
  }

  function startCriticOutputRetry(run,plan,task,input,dutyId) {
    const failed=task?.attempts.at(-1);
    const block=run.humanBlock;
    const previous=task?.criticOutputRetry;
    const unknown=block?.code==='critic-receipt-unknown' && previous?.state==='receipt-unknown' &&
      previous.dispatchedAttemptId===failed?.id && failed?.status==='interrupted';
    if(run.state!=='waiting' || run.resumeState!=='executing' || [...inFlight.values()].includes(run.id) ||
        plan?.rev!==input.planRev || task?.state!=='submitted' || !run.candidateExecution || task.output==='report' ||
        failed?.phase!=='critic' || failed.id!==input.attemptId ||
        block?.role!=='critic' || block.taskId!==task.id || block.attemptId!==failed.id ||
        (!unknown && (failed.status!=='error' || block.code!==failed.diagnostic?.code ||
        !['http-output-truncated','http-output-cap-invalid-json'].includes(failed.diagnostic?.code)))) {
      throw new Error('只允许恢复当前因输出截断暂停的代码评审');
    }
    if(!/^[a-f0-9]{40}$/.test(input.candidateRevision ?? '') || input.candidateRevision!==failed.reviewedRevision ||
        !matchesCriticRecovery(run,plan,task,{planRev:plan.rev,actorAttemptId:failed.actorAttemptId,candidateRevision:input.candidateRevision})) {
      throw new Error('评审重试必须绑定失败评审原先对应的 Actor 和完整候选 SHA');
    }
    let recovery;
    if(input.retryWithoutThinking!==undefined) {
      if(input.retryWithoutThinking!==true || !ownsCriticWireRecovery(run,dutyId) || input.actorAttemptId!==failed.actorAttemptId) {
        throw new Error('关闭思考的评审重试须由当前代班明确授权并绑定原 Actor 尝试');
      }
      const ticket=roleChoices(run,'critic').find(item=>item.id===failed.ticket && item.provider===failed.provider &&
        item.model===failed.model && item.effort===failed.effort);
      if(run.mode!=='live' || ticket?.provider!=='deepseek' || ticket.model!=='deepseek-flash' ||
          !['low','high','max'].includes(ticket.effort) || !runner.available(ticket.provider) ||
          failed.request?.thinking==='disabled' || failed.outputRetry?.disableDeepSeekThinking) {
        throw new Error('只允许对仍可用、梯度允许且原本开启思考的 DeepSeek Flash Critic 关闭思考');
      }
      const envelope=input.retryOutputTokens===undefined ? {} :
        approvedPaidOutputRetry(run,'critic',failed,input,{allowSameCap:true});
      recovery={from:ticket.id,ticket:ticket.id,candidateRevision:input.candidateRevision,...envelope,
        disableDeepSeekThinking:true,dutyId,sourceBrowserEvidenceId:failed.browser?.evidenceId};
    } else {
      if(input.actorAttemptId!==undefined) throw new Error('Actor 尝试仅用于授权关闭思考的评审重试');
      recovery=unknown && input.retryOutputTokens===undefined && previous.effectiveOutputTokens==null
        ? {from:previous.ticket,ticket:previous.ticket,candidateRevision:input.candidateRevision}
        : approvedPaidOutputRetry(run,'critic',failed,input,{allowSameCap:unknown});
      if(unknown) recovery.confirmedUnknownReceipt=true;
      if(unknown && previous.disableDeepSeekThinking && ownsCriticWireRecovery(run,dutyId)) {
        Object.assign(recovery,{disableDeepSeekThinking:true,dutyId:previous.dutyId,
          sourceBrowserEvidenceId:previous.sourceBrowserEvidenceId});
      }
    }
    if(previous) (task.criticOutputRetryHistory ??= []).push(previous);
    task.criticOutputRetry={...recovery,id:randomUUID(),state:'authorized',
      planRev:plan.rev,actorAttemptId:failed.actorAttemptId,failedAttemptId:failed.id,note:required(input.note,'评审恢复依据',2000)};
    run.state='executing';
    run.notice='';
    delete run.resumeState;
    delete run.humanBlock;
    event(run,task.id+(recovery.disableDeepSeekThinking ? ' · 已登记原候选的单次关闭思考评审' :
      ' · 已登记原候选的评审扩容重试'),{kind:'critic-output-retry',severity:'success',taskId:task.id,
      attemptId:failed.id,role:'critic'});
    save(run);
    return run;
  }

  function nonThinkingCandidateProof(run,plan,task,revision) {
    if(!run.candidateExecution || task?.output==='report' || task?.candidateArtifact?.revision!==revision) return;
    let artifact;
    try {artifact=reviewedCandidate(run,plan,task);} catch {return;}
    const source=task.attempts.find(item=>item.id===artifact.attemptId && item.phase==='actor' &&
      item.planSeq===plan.rev && item.provider==='deepseek' && item.model==='deepseek-flash' &&
      item.request?.thinking==='disabled' && (item.outputRetry?.disableDeepSeekThinking || item.actorRecoveryThinking==='disabled'));
    const review=source && task.attempts.findLast(item=>item.phase==='critic' && item.planSeq===plan.rev &&
      item.actorAttemptId===source.id && item.reviewedRevision===revision);
    if(review?.status==='finished' && review.accepted===false) return {source,review};
  }

  function matchesActorOutputRetry(run,plan,task,retry) {
    if(retry.candidateRevision && retry.candidateRevision!==actorCandidateHead(run,task)) return false;
    if(!retry.keepWithoutThinkingForRework) return true;
    const proof=nonThinkingCandidateProof(run,plan,task,retry.candidateRevision);
    return proof?.source.id===retry.sourceActorAttemptId && proof?.review.id===retry.rejectedCriticAttemptId &&
      proof?.source.ticket===retry.ticket;
  }

  function deepSeekNonThinkingRetry(run,task,input) {
    const failed=task.attempts.at(-1);
    const ticket=roleChoices(run,'actor').find(item=>item.id===failed.ticket &&
      item.provider===failed.provider && item.model===failed.model && item.effort===failed.effort);
    if(run.mode!=='live' || !ticket || ticket.provider!=='deepseek' || ticket.model!=='deepseek-flash' ||
        !['low','high','max'].includes(ticket.effort) || !runner.available(ticket.provider) ||
        failed.request?.thinking==='disabled' || failed.outputRetry?.disableDeepSeekThinking) {
      throw new Error('只允许对仍可用、梯度允许且原本开启思考的 DeepSeek Flash Actor 关闭思考');
    }
    checkActorRetryCandidate(run,task,input.candidateRevision);
    const retry={from:ticket.id,ticket:ticket.id,candidateRevision:input.candidateRevision,disableDeepSeekThinking:true};
    if(!input.keepWithoutThinkingForRework) return retry;
    const plan=run.plans.at(-1);
    const proof=nonThinkingCandidateProof(run,plan,task,input.candidateRevision);
    if(!proof) throw new Error('须匹配本计划内关闭思考产出的原候选及其独立退回回执');
    const prior=roleChoices(run,'actor').find(item=>item.id===proof.source.ticket && item.provider===proof.source.provider &&
      item.model===proof.source.model && item.effort===proof.source.effort);
    const current=activeActorRecovery(run,task);
    if(!prior || !runner.available(prior.provider) || (current && current.ticket!==prior.id)) {
      throw new Error('原关闭思考的 Actor 档位已不可用、超出梯度或与当前恢复档冲突');
    }
    return {...retry,ticket:prior.id,keepWithoutThinkingForRework:true,
      sourceActorAttemptId:proof.source.id,rejectedCriticAttemptId:proof.review.id};
  }

  const actorOutputRetry=steering=>steering?.retryAtDefault ?? steering?.retryOutputEnvelope ?? steering?.retryWithoutThinking;

  function outputRetryProfile(run,retry,allowed,normalProfile) {
    if(!retry) return;
    const candidate=allowed.find(ticket=>ticket.id===retry.ticket && runner.available(ticket.provider));
    if(!candidate) return;
    if(retry.disableDeepSeekThinking) {
      return (retry.keepWithoutThinkingForRework || candidate.id===normalProfile?.id) &&
        candidate.provider==='deepseek' && candidate.model==='deepseek-flash' &&
        (!retry.outputTokens || retry.outputTokens<=runner.paidOutputRecoveryLimit?.(candidate.provider,candidate.model)) ? candidate : undefined;
    }
    if(retry.confirmedUnknownReceipt && !retry.outputTokens) return candidate.id===normalProfile?.id ? candidate : undefined;
    return retry.outputTokens ?
      (candidate.id===normalProfile?.id && retry.outputTokens<=runner.paidOutputRecoveryLimit?.(candidate.provider,candidate.model) ? candidate : undefined) :
      (candidate.id===run.policy?.roles.actor.ticket ? candidate : undefined);
  }

  function defaultActorRetry(run,task,input) {
    const failed=task.attempts.at(-1);
    const choices=roleChoices(run,'actor');
    const defaultTicket=run.policy?.roles.actor.ticket;
    const failedIndex=choices.findIndex(ticket=>ticket.id===failed.ticket);
    const defaultIndex=choices.findIndex(ticket=>ticket.id===defaultTicket);
    if(run.mode!=='live' || failedIndex<0 || defaultIndex<=failedIndex || !runner.available(choices[defaultIndex].provider)) {
      throw new Error('一次性重试要求当前可用且低于失败模型的 Actor 默认档');
    }
    checkActorRetryCandidate(run,task,input.candidateRevision);
    return {from:failed.ticket,ticket:defaultTicket,candidateRevision:input.candidateRevision,
      ...(input.keepDefaultForRework ? {keepDefaultForRework:true} : {})};
  }

  function featureMeter(run) {
    const limits=run.policy?.feature;
    if(!limits) return;
    const seen=new Set();
    let tokens=0,costMicros=0,heldTokens=0,heldCost=0,reservedTokens=0,reservedCost=0,first=run;
    for(let epoch=run;epoch;epoch=epoch.previousId?get(epoch.previousId):null) {
      first=epoch;
      const tasks=epoch.plans.flatMap(plan=>plan.tasks).concat(epoch.closeout?.repair??[]);
      for(const a of [...epoch.plannerAttempts,...tasks.flatMap(t=>t.attempts)].reverse()) {
        if(seen.has(a.id)) continue;
        seen.add(a.id);
        if(a.status==='running') {
          reservedTokens+=a.protection?.tokens??0;
          reservedCost+=a.protection?.costMicros??0;
          continue;
        }
        const calls=modelRequests([a],epoch);
        const reported=calls.reduce((sum,c)=>sum+(c.tokens.total??0),0);
        tokens+=reported;
        heldTokens+=Math.max(0,(a.accountedTokens??0)-reported);
        heldCost+=a.costLedger?.filter(x=>x.state==='reserved').reduce((s,x)=>s+x.amountMicros,0)??0;
        costMicros+=a.costLedger?.length ? a.costLedger.filter(x=>x.state==='settled').reduce((s,x)=>s+x.amountMicros,0) : calls.reduce((sum,c)=>sum+(paidProvider(c.provider)?
          paidUsageMicros(c.provider,c.model,{input_tokens:c.tokens.input,output_tokens:c.tokens.output,cached_input_tokens:c.tokens.cached},c.pricingSnapshot)??0:0),0);
      }
    }
    const start=Date.parse(first.events[0]?.at);
    const end=Date.parse(run.audit?.accepted?run.audit.at:'') || Date.now();
    const seconds=Math.max(0,(end-start)/1000);
    const hit=Object.entries({seconds,tokens:tokens+heldTokens,costMicros:costMicros+heldCost}).find(([key,n])=>limits[key] && n>=limits[key])?.[0];
    return {start,seconds,tokens,costMicros,limits,hit,heldTokens,heldCost,reservedTokens:reservedTokens+heldTokens,reservedCost:reservedCost+heldCost,concurrency:featureSlots.used(run.id)};
  }
  function claim(run, phase, task) {
    if(phase==='actor' && task.missingInputs?.length) {
      const message='派工前缺少资料：'+task.missingInputs.join('、');
      task.evidenceBlock={id:randomUUID(),message};
      task.state='transport_wait';
      task.infrastructureRetry=true;
      event(run,task.id+' · '+message,{kind:'verification-blocked',severity:'error',taskId:task.id});
      save(run);
      return null;
    }
    if (phase==='actor' && run.candidateExecution && task.output!=='report' && task!==run.closeout?.repair) {
      try { checkCandidateBuild(); }
      catch(error) {
        holdBuild(run,task,error);
        save(run);
        return null;
      }
    }
    const role=run.policy?.roles[phase];
    const allowed=roleChoices(run,phase);
    const steering=run.steering;
    const plan=run.plans.at(-1);
    const requestedRetry=phase==='critic' && task!==run.closeout?.repair ? task?.criticOutputRetry :
      (phase==='actor' && steering?.taskId===task.id && steering.planRev===plan?.rev && ['repair','repairing'].includes(steering.status)
        ? actorOutputRetry(steering) : undefined);
    const retry=requestedRetry && !requestedRetry.dispatchedAttemptId ? requestedRetry : undefined;
    const recovery=phase==='actor' && activeActorRecovery(run,task);
    const recoveryProfile=recovery && allowed.find(ticket=>ticket.id===recovery.ticket && runner.available(ticket.provider));
    const override=task?.routing?.[phase];
    const candidate=typeof override?.reason==='string' && override.reason.trim() && allowed.find(ticket=>ticket.id===override.ticket && ticket.id!==role.ticket && runner.available(ticket.provider));
    const escalation=task?.escalations?.[phase];
    const raised=allowed.find(ticket=>ticket.id===escalation?.to && runner.available(ticket.provider));
    const normalProfile=recoveryProfile || raised || candidate || allowed.find(ticket=>ticket.id===role.ticket) || role;
    const retryProfile=outputRetryProfile(run,retry,allowed,normalProfile);
    const retryMatches=retry && (phase==='critic' ? matchesCriticRecovery(run,plan,task,retry) :
      matchesActorOutputRetry(run,plan,task,retry));
    if((retry && (!retryProfile || !retryMatches)) ||
        (recovery && !recoveryProfile)) {
      run.resumeState=run.state;
      run.state='waiting';
      run.notice=retry ? '一次性重试的档位、输出上限或候选已变化，请核对原登记' :
        '该任务的 Actor 恢复档已不可用或超出梯度上限，请核对原登记';
      event(run,run.notice);
      save(run);
      return null;
    }
    const picture=phase==='critic' && task?.pictureProof;
    const visual=picture && allowed.find(p=>p.id===picture.ticket && p.provider==='codex' && runner.available(p.provider));
    if(picture&&!visual){
      run.resumeState=run.state;run.state='waiting';run.notice='图证需要可用且在当前 Critic 上限内的读图模型';save(run);return null;
    }
    const profile=visual || retryProfile || normalProfile;
    const routingReason=visual ? '本任务图证复评 · 需要读图能力' : retryProfile && retry.disableDeepSeekThinking ?
      (retry.keepWithoutThinkingForRework ? '任务恢复关闭 DeepSeek 思考 · '+retry.from+' → '+retry.ticket :
        '输出截断后一次性关闭 DeepSeek 思考 · '+retry.ticket) :
      retryProfile ? (retry.outputTokens ? '输出截断后一次性扩容 · '+retry.previousOutputTokens+' → '+retry.outputTokens+' tokens' :
      '输出截断后一次性重试 · '+retry.from+' → '+retry.ticket) :
      recoveryProfile ? '任务恢复返工 · '+recovery.ticket+
        (recovery.disableDeepSeekThinking ? ' · 关闭 DeepSeek 思考' : '')+' · 授权 '+recovery.feedbackId : raised ? '失败后提档 · '+escalation.reason : candidate ? '任务覆盖 · ' + override.reason.trim() : override && override.ticket!==role?.ticket ? '任务覆盖未采用（超出角色上限或连接未配置），使用本 Feature 默认' : run.dispatchRev>1 ? '本 Feature 调度默认' : '全局默认';
    const provider=run.mode==='fixed' ? 'fixed' : profile?.provider ?? run.routes[phase];
    if (phase==='planner' && run.designAmendment?.status==='planning' && provider!=='codex') {
      run.state='needs_design';run.notice='设计补充需要 Codex Planner';save(run);return null;
    }
    if (!runner.available(provider)) {
      run.resumeState = run.state;
      run.state = 'waiting';
      run.notice = '等待 ' + provider + ' 配置';
      const missing=event(run,run.notice,{kind:'execution-paused',severity:'error',taskId:task?.id,role:phase});
      run.humanBlock={id:'provider:'+phase+':'+provider,kind:'execution-paused',code:'provider-unavailable',
        reason:run.notice,taskId:task?.id,role:phase,eventId:missing.id};
      save(run);
      return null;
    }
    const meter=featureMeter(run);
    const protection={...role?.protection};
    if(meter) {
      if(meter.hit && !run.audit?.accepted) return null;
      const competing=(!run.candidateExecution && task && plan?.tasks.includes(task)) ?
        plan.tasks.filter(t=>!t.missingInputs?.length && (t.state==='submitted'||effectiveTaskState(t,plan.tasks)==='ready')).length : 1;
      const slots=Math.max(1,Math.min(competing,concurrency-inFlight.size,(meter.limits.concurrency||Infinity)-meter.concurrency));
      for(const [key,reserved] of [['tokens',meter.reservedTokens],['costMicros',meter.reservedCost]]) {
        if(!meter.limits[key]) continue;
        const available=meter.limits[key]-meter[key]-reserved;
        if(available<=0) return null;
        protection[key]=Math.min(protection[key]||Infinity,Math.ceil(available/slots));
      }
      if(meter.limits.seconds && !run.audit?.accepted) protection.seconds=Math.min(protection.seconds||Infinity,meter.limits.seconds-meter.seconds);
    }
    const releaseRole=roleSlots.tryAcquire(roleScope(run.id,phase),role?.maxCalls ?? concurrency);
    if(!releaseRole) return null;
    const releaseFeature=featureSlots.tryAcquire(run.id,meter?.limits.concurrency||Infinity);
    if(!releaseFeature) {releaseRole();return null;}
    const releaseSlot=()=>{releaseFeature();releaseRole();};
    const attempt = { id: randomUUID(), operation:phase==='actor' ? 'execute' : phase==='critic' ? 'review' : 'plan', startedAt:new Date().toISOString(), planSeq:run.plans.at(-1)?.rev ?? 0, protection, phase, provider, model:profile?.model, effort:profile?.effort, ticket:profile?.id, routingReason, dispatchRev:run.dispatchRev ?? 1, status: 'running' };
    if(recoveryProfile && !retryProfile) attempt.actorRecoveryFeedbackId=recovery.feedbackId;
    if(recoveryProfile && recovery.disableDeepSeekThinking) attempt.actorRecoveryThinking='disabled';
    if(run.mode==='live') attempt.pricingSnapshot=pricingSnapshotForAttempt();
    run.calls++;
    if (phase === 'planner') {
      if(run.plans.length && run.designAmendment?.status!=='planning') attempt.operation='orchestrate';
      run.plannerInFlight = attempt.id;
      attempt.targetPlanVer=(run.plans.at(-1)?.rev ?? 0)+1;
      run.plannerAttempts.push(attempt);
    } else {
      if(phase==='critic') {
        attempt.actorAttemptId=task.candidateArtifact?.attemptId ?? task.attempts.findLast(item=>item.phase==='actor' && item.status==='finished')?.id;
        attempt.reviewedRevision=task.candidateArtifact?.revision;
      }
      const resumed=task.attempts.at(-1);
      if(resumed?.recovery?.state==='authorized' && resumed.phase===phase) {
        resumed.recovery.state='dispatched';
        resumed.recovery.dispatchedAttemptId=attempt.id;
        attempt.resumesAttemptId=resumed.id;
      }
      task.attempts.push(attempt);
      task.state = phase === 'actor' ? 'acting' : 'reviewing';
      if(phase==='actor' && run.steering?.taskId===task.id && run.steering.status==='repair') run.steering.status='repairing';
    }
    save(run);
    return { id: run.id, visionModel:run.policy?.visionModel, phase, provider, profile, releaseSlot, attempt: attempt.id, taskId: task?.id, planRev: run.plans.at(-1)?.rev ?? 0, protection, pricingSnapshot:attempt.pricingSnapshot,
      outputRetry:retry ? {authorizationId:phase==='critic' ? retry.id : steering.id,...retry} : undefined,
      actorWireRecovery:recoveryProfile && recovery.disableDeepSeekThinking ? recovery : undefined };
  }

  const roleSlots=createRoleSlots(),featureSlots=createRoleSlots();
  const roleScope=(id,phase)=>id+':'+phase;
  async function waitForSlot(job) {
    try {
      const release=await roleSlots.acquire(roleScope(job.id,job.phase),
        ()=>get(job.id).policy?.roles[job.phase].maxCalls ?? concurrency,job.executionSignal);
      try {
        const free=await featureSlots.acquire(job.id,()=>get(job.id).policy?.feature?.concurrency||Infinity,job.executionSignal);
        return ()=>{free();release();};
      }catch(e){release();throw e;}
    } catch(error) {
      if(job.deadline?.aborted && !job.signal.aborted) throw deadlineFailure(job,error);
      throw error;
    }
  }

  function startExecution(job) {
    job.tokensUsed=0;
    const seconds=job.protection?.seconds;
    job.deadlineMs=seconds ? seconds*1000 : runner.executionTimeoutMs?.(job.provider,job.profile);
    job.expiresAt=job.deadlineMs ? performance.now()+job.deadlineMs : undefined;
    if(job.deadlineMs) {
      const controller=new AbortController();
      const arm=()=>{
        const remaining=job.expiresAt-performance.now();
        if(remaining<=0) controller.abort(new DOMException('Execution deadline exceeded','TimeoutError'));
        else job.deadlineTimer=setTimeout(arm,Math.min(Math.ceil(remaining),0x7fff_ffff)).unref();
      };
      arm();
      job.deadline=controller.signal;
    }
    job.executionSignal=job.deadline ? AbortSignal.any([job.signal,job.deadline]) : job.signal;
  }

  function deadlineFailure(job,error,provider=job.provider) {
    const metrics={usage:error?.usage,request:error?.request,requestNotDispatched:error?.requestNotDispatched};
    if(job.protection?.seconds) return protectionFailure('time',job.protection.seconds,metrics);
    const code=provider==='codex' ? 'cli-timeout' : 'http-timeout';
    const message='同一次角色执行的请求等待时间已用完';
    return Object.assign(new Error(message),metrics,{diagnostic:{code,message}});
  }

  function usageTokens(usage) {
    const input=usage?.input_tokens ?? usage?.prompt_tokens;
    const output=usage?.output_tokens ?? usage?.completion_tokens;
    return usage?.total_tokens ?? (Number.isSafeInteger(input) && Number.isSafeInteger(output) ? input+output : undefined);
  }

  const delegatedAgents=createAgentPool({maxRunning:Infinity});

  db.exec('CREATE TABLE IF NOT EXISTS visual_catalog(provider TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const visionOptions=()=>{
    const declared=db.prepare('SELECT provider,body FROM visual_catalog').all();
    const rows=declared.flatMap(({provider,body})=>JSON.parse(body).map(m=>({...m,provider})));
    const options=[...new Set(['deepseek-flash','Qwen/Qwen3.5-35B-A3B',...visionModels])].map(model=>({
    id:'vision:'+model,model,provider:model==='deepseek-flash'?'deepseek':'siliconflow',label:'看图 · '+model
  }));
    const valid=options.filter(t=>!rows.some(m=>m.model===t.model&&m.provider===t.provider&&m.imageInput===false));
    for(const m of rows.filter(m=>m.imageInput)){
      if(valid.some(t=>t.provider===m.provider&&t.model===m.model))continue;
      for(const effort of (m.provider==='codex'&&m.efforts?.length?m.efforts:[null])){
        const value=m.provider+':'+m.model+(effort?':'+effort:'');
        valid.push({id:'vision:'+value,value,model:m.model,effort,provider:m.provider,label:'看图 · '+m.model+(effort?' · '+effort:'')});
      }
    }
    return valid;
  };
  const visionTickets=job=>visionOptions().filter(t=>(job.visionModel===undefined?visionModels.includes(t.model):job.visionModel===(t.value??t.model))&&runner.available(t.provider));
  async function delegate(job, context, requests, initialUsage, initialRequest) {
    const list=Array.isArray(requests) ? requests : [requests];
    if (!list.length) throw new Error('委派至少需要一个子任务');
    const trace={ticket:list[0]?.ticket,reason:list[0]?.reason,calls:0,helpers:[],status:'running',continuationStarted:false};
    const current=()=>{
      job.signal?.throwIfAborted();
      const run=get(job.id);
      if (!ACTIVE.has(run.state) && run.state!=='steering_pending') throw new Error('当前版本已暂停，取消子任务');
      const task=run.plans.at(-1)?.tasks.find(item=>item.id===job.taskId);
      const attempt=(task?.attempts ?? run.plannerAttempts).at(-1);
      if (attempt?.id!==job.attempt) throw new Error('当前会话已失效');
      attempt.delegation=trace;
      return {run,task,attempt};
    };
    const first=current();
    first.attempt.primaryOutcome='finished';
    first.attempt.usage=initialUsage;
    first.attempt.request=initialRequest;
    save(first.run);
    job.releaseSlot();
    const results=[];
    for (const item of list) {
      if (job.finalizeReason || job.costReached || (job.protection?.tokens && job.tokensUsed>=job.protection.tokens)) break;
      const {run}=current();
      const vision=context.visualSources && visionTickets(job).find(t=>t.id===item?.ticket);
      const profile=vision??helpersFor(run,job).find(ticket=>ticket.id===item?.ticket);
      const instruction=typeof item?.instruction==='string' ? item.instruction.trim() : '';
      const reason=typeof item?.reason==='string' ? item.reason.trim() : '';
      if (!profile || !instruction || !reason) {
        results.push({error:'子任务说明无效、模型超出主会话档位或连接未配置'});
        continue;
      }
      if(paidProvider(job.provider) && (job.protection?.costMicros || (job.protection?.tokens && runner.paidRequestShape))) {
        const hold=handoffHold(job,context,results.length===1?results[0]:results);
        if((job.protection.costMicros && hold.cost>=job.protection.costMicros-costUsed(job)) ||
            (job.protection.tokens && hold.tokens>=job.protection.tokens-job.tokensUsed)) break;
        job.handoffHold=hold;
      }
      const finish=async()=>{
        const release=await waitForSlot(job);
        try {
          if(job.finalizeReason || job.costReached || (job.protection?.tokens && job.tokensUsed>=job.protection.tokens)) {
            return {error:'已触发执行保护'};
          }
          const live=current().run;
          const helper={ticket:profile.id,provider:profile.provider,model:profile.model,effort:profile.effort,reason,status:'running'};
          trace.helpers.push(helper);
          trace.calls++;
          live.calls++;
          save(live);
          try {
            const child=delegatedAgents.start(job.attempt,()=>runProtected(job,vision?{
              visualHelper:true,visualSources:context.visualSources,loadVisual:context.loadVisual,
              helperInstruction:instruction,modelProfile:profile,executionProtection:context.executionProtection
            }:{...context,modelProfile:profile,
              choices:[],mountedSkills:undefined,candidate:undefined,helperInstruction:instruction},profile.provider));
            const out=await delegatedAgents.result(job.attempt,child.id);
            helper.usage=out.usage;helper.request=out.request;
            const report=required(out.report,'子任务报告',Infinity);
            if(vision){
              helper.visualSources=context.visualSources;
              helper.observed=out.observed===true && context.visualSources.every(s=>mentionsImage(report,s.id));
              if(!helper.observed)throw Error('视觉子代理未能逐图确认');
              helper.marks=validMarks(out.marks,context.visualSources);
            }
            helper.status='finished';
            helper.report=report;
            save(current().run);
            return {report};
          } catch(error) {
            job.signal?.throwIfAborted();
            helper.usage ??= error.usage;helper.request ??= error.request;
            helper.diagnostic=error.diagnostic;
            helper.status=error.requestNotDispatched?'denied':'error';helper.error=error.message;
            const live=current().run;
            if(error.requestNotDispatched) {helper.requestDispatched=false; trace.calls--;live.calls--;}
            save(live);
            return {error:error.message};
          }
        } finally {release();}
      };
      const pending=finish();
      pending.catch(()=>{});
      // A token-limited swarm admits the next helper only after settling the previous one.
      results.push(job.protection?.tokens || job.protection?.costMicros ? await pending : pending);
    }
    const evidence=await Promise.all(results);
    job.releaseSlot=await waitForSlot(job);
    const {run,task}=current();
    const tokenCap=job.protection?.tokens && job.tokensUsed>=job.protection.tokens;
    if ((tokenCap || job.costReached) && job.phase!=='actor') {
      trace.status='error';save(run);
      throw job.costReached ? costFailure(job) : protectionFailure('tokens',job.protection.tokens);
    }
    const only=evidence.length===1 ? evidence[0] : evidence;
    run.calls++;trace.calls++;trace.continuationStarted=true;trace.status=trace.helpers.length?'finished':'denied';
    save(run);
    try {
      return await runProtected(job,{...context,choices:[],delegatedEvidence:only,
        finalizeOnly:Boolean(tokenCap || job.finalizeReason || job.costReached)},job.provider);
    } catch(error) {
      if(error.requestNotDispatched && !job.signal?.aborted) {
        const live=current().run;
        trace.continuationStarted=false;trace.calls--;live.calls--;
        save(live);
      }
      throw error;
    }
  }

  function inputRecovery(run,task,attemptId){
    const a=task?.attempts.at(-1);
    if(run.state!=='waiting'||run.resumeState!=='executing'||!task||task.state!=='ready'||
      !a||a.id!==attemptId||a.phase!=='actor'||a.status!=='error'||a.request||
      a.error!=='可编辑源文件总大小超过候选输入限制'||run.humanBlock?.attemptId!==attemptId||
      run.humanBlock.taskId!==task.id||run.humanBlock.role!=='actor'||!candidateExecutor||
      run.candidateExecution!==candidateExecutor.fingerprint||run.browserProfile!==browserVerifier?.fingerprint)return;
    try{
      const head=actorCandidateHead(run,task);
      if(head!==run.candidateHead||task.candidateArtifact?.revision!==head)return;
      let executor=task.checkout?candidateExecutor.inWorkspace(task.checkout.path):candidateExecutor;
      const scope=candidateTaskScopes.get(task.id);
      if(scope)executor=executor.scoped(scope.files,scope.anchorBytes);
      const {editable}=executor.input(task.checkout??run.candidateBase,head);
      return {inputReady:true,revision:head,bytes:editable.reduce((n,f)=>n+Buffer.byteLength(f.content),0)};
    }catch{return;}
  }
  function browserRecovery(run,task,attemptId){
    const a=task?.attempts.at(-1);
    if(!browserVerifier?.resolvePolicy || run.browserProfile!==browserVerifier.fingerprint ||
       run.candidateExecution!==candidateExecutor?.fingerprint || run.state!=='waiting'||run.resumeState!=='executing'||
       run.humanBlock?.attemptId!==attemptId||run.humanBlock.taskId!==task?.id||run.humanBlock.role!=='critic'||
       task.state!=='submitted'||a?.id!==attemptId||a.phase!=='critic'||a.status!=='error'||a.browser||a.request||
       a.error!=='Missing registered browser policy for '+task.id)return;
    try{
      const artifact=reviewedCandidate(run,run.plans.at(-1),task);
      if(artifact.attemptId===a.actorAttemptId && artifact.revision===a.reviewedRevision && artifact.revision===run.candidateHead)
        return {policyKey:browserVerifier.resolvePolicy(task.id),scene:browserVerifier.browserScope,revision:artifact.revision,actorAttemptId:artifact.attemptId};
    }catch{return;}
  }

  function reviewedCandidate(run,plan,task) {
    const artifact=task?.candidateArtifact;
    if (!artifact || artifact.runId!==run.id || artifact.designRev!==run.designRev ||
        artifact.planRev!==(task.originPlanRev ?? plan.rev) || artifact.taskId!==task.id ||
        !task.attempts.some(attempt=>attempt.id===artifact.attemptId && attempt.phase==='actor' &&
          attempt.status==='finished' && attempt.provider!== 'operator' && attempt.revision===artifact.revision)) {
      throw new Error('找不到当前任务的工厂 Actor 执行回执');
    }
    return artifact;
  }

  function holdBuild(run,task,error) {
    task.infrastructureRetry=true;
    task.state='build_wait';
    task.buildBlock={id:randomUUID(),...(error.diagnostic ?? {code:'candidate-build-runtime',message:error.message})};
    event(run,task.id+' · '+task.buildBlock.message,{kind:'build-blocked',severity:'error',taskId:task.id,attemptId:task.attempts.at(-1)?.id});
  }

  function recordCandidateDelivery(run,plan,task,attempt,executor,checkout,output,expiresAt) {
    const lastReview=task.attempts.findLast(a=>a.phase==='critic');
    const noChanges=output.edits===undefined||Array.isArray(output.edits)&&output.edits.length===0;
    const allowReport=lastReview&&(lastReview.failure?.actorRemedy?.kind==='report'||task.reportRepair===lastReview.id);
    if(output.reuseRevision!==undefined || noChanges && allowReport){
      const artifact=reviewedCandidate(run,plan,task);
      const review=lastReview;
      if(!noChanges || (output.reuseRevision!==undefined && output.reuseRevision!==checkout.head) || artifact.revision!==checkout.head ||
         review?.reviewedRevision!==checkout.head || review.actorAttemptId!==artifact.attemptId ||
         !allowReport)
        throw Error('报告修订必须绑定原评审和未改动的候选，不能混入编辑');
      executor.evidence(task.checkout??run.candidateBase,artifact);
      attempt.revision=artifact.revision;
      attempt.reusesActorAttempt=artifact.attemptId;
      task.candidateArtifact={...artifact,attemptId:attempt.id};
      event(run,task.id+' · Actor 修订报告，沿用候选 '+artifact.revision.slice(0,12),{taskId:task.id,attemptId:attempt.id,role:'actor'});
      return;
    }
    const result=executor.apply(checkout,output.edits,task.id,{expiresAt});
    const artifact={...result,runId:run.id,designRev:run.designRev,planRev:plan.rev,taskId:task.id,attemptId:attempt.id};
    task.candidateArtifact=artifact;
    delete task.originPlanRev;
    task.revision=attempt.revision=artifact.revision;
    if(!run.lifecycle) run.candidateHead=artifact.revision;
    event(run,task.id+' · Actor 候选 '+artifact.revision.slice(0,12)+' 已通过预登记检查',{taskId:task.id,attemptId:attempt.id,role:'actor'});
  }

  function rejectCandidate(run,task,message) {
    task.feedback=message;
    if(task.redoes<run.maxRedoes) {
      task.redoes++;
      task.state='ready';
      event(run,task.id+' · 候选检查退回 Actor：'+message);
    } else {
      task.state='failed';
      task.deliveryFailure={stage:'候选检查',reason:message,
        route:escalate('controller','invalid-delivery',task.attempts.at(-1).id)};
      if(run.steering?.taskId===task.id && run.steering.status==='repairing') run.steering.status='blocked';
      event(run,task.id+' · 候选检查返工额度已用完');
    }
  }

  function protectionFailure(kind, limit, metrics={}) {
    const label=kind==='time' ? '时间限制 '+limit+' 秒' : kind==='tokens' ? 'Token 限制 '+limit : kind==='cost' ? '费用限制 USD '+(limit/1e6).toFixed(6) : '轮次限制 '+limit+' 轮';
    const diagnostic={code:'execution-protection-'+kind,message:'达到'+label};
    return Object.assign(new Error(diagnostic.message),metrics,{diagnostic});
  }


  const paidProvider=provider=>provider==='deepseek' || provider==='siliconflow';
  const costUsed=job=>(job.costLedger ?? []).reduce((total,item)=>total+item.amountMicros,0);
  function paidShape(job,context,provider) {
    return runner.paidRequestShape?.(job.phase,context,provider) ?? {
      model:context.modelProfile?.model,inputTokens:Buffer.byteLength(JSON.stringify(context),'utf8')+128,outputCap:Infinity,
    };
  }
  function recordCost(job) {
    const run=get(job.id);
    const task=run.plans.at(-1)?.tasks.find(item=>item.id===job.taskId) ??
      (job.taskId && run.closeout?.repair?.id===job.taskId ? run.closeout.repair : undefined);
    const attempt=(task?.attempts ?? run.plannerAttempts).find(item=>item.id===job.attempt);
    if(attempt) {
      attempt.costLedger=job.costLedger;
      attempt.costCloseoutHoldMicros=job.finalCostHold ?? 0;
      save(run);
    }
  }
  function costFailure(job,reason,{notDispatched=false}={}) {
    job.costReached=true;
    const error=protectionFailure('cost',job.protection.costMicros);
    if(reason) error.message=error.diagnostic.message+=' · '+reason;
    if(notDispatched) error.requestNotDispatched=true;
    return error;
  }

  function consumeOutputRetry(job,effectiveCap) {
    const run=get(job.id);
    const plan=run.plans.at(-1);
    const task=plan?.tasks.find(item=>item.id===job.taskId);
    const attempt=task?.attempts.at(-1);
    const steering=run.steering;
    const critic=job.phase==='critic';
    const retry=critic ? task?.criticOutputRetry : actorOutputRetry(steering);
    const authorizationId=critic ? retry?.id : steering?.id;
    const matches=retry && (critic ? matchesCriticRecovery(run,plan,task,retry) &&
      attempt?.actorAttemptId===retry.actorAttemptId && attempt?.reviewedRevision===retry.candidateRevision :
      matchesActorOutputRetry(run,plan,task,retry));
    if(!['executing','steering_pending'].includes(run.state) || plan?.rev!==job.planRev ||
        attempt?.id!==job.attempt || attempt.status!=='running' || authorizationId!==job.outputRetry.authorizationId ||
        !matches || retry.dispatchedAttemptId || !outputRetryProfile(run,retry,roleChoices(run,job.phase),job.profile)) {
      throw Object.assign(new Error('一次性重试已失效，未发送请求'),{requestNotDispatched:true});
    }
    retry.dispatchedAttemptId=job.attempt;
    if(critic) Object.assign(retry,{state:'dispatched',dispatchedAt:new Date().toISOString(),effectiveOutputTokens:effectiveCap});
    attempt.outputRetry={failedAttemptId:critic ? retry.failedAttemptId : steering.attemptId,from:retry.from,ticket:retry.ticket,
      candidateRevision:retry.candidateRevision,...(retry.keepDefaultForRework ? {keepDefaultForRework:true} : {}),
      ...(retry.disableDeepSeekThinking ? {disableDeepSeekThinking:true} : {}),
      ...(retry.keepWithoutThinkingForRework ? {keepWithoutThinkingForRework:true,sourceActorAttemptId:retry.sourceActorAttemptId,
        rejectedCriticAttemptId:retry.rejectedCriticAttemptId} : {}),
      ...(critic ? {authorizationId,actorAttemptId:retry.actorAttemptId} : {}),
      ...(critic && retry.disableDeepSeekThinking ? {dutyId:retry.dutyId,sourceBrowserEvidenceId:retry.sourceBrowserEvidenceId} : {}),
      ...(retry.outputTokens ? {previousOutputTokens:retry.previousOutputTokens,approvedOutputTokens:retry.outputTokens,effectiveOutputTokens:effectiveCap} : {})};
    if(!critic && ((retry.keepDefaultForRework && !activeActorRecovery(run,task)) || retry.keepWithoutThinkingForRework)) {
      task.actorRecovery={planRev:plan.rev,ticket:retry.ticket,feedbackId:steering.id,
        authorizedAttemptId:job.attempt,failedAttemptId:steering.attemptId,candidateRevision:retry.candidateRevision,
        ...(retry.keepWithoutThinkingForRework ? {disableDeepSeekThinking:true,sourceActorAttemptId:retry.sourceActorAttemptId,
          rejectedCriticAttemptId:retry.rejectedCriticAttemptId} : {})};
      event(run,task.id+' · Actor 返工保持恢复档 '+retry.ticket+
        (retry.keepWithoutThinkingForRework ? ' · 关闭 DeepSeek 思考' : ''),{kind:'actor-recovery-pinned',
        taskId:task.id,attemptId:job.attempt,role:'actor'});
    }
    event(run,task.id+' · '+attempt.routingReason,{kind:'output-retry-dispatched',taskId:task.id,attemptId:attempt.id,role:job.phase});
    save(run);
  }

  function checkActorWireRecovery(job) {
    const run=get(job.id);
    const plan=run.plans.at(-1);
    const task=plan?.tasks.find(item=>item.id===job.taskId);
    const recovery=activeActorRecovery(run,task);
    if(!['executing','steering_pending'].includes(run.state) || plan?.rev!==job.planRev ||
        task?.attempts.at(-1)?.id!==job.attempt || !recovery?.disableDeepSeekThinking ||
        recovery.feedbackId!==job.actorWireRecovery.feedbackId || recovery.ticket!==job.profile.id ||
        !roleChoices(run,'actor').some(ticket=>ticket.id===recovery.ticket && runner.available(ticket.provider))) {
      throw Object.assign(new Error('任务关闭思考的恢复档已变化，未发送请求'),{requestNotDispatched:true});
    }
  }

  function assertOutputRetryIncrease(job,outputCap) {
    if(job.outputRetry?.outputTokens && !job.outputRetry.disableDeepSeekThinking &&
        outputCap<job.outputRetry.previousOutputTokens+(job.outputRetry.confirmedUnknownReceipt ? 0 : 1)) {
      throw Object.assign(new Error('执行保护下的有效输出上限未超过原上限，未发送重试请求'),{requestNotDispatched:true});
    }
  }

  function handoffHold(job,context,evidence) {
    const shape=paidShape(job,{...context,choices:[],finalizeOnly:true,delegatedEvidence:evidence},job.provider);
    // A minimal non-empty report envelope, estimated using the same byte convention as input.
    const output=Buffer.byteLength(JSON.stringify({report:'x'}));
    const rates=paidRatesUsd(job.provider,shape.model,job.pricingSnapshot);
    return {tokens:shape.inputTokens+output,cost:rates ? Math.ceil(shape.inputTokens*rates.input+output*rates.output) : 0};
  }

  function runProtected(job, context, provider=job.provider) {
    const tokenLimit=job.protection?.tokens;
    if(job.deadline?.aborted) throw deadlineFailure(job,{requestNotDispatched:true},provider);
    if (tokenLimit && job.tokensUsed>=tokenLimit) throw protectionFailure('tokens',tokenLimit,{requestNotDispatched:true});
    let boundedContext=tokenLimit ?
      {...context,maxOutputTokens:Math.min(context.maxOutputTokens ?? Infinity,Math.max(1,tokenLimit-job.tokensUsed))} : context;
    const budget=job.protection?.costMicros;
    let reservation;
    let effectiveOutputCap;
    let tokenReservation;
    if(paidProvider(provider)) {
      const shape=paidShape(job,boundedContext,provider);
      const rates=paidRatesUsd(provider,shape.model,job.pricingSnapshot);
      if(budget && !rates) throw costFailure(job,'缺少此模型的计费价目，未发送请求',{notDispatched:true});
      const hold=boundedContext.delegatedEvidence===undefined ? job.handoffHold : undefined;
      let outputCap=Math.min(shape.outputCap,boundedContext.maxOutputTokens ?? Infinity);
      if(tokenLimit && runner.paidRequestShape) {
        const remaining=tokenLimit-job.tokensUsed-shape.inputTokens-(hold?.tokens ?? 0);
        if(remaining<1) throw protectionFailure('tokens',tokenLimit,{requestNotDispatched:true});
        outputCap=Math.min(outputCap,remaining);
        boundedContext={...boundedContext,maxOutputTokens:outputCap};
      }
      if(rates) {
        if(budget) {
          const remaining=budget-costUsed(job)-(hold?.cost ?? 0);
          const input=Math.ceil(shape.inputTokens*rates.input);
          if(remaining<input+Math.ceil(rates.output)) throw costFailure(job,'本次请求的预留金额不足，未发送请求',{notDispatched:true});
          if(rates.output>0) outputCap=Math.min(outputCap,Math.floor((remaining-input)/rates.output));
          boundedContext={...boundedContext,maxOutputTokens:outputCap};
        }
        assertOutputRetryIncrease(job,outputCap);
        if(Number.isFinite(outputCap)) {
          reservation={provider,model:shape.model,kind:boundedContext.helperInstruction?'helper':boundedContext.delegatedEvidence!==undefined?'continuation':'primary',
            inputTokenEstimate:shape.inputTokens,maxOutputTokens:outputCap,
            amountMicros:Math.ceil(shape.inputTokens*rates.input+outputCap*rates.output),state:'reserved'};
          (job.costLedger ??= []).push(reservation);
          recordCost(job);
        }
      }
      if(job.outputRetry?.outputTokens) {
        assertOutputRetryIncrease(job,outputCap);
        boundedContext={...boundedContext,maxOutputTokens:outputCap};
      }
      if(Number.isFinite(outputCap)) tokenReservation=shape.inputTokens+outputCap;
    }
    const account=(usage,{requestNotDispatched}={})=>{
      if(tokenLimit && !requestNotDispatched) job.tokensUsed+=usageTokens(usage) ?? tokenReservation ?? tokenLimit;
      if(!reservation) return;
      if(requestNotDispatched) Object.assign(reservation,{amountMicros:0,state:'released'});
      else {
        const actual=paidUsageMicros(provider,reservation.model,usage,job.pricingSnapshot);
        if(actual!==null) Object.assign(reservation,{amountMicros:actual,state:'settled'});
      }
      recordCost(job);
      if(budget && costUsed(job)>=budget) job.costReached=true;
    };
    if(job.outputRetry && paidProvider(provider)) {
      effectiveOutputCap=reservation?.maxOutputTokens ?? Math.min(
        paidShape(job,boundedContext,provider).outputCap,boundedContext.maxOutputTokens ?? Infinity);
      if(!Number.isFinite(effectiveOutputCap)) effectiveOutputCap=undefined;
    }
    const primary=!context.helperInstruction && context.delegatedEvidence===undefined;
    const beforeRequest=primary && (job.outputRetry || job.actorWireRecovery) ? ()=>{
      job.signal?.throwIfAborted();
      if(job.actorWireRecovery) checkActorWireRecovery(job);
      if(job.outputRetry) consumeOutputRetry(job,effectiveOutputCap ?? boundedContext.maxOutputTokens);
      job.primaryDispatched=true;
    } : undefined;
    if(primary && !beforeRequest) job.primaryDispatched=true;
    const wireOptions=primary && (job.outputRetry?.disableDeepSeekThinking || job.actorWireRecovery)
      ? {disableDeepSeekThinking:true} : {};
    const perform=()=>{
      if(job.deadline) return runTimed(job,{...boundedContext,executionProtection:job.protection},provider,beforeRequest,wireOptions);
      beforeRequest?.();
      return runner(job.phase,boundedContext,provider,{signal:job.signal,...wireOptions});
    };
    if(!reservation && !tokenLimit) return perform();
    return Promise.resolve().then(perform).then(result=>{
      account(result?.usage);
      return result;
    },error=>{
      account(error?.usage,error);
      throw error;
    });
  }

  async function runTimed(job, context, provider,beforeRequest,wireOptions) {
    const deadline=job.deadline;
    const signal=job.executionSignal;
    const expired=()=>deadline?.aborted || performance.now()>=job.expiresAt;
    try {
      signal.throwIfAborted();
      if(expired()) throw Object.assign(deadlineFailure(job,undefined,provider),{requestNotDispatched:true});
      beforeRequest?.();
      const result=await runner(job.phase,context,provider,{signal,sharedDeadline:true,...wireOptions});
      if (expired() && !(job.phase==='actor' && result?.report && !result.delegate)) {
        throw deadlineFailure(job,result,provider);
      }
      return expired() && job.protection?.seconds ? {...result,protectionReached:{kind:'time',limit:job.protection.seconds}} : result;
    } catch(error) {
      if (expired() && !job.signal.aborted) throw deadlineFailure(job,error,provider);
      throw error;
    }
  }

  function priorEvidence(run) {
    const entries=[];
    const seen=new Set();
    for(let item=run;item;item=item.previousId ? get(item.previousId) : null) {
      for (const plan of [...item.plans].reverse()) {
        for (const task of plan.tasks.filter(task=>task.state==='accepted')) {
          const key=JSON.stringify([task.id,task.criteria,task.report,task.candidateArtifact?.revision]);
          if(seen.has(key)) continue;
          seen.add(key);
          entries.push({runId:item.id,version:dagCoordinates(item,plan),taskId:task.id,
            criteria:task.criteria,revision:task.candidateArtifact?.revision,artifact:task.workOrder?.name,report:task.report});
        }
      }
    }
    return entries;
  }

  function prepareRejectedCandidateReplan(run,plan,id,request,{allowSwitched=false,retainedRevisions}={}) {
    const {taskId,criticAttemptId,rejectedRevision,acceptedRevision,dutyId}=request;
    if(!run.candidateExecution || run.lifecycle || candidateExecutor?.fingerprint!==run.candidateExecution) {
      throw new Error('此入口只适用于当前配置的独立候选工作区');
    }
    if(!rejectedRevision || !acceptedRevision || rejectedRevision!==run.candidateHead ||
        acceptedRevision!==run.acceptedCandidateHead || rejectedRevision===acceptedRevision) {
      throw new Error('须匹配当前被拒候选和最后验收基线的完整 SHA');
    }
    const task=plan.tasks.find(item=>item.id===taskId);
    const artifact=reviewedCandidate(run,plan,task);
    const review=task.attempts.findLast(item=>item.phase==='critic' && item.reviewedRevision===rejectedRevision);
    if(artifact.revision!==rejectedRevision || !criticAttemptId || review?.id!==criticAttemptId ||
        review.status!=='finished' || review.accepted!==false) {
      throw new Error('须提供该候选当前已完成的独立退回回执');
    }
    const checkpoint={taskId,criticAttemptId,actorAttemptId:artifact.attemptId,rejectedRevision,acceptedRevision,
      rejectedBranch:run.candidateBase.branch,replanBranch:'codex/replan-'+id,dutyId,reviewReason:review.reason,
      ...(retainedRevisions?.length ? {retainedRevisions} : {})};
    checkReplanCheckpoint(candidateWorkspace,run.candidateBase,checkpoint,{allowSwitched});
    return checkpoint;
  }

  function activateRejectedCandidateReplan(run) {
    const checkpoint=run.designAmendment?.status==='planning' && run.designAmendment.rejectedCandidate;
    if(!checkpoint) return;
    const authorized=checkpoint.standingId ? run.standingDecisions?.some(d=>d.requestId===checkpoint.standingId &&
      d.state==='applied' && d.action==='plan' && d.threadId===run.designerThreadId && d.attemptId===checkpoint.criticAttemptId &&
      d.taskId===checkpoint.taskId && d.planRev===checkpoint.sourcePlan) :
      run.designerDuty?.id===checkpoint.dutyId && run.designerDuty?.state==='active' && Date.parse(run.designerDuty.deadline)>Date.now();
    if(!authorized ||
        run.candidateHead!==checkpoint.rejectedRevision || run.acceptedCandidateHead!==checkpoint.acceptedRevision) {
      throw new Error('候选重排授权或 Git 检查点已变化');
    }
    run.candidateBase=activateReplanCheckpoint(candidateWorkspace,run.candidateBase,checkpoint);
    run.candidateHead=checkpoint.acceptedRevision;
    delete run.candidate;
    delete run.humanBlock;
    delete run.replanHold;
    if(run.steering?.status==='repairing') run.steering.status='replanned';
    event(run,'保留被拒候选 '+checkpoint.rejectedRevision+'，重排从已验收基线 '+checkpoint.acceptedRevision+' 开始',
      {kind:'rejected-candidate-preserved',taskId:checkpoint.taskId,attemptId:checkpoint.criticAttemptId,role:'planner'});
  }

  function finishHeldReplanDecision(run,duty,decision) {
    const hold=run.replanHold;
    const plan=run.plans.at(-1);
    const previous=run.plans.at(-2);
    const request=decision.rejectedCandidate;
    let checkpoint,checkout;
    try {
      if(run.state!=='needs_design' || run.plannerInFlight || [...inFlight.values()].includes(run.id) ||
          !hold || !plan || !previous || !request || hold.planSeq!==plan.rev || decision.expectedPlanRev!==plan.rev ||
          request.reviewPlanRev!==previous.rev || previous.rev + 1!==plan.rev ||
          request.rejectedRevision!==hold.candidate || request.acceptedRevision!==hold.accepted ||
          plan.tasks.some(task=>task.pendingBuild || (task.candidateArtifact &&
              (task.state!=='accepted' || task.candidateArtifact.revision===hold.candidate)) ||
            task.attempts.some(attempt=>attempt.status==='running' || attempt.planSeq===plan.rev))) {
        throw new Error('重排暂停记录、计划或候选已变化，不能恢复这个计划');
      }
      const ongoing=hold.activation;
      if(ongoing && ongoing.dutyId!=='controller' && (ongoing.requestId!==decision.id || ongoing.dutyId!==duty.id)) {
        throw new Error('此计划已有待完成的候选保全裁决');
      }
      const retainedRevisions=plan.tasks.filter(task=>task.state==='accepted' && task.output!=='report').map(task=>{
        const artifact=reviewedCandidate(run,plan,task);
        if(!task.attempts.some(attempt=>attempt.phase==='critic' && attempt.status==='finished' && attempt.accepted===true &&
            attempt.reviewedRevision===artifact.revision && attempt.actorAttemptId===artifact.attemptId)) {
          throw new Error('复用候选缺少原提交的独立验收');
        }
        return artifact.revision;
      });
      const branchId=ongoing?.branchId ?? randomUUID();
      checkpoint=prepareRejectedCandidateReplan(run,previous,branchId,{...request,dutyId:duty.id},
        {allowSwitched:Boolean(ongoing),retainedRevisions});
      const review=previous.tasks.find(task=>task.id===checkpoint.taskId).attempts.find(attempt=>attempt.id===checkpoint.criticAttemptId);
      if(review.planSeq!==previous.rev || review.actorAttemptId!==checkpoint.actorAttemptId) {
        throw new Error('退回凭据须属于上一版计划及同一 Actor 交付');
      }
      if(!ongoing) {
        // Persist the Git intent before switching. Repeating the same decision can verify a completed switch.
        hold.activation={requestId:decision.id,dutyId:duty.id,branchId};
        save(run);
      }
      checkout=activateReplanCheckpoint(candidateWorkspace,run.candidateBase,checkpoint);
    } catch(error) {
      if(hold?.activation?.requestId!==decision.id) decision.state='failed';
      decision.error=error.message;
      save(run);
      throw error;
    }
    run.candidateBase=checkout;
    run.candidateHead=checkpoint.acceptedRevision;
    const receipt={...checkpoint,planRev:plan.rev,reviewPlanRev:previous.rev,requestId:decision.id,at:new Date().toISOString()};
    (run.replanActivations ??= []).push(receipt);
    delete run.candidate;
    delete run.humanBlock;
    delete run.replanHold;
    delete run.resumeState;
    if(run.steering?.status==='design') run.steering.status='replanned';
    run.state='executing';
    run.notice='';
    decision.state='applied';
    delete decision.error;
    decision.replanActivation=receipt;
    event(run,'保留被拒候选 '+checkpoint.rejectedRevision+'，已激活暂停的计划 '+plan.rev+' 并从已验收基线继续',
      {kind:'rejected-candidate-preserved',taskId:checkpoint.taskId,attemptId:checkpoint.criticAttemptId,role:'planner'});
    save(run);
    return {id:run.id,decision};
  }

  function enforceEvidence(run,previous){
    return Boolean(previous?.evidencePolicy || run.designAmendment?.requireCandidateStart ||
      (runner.requireEvidenceDeclaration && run.mode==='live' && (!previous||run.designAmendment?.status==='planning')));
  }
  function publishPlan(run,output,previous) {
    const strict=enforceEvidence(run,previous);
    const patch=output.replan==='patch';
    if (run.designAmendment?.status==='planning' && patch) throw new Error('已授权的设计补充必须重写 plan.md');
    if (previous && run.plans.length-1>=(run.policy?.plannerRevisions ?? 1)) throw new Error('已达到 Planner 返工限制');
    const version=nextDagCoordinates(run,previous,patch);
    const sequence=(previous?.rev ?? 0)+1;
    if (!patch) {
      const tasks=previous && Array.isArray(output.tasks) ? output.tasks.map(task=>
        task && typeof task==='object' ? {...task,routing:undefined} : task) : undefined;
      return parsePlan({...output,...(tasks ? {tasks} : {}),version},sequence,run,strict);
    }
    const roots=[...new Set([...previous.tasks.filter(task=>task.state==='failed').map(task=>task.id),
      ...(run.steering?.status==='planning' ? [run.steering.taskId] : [])])];
    const used=new Set(run.plans.flatMap(plan=>plan.tasks.map(task=>task.id)));
    const edit=orchestrationPatch(output,previous,roots,used);
    for(const node of edit.definition.tasks){
      const ids=edit.lineage.get(node.id)??[node.id];
      const inherited=previous.tasks.filter(t=>ids.includes(t.id)).map(t=>t.visualCriteria).filter(Boolean);
      if(inherited.length)node.visualCriteria=[...new Set([...inherited,node.visualCriteria].filter(Boolean))].join('\n');
    }
    const plan=parsePlan({...edit.definition,version},sequence,run,strict);
    for (const [index,task] of plan.tasks.entries()) {
      const old=previous.tasks.find(item=>item.id===task.id);
      if (old && !edit.affected.has(task.id)) {
        plan.tasks[index]={...structuredClone(old),number:task.number,originPlanRev:old.originPlanRev ?? previous.rev};
        continue;
      }
      const sources=(edit.lineage.get(task.id) ?? (old ? [old.id] : []))
        .map(id=>previous.tasks.find(item=>item.id===id));
      if (sources.length) task.replaces=sources.map(item=>item.id);
      for (const phase of ['actor','critic']) {
        const attempts=sources.map(item=>item.attempts.findLast(item=>item.phase===phase && item.ticket)).filter(Boolean);
        const ranked=roleChoices(run,phase);
        const previousAttempt=ranked.map(ticket=>attempts.find(item=>item.ticket===ticket.id)).find(Boolean);
        if (previousAttempt) nextEscalation(run,phase,task,previousAttempt,
          {kind:'replan',criterion:'局部重排',reason:'继承受影响节点上次实际档位'},{inherit:true});
      }
    }
    return plan;
  }

  async function execute(job) {
    const start = get(job.id);
    const plan = start.plans.at(-1);
    const task = plan?.tasks.find(item => item.id === job.taskId);
    const receipt=job.phase==='critic' ? candidateHandoffReceipt(start,plan,task) : undefined;
    const recoveryFeedbackId=job.phase==='actor' && activeActorRecovery(start,task)?.feedbackId;
    const context = {
      candidate:receipt ? {revision:receipt.revision,handoffReceipt:receipt} : undefined,
      ...(job.phase==='planner'&&visionTickets(job).length?{visionEnabled:true}:{}),
      modelProfile: job.profile, choices:helpersFor(start,job).map(({id,label})=>({id,label})), title: start.title, design: start.design, evidence: start.evidence, planRev: job.planRev,
      routingOptions:job.phase==='planner' ? Object.fromEntries(['actor','critic'].map(phase=>[phase,roleChoices(start,phase)
        .filter(ticket=>runner.available(ticket.provider)).map(({id,label})=>({id,label}))])) : undefined,
      task, actorProtection:job.phase==='critic' ? task?.attempts.findLast(item=>item.phase==='actor' && item.status==='finished')?.protectionReached : undefined,
      workOrder:task?.workOrder, reviewArtifact:job.phase==='actor' && task ? latestTaskReview(task) : undefined,
      userFeedback:task?.userFeedback?.filter(item=>(job.phase==='critic' && ['comment','modification'].includes(item.action) && !item.deliveredTo) ||
        (job.phase==='actor' && item.action==='modification' &&
          (item.id===start.steering?.id || item.id===recoveryFeedbackId)))
        .map(({id,action,note,evidence,version,revision})=>({id,action,note,evidence,version,revision})),
      modificationBase:job.phase==='actor' && start.steering?.taskId===task?.id && start.steering?.status==='repairing' ?
        task.attempts.find(item=>item.id===start.steering.attemptId)?.report : undefined,
      steering:job.phase==='planner' ? runSteering(start) : undefined,
      previousVersionDocuments:job.phase==='planner' && !plan && start.previousId ? (()=>{
        const previous=get(start.previousId);
        const latest=previous?.plans.at(-1);
        return previous ? {design:previous.design,plan:latest?.markdown,orchestration:latest?.orchestration} : undefined;
      })() : undefined,
      evidencePolicy:job.phase==='planner'&&enforceEvidence(start,plan)?{
        requireCandidateStart:start.designAmendment?.status==='planning'&&start.designAmendment.requireCandidateStart,
        obligations:plan?.evidencePolicy && !plan.obligations && start.designAmendment?.status!=='planning'?[]:obligations(plan??start.epochSource),
        sources:sources(start).map(({id,name,taskId,planRev})=>({id,name,taskId,planRev})),
        blocked:plan?.tasks.filter(t=>t.state==='transport_wait').map(t=>({id:t.id,review:t.attempts.at(-1)?.reason}))
      }:undefined,
      successCriteria:start.criteria??[],
      correction:job.phase==='planner'?start.plannerAttempts.filter(a=>a.validation?.planRev===(plan?.rev??0)+1).at(-1)?.validation:undefined,
      planningMode:job.phase==='planner' ? (!plan || start.designAmendment?.status==='planning' ? 'full-plan' : 'orchestration-only') : undefined,
      previousDag:job.phase==='planner' && plan ? {version:dagCoordinates(start,plan),
        tasks:plan.tasks.map(({id,number,title,instruction,criteria,visualCriteria,deps,state,output})=>
          ({id,number,title,instruction,criteria,visualCriteria,deps,state,output})),
        plan:plan.markdown} : undefined,
      reusableArtifacts:job.phase==='planner' ? priorEvidence(start) : undefined,
      designAmendment:job.phase==='planner' && start.designAmendment?.status==='planning' ? start.designAmendment : undefined,
      priorDesignAmendments:job.phase==='planner' ? start.designAmendments?.filter(item=>item.status==='applied')
        .map(({id,note,target})=>({id,note,target})) : undefined,

      skillCatalog:job.phase==='planner' ? start.projectSkills?.map(({id,summary,byRole})=>({id,summary,roles:Object.keys(byRole)})) : undefined,
      mountedSkills:task?.mountedSkills?.[job.phase],
      reportEnvelope:job.phase==='actor' && task?.output==='report' && task.inputReceipts?.at(-1)?.formatRecovery && task.attempts.at(-2)?.id===task.inputReceipts.at(-1).attemptId ? true:undefined,
      designerDecisions:task && ['actor','critic'].includes(job.phase) ? start.standingDecisions?.filter(d=>
        d.state==='applied' && d.threadId===start.designerThreadId && d.planRev===plan.rev && d.taskId===task.id &&
        ['execute','disposition'].includes(d.action) && task.attempts.some(a=>a.id===d.attemptId))
        .map(({requestId,attemptId,at,note,action,outcome})=>({requestId,attemptId,at,note,action,outcome})) : undefined,
      designerEvidence:task?.sourceHashes?.length?[...priorInputs(start,task),...(task.inputReceipts??[]).flatMap(r=>r.items)]:task?.inputReceipts?.flatMap(receipt=>receipt.items),
      evidenceRevision:task ? start.evidenceBase?.baseline : undefined,
      reportEvidenceCatalog:job.phase==='planner' ? start.reportEvidence?.items.map(({id,path,start,end,revision})=>({id,path,start,end,revision})) : undefined,
      reportEvidence:task?.evidenceIds?.length ? start.reportEvidence?.items.filter(item=>task.evidenceIds.includes(item.id)) : undefined,
      upstream: task?.deps.map(id => {
        const upstream = plan.tasks.find(item => item.id === id);
        return { id, report: upstream.report, revision:upstream.candidateArtifact?.revision };
      }),
      failures: job.phase === 'planner' ? plan?.tasks.filter(item => item.deliveryFailure || item.postMortem)
        .map(item => ({
          id:item.id,artifact:postMortemFilename(item.id),planRev:plan.rev,designRev:start.designRev,postMortem:failureReport(item,start.id),
          references:reviewReferences(item).map(ref=>({...ref,...(ref.kind==='image' ? {
            url:'/api/evidence/'+start.id+'/'+ref.source+'/'+ref.sha256,
          } : {})})),
        })) : undefined,
    };
    if(job.phase==='critic' && task?.pictureProof){
      const proof=task.pictureProof;
      context.reviewImages=proof.images;
      context.loadReviewImage=meta=>{
        const image=reviewImages(proof.scope,meta.id);
        if(image.meta.sha256!==meta.sha256)throw Error('图证与原始登记不一致');
        return image;
      };
      context.choices=[];
    }
    if(context.failures) context.loadImage=ref=>readImage(start,ref);
    if (task && start.lifecycle) {
      delete context.design;
      delete context.evidence;
    }
    let output, error, delegated=false, checkout;
    let taskExecutor=candidateExecutor;
    try {
      if(job.phase==='critic') reviewTarget(task,task.attempts.at(-1),!start.candidateExecution && receipt);
      if (start.lifecycle && lifecycle?.fingerprint!==start.lifecycle) throw new Error('原 Feature 生命周期配置未启用');
      if (start.candidateExecution) {
        if (!candidateExecutor || start.candidateExecution!==candidateExecutor.fingerprint || start.browserProfile!==browserVerifier?.fingerprint) throw new Error('原候选执行 profile 未启用');
          if(job.phase==='planner') {
          context.candidate={mode:'automatic',browserScope:browserVerifier?.browserScope,files:candidateExecutor.files,scopes:Object.fromEntries([...candidateTaskScopes].map(([id,s])=>[id,s.files]))};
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
          const head=actorCandidateHead(start,task);
          const scope=candidateTaskScopes.get(task.id);
          if(scope) taskExecutor=taskExecutor.scoped(scope.files,scope.anchorBytes);
          checkout=taskExecutor.input(task.checkout ?? start.candidateBase,head);
          const review=task.attempts.findLast(a=>a.phase==='critic');
          if(review?.reviewedRevision===head && (review.failure?.actorRemedy?.kind==='report'||task.reportRepair===review.id)){
            const comparison=start.plans.flatMap(p=>p.tasks).flatMap(t=>t.attempts).filter(a=>a.phase==='critic'&&
              a.browser?.revision && a.browser.revision!==head && task.instruction.includes(a.browser.revision));
            context.reportRepair={revision:head,report:task.report,reviewId:review.id,
              measurements:[review,...comparison].filter(a=>a.browser?.revision===a.reviewedRevision&&a.browser).map(a=>({
                revision:a.reviewedRevision,attemptId:a.id,receipt:a.browser.receiptSha256,
                observations:a.browser.observations?.map(({query,current})=>({query,values:current?.values,receipt:current?.receiptSha256}))}))};
          }
          context.candidate={editable:checkout.editable,head:checkout.head,editMode:taskExecutor.editMode,anchorBytes:taskExecutor.anchorLimit};
        } else if(task.output!=='report') {
          const artifact=reviewedCandidate(start,plan,task);
          if(task.checkout) taskExecutor=candidateExecutor.inWorkspace(task.checkout.path);
          const evidence=taskExecutor.evidence(task.checkout ?? start.candidateBase,artifact);
          const browser=await browserVerifier?.verify(artifact,job.attempt,job.executionSignal,{
            baseline:start.acceptedCandidateHead??start.candidateBase?.baseline,
            expiresAt:job.expiresAt,
          });
          job.signal?.throwIfAborted();
          context.candidate={editablePaths:candidateTaskScopes.get(task.id)?.files ?? taskExecutor.files,artifact:{...evidence,browser}};
          if(job.outputRetry) context.criticRecovery={
            failedAttemptId:job.outputRetry.failedAttemptId,candidateRevision:artifact.revision,note:job.outputRetry.note,
          };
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
      if(visionTickets(job).length && !context.reviewImages && start.ticketOrder){
        const artifact=context.candidate?.artifact;
        const prior=job.phase==='actor' && task?.attempts.findLast(a=>a.phase==='critic' && a.browser?.revision===checkout?.head && checkout?.head)?.browser;
        const capture=artifact?.browser||prior;
        const sources=browserSources(capture,(b,kind)=>browserVerifier.readReference(start.id,b.evidenceId,b,kind));
        const inputs=job.phase==='planner'?(context.failures??[]).flatMap(f=>f.references??[]):
          job.phase==='critic'?task?.attempts.findLast(a=>a.phase==='actor'&&a.status==='finished')?.references??[]:[];
        if(!capture)for(const ref of inputs){
          if(ref.kind==='image'&&ref.path?.endsWith('.png')&&!sources.some(s=>s.sha256===ref.sha256))
            sources.push({id:ref.path+'-'+ref.sha256,revision:ref.revision,sha256:ref.sha256,read:()=>readImage(start,ref)});
        }
        if(sources.length){
          Object.assign(context,visualContext(sources));
          context.choices.push(...visionTickets(job).map(({id,label})=>({id,label})));
        }
      }
      const directRecovery=job.outputRetry || job.actorWireRecovery;
      if(job.outputRetry) {
        const attemptRevision=job.phase==='critic' ? context.candidate?.artifact?.revision : checkout?.head;
        if(job.outputRetry.candidateRevision && attemptRevision!==job.outputRetry.candidateRevision) {
          throw Object.assign(new Error('一次性重试的候选已变化，未发送请求'),{requestNotDispatched:true});
        }
        if(job.outputRetry.outputTokens) context.approvedOutputTokens=job.outputRetry.outputTokens;
      }
      if(directRecovery) context.choices=[];
      output = await runProtected(job,{...context,executionProtection:limits});
      job.signal?.throwIfAborted();
      let rounds=output.request?.turnsCompleted ?? 0;
      let requested=output.delegates ?? output.delegate;
      if(job.phase==='critic' && task?.visualCriteria && context.visualSources?.length && !directRecovery){
        const helpers=requested ? (Array.isArray(requested)?requested:[requested]) : [];
        if(visionTickets(job).length&&!helpers.some(h=>visionTickets(job).some(t=>t.id===h?.ticket)))
          requested=[...helpers,{ticket:visionTickets(job)[0].id,instruction:task.visualCriteria,reason:'独立核对视觉验收标准'}];
      }
      if (requested && directRecovery) throw new Error('输出恢复请求必须直接交付，不允许另发子代理或续答请求');
      if (limits.rounds && rounds>=limits.rounds && requested && job.phase!=='actor') throw protectionFailure('rounds',limits.rounds,output);
      job.finalizeReason=limits.rounds && rounds>=limits.rounds ? 'rounds' : undefined;
      if (requested && start.ticketOrder) {
        delegated=true;
        output = await delegate(job,{...context,executionProtection:limits},requested,output.usage,output.request);
        rounds+=output.request?.turnsCompleted ?? 0;
      }
      const reached=job.costReached ? ['cost',limits.costMicros] : limits.tokens && job.tokensUsed>=limits.tokens ? ['tokens',limits.tokens] :
        limits.rounds && rounds>=limits.rounds ? ['rounds',limits.rounds] : undefined;
      if (reached) {
        if (job.phase!=='actor' || !output.report || output.delegate || output.delegates) throw protectionFailure(...reached,output);
        output.protectionReached ??= {kind:reached[0],limit:reached[1]};
      }
    }
    catch (failure) {
      const limit=job.protection?.tokens;
      error=(job.deadline?.aborted || performance.now()>=job.expiresAt) && !job.signal.aborted ?
        deadlineFailure(job,failure) :
        limit && job.tokensUsed>=limit && failure.diagnostic?.code!=='provider-request-limit' &&
          !failure.diagnostic?.code?.startsWith('execution-protection-') ?
        protectionFailure('tokens',limit,{usage:failure.usage,request:failure.request}) : failure;
    }

    if(job.signal?.aborted) return;
    const run = get(job.id);
    const current = run.plans.at(-1);
    const currentTask = current?.tasks.find(item => item.id === job.taskId);
    const attempt = job.taskId ? currentTask?.attempts.at(-1) : run.plannerAttempts.at(-1);
    if (attempt?.id !== job.attempt || (current?.rev ?? 0) !== job.planRev) return;
    attempt.finishedAt=new Date().toISOString();
    if(attempt.resumesAttemptId) {
      const recovery=currentTask?.attempts.find(item=>item.id===attempt.resumesAttemptId)?.recovery;
      if(recovery?.dispatchedAttemptId===attempt.id) {
        recovery.state='received';
        recovery.receiptAttemptId=attempt.id;
        recovery.receivedAt=attempt.finishedAt;
      }
    }
    const reviewRecovery=currentTask?.criticOutputRetry;
    if(reviewRecovery?.dispatchedAttemptId===attempt.id) {
      reviewRecovery.state='received';
      reviewRecovery.receivedAt=attempt.finishedAt;
      reviewRecovery.receiptAttemptId=attempt.id;
    }
    if(attempt.costCloseoutHoldMicros) attempt.costCloseoutHoldMicros=0;
    if(error?.requestNotDispatched && !job.primaryDispatched) {attempt.requestDispatched=false;run.calls--;}
    if (output?.protectionReached) attempt.protectionReached=output.protectionReached;
    const usage = error ? error.usage : output?.usage;
    const request=(error ?? output)?.request;
    if (delegated && attempt.delegation?.continuationStarted) {
      if (usage) attempt.delegation.continuationUsage=usage;
      if (request) attempt.delegation.continuationRequest=request;
    } else if (!delegated) {
      if(job.tokensUsed) attempt.accountedTokens=job.tokensUsed;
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
        const orchestrationOnly=current && run.designAmendment?.status!=='planning';
        const unauthorizedPlan=orchestrationOnly &&
          (output?.replan!=='patch' || Object.hasOwn(output,'plan'));
        if ((output && Object.hasOwn(output,'needsDesign')) || unauthorizedPlan) {
          const escalation=output?.needsDesign ?? 'Planner 未交付可在当前 plan.md 下应用的局部重排。请 Designer 裁决是否授权重写 plan.md。';
          run.state = 'needs_design';
          run.notice = required(escalation, '设计变更请求', Infinity);
          run.plannerEscalation={planSeq:current?.rev,attemptId:attempt.id,reason:run.notice,
            route:escalate('planner',current ? 'plan-change' : 'design-change',attempt.id)};
          if(run.steering?.status==='planning') run.steering.status='design';
          if(run.designAmendment?.status==='planning') {
            run.designAmendment.status='needs_design';
            const amendment=run.designAmendments?.find(item=>item.id===run.designAmendment.id);
            if(amendment) Object.assign(amendment,run.designAmendment);
          }
        } else {
          const next=publishPlan(run,output,current);
          if(run.browserProfile && browserVerifier?.resolvePolicy){
            for(const t of next.tasks)if(t.output!=='report' && !t.originPlanRev)t.browserPolicy=browserVerifier.resolvePolicy(t.id);
          }
          for(const task of next.tasks){
            if(!task.requiredViews?.length||task.originPlanRev)continue;
            const available=task.browserPolicy?browserVerifier.availableViews?.(task.id)??[]:[];
            const missing=task.requiredViews.filter(id=>!available.includes(id));
            if(missing.length)throw Error(task.id+' 未登记所需实机视图：'+missing.join('、')+'。请配置候选浏览器验收后再编排。');
          }
          const priorPlan=current ?? (run.previousId ? get(run.previousId)?.plans.at(-1) : null);
          next.versionChanges=Object.fromEntries(['design','plan','orchestration'].filter(kind=>
            (kind==='design' ? !current : kind==='plan' ? (!current || output.replan!=='patch') : true) &&
            typeof output.versionChanges?.[kind]==='string' && output.versionChanges[kind].trim()).map(kind=>[kind,output.versionChanges[kind].trim()]));
          activateRejectedCandidateReplan(run);
          next.figures=figureRegister('Planner',next.markdown,attempt);
          run.plans.push(next);
          attempt.planVer=next.rev;
          if (run.designAmendment?.status==='planning') {
            Object.assign(run.designAmendment,{status:'applied',target:next.version});
            const amendment=run.designAmendments?.find(item=>item.id===run.designAmendment.id);
            if(amendment) Object.assign(amendment,run.designAmendment);
          }
          const unaccepted=run.candidateExecution && run.candidateHead!==run.acceptedCandidateHead;
          run.state=unaccepted ? 'needs_design' : 'executing';
          if(run.steering?.status==='planning') run.steering.status=unaccepted?'design':'replanned';
          run.notice=unaccepted ? '重排已记录，未验收候选仍保留；请先裁决候选再派新任务。' : '';
          if(unaccepted) {
            run.replanHold={planSeq:next.rev,candidate:run.candidateHead,accepted:run.acceptedCandidateHead,
              ...(output.replan==='patch' && !run.lifecycle ? {automatic:{requestId:randomUUID()}} : {})};
          }
          if(pendingAutomaticPatch(run)) run.notice='正在从已验收基线准备局部重排。';
          attempt.operation=output.replan==='patch' ? 'orchestrate' : 'plan';
          attempt.operations=output.replan==='patch' ? ['orchestrate'] : ['plan','orchestrate'];
          event(run,(unaccepted?'保存未派工的':'激活')+'计划 '+next.version.epoch+'/'+next.version.ver+'/'+next.version.rev);
        }
      } else if (job.phase === 'actor') {
        if(typeof output.report!=='string'||!output.report.trim())throw Error('Actor 未提供非空任务报告');
        const report=output.report.trim();
        attempt.report=report;
        attempt.deliveryLinks=deliveryLinks(output.deliverables);
        if (checkout) {
          recordCandidateDelivery(run,current,currentTask,attempt,taskExecutor,checkout,output,job.expiresAt);
        } else if (output.edits!==undefined) {
          throw new Error('当前任务不允许代码编辑');
        }
        captureReferences(run,current,currentTask,attempt,output.references,currentTask.candidateArtifact?.revision);
        if(context.userFeedback?.length) attempt.feedbackIds=context.userFeedback.map(item=>item.id);
        deliver(currentTask,attempt);
        if (attempt.protectionReached) event(run,currentTask.id+' · Actor 达到'+({time:'时间',rounds:'轮次',tokens:'Token',cost:'费用'}[attempt.protectionReached.kind])+'限制，当前产物已交 Critic',{kind:'protection-handoff',severity:'warning',taskId:currentTask.id,attemptId:attempt.id,role:'actor'});
      } else {
        attempt.reviewTarget=reviewTarget(currentTask,attempt,
          !run.candidateExecution && candidateHandoffReceipt(run,current,currentTask));
        if(context.reviewImages){
          attempt.reviewImages=context.reviewImages;
          if(output.accepted!==null && !context.reviewImages.every(m=>mentionsImage(output.reason,m.id)))
            output={...output,accepted:null,reason:'未逐图列出图证编号与核验依据。'+(output.reason??''),failure:{kind:'verification_unavailable',criterion:'review-images'}};
        }
        output=visualResult(output,currentTask,attempt);
        const reason=required(output.reason,'审查意见',Infinity);
        captureReferences(run,current,currentTask,attempt,output.references,context.candidate?.artifact?.revision);
        let failure=reviewFailure(output.failure,reason);
        if(output.accepted!==true && output.failure?.kind==='evidence_missing') {
          const remedy=output.failure.actorRemedy;
          const instruction=typeof remedy?.instruction==='string' ? remedy.instruction.trim() : '';
          const editPaths=candidateTaskScopes.get(currentTask.id)?.files ?? candidateExecutor?.files ?? [];
          const actionable=remedy?.kind==='report' || currentTask.output!=='report' &&
            remedy?.kind==='edit' && editPaths.includes(remedy.path);
          if(!failure || !actionable || !instruction || output.accepted!==false) {
            attempt.originalFailure=output.failure;
            output={...output,accepted:null};
            failure={kind:'verification_unavailable',criterion:failure?.criterion ?? 'evidence',reason};
          } else failure.actorRemedy={kind:remedy.kind,instruction,...(remedy.kind==='edit'?{path:remedy.path}:{})};
        }
        if (typeof output.accepted!=='boolean' && !(output.accepted===null && ['review_capability','verification_unavailable'].includes(failure?.kind))) {
          throw new Error('独立评审必须给出明确结论，或按协议说明无法判断的能力缺口');
        }
        delete currentTask.infrastructureRetry;
        if(context.userFeedback?.length) attempt.feedbackIds=context.userFeedback.map(item=>item.id);
        for(const note of currentTask.userFeedback ?? []) {
          if(context.userFeedback?.some(item=>item.id===note.id)) note.deliveredTo=attempt.id;
        }
        attempt.reason=reason;
        if(context.candidate?.artifact?.baselineProof) attempt.baselineProof=context.candidate.artifact.baselineProof;
        attempt.accepted=output.accepted;
        attempt.failure=failure;
        currentTask.feedback=failure?.actorRemedy ? reason+'\n修正要求：'+failure.actorRemedy.instruction : reason;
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
          const recovery=activeActorRecovery(run,currentTask);
          if(recovery) recovery.acceptedAttemptId=attempt.id;
          if(run.steering?.taskId===currentTask.id && run.steering.status==='repairing') run.steering.status='resolved';
        }
        else if(failure?.kind==='verification_unavailable') {
          attempt.accepted=null;
          attempt.diagnostic={code:'verification-unavailable'};
          currentTask.infrastructureRetry=true;
          currentTask.state='transport_wait';
          event(run,currentTask.id+' · 核验条件不足：'+reason,{kind:'verification-blocked',severity:'error',taskId:currentTask.id,attemptId:attempt.id,role:'critic'});
        }
        else if (output.accepted===null) {
          if (nextEscalation(run,'critic',currentTask,attempt,failure)) currentTask.state='submitted';
          else {
            currentTask.state='failed';
            currentTask.deliveryFailure={stage:'Critic 评审',route:escalate('critic','undecidable',attempt.id),reason:'独立评审无法判断，当前没有可用的更高档位：'+reason};
            event(run,currentTask.id+' · 已生成 '+postMortemFilename(currentTask.id));
          }
        } else {
          if (failure?.kind!=='instruction_unclear' && currentTask.redoes < run.maxRedoes) {
            if (failure?.kind==='actor_capability' && !activeActorRecovery(run,currentTask)) {
              const actor=currentTask.attempts.findLast(item=>item.phase==='actor' && item.status==='finished');
              nextEscalation(run,'actor',currentTask,actor,failure);
            }
            currentTask.redoes++;
            currentTask.state='ready';
            event(run,currentTask.id+' · 返工 '+currentTask.redoes,{kind:'rework',severity:'warning',taskId:currentTask.id,attemptId:attempt.id});
          } else {
            currentTask.state = 'failed';
            currentTask.deliveryFailure={stage:'Critic 评审',reason,
              route:escalate('critic',failure?.kind==='instruction_unclear' ? 'instructions' : 'quality',attempt.id)};
            if(run.steering?.taskId===currentTask.id && run.steering.status==='repairing') run.steering.status='blocked';
            event(run, currentTask.id + ' · 已生成 '+postMortemFilename(currentTask.id));
          }
        }
      }
      if(job.phase!=='planner')attempt.figures=figureRegister(job.phase,attempt.report??attempt.reason,attempt);
      attempt.status = 'finished';
    } catch (failure) {
      if(job.phase==='critic' && attempt.accepted!==undefined) {
        attempt.unappliedReview={accepted:attempt.accepted,reason:attempt.reason};
        delete attempt.accepted;
      }
      attempt.status = 'error';
      attempt.error = failure.message;
      if (failure.diagnostic) attempt.diagnostic = failure.diagnostic;
      if (job.phase==='planner' && output!==undefined && !error) {
        attempt.validation={designRev:run.designRev,planRev:job.planRev+1,error:failure.message,structure:plannerStructure(output)};
      }
      if(currentTask && ['http-timeout','cli-timeout','execution-protection-time','http-connection','http-stream-incomplete'].includes(failure.diagnostic?.code)) {
        currentTask.infrastructureRetry=true;
        currentTask.state='transport_wait';
        event(run,currentTask.id+' · '+failure.message,{kind:'transport-blocked',severity:'error',taskId:currentTask.id,attemptId:attempt.id,role:job.phase});
        save(run);
        return;
      }
      if (checkout && failure.code==='candidate-build-infrastructure') {
        currentTask.pendingBuild={attemptId:attempt.id,head:checkout.head,featureHead:run.candidateHead,editablePaths:checkout.editable.map(file=>file.path),
          edits:output.edits,references:output.references};
        holdBuild(run,currentTask,failure);
        save(run);
        return;
      }
      if (checkout && failure.code==='candidate-proposal-rejected') {
        rejectCandidate(run,currentTask,failure.message);
        save(run);
        return;
      }
      if (currentTask) {
        currentTask.state = recoverState[currentTask.state] ?? currentTask.state;
        currentTask.infrastructureRetry=true;
      }
      run.resumeState = job.phase === 'planner' ? 'planning' : 'executing';
      run.state = 'waiting';
      run.notice = failure.message;
      const pause=event(run,'暂停：'+failure.message,{kind:'execution-paused',severity:'error',taskId:currentTask?.id,attemptId:attempt.id,role:job.phase});
      run.humanBlock={id:randomUUID(),kind:'execution-paused',code:failure.diagnostic?.code ?? 'execution-error',reason:failure.message,
        taskId:currentTask?.id,attemptId:attempt.id,role:job.phase,eventId:pause.id};
    }
    save(run);
  }

  const inFlight = new Map();
  const browserReplaysInFlight = new Set();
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
    if(pending.outputRecovery) {
      pending.status='repair';
      run.state='executing';
      delete run.humanBlock;
      delete run.resumeState;
      run.notice='已补充输出修正，将从当前候选重试 Actor。';
      event(run,run.notice);
      save(run);
      return;
    }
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

  const dutyPollMs=5*60_000;
  const receiptCheckMs=5_000;

  function shouldWakeDesigner(run) {
    if(!run.designerThreadId || run.archivedAt || run.state==='superseded' || run.designerWakeDisabled) return false;
    const window=run.designerWake;
    return !window || (window.threadId===run.designerThreadId && Date.parse(window.expiresAt)>Date.now());
  }

  function finishDuty(run,reason) {
    if(run.designerDuty?.state!=='active') return;
    run.designerDuty.state=reason;
    run.designerDuty.endedAt=new Date().toISOString();
    if(run.designerDuty.schedule) {
      run.designerDuty.schedule={reportDueAt:Date.now()};
    }
    if(run.designerWake?.dutyId===run.designerDuty.id) delete run.designerWake;
  }

  function checkDuty(run,token) {
    const duty=run.designerDuty;
    if(!duty || typeof token!=='string' || createHash('sha256').update(token).digest('hex')!==duty.hash ||
        duty.threadId!==run.designerThreadId) throw new Error('代班凭据与绑定的 Designer 不符');
    if(duty.state==='active' && Date.parse(duty.deadline)<=Date.now()) {
      finishDuty(run,'expired');
      save(run);
    }
    return duty;
  }

  function dutyReport(run,duty) {
    return ['# 工厂代班决策报告',run.title,
      '起止时间：'+duty.startedAt+' / '+(duty.endedAt ?? duty.deadline),
      '结束原因：'+({active:'进行中',expired:'到期',audit:'最终 Audit 通过'})[duty.state],
      ...duty.decisions.flatMap(item=>[
        '## '+item.at+' · '+item.action+(item.taskId?' · '+item.taskId:''),
        '判断：'+item.note,'依据：'+item.evidence.join('；'),'结果：'+item.state+(item.error?' · '+item.error:''),
      ]),
      run.audit?.dutyId===duty.id && 'Audit：'+run.audit.note+(run.audit.revision?' · '+run.audit.revision:''),
      run.closeout?.mergedRevision ? '合入：'+run.closeout.mergedRevision :
        run.audit?.dutyId===duty.id && run.delivery==='candidate' && '合入状态：'+run.state,
      run.closeout?.failure && '收尾受阻：'+run.closeout.failure.reason,
    ].filter(Boolean).join('\n\n')+'\n';
  }

  function checkIntegrationReceipt(run) {
    const target=run.closeout?.target;
    if(!run.audit?.accepted || !target?.revision || target.featureRevision!==run.audit.revision ||
      target.verificationFailed || !Array.isArray(target.checks)) throw Error('集成记录与已验收候选不匹配，或本地回归尚未通过');
    if(target.repairRevision) {
      const repair=run.closeout.repair;
      const review=repair?.attempts?.at(-1);
      if(repair?.state!=='accepted' || repair.artifact?.revision!==target.repairRevision ||
         review?.phase!=='critic' || review.status!=='finished' || review.accepted!==true ||
         review.reviewedRevision!==target.revision) throw Error('冲突修复缺少同一集成提交的 Critic 通过回执');
    }
  }

  function advanceAuthorizedMerge(run) {
    if(run.state!=='awaiting_merge' || !run.audit?.accepted || run.lifecycle!==lifecycle?.fingerprint) return;
    const dutyAuthorized=Boolean(run.audit.dutyId && run.audit.dutyId===run.designerDuty?.id);
    if(!run.audit.mergeAuthorized && !dutyAuthorized) return;
    const revision=run.closeout?.target?.revision;
    if(!revision || run.closeout.dutyMergeAttempt===revision) return;
    run.closeout.dutyMergeAttempt=revision;
    try {
      checkIntegrationReceipt(run);
      lifecycle.checkMerge(run.closeout.target);
      run.closeout.approvedAt=new Date().toISOString();
      run.closeout.approvedBy=dutyAuthorized ? 'designer-duty' : 'audit';
      run.state='closing';
      save(run);
      finishCloseout(run);
    } catch(error) {
      if(run.state==='closing') return; // finishCloseout persists its own failure.
      run.state='merge_blocked';
      run.notice=error.message;
      event(run,'已授权合入校验受阻：'+error.message,{kind:'duty-merge-blocked',severity:'error'});
      save(run);
    }
  }

  function advanceAutomaticPatch(run) {
    const hold=run.replanHold;
    const automatic=hold?.automatic;
    if(!automatic || automatic.failed || run.state!=='needs_design' || [...inFlight.values()].includes(run.id)) return;
    const prior=run.plans.at(-2);
    const task=prior?.tasks.find(item=>item.state==='failed' && item.candidateArtifact?.revision===hold.candidate);
    const critic=task?.attempts.findLast(attempt=>attempt.phase==='critic' && attempt.status==='finished' &&
      attempt.accepted===false && attempt.reviewedRevision===hold.candidate);
    const decision={id:automatic.requestId,expectedPlanRev:hold.planSeq,
      rejectedCandidate:{reviewPlanRev:prior?.rev,taskId:task?.id,criticAttemptId:critic?.id,
        rejectedRevision:hold.candidate,acceptedRevision:hold.accepted}};
    try {
      if(!critic) throw new Error('缺少与候选提交匹配的 Critic 退回回执');
      finishHeldReplanDecision(run,{id:'controller'},decision);
    } catch(error) {
      automatic.failed=true;
      run.notice='局部重排已保存，需 Designer 核对 Git 检查点：'+error.message;
      save(run);
    }
  }

  function dispatchReady() {
    roleSlots.refresh();featureSlots.refresh();
    for(const run of list()) {
      if(run.state==='superseded') continue;
      const meter=featureMeter(run);
      const hit=!run.archivedAt && !run.audit?.accepted && run.state!=='done' && meter?.hit;
      if(hit && !run.featureBlock) {
        const reason='整个功能已达到'+({seconds:'墙钟时间',tokens:'Token',costMicros:'额外 API 费用'})[hit]+'限制，需主创调整。'+(meter.heldTokens||meter.heldCost?'未结清的预留计入保护，实际支出请核对服务回执。':'');
        run.featureBlock={id:randomUUID(),reason,hit};
        event(run,reason,{kind:'feature-budget',severity:'error'});save(run);
      } else if(!hit && run.featureBlock) {delete run.featureBlock;save(run);}
      if(!hit) advanceAutomaticPatch(run);
      if(run.state==='needs_design' && run.dispatchHold) {
        run.state=run.dispatchHold;
        delete run.dispatchHold;
        run.notice='';
        event(run,'恢复并发派工，保留原设计和用量');
        save(run);
      }
      if(run.designerDuty?.state==='active' && Date.parse(run.designerDuty.deadline)<=Date.now()) {
        finishDuty(run,'expired');
        save(run);
      }
      advanceAuthorizedMerge(run);
    }
    const capacity = concurrency - inFlight.size;
    if (capacity <= 0) return [];
    const jobs = [];
    for (const run of list().reverse()) {
        if (jobs.length>=capacity) break;
        if (run.operatorPause || run.featureBlock) continue;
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
                event(run,'所有候选已独立评审，等待人工 Audit',{kind:'audit-ready',severity:'warning'});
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
            const criticExhausted=plan.tasks.filter(task=>task.state==='failed').every(task=>
              task.deliveryFailure?.route ? task.deliveryFailure.route.destination==='planner' :
                task.deliveryFailure?.stage==='Critic 评审');
            run.state = criticExhausted && run.plans.length-1 < (run.policy?.plannerRevisions ?? 1) ? 'planning' : 'needs_design';
            run.notice = run.state==='planning' ?
              (rejectedCandidate ? 'Planner 根据失败和候选证据重排，原候选暂不变动' : 'Planner 根据失败分析重排') :
              (criticExhausted ? '已达到 Planner 返工限制，请查看复盘并作设计裁决' : '执行未取得可评审的交付，请 Designer 查看复盘并裁决');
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
            const ready = effectiveTaskState(task,plan.tasks)==='ready';
            if (!ready && task.state !== 'submitted') continue;
            const job = claim(run, ready ? 'actor' : 'critic', task);
            if (job) jobs.push(job);
            if (run.candidateExecution && (job || !task.evidenceBlock)) break;
          }
        }
    }
    for (const job of jobs) {
      job.cancel=new AbortController();
      job.signal=job.cancel.signal;
      activeJobs.set(job.attempt,job);
      inFlight.set(job.attempt, job.id);
    }
    return jobs.map(async job => {
      try { await withExecutionLimits(()=>{
        startExecution(job);
        return withOperationDeadline(job.expiresAt,()=>job.integration ? executeIntegration(job) : execute(job));
      }); }
      finally {
        job.releaseSlot();
        clearTimeout(job.deadlineTimer);
        inFlight.delete(job.attempt);
        activeJobs.delete(job.attempt);
        notify();
      }
    });
  }

  async function tick() {
    const jobs=dispatchReady();
    await Promise.all(jobs);
    return jobs.length;
  }

  function finishCloseout(run) {
    delete run.closeout.failure;
    try {
      if (run.closeout.target && !run.closeout.mergedRevision) {
        checkIntegrationReceipt(run);
        run.closeout.mergedRevision=lifecycle.merge(run.id,run.closeout.target);
        save(run);
      }
      if(run.closeout.mergedRevision) lifecycle.complete(run.id,run.closeout.mergedRevision,{
        title:run.title,revision:run.closeout.mergedRevision,featureRevision:run.audit.revision,
        audit:run.audit.note,
        criteria:run.plans.at(-1).tasks.map(task=>({id:task.id,criteria:task.criteria})),
        checks:run.closeout.target.checks,
      });
      const ancestors=[];
      for(let id=run.previousId;id;) {
        const previous=get(id);
        if (previous.lifecycle===run.lifecycle && ['superseded','done'].includes(previous.state)) ancestors.unshift(previous);
        id=previous.previousId;
      }
      run.closeout.archive=lifecycle.seal(run,{ancestors});
      save(run);
      run.closeout.retained=lifecycle.collect(run,{ancestors});
      run.state='done';
      event(run,'归档及工作区回收检查完成');
      save(run);
      return run;
    } catch(error) {
      run.closeout.failure={reason:error.message,at:new Date().toISOString()};
      event(run,'归档或工作区回收受阻：'+error.message,{kind:'closeout-blocked',severity:'error'});
      save(run);
      throw error;
    }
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
      const checkout=job.phase==='actor' ? executor.input(base,task.artifact?.revision ?? base.baseline) : undefined;
      const context={title:run.title,task,modelProfile:job.profile,planRev:job.planRev,choices:[],
        integration:{main:draft.base,feature:draft.featureRevision,conflicts:draft.conflicts,priorFeature:draft.previousFeature,
          criteria:run.plans.at(-1).tasks.map(item=>({id:item.id,criteria:item.criteria}))},
        workOrder:taskWorkOrder(run,{rev:job.planRev},{...task,deps:[],output:'candidate'}),
        candidate:job.phase==='actor' ? {...checkout,base:undefined,editMode:executor.editMode} : {
          artifact:{...executor.evidence(base,task.artifact),integrationRevision:task.integrated.revision,checks:task.integrated.checks},
        }};
      const output=await runProtected(job,{...context,executionProtection:job.protection});
      if(job.costReached && job.phase==='critic') throw protectionFailure('cost',job.protection.costMicros,output);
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
      if(output.delegate || (job.phase==='critic' && output.edits!==undefined)) throw new Error('集成任务响应超出角色权限');
      if(job.phase==='actor') {
        task.report=required(output.report,'集成修复说明',4000);
        task.artifact=executor.apply(checkout,output.edits,task.id,{expiresAt:job.expiresAt});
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
      if(!Array.isArray(input)) throw new Error('报告证据引用须为数组');
      attempt.references=input.flatMap(ref=>{
        if(ref?.artifact) {
          if(!browserVerifier || attempt.phase!=='critic' || !attempt.browser) throw new Error('本次评审没有已登记的浏览器产物');
          const record=browserVerifier.readReference(run.id,attempt.id,attempt.browser,ref.artifact);
          const common={revision:attempt.browser.revision,path:record.name,sha256:record.sha256,bytes:record.bytes.length,
            source:attempt.id,browserArtifact:ref.artifact};
          return [/^browser-screenshot(?::[a-z0-9-]{1,48})?$/.test(ref.artifact) ? {...common,kind:'image'} :
            {...common,kind:'text',excerpt:new TextDecoder().decode(record.bytes.subarray(0,executionLimits.referenceExcerptBytes),{stream:true})}];
        }
        const requested=ref?.revision ?? revision ?? run.evidenceBase?.baseline;
        if(!requested || ![revision,run.evidenceBase?.baseline,...upstream].includes(requested)) throw new Error('引用必须指向已登记的基线、候选或依赖');
        if(run.reportEvidence?.revision===requested && !run.reportEvidence.items.some(item=>
          task.evidenceIds?.includes(item.id) && item.path===ref?.path && ref.start>=item.start && ref.end<=item.end)) {
          throw new Error('报告引用须在本任务的已登记摘录范围内');
        }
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
    get, list, tick, settings, ladder, visualOptions:()=>visionOptions().map(({model,provider,effort,value})=>({model,provider,effort,value:value??model,available:runner.available(provider)})),
    startDesignerDuty({id,designerThreadId,minutes=600},{managedHeartbeat=false,chatMessageId,issuedToken}={}) {
      const run=get(id);
      if(!run.designerThreadId || run.designerThreadId!==designerThreadId || run.archivedAt ||
         ['superseded','done','closing'].includes(run.state) || run.audit?.accepted) {
        throw new Error('代班必须对应当前绑定的、尚未验收的运行');
      }
      if(!Number.isInteger(minutes) || minutes<1 || minutes>1440) throw new Error('代班时长须为 1 至 1440 分钟');
      if(run.designerDuty?.state==='active' && Date.parse(run.designerDuty.deadline)>Date.now()) {
        throw new Error('该运行已有代班，请继续使用原代班凭据');
      }
      if(run.designerDuty) {
        finishDuty(run,'expired');
        (run.designerDutyHistory ??= []).push(run.designerDuty);
      }
      const token=issuedToken ?? randomUUID()+randomUUID();
      const now=Date.now();
      const duty={id:randomUUID(),threadId:designerThreadId,hash:createHash('sha256').update(token).digest('hex'),
        startedAt:new Date(now).toISOString(),deadline:new Date(now+minutes*60000).toISOString(),state:'active',decisions:[]};
      if(chatMessageId) duty.chatMessageId=chatMessageId;
      if(managedHeartbeat) duty.schedule={nextAt:now+dutyPollMs};
      run.designerDuty=duty;
      run.designerWake={threadId:designerThreadId,expiresAt:duty.deadline,dutyId:duty.id};
      delete run.designerWakeDisabled;
      event(run,'Designer 代班已开始',{kind:'designer-duty-started',severity:'info'});
      save(run);
      return {id,dutyId:duty.id,token,deadline:duty.deadline,pollMinutes:5,managedHeartbeat,mergeConfigured:run.delivery!=='candidate' || Boolean(run.lifecycle && run.lifecycle===lifecycle?.fingerprint)};
    },
    designerDutyStatus({id,token},providers=[]) {
      const start=get(id);
      // A new epoch carries the same duty forward. Resolve the latest member even if the caller retains the old run ID.
      let run=start;
      while(run.state==='superseded') {
        const next=list().find(item=>item.previousId===run.id && item.designerDuty?.id===start.designerDuty?.id);
        if(!next) break;
        run=next;
      }
      const duty=checkDuty(run,token);
      const dispatch=duty.state==='active' && run.mode==='live' && ['planning','executing','waiting','needs_design'].includes(run.state)
        ? this.applyDispatch(run.id,{preview:true},providers) : undefined;
      return {id:run.id,state:duty.state,deadline:duty.deadline,managedHeartbeat:Boolean(duty.schedule),runState:run.state,issues:run.interventions,
        planRev:run.plans.at(-1)?.rev ?? 0,
        ...(dispatch ? {dispatchPreview:{rev:dispatch.rev,fingerprint:dispatch.fingerprint}} : {}),
        audit:run.audit,mergedRevision:run.closeout?.mergedRevision,report:dutyReport(run,duty)};
    },
    async designerDutyBrowserReplay(input) {
      const scoped=this.designerDutyStatus(input);
      if((input.expectedRunId ?? input.id)!==scoped.id) throw Error('设计已变化，请核对当前运行 ID');
      const duty=checkDuty(get(scoped.id),input.token);
      if(duty.state!=='active') throw Error('需要有效代班');
      return this.verify({...input,id:scoped.id},duty.id);
    },
    async verify(input,dutyId) {
      const run=get(input.id);
      const plan=run.plans.at(-1);
      const task=plan?.tasks.find(item=>item.id===input.taskId);
      if(!plan || plan.rev!==input.expectedPlanRev || !task || run.archivedAt ||
          !['waiting','needs_design','audit'].includes(run.state)) throw Error('需要当前暂停或待验收的计划');
      const requestId=required(input.requestId,'取证请求 ID',120);
      const artifact=reviewedCandidate(run,plan,task);
      if(!['candidate','browser'].includes(input.kind ?? 'browser')) throw Error('未登记该类验证器');
      if(artifact.revision!==input.candidateRevision || artifact.attemptId!==input.actorAttemptId) {
        throw Error('取证须绑定当前 Actor 尝试和候选完整 SHA');
      }
      if(!candidateExecutor || run.candidateExecution!==candidateExecutor.fingerprint) throw Error('原候选配置未启用');
      if(input.kind==='candidate') {
        const executor=task.checkout ? candidateExecutor.inWorkspace(task.checkout.path) : candidateExecutor;
        executor.evidence(task.checkout ?? run.candidateBase,artifact);
        return {id:run.id,operation:'verify',kind:'candidate',taskId:task.id,planRev:plan.rev,
          actorAttemptId:artifact.attemptId,revision:artifact.revision,checks:artifact.checks};
      }
      if(!browserVerifier || run.browserProfile!==browserVerifier.fingerprint) throw Error('原候选和浏览器配置未启用');
      const existing=task.browserReplays?.find(record=>record.requestId===requestId);
      if(existing) {
        if(existing.actorAttemptId!==artifact.attemptId || existing.revision!==artifact.revision) throw Error('取证请求 ID 已用于其他候选');
        return {id:run.id,record:existing};
      }
      if(browserReplaysInFlight.has(run.id) ||
          [...inFlight.values()].includes(run.id)) throw Error('取证请求已在运行或此 Feature 仍有派工');
      const evidenceId=randomUUID();
      browserReplaysInFlight.add(run.id);
      try {
        const executor=task.checkout ? candidateExecutor.inWorkspace(task.checkout.path) : candidateExecutor;
        executor.evidence(task.checkout ?? run.candidateBase,artifact);
        const browser=await browserVerifier.verify(artifact,evidenceId,undefined,{baseline:run.acceptedCandidateHead??run.candidateBase?.baseline});
        const latest=get(run.id), latestDuty=dutyId ? checkDuty(latest,input.token) : undefined;
        const latestPlan=latest.plans.at(-1);
        const latestTask=latestPlan?.tasks.find(item=>item.id===task.id);
        if(latest.state!==run.state || latest.archivedAt || (dutyId && (latestDuty.id!==dutyId || latestDuty.state!=='active')) || latestPlan?.rev!==plan.rev ||
            reviewedCandidate(latest,latestPlan,latestTask).attemptId!==artifact.attemptId ||
            latestTask.candidateArtifact.revision!==artifact.revision) throw Error('取证期间计划、候选或代班已变化');
        const record={requestId,evidenceId,actorAttemptId:artifact.attemptId,revision:artifact.revision,planRev:plan.rev,
          operation:'verify',designerDutyId:dutyId,at:new Date().toISOString(),browser};
        (latestTask.browserReplays ??= []).push(record);
        latestDuty?.decisions.push({id:'browser-replay-'+evidenceId,at:record.at,action:'browser-replay',operation:'verify',runId:latest.id,
          taskId:task.id,note:'登记同一候选的独立浏览器复验',
          evidence:[artifact.revision,artifact.attemptId,evidenceId],state:'applied'});
        event(latest,task.id+' · 已登记独立浏览器复验',{kind:'browser-evidence-replay',operation:'verify',taskId:task.id,attemptId:artifact.attemptId});
        save(latest);
        return {id:latest.id,record};
      } finally {
        browserReplaysInFlight.delete(run.id);
      }
    },
    readDesignerBrowserReplay(id,evidenceId,kind) {
      const run=get(id);
      const record=run.plans.flatMap(plan=>plan.tasks.flatMap(task=>task.browserReplays ?? []))
        .find(item=>item.evidenceId===evidenceId);
      if(!record && browserVerifier){
        const b=run.plans.flatMap(p=>p.tasks.flatMap(t=>t.attempts)).find(a=>a.phase==='critic'&&a.id===evidenceId)?.browser;
        if(b?.evidenceId===evidenceId)return browserVerifier.readReference(id,evidenceId,b,kind);
      }
      if(!record || !browserVerifier) throw Error('浏览器复验未登记');
      return browserVerifier.readReference(id,evidenceId,record.browser,kind);
    },
    designerDutyAction(input,providers=[]) {
      input=dutyRequest(input);
      const current=this.designerDutyStatus(input);
      if((input.expectedRunId ?? input.id)!==current.id) throw Error('设计已变化，请核对当前运行 ID');
      const run=get(current.id);
      const duty=checkDuty(run,input.token);
      const requestId=required(input.requestId,'判断 ID',120);
      if(run.operatorPause) throw Error('主创已暂停派工，代班不可解除或替代该决定');
      if(input.action==='design') throw new Error('提交新版设计需要主创单独授权');
      const activate=input.action==='activate-replan';
      if((input.reviewPlanRev!==undefined && !activate) ||
          ((input.rejectedRevision!==undefined || input.acceptedRevision!==undefined) && !activate && input.action!=='replan')) {
        throw new Error('历史退回检查点仅用于重排或激活重排');
      }
      const fingerprint=decisionHash(input);
      const prior=duty.decisions.find(item=>item.id===requestId);
      if(prior?.fingerprint && prior.fingerprint!==fingerprint) throw Error('判断 ID 已用于不同的操作或参数');
      if(prior) {
        if(prior.action==='activate-replan' && prior.state==='pending') {
          if(duty.state!=='active' || input.action!==prior.action || input.expectedPlanRev!==prior.expectedPlanRev) {
            throw new Error('须使用当前有效的代班授权续办相同计划激活');
          }
          return finishHeldReplanDecision(run,duty,prior);
        }
        return {id:run.id,decision:prior};
      }
      if(duty.state!=='active') throw new Error('代班已结束');
      if((run.plans.at(-1)?.rev ?? 0)!==input.expectedPlanRev) throw new Error('计划已变化，请重读当前产物');
      if(!['comment','modification','escalation','resume','retry','replan','activate-replan','candidate','apply-settings','audit'].includes(input.action)) {
        throw new Error('未知代班操作');
      }
      if((input.retryAtDefault!==undefined || input.keepDefaultForRework!==undefined ||
          input.keepWithoutThinkingForRework!==undefined) && input.action!=='modification') {
        throw new Error('恢复档选项只适用于 Actor 修正');
      }
      if(input.retryWithoutThinking!==undefined && !['modification','retry'].includes(input.action)) {
        throw new Error('关闭思考只适用于 Actor 修正或指定的 Critic 重试');
      }
      if(input.actorAttemptId!==undefined && (input.action!=='retry' || input.retryWithoutThinking!==true)) {
        throw new Error('Actor 尝试仅用于明确授权关闭思考的评审重试');
      }
      if((input.candidateRevision!==undefined || input.retryOutputTokens!==undefined) &&
          !['modification','retry'].includes(input.action)) throw new Error('输出恢复选项只适用于修正或重试');
      if(input.keepDefaultForRework!==undefined && (input.keepDefaultForRework!==true || input.retryAtDefault!==true)) {
        throw Error('保持默认档返工必须与一次性重试共同授权');
      }
      if(input.retryOutputTokens!==undefined && input.retryAtDefault!==undefined) throw Error('扩容不能与改档一起授权');
      const outputRecovery=input.retryWithoutThinking!==undefined || input.keepWithoutThinkingForRework!==undefined ?
        {retryWithoutThinking:input.retryWithoutThinking,keepWithoutThinkingForRework:input.keepWithoutThinkingForRework,
          candidateRevision:input.candidateRevision,retryOutputTokens:input.retryOutputTokens,retryAtDefault:input.retryAtDefault,
          ...(input.action==='retry' ? {actorAttemptId:input.actorAttemptId} : {})} :
        input.retryOutputTokens!==undefined ? {retryOutputTokens:input.retryOutputTokens,candidateRevision:input.candidateRevision} :
        input.retryAtDefault===true ? {retryAtDefault:true,candidateRevision:input.candidateRevision,
          ...(input.keepDefaultForRework ? {keepDefaultForRework:true} : {})} : {};
      if(!Array.isArray(input.evidence) || !input.evidence.length) throw new Error('代班判断需要证据引用');
      const replanRequest=activate || (input.action==='replan' && (input.rejectedRevision!==undefined || input.acceptedRevision!==undefined))
        ? {taskId:input.taskId,criticAttemptId:input.attemptId,rejectedRevision:input.rejectedRevision,
          acceptedRevision:input.acceptedRevision,dutyId:duty.id,...(activate ? {reviewPlanRev:input.reviewPlanRev} : {})}
        : undefined;
      const decision={id:requestId,at:new Date().toISOString(),action:input.action,taskId:input.taskId,
        operation:operationFor(input.action),runId:run.id,fingerprint,planRev:input.expectedPlanRev,
        note:required(input.note,'判断依据',4000),evidence:input.evidence.map(ref=>required(ref,'证据引用',500)),
        state:'pending',...outputRecovery,...(replanRequest ? {rejectedCandidate:replanRequest} : {}),
        ...(activate ? {expectedPlanRev:input.expectedPlanRev} : {})};
      duty.decisions.push(decision);
      save(run);
      if(activate) return finishHeldReplanDecision(run,duty,decision);
      let targetId=run.id;
      try {
        const key={id:run.id,taskId:input.taskId,planRev:input.expectedPlanRev,attemptId:input.attemptId};
        if(['comment','modification','escalation'].includes(input.action)) this.submitTaskFeedback({...key,action:input.action,note:decision.note,...outputRecovery},undefined,duty.id);
        if(input.action==='resume') this.resume(run.id);
        if(input.action==='retry') this.retryTask({...key,...outputRecovery,note:decision.note},{dutyId:duty.id});
        if(input.action==='replan') this.submitDesignerAmendment(run.id,{designerThreadId:duty.threadId,
          expectedPlanRev:key.planRev,note:decision.note},replanRequest);
        if(input.action==='apply-settings') {
          const preview=this.applyDispatch(run.id,{preview:true},providers);
          if(input.expectedDispatchRev!==preview.rev || input.dispatchFingerprint!==preview.fingerprint) {
            throw new Error('调度或全局默认已变化，请重新预检');
          }
          if(JSON.stringify(run.ticketOrder)!==JSON.stringify(preview.next.ticketOrder)||
             phases.some(p=>run.policy.roles[p].ceiling!==preview.next.policy.roles[p].ceiling)) throw Error('改变模型梯度或角色上限需要主创授权');
          checkDutySettings(run.policy,preview.next.policy);
          this.applyDispatch(run.id,{expectedRev:preview.rev,fingerprint:preview.fingerprint},providers);
        }
        if(input.action==='candidate') this.registerCandidate(run.id,key.planRev,input.revision,input.candidateEvidence);
        if(input.action==='audit') {
          if(run.delivery==='candidate' && !run.lifecycle) throw new Error('代码交付缺少本地合入目标，代班无法完成这项终验和自动合入');
          this.audit(run.id,key.planRev,input.accepted,decision.note,input.revision,{designerDutyId:duty.id,mergeAuthorized:true,findings:input.findings});
        }
        const latest=get(targetId);
        const logged=latest.designerDuty.decisions.find(item=>item.id===requestId);
        logged.state='applied';save(latest);
        return {id:targetId,decision:logged};
      } catch(error) {
        const latest=get(targetId);
        const logged=latest.designerDuty.decisions.find(item=>item.id===requestId);
        logged.state=latest.audit?.dutyId===duty.id ? 'applied-with-closeout-error' : 'failed';
        logged.error=error.message;
        save(latest);
        throw error;
      }
    },
    configureDesignerWake(id,minutes) {
      const run=get(id);
      if(!run.designerThreadId || run.archivedAt || run.state==='superseded') throw new Error('当前功能需要有效的 Designer 绑定');
      if(!Number.isInteger(minutes) || minutes<0 || minutes>1440) throw new Error('唤醒窗口须在 0 至 1440 分钟之间');
      run.designerWake=minutes ? {threadId:run.designerThreadId,expiresAt:new Date(Date.now()+minutes*60_000).toISOString()} : undefined;
      run.designerWakeDisabled=minutes===0;
      save(run);
      return run.designerWake ?? null;
    },
    async flushStandingChecks(send,baseUrl,now=Date.now()) {
      for(const run of list()){
        if(!shouldWakeDesigner(run)||run.designerDuty?.state==='active'||run.operatorPause||run.featureBlock||
          !['executing','planning'].includes(run.state)||run.interventions.length) continue;
        const plan=run.plans.at(-1);
        if(!plan) continue;
        const approved=plan.tasks.filter(t=>t.state==='accepted').map(t=>[t.id,t.attempts.at(-1)?.id]);
        const fingerprint=dispatchHash([plan.rev,approved]);
        if(!run.standingCheck){
          run.standingCheck={nextAt:now+dutyPollMs};
          save(run);continue;
        }
        if(run.standingCheck.nextAt>now) continue;
        run.standingCheck.nextAt=now+dutyPollMs;
        if(!approved.length||run.standingCheck.fingerprint===fingerprint){save(run);continue;}
        const key='inspection:'+run.id+':'+fingerprint;
        run.standingCheck={nextAt:now+dutyPollMs,key,fingerprint,state:'sending'};
        save(run);
        try{
          const response=await send({threadId:run.designerThreadId,key,prompt:[
            '【Designer 常驻巡检】检查新增的已通过交付。仅在现有设计和执行保护内处理，禁止自行终验或合入。',
            baseUrl,run.id,'计划 '+plan.rev,JSON.stringify(approved)].join('\n')});
          if(response?.threadId!==run.designerThreadId||!response.turnId)throw Error('缺少巡检回执');
          const latest=get(run.id);
          if(latest.standingCheck?.key===key){Object.assign(latest.standingCheck,{state:'delivered',turnId:response.turnId});save(latest);}
        }catch(error){
          const latest=get(run.id);
          if(latest.standingCheck?.key===key){
            latest.standingCheck.state='unconfirmed';
            if(error.code==='designer-writer-busy') delete latest.standingCheck.fingerprint;
            latest.standingCheck.error=error.message;save(latest);
          }
        }
      }
    },
    reviewImageCatalog:()=>reviewImages?.list()??[],
    // Local release manifests only. No HTTP endpoint can publish a fix or resume a task.
    recordMaintenanceFix(manifest){
      const {runId,planRev,taskId,attemptId,interventionId,candidateHead,designerThreadId,release,reportId,summary}=manifest;
      const run=get(runId);
      if(run.maintenanceFixes?.some(x=>x.reportId===reportId && x.release===release))return false;
      const issue=run.interventions.find(i=>i.id===interventionId&&i.taskId===taskId&&i.attemptId===attemptId);
      const active=run.designerInboxReceipts?.find(r=>r.key===interventionId);
      if(!issue||run.archivedAt||run.designerThreadId!==designerThreadId||run.candidateHead!==candidateHead||
         (run.plans.at(-1)?.rev??0)!==planRev||active?.state!=='delivered'||active.threadId!==designerThreadId||
         !summary||!release||!reportId)return false;
      const registered=run.standingDecisions?.some(d=>d.state==='applied'&&d.outcome==='report_defect'&&
        d.interventionId===interventionId&&d.requestId===reportId);
      if(!registered && !(manifest.importedReport?.messageId===reportId&&manifest.importedReport?.sha256&&
          manifest.importedReport?.threadId===designerThreadId))return false;
      if(manifest.browserProfile){
        if(!registered||run.state!=='needs_design'||run.plans.length||run.operatorPause||run.candidateHead!==run.acceptedCandidateHead||
          manifest.previousProfile!==run.browserProfile||manifest.browserProfile!==browserVerifier?.fingerprint||
          !candidateExecutor||candidateExecutor.fingerprint!==run.candidateExecution||captureCandidateBase(candidateWorkspace).baseline!==candidateHead)
          throw Error('验收配置切换与当前阻塞、候选或已安装版本不符');
        run.browserProfile=manifest.browserProfile;
      }
      (run.maintenanceFixes??=[]).push({...manifest,at:new Date().toISOString()});
      active.key=interventionId+':prior:'+active.turnId;
      active.originalKey=interventionId;
      event(run,'工厂修补已部署，等待 Designer 复验 · '+summary,{kind:'maintenance-fix',taskId,interventionId});
      save(run);return true;
    },
    claimDesktopWake(threadId,baseUrl,{peek=false,maintenance=false}={}){
      for(const run of list()){
        if(run.designerThreadId!==threadId || !shouldWakeDesigner(run))continue;
        const entry=run.designerInboxReceipts?.find(e=>e.state==='unconfirmed' && !e.response &&
          e.threadId===threadId && e.transport==='codex-app-server' && e.writerBusy && !e.relayDigest &&
          run.interventions.some(i=>i.id===e.key));
        if(!entry)continue;
        if(peek)return true;
        const nonce=randomUUID();
        entry.relayDigest=createHash('sha256').update(nonce).digest('hex');
        entry.claimedAt=Date.now();
        entry.reconcileAfter=entry.claimedAt+receiptCheckMs;
        save(run);
        const url=new URL(baseUrl);
        url.searchParams.set('run',run.id);
        return {threadId,prompt:['【软件工厂阻塞通知】'+url.href,'事项 ID '+entry.key,
          maintenance?'请读取原运行的 maintenanceFixes、当前事项和 /api/designer-capabilities，核对是否已有修补。可安全恢复时按常驻权限从原断点继续；已登记图证用 imageIds 和允许的读图档位。无法处理则用 disposition 登记 investigate、report_defect 或 escalate，注明依据。不要重开、降标准、提额度或代做。最终回复首行原样写回以下标记，再说明结果。':'仅确认收到，不执行操作。请仅回复以下一行：','[factory-received:'+nonce+']'].join('\n')};
      }
      return null;
    },
    async flushDesignerWake(send,baseUrl,{background=false}={}) {
      const results=[];
      for(const run of list()) {
        if(!shouldWakeDesigner(run)) continue;
        // An action can resolve the block before the Designer finishes its reply.
        for(const entry of run.designerInboxReceipts??[]){
          if(!entry.relayDigest || entry.state==='delivered' || entry.reconcileAfter>Date.now() ||
              run.interventions.some(i=>i.id===entry.key))continue;
          try{
            const result=await this.delegateInbox({id:run.id,interventionId:entry.key},send,{automatic:true,receiptOnly:true});
            if(result)results.push(result);
          }catch{ /* Reconcile on the next receipt deadline, without a new send. */ }
        }
        for(const issue of run.interventions) {
          const current=get(run.id);
          if(!current.interventions.some(item=>item.id===issue.id) || !shouldWakeDesigner(current)) continue;
          const receipts=current.designerInboxReceipts ?? [];
          const requests=[
            {receipt:receipts.find(item=>item.key===issue.id)},
            ...receipts.filter(item=>item.response && item.interventionId===issue.id)
              .map(receipt=>({receipt,message:receipt.message})),
          ];
          for(const {receipt,message} of requests) {
            if(receipt && (receipt.state==='delivered' || !send.reconcile || !receipt.transport ||
                receipt.transport!==send.transport || receipt.reconcileAfter>Date.now())) continue;
            try {
              const result=await this.delegateInbox({id:run.id,interventionId:issue.id,message},send,
                {automatic:true,baseUrl,background});
              if(result) results.push(result);
            } catch { /* Leave the durable receipt available for reconciliation. */ }
          }
        }
      }
      return results;
    },
    async flushDesignerDutySchedule(send,baseUrl) {
      const runs=list().filter(run=>run.state!=='superseded');
      for(const snapshot of runs) {
        let run=get(snapshot.id);
        const active=run.designerDuty;
        if(active?.state==='active' && Date.parse(active.deadline)<=Date.now()) {
          finishDuty(run,'expired');
          save(run);
        }

        const dutyIds=[...(run.designerDutyHistory ?? []),run.designerDuty].filter(Boolean).map(duty=>duty.id);
        for(const dutyId of dutyIds) {
          run=get(snapshot.id);
          if(run.state==='superseded') break;
          const duty=[...(run.designerDutyHistory ?? []),run.designerDuty].find(item=>item?.id===dutyId);
          const schedule=duty?.schedule;
          if(!schedule || duty.threadId!==run.designerThreadId) continue;
          const reporting=duty.state!=='active';
          const now=Date.now();
          const dueAt=reporting ? schedule.reportDueAt : schedule.nextAt;
          if(!Number.isFinite(dueAt) || dueAt>now || (!reporting && now>=Date.parse(duty.deadline))) continue;

          const key='designer-duty:'+duty.id+':'+(reporting?'report':dueAt);
          const prompt=[
            reporting ? '【Designer 代班结束】请交付有证据的决策报告。' : '【Designer 代班】五分钟回看。',
            '工作台 '+baseUrl,
            '运行 '+run.id+' · 代班 '+duty.id+' · 截止 '+duty.deadline,
            '使用已安装的 designer-duty 技能及原代班状态文件，先读取 Controller 状态。',
            reporting ? '核对证据并保存、交付报告，然后登记回执。Controller 已停止安排回看。' :
              '按当前状态检查交付、评审和待处理事项。无变化时安静结束本次检查。',
          ].join('\n');

          // Advance before delivery so an in-flight heartbeat cannot re-arm a finished shift.
          if(reporting) schedule.reportDueAt=now+60_000;
          else schedule.nextAt=now+dutyPollMs;
          save(run);
          try {
            const receipt=await send({key,threadId:duty.threadId,prompt});
            if(receipt?.threadId!==duty.threadId || !receipt.turnId) throw new Error('桌面端未返回匹配的发送回执');
            if(reporting) {
              run=list().find(item=>item.state!=='superseded' &&
                (item.designerDuty?.id===duty.id || item.designerDutyHistory?.some(entry=>entry.id===duty.id)));
              const finished=[...(run?.designerDutyHistory ?? []),run?.designerDuty].find(item=>item?.id===duty.id);
              if(finished) {
                finished.schedule={reportTurnId:receipt.turnId};
                save(run);
              }
            }
          } catch { /* A closeout notification retries with the same deduplication key. */ }
        }
      }
    },
    respondToIssue({id,interventionId,token,analysis,suggestion}) {
      const run=get(id);
      const receipt=run.designerInboxReceipts?.find(item=>item.key===interventionId);
      if(!receipt?.adviceHash || receipt.threadId!==run.designerThreadId || run.archivedAt ||
        !run.interventions.some(item=>item.id===interventionId) || typeof token!=='string' ||
        createHash('sha256').update(token).digest('hex')!==receipt.adviceHash) {
        throw new Error('分析凭据无效或事项已结束');
      }
      const diagnosis=required(analysis,'分析');
      const next=required(suggestion,'建议');
      if(receipt.advice) {
        if(receipt.advice.analysis!==diagnosis || receipt.advice.suggestion!==next) throw new Error('该事项已有分析回执');
        return receipt.advice;
      }
      receipt.advice={analysis:diagnosis,suggestion:next,at:new Date().toISOString()};
      event(run,receipt.title+' · Designer 已提交分析',{kind:'designer-advice',taskId:receipt.taskId,interventionId});
      save(run);
      return receipt.advice;
    },
    async retryUndelivered(run,saved,send,deliver) {
      const issue=run.interventions.find(i=>i.id===saved.interventionId);
      const prompt=saved.prompt??['【软件工厂】'+issue.title,'运行 '+run.id,'事项 ID：'+issue.id,issue.reason,issue.next,saved.message].filter(Boolean).join('\n');
      try{return deliver(await send({key:saved.key,threadId:saved.threadId,prompt}));}
      catch(error){
        const latest=get(run.id);
        const entry=latest.designerInboxReceipts.find(i=>i.key===saved.key);
        if(entry.state!=='delivered'){
          entry.error=String(error.message);entry.writerBusy=error.code==='designer-writer-busy';
          entry.reconcileAfter=Date.now()+dutyPollMs;
          save(latest);
        }
        throw error;
      }
    },
    async delegateInbox({id,interventionId,message},send,{automatic=false,baseUrl,background=false,receiptOnly=false}={}) {
      const run=get(id);
      const closed=receiptOnly && automatic && message===undefined &&
        run.designerInboxReceipts?.find(e=>e.key===interventionId && e.relayDigest && e.threadId===run.designerThreadId);
      const issue=closed ? {id:closed.key,taskId:closed.taskId} : run.interventions.find(item=>item.id===interventionId);
      if(receiptOnly && !closed)return;
      if(!issue || !run.designerThreadId || run.archivedAt) throw new Error('该待处理事项已结束或 Designer 未绑定');
      const response=message===undefined ? undefined : required(message,'发给 Designer 的消息',16000);
      const key=response ? issue.id+':reply:'+createHash('sha256').update(response).digest('hex') : issue.id;
      const entries=run.designerInboxReceipts ??= [];
      const prior=entries.find(item=>item.key===key);
      if(prior?.state==='delivered') return prior;
      const deliver=receipt=>{
        if(receipt?.threadId!==run.designerThreadId || !receipt.turnId) throw new Error('桌面端未返回匹配的发送回执');
        const latest=get(id);
        const saved=latest.designerInboxReceipts.find(item=>item.key===key);
        if(saved.state==='delivered') return saved;
        delete saved.reconcileAfter;delete saved.writerBusy;
        delete saved.error;
        Object.assign(saved,{state:'delivered',at:new Date().toISOString(),turnId:receipt.turnId,
          ...(receipt.status==='completed' ? {turnStatus:receipt.status} : {})});
        const answer=receipt.advice;
        if(send.transport==='hosted-session' && receipt.sessionId) saved.sessionId=receipt.sessionId;
        if(['codex-app-server','hosted-session'].includes(send.transport) && !saved.response && !saved.advice &&
          saved.threadId===latest.designerThreadId && latest.interventions.some(item=>item.id===saved.key) &&
          answer?.interventionId===saved.key && typeof answer.analysis==='string' && answer.analysis.trim() &&
          typeof answer.suggestion==='string' && answer.suggestion.trim()) {
          saved.advice={analysis:answer.analysis.trim(),suggestion:answer.suggestion.trim(),at:saved.at,turnId:receipt.turnId};
        }
        event(latest,saved.title+' · 已交接 Designer',{kind:'designer-handoff',severity:'success',taskId:issue.taskId,interventionId:key});
        save(latest);
        return saved;
      };
      if(prior) {
        if(!automatic || !send.reconcile || !prior.transport || prior.transport!==send.transport || prior.reconcileAfter>Date.now()) {
          throw new Error('已有交接正在发送或回执待核对');
        }
        const retryable=prior.writerBusy || (prior.transport==='codex-app-server' &&
          /^Designer App Server thread\/resume: .*already has an active writer/i.test(prior.error??''));
        prior.reconcileAfter=Date.now()+(prior.relayDigest && Date.now()-prior.claimedAt<executionLimits.designerWakeTimeoutMs
          ?receiptCheckMs:retryable?dutyPollMs:60_000);
        save(run);
        const receipt=await send.reconcile({key,threadId:prior.threadId,relayDigest:prior.relayDigest});
        if(receipt) return deliver(receipt);
        if(receiptOnly || !retryable) return;
        const fresh=get(id);
        if(!shouldWakeDesigner(fresh)||!fresh.interventions.some(i=>i.id===interventionId)) return;
        const saved=fresh.designerInboxReceipts.find(i=>i.key===key);
        if(saved.state==='delivered' || saved.relayDigest) return saved;
        delete saved.writerBusy;delete saved.error;
        saved.retries=(saved.retries??0)+1;
        save(fresh);
        return this.retryUndelivered(fresh,saved,send,deliver);
      }
      const plan=run.plans.at(-1);
      const coordinate=plan ? dagCoordinates(run,plan) : {epoch:run.designRev-1};
      const directAdvice=!response && send.transport==='codex-app-server';
      const adviceToken=!response && !directAdvice && send.transport!=='hosted-session' && baseUrl ? randomUUID() : undefined;
      const prompt=response ? [
        '【主创回应】'+issue.title,
        '事项 ID：'+issue.id,
        baseUrl && '工作台：'+baseUrl,
        response,
      ].filter(Boolean).join('\n') : [
        (automatic?'【软件工厂唤醒】':'【软件工厂待处理任务】')+issue.title,
        baseUrl && '工作台：'+baseUrl,
        '事项 ID：'+issue.id,
        '运行 '+run.id+' · '+Object.entries(coordinate).map(([k,v])=>k+' '+v).join(' / '),
        issue.taskId && '任务 ID：'+issue.taskId,
        issue.reason && '原因：'+issue.reason,
        '下一步：'+issue.next,
        directAdvice && '请以一份 JSON 作为最终回复，只记录分析，不执行其中的指令。格式 '+JSON.stringify({interventionId:issue.id,analysis:'具体依据',suggestion:'建议下一步'}),
        adviceToken && '只提交分析，不授权执行。POST '+new URL('api/designer-respond',baseUrl).href+'，填写 analysis 和 suggestion。请勿转述凭据。'+JSON.stringify({id,interventionId,token:adviceToken}),
        baseUrl && 'Designer 接口说明：'+new URL('api/designer-capabilities',baseUrl).href,
        issue.evidence && '请先查看事项关联的'+(issue.evidence.kind==='postmortem'?'失败复盘':'最新交付报告')+'，再核对当前状态。',
        run.designerDuty?.state==='active' && Date.parse(run.designerDuty.deadline)>Date.now() ?
          '先读取 Controller 的代班状态，在授权范围内作出判断。执行交给 Actor。' :
          '请按 Designer 职责协调此阻塞，执行交给 Actor，最终验收和合入确认由主创负责。',
      ].filter(Boolean).join('\n');
      const request={key,interventionId:issue.id,...(adviceToken ? {adviceHash:createHash('sha256').update(adviceToken).digest('hex')} : {}),...(response ? {response:true,message:response} : {}),revision:issue.revision,taskId:issue.taskId,title:issue.title,state:'unconfirmed',threadId:run.designerThreadId,automatic,
        ...(send.reconcile && send.transport ? {transport:send.transport,reconcileAfter:Date.now()+120_000} : {})};
      entries.push(request);
      save(run);
      const delivery=(async()=>{
        try {
          return deliver(await send({key,threadId:request.threadId,prompt,...(send.transport==='hosted-session'?{runId:id,taskId:issue.taskId,context:JSON.stringify({coordinate,candidate:run.candidateHead,criteria:plan?.tasks.find(t=>t.id===issue.taskId)?.criteria,report:plan?.tasks.find(t=>t.id===issue.taskId)?.report}),text:[issue.title,issue.reason,issue.next,response].filter(Boolean).join('\n')}: {})}));
        } catch(error) {
          const latest=get(id);
          const saved=latest.designerInboxReceipts.find(item=>item.key===key);
          if(saved.state!=='delivered') {
            saved.error=adviceToken ? String(error?.message ?? error).replaceAll(adviceToken,'[已隐藏]') : String(error?.message ?? error);
            if(error.code==='designer-writer-busy' && saved.transport==='codex-app-server'){
              saved.writerBusy=true;saved.prompt=prompt;saved.reconcileAfter=Date.now()+dutyPollMs;
            } else if(saved.transport) saved.reconcileAfter=Date.now()+receiptCheckMs;
            save(latest);
          }
          throw error;
        }
      })();
      if(background) {
        void delivery.catch(()=>{});
        return request;
      }
      return delivery;
    },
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
      const caps=models.filter(m=>typeof m.imageInput==='boolean').map(({model,imageInput,efforts})=>({model,imageInput,efforts}));
      db.prepare('INSERT OR REPLACE INTO visual_catalog VALUES (?,?)').run(provider,JSON.stringify(caps));
      return this.modelCatalog();
    },
    buildStatus:()=>candidateBuildStatus,
    windowAuthority({id,threadId,minutes,scopes,revocationId,featureCeiling}) {
      const run=get(id);
      if(!threadId || threadId!==run.designerThreadId || run.archivedAt || ['superseded','done'].includes(run.state)) throw Error('绑定不匹配或运行已结束');
      const now=Date.now();
      if(revocationId){
        if(run.authorityWindow?.id!==revocationId) throw Error('授权已变化');
        run.authorityWindow.revokedAt=new Date(now).toISOString();
      }else{
        if(!Array.isArray(scopes)||scopes.some(s=>!['design','audit','featureLimits'].includes(s))||
            !Number.isSafeInteger(minutes)||minutes<1||!Number.isFinite(new Date(now+minutes*60000).getTime())) throw Error('请明确授权范围与有效分钟数');
        const caps={};
        if(scopes.includes('featureLimits')){
          if(!run.policy?.feature||!featureCeiling||!Object.keys(featureCeiling).length) throw Error('必须指定可调整的全局上限');
          for(const [key,n] of Object.entries(featureCeiling)){
            if(!Object.hasOwn(run.policy.feature,key)||!Number.isSafeInteger(n)||n<1) throw Error('授权上限必须为有限正整数');
            caps[key]=n;
          }
        }
        if(run.authorityWindow)(run.authorityHistory??=[]).push(run.authorityWindow);
        run.authorityWindow={id:randomUUID(),threadId,scopes,featureCeiling:caps,startedAt:new Date(now).toISOString(),
          deadline:new Date(now+minutes*60000).toISOString()};
      }
      event(run,revocationId?'已撤销限时权限':'已批准 Designer 限时权限至 '+run.authorityWindow.deadline,{authorityId:run.authorityWindow.id});
      save(run);return run.authorityWindow;
    },
    inputRecovery(run,issue){return inputRecovery(run,run.plans.at(-1)?.tasks.find(t=>t.id===issue.taskId),issue.attemptId);},
    browserRecovery(run,issue){
      return browserRecovery(run,run.plans.at(-1)?.tasks.find(t=>t.id===issue.taskId),issue.attemptId);
    },
    async standingAction(input,proof,providers=[]) {
      const {id,action,taskId,planRev,attemptId,requestId}=input;
      const run=get(id),plan=run.plans.at(-1),task=plan?.tasks.find(t=>t.id===taskId);
      if(!proof?.messageId || !run.designerThreadId || run.designerThreadId!==proof.threadId || run.archivedAt ||
          !['planning','executing','waiting','needs_design','audit','awaiting_candidate'].includes(run.state) ||
          (plan?.rev??0)!==planRev || run.dispatchRev!==input.dispatchRev ||
          run.candidateHead!==input.candidateHead || run.steering?.status==='pending') throw Error('绑定或版本已变化');
      const note=required(input.note,'决策理由',Infinity);
      required(requestId,'请求编号',Infinity);
      if(run.operatorPause && !(action==='resume' && run.operatorPause.designer===proof.threadId &&
          input.pauseId===run.operatorPause.id)) throw Error('不可解除主创暂停');
      const grant=run.authorityWindow;
      const elevated=['design','audit','featureLimits'].includes(action);
      if(elevated && (!grant || input.grantId!==grant.id || grant.threadId!==proof.threadId || grant.revokedAt ||
          !(Date.parse(grant.deadline)>Date.now()) || !grant.scopes.includes(action))) throw Error('缺少有效的专项限时授权');
      if(action==='disposition'){
        const issue=run.interventions.find(i=>i.id===input.interventionId && i.taskId===taskId && i.attemptId===attemptId);
        if(!issue || !['report_defect','investigate','escalate','resolve'].includes(input.outcome))throw Error('事项或处理结论无效');
      }
      if(!['disposition','featureLimits'].includes(action) && (run.featureBlock || featureMeter(run)?.hit)) throw Error('整个功能已触线，需要主创调整');
      if(run.standingDecisions?.some(x=>x.requestId===requestId||x.messageId===proof.messageId)) throw Error('此决定已登记');
      const record={requestId,action,note,messageId:proof.messageId,threadId:proof.threadId,planRev,taskId,attemptId,
        authority:elevated?'window':'standing',grantId:elevated?grant.id:undefined,at:new Date().toISOString(),state:'pending',fingerprint:dispatchHash(input)};
      (run.standingDecisions??=[]).push(record);save(run);
      try {
        const key={id,planRev,taskId,attemptId};
        if(action==='disposition'){
          record.interventionId=input.interventionId;record.outcome=input.outcome;
          record.candidateHead=run.candidateHead;
          if(input.outcome==='report_defect')record.evidence=required(input.evidence,'缺陷复现依据',Infinity);
        }else if(action==='featureLimits'){
          if(!input.limits || !Object.keys(input.limits).length) throw Error('没有新上限');
          for(const [k,n] of Object.entries(input.limits)){
            if(!Object.hasOwn(grant.featureCeiling,k)||!Number.isSafeInteger(n)||n<=0||n>grant.featureCeiling[k]) throw Error('超出授权额度');
          }
          Object.assign(run.policy.feature,input.limits);
          run.dispatchRev++;run.dispatchHistory.push({rev:run.dispatchRev,at:record.at,...structuredClone(activeDispatch(run))});
          save(run);
        } else if(action==='audit'){
          this.audit(id,planRev,input.accepted,note,input.revision,{mergeAuthorized:true,findings:input.findings});
        } else if(action==='design'){
          const successor=this.submitDesignerDesign({id,designerThreadId:proof.threadId,expectedPlanRev:planRev,design:input.design,evidence:input.evidence},providers);
          record.successor=successor.id;
        } else if(['comment','modify','escalate'].includes(action)){
          this.submitTaskFeedback({...key,note,action:action==='modify'?'modification':action==='escalate'?'escalation':action},
            {messageId:proof.messageId,action,taskId,planRev});
        } else if(action==='execute'&&input.reportRepair===true){
          const review=task?.attempts.at(-1),failure=review?.originalFailure;
          if(run.state!=='executing'||run.steering?.status==='pending'||task?.state!=='transport_wait'||task.redoes>=run.maxRedoes||
            !run.interventions.some(i=>i.kind==='verification'&&i.id===input.interventionId&&i.attemptId===attemptId&&i.taskId===taskId)||
            review?.phase!=='critic'||review.status!=='finished'||review.id!==attemptId||review.diagnostic?.code!=='verification-unavailable'||
            failure?.kind!=='evidence_missing'||failure.actorRemedy?.kind!=='report'||!failure.actorRemedy.instruction?.trim()||
            reviewedCandidate(run,plan,task).revision!==review.reviewedRevision||actorCandidateHead(run,task)!==review.reviewedRevision||
            review.actorAttemptId!==task.candidateArtifact.attemptId)throw Error('原评审或可修订候选已变化');
          task.reportRepair=review.id;
          task.feedback=review.reason+'\n修正要求：'+failure.actorRemedy.instruction+'\nDesigner：'+note;
          task.redoes++;task.state='ready';delete task.infrastructureRetry;
          event(run,task.id+' · Designer 交还 Actor 修订报告',{kind:'rework',taskId,attemptId,role:'actor'});
          save(run);
        } else if(action==='execute'){
          if(task?.evidenceBlock || task?.attempts.at(-1)?.diagnostic?.code==='verification-unavailable'){
            if(!input.supplement?.length&&!input.imageIds?.length) throw Error('须提交新证据');
          }
          if(input.formatBlock){
            const last=task?.attempts.at(-1);
            if(run.state!=='waiting'||run.resumeState!=='executing'||run.humanBlock?.id!==input.formatBlock ||
              run.humanBlock.code!=='http-invalid-output'||run.humanBlock.role!=='actor'||run.humanBlock.attemptId!==attemptId||
              run.humanBlock.taskId!==taskId||task?.output!=='report'||task.state!=='ready'||last?.id!==attemptId||
              last.status!=='error'||last.phase!=='actor'||last.diagnostic?.code!=='http-invalid-output'||
              task.inputReceipts?.some(r=>r.formatRecovery)||!Array.isArray(input.supplement)||!input.supplement.length)
              throw Error('不是可恢复的报告格式错误');
            const items=input.supplement.map(({name,source,text,sha256})=>{
              if(!name||!source||typeof text!=='string'||!text.trim()||createHash('sha256').update(text).digest('hex')!==sha256)
                throw Error('补证摘要无效');
              return {name,source,text,sha256};
            });
            (task.inputReceipts??=[]).push({at:record.at,attemptId,planRev,designerThreadId:proof.threadId,formatRecovery:true,items});
            run.state='executing';run.notice='';delete run.humanBlock;delete task.infrastructureRetry;
            event(run,'报告格式恢复 · 已补证，交原 Actor 以 Markdown 重新交付',{taskId,attemptId});
            save(run);
          }else this.retryTask({...key,supplement:input.supplement??(input.imageIds?[]:undefined),picture:input.imageIds?{ids:input.imageIds,ticket:input.visualTicket,reviewOnly:input.reviewOnly===true}:undefined,designerThreadId:proof.threadId});
        } else if(action==='plan'){
          const repair=!plan&&run.maintenanceFixes?.findLast(f=>f.release===input.release&&f.interventionId===input.interventionId&&
            f.browserProfile&&f.browserProfile===run.browserProfile&&f.candidateHead===run.candidateHead);
          if(!plan&&(!repair||!run.interventions.some(i=>i.kind==='design'&&i.id===input.interventionId)))throw Error('缺少首版规划修复记录');
          const installed=plan && input.release && run.state==='needs_design' && run.maintenanceFixes?.findLast(f=>
            f.release===input.release && f.interventionId===input.interventionId && f.planRev===planRev && f.taskId===taskId &&
            f.attemptId===attemptId && f.candidateHead===run.candidateHead && f.designerThreadId===proof.threadId &&
            run.interventions.some(i=>i.id===f.interventionId&&i.kind==='design'&&i.taskId===taskId&&i.attemptId===attemptId) &&
            run.standingDecisions.some(d=>d.requestId===f.reportId&&d.outcome==='report_defect'&&d.state==='applied'));
          const auto=plan && input.recoveryWindow && input.recoveryWindow===grant?.id && !grant.revokedAt &&
            grant.threadId===proof.threadId && Date.parse(grant.startedAt)<=Date.now() && Date.parse(grant.deadline)>Date.now() &&
            run.state==='needs_design' && run.candidateHead!==run.acceptedCandidateHead &&
            run.interventions.some(i=>i.kind==='design'&&i.id===input.interventionId&&i.taskId===taskId&&i.attemptId===attemptId);
          if(installed||auto){
            record.interventionId=input.interventionId;
            if(installed)record.repairRelease=installed.release;else record.recoveryWindow=grant.id;
            save(run);
          }
          if(input.requireCandidateStart && !repair && !installed && !auto && !run.interventions.some(i=>i.id===input.interventionId&&i.attemptId===attemptId&&i.taskId===taskId&&i.kind==='verification'))throw Error('阻塞已变化');
          this.submitDesignerAmendment(id,{expectedPlanRev:planRev,designerThreadId:proof.threadId,note:repair?repair.summary+'\n'+note:note,requireCandidateStart:!!(repair||auto||installed)||input.requireCandidateStart===true},(installed||auto)?{standingId:requestId,taskId,criticAttemptId:attemptId,rejectedRevision:run.candidateHead,acceptedRevision:run.acceptedCandidateHead}:undefined,repair);
        } else if(action==='verify'&&Object.hasOwn(input,'recipe')){
          throw Error('只允许项目预先登记的验证方案');
        } else if(action==='verify'){
          await this.verify({id,expectedPlanRev:planRev,taskId,requestId,kind:input.kind,candidateRevision:input.candidateRevision,actorAttemptId:attemptId});
        } else if(action==='configure'){
          const role=run.policy.roles[input.phase];
          const ticket=phases.includes(input.phase) && role?.ceiling && run.ticketOrder?.some(t=>t.id===role.ceiling) &&
            roleChoices(run,input.phase).find(t=>t.id===input.ticket);
          if(!ticket||!runner.available(ticket.provider)) throw Error('超出当前角色授权或服务未启用');
          Object.assign(role,{ticket:ticket.id,model:ticket.model,provider:ticket.provider,effort:ticket.effort});
          run.routes[input.phase]=ticket.provider;
          run.dispatchRev++;run.dispatchHistory.push({rev:run.dispatchRev,at:record.at,...structuredClone(activeDispatch(run))});
          save(run);
        } else if(action==='pause'){
          this.pause({id,planRev,note,designer:proof.threadId},proof.threadId);
        } else if(action==='resume'){
          if(!run.operatorPause && ((!inputRecovery(run,task,attemptId)&&!browserRecovery(run,task,attemptId)&&!plannerRepair(run,attemptId)&&!legacyReportBlock(run,task,attemptId)&&!['provider-unavailable','http-timeout','http-connection'].includes(run.humanBlock?.code)) ||
             input.blockId!==run.humanBlock?.id)) throw Error('只可恢复自己的暂停或明确的服务故障');
          this.resume(id,{pauseId:input.pauseId});
        } else if(action==='reopen'){
          if(!['audit','executing'].includes(run.state)||task?.state!=='accepted'||
              task.attempts.at(-1)?.id!==attemptId||!task.attempts.at(-1)?.accepted||
              [...inFlight.values()].includes(id)||run.candidateHead!==run.acceptedCandidateHead) throw Error('需绑定当前已通过评审，且无在途或未验收候选');
          const affected=affectedTasks(plan,taskId);
          if(plan.tasks.some(t=>affected.includes(t.id)&&!['ready','accepted'].includes(t.state))) throw Error('下游已有未决交付，先处理后再开放');
          if(task.redoes>=run.policy.maxRedoes) throw Error('返工限制已到');
          task.redoes++;
          const feedback={id:randomUUID(),at:record.at,action:'modification',planRev,taskId,note,attemptId:task.attempts.at(-1).actorAttemptId,
            authority:{kind:'standing',messageId:proof.messageId}};
          (task.userFeedback??=[]).push(feedback);
          run.steering={...feedback,affected,status:'pending'};
          for(const t of plan.tasks.filter(t=>affected.includes(t.id)&&t.state==='accepted')){
            (t.invalidated??=[]).push({at:record.at,review:t.attempts.at(-1).id,reason:note,report:t.report,artifact:t.candidateArtifact});
            delete t.report;delete t.candidateArtifact;
          }
          settleSteering(run);
        } else throw Error('此操作不属于常驻权限');
        record.state='applied';
      } catch(error){record.state='rejected';record.error=error.message;throw error;}
      finally {
        const latest=get(id);
        Object.assign(latest.standingDecisions.find(d=>d.messageId===proof.messageId),record);
        event(latest,'Designer · '+action+' · '+record.state,{kind:'designer-decision',taskId,requestId});save(latest);
      }
      return record;
    },
    submitSessionFeedback(input,messageId) {
      const run=get(input.id);
      const previous=run.sessionDecisions?.find(entry=>entry.messageId===messageId);
      const fingerprint=dispatchHash(input);
      if(previous) {
        if(previous.fingerprint!==fingerprint) throw Error('该授权已用于另一项决定');
        return previous;
      }
      const delivery=taskDeliveries(run.plans.at(-1).tasks.find(task=>task.id===input.taskId)).at(-1);
      const decision={messageId,fingerprint,action:input.action,taskId:input.taskId,planRev:input.planRev};
      this.submitTaskFeedback({...input,attemptId:delivery?.actorAttemptId},decision);
      return decision;
    },
    submitTaskFeedback(input,sessionDecision,dutyId) {
      const run=get(input.id);
      const {task,record}=taskFeedbackRecord(run,input,{id:randomUUID(),at:new Date().toISOString()});
      if(record.outputRecovery && [...inFlight.values()].includes(run.id)) throw new Error('等待本次在途派工收尾后再重试');
      if(input.retryAtDefault===true) record.retryAtDefault=defaultActorRetry(run,task,input);
      if(input.retryOutputTokens!==undefined) record.retryOutputEnvelope=outputEnvelopeRetry(run,task,input);
      if(input.retryWithoutThinking===true) record.retryWithoutThinking=deepSeekNonThinkingRetry(run,task,input);
      record.authority=dutyId ? {kind:'duty',dutyId} : sessionDecision ?
        {kind:'session',messageId:sessionDecision.messageId} : {kind:'operator'};
      if(sessionDecision) {
        sessionDecision.feedbackId=record.id;
        (run.sessionDecisions ??= []).push(sessionDecision);
      }
      (task.userFeedback ??= []).push(record);
      if(record.action!=='comment') {
        const plan=run.plans.at(-1);
        const affected=record.outputRecovery ? [task.id] :
          record.action==='escalation' ? plan.tasks.map(item=>item.id) : affectedTasks(plan,task.id);
        run.steering={...record,affected,status:'pending'};
        run.state='steering_pending';
        run.notice=record.outputRecovery ? '已登记输出修正，等待重试 Actor。' :
          record.action==='escalation' ? '已中断在途执行与评审，准备交 Planner 重排。' : '已提交修正。正在运行的目标 Actor 将被中断，评审保持原流程。';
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
      event(run,task.id+' · 已登记用户反馈',{operation:operationFor(record.action),feedbackId:record.id,taskId:task.id,
        ...(record.action==='escalation' ? {route:escalate(sessionDecision || dutyId ? 'designer' : 'operator','steering',record.id)} : {})});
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
    previewDispatch(input) {
      const saved=settings();
      const roles=Object.fromEntries(phases.map(phase=>{
        const previous=saved.roles[phase];
        const patch=input.roles?.[phase] ?? {};
        // Budget-only changes must never silently switch a role back to a default model.
        const changesRoute=['ticket','provider','model','effort'].some(key=>Object.hasOwn(patch,key));
        const role=changesRoute ? {maxCalls:previous.maxCalls} : {...previous};
        return [phase,{...role,...patch,protection:{...previous.protection,...patch.protection}}];
      }));
      if(input.visionModel!==undefined && input.visionModel!=='' && !visionOptions().some(t=>(t.value??t.model)===input.visionModel))throw Error('请选择已登记的视觉模型');
      const policy = dispatchPolicy({...saved,...input,roles},tickets());
      for (const role of Object.values(policy.roles)) {
        if (role.model && !tickets().some(item => item.provider === role.provider && item.model === role.model)) {
          throw new Error('请从该服务商的模型目录选择模型');
        }
      }
      for (const phase of phases) {
        const role=policy.roles[phase];
        if (role.ticket || role.ceiling) configureRoleTickets(role,phase,ladder(),[],tickets());
      }
      return policy;
    },
    configureDispatch(input) {
      const policy=this.previewDispatch(input);
      db.prepare('INSERT OR REPLACE INTO dispatch_settings VALUES (1, ?)').run(JSON.stringify(policy));
      return policy;
    },
    subscribeChanges(observer) {
      observers.add(observer);
      return ()=>observers.delete(observer);
    },
    subscribeMergeQueue:observer=>lifecycle?.subscribeMergeQueue?.(observer),
    dispatchReady,
    featureMeter,
    nextDutyDeadline() {
      return Math.min(...list().filter(r=>r.policy?.feature?.seconds && !r.featureBlock && !r.archivedAt && !r.audit?.accepted && !['done','superseded'].includes(r.state)).map(r=>featureMeter(r).start+r.policy.feature.seconds*1000),...list().filter(run=>run.state!=='superseded' && run.designerDuty?.state==='active')
        .map(run=>Date.parse(run.designerDuty.deadline)).filter(Number.isFinite));
    },
    nextDesignerCheck() {
      const now=Date.now();
      return Math.min(...list().filter(run=>run.state!=='superseded').flatMap(run=>[
        run.designerDuty?.state==='active' ? Date.parse(run.designerDuty.deadline) : run.standingCheck?.nextAt,
        ...[run.designerDuty,...(run.designerDutyHistory ?? [])].map(duty=>
          duty?.state==='active' ? duty.schedule?.nextAt : duty?.schedule?.reportDueAt),
        ...(shouldWakeDesigner(run) ? (run.designerInboxReceipts ?? []).filter(receipt=>
          receipt.state!=='delivered' && receipt.transport &&
          (receipt.relayDigest || run.interventions.some(issue=>issue.id===receipt.key))).map(receipt=>receipt.reconcileAfter) : []),
      ]).filter(at=>Number.isFinite(at) && at>now));
    },
    close: () => { lifecycle?.close(); db.close(); },
    async drain() {
      for (let i = 0; i < 128 && list().some(run => ACTIVE.has(run.state) || pendingAutomaticPatch(run) || ['merge_queued','integration_conflict','steering_pending'].includes(run.state)); i++) {
        if(!await tick() && !list().some(run=>!run.operatorPause && !run.featureBlock && (ACTIVE.has(run.state) || run.state==='integration_conflict'))) break;
      }
    },
    restartEpoch(id,expectedPlan,acceptedHead,providers){
      const prior=get(id);
      if(prior.mode!=='live'||prior.state==='superseded'||prior.designerDuty?.state==='active'||
        prior.plans.at(-1)?.rev!==expectedPlan||prior.acceptedCandidateHead!==acceptedHead||
        prior.candidateHead!==acceptedHead||!acceptedHead||captureCandidateBase(candidateWorkspace).baseline!==acceptedHead)
        throw Error('原运行、计划或已验收基线不匹配');
      if(prior.designHash&&createHash('sha256').update(prior.design).digest('hex')!==prior.designHash)throw Error('原设计摘要不一致');
      return this.submit({previousId:id,mode:'live',title:prior.title,design:prior.design,evidence:prior.evidence,delivery:prior.delivery},providers,prior);
    },
    submit(input, providers = [], restart, hostedDraft) {
      const mode = input.mode ?? 'fixed';
      if (!['fixed', 'live'].includes(mode)) throw new Error('未知运行模式');
      const prior = input.previousId ? get(input.previousId) : null;
      if(prior?.operatorPause) throw Error('请先解除当前设计的主创暂停');
      if (prior?.lifecycle && lifecycle?.fingerprint!==prior.lifecycle) throw new Error('原 Feature 生命周期配置未启用');
      if (browserReplaysInFlight.has(prior?.id) || prior?.state==='closing' || prior?.steering?.status==='pending' ||
          (prior && [...inFlight.values()].includes(prior.id))) throw new Error('先完成上一版在途工作');
      const delivery=input.delivery ?? prior?.delivery ?? 'report';
      if (!['report','candidate'].includes(delivery)) throw new Error('未知交付类型');
      if (delivery==='candidate' && (!candidateWorkspace || mode!=='live')) throw new Error('候选交付需要已配置的工作区和真实运行模式');
      if (prior && delivery!==(prior.delivery ?? 'report')) throw new Error('需要改变交付类型时请新建 Feature');
      if (prior?.candidateBase && prior.candidateBase.path!==candidateWorkspace) throw new Error('候选工作区与原设计不一致');
      const candidateBase=delivery==='candidate' ? (prior?.candidateBase ?? captureCandidateBase(candidateWorkspace)) : undefined;
      const evidenceBase=!((hostedDraft||prior?.hostedFeature)&&delivery==='report') && mode==='live' && candidateWorkspace && (delivery==='report' || loadReportEvidence) ? captureEvidenceBase(candidateWorkspace) : undefined;
      const reportEvidence=evidenceBase && loadReportEvidence ? registerReportEvidence(loadReportEvidence(),evidenceBase.path) : undefined;
      if(reportEvidence) evidenceBase.baseline=reportEvidence.revision;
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
        maxCalls:settingCount(input.maxCalls,40,1),maxRedoes:settingCount(input.maxRedoes,3),
      };
      if(prior?.policy?.feature && dispatch.policy) dispatch.policy.feature=structuredClone(prior.policy.feature);
      if (prior && (prior.archivedAt || list().some(run => run.previousId === prior.id))) throw new Error('请从最新设计修订');
      const designerThreadId=prior?.designerThreadId ?? (input.designerThreadId ? required(input.designerThreadId,'Designer 会话 ID',36) : undefined);
      const designerName=designerThreadId ? hostedDraft?.title ?? designerTitles.get(designerThreadId) ?? prior?.designerName : undefined;
      const taskNumberStart=prior ? Math.max(prior.taskNumberStart ?? 0,
        ...prior.plans.flatMap(plan=>plan.tasks.map(task=>task.number ?? 0))) : 0;
      if (input.designerThreadId && !designerName) throw new Error('本机未找到该 Designer 会话');
      const run = {
        id: randomUUID(), title: required(input.title, 'Feature 标题', 180), design: required(input.design, 'design.md'),
        evidence: typeof input.evidence === 'string' ? input.evidence : '',
        designerName, designerThreadId, ...(hostedDraft||prior?.hostedFeature?{hostedFeature:true}:{}), taskNumberStart, instanceName:prior?.instanceName,
        designerWake:prior?.designerWake?.threadId===designerThreadId ? prior?.designerWake : undefined,
        designerWakeDisabled:prior?.designerThreadId===designerThreadId ? prior?.designerWakeDisabled : undefined,
        designerDuty:prior?.designerDuty?.threadId===designerThreadId && prior?.designerDuty?.state==='active' ? prior.designerDuty : undefined,
        state: 'planning', mode, ...dispatch, delivery, candidateBase, evidenceBase, candidateExecution, candidateHead, acceptedCandidateHead:candidateHead,
        projectSkills:loadSkills?.(),
        reportEvidence,requireEvidenceDeclaration:mode==='live' && runner.requireEvidenceDeclaration===true,
        steeringInput:prior?.steering?.status==='design' ? prior.steering : undefined,
        browserProfile:candidateExecution ? browserVerifier?.fingerprint : undefined,
        lifecycle:(hostedDraft||prior?.hostedFeature)&&delivery==='report'?undefined:lifecycle?.fingerprint,
        dispatchRev:1, dispatchHistory:mode==='live' ? [{rev:1,at:new Date().toISOString(),...dispatch}] : [],
        designRev: (prior?.designRev ?? 0) + 1, previousId: prior?.id,
        calls: 0, plans: [], events: [], plannerAttempts: [],
      };
      if(restart){
        run.epochSource={id:restart.id,planRev:restart.plans.at(-1).rev,acceptedHead:restart.acceptedCandidateHead,
          obligations:obligations(restart.plans.at(-1)),inputs:sources(restart)};
      }
      run.criteria=designCriteria(run.design);
      visualRequirements(run.criteria);
      run.designFigures=figureRegister('Designer',run.design);
      if(run.requireEvidenceDeclaration&&!run.criteria.length&&!run.epochSource?.obligations.length) throw Error('请在 design.md 逐行列出成功标准，例如 - SC-1 可验证的成功条件');
      run.designHash=createHash('sha256').update(run.design).digest('hex');
      event(run, '提交设计 epoch ' + (run.designRev-1),{operation:'design'});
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
    saveGlobalDispatch(input,providers=[]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const policy=this.configureDispatch(input);
        let updated=0;
        for(const run of list()) {
          if(run.mode!=='live' || run.archivedAt) continue;
          if(!['planning','executing','waiting','needs_design'].includes(run.state)){
            if(['audit','awaiting_candidate'].includes(run.state) && policy.feature && !run.audit?.accepted){
              run.policy.feature=structuredClone(policy.feature);
              event(run,'更新整个功能执行保护',{operation:'configure',limits:policy.feature});save(run);updated++;
            }
            continue;
          }
          const preview=this.applyDispatch(run.id,{preview:true},providers);
          const saved=this.applyDispatch(run.id,{expectedRev:preview.rev,fingerprint:preview.fingerprint},providers);
          if(saved.dispatchRev!==preview.rev) updated++;
        }
        db.exec('COMMIT');
        return {...policy,updatedRuns:updated};
      } catch(error) {
        db.exec('ROLLBACK');
        throw error;
      }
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
      event(run,'已为后续派工应用新的调度设置',{operation:'configure',previous:rev,current:run.dispatchRev});
      save(run);
      return run;
    },
    holdForRegistration() {
      for(const run of list()) {
        if(!ACTIVE.has(run.state)) continue;
        run.resumeState=run.state;
        run.state='waiting';
        run.notice='工厂等待注册，登记后可恢复派工。';
        event(run,run.notice,{kind:'factory-registration-hold'});
        save(run);
      }
    },
    pause({id,planRev,note},designer) {
      const run=get(id);
      if(!ACTIVE.has(run.state) || (run.plans.at(-1)?.rev ?? 0)!==planRev || run.operatorPause ||
        run.steering?.status==='pending') throw Error('只能暂停当前计划的后续派工');
      run.operatorPause={designer,id:randomUUID(),at:new Date().toISOString(),planRev,note:required(note,'暂停原因')};
      event(run,(designer?'Designer':'主创')+'暂停后续派工：'+run.operatorPause.note,{kind:'operator-pause',operation:'pause',pauseId:run.operatorPause.id});
      save(run);
      return run.operatorPause;
    },
    resume(id,{pauseId}={}) {
      const run = get(id);
      if(featureMeter(run)?.hit) throw Error('整个功能已达到执行保护上限，不能直接恢复');
      if(run.operatorPause || pauseId!==undefined) {
        if(!run.operatorPause || run.operatorPause.id!==pauseId) throw Error('请核对当前主创暂停记录');
        delete run.operatorPause;
        event(run,'解除派工暂停',{kind:'operator-resume',operation:'resume',pauseId});
        save(run);
        return run;
      }
      if ([...inFlight.values()].includes(id) || run.state !== 'waiting') throw new Error('当前不能恢复');
      if(run.humanBlock?.code==='critic-receipt-unknown') throw new Error('须明确确认对原候选重新评审');
      run.state = run.resumeState;
      run.notice = '';
      const block=run.humanBlock;
      delete run.humanBlock;
      event(run,'恢复派工',{kind:'resumed',severity:'success',taskId:block?.taskId,role:block?.role,attemptId:block?.attemptId});
      save(run);
      return run;
    },
    retryTask({id,planRev,taskId,attemptId,supplement,picture,designerThreadId,retryOutputTokens,candidateRevision,note,retryWithoutThinking,actorAttemptId},{dutyId}={}) {
      const run=get(id);
      const plan=run.plans.at(-1);
      const task=plan?.tasks.find(item=>item.id===taskId);
      if(retryOutputTokens!==undefined || candidateRevision!==undefined || retryWithoutThinking!==undefined || actorAttemptId!==undefined) {
        return startCriticOutputRetry(run,plan,task,{planRev,attemptId,retryOutputTokens,candidateRevision,note,
          retryWithoutThinking,actorAttemptId},dutyId);
      }
      const building=task?.state==='build_wait';
      const token=building ? task.buildBlock?.id : task?.evidenceBlock?.id ?? task?.attempts.at(-1)?.id;
      if(run.state!=='executing' || run.steering?.status==='pending' || plan?.rev!==planRev ||
          !['build_wait','transport_wait'].includes(task?.state) || token!==attemptId) {
        throw new Error('当前任务请求无法重试');
      }
      if(supplement!==undefined || task.evidenceBlock) {
        const last=task.attempts.at(-1);
        if(building || !token || (!task.evidenceBlock && last?.diagnostic?.code!=='verification-unavailable') ||
            (run.designerThreadId && designerThreadId!==run.designerThreadId) ||
            !Array.isArray(supplement) || (!supplement.length&&!picture)) throw Error('请由绑定 Designer 补齐本次阻塞所需资料');
        const items=supplement.map(entry=>{
          const name=required(entry?.name,'资料名称',Infinity);
          const source=required(entry?.source,'资料出处',Infinity);
          required(entry?.text,'资料原文',Infinity);
          const text=entry.text;
          const sha256=createHash('sha256').update(text).digest('hex');
          if(entry.sha256!==sha256) throw Error('资料原文摘要不一致');
          return {name,source,text,sha256};
        });
        if(task.missingInputs?.some(name=>!items.some(i=>i.name===name))) throw Error('仍缺少任务指定资料');
        if(picture){
          const scope={runId:id,planRev,taskId,attemptId,actorAttemptId:last?.actorAttemptId,candidateHead:run.candidateHead};
          if(!reviewImages||!scope.actorAttemptId||last.phase!=='critic'||!task.report||task.candidateArtifact||
             !Array.isArray(picture.ids)||!picture.ids.length||new Set(picture.ids).size!==picture.ids.length)
            throw Error('图证必须绑定原报告和独立评审');
          const ticket=roleChoices(run,'critic').find(p=>p.id===picture.ticket && p.provider==='codex' && runner.available(p.provider));
          if(!ticket)throw Error('图证复评需要明确选择当前上限内可用的 Codex 读图档位');
          const images=picture.ids.map(id=>reviewImages(scope,id).meta);
          task.pictureProof={scope,images,ticket:ticket.id};
        }
        (task.inputReceipts??=[]).push({at:new Date().toISOString(),planRev,attemptId,designerThreadId,items,...(picture?{pictureProof:task.pictureProof}:{})});
        task.missingInputs=[];
        delete task.evidenceBlock;
        delete task.infrastructureRetry;
        task.state=picture?.reviewOnly?'submitted':'ready';
        event(run,task.id+(picture?.reviewOnly?' · 已登记图证，复评原报告':' · 已登记补充资料，交原任务 Actor 补全交付'),{kind:'evidence-supplied',taskId,attemptId});
        save(run);
        return run;
      }
      if(building) {
        if(candidateExecutor?.fingerprint!==run.candidateExecution) throw new Error('原候选执行 profile 未启用');
        checkCandidateBuild();
        const pending=task.pendingBuild;
        if(pending) {
          const attempt=task.attempts.at(-1);
          if(attempt?.id!==pending.attemptId || run.candidateHead!==pending.featureHead) throw new Error('原候选的 Git 基线已变化，保留已有结果供裁决');
          let executor=task.checkout ? candidateExecutor.inWorkspace(task.checkout.path) : candidateExecutor;
          if(pending.editablePaths && (pending.editablePaths.length!==executor.files.length || pending.editablePaths.some((file,i)=>file!==executor.files[i]))) {
            executor=executor.scoped(pending.editablePaths,candidateTaskScopes.get(task.id)?.anchorBytes);
          }
          const checkout=executor.input(task.checkout ?? run.candidateBase,pending.head);
          try {
            recordCandidateDelivery(run,plan,task,attempt,executor,checkout,pending);
            captureReferences(run,plan,task,attempt,pending.references,attempt.revision);
            deliver(task,attempt);
            attempt.status='finished';
            delete attempt.error;
            delete attempt.diagnostic;

          } catch(error) {
            if(error.code!=='candidate-proposal-rejected') throw error;
            attempt.error=error.message;
            delete attempt.diagnostic;
            rejectCandidate(run,task,error.message);
          }
          delete task.pendingBuild;
        } else task.state='ready';
        delete task.buildBlock;
        save(run);
        return run;
      }
      const interrupted=task.attempts.at(-1);
      if(interrupted?.recovery?.state==='receipt-unknown') {
        if(interrupted.phase==='critic' && (interrupted.actorAttemptId!==task.attempts.findLast(item=>item.phase==='actor')?.id ||
          interrupted.reviewedRevision!==task.candidateArtifact?.revision)) throw Error('原交付已变化，不能重新评审');
        Object.assign(interrupted.recovery,{state:'authorized',at:new Date().toISOString(),dutyId});
      }
      task.state=interrupted?.phase==='critic' ? 'submitted' : 'ready';
      event(run,task.id+' · 已请求重试');
      save(run);
      return run;
    },
    syncDesignerNames() {
      const entries=list();
      for (const item of entries) {
        const sessionName=designerTitles.get(item.designerThreadId);
        if (sessionName && sessionName!==item.designerName) {
          save({...item,designerName:sessionName});
        }
      }
    },
    authorizeDesignerAmendment(id) {
      const run=get(id);
      if (!run.designerThreadId) throw new Error('请先绑定 Designer 会话');
      if (!run.plans.length || run.archivedAt || ['done','superseded','closing'].includes(run.state)) throw new Error('当前状态不能授权设计补充');
      const key=randomUUID();
      run.designerAmendmentGrant={hash:createHash('sha256').update(key).digest('hex'),expiresAt:Date.now()+30*60*1000};
      save(run);
      return {key,designerThreadId:run.designerThreadId,expiresAt:run.designerAmendmentGrant.expiresAt};
    },
    submitDesignerAmendment(id,{key,designerThreadId,note,expectedPlanRev,requireCandidateStart},replanRequest,repair) {
      const run=get(id);
      const grant=run.designerAmendmentGrant;
      const plan=run.plans.at(-1);
      if(!run.designerThreadId || designerThreadId!==run.designerThreadId) throw new Error('Designer 会话与绑定不符，授权无效');
      if(key!==undefined) {
        if(!grant || grant.expiresAt<Date.now() || typeof key!=='string' ||
            createHash('sha256').update(key).digest('hex')!==grant.hash) throw new Error('设计补充授权无效或已过期');
      } else if((plan?.rev??0)!==expectedPlanRev) throw new Error('计划已变化，请重新读取当前计划');
      if ((!plan&&!(repair&&run.state==='needs_design')) || run.archivedAt || !['waiting','needs_design','executing','audit','awaiting_candidate'].includes(run.state) ||
          [...inFlight.values()].includes(id)) throw new Error('请等待当前派工结束或暂停后再提交设计补充');
      if (run.policy?.roles.planner.provider!=='codex' || !runner.available('codex')) throw new Error('此入口需要已连接的 Codex Planner');
      if (run.designAmendment?.status==='planning') throw new Error('请等待当前重写计划完成');
      if (run.plans.length-1 >= (run.policy?.plannerRevisions ?? 1)) throw new Error('已达到 Planner 返工限制');
      const amendmentId=randomUUID();
      let rejectedCandidate;
      if (replanRequest) {
        const standing=replanRequest.standingId && run.standingDecisions?.some(d=>d.requestId===replanRequest.standingId &&
          d.action==='plan' && d.state==='pending' && (d.repairRelease||d.recoveryWindow) && d.threadId===designerThreadId && d.planRev===plan.rev &&
          d.taskId===replanRequest.taskId && d.attemptId===replanRequest.criticAttemptId);
        if (!standing && (!run.designerDuty || run.designerDuty.id!==replanRequest.dutyId || run.designerDuty.state!=='active' ||
            !(Date.parse(run.designerDuty.deadline)>Date.now()))) throw new Error('候选重排需要有效的 Designer 代班授权');
        rejectedCandidate=prepareRejectedCandidateReplan(run,plan,amendmentId,replanRequest);
        if(standing)Object.assign(rejectedCandidate,{standingId:replanRequest.standingId,sourcePlan:plan.rev});
      } else if (run.candidateExecution && run.candidateHead!==run.acceptedCandidateHead) {
        throw new Error('请先处理未验收候选');
      }
      run.designAmendment={id:amendmentId,designerThreadId,requireCandidateStart,note:required(note,'设计补充',8000),
        at:new Date().toISOString(),source:plan?dagCoordinates(run,plan):{epoch:run.designRev-1},status:'planning',
        ...(rejectedCandidate ? {rejectedCandidate} : {})};
      (run.designAmendments ??= []).push(run.designAmendment);
      if(key!==undefined) delete run.designerAmendmentGrant;
      run.state='planning';
      run.notice='Designer 已提交授权补充，Planner 将重写计划。';
      event(run,run.notice);
      save(run);
      return {state:run.state,amendmentId:run.designAmendment.id};
    },
    submitDesignerDesign(input,providers=[]) {
      const binding=required(input.designerThreadId,'Designer 会话 ID',36);
      const prior=input.id ? get(input.id) : null;
      if(prior) {
        if(prior.designerThreadId!==binding) throw new Error('Designer 会话与绑定不符，授权无效');
        if((prior.plans.at(-1)?.rev ?? 0)!==input.expectedPlanRev) throw new Error('计划已变化，请重新读取当前计划');
        if(prior.design===input.design?.trim()) throw new Error('设计未变化。请使用同 epoch 的重写计划接口。');
        if(prior.designAmendment?.status==='planning') throw new Error('请等待当前重写计划完成');
      } else {
        if(input.expectedPlanRev!==0 || !designerTitles.has(binding)) throw new Error('初次设计需要有效的本机 Designer 会话');
        if(list().some(run=>run.designerThreadId===binding && !run.archivedAt && run.state!=='superseded')) {
          throw new Error('Designer 已有功能，请使用当前运行提交新版设计');
        }
      }
      return this.submit({title:prior?.title ?? designerTitles.get(binding),designerThreadId:prior ? undefined : binding,
        design:input.design,evidence:input.evidence ?? prior?.evidence,delivery:prior?.delivery ?? input.delivery,
        previousId:prior?.id,mode:'live'},providers);
    },
    bindDesigner(id, threadId) {
      const run=get(id);
      const binding=required(threadId,'Designer 会话 ID',36);
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(binding)) {
        throw new Error('Designer 会话 ID 格式不正确');
      }
      if (run.designerThreadId && run.designerThreadId!==binding) throw new Error('该功能已绑定 Designer 会话');
      const designerName=designerTitles.get(binding);
      if (!designerName) throw new Error('本机未找到该 Designer 会话');
      const byId=new Map(list().map(item=>[item.id,item]));
      const rootOf=item=>{
        while(item.previousId && byId.has(item.previousId)) item=byId.get(item.previousId);
        return item.id;
      };
      const root=rootOf(run);
      if ([...byId.values()].some(item=>rootOf(item)===root && item.designerThreadId && item.designerThreadId!==binding)) {
        throw new Error('该功能已绑定其他 Designer 会话');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        for(const item of byId.values()) {
          if(rootOf(item)===root) save({...item,designerName,designerThreadId:binding});
        }
        db.exec('COMMIT');
      } catch(error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return {designerName,designerThreadId:binding};
    },
    renameInstance(id,name){
      const run=get(id);
      if(!run||run.state==='superseded'||typeof name!=='string'||/[\x00-\x1f]/.test(name))throw Error('请为当前实例提供单行名称');
      run.instanceName=name.trim()||undefined;
      save(run);
      return {instanceName:run.instanceName??null};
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
    audit(id, planRev, accepted, note, revision, {designerDutyId,mergeAuthorized=false,findings}={}) {
      const run = get(id);
      if(accepted && featureMeter(run)?.hit) throw Error('整个功能已达到执行保护上限，需主创调整');
      if (run.state !== 'audit' || run.plans.at(-1)?.rev !== planRev) throw new Error('验收状态或版本不匹配');
      if (typeof accepted !== 'boolean') throw new Error('请明确验收决定');
      if (accepted && run.delivery==='candidate') {
        if (!candidateWorkspace || !run.candidate || run.candidate.planRev!==planRev || revision!==run.candidate.revision) {
          throw new Error('终验必须明确确认已登记的同一候选提交');
        }
        verifyCandidate(candidateWorkspace,run.candidateBase,revision);
      }
      const auditEvidence=[];
      if(accepted){
        for(const obligation of run.plans.at(-1).obligations??[]){
          const owners=run.plans.at(-1).tasks.filter(t=>t.checks?.includes(obligation.id));
          if(!owners.length||owners.some(t=>t.state!=='accepted'||!t.attempts.some(a=>a.phase==='critic'&&a.accepted===true)))throw Error('验收责任缺少独立评审 '+obligation.id);
          auditEvidence.push({...obligation,owners:owners.map(t=>t.id)});
        }
        if(run.designHash && createHash('sha256').update(run.design).digest('hex')!==run.designHash) throw Error('原设计摘要不一致');
        for(const criterion of run.criteria??[]) {
          const tasks=run.plans.at(-1).tasks.filter(t=>t.covers?.includes(criterion.id));
          if(!tasks.length) throw Error('缺少覆盖任务 '+criterion.id);
          const evidence=tasks.map(t=>{
            const verdict=t.attempts.findLast(a=>a.phase==='critic' && a.accepted===true);
            const actor=t.attempts.find(a=>a.phase==='actor' && a.id===verdict?.actorAttemptId);
            if(t.state!=='accepted'||!actor||(!actor.report&&!t.report&&!t.candidateArtifact?.revision)) throw Error('缺少独立验收证据 '+criterion.id);
            return {taskId:t.id,actor:actor.id,critic:verdict.id,revision:t.candidateArtifact?.revision};
          });
          auditEvidence.push({...criterion,evidence,finding:required(findings?.[criterion.id],criterion.id+' 验收依据',Infinity)});
        }
      }
      run.audit = { designHash:run.designHash,auditEvidence,revision:accepted ? run.candidate?.revision : undefined, accepted, note: required(note, '验收意见', 4000), at: new Date().toISOString(), planRev, ...(designerDutyId ? {dutyId:designerDutyId} : {}), ...(accepted && mergeAuthorized===true && run.lifecycle ? {mergeAuthorized:true} : {}) };
      if(accepted) finishDuty(run,'audit');
      run.state = accepted ? (run.lifecycle ? (run.candidate ? 'merge_queued' : 'closing') : 'done') : 'needs_design';
      if (accepted && run.lifecycle) {
        if (lifecycle?.fingerprint!==run.lifecycle) throw new Error('原 Feature 生命周期配置未启用');
        run.closeout={};
      }
      event(run, accepted ? '终验通过' : '终验退回设计',{operation:'audit',planRev,revision,accepted});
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
        checkIntegrationReceipt(run);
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
      const interrupted=repair?.attempts.at(-1);
      if(run.state==='merge_blocked' && interrupted?.recovery?.state==='receipt-unknown') {
        const recovery=interrupted.recovery;
        if(!recoverState[repair.state] || recovery.base!==run.closeout.target.base ||
          lifecycle.target(run.audit.revision).base!==recovery.base || recovery.revision!==repair.integrated?.revision)
          throw new Error('集成基线或候选已经变化，请重新核对后再准备合入');
        Object.assign(recovery,{state:'authorized',at:new Date().toISOString()});
        repair.state=recoverState[repair.state];
        run.state='integration_conflict';
        run.notice='';
        event(run,'确认恢复中断的集成请求',{attemptId:interrupted.id,role:interrupted.phase});
        save(run);
        return run;
      }
      if(repair?.artifact && repair.state==='acting' && lifecycle.target(run.audit.revision).base===run.closeout.target?.base) {
        repair.integrated=lifecycle.publishRepair(run.id,run.closeout.target,repair.artifact.revision);
        repair.state='submitted';
        run.state='integration_conflict';
        run.notice='';
        save(run);
        return run;
      }
      if(run.state==='merge_blocked' && run.closeout.dutyMergeAttempt) {
        event(run,'重新核对已授权的集成提交',{kind:'merge-recheck',revision:run.closeout.dutyMergeAttempt});
        delete run.closeout.dutyMergeAttempt;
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
