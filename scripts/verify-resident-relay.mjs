import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {openController} from '../src/controller.mjs';
import {serveFactory} from '../src/server.mjs';
import {createDesignerAppServerSender} from '../src/designer-app-server.mjs';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';

const [a,b]=process.argv.slice(2);
assert.ok(a!==b && [a,b].every(x=>/^[a-f0-9-]{36}$/.test(x)));
const fake=process.argv.includes('--fixture');
const dir=mkdtempSync(join(tmpdir(),'factory-wake-'));
const file=join(dir,'bindings.json');
const factories=[a,b].map(threadId=>({threadId,token:randomUUID(),port:0,db:join(dir,threadId+'.sqlite')}));
const stamp=(...s)=>console.error(new Date().toISOString(),...s);
const seen=new Map(),actual=new Map();
let relay;
const runner=Object.assign(async phase=>phase==='planner'?{plan:'SC-1 check',tasks:[{id:'a',title:'Test',instruction:'inspect',criteria:'verify',covers:['SC-1'],proof:'report',missingInputs:[]}]}:phase==='actor'?{report:'test'}:{accepted:null,failure:{kind:'verification_unavailable',criterion:'test'},reason:'test'}, {available:()=>true});
async function boot(f){
 const {threadId,token}=f;
 f.ctl=openController(f.db,runner,{designerTitles:new Map([[threadId,'Designer']])});
 const sender=fake?Object.assign(async()=>{throw Object.assign(Error('busy'),{code:'designer-writer-busy'})},
 {transport:'codex-app-server',reconcile:async({relayDigest})=>actual.get(relayDigest)}):
 createDesignerAppServerSender({threadId,cwd:process.cwd(),executable:process.env.FACTORY_CODEX_EXECUTABLE??'codex',model:'gpt-6.2-sol'});
 f.server=serveFactory(f.ctl,{}, {designerSender:sender,relayToken:token,relayThread:threadId});
 f.server.on('request',req=>{if(req.headers['x-relay-mode']==='ready')f.ready=true});
 f.server.listen(f.port,'127.0.0.1');
 await once(f.server,'listening');
 f.port=f.server.address().port;
 f.baseUrl='http://127.0.0.1:'+f.port+'/';
}
async function down(f){
 const closed=once(f.server,'close');
 f.server.close();f.server.closeAllConnections();await closed;
 f.ctl.close();f.server=null;
}
function start(){
 relay=spawn(process.execPath,[fileURLToPath(new URL('./resident-relay.mjs',import.meta.url)),file],{stdio:['ignore','pipe','inherit'],windowsHide:true});
 createInterface({input:relay.stdout}).on('line',line=>{
  const msg=JSON.parse(line);
  const f=factories.find(x=>x.threadId===msg.threadId);
  assert.ok(f && msg.prompt.startsWith('【软件工厂阻塞通知】'+f.baseUrl+'?run='+f.id+'\n'));
  assert.ok(!seen.has(f.id));
  seen.set(f.id,msg);
  if(!fake)console.log(line);
 });
}
async function stop(){if(relay&&relay.exitCode===null&&relay.signalCode===null){const closed=once(relay,'exit');relay.kill();await closed;}}
async function until(fn){
 const end=Date.now()+180000;
 while(!fn()){assert.ok(Date.now()<end,'timeout waiting for '+fn.toString());await sleep(100);}
}
async function block(f,n){
 const previous=f.id;
 f.id=f.ctl.submitDesignerDesign({designerThreadId:f.threadId,expectedPlanRev:previous?1:0,id:previous,design:'# isolated '+n+'\n- SC-1 verify'}).id;
 await f.ctl.drain();
 stamp('blocked',n,f.id);
}
const receipt=f=>f.ctl.get(f.id).designerInboxReceipts?.[0];
async function confirm(f){
 await until(()=>seen.has(f.id));
 if(fake)actual.set(receipt(f).relayDigest,{threadId:f.threadId,turnId:randomUUID(),status:'completed'});
 await until(()=>receipt(f)?.state==='delivered');
 assert.ok(receipt(f).turnId && receipt(f).relayDigest);
 assert.equal(f.ctl.get(f.id).interventions.length,1);
 stamp('delivered',receipt(f).turnId);
}
const [A,B]=factories;
try{
 await boot(A);await boot(B);
 writeFileSync(file,JSON.stringify(factories.map(({baseUrl,threadId,token})=>({baseUrl,threadId,token}))),{mode:0o600});
 start();await until(()=>A.ready&&B.ready);
 await block(A,1);await confirm(A);
 const prior=receipt(A).turnId;
 await block(B,2);await until(()=>seen.has(B.id));
 await stop();await down(B);await down(A);
 stamp('restarting both controllers and relay with original databases');
 await boot(A);await boot(B);
 assert.equal(receipt(A).turnId,prior);
 await block(A,3);await until(()=>receipt(A)?.writerBusy);
 start();
 await Promise.all([confirm(A),confirm(B)]);
 assert.equal(seen.size,3);
 assert.equal(new Set([prior,receipt(A).turnId,receipt(B).turnId]).size,3);
 for(const f of factories)assert.equal(f.ctl.claimDesktopWake(f.threadId,f.baseUrl),null);
 stamp('PASS',fake?'fixture':'desktop',seen.size);
}finally{
 await stop();for(const f of factories)if(f.server)await down(f);
 rmSync(dir,{recursive:true,force:true});
}
