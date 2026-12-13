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
  if(!Object.hasOwn(feedbackActions,input.action) || !version || !note || note.length>2000 || evidence.length>400) {
    throw new Error('反馈需要指定交付版本和 1–2000 字的说明，证据位置最多 400 字');
  }
  if(input.action!=='comment') {
    const current=versions.findLast(item=>item.report || item.actorError || item.review);
    const states=input.action==='escalation' ? ['executing','waiting','audit','awaiting_candidate','needs_design'] :
      ['executing','waiting','audit','awaiting_candidate'];
    const isRunningActor=versions.at(-1)===version && version.actorRunning;
    if(plan!==run.plans.at(-1) || (!isRunningActor && current?.actorAttemptId!==version.actorAttemptId) ||
        !states.includes(run.state) || run.steering?.status==='pending') {
      throw new Error('阻塞动作只适用于当前工单的最新交付，或已有动作正在等待交接');
    }
  }
  return {task,record:{id,at,action:input.action,planRev:plan.rev,taskId:task.id,attemptId:version.actorAttemptId,
    revision:version.revision,version:version.number,note,evidence}};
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
    if(attempt.phase==='critic' && versions.length) versions.at(-1).reviews.push(attempt);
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
      feedback:(task.userFeedback ?? []).filter(item=>item.attemptId===actor.id),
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
    '工单：'+task.id+' · 设计 rev '+run.designRev+' · 计划 rev '+plan.rev,
    '## 执行要求\n\n'+task.instruction,
    '## 验收标准\n\n'+task.criteria,
    '## 输入\n\n'+['- 本工单登记的证据',...inputs].join('\n'),
    ...(skills.length ? ['## 挂载技能\n\n'+skills.join('\n')] : []),
    '## 交付\n\n'+({candidate:'Git 候选',both:'Git 候选和报告',report:'报告'}[task.output] ?? '报告')+'与可复验证据，由独立 Critic 按本工单验收。',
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
