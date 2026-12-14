import {dagCoordinates} from './dag-versions.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {closeSync,mkdirSync,openSync,readFileSync,readSync,renameSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const windowMs=10*60_000;
const hourMinutes=text=>{
  const match=/^代班\s*([1-9]|1\d|2[0-4])\s*小时[。！!]?$/u.exec(text);
  return match && Number(match[1])*60;
};
const digest=value=>createHash('sha256').update(value).digest('hex');

function readSource(file) {
  const fd=openSync(file,'r');
  try {
    const header=Buffer.alloc(64*1024);
    const used=readSync(fd,header,0,header.length,0);
    const first=header.subarray(0,used).toString().split('\n',1)[0];
    const size=statSync(file).size;
    const length=Math.min(size,1024*1024);
    const start=size-length;
    const tail=Buffer.alloc(length);
    const tailUsed=readSync(fd,tail,0,length,start);
    const lines=tail.subarray(0,tailUsed).toString().split('\n');
    if(start) lines.shift();
    return {header:JSON.parse(first),lines};
  } finally {closeSync(fd);}
}

function read(file,threadId,accept,excludedTurns,now) {
  const {header,lines}=readSource(file);
  const meta=header.payload;
  if(header.type!=='session_meta' || meta?.id!==threadId || meta.originator!=='Codex Desktop' ||
     !meta.account_scoped || !meta.creator_account_id || !meta.creator_user_id) return null;
  // Desktop can label injected prompts as user input. Exclude the entire
  // factory turn, including subsequent plain-text fragments in that turn.
  const automated=new Set(excludedTurns);
  const messages=[];
  for(const line of lines) {
    let entry;
    try {entry=JSON.parse(line);} catch {continue;}
    const {payload:p}=entry;
    if(entry.type!=='response_item' || p?.type!=='message' || p.role!=='user') continue;
    const turn=p.internal_chat_message_metadata_passthrough?.turn_id;
    if(p.content?.some(item=>item.text?.startsWith('[software-factory-wake:'))) {
      if(turn) automated.add(turn);
      continue;
    }
    messages.push(entry);
  }
  for(const entry of messages.reverse()) {
    const p=entry.payload;
    if(automated.has(p.internal_chat_message_metadata_passthrough?.turn_id)) continue;
    const at=Date.parse(entry.timestamp);
    if(typeof p.id!=='string' || !/^msg_[0-9a-f-]{36}$/.test(p.id) ||
       !Number.isFinite(at) || at<now-windowMs || at>now+5000) continue;
    const metaItems=p.internal_chat_message_metadata_passthrough?.content_item_metadata;
    if(p.content?.length!==1 || p.content[0]?.type!=='input_text' ||
       metaItems?.length!==1 || metaItems[0]?.provenance?.type!=='user') continue;
    const value=p.content[0].text?.trim();
    if(typeof value!=='string') continue;
    const decision=accept({id:p.id,value,at});
    if(decision) return {id:p.id,decision,meta};
  }
  return null;
}

// Only explicit commands can produce ordinary single-use decisions.
// The caller supplies the message ID, never the operation or its parameters.
export function readDesignerDecision(config,run,messageId,now=Date.now()) {
  if(config.runId!==run.id || config.designerThreadId!==run.designerThreadId ||
      run.archivedAt || ['done','superseded'].includes(run.state)) return null;
  const excluded=(run.designerInboxReceipts ?? []).map(entry=>entry.turnId).filter(Boolean);
  const record=read(config.source,config.designerThreadId,item=>{
    if(item.id!==messageId || !(item.at>=Date.parse(config.enabledAt))) return null;
    const match=/^工厂 (评论|修正|打回) (\d+)\/(\d+)\/(\d+) T-(\d+) ([^\r\n]+)$/u.exec(item.value);
    if(!match) return null;
    const plan=run.plans.at(-1);
    if(!plan) return null;
    const {epoch,ver,rev}=dagCoordinates(run,plan);
    if(epoch!==Number(match[2]) || ver!==Number(match[3]) || rev!==Number(match[4])) return null;
    const task=plan.tasks.find(task=>task.number===Number(match[5]) && task.id!=='audit');
    if(!task) return null;
    const action={'评论':'comment','修正':'modification','打回':'escalation'}[match[1]];
    return {id:run.id,planRev:plan.rev,taskId:task.id,action,note:match[6]};
  },excluded,now);
  return record?.decision ?? null;
}

export function designerChatGrant({source,designerThreadId,ownerSource,enabledAt,bootstrap,excludedTurns=[]},now=Date.now()) {
  const direct=read(source,designerThreadId,item=>item.at>=Date.parse(enabledAt) && hourMinutes(item.value),excludedTurns,now);
  if(direct) return {id:direct.id,minutes:direct.decision,meta:direct.meta};
  if(!bootstrap || !ownerSource) return null;
  const {header:{payload:designer}}=readSource(source);
  const owner=read(ownerSource,bootstrap.threadId,
    item=>item.id===bootstrap.messageId && digest(item.value)===bootstrap.textHash && bootstrap.minutes,excludedTurns,now);
  if(!owner || designer?.id!==designerThreadId || designer?.creator_user_id!==owner.meta.creator_user_id ||
      designer?.creator_account_id!==owner.meta.creator_account_id) return null;
  return {id:owner.id,minutes:owner.decision,meta:owner.meta};
}

// Follow only the original design chain. A different run owned by the same thread is not a successor.
export function currentChatBinding(ctl,config) {
  if(config.bindFirstDesign===true && config.runId===undefined) {
    const roots=ctl.list().filter(r=>r.designerThreadId===config.designerThreadId && !r.previousId);
    if(!roots.length) return config;
    if(roots.length!==1) throw Error('首份设计绑定不唯一');
    const started=roots[0].events[0]?.at;
    config={...config,runId:roots[0].id,enabledAt:Date.parse(started)>Date.parse(config.enabledAt)?started:config.enabledAt};
  }
  let run=ctl.get(config.runId);
  const seen=new Set();
  while(run.state==='superseded') {
    if(seen.has(run.id) || run.designerThreadId!==config.designerThreadId) throw Error('会话运行链无效');
    seen.add(run.id);
    const successors=ctl.list().filter(item=>item.previousId===run.id);
    if(successors.length!==1) throw Error('无法确定当前设计');
    run=successors[0];
  }
  if(run.designerThreadId!==config.designerThreadId) throw Error('会话绑定已变化');
  return {...config,runId:run.id};
}

export function pollDesignerChatDuty(ctl,config,baseUrl,{managedHeartbeat=false,confirmDuty}={}) {
  config=currentChatBinding(ctl,config);
  if(!config.runId) return;
  const run=ctl.get(config.runId);
  if(run.designerThreadId!==config.designerThreadId || run.archivedAt || ['superseded','done','closing'].includes(run.state)) return;
  const excludedTurns=(run.designerInboxReceipts ?? []).filter(item=>item.threadId===run.designerThreadId && item.turnId)
    .map(item=>item.turnId);
  const request=designerChatGrant({...config,excludedTurns});
  if(!request || ctl.list().some(item=>[item.designerDuty,...(item.designerDutyHistory ?? [])]
      .some(duty=>duty?.chatMessageId===request.id)) ||
      (run.designerDuty?.state==='active' && Date.parse(run.designerDuty.deadline)>Date.now())) return;
  // A transcript identifies a proposal. Only a trusted host can approve the exact request.
  const proposal={runId:run.id,designerThreadId:run.designerThreadId,messageId:request.id,
    minutes:request.minutes,planRev:run.plans.at(-1)?.rev ?? 0};
  if(confirmDuty?.({...proposal})!==true) return {state:'awaiting-confirmation',proposal};
  mkdirSync(config.receiptDirectory,{recursive:true});
  const file=join(config.receiptDirectory,run.id+'.json');
  let saved;
  try {saved=JSON.parse(readFileSync(file,'utf8'));}
  catch(error) {if(error.code!=='ENOENT') throw error;}
  const token=saved?.chatMessageId===request.id && saved?.origin===baseUrl && /^[0-9a-f-]{72}$/.test(saved.token) ?
    saved.token : randomUUID()+randomUUID();
  const staging=file+'.tmp';
  writeFileSync(staging,JSON.stringify({origin:baseUrl,id:run.id,token,chatMessageId:request.id}),{mode:0o600});
  renameSync(staging,file);
  const lease=ctl.startDesignerDuty({id:run.id,designerThreadId:config.designerThreadId,minutes:request.minutes},
    {managedHeartbeat,chatMessageId:request.id,issuedToken:token});
  return {started:true,deadline:lease.deadline,dutyId:lease.dutyId};
}

export function standingProof(config,run,challenge,after,now=Date.now()) {
  if(!config.runId || run.id!==config.runId || config.designerThreadId!==run.designerThreadId ||
      run.archivedAt || run.state==='superseded' || !Number.isFinite(after) || now-after>windowMs) return null;
  const {header,lines}=readSource(config.source);
  const meta=header.payload;
  if(header.type!=='session_meta'||meta?.id!==config.designerThreadId||meta.originator!=='Codex Desktop'||
     !meta.account_scoped||!meta.creator_account_id||!meta.creator_user_id) return null;
  for(const line of lines.reverse()){
    let entry;
    try{entry=JSON.parse(line);}catch{continue;}
    const p=entry.payload,at=Date.parse(entry.timestamp);
    if(entry.type==='response_item' && p?.type==='message' && p.role==='assistant' &&
      ['commentary','final_answer'].includes(p.phase) && /^msg_[a-z0-9-]+$/i.test(p.id) &&
      at>=Math.max(after,Date.parse(config.enabledAt)) && at<=now && p.content?.length===1 &&
      p.content[0].type==='output_text' && p.content[0].text?.trim()===challenge) return {messageId:p.id,at};
  }
  return null;
}
