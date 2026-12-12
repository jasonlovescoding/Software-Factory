import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const ACTIVE = new Set(['planning', 'executing']);
const ROUTES = ['codex', 'deepseek', 'siliconflow', 'local'];
const recoverState = { acting: 'ready', reviewing: 'submitted' };

export function required(value, label, limit = 24000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(label + ' 缺失或超长');
  }
  return value.trim();
}

function bounded(value, fallback, max, min = 0) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new Error('预算超出允许范围');
  return value;
}

function parsePlan(result, rev) {
  const markdown = required(result.plan, 'plan.md');
  if (!Array.isArray(result.tasks) || !result.tasks.length || result.tasks.length > 8) throw new Error('任务必须为 1 至 8 个');
  const tasks = new Map();
  for (const item of result.tasks) {
    const id = required(item.id, '任务 ID', 50);
    if (!/^[a-z0-9-]+$/.test(id) || tasks.has(id) || id === 'audit') throw new Error('任务 ID 不合法或重复');
    const deps = item.deps ?? [];
    if (!Array.isArray(deps) || deps.some(dep => typeof dep !== 'string') || new Set(deps).size !== deps.length) {
      throw new Error('任务依赖格式错误');
    }
    const title = required(item.title, '任务名称', 180);
    const instruction = required(item.instruction, '任务工单', 4000);
    const criteria = required(item.criteria, '任务验收标准', 2000);
    tasks.set(id, { id, title, instruction, criteria, deps, state: 'ready', redoes: 0, attempts: [] });
  }
  const path = new Set(), visited = new Set();
  function visit(id) {
    if (path.has(id)) throw new Error('DAG 有环');
    if (visited.has(id)) return;
    if (!tasks.has(id)) throw new Error('DAG 引用了不存在的任务');
    path.add(id);
    for (const dep of tasks.get(id).deps) visit(dep);
    path.delete(id);
    visited.add(id);
  }
  for (const id of tasks.keys()) visit(id);
  const graph = [...tasks.values()];
  const consumed = new Set(graph.flatMap(task => task.deps));
  const auditDeps = graph.filter(task => !consumed.has(task.id)).map(task => task.id);
  const spec = graph.map(({id, title, instruction, criteria, deps}) => ({id, title, instruction, criteria, deps, output: 'report'}));
  spec.push({ id: 'audit', title: '人工终验', deps: auditDeps, output: 'audit' });
  const orchestration = '# Orchestration\n\n' + spec.map(item =>
    '- ' + item.id + ' · ' + item.title + ' · 依赖 ' + (item.deps.join(', ') || '无')
  ).join('\n') + '\n\n```json\n' + JSON.stringify({ schemaVersion: 1, tasks: spec }, null, 2) + '\n```\n';
  return { rev, markdown, orchestration, tasks: graph, auditDeps };
}

function event(run, message) {
  run.events.push({ at: new Date().toISOString(), message });
}

export function openController(filename, runner, { concurrency = 2 } = {}) {
  // One Controller process owns the database. All in-flight operations are report-only.
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const select = db.prepare('SELECT body FROM runs WHERE id = ?');
  const all = db.prepare('SELECT body FROM runs ORDER BY rowid DESC');
  const upsert = db.prepare('INSERT INTO runs VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body');
  const list = () => all.all().map(row => JSON.parse(row.body));
  const save = run => upsert.run(run.id, JSON.stringify(run));
  const get = id => {
    const row = select.get(id);
    if (!row) throw new Error('没有该运行');
    return JSON.parse(row.body);
  };

  for (const run of list().filter(run => ACTIVE.has(run.state))) {
    if (run.plannerInFlight) {
      run.plannerInFlight = null;
      event(run, '恢复：重新排队未完成的规划请求');
    }
    for (const task of run.plans.at(-1)?.tasks ?? []) {
      if (!recoverState[task.state]) continue;
      task.attempts.at(-1).status = 'interrupted';
      task.state = recoverState[task.state];
      event(run, '恢复：' + task.id + ' 重新排队');
    }
    save(run);
  }

  function route(run, phase) {
    return run.mode === 'fixed' ? 'fixed' : run.routes[phase];
  }

  function claim(run, phase, task) {
    const provider = route(run, phase);
    if (!runner.available(provider)) {
      run.resumeState = run.state;
      run.state = 'waiting';
      run.notice = '等待 ' + provider + ' 配置';
      event(run, run.notice);
      save(run);
      return null;
    }
    if (run.calls >= run.maxCalls) {
      run.state = 'needs_design';
      run.notice = '已到本轮调用上限，保留产物以便修订设计';
      event(run, run.notice);
      save(run);
      return null;
    }
    const attempt = { id: randomUUID(), phase, provider, status: 'running' };
    run.calls++;
    if (phase === 'planner') {
      run.plannerInFlight = attempt.id;
      run.plannerAttempts.push(attempt);
    } else {
      task.attempts.push(attempt);
      task.state = phase === 'actor' ? 'acting' : 'reviewing';
    }
    save(run);
    return { id: run.id, phase, provider, attempt: attempt.id, taskId: task?.id, planRev: run.plans.at(-1)?.rev ?? 0 };
  }

  async function execute(job) {
    const start = get(job.id);
    const plan = start.plans.at(-1);
    const task = plan?.tasks.find(item => item.id === job.taskId);
    const context = {
      title: start.title, design: start.design, evidence: start.evidence, planRev: job.planRev,
      task, upstream: task?.deps.map(id => {
        const upstream = plan.tasks.find(item => item.id === id);
        return { id, report: upstream.report };
      }),
      failures: job.phase === 'planner' ? plan?.tasks.filter(item => item.postMortem)
        .map(({id, postMortem}) => ({id, postMortem})) : undefined,
    };
    let output, error;
    try { output = await runner(job.phase, context, job.provider); }
    catch (failure) { error = failure; }

    const run = get(job.id);
    if (['done', 'superseded'].includes(run.state)) return;
    const current = run.plans.at(-1);
    const currentTask = current?.tasks.find(item => item.id === job.taskId);
    const attempt = job.taskId ? currentTask?.attempts.at(-1) : run.plannerAttempts.at(-1);
    if (attempt?.id !== job.attempt || (current?.rev ?? 0) !== job.planRev) return;
    const usage = output?.usage;
    if (usage) attempt.usage = usage;
    if (job.phase === 'planner') run.plannerInFlight = null;
    try {
      if (error) throw error;
      if (job.phase === 'planner') {
        if (output.needsDesign) {
          run.state = 'needs_design';
          run.notice = required(output.needsDesign, '设计变更请求', 4000);
        } else {
          run.plans.push(parsePlan(output, job.planRev + 1));
          run.state = 'executing';
          run.notice = '';
          event(run, '激活计划 rev ' + (job.planRev + 1));
        }
      } else if (job.phase === 'actor') {
        currentTask.report = required(output.report, '任务报告');
        attempt.report = currentTask.report;
        currentTask.state = 'submitted';
      } else {
        const reason = required(output.reason, '审查意见', 4000);
        attempt.reason = reason;
        if (output.accepted === true) currentTask.state = 'accepted';
        else if (output.accepted !== false) throw new Error('审查结果必须明确通过或退回');
        else if (currentTask.redoes < run.maxRedoes) {
          currentTask.redoes++;
          currentTask.feedback = reason;
          currentTask.state = 'ready';
          event(run, currentTask.id + ' · 返工 ' + currentTask.redoes);
        } else {
          currentTask.state = 'failed';
          currentTask.postMortem = '# 失败分析\n\n' + currentTask.title + '\n\n' +
            currentTask.attempts.filter(item => item.reason).map(item => '- ' + item.reason).join('\n') +
            '\n\n## 最后一次产物\n' + currentTask.report;
          event(run, currentTask.id + ' · 已生成 post-mortem.md');
        }
      }
      attempt.status = 'finished';
    } catch (failure) {
      attempt.status = 'error';
      attempt.error = failure.message;
      if (currentTask) currentTask.state = recoverState[currentTask.state] ?? currentTask.state;
      run.resumeState = job.phase === 'planner' ? 'planning' : 'executing';
      run.state = 'waiting';
      run.notice = failure.message;
      event(run, '暂停：' + failure.message);
    }
    save(run);
  }

  const inFlight = new Map();
  async function tick() {
    const capacity = concurrency - inFlight.size;
    if (capacity <= 0) return 0;
    const jobs = [];
    for (const run of list().reverse()) {
        if (!ACTIVE.has(run.state) || jobs.length >= capacity) continue;
        const plan = run.plans.at(-1);
        if (run.state === 'executing') {
          if (plan.tasks.every(task => task.state === 'accepted')) {
            run.state = 'audit';
            event(run, '所有任务通过，等待人工 Audit');
            save(run);
            continue;
          }
          if (plan.tasks.some(task => task.state === 'failed')) {
            if ([...inFlight.values()].includes(run.id)) continue;
            run.state = run.plans.length < 2 ? 'planning' : 'needs_design';
            run.notice = run.state === 'needs_design' ? '改道后仍有失败任务，请查看复盘并修订设计' : 'Planner 根据失败分析重排';
            event(run, run.notice);
            save(run);
          }
        }
        if (run.state === 'planning' && !run.plannerInFlight) {
          const job = claim(run, 'planner');
          if (job) jobs.push(job);
        } else if (run.state === 'executing') {
          for (const task of plan.tasks) {
            if (jobs.length >= capacity || run.state !== 'executing') break;
            const ready = task.state === 'ready' && task.deps.every(id => plan.tasks.some(dep => dep.id === id && dep.state === 'accepted'));
            if (!ready && task.state !== 'submitted') continue;
            const job = claim(run, ready ? 'actor' : 'critic', task);
            if (job) jobs.push(job);
          }
        }
    }
    for (const job of jobs) inFlight.set(job.attempt, job.id);
    await Promise.all(jobs.map(async job => {
      try { await execute(job); }
      finally { inFlight.delete(job.attempt); }
    }));
    return jobs.length;
  }

  return {
    get, list, tick, close: () => db.close(),
    async drain() {
      for (let i = 0; i < 128 && list().some(run => ACTIVE.has(run.state)); i++) await tick();
    },
    submit(input) {
      const mode = input.mode ?? 'fixed';
      if (!['fixed', 'live'].includes(mode)) throw new Error('未知运行模式');
      const routes = Object.fromEntries(['planner', 'actor', 'critic'].map(phase => {
        const provider = input.routes?.[phase] ?? (phase === 'actor' ? 'deepseek' : 'codex');
        if (!ROUTES.includes(provider)) throw new Error('未知模型路由');
        return [phase, provider];
      }));
      const prior = input.previousId ? get(input.previousId) : null;
      if (prior?.state === 'superseded') throw new Error('请从最新设计修订');
      const run = {
        id: randomUUID(), title: required(input.title, 'Feature 标题', 180), design: required(input.design, 'design.md'),
        evidence: typeof input.evidence === 'string' ? input.evidence.slice(0, 18000) : '',
        state: 'planning', mode, routes, designRev: (prior?.designRev ?? 0) + 1, previousId: prior?.id,
        maxRedoes: bounded(input.maxRedoes, mode === 'fixed' ? 3 : 1, 3),
        maxCalls: bounded(input.maxCalls, mode === 'fixed' ? 40 : 10, 40, 1),
        calls: 0, plans: [], events: [], plannerAttempts: [],
      };
      event(run, '提交设计 rev ' + run.designRev);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (prior && prior.state !== 'done') {
          prior.state = 'superseded';
          event(prior, '停止新派工，已有新版设计');
          save(prior);
        }
        save(run);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return run;
    },
    resume(id) {
      const run = get(id);
      if ([...inFlight.values()].includes(id) || run.state !== 'waiting') throw new Error('当前不能恢复');
      run.state = run.resumeState;
      run.notice = '';
      event(run, '恢复派工');
      save(run);
      return run;
    },
    audit(id, planRev, accepted, note) {
      const run = get(id);
      if (run.state !== 'audit' || run.plans.at(-1)?.rev !== planRev) throw new Error('验收状态或版本不匹配');
      if (typeof accepted !== 'boolean') throw new Error('请明确验收决定');
      run.audit = { accepted, note: required(note, '验收意见', 4000), at: new Date().toISOString(), planRev };
      run.state = accepted ? 'done' : 'needs_design';
      event(run, accepted ? '人工验收通过' : '人工验收退回设计');
      save(run);
      return run;
    },
  };
}
