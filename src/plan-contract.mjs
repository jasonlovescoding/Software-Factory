export const plannerContract = () => [
  'Return a plan with top-level "plan" and "tasks", a scoped orchestration patch, or a top-level "needsDesign" string.',
  'When previousDag exists and only failed or escalated nodes need repair, return {"replan":"patch","remove":["old-id"],"tasks":[{"id":"fresh-id","replaces":["old-id"],"title":"...","instruction":"...","criteria":"...","deps":[]}]}. Omit plan.md and all unaffected tasks. Remove or replace each directly affected node. Use replacements to identify lineage.',
  'When planningMode is orchestration-only, return only a scoped patch or needsDesign. Omit plan entirely, even for small changes. If any plan.md content must change, return needsDesign explaining the failed criteria, evidence and decision Designer needs to make. Never return a replacement plan in this mode.',
  'When planningMode is full-plan, return the complete plan and tasks unless a design decision is missing. Reuse only verified reusableArtifacts with their origins. Rejected candidates are evidence, not accepted inputs.',
  'The plan is nonblank Markdown and the top-level tasks array must contain at least one task object.',
  'Each task requires nonblank strings: id (lowercase ASCII letters, digits and hyphens only), title, instruction, and criteria. IDs must be unique.',
  'deps is optional. If present, it must be an array of distinct IDs from this plan. Dependencies must be acyclic. Do not generate an audit task or use "audit" as an ID; the Controller adds the final human Audit.',
  'The optional output field selects report, candidate, or both. Use candidate and both only when automatic code candidate execution is enabled.',
  'Use needsDesign when required design choices are missing.',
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
  return {plan:field(result,'plan'),needsDesign:field(result,'needsDesign'),tasks:field(result,'tasks')};
}
