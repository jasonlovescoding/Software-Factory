import {executionLimits,operationTimeout} from './execution-limits.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const hash=value=>createHash('sha256').update(value).digest('hex');

export function createLocalRegression({codex,checks}) {
  if(typeof codex!=='string' || !isAbsolute(codex) || !Array.isArray(checks) || !checks.length ||
     !checks.every(check=>typeof check?.name==='string' && check.name.length>0 && check.name.length<=100 &&
       /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*(?:\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)*\.mjs$/.test(check.path) &&
       /^[a-f0-9]{64}$/.test(check.sha256))) throw new Error('本地回归配置无效');
  function run(workspace) {
    return checks.map(check=>{
      const file=join(workspace,check.path);
      if(!lstatSync(file).isFile() || relative(realpathSync(workspace),realpathSync(file)).split(sep).join('/')!==check.path ||
          hash(readFileSync(file))!==check.sha256) throw new Error('回归脚本哈希或路径不匹配：'+check.name);
      const started=performance.now();
      const env={...process.env};
      for(const key of ['NODE_OPTIONS','OPENAI_API_KEY','CODEX_API_KEY','DEEPSEEK_API_KEY','SILICONFLOW_API_KEY']) delete env[key];
      try {
        execFileSync(codex,['-a','never','-c','windows.sandbox=mxc','sandbox','--include-managed-config',
          '--permission-profile',':workspace','--',process.execPath,check.path],{
          cwd:workspace,env,windowsHide:true,timeout:operationTimeout(executionLimits.regressionTimeoutMs),maxBuffer:executionLimits.regressionOutputBytes,stdio:'pipe',
        });
      } catch(error) {
        throw new Error('集成本地回归失败：'+check.name+(typeof error.status==='number' ? ' · 退出 '+error.status : ''));
      }
      return {name:check.name,path:check.path,sha256:check.sha256,exitCode:0,durationMs:Math.round(performance.now()-started)};
    });
  }
  return Object.assign(run,{fingerprint:hash(JSON.stringify({codex,checks}))});
}
