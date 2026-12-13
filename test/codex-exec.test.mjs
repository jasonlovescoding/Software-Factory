import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { codexExecArgs } from '../src/codex-exec.mjs';
import { runCodex } from '../src/runners.mjs';
import { openController } from '../src/controller.mjs';

const refusal = {type:'item.completed',item:{type:'command_execution',exit_code:1,
  aggregated_output:'This thread is configured to ask a human for approval; client approval request failed; synthetic confidential payload'}};
const report = [
  {type:'item.completed',item:{type:'agent_message',text:'{"report":"Report in spite of failure"}'}},
  {type:'turn.completed',usage:{}},
];
const outcome = (events,stderr='',code=0)=>({stdout:events.map(x=>JSON.stringify(x)).join('\n'),stderr,code});

test('Planner receives verified attachment bytes in the isolated Codex invocation',async()=>{
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXCcAAAAASUVORK5CYII=','base64');
  let photo;
  await runCodex('gpt-6.2-sol','planner','replan',undefined,{
    images:[{bytes,extension:'.png'}],
    command:async args=>{
      assert.deepEqual(args.slice(-2),['--','-']);
      photo=args.find(arg=>arg.startsWith('--image=')).slice('--image='.length);
      assert.deepEqual(readFileSync(photo),bytes);
      return outcome(report);
    },
  });
  assert.equal(existsSync(photo),false);
});

test('explicit Windows write sandbox, unchanged report mode, no escalation arguments',()=>{
  const args=codexExecArgs('gpt-6.2-sol','actor','medium',{write:true,platform:'win32'});
  assert.deepEqual(args.slice(0,3),['--ask-for-approval','never','exec']);
  assert.ok(args.includes('--ignore-user-config'));
  assert.equal(args[args.indexOf('--sandbox')+1],'workspace-write');
  assert.ok(args.includes('windows.sandbox="elevated"'));
  assert.ok(!args.some(arg=>arg.includes('bypass') || arg.includes('full-access')));
  const readonly=codexExecArgs('gpt-6.2-sol','planner',undefined,{platform:'win32'});
  assert.equal(readonly[readonly.indexOf('--sandbox')+1],'read-only');
  assert.ok(!readonly.some(arg=>arg.startsWith('windows.sandbox')));
});

test('approval-failed Actor report remains a failure and Controller records only safe diagnostics',async()=>{
  const runner=Object.assign(async phase=>{
    if(phase==='planner') return {plan:'# Plan',tasks:[{id:'case',title:'Case',instruction:'Edit candidate',criteria:'File change'}]};
    return runCodex('gpt-6.2-sol','actor','probe','medium',{
      workspace:process.cwd(),write:true,command:async()=>outcome([refusal,...report]),
    });
  },{available:()=>true});
  const ctl=openController(':memory:',runner);
  try {
    const run=ctl.submit({title:'Diagnose',design:'Candidate smoke'});
    await ctl.drain();
    const state=ctl.get(run.id), task=state.plans[0].tasks[0];
    assert.equal(state.state,'waiting');
    assert.equal(task.report,undefined);
    assert.equal(task.attempts[0].diagnostic.code,'approval-required');
    assert.match(state.notice,/命令未获准执行/);
    assert.doesNotMatch(JSON.stringify(state),/synthetic confidential payload/);
  } finally {ctl.close();}
});

test('missing Windows provisioning is distinct from approval refusal and reports still work',async()=>{
  await assert.rejects(runCodex('gpt-6.2-sol','actor','probe',undefined,{
    workspace:process.cwd(),write:true,
    command:async()=>outcome([],'windows sandbox failed: app runtime provisioning service is unavailable; refusing helper fallback',1),
  }), error=>error.diagnostic.code==='windows-sandbox-runtime-unavailable');
  const response=await runCodex('gpt-6.2-sol','actor','report',undefined,{command:async()=>outcome(report)});
  assert.equal(response.report,'Report in spite of failure');
});
test('Codex telemetry counts CLI turns and completed tool items without logging their contents',async()=>{
  const events=[
    {type:'thread.started',thread_id:'private-thread'},
    {type:'turn.started'},
    {type:'item.started',item:{type:'command_execution'}},
    {type:'item.completed',item:{type:'command_execution',aggregated_output:'private output'}},
    {type:'item.completed',item:{type:'mcp_tool_call',arguments:'private arguments'}},
    ...report,
  ];
  const result=await runCodex('gpt-6.2-sol','actor','中文',undefined,{command:async()=>outcome(events)});
  assert.equal(result.request.promptChars,2);
  assert.equal(result.request.promptBytes,6);
  assert.equal(result.request.sessions,1);
  assert.equal(result.request.turnsCompleted,1);
  assert.equal(result.request.toolItems.command_execution,1);
  assert.equal(result.request.toolItems.mcp_tool_call,1);
  assert.ok(Number.isInteger(result.request.durationMs));
  assert.doesNotMatch(JSON.stringify(result.request),/private/);
});
