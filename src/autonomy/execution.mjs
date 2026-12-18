import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {runAgent} from './agent.mjs';
import * as browserTools from './browser.mjs';
import {integrate,materialize,freeze} from './snapshot.mjs';
import {request} from './prompts.mjs';
import {writeArtifact,tokens} from './store.mjs';
import {parseReply,reviewReply,orchestration} from './contract.mjs';

export const deadline=(start,seconds)=>seconds?Date.parse(start)+seconds*1000:Infinity;
function timer(controller,end) {
  let handle;
  function schedule() {
    const ms=end-Date.now();
    if (ms<=0) return controller.abort();
    if (ms<Infinity) handle=setTimeout(schedule,Math.min(ms,2**31-1));
  }
  schedule();
  return ()=>clearTimeout(handle);
}
function account(attempt, event) {
  for (const key of ['threadId','usage','turns']) if(event[key]!=null) attempt[key]=event[key];
}
function enforce(attempt,route) {
  if (route.tokens && tokens(attempt)>route.tokens) throw Error('本次执行超过角色 Token 额度');
  if (route.rounds && attempt.turns>route.rounds) throw Error('本次执行超过角色轮次');
}
function references(state,node) {
  return node.deps.map(dep=>state.nodes.find(n=>n.id===dep).accepted);
}
export async function execute({dir,state,node,attempt,save,invoke=runAgent,signal}) {
  const {role,id}=attempt, config=state.config, route=config.roles[role];
  const repo=join(dir,'repo.git'), archive=join(dir,'attempts',id), workspace=join(dir,'work',id);
  const end = Math.min(deadline(state.startedAt,config.limits.seconds),deadline(attempt.start,route.seconds));
  const cancel=new AbortController(), stopTimer=timer(cancel,end);
  const guard=AbortSignal.any(signal?[cancel.signal,signal]:[cancel.signal]);
  const check=()=>{
    if (Date.now()>=end) throw Error('执行时限已到');
    guard.throwIfAborted();
  };
  try {
    check();
    mkdirSync(archive,{recursive:true});
    const deps=references(state,node);
    // A rejected draft is only a starting point for the same Actor's next draft.
    attempt.base=node.candidate ?? (deps.length?await integrate({repo,shas:deps}):state.base);
    if (role==='critic' && node.delivery) attempt.delivery=node.delivery.attempt;
    await materialize({repo,sha:attempt.base,workspace});
    mkdirSync(join(workspace,'.factory'),{recursive:true});
    const needsPreview = config.browser && (role==='actor'||role==='critic');
    const staticRoot=join(dir,'work',id+'-approved-input');
    if (needsPreview && role==='critic') await materialize({repo,sha:attempt.base,workspace:staticRoot});
    check();
    // A successful isolated review cannot certify the combined application.
    if (node.id==='integration') {
      attempt.regressions=[];
      for (const task of config.tasks.filter(t=>t.probe)) {
        check();
        const result=await browserTools.runProbe({root:staticRoot,config:config.browser,
          archive:join(archive,'regression',task.id),request:{steps:task.probe},signal:guard});
        attempt.regressions.push({id:task.id,sha:attempt.base,sha256:result.sha256,
          passed:result.passed,screenshots:result.screenshots});
        if (!result.passed) throw Object.assign(Error('整合后未通过 '+task.id+' '+task.title+' 的原检查'),{
          code:result.ok && !result.errors.length && !result.denied && result.data.at(-1)===false?'REGRESSION':'PROBE_FAILED',
        });
      }
    }
    let probe;
    if (role==='critic' && node.spec.probe) {
      probe=await browserTools.runProbe({root:staticRoot,config:config.browser,archive:join(archive,'probe'),
        request:{steps:node.spec.probe},signal:guard});
      attempt.probe={passed:probe.passed,ok:probe.ok,screenshots:probe.screenshots,sha:attempt.base,
        sha256:probe.sha256,requestSha256:probe.requestSha256};
      if (!probe.ok || probe.denied || probe.errors?.length || typeof probe.data.at(-1)!=='boolean')
        throw Error('独立浏览器检查未完成，请检查 probe 回执');
      check();
    }
    const browser=needsPreview && await browserTools.startBrowser({workspace,archive:join(archive,'preview'),
      config:{...config.browser,...(role==='critic'?{staticRoot}:{})},signal:guard});
    let result;
    try {
      const prompt=request(state,node,attempt,browser);
      attempt.requestSha256=createHash('sha256').update(prompt).digest('hex');
      writeArtifact(join(archive,'request.md'),prompt);
      check();
      attempt.sent=true;
      save({kind:'dispatch',id,role,base:attempt.base});
      result=await invoke({workspace,archive,prompt,signal:guard,images:probe?.screenshots??[],...route,onEvent(event){
        account(attempt,event);
        try {enforce(attempt,route);} catch(e) {cancel.abort(e);}
        if (event.type==='thread.started' || event.type==='turn.completed') save({kind:event.type,id});
      }});
      account(attempt,result);
      attempt.attachedImages=result.attachedImages??[];
      attempt.viewImageCalls=result.viewImageCalls;
      attempt.text=result.text;
      attempt.answerSha256=createHash('sha256').update(result.text).digest('hex');
      writeArtifact(join(archive,'answer.md'),result.text);
    } finally {
      if(browser) attempt.previews=await browser.close();
    }
    check();
    enforce(attempt,route);
    if (!Number.isSafeInteger(attempt.usage?.input_tokens) || !Number.isSafeInteger(attempt.usage?.output_tokens))
      throw Error('本次用量缺失');
    if (attempt.reservation && tokens(attempt)>attempt.reservation)
      throw Error('本次执行超过全局剩余额度');
    if (!result.text?.trim() || /^BLOCKED\b/i.test(result.text.trim())) throw Error(result.text || '缺少交付');
    if (role==='planner') return {plan:result.text};
    if (role==='conductor') {
      const reply=parseReply(result.text);
      return {report:reply.report,tasks:orchestration(reply,config.tasks,config.decompose)};
    }
    if (role==='actor') {
      const draft=await freeze({repo,base:attempt.base,workspace,allow:node.spec.allow,message:node.id+' '+id});
      check();
      attempt.draft=draft.sha;
      if (draft.sha===attempt.base) throw Error('本次没有产生新代码候选');
      if (node.spec.visual && !attempt.previews?.some(p=>p.ok && p.screenshots.length))
        throw Error('视觉任务缺少本次 Actor 截图');
      return {delivery:{...draft,report:result.text,attempt:id,base:attempt.base}};
    }
    const review=reviewReply(parseReply(result.text),node.spec,attempt.base);
    if (review.verdict==='blocked') throw Error(review.summary);
    if (node.spec.visual && (!attempt.attachedImages.length || !probe.screenshots.every(s=>
        attempt.attachedImages.some(r=>s.sha256===r.sha256 && s.file===r.file))))
      throw Error('缺少指定镜位的评审图片输入，不能放行或扣除返工');
    if (probe && !probe.passed) {
      review.verdict='reject';
      review.summary+='\nController 固定检查返回 false。请复验 '+JSON.stringify(node.spec.probe);
    }
    check();
    return {review};
  } catch(error) {
    account(attempt,error);
    throw error;
  } finally {stopTimer();}
}
