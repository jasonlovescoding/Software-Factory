import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const buildHash=bytes=>createHash('sha256').update(bytes).digest('hex');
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
  const {codex,script,scriptSha256,outputs,normalizeLf=[],dependencies=[]}=config;
  if (typeof codex!=='string' || !isAbsolute(codex) || !safePath(script) || !/^[a-f0-9]{64}$/.test(scriptSha256) ||
      !Array.isArray(outputs) || !outputs.length || outputs.length>16 || !Array.isArray(normalizeLf) ||
      !Array.isArray(dependencies) || dependencies.length>8 ||
      ![...outputs,...normalizeLf].every(safePath) ||
      new Set([...outputs,...normalizeLf,script,...editable].map(path=>path.toLowerCase())).size!==
        outputs.length+normalizeLf.length+1+editable.length ||
      !dependencies.every(item=>safePath(item?.target) && typeof item.source==='string' && isAbsolute(item.source))) {
    throw new Error('Invalid candidate build profile');
  }
  return changes=>{
    const staging=mkdtempSync(join(dirname(workspace),'.factory-build-'));
    const env={...process.env};
    delete env.NODE_OPTIONS;
    try {
      execFileSync('git',['-C',workspace,'-c','core.autocrlf=false','checkout-index','--all','--prefix='+staging.replaceAll('\\','/')+'/'],{
        timeout:30000,windowsHide:true,stdio:'pipe',env,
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
      runCommand(codex,['-a','never','-c','windows.sandbox=mxc','sandbox','--include-managed-config',
        '--permission-profile',':workspace','--',process.execPath,script],{
        cwd:staging,env,timeout:60000,windowsHide:true,stdio:'pipe',
      });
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
    } finally {
      rmSync(staging,{recursive:true,force:true});
    }
  };
}
