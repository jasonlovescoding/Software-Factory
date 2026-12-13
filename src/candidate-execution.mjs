import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { candidateWorkspace, captureCandidateBase } from './candidate.mjs';

const maxBytes=20_000;
const filePattern=/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/;
const checks=new Set(['json','contains','module-syntax']);
const rejected=message=>Object.assign(new Error(message),{code:'candidate-proposal-rejected'});
const own=(item,key)=>Object.prototype.hasOwnProperty.call(item,key);

export function createCandidateExecutor(path,profile) {
  const workspace=candidateWorkspace(path);
  if (!workspace) throw new Error('缺少独立候选工作区');
  function git(args, input) {
    return execFileSync('git',['-C',workspace,'-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{
      input,encoding:'utf8',windowsHide:true,timeout:10000,maxBuffer:200000,
      stdio:['pipe','pipe','pipe'],
    }).trim();
  }
  const initial=captureCandidateBase(workspace);
  if (!initial.branch.startsWith('codex/') || resolve(workspace,git(['rev-parse','--git-dir']))===resolve(workspace,git(['rev-parse','--git-common-dir']))) {
    throw new Error('自动候选需要预先创建的独立 Git worktree 和 codex/ 分支');
  }
  const files=profile?.files;
  if (!Array.isArray(files) || !files.length || files.length>8 || new Set(files).size!==files.length ||
    files.some(file=>typeof file!=='string' || file.length>180 || !filePattern.test(file) ||
      file.split('/').some(part=>part.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))) {
    throw new Error('候选 profile 需要 1–8 条明确的受限文件路径');
  }
  if (!Array.isArray(profile.checks) || !profile.checks.length || profile.checks.length>16 ||
    profile.checks.some(check=>!files.includes(check?.path) || !checks.has(check.kind) ||
      typeof check.name!=='string' || !check.name.trim() || check.name.length>100 ||
      (check.kind==='contains' && (typeof check.value!=='string' || !check.value.length || check.value.length>1000)))) {
    throw new Error('候选 profile 需要预先登记的内置检查与文件路径');
  }
  const policy={files:[...files],checks:profile.checks.map(({path,kind,name,value})=>({path,kind,name,value}))};
  const fingerprint=createHash('sha256').update(JSON.stringify(policy)).digest('hex');

  function readEditable(file) {
    const full=resolve(workspace,file);
    const resolved=realpathSync(full);
    const status=lstatSync(full);
    const entry=git(['ls-files','--stage','--',file]);
    if (relative(workspace,resolved).split(sep).join('/')!==file || !status.isFile() || status.isSymbolicLink() || status.nlink!==1 ||
        !/^100644 [a-f0-9]{40} 0\t/.test(entry) || status.size>maxBytes) {
      throw new Error('候选文件不是允许的普通已跟踪文本文件：'+file);
    }
    if (git(['check-attr','filter','working-tree-encoding','ident','--',file]).split(/\r?\n/)
          .some(line=>!line.endsWith(': unspecified') && !line.endsWith(': unset'))) {
      throw new Error('候选文件用了自动过滤或编码规则：'+file);
    }
    const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(full));
    if(content.includes('\0')) throw new Error('候选文件不是文本：'+file);
    return {path:file,content};
  }

  function input(base,head) {
    const current=captureCandidateBase(workspace);
    if (base.path!==workspace || base.branch!==current.branch || current.baseline!==head) {
      throw new Error('候选工作区已变化，请核对 Controller 的 Git 检查点');
    }
    const editable=policy.files.map(readEditable);
    if(editable.reduce((total,file)=>total+Buffer.byteLength(file.content),0)>maxBytes) {
      throw new Error('可编辑源文件总大小超过候选输入限制');
    }
    return {base,head,editable};
  }

  function validate(content) {
    return policy.checks.map(({path,kind,name,value})=>{
      try {
        if (kind==='json') JSON.parse(content[path]);
        if (kind==='contains' && !content[path].includes(value)) throw new Error();
        if (kind==='module-syntax') {
          const env={...process.env};
          delete env.NODE_OPTIONS;
          execFileSync(process.execPath,['--check','--input-type=module'],{
            cwd:workspace,input:content[path],env,windowsHide:true,timeout:5000,stdio:['pipe','pipe','pipe']});
        }
      } catch { throw rejected('候选预登记检查失败：'+name); }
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

  function apply(expected,edits,taskId) {
    if (!Array.isArray(edits) || !edits.length || edits.length>policy.files.length) throw rejected('Actor 必须提交候选文件编辑');
    if (!/^[a-z0-9-]+$/.test(taskId)) throw new Error('候选任务 ID 无效');
    const actual=input(expected.base,expected.head);
    const originals=Object.fromEntries(actual.editable.map(file=>[file.path,file.content]));
    const changes={};
    for (const edit of edits) {
      if (!edit || !own(originals,edit.path) || own(changes,edit.path) || typeof edit.content!=='string' || edit.content.includes('\0')) {
        throw rejected('Actor 编辑超出候选文件白名单或格式无效');
      }
      const content=edit.content.replaceAll('\r\n','\n');
      if (content===originals[edit.path].replaceAll('\r\n','\n')) throw rejected('Actor 提交了未修改文件');
      changes[edit.path]=content;
    }
    if(Object.values(changes).reduce((total,content)=>total+Buffer.byteLength(content),0)>maxBytes) {
      throw rejected('候选编辑超过大小限制');
    }
    const verification=validate({...originals,...changes});
    input(expected.base,expected.head);
    const written=[];
    let committed=false;
    try {
      for(const [file,content] of Object.entries(changes)) {
        const blob=git(['hash-object','--no-filters','-w','--stdin'],content);
        written.push(file);
        replaceFile(file,content);
        git(['update-index','--cacheinfo','100644',blob,file]);
      }
      const tree=git(['write-tree']);
      const revision=git(['-c','user.name=Software Factory','-c','user.email=factory@localhost',
        'commit-tree',tree,'-p',expected.head,'-m','Factory task '+taskId]);
      const changedFiles=Object.keys(changes).sort();
      const committedFiles=git(['diff-tree','--name-only','-z','-r',expected.head,revision]).split('\0').filter(Boolean).sort();
      if (JSON.stringify(changedFiles)!==JSON.stringify(committedFiles) ||
          git(['branch','--show-current'])!==expected.base.branch || git(['rev-parse','HEAD'])!==expected.head) {
        throw new Error('候选暂存区或分支已变化，未登记此次提交');
      }
      git(['update-ref','refs/heads/'+expected.base.branch,revision,expected.head]);
      committed=true;
      return {revision,parent:expected.head,checks:verification,changedFiles};
    } finally {
      if (!committed && written.length && git(['rev-parse','HEAD'])===expected.head) {
        for(const file of written) if(readFileSync(resolve(workspace,file),'utf8')===changes[file]) {
          replaceFile(file,originals[file]);
          git(['restore','--staged','--source',expected.head,'--',file]);
        }
      }
    }
  }

  function evidence(base,artifact) {
    input(base,artifact.revision);
    const diff=git(['diff','--no-ext-diff','--no-textconv',artifact.parent,artifact.revision,'--',...artifact.changedFiles]);
    if (Buffer.byteLength(diff)>maxBytes || !diff) throw new Error('候选差异超出独立评审输入限制或为空');
    return {...artifact,diff};
  }
  return {workspace,fingerprint,files:[...policy.files],input,apply,evidence};
}
