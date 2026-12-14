import {executionLimits,executionLimitSettings} from './execution-limits.mjs';

// The wake is an in-process hint. A restart always scans durable state once.
export function startEventService({subscribe,run,nextDeadline=()=>Infinity,onError,
  reconcileMs}) {
  let stopped=false,running=false,dirty=false,wake,deadline;
  function request() {
    if(stopped) return;
    dirty=true;
    if(!running && !wake) wake=setImmediate(flush);
  }
  async function flush() {
    wake=undefined;
    dirty=false;
    running=true;
    clearTimeout(deadline);
    try {await run();}
    catch(error) {onError(error);}
    finally {
      running=false;
      if(!stopped) {
        if(dirty) request();
        else {
          const delay=nextDeadline()-Date.now();
          if(Number.isFinite(delay)) deadline=setTimeout(request,Math.min(0x7fffffff,Math.max(0,delay))).unref();
        }
      }
    }
  }
  const unsubscribe=subscribe(request);
  let fallback;
  function scheduleFallback() {
    clearInterval(fallback);
    fallback=setInterval(request,reconcileMs ?? executionLimits.dagReconcileMs).unref();
  }
  const unsubscribeLimits=reconcileMs===undefined ? executionLimitSettings.subscribe(scheduleFallback) : undefined;
  scheduleFallback();
  request();
  return ()=>{
    stopped=true;
    unsubscribe?.();
    unsubscribeLimits?.();
    clearImmediate(wake);
    clearTimeout(deadline);
    clearInterval(fallback);
  };
}

export function startDagController(ctl,onError) {
  return startEventService({
    subscribe(wake) {
      const unsubscribe=ctl.subscribeChanges(wake);
      const closeQueue=ctl.subscribeMergeQueue(wake);
      return ()=>{unsubscribe();closeQueue?.();};
    },
    run() {
      // Wait for each job in its own execution path. A slow sibling does not
      // reserve the whole dispatch service until the batch finishes.
      for(const job of ctl.dispatchReady()) job.catch(onError);
    },
    nextDeadline:()=>ctl.nextDutyDeadline(),
    onError,
  });
}
