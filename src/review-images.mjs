import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

// Only an operator-installed manifest can name local files. A decision selects IDs.
export function imageRegistry(file){
  const rows=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  if(!Array.isArray(rows)||new Set(rows.map(r=>r.id)).size!==rows.length)throw Error('图证清单编号重复');
  const read=(scope,id)=>{
    const row=rows.find(r=>r.id===id && r.runId===scope.runId && r.taskId===scope.taskId &&
      r.planRev===scope.planRev && r.attemptId===scope.attemptId && r.actorAttemptId===scope.actorAttemptId &&
      r.candidateHead===scope.candidateHead);
    if(!row||!row.name||!row.source||!row.actorAttemptId)throw Error('图证与当前报告或阻塞不匹配');
    const bytes=readFileSync(row.file);
    const sha256=createHash('sha256').update(bytes).digest('hex');
    if(sha256!==row.sha256||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error('图证已变化或不是 PNG');
    return {meta:{id,name:row.name,source:row.source,sha256,size:bytes.length},bytes,extension:'.png'};
  };
  read.list=()=>rows.map(({file,...rest})=>rest);
  return read;
}
