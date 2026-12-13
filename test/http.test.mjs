import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openController } from '../src/controller.mjs';
import { createRunners } from '../src/runners.mjs';
import { serveFactory } from '../src/server.mjs';

test('loopback API accepts write-only keys and sends them only to assigned provider', async () => {
  const runners = createRunners({
    fetcher: async (url, request) => {
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      assert.equal(request.headers.Authorization, 'Bearer synthetic-test-key');
      assert.equal(JSON.parse(request.body).model, 'deepseek-flash');
      return Response.json({ choices: [{ message: { content: '{"report":"source verified"}' } }], usage: { total_tokens: 32 } });
    },
  });
  const ctl = openController(':memory:', runners.run);
  const server = serveFactory(ctl, runners);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, data, origin = base) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(data),
  });
  try {
    const cross = await post('/api/connections', { id: 'deepseek', key: 'not-used' }, 'https://example.com');
    assert.equal(cross.status, 403);
    const saved = await post('/api/connections', { id: 'deepseek', key: 'synthetic-test-key' });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(await saved.text(), /synthetic-test-key/);
    const fetched = await fetch(base + '/api/connections');
    assert.doesNotMatch(await fetched.text(), /synthetic-test-key/);
    const result = await runners.run('actor', { title: 'Brief' }, 'deepseek');
    assert.equal(result.report, 'source verified');
    assert.equal(result.usage.total_tokens, 32);
    const badLocal = await post('/api/connections', { id: 'local', endpoint: 'http://example.com/v1/chat/completions' });
    assert.equal(badLocal.status, 400);

    const policy = await post('/api/dispatch', {maxCalls: 6, taskCalls: 3});
    assert.equal(policy.status, 200);
    assert.equal((await fetch(base + '/api/dispatch').then(res => res.json())).taskCalls, 3);
    const submitted = await post('/api/submit', { title: 'Via HTTP', design: '# Goal\n\nVerify evidence' });
    const run = await submitted.json();
    await ctl.drain();
    assert.equal(ctl.get(run.id).state, 'audit');
    const plan = await fetch(base + '/api/artifact/' + run.id + '/1/plan.md');
    assert.equal(plan.status, 200);
    assert.match(await plan.text(), /^# 固定响应计划/);
    assert.equal((await fetch(base + '/api/artifact/' + run.id + '/2/plan.md')).status, 404);
    const audit = await post('/api/audit', { id: run.id, planRev: 1, accepted: true, note: 'Verified' });
    assert.equal((await audit.json()).state, 'done');
  } finally {
    await new Promise(resolve => server.close(resolve));
    ctl.close();
  }
});
