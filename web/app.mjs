import { countRequests, modelRequests, summarizeUsage, observedColumns, budgetStatus } from './usage.mjs';
import { feedbackActions, taskDeliveries } from '../src/task-artifacts.mjs';
const $ = id => document.getElementById(id);
const states = {
  planning:'规划中', executing:'执行中', waiting:'等待恢复', needs_design:'待重新设计', audit:'待人工验收', steering_pending:'反馈待交接',
  awaiting_candidate:'待登记候选', merge_queued:'合入排队', merge_deferred:'已退出合入队列', integration_conflict:'集成返工', merge_blocked:'合入受阻', awaiting_merge:'待确认合入', closing:'收尾待完成', done:'已完成', superseded:'已替换', ready:'就绪', blocked:'等待依赖', acting:'执行中',
  submitted:'待审查', reviewing:'审查中', accepted:'已通过', failed:'任务失败',
};
let catalog, ticketOrder = [], ladderDraft = [];
const health = new Map();
let probing = false;
function providerName(id) { return catalog.providers[id].label; }

function modelOptions(select, provider, value, includeDefault = false) {
  select.replaceChildren();
  if (includeDefault) {
    const inherited = connections.find(item => item.id === provider)?.model;
    add(select,'option','服务默认 · ' + inherited).value='';
  }
  for (const ticket of catalog.models.filter(item => item.provider === provider)) {
    add(select,'option',ticket.model).value=ticket.model;
  }
  if (value && !Array.from(select.options).some(item => item.value === value)) {
    add(select,'option',value + '（历史配置）').value=value;
  }
  select.value=value ?? '';
}
let listIndex = 0, candidateEnabled = false;
let runtime = {}, runtimeRequest;
let runs = [], connections = [], selected, previousId, viewedRev, fingerprint = '', requestVersion = 0;
const selectedRun = () => runs.find(item => item.id === selected);
let featurePane='progress';
let initialTaskLink=new URLSearchParams(globalThis.location?.search);
const roleLabels={planner:'Planner',actor:'Actor',critic:'Critic'};
const dispatchRev=run=>run.dispatchRev ?? 1;
function runState(run) {
  if (candidateHandoff(run,runtime)) return '等待候选交接';
  if (run.dispatchHold && run.state==='needs_design') return '调用上限暂停';
  return states[run.state] ?? run.state;
}
const ticketLabel=(dispatch,id)=>dispatch.ticketOrder?.find(ticket=>ticket.id===id)?.label ?? id;
function dispatchSummary(dispatch) {
  return Object.entries(roleLabels).map(([phase,label])=>{
    const role=dispatch.policy?.roles[phase];
    if (!role) return label+' · '+(dispatch.routes?.[phase] ?? '—');
    const model=ticketLabel(dispatch,role.ticket) || [role.model || role.provider,role.effort].filter(Boolean).join(' · ');
    return label+' · '+model+(role.ceiling ? '，最高 '+ticketLabel(dispatch,role.ceiling) : '')+'，调用上限 '+role.maxCalls;
  }).concat('总调用 '+dispatch.maxCalls+' · 单任务调用 '+(dispatch.policy?.taskCalls ?? '—')+' · 单任务返工 '+dispatch.maxRedoes).join('\n');
}

function add(parent, tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  parent.append(element);
  return element;
}
function action(parent, label, handler, primary = false) {
  const button = add(parent, 'button', label, primary ? 'primary' : '');
  button.type = 'button';
  button.onclick = handler;
  return button;
}
function detail(parent, title, content) {
  const group = add(parent, 'details', '');
  add(group, 'summary', title);
  add(group, 'pre', content);
  return group;
}
function documentArtifact(parent, filename, content, path) {
  const group = detail(parent, filename, content);
  add(group, 'a', '下载 ' + filename).href = '/api/artifact/' + path;
  return group;
}
async function api(path, input) {
  const response = await fetch('/api/' + path, input === undefined ? undefined : {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(input),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}
function showError(error) {
  $('error').hidden = false;
  $('error').textContent = error.message;
}
async function refresh(force = false) {
  const request = ++requestVersion;
  runtimeRequest ??= api('runtime').catch(()=>({}));
  const [data,instance,policy]=await Promise.all([api('runs'),runtimeRequest,api('dispatch').catch(()=>null)]);
  runtime=instance;
  if (request !== requestVersion) return;
  $('health').textContent = runtime.feedbackDemo ? '洛阳案例 · 反馈演示' : runtime.readOnly ? '只读快照' : 'Controller 在线';
  taskTokenBudget=policy?.taskTokenBudget ?? taskTokenBudget;
  const next = JSON.stringify([data,taskTokenBudget,Boolean(runtime.deadline && Date.now()>=runtime.deadline)]);
  if (!force && next === fingerprint) return;
  fingerprint = next;
  runs = data;
  const linkedRun=initialTaskLink && runs.find(run=>run.id===initialTaskLink.get('run'));
  const linkedTask=linkedRun?.plans.at(-1)?.tasks.find(task=>task.id===initialTaskLink.get('task'));
  if(linkedRun) selected=linkedRun.id;
  initialTaskLink=null;
  if (!selectedRun()) selected = undefined;
  render();
  if(linkedTask) showTask(linkedTask,linkedRun);
}

export function latestCriticReview(task) {
  return task.attempts.findLast(attempt=>attempt.phase==='critic' && attempt.status==='finished' && attempt.reason)?.reason
    ?? task.feedback;
}

export function candidateHandoff(run, runtime, now=Date.now()) {
  if (run.delivery!=='candidate' || run.state!=='waiting') return null;
  const supported=runtime.handoffEnabled ?? (runtime.supervised === true);
  if (!supported) return null;
  const plan=run.plans.at(-1);
  const legacy=typeof run.notice==='string' && /^等待受审候选工作区交接：([a-z0-9-]+)$/.exec(run.notice);
  const taskId=run.handoff?.taskId ?? legacy?.[1];
  const task=plan?.tasks.find(item=>item.id===taskId);
  if (!task || (run.handoff?.planRev !== undefined && run.handoff.planRev!==plan.rev)) return null;
  const ready=task.state==='ready' && task.deps.every(id=>plan.tasks.some(item=>item.id===id && item.state==='accepted')) &&
    (!run.supervisedActor || Boolean(task.proposal));
  const expired=Boolean(runtime.deadline && now>=runtime.deadline);
  return {task,planRev:plan.rev,owner:run.handoff?.owner || runtime.handoffOwner || (runtime.supervised ? 'Designer' : '候选交付人'),
    canSubmit:ready && !expired, expired};
}

const tokenNumber=value=>value==null ? '—' : new Intl.NumberFormat('zh-CN').format(value);
const serviceLabels={codex:'Codex',deepseek:'DeepSeek 官方',siliconflow:'SiliconFlow',local:'本机',unknown:'未知服务商'};
const seconds=value=>value==null?'—':(value/1000).toFixed(2)+' 秒';
const share=(value,total)=>value==null || !total ? '—' : (100*value/total).toFixed(1)+'%';

const telemetryColumns=[
  {key:'promptChars',label:'输入字符'},
  {key:'durationMs',label:'累计耗时',format:seconds},
  {key:'turnsStarted',label:'CLI 发起轮次'},
  {key:'turnsCompleted',label:'CLI 完成轮次'},
  {key:'turnsFailed',label:'CLI 失败轮次'},
  {key:'toolItems',label:'CLI 工具事件'},
];
const telemetryValues=(row,columns)=>columns.map(({key,format=tokenNumber})=>format(row[key]));
function elapsed(row) {
  return seconds(row.durationMs)+(row.withDuration<row.calls && row.withDuration>0 ? ' · '+row.withDuration+'/'+row.calls+' 次' : '');
}
const elapsedColumns=rows=>observedColumns(rows,[{key:'durationMs',label:'累计耗时',format:seconds}]);

function usageTable(parent, headers) {
  const table=add(add(parent,'div','','usage-scroll'),'table','','registry usage-table');
  const heading=add(add(table,'thead',''),'tr','');
  for (const header of headers) add(heading,'th',header);
  return add(table,'tbody','');
}

function taskUsage(panel,task,run) {
  const rows=modelRequests(task.attempts,run);
  if (!rows.length) return;
  const stats=countRequests(rows);
  add(panel,'h3','任务用量');
  const text='输入 '+tokenNumber(stats.input)+' · 缓存命中 '+tokenNumber(stats.cached)+' · 输出 '+tokenNumber(stats.output)+
    ' · 合计 '+tokenNumber(stats.total)+' token · '+stats.withTotal+'/'+stats.calls+' 次有计数';
  add(panel,'p',text,'muted');
  const budget=budgetStatus(stats,taskTokenBudget);
  if (budget) add(panel,'p','观察预算 '+tokenNumber(taskTokenBudget)+' token · '+budget.label,'budget-'+budget.tone);
  const indicators=observedColumns([stats],telemetryColumns);
  if(indicators.length) add(panel,'p',indicators.map(({key,label,format=tokenNumber})=>
    label+' '+(key==='durationMs'?elapsed(stats):format(stats[key]))).join(' · '),'muted');
  const rowsByProvider=[...new Set(rows.map(row=>row.provider))].map(provider=>({provider,...countRequests(rows.filter(row=>row.provider===provider))}));
  const durations=elapsedColumns(rowsByProvider);
  const table=usageTable(panel,['服务商','请求','已知 token','失败',...durations.map(({label})=>label)]);
  for(const service of rowsByProvider) {
    const row=add(table,'tr','');
    for(const value of [serviceLabels[service.provider] ?? service.provider,service.calls,tokenNumber(service.total),service.errored,
      ...(durations.length?[elapsed(service)]:[])]) add(row,'td',String(value));
  }
}

let taskTokenBudget=0;
function renderUsageBreakdown(root,run) {
  const result=summarizeUsage([run]);
  add(root,'p','已知 '+tokenNumber(result.total.total)+' token · '+result.total.withTotal+'/'+result.total.calls+' 次有计数','usage-rollup');
  add(root,'h3','各服务商实际分工');
  add(root,'p','默认派工按各次调用的角色配置计算。实际派工含工单覆盖、返工、子任务与续答。已知默认档 '+result.expectedKnown+'/'+result.total.calls+' 次。','muted');
  const providerElapsed=elapsedColumns(result.providers);
  const providers=usageTable(root,['服务商','角色分工','默认调用','实际调用','调用占比','输入','缓存命中','输出','已知 token','Token 占比','有计数','失败',...providerElapsed.map(({label})=>label)]);
  for(const item of result.providers) {
    const roles=Object.entries(item.roles).map(([phase,n])=>(roleLabels[phase] ?? phase)+' '+n).join(' · ');
    const row=add(providers,'tr','');
    for(const value of [serviceLabels[item.provider] ?? item.provider,roles || '—',item.expected,item.calls,share(item.calls,result.total.calls),
      tokenNumber(item.input),tokenNumber(item.cached),tokenNumber(item.output),tokenNumber(item.total),share(item.total,result.total.total),item.withTotal+'/'+item.calls,item.errored,...(providerElapsed.length?[elapsed(item)]:[])]){
      add(row,'td',String(value));
    }
  }
  add(root,'h3','按角色与实际模型');
  const telemetry=observedColumns(result.roleModels,telemetryColumns);
  const hasEffort=result.roleModels.some(item=>Boolean(item.effort));
  const models=usageTable(root,['角色','服务商','模型',...(hasEffort?['推理强度']:[]),'请求','失败','已知 token',...telemetry.map(({label})=>label)]);
  const groupPhases=[...Object.keys(roleLabels),...result.roles.map(item=>item.phase).filter(phase=>!Object.hasOwn(roleLabels,phase))];
  const statsCells=(row,item)=>{
    for (const value of [item.calls,item.errored,tokenNumber(item.total),...telemetryValues(item,telemetry)]) add(row,'td',String(value));
  };
  for (const phase of groupPhases) {
    const total=result.roles.find(item=>item.phase===phase);
    if (!total) continue;
    const group=add(models,'tr','','usage-role-total');
    const label=add(group,'th',(roleLabels[phase] ?? phase)+' 小计');
    label.scope='row';
    label.colSpan=hasEffort?4:3;
    statsCells(group,total);
    for (const item of result.roleModels.filter(item=>item.phase===phase)) {
      const row=add(models,'tr','','usage-role-model');
      add(row,'td','');
      add(row,'td',serviceLabels[item.provider] ?? item.provider);
      add(row,'td',item.model ?? '未记录');
      if (hasEffort) add(row,'td',item.effort ?? '—');
      statsCells(row,item);
    }
  }
  add(root,'h3','任务用量排行');
  add(root,'p','按已知 token 降序排列。倍数以记录完整的任务中位数为基准，优先用同计划；样本不足时用当前统计范围。≥ 表示仍有调用缺计数。','muted');
  const taskTelemetry=observedColumns(result.tasks,telemetryColumns.filter(({key})=>['durationMs','turnsCompleted'].includes(key)));
  if (taskTokenBudget) {
    const reached=result.tasks.filter(task=>budgetStatus(task,taskTokenBudget).tone==='attention').length;
    add(root,'p','观察预算 '+tokenNumber(taskTokenBudget)+' token / 工单 · '+reached+' 张已触线 · 不暂停派工','usage-budget');
  }
  const tasks=usageTable(root,['任务','Feature / 版本','调用','已知 token','有计数','较中位数',...taskTelemetry.map(({label})=>label),...(taskTokenBudget?['预算观察']:[])]);
  for(const item of result.tasks){
    const row=add(tasks,'tr','');
    action(add(row,'td',''),item.task.title,()=>showTask(item.task,item.run));
    add(row,'td',item.run.title+' · 设计 '+item.run.designRev+' / 计划 '+item.plan.rev);
    const ratio=item.median && item.total!==null ? (item.withTotal===item.calls?'':'≥ ')+(item.total/item.median).toFixed(1)+'×'+(item.reference==='scope'?' · 范围':'') : '—';
    for(const value of [item.calls,tokenNumber(item.total),item.withTotal+'/'+item.calls,ratio,...taskTelemetry.map(({key})=>key==='durationMs'?elapsed(item):tokenNumber(item[key]))]) add(row,'td',String(value));
    const budget=budgetStatus(item,taskTokenBudget);
    if (budget) add(row,'td',budget.label,'budget-'+budget.tone);
  }
  if (!result.total.calls) add(root,'p','当前范围暂无模型调用。','muted');
  const notes=['缓存命中包含在输入中。'];
  if (result.total.calls && !result.total.withDuration) notes.push('该范围的历史记录未采集单次耗时。');
  if (result.total.withDuration) notes.push('累计耗时按请求相加，含并行请求；'+result.total.withDuration+'/'+result.total.calls+' 次记录了耗时。');
  if (telemetry.some(({key})=>key.startsWith('turns') || key==='toolItems')) notes.push('CLI 轮次来自 CLI 对话事件，工具事件另计。');
  add(root,'p',notes.join(''),'muted usage-footnote');
}

function taskModels(panel, task, run) {
  if (run.mode!=='live') return;
  const section=add(panel,'section','','task-routing');
  add(section,'h3','任务模型');
  for (const [phase,label] of [['actor','Actor'],['critic','Critic']]) {
    const row=add(section,'div','','task-route');
    add(row,'strong',label);
    const role=run.policy?.roles[phase];
    const ticketName=id=>run.ticketOrder?.find(ticket=>ticket.id===id)?.label ?? id;
    const fallback=ticketName(role?.ticket) || [role?.model || role?.provider || run.routes?.[phase],role?.effort].filter(Boolean).join(' · ') || '—';
    const override=task.routing?.[phase];
    const attempts=task.attempts.filter(attempt=>attempt.phase===phase);
    const actual=attempts.at(-1);
    const changed=override?.ticket && override.ticket!==role?.ticket;
    add(row,'span',changed ? '工单覆盖 · '+ticketName(override.ticket) : (dispatchRev(run)>1?'本 Feature 默认 · ':'全局默认 · ')+fallback);
    if (changed) add(row,'p',override.reason,'muted');
    const escalation=task.escalations?.[phase];
    if (escalation) add(row,'p','失败后提档 · '+ticketName(escalation.from)+' → '+ticketName(escalation.to)+' · '+escalation.reason,'muted');
    if (actual) {
      const model=ticketName(actual.ticket) || [actual.model || actual.provider,actual.effort].filter(Boolean).join(' · ');
      add(row,'p','最近派工 · '+model+' · 调度 rev '+(actual.dispatchRev ?? 1)+(actual.routingReason?.startsWith('工单覆盖未采用') ? ' · '+actual.routingReason : ''),'muted');
    }
  }
}

function requestLabel(request, label='请求') {
  if (!request) return '';
  const result=request.transport==='codex-cli'
    ? ['Codex CLI',Number.isInteger(request.exitCode)?'退出 '+request.exitCode:'',request.timedOut?'超时':'',
      '会话 '+request.sessions+' · 完成轮次 '+request.turnsCompleted+' · 失败轮次 '+request.turnsFailed,
      Number.isInteger(request.turnsStarted)?'发起轮次 '+request.turnsStarted:'',
      '工具事件 '+Object.entries(request.toolItems).filter(([,n])=>n>0).map(([kind,n])=>kind+' '+n).join('、')]
    : [Number.isInteger(request.status)?'HTTP '+request.status:'未收到 HTTP 状态',request.finishReason];
  return [label,...result,seconds(request.durationMs),
    Number.isInteger(request.promptChars)?'输入 '+tokenNumber(request.promptChars)+' 字符 / '+tokenNumber(request.promptBytes)+' 字节':'',
    Number.isInteger(request.outputChars)?'输出 '+tokenNumber(request.outputChars)+' 字符':''].filter(Boolean).join(' · ');
}

function openArtifact(parent,label,url) {
  try {
    const target=new URL(url,location.origin);
    if(!['https:','http:'].includes(target.protocol) || target.username || target.password) return;
    const link=add(parent,'a',label);
    link.href=target.href;
    link.target='_blank';
    link.rel='noopener noreferrer';
  } catch {}
}

function reportText(parent,markdown) {
  for(const line of markdown.split(/\r?\n/)) {
    if(!line.trim()) continue;
    const heading=/^#{1,6}\s+(.+)$/.exec(line);
    if(heading) add(parent,'h4',heading[1]);
    else if(/^[-*] /.test(line)) add(parent,'p','• '+line.slice(2));
    else add(parent,'p',line);
  }
}

const feedbackDescriptions={
  comment:'不打断当前工作。评语随下一份交付交给 Critic。',
  modification:'中断正在运行的目标 Actor，重新派发同一工单。Critic 继续按原标准评审。',
  escalation:'中断此 Feature 的 Actor 和 Critic，交 Planner 重排。需要改设计时再转 Designer。',
};

function showFeedback(parent,version,task,run,plan,versions) {
  const card=add(parent,'section','','steering-card');
  add(card,'h4','对这版产物反馈');
  const list=add(card,'div','','steering-history');
  function showRecord(record) {
    const entry=add(list,'div','','steering-record');
    add(entry,'strong',feedbackActions[record.action]);
    add(entry,'p',record.note);
    if(record.evidence) add(entry,'small',record.evidence);
    if(record.action==='escalation' && run.steering?.id===record.id && run.steering.status==='design') {
      detail(entry,'查看 Designer 交接',
        [run.title,task.title+' · 交付 '+version.number,version.revision,record.note,record.evidence].filter(Boolean).join('\n'));
    }
  }
  for(const record of version.feedback) showRecord(record);
  if(!version.actorAttemptId || !plan || (runtime.readOnly && !runtime.feedbackDemo)) return;
  const current=versions.findLast(item=>item.report || item.actorError || item.review);
  const active=run.plans.at(-1)===plan && run.steering?.status!=='pending' &&
    (version.actorAttemptId===current?.actorAttemptId || (versions.at(-1)===version && version.actorRunning));
  const buttons=add(card,'div','','steering-actions');
  const composer=add(card,'form','','steering-form');
  composer.hidden=true;
  for(const [kind,label] of Object.entries(feedbackActions)) {
    const button=action(buttons,label,()=>open(kind),kind==='modification');
    button.disabled=kind!=='comment' && (!active || (!runtime.feedbackDemo &&
      !['executing','waiting','audit','awaiting_candidate',...(kind==='escalation'?['needs_design']:[])].includes(run.state)));
  }
  function open(kind) {
    composer.replaceChildren();
    composer.hidden=false;
    add(composer,'p',kind==='comment' && !active ? '评语保留在所选历史交付。' : feedbackDescriptions[kind],'steering-hint');
    const note=add(add(composer,'label','反馈说明'),'textarea','');
    note.rows=3;
    note.maxLength=2000;
    note.required=true;
    const evidence=add(add(composer,'label','证据位置（可选）'),'input','');
    evidence.maxLength=400;
    evidence.placeholder='例如：西门固定近景，截图左侧墙脚';
    const message=add(composer,'p','','message');
    const controls=add(composer,'div','','steering-actions');
    const submit=add(controls,'button','提交'+feedbackActions[kind],kind==='modification'?'primary':'');
    submit.type='submit';
    action(controls,'取消',()=>{composer.hidden=true;});
    composer.onsubmit=async event=>{
      event.preventDefault();
      submit.disabled=true;
      try {
        const result=await api('task-feedback',{id:run.id,planRev:plan.rev,taskId:task.id,attemptId:version.actorAttemptId,
          action:kind,note:note.value,evidence:evidence.value});
        version.feedback.push(result.record);
        showRecord(result.record);
        composer.hidden=true;
        add(card,'p',result.notice || '已记录。','steering-hint');
        if(kind!=='comment' && !runtime.feedbackDemo) {
          for(const other of buttons.querySelectorAll('button')) if(other.textContent!==feedbackActions.comment) other.disabled=true;
        }
        await refresh(true);
      } catch(error) { message.textContent=error.message; }
      finally { submit.disabled=false; }
    };
    note.focus();
  }
}

function showDelivery(panel,task,run,plan) {
  const versions=taskDeliveries(task);
  add(panel,'h3','效果与证据');
  if(!versions.length) {
    add(panel,'p','尚无交付记录。');
    return;
  }
  const select=add(add(panel,'label','交付版本'),'select','');
  for(const version of versions.toReversed()) {
    add(select,'option','第 '+version.number+' 次 · '+version.status).value=version.number;
  }
  select.value=versions.findLast(version=>version.report || version.actorError || version.review)?.number ?? versions.at(-1).number;
  const body=add(panel,'section','','delivery-evidence');
  function renderVersion() {
    const version=versions.find(item=>item.number===Number(select.value));
    body.replaceChildren();
    add(body,'p',version.revision ? '候选 '+version.revision : version.status);
    if(plan) add(body,'a','下载 Markdown').href='/api/artifact/'+run.id+'/'+plan.rev+'/deliveries/'+version.name;
    showFeedback(body,version,task,run,plan,versions);
    for(const link of version.links) {
      openArtifact(add(body,'p',''),link.label+' · 外部入口',link.url);
    }
    for(const ref of version.references) {
      if(ref.kind==='image' && /^[a-f0-9-]{36}$/.test(ref.source) && /^[a-f0-9]{64}$/.test(ref.sha256)) {
        const url='/api/evidence/'+run.id+'/'+ref.source+'/'+ref.sha256;
        const image=add(body,'img','','delivery-image');
        image.src=url;
        image.alt=ref.path;
        image.loading='lazy';
        openArtifact(body,'打开原图 · '+ref.path,url);
      } else if(ref.kind==='text') detail(body,ref.path+(ref.start ? ':'+ref.start+'–'+ref.end : ''),ref.excerpt);
    }
    add(body,'h4',version.actorProvider==='operator' ? '交付报告 · 历史人工交接' : 'Actor 交付');
    const report=version.report ?? '本轮尚无交付报告。';
    if(report.length>1500) {
      const reportGroup=add(body,'details','');
      add(reportGroup,'summary','展开完整交付报告');
      reportText(reportGroup,report);
    } else reportText(body,report);
    add(body,'h4','Critic 评审');
    reportText(body,version.review?.reason ?? '本轮尚无 Critic 结论。');
    for(const review of version.reviewHistory) detail(body,'本轮较早的 Critic 意见',review.reason);
    if(version.actorError) detail(body,'执行失败',version.actorError).open=true;
    if(version.failure) {
      detail(body,'失败摘要',version.failure.stage+' · '+version.failure.reason).open=true;
      if(plan) add(body,'a','下载 Planner 复盘视图').href='/api/artifact/'+run.id+'/'+plan.rev+'/post-mortem-task-'+task.id+'.md';
    }
  }
  select.onchange=renderVersion;
  renderVersion();
}

function showTask(task, run) {
  const panel = $('taskDetail');
  panel.replaceChildren();
  add(panel,'h2',task.title);
  add(panel,'p',states[task.state] || task.state,'run-state');
  if (task.id === 'audit') {
    add(panel,'p',run.delivery==='candidate' ? '核对登记的代码提交、复验证据和设计成功标准。' : '按原设计的成功标准核对报告及其证据。');
    if (run.audit) add(panel,'pre',run.audit.note);
  } else {
    const plan=run.plans.find(item=>item.tasks.includes(task));
    showDelivery(panel,task,run,plan);
    taskModels(panel,task,run);
    taskUsage(panel,task,run);
    if (task.workOrder && plan) {
      documentArtifact(panel,task.workOrder.name,task.workOrder.markdown,run.id+'/'+plan.rev+'/'+task.workOrder.name);
    } else {
      detail(panel,'工单',task.instruction);
      detail(panel,'验收标准',task.criteria);
    }
    if (task.candidateArtifact) {
      const artifact=task.candidateArtifact;
      detail(panel,'Actor Git 候选 · '+artifact.revision.slice(0,12),
        [artifact.revision, ...artifact.changedFiles, ...artifact.checks.map(check=>check.name+' · '+check.result)].join('\n'));
    }
    if (task.postMortem && !task.deliveryFailure && plan) {
      const name='post-mortem-task-'+task.id+'.md';
      documentArtifact(panel,name,task.postMortem,run.id+'/'+plan.rev+'/'+name);
    } else if (task.postMortem && !task.deliveryFailure) detail(panel,'失败复盘与历史评审',task.postMortem);
    for (const attempt of task.attempts) {
      const log = [attempt.model && [attempt.model,attempt.effort].filter(Boolean).join(' · '),attempt.routingReason,attempt.delegation && ('子任务 '+attempt.delegation.ticket+' · '+attempt.delegation.status+' · '+attempt.delegation.reason+(attempt.delegation.error?' · '+attempt.delegation.error:'')),requestLabel(attempt.request),requestLabel(attempt.delegation?.request,'子任务'),
        requestLabel(attempt.delegation?.continuationRequest,'续答'),attempt.delegation?.diagnostic?.code,attempt.status, attempt.reason, attempt.diagnostic?.code, attempt.error,
        attempt.referenceError,attempt.usage && JSON.stringify(attempt.usage)].filter(Boolean).join('\n');
      detail(panel,attempt.phase + ' · ' + attempt.provider+' · 调度 rev '+(attempt.dispatchRev ?? 1),log).open=Boolean(attempt.diagnostic);
      for(const reference of attempt.references ?? []) {
        if(reference.kind==='image') {
          const link=add(panel,'a',reference.path+' · '+reference.revision.slice(0,12));
          link.href='/api/evidence/'+run.id+'/'+attempt.id+'/'+reference.sha256;
          link.target='_blank';
          link.rel='noopener';
        } else detail(panel,reference.path+(reference.start ? ':'+reference.start+'–'+reference.end : ''),reference.excerpt);
      }
    }
  }
  $('detail').showModal();
}

function swarmUsage(parent,attempts,phase,run) {
  const agent=add(parent,'div','','swarm-usage');
  add(agent,'span',roleLabels[phase],'swarm-role');
  const roleAttempts=attempts.filter(item=>item.phase===phase && !['operator','fixed'].includes(item.provider));
  const attempt=roleAttempts.at(-1);
  const limits=attempt?.protection ?? {};
  const stats=countRequests(modelRequests(attempt ? [attempt] : [],run));
  const mainRounds=[attempt?.request,attempt?.delegation?.continuationRequest].map(item=>item?.turnsCompleted).filter(Number.isInteger);
  const swarmWall=attempt?.startedAt && (attempt.finishedAt || attempt.status==='running');
  const metrics=[
    ['Token',stats.total,limits.tokens,tokenNumber],
    ['耗时',swarmWall ? Math.max(0,(Date.parse(attempt.finishedAt ?? new Date().toISOString())-Date.parse(attempt.startedAt))/1000) : null,limits.seconds,
      value=>value==null?'—':value.toFixed(1)+' 秒'],
    ['主会话轮次',mainRounds.length ? mainRounds.reduce((sum,value)=>sum+value,0) : null,limits.rounds,tokenNumber],
  ];
  for (const [label,value,limit,format] of metrics) {
    const metric=add(agent,'span','','swarm-metric');
    const number=add(metric,'span',format(value)+(limit?' / '+format(limit):''),'swarm-number');
    if (label==='耗时' && swarmWall && !attempt.finishedAt) {
      number.dataset.wallStart=attempt.startedAt;
      number.dataset.wallLimit=limit ?? 0;
    }
    add(metric,'span',label,'swarm-label');
    metric.append(number);
    if (limit && value!==null) {
      const bar=add(metric,'progress','');
      bar.max=limit;
      bar.value=Math.min(value,limit);
      bar.setAttribute('aria-label',roleLabels[phase]+' '+label);
      if (number.dataset.wallStart) bar.dataset.wallLive='';
    }
  }
  if (roleAttempts.length>1) {
    const total=countRequests(modelRequests(roleAttempts,run));
    add(agent,'span',roleAttempts.length+' 次执行 · 累计 '+tokenNumber(total.total)+' token','swarm-history');
  }
  if (stats.calls>stats.withTotal) add(agent,'span',stats.withTotal+'/'+stats.calls+' 次请求有 Token','swarm-history');
  if (attempt?.delegation?.request?.turnsCompleted!=null) add(agent,'span','子代理 '+attempt.delegation.request.turnsCompleted+' 轮','swarm-history');
}

function drawGraph(parent, run, plan, usage=false) {
  const scroller = add(parent,'div','','pipeline'+(usage?' usage-pipeline':''));
  const board = add(scroller,'div','','board');
  const canvas = add(board,'canvas','');
  canvas.setAttribute('aria-hidden','true');
  const currentPlan=plan===run.plans.at(-1);
  const auditState=currentPlan && run.audit?.accepted ? 'accepted' :
    currentPlan && ['awaiting_candidate','audit'].includes(run.state) ? run.state : 'blocked';
  const tasks = [...plan.tasks, { id:'audit', title:'最终 Audit', deps:plan.auditDeps, state:auditState }];
  const byId = new Map(tasks.map(task => [task.id,task]));
  const depth = new Map(), cards = new Map();
  function column(task) {
    if (!depth.has(task.id)) depth.set(task.id,task.deps.length ? 1 + Math.max(...task.deps.map(id=>column(byId.get(id)))) : 0);
    return depth.get(task.id);
  }
  const groups = Map.groupBy(tasks,column);
  for (const [,items] of [...groups].sort(([a],[b])=>a-b)) {
    const lane = add(board,'section','','column');
    for (const task of items) {
      const card = action(lane,'',()=>showTask(task,run));
      card.className='node';
      card.dataset.state=task.state;
      add(card,'span',task.id.toUpperCase(),'task-id');
      add(card,'strong',task.title);
      const blocked = task.state === 'ready' && task.deps.some(id => byId.get(id).state !== 'accepted');
      card.dataset.state=blocked?'blocked':task.state;
      add(card,'small',states[card.dataset.state]);
      if (usage && task.id!=='audit') {
        swarmUsage(card,task.attempts,'actor',run);
        swarmUsage(card,task.attempts,'critic',run);
      }
      if (task.deps.length) card.title = '依赖 ' + task.deps.join('、');
      cards.set(task.id,card);
    }
  }
  requestAnimationFrame(()=>{
    const rect = board.getBoundingClientRect();
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(rect.width * scale);
    canvas.height = Math.ceil(rect.height * scale);
    // Attribute sizes keep layout independent of the scaled canvas buffer.
    canvas.style.width = rect.width + 'px';
    canvas.style.height = rect.height + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(scale,scale);
    ctx.strokeStyle='#8988a9';
    ctx.lineWidth=1.5;
    for (const task of tasks) for (const id of task.deps) {
      const source=cards.get(id).getBoundingClientRect(), target=cards.get(task.id).getBoundingClientRect();
      const x=source.right-rect.left, y=source.top+source.height/2-rect.top;
      const tx=target.left-rect.left, ty=target.top+target.height/2-rect.top;
      const mid=(x+tx)/2;
      ctx.beginPath();
      ctx.moveTo(x,y);
      ctx.bezierCurveTo(mid,y,mid,ty,tx,ty);
      ctx.moveTo(tx-6,ty-4);
      ctx.lineTo(tx,ty);
      ctx.lineTo(tx-6,ty+4);
      ctx.stroke();
    }
  });
}

export function featureGroups(runs) {
  const previous = new Set(runs.map(run => run.previousId).filter(Boolean));
  const latest = runs.filter(run => !previous.has(run.id));
  return [
    { title: '进行中', items: latest.filter(run => !run.archivedAt && run.state !== 'done') },
    { title: '已完成', items: latest.filter(run => !run.archivedAt && run.state === 'done') },
    { title: '已归档', items: latest.filter(run => run.archivedAt) },
  ];
}

function renderIndex(content) {
  const groups = featureGroups(runs);
  const overview = add(content,'section','','overview index-heading');
  add(overview,'h1','Feature 工作台');
  const panel = add(content,'section','','panel register');
  const tabs = add(panel,'div','','switcher list-tabs');
  groups.forEach((group,index)=>{
    const tab=action(tabs,group.title,()=>{listIndex=index; render();});
    add(tab,'span',String(group.items.length),'counter');
    tab.setAttribute('aria-pressed',String(index===listIndex));
  });
  const table = add(panel,'table','','registry');
  const labels = add(add(table,'thead',''),'tr','');
  for (const label of ['Feature 名称','设计版本','状态','模型调用']) add(labels,'th',label);
  const body = add(table,'tbody','');
  for (const item of groups[listIndex].items) {
    const row=add(body,'tr','');
    action(add(row,'td',''),item.title,()=>{selected=item.id; viewedRev=undefined; render();});
    add(row,'td','rev '+item.designRev);
    add(row,'td',runState(item));
    add(row,'td',item.calls+' / '+item.maxCalls);
  }
  if (!groups[listIndex].items.length) {
    const empty=add(panel,'div','','empty-board');
    const symbol=add(empty,'div','','empty-symbol');
    symbol.setAttribute('aria-hidden','true');
    for(let i=0;i<3;i++) add(symbol,'i','');
    add(empty,'h3',['暂无进行中的 Feature','暂无已完成的 Feature','暂无已归档的 Feature'][listIndex]);
    add(empty,'p',['提交设计后，可在这里跟踪任务和验收结果。','通过最终验收的 Feature 会列在这里。','已完成的 Feature 可以从详情页归档。'][listIndex]);
    if(listIndex===0) action(empty,'新建 Feature',()=>showSubmission(),true);
  }
}

function renderPlanPicker(panel,run,plan) {
  if (!plan) return;
  const select=add(add(panel,'div','','toolbar'),'select','');
  select.setAttribute('aria-label','计划版本');
  for (const item of run.plans) add(select,'option','Plan rev '+item.rev).value=item.rev;
  select.value=plan.rev;
  select.onchange=()=>{ viewedRev=Number(select.value); render(); };
}

function render() {
  const content = $('content');
  content.replaceChildren();
  const run = selectedRun();
  $('crumb').textContent=run ? ' / '+run.title : '';
  if (!run) return renderIndex(content);
  const heading = add(content,'section','','overview');
  add(heading,'h1',run.title);
  add(heading,'p',runState(run)+' · 设计 rev '+run.designRev+(run.mode==='live'?' · 调度 rev '+dispatchRev(run):''),'run-state');
  heading.classList.add('overview');
  const summary=summarizeUsage([run]);
  const meter=add(heading,'div','','budget');
  add(meter,'small','已记录 Token');
  add(meter,'b',tokenNumber(summary.total.total));
  const codex=summary.providers.find(row=>row.provider==='codex');
  add(meter,'small','其中 Codex');
  add(meter,'span',tokenNumber(codex?.total));
  add(meter,'small','有 token 记录');
  add(meter,'span',summary.total.withTotal+' / '+summary.total.calls+' 次');
  add(meter,'small','派工上限');
  add(meter,'span',run.calls+' / '+run.maxCalls);
  const tabs=add(content,'nav','','switcher feature-panes');
  for (const [key,label] of [['progress','任务进展'],['usage','用量统计']]) {
    const tab=action(tabs,label,()=>{ featurePane=key; render(); });
    tab.setAttribute('aria-pressed',String(featurePane===key));
  }
  const usagePlan=run.plans.find(item=>item.rev===viewedRev) ?? run.plans.at(-1);
  if (featurePane==='usage') {
    const panel=add(content,'section','','panel feature-usage-panel');
    const planner=add(panel,'section','','planner-usage');
    swarmUsage(planner,run.plannerAttempts,'planner',run);
    add(panel,'p','节点显示最近一次执行。Token 含子代理与续答。耗时按实际派工到结束计算，历史记录缺时间戳时留空。','muted');
    renderPlanPicker(panel,run,usagePlan);
    if (usagePlan) drawGraph(panel,run,usagePlan,true);
    const breakdown=add(panel,'details','','usage-breakdown');
    add(breakdown,'summary','按服务商、模型与任务查看明细');
    renderUsageBreakdown(add(breakdown,'div','','usage-content'),run);
    return;
  }
  const side=add(content,'aside','','inspector');
  const inbox=add(side,'section','','panel inbox');
  const handoff=candidateHandoff(run,runtime);
  add(inbox,'h2',handoff ? '候选交接' : '待你处理');
  if (run.steering && ['pending','design','planning'].includes(run.steering.status)) {
    const steer=run.steering;
    add(inbox,'h3',steer.status==='design' ? '等待设计裁决' : steer.status==='pending' ? '反馈已登记' : 'Planner 正在确定返工范围');
    detail(inbox,(feedbackActions[steer.action] ?? steer.action)+' · 交付 '+steer.version,
      [steer.taskId,steer.revision,steer.note,steer.evidence].filter(Boolean).join('\n')).open=true;
    const task=run.plans.at(-1)?.tasks.find(item=>item.id===steer.taskId);
    if(task) action(inbox,'查看工单与证据',()=>showTask(task,run));
  } else if (handoff) {
    add(inbox,'h3','负责人 · '+handoff.owner);
    add(inbox,'p',handoff.task.title+' · 计划 rev '+handoff.planRev);
    add(inbox,'p',handoff.expired ? '执行窗口已结束，暂停交接。' :
      handoff.canSubmit ? '登记实际候选提交和复验证据，工厂随后派独立 Critic。' : '等依赖通过和 Actor 方案就绪后可登记。');
    if (handoff.task.proposal) detail(inbox,'查看 Actor 方案',handoff.task.proposal);
    const review=latestCriticReview(handoff.task);
    if (review) detail(inbox,'最新独立评审',review).open=true;
    if (handoff.canSubmit) action(inbox,'登记候选交接',()=>showTaskHandoff(run,handoff),true);
  } else if (run.state==='awaiting_candidate') {
    add(inbox,'h3','等待登记代码候选');
    add(inbox,'p','报告已通过。请登记工作区里的 Git 提交与复验证据，再进行验收。');
    action(inbox,'登记候选',()=>showCandidate(run),true);
  } else if (run.state==='audit') {
    add(inbox,'h3','等待最终验收');
    add(inbox,'p','核对交付产物与成功标准，记录本轮结论。');
    action(inbox,'记录终验',()=>showAudit(run),true);
    if (run.delivery==='candidate' && !run.candidateExecution) action(inbox,'更新候选',()=>showCandidate(run));
  } else if (['merge_queued','merge_blocked','merge_deferred','integration_conflict'].includes(run.state)) {
    add(inbox,'h3',states[run.state]);
    if(run.closeout?.target?.conflicts) detail(inbox,'冲突文件',run.closeout.target.conflicts.join('\n'));
    const repair=run.closeout?.repair;
    if (repair?.report) detail(inbox,'集成修复报告',repair.report);
    if (repair?.attempts.length) detail(inbox,'集成派工与评审',repair.attempts.map(attempt=>
      [attempt.phase,attempt.status,attempt.reason ?? attempt.error].filter(Boolean).join(' · ')).join('\n'));
    if(['merge_blocked','merge_deferred'].includes(run.state)) action(inbox,'重新准备集成',async()=>{
      try { await api('prepare-merge',{id:run.id}); await refresh(true); } catch(error) { showError(error); }
    });
  } else if (['awaiting_merge','closing'].includes(run.state)) {
    add(inbox,'h3',run.state==='awaiting_merge' ? '确认合入' : '收尾待完成');
    if (run.closeout.target) add(inbox,'p',run.closeout.target.branch+' ← '+run.closeout.target.revision);
    if(run.closeout.target?.checks?.length) detail(inbox,'本地回归结果',
      run.closeout.target.checks.map(check=>check.name+' · 退出码 '+check.exitCode).join('\n'));
    action(inbox,run.state==='awaiting_merge' ? '确认合入' : '继续收尾',async()=>{
      try { await api('confirm-merge',{id:run.id,planRev:run.audit.planRev,revision:run.closeout.target?.revision}); await refresh(true); }
      catch(error) { showError(error); }
    },true);
    if(run.state==='awaiting_merge') action(inbox,'重新检查集成候选',async()=>{
      try { await api('prepare-merge',{id:run.id}); await refresh(true); } catch(error) { showError(error); }
    });
  } else if (run.state==='waiting') {
    action(inbox,'恢复运行',async()=>{
      try { await api('resume',{id:run.id}); await refresh(true); } catch(error) { showError(error); }
    });
  } else if (run.state!=='needs_design') add(inbox,'p','当前无需人工处理。');
  if(['merge_queued','merge_blocked','awaiting_merge'].includes(run.state)) action(inbox,'退出合入队列',async()=>{
    try { await api('defer-merge',{id:run.id}); await refresh(true); } catch(error) { showError(error); }
  });
  if (!handoff && !run.archivedAt && run.mode==='live' && ['planning','executing','waiting','needs_design'].includes(run.state)) {
    action(inbox,'调整后续派工',()=>showRunDispatch(run));
  }
  if (!handoff && !run.archivedAt && run.state!=='closing' && !runs.some(item=>item.previousId===run.id)) action(inbox,'提交新版设计',()=>showSubmission(run));
  if (run.notice && !handoff) add(inbox,'p',run.notice,'notice');
  const documents=add(content,'section','','panel documents');
  add(documents,'h2','版本与产物');
  if (run.mode==='live') for (const revision of [...(run.dispatchHistory ?? [{rev:1,...run}])].reverse()) {
    const when=revision.at ? new Date(revision.at).toLocaleString()+'\n' : '';
    detail(documents,'调度 rev '+revision.rev+(revision.rev===dispatchRev(run)?' · 当前':''),when+dispatchSummary(revision));
  }
  if (run.audit) detail(documents,'Audit 记录',run.audit.note);
  if (run.closeout?.archive) {
    detail(documents,'归档回执',[run.closeout.archive.path,'SHA-256 '+run.closeout.archive.sha256,
      ...(run.closeout.mergedRevision ? ['合入 '+run.closeout.mergedRevision] : []),
      ...(run.closeout.retained ?? []).map(item=>'保留 '+item.taskId+' · '+item.path)].join('\n'));
  }
  if (run.candidate) detail(documents,'已登记候选 · '+run.candidate.revision.slice(0,12),
    [run.candidate.branch,run.candidate.revision,run.candidate.evidence,...run.candidate.changes].join('\n')).open=true;
  documentArtifact(documents,'design.md',run.design,run.id+'/design.md');
  for (let prior = runs.find(item => item.id === run.previousId); prior; prior = runs.find(item => item.id === prior.previousId)) {
    const revision = prior;
    action(documents,'查看设计 rev ' + revision.designRev,()=>{ selected=revision.id; viewedRev=undefined; render(); });
  }
  if (run.state === 'done' && !runs.some(item => item.previousId === run.id)) {
    action(documents,run.archivedAt?'取消归档':'归档 Feature',async()=>{
      try { await api('archive',{id:run.id,archived:!run.archivedAt}); await refresh(true); }
      catch(error) { showError(error); }
    });
  }
  if (run.plannerAttempts.length) detail(documents,'规划调用记录',run.plannerAttempts.map(attempt=>{
    const validation=attempt.validation;
    const format=validation && ('设计 rev '+validation.designRev+' · 拟生成计划 rev '+validation.planRev+'\n'+JSON.stringify(validation.structure,null,2));
    return ['调度 rev '+(attempt.dispatchRev ?? 1),attempt.model || attempt.provider,attempt.effort,attempt.routingReason,attempt.delegation && ('子任务 '+attempt.delegation.ticket+' · '+attempt.delegation.status+' · '+attempt.delegation.reason),requestLabel(attempt.request),requestLabel(attempt.delegation?.request,'子任务'),requestLabel(attempt.delegation?.continuationRequest,'续答'),attempt.status,attempt.diagnostic?.code,attempt.error,attempt.usage&&JSON.stringify(attempt.usage),format].filter(Boolean).join(' · ');
  }).join('\n\n'));

  const plan = run.plans.find(item=>item.rev===viewedRev) ?? run.plans.at(-1);
  if (plan) {
    const panel = add(content,'section','','panel');
    panel.classList.add('graph-panel');
    add(panel,'h2','任务流水线');
    renderPlanPicker(panel,run,plan);
    drawGraph(panel,run,plan);
    documentArtifact(documents,'plan.md',plan.markdown,run.id+'/'+plan.rev+'/plan.md');
    documentArtifact(documents,'orchestration.md',plan.orchestration,run.id+'/'+plan.rev+'/orchestration.md');
  }
  const history = add(side,'section','','panel timeline');
  add(history,'h2','运行事件');
  for (const event of run.events.slice().reverse()) {
    const line=add(history,'p',event.message);
    add(line,'small',' · '+new Date(event.at).toLocaleTimeString());
  }
}

function modalError(parent,error) { parent.textContent=error.message; }
async function showRunDispatch(run) {
  try {
    const preview=await api('run-dispatch',{id:run.id,preview:true});
    const panel=$('taskDetail');
    panel.replaceChildren();
    add(panel,'h2','调整后续派工');
    add(panel,'p','已发出的调用继续使用原模型。应用后，待派工任务和后续重试采用新的调度设置，已用调用次数继续累计。');
    detail(panel,'本 Feature 当前 · 调度 rev '+preview.rev,dispatchSummary(preview.current)).open=true;
    const order=preview.next.ticketOrder?.map(ticket=>ticket.label).join(' → ');
    detail(panel,'当前全局默认',dispatchSummary(preview.next)+(order?'\n梯度 '+order:'')).open=true;
    const message=add(panel,'p','','message');
    const button=action(panel,'应用全局默认到此 Feature',async()=>{
      button.disabled=true;
      try {
        const updated=await api('run-dispatch',{id:run.id,expectedRev:preview.rev,fingerprint:preview.fingerprint});
        await refresh(true);
        if (updated.dispatchRev===preview.rev) message.textContent='当前 Feature 已采用这套设置。';
        else $('detail').close();
      } catch(error) { modalError(message,error); }
      finally {button.disabled=false;}
    },true);
    $('detail').showModal();
  } catch(error) { showError(error); }
}

function showTaskHandoff(run, handoff) {
  const panel=$('taskDetail');
  panel.replaceChildren();
  add(panel,'h2','登记候选交接');
  add(panel,'p',handoff.owner+' · '+handoff.task.title);
  const form=add(panel,'form','');
  const revision=add(add(form,'label','候选 Git 提交 SHA'),'input','');
  revision.required=true;
  revision.pattern='[a-f0-9]{40}';
  const note=add(add(form,'label','交接与验证记录'),'textarea','');
  note.required=true;
  const images=add(add(form,'label','证据图路径，每行一条（选填）'),'textarea','');
  const message=add(form,'p','','message');
  const submit=add(form,'button','交接给独立 Critic','primary');
  form.onsubmit=async event=>{
    event.preventDefault();
    submit.disabled=true;
    try {
      await api('handoff',{id:run.id,planRev:handoff.planRev,taskId:handoff.task.id,revision:revision.value.trim(),
        note:note.value,images:images.value.split(/\r?\n/).map(item=>item.trim()).filter(Boolean)});
      $('detail').close();
      await refresh(true);
    } catch(error) { modalError(message,error); }
    finally {submit.disabled=false;}
  };
  $('detail').showModal();
}
function showCandidate(run) {
  const panel=$('taskDetail');
  panel.replaceChildren();
  add(panel,'h2','登记代码候选');
  const form=add(panel,'form','');
  const revision=add(add(form,'label','候选 Git 提交 SHA'),'input','');
  revision.value=run.candidate?.revision ?? '';
  revision.required=true;
  revision.pattern='[a-f0-9]{40}';
  const evidence=add(add(form,'label','复验证据'),'textarea','');
  evidence.value=run.candidate?.evidence ?? '';
  evidence.required=true;
  const message=add(form,'p','','message');
  const submit=add(form,'button','登记候选','primary');
  form.onsubmit=async event=>{
    event.preventDefault();
    submit.disabled=true;
    try {
      await api('candidate',{id:run.id,planRev:run.plans.at(-1).rev,revision:revision.value.trim(),evidence:evidence.value});
      $('detail').close();
      await refresh(true);
    } catch(error) { modalError(message,error); }
    finally { submit.disabled=false; }
  };
  $('detail').showModal();
}
function showAudit(run) {
  const panel=$('taskDetail');
  panel.replaceChildren();
  add(panel,'h2','最终 Audit');
  add(panel,'p',run.candidate ? '确认已复验这个提交，并按设计成功标准作出验收决定。' : '核对报告及证据后记录验收结果。');
  if (run.candidate) add(panel,'pre',run.candidate.revision);
  const form=add(panel,'form','');
  const label=add(form,'label','验收说明');
  const note=add(label,'textarea','');
  note.required=true;
  const message=add(form,'p','','message');
  for (const [accepted,label] of [[true,'通过验收'],[false,'退回设计']]) {
    action(form,label,async()=>{
      try {
        await api('audit',{id:run.id,planRev:run.plans.at(-1).rev,accepted,note:note.value,revision:run.candidate?.revision});
        $('detail').close();
        await refresh(true);
      } catch(error) { modalError(message,error); }
    },accepted);
  }
  $('detail').showModal();
}

async function showSubmission(run) {
  try { candidateEnabled=Boolean((await api('health')).candidateEnabled); } catch { candidateEnabled=false; }
  previousId=run?.id;
  $('deliveryField').hidden=!candidateEnabled && run?.delivery!=='candidate';
  $('delivery').disabled=Boolean(run);
  $('delivery').value=run?.delivery ?? 'report';
  $('submitTitle').textContent=run?'提交新版设计':'新建 Feature';
  $('featureTitle').value=run?.title ?? '';
  $('design').value=run?.design ?? '';
  $('designFile').value='';
  $('evidence').value=run?.evidence ?? '';
  $('submitError').textContent='';
  $('submission').showModal();
}

if (typeof document !== 'undefined') {
  $('designFile').onchange=async()=>{
    const file=$('designFile').files[0];
    if (!file) return;
    if (file.size>96000) return modalError($('submitError'),new Error('文件过长'));
    $('design').value=await file.text();
  };
  $('submitForm').onsubmit=async event=>{
    event.preventDefault();
    const button=event.submitter;
    if (button) button.disabled=true;
    try {
      await api('dispatch');
      const result=await api('submit',{
        title:$('featureTitle').value, design:$('design').value, evidence:$('evidence').value, mode:'live', previousId, delivery:$('delivery').value,
      });
      selected=result.id;
      viewedRev=undefined;
      $('submission').close();
      await refresh(true);
    } catch(error) { modalError($('submitError'),error); }
    finally { if (button) button.disabled=false; }
  };
}

function renderDispatch(policy) {
  const fields = $('dispatchFields');
  fields.replaceChildren();
  const protection=$('executionSettings');
  protection.replaceChildren();
  taskTokenBudget=policy.taskTokenBudget ?? 0;
  add(protection,'h3','执行保护');
  const guards=add(protection,'div','','dispatch-controls');
  const protectionRows=usageTable(protection,['角色','时间限制','轮次限制','Token 限制']);
  const advanced=add(protection,'details','','dispatch-advanced');
  add(advanced,'summary','高级设置 · 派工次数保护');
  add(advanced,'p','以下上限仍会暂停派工，用于防止控制器重复派发。','muted');
  const limits=add(advanced,'div','','dispatch-controls');
  const numeric = (parent, label, value, min, max) => {
    const input = add(add(parent,'label',label),'input','');
    Object.assign(input,{type:'number',required:true,min,value});
    if (max!==undefined) input.max=max;
    return input;
  };
  const roles = Object.entries(policy.roles).map(([phase, role]) => {
    const group = add(fields,'fieldset','');
    add(group,'legend',phase === 'actor' ? 'Actor' : phase === 'planner' ? 'Planner' : 'Critic');
    const model=add(add(group,'label','默认模型'),'select','');
    const ceiling=add(add(group,'label','最高允许档位'),'select','');
    const available=ticketOrder.map(id=>catalog.tickets.find(ticket=>ticket.id===id));
    for (const [index,ticket] of available.entries()) {
      const label=(index+1)+' · '+ticketDisplay(ticket)+' / '+providerName(ticket.provider);
      add(model,'option',label).value=ticket.id;
      add(ceiling,'option',label).value=ticket.id;
    }
    const inherited=role.model || connections.find(item=>item.id===role.provider)?.model;
    const current=available.find(ticket=>ticket.provider===role.provider && ticket.model===inherited && ticket.effort===role.effort);
    const defaults={planner:'sol-medium',actor:'deepseek',critic:'sol-low'};
    model.value=role.ticket ?? current?.id ?? defaults[phase];
    ceiling.value=role.ceiling ?? model.value;
    const update=()=>{
      for (const option of model.options) option.disabled=ticketOrder.indexOf(option.value)<ticketOrder.indexOf(ceiling.value);
      if (model.selectedOptions[0]?.disabled) model.value=ceiling.value;
    };
    ceiling.onchange=update;
    update();
    const limit=numeric(limits,roleLabels[phase]+' 派工上限',role.maxCalls,1,40);
    const row=add(protectionRows,'tr','');
    add(row,'th',roleLabels[phase]);
    const seconds=numeric(add(row,'td',''),'秒',role.protection?.seconds ?? 0,0,3600);
    const rounds=numeric(add(row,'td',''),'主会话轮次',role.protection?.rounds ?? 0,0,100);
    const tokens=numeric(add(row,'td',''),'仅观察',role.protection?.tokens ?? 0,0,100_000_000);
    seconds.setAttribute('aria-label',roleLabels[phase]+' 时间限制');
    rounds.setAttribute('aria-label',roleLabels[phase]+' 轮次限制');
    tokens.setAttribute('aria-label',roleLabels[phase]+' Token 限制');
    return [phase,()=>{
      const ticket=available.find(item=>item.id===model.value);
      return {provider:ticket.provider,model:ticket.model,effort:ticket.effort,ticket:ticket.id,ceiling:ceiling.value,maxCalls:Number(limit.value),
        protection:{seconds:Number(seconds.value),rounds:Number(rounds.value),tokens:Number(tokens.value)}};
    }];
  });
  const total=numeric(limits,'每个 Feature 版本总派工上限',policy.maxCalls,1,40);
  const task=numeric(limits,'单工单派工上限（Actor 与 Critic）',policy.taskCalls,1,40);
  const redoes=numeric(guards,'每节点返工上限',policy.maxRedoes,0);
  add(guards,'p','Critic 退回后，允许 Actor 按评审意见再次执行的次数。','muted');
  protection.insertBefore(guards,advanced);
  const help=add(protection,'p','每次角色执行单独计数，填 0 关闭该项。轮次只在执行器能上报时检查。Token 仅观察，含子代理与续答。','muted');
  protection.insertBefore(help,advanced);
  $('dispatchForm').onsubmit=async event=>{
    event.preventDefault();
    const message=$('dispatchMessage');
    try {
      const saved=await api('dispatch',{
        roles:Object.fromEntries(roles.map(([phase,read])=>[phase,read()])),
        maxCalls:Number(total.value),taskCalls:Number(task.value),maxRedoes:Number(redoes.value),
      });
      taskTokenBudget=saved.taskTokenBudget;
      message.textContent='已保存。新 Feature 使用该配置；已有 Feature 可选择「调整后续派工」。';
    } catch(error) { modalError(message,error); }
  };
}

function reorderTicket(index,target) {
  if (!Number.isInteger(index) || index===target || !ladderDraft[index]) return;
  const [id]=ladderDraft.splice(index,1);
  ladderDraft.splice(target,0,id);
  renderTickets();
}

function syncLadderActions() {
  const dirty=JSON.stringify(ladderDraft)!==JSON.stringify(ticketOrder);
  const saving=$('saveLadder').getAttribute('aria-busy')==='true';
  $('saveLadder').disabled=saving || !dirty;
  $('discardLadder').disabled=saving || !dirty;
  $('saveLadder').title=!dirty ? '没有待保存的修改' : '';
  $('discardLadder').title=!dirty ? '没有可撤销的修改' : '';
}

async function saveLadder() {
  const button=$('saveLadder');
  button.setAttribute('aria-busy','true');
  button.textContent='正在保存…';
  syncLadderActions();
  try {
    ticketOrder=await api('ladder-save',{order:ladderDraft,previous:ticketOrder});
    ladderDraft=[...ticketOrder];
    renderTickets();
    renderDispatch(await api('dispatch'));
    $('ladderStatus').textContent='梯度已保存，全局路由已按档位更新。';
  } catch(error) { modalError($('ladderStatus'),error); }
  finally {
    button.removeAttribute('aria-busy');
    button.textContent='保存梯度';
    syncLadderActions();
  }
}

function isExperimentalEffort(ticket) {
  return Boolean(ticket.effort && (ticket.probed || ticket.experimentalEfforts?.includes(ticket.effort)));
}

function ticketDisplay(ticket) {
  return ticket.label+(isExperimentalEffort(ticket) ? '（试验）' : '');
}

function effortLabel(ticket) {
  if (!ticket.effort) return ticket.defaultEffortLabel ?? '服务商默认';
  return ticket.effort+(isExperimentalEffort(ticket) ? '（试验）' : '');
}

function openLadderPool() {
  const pool=$('ladderPool');
  pool.hidden=!pool.hidden;
  $('addLadderTicket').setAttribute('aria-expanded',String(!pool.hidden));
  if(pool.hidden) return;
  pool.replaceChildren();
  const provider=add(add(pool,'label','服务商'),'select','');
  provider.setAttribute('aria-label','服务商');
  for(const [id,item] of Object.entries(catalog.providers)) add(provider,'option',item.label).value=id;
  provider.value='siliconflow';
  const picker=add(pool,'div','','model-picker');
  const model=add(add(picker,'label','可新增模型'),'input','');
  model.setAttribute('role','combobox');
  model.setAttribute('aria-autocomplete','list');
  model.setAttribute('aria-expanded','false');
  model.setAttribute('aria-controls','ladderModelChoices');
  model.placeholder='选择或搜索模型';
  model.autocomplete='off';
  const choices=add(picker,'div','','model-picker-choices');
  choices.id='ladderModelChoices';
  choices.setAttribute('role','listbox');
  choices.setAttribute('aria-label','模型选项');
  choices.hidden=true;
  let selectedModel, visibleModels=[], activeIndex=-1;
  const effortField=add(pool,'label','推理强度','ladder-effort');
  const effort=add(effortField,'select','');
  effort.setAttribute('aria-label','新增模型的推理强度');
  const effortOptions=()=>{
    effort.replaceChildren();
    for (const ticket of catalog.tickets.filter(item=>item.provider===provider.value && item.model===selectedModel?.model)) {
      add(effort,'option',effortLabel(ticket)).value=ticket.id;
    }
    effortField.hidden=!selectedModel;
    effort.disabled=effort.options.length<2;
    submit.disabled=checkingEffort || !effort.value;
  };
  const refreshDirectory=action(pool,'刷新模型',async()=>{
    const selected=provider.value;
    refreshDirectory.disabled=true;
    $('ladderStatus').textContent='正在查询 '+providerName(selected)+' 的模型目录…';
    try {
      catalog=await api('model-catalog-refresh',{provider:selected});
      renderPool();
      const count=catalog.tickets.filter(item=>item.provider===selected && item.discovered && !ticketOrder.includes(item.id)).length;
      $('ladderStatus').textContent=providerName(selected)+' 已刷新，另有 '+count+' 个可添加档位。';
    } catch(error) {
      modalError($('ladderStatus'),error);
    } finally {
      refreshDirectory.disabled=!['codex','siliconflow','deepseek'].includes(provider.value);
    }
  });
  let checkingEffort=false;
  const submit=action(pool,'加入草稿',async()=>{
    const selected=effort.value;
    const service=provider.value;
    const modelId=selectedModel?.model;
    const variants=catalog.tickets.filter(ticket=>ticket.provider===service && ticket.model===modelId);
    if (variants.some(ticket=>ticket.effort) || !['siliconflow','deepseek'].includes(service)) {
      ladderDraft.push(selected);
      $('ladderStatus').textContent='';
      renderTickets();
      return;
    }
    checkingEffort=true;
    submit.disabled=true;
    $('ladderStatus').textContent='正在检查 '+modelId+' 的推理档位…';
    try {
      const result=await api('model-effort-resolve',{provider:service,model:modelId});
      catalog=result.catalog;
      if (result.status==='observed' || result.status==='known') {
        if (provider.value===service && selectedModel?.model===modelId) effortOptions();
        $('ladderStatus').textContent='可选推理档位已更新。选好档位后再次加入草稿。';
        return;
      }
      ladderDraft.push(selected);
      $('ladderStatus').textContent=result.status==='unconfigured'
        ? '连接未配置，已用服务商默认加入草稿。'
        : '探测未确认推理档位，已用服务商默认加入草稿。';
      renderTickets();
    } catch(error) { modalError($('ladderStatus'),error); }
    finally { checkingEffort=false;submit.disabled=!effort.value; }
  });
  function showChoices(open) {
    choices.hidden=!open;
    model.setAttribute('aria-expanded',String(open));
    if (!open) model.removeAttribute('aria-activedescendant');
  }

  function selectModel(item) {
    selectedModel=item;
    model.value=item.model;
    showChoices(false);
    effortOptions();
  }

  function renderChoices() {
    const query=selectedModel ? '' : model.value.trim().toLowerCase();
    visibleModels=catalog.models.filter(item=>item.provider===provider.value &&
      (item.label+' '+item.model).toLowerCase().includes(query));
    choices.replaceChildren();
    activeIndex=-1;
    model.removeAttribute('aria-activedescendant');
    for (const [index,item] of visibleModels.entries()) {
      const option=add(choices,'div',item.label===item.model ? item.model : item.label+' · '+item.model,'model-picker-option');
      option.id='ladderModelOption-'+index;
      option.setAttribute('role','option');
      option.setAttribute('aria-selected','false');
      option.onmousedown=event=>event.preventDefault();
      option.onclick=()=>selectModel(item);
    }
    if (!visibleModels.length) add(choices,'p','没有匹配的模型','muted');
  }

  function renderPool() {
    effortOptions();
    if (!choices.hidden) renderChoices();
    refreshDirectory.disabled=!['codex','siliconflow','deepseek'].includes(provider.value);
  }
  const openChoices=()=>{if(choices.hidden){renderChoices();showChoices(true);}};
  model.onfocus=openChoices;
  model.onclick=openChoices;
  model.onblur=()=>{showChoices(false);if(!selectedModel) model.value='';};
  model.oninput=()=>{selectedModel=undefined;renderChoices();showChoices(true);effortOptions();};
  model.onkeydown=event=>{
    if (event.key==='Escape' && !choices.hidden) {
      event.preventDefault();event.stopPropagation();showChoices(false);
    } else if (event.key==='Enter' && !choices.hidden && visibleModels.length) {
      event.preventDefault();selectModel(visibleModels[Math.max(activeIndex,0)]);
    } else if (event.key==='ArrowDown' || event.key==='ArrowUp') {
      event.preventDefault();
      openChoices();
      if (!visibleModels.length) return;
      const delta=event.key==='ArrowDown' ? 1 : -1;
      activeIndex=activeIndex<0 ? (delta===1 ? 0 : visibleModels.length-1) : (activeIndex+delta+visibleModels.length)%visibleModels.length;
      for (const [index,option] of Array.from(choices.children).entries()) option.setAttribute('aria-selected',String(index===activeIndex));
      const option=choices.children[activeIndex];
      model.setAttribute('aria-activedescendant',option.id);
      option.scrollIntoView({block:'nearest'});
    }
  };
  provider.onchange=()=>{selectedModel=undefined;model.value='';showChoices(false);renderPool();};
  renderPool();
  provider.focus();
}

function renderTickets() {
  const board=$('ladder');
  board.replaceChildren();
  syncLadderActions();
  for (const [index,id] of ladderDraft.entries()) {
    const ticket=catalog.tickets.find(item=>item.id===id);
    const connection=connections.find(item=>item.id===ticket.provider);
    const card=add(board,'article','','model-ticket');
    card.dataset.id=id;
    const grip=add(card,'span','⠿','ticket-grip');
    grip.title='拖动调整梯度'; grip.draggable=true;
    card.draggable=true;
    card.ondragstart=event=>{event.dataTransfer.setData('text/plain',String(index));event.dataTransfer.effectAllowed='move';};
    card.ondragover=event=>{event.preventDefault();card.classList.add('over');};
    card.ondragleave=()=>card.classList.remove('over');
    card.ondrop=event=>{event.preventDefault();card.classList.remove('over');const source=event.dataTransfer.getData('text/plain'); if (/^\d+$/.test(source)) reorderTicket(Number(source),index);};
    add(card,'b',String(index+1).padStart(2,'0'),'ticket-rank');
    const body=add(card,'div','','ticket-body');
    add(body,'small',providerName(ticket.provider));
    add(body,'strong',ticketDisplay(ticket));
    add(body,'code',ticket.model);
    const variants=catalog.tickets.filter(item=>item.provider===ticket.provider && item.model===ticket.model);
    if (variants.length>1) {
      const effort=add(body,'select','');
      effort.setAttribute('aria-label','第 '+(index+1)+' 档推理强度');
      for (const item of variants) add(effort,'option',effortLabel(item)).value=item.id;
      effort.value=id;
      effort.onchange=()=>{ladderDraft[index]=effort.value;renderTickets();};
    }
    add(body,'small',connection.endpoint || '本机 · codex exec','ticket-endpoint');
    const controls=add(card,'div','','ticket-controls');
    const status=health.get(id);
    const badge=add(controls,'span',status?.label ?? (connection.configured ? '待检查' : connection.type==='http'?'待配置密钥':'未启用'),'ticket-health');
    badge.dataset.state=status?.state || 'idle';
    if(status?.at) badge.title='上次检查 '+new Date(status.at).toLocaleString();
    const moves=add(controls,'div','','ticket-moves');
    for (const [delta,symbol,label] of [[-1,'↑','上移'],[1,'↓','下移']]) {
      const move=action(moves,symbol,()=>reorderTicket(index,index+delta));
      move.setAttribute('aria-label',label+' '+ticket.label);
      move.disabled=!ladderDraft[index+delta];
    }
    const remove=action(moves,'移出',()=>{
      ladderDraft.splice(index,1);
      renderTickets();
    });
    remove.setAttribute('aria-label','移出 '+ticket.label);
  }
}

async function checkTickets(force=false) {
  if (probing || !catalog) return;
  probing=true;
  $('probeAll').disabled=true;
  try {
    const checks=new Map();
    await Promise.all(catalog.tickets.map(async ticket=>{
      const old=health.get(ticket.id);
      if (!force && old && Date.now()-Date.parse(old.at)<60000) return;
      const key=ticket.provider==='codex'?'codex':ticket.id;
      if (!checks.has(key)) checks.set(key,api('probe',{id:ticket.provider,model:ticket.model}));
      try { health.set(ticket.id,await checks.get(key)); }
      catch { health.set(ticket.id,{state:'error',label:'检查失败',at:new Date().toISOString()}); }
    }));
    renderTickets();
  } finally { probing=false; $('probeAll').disabled=false; }
}

function renderSettings() {
  renderTickets();
  $('providers').replaceChildren();
  for (const provider of connections) {
    const group=add($('providers'),'details','','provider');
    add(group,'summary',providerName(provider.id));
    add(group,'p',provider.configured?'已配置运行参数':'未配置','muted');
    const form=add(group,'form','');
    const model=add(add(form,'label','服务默认模型'),'select','');
    modelOptions(model,provider.id,provider.model);
    model.required=true;
    let endpoint,key,enabled;
    if (provider.type==='http') {
      key=add(add(form,'label','API key'),'input','');
      key.type='password';
      key.autocomplete='new-password';
      key.placeholder='留空沿用当前 key';
    } else {
      enabled=add(add(form,'label','启用此连接 '),'input','');
      enabled.type='checkbox';
      enabled.checked=provider.configured;
      if (provider.type==='local') {
        endpoint=add(add(form,'label','本机端点'),'input','');
        endpoint.value=provider.endpoint;
      }
    }
    const buttons=add(group,'div','','toolbar');
    const message=add(group,'p','','message');
    const save=async(clear=false)=>{
      try {
        connections=await api('connections',{id:provider.id,model:model.value,endpoint:endpoint?.value,key:key?.value,enabled:enabled?.checked,clear});
        if (key) key.value='';
        health.clear();
        renderSettings();
        void checkTickets(true);
      } catch(error) { modalError(message,error); }
    };
    form.onsubmit=event=>{event.preventDefault(); void save();};
    action(buttons,'保存',()=>form.requestSubmit(),true);
    if (key && provider.configured) action(buttons,'清除此 key',()=>save(true));
    if (provider.id==='codex') action(buttons,'检查本机登录',async()=>{
      try {
        const result=await api('codex/status',{});
        message.textContent=result.chatgpt?'本机 Codex CLI 已用 ChatGPT 登录。':result.connected?'CLI 已登录，请核对认证方式。':'CLI 尚未登录，请运行 codex login。';
      } catch(error) { modalError(message,error); }
    });
  }
}
if (typeof document !== 'undefined') {
  $('home').onclick=()=>{selected=undefined; viewedRev=undefined; featurePane='progress'; render();};
  for (const tab of $('settingsTabs').querySelectorAll('button')) {
    tab.onclick=()=>{
      for (const item of $('settingsTabs').querySelectorAll('button')) item.setAttribute('aria-pressed',String(item===tab));
      $('dispatchForm').hidden=tab.dataset.pane!=='routing';
      $('servicesPane').hidden=tab.dataset.pane!=='services';
      if (!$('servicesPane').hidden) void checkTickets();
    };
  }
  $('create').onclick=()=>showSubmission();
  $('probeAll').onclick=()=>checkTickets(true);
  $('addLadderTicket').onclick=openLadderPool;
  $('saveLadder').onclick=saveLadder;
  $('discardLadder').onclick=()=>{
    ladderDraft=[...ticketOrder];
    $('ladderStatus').textContent='';
    renderTickets();
  };
  $('settings').onclick=async()=>{
    try {
      [connections,catalog,ticketOrder]=await Promise.all([api('connections'),api('catalog'),api('ladder')]);
      ladderDraft=[...ticketOrder];
      renderSettings();
      $('connections').showModal();
      if (!$('servicesPane').hidden) void checkTickets();
      $('dispatchMessage').textContent='';
      try { renderDispatch(await api('dispatch')); }
      catch { $('dispatchMessage').textContent='当前 Controller 尚未加载全局调度，请切换到新版服务。'; }
    }
    catch(error) { showError(error); }
  };
  for (const button of document.querySelectorAll('[data-close]')) button.onclick=()=>$(button.dataset.close).close();
  refresh().catch(showError);
  setInterval(()=>{
    for (const number of document.querySelectorAll('[data-wall-start]')) {
      const seconds=Math.max(0,(Date.now()-Date.parse(number.dataset.wallStart))/1000);
      const limit=Number(number.dataset.wallLimit);
      number.textContent=seconds.toFixed(1)+' 秒'+(limit?' / '+limit.toFixed(1)+' 秒':'');
      const bar=number.parentElement.querySelector('[data-wall-live]');
      if (bar) bar.value=Math.min(seconds,limit);
    }
  },1000);
  setInterval(()=>refresh().catch(error=>{ $('health').textContent='连接中断'; showError(error); }),1600);
}
