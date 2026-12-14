import {readFileSync,mkdirSync,writeFileSync,renameSync,readdirSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {supervise} from './resident-relay.mjs';
import {validateWake} from './desktop-relay.mjs';

const [mode,file]=process.argv.slice(2);
const bindings=JSON.parse(readFileSync(file,'utf8'));
const dir=join(dirname(resolve(file)),'inbox');
mkdirSync(dir,{recursive:true});
const digest=s=>createHash('sha256').update(s).digest('hex');
if(mode==='listen'){
  const stop=new AbortController();
  for(const s of ['SIGINT','SIGTERM'])process.once(s,()=>stop.abort());
  await supervise(resolve(file),{signal:stop.signal,onMessage:m=>{
    const name=join(dir,digest(m.prompt));
    writeFileSync(name+'.tmp',JSON.stringify(m),{flag:'wx',mode:0o600,flush:true});
    renameSync(name+'.tmp',name+'.pending');
    console.log(new Date().toISOString(),'pending',digest(m.prompt));
  },onOffline:id=>console.error(new Date().toISOString(),'offline',id)});
}else if(mode==='take'){
  for(const name of readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.pending$/.test(n))){
    const path=join(dir,name);
    try{
      const m=JSON.parse(readFileSync(path,'utf8'));
      const binding=bindings.find(b=>b.threadId===m.threadId&&m.prompt.startsWith('【软件工厂阻塞通知】'+b.baseUrl+'?run='));
      if(!binding||digest(m.prompt)+'.pending'!==name)throw Error();
      const message=validateWake(binding,m);
      const [line,key]=m.prompt.split('\n');
      const id=line.split('?run=')[1];
      const resp=await fetch(new URL('api/runs',binding.baseUrl),{redirect:'error',signal:AbortSignal.timeout(10000)});
      if(!resp.ok)throw Error();
      const run=(await resp.json()).find(r=>r.id===id&&r.designerThreadId===m.threadId);
      const current=run?.interventions.some(i=>i.id===key.slice('事项 ID '.length))&&
        run.designerInboxReceipts.some(e=>e.key===key.slice('事项 ID '.length)&&e.state==='unconfirmed'&&
          e.relayDigest===digest(m.prompt.split('[factory-received:')[1].split(']')[0]));
      renameSync(path,path.replace(/pending$/,current?'claimed':'obsolete'));
      if(current)console.log(JSON.stringify(message));
    }catch(err){if(err.code!=='ENOENT'){console.error('无法核对消息',name);process.exitCode=1;}}
  }
}else throw Error('Expected listen or take');
