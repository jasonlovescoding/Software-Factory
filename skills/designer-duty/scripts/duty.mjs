import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {homedir} from 'node:os';

async function post(origin,path,body) {
  const base=new URL(origin.endsWith('/') ? origin : origin+'/');
  if(!/^\/(?:factory\/[a-f0-9-]{36}\/)?$/.test(base.pathname) || base.search || base.hash) throw Error('工厂工作台路径无效');
  const endpoint=new URL(path.replace(/^\//,''),base);
  if(endpoint.protocol!=='http:' || endpoint.hostname!=='127.0.0.1' || !endpoint.port || endpoint.username || endpoint.password) {
    throw Error('只允许已指定的本机工厂');
  }
  const response=await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();
  if(!response.ok) throw Error(data.error ?? '工厂请求失败');
  return data;
}
const read=async path=>JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));
try {
  const [command,first,second,thread,minutes='600']=process.argv.slice(2);
  if(command==='start' || command==='legacy-start') {
    const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    if(!first || !uuid.test(second ?? '') || !uuid.test(thread ?? '')) throw Error('需要工厂 URL、有效运行 ID 和绑定的 Designer 会话 ID');
    const url=new URL(first);
    const origin=url.pathname==='/' && !url.search && !url.hash ? url.origin : url.href;
    const folder=process.env.FACTORY_DUTY_STATE_DIR ? resolve(process.env.FACTORY_DUTY_STATE_DIR) : join(homedir(),'.codex','designer-duty');
    await mkdir(folder,{recursive:true});
    const file=join(folder,second+'.json');
    const saved=await read(file).catch(error=>{if(error.code==='ENOENT') return null;throw error;});
    if(saved?.id===second && typeof saved.origin==='string' &&
        saved.origin.replace(/\/$/,'')===origin.replace(/\/$/,'')) {
      const status=await post(origin,'/api/designer-duty/status',{id:saved.id,token:saved.token}).catch(()=>null);
      if(status?.state==='active') {
        console.log(JSON.stringify({file,deadline:status.deadline,pollMinutes:5,reused:true,managedHeartbeat:status.managedHeartbeat}));
        process.exit(0);
      }
    }
    if(url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !url.port || url.username || url.password ||
        !/^\/(?:factory\/[a-f0-9-]{36}\/?)?$/.test(url.pathname) || url.search || url.hash) throw Error('工厂工作台路径无效');
    const get=async name=>{
      const res=await fetch(origin.replace(/\/$/,'')+'/api/'+name,{redirect:'error'});
      if(!res.ok) throw Error('无法检查工厂授权模式');
      return res.json();
    };
    const {authority}=await get('designer-capabilities');
    if(authority?.protected || command!=='legacy-start') {
      if(!authority?.chatIntake || authority.runId!==second || authority.threadId!==thread) throw Error('未启用匹配的会话授权，未启动代班');
      const run=(await get('runs')).find(item=>item.id===second && item.designerThreadId===thread);
      if(run?.designerDuty?.state==='active') throw Error('已有代班，请核对本机回执目录，勿重新申请');
      const proposal=run?.dutyProposal;
      if(!proposal || proposal.minutes!==Number(minutes)) throw Error('未找到匹配的代班申请，请核对原始消息和时长');
      console.log(JSON.stringify({state:'awaiting-confirmation',minutes:proposal.minutes,id:second}));
      process.exit(0);
    }
    const grant=await post(origin,'/api/designer-duty/start',{id:second,designerThreadId:thread,minutes:Number(minutes)});
    await writeFile(file,JSON.stringify({origin,id:grant.id,token:grant.token}),{mode:0o600});
    console.log(JSON.stringify({file,deadline:grant.deadline,pollMinutes:grant.pollMinutes,managedHeartbeat:grant.managedHeartbeat,mergeConfigured:grant.mergeConfigured,wakeConfigured:grant.wakeConfigured}));
  } else {
    const file=resolve(first);
    const saved=await read(file);
    const identity={id:saved.id,token:saved.token};
    if(command==='status') console.log(JSON.stringify(await post(saved.origin,'/api/designer-duty/status',identity)));
    else if(command==='action') {
      const decision=await read(second);
      console.log(JSON.stringify(await post(saved.origin,'/api/designer-duty/action',{...decision,...identity})));
    } else if(command==='finish') {
      const status=await post(saved.origin,'/api/designer-duty/status',identity);
      if(status.state==='active') throw Error('代班尚未结束');
      const path=join(dirname(file),'report-'+status.id+'.md');
      await writeFile(path,status.report,{mode:0o600});
      const alreadyDelivered=Boolean(saved.reportDeliveredAt);
      console.log(JSON.stringify({report:path,state:status.state,alreadyDelivered}));
    } else if(command==='ack-report') {
      const status=await post(saved.origin,'/api/designer-duty/status',identity);
      if(status.state==='active') throw Error('代班尚未结束');
      await writeFile(file,JSON.stringify({...saved,reportDeliveredAt:new Date().toISOString()}),{mode:0o600});
      console.log(JSON.stringify({acknowledged:true}));
    } else throw Error('使用 start、status、action、finish 或 ack-report');
  }
} catch(error) {
  console.error(error.message);
  process.exitCode=1;
}
