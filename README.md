# Software Factory

[控制原语、授权与中断恢复](CONTROL.md) · [Designer 操作约定](skills/designer-duty/authority.md)

## 首次绑定

在独立实例设置 FACTORY_DESIGNER_OWNER 为本机已登记的会话 ID，FACTORY_PUBLIC_URL 为本机工作台根地址，FACTORY_DESIGNER_CHAT_DUTY 指向包含 designerThreadId、source、enabledAt、receiptDirectory 和 bindFirstDesign 为 true 的本机 JSON。空库等待首份设计，首份设计前的消息不能授权代班。FACTORY_ENABLE_CODEX=1 可显式启用已登录的 CLI。桌面唤醒还需配置消息连接。

用 `node scripts/submit-design.mjs --port PORT --designer THREAD_ID --doc FILE --delivery candidate` 预览。主创批准设计后加 `--submit`，核对本机确认窗口。首次提交无需旧运行 ID。

## 换机启动

需要 Git 和 Node.js 24。无需安装 npm 依赖。提交 Feature 前先配置模型连接。

    git clone git@github.com:jasonlovescoding/Software-Factory.git
    cd Software-Factory
    node --test
    node src/server.mjs

用浏览器打开 [本机操作台](http://127.0.0.1:4191/)。在 Codex 中把这个检出目录选为项目根目录，从 [AGENTS.md](AGENTS.md) 开始接手。

默认以 SQLite 持久化到 `.local/state.sqlite`。每个项目可通过 `FACTORY_DB` 指定独立数据库，通过 `FACTORY_PORT` 指定端口。同一数据库由一个 Controller 进程使用。新检出会以空状态启动。需要带走旧运行时，先停止服务，再单独备份本机 `.local/` 中的数据库及所需项目产物。CLI 登录和 API key 分别在新机器配置。

## 项目工作台

主 Controller 的同一地址既显示自己的运行，也可登记本项目的独立工厂。操作员先启动子 Controller，给它独立的数据库、候选 worktree、执行 profile 和同仓库的合入工作区。子 Controller 设置 `FACTORY_INSTANCE`、`FACTORY_DESIGNER_OWNER`（绑定会话 UUID），并可设置 `FACTORY_PUBLIC_URL=http://127.0.0.1:4234/factory/<UUID>/`，让通知指向项目工作台。

在主 Controller 的 `FACTORY_PROJECT_FACTORIES` 指定本机 JSON 清单。每行包括 `designerThreadId`、`label`、`port`、`instance`、`database`、`candidate`、`merge`。后三项填写已建好的本机绝对路径。各行及主 Controller 的数据库和工作区路径必须不同。子 Controller 仍使用自己的模型连接和执行策略。

Designer 会话通过 `POST /api/project-factories` 提交 `{"designerThreadId":"<UUID>"}`。只有预先列入清单且运行身份和执行路径匹配的实例可登记。回执的 `path` 是工作台下的独立入口。首次设计、后续裁决及代班都调用该入口的 API。已有城市运行可继续用根路径。

## Windows 独立启动

从本机 PowerShell 运行，明确指定端口和已选定的数据库。下面是隔离实例示例：

    ./scripts/factory-service.ps1 -Action Start -Port 4217 -Database .local/lifecycle-smoke.sqlite
    ./scripts/factory-service.ps1 -Action Status -Port 4217 -Database .local/lifecycle-smoke.sqlite
    ./scripts/factory-service.ps1 -Action Stop -Port 4217 -Database .local/lifecycle-smoke.sqlite

启动从 Windows 的进程服务创建独立进程，不依赖发起命令的终端。状态检查读取本机 `/api/health`，显示 PID、端口和实例标识。日志位于 `.local/services/<port>.log`，停止前匹配实例标识与监听进程。每个数据库仅由一个 Controller 使用。HTTP key 可在服务起来后通过 UI 填写，启动器不接收 key 参数。

## 代码候选与报告

自动代码候选需要同时指定独立的干净 Git worktree 与实例拥有者登记的 JSON profile。worktree 使用 `codex/` 分支。先确定可发送给所选模型供应商的源文件，再配置 profile。例如：

```json
{
  "files": ["src/example.mjs", "config/example.json"],
  "checks": [
    { "name": "模块语法", "kind": "module-syntax", "path": "src/example.mjs" },
    { "name": "配置可解析", "kind": "json", "path": "config/example.json" }
  ]
}
```

启动 Windows 服务时传入 `-CandidateWorkspace <worktree>` 与 `-CandidateProfile <profile.json>`。直接启动 Node 时对应设置 `FACTORY_CANDIDATE_WORKSPACE` 与 `FACTORY_CANDIDATE_PROFILE`。每个自动执行实例独占一个 worktree 和数据库。profile 放在 worktree 之外。项目可在该文件的 build 对象设置 timeoutSeconds，覆盖从准备文件到打包结束的总秒数。若同时设置角色时间限制，共用较早的截止时间。状态接口显示 `automaticCandidate: true` 时，提交「代码候选与复验证据」将启用自动执行。

已派发的 Actor 接收允许修改的文本，并按原文件名提交完整替换。Controller 检查路径、文件模式和大小，只运行 profile 登记的内置检查。支持 `module-syntax`、`json` 以及带 `value` 的 `contains`。语法检查解析代码。执行器不执行候选代码、模型生成的命令或外部测试。当前限小型已跟踪文本替换。新增或删除文件及代码运行测试需要另外授权的隔离运行器。无法在给定范围交付时，Planner 退回设计。

Controller 为通过内置检查的实际变更创建 Git 提交，把提交、变更、检查结果和当前派发回执交给独立 Critic。返工由 Controller 再次派 Actor。终验确认同一个提交，Designer 提供设计裁决和最终验收。耗尽返工且分支还有未获接受的候选时，保留分支和证据，停在待裁决。自动模式禁止以人工登记替代 Actor 回执。

仅配置工作区的旧实例保留原有手动候选兼容入口。

### 受控 DAG 与本地合入

每个工厂的 Controller 进程运行自己的 DAG 调度服务。任务状态和交付回执先写入 SQLite，再唤醒调度和工作台。释放并发名额、共享合入队列换到新队首也会唤醒调度。进程启动时重扫持久化记录，运行中每五分钟补查一次。工作台收到推送后重新读取已保存的状态。

HTTP 模型常规派工沿用服务商的输出默认值。角色的 Token 或费用保护、明确的模型配置和单次恢复授权可以限制该请求的输出。设置角色时限时由 Controller 统一计时，未设置时保留执行器的请求超时。同一角色的主代理和子代理共用已配置的并发名额，候选工作区仍按既有规则串行写入。

同一次角色执行的首轮调用、子代理、回合续答和随派工进行的验证共用一个截止时间。没设角色时间时，沿用首个模型执行器的现有等待设置。候选验证若超时，已取得的 Actor 编辑会留待重建。收尾使用实际剩余 Token 和费用额度。预算不足时登记保护诊断，已保留的原交付仍可查看。

候选文件继续按实例白名单与任务作用域登记。通过 `FACTORY_CANDIDATE_TASK_FILES` 可以按任务填写文件列表，旧格式如 `{"fix-layout":["src/layout.mjs"]}`。确实需要控制局部编辑大小时，改用 `{"fix-layout":{"files":["src/layout.mjs"],"anchorBytes":4096}}`，额度合计旧片段和替换片段。未设置时不施加这项额度。过去已登记的 profile `editBytes` 仍约束对应实例的源码读取和替换。

模型输入、子代理批次、复核交付、DAG 结构与候选执行的工厂上限见 `config/execution-limits.json`。实例可以通过 `FACTORY_EXECUTION_LIMITS` 指向一份本地 JSON，只填写需要覆盖的字段。「执行保护 → 高级设置」的覆盖保存在该实例数据库旁，优先级高于实例文件。保存后作用于后续操作，已派发的角色执行沿用派工时的值。清空字段并保存会恢复继承。工作台显示当前生效值及来源。本机 `GET /api/runtime` 返回实际加载的 `executionLimits`。角色时间、Token、费用等运行预算仍在「执行保护」中配置。

为隔离实例同时配置 `FACTORY_CANDIDATE_WORKSPACE`、`FACTORY_CANDIDATE_PROFILE` 和 `FACTORY_MAIN_WORKSPACE`。候选工作区检出专用 Feature 分支，目标工作区检出同仓库的主分支。使用独立 `FACTORY_DB` 和 `FACTORY_PORT`。关闭该实例前保留数据库旁的 `feature-artifacts`，以便重试和查阅归档。

Controller 按计划版本生成 `orchestration.md` 和每张 `task-<id>.md`。任务声明 `report`、`candidate` 或 `both`，依赖只能读取已验收的上游产物。代码任务各用一个 Controller 创建的 worktree，当前按 Feature 串行推进。Actor 递交编辑和报告，Critic 验收具体产物。只有 Critic 通过的候选能快进到 Feature 分支。失败回合与复盘保留在运行记录。

「记录终验」冻结候选 SHA 并加入本地合入队列。同一仓库的多个实例共用 Git common 目录下的 `factory-merge-queue.sqlite`。到队首后，Controller 按当前主分支生成集成候选。无冲突时自动准备提交，有受支持的文本冲突时自动派发 Actor，再由 Critic 验收已通过回归的集成提交。最终需要在「确认合入」批准精确的集成 SHA。候选过期时重新准备，受阻的 Feature 可以先退出队列。

把 `FACTORY_INTEGRATION_REGRESSION` 设为本地 JSON 配置文件路径。配置包含 Codex CLI 的绝对路径 `codex`，以及 `checks` 数组。每项登记 `name`、仓库相对 `.mjs` 脚本 `path` 和脚本的 `sha256`。Controller 在 Windows MXC 中对精确集成 SHA 运行这些固定脚本。需要重新集成时必须有回归配置。涉及文件白名单以外、删除或二进制内容的冲突可能需要人工处理。

Controller 校验压缩归档后才回收安全的 task 和集成 worktree。纯报告 Feature 验收后直接归档。Actor 和 Critic 可用 `references` 引用已登记提交里的文本片段、图片或本次评审的浏览器证据。Planner 直接收到限长文本片段，Codex CLI 最多附加两张已校验的图片。归档保留引用、哈希和引用的图像。

## 运行

固定构建在启动及派 Actor 前检查 Codex CLI、MXC、登记脚本哈希和依赖。缺失时工单显示「等待构建环境」，预检阶段不调用 Actor。若 Actor 已返回候选，Controller 保留该次编辑，通过「重新构建已有交付」复用已有结果。基础设施错误不扣候选返工次数。

Windows 上可用 `FACTORY_BUILD_CODEX_EXECUTABLE` 指定当前 Codex CLI 的绝对路径，例如从 `(Get-Command codex).Source` 取得。这个运行时覆盖不改变现有候选 profile 的指纹。新 profile 的 `build.codex` 也可设为 `codex`，前提是 Node 进程可从 PATH 找到它。

### 效果与证据

任务详情按 Actor 尝试显示交付报告、对应的 Critic 意见和已登记证据。Actor 的 `report` 使用 Markdown，可随结果提交至多八个 `deliverables`，每项提供 `label` 和 HTTP(S) `url`。可交试玩、对照图册或其他项目产物，工厂只提供入口。图片用现有的 `references` 登记，工单内显示经校验的证据。可下载每次交付的 Markdown。

任务终止失败时，Controller 在同一份记录上附失败阶段和原因。`post-mortem-task-*.md` 提供兼容入口，内容由交付与评审记录生成，供 Planner 改道使用。候选检查失败时会明确显示本轮尚无 Critic 结论。

在「效果与证据」反馈。「评论」随下一次 Critic 评审提供，不打断在途工作。「修正」中断目标 Actor，带着反馈重派同一工单。Critic 按原标准评审，受影响的下游按原 DAG 重新执行。「打回」中断当前 Feature 在途的 Actor 和 Critic，交 Planner 重排。Planner 若返回 `needsDesign`，工作台展示设计交接，等待新版设计。被中断的尝试仍保留；晚到结果不会进入工单或推进 DAG。

1. 在操作台选择「新建 Feature」，导入或粘贴设计文档，使用「模型与调度」的全局默认路由及调用上限。根目录 [design.md](design.md) 是工厂自身的架构文档。
2. 查看由 Controller 启动的 Planner、生成的计划和任务图。打开工单看结果、验证记录和返工原因。可下载版本化 Markdown。
3. 所有任务通过后进入待人工 Audit，可在「记录终验」记录验收。提交新版设计会停止旧版继续派工。恢复时会重新排队已中断的报告任务。

### Windows 候选执行诊断

外部候选执行器可复用 `runCodex(..., {workspace, write:true})`。Actor 使用明确的 `workspace-write`、`approval-policy=never`，Windows 原生沙箱使用明确的 `windows.sandbox=elevated`。审批失败或沙箱初始化失败时，Controller 保留分类和简短诊断，即使 CLI 又给出报告也视为执行失败。

如收到 `windows-sandbox-runtime-unavailable`，先在获授权的本机环境恢复 Codex Windows 沙箱运行时。可在独立临时目录用 `codex -a never -s workspace-write -c 'windows.sandbox="elevated"' sandbox -- cmd.exe /c "echo sandbox-ok>probe.txt"` 验证写入能力。这一步不调用模型。

## 从聊天提交设计

聊天可以调用本机提交命令。先预检端口、文件、交付类型和目标版本，再显式提交。示例中的端口需替换为已确认的正在运行实例：

    node scripts/submit-design.mjs --port 4194 --doc design.md
    node scripts/submit-design.mjs --port 4194 --doc design.md --submit
    node scripts/submit-design.mjs --port 4194 --doc design-v2.md --feature <当前版本的记录ID> --submit

可用 `--evidence` 附加证据文件，用 `--delivery candidate` 选择代码候选。提交会采用工厂的全局调度并可能立即消耗模型额度。预检只读，不创建 Feature。

## 模型连接

「模型梯度与连接」内可用「新增模型」按服务商筛选候选池。加入后可拖动排序，也可移出。若票卡仍被角色用作默认或最高档，先更换角色配置。工单已有的调度快照保留原梯度。候选池来自 `config/models.json`，新增目录项可用 `poolOnly: true` 让它只进入备选池，不自动进入梯度。

选择 SiliconFlow 或 DeepSeek 后可点「刷新服务商目录」。工厂使用该实例已配置的 Key 读取官方模型列表，SiliconFlow 只请求文本对话模型。刷新不调用推理，也不改变启用梯度、排序和角色设置。已加入梯度的票卡会保留，即使某次刷新没有返回它。

- SiliconFlow 的 `zai-org/GLM-5.3-Flash` 可通过 `FACTORY_GLM_FLASH_TIMEOUT_MS`（5000–240000）和 `FACTORY_GLM_FLASH_MAX_TOKENS`（256–8192）调整每次请求。未配置时仍使用 90000 ms 和 2300 tokens。仅在确认服务端支持时使用可选的 `FACTORY_GLM_FLASH_ENABLE_THINKING=true|false`。
- 可用 `FACTORY_GLM_FLASH_STREAM=true` 在隔离实例试用 SSE。工厂记录响应头、首帧、首段正文及可用的 SiliconFlow Trace ID。必须收到正常结束原因、`[DONE]` 和有效完整 JSON，Controller 才处理交付。GLM Actor 超时或断流时只挂起当前工单，其他独立工单继续。在工单详情点「重试此工单」恢复，不会自动重试。
- 报告实例可通过 `FACTORY_REPORT_EVIDENCE_PROFILE` 指向 JSON 清单，同时指定 `FACTORY_CANDIDATE_WORKSPACE` 作为读取 Git 对象的仓库。清单格式为 `{"revision":"完整提交 SHA","items":[{"id":"evidence-id","path":"relative/file.md","start":3,"end":10}]}`。Planner 只看索引，通过工单的 `evidenceIds` 选择至多四项，Actor 与 Critic 都收到对应的冻结摘录。生效于新提交的报告 Feature。

### 按工单挂载项目技能

用 `FACTORY_PROJECT_SKILLS` 指向项目的 JSON 清单。每个项目可以用自己的清单。技能文件相对清单目录定位，路径须留在该目录内。示例：

```json
{
  "skills": [{
    "id": "release-review",
    "summary": "按发布清单执行和复验",
    "file": "skills/release-review/SKILL.md",
    "sections": {"actor": ["Workflow"], "critic": ["Verify"]}
  }]
}
```

段名匹配 Markdown 的二级标题。提交设计时冻结清单里的文本和哈希。Planner 只收到 ID、摘要和适用角色，可用工单的 `skills.actor`、`skills.critic` 各选择最多两项。Controller 校验角色和长度，工单显示所选段落及哈希。已提交的版本沿用原技能，新提交读取项目当前清单。Codex CLI、DeepSeek、SiliconFlow 和本机 HTTP 模型共用这一提示词机制。挂载内容作为工单资料，工具权限仍由执行器配置控制。

[模型目录](config/models.json) 定义各连接提供的模型与推理强度。重启后读取目录变更。梯度票卡可拖动或用箭头排序，顺序保存在当前实例的 SQLite 中。档位从高到低排序。每个角色设置默认档和最高档，初次提交保存一份梯度和角色配置。Planner 可为工单建议档位，Controller 检查该角色的上限和连接后派工。每次角色尝试最多下派一个证据子任务，子任务和续答计入原调用限制。连接检查读取 HTTP 模型目录，Codex 检查本机登录。

- **全局调度** 在「模型与调度」保存。现有 Feature 可在「待你处理 → 调整后续派工」预览并应用当前全局默认，无需提交新设计。已发出的调用沿用它的记录，待派工与后续重试采用新调度版本。调用次数、已验收产物和任务依赖继续保留。每次提交设计会保存角色的服务、模型、Codex 推理强度及调用限制快照。角色和任务上限按 Feature 版本计，未完成和失败的已发请求也计数。
- **Codex CLI** 使用本机官方 `codex exec`。订阅用户可通过 `codex login` 使用 ChatGPT 登录，在「模型连接」检查登录状态、设置模型 ID 并启用。默认从 PATH 查找 CLI，必要时通过 `FACTORY_CODEX_EXECUTABLE` 指定原生可执行文件的绝对路径。Planner 默认中推理，Critic 默认低推理。
- **DeepSeek 与 SiliconFlow** 的 key 可在「模型连接」输入，也可在启动时通过 DEEPSEEK_API_KEY 或 SILICONFLOW_API_KEY 注入。UI 配置只留在服务进程内存，不回传已存 key。进程重启后重新配置，点击恢复即可。
- **本机模型** 替换模型 ID 和 127.0.0.1 上的 OpenAI 兼容 Chat Completions 端点，部署后再启用。初始选项为 Ollama 的 qwen3.5:4b。
- 实呼模式沿用全局 Planner、Actor、Critic 配置，并在派工前检查调用次数。只有提交实呼设计或恢复实呼任务才消耗模型用量。云端适配器收到设计、工单和相关证据文本。设置页的登录检查不发推理请求。

报告执行器与小型代码候选执行器各自运行。外部 CI 和部署由独立执行器接入。模型调用量记录见各次尝试。订阅窗口余额目前通过 Codex 的 Usage 页面查看。

### Designer 接续接口

对于暂停中的已登记代码候选，Designer 代班可通过 `designer-duty/browser-replay` 提交运行 ID、代班凭据、requestId、expectedPlanRev、taskId、actorAttemptId 和 candidateRevision。Controller 只复验精确提交并保存浏览器回执，不发出模型请求，也不改变当前任务的验收状态。回执提供 evidenceId，同一工作台下通过 `api/browser-replay/<runId>/<evidenceId>/receipt` 查看记录。


对已绑定的 Designer 工厂，可配置 `FACTORY_DESIGNER_CHAT_DUTY`，指向登记运行、Designer UUID、Codex Desktop 会话记录和本机回执目录。独立消息「代班 N 小时」产生一份申请。程序注入的消息也可能带用户来源标记，因此主创还需在工作台核对并通过本机确认窗口批准。确认前没有代班权。心跳由 Controller 管理时无需再建定时任务。见 [Designer 权限说明](skills/designer-duty/authority.md)。


已绑定的本机 Designer 可从 `GET /api/designer-capabilities` 查看接口，再从 `GET /api/runs` 读取它的当前运行和 `plans.at(-1).rev`。请求填写自己的会话 ID 和刚读取的内部计划版本。自动唤醒通知也附带能力入口。Designer 可用 `GET /api/designer-inbox?threadId=THREAD_ID` 做低频兜底轮询。配置本机 Designer 消息桥接后，待处理事项会默认通知绑定会话。收到通知不会授予终验或合入权限。

配置可用的本机 Designer 消息桥接后，代班启动回执包含 managedHeartbeat。此时工厂负责每五分钟唤醒，工作台显示截止时间。到期或终验通过后停止安排回看，并发送独立的结班通知。结班通知使用相同的 key 重试，桥接需按 key 去重并返回 threadId 和 turnId。报告内容由持有代班凭据的 Designer 从状态接口读取、核对并交付。未配置桥接时，技能仍可使用原来的桌面定时任务。

Actor 输出因模型上限截断时，Designer 可使用代班 `modification` 提交针对当前任务的短输出指令。若已登记的临时提档导致重试仍截断，可附 `retryAtDefault: true` 及当前完整 `candidateRevision`，在当前任务的下一次模型请求使用已配置的 Actor 默认档位。请求须绑定当前计划和刚失败的尝试。提档历史与全局调度继续保留。

首次提交设计，`-` 表示还没有运行，内部计划版本传 `0`：

```sh
node scripts/submit-designer-amendment.mjs design http://127.0.0.1:4234 - THREAD_ID 0 design.md report
```

对已有运行执行 `replan`，传入补充说明文件，在同一 epoch 产生新计划。执行 `design`，传入新版设计文件，以现有运行作为上一 epoch。两个入口都会检查会话绑定和当前版本。

### 由工厂持有的 Designer 会话

要让 Controller 通过本机 Codex App Server 主动发送阻塞事项，设置以下三个启动参数。

- `FACTORY_DESIGNER_OWNER` 指定由该工厂持有写入权的 Designer 会话 UUID。
- `FACTORY_DESIGNER_APP_SERVER_CWD` 指定 Designer 的工作目录。
- `FACTORY_DESIGNER_APP_SERVER_MODEL` 指定已授权的 Codex 模型。通知使用 low 推理强度。

通道使用已登录的本机 Codex CLI，在只读沙箱中启动单轮通知。Controller 收到已完成的轮次 ID 后登记交接，并在进程恢复后按原事项核对已落盘回执。已由桌面持有写入权的会话需要桌面宿主提供消息入口。此配置与 `FACTORY_DESIGNER_BRIDGE` 互斥。Designer 执行 Controller 操作所需权限由会话宿主配置。

### 隔离验证 Designer 写权限

通过 `node src/server.mjs` 启动的实例默认启用写入保护。工作台首次保存调度、保存梯度或提交任务反馈时，本机主创可授权当前页面。该工厂的实时连接保持期间，上述三类操作共用授权，包括提高执行保护额度。刷新、关闭或断线后需要重新确认。服务连接、高级设置、代班、终验和合入仍要独立确认。绑定会话可按原始消息登记单次反馈，代班写入需有效凭据。未经批准的通知只能提交分析。请用 `GET /api/designer-capabilities` 核实当前版本和授权模式。桌面确认依赖 Windows 交互式桌面，窗口不可用时请求不会生效。测试中嵌入的 `serveFactory` 可显式注入确认函数。

### Windows 单工作台

工作台可以通过私有命名管道连接独立的 Designer 工厂。子实例设置 FACTORY_PIPE、FACTORY_PIPE_TOKEN_FILE 和 FACTORY_PUBLIC_URL。工作台登记项用 pipe 与 pipeTokenFile 代替 port。令牌文件是本机生成的 64 位十六进制随机值。每个实例继续使用独立 SQLite、候选 worktree 和合入工作区。公网或浏览器只访问工作台，子实例无需额外监听 TCP。
