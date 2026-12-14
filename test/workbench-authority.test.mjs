import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {openController} from '../src/controller.mjs';
import {createRunners} from '../src/runners.mjs';
import {serveFactory} from '../src/server.mjs';
test('Designer advice, operator reply and evidence stay attached to one unresolved issue after reload',
  {skip:!process.env.FACTORY_TEST_CHROME || !process.env.FACTORY_TEST_PLAYWRIGHT},async()=>{
const {chromium}=createRequire(import.meta.url)(process.env.FACTORY_TEST_PLAYWRIGHT);
const owner=randomUUID();
const names=new Map([[owner,'独立 Designer']]);
let sessionName='独立 Designer';
const runner=Object.assign(async phase=>{
 if(phase==='planner') return {plan:'Check report',tasks:[{id:'river',title:'交付复核样例',instruction:'Return evidence',criteria:'Independent review'}]};
 if(phase==='actor') return {report:'# 原始交付\n\n固定响应的证据。'};
 throw Object.assign(new Error('评审输出达到上限'),{diagnostic:{code:'http-output-truncated'},request:{finishReason:'length'}});
},{available:()=>true});
const ctl=openController(':memory:',runner,{designerTitles:names});
const run=ctl.submitDesignerDesign({designerThreadId:owner,expectedPlanRev:0,design:'Check evidence'});
await ctl.drain();
const messages=[];
const server=serveFactory(ctl,createRunners(),{requireDesignerGrant:true,confirmOperator:async()=>true,
 designerSender:async message=>{
   messages.push(message);
   return {threadId:owner,turnId:randomUUID()};
 },refreshDesignerNames:()=>{
 names.set(owner,sessionName);
 ctl.syncDesignerNames();
}});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const b=await chromium.launch({executablePath:process.env.FACTORY_TEST_CHROME,headless:true});
try {
 const errors=[]; const page=await b.newPage(); page.on('pageerror',error=>errors.push(error.message)); page.setDefaultTimeout(5000);
 await page.goto('http://127.0.0.1:'+server.address().port);
 const overview=page.locator('.workbench-issue').filter({hasText:'交付复核样例'});
 await overview.getByRole('link',{name:'查看处理办法'}).click();
 const card=page.locator('.inbox-ticket.inbox-target');
 await card.getByText(/已通知 Designer/).waitFor();
 assert.equal(messages.length,1);
 const grant=JSON.parse(messages[0].prompt.match(/\{"id".*\}/)[0]);
 await card.getByText('推荐发给 Designer').click();
 await card.getByRole('textbox').fill('请保留还没发出的草稿');
 const result=await page.request.post(new URL('/api/designer-respond',page.url()).href,
   {data:{...grant,analysis:'原候选有效',suggestion:'仅复评原候选'}});
 assert.equal(result.status(),200);
 await card.getByText(/仅复评原候选/).waitFor();
 assert.equal(await card.getByRole('textbox').inputValue(),'请保留还没发出的草稿');
 await card.getByRole('textbox').fill('请复评同一份报告');
 await card.getByRole('button',{name:'发送给 Designer'}).click();
 await card.getByText(/你的回应已送达/).waitFor();
 await page.reload();
 await card.getByText(/你的回应已送达/).waitFor();
 assert.equal(messages.length,2);
 assert.match(messages[1].prompt,/请复评同一份报告/);
 assert.equal(ctl.get(run.id).interventions[0].id,grant.interventionId);
 assert.equal(await card.getByRole('button',{name:'发送给 Designer'}).count(),0);
 const [report]=await Promise.all([page.waitForEvent('popup'),card.getByRole('link',{name:/查看最新交付报告/}).click()]);
 await report.locator('.reading-page').getByText('原始交付',{exact:true}).waitFor({timeout:5000});
 await report.reload();
 await report.locator('.reading-page').getByText('原始交付',{exact:true}).waitFor({timeout:5000});
 await report.close();
 sessionName='Designer 改名后的名称';
 await page.reload();
 await page.locator('.designer-session-tag').filter({hasText:sessionName}).first().waitFor();
 assert.ok(page.url().includes(run.id));
 assert.deepEqual(errors,[]);
} finally {
 await b.close(); await new Promise(resolve=>server.close(resolve)); ctl.close();
}

});

test('operator pause survives refresh, resume only releases dispatch and Audit still needs a decision',
  {skip:!process.env.FACTORY_TEST_CHROME || !process.env.FACTORY_TEST_PLAYWRIGHT},async()=>{
  const {chromium}=createRequire(import.meta.url)(process.env.FACTORY_TEST_PLAYWRIGHT);
  const owner=randomUUID();
  const phases=[];
  const runner=Object.assign(async phase=>{
    phases.push(phase);
    if(phase==='planner') return {plan:'Check',tasks:[{id:'task',title:'检查证据',instruction:'Check',criteria:'Evidence'}]};
    return phase==='actor' ? {report:'Evidence'} : {accepted:true,reason:'Verified'};
  },{available:()=>true});
  const ctl=openController(':memory:',runner,{designerTitles:new Map([[owner,'Testing']])});
  const run=ctl.submitDesignerDesign({designerThreadId:owner,expectedPlanRev:0,design:'Verify'});
  await ctl.tick();
  const approvals=[];
  const server=serveFactory(ctl,createRunners(),{confirmOperator:async message=>{approvals.push(message);return true;}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({executablePath:process.env.FACTORY_TEST_CHROME,headless:true});
  try {
    const page=await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto('http://127.0.0.1:'+server.address().port+'/?run='+run.id);

    for(const value of ['验收实例','']){
      await page.getByText('改名',{exact:true}).click();
      await page.locator('#instance-title').fill(value);
      await page.locator('#rename-instance button[type=submit]').click();
      await page.waitForSelector('#rename-instance:not([open])',{state:'attached'});
      await page.reload();
      await page.locator('.instance-heading h1').filter({hasText:value||'Testing'}).waitFor();
      assert.equal(ctl.get(run.id).designerThreadId,owner);
    }
    await page.getByRole('button',{name:'Ⅱ 暂停'}).click();
    const card=page.locator('.inbox-ticket').filter({hasText:'已暂停后续派工'});
    await card.waitFor();
    await page.reload();
    await card.waitFor();
    await ctl.drain();
    assert.deepEqual(phases,['planner']);
    await page.getByRole('button',{name:'▶ 继续'}).click();
    await card.waitFor({state:'detached'});
    await ctl.drain();
    await page.locator('.inbox-ticket').filter({hasText:'最终 Audit'}).waitFor();
    assert.deepEqual(phases,['planner','actor','critic']);
    assert.equal(approvals.length,0);
    assert.equal(ctl.get(run.id).state,'audit');
  } finally {
    await browser.close();
    await new Promise(resolve=>server.close(resolve));
    ctl.close();
  }
});
test('direct workbench Save needs no desktop prompt even after reload', {skip:!process.env.FACTORY_TEST_CHROME || !process.env.FACTORY_TEST_PLAYWRIGHT},async()=>{
  const {chromium}=createRequire(import.meta.url)(process.env.FACTORY_TEST_PLAYWRIGHT);
  const providers=createRunners();
  const ctl=openController(':memory:',providers.run,{applyStartupDefaults:true});
  const prompts=[];
  const server=serveFactory(ctl,providers,{confirmOperator:async (message,options)=>{prompts.push(options.page);return true}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const b=await chromium.launch({executablePath:process.env.FACTORY_TEST_CHROME,headless:true});
  try{
    const p=await b.newPage();p.setDefaultTimeout(4000);
    await p.goto('http://127.0.0.1:'+server.address().port);
    for(const count of [2,1]){
      await p.locator('#settings').click();
      const button=p.locator('#saveDispatch');
      await button.waitFor();
      assert.equal(await button.innerText(),'保存');
      await p.click('[data-pane="services"]');
      await p.waitForSelector('#visionModel');
      assert.equal(await p.locator('#visionModel').inputValue(),count===2?'deepseek-flash':'');
      await p.locator('#visionModel').selectOption(count===2?'':'Qwen/Qwen3.5-35B-A3B');
      await Promise.all([p.waitForResponse(r=>r.url().endsWith('/api/dispatch')&&r.request().method()==='POST'),p.click('#saveLadder')]);
      await p.waitForFunction(()=>document.querySelector('#ladderStatus').textContent.includes('视觉模型已保存'));
      await p.click('[data-pane="routing"]');
      for(let i=0;i<count;i++){
        const response=p.waitForResponse(r=>r.url().endsWith('/api/dispatch')&&r.request().method()==='POST');
        await button.click();assert.equal((await response).status(),200);
      }
      await p.reload();
    }
    assert.deepEqual(prompts,[]);
  }finally{await b.close();server.close();ctl.close()}
});

test('live workbench grants and revokes without an external prompt, other callers cannot grant',{skip:!process.env.FACTORY_TEST_CHROME||!process.env.FACTORY_TEST_PLAYWRIGHT},async()=>{
 const owner=randomUUID(),providers=createRunners(),ctl=openController(':memory:',providers.run,{designerTitles:new Map([[owner,'Test']])});
 const run=ctl.submitDesignerDesign({designerThreadId:owner,expectedPlanRev:0,design:'Example'});
 const chatDuty={runId:run.id,designerThreadId:owner,enabledAt:new Date().toISOString()};
 const server=serveFactory(ctl,providers,{chatDuty,sessionManager:{list:()=>[{threadId:owner}]}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 const {chromium}=createRequire(import.meta.url)(process.env.FACTORY_TEST_PLAYWRIGHT);
 const browser=await chromium.launch({executablePath:process.env.FACTORY_TEST_CHROME,headless:true});
 try{
   const p=await browser.newPage();p.setDefaultTimeout(5000);
   const url=base+'/api/designer-window';
   const body=JSON.stringify({id:run.id,threadId:owner,minutes:60,scopes:['audit']});
   const raw=headers=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...headers},body});
   assert.equal((await raw({})).status,403);
   assert.equal((await raw({'sec-fetch-site':'same-origin'})).status,409);
   await p.goto(base+'/?run='+run.id);
   await p.locator('.grant-open').click();
   await p.locator('dialog input[value=audit]').check();
   const post=async selector=>{
     const [res]=await Promise.all([p.waitForResponse(r=>r.url()===url),selector.click()]);
     assert.equal(res.status(),200,await res.text());
   };
   await post(p.getByRole('button',{name:'确认授权'}));
   const grant=ctl.get(run.id).authorityWindow;
   assert.deepEqual(grant.scopes,['audit']);assert.equal(Date.parse(grant.deadline)-Date.parse(grant.startedAt),36000000);
   await p.reload();
   await post(p.getByRole('button',{name:'撤销授权'}));
   assert.ok(ctl.get(run.id).authorityWindow.revokedAt);
   await p.locator('.grant-open').click();
   await post(p.getByRole('button',{name:'确认授权'}));
   assert.deepEqual(ctl.get(run.id).authorityWindow.scopes,[]);
   await p.getByText('值守中 · 无额外权限',{exact:false}).waitFor();
 }finally{await browser.close();server.closeAllConnections();server.close();ctl.close()}
});

test('new feature starts with a name, survives refresh and first submission binds Designer',{skip:!process.env.FACTORY_TEST_CHROME},async t=>{
 const {SessionManager}=await import('../src/session-manager.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const directory=mkdtempSync((await import('node:os')).tmpdir()+'/feature-');
 const manager=new SessionManager({directory,model:'fake',open:()=>({notify(){},close(){},async request(method){if(method==='thread/start')return {thread:{id:randomUUID()}};return {};}})});
 const ctl=openController(':memory:',Object.assign(async()=>{throw Error('unexpected model call')},{available:()=>true}));
 const server=serveFactory(ctl,{list:()=>[]},{sessionManager:manager,factoryIdentity:{owner:randomUUID()}});
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
 const b=await createRequire(import.meta.url)(process.env.FACTORY_TEST_PLAYWRIGHT).chromium.launch({executablePath:process.env.FACTORY_TEST_CHROME});
 t.after(async()=>{await b.close();server.close();manager.close();ctl.close();rmSync(directory,{recursive:true,force:true});});
 const page=await b.newPage();page.setDefaultTimeout(4000);
 page.on('pageerror',e=>console.error(e.message));
 const home='http://127.0.0.1:'+server.address().port;
 await page.goto(home);await page.waitForSelector('.registry');
 await page.click('#create');await page.fill('#create-feature input','新场景');
 await page.click('#create-feature button[type=submit]');
 await page.waitForSelector('.hosted-frame');await page.reload();
 await page.frameLocator('.hosted-frame').locator('#draft').waitFor();
 assert.equal(ctl.list().length,0);
 await page.goto(home);await page.getByText('新场景',{exact:true}).click();
 await page.getByRole('button',{name:'提交设计',exact:true}).click();
 await page.fill('#design','# 设计\n- SC-1 输出对照');
 await page.click('#submitForm button[type=submit]');
 await page.waitForFunction(()=>location.search.startsWith('?run=')||document.querySelector('#submitError').textContent);
 assert.equal(ctl.list().length,1,await page.textContent('#submitError'));
 assert.equal(manager.list()[0].runId,ctl.list()[0].id);
 assert.equal(ctl.list()[0].designRev,1);
});
