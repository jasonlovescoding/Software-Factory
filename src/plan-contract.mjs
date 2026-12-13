export const planLimits = Object.freeze({
  tasks: 8, plan: 24000, needsDesign: 4000, id: 50, title: 180, instruction: 4000, criteria: 2000,
});

export const plannerContract = [
  'Return a plan with top-level "plan" and "tasks", a scoped orchestration patch, or a top-level "needsDesign" string.',
  'When previousDag exists and only failed or escalated nodes need repair, return {"replan":"patch","remove":["old-id"],"tasks":[{"id":"fresh-id","replaces":["old-id"],"title":"...","instruction":"...","criteria":"...","deps":[]}]}. Omit plan.md and all unaffected tasks. Remove or replace each directly affected node. Use replacements to identify lineage.',
  'For a designAmendment or a change of strategy, return a complete replacement plan and tasks. Reference verified reusableArtifacts; preserve their origins and do not assume unverified work is accepted.',
  'The plan is nonblank Markdown up to ' + planLimits.plan + ' characters. The top-level tasks array must contain 1 to ' + planLimits.tasks + ' task objects.',
  'Each task requires nonblank strings: id (up to ' + planLimits.id + ', lowercase ASCII letters, digits and hyphens only), title (up to ' + planLimits.title +
    '), instruction (up to ' + planLimits.instruction + '), criteria (up to ' + planLimits.criteria + '). IDs must be unique.',
  'deps is optional. If present, it must be an array of distinct IDs from this plan. Dependencies must be acyclic. Do not generate an audit task or use "audit" as an ID; the Controller adds the final human Audit.',
  'The optional output field selects report, candidate, or both. Use candidate and both only when automatic code candidate execution is enabled.',
  'Use needsDesign (up to ' + planLimits.needsDesign + ' characters) when required design choices are missing. If a plan would exceed the task limit, group related work or request a narrower design.',
].join(' ');

export function plannerStructure(result) {
  const field = (object, key) => {
    if (!object || !Object.hasOwn(object,key)) return {type:'missing'};
    const value = object[key];
    if (typeof value==='string' || Array.isArray(value)) {
      return {type:typeof value==='string'?'string':'array',length:value.length};
    }
    return {type:value===null?'null':typeof value};
  };
  const tasks=field(result,'tasks');
  const summary={plan:field(result,'plan'),needsDesign:field(result,'needsDesign'),tasks};
  if (tasks.type==='array') summary.sample=result.tasks.slice(0,planLimits.tasks).map((item,index)=>({
    index:index+1,
    ...Object.fromEntries(['id','title','instruction','criteria','deps'].map(key=>[key,field(item,key)])),
  }));
  return summary;
}
