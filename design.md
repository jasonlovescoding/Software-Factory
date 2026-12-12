# Software Factory

设计稿 v0.4

## 设计原则

**人只负责设计和验收，工厂负责实现。** 人通过 Designer 讨论并提交设计，最后通过 Audit 判断交付物是否满足设计。日常代码编写、调研、评审、返工、集成和失败恢复都在工厂内完成。DAG 是人能看到的最底层工作视图，用于解释依赖和定位异常。

Software Factory 仓库定义可复用的 Controller、skills、产物格式、运行器接口和验证规则，相当于类。实例挂靠在具体项目，持有该项目的执行配置、验收命令、资产目录、已验证做法和运行记录。项目资产留在实例中，工厂核心通过实例配置和产物引用使用它们。

Feature 是一次可验收的交付单位，可以是顶层设计、调研报告、一个剧本改动或可玩版本。任务数量能反映规模。判断是否要拆成多个 Feature 时，先看能否用一套成功标准做一次有意义的验收。设计讨论由 Designer 承担。

## Feature 生命周期

```mermaid
flowchart LR
    H[主创与 Designer] --> D[通过 UI 提交 design.md]
    D --> I
    subgraph F[Controller 后端]
        I[校验并登记设计版本] --> P[启动 Planner]
        P --> A[plan.md]
        A --> O[Planner 调用 orchestrate skill]
        O --> G[orchestration.md]
        G --> C[验证 DAG 并调度 Task]
        C --> V[准备最终 Audit]
    end
    V --> X[主创验收]
    C -->|关键路径穷尽，输出变更请求| H
    X -->|成功标准待重议| H
```

1. **Designer** 是唯一和人直接沟通的 agent 会话。Codex 或 Claude Code 均可承载。由该会话结合讨论判断设计是否可以交接，并按 design skill 整理成 `design.md` 草稿。人审阅并提交指定版本后开始托管。
2. **Planner** 由 Controller 启动并重派。从指定设计版本与项目资产出发，调用 plan skill 产出详细 `plan.md`，说明技术栈或调研方法、可复用资产、执行方案、备选路径、取证与交付办法。Planner 可使用子代理做查阅、运行实验和分析视听材料。
3. **Orchestrate** 是 Planner 使用的独立 skill。输出 `orchestration.md`，列明任务 ID、输入产物、职责范围、验收条件、输出类型、依赖和并发冲突。合并重复工作，并行安排独立工作，最后一个节点是 Audit。
4. **Controller** 是工厂的运行后端。从接收提交的 `design.md` 开始，它负责登记版本、调用规划阶段、收取并校验阶段产物、激活编排、调度与重试 Task、触发重排，以及把通过验证的交付送入 Audit。最终验收由人做决定，Controller 持久化结果。

建议首版让 `orchestration.md` 内的一个版本化结构块承载任务和依赖。Controller 按 schema 读这块，周围 Markdown 供人和模型阅读。计划与设计分别有修订号，每次运行固定关联所用版本。会话可替换或恢复，持久状态及任务间交接由产物和事件记录承载。

## 托管执行与任务边界

```mermaid
flowchart LR
    D[编排与上游产物] --> C[Controller 检查依赖与认领]
    C --> A[Actor 执行]
    A --> P[PR 或报告]
    P --> V[Critic 验收]
    V -->|通过| O[发布已验收产物]
    O --> N[解锁下游任务]
    V -->|退回且有预算| A
    V -->|整改耗尽| F[Critic 提交失败分析]
    F --> R[Planner 重排或退回设计]
```

- 每个 Task 至少安排 Actor 和独立 Critic。Actor 按 actor skill 交 PR、报告或两者。编排指令须可执行，Controller 先校验字段与依赖。Critic 按 critic skill 对照 Planner 的验收条件审产物，可以要求返工。默认上限提案为三次整改，初次执行另计，可按项目预算下调。
- Task 内允许会话互通、共享看板及附件，可按预计难度使用同级或以下子代理。跨 Task 只传产物，经 Controller 按编排声明交接。PR 引用带 commit SHA，报告和交付包带版本或内容摘要。下游可以从新会话直接使用这些输入。
- 建议状态为等待依赖、就绪、运行、待审、返工、等待资源、通过、失败、被替换。Audit 单独允许待人工验收。Controller 根据依赖、证据、预算和环境状态推进。若集成是交付的一部分，应安排自动集成和交付验证任务，并在 Audit 明示交付基准。
- 达到整改上限时，Critic 输出 `post-mortem.md`，说明违反哪条验收条件、试过什么、对应证据、还有哪些路可走。Planner 可删去可选路径，或改写 `plan.md` 并输出新版 `orchestration.md`。需要改变设计约束或已无可行关键路径时，产出修改设计的请求，Feature 进入待设计，回到 Designer。工厂侧不设日常人工审批。
- 建议将功能性失败、资源暂不可用和需要修改设计分开记录。缺权限、未配置密钥或额度不足时，按预授权策略降级或停在等待资源状态。预授权之外的动作若是交付必需条件，走设计变更；例如将交付目标收敛成可审核候选包。
- 重新编排时，已运行任务保留原计划归属。新计划可明确采纳旧产物，条件是相关基准、输入、验收口径和产物版本仍匹配。首版可人工构造回放数据验证规则，再交由 Controller 执行匹配。

Swarm 的适用范围是单 Task 内部的协作和专业分工。文章强调拆任务会引入通信与上下文重建成本，所以首版用清楚的输入输出约束并行，按实际难度增加会话。 [On the Nature of the Swarm](https://www.primeintellect.ai/blog/on-the-nature-of-the-swarm)

## 模型与实例基础设施

沿用已商定梯度：Astra → Sol → 官方 DeepSeek 4.1 Flash → SiliconFlow → 本机 Qwen。Designer 由主创选 Sol 或 Astra，Planner 默认 GPT‑6.2 Sol mid，Critic 默认 Sol low，Actor 默认 DeepSeek 4.1 Flash。父任务共用预算。降级只承接满足该工单能力要求的步骤。

建议沿用 Node 与 SQLite 原型中可复用的状态存储，先在独立仓库建立产物契约、执行器接口、项目实例配置和可恢复的阶段及任务尝试记录。第一次跑用固定响应验证完整状态机，接着以真实 Planner、Actor、Critic 验证跨会话交接。

**UI 通过 Controller 的 API 读状态、提交操作。** 操作者可导入并预览 `design.md`、提交新版本、查看该设计对应的 `plan.md`、当前 DAG 及历史执行情况，并在 Audit 打开候选产物与证据、记录验收结果。可区分规划中、等待资源、执行中、待重新设计与待验收。打开、刷新或关闭页面都不会重新派工。Controller 持有状态机和产物索引，界面上的提交与验收按钮调用其持久化操作。

实例积累项目术语、已验证的入口和验收命令、基准样本及产物索引。每条经验保留来源与目标版本。私有项目原始素材留在实例配置指向的目录。


## Skills 与执行规则

首版提案为五个短 skill。每个只规定输入、输出、判断要点与停止条件。

| Skill | 输入 | 输出 |
| --- | --- | --- |
| design | 设计对话与项目约束 | design.md 草稿，含动机、目标、成败标准、候选方向和待验证假设 |
| plan | 已提交设计、项目资产或失败分析 | plan.md，含执行路径、取证方案和待决条件 |
| orchestrate | plan.md | orchestration.md，含任务、依赖、产物、验收与终验节点 |
| actor | 工单与上游产物 | 候选变更、报告或两者，加可复验的证据 |
| critic | 工单、产物与验证证据 | 通过、针对验收项的整改要求，或整改耗尽后的 post-mortem.md |

审计先由 Controller 汇总设计标准与验收证据，供主创确认。版本锁、状态机、预算、重试、权限和命令清单由 Controller 执行。项目专用做法按工单引用，通用 skill 保持短小。

### Designer 如何收束讨论

首版由原设计会话做交接判断。主创可以问“现在足够写出可以交给 Planner 的设计了吗？” Designer 检查交付物、范围与成败标准能否脱离对话独立理解。若仍缺会改变目标、范围或验收的主创取舍，带着建议问清楚。技术路线、实现细节或可由实验验证的假设留给 Planner，在草稿里明确标注。设计目标本身若是调研，写清希望报告支持什么决定和需要什么证据。

`design` skill 只保存简短交接检查、文档结构与一份模板。Designer 负责判断内容是否足够，人通过提交决定何时启动工厂。Controller 校验文档版本、必需字段和引用格式，并把精确设计版本交给 Planner。Planner 若发现成功标准不可判定或相互冲突，提交带证据的变更请求，返回 Designer。首版建议复用这条退回路径，等积累到可复现的漏判再评估独立 `design-judge`。 [Claude Code 最佳实践](https://code.claude.com/docs/en/best-practices#brainstorm-with-claude-first)

## 首版验收

1. 从 UI 提交设计，由 Controller 启动固定响应的 Planner 并激活有效 DAG。独立节点并行，失败后能返工、重排或返回 Designer。重新打开 UI 能查到规划文档、DAG 及最新状态。
2. 中断会话并从产物恢复，历史与旧版证据可追，过期尝试不能推进新版计划。
3. 用真实模型和实例验证跨 Task 交接。分别记录取证检查和需要人在最终 Audit 判断的事项。
4. 代码交付以**经过自动验证的候选分支**进入 Audit。记录精确提交及对应的自动验证结果。报告型交付记录报告版本及证据。

### 图 3 · 操作台实机

![固定响应演练，显示任务 DAG、规划文档和待人工验收节点](docs/images/console.png)
