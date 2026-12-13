import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const sha = /^[a-f0-9]{40}$/;
function git(path, ...args) {
  return execFileSync('git', ['-C', path, ...args], {
    encoding:'utf8', windowsHide:true, timeout:10000, stdio:['ignore','pipe','pipe'],
  }).trim();
}

export function candidateWorkspace(path) {
  if (!path) return undefined;
  const workspace = resolve(path);
  if (resolve(git(workspace,'rev-parse','--show-toplevel')) !== workspace) throw new Error('候选工作区须直接指向 Git 根目录');
  return workspace;
}

export function captureCandidateBase(path) {
  const branch=git(path,'branch','--show-current');
  const baseline=git(path,'rev-parse','HEAD');
  if (!branch || !sha.test(baseline)) throw new Error('候选工作区须检出带提交的分支');
  if (git(path,'status','--porcelain')) throw new Error('提交候选类型设计前，候选工作区须干净');
  return {path,branch,baseline};
}

export function captureEvidenceBase(path) {
  const baseline=git(path,'rev-parse','HEAD');
  if (!sha.test(baseline)) throw new Error('证据基线必须是完整提交 SHA');
  return {path,baseline};
}

export function verifyCandidate(path, base, revision) {
  if (base.path!==path) throw new Error('候选工作区与设计登记的工作区不一致');
  if (typeof revision!=='string' || !sha.test(revision)) throw new Error('请输入完整的 Git 提交 SHA');
  if (revision===base.baseline || git(path,'rev-parse','HEAD')!==revision ||
      git(path,'branch','--show-current')!==base.branch || git(path,'status','--porcelain')) {
    throw new Error('候选提交必须是原分支上干净工作区的当前新提交');
  }
  try { git(path,'merge-base','--is-ancestor',base.baseline,revision); }
  catch { throw new Error('候选提交不继承这一版设计的基线'); }
  const changes=git(path,'diff','--name-status',base.baseline,revision).split(/\r?\n/).filter(Boolean);
  if (!changes.length) throw new Error('候选提交与基线之间没有文件变更');
  return {revision,branch:base.branch,changes:changes.slice(0,200),changeCount:changes.length};
}

export function candidateHandoffReceipt(run, plan, task) {
  if (run.delivery!=='candidate' || !plan || !task || typeof task.revision!=='string' || !sha.test(task.revision)) return undefined;
  const registered=task.attempts?.findLast(attempt=>attempt.phase==='actor' && attempt.provider==='operator' &&
    attempt.status==='finished' && attempt.revision===task.revision);
  if (!registered) return undefined;
  return {
    id:registered.id,runId:run.id,designRev:run.designRev,planRev:plan.rev,taskId:task.id,
    phase:registered.phase,provider:registered.provider,status:registered.status,revision:registered.revision,
  };
}
