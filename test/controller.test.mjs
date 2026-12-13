import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { fixedRunner } from '../src/runners.mjs';

const design = '# Feature\n\nTest evidence upload.\n\n## Success\nVerify the report.';

test('rejects, recovers an interrupted attempt, runs dependencies and waits for Audit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-'));
  const db = join(dir, 'state.sqlite');
  let ctl = openController(db, fixedRunner);
  try {
    const run = ctl.submit({ title: 'Fixture', design });
    await ctl.tick();
    assert.equal(ctl.get(run.id).plans.length, 1);
    await ctl.tick();
    await ctl.tick();
    assert.equal(ctl.get(run.id).plans[0].tasks[0].redoes, 1);

    let claimed;
    const hanging = Object.assign(async () => new Promise(() => {}), { available: () => true });
    ctl.close();
    ctl = openController(db, hanging);
    void ctl.tick();
    claimed = ctl.get(run.id).plans[0].tasks.find(task => task.state === 'acting');
    assert.ok(claimed);
    ctl.close();

    ctl = openController(db, fixedRunner);
    assert.equal(ctl.get(run.id).plans[0].tasks[0].state, 'ready');
    await ctl.drain();
    const review = ctl.get(run.id);
    assert.equal(review.state, 'audit');
    assert.ok(review.plans[0].tasks.every(task => task.state === 'accepted'));
    assert.match(review.events.map(event => event.message).join(' '), /恢复/);
    assert.throws(() => ctl.audit(run.id, 1, false, ''), /验收意见/);
    ctl.audit(run.id, 1, true, 'Reports checked');
    assert.equal(ctl.get(run.id).state, 'done');
    assert.ok(ctl.archive(run.id, true).archivedAt);
    assert.throws(() => ctl.submit({ title: 'Archived', design, previousId: run.id }), /最新/);
    assert.equal(ctl.archive(run.id, false).archivedAt, undefined);
  } finally {
    ctl.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replans after failed task and preserves previous evidence', async () => {
  const runner = Object.assign(async (phase, context) => {
    if (phase === 'critic' && context.planRev === 1) return { accepted: false, reason: 'Missing verified citation' };
    return fixedRunner(phase, context);
  }, { available: () => true });
  const ctl = openController(':memory:', runner);
  try {
    const run = ctl.submit({ title: 'Replan', design, maxRedoes: 0 });
    await ctl.drain();
    const result = ctl.get(run.id);
    assert.equal(result.state, 'audit');
    assert.equal(result.plans.length, 2);
    assert.match(result.plans[0].tasks[0].deliveryFailure.reason, /Missing verified citation/);
    assert.throws(() => ctl.audit(run.id, 1, true, 'Stale'), /版本/);
  } finally { ctl.close(); }
});

test('a slow Planner does not block the next run from using an available slot', async () => {
  let release;
  const runner = Object.assign(async (phase, context) => {
    if (phase === 'planner' && context.title === 'Slow') await new Promise(resolve => { release = resolve; });
    return fixedRunner(phase, context);
  }, { available: () => true });
  const ctl = openController(':memory:', runner);
  try {
    const slow = ctl.submit({ title: 'Slow', design });
    const active = ctl.tick();
    const next = ctl.submit({ title: 'Next', design });
    await ctl.tick();
    assert.equal(ctl.get(next.id).state, 'executing');
    assert.equal(ctl.get(slow.id).state, 'planning');
    release();
    await active;
    assert.equal(ctl.get(slow.id).state, 'executing');
  } finally { ctl.close(); }
});

test('snapshots global model profiles and enforces role and task caps before dispatch', async () => {
  const seen = [];
  const runner = Object.assign(async (phase, context) => {
    seen.push([phase, context.modelProfile]);
    return fixedRunner(phase, context);
  }, {available: () => true});
  const ctl = openController(':memory:', runner);
  try {
    ctl.configureDispatch({taskCalls:1, roles:{planner:{provider:'codex',model:'gpt-6.2-sol',effort:'medium'}}});
    const run = ctl.submit({title:'Caps',design,mode:'live'});
    ctl.configureDispatch({taskCalls:4, roles:{planner:{provider:'codex',model:'gpt-6.2-astra'}}});
    await ctl.drain();
    assert.equal(seen[0][1].model,'gpt-6.2-sol');
    assert.equal(seen[0][1].effort,'medium');
    assert.equal(ctl.get(run.id).state,'needs_design');
    assert.match(ctl.get(run.id).notice,/任务.*调用上限/);
    ctl.configureDispatch({roles:{actor:{maxCalls:1}}});
    const role = ctl.submit({title:'Role cap',design,mode:'live'});
    await ctl.drain();
    assert.match(ctl.get(role.id).notice,/actor.*调用上限/);
  } finally { ctl.close(); }
});
