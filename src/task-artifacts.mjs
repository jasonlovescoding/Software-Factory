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
  if (!Object.hasOwn(feedbackActions,input.action) || !note || note.length>2000 || evidence.length>400) {
    throw new Error('反馈说明须为 1–2000 字，证据位置最多 400 字');
  }
  if (!canGiveTaskFeedback(run,plan,task,input.action)) throw new Error('当前任务状态不允许此反馈');
  const latestDelivery=versions.findLast(item=>item.report || item.actorError || item.review);
  const queuedActor=input.attemptId==null && effectiveTaskState(task,plan.tasks)==='ready';
  if (!queuedActor && (!version || (version!==versions.at(-1) && version!==latestDelivery))) {
    throw new Error('反馈只适用于最新交付或当前执行');
  }
  return {task,record:{id,at,action:input.action,planRev:plan.rev,taskId:task.id,attemptId:version?.actorAttemptId,
    revision:version?.revision,version:version?.number,note,evidence}};
}

export function deliveryLinks(input) {
  if(input===undefined) return [];
  if(!Array.isArray(input) || input.length>8) throw new Error('最多登记 8 个产物入口');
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
    if(attempt.phase==='critic' && versions.length) {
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

export function failureReport(task,runId,{compact=false}={}) {
  if(!task.deliveryFailure) return task.postMortem;
  const last=taskDeliveries(task).at(-1);
  if(!last) return task.postMortem;
  const full=deliveryMarkdown(task,last,{runId,history:true});
  if(!compact || full.length<=4500) return full;
  const shorten=(text,limit)=>text?.length>limit ? text.slice(0,limit)+'…（完整内容见交付报告）' : text;
  const excerpt={...last,report:shorten(last.report,1100),actorError:shorten(last.actorError,500),
    review:last.review ? {...last.review,reason:shorten(last.review.reason,1500)} : undefined,
    failure:{stage:last.failure.stage,reason:shorten(last.failure.reason,700)},reviewHistory:[],references:[],links:[]};
  return deliveryMarkdown(task,excerpt,{runId})+'完整报告：'+last.name+'。证据引用随复盘上下文提供。\n';
}

export function taskWorkOrder(run, plan, task) {
  const name=taskFilename(task.id);
  const inputs=task.deps.map(id=>'- 上游：'+taskFilename(id)+' 对应的已验收产物');
  const skills=Object.entries(task.mountedSkills ?? {}).flatMap(([role,items])=>items.map(item=>
    '- '+role+' · '+item.id+' · '+item.sections.join(' / ')+' · SHA-256 '+item.sha256));
  const markdown=[
    '# '+task.title,
    '任务：'+(task.number ? 'T-'+task.number+' · ' : '')+task.id+' · '+(plan.version ? 'epoch '+plan.version.epoch+' / ver '+plan.version.ver+' / rev '+plan.version.rev : '设计 rev '+run.designRev+' · 计划 rev '+plan.rev),
    '## 执行要求\n\n'+task.instruction,
    '## 验收标准\n\n'+task.criteria,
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

export function taskNeedsHuman(task,run) {
  if(!run || !task) return false;
  if(run.interventions) return run.interventions.some(item=>item.taskId===task.id && item.severity==='error');
  if(run.state==='needs_design' && task.state==='failed') return true;
  if(run.steering?.status==='design' && run.steering.taskId===task.id) return true;
  if(task.state==='build_wait') return true;
  const last=task.attempts?.at(-1);
  return Boolean(run.state==='waiting' && run.notice && task.state!=='accepted' &&
    last?.status==='error' && last.error===run.notice);
}

export function taskDisplayState(task,tasks,run) {
  if(taskNeedsHuman(task,run)) return 'blocked';
  const state=effectiveTaskState(task,tasks);
  if(state==='failed' || state==='blocked') return 'pending';
  if(task.infrastructureRetry || ['transport_wait','build_wait'].includes(state)) return 'retrying';
  if(['ready','acting'].includes(state)) return 'actor running';
  if(['submitted','reviewing'].includes(state)) return 'critic running';
  if(state==='accepted') return 'approved';
  return 'pending';
}

export function canGiveTaskFeedback(run,plan,task,action) {
  if(!task || !plan || plan!==run.plans.at(-1) || run.state!=='executing' || run.steering?.status==='pending') return false;
  const state=taskDisplayState(task,plan.tasks,run);
  return state==='actor running' || (state==='critic running' && action==='escalation');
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
