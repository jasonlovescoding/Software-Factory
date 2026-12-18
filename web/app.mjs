import {drawReportFigure,markImage} from './report-figure.mjs';
import { logOrigin, countRequests, countAgents, roleAttemptsForRevision, taskAttemptsForPlan, modelRequests, summarizeUsage, observedColumns, budgetStatus, plannerAttemptsForPlan, formatEstimatedCost, formatRecordedCost, setUsagePricing, pricingSources, usdCnyReference } from './usage.mjs';
import { feedbackActions, taskDeliveries, failureReport, effectiveTaskState, unmetTaskDependencies, describeTaskState, taskIntervention, canGiveTaskFeedback, fillLegacyTaskNumbers, featureStatus } from '../src/task-artifacts.mjs';
const $ = id => document.getElementById(id);
const states = {
  planning:'规划中', executing:'执行中', waiting:'等待恢复', needs_design:'待重新设计', audit:'待人工验收', steering_pending:'反馈待交接',
  awaiting_candidate:'待登记候选', merge_queued:'合入排队', merge_deferred:'已退出合入队列', integration_conflict:'集成返工', merge_blocked:'合入受阻', awaiting_merge:'待确认合入', closing:'收尾待完成', done:'已完成', superseded:'已替换', ready:'待 Actor 派工', blocked:'等待依赖', acting:'Actor 执行中',
  submitted:'待 Critic 派工', reviewing:'Critic 评审中', accepted:'已通过', failed:'失败待重排', transport_wait:'请求待重试', build_wait:'等待构建环境',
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
const instanceName=run=>run.instanceName||designerName(run);
const designerName = run => run.designerName ?? run.title;
let featurePane=new URLSearchParams(globalThis.location?.search).get('pane')==='chat'?'chat':'progress', viewAll='';
let initialTaskLink=new URLSearchParams(globalThis.location?.search);
if(initialTaskLink.has('plan'))viewedRev=Number(initialTaskLink.get('plan'));
const factoryPrefix=globalThis.location?.pathname.match(/^\/factory\/[a-f0-9-]{36}(?=\/)/)?.[0] ?? '';
const factoryApi=path=>factoryPrefix+'/api/'+path;
const factoryPage=factoryPrefix+'/';
const runLink=(id,page=factoryPage)=>id ? page+'?'+new URLSearchParams({run:id}) : page;
const chatLink=id=>'/chat.html?'+new URLSearchParams({thread:id});
let hostedSessions=false, hostedDesigners=new Map();
let hostedDirectoryRequest, hostedDirectoryUntil=0;
async function hostedDirectory(enabled) {
  if(!enabled) return new Map();
  if(!hostedDirectoryRequest || Date.now()>=hostedDirectoryUntil) {
    hostedDirectoryUntil=Date.now()+10000;
    hostedDirectoryRequest=fetch('/api/sessions').then(response=>{
      if(!response.ok) throw new Error();
      return response.json();
    }).then(({sessions})=>new Map(sessions.flatMap(item=>[
      [item.threadId,{id:item.threadId,...(item.designing?{draft:item.title}:{})}],
      ...(item.boundThreadId && item.boundThreadId!==item.threadId
        ? [[item.boundThreadId,{id:item.threadId,desktop:true}]] : []),
    ]))).catch(()=>hostedDesigners);
  }
  return hostedDirectoryRequest;
}
let projectFactories;
const reconciliationIntervalMs=5*60_000;
let runEvents, refreshTimer;
function refreshFromServer() {
  refresh().catch(error=>{ $('health').textContent='连接中断'; showError(error); });
}
let operatorPage;
function connectRunEvents() {
  if(runEvents || !runtime.dagEvents || !globalThis.EventSource) return;
  runEvents=new EventSource(factoryApi('run-events'));
  runEvents.addEventListener('operator-page',event=>{operatorPage=event.data;});
  runEvents.addEventListener('error',()=>{operatorPage=undefined;});
  runEvents.addEventListener('change',()=>{
    clearTimeout(refreshTimer);
    refreshTimer=setTimeout(refreshFromServer,30);
  });
}
async function refreshProjectFactories() {
  try {
    const next=await api('project-factories');
    if(JSON.stringify(next)===JSON.stringify(projectFactories)) return;
    projectFactories=next;
    if(!selectedRun()) render();
  } catch { /* standalone instances have no project registry */ }
}

const roleLabels={planner:'Planner',actor:'Actor',critic:'Critic'};
const dispatchRev=run=>run.dispatchRev ?? 1;
function runState(run) {
  if (candidateHandoff(run,runtime)) return '等待候选交接';
  if (run.dispatchHold && run.state==='needs_design') return '智能体上限暂停';
  return states[run.state] ?? run.state;
}
function renderFeatureStatus(parent,run) {
  const phase=runState(run);
  if(!run.id) {add(parent,'span',phase);return;}
  const {status}=run.featureStatus ?? featureStatus(run);
  const badge=add(parent,'span',status,'feature-status');
  badge.dataset.state=status;
}
const ticketLabel=(dispatch,id)=>dispatch.ticketOrder?.find(ticket=>ticket.id===id)?.label ?? id;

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
  const group=add(parent,'details','','document-artifact');
  add(group,'summary',filename);
  const url=factoryApi('artifact/'+path);
  reportText(add(group,'div','','rendered-markdown'),content,url);
  add(group,'a','下载 '+filename).href=url;
  return group;
}
async function api(path, input) {
  const response = await fetch(factoryApi(path), input === undefined ? undefined : {
    method:'POST', headers:{'Content-Type':'application/json',...(operatorPage ? {'X-Factory-Page':operatorPage} : {})}, body:JSON.stringify(input),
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
  const [data,instance,policy,rootRuntime]=await Promise.all([api('runs'),runtimeRequest,api('dispatch').catch(()=>null),
    factoryPrefix ? fetch('/api/runtime').then(response=>response.json()).catch(()=>null) : runtimeRequest]);
  const directory=await hostedDirectory(rootRuntime?.hostedSessions===true);
  runtime=instance;
  if ($('autonomy')) $('autonomy').hidden=Boolean(factoryPrefix) || !runtime.autonomy;
  connectRunEvents();
  refreshPricing();
  if (request !== requestVersion) return;
  hostedSessions=rootRuntime?.hostedSessions===true;
  hostedDesigners=directory;
  $('health').textContent = runtime.feedbackDemo ? '反馈演示' : runtime.readOnly ? '只读快照' : 'Controller 在线';
  taskTokenBudget=policy?.taskTokenBudget ?? taskTokenBudget;
  const next = JSON.stringify([data,taskTokenBudget,hostedSessions,Array.from(directory),Boolean(runtime.deadline && Date.now()>=runtime.deadline)]);
  if (!force && next === fingerprint) return;
  fingerprint = next;
  if(hostedSessions&&location.search==='?newFeature=1'){history.replaceState(null,'','/');createFeature();}
  runs = data.map(fillLegacyTaskNumbers);
  for(const id of replyDrafts.keys()) {
    if(!runs.some(run=>run.interventions?.some(issue=>issue.id===id))) replyDrafts.delete(id);
  }
  const linkedRun=initialTaskLink && runs.find(run=>run.id===initialTaskLink.get('run'));
  const linkedTask=!initialTaskLink?.has('read')&&linkedRun?.plans.at(-1)?.tasks.find(task=>task.id===initialTaskLink.get('task'));
  if(linkedRun) selected=linkedRun.id;
  initialTaskLink=null;
  if (!selectedRun()) selected = undefined;
  render();
  if(linkedTask) showTask(linkedTask,linkedRun);
  if(linkedRun && globalThis.location.hash.startsWith('#issue-')) {
    const target=document.getElementById(globalThis.location.hash.slice(1)) ?? $('run-inbox');
    target?.scrollIntoView({block:'start'});
    target?.focus({preventScroll:true});
  }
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
  const ready=effectiveTaskState(task,plan.tasks)==='ready' &&
    (!run.supervisedActor || Boolean(task.proposal));
  const expired=Boolean(runtime.deadline && now>=runtime.deadline);
  return {task,planRev:plan.rev,owner:run.handoff?.owner || runtime.handoffOwner || (runtime.supervised ? 'Designer' : '候选交付人'),
    canSubmit:ready && !expired, expired};
}

const tokenNumber=value=>value==null ? '—' : new Intl.NumberFormat('zh-CN').format(value);
const serviceLabels={codex:'Codex',deepseek:'DeepSeek 官方',siliconflow:'SiliconFlow',local:'本机',unknown:'未知服务商'};
function addPricingProvider(cell,provider) {
  const label=serviceLabels[provider] ?? provider;
  if(!Object.hasOwn(pricingSources,provider)) {
    cell.textContent=label;
    return;
  }
  const link=add(cell,'a',label);
  link.href=pricingSources[provider];
  link.target='_blank';
  link.rel='noopener noreferrer';
}
const seconds=value=>value==null?'—':(value/1000).toFixed(2)+' 秒';
const share=(value,total)=>value==null || !total ? '—' : (100*value/total).toFixed(1)+'%';

const telemetryColumns=[
  {key:'durationMs',label:'累计耗时',format:seconds},
  {key:'turnsCompleted',label:'会话轮次'},
];
const telemetryValues=(row,columns)=>columns.map(({key,format=tokenNumber})=>format(row[key]));

function usageTable(parent, headers) {
  const table=add(add(parent,'div','','usage-scroll'),'table','','registry usage-table');
  const heading=add(add(table,'thead',''),'tr','');
  for (const header of headers) add(heading,'th',header);
  return add(table,'tbody','');
}

function taskUsage(panel,task,run) {
  const requests=modelRequests(task.attempts,run);
  if (!requests.length) return;
  const total=countRequests(requests);
  const services=Object.entries(Object.groupBy(requests,item=>item.provider))
    .map(([provider,rows])=>({provider,stats:countRequests(rows)}));
  const telemetry=observedColumns([total],telemetryColumns);
  add(panel,'h3','任务用量');
  const body=usageTable(panel,['服务商','请求次数','异常次数','输入 Token','缓存命中','输出 Token','Token 合计','预计费用',...telemetry.map(({label})=>label)]);
  function writeRow(row,provider,stats) {
    const cell=add(row,'th',provider?'':'合计');
    cell.scope='row';
    if(provider) addPricingProvider(cell,provider);
    const values=[stats.calls,stats.errored,stats.input,stats.cached,stats.output,stats.total].map(tokenNumber);
    for(const value of [...values,formatEstimatedCost(stats),...telemetryValues(stats,telemetry)]) add(row,'td',value);
  }
  for(const {provider,stats} of services) writeRow(add(body,'tr',''),provider,stats);
  writeRow(add(body.parentElement.createTFoot(),'tr',''),null,total);
}

let taskTokenBudget=0, pricingRefresh;
function applyPricing(value) {
  setUsagePricing(Object.fromEntries(Object.entries(value.providers).map(([provider,row])=>[provider,row.models])));
  if(selectedRun()) render();
}
function refreshPricing() {
  if(pricingRefresh && Date.now()-pricingRefresh<21_600_000) return;
  pricingRefresh=Date.now();
  api('model-pricing').then(applyPricing).catch(()=>{});
}
function renderUsageSummaries(parent,scopes,{run,plan}={}) {
  const result=summarizeUsage(scopes);
  const telemetry=observedColumns([result.total],telemetryColumns);
  const columns=['Token 合计','预计费用','请求次数','异常次数','输入','缓存命中','输出','请求占比',...telemetry.map(({label})=>label)];
  const cells=(row,item)=>{
    const values=[tokenNumber(item.total),formatEstimatedCost(item),...[item.calls,item.errored,item.input,item.cached,item.output].map(tokenNumber)];
    for(const [index,value] of [...values,share(item.calls,result.total.calls),...telemetryValues(item,telemetry)].entries()) {
      const cell=add(row,'td',value);
      if(index===1) cell.title='派工价格快照估算：'+formatRecordedCost(item);
    }
  };
  const top=add(parent,'div','','usage-summary-top'+(plan && run?' has-planner':''));
  if (plan && run) {
    const planner=add(top,'section','','panel usage-summary planner-usage planner-inline');
    const heading=add(planner,'h2','任务流水线 · Planner');roleLink(heading,run,plan,null,'planner','查看会话 ↗');
    swarmUsage(planner,plannerAttemptsForPlan(run,plan),'planner',run,
      {used:run.plans.indexOf(plan)},'',false,plan);
  }
  const services=add(top,'section','','panel usage-summary provider-usage-summary');
  add(services,'h2','按服务商统计');
  const providers=usageTable(services,['服务商',...columns,'Token 占比']);
  for(const item of result.providers) {
    const row=add(providers,'tr','');
    addPricingProvider(add(row,'td',''),item.provider);
    cells(row,item);
    add(row,'td',share(item.total,result.total.total));
  }
  add(services,'p','按现行牌价估算。峰谷或阶梯价以区间表示，人民币和美元分别显示。','muted');
  if(!result.total.calls) add(services,'p','当前范围暂无模型请求。','muted');
  const roles=add(parent,'section','','panel usage-summary');
  roles.classList.add('role-usage-summary');
  add(roles,'h2','按角色统计');
  const models=usageTable(roles,['角色与模型',...columns]);
  for(const phase of Object.keys(roleLabels)) {
    const item=result.roles.find(row=>row.phase===phase);
    const row=add(models,'tr','','usage-role-total');
    add(row,'th',roleLabels[phase]);
    if(item) cells(row,item);
    else for(const _ of columns) add(row,'td','—');
    for(const model of result.roleModels.filter(row=>row.phase===phase)) {
      const line=add(models,'tr','','usage-role-model');
      add(line,'td',model.model ?? serviceLabels[model.provider] ?? '未知模型');
      cells(line,model);
    }
  }
  return result;
}

function renderTaskRanking(root,tasks) {
  add(root,'h3','任务用量排行');
  const taskTelemetry=observedColumns(tasks,telemetryColumns);
  if (taskTokenBudget) {
    const reached=tasks.filter(task=>budgetStatus(task,taskTokenBudget).tone==='attention').length;
    add(root,'p','观察预算 '+tokenNumber(taskTokenBudget)+' token / 任务 · '+reached+' 张已触线 · 不暂停派工','usage-budget');
  }
  const table=usageTable(root,['任务','请求次数','Token 合计','预计费用',...taskTelemetry.map(({label})=>label),...(taskTokenBudget?['预算观察']:[])]);
  for(const item of tasks){
    const row=add(table,'tr','');
    action(add(row,'td',''),(item.task.number?'T-'+item.task.number+' · ':'')+item.task.title,()=>{const run=runs.find(run=>run.id===item.run.id) ?? item.run;showTask(run.plans.find(plan=>plan.rev===item.plan.rev).tasks.find(task=>task.id===item.task.id),run);});
    for(const value of [item.calls,tokenNumber(item.total),formatEstimatedCost(item),...telemetryValues(item,taskTelemetry)]) add(row,'td',String(value));
    const budget=budgetStatus(item,taskTokenBudget);
    if (budget) add(row,'td',budget.label,'budget-'+budget.tone);
  }
}

function taskModels(panel, task, run) {
  if (run.mode!=='live') return;
  const section=add(panel,'section','','task-routing');
  add(section,'h3','任务模型');
  const ticketName=id=>run.ticketOrder?.find(ticket=>ticket.id===id)?.label ?? id;
  for (const phase of ['actor','critic']) {
    const row=add(section,'div','','task-route');
    add(row,'strong',roleLabels[phase]);
    const role=run.policy?.roles[phase];
    const actual=task.attempts.findLast(attempt=>attempt.phase===phase && attempt.provider!=='operator');
    const configured=task.routing?.[phase]?.ticket ?? role?.ticket;
    const model=actual ? (ticketName(actual.ticket) || [actual.model || actual.provider,actual.effort].filter(Boolean).join(' · ')) :
      (ticketName(configured) || [role?.model || role?.provider || run.routes?.[phase],role?.effort].filter(Boolean).join(' · '));
    add(row,'span',model || '—',actual ? '' : 'muted').title=actual ? '最近实际派工' : '配置模型，尚未派工';
  }
}


function openArtifact(parent,label,url) {
  try {
    const target=new URL(url.startsWith('/api/') ? factoryPrefix+url : url,location.origin);
    if(!['https:','http:'].includes(target.protocol) || target.username || target.password) return;
    const link=add(parent,'a',label);
    link.href=target.href;
    link.target='_blank';
    link.rel='noopener noreferrer';
  } catch {}
}

async function mediaHash(text){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
function reportText(parent,markdown,base,refs=[]) {
  const runId=selectedRun()?.id;
  let digest;
  const picture=(holder,alt,path)=>{
    const a=add(holder,'a','','document-image'),img=add(a,'img');
    a.target='_blank';a.rel='noopener';img.alt=alt||path;img.loading='lazy';
    img.onerror=()=>a.replaceWith(document.createTextNode('图片未登记或不可用 · '+img.alt));
    if(/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(path)){
      img.src=path;a.removeAttribute('target');return;
    }
    const ref=refs.find(r=>r.kind==='image'&&r.path===path&&/^[a-f0-9-]{36}$/.test(r.source)&&/^[a-f0-9]{64}$/.test(r.sha256));
    if(ref){a.href=img.src=factoryApi('evidence/'+runId+'/'+ref.source+'/'+ref.sha256);return;}
    digest??=mediaHash(markdown.replace(/\r\n?/g,'\n').trim());
    Promise.all([digest,mediaHash(path.replace(/^\.\//,''))]).then(([doc,name])=>{
      a.href=img.src=factoryApi('document-image/'+runId+'/'+doc+'/'+name);
    }).catch(img.onerror);
  };
  if(/^\s*<(?:!doctype html|html\b|article\b|section\b|div\b|img\b|body\b)/i.test(markdown)){
    const template=document.createElement('template');template.innerHTML=markdown;
    const safe=new Set('article section div span h1 h2 h3 h4 h5 h6 p strong em small b i ul ol li blockquote pre code br hr figure figcaption table thead tbody tfoot tr th td details summary'.split(' '));
    function copy(to,from){
      for(const child of from.childNodes){
        if(child.nodeType===3){to.append(child.data);continue;}
        const tag=child.localName;
        if(!tag||['script','style','head','iframe','object','svg','template','noscript'].includes(tag))continue;
        if(tag==='img')picture(to,child.getAttribute('alt'),child.getAttribute('src')??'');
        else copy(safe.has(tag)?add(to,tag):to,child);
      }
    }
    copy(parent,template.content);return;
  }
  const inline=(element,text)=>{
    const pattern=/`([^`]+)`|\*\*([^*]+)\*\*|!?\[([^\]]*)\]\(([^)\s]+)\)/g;
    let last=0;
    for(const match of text.matchAll(pattern)) {
      element.append(text.slice(last,match.index));
      if(match[0].startsWith('!['))picture(element,match[3],match[4]);
      else if (match[1]) add(element,'code',match[1]);
      else if (match[2]) add(element,'strong',match[2]);
      else {
        try {
          const href=match[4].startsWith('/api/') ? factoryPrefix+match[4] : match[4];
          const url=new URL(href,base ? new URL(base,location.origin) : location.href);
          if (!['http:','https:'].includes(url.protocol)) throw new Error();
          const link=add(element,'a',match[3]);link.href=url.href;
          if(url.origin!==location.origin) {link.target='_blank';link.rel='noopener noreferrer';}
        } catch {element.append(match[3]);}
      }
      last=match.index+match[0].length;
    }
    element.append(text.slice(last));
  };
  let block, code, paragraph=[];
  const flush=()=>{if(paragraph.length) inline(add(parent,'p',''),paragraph.join(' '));paragraph=[];};
  const lines=String(markdown ?? '').split(/\r?\n/);
  const tableCells=line=>line.trim().replace(/^\||\|$/g,'').split('|').map(cell=>cell.trim());
  for(let index=0;index<lines.length;index++) {
    const line=lines[index];
    if(!code&&/^\s*```factory-figure\s*$/.test(line)){
      const end=lines.indexOf('```',index+1);
      flush();
      if(end>index&&drawReportFigure(parent,lines.slice(index+1,end).join('\n'),add)){index=end;continue}
    }
    if(/^\s*```/.test(line)) {
      flush();block=undefined;
      if(code) code=undefined;
      else code=add(add(parent,'pre',''),'code','');
      continue;
    }
    if(code) {code.append(line+'\n');continue;}
    if(!line.trim()){flush();block=undefined;continue;}
    const separator=lines[index+1];
    if(line.includes('|') && separator?.includes('|') && tableCells(separator).every(cell=>/^:?-{3,}:?$/.test(cell))) {
      flush();block=undefined;
      const headings=tableCells(line);
      const table=usageTable(parent,headings);
      index++;
      while(lines[index+1]?.includes('|') && tableCells(lines[index+1]).length===headings.length) {
        const row=add(table,'tr','');
        for(const cell of tableCells(lines[++index])) inline(add(row,'td',''),cell);
      }
      continue;
    }
    const heading=/^(#{1,6})\s+(.+)$/.exec(line);
    const list=/^\s*([-*]|[0-9]+\.)\s+(.+)$/.exec(line);
    if(heading) {
      flush();block=undefined;
      inline(add(parent,'h'+Math.min(heading[1].length+2,6),''),heading[2]);
    } else if(list) {
      flush();
      const type=/^[0-9]/.test(list[1])?'ol':'ul';
      if(block?.localName!==type){block=add(parent,type,'');if(type==='ol')block.start=parseInt(list[1],10);}
      inline(add(block,'li',''),list[2]);
    } else if(/^>\s?/.test(line)) {
      flush();block=undefined;inline(add(parent,'blockquote',''),line.replace(/^>\s?/,''));
    } else {block=undefined;paragraph.push(line.trim());}
  }
  flush();
}

const feedbackDescriptions={
  comment:'不打断当前工作。评语随下一份交付交给 Critic。',
  modification:'中断正在运行的目标 Actor，重新派发同一任务。Critic 继续按原标准评审。',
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
  if(!plan) return;
  const readOnly=runtime.readOnly && !runtime.feedbackDemo;
  if(readOnly) add(card,'p','当前是只读预览。','steering-hint');
  const current=versions.findLast(item=>item.report || item.actorError || item.review);
  const active=!versions.length || versions.at(-1)===version || version===current;
  const buttons=add(card,'div','','steering-actions');
  const composer=add(card,'form','','steering-form');
  composer.hidden=true;
  for(const [kind,label] of Object.entries(feedbackActions)) {
    const button=action(buttons,label,()=>open(kind));
    button.dataset.feedback=kind;
    button.disabled=readOnly || !active || !canGiveTaskFeedback(run,plan,task,kind);
  }
  function open(kind) {
    composer.replaceChildren();
    composer.hidden=false;
    add(composer,'p',kind==='comment' && !active ? '评语保留在所选历史交付。' : feedbackDescriptions[kind],'steering-hint');
    const note=add(add(composer,'label','反馈说明'),'textarea','');
    note.rows=3;
    note.required=true;
    const evidence=add(add(composer,'label','证据位置（可选）'),'input','');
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
          for(const other of buttons.querySelectorAll('button')) other.disabled=true;
        }
        await refresh(true);
      } catch(error) { message.textContent=error.message; }
      finally { submit.disabled=false; }
    };
    note.focus();
  }
}

const taskTitle=task=>(task.number?'T-'+task.number+' · ':'')+task.title;
function briefText(value){
  const text=String(value??'').replace(/\s+/g,' ').trim();
  return text.length>100?text.slice(0,99)+'…':text;
}
function readLink(parent,label,run,params){
  const link=add(parent,'a',label+' ↗','read-link');
  link.href=runLink(run.id)+'&'+new URLSearchParams(params);
  link.target='_blank';link.rel='noopener';
  return link;
}
function readTask(parent,label,run,plan,task,kind,version){
  readLink(parent,label,run,{read:kind,plan:plan.rev,task:task.id,...(version?{attempt:version.actorAttemptId??'',review:version.review?.id??''}:{})});
}
function renderReader(root,run,q){
  const kind=q.get('read'),plan=run.plans.find(p=>String(p.rev)===q.get('plan'));
  const task=plan?.tasks.find(t=>t.id===q.get('task'));
  const paper=add(root,'article','','reading-page');
  const nav=add(paper,'nav');
  add(nav,'a','← 任务进展').href=runLink(run.id)+(plan?'&plan='+plan.rev:'');
  add(nav,'span',instanceName(run));
  action(nav,'打印',()=>window.print());
  function section(title,text,refs=[]){
    if(!text)return;
    const part=add(paper,'section','','rendered-markdown');
    add(part,'h2',title);
    reportText(part,text,undefined,refs);
  }
  const missing=()=>add(paper,'p','此版本的记录已不可用，请返回任务进展查看当前记录。');
  if(kind==='event'){
    const e=run.events.find((v,i)=>(v.id??'legacy-'+i)===q.get('event'));
    if(!e)return missing();
    add(paper,'h1','运行日志');renderEventTime(paper,e.at);
    const {version,task,role}=logOrigin(run,e);
    section([version,task?taskTitle(task):e.taskId,roleLabels[role]??role].filter(Boolean).join(' · '),e.message);return;
  }
  if(kind==='issue'){
    const issue=run.interventions.find(i=>i.id===q.get('issue'));
    if(!issue)return missing();
    add(paper,'h1',issueHeading(issue));section('问题',issue.reason);section('下一步',issueNext(issue));
    section('消息回执',issueProgress[issue.progress]);
    const d=run.standingDecisions?.findLast(d=>d.state==='applied'&&d.interventionId===issue.id);
    const advice=run.designerInboxReceipts?.find(r=>r.key===issue.id)?.advice;
    section('Designer 分析',advice?.analysis);section('建议',advice?.suggestion);
    section('Designer 判断',d?.note);section('复现依据',d?.evidence);return;
  }
  if(!task)return missing();
  add(paper,'h1',taskTitle(task));
  const c=coordinates(run,plan);
  const meta=add(paper,'p','epoch '+c.epoch+' / ver '+c.ver+' / rev '+c.rev,'muted');
  if(kind==='task')return section('任务说明',task.workOrder?.markdown??task.instruction);
  if(kind==='postmortem')return section('失败复盘',task.postMortem??failureReport(task,run.id));
  if(kind==='attempt'){
    const a=task.attempts.find(a=>a.id===q.get('attempt'));
    if(!a)return missing();
    section(roleLabels[a.phase]||'执行记录',[a.report,a.reason,a.error,a.diagnostic?.code,a.referenceError].filter(Boolean).join('\n\n'));
    for(const ref of a.references??[])section(ref.path,ref.excerpt);
    return;
  }
  const version=taskDeliveries(task).find(v=>(v.actorAttemptId??'')===q.get('attempt'));
  if(!version)return missing();
  const review=[version.review,...version.reviewHistory].find(r=>r?.id===q.get('review'));
  meta.append(' · 第 '+version.number+' 次尝试');
  if(q.get('review')&&!review)return missing();
  const actorRefs=task.attempts.find(a=>a.id===version.actorAttemptId)?.references??[];
  const reportRefs=[...actorRefs,...(review?.references??[])];
  const b=review?.browser;
  const captures=(task.browserReplays??[]).filter(rec=>rec.actorAttemptId===version.actorAttemptId&&rec.revision===version.revision&&
    rec.browser?.observations?.length&&rec.browser.receipt?.attemptId===version.actorAttemptId&&rec.browser.receipt.revision===version.revision&&
    review&&Date.parse(rec.at)<=Date.parse(review.startedAt));
  if(b?.evidenceId===review?.id&&b?.receipt?.attemptId===version.actorAttemptId&&b?.revision===version.revision&&b?.receipt?.revision===version.revision&&b?.evidenceId)
    captures.unshift({browser:b,evidenceId:b.evidenceId,revision:b.revision});
  const toc=add(paper,'div','','reading-toc');
  for(const [id,label,has] of [['review','Critic 评审',review?.reason],['delivery','Actor 交付',version.report||version.actorError],['evidence','引用证据',captures.length||reportRefs.length||version.links.length]]){
    if(has)add(toc,'a',label).href='#'+id;
  }
  add(paper,'div').id='review';
  const gallery=add(paper,'div');
  if(captures.length)gallery.id='evidence';
  for(const helper of review?.delegation?.helpers??[]){
    if(helper.observed&&helper.status==='finished')section('视觉核对 · '+helper.model,helper.report);
  }
  section('Critic 评审',review?.reason,review?.references??[]);
  add(paper,'div').id='delivery';
  if(captures.length)add(paper,'a','查看浏览器验收图 ↑').href='#evidence';
  section('Actor 交付',version.report??version.actorError,actorRefs);
  if(!captures.length)add(paper,'div').id='evidence';
  for(const rec of captures){
    const base=factoryApi('browser-replay/'+run.id+'/'+rec.evidenceId+'/');
    const panel=add(gallery,'section','','rendered-markdown');
    add(panel,'h2','浏览器验收 · '+rec.revision.slice(0,12));
    const link=add(panel,'a','查看完整采证回执 ↗');link.href=base+'receipt';link.target='_blank';link.rel='noopener';
    const views=add(panel,'div');views.style.cssText='display:grid;grid-template-columns:minmax(0,1fr);gap:16px';
    if(!rec.browser.observations){
      const shots=Object.entries(rec.browser.screenshots??{});
      if(rec.browser.screenshot)shots.unshift(['default-frame',rec.browser.screenshot]);
      for(const [id,shot] of shots){
        const fig=add(views,'figure'),a=add(fig,'a');
        a.href=base+(shot===rec.browser.screenshot?'frame':id+'.png');a.target='_blank';a.rel='noopener';
        const img=add(a,'img');img.src=a.href;img.alt=id;
        markImage(img,(review.delegation?.helpers??[]).flatMap(h=>h.marks??[]).filter(m=>m.id===id&&m.sha256===shot.sha256));
        add(fig,'figcaption','实机截图 · '+id);
      }
      continue;
    }
    rec.browser.observations.forEach((v,i)=>{
      const view=add(views,'div');
      add(view,'h3',v.query+' · '+(v.before?(v.identicalPNG?'两张截图完全相同':'截图存在差异'):'当前候选'));
      const pair=add(view,'div');pair.style.cssText='display:flex;gap:6px';
      for(const side of ['before','current'])if(v[side]){
        const figure=add(pair,'figure');figure.style.flex='1';figure.style.minWidth='0';figure.style.margin='0';
        const a=add(figure,'a');a.href=base+side+'-'+(i+1)+'.png';a.target='_blank';a.rel='noopener';
        const img=add(a,'img');img.src=a.href;img.alt=side==='before'?'已接受基线':'受审候选';
        markImage(img,(review?.delegation?.helpers??[]).flatMap(h=>h.marks??[]).filter(m=>m.id===side+'-'+(i+1)&&m.sha256===v[side].screenshot));
        add(figure,'figcaption',img.alt+' · '+v[side].revision.slice(0,12));
      }
    });
  }
  for(const link of version.links)openArtifact(add(paper,'p'),link.label+' ↗',link.url);
  for(const ref of reportRefs){
    if(ref.kind==='image'&&/^[a-f0-9-]{36}$/.test(ref.source)&&/^[a-f0-9]{64}$/.test(ref.sha256)){
      const figure=add(paper,'figure'),img=add(figure,'img');
      img.src=factoryApi('evidence/'+run.id+'/'+ref.source+'/'+ref.sha256);
      img.alt=ref.path;img.loading='lazy';add(figure,'figcaption',ref.path);
    }else if(ref.kind==='text')section(ref.path,ref.excerpt);
  }
}
function showDelivery(panel,task,run,plan,focusAttempt) {
  const ids=plan ? new Set(taskAttemptsForPlan(run,plan,task.attempts).map(attempt=>attempt.id)) : null;
  const versions=taskDeliveries(task).filter(version=>!ids || ids.has(version.actorAttemptId));
  add(panel,'h3','效果与证据');
  if(!versions.length) {
    add(panel,'p','本 rev 尚无交付。沿用的交付可切换到原 rev 查看。');
    showFeedback(panel,{feedback:task.userFeedback?.filter(item=>!item.attemptId) ?? []},task,run,plan,versions);
    return;
  }
  const select=add(add(panel,'label','本 rev 的交付','delivery-select'),'select','');
  for(const version of versions.toReversed()) {
    add(select,'option','第 '+version.number+' 次尝试 · '+(version.review?.reason&&version.review.accepted==null?'缺少核验证据':version.status)).value=version.number;
  }
  select.value=versions.find(version=>version.actorAttemptId===focusAttempt)?.number ??
    versions.findLast(version=>version.report || version.actorError || version.review)?.number ?? versions.at(-1).number;
  const body=add(panel,'section','','delivery-evidence');
  const candidate=document.createElement('section');
  candidate.className='delivery-report candidate-report';
  function renderVersion() {
    const version=versions.find(item=>item.number===Number(select.value));
    body.replaceChildren();
    showFeedback(body,version,task,run,plan,versions);
    candidate.replaceChildren();
    candidate.hidden=!version.revision;
    if(version.revision) {
      add(candidate,'h4','候选提交 · '+version.revision.slice(0,12));
      add(candidate,'code',version.revision);
      const artifact=task.candidateArtifact;
      if(artifact?.revision===version.revision) {
        if(artifact.changedFiles.length) {
          add(candidate,'h5','变更文件');
          const files=add(candidate,'ul','');
          for(const file of artifact.changedFiles) add(files,'li',file);
        }
        if(artifact.checks.length) {
          add(candidate,'h5','检查结果');
          const checks=add(candidate,'ul','');
          for(const check of artifact.checks) add(checks,'li',check.name+' · '+check.result);
        }
      }
    }
    const reportPanel=add(body,'section','','delivery-report');
    add(reportPanel,'h4','交付汇总');
    if(version.review?.reason)add(reportPanel,'p','Critic · '+briefText(version.review.reason));
    add(reportPanel,'p','Actor · '+briefText(version.report??version.actorError??'尚未交付'));
    if(plan)readTask(reportPanel,'阅读交付报告',run,plan,task,'delivery',version);
    if(plan&&task.postMortem)readTask(reportPanel,'阅读复盘',run,plan,task,'postmortem');

  }
  select.onchange=renderVersion;
  renderVersion();
  return candidate;
}

function newestFirst(items, startedAt) {
  return items.map((item,index)=>{
    const value=Date.parse(startedAt(item));
    return {item,index,time:Number.isFinite(value) ? value : -Infinity};
  }).sort((a,b)=>(b.time-a.time) || (b.index-a.index));
}

function renderEventTime(parent,value) {
  const date=new Date(value);
  if(!value || Number.isNaN(date.getTime())) {
    add(parent,'span','始发时间未记录');
    return;
  }
  const time=add(parent,'time',date.toLocaleString());
  time.dateTime=date.toISOString();
}

function showTask(task, run, {resume=false,artifact}={}) {
  const panel = $('taskDetail');
  panel.replaceChildren();
  if (featurePane!=='usage' && resume && run.state==='waiting') {
    const notice=add(panel,'section','','notice');
    add(notice,'p',run.notice);
    const recovery=run.interventions?.find(issue=>issue.taskId===task.id)?.reviewRecovery;
    if(!runtime.readOnly) action(notice,recovery?'重新评审原候选':'恢复运行',async()=>{
      try {
        if(recovery) {
          if(!globalThis.confirm('原评审请求可能已经计费。确认重新评审同一个候选？')) return;
          await api('retry-task',{id:run.id,planRev:recovery.planRev,taskId:task.id,
            attemptId:recovery.dispatchedAttemptId,candidateRevision:recovery.candidateRevision,
            retryOutputTokens:recovery.effectiveOutputTokens,note:'操作员确认重新评审原候选'});
        } else await api('resume',{id:run.id});
        $('detail').close(); await refresh(true);
      }
      catch(error) { showError(error); }
    });
  }

  add(panel,'h2',task.number?'T-'+task.number+' · '+task.title:task.title);
  const taskPlan=run.plans.find(item=>item.tasks.includes(task));
  const state=taskPlan ? effectiveTaskState(task,taskPlan.tasks) : task.state;
  const currentPlan=run.plans.at(-1);
  const activeRun=taskPlan===currentPlan || (!taskPlan && ['audit','awaiting_candidate'].includes(task.state)) ? run : undefined;
  const status=renderTaskStatus(panel,task,activeRun);
  if(status==='blocked') {
    const issue=taskIntervention(task,activeRun);
    if(issue?.reason || issue?.next) {
      add(panel,'p',briefText(issueSummary(issue)),'notice');
      readLink(panel,'阅读阻塞详情',run,{read:'issue',issue:issue.id});
    }
  } else if(status==='pending' && activeRun?.replanHold) {
    add(panel,'p',activeRun.notice,'muted');
  }
  if(taskPlan && state==='blocked') {
    const pending=unmetTaskDependencies(task,taskPlan.tasks).map(id=>{
      const dependency=taskPlan.tasks.find(item=>item.id===id);
      return dependency?.number ? 'T-'+dependency.number+' · '+dependency.title : dependency?.title ?? id;
    });
    add(panel,'p','尚未通过的上游任务：'+pending.join('、'),'muted');
  }
  if (task.id === 'audit') {
    add(panel,'p',run.delivery==='candidate' ? '核对登记的代码提交、复验证据和设计成功标准。' : '按原设计的成功标准核对报告及其证据。');
    if (run.audit) add(panel,'pre',run.audit.note);
  } else {
    const plan=taskPlan;
    let candidate;
    if (featurePane!=='usage') {
      if(task.evidenceBlock) add(panel,'p',task.evidenceBlock.message,'notice');
      if(!task.evidenceBlock && task.attempts.at(-1)?.diagnostic?.code!=='verification-unavailable' && ['transport_wait','build_wait'].includes(task.state) && run.state==='executing' && plan===run.plans.at(-1) && !runtime.readOnly) {
        if(task.buildBlock) add(panel,'p',task.buildBlock.message,'notice');
        const last=task.attempts.at(-1);
        const recovery=last?.recovery?.state==='receipt-unknown';
        const label=last?.phase==='critic'?'复评原交付':'重新派出 Actor';
        action(panel,task.pendingBuild?'重新构建已有交付':recovery ? label : '重试此任务',async()=>{
          if(recovery && !globalThis.confirm('原请求可能已计费。确认'+label+'？')) return;
          try {
            await api('retry-task',{id:run.id,planRev:plan.rev,taskId:task.id,attemptId:task.buildBlock?.id ?? task.attempts.at(-1).id});
            $('detail').close();
            await refresh(true);
          } catch(error) { showError(error); }
        },true);
      }
      if (task.workOrder && plan) {
        const workOrder=add(panel,'section','','delivery-report task-work-order');
        add(workOrder,'h4',task.workOrder.name);
        add(workOrder,'p',briefText(task.instruction));
        readTask(workOrder,'阅读任务说明',run,plan,task,'task');
      } else {
        detail(panel,'任务',task.instruction);
        detail(panel,'验收标准',task.criteria);
      }
      candidate=showDelivery(panel,task,run,plan,artifact?.attemptId);
      if (task.postMortem && !task.deliveryFailure && plan) {
        const name='post-mortem-task-'+task.id+'.md';
        documentArtifact(panel,name,task.postMortem,run.id+'/'+plan.rev+'/'+name).dataset.report='postmortem';
      } else if (task.postMortem && !task.deliveryFailure) detail(panel,'失败复盘与历史评审',task.postMortem).dataset.report='postmortem';
    }
    if (featurePane==='usage') {
      const scopedTask={...task,attempts:plan ? taskAttemptsForPlan(run,plan,task.attempts) : []};
      taskModels(panel,scopedTask,run);
      taskUsage(panel,scopedTask,run);
    }
    const attempts=plan ? taskAttemptsForPlan(run,plan,task.attempts) : [];
    const showUsage=featurePane==='usage';
    const logs=attempts.length ? add(panel,'section','','panel task-execution-log') : null;
    const timeline=logs ? add(logs,'div','','timeline') : null;
    if(logs) timeline.before(add(logs,'h3',showUsage?'本 rev 用量明细':'本 rev 执行明细'));
    for (const {item:attempt} of timeline ? newestFirst(attempts,item=>item.startedAt) : []) {
      const card=add(timeline,'article','','event-ticket execution-ticket');
      card.dataset.severity=attempt.status==='error' ? 'error' :
        attempt.accepted===false || attempt.status==='interrupted' ? 'warning' : attempt.status==='finished' ? 'success' : 'info';
      const header=add(card,'div','','event-ticket-head');
      add(header,'strong',(roleLabels[attempt.phase] ?? attempt.phase)+' · '+(attempt.model ?? attempt.provider));
      const label=attempt.accepted===true ? '已通过' : attempt.accepted===false ? '已退回' :
        ({error:'执行异常',finished:'已完成',running:'执行中',interrupted:'已中断'})[attempt.status] ?? attempt.status;
      if(!showUsage) add(header,'span',label);
      renderEventTime(header,attempt.startedAt);
      if(showUsage) {
        const fees=countRequests(modelRequests([attempt],run));
        const used=usedMicros(attempt,fees);
        const budget=attempt.protection?.costMicros;
        const fee=add(card,'p','费用保护 '+dollarsMicros(used)+(budget?' / '+dollarsMicros(budget):''));
        if(attempt.costLedger?.some(item=>item.state==='reserved')) fee.title='包含已预留的请求金额';
        const bar=add(card,'progress','','attempt-cost-progress');
        bar.max=budget || 1; bar.value=budget && used!==null ? Math.min(used,budget) : 0;
        bar.setAttribute('aria-label','本次执行费用保护');
        if(!budget || used===null) { bar.classList.add('progress-unavailable'); bar.setAttribute('aria-hidden','true'); }
        const measured=observedColumns([fees],telemetryColumns);
        const table=usageTable(card,['请求次数','异常次数','输入 Token','缓存命中','输出 Token','Token 合计','预计费用',...measured.map(item=>item.label)]);
        const row=add(table,'tr','');
        const values=[fees.calls,fees.errored,fees.input,fees.cached,fees.output,fees.total].map(tokenNumber);
        for(const value of [...values,formatEstimatedCost(fees),...telemetryValues(fees,measured)]) add(row,'td',value);
        if(attempt.pricingSnapshot && Object.keys(fees.recordedCosts).length) {
          add(card,'p','按派工时价格估算 '+formatRecordedCost(fees)).title=attempt.pricingSnapshot.id;
        }
        continue;
      }
      const trace=attempt.delegation;
      const log=[trace && '子任务 · '+trace.ticket+' · '+trace.status+(trace.error?' · '+trace.error:''),
        attempt.reason,attempt.diagnostic?.code,attempt.error,attempt.referenceError].filter(Boolean).join('\n');
      if(log||attempt.report){
        add(card,'p',briefText(log||attempt.report));
        if(plan)readLink(card,'阅读记录',run,{read:'attempt',plan:plan.rev,task:task.id,attempt:attempt.id});
      }
      const escalation=task.escalations?.[attempt.phase];
      if(escalation && escalation.to===attempt.ticket) add(card,'p','模型提档 · '+escalation.from+' → '+escalation.to+' · '+briefText(escalation.reason));
      for(const reference of attempt.references ?? []) {
        if(reference.kind==='image') {
          const link=add(card,'a',[reference.path,reference.revision?.slice(0,12)].filter(Boolean).join(' · '));
          link.href=factoryApi('evidence/'+run.id+'/'+attempt.id+'/'+reference.sha256);
          link.target='_blank';
          link.rel='noopener';
        } else {
          add(card,'p',reference.path+(reference.start ? ':'+reference.start+'–'+reference.end : ''));

        }
      }
    }
    if(candidate) panel.append(candidate);
  }
  $('detail').showModal();
  if(artifact) {
    const target=artifact.kind==='postmortem' ? panel.querySelector('[data-report=postmortem]') : panel.querySelector('.delivery-report:not(.task-work-order)');
    if(target?.localName==='details') target.open=true;
    if(artifact.kind!=='postmortem') {
      const report=target?.querySelector('details');
      if(report) report.open=true;
    }
    target?.scrollIntoView({block:'start'});
  }
}

const dollarsMicros=value=>value==null?'—':(value/1_000_000).toLocaleString('en-US',{style:'currency',currency:'USD',minimumFractionDigits:6,maximumFractionDigits:6});
function usedMicros(attempt,stats) {
  if(attempt?.costLedger?.length) return attempt.costLedger.reduce((sum,item)=>sum+item.amountMicros,0);
  const costs=stats.costs;
  if(Object.keys(costs).length) return Math.ceil(((costs.USD?.max ?? 0)+(costs.CNY?.max ?? 0)/usdCnyReference.rate)*1e6);
  return stats.calls && !stats.unpriced ? 0 : null;
}

function protectionHint(phase,attempt,snapshot,limits,redoLimit,concurrency) {
  const time=value=>value && Number.isFinite(Date.parse(value)) ?
    new Date(value).toLocaleString('zh-CN',{hour12:false,timeZoneName:'short'}) : null;
  const cap=(value,unit,format=tokenNumber)=>value==null?'未记录':value===0?'未设置':format(value)+unit;
  const seconds=limits.seconds;
  return [
    roleLabels[phase]+(attempt?' · 本次执行保护':' · 尚未派工'),
    snapshot && time(snapshot.at) && '配置生效于 '+time(snapshot.at),
    attempt && '派工时间 '+(time(attempt.startedAt) ?? '未记录'),
    '时间限制 '+(seconds && seconds%60===0 ? cap(seconds/60,' 分钟') : cap(seconds,' 秒')),
    '主会话轮次限制 '+cap(limits.rounds,' 轮'),
    'Token 限制 '+cap(limits.tokens,''),
    '额外 API 费用限制 '+cap(limits.costMicros,'',dollarsMicros),
    phase!=='critic' && '返工限制 '+(redoLimit==null?'未记录':tokenNumber(redoLimit)+' 次'),
    concurrency!=null && '并发智能体上限 '+tokenNumber(concurrency)+' 个',
  ].filter(Boolean).join('\n');
}

function swarmUsage(parent,attempts,phase,run,redo,label=roleLabels[phase],compact=false,plan=run.plans.at(-1)) {
  const agent=add(parent,'div','','swarm-usage');
  if(label) add(agent,'span',label,'swarm-role');
  const roleAttempts=attempts.filter(item=>item.phase===phase && !['operator','fixed'].includes(item.provider));
  const attempt=roleAttempts.at(-1);
  const current=plan===run.plans.at(-1);
  const rev=attempt ? attempt.dispatchRev : current ? run.dispatchRev : undefined;
  const snapshot=rev==null ? undefined : run.dispatchHistory?.find(item=>item.rev===rev);
  const policy=snapshot?.policy ?? (current && (!attempt || (rev!=null && rev===run.dispatchRev)) ? run.policy : undefined);
  const rolePolicy=policy?.roles?.[phase];
  const limits=attempt?.protection ?? rolePolicy?.protection ?? {};
  const redoLimit=phase==='planner' ? policy?.plannerRevisions : phase==='actor' ? policy?.maxRedoes : undefined;
  const hint=!current && !attempt ? roleLabels[phase]+' · 此版本无执行记录' : protectionHint(phase,attempt,snapshot,limits,redoLimit,rolePolicy?.maxCalls);
  const revisionAttempts=roleAttemptsForRevision(run,phase,plan.rev);
  const stats=countRequests(modelRequests(attempt ? [attempt] : [],run));
  const mainRounds=[attempt?.request,attempt?.delegation?.continuationRequest].map(item=>item?.turnsCompleted).filter(Number.isInteger);
  const swarmWall=attempt?.startedAt && (attempt.finishedAt || attempt.status==='running');
  const metrics=[
    ['耗时',swarmWall ? Math.max(0,(Date.parse(attempt.finishedAt ?? new Date().toISOString())-Date.parse(attempt.startedAt))/1000) : null,limits.seconds,
      value=>value==null?'—':value.toFixed(1)+' 秒'],
    ['主会话轮次',mainRounds.length ? mainRounds.reduce((sum,value)=>sum+value,0) : null,limits.rounds,tokenNumber],
  ];
  metrics.push(['Token',stats.total,limits.tokens,tokenNumber],
    ['费用',usedMicros(attempt,stats),limits.costMicros,dollarsMicros],
    ['返工次数',redo?.used ?? null,redoLimit,tokenNumber],
    ['智能体启动数',countAgents(revisionAttempts,phase),null,tokenNumber]);
  for (const [label,value,limit,format] of metrics) {
    const metric=add(agent,'span','','swarm-metric');
    const number=add(metric,'span',format(value)+((limit || (label==='返工次数' && limit===0))?' / '+format(limit):''),'swarm-number');
    if (label==='耗时' && swarmWall && !attempt.finishedAt) {
      number.dataset.wallStart=attempt.startedAt;
      number.dataset.wallLimit=limit ?? 0;
    }
    add(metric,'span',label,'swarm-label');
    metric.append(number);
    metric.title=label==='智能体启动数' ? '所选 rev 累计启动数，与并发上限分开统计。\n'+hint : hint;
    if (!compact) {
      const bar=add(metric,'progress','');
      bar.title=metric.title;
      bar.max=limit || 1;
      bar.value=limit && value!==null ? Math.min(value,limit) : 0;
      bar.setAttribute('aria-label',roleLabels[phase]+' '+label);
      if (!limit || value===null) { bar.classList.add('progress-unavailable'); bar.setAttribute('aria-hidden','true'); }
      if (number.dataset.wallStart && limit) bar.dataset.wallLive='';
    }
  }
  if (compact) return;
  if (roleAttempts.length>1) {
    const total=countRequests(modelRequests(roleAttempts,run));
    add(agent,'span',roleAttempts.length+' 次执行 · 累计 '+tokenNumber(total.total)+' token','swarm-history');
  }
  const helperRounds=(attempt?.delegation?.helpers ?? [attempt?.delegation]).map(item=>item?.request?.turnsCompleted).filter(Number.isInteger);
  if (helperRounds.length) add(agent,'span','子代理 '+helperRounds.reduce((sum,n)=>sum+n,0)+' 轮','swarm-history');
}

const graphViews=new Map();
function enableGraphNavigation(header,viewport,board,key) {
  const position=graphViews.get(key) ?? {scale:1,left:0,top:0};
  graphViews.set(key,position);
  const controls=add(header,'div','','dag-zoom');
  const zoomOut=action(controls,'−',()=>zoom(position.scale/1.2));
  zoomOut.setAttribute('aria-label','缩小任务图');
  const reset=action(controls,'100%',()=>zoom(1));
  reset.setAttribute('aria-label','重置任务图缩放');
  const zoomIn=action(controls,'+',()=>zoom(position.scale*1.2));
  zoomIn.setAttribute('aria-label','放大任务图');
  const paint=()=>{
    board.style.zoom=String(position.scale);
    reset.textContent=Math.round(position.scale*100)+'%';
    zoomOut.disabled=position.scale<=.35;
    zoomIn.disabled=position.scale>=2.5;
  };
  function zoom(next,x=viewport.clientWidth/2,y=viewport.clientHeight/2) {
    const scale=Math.max(.35,Math.min(2.5,next));
    if(scale===position.scale) return;
    const ratio=scale/position.scale;
    const left=(viewport.scrollLeft+x)*ratio-x;
    const top=(viewport.scrollTop+y)*ratio-y;
    position.scale=scale;
    paint();
    viewport.scrollLeft=left;
    viewport.scrollTop=top;
  }
  let drag;
  viewport.addEventListener('pointerdown',event=>{
    if(event.button!==0 || event.target.closest('button,a,input,select')) return;
    drag={id:event.pointerId,x:event.clientX,y:event.clientY,left:viewport.scrollLeft,top:viewport.scrollTop};
    viewport.setPointerCapture(event.pointerId);
    viewport.classList.add('is-panning');
  });
  viewport.addEventListener('pointermove',event=>{
    if(drag?.id!==event.pointerId) return;
    viewport.scrollLeft=drag.left+drag.x-event.clientX;
    viewport.scrollTop=drag.top+drag.y-event.clientY;
  });
  for(const name of ['pointerup','pointercancel','lostpointercapture']) viewport.addEventListener(name,event=>{
    if(drag?.id!==event.pointerId) return;
    drag=undefined;
    viewport.classList.remove('is-panning');
  });
  paint();
  viewport.scrollLeft=position.left;
  viewport.scrollTop=position.top;
  viewport.addEventListener('scroll',()=>{
    position.left=viewport.scrollLeft;
    position.top=viewport.scrollTop;
  });
}

function renderTaskStatus(parent,task,run) {
  const {state,detail}=describeTaskState(task,run);
  const badge=add(parent,'small',state,'task-status');
  badge.dataset.state=state;
  if(detail) add(parent,'small',detail,'task-phase-note');
  return state;
}

function roleKey(plan,task,phase){return 'record:'+plan.rev+':'+(task?.id??'')+':'+phase;}
function roleLink(root,run,plan,task,phase,label){
  if(!hostedDesigners.has(run.designerThreadId)||!plan)return;
  const link=add(root,'a',label,'role-link');
  link.href=runLink(run.id)+'&pane=chat&plan='+plan.rev+'&record='+encodeURIComponent(roleKey(plan,task,phase));
  link.onclick=e=>e.stopPropagation();
  link.onkeydown=e=>e.stopPropagation();
  return link;
}
function rolesForChat(run,selectedPlan){
  const items=[],seen=new Set();
  const record=(plan,task,phase,attempts,pending=false)=>{
    const c=pending?null:coordinates(run,plan);
    const name=task?taskTitle(task):'Planner';
    const id=roleKey(plan,task,phase);
    const messages=attempts.flatMap(a=>{
      seen.add(a.id);
      const pictures=(a.references??[]).filter(ref=>ref.kind==='image').map(ref=>({label:ref.path,hash:ref.sha256,
        url:factoryApi('evidence/'+run.id+'/'+ref.source+'/'+ref.sha256)}));
      const appendShots=(b,source,label)=>{
        if(!b||!source)return;
        for(const [key,shot] of Object.entries({...b.screenshots,...(b.screenshot?{frame:b.screenshot}:{})})){
          if(!pictures.some(p=>p.hash===shot.sha256&&p.label===label+key))
            pictures.push({label:label+key,hash:shot.sha256,url:factoryApi('browser-replay/'+run.id+'/'+source+'/'+(key==='frame'?key:key+'.png'))});
        }
      };
      appendShots(a.browser,a.id,'浏览器截图 · ');
      for(const r of task?.browserReplays??[]){
        if(r.actorAttemptId===a.id || (r.actorAttemptId===a.actorAttemptId && Date.parse(r.at)<=Date.parse(a.startedAt)))
          appendShots(r.browser,r.evidenceId,'历史复验 · ');
      }
      const details=(a.delegation?.helpers??[]).map((h,index)=>({
        pictures:pictures.filter(p=>h.visualSources?.some(s=>s.sha256===p.hash)).map(p=>({...p,marks:h.marks?.filter(m=>m.sha256===p.hash),label:'视觉输入 · '+p.label})),
        id:a.id+'-'+index,helperIndex:index+1,source:'record',status:h.status,createdAt:h.startedAt,
        text:h.instruction??h.reason??h.ticket,answer:h.report,error:h.error,model:h.model,effort:h.effort
      }));
      const result=phase==='planner'&&a.planVer===plan.rev?[plan.markdown,plan.orchestration?.split(String.fromCharCode(96).repeat(3))[0]].join('\n\n'):a.report??a.reason??a.error;
      return [{pictures,helpers:details,id:a.id,source:'record',createdAt:a.startedAt,status:a.status,model:a.model,effort:a.effort,
        text:phase==='planner'?(run.designAmendments?.find(d=>pending?d.id===run.designAmendment?.id:d.target&&c&&d.target.ver===c.ver&&d.target.epoch===c.epoch)?.note??run.design):
          [task.instruction,task.criteria,phase==='critic'&&a.actorAttemptId?'受审交付 · '+a.actorAttemptId:''].filter(Boolean).join('\n\n'),
        answer:result??(a.status==='running'?'执行中，等待回执。':'未保留正文。'),
        error:a.error&&a.error!==result?a.error:undefined}];
    });
    items.push({threadId:id,role:phase,title:(pending?'待发布 · ':'')+name+(task?' · '+roleLabels[phase]:''),taskLabel:task?name:null,
      group:pending?['待发布计划']:['epoch '+c.epoch,'ver '+c.ver,'rev '+c.rev],
      readOnly:true,status:messages.at(-1)?.status??'pending',messages});
  };
  for(const plan of selectedPlan?[selectedPlan]:[]){
    record(plan,null,'planner',plannerAttemptsForPlan(run,plan));
    for(const task of plan.tasks){
      const attempts=taskAttemptsForPlan(run,plan,task.attempts);
      for(const phase of ['actor','critic'])record(plan,task,phase,attempts.filter(a=>a.phase===phase));
    }
  }
  const pending=(run.plannerAttempts??[]).filter(a=>selectedPlan===run.plans.at(-1)&&!seen.has(a.id)&&a.targetPlanVer>run.plans.length);
  if(pending.length){record({rev:'pending'},null,'planner',pending,true);items.unshift(items.pop());}
  return {type:'factory-records',title:instanceName(run),items};
}
function sendRoles(frame,run,plan){
  const payload=rolesForChat(run,plan);
  payload.grantEnabled=!runtime.readOnly&&!run.archivedAt&&!['superseded','done'].includes(run.state);
  const pending=payload.items.find(r=>r.threadId==='record:pending::planner');
  const bar=frame.parentElement?.querySelector('.chat-toolbar');
  if(bar){
    bar.querySelector('.pending-planner')?.remove();
    if(pending){
      const btn=action(bar,'待发布 · Planner',()=>frame.contentWindow.postMessage({type:'pending-planner'},location.origin));
      btn.className='pending-planner';
    }
  }
  frame.contentWindow?.postMessage(payload,location.origin);
}
function drawGraph(parent, run, plan, usage=false) {
  const scroller = add(parent,'div','','pipeline'+(usage?' usage-pipeline':''));
  if(!plan) {
    scroller.classList.add('pipeline-empty');
    scroller.setAttribute('role','img');
    scroller.setAttribute('aria-label','等待 Planner 发布任务图');
    return;
  }
  const board = add(scroller,'div','','board');
  const canvas = add(board,'canvas','');
  canvas.setAttribute('aria-hidden','true');
  const currentPlan=plan===run.plans.at(-1);
  const auditState=run.audit?.accepted && run.audit.planRev===plan.rev ? 'accepted' :
    currentPlan && ['awaiting_candidate','audit'].includes(run.state) ? run.state : 'blocked';
  const tasks = [...plan.tasks, { id:'audit', title:'最终 Audit', deps:plan.auditDeps, state:auditState }];
  const byId = new Map(tasks.map(task => [task.id,task]));
  const depth = new Map(), cards = new Map();
  function column(task) {
    if (!depth.has(task.id)) depth.set(task.id,task.deps.length ? 1 + Math.max(...task.deps.map(id=>column(byId.get(id)))) : 0);
    return depth.get(task.id);
  }
  const groups = Map.groupBy(tasks,column);
  const edges=stageEdges(tasks);
  // Place siblings with earlier destinations first to reduce crossings within a stage.
  const positions=new Map();
  for(const [level,items] of [...groups].sort(([a],[b])=>b-a)){
    const score=t=>{
      const targets=edges.filter(e=>e.from===t.id&&depth.get(e.to)===level+1);
      return targets.length?targets.reduce((sum,e)=>sum+positions.get(e.to),0)/targets.length:Infinity;
    };
    items.sort((a,b)=>score(a)-score(b));
    items.forEach((t,i)=>positions.set(t.id,i));
  }
  const jumps=edges.filter(e=>depth.get(e.to)>depth.get(e.from)+1);
  if(jumps.length)board.style.paddingBottom=(30+12*jumps.length)+'px';
  for (const [,items] of [...groups].sort(([a],[b])=>a-b)) {
    const lane = add(board,'section','','column');
    for (const task of items) {
      const shell=add(lane,'div','','node-shell');
      const card = action(shell,'',()=>showTask(task,run));
      card.className='node';
      add(card,'strong',(task.number?'T-'+task.number+' · ':'')+task.title);
      card.dataset.state=renderTaskStatus(card,task,currentPlan ? run : undefined);
      if (usage && task.id!=='audit') {
        const usageGrid=add(card,'div','','node-usage');
        const attempts=taskAttemptsForPlan(run,plan,task.attempts);
        const redos=task.redoes ?? 0;
        swarmUsage(usageGrid,attempts,'actor',run,{used:redos},undefined,false,plan);
        swarmUsage(usageGrid,attempts,'critic',run,undefined,undefined,false,plan);
      }
      if(task.id!=='audit' && hostedDesigners.has(run.designerThreadId)){
        const footer=add(shell,'div','','node-roles');
        for(const phase of ['actor','critic'])roleLink(footer,run,plan,task,phase,roleLabels[phase]+' ↗');
      }
      const issue=taskIntervention(task,currentPlan ? run : undefined);
      if(issue) {
        card.dataset.interventionId=issue.id;
        card.title=issueNext(issue);
      }
      else if(currentPlan && card.dataset.state==='pending' && run.replanHold) card.title=run.notice;
      if(task.deps.length)card.title=[card.title,'全部直接依赖 · '+task.deps.map(id=>byId.get(id)?.number?'T-'+byId.get(id).number:id).join('、')].filter(Boolean).join('\n');
      cards.set(task.id,card);
    }
  }
  requestAnimationFrame(()=>{
    const rect = board.getBoundingClientRect();
    const zoom=Number(board.style.zoom) || 1;
    const scale = window.devicePixelRatio || 1;
    const width=rect.width/zoom,height=rect.height/zoom;
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    // Attribute sizes keep layout independent of the scaled canvas buffer.
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(scale,scale);
    ctx.strokeStyle='#8988a9';
    ctx.lineWidth=1.5;
    for(const edge of edges){
      const id=edge.from,task=byId.get(edge.to);
      const source=cards.get(id).getBoundingClientRect(), target=cards.get(task.id).getBoundingClientRect();
      const x=(source.right-rect.left)/zoom, y=(source.top+source.height/2-rect.top)/zoom;
      const tx=(target.left-rect.left)/zoom, ty=(target.top+target.height/2-rect.top)/zoom;
      const mid=(x+tx)/2;
      ctx.beginPath();
      ctx.moveTo(x,y);
      const jump=jumps.indexOf(edge);
      if(jump<0)ctx.bezierCurveTo(mid,y,mid,ty,tx,ty);
      else {
        const track=height-16-12*jump;
        ctx.lineTo(x+12,y);ctx.lineTo(x+12,track);
        ctx.lineTo(tx-12,track);ctx.lineTo(tx-12,ty);ctx.lineTo(tx,ty);
      }
      ctx.moveTo(tx-6,ty-4);
      ctx.lineTo(tx,ty);
      ctx.lineTo(tx-6,ty+4);
      ctx.stroke();
    }
  });
  enableGraphNavigation(parent.querySelector('.dag-panel-head'),scroller,board,
    run.id+'/'+plan.rev+'/'+(usage?'usage':'progress'));
}

// Reduce only the drawing. All original dependencies remain authoritative.
export function stageEdges(tasks){
  const byId=new Map(tasks.map(t=>[t.id,t])),memo=new Map();
  function ancestors(id){
    if(!memo.has(id)){
      const all=new Set();memo.set(id,all);
      for(const dep of byId.get(id)?.deps??[]){
        all.add(dep);for(const parent of ancestors(dep))all.add(parent);
      }
    }
    return memo.get(id);
  }
  return tasks.flatMap(t=>t.deps.filter(id=>!t.deps.some(other=>other!==id&&ancestors(other).has(id)))
    .map(from=>({from,to:t.id})));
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

function issueHeading(issue){
  return issue.kind==='design'&&['maintenance','recheck'].includes(issue.progress)?'规划受阻':issue.title;
}
function issueNext(issue){
  if(issue.progress==='maintenance')return '维护者核对缺陷报告并修复，随后由 Designer 复验。';
  if(issue.progress==='recheck')return '由 Designer 核对修复结果后再恢复。';
  return issue.next;
}
const issueProgress={
  open:'尚未交接',sending:'通知已发起 · 送达待核对',delivered:'已通知 Designer · 阻塞仍在',
  maintenance:'已登记维护事项 · 等待修复',owner:'等待主创裁决',recheck:'已部署修复 · 等待复验',
  replied:'Designer 已回复 · 尚未执行',analyzed:'Designer 已分析 · 等待决策',responding:'你的回应已提交 · 回执待核对',
  responded:'你的回应已送达 · 等待处理',
};

function renderIndex(content) {
  const children=(projectFactories ?? []).flatMap(factory=>{
    const items=factory.runs.map(item=>({...item,designerThreadId:factory.designerThreadId,factory}));
    if(items.length) return items;
    return [{id:null,designerName:factory.label,factory,state:factory.online?'等待提交设计':'工厂离线'}];
  });
  const drafts=[...hostedDesigners.values()].filter(item=>item.draft);
  const groups = featureGroups([...runs,...children]);
  const overview = add(content,'section','','overview index-heading');
  add(overview,'h1','工厂实例');
  const outstanding=groups[0].items.flatMap(run=>(run.interventions ?? []).map(issue=>({run,issue})));
  if(outstanding.length) {
    const inbox=add(content,'section','','panel workbench-inbox');
    add(inbox,'h2','待你处理');
    for(const {run,issue} of outstanding) {
      const row=add(inbox,'article','','workbench-issue');
      row.dataset.severity=issue.severity;
      const copy=add(row,'div');
      if(run.designerThreadId) designerSessionTag(copy,run);
      else add(copy,'small',designerName(run),'muted');
      add(copy,'h3',issueHeading(issue));
      if(issue.progress && issue.progress!=='open') add(copy,'strong',issueProgress[issue.progress],'inbox-handoff-message');
      add(copy,'p',briefText(issueSummary(issue)));
      const link=add(row,'a','查看处理办法');
      link.href=runLink(run.id,run.factory?.path)+'#issue-'+issue.id;
    }
  }
  const panel = add(content,'section','','panel register');
  const tabs = add(panel,'div','','switcher list-tabs');
  groups.forEach((group,index)=>{
    const tab=action(tabs,group.title,()=>{listIndex=index; render();});
    add(tab,'span',String(group.items.length+(index===0?drafts.length:0)),'counter');
    tab.setAttribute('aria-pressed',String(index===listIndex));
  });
  const table = add(panel,'table','','registry');
  const labels = add(add(table,'thead',''),'tr','');
  for (const label of ['工厂实例','版本','状态']) add(labels,'th',label);
  const body = add(table,'tbody','');
  if(!listIndex)for(const draft of drafts){
    const row=add(body,'tr','');
    add(add(row,'td',''),'a',draft.draft,'designer-link').href='/?feature='+encodeURIComponent(draft.id);
    add(row,'td','—');
    add(row,'td','designing');
  }
  for (const item of groups[listIndex].items) {
    const row=add(body,'tr','');
    const cell=add(row,'td','');
    const link=add(cell,'a',instanceName(item),'designer-link');
    const runUrl=runLink(item.id,item.factory?.path);
    link.href=runUrl;
    const plan=item.plans?.at(-1);
    const version=item.version ?? (plan && coordinates(item,plan));
    const epoch=version?.epoch ?? (item.designRev==null?null:item.designRev-1);
    add(row,'td',epoch===null ? '—' :
      'epoch '+epoch+' / ver '+(version?.ver ?? '—')+' / rev '+(version?.rev ?? '—'),'registry-version');
    renderFeatureStatus(add(row,'td',''),item);
  }
  if (!groups[listIndex].items.length&&(listIndex||!drafts.length)) {
    const empty=add(panel,'div','','empty-board');
    const symbol=add(empty,'div','','empty-symbol');
    symbol.setAttribute('aria-hidden','true');
    for(let i=0;i<3;i++) add(symbol,'i','');
    add(empty,'h3',['暂无进行中的 Feature','暂无已完成的 Feature','暂无已归档的 Feature'][listIndex]);
    add(empty,'p',['提交设计后，可在这里跟踪任务和验收结果。','通过最终验收的 Feature 会列在这里。','已完成的 Feature 可以从详情页归档。'][listIndex]);
    if(listIndex===0) action(empty,'新建功能点',createFeature,true);
  }
}

function coordinates(run,plan) {
  return plan.version ?? {epoch:run.designRev-1,ver:run.plans.findIndex(item=>item.rev===plan.rev),rev:0};
}


function designerEpochs(run) {
  const byId=new Map(runs.map(item=>[item.id,item]));
  let root=run;
  while(root.previousId && byId.has(root.previousId)) root=byId.get(root.previousId);
  const family=[];
  for(let item=root;item;item=runs.find(candidate=>candidate.previousId===item.id)) family.push(item);
  return family;
}

function renderPlanPicker(header,run,plan,aggregate=false,documentNavigation=false) {
  const pickers=add(header,'div','','dag-versions');
  pickers.addEventListener('change',()=>{
    const url=new URL(location.href);
    url.searchParams.delete('record');
    if(viewedRev!=null)url.searchParams.set('plan',viewedRev);else url.searchParams.delete('plan');
    history.replaceState(null,'',url);
  });
  const control=(key,file)=>{
    if(!documentNavigation) return pickers;
    const group=add(pickers,'div','','document-level');
    const button=action(group,file,()=>{documentView=key;render();});
    button.setAttribute('aria-pressed',String(documentView===key));
    return group;
  };
  const epoch=add(control('design','设计 · design.md'),'select','');
  epoch.setAttribute('aria-label','设计版本 epoch');
  if(aggregate) add(epoch,'option','epoch all').value='all';
  for(const item of designerEpochs(run)) add(epoch,'option','epoch '+(item.designRev-1)).value=item.id;
  epoch.value=viewAll==='epoch'?'all':run.id;
  epoch.onchange=()=>{
    if(documentNavigation) documentView='design';
    if(epoch.value==='all') viewAll='epoch';
    else {
      selected=epoch.value;
      history.replaceState(null,'',runLink(selected)+(featurePane==='chat'?'&pane=chat':''));
      viewAll='';
      viewedRev=undefined;
    }
    render();
  };
  if(!plan || viewAll==='epoch') return;
  const version=add(control('plan','计划 · plan.md'),'select','');
  version.setAttribute('aria-label','计划版本 ver');
  if(aggregate) add(version,'option','ver all').value='all';
  const groups=Map.groupBy(run.plans,item=>coordinates(run,item).ver);
  for(const key of groups.keys()) add(version,'option','ver '+key).value=key;
  const {ver}=coordinates(run,plan);
  version.value=viewAll==='ver'?'all':ver;
  version.onchange=()=>{
    if(documentNavigation) documentView='plan';
    if(version.value==='all') viewAll='ver';
    else {viewAll='';viewedRev=groups.get(Number(version.value)).at(-1).rev;}
    render();
  };
  if(viewAll==='ver') return;
  const revision=add(control('orchestration','编排 · orchestration.md'),'select','');
  revision.setAttribute('aria-label','编排修订 rev');
  if(aggregate) add(revision,'option','rev all').value='all';
  for(const item of groups.get(ver)) add(revision,'option','rev '+coordinates(run,item).rev).value=item.rev;
  revision.value=viewAll==='rev'?'all':plan.rev;
  revision.onchange=()=>{
    if(documentNavigation) documentView='orchestration';
    if(revision.value==='all') viewAll='rev';
    else {viewAll='';viewedRev=Number(revision.value);}
    render();
  };
}

function renderGraphHeader(panel,run,plan,aggregate) {
  const header=add(panel,'div','','dag-panel-head');
  add(header,'h2','任务流水线').title='T-n 是跨编排修订保留的任务编号。执行顺序以依赖箭头为准。';
  if(!runtime.readOnly && (plan??undefined)===run.plans.at(-1)){
    const paused=run.operatorPause;
    const btn=action(header,paused?'▶ 继续':'Ⅱ 暂停',async()=>{
      btn.disabled=true;
      try{
        if(paused)await api('resume',{id:run.id,pauseId:paused.id});
        else await api('pause',{id:run.id,planRev:plan?.rev??0,note:'从任务流水线暂停，保留在途结果'});
        await refresh(true);
      }catch(e){showError(e);btn.disabled=false;}
    });
    btn.classList.add('dag-toggle');
    btn.disabled=!paused&&(!['planning','executing'].includes(run.state)||run.steering?.status==='pending');
    btn.title=paused?'解除暂停，其他阻塞仍需处理':btn.disabled?'当前没有可暂停的派工':'暂停新派工，在途请求继续完成';
  }
  if(!aggregate&&hostedDesigners.has(run.designerThreadId)){
    const waiting=run.plannerInFlight && plan===run.plans.at(-1);
    const group=add(header,'span','','planner-record');
    roleLink(group,run,waiting||!plan?{rev:'pending'}:plan,null,'planner','Planner ↗');
    const attempts=waiting||!plan?run.plannerAttempts.filter(a=>a.targetPlanVer>run.plans.length):plannerAttemptsForPlan(run,plan);
    add(group,'small',waiting?'编排中':attempts.at(-1)?.status==='finished'?'已发布':attempts.length?'待核对':'待编排');
  }
  renderPlanPicker(header,run,plan,aggregate);
}

let documentView='design';

function renderDocumentSections(parent,markdown,base) {
  const rendered=document.createElement('div');
  reportText(rendered,markdown,base);
  let section;
  for (const node of [...rendered.children]) {
    if (!section || node.matches('h1,h2')) section=add(parent,'section','','version-document-section rendered-markdown');
    section.append(node);
  }
}

function renderVersionDocuments(content,run,plan) {
  const panel=add(content,'section','','panel graph-panel version-documents');
  const header=add(panel,'div','','dag-panel-head');
  add(header,'h2','版本文档');
  renderPlanPicker(header,run,plan,false,true);
  const body=add(panel,'div','','version-document-body');
  const selectedDocument=plan ? documentView : 'design';
  const matchingPlan=selectedDocument==='design' ? run.plans[0] : selectedDocument==='plan' && plan
    ? run.plans.find(item=>coordinates(run,item).ver===coordinates(run,plan).ver) : plan;
  const summary=add(body,'section','','version-document-section version-change-summary');
  add(summary,'h3','本次变更与原因');
  const change=matchingPlan?.versionChanges?.[selectedDocument];
  if(change) reportText(summary,change);
  else add(summary,'p', !run.previousId && matchingPlan===run.plans[0] ? '首版。尚无 Planner 变更说明。' : '尚无 Planner 变更说明。','muted');
  if (selectedDocument==='design') {
    renderDocumentSections(body,run.design,factoryApi('artifact/'+run.id+'/design.md'));
    return;
  }
  if(!plan) {
    add(body,'p','Planner 发布 DAG 后，这里会显示该版本的计划和编排。','muted');
    return;
  }
  if(selectedDocument==='plan') {
    renderDocumentSections(body,plan.markdown,factoryApi('artifact/'+run.id+'/'+plan.rev+'/plan.md'));
    return;
  }
  const cards=add(body,'div','','orchestration-cards');
  const byId=new Map(plan.tasks.map(task=>[task.id,task]));
  for(const task of [...plan.tasks,{title:'最终验收',deps:plan.auditDeps}]) {
    const card=add(cards,'section','','version-document-section');
    const title=task.number ? 'T-'+task.number+' · '+task.title : task.title;
    add(card,'h3',title);
    if(task.id) {
      add(card,'p',({candidate:'候选提交',report:'报告',both:'候选提交和报告'})[task.output] ?? '报告','muted');
      action(card,'查看任务',()=>showTask(task,run));
    }
    add(card,'h4','依赖');
    if(task.deps?.length) {
      const list=add(card,'ul','');
      for(const id of task.deps) {
        const upstream=byId.get(id);
        add(list,'li',upstream ? (upstream.number?'T-'+upstream.number+' · ':'')+upstream.title : id);
      }
    } else add(card,'p','无');
  }
  const source=add(body,'details','','version-document-section');
  add(source,'summary','orchestration.md 原文');
  reportText(add(source,'div','','rendered-markdown'),plan.orchestration,factoryApi('artifact/'+run.id+'/'+plan.rev+'/orchestration.md'));
}

function revisionScope(run,plans) {
  return {...run,plans:plans.map(plan=>({...plan,tasks:plan.tasks.map(task=>({...task,attempts:taskAttemptsForPlan(run,plan,task.attempts)}))})),
    plannerAttempts:[...new Set(plans.flatMap(plan=>plannerAttemptsForPlan(run,plan)))]};
}

const replyDrafts=new Map();
function issueSummary(issue) {
  if(['audit','merge'].includes(issue?.kind) && /^[a-f0-9]{40,64}$/i.test(issue.reason)) {
    return (issue.kind==='audit'?'待验收候选':'待合入提交')+' · '+issue.reason.slice(0,12);
  }
  return issue?.reason || issue?.next;
}

function verificationBrief(review){
  if(review?.failure?.kind!=='verification_unavailable')return;
  const criterion=review.failure.criterion??'';
  if(/runtime[-_ ]readback/i.test(criterion)&&review.browser?.screenshot){
    return {problem:'已有浏览器截图，但缺少程序实际运行时导出的数据，Critic 无法确认结果。',
      next:'在原候选中调用导出接口，保存实际返回值，补齐评审要求的画面对照后再复评。'};
  }
  return {problem:'现有证据不足，Critic 无法判断交付是否达标。',next:'查看评审列出的缺项，补齐证据后复评原交付。'};
}
function inboxTicket(parent,title,status,reason,{severity,next,dispatch,issue,brief}={}) {
  const ticket=add(parent,'article','','inbox-ticket');
  ticket.dataset.severity=severity;
  if(issue) {
    ticket.dataset.interventionId=issue.id;
    ticket.id='issue-'+issue.id;
    ticket.tabIndex=-1;
    ticket.classList.toggle('inbox-target',globalThis.location.hash==='#'+ticket.id);
  }
  const header=add(ticket,'div','','inbox-ticket-head');
  add(header,'strong',({error:'阻塞',warning:'需要处理',info:'等待中',success:'已通过'})[severity],'inbox-severity');
  add(header,'span',({maintenance:'等待工厂修复',recheck:'等待 Designer 复验',owner:'等待主创裁决'})[issue?.progress]??status,'inbox-status');
  add(ticket,'h3',issue?issueHeading(issue):title);
  if (reason && ['audit','merge'].includes(issue?.kind) && reason===issue.reason) {
    add(ticket,'p',issueSummary(issue),'inbox-reason').title=reason;
  } else if(reason) add(add(ticket,'p','','inbox-reason'),'strong','问题').after(' '+(brief?.problem??briefText(reason)));
  if(dispatch?.fix && (!dispatch.disposition || dispatch.fix.at>=dispatch.disposition.at)){
    add(add(ticket,'p','','inbox-next'),'strong','工厂已修复 · 等待 Designer 复验').after(' · '+dispatch.fix.summary);
    next='';
  }else if(dispatch?.disposition){
    const d=dispatch.disposition;
    const label={report_defect:'Designer 已报修',investigate:'Designer 意见',escalate:'等待主创裁决',resolve:'已提交处理依据，等待核验'}[d.outcome];
    if(brief && d.outcome==='investigate'){
      add(add(ticket,'p','','inbox-next'),'strong','下一步').after(' '+brief.next);
    }else add(add(ticket,'p','','inbox-next'),'strong',label).after(' · '+briefText(d.note));
    if(d.evidence)add(add(ticket,'details',''),'summary','复现依据').after(document.createTextNode(d.evidence));
    if(d.outcome!=='escalate')next='';
  }
  if(next) add(add(ticket,'p','','inbox-next'),'strong','你可以做什么').after(' '+next);
  if(dispatch?.receipt?.advice) {
    const {analysis,suggestion}=dispatch.receipt.advice;
    add(add(ticket,'p'),'strong','Designer 分析').after(' '+briefText(analysis));
    add(add(ticket,'p'),'strong','建议').after(' '+briefText(suggestion));
  }

  if(issue?.recommendedMessage&&!['maintenance','recheck'].includes(issue.progress)) {
    const recommendation=add(ticket,'details','','inbox-recommendation');
    add(recommendation,'summary','推荐发给 Designer');
    const draft=add(recommendation,'textarea');
    if(dispatch?.response) replyDrafts.delete(issue.id);
    const saved=replyDrafts.get(issue.id);
    draft.value=dispatch?.response?.message ?? saved?.text ?? issue.recommendedMessage;
    draft.readOnly=Boolean(dispatch?.response);
    recommendation.open=Boolean(saved?.open);
    const remember=()=>{
      if(!draft.readOnly) replyDrafts.set(issue.id,{text:draft.value,open:recommendation.open});
    };
    draft.addEventListener('input',remember);
    recommendation.addEventListener('toggle',()=>{if(recommendation.isConnected) remember();});
    draft.rows=5;
    draft.setAttribute('aria-label','发给 Designer 的推荐消息');
    action(recommendation,'复制消息',async()=>{
      try { await navigator.clipboard.writeText(draft.value); feedback.textContent='已复制'; }
      catch { draft.select(); feedback.textContent='请复制选中的消息'; }
    });
    if(dispatch?.canSend && !dispatch.response) {
      const send=action(recommendation,'发送给 Designer',async()=>{
        if(!draft.value.trim()) return;
        send.disabled=true;
        try {
          await api('designer-delegate',{...dispatch.input,message:draft.value});
          await refresh(true);
        } catch(error) { feedback.textContent=error.message; send.disabled=false; }
      });
    }
    const feedback=add(recommendation,'span','','inbox-handoff-message');
    feedback.setAttribute('role','status');
  }
  if(dispatch) {
    const progress=issue?.progress;
    const message=add(ticket,'p',dispatch.disposition?'':progress && progress!=='open' ? issueProgress[progress] : '','inbox-handoff-message');
    message.setAttribute('role','status');
    if(!dispatch.receipt && !dispatch.response && !runtime.automaticHandoff) {
      const send=action(ticket,'交给 Designer',async()=>{
        send.disabled=true;
        message.textContent='已发起交接 · 回执待核对';
        try { await api('designer-delegate',dispatch.input); }
        catch(error) { message.textContent=error.message; }
        await refresh(true);
      });
    }
    if(dispatch.receipt?.error) detail(ticket,'查看通知错误',dispatch.receipt.error);
  }
  if(issue && selectedRun() && (reason||dispatch?.disposition))readLink(ticket,'阅读详情',selectedRun(),{read:'issue',issue:issue.id});
  return ticket;
}

function designerSessionTag(parent,run) {
  if(!run.designerThreadId) return;
  const link=add(parent,'a','','designer-session-tag');
  const desktopUrl='thread://'+run.designerThreadId+'?hostId=local';
  const hosted=hostedDesigners.get(run.designerThreadId);
  link.href=hosted ? runLink(run.id)+'&pane=chat' : desktopUrl;
  link.title=(hosted ? '在工作台打开 ' : '在 Codex 中打开 ')+designerName(run);
  add(link,'span',designerName(run));
  add(link,'code',run.designerThreadId);

}

const readCompletions=new Set();
function completionKey(run,task){
  const receipt=task.attempts?.findLast(a=>a.phase==='critic'&&a.accepted===true);
  return 'factory:read:'+JSON.stringify([factoryPrefix,run.id,task.id,receipt?.id??task.attempts?.at(-1)?.id??run.plans.at(-1).rev]);
}
function isRead(key){
  try{return readCompletions.has(key)||localStorage.getItem(key)==='1';}catch{return readCompletions.has(key);}
}
function renderInbox(inbox,run,handoff) {
  add(inbox,'h2','待你处理');
  designerSessionTag(inbox,run);
  const tickets=add(inbox,'div','','inbox-tickets');
  if(run.intakeError) inboxTicket(tickets,'代班申请不可用','会话读取异常',run.intakeError,{severity:'warning'});
  if(run.operatorPause) {
    const card=inboxTicket(tickets,'已暂停后续派工','主创暂停',run.operatorPause.note,
      {severity:'warning',next:'已发出的请求仍会记录结果。解除暂停不会跳过其他阻塞。'});

  }
  if(run.dutyProposal) {
    const proposal=run.dutyProposal;
    const card=inboxTicket(tickets,'代班 '+proposal.minutes/60+' 小时','等待主创确认',
      '可执行终验和合入。提高执行保护或修改设计目标需要另行授权。',{severity:'warning'});
    const approve=action(card,'确认代班',async()=>{
      approve.disabled=true;
      try {
        await api('confirm-duty',proposal);
        await refresh(true);
      } catch(error) { showError(error); }
      finally {approve.disabled=false;}
    });
  }
  const tasks=run.plans.at(-1)?.tasks ?? [];

  const accepted=tasks.filter(task=>task.id!=='audit' && task.state==='accepted'&&!isRead(completionKey(run,task)));
  if(accepted.length) {
    const reports=add(inbox,'section','','inbox-completions');
    add(reports,'h3','已通过，可抽查');
    for(const task of accepted) {
      const review=taskDeliveries(task).findLast(delivery=>delivery.review?.accepted);
      const card=inboxTicket(reports,taskTitle(task),'Critic 验收',undefined,{severity:'success'});
      const key=completionKey(run,task);
      action(card,'标为已读',()=>{
        readCompletions.add(key);
        try{localStorage.setItem(key,'1');}catch{}
        card.remove();
        if(!reports.querySelector('.inbox-ticket'))reports.remove();
      }).title='在此浏览器收起本次提醒，交付仍可从任务中查看';
      if(review)readTask(card,'查看交付',run,run.plans.at(-1),task,'delivery',review);else action(card,'查看任务',()=>showTask(task,run));
    }
  }
  const wakeDispatch=issue=>{
    if(!issue) return undefined;
    const receipt=run.designerInboxReceipts?.find(item=>item.key===issue.id);
    const available=runtime.designerSender && run.designerThreadId &&
      (!runtime.readOnly || run.designerThreadId===runtime.designerBridgePreview);
    const response=run.designerInboxReceipts?.findLast(item=>item.interventionId===issue.id && item.response);
    const disposition=run.standingDecisions?.findLast(d=>d.state==='applied' && d.action==='disposition' && d.interventionId===issue.id);
    const fix=run.maintenanceFixes?.findLast(f=>f.interventionId===issue.id);
    return receipt || response || available || disposition || fix ?
      {input:{id:run.id,interventionId:issue.id},receipt,response,disposition,fix,canSend:available && !runtime.readOnly} : undefined;
  };
  const makeTicket=(title,status,reason,severity,next,lifecycleKind)=>{
    const issue=run.interventions?.find(item=>item.lifecycle && item.kind===lifecycleKind);
    return inboxTicket(tickets,title,status,reason,{severity,next,dispatch:wakeDispatch(issue),issue});
  };

  const perform=async(path,extra={})=>{
    try { await api(path,{id:run.id,...extra}); await refresh(true); }
    catch(error) { showError(error); }
  };
  const blockers=run.interventions?.filter(issue=>!issue.lifecycle) ?? [];
  if(blockers.length && !handoff) {
    for(const issue of blockers) {
      const task=tasks.find(item=>item.id===issue.taskId);
      const status=[roleLabels[issue.role],({pause:'执行受阻',build:'构建环境受阻',transport:'等待请求重试',verification:'待补证',design:'等待裁决',capacity:'额度暂停'})[issue.kind]].filter(Boolean).join(' · ');
      const dispatch=wakeDispatch(issue);
      const review=task?.attempts.find(attempt=>attempt.id===issue.attemptId);
      const reviewRecovery=issue.role==='critic' && (issue.reviewRecovery ||
        ['http-output-truncated','http-output-cap-invalid-json'].includes(review?.diagnostic?.code));
      const next=reviewRecovery
        ? (issue.reviewRecovery ? '先核对上一次评审是否已经返回。确认重试时，继续评审原候选。' :
          '查看交付和失败回执，再请 Designer 安排 Critic 复评同一个候选。')
        : issue.kind==='design' ? '查看复盘和相关产物，再到 Designer 会话决定重排或修改设计。' : issue.next;
      const card=inboxTicket(tickets,issue.title,status,issue.reason,{severity:issue.severity,next,dispatch,issue,brief:verificationBrief(review)});
      const revision=review?.reviewedRevision ?? issue.reviewRecovery?.candidateRevision;
      if(reviewRecovery && revision) add(card,'p','受审候选 '+revision.slice(0,12),'muted');
      if(!dispatch && !runtime.readOnly && run.designerThreadId) add(card,'p','桌面消息连接未配置。','muted');
      if(task && issue.evidence) {
        const version=taskDeliveries(task).find(v=>v.actorAttemptId===issue.evidence.attemptId);
        if(issue.evidence.kind==='postmortem')readTask(card,'查看失败复盘',run,run.plans.at(-1),task,'postmortem');
        else if(version)readTask(card,'查看最新交付报告',run,run.plans.at(-1),task,'delivery',version);
      }
      if(task) action(card,issue.reviewRecovery?'检查并复评原候选':'查看任务',
        ()=>showTask(task,run,{resume:issue.kind==='pause' && (!reviewRecovery || Boolean(issue.reviewRecovery))}));
      if(!task && issue.kind==='pause' && !runtime.readOnly) action(card,'恢复运行',()=>perform('resume'));
      if(!runtime.readOnly && issue.kind==='capacity') action(card,'打开模型与调度',()=>$('settings').click());
      const linked=run.events.find((item,index)=>(item.id ?? 'legacy-'+index)===issue.eventId);
      if(linked && linked.message!==issue.reason && linked.message!=='暂停：'+issue.reason) {
        const log=add(card,'p','','inbox-related-event');
        const link=add(log,'a','查看触发事件','read-link');
        const origin=logOrigin(run,linked);
        link.href=runLink(run.id)+'&'+new URLSearchParams({read:'event',event:issue.eventId,...(origin.plan?{plan:origin.plan.rev}:{})});
      }
    }
    return;
  }
  if (handoff) {
    const reason=handoff.expired ? '执行窗口已结束。' :
      handoff.canSubmit ? '登记实际候选和复验证据后，交由 Critic 评审。' : '等待依赖通过与 Actor 方案就绪。';
    const card=makeTicket(taskTitle(handoff.task),'候选交接 · '+handoff.owner,reason,handoff.expired?'error':handoff.canSubmit?'warning':'info',
      handoff.expired?'确认是否重新授权执行。':handoff.canSubmit?'核对并登记实际候选。':'等待依赖与 Actor 方案就绪。',handoff.expired || handoff.canSubmit);
    action(card,'查看任务',()=>showTask(handoff.task,run));
    if(handoff.canSubmit) action(card,'登记候选交接',()=>showTaskHandoff(run,handoff));
    return;
  }
  if (run.state==='awaiting_candidate' || run.state==='audit') {
    const audit=run.state==='audit';
    const issue=taskIntervention({id:'audit'},run);
    if(!issue) return;
    const card=inboxTicket(tickets,issue.title,'等待验收',issue.reason,
      {severity:'error',next:issue.next,dispatch:wakeDispatch(issue),issue});
    action(card,audit ? '查看并记录终验' : '登记候选',()=>audit ? showAudit(run) : showCandidate(run),true);
    if(audit && run.delivery==='candidate' && !run.candidateExecution) action(card,'更新候选',()=>showCandidate(run));
    return;
  }
  if (['merge_queued','merge_blocked','merge_deferred','integration_conflict','awaiting_merge','closing'].includes(run.state)) {
    const draft=run.closeout?.target;
    const preparedForAutomaticMerge=run.state==='awaiting_merge' && run.audit?.mergeAuthorized;
    const card=makeTicket('本地合入',preparedForAutomaticMerge?'已授权合入':states[run.state],run.notice || (draft?.revision ? draft.branch+' ← '+draft.revision : ''),['merge_blocked','integration_conflict'].includes(run.state)?'error':run.state==='awaiting_merge'?'warning':'info',
      preparedForAutomaticMerge?'Controller 核对集成与回归后继续合入。':run.state==='awaiting_merge'?'核对最终 SHA，由主创确认合入。':run.state==='merge_queued'?'等待仓库合入队列。':'查看当前集成状态和本地验证结果。',({awaiting_merge:'merge',merge_blocked:'merge-blocked',closing:'closeout'})[run.state]);
    if(draft?.conflicts?.length) detail(card,'冲突文件',draft.conflicts.join('\n'));
    if(run.closeout?.repair?.report) detail(card,'集成修复报告',run.closeout.repair.report);
    if(draft?.checks?.length) detail(card,'本地回归结果',draft.checks.map(check=>check.name+' · '+check.exitCode).join('\n'));
    if(!preparedForAutomaticMerge && ['merge_blocked','merge_deferred','awaiting_merge'].includes(run.state)) action(card,'检查集成候选',()=>perform('prepare-merge'));
    if(!preparedForAutomaticMerge && ['awaiting_merge','closing'].includes(run.state)) action(card,run.state==='awaiting_merge'?'确认合入':'继续收尾',
      ()=>perform('confirm-merge',{planRev:run.audit.planRev,revision:draft?.revision}),true);
    if(['merge_queued','merge_blocked','awaiting_merge'].includes(run.state)) action(card,'退出合入队列',()=>perform('defer-merge'));
    return;
  }
  if(!tickets.children.length) add(tickets,'p','当前无需人工处理。','inbox-empty');
}

function openGrant(run){
  if(!run||runtime.readOnly||run.archivedAt||!run.designerThreadId||document.querySelector('.grant-dialog'))return;
  const box=add(document.body,'dialog','','grant-dialog');
  const form=add(box,'form');
  const top=add(form,'div','','grant-row');
  add(top,'h2','Designer 限时授权');
  const close=action(top,'关闭',()=>box.close());
  add(form,'strong',instanceName(run));
  const row=add(form,'div','','grant-row');
  function duration(unit,value){
    const label=add(row,'label'),field=add(label,'input');
    Object.assign(field,{type:'number',min:'0',step:'1',value:String(value),required:true});
    label.append(' '+unit);return field;
  }
  const hours=duration('小时',10),minutes=duration('分钟',0);
  const eta=add(form,'p','','muted');
  const total=()=>hours.valueAsNumber*60+minutes.valueAsNumber;
  const preview=()=>{
    const n=total(),end=new Date(Date.now()+n*60000);
    eta.textContent=Number.isSafeInteger(n)&&n>0&&Number.isFinite(end.getTime())?'预计截止 '+end.toLocaleString('zh-CN',{hour12:false})+' · 从确认时起算':'请填写至少 1 分钟的有效时长';
  };
  preview();row.oninput=preview;
  add(form,'p','Designer 平时就能查阅资料、登记缺陷，并按规则恢复任务。开始后会复查等待主创裁决的设计事项，新阻塞由工厂主动通知。');
  add(form,'h3','额外权限（可不选）');
  const scopes=[];
  for(const [key,label] of [['audit','终验与合入'],['design','修改设计目标和成功标准']]){
    const line=add(form,'label','','grant-choice'),check=add(line,'input');
    check.type='checkbox';check.value=key;line.append(' '+label);scopes.push(check);
  }
  add(form,'p','仅对当前设计生效，切换设计后失效。不勾选时仍可复查阻塞、按原设计重排任务。不会代你终验或修改设计。不会提高费用上限，也不会启动定时代班。','muted');
  const feedback=add(form,'p','','grant-error');
  const send=add(form,'button','确认授权','primary');send.type='submit';
  form.onsubmit=async e=>{
    e.preventDefault();
    const choices=scopes.filter(x=>x.checked).map(x=>x.value);
    if(!Number.isSafeInteger(total())||total()<1)return feedback.textContent='请填写有效时长。';
    if(selectedRun()?.id!==run.id||selectedRun()?.designerThreadId!==run.designerThreadId)return feedback.textContent='绑定已变化，请重新打开。';
    close.disabled=send.disabled=true;feedback.textContent='正在保存授权…';
    try{
      await api('designer-window',{id:run.id,threadId:run.designerThreadId,minutes:total(),scopes:choices});
      box.close();await refresh(true);
    }catch(err){feedback.textContent=err.message;close.disabled=send.disabled=false;}
  };
  box.oncancel=e=>{if(send.disabled)e.preventDefault();};
  box.onclose=()=>box.remove();box.showModal();hours.focus();hours.select();
}
function updateAuthority(){
  const slot=$('designer-authority'),run=selectedRun();
  if(!slot||!run)return;
  const grant=run.authorityWindow, now=Date.now();
  const valid=run.designerThreadId&&!run.archivedAt&&!['superseded','done'].includes(run.state);
  const active=valid&&grant&&grant.threadId===run.designerThreadId&&!grant.revokedAt&&Date.parse(grant.deadline)>now;
  const duty=run.designerDuty;
  const timed=(d)=>{
    const seconds=Math.ceil((Date.parse(d.deadline)-now)/1000);
    return '剩余 '+Math.floor(seconds/3600)+' 时 '+Math.floor(seconds%3600/60)+' 分 '+seconds%60+' 秒 · 至 '+new Date(d.deadline).toLocaleString('zh-CN',{hour12:false});
  };
  const labels={design:'设计与成功标准',audit:'终验与合入',featureLimits:'全局额度（指定范围）'};
  const text=active?(grant.scopes.length?'主创授权 · '+grant.scopes.map(k=>labels[k]??k).join('、'):'值守中 · 无额外权限')+' · '+timed(grant):
    '无主创授权'+(grant?.revokedAt?' · 已撤销':grant&&Date.parse(grant.deadline)<=now?' · 已到期':'');
  const dutyText=valid&&duty?.state==='active'&&Date.parse(duty.deadline)>now?' · 代班中 · '+timed(duty):'';
  const label=slot.querySelector('span');
  if(label.textContent!==text+dutyText)label.textContent=text+dutyText;
  slot.dataset.active=String(Boolean(active));
  const grantButton=slot.querySelector('.grant-open');
  if(grantButton)grantButton.hidden=Boolean(active)||!valid||runtime.readOnly;
  const old=slot.querySelector('button[data-grant]');
  if(!active||runtime.readOnly||old?.dataset.grant!==grant?.id)old?.remove();
  if(active&&!runtime.readOnly&&!slot.querySelector('button[data-grant]')){
    const revoke=action(slot,'撤销授权',async()=>{
      try{await api('designer-window',{id:run.id,threadId:grant.threadId,revocationId:grant.id});await refresh(true);}
      catch(error){showError(error);}
    });
    revoke.dataset.grant=grant.id;
  }
}
function render() {
  const content = $('content');
  const run = selectedRun();
  if(run && new URLSearchParams(location.search).has('read') && content.querySelector('.reading-page'))return;
  const draftId=new URLSearchParams(location.search).get('feature');
  if(!run&&draftId&&hostedDesigners.get(draftId)?.draft){
    if(content.querySelector('.hosted-frame')?.dataset.draft===draftId)return;
    content.replaceChildren();
    $('crumb').textContent=' / '+hostedDesigners.get(draftId).draft;
    const bar=add(content,'div','','actions');
    add(bar,'span','designing · 尚未派工','muted');
    action(bar,'提交设计',async()=>{
      const draft=await api('sessions/'+draftId);
      await showSubmission(undefined,draft);
    },true);
    const frame=add(content,'iframe','','hosted-frame');
    frame.title='Designer 会话';frame.dataset.draft=draftId;
    frame.src=chatLink(draftId)+'&embedded=1';
    return;
  }
  const existing=content.querySelector('.hosted-frame');
  if(featurePane==='chat' && run && existing?.dataset.run===run.id && existing.dataset.title===instanceName(run)){
    const plan=run.plans.find(p=>p.rev===viewedRev)??run.plans.at(-1);
    const toolbar=content.querySelector('.chat-toolbar');
    toolbar.querySelector('.dag-versions')?.remove();
    renderPlanPicker(toolbar,run,plan);
    updateAuthority();sendRoles(existing,run,plan);return;
  }
  content.replaceChildren();
  $('crumb').textContent=run ? ' / '+instanceName(run) : '';
  if (!run) return renderIndex(content);
  const readerQuery=new URLSearchParams(location.search);
  if(!readerQuery.has('read') && location.hash.startsWith('#run-event-')){
    readerQuery.set('read','event');readerQuery.set('event',location.hash.slice('#run-event-'.length));
    window.history.replaceState(null,'',location.pathname+'?'+readerQuery);
  }
  if(readerQuery.has('read'))return renderReader(content,run,readerQuery);
  const heading = add(content,'section','','overview');
  const hosted=hostedDesigners.get(run.designerThreadId);
  const titleRow=add(heading,'div','','instance-heading');
  add(titleRow,'h1',instanceName(run));
  if(!runtime.readOnly && run.state!=='superseded')action(titleRow,'改名',()=>{
    const dialog=$('rename-instance'),field=$('instance-title');
    field.value=run.instanceName??'';
    field.placeholder=designerName(run);
    dialog.querySelector('form').onsubmit=async event=>{
      event.preventDefault();
      try{await api('instance-name',{id:run.id,name:field.value});dialog.close();await refresh(true);}
      catch(e){dialog.querySelector('output').textContent=e.message;}
    };
    dialog.querySelector('output').textContent='';
    dialog.showModal();field.select();
  });
  if(run.instanceName && hosted)add(heading,'small','主 Designer · '+designerName(run),'muted');
  if(run.designerThreadId && !hosted) designerSessionTag(heading,run);
  else if(!run.designerThreadId && !runtime.readOnly) action(heading,'未关联会话',()=>showDesignerBinding(run)).classList.add('designer-session-empty');
  const headerPlan=run.plans.find(item=>item.rev===viewedRev) ?? run.plans.at(-1);
  const coordinate=headerPlan ? coordinates(run,headerPlan) : {epoch:run.designRev-1};
  const versionStatus=Object.entries(coordinate).map(([level,value])=>level+' '+value).join(' / ');
  const statusLine=add(heading,'p','','run-state');
  renderFeatureStatus(statusLine,run);
  add(statusLine,'small',' · '+versionStatus);
  if(run.operatorPause) add(statusLine,'small',run.operatorPause.designer?' · Designer 已暂停派工':' · 主创已暂停派工');
  if(run.designerThreadId){
    const slot=add(titleRow,'div','','authority-tag');
    slot.id='designer-authority';add(slot,'span','');
    slot.title='常驻维护权限与限时主创授权分开计算。';
    if(hosted&&!runtime.readOnly)action(slot,'限时授权',()=>openGrant(selectedRun())).className='grant-open';
    updateAuthority();
  }

  heading.classList.add('overview');
  const summary=summarizeUsage([run]);
  const meter=add(heading,'div','','budget');
  add(meter,'small','Token 合计');
  add(meter,'b',tokenNumber(summary.total.total));
  const codex=summary.providers.find(row=>row.provider==='codex');
  add(meter,'small','其中 Codex');
  add(meter,'span',tokenNumber(codex?.total));
  add(meter,'small','请求次数');
  add(meter,'span',run.calls);
  const fees=add(meter,'div','','budget-fees');
  const nativeUsd=summary.total.costs.USD?.max ?? 0;
  const nativeCny=summary.total.costs.CNY?.max ?? 0;
  const codexEquivalent=summary.total.subscriptionCosts.USD?.max;
  const payable=nativeUsd+nativeCny/usdCnyReference.rate;
  const known=Object.keys(summary.total.costs).length>0;
  const displayUnits=value=>Math.round(value*10_000);
  const displayPayable=displayUnits(payable);
  const displayCodex=displayUnits(codexEquivalent ?? 0);
  const dollars=units=>new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:4,maximumFractionDigits:4}).format(units/10_000);
  add(fees,'small','费用估算 · USD','budget-fees-label');
  add(fees,'span','API 牌价小计');
  add(fees,'b',known || codexEquivalent!=null ? dollars(displayPayable+displayCodex) : '—','budget-amount');
  if(codexEquivalent!=null) {
    add(fees,'span','扣除 Codex（订阅）');
    add(fees,'span',dollars(-displayCodex),'budget-amount');
  }
  add(fees,'strong','已估总成本','budget-total');
  const amount=add(fees,'b',known ? dollars(displayPayable) : '—','budget-amount budget-total');
  amount.title='高档牌价。旧 HTTP 请求缺用量时按输入字节和输出上限估算。人民币按 '+usdCnyReference.date+' ECB 参考汇率折算，1 USD ≈ '+usdCnyReference.rate.toFixed(4)+' CNY。';
  const tabs=add(content,'nav','','switcher feature-panes');
  for (const [key,label] of [['progress','任务进展'],...(hosted?[['chat','会话']]:[]),['documents','版本文档'],['usage','用量统计']]) {
    const tab=action(tabs,label,()=>{ featurePane=key;
      const url=new URL(location.href);
      url.searchParams.delete('record');
      if(key==='chat') url.searchParams.set('pane','chat');else url.searchParams.delete('pane');
      window.history.replaceState(null,'',url);
      if(key!=='usage') viewAll=''; render(); });
    tab.setAttribute('aria-pressed',String(featurePane===key));
  }
  if(featurePane==='chat' && hosted){
    const toolbar=add(content,'div','','dag-panel-head chat-toolbar');
    add(toolbar,'h2','执行会话');
    renderPlanPicker(toolbar,run,headerPlan);
    const frame=add(content,'iframe','','hosted-frame');
    frame.onload=()=>sendRoles(frame,run,run.plans.find(p=>p.rev===viewedRev)??run.plans.at(-1));
    frame.dataset.run=run.id;frame.dataset.title=instanceName(run);
    frame.title='Designer 会话';
    frame.src=chatLink(hosted.id)+'&embedded=1&record='+encodeURIComponent(new URL(location.href).searchParams.get('record')??'');
    return;
  }
  const usagePlan=headerPlan;
  if(featurePane==='documents') {
    renderVersionDocuments(content,run,usagePlan);
    return;
  }
  if(featurePane==='usage') {
    const panel=add(content,'section','','panel graph-panel usage-graph'+(viewAll?' usage-all':''));
    renderGraphHeader(panel,run,usagePlan,true);
    if(run.featureMeter){
      const meter=run.featureMeter;
      const bar=add(panel,'div','','feature-meter');
      for(const [key,label,format] of [['seconds','全部版本 · 墙钟',v=>(v/3600).toFixed(2)+' h'],['tokens','Token',tokenNumber],
          ['costMicros','额外费用',dollarsMicros],['concurrency','并发智能体',tokenNumber]]){
        const row=add(bar,'div','');
        const limit=meter.limits[key];
        add(row,'span',label+' '+format(meter[key])+(limit?' / '+format(limit):''));
        const held=key==='tokens'?meter.heldTokens:key==='costMicros'?meter.heldCost:0;
        if(held) add(row,'small','另有 '+format(held)+' 预留待核对','muted');
        const progress=add(row,'progress','');
        progress.max=limit||1;progress.value=limit?Math.min(meter[key],limit):0;
        progress.setAttribute('aria-label',label);
      }
    }
    if(viewAll) {
      const aggregate=add(panel,'div','','usage-aggregates');
      const scopes=viewAll==='epoch' ? designerEpochs(run) : viewAll==='ver' ? [run] :
        [revisionScope(run,run.plans.filter(item=>coordinates(run,item).ver===coordinates(run,usagePlan).ver))];
      renderUsageSummaries(aggregate,scopes);
      return;
    }
    const side=add(content,'aside','','inspector usage-inspector');
    if(!usagePlan) {
      drawGraph(panel,run,null,true);
      renderUsageSummaries(side,[run]);
      return;
    }
    drawGraph(panel,run,usagePlan,true);
    const scope=revisionScope(run,[usagePlan]);
    const summary=renderUsageSummaries(side,[scope],{run,plan:usagePlan});
    const ranking=add(content,'section','','panel usage-ranking');
    renderTaskRanking(ranking,summary.tasks);
    return;
  }
  const side=add(content,'aside','','inspector');
  const inbox=add(side,'section','','panel inbox');
  inbox.id='run-inbox';
  inbox.tabIndex=-1;
  const handoff=candidateHandoff(run,runtime);
  renderInbox(inbox,run,handoff);
  if (!runtime.readOnly && run.state==='done' && !runs.some(item=>item.previousId===run.id)) {
    action(heading,run.archivedAt?'取消归档':'归档',async()=>{
      try { await api('archive',{id:run.id,archived:!run.archivedAt}); await refresh(true); }
      catch(error) { showError(error); }
    });
  }

  const plan = run.plans.find(item=>item.rev===viewedRev) ?? run.plans.at(-1);
  {
    const panel = add(content,'section','','panel');
    panel.classList.add('graph-panel');
    renderGraphHeader(panel,run,plan,false);
    drawGraph(panel,run,plan);
  }
  const history=add(side,'section','','panel timeline-panel');
  add(history,'h2','运行日志');
  const log=add(history,'div','','timeline');
  if (!run.events.length) add(log,'p','暂无运行事件。','muted');
  for (const {index,item:event} of newestFirst(run.events,event=>event.at)) {
    const severity=event.severity ?? 'info';
    const ticket=add(log,'article','','event-ticket');
    ticket.dataset.severity=severity;
    ticket.id='run-event-'+(event.id ?? 'legacy-'+index);
    ticket.tabIndex=-1;
    const header=add(ticket,'div','','event-ticket-head');
    add(header,'strong',({error:'执行异常',warning:'需要留意',success:'进展',info:'运行记录'})[severity]);
    const {version,plan:source,task,role}=logOrigin(run,event);
    add(header,'span',version);
    if(task||event.taskId)add(header,'strong',task?.number?'T-'+task.number:event.taskId??task.id).title=task?.title??'';
    if(!roleLabels[role] || !(task||role==='planner') || !roleLink(header,run,source,task,role,roleLabels[role]))
      add(header,'span',roleLabels[role]??role);
    renderEventTime(header,event.at);
    const original=String(event.message??'');
    const prefix=(task?.id??event.taskId)+' · ';
    const message=((task||event.taskId) && original.startsWith(prefix)?original.slice(prefix.length):original).trim();
    const compact=message.replace(/\s+/g,' ');
    const brief=compact.startsWith('核验条件不足：') && compact.length>65
      ? '核验条件不足，Critic 未能完成验收。'
      : compact.split(/(?<=。|！|？)\s*/)[0] || compact;
    if(brief===message && message.length<=40){
      add(ticket,'p',message);
      continue;
    }
    add(ticket,'p',briefText(brief));
    readLink(ticket,'阅读日志',run,{read:'event',event:event.id??'legacy-'+index});

  }
}

function showDesignerBinding(run) {
  const panel=$('taskDetail');
  panel.replaceChildren();
  add(panel,'h2','绑定 Designer 会话');
  const form=add(panel,'form','');
  const thread=add(add(form,'label','Designer 会话 ID'),'input','');
  Object.assign(thread,{required:true,maxLength:36});
  const error=add(form,'p','','message');
  const submit=add(form,'button','绑定','primary');
  submit.type='submit';
  form.onsubmit=async event=>{
    event.preventDefault();
    submit.disabled=true;
    try {
      await api('designer-bind',{id:run.id,threadId:thread.value});
      $('detail').close();
      await refresh(true);
    } catch(failure) { modalError(error,failure); }
    finally { submit.disabled=false; }
  };
  $('detail').showModal();
}

function modalError(parent,error) { parent.textContent=error.message; }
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
  const original=add(form,'details','');
  add(original,'summary','原始设计 · design.md');
  reportText(original,run.design,factoryApi('artifact/'+run.id+'/design.md'));
  const findings={};
  const tasks=run.plans.at(-1).tasks;
  for(const criterion of (run.criteria?.length?run.criteria:[{text:'原设计与实际交付'}])){
    const section=add(form,'section','','version-document-section');
    add(section,'h3',[criterion.id,criterion.text].filter(Boolean).join(' · '));
    for(const t of tasks.filter(t=>!criterion.id||t.covers?.includes(criterion.id))){
      const summary=add(section,'details','');
      add(summary,'summary','T-'+t.number+' · '+t.title);
      add(summary,'p',t.proof??t.criteria);
      reportText(summary,t.report||'无报告');
      add(summary,'p',t.attempts.findLast(a=>a.phase==='critic')?.reason??'无评审结论');
      if(t.candidateArtifact) add(summary,'code',t.candidateArtifact.revision);
    }
    if(criterion.id) findings[criterion.id]=add(add(section,'label','该项通过依据'),'textarea','');
  }
  const label=add(form,'label','验收说明');
  const note=add(label,'textarea','');
  note.required=true;
  const message=add(form,'p','','message');
  for (const [accepted,label] of [[true,run.candidate && run.lifecycle ? '通过验收并合入' : '通过验收'],[false,'退回设计']]) {
    action(form,label,async()=>{
      try {
        await api('audit',{id:run.id,findings:Object.fromEntries(Object.entries(findings).map(([k,v])=>[k,v.value])),planRev:run.plans.at(-1).rev,accepted,note:note.value,revision:run.candidate?.revision,mergeAuthorized:accepted && Boolean(run.candidate && run.lifecycle)});
        $('detail').close();
        await refresh(true);
      } catch(error) { modalError(message,error); }
    },accepted);
  }
  $('detail').showModal();
}

let featureThread;
function createFeature(){
  if(!hostedSessions)return showSubmission();
  if(factoryPrefix)return location.assign('/?newFeature=1');
  const dialog=$('create-feature'),form=dialog.querySelector('form');
  form.reset();form.querySelector('output').textContent='';
  form.onsubmit=async event=>{
    event.preventDefault();
    const button=form.querySelector('[type=submit]');
    if(button.disabled)return;
    button.disabled=true;
    try{
      const draft=await api('sessions',{feature:true,title:form.elements.title.value.trim()});
      location.assign('/?feature='+encodeURIComponent(draft.threadId));
    }catch(error){form.querySelector('output').textContent=error.message;button.disabled=false;}
  };
  form.querySelector('[type=submit]').disabled=false;
  dialog.showModal();
  form.elements.title.focus();
}
async function showSubmission(run,draft) {
  featureThread=draft?.threadId;
  try { candidateEnabled=Boolean((await api('health')).candidateEnabled); } catch { candidateEnabled=false; }
  previousId=run?.id;
  $('deliveryField').hidden=!candidateEnabled && run?.delivery!=='candidate';
  $('delivery').disabled=Boolean(run);
  const unavailable=draft&&runtime.featureCandidates===false;
  const codeOption=$('delivery').querySelector('[value=candidate]');
  codeOption.disabled=!!unavailable;
  codeOption.textContent=unavailable?'代码候选（需独立工作区）':'代码候选与复验证据';
  $('featureNotice').hidden=!unavailable;
  $('delivery').value=run?.delivery ?? 'report';
  $('submitTitle').textContent=run?'提交新版设计':draft?'提交首版设计':'新建功能点';
  $('featureTitle').value=draft?.title??run?.title??''; $('featureTitle').readOnly=!!draft;
  $('submissionDesignerField').hidden=Boolean(run||draft);
  $('submissionDesignerId').required=!run&&!draft;
  $('submissionDesignerId').readOnly=Boolean(factoryPrefix) || Boolean(run);
  $('submissionDesignerId').value=run?.designerThreadId ?? factoryPrefix.split('/').at(-1);
  $('design').value=run?.design ?? draft?.messages.findLast(m=>m.status==='completed'&&m.source==='user'&&/^[-*] SC-[1-9]/m.test(m.answer))?.answer??'';
  $('design').placeholder='## 目标\n\n## 动机\n\n## 成功标准\n- SC-1 可核验的目标和通过条件\n\n## 范围与约束\n\n## 候选方案';
  $('designFile').value='';
  $('evidence').value=run?.evidence ?? '';
  $('submitError').textContent='';
  $('submission').showModal();
}

if (typeof document !== 'undefined') {
  if(!factoryPrefix) {
    void refreshProjectFactories();
    setInterval(()=>void refreshProjectFactories(),6500);
  }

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
        featureThread,title:$('featureTitle').value, designerThreadId:$('submissionDesignerId').value.trim() || undefined, design:$('design').value, evidence:$('evidence').value, mode:'live', previousId, delivery:$('delivery').value,
      });
      selected=result.id;
      if(featureThread){hostedDirectoryUntil=0;featurePane='progress';}
      history.replaceState(null,'',runLink(selected));
      viewedRev=undefined;
      $('submission').close();
      await refresh(true);
    } catch(error) { modalError($('submitError'),error); }
    finally { if (button) button.disabled=false; }
  };
}

const limitLabels={
  "httpTimeoutSeconds": "你没给角色设时间限制时，工厂最多等 DeepSeek、SiliconFlow 等模型多久。超过就停止等待，记一次超时。",
  "streamMiB": "模型一边生成一边发回内容时，工厂最多收多少数据。思考内容也占空间，超过就停止接收。",
  "dagReconcileSeconds": "即使没有收到变更通知，工厂也会隔这么久再核对一次工作进度。",
  "requestBodyCharacters": "浏览器向工厂提交的内容最多能有多少文字。特别大的请求会在处理前被拒绝。",
  "candidateSyntaxTimeoutSeconds": "工厂检查生成的代码能否解析时，最多等多久。超时会标记本次检查没有完成。",
  "helperRecords": "工厂最多同时保存多少条桌面或工厂子代理的任务记录。占满后，等现有记录被读取或清理才能接新的。",
  "helperRecordTtlSeconds": "子代理完成后，如果一直没有人领取结果，过多久清理这条记录。",
  "browserPackageMiB": "浏览器验证候选时，最多加载多大的登记文件包。太大的包会在打开浏览器前被拒绝。",
  "browserReplayTimeoutSeconds": "单独发起浏览器复验时，从打开浏览器到保存截图的总时限。任务执行中已有截止时间时，复验沿用该截止时间。",
  "codexOutputCharacters": "Codex 执行时会陆续发来回复和工具记录。工厂最多在内存里攒多少文字，超过就停止这次执行。",
  "codexErrorTailCharacters": "Codex 执行异常时，工厂保存错误文字的最后多少字符，方便你看最后发生了什么。",
  "modelDirectoryEntries": "刷新可选模型时，工厂最多读取多少个目录条目，避免一份异常的大目录拖住工厂。",
  "referenceExcerptBytes": "报告引用一段已登记的源码或文本时，单条引用最多带入多少内容。原文件仍可查看。",
  "projectEvidenceItems": "一个项目的预设证据清单最多能登记多少项。登记后，Planner 才能把它们交给指定任务。",
  "browserDiagnosticCharacters": "每条浏览器报错或调试信息最多保存多少文字。超出时，只在回执里缩短这条信息。",
  "browserScreenshotMiB": "单张验收截图最多能存多大。超过时会报错，工厂不会把缺失的截图算作验收证据。",
  "desktopSessionTtlSeconds": "Codex 会话通过可选工具借用其他模型时，多久无操作才清理会话记录。日常工厂派工不受影响。",
  "desktopSessions": "可选工具同时保留多少个 Codex 会话的调用记录。",
  "desktopHelperConcurrency": "通过可选工具借用其他模型时，最多同时运行几个子代理。已在工厂界面配置的角色并发规则适用于 DAG。",
  "regressionTimeoutSeconds": "合入前一项本地检查最多跑多久。超过会标为检查未通过。",
  "regressionOutputMiB": "合入检查脚本打印的信息最多保留多少。脚本一直输出时，这个上限保护内存。",
  "reportGitBufferMiB": "工厂从 Git 提交里读取报告证据时，单次最多读取多大的内容。",
  "designerWakeTimeoutSeconds": "阻塞事项立即登记为待核对。后台向 Codex 发通知时，超过这个时间就结束本次发送尝试。收到目标会话回执才显示已送达。",
  "designerWakePromptCharacters": "工厂发给 Designer 的一条通知最多能有多少文字。完整任务和证据可以在工作台查看。",
  "gitTimeoutSeconds": "工厂读取提交、验证版本或准备合入时，一条 Git 命令最多等多久。",
  "modelManagementTimeoutSeconds": "检查登录、刷新模型列表或测试连接时，每次最多等多久。",
  "browserDiagnosticSamples": "每种浏览器问题最多留多少条样本供查看。发生了多少次仍会完整计数。"
};

function limitUnit(key) {
  if(key.endsWith('Seconds')) return '秒';
  if(key.endsWith('MiB')) return 'MiB';
  if(key.endsWith('Bytes')) return '字节';
  if(key.endsWith('Characters')) return '字符';
  return '个';
}

function renderAdvancedLimits(parent) {
  const section=add(parent,'details','','execution-advanced');
  add(section,'summary','高级设置');
  const content=add(section,'div','','execution-advanced-content');
  const openGroups=new Set(['模型请求和响应']);
  const groups=[
    ['模型请求和响应',/^(httpTimeout|codex|prompt|stream|modelManagement|modelDirectory)/],
    ['派工、计划和历史',/^(delegate|helper|finalHandoff|plannerHistory|postMortem|previous|dag|taskFeedback|designEvidence|versionSummary|routingReason|reviewReason|steering|skill|selectedSkills|projectSkills)/],
    ['候选、构建和回归',/^(candidate|build|git|regression)/],
    ['浏览器和证据',/^(browser|reportGit|reference|projectEvidence|plannerEvidence|taskEvidence)/],
    ['可选的 Codex 会话工具',/^desktop/],
    ['工作台和 Designer',/.*/],
  ];
  section.ontoggle=async()=>{
    if(!section.open) return;
    section.ontoggle=null;
    try {
      draw(await api('execution-limits'));
    } catch {
      add(content,'p','当前实例没有提供高级设置。');
    }
  };
  function draw(settings,confirmation='') {
    content.replaceChildren();
    const controls=add(content,'div','','execution-advanced-actions');
    const message=add(controls,'p',confirmation);
    message.setAttribute('role','status');
    add(content,'p','清空一项再保存，会撤销手动修改。实例文件有配置就用配置值，否则用工厂默认值。');
    const inputs=[];
    for(const [name,pattern] of groups) {
      const fields=settings.fields.filter(field=>field.key!=='portalForwardTimeoutSeconds' &&
        (settings.desktopAgentToolsEnabled || !field.key.startsWith('desktop')) &&
        groups.find(([,match])=>match.test(field.key))?.[0]===name);
      if(!fields.length) continue;
      const group=add(content,'details','','limit-group');
      group.open=openGroups.has(name);
      add(group,'summary',name);
      group.ontoggle=()=>group.open ? openGroups.add(name) : openGroups.delete(name);
      const rows=usageTable(group,['参数变量名称','简介','取值']);
      for(const field of fields) {
        const row=add(rows,'tr','');
        add(row,'th',field.key);
        add(row,'td',limitLabels[field.key] ?? field.key);
        const cell=add(row,'td','');
        const unit=limitUnit(field.key);
        const fractional=field.key.endsWith('Seconds') || field.key.endsWith('MiB');
        const valueLine=add(cell,'label','','limit-value');
        const input=add(valueLine,'input','');
        Object.assign(input,{type:'number',min:fractional?0:1,step:fractional?'any':'1',
          value:field.value,disabled:!settings.editable});
        input.setAttribute('form','execution-limit-editor');
        input.setAttribute('aria-label',field.key);
        if(field.resetValue!==undefined) input.title='清空并保存后使用 '+String(field.resetValue)+' '+unit+'（'+
          (field.resetSource==='instance'?'实例配置':'工厂默认')+'）';
        add(valueLine,'span',unit,'limit-unit');
        inputs.push({field,input});
      }
    }
    if(!settings.editable) return;
    const save=action(controls,'保存高级设置',async()=>{
      const changes={};
      for(const {field,input} of inputs) {
        if(!input.reportValidity()) return;
        if(input.value==='') changes[field.key]=null;
        else if(Number(input.value)!==field.value) changes[field.key]=Number(input.value);
      }
      if(!Object.keys(changes).length) return;
      save.disabled=true;
      try {
        draw(await api('execution-limits',{revision:settings.revision,changes}),'已保存，后续操作使用新设置。');
        runtimeRequest=undefined;
        await refresh(true);
      } catch(error) {
        modalError(message,error);
        save.disabled=false;
      }
    },true);
  }
}

let savedVision,visualOptions=[];
function renderDispatch(policy) {
  const fields = $('dispatchFields');
  fields.replaceChildren();
  const protection=$('executionSettings');
  protection.replaceChildren();
  taskTokenBudget=policy.taskTokenBudget ?? 0;
  $('visualRoute').replaceChildren();
  savedVision=policy.visionModel??'inherit';
  visualOptions=policy.visualOptions??[];
  const visual=add($('visualRoute'),'div','','visual-route');
  const caption=add(visual,'label','视觉模型');
  const choice=add(caption,'select');choice.id='visionModel';
  if(policy.visionModel===undefined)add(choice,'option','沿用启动配置').value='inherit';
  add(choice,'option','关闭').value='';
  for(const {model,provider,available,effort,value} of policy.visualOptions??[]){
    add(choice,'option',providerName(provider)+' · '+model+(effort?' · '+effort:'')+(available?'':'（未连接）')).value=value??model;
  }
  if(!Array.from(choice.options).some(o=>o.value===savedVision))add(choice,'option',savedVision+'（目录不可用）').value=savedVision;
  choice.value=savedVision;
  choice.onchange=syncLadderActions;
  syncLadderActions();
  add(visual,'small','需要看图时，将登记的截图发给所选服务商。用量计入发起角色，通用模型梯度保持不变。');
  add(protection,'h3','执行保护');
  const protectionRows=usageTable(protection,['角色','时间限制','轮次限制','Token 限制','费用限制','返工限制','并发智能体上限']);
  const numeric=(parent,label,value,min,unit,step='1')=>{
    const line=add(parent,'label','','protection-input');
    const input=add(line,'input','');
    Object.assign(input,{type:'number',required:true,min,value,step});
    input.setAttribute('aria-label',label);
    if (unit) add(line,'span',unit);
    return input;
  };
  const all=add(protectionRows,'tr','');
  add(all,'th','整个功能（所有版本）');
  const limits=policy.feature??{};
  const hours=numeric(add(all,'td',''),'整个功能 时间限制',(limits.seconds??0)/3600,0,'小时','any');
  add(all,'td','—');
  const totalTokens=numeric(add(all,'td',''),'整个功能 Token 限制',(limits.tokens??0)/1e6,0,'百万个','any');
  const totalFee=numeric(add(all,'td',''),'整个功能 费用限制',(limits.costMicros??0)/1e6,0,'USD','any');
  add(all,'td','—');
  const totalAgents=numeric(add(all,'td',''),'整个功能 并发智能体上限',limits.concurrency??0,0,'个');
  add(protection,'p','整个功能从首次提交设计起计时，包含暂停和等待验收。换版本不会清零。费用只计额外 API 支出。此行填 0 关闭对应限制。','muted');
  let redoes,plannerRedoes;
  const roles = Object.entries(policy.roles).map(([phase, role]) => {
    const group = add(fields,'fieldset','');
    add(group,'legend',phase === 'actor' ? 'Actor' : phase === 'planner' ? 'Planner' : 'Critic');
    const ceiling=add(add(group,'label','最高允许档位'),'select','');
    const model=add(add(group,'label','默认模型'),'select','');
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
    const row=add(protectionRows,'tr','');
    const roleName=roleLabels[phase];
    add(row,'th',roleName+(phase==='planner'?'（每次编排）':'（每个节点）'));
    const minutes=numeric(add(row,'td',''),roleName+' 时间限制',(role.protection?.seconds ?? 0)/60,0,'分钟','any');
    const rounds=numeric(add(row,'td',''),roleName+' 轮次限制',role.protection?.rounds ?? 0,0,'轮（主对话）');
    const tokens=numeric(add(row,'td',''),roleName+' Token 限制',(role.protection?.tokens ?? 0)/1_000_000,0,'百万个','any');
    const fee=numeric(add(row,'td',''),roleName+' 费用限制',(role.protection?.costMicros ?? 0)/1e6,0,'USD','0.000001');
    const redoCell=add(row,'td','');
    if (phase==='planner') plannerRedoes=numeric(redoCell,'Planner 返工限制',policy.plannerRevisions ?? 1,0,'次（rev + ver）');
    if (phase==='actor') redoes=numeric(redoCell,'Actor 返工限制',policy.maxRedoes,0,'次（Critic 退回）');
    if (phase==='critic') redoCell.textContent='—';
    const limit=numeric(add(row,'td',''),roleName+' 并发智能体上限',role.maxCalls,1,'个');
    return [phase,()=>{
      const ticket=available.find(item=>item.id===model.value);
      return {provider:ticket.provider,model:ticket.model,effort:ticket.effort,ticket:ticket.id,ceiling:ceiling.value,maxCalls:Number(limit.value),
        protection:{seconds:Math.round(Number(minutes.value)*60),rounds:Number(rounds.value),tokens:Math.round(Number(tokens.value)*1_000_000),costMicros:Math.round(Number(fee.value)*1_000_000)}};
    }];
  });
  const notes=add(protection,'ol','','protection-notes');
  add(notes,'li','时间、轮次和 Token 按每次角色执行计。填 0 关闭。Token 含子代理与续答，收到用量后检查；达到限制后只保留一次 Actor 收尾机会。');
  add(notes,'li','费用按单次角色执行的额外 API 支出计，合并子代理和续答。派工前预留，按上报用量结算；未上报时保留预留金额。填 0 关闭。');
  add(notes,'li','Planner 返工按当前 epoch 已发布的新 rev 或 ver 计。Actor 返工按当前节点被 Critic 退回后的重做计。填 0 表示不返工。');
  add(notes,'li','同一运行内按角色限制同时运行的主代理和子代理。满员排队，执行结束或主代理等待子代理时释放名额。历史启动数仅用于统计。');
  renderAdvancedLimits(protection);
  $('dispatchForm').onsubmit=async event=>{
    event.preventDefault();
    const message=$('dispatchMessage');
    try {
      const saved=await api('dispatch',{

        roles:Object.fromEntries(roles.map(([phase,read])=>[phase,read()])),
        feature:{seconds:Math.round(hours.valueAsNumber*3600),tokens:Math.round(totalTokens.valueAsNumber*1e6),
          costMicros:Math.round(totalFee.valueAsNumber*1e6),concurrency:totalAgents.valueAsNumber},
        maxRedoes:Number(redoes.value),plannerRevisions:Number(plannerRedoes.value),
      });
      taskTokenBudget=saved.taskTokenBudget;
      message.textContent='已保存，'+saved.updatedRuns+' 个进行中的功能将按新配置继续派工。';
      await refresh(true);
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
  const dirty=JSON.stringify(ladderDraft)!==JSON.stringify(ticketOrder)||($('visionModel')&&$('visionModel').value!==savedVision);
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
    const selectedVision=$('visionModel')?.value;
    const ladderChanged=JSON.stringify(ladderDraft)!==JSON.stringify(ticketOrder);
    if(ladderChanged)ticketOrder=await api('ladder-save',{order:ladderDraft,previous:ticketOrder});
    if(selectedVision!==undefined&&selectedVision!==savedVision){
      try{await api('dispatch',{visionModel:selectedVision});}
      catch(e){throw Error((ladderChanged?'通用梯度已保存。':'')+'视觉模型未保存：'+e.message)}
      savedVision=selectedVision;
    }
    ladderDraft=[...ticketOrder];
    renderTickets();
    renderDispatch(await api('dispatch'));
    $('ladderStatus').textContent=ladderChanged?'梯度已保存，全局路由已按档位更新。':'视觉模型已保存，通用梯度未改变。';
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
    useVisual.hidden=!visualOptions.some(v=>v.provider===provider.value&&v.model===selectedModel?.model);
    submit.textContent='加入通用梯度';
    effort.disabled=effort.options.length<2;
    submit.disabled=checkingEffort || !effort.value;
  };
  const refreshDirectory=action(pool,'刷新模型',async()=>{
    const selected=provider.value;
    refreshDirectory.disabled=true;
    $('ladderStatus').textContent='正在刷新 '+providerName(selected)+' 的模型与价格…';
    try {
      const {pricing,...models}=await api('model-catalog-refresh',{provider:selected});
      catalog=models;
      const choice=$('visionModel');
      visualOptions=(await api('dispatch')).visualOptions??[];
      for(const v of visualOptions){
        const value=v.value??v.model;
        if(!Array.from(choice.options).some(o=>o.value===value))add(choice,'option',providerName(v.provider)+' · '+v.model+(v.effort?' · '+v.effort:'')).value=value;
      }
      if(pricing) applyPricing(pricing);
      renderPool();
      const count=catalog.tickets.filter(item=>item.provider===selected && item.discovered && !ticketOrder.includes(item.id)).length;
      const priceStatus=pricing?.providers?.[selected]?.source==='live' ? '官方价格已更新。' : '官方价格暂不可刷新，沿用已存价格。';
      $('ladderStatus').textContent=providerName(selected)+' 已刷新，另有 '+count+' 个可添加档位。'+priceStatus;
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
  const useVisual=action(pool,'设为视觉模型',()=>{
    if(!selectedModel)return;
    const level=catalog.tickets.find(t=>t.id===effort.value)?.effort;
    const chosen=visualOptions.find(v=>v.provider===provider.value&&v.model===selectedModel.model&&(!v.effort||v.effort===level));
    if(!chosen){$('ladderStatus').textContent='所选档位未声明看图能力。';return}
    $('visionModel').value=chosen.value??chosen.model;
    syncLadderActions();
    $('ladderStatus').textContent=savedVision===$('visionModel').value?'已是当前视觉模型。':'已选择视觉模型，点击「保存梯度」生效。';
  });
  const destinations=add(pool,'div','','ticket-moves');
  destinations.append(submit,useVisual);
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
  $('home').onclick=()=>{
    if(factoryPrefix || selected || location.search) location.assign('/');
  };
  for (const tab of $('settingsTabs').querySelectorAll('button')) {
    tab.onclick=()=>{
      for (const item of $('settingsTabs').querySelectorAll('button')) item.setAttribute('aria-pressed',String(item===tab));
      $('dispatchForm').hidden=tab.dataset.pane!=='routing';
      $('saveDispatch').hidden=$('dispatchForm').hidden;
      $('servicesPane').hidden=tab.dataset.pane!=='services';
      if (!$('servicesPane').hidden) void checkTickets();
    };
  }
  $('create').onclick=createFeature;
  $('probeAll').onclick=()=>checkTickets(true);
  $('addLadderTicket').onclick=openLadderPool;
  $('saveLadder').onclick=saveLadder;
  $('discardLadder').onclick=()=>{
    if($('visionModel'))$('visionModel').value=savedVision;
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
  setInterval(()=>{
    updateAuthority();
    for (const number of document.querySelectorAll('[data-wall-start]')) {
      const seconds=Math.max(0,(Date.now()-Date.parse(number.dataset.wallStart))/1000);
      const limit=Number(number.dataset.wallLimit);
      number.textContent=seconds.toFixed(1)+' 秒'+(limit?' / '+limit.toFixed(1)+' 秒':'');
      const bar=number.parentElement.querySelector('[data-wall-live]');
      if (bar) bar.value=Math.min(seconds,limit);
    }
  },1000);
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState==='visible') refreshFromServer();
  });
  function refreshSnapshotOnInterval() {
    setTimeout(()=>{
      refreshFromServer();
      refreshSnapshotOnInterval();
    },(runtime.executionLimits?.dagReconcileSeconds ?? reconciliationIntervalMs/1000)*1000);
  }
  void refresh().catch(showError).finally(refreshSnapshotOnInterval);
}
