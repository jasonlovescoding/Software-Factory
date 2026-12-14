import {createHash} from 'node:crypto';
import {escalate} from './primitives.mjs';
import {pendingAutomaticPatch,taskDeliveries} from './task-artifacts.mjs';

// Rebuild only from recorded artifacts and receipts. No delivery, model call or operator action here.
export const interventionVersion=5;

const interventionRecommendations = {
  design: '请阅读关联复盘及当前计划。如果设计目标不变，请提交计划裁决；如果需要改变目标或验收标准，请先与我确认设计变更。',
  pause: '请核对最近一次执行回执，确认阻塞原因。解决后从原进度恢复；如果需要重新评审，请先核对原候选。',
  build: '请检查构建环境和失败回执，修复环境后从原候选恢复构建。',
  verification: '请补齐核验所需的外部证据，保留原交付并安排 Critic 复评。',
  transport: '请检查服务商和请求回执，确认连接恢复后再重试本任务。',
  capacity: '请核对触发的执行保护及当前用量，告诉我需要调整哪个设置及建议值。',
  candidate: '请核对候选的准确提交和复验证据，满足条件后登记候选。',
  audit: '请核对设计成功标准和最新交付证据，给出终验结论。',
  merge: '请核对回归结果和待合入提交，再确认是否合入。',
  'merge-blocked': '请查看本地集成或回归失败记录，说明如何解除合入阻塞。',
  closeout: '请核对归档或回收失败记录，解决后继续收尾。',
};

function interventionRecommendation(issue,blockCode) {
  const next=blockCode==='dispatch-receipt-unknown' || blockCode==='planner-receipt-unknown' ?
    '请先查原请求是否完成或计费，确认确实缺少回执后，只恢复中断的角色。' :
    blockCode==='critic-receipt-unknown' ?
    '请核对原 Critic 请求是否已有回执。若确认需要重试，请为同一候选授权一次复评。' :
    blockCode==='provider-request-limit' ?
      '请核对服务商拒绝的参数和实际限制，给出建议设置，调整后再恢复。' :
      interventionRecommendations[issue.kind];
  return next && [
    '请处理「'+issue.title+'」。',
    issue.reason && '当前记录：'+issue.reason,
    next,
    '事项 ID：'+issue.id,
  ].filter(Boolean).join('\n');
}

export function reconcileInterventions(run) {
  const plan=run.plans.at(-1);
  const tasks=plan?.tasks ?? [];
  const previous=run.interventions ?? [];
  const active=[];
  const eventIdFor=(entry,index)=>entry.id ?? 'legacy-'+index;
  function add(kind,task,reason,next,reference,lifecycleTitle) {
    const attempt=task?.attempts.at(-1);
    const revision=plan?.rev ?? 0;
    const prior=previous.find(item=>item.kind===kind && item.revision===revision && item.taskId===task?.id && item.attemptId===attempt?.id);
    const identity=[kind,revision,task?.id,reference ?? attempt?.id ?? prior?.openedAt ?? run.events.at(-1)?.at];
    if(lifecycleTitle) identity.push(reason);
    const legacyId=createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const id=prior?.id===legacyId ? legacyId :
      createHash('sha256').update(JSON.stringify([run.id,...identity])).digest('hex');
    const deliveries=task ? taskDeliveries(task) : [];
    const delivery=deliveries.findLast(item=>item.report || item.review);
    const evidence=task?.deliveryFailure || task?.postMortem ?
      {kind:'postmortem'} : delivery ? {kind:'delivery',attemptId:delivery.actorAttemptId} : undefined;
    const eventIndex=run.events.findLastIndex(item=>
      (task && item.taskId===task.id && (item.attemptId===attempt?.id || (!item.attemptId && item.severity==='error'))) ||
      (kind==='pause' && reason && item.message==='暂停：'+reason));
    const eventId=(kind==='pause' ? run.humanBlock?.eventId : undefined) ??
      (eventIndex>=0 ? eventIdFor(run.events[eventIndex],eventIndex) : undefined);
    const reviewRecovery=kind==='pause' && task?.criticOutputRetry?.state==='receipt-unknown'
      ? task.criticOutputRetry : undefined;
    const plannerRoute=run.plannerEscalation?.planSeq===plan?.rev ? run.plannerEscalation?.route : undefined;
    const sourceCode=kind==='pause' ? run.humanBlock?.code : attempt?.diagnostic?.code;
    const route=kind==='design' ? (plannerRoute ?? (task?.deliveryFailure?.route?.destination==='designer' ?
      task.deliveryFailure.route : escalate('controller','revision-limit',reference ?? attempt?.id ?? id))) :
      ['build','transport','verification','pause','capacity','merge-blocked','closeout'].includes(kind) ?
        escalate('controller',sourceCode?.startsWith('execution-protection-') || kind==='capacity' ? 'protection' : 'infrastructure',
          reference ?? attempt?.id ?? id) : undefined;
    active.push({id,kind,revision,route,taskId:task?.id,attemptId:attempt?.id,role:attempt?.phase ?? run.humanBlock?.role,
      reviewRecovery,
      severity:lifecycleTitle && !['merge-blocked','closeout'].includes(kind) ? 'warning' : 'error',lifecycle:Boolean(lifecycleTitle),title:lifecycleTitle || (task ? (task.number?'T-'+task.number+' · ':'')+task.title :
        ({design:'设计裁决',pause:'运行暂停',capacity:'派工额度'})[kind]),reason,next,evidence,eventId,
      openedAt:previous.find(item=>item.id===id)?.openedAt ?? attempt?.finishedAt ?? run.events.at(-1)?.at});
  }
  if(!run.archivedAt) {
    if(run.featureBlock) add('capacity',null,run.featureBlock.reason,'请主创核对整个功能的累计用量并调整限制。',run.featureBlock.id);
    else if(run.steering?.status==='design') add('design',tasks.find(task=>task.id===run.steering.taskId),
      run.notice || run.steering.note,'确认设计意图，给 Planner 明确裁决。',run.steering.id);
    else if(run.state==='waiting' && !run.handoff) {
      // Compatibility for old snapshots. New pauses always carry a typed block.
      const block=run.humanBlock ??= (() => {
        const task=tasks.find(item=>item.state!=='accepted' && item.attempts.at(-1)?.status==='error' &&
          item.attempts.at(-1)?.error===run.notice);
        const attempt=task?.attempts.at(-1);
        const lastEvent=run.events.findLast(item=>item.message==='暂停：'+run.notice);
        const id=createHash('sha256').update(JSON.stringify([run.id,plan?.rev,attempt?.id,lastEvent?.at,run.notice])).digest('hex');
        return {id,kind:'legacy-pause',reason:run.notice,taskId:task?.id,attemptId:attempt?.id,role:attempt?.phase};
      })();
      const task=tasks.find(item=>item.id===block.taskId);
      add('pause',task,block.reason,block.code==='critic-receipt-unknown'
        ? '确认是否对同一候选重新派出 Critic。原请求可能已产生费用。'
        : block.code==='provider-request-limit' ? '按服务商拒绝原因调整设置，再恢复运行。'
        : '排除阻塞原因后恢复运行。',block.id);
    } else if(run.state==='needs_design' && !pendingAutomaticPatch(run)) {
      const failed=tasks.filter(task=>task.state==='failed');
      const escalation=run.plannerEscalation?.planSeq===plan?.rev ? run.plannerEscalation : undefined;
      for (const task of failed) add('design',task,escalation?.reason ?? task.deliveryFailure?.reason ?? task.attempts.at(-1)?.error ?? run.notice,
        escalation ? '查看复盘，由 Designer 决定是否授权修改 plan.md。' : '查看复盘，决定重排任务或修改设计。',escalation?.attemptId);
      if(!failed.length) add(run.dispatchHold?'capacity':'design',undefined,run.notice,
        run.dispatchHold?'核对当前 rev 的角色上限。':'给 Planner 补充设计裁决。',run.humanBlock?.id);
    }
    const target=run.closeout?.target;
    if(run.state==='awaiting_candidate') add('candidate',undefined,run.notice,'登记候选提交和复验证据。',run.candidateHead,'登记代码候选');
    if(run.state==='audit') add('audit',undefined,run.candidate?.revision,'核对成功标准并提交终验结论。',run.candidate?.revision,'最终 Audit');
    if(run.state==='awaiting_merge' && !run.audit?.mergeAuthorized) add('merge',undefined,target?.revision,'核对最终 SHA 并确认合入。',target?.revision,'确认合入');
    if(run.state==='merge_blocked') add('merge-blocked',undefined,run.notice,'处理本地集成或回归阻塞。',target?.revision,'合入受阻');
    if(run.state==='closing' && run.closeout?.failure) add('closeout',undefined,run.closeout.failure.reason,'检查归档或回收失败，恢复后继续收尾。',target?.revision,'收尾受阻');
    if(run.state==='executing') for(const task of tasks.filter(item=>['transport_wait','build_wait'].includes(item.state))) {
      const last=task.attempts.at(-1);
      if(task.evidenceBlock) {
        add('verification',task,task.evidenceBlock.message,'请 Designer 提交缺失资料原文及出处，再派出 Actor。',task.evidenceBlock.id);
        continue;
      }
      if(last?.diagnostic?.code==='verification-unavailable') {
        add('verification',task,last.reason,'补齐外部核验条件后，对原交付重新评审。');
        continue;
      }
      const build=task.state==='build_wait';
      const interrupted=task.attempts.at(-1)?.recovery?.state==='receipt-unknown';
      add(build?'build':'transport',task,task.buildBlock?.message ?? task.attempts.at(-1)?.error,
        build?'恢复构建环境后重建候选。':interrupted ?
          '先核对原请求和交付，确认后仅重新派出中断的角色。':'检查服务连接后重试任务。',task.buildBlock?.id);
    }
  }
  for (const issue of active) {
    const receipts=run.designerInboxReceipts ?? [];
    const handoff=receipts.find(item=>item.key===issue.id);
    const response=receipts.findLast(item=>item.response && item.interventionId===issue.id);
    const decision=run.standingDecisions?.findLast(d=>d.state==='applied'&&d.action==='disposition'&&d.interventionId===issue.id);
    const fixed=decision&&run.maintenanceFixes?.some(f=>f.reportId===decision.requestId);
    issue.progress=fixed?'recheck':decision?.outcome==='report_defect'?'maintenance':decision?.outcome==='escalate'?'owner':response ? (response.state==='delivered' ? 'responded' : 'responding') :
      handoff?.advice ? 'analyzed' : handoff?.transport==='hosted-session' && handoff.state==='delivered' && handoff.turnStatus==='completed' ? 'replied' : handoff?.state==='delivered' ? 'delivered' : handoff ? 'sending' : 'open';
    issue.recommendedMessage=interventionRecommendation(issue,issue.kind==='pause' ? run.humanBlock?.code :
      tasks.find(task=>task.id===issue.taskId)?.attempts.at(-1)?.diagnostic?.code);
  }
  run.interventions=active;
  run.interventionsVersion=interventionVersion;
  return run;
}
