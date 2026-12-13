import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMergeQueue } from '../src/merge-queue.mjs';

test('a separate Node process respects the same repository queue and sees confirmed merge receipts',()=>{
  const folder=mkdtempSync(join(tmpdir(),'factory-queue-process-'));
  const queue=createMergeQueue(folder,'main');
  const child=`
    import { createMergeQueue } from ${JSON.stringify(new URL('../src/merge-queue.mjs',import.meta.url).href)};
    const queue=createMergeQueue(process.argv[1],'main');
    try {
      queue.enqueue('second','sha-b');
      try {
        const result=queue.guard('second',()=>queue.receipt('sha-a'));
        process.stdout.write(JSON.stringify(result));
      } catch { process.stdout.write('queued'); }
    } finally { queue.close(); }
  `;
  const readChild=()=>execFileSync(process.execPath,['--input-type=module','-e',child,folder],{encoding:'utf8',windowsHide:true});
  try {
    queue.enqueue('first','sha-a');
    assert.equal(readChild(),'queued');
    queue.complete('first','sha-a',{audit:'Approved in other process'});
    assert.deepEqual(JSON.parse(readChild()),{audit:'Approved in other process'});
  } finally { queue.close();rmSync(folder,{recursive:true,force:true}); }
});
