import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,realpathSync,lstatSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
const hash=value=>createHash('sha256').update(value).digest('hex');
const key=text=>hash(text.replace(/\r\n?/g,'\n').trim());
const safe=/^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_.-]+\.(?:png|jpe?g|webp|gif)$/iu;
function type(b){
  const h=b.subarray(0,12).toString('hex');
  if(h.startsWith('89504e470d0a1a0a'))return 'image/png';
  if(h.startsWith('ffd8ff'))return 'image/jpeg';
  if(/^47494638(37|39)61/.test(h))return 'image/gif';
  if(/^52494646.{8}57454250/.test(h))return 'image/webp';
  throw Error('图片格式无效');
}
export function registerMedia(root,id,file){
  if(!/^[a-f0-9-]{36}$/.test(id))throw Error('运行 ID 无效');
  const text=readFileSync(file,'utf8'),dir=realpathSync(dirname(file)),target=resolve(root,id,key(text));
  const refs=[...text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)|<img\b[^>]*?\ssrc=["']([^"']+)["']/gi)];
  const assets=new Map();
  for(const m of refs){
    const path=(m[1]??m[2]).replace(/^\.\//,'');
    if(/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(path))continue;
    if(!safe.test(path))throw Error('仅可导入文档目录内的相对图片路径');
    const source=resolve(dir,path);
    if(realpathSync(source)!==source||lstatSync(source).nlink!==1)throw Error('拒绝链接');
    const b=readFileSync(source);type(b);assets.set(hash(path),b);
  }
  mkdirSync(target,{recursive:true});
  for(const [name,b] of assets){
    const dest=resolve(target,name);
    try{writeFileSync(dest,b,{flag:'wx'});}catch(e){if(e.code!=='EEXIST'||!readFileSync(dest).equals(b))throw e;}
  }
  return {document:key(text),images:assets.size};
}
export function readMedia(root,id,doc,name){
  if(!root||!/^[a-f0-9-]{36}$/.test(id)||![doc,name].every(x=>/^[a-f0-9]{64}$/.test(x)))throw Error();
  const bytes=readFileSync(resolve(root,id,doc,name));return {bytes,mime:type(bytes)};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [db,id,file]=process.argv.slice(2);
  console.log(registerMedia(resolve(db+'.media'),id,resolve(file)));
}
