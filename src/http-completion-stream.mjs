import {executionLimits} from './execution-limits.mjs';
export async function readCompletionStream(response,{signal,onFrame,onContent}) {
  if(!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
    throw new Error('缺少 SSE 响应');
  }
  const reader=response.body.getReader();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let buffer='',answer='',finish,usage,total=0,seenFrame=false,seenContent=false;
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  try {
    while(true) {
      signal.throwIfAborted();
      const {done,value}=await reader.read();
      signal.throwIfAborted();
      if(done) break;
      total+=value.byteLength;
      if(total>executionLimits.streamBytes) throw new Error('SSE 响应超出读取上限');
      buffer+=decoder.decode(value,{stream:true});
      let boundary;
      while((boundary=/\r?\n\r?\n/.exec(buffer))) {
        const block=buffer.slice(0,boundary.index);
        buffer=buffer.slice(boundary.index+boundary[0].length);
        const data=block.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
        if(!data) continue;
        if(data.trim()==='[DONE]') {
          if(!finish) throw new Error('SSE 缺少结束原因');
          return {answer,finish,usage};
        }
        const frame=JSON.parse(data);
        if(!frame || frame.error || !Array.isArray(frame.choices)) throw new Error('SSE 帧无效');
        if(!seenFrame) { seenFrame=true;onFrame(); }
        const choice=frame.choices.find(item=>item.index===0 || item.index===undefined);
        if(frame.usage) usage=frame.usage;
        if(!choice) continue;
        const content=choice.delta?.content;
        if(typeof content==='string' && content) {
          if(finish) throw new Error('完成后收到额外正文');
          if(!seenContent && content.trim()) { seenContent=true;onContent(); }
          answer+=content;
        }
        if(choice.finish_reason) finish=choice.finish_reason;
      }
    }
    throw new Error('SSE 在完整结束帧之前断开');
  } catch(error) {
    if(usage && !signal.aborted) error.streamUsage=usage;
    throw error;
  } finally {
    signal.removeEventListener('abort',cancel);
    cancel();
  }
}
