
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { featureGroups } from '../web/app.mjs';

test('feature lists show one latest revision, retaining history and completed archives', () => {
  const old={id:'1',state:'done'};
  const current={id:'2',previousId:'1',state:'audit'};
  const archived={id:'3',state:'done',archivedAt:'2026-12-11'};
  const done={id:'4',state:'done'};
  assert.deepEqual(featureGroups([current,done,old,archived]).map(g=>g.items.map(x=>x.id)), [['2'],['4'],['3']]);
});

