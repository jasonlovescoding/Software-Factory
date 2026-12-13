# Software Factory

## 换机启动

需要 Git 和 Node.js 24。无需安装 npm 依赖。提交 Feature 前先配置模型连接。

    git clone git@github.com:jasonlovescoding/Software-Factory.git
    cd Software-Factory
    node --test
    node src/server.mjs

用浏览器打开 [本机操作台](http://127.0.0.1:4191/)。在 Codex 中把这个检出目录选为项目根目录，从 [AGENTS.md](AGENTS.md) 开始接手。

默认以 SQLite 持久化到 `.local/state.sqlite`。每个项目可通过 `FACTORY_DB` 指定独立数据库，通过 `FACTORY_PORT` 指定端口。同一数据库由一个 Controller 进程使用。新检出会以空状态启动。需要带走旧运行时，先停止服务，再单独备份本机 `.local/` 中的数据库及所需项目产物。CLI 登录和 API key 分别在新机器配置。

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

启动 Windows 服务时传入 `-CandidateWorkspace <worktree>` 与 `-CandidateProfile <profile.json>`。直接启动 Node 时对应设置 `FACTORY_CANDIDATE_WORKSPACE` 与 `FACTORY_CANDIDATE_PROFILE`。每个自动执行实例独占一个 worktree 和数据库。profile 放在 worktree 之外。状态接口显示 `automaticCandidate: true` 时，提交「代码候选与复验证据」将启用自动执行。

已派发的 Actor 接收允许修改的文本，并按原文件名提交完整替换。Controller 检查路径、文件模式和大小，只运行 profile 登记的内置检查。支持 `module-syntax`、`json` 以及带 `value` 的 `contains`。语法检查解析代码。执行器不执行候选代码、模型生成的命令或外部测试。当前限小型已跟踪文本替换。新增或删除文件及代码运行测试需要另外授权的隔离运行器。无法在给定范围交付时，Planner 退回设计。

Controller 为通过内置检查的实际变更创建 Git 提交，把提交、变更、检查结果和当前派发回执交给独立 Critic。返工由 Controller 再次派 Actor。终验确认同一个提交，Designer 提供设计裁决和最终验收。耗尽返工且分支还有未获接受的候选时，保留分支和证据，停在待裁决。自动模式禁止以人工登记替代 Actor 回执。

仅配置工作区的旧实例保留原有手动候选记录和兼容入口。报告模式维持原流程。所有候选留在本机 worktree，合并与部署需单独操作。

## 运行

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

[模型目录](config/models.json) 定义各连接提供的模型与推理强度。重启后读取目录变更。梯度票卡可拖动或用箭头排序，顺序保存在当前实例的 SQLite 中。档位从高到低排序。每个角色设置默认档和最高档，初次提交保存一份梯度和角色配置。Planner 可为工单建议档位，Controller 检查该角色的上限和连接后派工。每次角色尝试最多下派一个证据子任务，子任务和续答计入原调用限制。连接检查读取 HTTP 模型目录，Codex 检查本机登录。

- **全局调度** 在「模型与调度」保存。现有 Feature 可在「待你处理 → 调整后续派工」预览并应用当前全局默认，无需提交新设计。已发出的调用沿用它的记录，待派工与后续重试采用新调度版本。调用次数、已验收产物和任务依赖继续保留。每次提交设计会保存角色的服务、模型、Codex 推理强度及调用限制快照。角色和任务上限按 Feature 版本计，未完成和失败的已发请求也计数。
- **Codex CLI** 使用本机官方 `codex exec`。订阅用户可通过 `codex login` 使用 ChatGPT 登录，在「模型连接」检查登录状态、设置模型 ID 并启用。默认从 PATH 查找 CLI，必要时通过 `FACTORY_CODEX_EXECUTABLE` 指定原生可执行文件的绝对路径。Planner 默认中推理，Critic 默认低推理。
- **DeepSeek 与 SiliconFlow** 的 key 可在「模型连接」输入，也可在启动时通过 DEEPSEEK_API_KEY 或 SILICONFLOW_API_KEY 注入。UI 配置只留在服务进程内存，不回传已存 key。进程重启后重新配置，点击恢复即可。
- **本机模型** 替换模型 ID 和 127.0.0.1 上的 OpenAI 兼容 Chat Completions 端点，部署后再启用。初始选项为 Ollama 的 qwen3.5:4b。
- 实呼模式沿用全局 Planner、Actor、Critic 配置，并在派工前检查调用次数。只有提交实呼设计或恢复实呼任务才消耗模型用量。云端适配器收到设计、工单和相关证据文本。设置页的登录检查不发推理请求。

报告执行器与小型代码候选执行器各自运行。外部 CI 和部署由独立执行器接入。模型调用量记录见各次尝试。订阅窗口余额目前通过 Codex 的 Usage 页面查看。
