import {executionLimits} from './execution-limits.mjs';
import {randomUUID} from 'node:crypto';

export function createAgentPool({maxRunning=3,maxRecords}={}) {
  const jobs=new Map();
  function get(owner,id) {
    const job=jobs.get(id);
    if (!job || job.owner!==owner) throw new Error('找不到此会话的子代理');
    return job;
  }
  const snapshot=job=>({id:job.id,status:job.status,...(job.result===undefined?{}:{result:job.result}),
    ...(job.error?{error:job.error}:{})});
  return {
    start(owner,execute) {
      for (const [id,job] of jobs) {
        if (job.finishedAt && Date.now()-job.finishedAt>=executionLimits.helperRecordTtlMs) jobs.delete(id);
      }
      const runningLimit=typeof maxRunning==='function' ? maxRunning() : maxRunning;
      if (jobs.size>=(maxRecords ?? executionLimits.helperRecords) || [...jobs.values()].filter(job=>job.status==='running').length>=runningLimit) {
        throw new Error('子代理暂时已满，请先等待现有子代理完成');
      }
      const job={id:randomUUID(),owner,status:'running'};
      jobs.set(job.id,job);
      job.done=Promise.resolve().then(execute).then(result=>{
        job.result=result;
        job.status='completed';
      },error=>{
        job.status='failed';
        job.error=error?.message || '子代理执行失败';
        job.failure=error;
      }).finally(()=>{job.finishedAt=Date.now();});
      return snapshot(job);
    },
    status(owner,id) {return snapshot(get(owner,id));},
    async result(owner,id) {
      const job=get(owner,id);
      await job.done;
      jobs.delete(id);
      if (job.status==='failed') throw job.failure;
      return job.result;
    },
  };
}

export function createRoleSlots() {
  const scopes=new Map();
  const scopeFor=key=>{
    if(!scopes.has(key)) scopes.set(key,{used:0,waiting:[]});
    return scopes.get(key);
  };
  function pump(key,scope) {
    while(scope.waiting.length && scope.used<scope.waiting[0].limit()) {
      const waiter=scope.waiting.shift();
      waiter.signal?.removeEventListener('abort',waiter.abort);
      waiter.resolve(reserve(key,scope));
    }
    if(!scope.used && !scope.waiting.length) scopes.delete(key);
  }
  function reserve(key,scope) {
    scope.used++;
    let active=true;
    return ()=>{
      if(!active) return;
      active=false;
      scope.used--;
      pump(key,scope);
    };
  }
  return {
    used:key=>scopes.get(key)?.used??0,
    tryAcquire(key,limit) {
      const scope=scopeFor(key);
      if(scope.used>=limit || scope.waiting.length) return null;
      return reserve(key,scope);
    },
    acquire(key,limit,signal) {
      signal?.throwIfAborted();
      const scope=scopeFor(key);
      return new Promise((resolve,reject)=>{
        const waiter={limit,resolve,signal,abort:()=>{
          scope.waiting.splice(scope.waiting.indexOf(waiter),1);
          reject(signal.reason);
          pump(key,scope);
        }};
        scope.waiting.push(waiter);
        signal?.addEventListener('abort',waiter.abort,{once:true});
        pump(key,scope);
      });
    },
    refresh() {
      for(const [key,scope] of scopes) pump(key,scope);
    },
  };
}
