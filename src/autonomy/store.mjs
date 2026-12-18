import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {existsSync,mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {digest} from './contract.mjs';

export function writeArtifact(file,contents) {
  const tmp = file+'.'+randomUUID()+'.tmp';
  writeFileSync(tmp,contents,{flag:'wx'});
  renameSync(tmp,file);
}

// Hold an OS-backed lease independently of the short SQLite commits which
// publish each transition. A process crash releases it without polling PIDs.
export function openStore(dir,{create=false}={}) {
  if (create) mkdirSync(dir,{recursive:false});
  const file=join(dir,'autonomy.sqlite');
  if (!create && !existsSync(file)) throw Error('运行不存在');
  const lease=new DatabaseSync(join(dir,'lease.sqlite'));
  let db;
  try {
    lease.exec('BEGIN IMMEDIATE');
    db=new DatabaseSync(file);
    db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY, at TEXT, event TEXT)');
    const row=db.prepare('SELECT body FROM state WHERE id=1').get();
    const state=row && JSON.parse(row.body);
    if (!create && (!state || state.digest!==digest(state.config))) throw Error('配置快照损坏或初始化未完成');
    return {state,
      save(state,event) {
        state.updatedAt=new Date().toISOString();
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('INSERT OR REPLACE INTO state VALUES(1,?)').run(JSON.stringify(state));
          db.prepare('INSERT INTO journal(at,event) VALUES(?,?)').run(state.updatedAt,JSON.stringify(event));
          db.exec('COMMIT');
        } catch(e) { db.exec('ROLLBACK'); throw e; }
      },
      close(){db.close(); lease.close();}
    };
  } catch(e) {
    db?.close(); lease.close();
    if (e.errcode===5) throw Error('另一调度进程持有此运行');
    throw e;
  }
}
export function inspect(dir) {
  const db=new DatabaseSync(join(dir,'autonomy.sqlite'),{readOnly:true,timeout:2000});
  try {
    const state=JSON.parse(db.prepare('SELECT body FROM state WHERE id=1').get().body);
    if (state.digest!==digest(state.config)) throw Error('配置快照不一致');
    // Never display a dead worker as running. The next writer durably
    // reconciles the projection without replaying a dispatch.
    if (state.workerPid) {
      try {process.kill(state.workerPid,0);}
      catch (error) {
        if (error.code==='ESRCH') {
          delete state.workerPid;
          for (const node of state.nodes.filter(n=>n.status==='running')) {
            node.status='blocked';
            node.reason='进程已退出，回执待核对';
            node.attempts.at(-1).status='interrupted';
          }
        }
      }
    }
    return state;
  } finally {db.close();}
}
export const allAttempts = state=>state.nodes.flatMap(n=>n.attempts);
export const tokens = a=>(a.usage?.input_tokens||0)+(a.usage?.output_tokens||0);
export function summary(state) {
  const attempts=allAttempts(state), unresolved=state.nodes.filter(n=>n.status==='blocked');
  const active=state.nodes.some(n=>['ready','running'].includes(n.status));
  const status=state.audit?'finished':state.final?'audit':state.paused?'paused':state.stop?'fully blocked':
    unresolved.length?(active && state.workerPid?'partially blocked':'fully blocked'):
      state.workerPid || state.nodes.some(n=>n.status==='running')?'running':'idle';
  return {id:state.id, name:state.config.name, status, stop:state.stop, start:state.startedAt, updated:state.updatedAt,
    sha:state.final, tokens:attempts.reduce((sum,a)=>sum+tokens(a),0),
    tasks:state.nodes.map(n=>({id:n.id,title:n.title,status:n.status,role:n.role,redos:n.redos,
      sha:n.accepted??n.candidate,reason:n.reason,attempt:n.attempts.at(-1)?.id}))};
}
