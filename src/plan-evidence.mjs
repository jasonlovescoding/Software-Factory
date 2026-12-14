import {createHash} from 'node:crypto';
const digest=t=>createHash('sha256').update(t).digest('hex');
export function plannerRepair(run,attemptId){
  const a=run.plannerAttempts?.at(-1),b=run.humanBlock;
  return run.state==='waiting'&&run.resumeState==='planning'&&!run.operatorPause&&
    run.designAmendment?.status==='planning'&&run.designAmendment.requireCandidateStart&&
    b?.role==='planner'&&b.code==='execution-error'&&b.attemptId===attemptId&&
    a?.id===attemptId&&a.status==='error'&&a.validation?.planRev===run.plans.at(-1).rev+1&&
    a.validation.error===b.reason&&a.validation.structure?.tasks?.type==='array';
}
export function obligations(previous){
  if(!previous)return [];
  return previous.obligations??previous.tasks.flatMap(t=>t.criteria.split(/(?<=。)|\n/u).filter(x=>x.trim()).map((text,i)=>({id:t.id+'.'+(i+1),text})));
}
export function sources(run){
  const items=new Map();
  for(const item of run.epochSource?.inputs??[]){
    if(typeof item.text!=='string'||item.sha256!==digest(item.text))throw Error('原始资料摘要不匹配');
    items.set(item.sha256,item);
  }
  for(const plan of run.plans)for(const task of plan.tasks)for(const receipt of task.inputReceipts??[])for(const item of receipt.items){
    if(typeof item.text==='string'&&item.sha256===digest(item.text)&&!items.has(item.sha256))
      items.set(item.sha256,{id:'E'+(items.size+1),planRev:plan.rev,taskId:task.id,...item});
  }
  return [...items.values()];
}
export function checkedPlan(graph,raw,run,previous){
  const ledger=previous?.evidencePolicy&&!previous.obligations&&run.designAmendment?.status!=='planning'?[]:obligations(previous),available=sources(run);
  const ids=new Set(ledger.map(c=>c.id)),used=new Set();
  const text=x=>typeof x==='string'&&x.trim();
  for(const task of graph){
    const item=raw.find(t=>t.id===task.id);
    const {requires={},checks=[],reuse=[],method}=item;
    const fail=why=>{throw Error(task.id+' · '+why)};
    if(!text(item.proof)||!Array.isArray(item.missingInputs))fail('须声明证据和缺失输入');
    if(!requires||typeof requires!=='object'||Array.isArray(requires)||Object.keys(requires).length!==task.deps.length||
      task.deps.some(id=>!Object.hasOwn(requires,id)||!text(requires[id])))fail('每条依赖须对应不可缺少的上游产物');
    if(!Array.isArray(checks)||new Set(checks).size!==checks.length||checks.some(id=>!ids.has(id)))fail('未知或重复的继承验收条款');
    if(!Array.isArray(reuse)||new Set(reuse).size!==reuse.length||reuse.some(id=>!available.some(x=>x.id===id)))fail('引用了未登记的原始材料');
    if(task.output==='report'){
      if(!['design','evidence'].includes(method))fail('报告无法执行代码或实测');
      if(method==='evidence'&&!task.deps.length&&!task.evidenceIds.length&&!reuse.length&&!task.missingInputs.length)fail('证据型报告没有可读取输入');
      if(task.missingInputs.length&&graph.some(t=>t.deps.includes(task.id)))fail('缺资料的报告不能作为前置依赖，请安排可执行的取证步骤或请求设计裁决');
    }else if(method!=='candidate')fail('代码任务须使用候选验证');
    checks.forEach(id=>used.add(id));
    Object.assign(task,{method,requires,checks,reuse,sourceHashes:reuse.map(id=>available.find(x=>x.id===id).sha256),
      inherited:ledger.filter(c=>checks.includes(c.id))});
  }
  const missing=ledger.filter(c=>!used.has(c.id));
  if(missing.length)throw Error('原验收条款无人负责 '+missing.map(c=>c.id).join(', '));
  if(run.designAmendment?.status==='planning'&&run.designAmendment.requireCandidateStart&&
    !graph.some(t=>t.output!=='report'&&!t.deps.length&&!t.missingInputs.length))throw Error('本次重规划须有可直接派工的代码任务');
  return ledger;
}
export function priorInputs(run,task){
  if(!task.sourceHashes?.length)return [];
  const all=sources(run);
  return task.sourceHashes.map(h=>{
    const item=all.find(x=>x.sha256===h);
    if(!item)throw Error('继承资料摘要已失效');
    return item;
  });
}
