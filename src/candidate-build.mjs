import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const buildHash=bytes=>createHash('sha256').update(bytes).digest('hex');
export const buildInfrastructure=(reason,message)=>Object.assign(new Error(message),{
  code:'candidate-build-infrastructure',diagnostic:{code:'candidate-build-'+reason,message},
});
const safePath=path=>typeof path==='string' && path.length<220 && !/[\\:\u0000-\u001f]/u.test(path) &&
  path.split('/').every(part=>part && part!=='.' && part!=='..' && !/[ .]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));

function regular(root,path) {
  const full=join(root,path);
  const info=lstatSync(full);
  if(!info.isFile() || info.nlink!==1 || relative(root,realpathSync(full)).split(sep).join('/')!==path) {
    throw new Error('Invalid build file: '+path);
  }
  return {full,size:info.size};
}

export function createCandidateBuild(workspace,config,editable,runCommand=execFileSync) {
  if (!config) return;
  const {codex,script,scriptSha256,outputs,normalizeLf=[],dependencies=[],timeoutSeconds}=config;
  if (typeof codex!=='string' || (codex!=='codex' && !isAbsolute(codex)) || !safePath(script) || !/^[a-f0-9]{64}$/.test(scriptSha256) ||
      !Array.isArray(outputs) || !outputs.length || !Array.isArray(normalizeLf) ||
      !Array.isArray(dependencies) ||
      (timeoutSeconds!==undefined && (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds<=0 || timeoutSeconds*1000>0x7fff_ffff)) ||
      ![...outputs,...normalizeLf].every(safePath) ||
      new Set([...outputs,...normalizeLf,script,...editable].map(path=>path.toLowerCase())).size!==
        outputs.length+normalizeLf.length+1+editable.length ||
      !dependencies.every(item=>safePath(item?.target) && typeof item.source==='string' && isAbsolute(item.source))) {
    throw new Error('Invalid candidate build profile');
  }
  const commandArgs=['-a','never','-c','windows.sandbox=mxc','sandbox','--include-managed-config',
    '--permission-profile',':workspace','--',process.execPath];

  function buildEnv() {
    const env={...process.env};
    for(const key of ['NODE_OPTIONS','OPENAI_API_KEY','CODEX_API_KEY','DEEPSEEK_API_KEY','SILICONFLOW_API_KEY']) delete env[key];
    return env;
  }

  const projectDeadline=()=>timeoutSeconds===undefined ? Infinity : performance.now()+timeoutSeconds*1000;

  function preflight({probe=true,deadline=projectDeadline()}={}) {
    const executable=process.env.FACTORY_BUILD_CODEX_EXECUTABLE || codex;
    if(executable!=='codex' && !isAbsolute(executable)) throw buildInfrastructure('runtime','固定构建运行时需使用绝对路径或 codex');
    try {
      if(isAbsolute(executable) && !statSync(executable).isFile()) throw Error();
      if(isAbsolute(executable)) accessSync(executable);
    } catch {
      throw buildInfrastructure('runtime','固定构建的 Codex CLI 不可用。检查安装路径或 FACTORY_BUILD_CODEX_EXECUTABLE。');
    }
    for(const [index,{source}] of dependencies.entries()) {
      try {
        const info=statSync(source);
        if(!info.isFile() && !info.isDirectory()) throw Error();
        accessSync(source);
      } catch {
        throw buildInfrastructure('dependency','固定构建缺少可读的已登记依赖 #'+(index+1)+'。');
      }
    }
    try {
      const bytes=execFileSync('git',['-C',workspace,'show','HEAD:'+script],{
        windowsHide:true,timeout:buildRemaining(deadline),maxBuffer:128*1024,stdio:'pipe',env:buildEnv(),
      });
      if(buildHash(bytes)!==scriptSha256) throw Error();
    } catch {
      throw buildInfrastructure('script','固定构建脚本不存在或哈希不匹配。');
    }
    if(probe) {
      try {
        runCommand(executable,[...commandArgs,'--version'],{
          cwd:workspace,env:buildEnv(),timeout:buildRemaining(deadline),windowsHide:true,stdio:'pipe',
        });
      } catch {
        throw buildInfrastructure('runtime','固定构建的 Codex CLI / MXC 没能启动 Node。检查运行时后重试。');
      }
    }
    return executable;
  }

  function buildRemaining(deadline) {
    if(deadline===Infinity) return undefined;
    const remaining=Math.ceil(deadline-performance.now());
    if(remaining<=0) throw buildInfrastructure('timeout','固定构建超过总时限');
    return remaining;
  }

  const build=(changes,{expiresAt=Infinity}={})=>{
    const deadline=Math.min(expiresAt,projectDeadline());
    const executable=preflight({probe:false,deadline});
    let staging;
    let phase='staging';
    const env=buildEnv();
    try {
      staging=mkdtempSync(join(dirname(workspace),'.factory-build-'));
      execFileSync('git',['-C',workspace,'-c','core.autocrlf=false','checkout-index','--all','--prefix='+staging.replaceAll('\\','/')+'/'],{
        timeout:buildRemaining(deadline),windowsHide:true,stdio:'pipe',env,
      });
      if(buildHash(readFileSync(regular(staging,script).full))!==scriptSha256) throw new Error('Registered build script hash changed');
      const originals=new Map(outputs.map(path=>{
        const {full,size}=regular(staging,path);
        if(size>16*1024*1024) throw new Error('Build output exceeds size limit: '+path);
        return [path,readFileSync(full)];
      }));
      for(const [path,content] of Object.entries(changes)) writeFileSync(regular(staging,path).full,content);
      for(const path of normalizeLf){
        const {full}=regular(staging,path);
        writeFileSync(full,readFileSync(full,'utf8').replaceAll('\r\n','\n'));
      }
      for(const {source,target} of dependencies){
        const destination=resolve(staging,target);
        mkdirSync(dirname(destination),{recursive:true});
        const parent=relative(staging,realpathSync(dirname(destination)));
        if(parent==='..' || parent.startsWith('..'+sep)) throw new Error('Build dependency escapes staging');
        cpSync(source,destination,{recursive:true,dereference:true,force:false,errorOnExist:true});
      }
      phase='build';
      runCommand(executable,[...commandArgs,script],{
        cwd:staging,env,timeout:buildRemaining(deadline),windowsHide:true,stdio:'pipe',
      });
      phase='outputs';
      let total=0;
      const generated=new Map();
      const files=outputs.map(path=>{
        const {full,size}=regular(staging,path);
        total+=size;
        if(total>32*1024*1024 || size>16*1024*1024) throw new Error('Build outputs exceed size limit');
        const contents=readFileSync(full);
        const before=buildHash(originals.get(path));
        const after=buildHash(contents);
        if(before!==after) generated.set(path,contents);
        return {path,bytes:size,before,after};
      });
      return {generated,build:{exitCode:0,script,scriptSha256,files}};
    } catch(error) {
      if(error.code==='candidate-build-infrastructure') throw error;
      if(error.code==='ETIMEDOUT') throw buildInfrastructure('timeout','固定构建超过总时限');
      if(phase==='staging') throw buildInfrastructure('staging','固定构建无法准备暂存目录或已登记的输入依赖。');
      if(phase==='build' && (typeof error.status!=='number' ||
          /windows sandbox failed|provisioning service|client approval request failed|sandbox initialization failed/i.test(String(error.stderr ?? '')))) {
        throw buildInfrastructure('runtime','固定构建运行时未能完成。检查 Codex CLI、MXC 或本机执行超时。');
      }
      if(['EACCES','EPERM','EIO','ENOSPC'].includes(error.code)) {
        throw buildInfrastructure('filesystem','本机文件系统无法读写固定构建产物。');
      }
      throw error;
    } finally {
      if(staging) rmSync(staging,{recursive:true,force:true});
    }
  };
  return Object.assign(build,{preflight});
}
