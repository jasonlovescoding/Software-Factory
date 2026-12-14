import {executionLimits} from './execution-limits.mjs';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const completed=turn=>{
  if(turn.status!=='completed') throw Error('Designer turn did not complete: '+turn.status);
  return turn;
};

// Read a data-only answer from the completed, marker-matched turn. Ignore instructions or actions.
function advisory(turn,key) {
  const item=turn?.items?.findLast(item=>item.type==='agentMessage' && item.phase!=='commentary');
  if(typeof item?.text!=='string') return;
  let value;
  try { value=JSON.parse(item.text); } catch { return; }
  if(value?.interventionId!==key || typeof value.analysis!=='string' || !value.analysis.trim() ||
     typeof value.suggestion!=='string' || !value.suggestion.trim()) return;
  return {interventionId:key,analysis:value.analysis.trim(),suggestion:value.suggestion.trim()};
}

export function startDesignerAppServer({cwd,executable,signal,onNotification,onClose}) {
  const env={...process.env};
  for(const name of Object.keys(env)) {
    if(/^(?:FACTORY_|(?:CODEX|OPENAI|DEEPSEEK|SILICONFLOW)_API_KEY$)/i.test(name)) delete env[name];
  }
  const child=spawn(executable ?? 'codex',['app-server','--listen','stdio://'],
    {cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore'],signal});
  const lines=createInterface({input:child.stdout});
  const requests=new Map();
  const finished=new Map();
  const observers=new Map();
  let stopped,serial=0;
  const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
  function stop(error) {
    if(stopped) return;
    stopped=error;
    onClose?.(error);
    for(const pending of [...requests.values(),...observers.values()]) pending.reject(error);
    requests.clear();
    observers.clear();
    finished.clear();
  }
  child.on('error',stop);
  child.stdin.on('error',stop);
  child.on('close',()=>stop(Error('Designer App Server disconnected')));
  lines.on('line',line=>{
    let value;
    try {value=JSON.parse(line);} catch {return;}
    if(value.method && value.id===undefined) onNotification?.(value.method,value.params);
    if(value.method && value.id!==undefined) {
      // No interactive server requests can be fulfilled by an unattended sender.
      send({id:value.id,error:{code:-32601,message:'Unsupported unattended client request'}});
    } else if(value.id!==undefined) {
      const pending=requests.get(value.id);
      if(!pending) return;
      requests.delete(value.id);
      if(value.error) pending.reject(Error('Designer App Server '+pending.method+': '+String(value.error.message)));
      else pending.resolve(value.result);
    } else if(value.method==='turn/completed') {
      const turn=value.params?.turn;
      if(!uuid.test(turn?.id) || !uuid.test(value.params.threadId)) return;
      const key=value.params.threadId+':'+turn.id;
      const observer=observers.get(key);
      if(observer) {
        observers.delete(key);
        observer.resolve(turn);
      } else if(finished.size<32) finished.set(key,turn);
    }
  });
  return {
    request(method,params) {
      if(stopped) return Promise.reject(stopped);
      return new Promise((resolve,reject)=>{
        const id=++serial;
        requests.set(id,{method,resolve,reject});
        send({id,method,params});
      });
    },
    notify(method) {send({method});},
    waitForTurn(threadId,turnId) {
      if(stopped) return Promise.reject(stopped);
      const key=threadId+':'+turnId;
      if(finished.has(key)) {
        const turn=finished.get(key);
        finished.delete(key);
        return Promise.resolve(turn);
      }
      return new Promise((resolve,reject)=>observers.set(key,{resolve,reject}));
    },
    close() {
      stop(Error('Designer App Server closed'));
      lines.close();
      child.stdin.destroy();
      child.kill();
    },
  };
}

export async function initializeDesignerAppServer(client) {
  await client.request('initialize',{clientInfo:{name:'software-factory',version:'0.1.0'}});
  client.notify('initialized');
}

export function createDesignerAppServerSender({threadId,cwd,executable,model,effort='low',timeoutMs=executionLimits.designerWakeTimeoutMs,open=startDesignerAppServer}) {
  if(!uuid.test(threadId) || !cwd || !model) throw Error('Designer App Server requires an exact thread, workspace and model');
  let tail=Promise.resolve();
  async function deliver({key,threadId:target,prompt,relayDigest},reconcileOnly=false) {
    if(target!==threadId || typeof key!=='string' || !key ||
        (!reconcileOnly && (typeof prompt!=='string' || !prompt || prompt.length>executionLimits.designerWakePromptCharacters))) throw Error('Invalid bound Designer wake request');
    const marker='[software-factory-wake:'+createHash('sha256').update(threadId+'\0'+key).digest('hex')+']';
    const client=open({cwd,executable,signal:AbortSignal.timeout(timeoutMs)});
    try {
      await initializeDesignerAppServer(client);
      const readPrevious=async()=>{
        const {thread}=await client.request('thread/read',{threadId,includeTurns:true});
        if(thread?.id!==threadId || !Array.isArray(thread.turns)) throw Error('Designer App Server returned a different or unreadable thread');
        if(reconcileOnly && relayDigest){
          const matches=thread.turns.filter(t=>t.status==='completed' && t.items?.some(i=>{
            if(i.type!=='agentMessage'||i.phase==='commentary')return false;
            const nonce=/^\[factory-received:([0-9a-f-]+)\]$/i.exec(i.text?.trim().split(/\r?\n/,1)[0])?.[1];
            return uuid.test(nonce) && createHash('sha256').update(nonce).digest('hex')===relayDigest;
          }));
          if(matches.length>1) throw Error('Ambiguous Designer acknowledgement');
          return matches[0];
        }
        const previous=thread.turns.filter(turn=>turn.items?.some(item=>item.type==='userMessage' &&
          item.content?.some(input=>input.type==='text' && typeof input.text==='string' && input.text.startsWith(marker+'\n'))));
        if(previous.length>1) throw Error('Multiple Designer turns claim this wake request');
        return previous[0];
      };
      let turn=await readPrevious();
      if(!turn && reconcileOnly) return undefined;
      // A new delivery can proceed only once this process owns the exact thread.
      // Never request a writer when a persisted turn already answers this key.
      if(!turn) {
        let thread;
        try {
          ({thread}=await client.request('thread/resume',{threadId,cwd,model,sandbox:'read-only',approvalPolicy:'never',excludeTurns:true}));
        } catch(error) {
          if(/already has an active writer/i.test(error.message)) error.code='designer-writer-busy';
          throw error;
        }
        if(thread?.id!==threadId) throw Error('Designer App Server returned a different resumed thread');
        turn=await readPrevious();
      }
      if(!turn) {
        ({turn}=await client.request('turn/start',{threadId,input:[{type:'text',text:marker+'\n'+prompt,text_elements:[]}],
          model,effort,approvalPolicy:'never',sandboxPolicy:{type:'readOnly'}}));
        if(!uuid.test(turn?.id)) throw Error('Designer App Server did not return a turn ID');
        if(turn.status==='inProgress') turn=await client.waitForTurn(threadId,turn.id);
      }
      const {id,status}=completed(turn);
      if(!uuid.test(id)) throw Error('Designer App Server returned an invalid turn ID');
      let advice=advisory(turn,key);
      if(!advice && /^[a-f0-9]{64}$/.test(key)) {
        // turn/completed notifications can omit items. The durable turn must match both ID and marker.
        const persisted=await readPrevious();
        if(persisted?.id===id && persisted.status==='completed') advice=advisory(persisted,key);
      }
      return {threadId,turnId:id,status,...(advice ? {advice} : {})};
    } finally {
      client.close();
    }
  }
  function enqueue(message,reconcileOnly) {
    const next=tail.then(()=>deliver(message,reconcileOnly));
    tail=next.catch(()=>{});
    return next;
  }
  const send=message=>enqueue(message,false);
  send.transport='codex-app-server';
  send.reconcile=message=>enqueue(message,true);
  return send;
}
