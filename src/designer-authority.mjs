export function checkDutySettings(current,next) {
  function check(key,before,after,zeroDisables=false) {
    if(before===after || (zeroDisables && before===0)) return;
    if(!Number.isFinite(after) || after>before || (zeroDisables && after===0)) {
      throw new Error('提高执行保护需要主创单独授权：'+key);
    }
  }
  for(const key of ['seconds','tokens','costMicros','concurrency']) check('feature.'+key,current.feature?.[key]??0,next.feature?.[key]??0,true);
  for(const name of ['planner','actor','critic']) {
    const before=current.roles[name], after=next.roles[name];
    check(name+'.maxCalls',before.maxCalls,after.maxCalls);
    for(const key of ['seconds','rounds','tokens','costMicros']) {
      check(name+'.'+key,before.protection?.[key] ?? 0,after.protection?.[key] ?? 0,true);
    }
  }
  for(const key of ['plannerRevisions','maxRedoes','maxCalls','taskCalls']) check(key,current[key],next[key]);
}
