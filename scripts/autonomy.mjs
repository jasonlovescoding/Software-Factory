import {register} from '../src/autonomy/workspace.mjs';
import {readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {dirname,resolve,join,relative,sep,isAbsolute} from 'node:path';
import {verifyRun} from '../src/autonomy/verify.mjs';
import {drive,initialize,audit} from '../src/autonomy/controller.mjs';
import {report} from '../src/autonomy/report.mjs';
import {inspect,summary} from '../src/autonomy/store.mjs';
import {materialize} from '../src/autonomy/snapshot.mjs';

const [action,folder,...args]=process.argv.slice(2);
const usage='node scripts/autonomy.mjs init DIR MANIFEST | register DIR [--codex] | run DIR --codex | pause DIR | recover DIR ATTEMPT NOTE --codex | verify DIR | report DIR NEW_HTML [--linked] | status DIR | export DIR EMPTY_DIRECTORY | audit DIR SHA NOTE';
if(!folder) throw Error(usage);
const dir=resolve(folder), pause=join(dir,'pause.request');
async function main() {
  if(action==='init' && args.length===1) {
    const input=JSON.parse(readFileSync(args[0],'utf8').replace(/^\uFEFF/,''));
    mkdirSync(dirname(dir),{recursive:true});
    const state=await initialize(dir,input);
    if(process.env.FACTORY_HOME) register(process.env.FACTORY_HOME,dir);
    return state;
  }
  if(action==='register' && (!args.length || args.length===1 && args[0]==='--codex')) {
    register(process.env.FACTORY_HOME??'.local/autonomy',dir,args.length===1);
    return inspect(dir);
  }
  if(action==='report' && (args.length===1 || (args.length===2 && args[1]==='--linked'))) {
    let imageRoot;
    if(args[1]){
      const path=relative(dirname(resolve(args[0])),dir);
      if(isAbsolute(path)) throw Error('链接报告与运行目录须位于同一卷');
      imageRoot='./'+(path?path.split(sep).map(encodeURIComponent).join('/'):'.');
    }
    writeFileSync(resolve(args[0]),report(dir,{imageRoot}),{flag:'wx'});
    return inspect(dir);
  }
  if(action==='verify') {console.log(JSON.stringify(await verifyRun(dir))); return inspect(dir);}
  if(action==='status') return inspect(dir);
  if(action==='pause') {
    const state=inspect(dir);
    writeFileSync(pause,new Date().toISOString());
    console.log('等待在途执行结束，暂停后续派工。');
    return state;
  }
  if(action==='export' && args.length===1) {
    const state=inspect(dir);
    await verifyRun(dir);
    await materialize({repo:join(dir,'repo.git'),sha:state.final,workspace:resolve(args[0])});
    return state;
  }
  if(action==='audit' && args.length===2) return audit(dir,...args);
  if((action==='run' && args.length===1 || action==='recover' && args.length===3) && args.at(-1)==='--codex') {
    const abort=new AbortController();
    process.once('SIGINT',()=>abort.abort());

    return drive(dir,{signal:abort.signal,recovery:action==='recover'?{attempt:args[0],note:args[1]}:undefined,
      onUpdate(s,e){console.log(JSON.stringify({at:s.updated,event:e,status:s.status,tokens:s.tokens}));}});
  }
  throw Error(usage);
}
try {
  const state=await main(), result=summary(state);
  console.log(JSON.stringify(result,null,2));
  if (['run','recover'].includes(action) && !state.final) process.exitCode=2;
} catch(error) { console.error(error.message); process.exitCode=1; }
