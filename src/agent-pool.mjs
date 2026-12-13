import {randomUUID} from 'node:crypto';

export function createAgentPool({maxRunning=3,maxRecords=128,maxWaitMs=20000}={}) {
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
        if (job.finishedAt && Date.now()-job.finishedAt>=3600000) jobs.delete(id);
      }
      if (jobs.size>=maxRecords || [...jobs.values()].filter(job=>job.status==='running').length>=maxRunning) {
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
    async wait(owner,id,timeoutMs=maxWaitMs) {
      const job=get(owner,id);
      if(job.status==='running') {
        let timer;
        try {await Promise.race([job.done,new Promise(resolve=>{timer=setTimeout(resolve,timeoutMs);})]);}
        finally {clearTimeout(timer);}
      }
      return snapshot(job);
    },
    async result(owner,id) {
      const job=get(owner,id);
      await job.done;
      jobs.delete(id);
      if (job.status==='failed') throw job.failure;
      return job.result;
    },
  };
}
