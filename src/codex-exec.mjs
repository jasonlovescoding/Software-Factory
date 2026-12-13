export function codexExecArgs(model, phase, effort, {write=false, platform=process.platform}={}) {
  const args=['--ask-for-approval','never','exec','--json','--ephemeral','--ignore-user-config',
    '--sandbox',write?'workspace-write':'read-only','--skip-git-repo-check','--model',model,
    '-c','model_reasoning_effort='+JSON.stringify(effort ?? (phase==='planner'?'medium':'low'))];
  if (write && platform==='win32') args.push('-c','windows.sandbox="elevated"');
  args.push('-');
  return args;
}

export function codexExecutionDiagnostic(stderr, events) {
  const failures=events.filter(event=>{
    if (['error','turn.failed'].includes(event.type)) return true;
    const item=event.item;
    return ['item.completed','item.updated'].includes(event.type) && item?.type==='command_execution' &&
      (item.status==='failed' || item.status==='declined' || (Number.isInteger(item.exit_code) && item.exit_code!==0));
  }).map(event=>event.item?.aggregated_output ?? event.error?.message ?? event.message ?? '');
  const log=[stderr,...failures].join('\n');
  if (/app runtime provisioning service is unavailable|refusing helper fallback/i.test(log)) {
    return {code:'windows-sandbox-runtime-unavailable',message:'Windows 沙箱运行时的 provisioning service 不可用，命令未启动'};
  }
  if (/configured to ask a human for approval|client approval request failed|approval is required|approval policy is never/i.test(log)) {
    return {code:'approval-required',message:'非交互 Codex CLI 收到人工审批要求，命令未获准执行'};
  }
  if (/windows sandbox failed|sandbox (?:initialization|setup) failed/i.test(log)) {
    return {code:'sandbox-setup-failed',message:'Codex 沙箱初始化失败'};
  }
  if (/usage limit|quota|rate limit|429/i.test(log)) return {code:'rate-limit',message:'Codex 额度或限流'};
  if (/unauthorized|401|not logged/i.test(log)) return {code:'login-required',message:'Codex 登录状态异常'};
  return null;
}
