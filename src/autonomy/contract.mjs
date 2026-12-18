import {isAbsolute} from 'node:path';
import {decisionHash} from '../primitives.mjs';

function requireValue(condition, message) {
  if (!condition) throw Error(message);
}
const text = value => typeof value === 'string' && value.trim();
const list = value => Array.isArray(value) && value.length > 0 && value.every(text);
const keys = (obj, names) => {
  for (const key of Object.keys(obj)) requireValue(names.includes(key), '未知配置字段 '+key);
};
export function levels(tasks) {
  const done = new Set(), rows = [];
  while (done.size < tasks.length) {
    const row = tasks.filter(t=>!done.has(t.id) && t.deps.every(dep=>done.has(dep)));
    requireValue(row.length, '任务依赖成环或引用不存在的任务');
    rows.push(row.map(t=>t.id));
    for (const t of row) done.add(t.id);
  }
  return rows;
}

export function contract(input) {
  const config = structuredClone(input);
  keys(config,['version','name','source','sha','design','roles','limits','browser','tasks','integration','decompose']);
  requireValue(config.version===1 && text(config.name) && text(config.design), '请提供 version 1、名称和完整设计');
  requireValue(isAbsolute(config.source) && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(config.sha), '需要项目绝对路径和完整提交 SHA');
  const {limits, roles, browser} = config;
  function integers(object, fields) {
    for (const k of fields) requireValue(Number.isSafeInteger(object[k]) && object[k]>=0, '请显式提供非负整数 '+k);
  }
  const names=['concurrency','tokens','seconds','redos'];
  keys(limits,names);
  integers(limits,names);
  requireValue(limits.concurrency>0, '并发名额必须大于零');
  keys(roles,['actor','critic','planner','conductor']);
  requireValue(roles.actor && roles.critic && !!roles.planner===!!roles.conductor, '需要 Actor、Critic，模型编排还需同时配置 Planner 和 Conductor');
  for (const r of Object.values(roles)) {
    keys(r,['model','effort','seconds','tokens','rounds']);
    requireValue(text(r.model) && /^[a-z0-9._-]+$/i.test(r.model) && text(r.effort) && /^[a-z]+$/.test(r.effort),'请检查模型名和推理档位');
    integers(r,['seconds','tokens','rounds']);
  }
  if (browser) {
    keys(browser,['chrome','playwright']);
    requireValue(isAbsolute(browser.chrome) && isAbsolute(browser.playwright), '浏览器和 Playwright 需要本机绝对路径');
  }
  if (config.decompose!==undefined) requireValue(typeof config.decompose==='boolean' && (!config.decompose ||
    (config.roles.planner && config.integration)), '自主拆分需要规划、编排和整合复验');
  const seen = new Set(['audit','integration','orchestrate']);
  requireValue(Array.isArray(config.tasks) && config.tasks.length,'至少需要一个独立成果');
  for (const t of config.tasks) {
    keys(t,['id','title','goal','criteria','deps','allow','visual','probe']);
    requireValue(text(t.id) && /^[a-z][a-z0-9-]*$/.test(t.id) && !seen.has(t.id), '任务编号无效、保留或重复');
    seen.add(t.id);
    requireValue(text(t.title) && text(t.goal) && list(t.criteria) && new Set(t.criteria).size===t.criteria.length, '任务需要独立成果、目标和不重复的验收条件');
    requireValue(Array.isArray(t.deps) && new Set(t.deps).size===t.deps.length, '依赖必须是无重复的数组');
    requireValue(list(t.allow) && t.allow.every(p=>!/[\\:*?"<>|\x00-\x1f]/.test(p) &&
      !p.replace(/\/$/,'').split('/').some(x=>!x || /[. ]$/.test(x) || /^\.(git|codex|factory)$/i.test(x))), '写入范围只能是明确的相对文件或目录');
    requireValue(typeof t.visual==='boolean' && (!t.visual || browser),'视觉任务需要配置浏览器');
  }
  for (const t of [...config.tasks,config.integration].filter(Boolean)) {
    if (t.visual) requireValue(t.probe?.some(s=>s[0]==='shot'),'视觉验收须预置至少一张独立实拍');
    if (t.probe!==undefined) requireValue(browser && Array.isArray(t.probe) && t.probe[0]?.[0]==='open' &&
      t.probe.at(-1)?.[0]==='eval', '独立浏览器检查必须以 open 开始、以布尔 eval 结束');
  }
  levels(config.tasks);
  if (config.integration) {
    keys(config.integration,['criteria','visual','probe']);
    requireValue(list(config.integration.criteria) && typeof config.integration.visual==='boolean' &&
      (!config.integration.visual || browser),'请检查集成验收条件和浏览器');
  }
  requireValue(config.integration || config.tasks.length===1,'多任务需要独立集成验收条件');
  return config;
}

export function leaves(tasks) {
  return tasks.filter(t=>!tasks.some(other=>other.deps.includes(t.id))).map(t=>t.id);
}
export function digest(config) { return decisionHash({contract:config}); }
export function parseReply(text) {
  const reply = JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*/,'').replace(/\s*\x60\x60\x60$/,''));
  requireValue(reply && typeof reply==='object' && !Array.isArray(reply),'缺少结构化交付');
  return reply;
}
export function reviewReply(reply,task,sha) {
  keys(reply,['verdict','sha','findings','summary']);
  requireValue(reply.sha===sha && ['approve','reject','blocked'].includes(reply.verdict) && text(reply.summary), '评审必须针对本次提交并说明结论');
  if (reply.verdict!=='blocked') {
    requireValue(Array.isArray(reply.findings) && reply.findings.length===task.criteria.length &&
      reply.findings.every((f,i)=>f.index===i+1 && typeof f.pass==='boolean' && text(f.evidence)), '评审须逐条列出依据');
    requireValue(reply.findings.every(f=>f.pass)===(reply.verdict==='approve'), '评审与逐条结果不符');
  }
  return reply;
}
export function orchestration(reply,tasks,decompose=false) {
  if (decompose) return partition(reply,tasks);
  requireValue(text(reply.report) && reply.accepted===true && Array.isArray(reply.tasks) && reply.tasks.length===tasks.length,
    reply.report || '编排未获认可');
  const result = tasks.map(t=>{
    const record=reply.tasks.find(r=>r.id===t.id);
    requireValue(record && text(record.guidance) && Array.isArray(record.deps) && t.deps.every(d=>record.deps.includes(d)) &&
      record.deps.length===new Set(record.deps).size, '编排遗漏成果或移除了必需依赖');
    keys(record,['id','guidance','deps']);
    return {...t,guidance:record.guidance,deps:record.deps};
  });
  levels(result);
  return result;
}

function partition(reply,inputs) {
  requireValue(reply.accepted===true && text(reply.report) && Array.isArray(reply.tasks) && reply.tasks.length,reply.report||'编排未通过');
  const owner=new Map(), ids=new Set(['integration','audit','orchestrate']);
  const specs=reply.tasks.map(r=>{
    keys(r,['id','title','goal','guidance','deps','covers']);
    requireValue(text(r.id)&&/^[a-z][a-z0-9-]*$/.test(r.id)&&!ids.has(r.id)&&
      text(r.title)&&text(r.goal)&&text(r.guidance)&&list(r.covers)&&Array.isArray(r.deps)&&
      new Set(r.deps).size===r.deps.length,'任务格式、编号或依赖无效');
    ids.add(r.id);
    const items=r.covers.map(k=>{
      const item=inputs.find(t=>t.id===k);
      requireValue(item&&!owner.has(k),'重复或未知验收项 '+k);
      owner.set(k,r.id);
      return item;
    });
    const {id,title,goal,guidance,deps}=r;
    const checks=items.flatMap(t=>t.probe?[t.probe]:[]);
    return {id,title,goal,guidance,deps,criteria:items.flatMap(t=>t.criteria),
      allow:[...new Set(items.flatMap(t=>t.allow))],visual:items.some(t=>t.visual),
      ...(checks.length?{probe:checks.flatMap((p,i)=>p.map(step=>step[0]==='shot'?['shot','p'+i+'-'+step[1]]:step))}:{})};
  });
  const ancestors=new Map();
  for (const id of levels(specs).flat()) {
    const {deps}=specs.find(s=>s.id===id);
    ancestors.set(id,new Set(deps.flatMap(d=>[d,...ancestors.get(d)])));
  }
  for (const item of inputs) {
    requireValue(owner.has(item.id),'缺少验收项 '+item.id);
    for (const d of item.deps) requireValue(ancestors.get(owner.get(item.id)).has(owner.get(d)),
      '必需的独立上游未通过依赖连接 '+d+' → '+item.id);
  }
  return specs;
}
