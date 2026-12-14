import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const usage = 'node scripts/submit-design.mjs --port PORT --doc FILE [--designer THREAD_ID] [--title TITLE] [--evidence FILE] [--feature ID] [--delivery report|candidate] [--submit]';
async function main() {
  const {values} = parseArgs({options:{
    designer:{type:'string'}, port:{type:'string'}, doc:{type:'string'}, title:{type:'string'}, evidence:{type:'string'},
    feature:{type:'string'}, delivery:{type:'string'}, submit:{type:'boolean'}, help:{type:'boolean'},
  }});
  if (values.help) return console.log(usage);
  if (!values.doc || !/^\d{1,5}$/.test(values.port ?? '') || Number(values.port)<1 || Number(values.port)>65535) throw new Error(usage);
  const base='http://127.0.0.1:'+Number(values.port);
  async function api(path,body) {
    const response=await fetch(base+path,{
      redirect:'error',...(body ? {} : {signal:AbortSignal.timeout(5000)}),
      ...(body ? {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)} : {}),
    });
    const data=await response.json();
    if (!response.ok) throw new Error(data.error ?? 'HTTP '+response.status);
    return data;
  }
  const health=await api('/api/health');
  if (health.status!=='ok' || health.port!==Number(values.port)) throw new Error('无法核实本机工厂实例');
  const prior=values.feature ? (await api('/api/runs')).find(run=>run.id===values.feature) : null;
  if (values.feature && !prior) throw new Error('指定的 Feature 版本不存在');
  const design=(await readFile(values.doc,'utf8')).replace(/^\uFEFF/,'').trim();
  const evidence=values.evidence ? (await readFile(values.evidence,'utf8')).replace(/^\uFEFF/,'').trim() : '';
  const title=(values.title ?? prior?.title ?? design.match(/^#\s+([^\r\n]+)$/m)?.[1] ?? '').trim();
  const delivery=values.delivery ?? prior?.delivery ?? 'report';
  if (!title || title.length>180) throw new Error('请用 --title 或 Markdown 一级标题指定 Feature 名称（1–180 字符）');
  if (!design || design.length>24000 || evidence.length>18000) throw new Error('设计文档须为 1–24,000 字符，证据须不超过 18,000 字符');
  if (!['report','candidate'].includes(delivery)) throw new Error('未知交付类型');
  if (prior && delivery!==(prior.delivery ?? 'report')) throw new Error('需要改变交付类型时请新建 Feature');
  if (delivery==='candidate' && !health.candidateEnabled) throw new Error('当前实例未配置候选工作区');
  const binding=values.designer ?? prior?.designerThreadId;
  if(binding && prior && binding!==prior.designerThreadId) throw Error('目标会话与已有设计不符');
  const preview={instance:base,designerThreadId:binding,title,delivery,designRev:(prior?.designRev ?? 0)+1,previousId:prior?.id,
    designChars:design.length,evidenceChars:evidence.length};
  if (!values.submit) return console.log(JSON.stringify({submitted:false,...preview},null,2));
  const result=binding ? await api('/api/designer-design',{designerThreadId:binding,id:prior?.id,
    expectedPlanRev:prior?.plans.at(-1)?.rev ?? 0,design,evidence,delivery}) : await api('/api/submit',{title,design,evidence,delivery,mode:'live',previousId:prior?.id});
  console.log(JSON.stringify({submitted:true,...preview,id:result.id,designRev:result.designRev,state:result.state},null,2));
}

main().catch(error=>{ console.error(error.message); process.exitCode=1; });
