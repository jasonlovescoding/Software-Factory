import assert from 'node:assert/strict';
import {test} from 'node:test';
import {modelPricing,pricingSnapshotForAttempt} from '../src/model-pricing.mjs';

test('manual model refresh reloads only the provider and keeps the last rates if its source fails',async()=>{
  const calls=[];
  let input=3;
  let available=true;
  const fetcher=async url=>{
    calls.push(String(url));
    if(!available) return new Response('',{status:503});
    return new Response([
      '### Standard pricing data',
      '| Model | Short context input | Short context output | Short context cached input |',
      '| --- | --- | --- | --- |',
      '| gpt-6.2-sol | $'+input+' | $10 | $0.10 |',
      '| gpt-6.2-astra | $8 | $40 | $0.40 |',
      '### Fast pricing data',
      '| gpt-6.2-sol | $99 | $99 | $99 |',
      '',
    ].join('\n'));
  };
  const read=force=>modelPricing({provider:'codex',force,fetcher});
  const first=await read(false);
  assert.deepEqual(first.providers.codex.models['gpt-6.2-sol'],[[3,10,.1]]);
  input=4;
  assert.deepEqual((await read(false)).providers.codex.models['gpt-6.2-sol'],[[3,10,.1]]);
  const refreshed=await read(true);
  assert.deepEqual(refreshed.providers.codex.models['gpt-6.2-sol'],[[4,10,.1]]);
  assert.deepEqual(pricingSnapshotForAttempt().models.codex['gpt-6.2-sol'],[[4,10,.1]]);
  available=false;
  const fallback=await read(true);
  assert.equal(fallback.providers.codex.source,'snapshot');
  assert.deepEqual(fallback.providers.codex.models['gpt-6.2-sol'],[[4,10,.1]]);
  assert.equal(calls.length,3);
  assert.ok(calls.every(url=>url==='https://developers.openai.com/api/docs/pricing.md'));
});
