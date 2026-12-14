import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {executionLimits,loadExecutionLimits,openExecutionLimitSettings} from '../src/execution-limits.mjs';

test('instance overrides reach the HTTP runner while large evidence is sent intact',()=>{
  const dir=mkdtempSync(join(tmpdir(),'factory-limits-'));
  const file=join(dir,'limits.json');
  try {
    writeFileSync(file,JSON.stringify({browserDiagnosticSamples:2,httpTimeoutMs:12345,promptCharacters:2000}));
    assert.equal(loadExecutionLimits(file).streamMiB*1048576,executionLimits.streamBytes);
    const script=`
      import assert from 'node:assert/strict';
      import {executionLimitSettings,withExecutionLimits} from './src/execution-limits.mjs';
      import {createRunners} from './src/runners.mjs';
      let sent=0;
      const runners=createRunners({fetcher:async()=>{
        sent++;
        return Response.json({choices:[{finish_reason:'stop',message:{content:'{"report":"ok"}'}}]});
      }});
      runners.configure('deepseek',{key:'fixture'});
      const result=await runners.run('actor',{},'deepseek');
      assert.equal(result.request.timeoutMs,12345);
      await runners.run('actor',{evidence:'X'.repeat(60000)},'deepseek');
      assert.equal(sent,2);
      const pending=Promise.withResolvers();
      const inFlight=withExecutionLimits(async()=>{
        await pending.promise;
        return (await runners.run('actor',{},'deepseek')).request.timeoutMs;
      });
      executionLimitSettings.save({revision:executionLimitSettings.describe().revision,
        changes:{browserDiagnosticSamples:3,httpTimeoutSeconds:23.456}});
      pending.resolve();
      assert.equal(await inFlight,12345);
      assert.equal((await runners.run('actor',{},'deepseek')).request.timeoutMs,23456);
    `;
    execFileSync(process.execPath,['--input-type=module','-e',script],{
      cwd:new URL('..',import.meta.url),env:{...process.env,FACTORY_EXECUTION_LIMITS:file,FACTORY_DB:join(dir,'process.sqlite')},windowsHide:true,
    });
    writeFileSync(file,'{"unknownLimit":10}');
    assert.throws(()=>loadExecutionLimits(file),/unknownLimit/);
    writeFileSync(file,'{"browserDiagnosticSamples":0}');
    assert.throws(()=>loadExecutionLimits(file),/browserDiagnosticSamples/);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test('workbench overrides take effect immediately and reset to the instance value',()=>{
  const dir=mkdtempSync(join(tmpdir(),'factory-settings-'));
  const db=join(dir,'factory.sqlite');
  const instance=join(dir,'instance.json');
  writeFileSync(instance,'{"browserDiagnosticSamples":4}');
  const field=state=>state.fields.find(item=>item.key==='browserDiagnosticSamples');
  try {
    const settings=openExecutionLimitSettings(db,instance);
    const initial=settings.describe();
    const reset={resetValue:4,resetSource:'instance'};
    assert.deepEqual(field(initial),{key:'browserDiagnosticSamples',value:4,source:'instance',...reset});
    const saved=settings.save({revision:initial.revision,changes:{browserDiagnosticSamples:6}});
    assert.deepEqual(field(saved),{key:'browserDiagnosticSamples',value:6,source:'workbench',...reset});
    assert.equal(settings.effective.browserDiagnosticSamples,6);
    assert.throws(()=>settings.save({revision:initial.revision,changes:{browserDiagnosticSamples:7}}),/已变化/);
    assert.throws(()=>settings.save({revision:saved.revision,changes:{browserDiagnosticSamples:0}}),/无效/);
    const restarted=openExecutionLimitSettings(db,instance);
    assert.deepEqual(field(restarted.describe()),{key:'browserDiagnosticSamples',value:6,source:'workbench',...reset});
    restarted.save({revision:saved.revision,changes:{browserDiagnosticSamples:null}});
    assert.equal(field(openExecutionLimitSettings(db,instance).describe()).value,4);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
