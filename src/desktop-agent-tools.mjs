import {randomUUID,timingSafeEqual} from 'node:crypto';
import {createAgentPool} from './agent-pool.mjs';

export function createDesktopAgentTools({secret,runners,tickets}) {
  if(typeof secret!=='string' || !/^[a-f0-9]{64}$/.test(secret)) throw new Error('无效的本机智能体授权');
  const pool=createAgentPool();
  const sessions=new Map();
  const allowed=()=>tickets().filter(ticket=>ticket.provider!=='codex' && runners.run.available(ticket.provider));
  function session(id) {
    if(!sessions.has(id)) throw new Error('智能体工具会话已过期，请重新连接');
    sessions.set(id,Date.now());
    return id;
  }
  return {
    authorized(header) {
      const incoming=Buffer.from(header ?? '');
      const expected=Buffer.from('Bearer '+secret);
      return incoming.length===expected.length && timingSafeEqual(incoming,expected);
    },
    invoke(body) {
      if(body.action==='open') {
        for (const [id,at] of sessions) if (Date.now()-at>3600000) sessions.delete(id);
        if(sessions.size>=64) throw new Error('本机智能体工具会话已满');
        const id=randomUUID();
        sessions.set(id,Date.now());
        return {session:id};
      }
      if(body.action==='list') return {models:allowed().map(({id,provider,model,effort,label})=>({id,provider,model,effort,label}))};
      const owner=session(body.session);
      if(body.action==='status') return pool.status(owner,body.id);
      if(body.action==='wait') return pool.wait(owner,body.id);
      if(body.action!=='start') throw new Error('未知智能体工具操作');
      const profile=allowed().find(ticket=>ticket.id===body.ticket);
      if(!profile) throw new Error('请选择本机已连接的非 Codex 模型票卡');
      const instruction=typeof body.instruction==='string' ? body.instruction.trim() : '';
      if(!instruction || instruction.length>12000) throw new Error('子任务说明须为 1 至 12000 字符');
      return pool.start(owner,async()=>{
        try {
          const result=await runners.run('actor',{helperInstruction:instruction,modelProfile:profile,
            choices:[],maxOutputTokens:900},profile.provider,{signal:AbortSignal.timeout(90000)});
          if(typeof result.report!=='string' || !result.report.trim()) throw new Error();
          return {provider:profile.provider,model:profile.model,effort:profile.effort,
            report:result.report,usage:result.usage};
        } catch(error) { throw new Error(error?.diagnostic?.code ? '子代理未完成：'+error.diagnostic.code : '子代理未返回有效报告'); }
      });
    },
  };
}
