export function dagCoordinates(run,plan) {
  return plan.version ?? {epoch:run.designRev-1,ver:run.plans.findIndex(item=>item.rev===plan.rev),rev:0};
}

export function nextDagCoordinates(run,previous,patch) {
  if (!previous) return {epoch:run.designRev-1,ver:0,rev:0};
  const old=dagCoordinates(run,previous);
  return patch ? {...old,rev:old.rev+1} : {...old,ver:old.ver+1,rev:0};
}

function contract(task) {
  return {
    visualCriteria:task.visualCriteria,id:task.id,title:task.title,instruction:task.instruction,criteria:task.criteria,
    method:task.method,checks:task.checks,reuse:task.reuse,requires:task.requires,deps:task.deps,output:task.output,routing:task.routing,evidenceIds:task.evidenceIds,missingInputs:task.missingInputs,covers:task.covers,proof:task.proof,
    skills:Object.fromEntries(Object.entries(task.mountedSkills ?? {}).map(([role,items])=>[role,items.map(item=>item.id)])),
  };
}

export function orchestrationPatch(result,previous,roots,usedIds) {
  if (!previous || !roots.length) throw new Error('局部重排需要原 DAG 和明确的受影响节点');
  if (result.plan!==undefined && result.plan!==previous.markdown) throw new Error('局部重排须保留 plan.md');
  const affected=new Set(roots);
  for (let changed=true;changed;) {
    changed=false;
    for (const task of previous.tasks) {
      if (!affected.has(task.id) && task.deps.some(dep=>affected.has(dep))) {
        affected.add(task.id);changed=true;
      }
    }
  }
  const removed=result.remove;
  if (!Array.isArray(removed) || removed.some(id=>!affected.has(id)) ||
      new Set(removed).size!==removed.length || roots.some(id=>!removed.includes(id))) {
    throw new Error('局部重排必须明确替换或移除每个受阻节点，且只能改受影响的范围');
  }
  if (!Array.isArray(result.tasks)) throw new Error('局部重排需要 replacement tasks 数组，可为空');
  const replacements=new Map(removed.map(id=>[id,[]]));
  for (const task of result.tasks) {
    if (!task || usedIds.has(task.id) || !Array.isArray(task.replaces) || !task.replaces.length ||
        new Set(task.replaces).size!==task.replaces.length || task.replaces.some(id=>!replacements.has(id))) {
      throw new Error('替换节点须使用从未用过的 ID，并注明替换的原节点');
    }
    for (const source of task.replaces) replacements.get(source).push(task.id);
  }
  const retained=previous.tasks.filter(task=>!replacements.has(task.id)).map(task=>{
    const definition=contract(task);
    definition.deps=[...new Set(task.deps.flatMap(dep=>replacements.get(dep) ?? [dep]))];
    if(definition.requires)definition.requires=Object.fromEntries(task.deps.flatMap(dep=>(replacements.get(dep)??[dep]).map(id=>[id,definition.requires[dep]])));
    return definition;
  });
  return {definition:{plan:previous.markdown,tasks:[...retained,...result.tasks]},affected,
    lineage:new Map(result.tasks.map(task=>[task.id,task.replaces]))};
}

export function numberDagTasks(run,plan,previous,patch) {
  const historical=new Map();
  let high=run.taskNumberStart ?? 0;
  for (const old of run.plans) for (const task of old.tasks) {
    if (Number.isSafeInteger(task.number)) high=Math.max(high,task.number);
    if (!historical.has(task.id)) historical.set(task.id,task.number ?? ++high);
  }
  if (patch && previous) {
    for (const task of previous.tasks) {
      historical.set(task.id,task.number ?? historical.get(task.id) ?? ++high);
    }
  }
  for (const task of plan.tasks) task.number=(patch ? historical.get(task.id) : undefined) ?? ++high;
}
