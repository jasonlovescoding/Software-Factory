import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';

const pathPattern=/^(?!\/)[^\\:\0-\x1f]{1,220}$/u;
const imageTypes=new Set(['.png','.jpeg','.jpg','.webp']);
export const evidenceHash=bytes=>createHash('sha256').update(bytes).digest('hex');

function git(repo,args) {
  return execFileSync('git',['-C',repo,...args],{
    timeout:10000,maxBuffer:4*1024*1024,windowsHide:true,stdio:['ignore','pipe','pipe'],
  });
}

function blobAt(repo,revision,path) {
  const record=git(repo,['ls-tree','-z',revision,'--',':(literal)'+path]).toString('utf8');
  const match=/^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(record);
  if (!match || record.slice(match[0].length)!==path+'\0') throw new Error('引用路径不是普通 Git 文件');
  return git(repo,['cat-file','blob',match[1]]);
}

export function registerReferences(input,{repo,revision,source}) {
  if (input===undefined) return [];
  if (!Array.isArray(input) || input.length>4 || !repo || !/^[a-f0-9]{40}$/.test(revision)) {
    throw new Error('报告最多引用四项已登记 Git 候选产物');
  }
  return input.map(ref=>{
    const {path,start,end}=ref ?? {};
    if(typeof path!=='string' || !pathPattern.test(path) || path.split('/').some(part=>!part || ['.','..','.git'].includes(part.toLowerCase())) ||
        (ref.revision!==undefined && ref.revision!==revision)) throw new Error('引用必须指向本次已登记提交');
    const bytes=blobAt(repo,revision,path);
    const base={revision,path,sha256:evidenceHash(bytes),bytes:bytes.length,source};
    if (imageTypes.has(extname(path).toLowerCase())) {
      if(start!==undefined || end!==undefined) throw new Error('图片引用不能带行范围');
      return {...base,kind:'image'};
    }
    if(!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<1 || end<start || end-start>=40) {
      throw new Error('文本引用须登记不超过 40 行的有效范围');
    }
    const lines=new TextDecoder('utf-8',{fatal:true}).decode(bytes).split(/\r?\n/);
    if(end>lines.length || lines.slice(start-1,end).join('\n').includes('\0')) throw new Error('引用范围超出文本');
    const excerpt=lines.slice(start-1,end).join('\n');
    if(Buffer.byteLength(excerpt)>3000) throw new Error('单个引用片段超过 3000 字节');
    return {...base,kind:'text',start,end,excerpt};
  });
}

export function readRegisteredImage(repo,reference) {
  if (reference?.kind!=='image') throw new Error('证据不可作为图片读取');
  const bytes=blobAt(repo,reference.revision,reference.path);
  if (evidenceHash(bytes)!==reference.sha256) throw new Error('资产校验失败');
  return {bytes,extension:extname(reference.path).toLowerCase()};
}

export function reviewReferences(task) {
  const last=task.attempts.findLast(item=>item.phase==='critic' && item.status==='finished');
  const actor=task.attempts.findLast(item=>item.phase==='actor' && item.status==='finished');
  return [...(last?.references ?? []),...(actor?.references ?? [])];
}
