# Software Factory

## 换机启动

需要 Git 和 Node.js 24。固定响应模式没有 npm 依赖，也无需配置模型。

    git clone git@github.com:jasonlovescoding/Software-Factory.git
    cd Software-Factory
    node --test
    node src/server.mjs

用浏览器打开 [本机操作台](http://127.0.0.1:4191/)。在 Codex 中把这个检出目录选为项目根目录，从 [AGENTS.md](AGENTS.md) 开始接手。

默认以 SQLite 持久化到 `.local/state.sqlite`。每个项目可通过 `FACTORY_DB` 指定独立数据库，通过 `FACTORY_PORT` 指定端口。同一数据库由一个 Controller 进程使用。新检出会以空状态启动。需要带走旧运行时，先停止服务，再单独备份本机 `.local/` 中的数据库及所需项目产物。CLI 登录和 API key 分别在新机器配置。

## 运行

1. 在操作台选择「提交设计」，导入项目的设计文档或粘贴内容。首次可选择「开始示例」，也可导入随仓库提供的[演练设计](examples/report-handoff.md)，保留固定响应模式。根目录 [design.md](design.md) 是工厂自身的架构文档。
2. 查看由 Controller 启动的 Planner、生成的计划和任务图。打开工单看结果、验证记录和返工原因。可下载版本化 Markdown。
3. 演练会退回一次缺来源的报告，再验收补过来源的版本。所有任务通过后进入待人工 Audit，可在「记录终验」记录验收。提交新版设计会停止旧版继续派工。恢复时会重新排队已中断的报告任务。

## 模型连接

- **Codex CLI** 使用本机官方 `codex exec`。订阅用户可通过 `codex login` 使用 ChatGPT 登录，在「模型连接」检查登录状态、设置模型 ID 并启用。默认从 PATH 查找 CLI，必要时通过 `FACTORY_CODEX_EXECUTABLE` 指定原生可执行文件的绝对路径。Planner 默认中推理，Critic 默认低推理。
- **DeepSeek 与 SiliconFlow** 的 key 可在「模型连接」输入，也可在启动时通过 DEEPSEEK_API_KEY 或 SILICONFLOW_API_KEY 注入。UI 配置只留在服务进程内存，不回传已存 key。进程重启后重新配置，点击恢复即可。
- **本机模型** 替换模型 ID 和 127.0.0.1 上的 OpenAI 兼容 Chat Completions 端点，部署后再启用。初始选项为 Ollama 的 qwen3.5:4b。
- 实呼模式按 Planner、Actor、Critic 分别选择连接，显式限制调用总次数。只有提交实呼设计或恢复实呼任务才消耗模型用量。云端适配器收到设计、工单和相关证据文本。设置页的登录检查不发推理请求。

当前执行器只做报告任务。候选代码分支、外部 CI 和自动部署是后续的独立交付适配器。模型调用量记录见各次尝试。订阅窗口余额目前通过 Codex 的 Usage 页面查看。
