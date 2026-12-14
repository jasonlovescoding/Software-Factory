import {waitForWake} from './desktop-relay.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {openController} from '../src/controller.mjs';
import {serveFactory} from '../src/server.mjs';
import {createDesignerAppServerSender} from '../src/designer-app-server.mjs';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const threadId=process.argv[2];
if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(threadId))throw Error('Supply isolated Designer UUID');
const runner=Object.assign(async phase=>phase==='planner'?{plan:'SC-1 check',tasks:[{id:'a',title:'Test',instruction:'inspect',criteria:'verify',covers:['SC-1'],proof:'report',missingInputs:[]}]}:phase==='actor'?{report:'test'}:{accepted:null,failure:{kind:'verification_unavailable',criterion:'test'},reason:'test'}, {available:()=>true});
const ctl=openController(':memory:',runner,{designerTitles:new Map([[threadId,'Designer']])});
const sender=createDesignerAppServerSender({threadId,cwd:process.cwd(),executable:process.env.FACTORY_CODEX_EXECUTABLE??'codex',model:'gpt-6.2-sol'});
const token=randomUUID();
const server=serveFactory(ctl,{}, {designerSender:sender,relayToken:token,relayThread:threadId});


const stamp=(...s)=>console.log(new Date().toISOString(),...s);
const waiting=new Promise(resolve=>server.on('request',req=>{
 if(req.url==='/api/designer-relay' && req.headers.prefer==='wait-for-wake' && req.headers.authorization==='Bearer '+token)resolve();
}));
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const baseUrl='http://127.0.0.1:'+server.address().port+'/';
const listening=waitForWake({baseUrl,token,threadId},AbortSignal.timeout(180000));
listening.catch(()=>{});
try{
stamp('ready',baseUrl);
await Promise.race([waiting,sleep(180000,null,{ref:false}).then(()=>{throw Error('no listener')})]);
stamp('listener attached');await sleep(1000);
const id=ctl.submitDesignerDesign({designerThreadId:threadId,expectedPlanRev:0,design:'# isolated\n- SC-1 verify'}).id;
await ctl.drain();
stamp('blocked',ctl.get(id).interventions[0].kind,id);
const message=await listening;
console.log(JSON.stringify(message));
let last;
for(let i=0;i<150;i++){
 const r=ctl.get(id).designerInboxReceipts?.[0];
 const stage=[r?.state,!!r?.writerBusy,!!r?.relayDigest,r?.turnId].join(' ');
 if(last!==stage)stamp(stage);
 last=stage;
 if(r?.state==='delivered'){
  assert.ok(r.relayDigest&&r.turnId);
  assert.equal(ctl.get(id).interventions.length,1);
  assert.equal(ctl.claimDesktopWake(threadId,baseUrl),null);
  stamp('PASS',r.turnId);break;
 }
 await sleep(1000);
}
assert.equal(ctl.get(id).designerInboxReceipts[0].state,'delivered');
}finally{server.closeAllConnections();server.close();ctl.close()}
