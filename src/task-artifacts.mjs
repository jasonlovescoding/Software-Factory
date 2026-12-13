export const taskFilename = id => 'task-'+id+'.md';
export const postMortemFilename = id => 'post-mortem-'+taskFilename(id);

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
