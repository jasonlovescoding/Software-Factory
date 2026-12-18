import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { codexExecutionDiagnostic } from '../codex-exec.mjs';

const windows = process.platform === 'win32';
const failure = (code, message) => Object.assign(new Error(message), {code});
const isInside = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

// A task can provide source code, never its own executable/configuration or the
// Controller's credentials. In particular don't let Windows search cwd for codex.exe.
function launchSettings(workspace, codexPath) {
  const paths = (process.env.PATH ?? '').split(delimiter).filter(dir => {
    if (!isAbsolute(dir)) return false;
    try { return !isInside(workspace, realpathSync.native(dir)); } catch { return false; }
  });
  const bin = codexPath ?? paths.map(dir => join(dir, windows ? 'codex.exe' : 'codex')).find(existsSync);
  if (!bin || !isAbsolute(bin) || !existsSync(bin) || isInside(workspace, bin)
      || isInside(workspace, realpathSync.native(bin)) || !statSync(bin).isFile()) {
    throw failure('cli-spawn', '请提供工作区外可用的 Codex CLI 绝对路径');
  }
  const env = {};
  for (const name of [
    'HOME','USER','USERPROFILE','HOMEDRIVE','HOMEPATH','USERNAME','USERDOMAIN','LANG','LC_ALL',
    'SYSTEMROOT','WINDIR','COMSPEC','PATHEXT','APPDATA','LOCALAPPDATA','ProgramData',
    'ProgramFiles','ProgramFiles(x86)','ProgramW6432','CommonProgramFiles','PROCESSOR_ARCHITECTURE',
    'CODEX_HOME','CODEX_POWERSHELL_PATH','CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY','CODEX_WINDOWS_REGISTERED_CORE',
  ]) if (process.env[name]) env[name] = process.env[name];

  const scratch = join(workspace, '.factory');
  mkdirSync(scratch, {recursive:true});
  if (lstatSync(scratch).isSymbolicLink()) throw failure('workspace', '临时目录不得为链接');
  const temp = mkdtempSync(join(scratch, 'tmp-'));
  return {bin, env:{...env, GIT_CEILING_DIRECTORIES:dirname(workspace), PATH:paths.join(delimiter), TEMP:temp, TMP:temp, TMPDIR:temp}};
}

// A fixed probe runs on the frozen candidate before Critic dispatch. Only pass
// those trusted bytes, never a path chosen by the model in its writable copy.
function probeImages(archive, images = []) {
  if (!Array.isArray(images)) throw failure('cli-images', '无效图片清单');
  const root = join(archive, 'probe');
  const seen = new Set();
  return images.map(({file,sha256}) => {
    if (typeof file !== 'string' || !/^[a-z0-9_-]+\.png$/i.test(file) || seen.has(file.toLowerCase())) {
      throw failure('cli-images', '仅允许本次探针登记且不重复的 PNG');
    }
    seen.add(file.toLowerCase());
    const path = join(root,file);
    if (!existsSync(path) || !lstatSync(root).isDirectory() || !lstatSync(path).isFile()
        || lstatSync(path).nlink !== 1 || relative(path,realpathSync.native(path))) {
      throw failure('cli-images', '探针图片不存在或不是独立文件');
    }
    const bytes = readFileSync(path);
    if (bytes.subarray(0,8).toString('hex') !== '89504e470d0a1a0a' ||
        createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw failure('cli-images', '探针图片与收据不符');
    }
    return {file,sha256};
  });
}

function stopTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (windows) {
    const command = join(process.env.SystemRoot, 'System32', 'taskkill.exe');
    if (spawnSync(command, ['/PID', String(child.pid), '/T', '/F'], {stdio:'ignore', windowsHide:true}).status === 0) return;
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* process group already gone */ }
  }
  child.kill('SIGKILL');
}

// One fresh CLI thread per execution. Codex's total is cumulative: never add
// stream snapshots, cached input, or reasoning output to the final token count.
function usageOf(event) {
  const message = event.payload ?? event.msg ?? event;
  const total = message.info?.total_token_usage ?? event.usage ?? event.turn?.usage;
  if (!total) return {};
  const fields = {
    input_tokens:total.input_tokens ?? total.prompt_tokens,
    output_tokens:total.output_tokens ?? total.completion_tokens,
    cached_input_tokens:total.cached_input_tokens ?? total.input_tokens_details?.cached_tokens ?? total.prompt_tokens_details?.cached_tokens,
    reasoning_output_tokens:total.reasoning_output_tokens ?? total.output_tokens_details?.reasoning_tokens ?? total.completion_tokens_details?.reasoning_tokens,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, n]) => Number.isSafeInteger(n) && n >= 0));
}

function record(state, event) {
  if (typeof event?.type !== 'string') throw failure('cli-protocol', 'Codex CLI 回执缺少事件类型');
  const {type, item} = event;
  if (type === 'thread.started') state.threadId = event.thread_id ?? event.threadId;
  if (type === 'turn.started') {
    state.text = null;
    state.completed = false;
  }
  if (type === 'item.completed' && item?.type === 'agent_message' && (!item.phase || item.phase === 'final_answer')) {
    state.text = item.text;
  }
  // Current Codex CLI only reports a tool name and ID, not which PNG it opened.
  // A tool completion is diagnostic evidence, never an image SHA receipt.
  if (type === 'item.completed' && item?.type === 'tool_call' && item.tool === 'view_image'
      && typeof item.id === 'string' && item.id && !item.error
      && (!item.status || item.status === 'completed')) state.imageCalls.add(item.id);
  if (type === 'turn.completed') {
    state.turns++;
    state.completed = true;
    state.finalUsage = usageOf(event);
  }
  if (type === 'turn.failed') state.failed = true;
  if (type === 'turn.completed' || type === 'turn.failed' || type === 'error'
      || (event.payload ?? event.msg ?? event).type === 'token_count') {
    state.usage = {...state.usage, ...(type === 'turn.completed' ? state.finalUsage : usageOf(event))};
  }
  if (type === 'turn.failed' || type === 'error' ||
      (item?.type === 'command_execution' && item.status === 'failed')) {
    state.diagnostic ??= codexExecutionDiagnostic('', [event]);
  }
}

async function monitor(child, {signal, prompt, onEvent}, state, events, stderr) {
  let error;
  const stop = reason => {
    if (error) return;
    error = reason;
    stopTree(child);
  };
  const cancel = () => stop(failure('aborted', signal.reason?.name === 'Error' ?
    signal.reason.message : '本次自主执行已取消或到达时限'));
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => stop(failure('cli-spawn', 'Codex CLI 进程无法启动')));
  child.stdin.on('error', () => { state.inputFailed = true; });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    try {
      writeFileSync(stderr, chunk);
      state.diagnostic ??= codexExecutionDiagnostic(chunk, []);
    } catch (cause) { stop(cause); }
  });
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  child.stderr.on('error', stop);
  lines.on('error', stop);
  lines.on('line', line => {
    if (!line.trim()) return;
    try {
      writeFileSync(events, line + '\n');
      let event;
      try { event = JSON.parse(line); } catch { throw failure('cli-protocol', 'Codex CLI 回执不完整'); }
      record(state, event);
      if (!error) onEvent?.({
        type:event.type, threadId:state.threadId, turns:state.turns, usage:{...state.usage},
        itemType:event.item?.type, status:event.item?.status, viewImageCalls:state.imageCalls.size,
      });
    } catch (cause) { stop(cause); }
  });
  signal?.addEventListener('abort', cancel, {once:true});
  try {
    if (signal?.aborted) cancel();
    else child.stdin.end(prompt, 'utf8');
    const code = await closed;
    if (error) throw error;
    const {diagnostic, usage} = state;
    if (code !== 0 || state.failed || state.inputFailed || !state.completed || !state.text?.trim()) {
      throw diagnostic ? failure(diagnostic.code, diagnostic.message) :
        failure('cli-interrupted', 'Codex CLI 未完成交付，请核对本次执行记录');
    }
    // A partial usage update during generation cannot price a finished answer.
    if (state.finalUsage.input_tokens == null || state.finalUsage.output_tokens == null ||
        usage.cached_input_tokens > usage.input_tokens || usage.reasoning_output_tokens > usage.output_tokens) {
      throw failure('cli-usage', 'Codex CLI 未返回可核对的 Token 用量');
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    lines.close();
  }
}

/** Run exactly one autonomous agent on a disposable checkout, never on a working Git branch.
 * Raw stdout/stderr belong in a private, trusted archive, outside UI and candidate files. */
export async function runAgent(options, spawnProcess = spawn) {
  const {model, effort, prompt, signal, codexPath} = options;
  const workspace = realpathSync.native(options.workspace);
  mkdirSync(options.archive, {recursive:true});
  const archive = realpathSync.native(options.archive);
  if (isInside(workspace, archive) || isInside(archive, workspace) ||
      ['.git', '.codex'].some(name => existsSync(join(workspace, name)))) {
    throw failure('workspace', '需要无 Git 和 Codex 配置的临时工作区，且与存档目录分开');
  }
  const state = {threadId:null, turns:0, usage:{}, imageCalls:new Set(), attachedImages:[]};
  const stats = () => ({threadId:state.threadId, turns:state.turns, usage:state.usage,
    viewImageCalls:state.imageCalls.size, attachedImages:state.attachedImages});
  if (existsSync(join(archive,'agent-result.json')) || existsSync(join(archive,'agent-stderr.txt'))) {
    throw failure('EEXIST', '此执行已存在记录，禁止覆盖和重复派发');
  }
  const events = openSync(join(archive,'agent-events.jsonl'), 'wx', 0o600);
  let stderr;
  try {
    stderr = openSync(join(archive,'agent-stderr.txt'), 'wx', 0o600);
    if (signal?.aborted) throw failure('aborted', '本次执行已在派出前取消');
    if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:._/-]*$/.test(model) ||
        typeof effort !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(effort) ||
        typeof prompt !== 'string' || !prompt.trim()) {
      throw failure('cli-input', '请指定有效模型、推理强度和任务');
    }
    const {bin, env} = launchSettings(workspace, codexPath);
    const images = probeImages(archive, options.images);
    const args = [
      '--ask-for-approval','never','exec','--json','--ephemeral','--ignore-user-config','--skip-git-repo-check',
      '--disable','hooks','--disable','multi_agent','--disable','multi_agent_v2',
      '--sandbox','workspace-write','--model',model,'-c','model_reasoning_effort='+JSON.stringify(effort),
      '-c','sandbox_workspace_write.network_access=false','-c','web_search="disabled"',
      ...(windows ? ['-c','windows.sandbox="mxc"'] : []),
      ...(images.length ? [...images.map(image=>'--image='+join(archive,'probe',image.file)), '--'] : []), '-',
    ];
    const child = spawnProcess(bin, args, {cwd:workspace, env, windowsHide:true, detached:!windows, shell:false});
    await monitor(child, options, state, events, stderr);
    state.attachedImages = probeImages(archive, images);
    return {text:state.text, ...stats()};
  } catch (error) {
    state.failure = error.code ?? 'cli-error';
    throw Object.assign(error, stats());
  } finally {
    closeSync(events);
    if (stderr != null) closeSync(stderr);
    writeFileSync(join(archive, 'agent-result.json'), JSON.stringify({
      ...stats(), model, effort, ok:!state.failure, code:state.failure, text:state.failure ? undefined : state.text,
    }), {flag:'wx',mode:0o600});
  }
}
