// Offline integrity check, not a model verdict. All comparisons start from
// Controller-owned files and immutable Git objects, never from a working copy.
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {join,relative,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {inspect} from './store.mjs';
import {inspectHistory} from './snapshot.mjs';
import {contract,levels,leaves,parseReply,reviewReply,orchestration} from './contract.mjs';
import {documents} from './controller.mjs';

const hash = bytes=>createHash('sha256').update(bytes).digest('hex');
const idPattern=/^[a-zA-Z0-9_-]+$/;
function read(root,...names) {
  const path=join(root,...names), stat=lstatSync(path);
  if(!stat.isFile() || stat.nlink!==1 || relative(path,realpathSync(path))) throw Error('非独立文件 '+path);
  return readFileSync(path);
}

function journal(root) {
  const db=new DatabaseSync(join(root,'autonomy.sqlite'),{readOnly:true});
  try {
    return db.prepare('SELECT event FROM journal ORDER BY seq').all().map(r=>JSON.parse(r.event));
  } finally {db.close();}
}

async function receipt(ctx,attempt,record,directory,steps,id) {
  const {check,same,history}=ctx;
  const prefix=id?id+'/':'';
  const bytes=read(directory,'result.json');
  const result=JSON.parse(bytes);
  const request=read(directory,'request.json');
  same(hash(bytes),record.sha256,'回执摘要');
  same(hash(request),result.requestSha256,'浏览器请求摘要');
  same(result.kind,id?'exploration':'probe','浏览器记录类型');
  same(result.id,id,'探索编号');
  same(result.screenshots,record.screenshots,'图像清单');
  if(id) {
    same(record.file,prefix+'result.json','探索路径');
    same(result.ok,record.ok,'探索结果');
  } else {
    same(record.sha,attempt.base,'固定检查提交');
    same(JSON.parse(request),{steps},'固定检查内容');
    same(result.passed,record.passed,'固定检查结果');
    same(result.passed,result.ok && result.errors.length===0 && result.denied===0 &&
      result.data.at(-1)===true,'固定检查判据');
    if(result.passed) check(result.served.length>0,'固定检查未读取候选');
  }
  for(const shot of result.screenshots) {
    const name=shot.file.slice(prefix.length);
    check(shot.file===prefix+name && /^[a-zA-Z0-9_-]+\.png$/.test(name),'截图路径');
    const image=read(directory,name);
    check(image.subarray(0,8).toString('hex')==='89504e470d0a1a0a' && hash(image)===shot.sha256,'截图摘要 '+name);
  }
  // The Actor can explore transient edits. Only Critic views are frozen.
  if(attempt.role==='critic') {
    for(const file of result.served)
      same(await history.sha256(attempt.base,file.file),file.sha256,'浏览器所读版本 '+file.file);
  }
  return result;
}

async function evidence(ctx,n,a) {
  const {root,state,check,same}=ctx;
  const home=join(root,'attempts',a.id);
  if(a.sent) {
    const prompt=read(home,'request.md');
    if(a.requestSha256) same(hash(prompt),a.requestSha256,'角色请求摘要');
    check(prompt.toString().includes('当前提交 '+a.base),'派工版本');
  }
  if(a.text!==undefined) {
    const answer=read(home,'answer.md');
    if(a.answerSha256) same(hash(answer),a.answerSha256,'答复摘要');
    same(answer.toString(),a.text,'交付或评审原文');
  }
  if(a.status==='completed' && (a.threadId || existsSync(join(home,'agent-result.json')))) {
    const result=JSON.parse(read(home,'agent-result.json'));
    check(result.ok && result.model===a.route.model && result.effort===a.route.effort,'代理实际路由');
    for(const k of ['threadId','text','usage','turns','attachedImages','viewImageCalls']) same(result[k],a[k],'代理回执 '+k);
  }
  const ids=new Set();
  for(const r of a.previews??[]) {
    check(idPattern.test(r.id) && !ids.has(r.id),'探索编号');
    ids.add(r.id);
    await receipt(ctx,a,r,join(home,'preview',r.id),undefined,r.id);
  }
  if(a.probe) {
    check(a.role==='critic' && n.spec.probe,'检查来源');
    const result=await receipt(ctx,a,a.probe,join(home,'probe'),n.spec.probe);
    same(result.ok,a.probe.ok,'固定检查状态');
    same(result.requestSha256,a.probe.requestSha256,'固定请求摘要');
  }
  const expected=n.id==='integration'?state.config.tasks.filter(t=>t.probe):[];
  for(const [i,r] of (a.regressions??[]).entries()) {
    check(expected[i] && expected[i].id===r.id,'集成复验项目');
    await receipt(ctx,a,r,join(home,'regression',r.id),expected[i].probe);
  }
  if(a.status!=='completed') return;
  check(a.sent && a.text?.trim() && a.result,'完成回执');
  if(a.role==='actor' && n.spec.visual)
    check(a.previews?.some(p=>p.ok && p.screenshots.length),'Actor 缺少实拍');
  if(a.role==='critic') {
    check(!n.spec.probe || a.probe?.ok,'缺少独立检查');
    check((a.regressions?.length??0)===expected.length && (a.regressions??[]).every(r=>r.passed),'集成回归不完整');
    if(n.spec.visual) check(a.probe.screenshots.length,'缺少固定视图');
    same(a.attachedImages,a.probe?.screenshots??[],'评审图片输入');
  }
}

async function replay(ctx,n,input,role) {
  const {state,history,check,same,events,seen}=ctx;
  let draft,review,redos=0;
  for(const a of n.attempts) {
    check(idPattern.test(a.id) && !seen.has(a.id),'尝试编号重复或无效');
    seen.add(a.id);
    const log=events.filter(e=>(e.attempt??e.id)===a.id);
    check(log.some(e=>e.kind==='claim' && e.task===n.id),'任务认领');
    if(a.sent) check(log.some(e=>e.kind==='dispatch' && e.base===a.base && e.role===a.role),'派出记录');
    if(a.status!=='interrupted') check(log.some(e=>e.kind==='receipt' && e.task===n.id && e.status===a.status),'完成记录');
    same(a.role,role,'角色顺序');
    same(a.route,state.config.roles[role],'角色配置');
    if(a.base || a.sent) same(a.base,draft?.sha??input,'输入版本');
    if(a.draft) check(history.parents.has(a.draft),'草稿提交不存在');
    await evidence(ctx,n,a);
    if(a.status!=='completed') {
      check(['error','interrupted'].includes(a.status) && a.recovery?.note?.trim() &&
        log.some(e=>e.kind==='resume'),'中断未经授权恢复');
      continue;
    }
    if(role==='planner') {
      same(a.text,n.plan,'计划版本');
      same(a.result.plan,n.plan,'计划正文');
      role='conductor';
    } else if(role==='conductor') {
      const reply=parseReply(a.text);
      const tasks=orchestration(reply,state.config.tasks,state.config.decompose);
      same(a.result.tasks,tasks,'编排结果');
      same(reply.report,n.report,'编排说明');
      same(a.result.report,n.report,'编排回执');
      role='done';
    } else if(role==='actor') {
      draft=a.result.delivery;
      same([draft.attempt,draft.sha,draft.base,draft.report],[a.id,a.draft,a.base,a.text],'正式交付');
      same(history.parents.get(draft.sha),[a.base],'候选父提交');
      const files=await history.files(a.base,draft.sha);
      same(files,draft.files,'候选文件清单');
      check(files.length && files.every(p=>n.spec.allow.some(rule=>rule.endsWith('/')?p.startsWith(rule):p===rule)),'候选写入范围');
      role='critic';
    } else if(role==='critic') {
      same(a.delivery,draft?.attempt,'评审的交付编号');
      const raw=reviewReply(parseReply(a.text),n.spec,a.base);
      review=a.result.review;
      if(a.probe && !a.probe.passed) {
        check(review.verdict==='reject' && review.sha===a.base && review.summary.startsWith(raw.summary),'固定检查拒绝');
        same(review.findings,raw.findings,'逐条评审');
      } else same(review,raw,'原始评审结论');
      if(review.verdict==='reject') {role='actor';redos++;}
      else {check(review.verdict==='approve','无有效验收'); role='done';}
    } else throw Error('通过后继续执行 '+n.id);
  }
  same(role,'done','未完成的任务 '+n.id);
  same(n.redos,redos,'返工计数');
  same(n.accepted,draft?.sha??input,'任务验收版本');
  same(n.candidate,draft?.sha,'当前候选');
  same(n.delivery,draft,'当前交付');
  same(n.review,review,'当前评审');
}

export async function verifyRun(dir) {
  const root=resolve(dir), state=inspect(root);
  let checks=0;
  function check(condition,label) {
    if(!condition) throw Error('终验材料不一致 · '+label);
    checks++;
  }
  const same=(left,right,label)=>check(isDeepStrictEqual(left,right),label);
  check(state.final && state.nodes.every(n=>n.status==='approved'),'尚未达到 Audit');
  const config=contract(state.config),events=journal(root);
  same(events[0],{kind:'create',digest:state.digest},'登记版本');
  const history=await inspectHistory(join(root,'repo.git'));
  const ctx={root,state,events,history,seen:new Set(),check,same};
  same(state.base,config.sha,'起始提交');
  same(history.parents.get(state.base),[],'私库基线');
  const [head,...nodes]=state.nodes;
  check(head.id==='orchestrate' && head.accepted===state.base,'编排起点');
  if(config.roles.planner) await replay(ctx,head,state.base,'planner');
  else check(head.attempts.length===0 && head.role==='operator','手动编排记录');
  const tasks=config.roles.planner?head.attempts.at(-1).result.tasks:config.tasks;
  const specs=[...tasks];
  if(config.integration) specs.push({id:'integration',title:'整合复验',deps:leaves(tasks),
    goal:'独立验证合并后各成果可同时工作。',...config.integration});
  same(nodes.map(n=>n.spec),specs,'编排版本或验收条件');
  same(state.order,levels(specs),'执行顺序');
  const accepted=new Map();
  for(const id of state.order.flat()) {
    const n=nodes.find(t=>t.id===id);
    same([n.id,n.title,n.deps],[n.spec.id,n.spec.title,n.spec.deps],'任务引用');
    const base=n.deps.length?history.integrated(n.deps.map(dep=>accepted.get(dep))):state.base;
    await replay(ctx,n,base,id==='integration'?'critic':'actor');
    accepted.set(id,n.accepted);
  }
  same(leaves(nodes).map(id=>accepted.get(id)),[state.final],'最终提交');
  if(state.audit) {
    same(state.audit.sha,state.final,'终验签署版本');
    same(events.filter(e=>e.kind==='audit'),[{kind:'audit',...state.audit}],'终验签署记录');
  }
  same(events.filter(e=>e.kind==='claim').length,ctx.seen.size,'派工总数');
  for(const [name,body] of Object.entries(documents(state))) same(read(root,'documents',name).toString(),body,'文档 '+name);
  return {ok:true,sha:state.final,checks};
}
