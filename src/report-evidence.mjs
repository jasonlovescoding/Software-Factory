import {executionLimits,operationTimeout} from './execution-limits.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';

const pathPattern=/^(?!\/)[^\\:\0-\x1f]{1,220}$/u;
const imageTypes=new Set(['.png','.jpeg','.jpg','.webp']);
export const evidenceHash=bytes=>createHash('sha256').update(bytes).digest('hex');

function git(repo,args) {
  return execFileSync('git',['-C',repo,...args],{
    timeout:operationTimeout(executionLimits.gitTimeoutMs),maxBuffer:executionLimits.reportGitBufferBytes,windowsHide:true,stdio:['ignore','pipe','pipe'],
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
  if (!Array.isArray(input) || !repo || !/^[a-f0-9]{40}$/.test(revision)) {
    throw new Error('报告引用须指向已登记的 Git 候选产物');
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
    if(!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<1 || end<start) {
      throw new Error('文本引用须登记有效行范围');
    }
    const lines=new TextDecoder('utf-8',{fatal:true}).decode(bytes).split(/\r?\n/);
    if(end>lines.length || lines.slice(start-1,end).join('\n').includes('\0')) throw new Error('引用范围超出文本');
    const excerpt=lines.slice(start-1,end).join('\n');
    if(Buffer.byteLength(excerpt)>executionLimits.referenceExcerptBytes) throw new Error('单个引用片段超过 '+executionLimits.referenceExcerptBytes+' 字节');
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

export function registerReportEvidence(profile,repo) {
  if(!profile || !repo || !/^[a-f0-9]{40}$/.test(profile.revision) ||
      git(repo,['rev-parse','--verify',profile.revision+'^{commit}']).toString('utf8').trim()!==profile.revision ||
      !Array.isArray(profile.items) || !profile.items.length || profile.items.length>executionLimits.projectEvidenceItems) {
    throw new Error('报告证据清单需要完整 Git 提交和 1–24 项文本摘录');
  }
  const ids=new Set();
  const items=profile.items.map(item=>{
    if(typeof item?.id!=='string' || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(item.id) || ids.has(item.id)) throw new Error('报告证据 ID 无效或重复');
    ids.add(item.id);
    const [ref]=registerReferences([item],{repo,revision:profile.revision,source:'registered-report-input'});
    if(ref.kind!=='text') throw new Error('报告输入只支持文本摘录');
    return {id:item.id,...ref};
  });
  return {revision:profile.revision,items};
}
