import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import {request as httpRequest} from 'node:http';
import {Readable} from 'node:stream';
import {featureStatus} from './task-artifacts.mjs';
import {executionLimits} from './execution-limits.mjs';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const timeout=()=>AbortSignal.timeout(executionLimits.portalForwardTimeoutMs);

export function factoryPipePath(name) {
  if(process.platform!=='win32' || !/^factory-[a-z0-9-]+$/.test(name)) throw Error('无效的本机工厂管道');
  return '\\\\.\\pipe\\'+name;
}

function pipeRequest(profile,path,options) {
  const headers={...options.headers,host:'factory-pipe',authorization:'Bearer '+profile.pipeToken};
  return new Promise((resolve,reject)=>{
    const request=httpRequest({socketPath:factoryPipePath(profile.pipe),path,method:options.method ?? 'GET',headers,
      signal:options.signal},response=>{
      if(response.statusCode>=300 && response.statusCode<400) {
        response.resume();
        reject(Error('工厂管道不能重定向'));
        return;
      }
      const stream=[204,205,304].includes(response.statusCode) ? null : Readable.toWeb(response);
      resolve(new Response(stream,{status:response.statusCode,headers:response.headers}));
    });
    request.on('error',reject);
    request.end(options.body);
  });
}

export function projectFactories({profiles,registry,identity,fetcher=fetch}) {
  const profilesByDesigner=new Map();
  const ports=new Set();
  const reservedPaths=new Set([identity.database,identity.candidate,identity.merge].filter(Boolean));
  for(const profile of profiles) {
    const {designerThreadId,port,label,instance,pipe,pipeToken}=profile;
    if(pipe) factoryPipePath(pipe);
    const endpoint=pipe ?? port;
    const invalidEndpoint=pipe ? port!==undefined || !/^[a-f0-9]{64}$/.test(pipeToken ?? '') :
      (!Number.isInteger(port) || port<1 || port>65535 || port===identity.port);
    if(!uuid.test(designerThreadId) || invalidEndpoint || !label || !instance || profilesByDesigner.has(designerThreadId) || ports.has(endpoint)) {
      throw Error('工厂登记清单含无效或重复的会话、端口或实例名');
    }
    const paths=[profile.database,profile.candidate,profile.merge];
    if(new Set(paths).size!==3 || paths.some(path=>typeof path!=='string' || !/^[0-9a-f]{64}$/.test(path) || reservedPaths.has(path))) {
      throw Error('登记清单须为每个工厂提供不同的数据库、候选和合入工作区');
    }
    for(const path of paths) reservedPaths.add(path);
    profilesByDesigner.set(designerThreadId,profile);
    ports.add(endpoint);
  }
  let saved=[];
  try {saved=JSON.parse(readFileSync(registry,'utf8'));}
  catch(error) {if(error.code!=='ENOENT') throw error;}
  const registered=new Set(saved.filter(id=>profilesByDesigner.has(id)));
  const origin=profile=>profile.pipe ? 'http://factory-pipe' : 'http://127.0.0.1:'+profile.port;
  const fetchChild=(profile,path,options)=>profile.pipe ? pipeRequest(profile,path,options) : fetcher(origin(profile)+path,options);
  const protectedPaths=profile=>[profile.database,profile.candidate,profile.merge].filter(Boolean);

  function getProfile(designerThreadId) {
    const profile=profilesByDesigner.get(designerThreadId);
    if(!profile) throw Error('此 Designer 尚未获准登记工厂');
    return profile;
  }
  async function checked(profile,signal) {
    const response=await fetchChild(profile,'/api/project-factory-identity',{redirect:'error',signal});
    if(!response.ok) throw Error('未找到支持登记的工厂实例');
    const child=await response.json();
    if((profile.pipe ? child.pipe!==profile.pipe : child.port!==profile.port) || child.instance!==profile.instance || child.owner!==profile.designerThreadId ||
       !child.database || !child.candidate || !child.merge) throw Error('工厂身份、候选工作区或合入配置与登记要求不符');
    const paths=protectedPaths(child);
    if(paths.some((path,index)=>protectedPaths(profile)[index]!==path)) throw Error('工厂执行路径与获准配置不符');
    return child;
  }
  return {
    reserved:threadId=>profilesByDesigner.has(threadId),
    registered:threadId=>registered.has(threadId),
    async register({designerThreadId}) {
      const profile=getProfile(designerThreadId);
      await checked(profile,timeout());
      const next=[...new Set([...registered,designerThreadId])];
      writeFileSync(registry+'.tmp',JSON.stringify(next));
      renameSync(registry+'.tmp',registry);
      registered.add(designerThreadId);
      return {designerThreadId,path:'/factory/'+designerThreadId+'/'};
    },
    async list() {
      return Promise.all([...registered].map(async designerThreadId=>{
        const profile=getProfile(designerThreadId);
        const path='/factory/'+designerThreadId+'/';
        try {
          const signal=timeout();
          await checked(profile,signal);
          const response=await fetchChild(profile,'/api/runs',{redirect:'error',signal});
          if(!response.ok) throw Error('无法读取工厂运行');
          const runs=await response.json();
          return {designerThreadId,path,label:profile.label,online:true,
            runs:runs.filter(run=>run.designerThreadId===designerThreadId && run.state!=='superseded')
              .map(run=>{
                const {id,title,designerName,state,designRev,calls,archivedAt,plans,interventions}=run;
                const plan=plans?.at(-1);
                const version=plan && (plan.version ?? {epoch:designRev-1,ver:plans.length-1,rev:0});
                return {id,title,designerName,state,designRev,calls,archivedAt,version,interventions,featureStatus:featureStatus(run)};
              })};
        } catch {return {designerThreadId,path,label:profile.label,online:false,runs:[]};}
      }));
    },
    async forward(designerThreadId,path,method,body,signal,pageKey,sameOrigin=false) {
      if(!registered.has(designerThreadId)) throw Error('工厂尚未登记');
      const profile=getProfile(designerThreadId);
      await checked(profile,signal);
      const url=new URL(path,origin(profile));
      if(url.origin!==origin(profile) || !url.pathname.startsWith('/api/') || url.pathname==='/api/agent-tools') {
        throw Error('此接口不在工作台开放范围内');
      }
      return fetchChild(profile,url.pathname+url.search,{method,signal,redirect:'error',
        ...(method==='POST' ? {headers:{'Content-Type':'application/json',...(sameOrigin?{'Sec-Fetch-Site':'same-origin'}:{}),...(uuid.test(pageKey)?{'X-Factory-Page':pageKey}:{})},body:JSON.stringify(body)} : {})});
    },
  };
}
