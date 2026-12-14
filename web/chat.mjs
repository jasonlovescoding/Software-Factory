import {drawReportFigure,markImage} from './report-figure.mjs';
const $ = id => document.getElementById(id);
const statuses = {pending:'尚未派工',finished:'已完成',error:'执行异常',interrupted:'已中断',
  queued:'已排队', running:'正在回复', completed:'已完成',
  failed:'失败', uncertain:'结果待确认', idle:'可用', active:'可用', offline:'已断开 · 下次发送时重连',
};

if(window.self!==window.top) document.body.classList.add('embedded');
const initialThread = new URLSearchParams(location.search).get('thread');
let thread = initialThread, snapshot, detailRequest, listRequest, sending, renderKey, listKey;
let currentDraft = {};
const memoryDrafts = new Map();
const draftKey = id => 'factory.chat.draft.' + id;
const sessionUrl = id => '/chat.html?thread=' + encodeURIComponent(id);
const endpoint = id => '/api/sessions/' + encodeURIComponent(id);

function add(parent, tag, value, className) {
  const element = document.createElement(tag);
  if (value != null) element.textContent = value;
  if (className) element.className = className;
  parent.append(element);
  return element;
}

async function request(path, options = {}) {
  const response = await fetch(path, {cache:'no-store', ...options});
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(typeof result?.error === 'string' ? result.error : 'HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  return result;
}

function chatPicture(parent,path,label,marks){
  const url=new URL(path,location.href);
  if(url.origin!==location.origin||!/^\/(?:[^/]+\/)*api\/(?:browser-replay|document-image|evidence)\//.test(url.pathname))return false;
  const a=add(parent,'a',null,'chat-photo');
  a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';
  const img=add(a,'img');img.alt=label;img.loading='lazy';img.src=url.href;
  img.onerror=()=>a.replaceWith(document.createTextNode('图片不可用 · '+label));
  markImage(img,marks);
  add(a,'small',label);
  return true;
}
function inline(parent, value) {
  const pattern = /\x60([^\x60]+)\x60|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    if(match[5]&&match.index>0&&value[match.index-1]==='!'){
      const fragment=document.createDocumentFragment();
      try{if(chatPicture(fragment,match[5],match[4])){
        parent.append(value.slice(last,match.index-1),fragment);
        last=match.index+match[0].length;continue;
      }}catch{}
    }
    parent.append(value.slice(last, match.index));
    if (match[1]) add(parent, 'code', match[1]);
    else if (match[2]) add(parent, 'strong', match[2]);
    else if (match[3]) add(parent, 'em', match[3]);
    else {
      try {
        const url = new URL(match[5], location.href);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error();
        const link = add(parent, 'a', match[4]);
        link.href = url.href;
        if (url.origin !== location.origin) {
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
      } catch {
        parent.append(match[4]);
      }
    }
    last = match.index + match[0].length;
  }
  parent.append(value.slice(last));
}

function markdown(parent, value) {
  const body = add(parent, 'div', null, 'chat-content');
  let pre, group;
  const lines=String(value).split(/\r?\n/);
  for(let index=0;index<lines.length;index++){
    const line=lines[index];
    if(!pre&&/^\s*\x60{3}factory-figure\s*$/.test(line)){
      const end=lines.indexOf(String.fromCharCode(96).repeat(3),index+1);
      if(end>index&&drawReportFigure(body,lines.slice(index+1,end).join('\n'),add)){index=end;group=null;continue}
    }
    if (/^\s*\x60{3}/.test(line)) {
      pre = pre ? null : add(add(body, 'pre'), 'code');
      group = null;
    } else if (pre) {
      pre.append(line + '\n');
    } else if (!line.trim()) {
      group = null;
    } else {
      const match = /^(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/.exec(line);
      const prefix = match?.[0] ?? '';
      const kind = prefix.startsWith('#') ? 'h4'
        : /^[-*+]/.test(prefix) ? 'ul'
        : /^\d/.test(prefix) ? 'ol'
        : prefix.startsWith('>') ? 'blockquote' : 'p';
      if (kind === 'ul' || kind === 'ol') {
        if (group?.localName !== kind){group = add(body, kind);if(kind==='ol')group.start=parseInt(prefix,10);}
        inline(add(group, 'li'), line.slice(prefix.length));
      } else {
        group = null;
        inline(add(body, kind), line.slice(prefix.length));
      }
    }
  }
}

const statusLabel = value => statuses[value] ?? value ?? '';
const roleLabel = value => ({
  designer:'主 Designer', actor:'Actor', critic:'Critic', audit:'Audit',
  planner:'Planner', controller:'Controller',
})[String(value).toLowerCase()] ?? value ?? '';

function displayDate(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false,
  }).format(date);
}

function saveDraft(id, value) {
  memoryDrafts.set(id, value);
  try {
    localStorage.setItem(draftKey(id), JSON.stringify(value));
  } catch {}
}

function readDraft(id) {
  if (memoryDrafts.has(id)) return memoryDrafts.get(id);
  try {
    return JSON.parse(localStorage.getItem(draftKey(id))) ?? {};
  } catch {
    return {};
  }
}

function persistDraft() {
  if (!thread) return;
  const text = $('draft').value;
  const taskId = $('task').value;
  const pending = currentDraft.pending;
  currentDraft = {text, taskId, pending};
  saveDraft(thread, currentDraft);
  $('send').disabled = Boolean(sending) || !text.trim();
}

function postStatus(message, error = false) {
  $('send-status').textContent = message;
  $('send-status').dataset.error = String(error);
}

let records=[],instanceTitle='',recordTarget=new URLSearchParams(location.search).get('record');
const designerId=initialThread;
let grantEnabled=false;
function syncGrant(){
  const button=$('grant-designer');
  button.hidden=!grantEnabled||thread!==designerId||window===parent;
  if(button.hidden)return;
  const tag=parent.document.getElementById('designer-authority');
  const active=tag?.dataset.active==='true';
  button.textContent=active?'查看授权':'限时授权';
  button.onclick=()=>{
    if(active)tag.scrollIntoView({block:'center'});
    else tag?.querySelector('.grant-open:not([hidden])')?.click();
  };
}
setInterval(syncGrant,1000);
function showRecords(){
  const holder=$('role-records');
  const opened=new Set([...holder.querySelectorAll('details[open]')].map(n=>n.dataset.task));
  holder.replaceChildren();
  const groups=new Map();
  for(const r of records){
    if(r.threadId==='record:pending::planner')continue;
    let parent=holder;
    if(r.taskLabel){
      if(!groups.has(r.taskLabel)){
        const d=add(holder,'details');
        d.dataset.task=r.taskLabel;d.open=opened.has(r.taskLabel);
        const row=add(d,'summary');
        const parts=/^(T-\d+)\s*·\s*(.*)$/s.exec(r.taskLabel);
        if(parts)add(row,'span',parts[1],'record-number');
        add(row,'span',parts?.[2]??r.taskLabel);
        groups.set(r.taskLabel,d);
      }
      parent=groups.get(r.taskLabel);
      if(r.threadId===thread)parent.open=true;
    }
    const btn=add(parent,'button',r.taskLabel?roleLabel(r.role):r.title,'role-session');
    btn.type='button';
    btn.dataset.thread=r.threadId;
    btn.setAttribute('aria-current',r.threadId===thread?'page':'false');
    const count=r.messages.reduce((n,m)=>n+(m.helpers?.length??0),0);add(btn,'small',r.messages.length+' 条'+(count?' · 子代理 '+count:''));
    btn.onclick=()=>selectThread(r.threadId);
  }
}
window.addEventListener('message',event=>{
  if(window===parent||event.origin!==location.origin||event.source!==parent)return;
  if(event.data?.type==='pending-planner'&&records.some(r=>r.threadId==='record:pending::planner')){
    selectThread('record:pending::planner');return;
  }
  if(event.data?.type!=='factory-records')return;
  records=event.data.items;grantEnabled=event.data.grantEnabled;syncGrant();
  if(instanceTitle!==event.data.title){instanceTitle=event.data.title;listKey='';void loadList();}
  const requested=records.find(r=>r.threadId===recordTarget);
  const was=thread?.startsWith('record:');
  const replacement=records.find(r=>r.threadId===thread);
  recordTarget='';
  if(requested)selectThread(requested.threadId,{replace:true});
  else if(was&&!replacement)selectThread(records.find(r=>r.role==='planner'&&!r.threadId.includes('pending'))?.threadId??designerId,{replace:true});
  else if(replacement)renderThread(replacement);
  else if(snapshot?.role==='Designer')renderThread({...snapshot,title:instanceTitle});
  showRecords();
});
function selectThread(id, {replace = false, fromHistory = false} = {}) {
  if (!id || (id === thread && !fromHistory && snapshot)) return;
  if(window!==parent){
    const url=new URL(parent.location.href);
    if(id.startsWith('record:'))url.searchParams.set('record',id);else url.searchParams.delete('record');
    parent.history.replaceState(null,'',url);
  }
  if (!fromHistory&&window===parent) history[replace ? 'replaceState' : 'pushState'](null, '', sessionUrl(id));
  thread = id;
  snapshot = null;
  renderKey = null;
  detailRequest?.abort();
  detailRequest = null;
  $('compose').hidden = true;
  $('read-error').hidden = true;
  $('run-link').hidden = true;
  syncGrant();$('thread-title').textContent = '会话';
  $('thread-meta').textContent = '';
  $('messages').replaceChildren();
  $('empty').hidden = false;
  $('empty').textContent = '正在读取会话…';
  currentDraft = readDraft(id);
  $('draft').value = currentDraft.text ?? '';
  $('task').replaceChildren(new Option('无', ''));
  postStatus('Enter 发送 · Shift+Enter 换行');
  markCurrent();
  void loadDetail();
}

function markCurrent() {
  showRecords();
  for (const link of $('sessions').children) {
    if (link.dataset.thread === thread) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

let discussionRunId;
async function loadList() {
  if (listRequest) return;
  listRequest = true;
  try {
    const {sessions:all} = await request('/api/sessions');
    const base=thread?.startsWith('record:')?designerId:thread;
    const current=all.find(s=>s.threadId===base||s.boundThreadId===base);
    discussionRunId=current?.runId??current?.discussionRunId;
    const sessions=current?.designing?[current]:discussionRunId?all.filter(s=>s.runId===discussionRunId||s.discussionRunId===discussionRunId):all;
    sessions.sort((a,b)=>Number(b.role==='Designer')-Number(a.role==='Designer'));
    const direct=sessions.find(s=>s.runId && (s.threadId===thread || s.boundThreadId===thread));
    if(direct && window.self===window.top){
      location.replace('/?run='+encodeURIComponent(direct.runId)+'&pane=chat');
      return;
    }
    const alias = sessions.find(item => item.boundThreadId === thread && item.threadId !== thread);
    if (alias) selectThread(alias.threadId, {replace:true});
    const key = JSON.stringify(sessions);
    if (key !== listKey) {
      listKey = key;
      const fragment = document.createDocumentFragment();
      for (const item of sessions) {
        const link = add(fragment, 'a', null, 'chat-session');
        link.href = sessionUrl(item.threadId);
        link.dataset.thread = item.threadId;
        add(link, 'strong', (item.role==='Designer' && instanceTitle) || item.title || roleLabel(item.role) || '未命名会话');
        add(link, 'small', [roleLabel(item.role), item.model, statusLabel(item.status)].filter(Boolean).join(' · '));
        link.addEventListener('click', event => {
          if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          selectThread(item.threadId);
        });
      }
      $('sessions').replaceChildren(fragment);
      $('session-count').textContent = '';
      markCurrent();
    }
    $('sessions-hint').hidden = sessions.length > 0;
    if (!sessions.length) $('sessions-hint').textContent = '暂无已登记会话';
    if (!thread && sessions.length) selectThread(sessions[0].threadId, {replace:true});
    else if (!thread) $('empty').textContent = '会话登记后会在这里显示。';
  } catch (error) {
    $('sessions-hint').hidden = false;
    $('sessions-hint').textContent = '会话列表读取失败 · ' + error.message;
    if (!thread) $('empty').textContent = '连接恢复后将自动刷新。';
  } finally {
    listRequest = false;
  }
}

function renderMessage(message, tasks, role, scope) {
  const item = document.createElement('article');
  item.className = 'chat-message';
  item.dataset.source = message.source;
  item.dataset.status = message.status;
  const meta = add(item, 'div', null, 'chat-message-head');
  add(meta, 'strong', message.helperIndex?'子代理 '+message.helperIndex:message.source === 'user' ? '你' : message.source==='advice'?'讨论建议 · 无操作权限':'工厂');
  if(message.helperIndex&&message.model)add(meta,'small',[message.model,message.effort].filter(Boolean).join(' · '));
  if(message.createdAt)add(meta, 'span', displayDate(message.createdAt));
  if (message.taskId) add(meta, 'span', '@ ' + (tasks.get(message.taskId) ?? message.taskId), 'chat-task-label');
  add(meta, 'span', statusLabel(message.status), 'chat-message-state');
  if (message.text) {
    const plain = message.text.trim().replace(/\s+/g, ' ');
    if ((message.source === 'record'||message.source === 'factory') && plain.length > 145) {
      const details = add(item, 'details');
      add(details, 'summary', plain.slice(0, 94) + '…');
      markdown(details, message.text);
    } else markdown(item, message.text);
  }
  if(message.pictures?.length){
    const gallery=add(item,'div',null,'chat-photos');
    for(const pic of message.pictures)chatPicture(gallery,pic.url,pic.label,pic.marks);
  }
  if(message.helpers?.length){
    const swarm=add(item,'details',null,'swarm');
    const active=message.helpers.filter(h=>h.status==='running').length;
    const errors=message.helpers.filter(h=>['error','denied'].includes(h.status)).length;
    add(swarm,'summary',['子代理 '+message.helpers.length+' 个',active&&active+' 个运行中',errors&&errors+' 个异常'].filter(Boolean).join(' · '));
    for(const h of message.helpers)swarm.append(renderMessage(h,tasks,'子代理',null));
  }
  if (message.answer) {
    const answer = add(item, 'section', null, 'chat-answer');
    add(answer, 'h3', message.source==='factory' && !message.action ? 'Designer 建议 · 未执行操作' : message.helperIndex?'回传结果':roleLabel(role) || '回复');
    if(message.model&&!message.helperIndex)add(answer,'small',[message.model,message.effort].filter(Boolean).join(' · '),'muted');
    if(message.upgrade)add(answer,'small','本次从 '+message.upgrade.model+' · '+message.upgrade.effort+' 提档 · '+message.upgrade.reason,'muted');
    const counts=[message.upgrade?.usage,message.usage].map(u=>u?.totalTokens).filter(Number.isFinite);
    if(counts.length)add(answer,'small',counts.join(' + ')+' Token'+(message.upgrade&&counts.length<2?'（仅一轮有记录）':''),'muted');
    if(message.source==='record' && message.answer.length>500){
      const body=add(answer,'details');
      add(body,'summary',message.answer.replace(/\s+/g,' ').slice(0,115)+'…');
      markdown(body,message.answer);
    }else markdown(answer, message.answer);
    if(role==='讨论' && scope && message.status==='completed'){
      const origin=thread;
      const send=add(answer,'button','向主 Designer 提交建议');
      send.type='button';
      if(message.adviceStatus){
        send.disabled=true;
        send.textContent='主 Designer · '+statusLabel(message.adviceStatus);
      }
      send.onclick=async()=>{
        send.disabled=true;
        try{
          const result=await request(endpoint(origin),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({advise:message.id})});
          send.textContent='主 Designer · '+statusLabel(result.status);
        }catch(e){send.textContent=e.message;send.disabled=false;}
      };
    }
  }
  if(message.action) add(item,'p',message.action,'chat-action');
  if (message.error) {
    const error = typeof message.error === 'string' ? message.error : message.error.message || '请查看运行回执。';
    add(item, 'p', error, 'chat-message-error');
  }
  return item;
}

let changingModel=false;
$('session-ceiling').onchange=$('session-model').onchange=async e=>{
  const select=e.target, id=thread;
  const ceiling=select.id==='session-ceiling'?select.value:'';
  changingModel=$('session-model').disabled=$('session-ceiling').disabled=true;
  try {
    const saved=await request(endpoint(id),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({modelTicket:$('session-model').value,ceilingTicket:ceiling})});
    if(thread===id)postStatus((ceiling?'允许按问题提档，默认使用 ':'已固定为 ')+saved.model+' · '+saved.effort+'，已发送的消息不变');
  }catch(error){if(thread===id)postStatus(error.message);}
  finally{changingModel=$('session-model').disabled=$('session-ceiling').disabled=false;renderKey='';void loadDetail();}
};
function renderThread(data) {
  if(data.role==='Designer'&&instanceTitle)data={...data,title:instanceTitle};
  const pick=$('session-model');
  if(!changingModel && document.activeElement!==pick && document.activeElement!==$('session-ceiling')){
    const choices=data.choices??[];
    $('model-control').hidden=!choices.length;
    if(pick.dataset.options!==JSON.stringify(choices)){
      pick.replaceChildren(...choices.map(t=>new Option(t.model+' · '+t.effort,t.id)));
      pick.dataset.options=JSON.stringify(choices);
    }
    pick.value=choices.find(t=>t.model===data.model&&t.effort===data.effort)?.id??'';
    const cap=$('session-ceiling');
    const order=data.sessionOrder??[];
    const allowed=order.slice(0,Math.max(0,order.indexOf(pick.value))).map(id=>choices.find(t=>t.id===id)).filter(Boolean);
    cap.replaceChildren(new Option('固定使用默认模型',''),...allowed.map(t=>new Option(t.model+' · '+t.effort,t.id)));
    cap.value=allowed.find(t=>t.id===data.ceiling&&t.model===data.ceilingModel&&t.effort===data.ceilingEffort)?.id??'';
    cap.disabled=!allowed.length;
    pick.title='手动切换后固定使用该模型，可重新选择最高档位开启自主提档';
  }
  const key = JSON.stringify(data);
  if (renderKey === key) return;
  renderKey = key;
  const viewer = $('transcript');
  const follow = !snapshot || viewer.scrollHeight - viewer.scrollTop - viewer.clientHeight < 90;
  const scroll = viewer.scrollTop;
  const tasks = data.tasks ?? [];
  const messages = data.messages ?? [];
  const tasksById = new Map(tasks.map(item => [item.id, item.title || item.id]));
  $('thread-title').textContent = data.title || roleLabel(data.role) || '会话';
  document.title = $('thread-title').textContent + ' · Software Factory';
  $('thread-meta').textContent = [roleLabel(data.role), data.model, statusLabel(data.status)].filter(Boolean).join(' · ');
  $('run-link').hidden = !data.runId;
  if (data.runId) $('run-link').href = '/?run=' + encodeURIComponent(data.runId);
  const selectedTask = currentDraft.taskId ?? '';
  const taskKey = JSON.stringify(tasks);
  if (!snapshot || taskKey !== JSON.stringify(snapshot.tasks ?? [])) {
    $('task').replaceChildren(new Option('无', ''), ...tasks.map(item =>
      new Option([item.title || item.id, item.state].filter(Boolean).join(' · '), item.id)));
    if (selectedTask && !tasksById.has(selectedTask)) $('task').add(new Option('已不在当前计划 · ' + selectedTask, selectedTask));
    $('task').value = selectedTask;
  }
  const cached = new Map(Array.from($('messages').children, node => [node.dataset.messageId, node]));
  let position = $('messages').firstChild;
  for (const message of messages) {
    const previous = cached.get(message.id);
    const previousKey = JSON.stringify([message, tasksById.get(message.taskId), data.role]);
    const node = previous?._snapshot === previousKey ? previous : renderMessage(message, tasksById, data.role,data.discussionRunId);
    cached.delete(message.id);
    if (node !== previous) {
      node.dataset.messageId = message.id;
      node._snapshot = previousKey;
    }
    if (previous && node !== previous) {
      if (position === previous) position = node;
      previous.replaceWith(node);
    }
    if (node !== position) $('messages').insertBefore(node, position);
    position = node.nextSibling;
  }
  for (const node of cached.values()) node.remove();
  snapshot = data;
  const pending = currentDraft.pending;
  if (pending && messages.some(message => message.id === pending.id)) finishSend(data.threadId, pending);
  $('empty').hidden = messages.length > 0;
  $('empty').textContent = data.readOnly?'此版本尚无该角色的执行记录。':'这场会话还没有消息。';
  $('compose').hidden = !!data.readOnly;
  $('new-discussion').hidden=!!data.designing;
  $('task').parentElement.querySelector('label[for=task]').hidden=$('task').hidden=!!data.designing;
  $('session-scope').textContent=data.designing?'先讨论目标和成功标准。请 Designer 写好 design.md 后，点击「提交设计」开始规划。':data.readOnly?'只读 · 根据实际派工与回执展示，未保存的原始对话无法还原。':'可讨论和查阅任务。自动处置会单独标明执行结果。';
  $('send').disabled = Boolean(sending) || !$('draft').value.trim();
  viewer.scrollTop = follow ? viewer.scrollHeight : scroll;
}

async function loadDetail() {
  if (!thread || detailRequest) return;
  const id = thread;
  const controller = new AbortController();
  detailRequest = controller;
  try {
    const data = id.startsWith('record:')?records.find(r=>r.threadId===id):await request(endpoint(id), {signal:controller.signal});
    if(!data)return;
    if (controller.signal.aborted || thread !== id) return;
    $('read-error').hidden = true;
    renderThread(data);
  } catch (error) {
    if (controller.signal.aborted || thread !== id) return;
    $('read-error').hidden = false;
    $('read-error').textContent = '会话读取失败 · ' + error.message;
    if (!snapshot) $('empty').textContent = '请切换会话，或等待自动重试。';
  } finally {
    if (detailRequest === controller) detailRequest = null;
  }
}

function finishSend(id, payload) {
  const value = thread === id ? currentDraft : readDraft(id);
  const matches = value.text?.trim() === payload.text && (value.taskId || undefined) === payload.taskId;
  const next = matches ? {} : {...value, pending:undefined};
  saveDraft(id, next);
  if (thread !== id) return;
  currentDraft = next;
  $('draft').value = next.text ?? '';
  $('task').value = next.taskId ?? '';
  postStatus('消息已登记 · Enter 发送 · Shift+Enter 换行');
}

async function send(event) {
  event.preventDefault();
  if (!thread || !snapshot || snapshot.readOnly || sending || !$('draft').value.trim()) return;
  const id = thread;
  const text = $('draft').value.trim();
  const taskId = $('task').value || undefined;
  const pending = currentDraft.pending;
  if (pending && (pending.text !== text || pending.taskId !== taskId)) {
    postStatus('上一条消息送达待确认。恢复原消息和任务引用后重试，或等待会话更新。', true);
    return;
  }
  const payload = pending ?? {id:crypto.randomUUID(), text, taskId};
  currentDraft.pending = payload;
  saveDraft(id, currentDraft);
  sending = id;
  $('send').disabled = true;
  postStatus('正在登记消息…');
  try {
    await request(endpoint(id), {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload),
    });
    finishSend(id, payload);
  } catch (error) {
    const value = thread === id ? currentDraft : readDraft(id);
    if (error.status >= 400 && error.status < 500 && value.pending?.id === payload.id) {
      const next = {...value, pending:undefined};
      saveDraft(id, next);
      if (thread === id) {
        currentDraft = next;
        postStatus('发送失败 · ' + error.message, true);
      }
    } else if (thread === id && currentDraft.pending?.id === payload.id) {
      postStatus('发送待确认 · ' + error.message + ' · 重试将沿用原消息 ID。', true);
    }
  } finally {
    sending = null;
    $('send').disabled = !$('draft').value.trim();
    void loadDetail();
  }
}

$('compose').addEventListener('submit', send);
$('new-discussion').addEventListener('click', () => {
  $('discussion-error').hidden = true;
  $('create-discussion').showModal();
  $('discussion-title').focus();
});
$('cancel-discussion').addEventListener('click', () => $('create-discussion').close());
$('create-discussion-form').addEventListener('submit', async event => {
  event.preventDefault();
  const input = $('discussion-title');
  const title = input.value.trim();
  if (!title || $('submit-discussion').disabled) return;
  $('submit-discussion').disabled = true;
  $('discussion-error').hidden = true;
  try {
    const created = await request('/api/sessions', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({title,discussionRunId}),
    });
    if (!created?.threadId) throw new Error('服务未返回会话 ID');
    input.value = '';
    $('create-discussion').close();
    selectThread(created.threadId);
    void loadList();
  } catch (error) {
    $('discussion-error').hidden = false;
    $('discussion-error').textContent = '创建失败 · ' + error.message;
  } finally {
    $('submit-discussion').disabled = false;
  }
});
$('task').addEventListener('change', persistDraft);
$('draft').addEventListener('input', persistDraft);
let composing = false;
$('draft').addEventListener('compositionstart', () => { composing = true; });
$('draft').addEventListener('compositionend', () => { composing = false; });
$('draft').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || composing || event.keyCode === 229) return;
  event.preventDefault();
  if (!$('send').disabled) $('compose').requestSubmit();
});
addEventListener('popstate', () => {
  const id = new URLSearchParams(location.search).get('thread');
  if (id) selectThread(id, {fromHistory:true});
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void loadList();
    void loadDetail();
  }
});

if (initialThread) selectThread(initialThread, {fromHistory:true});
void loadList();
setInterval(() => {
  if (!document.hidden) void loadDetail();
}, 1050);
setInterval(() => {
  if (!document.hidden) void loadList();
}, 6500);
