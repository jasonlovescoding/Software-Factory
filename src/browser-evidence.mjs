import { createHash } from 'node:crypto';

const namePattern=/^[a-z0-9][a-z0-9-]{0,47}$/;
const propertyPattern=/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const selectorPattern=/^(?:[.#][a-zA-Z_][a-zA-Z0-9_-]{0,62}|[a-z][a-z0-9-]{0,63})$/;
const banned=new Set(['constructor','prototype','__proto__']);
const property=value=>typeof value==='string' && propertyPattern.test(value) && !banned.has(value);
const name=value=>typeof value==='string' && namePattern.test(value);
const selector=value=>typeof value==='string' && selectorPattern.test(value);
const key=value=>typeof value==='string' && value.length>=1 && value.length<=80 && !/[\u0000-\u001f]/.test(value);
const object=value=>value && typeof value==='object' && !Array.isArray(value);
const fields=(value,allowed)=>object(value) && Object.keys(value).every(item=>allowed.includes(item));
const path=value=>Array.isArray(value) && value.length && value.length<=6 && value.every(property);
const unique=values=>new Set(values).size===values.length;
const rowLimit=4096;
const scalar=value=>value===null || typeof value==='boolean' || Number.isFinite(value) ||
  (typeof value==='string' && value.length<=160);
const valueShape=value=>scalar(value) || (Array.isArray(value) && value.length<=8 && value.every(scalar));

export function parseBrowserEvidenceProfile(base,overlay) {
  if(overlay===undefined) return new Map();
  if(!object(overlay) || !Object.keys(overlay).length) throw Error('Invalid browser evidence overlay');
  return new Map(Object.entries(overlay).map(([task,steps])=>{
    if(!Object.hasOwn(base,task)) throw Error('Browser evidence overlay cannot register another task: '+task);
    if(!Array.isArray(steps) || !steps.length || steps.length>40) throw Error('Require 1–40 registered browser steps for '+task);
    const names=new Set(),tables=new Map();
    let shots=0,reads=0;
    for(const step of steps) {
      const invalid=()=>{throw Error('Invalid registered browser evidence step for '+task);};
      if(!object(step)) invalid();
      if(['click','check','uncheck'].includes(step.op)) {
        if(!fields(step,['op','selector']) || !selector(step.selector)) invalid();
        continue;
      }
      if(!name(step.name) || step.name==='frame' || names.has(step.name)) invalid();
      names.add(step.name);
      if(step.op==='screenshot') {
        if(!fields(step,['op','name','selector']) || (step.selector!==undefined && !selector(step.selector)) || ++shots>8) invalid();
      } else if(step.op==='read') {
        if(!fields(step,['op','name','global','method','values','table']) ||
          !property(step.global) || !property(step.method) || ++reads>8 ||
          (step.values!==undefined && (!object(step.values) || Object.keys(step.values).length>8 ||
            !Object.entries(step.values).every(([label,parts])=>name(label) && path(parts)))) ||
          (!Object.keys(step.values ?? {}).length && !step.table)) invalid();
        const t=step.table;
        if(t!==undefined) {
          if(!fields(t,['path','key','columns','sampleKeys']) || !path(t.path) || !property(t.key) ||
             !Array.isArray(t.columns) || !t.columns.length || t.columns.length>4 || !t.columns.every(property) ||
             !unique([t.key,...t.columns]) || (t.sampleKeys!==undefined && (!Array.isArray(t.sampleKeys) ||
               t.sampleKeys.length>12 || !t.sampleKeys.every(key) || !unique(t.sampleKeys)))) invalid();
          tables.set(step.name,t.columns);
        }
      } else if(step.op==='compare') {
        if(!fields(step,['op','name','left','right']) || step.left===step.right || !tables.has(step.left) ||
          !tables.has(step.right) || JSON.stringify(tables.get(step.left))!==JSON.stringify(tables.get(step.right))) invalid();
      } else invalid();
    }
    const registered=structuredClone(steps);
    return [task,{steps:registered,sha256:createHash('sha256').update(JSON.stringify(registered)).digest('hex')}];
  }));
}

async function readRegisteredReport(page,step) {
  const record=await page.evaluate(({global,method,values,table,maxRows})=>{
    const own=(value,field)=>{
      if(value===null || (typeof value!=='object' && typeof value!=='function')) throw Error('Audit field is not an object');
      const data=Object.getOwnPropertyDescriptor(value,field);
      if(!data || !Object.hasOwn(data,'value')) throw Error('Audit field must be an own data property');
      return data.value;
    };
    const follow=(value,parts)=>parts.reduce(own,value);
    const scalar=value=>{
      if(value===null || typeof value==='boolean' || Number.isFinite(value) ||
          (typeof value==='string' && value.length<=160)) return value;
      throw Error('Invalid or oversized audit value');
    };
    const api=own(window,global);
    const call=own(api,method);
    if(typeof call!=='function') throw Error('Registered audit method is not available');
    const result=Reflect.apply(call,api,[]);
    const fields=Object.entries(values).map(([label,parts])=>{
      const value=follow(result,parts);
      if(Array.isArray(value)) {
        if(value.length>8) throw Error('Audit value array exceeds limit');
        return [label,Array.from(value,scalar)];
      }
      return [label,scalar(value)];
    });
    if(!table) return {fields};
    const rows=follow(result,table.path);
    if(!Array.isArray(rows) || rows.length>maxRows) throw Error('Audit table exceeds row limit or is missing');
    return {fields,rows:Array.from(rows,row=>{
      const id=own(row,table.key);
      if(typeof id!=='string' || !id.length || id.length>80 || /[\u0000-\u001f]/.test(id)) throw Error('Invalid audit row key');
      return [id,...table.columns.map(column=>scalar(own(row,column)))];
    })};
  },{global:step.global,method:step.method,values:step.values ?? {},table:step.table,maxRows:rowLimit});

  if(!Array.isArray(record?.fields) || record.fields.length!==Object.keys(step.values ?? {}).length ||
    !record.fields.every(([label,value])=>Object.hasOwn(step.values ?? {},label) && valueShape(value))) throw Error('Invalid extracted audit values');
  const readout={values:Object.fromEntries(record.fields)};
  if(!step.table) return {readout};
  const {columns,sampleKeys=[]}=step.table;
  if(!Array.isArray(record.rows) || record.rows.length>rowLimit ||
    !record.rows.every(row=>Array.isArray(row) && row.length===columns.length+1 && key(row[0]) && row.slice(1).every(scalar))) {
    throw Error('Invalid extracted audit table');
  }
  const rows=new Map(record.rows.map(([id,...values])=>[id,values]));
  if(rows.size!==record.rows.length) throw Error('Audit row keys must be unique');
  const sorted=[...rows].sort(([a],[b])=>a<b?-1:a>b?1:0);
  readout.table={columns,count:rows.size,
    sha256:createHash('sha256').update(JSON.stringify({columns,rows:sorted})).digest('hex'),
    samples:sampleKeys.map(id=>({id,values:rows.has(id)?Object.fromEntries(columns.map((column,index)=>[column,rows.get(id)[index]])):null}))};
  return {readout,rows};
}

function compareTables(left,right) {
  if(!left || !right) throw Error('Comparison input is missing');
  let changed=0,missing=0,added=0;
  const changedKeys=[];
  for(const [id,values] of left) {
    const other=right.get(id);
    if(!other) missing++;
    else if(values.some((value,index)=>value!==other[index])) {
      changed++;
      if(changedKeys.length<12) changedKeys.push(id);
    }
  }
  for(const id of right.keys()) if(!left.has(id)) added++;
  return {leftCount:left.size,rightCount:right.size,changed,missing,added,changedKeys};
}

export async function captureBrowserSteps(page,steps,saveScreenshot,signal,remaining) {
  const readouts={},comparisons={},tables=new Map(),screenshots={},completed=[];
  for(const step of steps) {
    signal?.throwIfAborted();
    try {
      if(['click','check','uncheck'].includes(step.op)) {
        const control=page.locator(step.selector);
        if(step.op==='click') {
          const clickable=await control.evaluate(item=>item.matches('button,input[type=button],[role=button]'),{},{timeout:remaining()});
          if(!clickable) throw Error('Registered click does not target a button');
          await control.click({timeout:remaining()});
        } else {
          const checkbox=await control.evaluate(item=>item.matches('input[type=checkbox]'),{},{timeout:remaining()});
          if(!checkbox) throw Error('Registered toggle does not target a checkbox');
          await control[step.op]({timeout:remaining()});
        }
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      } else if(step.op==='read') {
        const {readout,rows}=await readRegisteredReport(page,step);
        readouts[step.name]=readout;
        if(rows) tables.set(step.name,rows);
      } else if(step.op==='compare') {
        comparisons[step.name]=compareTables(tables.get(step.left),tables.get(step.right));
      } else {
        const source=step.selector ? page.locator(step.selector) : page;
        screenshots[step.name]=await saveScreenshot(step.name,await source.screenshot({timeout:remaining()}));
      }
      completed.push(step.name ? {op:step.op,name:step.name} : {op:step.op,selector:step.selector});
    } catch(error) {
      signal?.throwIfAborted();
      return {status:'incomplete',completed,readouts,comparisons,screenshots,
        failure:{op:step.op,name:step.name,selector:step.selector,message:String(error.message).slice(0,300)}};
    }
  }
  return {status:'observed',completed,readouts,comparisons,screenshots};
}

export const validBrowserScreenshotName=value=>name(value) && value!=='frame';
