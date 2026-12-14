import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync} from 'node:fs';
import {listen} from './desktop-relay-service.mjs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// A failed listener must not take down the Desktop tool session supervising it.
export async function supervise(file,{signal,onMessage,onStart=()=>{},onOffline=()=>{},retryMs=1000}){
  while(!signal.aborted){
    const worker=new Worker(new URL(import.meta.url),{workerData:{file}});
    const stop=()=>void worker.terminate();
    signal.addEventListener('abort',stop,{once:true});
    const exit=new Promise(r=>worker.once('exit',r));
    worker.on('message',event=>{
      if(signal.aborted)return;
      if(event.message)onMessage(event.message);
      else if(event.offline)onOffline(event.offline);
    });
    worker.on('error',()=>onOffline('listener'));
    onStart(worker);
    await exit;
    signal.removeEventListener('abort',stop);
    if(!signal.aborted)await delay(retryMs);
  }
}
if(!isMainThread && workerData?.file){
 const bindings=JSON.parse(readFileSync(workerData.file,'utf8'));
 await listen(bindings,{signal:new AbortController().signal,
   onMessage:message=>parentPort.postMessage({message}),
   onOffline:offline=>parentPort.postMessage({offline})});
}else if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const stop=new AbortController();
 process.once('SIGINT',()=>stop.abort());
 process.once('SIGTERM',()=>stop.abort());
 await supervise(resolve(process.argv[2]),{signal:stop.signal,onMessage:m=>console.log(JSON.stringify(m)),
   onOffline:()=>console.error('监听中断，正在重新连接')});
}
