import {readFile} from 'node:fs/promises';

const read=async path=>(await readFile(path,'utf8')).replace(/^\uFEFF/,'').trim();
try {
  const [first,...args]=process.argv.slice(2);
  let endpoint, payload;
  if(first==='design' || first==='plan' || first==='replan') {
    const [origin,id,designerThreadId,rev,filename,delivery]=args;
    if(!origin || !id || !designerThreadId || !/^\d+$/.test(rev ?? '') || !filename) {
      throw Error('用法：node scripts/submit-designer-amendment.mjs design|plan http://127.0.0.1:PORT RUN_ID|- THREAD_ID PLAN_REV FILE.md [report|candidate]');
    }
    if(id==='-' && (first!=='design' || rev!=='0')) throw Error('初次提交须使用 design、运行 ID - 和计划版本 0');
    const base=new URL(origin.endsWith('/') ? origin : origin+'/');
    endpoint=new URL(first==='design' ? 'api/designer-design' : 'api/designer-amendment',base);
    payload={id:id==='-' ? undefined : id,designerThreadId,expectedPlanRev:Number(rev),
      ...(first==='design' ? {design:await read(filename),delivery} : {note:await read(filename)})};
  } else {
    const [notePath]=args;
    if(!first || !notePath) throw Error('请通过 /api/designer-capabilities 查看 design 和 replan 的用法');
    const {endpoint:url,id,designerThreadId,key}=JSON.parse(await read(first));
    endpoint=new URL(url);
    payload={id,designerThreadId,key,note:await read(notePath)};
  }
  if(endpoint.protocol!=='http:' || endpoint.hostname!=='127.0.0.1' || !endpoint.port || endpoint.username ||
     endpoint.password || endpoint.search || endpoint.hash ||
     !/^\/(?:factory\/[a-f0-9-]{36}\/)?api\/designer-(?:amendment|design)$/.test(endpoint.pathname)) throw Error('Designer 请求只能指向本机工厂');
  const response=await fetch(endpoint,{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const result=await response.json();
  if(!response.ok) throw Error(result.error ?? 'HTTP '+response.status);
  console.log(JSON.stringify({id:result.id ?? payload.id,state:result.state,designRev:result.designRev,amendmentId:result.amendmentId}));
} catch(error) {
  console.error(error.message);process.exitCode=1;
}
