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
 if(phase==='planner') return {plan:'Check report',tasks:[{id:'river',title:'柴桑复核样例',instruction:'Return evidence',criteria:'Independent review'}]};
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
 const overview=page.locator('.workbench-issue').filter({hasText:'柴桑复核样例'});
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
 await card.getByRole('button',{name:'查看最新交付报告'}).click();
 await page.locator('#detail[open] .delivery-evidence').getByText('原始交付',{exact:true}).waitFor();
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
    page.once('dialog',dialog=>dialog.accept('先核对原始资料'));
    await page.getByRole('button',{name:'暂停派工'}).click();
    const card=page.locator('.inbox-ticket').filter({hasText:'先核对原始资料'});
    await card.waitFor();
    await page.reload();
    await card.waitFor();
    await ctl.drain();
    assert.deepEqual(phases,['planner']);
    await card.getByRole('button',{name:'解除暂停'}).click();
    await card.waitFor({state:'detached'});
    await ctl.drain();
    await page.locator('.inbox-ticket').filter({hasText:'最终 Audit'}).waitFor();
    assert.deepEqual(phases,['planner','actor','critic']);
    assert.equal(approvals.length,2);
    assert.equal(ctl.get(run.id).state,'audit');
  } finally {
    await browser.close();
    await new Promise(resolve=>server.close(resolve));
    ctl.close();
  }
});
test('routing Save reuses the approved page until reload', {skip:!process.env.FACTORY_TEST_CHROME || !process.env.FACTORY_TEST_PLAYWRIGHT},async()=>{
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
      for(let i=0;i<count;i++){
        const response=p.waitForResponse(r=>r.url().endsWith('/api/dispatch')&&r.request().method()==='POST');
        await button.click();assert.equal((await response).status(),200);
      }
      await p.reload();
    }
    assert.deepEqual(prompts,[true,true]);
  }finally{await b.close();server.close();ctl.close()}
});
