import {executionLimits,operationTimeout,withOperationDeadline} from './execution-limits.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { candidateWorkspace, captureCandidateBase } from './candidate.mjs';
import { createCandidateBuild,buildInfrastructure } from './candidate-build.mjs';

const filePattern=/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/;
const checks=new Set(['json','contains','module-syntax','no-conflict-markers']);
const rejected=message=>Object.assign(new Error(message),{code:'candidate-proposal-rejected'});
const own=(item,key)=>Object.prototype.hasOwnProperty.call(item,key);

export function createCandidateExecutor(path,profile) {
  const workspace=candidateWorkspace(path);
  if (!workspace) throw new Error('缺少独立候选工作区');
  function git(args, input) {
    return execFileSync('git',['-C',workspace,'-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{
      input,encoding:'utf8',windowsHide:true,timeout:operationTimeout(executionLimits.gitTimeoutMs),maxBuffer:Infinity,
      stdio:['pipe','pipe','pipe'],
    }).trim();
  }
  const initial=captureCandidateBase(workspace);
  if (!initial.branch.startsWith('codex/') || resolve(workspace,git(['rev-parse','--git-dir']))===resolve(workspace,git(['rev-parse','--git-common-dir']))) {
    throw new Error('自动候选需要预先创建的独立 Git worktree 和 codex/ 分支');
  }
  const files=profile?.files;
  if (!Array.isArray(files) || !files.length || new Set(files).size!==files.length ||
    files.some(file=>typeof file!=='string' || !filePattern.test(file) ||
      file.split('/').some(part=>part.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))) {
    throw new Error('候选 profile 需要明确登记受限文件路径');
  }
  if (!Array.isArray(profile.checks) || !profile.checks.length ||
    profile.checks.some(check=>!files.includes(check?.path) || !checks.has(check.kind) ||
      typeof check.name!=='string' || !check.name.trim() ||
      (check.kind==='contains' && (typeof check.value!=='string' || !check.value.length)))) {
    throw new Error('候选 profile 需要预先登记的内置检查与文件路径');
  }
  const {editBytes,anchorBytes:anchorLimit}=profile;
  const editLimit=()=>editBytes ?? Infinity;
  const editMode=profile.editMode ?? 'replace';
  if (!['replace','anchor'].includes(editMode)) throw new Error('候选编辑模式无效');
  if ([editBytes,anchorLimit].some(value=>value!==undefined && (!Number.isSafeInteger(value) || value<1))) {
    throw new Error('候选编辑字节上限须为正整数');
  }
  const proofFiles=profile.baselineProofFiles ?? [];
  if(!Array.isArray(proofFiles) || new Set(proofFiles).size!==proofFiles.length ||
    proofFiles.some(path=>typeof path!=='string' || /[\\:\x00-\x1f]/u.test(path) ||
      path.split('/').some(part=>!part || part==='.' || part==='..'))) {
    throw Error('基线核验须登记唯一的仓库相对文件路径');
  }
  const policy={...(proofFiles.length ? {baselineProofFiles:[...proofFiles]} : {}),files:[...files],checks:profile.checks.map(({path,kind,name,value})=>({path,kind,name,value})),
    ...(editBytes===undefined ? {} : {editBytes}),...(anchorLimit===undefined ? {} : {anchorBytes:anchorLimit}),
    ...(profile.build ? {build:profile.build} : {}),
    ...(profile.editMode===undefined ? {} : {editMode})};
  const fingerprint=createHash('sha256').update(JSON.stringify(policy)).digest('hex');
  const buildCandidate=createCandidateBuild(workspace,policy.build,policy.files);

  function readEditable(file) {
    const full=resolve(workspace,file);
    const resolved=realpathSync(full);
    const status=lstatSync(full);
    const entry=git(['ls-files','--stage','--',file]);
    if (relative(workspace,resolved).split(sep).join('/')!==file || !status.isFile() || status.isSymbolicLink() || status.nlink!==1 ||
        !/^100644 [a-f0-9]{40} 0\t/.test(entry) || status.size>editLimit()) {
      throw new Error('候选文件不是允许的普通已跟踪文本文件：'+file);
    }
    if (git(['check-attr','filter','working-tree-encoding','ident','--',file]).split(/\r?\n/)
          .some(line=>!line.endsWith(': unspecified') && !line.endsWith(': unset'))) {
      throw new Error('候选文件用了自动过滤或编码规则：'+file);
    }
    const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(full));
    if(content.includes('\0')) throw new Error('候选文件不是文本：'+file);
    return {path:file,content,...(editMode==='anchor' ? {sha256:createHash('sha256').update(content).digest('hex')} : {})};
  }

  function assertHead(base,head) {
    const current=captureCandidateBase(workspace);
    if (base.path!==workspace || base.branch!==current.branch || current.baseline!==head) {
      throw new Error('候选工作区已变化，请核对 Controller 的 Git 检查点');
    }
  }

  function input(base,head) {
    assertHead(base,head);
    const editable=policy.files.map(readEditable);
    if(editable.reduce((total,file)=>total+Buffer.byteLength(file.content),0)>editLimit()) {
      throw new Error('可编辑源文件总大小超过候选输入限制');
    }
    return {base,head,editable};
  }

  function checkTime(expiresAt) {
    if(performance.now()>=expiresAt) throw buildInfrastructure('timeout','本次候选检查的剩余时间已用完');
  }

  function validate(content,expiresAt) {
    return policy.checks.map(({path,kind,name,value})=>{
      checkTime(expiresAt);
      try {
        if (kind==='json') JSON.parse(content[path]);
        if (kind==='contains' && !content[path].includes(value)) throw new Error();
        if (kind==='no-conflict-markers' && /^(?:<{7}|={7}|>{7}|\|{7})(?:\s|$)/m.test(content[path])) throw new Error();
        if (kind==='module-syntax') {
          const env={...process.env};
          delete env.NODE_OPTIONS;
          execFileSync(process.execPath,['--check','--input-type=module'],{
            cwd:workspace,input:content[path],env,windowsHide:true,
            timeout:Math.max(1,Math.min(executionLimits.candidateSyntaxTimeoutMs,Math.ceil(expiresAt-performance.now()))),
            stdio:['pipe','pipe','pipe']});
        }
      } catch(error) {
        if(error.code==='ETIMEDOUT') throw buildInfrastructure('timeout','候选语法检查超时：'+name);
        throw rejected('候选预登记检查失败：'+name);
      }
      return {name,path,kind,result:'passed'};
    });
  }

  function replaceFile(file,content) {
    const full=resolve(workspace,file);
    const temporary=full+'.factory-'+randomUUID();
    try {
      writeFileSync(temporary,content,{encoding:'utf8',flag:'wx'});
      renameSync(temporary,full);
    } finally {
      try { unlinkSync(temporary); }
      catch(error) { if(error.code!=='ENOENT') throw error; }
    }
  }

  function apply(expected,edits,taskId,{expiresAt=Infinity}={}) {
    checkTime(expiresAt);
    if (!Array.isArray(edits) || !edits.length || edits.length>policy.files.length) throw rejected('Actor 必须提交候选文件编辑');
    if (!/^[a-z0-9-]+$/.test(taskId)) throw new Error('候选任务 ID 无效');
    const actual=input(expected.base,expected.head);
    const originals=Object.fromEntries(actual.editable.map(file=>[file.path,file]));
    const changes={};
    let anchorBytes=0;
    for (const edit of edits) {
      if (!edit || !own(originals,edit.path) || own(changes,edit.path)) {
        throw rejected('Actor 编辑超出候选文件白名单或格式无效');
      }
      const original=originals[edit.path];
      const baseline=original.content.replaceAll('\r\n','\n');
      let content;
      if (editMode==='anchor') {
        if (edit.baseSha256!==original.sha256 || typeof edit.before!=='string' || !edit.before.trim() ||
            typeof edit.after!=='string' || edit.before.includes('\0') || edit.after.includes('\0') || own(edit,'content')) {
          throw rejected('Actor 局部编辑基线或字段无效');
        }
        anchorBytes+=Buffer.byteLength(edit.before)+Buffer.byteLength(edit.after);
        if (anchorLimit!==undefined && anchorBytes>anchorLimit) throw rejected('Actor 局部编辑超过此任务的 '+anchorLimit+' 字节上限');
        const before=edit.before.replaceAll('\r\n','\n');
        const after=edit.after.replaceAll('\r\n','\n');
        const start=baseline.indexOf(before);
        if (start<0 || baseline.indexOf(before,start+1)>=0) throw rejected('Actor 局部编辑的旧片段必须在基线文件中唯一出现');
        content=baseline.slice(0,start)+after+baseline.slice(start+before.length);
      } else {
        if (typeof edit.content!=='string' || edit.content.includes('\0')) throw rejected('Actor 编辑格式无效');
        content=edit.content.replaceAll('\r\n','\n');
      }
      if (content===baseline) throw rejected('Actor 提交了未修改文件');
      changes[edit.path]=content;
    }
    if(Object.values(changes).reduce((total,content)=>total+Buffer.byteLength(content),0)>editLimit()) {
      throw rejected('候选编辑超过大小限制');
    }
    const verification=validate({...Object.fromEntries(actual.editable.map(file=>[file.path,file.content])),...changes},expiresAt);
    let buildResult;
    try {
      buildResult=buildCandidate?.(changes,{expiresAt});
    } catch(error) {
      if(error.code==='candidate-build-infrastructure') throw error;
      const detail=typeof error.status==='number' ? '退出码 '+error.status :
        (error.code ? '执行错误 '+error.code : error.message);
      throw rejected('候选固定构建失败：'+detail);
    }
    input(expected.base,expected.head);
    checkTime(expiresAt);
    const pending=new Map(Object.entries(changes).map(([file,content])=>[file,Buffer.from(content)]));
    for(const [file,contents] of buildResult?.generated ?? []) pending.set(file,contents);
    const before=new Map([...pending.keys()].map(file=>[file,readFileSync(resolve(workspace,file))]));
    const written=[];
    let committed=false;
    try {
      for(const [file,content] of pending) {
        const blob=git(['hash-object','--no-filters','-w','--stdin'],content);
        written.push(file);
        replaceFile(file,content);
        git(['update-index','--cacheinfo','100644',blob,file]);
      }
      const tree=git(['write-tree']);
      const revision=git(['-c','user.name=Software Factory','-c','user.email=factory@localhost',
        'commit-tree',tree,'-p',expected.head,'-m','Factory task '+taskId]);
      const changedFiles=[...pending.keys()].sort();
      const committedFiles=git(['diff-tree','--name-only','-z','-r',expected.head,revision]).split('\0').filter(Boolean).sort();
      if (JSON.stringify(changedFiles)!==JSON.stringify(committedFiles) ||
          git(['branch','--show-current'])!==expected.base.branch || git(['rev-parse','HEAD'])!==expected.head) {
        throw new Error('候选暂存区或分支已变化，未登记此次提交');
      }
      git(['update-ref','refs/heads/'+expected.base.branch,revision,expected.head]);
      committed=true;
      return {revision,parent:expected.head,checks:verification,changedFiles,
        ...(buildResult ? {sourceFiles:Object.keys(changes),build:buildResult.build} : {})};
    } finally {
      if (!committed && written.length) withOperationDeadline(undefined,()=>{
        if(git(['rev-parse','HEAD'])!==expected.head) return;
        for(const file of written) if(readFileSync(resolve(workspace,file)).equals(pending.get(file))) {
          replaceFile(file,before.get(file));
          git(['restore','--staged','--source',expected.head,'--',file]);
        }
      });
    }
  }

  function blobProof(revision,path) {
    const gitBlob=git(['rev-parse','--verify',revision+':'+path]);
    const data=execFileSync('git',['--no-replace-objects','-C',workspace,'cat-file','blob',gitBlob],{
      windowsHide:true,timeout:operationTimeout(executionLimits.gitTimeoutMs),maxBuffer:Infinity,
      stdio:['ignore','pipe','pipe'],
    });
    return {data,summary:{path,gitBlob,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex').toUpperCase()}};
  }
  function evidence(base,artifact) {
    assertHead(base,artifact.revision);
    const fullSha=/^[a-f0-9]{40}$/;
    if(!fullSha.test(artifact.parent) || !fullSha.test(base.baseline) ||
        git(['rev-list','--parents','-n','1',artifact.revision])!==artifact.revision+' '+artifact.parent) {
      throw new Error('候选评审的提交与父提交登记不匹配');
    }
    git(['merge-base','--is-ancestor',base.baseline,artifact.parent]);
    const changes=git(['diff','--name-only','-z','--no-renames',artifact.parent,artifact.revision]).split('\0').filter(Boolean).sort();
    const source=changes.filter(file=>policy.files.includes(file));
    const allowed=new Set([...policy.files,...(policy.build?.outputs ?? [])]);
    const matches=(registered,actual)=>Array.isArray(registered) && JSON.stringify([...registered].sort())===JSON.stringify(actual);
    if(!source.length || changes.some(file=>!allowed.has(file)) || !matches(artifact.changedFiles,changes) ||
        !matches(artifact.sourceFiles ?? artifact.changedFiles,source)) {
      throw new Error('候选评审的变更与登记文件白名单不匹配');
    }
    const diff=git(['diff','--no-ext-diff','--no-textconv','--no-renames',artifact.parent,artifact.revision,'--',...source]);
    if (!diff) throw new Error('候选差异为空');
    const result={...artifact,diff};
    delete result.baselineProof;
    if(policy.baselineProofFiles){
      result.baselineProof={baseline:base.baseline,revision:artifact.revision,
        files:policy.baselineProofFiles.map(path=>blobProof(base.baseline,path).summary),
        changes:source.map(path=>{
          const before=blobProof(base.baseline,path),after=blobProof(artifact.revision,path);
          return {path,before:before.summary,after:after.summary,
            originalBytesArePrefix:after.data.subarray(0,before.data.length).equals(before.data)};
        })};
    }
    return result;
  }
  return {workspace,fingerprint,files:[...policy.files],editMode,anchorLimit,input,apply,evidence,preflight:buildCandidate?.preflight,
    inWorkspace:path=>createCandidateExecutor(path,profile),
    scoped(paths,anchorBytes) {
      if (!Array.isArray(paths) || !paths.length || paths.some(file=>!policy.files.includes(file))) {
        throw new Error('任务候选路径超出实例白名单');
      }
      return createCandidateExecutor(workspace,{...profile,files:paths,checks:profile.checks.filter(check=>paths.includes(check.path)),
        anchorBytes:anchorBytes ?? anchorLimit});
    },
    conflictWorkspace(path,paths) {
      if(paths.some(file=>!policy.files.includes(file))) throw new Error('冲突涉及 Actor 白名单以外的文件');
      return createCandidateExecutor(path,{files:paths,editBytes:profile.editBytes,editMode,
        checks:paths.map(file=>({path:file,kind:'no-conflict-markers',name:'冲突标记已清理'}))});
    }};
}
