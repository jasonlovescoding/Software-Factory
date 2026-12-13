import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';

const [endpoint,keyFile]=process.argv.slice(2);
const url=new URL(endpoint);
if(url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !url.port ||
   url.pathname!=='/api/agent-tools' || url.username || url.password || url.search || url.hash) {
  throw new Error('智能体工具只接受本机工厂地址');
}
const secret=readFileSync(keyFile,'utf8').trim();
const field=(description,maxLength)=>({type:'string',description,maxLength});
const definition=(name,description,properties={})=>({name,description,
  inputSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false}});
const tools=[
  definition('list_models','List enabled local model tickets for evidence-only delegation.'),
  definition('start_agent','Start an asynchronous model-only task. Send only task context suitable to share with the chosen provider. It cannot read files or run commands.',
    {ticket:field('Exact ticket ID from list_models',120),instruction:field('Self-contained evidence task',12000)}),
  definition('agent_status','Read the current status and available result without waiting.',{id:field('Agent task ID',36)}),
  definition('wait_agent','Wait up to 20 seconds for the child result. If still running, continue work or call again.',{id:field('Agent task ID',36)}),
];
const actions={list_models:'list',start_agent:'start',agent_status:'status',wait_agent:'wait'};
const send=message=>process.stdout.write(JSON.stringify(message)+'\n');
async function invoke(body) {
  const response=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(24000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+secret},
    body:JSON.stringify(body)});
  const result=await response.json();
  if(!response.ok) throw Error(result.error ?? '本机子代理请求失败');
  return result;
}
let connection;
function session() {
  connection ??= invoke({action:'open'}).then(result=>result.session).catch(error=>{connection=undefined;throw error;});
  return connection;
}
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
for await(const line of lines) {
  if(Buffer.byteLength(line)>64000) continue;
  void handle(line);
}
async function handle(line) {
  let request;
  try {request=JSON.parse(line);} catch {
    send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}});
    return;
  }
  if(request.id===undefined) return;
  const respond=result=>send({jsonrpc:'2.0',id:request.id,result});
  switch(request.method) {
    case 'initialize': {
      const versions=['2024-11-05','2025-03-26','2025-06-18','2025-11-25'];
      const requested=request.params?.protocolVersion;
      respond({protocolVersion:versions.includes(requested)?requested:versions.at(-1),capabilities:{tools:{}},
        serverInfo:{name:'factory-local-agents',version:'0.1.0'}});
      return;
    }
    case 'ping': respond({});return;
    case 'tools/list': respond({tools});return;
    case 'tools/call': {
      const name=request.params?.name;
      const args=request.params?.arguments ?? {};
      try {
        if(!Object.hasOwn(actions,name)) throw Error('未知智能体工具');
        const action=actions[name];
        const result=await invoke({action,session:action==='list'?undefined:await session(),
          ticket:args.ticket,instruction:args.instruction,id:args.id});
        respond({content:[{type:'text',text:JSON.stringify(result)}]});
      } catch(error) {
        respond({isError:true,content:[{type:'text',text:error.message}]});
      }
      return;
    }
    default: send({jsonrpc:'2.0',id:request.id,error:{code:-32601,message:'Method not found'}});
  }
}
