import {executionLimits,operationTimeout} from './execution-limits.mjs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const sha = /^[a-f0-9]{40}$/;
function git(path, ...args) {
  return execFileSync('git', ['-C', path, ...args], {
    encoding:'utf8', windowsHide:true, timeout:operationTimeout(executionLimits.gitTimeoutMs), stdio:['ignore','pipe','pipe'],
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
  return {revision,branch:base.branch,changes,changeCount:changes.length};
}

// The original branch is the durable reference for the rejected candidate.
export function checkReplanCheckpoint(path,base,checkpoint,{allowSwitched=false}={}) {
  const {rejectedRevision,acceptedRevision,rejectedBranch,replanBranch}=checkpoint;
  if(path!==base.path || base.branch!==rejectedBranch || !sha.test(rejectedRevision) || !sha.test(acceptedRevision) ||
      rejectedRevision===acceptedRevision || !/^codex\/replan-[a-f0-9-]{36}$/.test(replanBranch)) {
    throw new Error('候选重排检查点无效');
  }
  const current=captureCandidateBase(path);
  if (git(path,'rev-parse','--verify','refs/heads/'+rejectedBranch)!==rejectedRevision) {
    throw new Error('被拒候选的原分支已移动');
  }
  try {
    git(path,'merge-base','--is-ancestor',base.baseline,acceptedRevision);
    git(path,'merge-base','--is-ancestor',acceptedRevision,rejectedRevision);
    for(const revision of checkpoint.retainedRevisions ?? []) {
      if (!sha.test(revision)) throw new Error('invalid retained revision');
      git(path,'merge-base','--is-ancestor',revision,acceptedRevision);
    }
  } catch { throw new Error('已验收基线或复用产物不在安全的提交历史中'); }
  if(current.branch===rejectedBranch && current.baseline===rejectedRevision) return false;
  if(allowSwitched && current.branch===replanBranch && current.baseline===acceptedRevision) return true;
  throw new Error('候选工作区或分支已变化');
}

export function activateReplanCheckpoint(path,base,checkpoint) {
  if (!checkReplanCheckpoint(path,base,checkpoint,{allowSwitched:true})) {
    git(path,'-c','core.hooksPath=/dev/null','switch','--no-guess','-c',checkpoint.replanBranch,checkpoint.acceptedRevision);
  }
  if (!checkReplanCheckpoint(path,base,checkpoint,{allowSwitched:true})) throw new Error('候选重排分支未生效');
  return {...base,branch:checkpoint.replanBranch};
}

export function candidateHandoffReceipt(run, plan, task) {
  if (run.delivery!=='candidate' || !plan || !task || typeof task.revision!=='string' || !sha.test(task.revision)) return undefined;
  if(run.candidateExecution) return undefined;
  const last=task.attempts?.findLast(attempt=>attempt.phase==='actor');
  if(last?.status!=='finished' || last.revision!==task.revision || last.delivery) return undefined;
  const registered=task.attempts.findLast(attempt=>attempt.phase==='actor' && attempt.provider==='operator');
  if (!registered || registered.status!=='finished' ||
      registered.revision!==task.revision) return undefined;
  return {
    id:registered.id,runId:run.id,designRev:run.designRev,planRev:plan.rev,taskId:task.id,
    phase:registered.phase,provider:registered.provider,status:registered.status,revision:registered.revision,
  };
}
