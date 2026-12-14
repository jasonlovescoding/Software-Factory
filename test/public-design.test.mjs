import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {operations} from '../src/primitives.mjs';
import {samplePreview} from '../src/preview-sampling.mjs';

const root=new URL('../',import.meta.url);
test('design handbook links resolve and control table covers every primitive',()=>{
  for(const path of ['README.md','AGENTS.md','CONTROL.md','design.md',
    ...readdirSync(new URL('docs/',root)).filter(p=>p.endsWith('.md')).map(p=>'docs/'+p)]){
    const url=new URL(path,root);
    const text=readFileSync(url,'utf8');
    for(const [,href] of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)){
      if(!/^\w+:/.test(href))assert.ok(existsSync(new URL(href,url)),path+' → '+href);
    }
    if(path==='CONTROL.md'){
      const names=Array.from(text.matchAll(/^\| ([a-z]+) \|/gm),m=>m[1]);
      assert.deepEqual(names.sort(),Object.keys(operations).sort());
    }
  }
});

test('preview sampling uses only the optional registered band method',async t=>{
  const view={report:()=>({camera:[0,0,1],target:[0,0,0],cameraAspect:1}),setPose(){},level:()=>2};
  globalThis.window={view};
  globalThis.requestAnimationFrame=cb=>queueMicrotask(cb);
  t.after(()=>{delete globalThis.window;delete globalThis.requestAnimationFrame;});
  const page={evaluate:(f,arg)=>f(arg),mouse:{move(){},wheel(){}},
    locator:()=>({first:()=>({boundingBox:()=>({x:0,y:0,width:4,height:4})})})};
  const run=bandMethod=>samplePreview(page,{api:'view',frames:1,settleFrames:1,widths:[2],fov:60,bandMethod},()=>1000);
  assert.equal('band' in (await run()).samples[0],false);
  assert.equal((await run('level')).samples[0].band,2);
  await assert.rejects(run('constructor'),/bandMethod/);
  await assert.rejects(run('other.method'),/bandMethod/);
});
