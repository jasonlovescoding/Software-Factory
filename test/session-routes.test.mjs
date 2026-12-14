import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {serveFactory} from '../src/server.mjs';

async function listen(t,ctl,options) {
  const server=serveFactory(ctl,{},options);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  return {base,request:(path,init)=>fetch(base+path,init)};
}

test('hosted chat serves the bound current plan and only queues local user messages',async t=>{
  const threadId=randomUUID(), boundThreadId=randomUUID(), runId=randomUUID();
  const bound={threadId,boundThreadId,runId,events:[]};
  const unbound={threadId:randomUUID(),events:[]};
  const entries=[bound,unbound];
  const calls=[];
  const manager={
    list:()=>entries,
    get:id=>entries.find(entry=>id===entry.threadId || id===entry.boundThreadId),
    enqueue:(...args)=>{calls.push(args);},
  };
  const currentTask={id:'current',title:'Current task',state:'pending'};
  const contextTask={...currentTask,instruction:'Verify the source',criteria:'Source can be checked',report:'Source found',feedback:'Add lookup details'};
  const run={
    designerThreadId:boundThreadId,
    plans:[
      {rev:1,tasks:[{id:'previous',title:'Previous task',state:'done'}]},
      {rev:2,tasks:[{...contextTask,state:'ready',credential:'synthetic-private-value'}]},
    ],
  };
  const ctl={get:id=>{assert.equal(id,runId);return run;}};
  const {base,request}=await listen(t,ctl,{sessionManager:manager});
  const path='/api/sessions/'+boundThreadId;
  const message={id:randomUUID(),text:'Review the current task',taskId:'current'};
  const post=(data,{origin=base,target=path,contentType='application/json'}={})=>request(target,{
    method:'POST',headers:{...(origin ? {Origin:origin} : {}),'Content-Type':contentType},
    body:JSON.stringify(data),
  });

  assert.equal((await (await request('/api/runtime')).json()).hostedSessions,true);
  for(const [asset,type] of [['/chat.html?thread='+threadId,'text/html'],['/chat.mjs','text/javascript'],['/chat.css','text/css']]) {
    const served=await request(asset);
    assert.equal(served.status,200);
    assert.equal(served.headers.get('content-type'),type+'; charset=utf-8');
    assert.ok((await served.text()).length>0);
  }
  assert.deepEqual(await (await request('/api/sessions')).json(),{sessions:entries});
  assert.deepEqual(await (await request(path)).json(),{...bound,tasks:[currentTask]});
  assert.deepEqual(await (await request('/api/sessions/'+unbound.threadId)).json(),{...unbound,tasks:[]});
  assert.equal((await request('/api/sessions/'+randomUUID())).status,404);
  assert.equal((await post(message,{origin:null})).status,403);
  assert.equal((await post(message,{origin:'http://other.invalid'})).status,403);
  assert.equal((await post(message,{contentType:'text/plain'})).status,400);
  assert.equal((await post({...message,id:'invalid'})).status,400);
  assert.equal((await post({...message,text:'  '})).status,400);
  assert.equal((await post({...message,taskId:null})).status,400);
  for(const forged of [{role:'assistant'},{event:'agent_message'},{context:'fake'},{runId:randomUUID()}]) {
    assert.equal((await post({...message,...forged})).status,400);
  }
  assert.equal((await post({...message,taskId:'previous'})).status,404);
  assert.equal((await post(message,{target:'/api/sessions/'+unbound.threadId})).status,404);
  run.designerThreadId=randomUUID();
  assert.equal((await post(message)).status,409);
  assert.deepEqual(calls,[]);

  run.designerThreadId=boundThreadId;
  const queued=await post(message);
  assert.equal(queued.status,202);
  assert.deepEqual(await queued.json(),{accepted:true});
  assert.deepEqual(calls,[[boundThreadId,{
    ...message,context:JSON.stringify({runId,planRev:2,task:contextTask}),
  }]]);
  run.plans.at(-1).tasks[0].feedback={credential:'synthetic-private-value'};
  assert.equal((await post({...message,id:randomUUID()})).status,202);
  assert.deepEqual(JSON.parse(calls.at(-1)[1].context).task,{
    ...currentTask,instruction:contextTask.instruction,criteria:contextTask.criteria,report:contextTask.report,
  });
  run.interventions=[{taskId:'current',id:'needs-review'}];
  run.plans.at(-1).tasks[0].number=8;
  const view=await (await request(path)).json();
  assert.equal(view.tasks[0].title,'T-8 · Current task');
  assert.equal(view.tasks[0].state,'blocked');
  const casual={id:randomUUID(),text:'A general question'};
  assert.equal((await post(casual,{target:'/api/sessions/'+unbound.threadId})).status,202);
  assert.deepEqual(calls.at(-1),[unbound.threadId,{...casual,taskId:undefined,context:undefined}]);
});

test('creating a hosted session accepts a same-origin discussion title only',async t=>{
  const created=[];
  const threadId=randomUUID();
  const {base,request}=await listen(t,{},{sessionManager:{
    async createDiscussion(title) {
      const snapshot={title,threadId,role:'Discussion',messages:[]};
      created.push(snapshot);
      return snapshot;
    },
  }});
  const post=(data,origin=base)=>request('/api/sessions',{
    method:'POST',headers:{...(origin ? {Origin:origin} : {}),'Content-Type':'application/json'},
    body:JSON.stringify(data),
  });
  assert.equal((await post({title:'Discussion'},null)).status,403);
  assert.equal((await post({title:'Discussion'},'http://other.invalid')).status,403);
  for(const body of [{},{title:' '},{title:42},
    {title:'Discussion',role:'Designer'},{title:'Discussion',runId:randomUUID()},
    {title:'Discussion',boundThreadId:randomUUID()}]) {
    assert.equal((await post(body)).status,400);
  }
  assert.deepEqual(created,[]);
  const result=await post({title:'  Design questions  '});
  assert.equal(result.status,201);
  assert.deepEqual(await result.json(),{title:'Design questions',threadId,role:'Discussion',messages:[]});
  assert.equal(created.length,1);
});

test('factory chat is opt-in and read-only chat rejects input',async t=>{
  const plain=await listen(t,{},{});
  assert.equal(Object.hasOwn(await (await plain.request('/api/runtime')).json(),'hostedSessions'),false);
  assert.equal((await plain.request('/api/sessions')).status,404);
  assert.equal((await plain.request('/chat.html')).status,404);
  const threadId=randomUUID();
  const readonly=await listen(t,{},{readOnly:true,sessionManager:{
    get:()=>({threadId}),enqueue:()=>assert.fail('read-only chat accepted input'),
    createDiscussion:()=>assert.fail('read-only chat created a discussion'),
  }});
  assert.equal((await readonly.request('/api/sessions/'+threadId,{
    method:'POST',headers:{Origin:readonly.base,'Content-Type':'application/json'},
    body:JSON.stringify({id:randomUUID(),text:'Hello'}),
  })).status,405);
  assert.equal((await readonly.request('/api/sessions',{
    method:'POST',headers:{Origin:readonly.base,'Content-Type':'application/json'},
    body:JSON.stringify({title:'Discussion'}),
  })).status,405);
});

test('chat ceiling uses saved ladder order, manual choice pins even outside ladder',{skip:!process.env.FACTORY_TEST_PLAYWRIGHT},async t=>{
 const {chromium}=await import('node:url').then(({pathToFileURL})=>import(pathToFileURL(process.env.FACTORY_TEST_PLAYWRIGHT+'/index.mjs')));
 const {SessionManager}=await import('../src/session-manager.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const dir=mkdtempSync((await import('node:os')).tmpdir()+'/chat-ui-');
 const tickets=['low','high','medium'].map(id=>({id,provider:'codex',model:'fake',effort:id}));
 const ctl={modelCatalog:()=>({tickets}),ladder:()=>['medium','low']};
 const manager=new SessionManager({directory:dir,tickets:()=>[tickets[2],tickets[0]],model:'fake',open:()=>({notify(){},close(){},async request(method){if(method==='thread/start')return {thread:{id:randomUUID()}};return {};}})});
 t.after(()=>{manager.close();rmSync(dir,{recursive:true,force:true});});
 const {threadId}=await manager.createDiscussion('测试');
 const {base}=await listen(t,ctl,{sessionManager:manager});
 const browser=await chromium.launch({executablePath:process.env.FACTORY_TEST_CHROME});
 t.after(()=>browser.close());
 const page=await browser.newPage();page.setDefaultTimeout(3500);
 await page.goto(base+'/chat.html?thread='+threadId);
 await page.waitForSelector('#session-ceiling option[value=medium]',{state:'attached'});
 assert.equal(await page.locator('#session-ceiling option').count(),2);
 for(const [picker,value] of [['ceiling','medium'],['model','high']]){
   const saved=page.waitForResponse(r=>r.request().method()==='POST');
   await page.selectOption('#session-'+picker,value);
   assert.equal((await saved).status(),200);
   await page.reload();
   await page.waitForFunction(v=>document.querySelector('#session-'+v[0]).value===v[1],[picker,value]);
   assert.equal(manager.get(threadId).ceiling,picker==='model'?undefined:'medium');
 }
});
