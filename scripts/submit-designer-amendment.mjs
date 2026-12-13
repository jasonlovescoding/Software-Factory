import {readFile} from 'node:fs/promises';

try {
  const [grantPath,notePath]=process.argv.slice(2);
  if (!grantPath || !notePath) throw Error('用法：node scripts/submit-designer-amendment.mjs GRANT.json NOTE.md');
  const {endpoint,id,designerThreadId,key}=JSON.parse((await readFile(grantPath,'utf8')).replace(/^\uFEFF/,''));
  const url=new URL(endpoint);
  if (url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !url.port || url.username || url.password ||
      url.pathname!=='/api/designer-amendment' || url.search || url.hash) throw Error('授权必须指向本机工厂');
  const note=(await readFile(notePath,'utf8')).replace(/^\uFEFF/,'').trim();
  const response=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify({id,designerThreadId,key,note})});
  const result=await response.json();
  if (!response.ok) throw Error(result.error ?? 'HTTP '+response.status);
  console.log(JSON.stringify(result));
} catch(error) {
  console.error(error.message);process.exitCode=1;
}
