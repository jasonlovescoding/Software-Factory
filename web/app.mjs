const $ = id => document.getElementById(id);
const states = {
  planning:'规划中', executing:'执行中', waiting:'等待恢复', needs_design:'待重新设计', audit:'待人工验收',
  done:'已完成', superseded:'已替换', ready:'就绪', blocked:'等待依赖', acting:'执行中',
  submitted:'待审查', reviewing:'审查中', accepted:'已通过', failed:'任务失败',
};
const names = { codex:'Codex CLI', deepseek:'DeepSeek 官方', siliconflow:'SiliconFlow', local:'本机 HTTP' };
let runs = [], connections = [], selected, previousId, viewedRev, fingerprint = '', requestVersion = 0;
const selectedRun = () => runs.find(item => item.id === selected);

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
  const data = await api('runs');
  if (request !== requestVersion) return;
  $('health').textContent = 'Controller 在线';
  const next = JSON.stringify(data);
  if (!force && next === fingerprint) return;
  fingerprint = next;
  runs = data;
  if (!selectedRun()) selected = runs[0]?.id;
  render();
}

function showTask(task, run) {
  const panel = $('taskDetail');
  panel.replaceChildren();
  add(panel,'h2',task.title);
  add(panel,'p',states[task.state] || task.state,'run-state');
  if (task.id === 'audit') {
    add(panel,'p','按原设计的成功标准核对报告及其证据。');
    if (run.audit) add(panel,'pre',run.audit.note);
  } else {
    detail(panel,'工单',task.instruction);
    detail(panel,'验收标准',task.criteria);
    if (task.report) detail(panel,'结果报告',task.report).open = true;
    if (task.postMortem) detail(panel,'post-mortem.md',task.postMortem).open = true;
    for (const attempt of task.attempts) {
      const log = [attempt.status, attempt.reason, attempt.error, attempt.usage && JSON.stringify(attempt.usage)].filter(Boolean).join('\n');
      detail(panel,attempt.phase + ' · ' + attempt.provider,log);
    }
  }
  $('detail').showModal();
}

function drawGraph(parent, run, plan) {
  const scroller = add(parent,'div','','pipeline');
  const board = add(scroller,'div','','board');
  const canvas = add(board,'canvas','');
  canvas.setAttribute('aria-hidden','true');
  const auditState = ['audit','done'].includes(run.state) && plan === run.plans.at(-1) ? run.state : 'blocked';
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
      add(card,'strong',task.title);
      const blocked = task.state === 'ready' && task.deps.some(id => byId.get(id).state !== 'accepted');
      add(card,'small',states[blocked ? 'blocked' : task.state]);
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
    ctx.strokeStyle='#6b94a3';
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

function render() {
  $('runs').replaceChildren();
  for (const run of runs) {
    const row = action($('runs'),run.title,()=>{ selected=run.id; viewedRev=undefined; render(); });
    row.className='run';
    row.setAttribute('aria-current',String(run.id===selected));
    add(row,'small','设计 rev '+run.designRev+' · '+states[run.state]);
  }
  const content = $('content');
  content.replaceChildren();
  const run = selectedRun();
  const heading = add(content,'section','','panel');
  if (!run) {
    add(heading,'h1','提交第一份设计');
    add(heading,'p','用固定响应试跑规划、任务审查和人工验收。');
    action(heading,'开始示例',()=>showSubmission(null,true),true);
    return;
  }
  add(heading,'h1',run.title);
  add(heading,'p',states[run.state]+' · 设计 rev '+run.designRev+' · '+(run.mode==='fixed'?'固定响应':'真实模型'),'run-state');
  add(heading,'small','已认领调用 '+run.calls+' / '+run.maxCalls);
  if (run.notice) add(heading,'p',run.notice,'notice');
  const controls = add(heading,'div','','toolbar');
  if (run.state!=='superseded') action(controls,'提交新版设计',()=>showSubmission(run));
  if (run.state==='waiting') action(controls,'恢复运行',async()=>{
    try { await api('resume',{id:run.id}); await refresh(true); } catch(error) { showError(error); }
  });
  if (run.state==='audit') {
    action(controls,'记录终验',()=>showAudit(run),true);
  }
  if (run.audit) detail(heading,'Audit 记录',run.audit.note);
  documentArtifact(heading,'design.md',run.design,run.id+'/design.md');
  if (run.plannerAttempts.length) detail(heading,'规划调用记录',run.plannerAttempts.map(attempt=>
    [attempt.provider,attempt.status,attempt.error,attempt.usage&&JSON.stringify(attempt.usage)].filter(Boolean).join(' · ')
  ).join('\n'));

  const plan = run.plans.find(item=>item.rev===viewedRev) ?? run.plans.at(-1);
  if (plan) {
    const panel = add(content,'section','','panel');
    add(panel,'h2','任务 DAG');
    const versions = add(panel,'div','','toolbar');
    const select = add(versions,'select','');
    select.setAttribute('aria-label','计划版本');
    for (const item of run.plans) add(select,'option','Plan rev '+item.rev).value=item.rev;
    select.value=plan.rev;
    select.onchange=()=>{ viewedRev=Number(select.value); render(); };
    drawGraph(panel,run,plan);
    documentArtifact(panel,'plan.md',plan.markdown,run.id+'/'+plan.rev+'/plan.md');
    documentArtifact(panel,'orchestration.md',plan.orchestration,run.id+'/'+plan.rev+'/orchestration.md');
  }
  const history = add(content,'section','','panel');
  add(history,'h2','运行事件');
  for (const event of run.events.slice().reverse()) {
    const line=add(history,'p',event.message);
    add(line,'small',' · '+new Date(event.at).toLocaleTimeString());
  }
}

function modalError(parent,error) { parent.textContent=error.message; }
function showAudit(run) {
  const panel=$('taskDetail');
  panel.replaceChildren();
  add(panel,'h2','最终 Audit');
  add(panel,'p','核对设计成功标准与候选产物后记录结果。');
  const form=add(panel,'form','');
  const label=add(form,'label','验收说明');
  const note=add(label,'textarea','');
  note.required=true;
  const message=add(form,'p','','message');
  for (const [accepted,label] of [[true,'通过验收'],[false,'退回设计']]) {
    action(form,label,async()=>{
      try {
        await api('audit',{id:run.id,planRev:run.plans.at(-1).rev,accepted,note:note.value});
        $('detail').close();
        await refresh(true);
      } catch(error) { modalError(message,error); }
    },accepted);
  }
  $('detail').showModal();
}

function showSubmission(run, example = false) {
  previousId=run?.id;
  $('submitTitle').textContent=run?'提交新版设计':'提交设计';
  $('featureTitle').value=run?.title ?? (example?'文档交付演练':'');
  $('design').value=run?.design ?? (example?
    '# 文档交付演练\n\n## 动机\n验证工厂的任务交接。\n\n## 目标\n提交一份含来源的报告。\n\n## 成功标准\n固定响应出现一次退回，最终报告可以复核。\n\n## 失败标准\n缺少来源或上游证据。':'');
  $('designFile').value='';
  $('evidence').value=run?.evidence ?? '';
  $('mode').value=run?.mode ?? 'fixed';
  $('maxCalls').value=run?.mode==='live'?run.maxCalls:10;
  for (const phase of ['planner','actor','critic']) {
    $(phase).replaceChildren();
    for (const [id,name] of Object.entries(names)) add($(phase),'option',name).value=id;
    $(phase).value=run?.routes[phase] ?? (phase==='actor'?'deepseek':'codex');
  }
  $('mode').onchange();
  $('submitError').textContent='';
  $('submission').showModal();
}
$('mode').onchange=()=>{ $('liveOptions').hidden=$('mode').value!=='live'; };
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
    const mode=$('mode').value;
    const result=await api('submit',{
      title:$('featureTitle').value, design:$('design').value, evidence:$('evidence').value, mode, previousId,
      maxCalls:mode==='live'?Number($('maxCalls').value):undefined,
      routes:Object.fromEntries(['planner','actor','critic'].map(phase=>[phase,$(phase).value])),
    });
    selected=result.id;
    viewedRev=undefined;
    $('submission').close();
    await refresh(true);
  } catch(error) { modalError($('submitError'),error); }
  finally { if (button) button.disabled=false; }
};

function renderSettings() {
  $('providers').replaceChildren();
  for (const provider of connections) {
    const group=add($('providers'),'section','','provider');
    add(group,'h3',names[provider.id]);
    add(group,'p',provider.configured?'已配置运行参数':'未配置','muted');
    const form=add(group,'form','');
    const model=add(add(form,'label','模型 ID'),'input','');
    model.value=provider.model;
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
        renderSettings();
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
$('create').onclick=()=>showSubmission();
$('settings').onclick=async()=>{
  try { connections=await api('connections'); renderSettings(); $('connections').showModal(); }
  catch(error) { showError(error); }
};
for (const button of document.querySelectorAll('[data-close]')) button.onclick=()=>$(button.dataset.close).close();
refresh().catch(showError);
setInterval(()=>refresh().catch(error=>{ $('health').textContent='连接中断'; showError(error); }),1600);
