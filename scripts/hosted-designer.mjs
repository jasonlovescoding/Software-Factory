import {createHash} from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openController } from '../src/controller.mjs';
import { createRunners } from '../src/runners.mjs';
import { serveFactory } from '../src/server.mjs';
import { SessionManager } from '../src/session-manager.mjs';

const port = Number(process.argv[2] ?? 4192);
if (process.argv.length > 3 || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('请使用 node scripts/hosted-designer.mjs 4192 启动独立演练。');
}
const baseUrl = `http://127.0.0.1:${port}/`;
const directory = fileURLToPath(new URL(`../.local/hosted-${port}/`, import.meta.url));
mkdirSync(directory, { recursive: true });

const title = '工具借用点周末开放核验';
const design = `# ${title}

社区准备发布周六的工具借用公告。公告应写明地点和开放时段，避免住户白跑一趟。

- SC-1 公告地点和时间有当周场地负责人确认的记录可复核。记录未齐前不能通过验收。`;

const confirmation='本周场地负责人签认 · 周六 10:00–12:00，社区活动室东门。';
async function fixtureRunner(phase,ctx) {
  switch (phase) {
    case 'planner':
      return {
        plan: 'SC-1 检查周六公告草稿与场地确认记录是否一致，登记对外发布前仍需核验的材料。',
        tasks: [{
          id: 'verify-saturday-hours',
          title: '核对周六开放公告',
          instruction: '检查公告草稿的地点和开放时段，并核对当周场地确认记录。',
          criteria: '同一份当周场地确认记录能核实地点和开放时段。',
          covers: ['SC-1'],
          proof: '公告文本及独立确认记录的对照报告',
          missingInputs: [],
        }],
      };
    case 'actor':
      if(ctx.designerEvidence?.some(i=>i.text===confirmation)) return {report:'核对本周公告与原始确认一致。'+confirmation};
      return {
        report: '公告草稿写着「周六 10:00–12:00，社区活动室东门」。已找到上周场地确认记录和本周公告草稿。没有本周场地负责人的确认记录，无法核实场地和开放时段。',
      };
    case 'critic':
      if(ctx.task.report?.includes(confirmation) && ctx.designerEvidence?.some(i=>i.text===confirmation)) return {accepted:true,reason:'当周负责人记录与原公告时间和地点均一致。'};
      return {
        accepted: null,
        failure: { kind: 'verification_unavailable', criterion: 'SC-1' },
        reason: '缺少当周场地负责人的确认记录。上周记录不能证实本周六 10:00–12:00 的场地和开放时段。请 Designer 确认本周记录从哪里取得。',
      };
    default:
      throw new Error(`演练不支持 ${phase}`);
  }
}
fixtureRunner.available = () => true;

const manager = new SessionManager({ directory, executable: 'codex', model: 'gpt-6.2-sol' });
let controller;
let server;
let stopping;
function shutdown() {
  stopping ??= (async () => {
    try {
      if (server?.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    } finally {
      try { await manager.close(); }
      finally { controller?.close(); }
    }
  })();
  return stopping;
}

try {
  const designer = await manager.ensure({ key: 'designer', title: `Designer · ${title}`, role: 'Designer' });
  const discussion = await manager.ensure({ key: 'discussion', title: `${title} · 讨论`, role: '讨论' });
  await manager.restoreDiscussions();
  const providers = createRunners();
  const designerTitles = new Map([[designer.threadId, `Designer · ${title}`]]);
  controller = openController(join(directory, 'state.sqlite'), fixtureRunner, { designerTitles });
  const runs = controller.list();
  if (runs.some(run => run.designerThreadId !== designer.threadId)) {
    throw new Error('现有演练运行的 Designer 与保存的会话不符。');
  }
  const current = runs.find(run => run.state !== 'superseded' && !run.archivedAt) ?? runs[0];
  if (current) manager.bind(designer.threadId, current.id);

  server = serveFactory(controller, providers, {
    instance: `hosted-designer-${port}`,
    designerSender: manager.sender,
    sessionManager: manager,
    standingPacket: current?.interventions[0] && {id:current.id,planRev:current.plans.at(-1).rev,dispatchRev:current.dispatchRev,
      candidateHead:current.candidateHead,taskId:current.interventions[0].taskId,attemptId:current.interventions[0].attemptId,
      interventionId:current.interventions[0].id,items:[{name:'本周确认',text:confirmation,source:'隔离固定样例 · 当周负责人登记簿',sha256:createHash('sha256').update(confirmation).digest('hex')}] },
    factoryPublicBase: baseUrl,
    manageDag: true,
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');

  const run = current ?? controller.submitDesignerDesign({ designerThreadId: designer.threadId, expectedPlanRev: 0, design });
  if (!current) manager.bind(designer.threadId, run.id);
  console.log(JSON.stringify({ url: `${baseUrl}?run=${run.id}`, runId: run.id, designerThreadId: designer.threadId, discussionThreadId: discussion.threadId, reused: Boolean(current) }));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      shutdown().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
      });
    });
  }
} catch (error) {
  await shutdown();
  throw error;
}
