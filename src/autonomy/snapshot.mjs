// Controller-only Git object store. Never run Git in a model-writable directory.
// Workspaces contain file bytes only. Stop their writers before calling freeze().
import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, readdir, realpath, unlink, writeFile} from 'node:fs/promises';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';

const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'Factory', GIT_AUTHOR_EMAIL: 'factory@localhost',
  GIT_COMMITTER_NAME: 'Factory', GIT_COMMITTER_EMAIL: 'factory@localhost',
};
const decode = bytes => new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);

function git(cwd, args, {input, extra, allowConflict = false} = {}) {
  return new Promise((accept, reject) => {
    // Keep executable lookup in the trusted process directory, never in the source.
    const child = execFile('git', ['-C',cwd,
      '-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.autocrlf=false',
      '-c','core.attributesFile=/dev/null','-c','gc.auto=0','-c','commit.gpgSign=false', ...args,
    ], {env:{...env, ...extra}, windowsHide:true, encoding:'buffer', maxBuffer:Infinity},
    (err, stdout, stderr) => {
      if (err && !(allowConflict && err.code === 1)) {
        reject(new Error('Git '+args[0]+' failed: '+(stderr.toString().trim() || err.code)));
      } else accept({code:err?.code ?? 0, stdout});
    });
    child.stdin.on('error', err => { if (err.code !== 'EPIPE') reject(err); });
    child.stdin.end(input);
  });
}
const line = async (...args) => decode((await git(...args)).stdout).trim();
function oid(value) {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))
    throw new Error('Expected a full Git commit SHA');
  return value;
}
function checkPath(path) {
  if (typeof path !== 'string' || !path || path.split('/').some(part =>
    !part || /[\\:\x00-\x1f<>"?*|]|[. ]$/u.test(part) ||
    /^(?:\.git|\.codex|\.factory|node_modules|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.env(?:\..*)?|credentials\.json|auth\.json|id_(?:rsa|dsa|ed25519|ecdsa)|.*\.(?:key|pem|p12|pfx))$/i.test(part) ||
    /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|git~[0-9]+)(?:\.|$)/i.test(part)))
    throw new Error('Unsafe snapshot path: '+path);
  return path;
}
function local(path) {
  if (typeof path !== 'string' || !path || /^[/\\]{2}/.test(path))
    throw new Error('Expected a local directory');
  return resolve(path);
}
async function directory(path, empty = false) {
  const root = local(path);
  if (empty) await mkdir(root, {recursive:true});
  const info = await lstat(root);
  if (info.isSymbolicLink() || !info.isDirectory() || relative(root, await realpath(root)) !== '')
    throw new Error('Snapshot directory may not be a link: '+root);
  if (empty && (await readdir(root)).length) throw new Error('Directory must be empty: '+root);
  return root;
}
function separate(a,b) {
  for (const [parent, child] of [[a,b],[b,a]]) {
    const path = relative(parent, child);
    if (!isAbsolute(path) && path !== '..' && !path.startsWith('..'+sep))
      throw new Error('Source, store and workspace must be separate');
  }
}

// Only commits reachable from an explicitly registered snapshot may be opened.
async function checkCommit(repo, sha) {
  oid(sha);
  if (await line(repo, ['rev-parse','--verify','refs/factory/snapshots/'+sha]) !== sha)
    throw new Error('Unregistered snapshot');
}
async function tree(repo, sha) {
  const entries = new Map(), names = new Map();
  const records = decode((await git(repo,['ls-tree','-r','-z',oid(sha)])).stdout);
  for (const record of records.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, hash] = record.slice(0,tab).split(' ');
    const path = checkPath(record.slice(tab+1));
    if (type !== 'blob' || !['100644','100755'].includes(mode))
      throw new Error('Links and submodules are not allowed: '+path);
    // Reject ambiguous names on Windows, including collisions between a directory and a file.
    const parts = path.split('/');
    for (let i=1;i<=parts.length;i++) {
      const name = parts.slice(0,i).join('/');
      const key = name.normalize('NFC').toUpperCase();
      if (names.has(key) && names.get(key) !== name) throw new Error('Ambiguous snapshot path: '+name);
      names.set(key,name);
    }
    entries.set(path,{mode,hash});
  }
  return entries;
}

export async function initRepo({source, sha, repo}) {
  oid(sha);
  source = await directory(source);
  separate(source,local(repo));
  // Don't let Git discover some unrelated repository above the supplied source.
  if (relative(source, await line(source,['rev-parse','--absolute-git-dir'])) !== '' &&
      relative(source, await line(source,['rev-parse','--show-toplevel'])) !== '')
    throw new Error('Expected a repository root');
  if (await line(source,['cat-file','-t',sha]) !== 'commit') throw new Error('Expected a commit');
  const commitBytes = (await git(source,['cat-file','commit',sha])).stdout;
  await tree(source,sha);
  repo = await directory(repo,true);
  await git(repo,['init','--bare','--template=','--object-format='+(sha.length === 40 ? 'sha1' : 'sha256'),'.']);
  // No origin, local hardlinks, inherited history/refs, filters, merge drivers or checkout hooks.
  await mkdir(join(repo,'info'),{recursive:true});
  await writeFile(join(repo,'info','attributes'), '* -text -ident -filter !eol !working-tree-encoding !merge\n');
  // Pack the selected tree directly into the store. A shallow fetch would start
  // upload-pack and spend most of its time delta-searching near-identical assets.
  await git(source,['pack-objects','--window=0','--compression=1','--revs',
    join(repo,'objects','pack','pack')],{input:sha+'^{tree}\n'});
  const imported = await line(repo,['hash-object','-w','-t','commit','--stdin'],{input:commitBytes});
  if (imported !== sha) throw new Error('Source commit hash mismatch');
  await writeFile(join(repo,'shallow'),sha+'\n',{flag:'wx'});
  await git(repo,['update-ref','refs/factory/snapshots/'+sha,sha]);
  await checkCommit(repo,sha);
  return sha;
}

async function privateIndex(repo, callback) {
  const index = join(repo,'factory-index-'+randomUUID());
  try { return await callback({GIT_INDEX_FILE:index}); }
  finally { await unlink(index).catch(error => {if (error.code !== 'ENOENT') throw error;}); }
}

export async function materialize({repo, sha, workspace}) {
  repo = await directory(repo);
  separate(repo,local(workspace));
  await checkCommit(repo,sha);
  workspace = await directory(workspace,true);
  await privateIndex(repo, async extra => {
    await git(repo,['read-tree',sha],{extra});
    await git(repo,['--work-tree='+workspace,'checkout-index','-a'],{extra});
  });
}

// The exact bytes that passed boundary checks are the bytes written to Git, including
// ignored files. No .gitignore, clean filter, model-authored index or external tool runs.
async function inspect(root, prefix, visit) {
  for (const raw of await readdir(join(root,prefix),{encoding:'buffer'})) {
    const name = decode(raw), path = prefix+name;
    const full = join(root,path), info = await lstat(full,{bigint:true});
    if (info.isSymbolicLink() || relative(root,await realpath(full)).split(sep).join('/') !== path)
      throw new Error('Link in workspace: '+path);
    if (info.isDirectory() && (path === '.factory' || /^node_modules$/i.test(name))) continue;
    checkPath(path);
    if (info.isDirectory()) {
      await inspect(root,path+'/',visit);
    } else {
      if (!info.isFile() || info.nlink !== 1n) throw new Error('Expected private regular file: '+path);
      const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await handle.stat({bigint:true});
        if (stat.ino !== info.ino || stat.dev !== info.dev || stat.nlink !== 1n || !stat.isFile())
          throw new Error('File changed during inspection: '+path);
        await visit(path, await handle.readFile(), stat);
      } finally { await handle.close(); }
    }
  }
}

async function commit(repo, resultTree, parents, message, extra) {
  const sha = await line(repo,['commit-tree',resultTree,...parents.flatMap(id=>['-p',id])],
    {input:message+'\n',extra});
  await tree(repo,sha);
  await git(repo,['update-ref','refs/factory/snapshots/'+oid(sha),sha]);
  return sha;
}

export async function freeze({repo,base,workspace,allow,message='Actor delivery'}) {
  repo = await directory(repo);
  workspace = await directory(workspace);
  separate(repo,workspace);
  await checkCommit(repo,base);
  if (!Array.isArray(allow)) throw new Error('Missing write scope');
  for (const path of allow) checkPath(typeof path === 'string' ? path.replace(/\/$/,'') : path);
  const before = await tree(repo,base);
  const files = [], index = [];
  function change(path) {
    if (!allow.some(rule => rule.endsWith('/') ? path.startsWith(rule) : path === rule))
      throw Object.assign(new Error('Outside write scope: '+path),{code:'OUTSIDE_SCOPE',path});
    files.push(path);
  }
  await inspect(workspace,'', async (path,bytes,stat) => {
    const previous = before.get(path);
    const mode = process.platform === 'win32' ? (previous?.mode ?? '100644') :
      (stat.mode & 0o100n ? '100755' : '100644');
    const hash = createHash(base.length === 40 ? 'sha1' : 'sha256')
      .update('blob '+bytes.length+'\0').update(bytes).digest('hex');
    if (hash !== previous?.hash || mode !== previous.mode) {
      change(path);
      if (await line(repo,['hash-object','-w','--stdin','--no-filters'],{input:bytes}) !== hash)
        throw new Error('Git object mismatch: '+path);
    }
    before.delete(path);
    index.push(mode+' '+hash+'\t'+path+'\0');
  });
  for (const path of before.keys()) change(path);
  if (!files.length) return {sha:base,files};
  const result = await privateIndex(repo,async extra => {
    await git(repo,['update-index','-z','--index-info'],{input:index.join(''),extra});
    return line(repo,['write-tree'],{extra});
  });
  return {sha:await commit(repo,result,[base],message),files:files.sort()};
}

export async function integrate({repo,shas}) {
  if (!Array.isArray(shas) || !shas.length) throw new Error('Missing integration inputs');
  repo = await directory(repo);
  const unique = [...new Set(shas)];
  for (const sha of unique) await checkCommit(repo,sha);
  let current = unique[0];
  for (const next of unique.slice(1)) {
    const base = await line(repo,['merge-base',current,next]);
    if (base === next) continue;
    if (base === current) { current = next; continue; }
    const {code, stdout} = await git(repo, ['merge-tree','--write-tree','--name-only','--no-messages',
      '-z',current,next], {allowConflict:true});
    const [result,...paths] = decode(stdout).split('\0');
    if (code === 1) {
      const files = paths.filter(Boolean);
      throw Object.assign(new Error('Merge conflict: '+files.join(', ')), {
        code:'MERGE_CONFLICT', files, left:current, right:next,
      });
    }
    // Integration is reproducible across replays. Actual receipt times live in the ledger.
    const date = '@'+await line(repo,['show','-s','--format=%ct',next])+' +0000';
    current = await commit(repo,oid(result),[current,next],'Integrate approved snapshots',
      {GIT_AUTHOR_DATE:date,GIT_COMMITTER_DATE:date});
  }
  return current;
}

// A read-only view of registered objects, also used after deleting disposable
// workspaces. Never run merge-tree here: even a test merge creates objects.
export async function inspectHistory(repo) {
  repo = await directory(repo);
  const read = async args => (await git(repo,args,{extra:{GIT_OPTIONAL_LOCKS:'0'}})).stdout;
  await read(['fsck','--full','--no-dangling','--no-reflogs','--no-progress']);
  const refs = decode(await read(['for-each-ref','--format=%(objectname) %(refname)','refs/factory/snapshots'])).trim();
  const parents = new Map();
  for (const row of refs.split('\n')) {
    const [sha,ref]=row.split(' ');
    if (ref !== 'refs/factory/snapshots/'+oid(sha)) throw Error('Snapshot reference mismatch');
    parents.set(sha,null);
  }
  const merges = new Map();
  for (const row of decode(await read(['rev-list','--parents','--all'])).trim().split('\n')) {
    const [sha,...inputs]=row.split(' ');
    if (!parents.has(sha) || inputs.length>2) throw Error('Unregistered Git lineage');
    parents.set(sha,inputs);
    if(inputs.length===2) {
      const pair=inputs.join(' ');
      if(merges.has(pair)) throw Error('Ambiguous integration history');
      merges.set(pair,sha);
    }
  }
  if ([...parents.values()].some(p=>!p)) throw Error('Missing snapshot history');
  function contains(sha,ancestor) {
    const pending=[sha],seen=new Set();
    while(pending.length) {
      const id=pending.pop();
      if(id===ancestor) return true;
      if(!seen.has(id)) {seen.add(id); pending.push(...parents.get(id));}
    }
    return false;
  }
  const cache = new Map();
  return {
    parents,
    integrated(shas) {
      return [...new Set(shas)].reduce((left,right)=>{
        if(contains(left,right)) return left;
        if(contains(right,left)) return right;
        const id=merges.get(left+' '+right);
        if(!id) throw Error('Missing integration of approved inputs');
        return id;
      });
    },
    async files(base,sha) {
      const result=await read(['diff-tree','--no-commit-id','--no-renames','-r','-z','--name-only',oid(base),oid(sha)]);
      return decode(result).split('\0').filter(Boolean).map(checkPath).sort();
    },
    async sha256(sha,path) {
      const key=oid(sha)+':'+checkPath(path);
      if(!cache.has(key)) cache.set(key,createHash('sha256').update(await read(['cat-file','blob',key])).digest('hex'));
      return cache.get(key);
    },
  };
}
