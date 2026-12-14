import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {setTimeout as sleep} from 'node:timers/promises';
import {openController} from '../src/controller.mjs';
import {serveFactory} from '../src/server.mjs';
import {createDesignerAppServerSender} from '../src/designer-app-server.mjs';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
test('maintenance listener persists before delivery and takes only once',async()=>{
const threadId=randomUUID();
const runner=Object.assign(async phase=>phase==='planner'?{plan:'SC-1 check',tasks:[{id:'a',title:'Test',instruction:'inspect',criteria:'verify',covers:['SC-1'],proof:'report',missingInputs:[]}]}:phase==='actor'?{report:'test'}:{accepted:null,failure:{kind:'verification_unavailable',criterion:'test'},reason:'test'}, {available:()=>true});
const ctl=openController(':memory:',runner,{designerTitles:new Map([[threadId,'Designer']])});

const sender=Object.assign(async()=>{throw Object.assign(Error('busy'),{code:'designer-writer-busy'})},{transport:'codex-app-server',reconcile:async()=>undefined});
const token=randomUUID();
const server=serveFactory(ctl,{}, {designerSender:sender,relayToken:token,relayThread:threadId,relayMaintenance:true});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const baseUrl='http://127.0.0.1:'+server.address().port+'/';
const dir=mkdtempSync(join(tmpdir(),'pending-')),file=join(dir,'bindings.json');
writeFileSync(file,JSON.stringify([{baseUrl,threadId,token,maintenance:true}]));
const launch=mode=>spawn(process.execPath,['scripts/desktop-inbox.mjs',mode,file],{windowsHide:true});
const listener=launch('listen');
try{
 const ready=once(listener.stdout,'data',{signal:AbortSignal.timeout(8000)});
 const id=ctl.submitDesignerDesign({designerThreadId:threadId,expectedPlanRev:0,design:'# isolated\n- SC-1 verify'}).id;
 await ctl.drain();await ready;
 listener.kill();await once(listener,'exit');
 for(const first of [true,false]){
 const child=launch('take');let out='';child.stdout.on('data',b=>out+=b);
 assert.equal((await once(child,'close'))[0],0);
 if(first){const m=JSON.parse(out);assert.equal(m.threadId,threadId);assert.ok(m.prompt.includes(id)&&m.prompt.includes('常驻权限'));}
 else assert.equal(out,'');
 }
}finally{listener.kill();server.closeAllConnections();server.close();ctl.close();rmSync(dir,{recursive:true,force:true})}
});
