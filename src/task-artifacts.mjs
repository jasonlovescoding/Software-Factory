export const taskFilename = id => 'task-'+id+'.md';
export const postMortemFilename = id => 'post-mortem-'+taskFilename(id);
export const feedbackActions={comment:'评论',modification:'修正',escalation:'打回'};

export function taskFeedbackRecord(run,input,{id,at}) {
  const plan=run.plans.find(item=>item.rev===input.planRev);
  const task=plan?.tasks.find(item=>item.id===input.taskId);
  const versions=task ? taskDeliveries(task) : [];
  const version=versions.find(item=>item.actorAttemptId===input.attemptId && item.actorAttemptId);
  const note=typeof input.note==='string' ? input.note.trim() : '';
  const evidence=typeof input.evidence==='string' ? input.evidence.trim() : '';
  if (!Object.hasOwn(feedbackActions,input.action) || !note) {
    throw new Error('请选择反馈类型并填写说明');
  }
  if (!canGiveTaskFeedback(run,plan,task,input.action)) throw new Error('当前任务状态不允许此反馈');
  const outputRecovery=run.state==='waiting';
  if (input.retryAtDefault!==undefined && (input.retryAtDefault!==true || !outputRecovery)) {
    throw new Error('只允许对当前截断的 Actor 尝试申请一次默认模型重试');
  }
  if (input.retryOutputTokens!==undefined && (!outputRecovery || input.retryAtDefault!==undefined ||
      !Number.isSafeInteger(input.retryOutputTokens) || input.retryOutputTokens<1)) {
    throw new Error('输出上限只适用于当前截断的 Actor，且不能同时改档');
  }
  if (input.retryWithoutThinking!==undefined && (input.retryWithoutThinking!==true || !outputRecovery ||
      input.retryAtDefault!==undefined || input.retryOutputTokens!==undefined)) {
    throw new Error('关闭思考只适用于当前截断的 Actor，且不能同时改档或扩容');
  }
  if (input.keepWithoutThinkingForRework!==undefined &&
      (input.keepWithoutThinkingForRework!==true || input.retryWithoutThinking!==true)) {
    throw new Error('保持关闭思考的返工必须与本次关闭思考重试一起授权');
  }
  if (input.keepDefaultForRework!==undefined && (input.keepDefaultForRework!==true || input.retryAtDefault!==true)) {
    throw new Error('保持默认档返工必须与截断后的默认档重试一起授权');
  }
  if (outputRecovery && input.attemptId!==task.attempts.at(-1).id) {
    throw new Error('必须指定当前被截断的 Actor 尝试');
  }
  const latestDelivery=versions.findLast(item=>item.report || item.actorError || item.review);
  const queuedActor=input.attemptId==null && effectiveTaskState(task,plan.tasks)==='ready';
  if (!queuedActor && (!version || (version!==versions.at(-1) && version!==latestDelivery))) {
    throw new Error('反馈只适用于最新交付或当前执行');
  }
  return {task,record:{id,at,action:input.action,planRev:plan.rev,taskId:task.id,attemptId:version?.actorAttemptId,
    revision:version?.revision,version:version?.number,note,evidence,...(outputRecovery ? {outputRecovery:true} : {})}};
}

export function deliveryLinks(input) {
  if(input===undefined) return [];
  if(!Array.isArray(input)) throw new Error('产物入口须为数组');
  return input.map(item=>{
    const {label,url}=item ?? {};
    if(typeof label!=='string' || !label.trim() || label.length>120 || typeof url!=='string' || url.length>1800) throw new Error('产物入口需要名称和链接');
    const parsed=new URL(url);
    if(!['https:','http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('产物入口须使用 HTTP 或 HTTPS');
    return {label:label.trim(),url:parsed.href};
  });
}

export function taskDeliveries(task) {
  const versions=[];
  for(const attempt of task.attempts ?? []) {
    if(attempt.phase==='actor') versions.push({actor:attempt,reviews:[]});
    if(attempt.phase==='critic' && versions.length && (!attempt.status || attempt.status==='finished')) {
      const delivery=attempt.actorAttemptId ? versions.find(item=>item.actor.id===attempt.actorAttemptId) : versions.at(-1);
      if(delivery && (!attempt.reviewedRevision || !delivery.actor.revision || attempt.reviewedRevision===delivery.actor.revision)) {
        delivery.reviews.push(attempt);
      }
    }
  }
  if(!versions.length && task.report) versions.push({actor:{report:task.report},reviews:[]});
  return versions.map(({actor,reviews},index)=>{
    const latest=index===versions.length-1;
    const review=reviews.findLast(item=>item.reason);
    const report=actor.report ?? (latest && actor.status==='finished' ? task.report : undefined);
    const failure=actor.deliveryFailure ?? (latest ? task.deliveryFailure : undefined);
    return {
      name:'task-'+task.id+'-attempt-'+(index+1)+'.md',number:index+1,actorAttemptId:actor.id,actorRunning:actor.status==='running',
      revision:actor.revision ?? (latest && actor.status==='finished' ? task.revision : undefined),
      status:failure ? '失败' : review?.accepted===true ? '已通过' : review?.accepted===false ? '已退回' :
        actor.status==='interrupted' ? '已中断' : actor.status==='error' ? '执行失败' : report ? '待评审' : '待交付',
      report,actorProvider:actor.provider,actorError:actor.error,review,reviewHistory:reviews.filter(item=>item!==review && item.reason),
      failure,links:actor.deliveryLinks ?? [],references:[actor,...reviews].flatMap(item=>item.references ?? []),
      feedback:(task.userFeedback ?? []).filter(item=>item.attemptId===actor.id || (!item.attemptId && reviews.some(review=>review.id===item.deliveredTo))),
    };
  });
}

export function deliveryMarkdown(task,entry,{runId,history=false}={}) {
  const lines=['# '+task.title+' · 交付 '+entry.number,entry.status+(entry.revision ? ' · '+entry.revision : ''),
    '## Actor 交付\n'+(entry.actorProvider==='operator' ? '来源：历史人工交接。\n\n' : '')+(entry.report ?? '本轮尚无交付报告。')];
  if(entry.actorError) lines.push('## 执行记录\n'+entry.actorError);
  lines.push('## 最新独立评审\n'+(entry.review?.reason ?? '本轮尚无 Critic 结论。'));
  const reviews=history ? taskDeliveries(task).slice(0,-1).flatMap(version=>
    [...version.reviewHistory,...(version.review ? [version.review] : [])]).concat(entry.reviewHistory) : entry.reviewHistory;
  if(reviews.length) lines.push('## 历史评审\n'+reviews.map(review=>'- '+review.reason).join('\n'));
  if(entry.failure) lines.push('## 失败摘要\n'+entry.failure.stage+' · '+entry.failure.reason);
  if(entry.feedback.length) lines.push('## 用户反馈\n'+entry.feedback.map(item=>
    '- '+(feedbackActions[item.action] ?? item.action)+'：'+item.note+(item.evidence?'（证据：'+item.evidence+'）':'')).join('\n'));
  if(entry.links.length) lines.push('## 试玩与产物入口\n'+entry.links.map(link=>'- '+link.label+' · '+link.url+'（链接内容可能更新）').join('\n'));
  if(entry.references.length) lines.push('## 已登记证据\n'+entry.references.map(ref=>{
    const url='/api/evidence/'+runId+'/'+ref.source+'/'+ref.sha256;
    return ref.kind==='image' && runId ? '!['+ref.path.replace(/[\[\]]/g,'')+']('+url+')' :
      '- '+ref.revision+' '+ref.path+(ref.start ? ':'+ref.start+'–'+ref.end : '');
  }).join('\n'));
  return lines.join('\n\n')+'\n';
}

export function failureReport(task,runId) {
  if(!task.deliveryFailure) return task.postMortem;
  const last=taskDeliveries(task).at(-1);
  if(!last) return task.postMortem;
  return deliveryMarkdown(task,last,{runId,history:true});
}

export function taskWorkOrder(run, plan, task) {
  const name=taskFilename(task.id);
  const inputs=task.deps.map(id=>'- 上游：'+taskFilename(id)+' 对应的已验收产物');
  const skills=Object.entries(task.mountedSkills ?? {}).flatMap(([role,items])=>items.map(item=>
    '- '+role+' · '+item.id+' · '+item.sections.join(' / ')+' · SHA-256 '+item.sha256));
  const markdown=[
    '# '+task.title,
    '任务：'+(task.number ? 'T-'+task.number+' · ' : '')+task.id+' · '+(plan.version ? 'epoch '+plan.version.epoch+' / ver '+plan.version.ver+' / rev '+plan.version.rev : '设计 rev '+run.designRev+' · 计划 rev '+plan.rev),
    ...(task.covers?.length?['## 设计标准与证据\n\n'+task.covers.join(', ')+' · '+task.proof]:[]),
    ...(task.method?['## 验证方式与证据\n\n'+task.proof,...Object.entries(task.requires).map(([id,why])=>'- '+id+' · '+why)]:[]),
    ...(task.inherited?.length?['## 保留的验收条款\n\n'+task.inherited.map(c=>'- '+c.id+' · '+c.text).join('\n')]:[]),
    '## 执行要求\n\n'+task.instruction,
    '## 验收标准\n\n'+task.criteria,
    ...(task.visualCriteria?['## 视觉验收\n\n'+task.visualCriteria]:[]),
    '## 输入\n\n'+['- 本任务登记的证据',...inputs].join('\n'),
    ...(skills.length ? ['## 挂载技能\n\n'+skills.join('\n')] : []),
    '## 交付\n\n'+({candidate:'Git 候选',both:'Git 候选和报告',report:'报告'}[task.output] ?? '报告')+'与可复验证据，由独立 Critic 按本任务验收。',
  ].join('\n\n')+'\n';
  return {name,markdown};
}

export function latestTaskReview(task) {
  const reviews=task.attempts.filter(item=>item.phase==='critic' && item.status==='finished' && typeof item.accepted==='boolean' && item.reason);
  const last=reviews.at(-1);
  if (!last) return undefined;
  return {name:'review-task-'+task.id+'-'+reviews.length+'.md',
    markdown:'# 独立评审\n\n'+(last.accepted?'通过':'退回')+'\n\n'+last.reason+'\n'};
}

export function unmetTaskDependencies(task, tasks) {
  return (task.deps ?? []).filter(id=>!tasks.some(item=>item.id===id && item.state==='accepted'));
}

export function effectiveTaskState(task, tasks) {
  return task.state==='ready' && unmetTaskDependencies(task,tasks).length ? 'blocked' : task.state;
}

export function taskIntervention(task,run) {
  if(!run || !task) return undefined;
  return run.interventions?.find(item=>item.taskId===task.id ||
    (task.id==='audit' && ['audit','candidate'].includes(item.kind)));
}

export function taskNeedsHuman(task,run) {
  if(!run || !task) return false;
  if(run.interventions) return Boolean(taskIntervention(task,run));
  if(run.state==='needs_design' && task.state==='failed') return true;
  if(run.steering?.status==='design' && run.steering.taskId===task.id) return true;
  if(task.state==='build_wait') return true;
  const last=task.attempts?.at(-1);
  return Boolean(run.state==='waiting' && run.notice && task.state!=='accepted' &&
    last?.status==='error' && last.error===run.notice);
}

export const pendingAutomaticPatch=run=>Boolean(run.replanHold?.automatic && !run.replanHold.automatic.failed);

export function featureStatus(run) {
  const tasks=run.plans?.at(-1)?.tasks ?? [];
  const blocked=new Set(tasks.filter(task=>taskNeedsHuman(task,run) ||
    ['transport_wait','build_wait'].includes(task.state)).map(task=>task.id));
  const active=tasks.some(task=>{
    const attempt=task.attempts?.at(-1);
    return attempt?.status==='running' &&
      ((task.state==='acting' && attempt.phase==='actor') ||
       (task.state==='reviewing' && attempt.phase==='critic'));
  });
  const result=status=>({status,blockedTasks:blocked.size});
  if(run.audit?.accepted===true || run.state==='done') return result('finished');
  if(run.featureBlock) return result('fully blocked');
  if(run.operatorPause) return result(active || run.plannerInFlight ? 'partially blocked' : 'fully blocked');
  if(pendingAutomaticPatch(run)) return result('running');
  if(['waiting','needs_design','awaiting_candidate','audit','merge_blocked','merge_deferred','awaiting_merge'].includes(run.state)) {
    return result(active ? 'partially blocked' : 'fully blocked');
  }
  const hasFailed=run.state==='executing' && tasks.some(task=>task.state==='failed');
  const canReplan=hasFailed && (run.plans?.length ?? 1)-1<(run.policy?.plannerRevisions ?? 1);
  if(hasFailed && !active && !canReplan) return result('fully blocked');
  if(!blocked.size) return result('running');
  const dispatchable=run.state==='executing' && tasks.some(task=>
    !blocked.has(task.id) && ['ready','submitted'].includes(task.state) &&
    !unmetTaskDependencies(task,tasks).length);
  const planning=['planning','steering_pending'].includes(run.state);
  return result(active || dispatchable || planning || canReplan ? 'partially blocked' : 'fully blocked');
}

function taskPhase(state) {
  if (state==='ready' || state==='acting') return 'actor';
  if (state==='submitted' || state==='reviewing') return 'critic';
  return undefined;
}

export function describeTaskState(task,run) {
  if(taskIntervention(task,run)?.reviewRecovery?.state==='receipt-unknown') {
    return {state:'blocked',detail:'Critic 回执未知'};
  }
  if(taskNeedsHuman(task,run)) return {state:'blocked'};
  if(task.state==='accepted') return {state:'approved'};
  // The handoff records the completed work. Only the next dispatch changes phase.
  const attempt=task.attempts?.findLast(item=>
    ['actor','critic'].includes(item.phase) && item.provider!=='operator' && item.requestDispatched!==false);
  const busy=attempt?.status==='running' &&
    task.state===(attempt.phase==='actor' ? 'acting' : 'reviewing');
  if(!busy && (task.infrastructureRetry || ['transport_wait','build_wait'].includes(task.state))) {
    return {state:'retrying'};
  }
  if(!attempt) return {state:'pending'};
  const state=attempt.phase+' running';
  if(busy) return {state};
  if(task.state==='failed') return {state,detail:'等待重排'};
  if(attempt.status==='interrupted') return {state,detail:'已中断'};
  if(attempt.status==='error') return {state,detail:'本次执行失败'};
  if(attempt.phase==='actor') return {state,detail:attempt.status==='finished' || attempt.report ? 'Actor 已交付' : '本轮执行已结束'};
  if(attempt.accepted===false) return {state,detail:'Critic 已退回'};
  return {state,detail:'本轮评审已结束'};
}

export function taskDisplayState(task,_tasks,run) {
  return describeTaskState(task,run).state;
}

export function canGiveTaskFeedback(run,plan,task,action) {
  if(run.operatorPause || !task || !plan || plan!==run.plans.at(-1) || run.steering?.status==='pending') return false;
  if(run.state==='waiting' && run.resumeState==='executing' && action==='modification') {
    const attempt=task.attempts.at(-1);
    const block=run.humanBlock;
    return effectiveTaskState(task,plan.tasks)==='ready' &&
      ['http-output-truncated','http-output-cap-invalid-json'].includes(attempt?.diagnostic?.code) &&
      attempt.phase==='actor' && attempt.status==='error' && block?.taskId===task.id &&
      block.attemptId===attempt.id && block.code===attempt.diagnostic.code;
  }
  if(run.state!=='executing') return false;
  if(taskNeedsHuman(task,run) || task.infrastructureRetry) return false;
  const phase=taskPhase(effectiveTaskState(task,plan.tasks));
  return phase==='actor' || (phase==='critic' && action==='escalation');
}

export function fillLegacyTaskNumbers(run) {
  const byId=new Map();
  let high=Math.max(run.taskNumberStart ?? 0,...run.plans.flatMap(plan=>plan.tasks.map(task=>task.number ?? 0)));
  for(const plan of run.plans) for(const task of plan.tasks) {
    task.number ??= byId.get(task.id) ?? ++high;
    byId.set(task.id,task.number);
  }
  return run;
}
