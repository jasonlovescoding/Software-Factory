import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const roles=['actor','critic'];
const digest=text=>createHash('sha256').update(text).digest('hex');

function sections(text) {
  const result=new Map();
  let name=null, fence=null;
  for(const line of text.split(/\r?\n/)) {
    const marker=/^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    const heading=!fence && /^##\s+(.+?)\s*$/.exec(line)?.[1];
    if(heading) {
      if(result.has(heading)) throw new Error('Duplicate skill section: '+heading);
      name=heading;
      result.set(name,[line]);
    } else if(name) result.get(name).push(line);
    if(marker && (!fence || (marker[0]===fence[0] && marker.length>=fence.length))) fence=fence ? null : marker;
  }
  return result;
}

export function loadProjectSkills(filename) {
  const manifest=realpathSync(filename);
  const root=dirname(manifest);
  const config=JSON.parse(readFileSync(manifest,'utf8').replace(/^\uFEFF/,''));
  if(!Array.isArray(config.skills) || config.skills.length>24) throw new Error('Expected at most 24 project skills');
  const ids=new Set();
  return config.skills.map(({id,summary,file,sections:selection})=>{
    if(typeof id!=='string' || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(id) || ids.has(id) ||
        typeof summary!=='string' || !summary.trim() || summary.length>240 || typeof file!=='string' ||
        isAbsolute(file) || file.split(/[\\/]/).some(part=>part==='..')) throw new Error('Invalid project skill registration');
    ids.add(id);
    const path=realpathSync(resolve(root,file));
    const rel=relative(root,path);
    if(isAbsolute(rel) || rel==='..' || rel.startsWith('..'+sep) || !statSync(path).isFile() ||
       statSync(path).size>128*1024) throw new Error('Skill file must be a bounded file inside the project manifest directory');
    const text=readFileSync(path,'utf8');
    const parsed=sections(text);
    const byRole={};
    if(!selection || Object.keys(selection).some(role=>!roles.includes(role))) throw new Error('Invalid skill roles: '+id);
    for(const role of roles) {
      const names=selection[role];
      if(names===undefined) continue;
      if(!Array.isArray(names) || !names.length || names.length>4 || new Set(names).size!==names.length ||
          !names.every(name=>parsed.has(name))) throw new Error('Unknown or repeated skill section: '+id+' / '+role);
      const content=names.map(name=>parsed.get(name).join('\n').trimEnd()).join('\n\n');
      if(content.length>5000) throw new Error('Skill excerpts exceed 5000 characters: '+id+' / '+role);
      byRole[role]={id,file,sha256:digest(text),sections:names,content};
    }
    if(!Object.keys(byRole).length) throw new Error('Skill needs an Actor or Critic section: '+id);
    return {id,summary,byRole};
  });
}

export function mountProjectSkills(catalog,selection) {
  if(selection===undefined) return undefined;
  if(!selection || typeof selection!=='object' || Array.isArray(selection) ||
     Object.keys(selection).some(role=>!roles.includes(role))) throw new Error('Invalid task skill roles');
  return Object.fromEntries(Object.entries(selection).map(([role,ids])=>{
    if(!Array.isArray(ids) || ids.length>2 || new Set(ids).size!==ids.length) throw new Error('Select at most two distinct skills per role');
    const mounted=ids.map(id=>{
      const skill=catalog.find(item=>item.id===id)?.byRole[role];
      if(!skill) throw new Error('Skill is not registered for '+role+': '+String(id).slice(0,60));
      return skill;
    });
    if(mounted.reduce((n,skill)=>n+skill.content.length,0)>7000) throw new Error('Task skill excerpts exceed 7000 characters');
    return [role,mounted];
  }));
}
