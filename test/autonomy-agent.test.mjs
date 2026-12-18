import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {tmpdir} from 'node:os';
import {runAgent} from '../src/autonomy/agent.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), '自主会话-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const workspace = join(root, 'candidate'), archive = join(root, 'archive');
  mkdirSync(workspace);
  const events = [];
  const options = {
    workspace, archive, model:'gpt-6.3-astra', effort:'medium', prompt:'改好后看图',
    codexPath:process.execPath, onEvent:event => events.push(event),
  };
  const read = name => readFileSync(join(archive, 'agent-'+name), 'utf8');
  return {options, events, read, result:() => JSON.parse(read('result.json'))};
}

const usage = {input_tokens:123, output_tokens:17, cached_input_tokens:120, reasoning_output_tokens:5};
const thread = {type:'thread.started',thread_id:'abc'};
const start = {type:'turn.started'};
const progress = {type:'item.completed',item:{type:'agent_message',text:'正在改',phase:'commentary'}};
const answer = {type:'item.completed',item:{type:'agent_message',text:'已交付',phase:'final_answer'}};
const complete = {type:'turn.completed',usage};
const emit = events => 'process.stdout.write(' + JSON.stringify(events.map(x => JSON.stringify(x)).join('\r\n')+'\r\n') + ');';

// Use the same pipes and process-tree cancellation as the real integration.
// The synthetic binary receives no credentials and never dispatches a model.
const cli = (script, inspect) => (bin, args, opts) => {
  inspect?.(args, opts);
  return spawn(bin, ['-e', 'let p=""; process.stdin.setEncoding("utf8").on("data",s=>p+=s).on("end",()=>{'+script+'});'], opts);
};

test('autonomous CLI has a private workspace, tool sandbox and one cumulative usage receipt', async t => {
  const {options, events, result, read} = fixture(t);
  const command = {type:'item.completed',item:{type:'command_execution',aggregated_output:'private output',status:'completed'}};
  const snapshot = {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:53,output_tokens:3}}}};
  const exec = cli(
    'if(p!=="改好后看图")process.exit(2);' + emit([thread, start, progress, command, snapshot, answer, complete]),
    (args, opts) => {
      assert.deepEqual(args.slice(0,3), ['--ask-for-approval','never','exec']);
      assert.equal(args[args.indexOf('--sandbox')+1], 'workspace-write');
      assert.equal(args[args.indexOf('--model')+1], options.model);
      for (const flag of ['--json','--ignore-user-config','--ephemeral','--skip-git-repo-check',
        'model_reasoning_effort="medium"','sandbox_workspace_write.network_access=false','web_search="disabled"']) {
        assert.ok(args.includes(flag),flag);
      }
      if (process.platform==='win32') assert.ok(args.includes('windows.sandbox="mxc"'));
      assert.equal(args.at(-1), '-');
      assert.equal(opts.shell, false);
      assert.equal(relative(options.workspace, opts.cwd), '');
      assert.ok(relative(opts.cwd,opts.env.TEMP).startsWith('.factory'));
      assert.equal(relative(opts.env.GIT_CEILING_DIRECTORIES,opts.cwd).split(/[\\/]/).length,1);
      assert.ok(!Object.keys(opts.env).filter(k=>k!=='GIT_CEILING_DIRECTORIES').some(name => /TOKEN|KEY|PASSWORD|SECRET|FACTORY_|NODE_OPTIONS|^CODEX_THREAD|^GIT_/i.test(name)));
    },
  );
  const receipt = await runAgent(options, exec);
  assert.deepEqual(receipt, {threadId:'abc',turns:1,text:'已交付',usage,viewImageCalls:0,attachedImages:[]});
  assert.equal(events.at(-3).usage.input_tokens,53);
  assert.deepEqual(events.at(-1).usage,usage);
  assert.doesNotMatch(JSON.stringify(events),/已交付|private output/);
  assert.match(read('events.jsonl'), /private output/);
  assert.deepEqual(result(), {ok:true, model:options.model, effort:options.effort, ...receipt});
  await assert.rejects(runAgent(options, exec), {code:'EEXIST'});
});

test('legacy fields and an unterminated final JSON line retain the last cumulative total', async t => {
  const {options} = fixture(t);
  const latest = {type:'turn.completed',usage:{
    prompt_tokens:123,completion_tokens:17,prompt_tokens_details:{cached_tokens:120},completion_tokens_details:{reasoning_tokens:5},
  }};
  const receipt = await runAgent(options,cli(
    emit([thread,start,answer,{type:'turn.completed',usage:{input_tokens:30,output_tokens:9}},start,
      {type:'item.completed',item:{type:'agent_message',text:'legacy'}}]) +
      'process.stdout.write(JSON.stringify(' + JSON.stringify(latest) + '));',
  ));
  assert.deepEqual(receipt, {threadId:'abc',turns:2,text:'legacy',usage,viewImageCalls:0,attachedImages:[]});
});

test('only genuine completed CLI view_image items count, never labels or shell output', async t => {
  const {options} = fixture(t);
  const item = {id:'item_6',type:'tool_call',tool:'view_image'};
  const counted = {type:'item.completed',item};
  const receipt = await runAgent(options,cli(emit([thread,start,progress,
    {type:'item.started',item}, counted, counted,
    {type:'item.completed',item:{...item,id:'item_7',status:'failed'}},
    {type:'item.completed',item:{type:'command_execution',aggregated_output:JSON.stringify(counted)}},
    answer,complete])));
  assert.equal(receipt.viewImageCalls,1);
  assert.ok(!receipt.viewed?.length);
});

function probeFixture(t) {
  const {options, result} = fixture(t);
  const dir = join(options.archive, 'probe');
  mkdirSync(dir, {recursive:true});
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXCcAAAAASUVORK5CYII=', 'base64');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  options.images = ['front.png','side.png'].map(file => ({file,sha256}));
  for (const {file} of options.images) writeFileSync(join(dir,file),bytes);
  return {dir,options,result};
}

test('only authenticated probe images enter the CLI as immutable inputs', async t => {
  const {dir,options,result} = probeFixture(t);
  const receipt = await runAgent(options,cli(emit([thread,start,answer,complete]), args => {
    assert.deepEqual(args.slice(-4), ['--image='+join(dir,'front.png'),'--image='+join(dir,'side.png'),'--','-']);
  }));
  assert.deepEqual(receipt.attachedImages,options.images);
  assert.deepEqual(result().attachedImages,options.images);
  assert.equal(receipt.viewImageCalls,0);
});

test('reject substituted, repeated, missing or outside images before dispatch', async t => {
  for (const alter of [{sha256:'0'.repeat(64)}, {file:'../front.png'}, {file:'missing.png'}, {file:'side.png'}]) {
    const {options} = probeFixture(t);
    Object.assign(options.images[0],alter);
    await assert.rejects(runAgent(options,()=>assert.fail('should not dispatch')), {code:'cli-images'});
  }
});

test('never attest to probe files changed during a run', async t => {
  const {dir,options,result} = probeFixture(t);
  await assert.rejects(runAgent(options,cli(emit([thread,start,answer,complete]),
    () => writeFileSync(join(dir,'front.png'),'tamper'))), {code:'cli-images', usage});
  assert.deepEqual(result().attachedImages,[]);
});

for (const [scenario, stream, code] of [
  ['commentary only',[thread,start,progress,complete], 'cli-interrupted'],
  ['no completed turn',[thread,start,answer], 'cli-interrupted'],
  ['later failed turn',[thread,start,answer,complete,start,{type:'turn.failed',usage}], 'cli-interrupted'],
  ['no complete usage',[thread,start,answer,{type:'turn.completed',usage:{}}], 'cli-usage'],
  ['interim counts only',[thread,start,{type:'token_count',usage},answer,{type:'turn.completed'}], 'cli-usage'],
  ['impossible cache total',[thread,start,answer,{type:'turn.completed',usage:{...usage,cached_input_tokens:200}}], 'cli-usage'],
]) {
  test('never deliver with ' + scenario, async t => {
    const {options,result} = fixture(t);
    await assert.rejects(runAgent(options,cli(emit(stream))), {code});
    const receipt = result();
    assert.equal(receipt.ok,false);
    assert.equal(receipt.code,code);
    assert.ok(!receipt.text);
  });
}

test('malformed JSON or a nonzero CLI exit never publishes a plausible answer', async t => {
  const {options,result} = fixture(t);
  await assert.rejects(runAgent(options,cli(emit([thread,start,answer,complete]) + 'process.stdout.write("{bad json");')),
    {code:'cli-protocol', usage});
  assert.deepEqual(result().usage,usage);
  const second = fixture(t);
  await assert.rejects(runAgent(second.options,cli('process.stderr.write("private error");'+emit([thread,start,answer,complete])+'process.exitCode=1;')),
    {code:'cli-interrupted', usage});
  assert.equal(second.read('stderr.txt'),'private error');
});

test('cancelling an active CLI also ends its child process and retains known usage', {timeout:20000}, async t => {
  const {options, result, read} = fixture(t);
  const ac = new AbortController();
  options.signal = ac.signal;
  options.onEvent = event => { if (event.type==='token_count') ac.abort(); };
  const script = [
    'const child=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",windowsHide:true});',
    'process.stderr.write(String(child.pid));',
    emit([thread,start,{type:'token_count',info:{total_token_usage:usage}}]),
    'setInterval(()=>{},1000);',
  ].join('');
  await assert.rejects(runAgent(options, cli(script)), {code:'aborted', usage, threadId:'abc',turns:0});
  assert.equal(result().ok,false);
  const childPid = Number(read('stderr.txt'));
  assert.ok(childPid>0);
  try {
    assert.throws(()=>process.kill(childPid,0), {code:'ESRCH'});
  } finally {
    try { process.kill(childPid,'SIGKILL'); } catch {}
  }
});

test('invalid workspace or cancellation never dispatches a model', async t => {
  const {options} = fixture(t);
  const never = () => assert.fail('should not spawn');
  await assert.rejects(runAgent({...options,signal:AbortSignal.abort()}, never), {code:'aborted'});
  const second = fixture(t).options;
  await assert.rejects(runAgent({...second,archive:second.workspace}, never), {code:'workspace'});
  mkdirSync(join(second.workspace,'.git'));
  await assert.rejects(runAgent(second, never), {code:'workspace'});
  const third = fixture(t).options;
  await assert.rejects(runAgent({...third,codexPath:'./codex'}, never), {code:'cli-spawn'});
});
