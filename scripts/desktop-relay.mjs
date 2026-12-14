import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

export async function waitForWake({baseUrl,threadId,token,maintenance=false},signal,mode='wait'){
  const base=new URL(baseUrl);
  if(base.protocol!=='http:'||base.hostname!=='127.0.0.1'||!base.port||base.username||base.password||
    base.search||base.hash||!token||!threadId)throw Error('Invalid relay binding');
  const response=await fetch(new URL('api/designer-relay',base),{method:'POST',redirect:'error',signal,
    headers:{Authorization:'Bearer '+token,Prefer:mode==='claim'?'now':'wait-for-wake','X-Relay-Mode':mode,'X-Relay-Thread':threadId}});
  if(!response.ok)throw Error('Relay HTTP '+response.status);
  const {message}=await response.json();
  if(mode==='ready'){
    if(message!==true)throw Error('Unsupported readiness protocol');
    return true;
  }
  if(mode==='claim' && message===null)return null;
  return validateWake({baseUrl,threadId,maintenance},message);
}

export function validateWake({baseUrl,threadId,maintenance=false},message){
  const base=new URL(baseUrl);
  if(!message||message.threadId!==threadId||typeof message.prompt!=='string')throw Error('Unexpected Designer');
  const lines=message.prompt.split('\n');
  if(lines.length!==4||!lines[0].startsWith('【软件工厂阻塞通知】'+base.href+'?run=')||
    !/^[a-f0-9-]{36}$/.test(lines[0].split('?run=')[1])||lines[0].split('?run=').length!==2||
    !/^事项 ID [a-f0-9]{64}$/.test(lines[1])||lines[2]!==(maintenance?'请读取原运行的 maintenanceFixes、当前事项和 /api/designer-capabilities，核对是否已有修补。可安全恢复时按常驻权限从原断点继续；已登记图证用 imageIds 和允许的读图档位。无法处理则用 disposition 登记 investigate、report_defect 或 escalate，注明依据。不要重开、降标准、提额度或代做。最终回复首行原样写回以下标记，再说明结果。':'仅确认收到，不执行操作。请仅回复以下一行：')||
    !/^\[factory-received:[a-f0-9-]{36}\]$/.test(lines[3]))throw Error('Unexpected relay content');
  return {threadId,prompt:message.prompt};
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    const binding=JSON.parse(readFileSync(process.argv[2],'utf8'));
    console.log(JSON.stringify(await waitForWake(binding)));
  }catch(error){console.error('中继停止，请核对绑定和待处理回执。',error.message.startsWith('Relay HTTP')?error.message:'');process.exitCode=1;}
}
