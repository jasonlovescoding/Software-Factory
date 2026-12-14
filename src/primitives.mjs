import {createHash} from 'node:crypto';

// Vocabulary, not credentials. Only controller adapters may resolve an authenticated caller.
export const operations=Object.freeze({
  inspect:'读取运行和证据', register:'登记独立工厂', configure:'调整执行配置',
  design:'提交设计，开启 epoch', plan:'重写计划，开启 ver', orchestrate:'在原计划内编排 DAG',
  execute:'执行任务', deliver:'登记正式交付', review:'对登记的交付形成独立结论',
  verify:'对指定版本执行受信检查', escalate:'将无法处理的事项交给下一责任方',
  comment:'在下一次评审时补充意见', modify:'中断当前 Actor 并要求修正',
  pause:'暂停后续派工', resume:'从指定断点继续', audit:'记录终验及合入授权',
  merge:'按授权合入已验证的提交', archive:'保存并核验归档', cleanup:'回收已归档的安全工作区',
});

const aliases=new Map(Object.entries({
  modification:'modify', escalation:'escalate', retry:'resume', replan:'plan',
  'activate-replan':'orchestrate','apply-settings':'configure',candidate:'deliver',
}));
export function operationFor(action) {
  const name=aliases.get(action) ?? action;
  if(typeof name!=='string' || !Object.hasOwn(operations,name)) throw Error('未知工厂操作');
  return name;
}

// Existing saved decisions keep their original wire spelling. Never take an actor/role from the payload.
export function dutyRequest(input) {
  const action=new Map(Object.entries({
    modify:'modification',escalate:'escalation',plan:'replan',configure:'apply-settings',
    resume:input.taskId!==undefined ? 'retry' : 'resume',
  })).get(input.action) ?? input.action;
  return {...input,action};
}

function ordered(value) {
  if(Array.isArray(value)) return value.map(ordered);
  if(value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])]));
  return value;
}

export function decisionHash({token,...payload}) {
  return createHash('sha256').update(JSON.stringify(ordered(payload))).digest('hex');
}

// Only the Controller creates delivery receipts, after validation of the proposal and registered evidence.
function deliveryIdentity(task,actor) {
  return {taskId:task.id,actorAttemptId:actor.id,revision:actor.revision,
    digest:decisionHash({report:actor.report,links:actor.deliveryLinks,references:actor.references})};
}

export function deliver(task,actor) {
  if(actor.phase!=='actor' || actor.provider==='operator' || !actor.report?.trim() ||
     task.attempts.at(-1)?.id!==actor.id) throw Error('交付必须来自本任务当前 Actor');
  actor.delivery=deliveryIdentity(task,actor);
  task.report=actor.report;
  task.state='submitted';
  delete task.infrastructureRetry;
}

export function reviewTarget(task,review,legacyReceipt) {
  const actor=task.attempts.findLast(item=>item.phase==='actor');
  // Old supervised runs can review an already registered handoff. Never synthesize a new Actor receipt.
  if(legacyReceipt && actor?.status==='finished' && !actor.delivery &&
      actor.id===review.actorAttemptId && task.id===legacyReceipt.taskId &&
      actor.revision===legacyReceipt.revision && task.revision===actor.revision &&
      review.phase==='critic' && task.state==='reviewing' && review.id===task.attempts.at(-1)?.id) {
    return {kind:'legacy-handoff',...legacyReceipt};
  }
  if(!actor || actor.status!=='finished' || actor.provider==='operator' ||
      !task.report?.trim() || task.report!==actor.report || actor.id!==review.actorAttemptId ||
      review.phase!=='critic' || task.state!=='reviewing' || review.id!==task.attempts.at(-1)?.id) {
    throw Error('缺少与当前评审匹配的正式 Actor 交付');
  }
  const identity=deliveryIdentity(task,actor);
  // Historical attempts predate explicit receipts. Only matching finished reports qualify.
  if(actor.delivery && decisionHash(actor.delivery)!==decisionHash(identity)) throw Error('交付内容与登记回执不一致');
  if(task.candidateArtifact && (task.candidateArtifact.attemptId!==actor.id ||
      task.candidateArtifact.revision!==identity.revision || review.reviewedRevision!==identity.revision)) {
    throw Error('当前评审与候选提交不一致');
  }
  return identity;
}

// An escalation carries a concrete artifact reference. No model chooses the destination.
const routes=new Map([
  ['critic/quality','planner'],['critic/instructions','planner'],['critic/undecidable','planner'],
  ['planner/plan-change','designer'],['planner/design-change','designer'],
  ['controller/infrastructure','designer'],['controller/protection','designer'],
  ['controller/invalid-delivery','designer'],['controller/revision-limit','designer'],
  ['designer/steering','planner'],['operator/steering','planner'],
]);
export function escalate(source,reason,reference) {
  const destination=routes.get(source+'/'+reason);
  if(!destination || typeof reference!=='string' || !reference.trim()) throw Error('升级需要明确的责任方和证据');
  return {operation:'escalate',source,reason,destination,reference};
}
