import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { createRunners } from '../src/runners.mjs';
import { serveFactory } from '../src/server.mjs';

test('loopback API accepts write-only keys and sends them only to assigned provider', async () => {
  const runners = createRunners({
    fetcher: async (url, request) => {
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      assert.equal(request.headers.Authorization, 'Bearer synthetic-test-key');
      assert.equal(JSON.parse(request.body).model, 'deepseek-flash');
      return Response.json({ choices: [{ message: { content: '{"report":"source verified"}' } }], usage: { total_tokens: 32 } });
    },
  });
  const ctl = openController(':memory:', runners.run);
  const server = serveFactory(ctl, runners,{confirmOperator:async()=>true});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, data, origin = base) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(data),
  });
  try {
    const cross = await post('/api/connections', { id: 'deepseek', key: 'not-used' }, 'https://example.com');
    assert.equal(cross.status, 403);
    const saved = await post('/api/connections', { id: 'deepseek', key: 'synthetic-test-key' });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(await saved.text(), /synthetic-test-key/);
    const fetched = await fetch(base + '/api/connections');
    assert.doesNotMatch(await fetched.text(), /synthetic-test-key/);
    const result = await runners.run('actor', { title: 'Brief' }, 'deepseek');
    assert.equal(result.report, 'source verified');
    assert.equal(result.usage.total_tokens, 32);
    const badLocal = await post('/api/connections', { id: 'local', endpoint: 'http://example.com/v1/chat/completions' });
    assert.equal(badLocal.status, 400);

    const policy = await post('/api/dispatch', {maxCalls: 6, taskCalls: 3});
    assert.equal(policy.status, 200);
    assert.equal((await fetch(base + '/api/dispatch').then(res => res.json())).taskCalls, 3);
    const submitted = await post('/api/submit', { title: 'Via HTTP', design: '# Goal\n\nVerify evidence' });
    const run = await submitted.json();
    await ctl.drain();
    assert.equal(ctl.get(run.id).state, 'audit');
    const plan = await fetch(base + '/api/artifact/' + run.id + '/1/plan.md');
    assert.equal(plan.status, 200);
    assert.match(await plan.text(), /^# 固定响应计划/);
    assert.equal((await fetch(base + '/api/artifact/' + run.id + '/2/plan.md')).status, 404);
    const audit = await post('/api/audit', { id: run.id, planRev: 1, accepted: true, note: 'Verified' });
    assert.equal((await audit.json()).state, 'done');
  } finally {
    await new Promise(resolve => server.close(resolve));
    ctl.close();
  }
});

test('advisory wake can return one analysis, never advance Audit or grant duty',async()=>{
  const thread='11111111-2222-4333-8444-555555555555';
  const runner=Object.assign(async phase=>phase==='planner' ?
    {plan:'Plan',tasks:[{id:'report',title:'Report',instruction:'Submit evidence',criteria:'Evidence exists'}]} :
    phase==='actor' ? {report:'Evidence'} : {accepted:true,reason:'Verified'},{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[thread,'Test']])});
  const server=serveFactory(ctl,{list:()=>[]},{requireDesignerGrant:true});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try {
    const run=ctl.submitDesignerDesign({designerThreadId:thread,expectedPlanRev:0,design:'# Goal\n\nDeliver verified evidence'});
    await ctl.drain();
    const issue=ctl.get(run.id).interventions.find(item=>item.kind==='audit');
    let prompt;
    await ctl.delegateInbox({id:run.id,interventionId:issue.id},async msg=>{
      prompt=msg.prompt; return {threadId:thread,turnId:'turn'};
    },{automatic:true,baseUrl:base});
    const grant=JSON.parse(prompt.match(/\{"id".*\}/)[0]);
    const advice={...grant,analysis:'Ready',suggestion:'Inspect evidence',action:'audit',accepted:true};
    const post=body=>fetch(base+'/api/designer-respond',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await post({...advice,token:'fake'})).status,409);
    const saved=await post(advice);
    assert.equal(saved.status,200);
    assert.deepEqual(await saved.json(),await (await post(advice)).json());
    assert.equal((await post({...advice,analysis:'changed'})).status,409);
    const after=ctl.get(run.id);
    assert.equal(after.designerInboxReceipts.at(-1).advice.analysis,'Ready');
    assert.equal(JSON.stringify(after).includes(grant.token),false);
    assert.ok(after.interventions.some(item=>item.id===issue.id));
    assert.ok(!after.designerDuty);
  } finally {await new Promise(resolve=>server.close(resolve));ctl.close();}
});

test('loopback managed duty sends the closeout via the Desktop bridge after Audit',async()=>{
  const thread='00000000-0000-7000-8000-000000000101';
  const runner=Object.assign(async phase=>phase==='planner' ?
    {plan:'Plan',tasks:[{id:'result',title:'Result',instruction:'Submit evidence',criteria:'Evidence exists'}]} :
    phase==='actor' ? {report:'Evidence'} : {accepted:true,reason:'Verified'},{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[thread,'Designer']])});
  const received=[];let prompts=0,pageKey;
  const server=serveFactory(ctl,{list:()=>[]},{confirmOperator:async()=>{prompts++;return false},designerSender:async message=>{
    received.push(message);
    return {threadId:message.threadId,turnId:'closeout-turn'};
  }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const post=async (path,body)=>{
    const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(pageKey?{'X-Factory-Page':pageKey,'Sec-Fetch-Site':'same-origin'}:{})},body:JSON.stringify(body)});
    assert.equal(response.status,200);
    return response.json();
  };
  try {
    const run=ctl.submitDesignerDesign({designerThreadId:thread,expectedPlanRev:0,design:'# Goal\n\nDeliver verified evidence'});
    const grant=ctl.startDesignerDuty({id:run.id,designerThreadId:thread},{managedHeartbeat:true});
    assert.equal(grant.managedHeartbeat,true);
    assert.throws(()=>ctl.designerDutyAction({id:run.id,token:grant.token,action:'design',
      requestId:'replace-design',expectedPlanRev:0,design:'Remove criteria'}),/主创单独授权/);
    assert.ok(Date.parse(grant.deadline)>Date.now());
    await ctl.drain();
    const issue=ctl.get(run.id).interventions.find(issue=>issue.kind==='audit');
    assert.match(issue.recommendedMessage,/成功标准/);
    const reply={id:run.id,interventionId:issue.id,message:'请先核对这个回执。'};
    const denied=await fetch(base+'/api/designer-delegate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(reply)});
    assert.equal(denied.status,403);
    const stream=await fetch(base+'/api/run-events');
    const reader=stream.body.getReader();let data='';
    while(!pageKey){data+=new TextDecoder().decode((await reader.read()).value);pageKey=/operator-page\ndata: ([a-f0-9-]+)\n/.exec(data)?.[1]}
    const sent=await post('/api/designer-delegate',reply);
    assert.equal(sent.response,true);
    await post('/api/designer-delegate',reply);
    await reader.cancel();pageKey=null;assert.equal(prompts,0);
    assert.equal(received.filter(message=>message.key===sent.key).length,1);
    assert.match(received.find(message=>message.key===sent.key).prompt,/请先核对这个回执/);
    assert.equal(ctl.get(run.id).interventions.find(item=>item.id===issue.id).kind,'audit');
    await post('/api/designer-duty/action',{id:run.id,token:grant.token,requestId:'audit',action:'audit',
      accepted:true,expectedPlanRev:1,note:'Verified report',evidence:['registered report']});
    const until=Date.now()+4500;
    const reportKey='designer-duty:'+grant.dutyId+':report';
    while(!received.some(message=>message.key===reportKey) && Date.now()<until) await new Promise(resolve=>setTimeout(resolve,25));
    assert.deepEqual(received.filter(message=>message.key.startsWith('designer-duty:')).map(message=>message.key),[reportKey]);
    assert.ok(received.every(message=>message.threadId===thread));
    const status=await post('/api/designer-duty/status',{id:run.id,token:grant.token});
    assert.equal(status.state,'audit');
    assert.match(status.report,/registered report/);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    ctl.close();
  }
});

test('DAG changes wake the browser and dispatch independent tasks while a sibling is active',async()=>{
  let release;
  const slow=new Promise(resolve=>{release=resolve;});
  const task=id=>({id,title:id,instruction:'Submit evidence',criteria:'Evidence exists'});
  const runner=Object.assign(async (phase,context)=>{
    if(phase==='planner') return {plan:'Plan',tasks:[task('slow'),task('also-slow'),task('fast')]};
    if(phase==='actor' && context.task.id!=='fast') await slow;
    return phase==='actor' ? {report:'Evidence'} : {accepted:true,reason:'Verified'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner,{concurrency:Infinity});
  const server=serveFactory(ctl,{list:()=>[]},{manageDag:true});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const abort=new AbortController();
  const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(3000)]);
  try {
    const stream=await fetch(base+'/api/run-events',{signal});
    assert.match(stream.headers.get('content-type'),/^text\/event-stream/);
    const reader=stream.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value),/event: change/);
    const run=ctl.submit({title:'Event service',design:'# Goal\n\nDeliver evidence',mode:'live'});
    async function nextState(predicate) {
      for(;;) {
        const snapshot=ctl.get(run.id);
        if(predicate(snapshot)) return snapshot;
        assert.equal((await reader.read()).done,false);
      }
    }
    const snapshot=await nextState(value=>value.plans.at(-1)?.tasks.find(item=>item.id==='fast')?.state==='accepted');
    assert.equal(snapshot.plans.at(-1).tasks.find(item=>item.id==='slow').state,'acting');
    assert.equal(snapshot.plans.at(-1).tasks.find(item=>item.id==='also-slow').state,'acting');
    release();
    await nextState(value=>value.state==='audit');
  } finally {
    release();
    abort.abort();
    await new Promise(resolve=>server.close(resolve));
    ctl.close();
  }
});

test('explicit provider output ceilings block once and explain how to resume',async()=>{
  const runners=createRunners({fetcher:async(_url,request)=>{
    const body=JSON.parse(request.body);
    if(body.max_tokens) return Response.json({error:{message:'max_tokens must be between 1 and 4096'}},{status:400});
    return Response.json({choices:[{message:{content:JSON.stringify({plan:'Plan',tasks:[
      {id:'report',title:'Report',instruction:'Write a report',criteria:'Report contains evidence'},
    ]})}}]});
  }});
  runners.configure('deepseek',{key:'fixture'});
  const ctl=openController(':memory:',runners.run);
  try {
    ctl.configureDispatch({roles:{planner:{provider:'deepseek'},actor:{protection:{rounds:150,tokens:110_000_000}}}});
    assert.equal(ctl.settings().roles.actor.protection.rounds,150);
    const {id}=ctl.submit({title:'Provider ceiling fixture',design:'Check reporting',mode:'live'},runners.list());
    await ctl.drain();
    await ctl.drain();
    const run=ctl.get(id);
    assert.equal(run.state,'waiting',run.notice);
    assert.equal(run.humanBlock.code,'provider-request-limit');
    assert.equal(run.interventions.length,1);
    assert.match(run.interventions[0].reason,/4096.*Token.*降低/);
    assert.equal(run.plans[0].tasks[0].attempts.length,1);
  } finally {ctl.close();}
});

test('protected run accepts only a scoped Designer grant for a bound mutation',async()=>{
  const designer='00000000-0000-7000-8000-000000000108';
  const runner=Object.assign(async phase=>phase==='planner'
    ? {plan:'Plan',tasks:[{id:'report',title:'Report',instruction:'Check',criteria:'Evidence'}]}
    : phase==='actor' ? {report:'Evidence'} : {accepted:true,reason:'Verified'},{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[designer,'Designer']])});
  const run=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'Design'});
  const {token}=ctl.startDesignerDuty({id:run.id,designerThreadId:designer,minutes:10});
  await ctl.drain();
  let authorized=false;
  const server=serveFactory(ctl,{list:()=>[]},{requireDesignerGrant:true,confirmOperator:async()=>authorized});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const post=(path,value)=>fetch(base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  try {
    assert.equal((await fetch(base+'/api/runs')).status,200);
    const initial=ctl.settings();
    const changes={maxRedoes:initial.maxRedoes+1};
    assert.equal((await post('dispatch',changes)).status,403);
    assert.deepEqual(ctl.settings(),initial);
    authorized=true;
    assert.equal((await post('dispatch',changes)).status,200);
    assert.deepEqual(ctl.settings(),{...initial,...changes});
    authorized=false;
    assert.equal((await post('designer-duty/start',{id:run.id,designerThreadId:designer,minutes:10})).status,403);
    assert.equal((await post('audit',{id:run.id,planRev:1,accepted:true,note:'Forged',designerThreadId:designer})).status,403);
    authorized=true;
    assert.equal((await post('submit',{id:'decoy',previousId:run.id,design:'replace'})).status,403);
    assert.equal((await post('designer-duty/start',{id:run.id,designerThreadId:designer})).status,403);
    const decision={id:run.id,requestId:'audit-1',action:'audit',expectedPlanRev:1,
      accepted:true,note:'Verified evidence',evidence:['report']};
    assert.equal((await post('designer-duty/action',{...decision,token:'not-a-grant'})).status,400);
    assert.equal(ctl.get(run.id).state,'audit');
    assert.equal((await post('designer-duty/action',{...decision,token})).status,200);
    assert.equal(ctl.get(run.id).state,'done');
  } finally {await new Promise(resolve=>server.close(resolve));ctl.close();}
});

test('Critic wall-clock expiry asks Designer and retries Critic without rerunning Actor',async()=>{
  let actorCalls=0,criticCalls=0,plannerCalls=0;
  const runner=Object.assign(async(phase,_context,_provider,{signal}={})=>{
    if(phase==='planner') {
      plannerCalls++;
      return {plan:'Plan',tasks:[{id:'review',title:'Review',instruction:'Submit',criteria:'Evidence'}]};
    }
    if(phase==='actor') {
      actorCalls++;
      return {report:'Evidence'};
    }
    if(++criticCalls===1) await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    return {accepted:true,reason:'Verified'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  const keepAlive=setTimeout(()=>{},5000);
  try {
    ctl.configureDispatch({roles:{critic:{protection:{seconds:1}}}});
    const {id}=ctl.submit({title:'Timeout fixture',design:'Check review recovery',mode:'live'});
    await ctl.drain();
    const blocked=ctl.get(id);
    const plan=blocked.plans[0];
    assert.equal(plan.tasks[0].state,'transport_wait');
    assert.equal(blocked.interventions[0].kind,'transport');
    ctl.retryTask({id,planRev:plan.rev,taskId:'review',attemptId:plan.tasks[0].attempts.at(-1).id});
    await ctl.drain();
    assert.equal(ctl.get(id).state,'audit');
    assert.deepEqual([plannerCalls,actorCalls,criticCalls],[1,1,2]);
  } finally {clearTimeout(keepAlive);ctl.close();}
});

test('reading the workbench projects a renamed Designer without saving or waking dispatch',async()=>{
  const designer='00000000-0000-7000-8000-000000000108';
  const titles=new Map([[designer,'Original name']]);
  const ctl=openController(':memory:',()=>{throw Error('Unexpected dispatch');},{designerTitles:titles});
  const run=ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'Design'});
  let writes=0;
  const unsubscribe=ctl.subscribeChanges(()=>writes++);
  const server=serveFactory(ctl,{list:()=>[]},{refreshDesignerNames:()=>titles});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    titles.set(designer,'New visible name');
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/runs');
    const [visible]=await response.json();
    assert.equal(visible.designerName,'New visible name');
    assert.equal(ctl.get(run.id).designerName,'Original name');
    assert.equal(ctl.get(run.id).state,'planning');
    assert.equal(writes,0);
  } finally {unsubscribe();await new Promise(resolve=>server.close(resolve));ctl.close();}
});

test('portal registers an independently authenticated factory without a TCP listener',{skip:process.platform!=='win32'},async()=>{
  const {projectFactories,factoryPipePath}=await import('../src/project-factories.mjs');
  const {request}=await import('node:http');
  const {randomUUID}=await import('node:crypto');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const designer='00000000-0000-7000-8000-000000000108';
  const pipe='factory-test-'+randomUUID(),pipeToken='a'.repeat(64);
  const identity={instance:'private-fixture',pipe,owner:designer,database:'b'.repeat(64),candidate:'c'.repeat(64),merge:'d'.repeat(64)};
  const directory=mkdtempSync(join(tmpdir(),'factory-pipe-'));
  const ctl=openController(':memory:',()=>{},{designerTitles:new Map([[designer,'Designer']])});
  ctl.submitDesignerDesign({designerThreadId:designer,expectedPlanRev:0,design:'Fixture'});
  const child=serveFactory(ctl,{list:()=>[]},{pipeToken,factoryIdentity:identity});
  await new Promise(resolve=>child.listen(factoryPipePath(pipe),resolve));
  try {
    const unauthorized=await new Promise((resolve,reject)=>{
      const req=request({socketPath:factoryPipePath(pipe),path:'/api/runs',headers:{host:'factory-pipe'}},response=>{
        response.resume();resolve(response.statusCode);
      });
      req.on('error',reject);req.end();
    });
    assert.equal(unauthorized,403);
    const registry=projectFactories({identity:{port:4191},profiles:[{...identity,label:'Designer',designerThreadId:designer,pipeToken}],
      registry:join(directory,'registered.json')});
    await registry.register({designerThreadId:designer});
    const [entry]=await registry.list();
    assert.equal(entry.online,true);
    assert.equal(entry.runs.length,1);
    const response=await registry.forward(designer,'/api/runs','GET',undefined,AbortSignal.timeout(1000));
    assert.equal((await response.json())[0].designerThreadId,designer);
  } finally {await new Promise(resolve=>child.close(resolve));ctl.close();rmSync(directory,{recursive:true,force:true});}
});

test('workbench grant is scoped to one live page and only routing and task feedback',async()=>{
  const runners=createRunners(),ctl=openController(':memory:',runners.run);
  const prompts=[];
  const server=serveFactory(ctl,runners,{confirmOperator:async(message,options)=>{
    prompts.push({message,page:options.page});return prompts.length===1;
  }});
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const base='http://127.0.0.1:'+server.address().port+'/api/';
  const stop=new AbortController();
  const page=async()=>{
    const stream=await fetch(base+'run-events',{signal:stop.signal});
    const reader=stream.body.getReader();
    let text='';
    while(!text.includes('operator-page')) text+=new TextDecoder().decode((await reader.read()).value);
    return text.match(/operator-page\ndata: ([\w-]+)/)[1];
  };
  const post=(path,key,body={})=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',
    'X-Factory-Page':key},body:JSON.stringify(body)}).then(r=>r.status);
  try{
    const first=await page(),second=await page();
    assert.equal(await post('dispatch',first,{maxRedoes:4}),200);
    assert.equal(prompts[0].page,true);
    assert.match(prompts[0].message,/连接断开/);
    assert.equal(await post('dispatch',first,{maxRedoes:5}),200);
    assert.equal(ctl.settings().maxRedoes,5);
    assert.equal(await post('task-feedback',first),400);
    assert.equal(prompts.length,1);
    assert.equal(await post('dispatch',second,{maxRedoes:6}),403);
    assert.equal(await post('dispatch',second,{maxRedoes:6}),403);
    assert.equal(await post('connections',first),403);
    assert.equal(await post('audit',first),403);
    stop.abort();
    await new Promise(resolve=>setTimeout(resolve,50));
    assert.equal(await post('dispatch',first,{maxRedoes:7}),403);
    assert.equal(ctl.settings().maxRedoes,5);
  }finally{stop.abort();server.closeAllConnections();server.close();ctl.close()}
});

test('approval tolerates a notification timer tick but rejects changed evidence and delivery state',async()=>{
  const ctl=openController(':memory:',()=>{});
  const run={candidateHead:'base',designerInboxReceipts:[{state:'unconfirmed',reconcileAfter:1}]};
  let update,accepted=0;
  const server=serveFactory({...ctl,get:()=>structuredClone(run),retryTask:()=>({accepted:++accepted})},{list:()=>[]},
    {confirmOperator:async()=>{update();return true;}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const post=()=>fetch(base+'/api/retry-task',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({id:'test'})});
  try{
    update=()=>run.designerInboxReceipts[0].reconcileAfter++;
    assert.equal((await post()).status,200);
    update=()=>run.candidateHead='changed';
    assert.equal((await post()).status,400);
    update=()=>run.designerInboxReceipts[0].state='delivered';
    assert.equal((await post()).status,400);
    assert.equal(accepted,1);
  }finally{server.close();ctl.close();}
});
