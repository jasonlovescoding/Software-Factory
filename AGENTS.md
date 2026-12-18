# 给接手 Software Factory 的 Codex

接手自主执行时先读 [NEXT.md](NEXT.md) 和 [操作手册](docs/autonomy-operations.md)。该路径只用独立目录和显式指定的 Git 提交。检查配置、角色路由、素材和预算后再实跑，禁止把本机原始执行档案加入源码仓库。

- 读 [README.md](README.md) 了解换机启动、模型配置和现有执行范围。读 [design.md](design.md) 了解设计、状态与恢复。
- 用 Node.js 24 运行 `node --test`。用 `node src/server.mjs` 启动本机 UI。固定响应不需要 API key，演练输入在 [examples/report-handoff.md](examples/report-handoff.md)。
- 工作流由产物推进。Controller 接收用户提交的设计版本，控制 Planner、DAG、Actor、Critic 和最终 Audit。主创决定目标和终验，也可在执行中给出反馈。在 [skills/](skills/) 查看角色交接约定。
- 入口是 `src/server.mjs`，状态机和 SQLite 存储在 `src/controller.mjs`，模型适配器在 `src/runners.mjs`，操作台在 `web/`。涉及调度或凭据的改动要覆盖 `test/`。
- 项目数据、运行数据库和服务凭据留在本机。固定响应可以随时验证。使用真实模型前确认操作者选择的路由、输入证据范围和调用预算。
- 报告和受控 Git 候选均已实现。检查实例是否配置候选执行、浏览器取证和本地合入。外部 CI 与部署不在默认交付范围内。
