import test from 'node:test';
import assert from 'node:assert/strict';
import {stageEdges} from '../web/app.mjs';
test('hide transitive dependencies only, keep cross-stage branches and original dependencies',()=>{
 const tasks=[[],[0],[0],[0,1],[0,1,2,3]].map((deps,id)=>({id,deps}));
 const snapshot=structuredClone(tasks);
 assert.deepEqual(stageEdges(tasks).map(e=>[e.from,e.to]),[[0,1],[0,2],[1,3],[2,4],[3,4]]);
 assert.deepEqual(tasks,snapshot);
});
