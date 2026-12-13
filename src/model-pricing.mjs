import { bundledPricing, pricingSources, usdCnyReference } from '../web/usage.mjs';

function deepseekRates(html) {
  if (!html.includes('deepseek-flash')) throw new Error('缺少 DeepSeek Flash 定价');
  const table=html.slice(html.indexOf('(CACHE HIT)'));
  const rows=[...table.matchAll(/<td>(OFF-PEAK|PEAK)<\/td><td>\$([\d.]+)<\/td><td>\$[\d.]+<\/td>/g)].slice(0,6);
  if(rows.length!==6 || rows.some((row,i)=>row[1]!== (i%2?'PEAK':'OFF-PEAK'))) throw new Error('DeepSeek 价格格式已变更');
  const quote=i=>[2,4,0].map(offset=>Number(rows[offset+i][2]));
  return {'deepseek-flash':[quote(0),quote(1)]};
}

function siliconFlowRates(html) {
  const models={};
  for(const model of Object.keys(bundledPricing.siliconflow)) {
    const marker='title="'+model+'"';
    const start=html.indexOf(marker);
    if(start<0) continue;
    const rest=html.slice(start+marker.length);
    const end=rest.indexOf('title="');
    if(end<0) continue;
    const fields=rest.slice(0,end).split(/<[^>]*>/).map(value=>value.trim()).filter(value=>/^(?:¥\s*[\d.]+|-)$/.test(value));
    const expected=bundledPricing.siliconflow[model].length*3;
    if(fields.length!==expected) continue;
    const rates=fields.map(value=>value==='-'?null:Number(value.slice(1).trim()));
    const rows=[];
    for(let i=0;i<rates.length;i+=3) rows.push(rates.slice(i,i+3));
    if(rows.every(([input,output,cached])=>Number.isFinite(input)&&Number.isFinite(output)&&(cached===null||Number.isFinite(cached)))) models[model]=rows;
  }
  if(!Object.keys(models).length) throw new Error('SiliconFlow 价格格式已变更');
  return models;
}

let snapshot, pending;
export function modelPricing(fetcher=fetch) {
  if(snapshot && Date.now()-Date.parse(snapshot.checkedAt)<21_600_000) return Promise.resolve(snapshot);
  return pending ??= (async()=>{
    const entries=await Promise.all(Object.entries({deepseek:deepseekRates,siliconflow:siliconFlowRates}).map(async ([provider,parse])=>{
      try {
        const response=await fetcher(pricingSources[provider],{signal:AbortSignal.timeout(6000)});
        if(!response.ok) throw new Error('HTTP '+response.status);
        return [provider,{models:parse(await response.text()),source:'live'}];
      } catch { return [provider,{models:snapshot?.providers[provider].models ?? bundledPricing[provider],source:'snapshot'}]; }
    }));
    return snapshot={checkedAt:new Date().toISOString(),providers:Object.fromEntries(entries)};
  })().finally(()=>{pending=undefined;});
}

export function pricingSnapshotForAttempt() {
  if(!snapshot) return {id:'bundled-2026-12-13',usdCny:usdCnyReference.rate,models:bundledPricing};
  return {id:snapshot.checkedAt,usdCny:usdCnyReference.rate,models:{codex:bundledPricing.codex,...Object.fromEntries(Object.entries(snapshot.providers).map(([provider,value])=>[provider,value.models]))}};
}
