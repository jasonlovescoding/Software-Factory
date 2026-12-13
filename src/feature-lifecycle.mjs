import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { captureCandidateBase } from './candidate.mjs';
import { createMergeQueue } from './merge-queue.mjs';
import { readRegisteredImage } from './report-evidence.mjs';
import { deliveryMarkdown, failureReport, taskDeliveries } from './task-artifacts.mjs';

function git(cwd,...args) {
  return execFileSync('git',['-C',cwd,'-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{
    encoding:'utf8',windowsHide:true,timeout:20000,stdio:['ignore','pipe','pipe'],
  }).trim();
}

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function createFeatureLifecycle({feature,main,root,browserEvidence,regression}) {
  feature=resolve(feature);
  main=resolve(main);
  root=resolve(root);
  if (feature===main || ![feature,main].every(repo=>git(repo,'rev-parse','--show-toplevel').toLowerCase()===repo.replaceAll('\\','/').toLowerCase()) ||
      git(feature,'rev-parse','--path-format=absolute','--git-common-dir')!==git(main,'rev-parse','--path-format=absolute','--git-common-dir')) {
    throw new Error('合入目标须为同一 Git 仓库的独立工作区');
  }
  const mainBranch=git(main,'branch','--show-current');
  if(!mainBranch) throw new Error('合入目标须检出主分支');
  const queue=createMergeQueue(git(main,'rev-parse','--path-format=absolute','--git-common-dir'),mainBranch);
  const fingerprint=sha256(JSON.stringify({feature,main,mainBranch,root,browserEvidence,regression:regression?.fingerprint}));

  function mergeAt(path,branch,expected,revision) {
    const current=captureCandidateBase(path);
    if (current.branch!==branch) throw new Error('Git 工作区分支已切换');
    if (current.baseline===revision) return revision;
    if (current.baseline!==expected) throw new Error('目标分支已移动，需要重新核对合入候选');
    git(path,'merge','--ff-only','--',revision);
    if (captureCandidateBase(path).baseline!==revision) throw new Error('合入后 SHA 校验失败');
    return revision;
  }

  function checkoutName(plan,task,generation) {
    return (generation ? 'r'+generation+'-' : '')+plan.rev+'-'+task.id;
  }

  function taskCheckout(run,plan,task) {
    const folder=join(root,'tasks',run.id);
    const name=checkoutName(plan,task,task.previousCheckouts?.length ?? 0);
    const branch='codex/factory/'+run.id+'/'+name;
    const path=join(folder,name);
    if (task.checkout) {
      if (task.checkout.path!==path || task.checkout.branch!==branch) throw new Error('工单工作区登记不匹配');
      return task.checkout;
    }
    mkdirSync(folder,{recursive:true});
    git(feature,'worktree','add','-b',branch,path,run.candidateHead);
    return {...captureCandidateBase(path)};
  }

  function target(revision) {
    if (git(main,'branch','--show-current')!==mainBranch) throw new Error('主分支工作区已切换');
    return {branch:mainBranch,base:git(main,'rev-parse','HEAD'),revision};
  }

  function checkMerge({branch,base,revision}) {
    const current=captureCandidateBase(main);
    if (current.branch!==branch || current.baseline!==base) throw new Error('主分支已移动，需要重新核对合入候选');
    try { git(main,'merge-base','--is-ancestor',base,revision); }
    catch { throw new Error('已验收候选不能快进主分支'); }
  }

  function integrationCommit(tree,base,featureRevision,title) {
    return git(main,'-c','user.name=Software Factory','-c','user.email=factory@localhost',
      'commit-tree',tree,'-p',base,'-p',featureRevision,'-m',title);
  }

  function integrationCheckout(id,draft,revision,label) {
    const folder=join(root,'integration',id);
    const path=join(folder,draft.base+'-'+label);
    const branch='codex/factory-integration/'+id+'/'+draft.base+'-'+label;
    if (!existsSync(path)) {
      mkdirSync(folder,{recursive:true});
      git(feature,'worktree','add','-b',branch,path,revision);
    }
    const current=captureCandidateBase(path);
    if(current.branch!==branch || current.baseline!==revision) throw new Error('集成 worktree 与登记提交不一致');
    return current;
  }

  function verifyIntegration(id,draft) {
    if(!regression) {
      if(draft.revision!==draft.featureRevision) throw new Error('主分支变更后的集成需要预先登记本地回归命令');
      return {...draft,checks:[]};
    }
    const checkout=integrationCheckout(id,draft,draft.revision,'verify-'+draft.revision.slice(0,12));
    try {
      const checks=regression(checkout.path);
      return {...draft,verifyCheckout:checkout,verificationFailed:false,checks};
    } catch(error) {
      error.integrationDraft={...draft,verifyCheckout:checkout,verificationFailed:true};
      throw error;
    }
  }

  function prepare(id,featureRevision,previous) {
    queue.enqueue(id,featureRevision);
    if(queue.head()?.id!==id) return {queued:true};
    return queue.guard(id,()=>{
      const {branch,base}=target(featureRevision);
      if (previous?.base===base && previous.featureRevision===featureRevision) {
        return previous.verificationFailed ? verifyIntegration(id,previous) : previous;
      }
      const draft={branch,base,featureRevision,previousFeature:queue.receipt(base)};
      try {
        git(main,'merge-base','--is-ancestor',base,featureRevision);
        draft.revision=featureRevision;
      } catch {
        const args=['merge-tree','--write-tree','--name-only','--no-messages','-z',base,featureRevision];
        let result, conflicts=false;
        try { result=git(main,...args); }
        catch(error) {
          if(error.status!==1) throw error;
          result=error.stdout;
          conflicts=true;
        }
        const [tree,...paths]=result.split('\0').filter(Boolean);
        if(!/^[a-f0-9]{40}$/.test(tree)) throw new Error('Git 无法生成集成树');
        if(conflicts) {
          if(!paths.length) throw new Error('Git 报告冲突但没有可处理文件');
          const revision=integrationCommit(tree,base,featureRevision,'Factory conflict draft');
          return {...draft,conflicts:[...new Set(paths)],repairCheckout:integrationCheckout(id,draft,revision,'repair')};
        }
        draft.revision=integrationCommit(tree,base,featureRevision,'Factory integrate feature');
      }
      return verifyIntegration(id,draft);
    });
  }

  function publishRepair(id,draft,repairRevision) {
    return queue.guard(id,()=>{
      if(target(draft.featureRevision).base!==draft.base) throw new Error('主分支已移动，需要重新准备集成');
      const checkout=captureCandidateBase(draft.repairCheckout.path);
      if(checkout.baseline!==repairRevision || checkout.branch!==draft.repairCheckout.branch) throw new Error('修复 worktree 已变化');
      const tree=git(checkout.path,'rev-parse','HEAD^{tree}');
      const revision=integrationCommit(tree,draft.base,draft.featureRevision,'Factory resolve integration conflicts');
      return verifyIntegration(id,{...draft,revision,repairRevision});
    });
  }

  function seal(run) {
    const dir=join(root,'archives',run.id);
    mkdirSync(dir,{recursive:true});
    const archive=join(dir,'feature.json.gz');
    if (!existsSync(archive)) {
      const artifacts=[];
      let bytes=0;
      const add=(path,content)=>{
        bytes+=content.length;
        if (bytes>64*1024*1024) throw new Error('归档产物超出 64 MiB 上限');
        artifacts.push({path,sha256:sha256(content),content:content.toString('base64')});
      };
      add('design.md',Buffer.from(run.design));
      for(const plan of run.plans) {
        const prefix='plan-'+plan.rev+'/';
        add(prefix+'orchestration.md',Buffer.from(plan.orchestration));
        for(const task of plan.tasks) {
          if(task.workOrder) add(prefix+task.workOrder.name,Buffer.from(task.workOrder.markdown));
          const failure=failureReport(task,run.id);
          if(failure) add(prefix+'post-mortem-task-'+task.id+'.md',Buffer.from(failure));
          for(const entry of taskDeliveries(task)) add(prefix+'deliveries/'+entry.name,Buffer.from(deliveryMarkdown(task,entry,{runId:run.id,history:!!entry.failure})));
          for(const attempt of task.attempts) {
            for(const ref of attempt.references ?? []) {
              if(ref.kind==='image' && !ref.browserArtifact) {
                const image=readRegisteredImage(run.candidateBase?.path ?? run.evidenceBase?.path,ref);
                add(prefix+'references/'+attempt.id+'/'+ref.sha256+image.extension,image.bytes);
              }
            }
            if(!attempt.browser || !browserEvidence) continue;
            if(!uuid.test(run.id) || !uuid.test(attempt.id) || attempt.browser.evidenceId!==attempt.id) throw new Error('浏览器归档回执不匹配');
            for(const name of ['receipt.json','frame.png']) {
              const path=join(browserEvidence,run.id,attempt.id,name);
              const info=lstatSync(path);
              if(!info.isFile() || info.size>64*1024*1024) throw new Error('浏览器归档文件无效');
              const content=readFileSync(path);
              if(name==='frame.png' && sha256(content)!==attempt.browser.screenshot.sha256) throw new Error('浏览器截图校验失败');
              add(prefix+'browser/'+attempt.id+'/'+name,content);
            }
          }
        }
      }
      const content=Buffer.from(JSON.stringify({schemaVersion:1,run,artifacts}));
      const temporary=archive+'.pending';
      writeFileSync(temporary,gzipSync(content));
      if (!gunzipSync(readFileSync(temporary)).equals(content)) throw new Error('归档回读校验失败');
      renameSync(temporary,archive);
    }
    const bytes=readFileSync(archive);
    const saved=JSON.parse(gunzipSync(bytes));
    const hash=sha256(bytes);
    if (saved.schemaVersion!==1 || saved.run.id!==run.id || saved.run.audit?.revision!==run.audit?.revision ||
        saved.run.closeout?.mergedRevision!==run.closeout?.mergedRevision ||
        (run.closeout?.archive && run.closeout.archive.sha256!==hash) ||
        !saved.artifacts.every(file=>sha256(Buffer.from(file.content,'base64'))===file.sha256)) {
      throw new Error('归档与本次验收或合入不一致');
    }
    return {path:archive,sha256:hash};
  }

  function collect(run) {
    const retained=[];
    for (const plan of run.plans) for (const task of plan.tasks) {
      const checkouts=[...(task.previousCheckouts ?? []),task.checkout];
      for(const [generation,checkout] of checkouts.entries()) {
      if (!checkout || !existsSync(checkout.path)) continue;
      const {path,branch}=checkout;
      const name=checkoutName(plan,task,generation);
      try {
        if (path!==join(root,'tasks',run.id,name) || branch!=='codex/factory/'+run.id+'/'+name) {
          throw new Error('回收路径不属于此工单');
        }
        if (captureCandidateBase(path).branch!==branch || git(path,'status','--porcelain','--ignored')) throw new Error('工作区有本地内容或分支已切换');
        git(main,'merge-base','--is-ancestor',git(path,'rev-parse','HEAD'),run.closeout.mergedRevision);
        git(feature,'worktree','remove',path);
      } catch { retained.push({taskId:task.id,path}); }
      }
    }
    const draft=run.closeout.target;
    for(const checkout of [draft?.repairCheckout,draft?.verifyCheckout].filter(Boolean)) {
      if (!existsSync(checkout.path)) continue;
      const {path,branch}=checkout;
      try {
        const label=branch.split('/').at(-1);
        if(path!==join(root,'integration',run.id,label) || branch!=='codex/factory-integration/'+run.id+'/'+label ||
            !label.startsWith(draft.base+'-') || git(path,'status','--porcelain','--ignored')) throw new Error('集成工作区无法安全回收');
        const current=captureCandidateBase(path);
        if(current.branch!==branch) throw new Error('集成分支已切换');
        const tree=git(path,'rev-parse','HEAD^{tree}');
        if(tree!==git(main,'rev-parse',run.closeout.mergedRevision+'^{tree}')) throw new Error('工作区与正式集成内容不同');
        git(feature,'worktree','remove',path);
      } catch { retained.push({taskId:'integration',path}); }
    }
    return retained;
  }

  return {fingerprint,taskCheckout,target,checkMerge,seal,collect,prepare,publishRepair,
    drop:id=>queue.remove(id),
    complete:(id,revision,summary)=>queue.complete(id,revision,summary),
    close:()=>queue.close(),
    integrate:(base,revision)=>mergeAt(feature,base.branch,base.baseline,revision),
    merge:(id,{branch,base,revision})=>queue.guard(id,()=>mergeAt(main,branch,base,revision))};
}
