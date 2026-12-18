import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {basename,join,resolve,relative} from 'node:path';
import {existsSync,mkdirSync,readdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {inspect,summary,writeArtifact} from './store.mjs';
import {drive} from './controller.mjs';
import {report} from './report.mjs';

const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const registry=home=>resolve(home,'registry');
export function register(home,dir,runnable=false) {
  const path=realpathSync(dir),state=inspect(path);
  if(!/^[a-f0-9-]{36}$/.test(state.id)) throw Error('运行标识无效');
  mkdirSync(registry(home),{recursive:true});
  writeArtifact(join(registry(home),state.id+'.json'),JSON.stringify({path,digest:state.digest,runnable}));
  return state.id;
}
function record(home,id) {
  const file=join(registry(home),id+'.json');
  const entry=JSON.parse(readFileSync(file,'utf8'));
  const state=inspect(entry.path);
  if(state.id!==id||entry.digest!==state.digest) throw Error('运行或配置已变更');
  return {...entry,state};
}
const names={audit:'等待终验',finished:'已终验',running:'执行中',paused:'已暂停',idle:'待启动','fully blocked':'全部受阻','partially blocked':'部分受阻'};
export function workspace(home,{run=drive}={}) {
  const busy=new Set(),errors=new Map(),nonce=randomUUID();
  return createServer((req,res)=>{
    const host='127.0.0.1:'+req.socket.localPort;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    const send=(status,body,type='text/html; charset=utf-8')=>res.writeHead(status,{'Content-Type':type}).end(body);
    if(req.headers.host!==host||req.headers.origin&&req.headers.origin!=='http://'+host)return send(403,'仅限本机同源工作台');
    try {
      if(req.method==='GET'&&req.url==='/'){
        let active=false;
        const rows=(existsSync(registry(home))?readdirSync(registry(home)):[]).filter(f=>/^[0-9a-f-]{36}\.json$/.test(f)).map(f=>{
          const id=basename(f,'.json');
          try {
            const {state,runnable}=record(home,id),s=summary(state);
            const running=busy.has(id)||!!state.workerPid;
            active||=running;
            const action=running?'pause':'start';
            const button=runnable && !s.sha&&!state.stop&&(running||['idle','paused'].includes(s.status))?
              '<form method="post" action="/runs/'+id+'/'+action+'?key='+nonce+'"><button>'+(running?'暂停后续派发':'启动 Codex 执行')+'</button></form>':'';
            return {at:s.updated,html:'<article><h2><a href="/runs/'+id+'">'+esc(s.name)+'</a>　<small>'+names[s.status]+'</small></h2><p>'+s.tasks.filter(t=>t.status==='approved').length+' / '+s.tasks.length+' 个节点通过　·　'+(running&&!s.tokens?'等待用量回执':'已记录 '+s.tokens.toLocaleString('en-US')+' Token')+'　·　'+esc(new Date(s.updated).toLocaleString('zh-CN'))+'</p><small>'+(s.sha?'候选 ':'基线 ')+esc((s.sha??state.base).slice(0,12))+'</small>'+button+esc(errors.get(id)??'')+'</article>'};
          } catch{return {at:'',html:'<p>'+id+' 未能读取，检查目录或重新登记。</p>'};}
        }).sort((a,b)=>b.at.localeCompare(a.at));
        return send(200,'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'+(active?'<meta http-equiv="refresh" content="15">':'')+'<title>软件工厂 · 工作台</title><style>'+readFileSync(new URL('../../web/autonomy.css',import.meta.url),'utf8')+'button{font:inherit;background:#165846;color:white;border:none;border-radius:6px;padding:7px 16px;cursor:pointer}h2 a{color:#165846}</style><main><nav>软件工厂　/　自主执行</nav><h1>工厂实例</h1>'+rows.map(x=>x.html).join('')+'<details '+(rows.length?'':'open')+'><summary>新建运行</summary><p>在工厂目录用本地清单固定项目、目标、允许修改的文件和预算。</p><code>node scripts/factory.mjs init 新目录 清单.json</code><p>刷新这里查看运行。要允许本页启动付费执行，在本机运行 <code>node scripts/factory.mjs register 运行目录 --codex</code>。仅查看时省略 --codex。旧运行使用 node src/server.mjs。</p></details></main></html>');
      }
      const match=/^\/runs\/([a-f0-9-]{36})(.*)$/.exec(req.url);
      if(!match)return send(404,'未知入口');
      const [,id,path]=match;
      const {state,runnable,path:dir}=record(home,id);
      if(req.method==='GET'&&!path)return send(200,report(dir,{portal:true,imageRoot:'/runs/'+id}));
      const file=/^\/attempts\/([a-f0-9-]{36})\/(preview|probe)\/((?:[\w-]+\/)?[\w-]+\.png)$/.exec(path);
      if(req.method==='GET'&&file){
        const [,attempt,folder,name]=file;
        const a=state.nodes.flatMap(n=>n.attempts).find(x=>x.id===attempt);
        const image=(folder==='probe'?a?.probe?.screenshots:a?.previews?.flatMap(p=>p.screenshots))?.find(x=>x.file===name);
        if(!image)return send(404,'没有登记这张图片');
        const src=join(dir,'attempts',attempt,folder,name);
        if(relative(src,realpathSync(src)))return send(404,'路径异常');
        const bytes=readFileSync(src);
        if(createHash('sha256').update(bytes).digest('hex')!==image.sha256)return send(409,'图片已变更');
        return send(200,bytes,'image/png');
      }
      if(req.method!=='POST'||!runnable||req.headers.origin!=='http://'+host||state.final||state.stop)return send(403,'无此执行权限');
      if(path==='/start?key='+nonce){
        if(busy.has(id)||state.workerPid||!['idle','paused'].includes(summary(state).status))return send(409,'已运行或需要核对');
        busy.add(id);errors.delete(id);
        Promise.resolve().then(()=>run(dir)).catch(e=>errors.set(id,e.message)).finally(()=>busy.delete(id));
      }else if(path==='/pause?key='+nonce&&state.workerPid){
        writeFileSync(join(dir,'pause.request'),new Date().toISOString());
      }else return send(403,'操作已失效');
      res.writeHead(303,{Location:'/'}).end();
    }catch{return send(404,'未能读取运行或证据');}
  });
}
export function launch(){
  const home=resolve(process.env.FACTORY_HOME??'.local/autonomy');
  const server=workspace(home);
  server.listen(Number(process.env.FACTORY_PORT??4191),'127.0.0.1',()=>console.log('http://127.0.0.1:'+server.address().port+'/'));
}
