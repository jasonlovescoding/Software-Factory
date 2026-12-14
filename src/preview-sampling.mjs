import {cpus,platform} from 'node:os';

// Only the operator's registered profile names page methods. No script from a model.
export async function samplePreview(page,profile,remaining){
  const {api,frames,settleFrames,widths,fov,bandMethod}=profile;
  if (bandMethod !== undefined && (typeof bandMethod !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(bandMethod) || ['constructor','prototype'].includes(bandMethod))) throw new Error('Invalid sampling bandMethod');
  if(!/^[A-Za-z][A-Za-z0-9_]*$/.test(api)||!Number.isSafeInteger(frames)||frames<1||
    !Number.isSafeInteger(settleFrames)||settleFrames<1||!(fov>0&&fov<180)||!Array.isArray(widths)||!widths.length||
    widths.some(w=>!Number.isFinite(w)||w<=0))throw Error('Invalid camera sampling profile');
  const ready=await page.evaluate(api=>{
    const v=window[api],r=v.report();
    return {readyMs:r.readyMs,observedReadyMs:performance.now(),camera:r.camera,target:r.target,aspect:r.cameraAspect};
  },api);
  const canvas=page.locator('canvas').first();
  const rect=await canvas.boundingBox({timeout:remaining()});
  await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
  const start=await page.evaluate(()=>performance.now());
  await page.mouse.wheel(0,-120);
  const wheel=await page.evaluate(async ({api,start,ready})=>{
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const camera=window[api].report().camera;
    return {elapsedMs:performance.now()-start,deltaY:-120,camera,moved:camera.some((x,i)=>x!==ready.camera[i])};
  },{api,start,ready});
  const samples=await page.evaluate(async ({api,frames,settleFrames,widths,fov,ready,bandMethod})=>{
    const v=window[api],t=ready.target,d=ready.camera.map((x,i)=>x-t[i]),len=Math.hypot(...d);
    const next=()=>new Promise(r=>requestAnimationFrame(()=>r(performance.now())));
    const samples=[];
    try{
      for(const width of widths){
        const ratio=2*Math.tan(fov*Math.PI/360)*ready.aspect;
        const p=d.map((x,i)=>t[i]+x*width/(len*ratio));
        v.setPose(p,t);
        for(let j=0;j<settleFrames;j++)await next();
        const ms=[];let last=await next();
        for(let j=0;j<frames;j++){
          v.setPose(p,t);const now=await next();ms.push(now-last);last=now;
        }
        const r=v.report();
        samples.push({width,actualWidth:Math.hypot(...r.camera.map((x,i)=>x-r.target[i]))*ratio,
          ...(bandMethod ? {band:v[bandMethod]()} : {}),camera:r.camera,stats:r.stats,ms,meanMs:ms.reduce((a,b)=>a+b,0)/ms.length});
      }
    }finally{v.setPose(ready.camera,t);await next()}
    return samples;
  },{api,frames,settleFrames,widths,fov,ready,bandMethod});
  return {host:{cpu:cpus()[0]?.model,platform:platform()},ready,wheel,samples,method:'Fresh offline profile. Observed ready after page ready marker; wheel to two animation frames including driver latency. Fixed pose redraw per animation frame, last renderer counters from page API. Not GPU time.'};
}
