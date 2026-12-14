import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {waitForWake} from './desktop-relay.mjs';

// Only race read-only readiness signals. Claiming in parallel would lose every runner-up.
export async function listen(bindings,{signal,onMessage,onOffline=()=>{},retryMs=1000}){
  if(!Array.isArray(bindings)||!bindings.length||new Set(bindings.map(b=>b.baseUrl)).size!==bindings.length)
    throw Error('Expected distinct factory bindings');
  const live=new Set();
  const cursor=[...bindings];
  while(!signal.aborted){
    const stop=new AbortController();
    const scope=AbortSignal.any([stop.signal,signal]);
    const probe=async binding=>{
      while(!scope.aborted){
        try{
          await waitForWake(binding,scope,'ready');
          live.delete(binding);
          return binding;
        }catch(err){
          if(scope.aborted)throw err;
          if(!live.has(binding)){onOffline(binding.threadId);live.add(binding);}
          await sleep(retryMs,null,{signal:scope});
        }
      }
    };
    let winner;
    try{winner=await Promise.race(cursor.map(probe));}
    catch(e){if(signal.aborted)return;throw e;}
    finally{stop.abort();}
    if(signal.aborted)return;
    cursor.push(...cursor.splice(cursor.indexOf(winner),1));
    // A competing consumer may have claimed this first. A failed POST is never replayed blindly.
    let message;
    try{message=await waitForWake(winner,signal,'claim');}
    catch{onOffline(winner.threadId);await sleep(retryMs);continue;}
    if(message)await onMessage(message);
  }
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const stop=new AbortController();
  process.once('SIGINT',()=>stop.abort());
  process.once('SIGTERM',()=>stop.abort());
  try{
    const bindings=JSON.parse(readFileSync(process.argv[2],'utf8'));
    await listen(bindings,{signal:stop.signal,onMessage:m=>console.log(JSON.stringify(m)),
      onOffline:id=>console.error('中继等待工厂恢复',id)});
  }catch{console.error('中继未能启动，请检查绑定文件。');process.exitCode=1;}
}
