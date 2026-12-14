import { bundledPricing, pricingSources, usdCnyReference } from '../web/usage.mjs';

const dollars=/^\$\d+(?:\.\d+)?$/;

function codexRates(markdown) {
  const standard=markdown.split(/^### Standard pricing data\s*$/m)[1]?.split(/^#{1,3} /m)[0];
  const rows=standard?.match(/^\| .+ \|$/gm) ?? [];
  const cells=row=>row.slice(1,-1).split('|').map(value=>value.trim());
  const header=cells(rows[0] ?? '');
  if(header.slice(0,4).join('|')!=='Model|Short context input|Short context output|Short context cached input') {
    throw new Error('OpenAI Standard 定价格式已变更');
  }
  const models=Object.fromEntries(rows.slice(2).map(cells).filter(([id,...rates])=>
    /^gpt-[\w.-]+$/.test(id) && rates.slice(0,3).length===3 && rates.slice(0,3).every(value=>dollars.test(value)))
    .map(([id,...rates])=>[id,[rates.slice(0,3).map(value=>Number(value.slice(1)))]]));
  if(!models['gpt-6.2-sol'] || !models['gpt-6.2-astra']) throw new Error('缺少 Codex 使用的模型牌价');
  return models;
}

function deepseekRates(html) {
  if (!/<td>deepseek-flash(?:<sup>[^<]+<\/sup>)?<\/td><td>deepseek-v4-pro<\/td>/.test(html)) {
    throw new Error('DeepSeek 价格模型列已变更');
  }
  const table=html.slice(html.indexOf('(CACHE HIT)'));
  const rows=[...table.matchAll(/<td>(OFF-PEAK|PEAK)<\/td><td>\$(\d+(?:\.\d+)?)<\/td><td>\$(\d+(?:\.\d+)?)<\/td>/g)].slice(0,6);
  if(rows.length!==6 || rows.some((row,i)=>row[1]!== (i%2?'PEAK':'OFF-PEAK'))) throw new Error('DeepSeek 价格格式已变更');
  const quote=(tier,column)=>[2,4,0].map(offset=>Number(rows[offset+tier][column]));
  return {'deepseek-flash':[quote(0,2),quote(1,2)],'deepseek-v4-pro':[quote(0,3),quote(1,3)]};
}

function siliconFlowRates(html) {
  const start=html.indexOf('id="pricing-provider-text-');
  const end=html.indexOf('id="pricing-provider-image-',start);
  if(start<0 || end<0) throw new Error('SiliconFlow 文本定价区已变更');
  const table=html.slice(start,end);
  const labels=[...table.matchAll(/title="([\w.-]+(?:\/[\w.-]+)+)"/g)];
  const models={};
  for(const [i,label] of labels.entries()) {
    const model=label[1];
    const fields=table.slice(label.index+label[0].length,labels[i+1]?.index)
      .split(/<[^>]*>/).map(value=>value.trim()).filter(value=>/^(?:¥\s*\d+(?:\.\d+)?|-)$/.test(value));
    if(!fields.length || fields.length%3) continue;
    const rates=fields.map(value=>value==='-'?null:Number(value.slice(1).trim()));
    const rows=[];
    for(let i=0;i<rates.length;i+=3) rows.push(rates.slice(i,i+3));
    if(rows.every(([input,output,cached])=>Number.isFinite(input)&&Number.isFinite(output)&&(cached===null||Number.isFinite(cached)))) models[model]=rows;
  }
  if(!Object.keys(models).length) throw new Error('SiliconFlow 价格格式已变更');
  return models;
}

const parsers={codex:codexRates,deepseek:deepseekRates,siliconflow:siliconFlowRates};
const quotes=new Map();
const pending=new Map();

function pricingSnapshot() {
  const providers=Object.fromEntries(Object.keys(parsers).map(id=>[id,quotes.get(id) ??
    {models:bundledPricing[id],source:'snapshot',checkedAt:null}]));
  return {checkedAt:Object.values(providers).map(row=>row.checkedAt).filter(Boolean).sort().at(-1) ?? null,providers};
}

async function refreshProvider(id,fetcher,force) {
  const previous=quotes.get(id);
  if(!force && previous && Date.now()-Date.parse(previous.checkedAt)<21_600_000) return;
  if(!pending.has(id)) {
    const request=(async()=>{
      const checkedAt=new Date().toISOString();
      try {
        const url=id==='codex' ? new URL('pricing.md',pricingSources.codex) : pricingSources[id];
        const response=await fetcher(url,{signal:AbortSignal.timeout(6000)});
        if(!response.ok) throw new Error('HTTP '+response.status);
        const live=parsers[id](await response.text());
        quotes.set(id,{models:{...bundledPricing[id],...previous?.models,...live},source:'live',checkedAt});
      } catch {
        quotes.set(id,{models:previous?.models ?? bundledPricing[id],source:'snapshot',checkedAt});
      }
    })().finally(()=>pending.delete(id));
    pending.set(id,request);
  }
  await pending.get(id);
}

export async function modelPricing({provider,force=false,fetcher=fetch}={}) {
  const ids=provider===undefined ? Object.keys(parsers) : [provider];
  if(ids.some(id=>!Object.hasOwn(parsers,id))) throw new Error('没有该服务商的官方定价来源');
  await Promise.all(ids.map(id=>refreshProvider(id,fetcher,force)));
  return pricingSnapshot();
}

export function pricingSnapshotForAttempt() {
  const snapshot=pricingSnapshot();
  if(!snapshot.checkedAt) return {id:'bundled-2026-12-13',usdCny:usdCnyReference.rate,models:bundledPricing};
  return {id:snapshot.checkedAt,usdCny:usdCnyReference.rate,models:Object.fromEntries(
    Object.entries(snapshot.providers).map(([provider,value])=>[provider,value.models]))};
}
