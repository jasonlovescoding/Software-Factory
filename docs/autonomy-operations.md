# 从空目录到待终验

## 自主工作台

- `node scripts/factory.mjs` 启动本地工作台。`node scripts/factory.mjs init DIR MANIFEST` 创建并登记新运行。已存在的自主运行用 `node scripts/factory.mjs register DIR` 登记，只读查看。列表保存在 FACTORY_HOME 指向的目录，默认 .local/autonomy。
- 确认项目和模型预算后可用 `node scripts/factory.mjs register DIR --codex` 允许从该工作台启动标准执行和暂停后续派发。重新只读登记即可撤回该入口的启动权。在途执行不会中断。需要额外依赖注入的项目仍由项目启动器派发，仅做只读登记。
- 点击实例名称查看执行和评审证据。刷新报告获取最新状态。大运行可用 `node scripts/factory.mjs report DIR NEW_HTML --linked` 生成引用原图的本地报告。恢复和签署仍走命令行。原服务及历史运行继续用 `node src/server.mjs`，不自动改写历史。

先读 [设计与实测](autonomy.md)。本页命令在软件工厂仓库根目录运行，使用 PowerShell。运行目录指向仓库外的全新路径。没有任何步骤要求启动正式服务。

## 01　本机准备

使用 Node.js 24、Git、支持 Codex exec 的本机 CLI 和已登录的账号。视觉任务还需带沙箱的 Chrome 与 Playwright。已在 Windows 实测。优先使用已有受信工具，避免在项目内读取陌生的可执行文件。项目资料会进入所选模型上下文，请只提供已授权的信息。

```powershell
node --version
git --version
codex login status
$chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$pw = 'C:/tools/browser/node_modules/playwright-core'
$lab = Join-Path $HOME ('factory-demo-' + [guid]::NewGuid())
$run = Join-Path $lab 'flight'
```

把浏览器与 Playwright 路径改为本机实际安装路径。真实浏览器测试使用下列环境变量。无凭据的固定响应测试不会调用真实模型。若缺少环境变量，部分真实浏览器与 Windows 沙箱用例会跳过。

```powershell
$env:FACTORY_TEST_CHROME = $chrome
$env:FACTORY_TEST_PLAYWRIGHT = $pw
$env:FACTORY_TEST_MXC = (Get-Command codex.exe).Source
node --test --test-concurrency=6
```

## 02　第一次演练

下列命令创建一个小型离线项目、固定 Git 提交和清单。只准备输入，不发模型请求。

```powershell
node examples/autonomy/setup.mjs $lab $chrome $pw gpt-6.3-astra medium
$manifest = Join-Path $lab 'manifest.json'
Get-Content -LiteralPath $manifest -Raw
```

默认按已给出的两项成果直接派 Actor。若要复现包含 Planner 和 Conductor 的试飞，在初始化前运行下段。模型名必须是本机账号可用的模型。

```powershell
$spec = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -AsHashtable
$spec.roles.actor.seconds = 1200
$spec.roles.planner = $spec.roles.actor.Clone()
$spec.roles.planner.seconds = 1800
$spec.roles.conductor = $spec.roles.critic.Clone()
$spec | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $manifest -Encoding utf8
```

以上使用 PowerShell 7。也可在 JSON 中手工增加 planner 与 conductor，结构与 actor 相同。检查目标、基线、预算以及设备承受的并发量。初始化后从数据库读取冻结快照，修改原 JSON 不会改变已开运行。总时间从初始化起计算，包含人工等待。

```powershell
node scripts/autonomy.mjs init $run $manifest
node scripts/autonomy.mjs status $run
```

**只有确认愿意使用所选模型额度后再派工。** 保持该调度进程运行。它会在待终验、暂停或没有可继续的工作时退出。正常退出码 0，仍有阻塞或暂停时为 2，参数或程序错误为 1。

```powershell
node scripts/autonomy.mjs run $run --codex
```

## 03　查看进度与证据

在另一终端使用相同的运行目录。状态命令读 SQLite。报告文件自带图片，无需本机服务器。报告输出路径必须是新文件。每次刷新工作台版报告会重读当前记录。

```powershell
node scripts/autonomy.mjs status $run
node scripts/autonomy.mjs report $run (Join-Path $lab 'report.html')
```

可选的工作台入口只在为**隔离实例**指定以下环境变量时出现。请选本机空闲端口，使用全新数据库。进入首页的「自主执行」，点击任务和时间轴查看明细。网页无法批准运行，也不能借 URL 指定另一个磁盘目录。已有工作台的「模型与调度」不会改动本运行。

```powershell
$env:FACTORY_AUTONOMY_DIR = $run
$env:FACTORY_DB = Join-Path $lab 'workbench.sqlite'
$env:FACTORY_PORT = '4191'
node src/server.mjs
```

| 运行目录下的位置 | 用途 |
|---|---|
| documents/design.md | 设计原文 |
| documents/plan.md 与 orchestration.md | 计划、任务图和交接依据 |
| documents/task-编号.md | 每项成果的目标、条件与范围 |
| documents/audit.md | 全部通过后生成，包含精确提交、逐项依据与图片 |
| attempts/尝试编号 | 请求、回答、CLI 事件和本次浏览器回执 |
| preview、probe、regression | 分别是自主探索、预置检查、整合后复跑 |
| repo.git | 无远端的本机私库，保存基线、退回候选与整合提交 |
| autonomy.sqlite | 配置、当前状态、派工和回执日志 |
| work | 一次性工作副本，不能作为最终交付依据 |

## 04　暂停、中断与恢复

```powershell
node scripts/autonomy.mjs pause $run
node scripts/autonomy.mjs status $run
```

暂停允许已派出的工作自然结束，调度器在下一次安排任务前读取暂停标志。需要中断在途操作时，在运行窗口使用 Ctrl+C。新一轮显式 run 会继续未开始的工作，已登记的异常不会自动重发。

| 现象 | 如何判断 | 安全的下一步 |
|---|---|---|
| Critic 无结果 | 找到对应尝试的 stderr、events 和原候选 SHA | 检查原请求是否仍在执行，解决环境问题后只复评 |
| Actor 越界或没交新内容 | 看失败路径与范围 | 指明可用范围后重新派该任务，不能修改旧运行授权 |
| 拍图失败 | 看 result.json 的错误、页面异常和拒绝计数 | 修复本机依赖，保留原提交与原回执 |
| 评审结论不符合格式 | 对照逐项意见和 SHA | 明确恢复原评审，不重做交付 |
| 真正未达标 | 独立评审明确拒绝，或预置断言为假 | 有返工额度时自动从退回提交继续 |
| 额度耗尽、冲突、上游回归失败 | 记录明确问题并阻止进入 Audit | 生成新方案并重新授权，保留旧目录，不能硬签 |
| 没有新派工 | 核对并发名额、剩余预留、暂停和未通过的依赖 | 按对应原因处理，不要同时启动两个调度进程 |

恢复前检查最新失败尝试的完整 UUID、影响范围和原因。在途回执未知时先排除仍有孤立 CLI 在执行。编号必须是该节点最新的一次阻塞，旧编号不可重复使用。恢复会继续该运行中所有可派出的工作。

```powershell
node scripts/autonomy.mjs recover $run $attemptId '已核对缺失回执，原请求已结束，允许复评原提交' --codex
```

## 05　核验、导出和签署

核验会检查 Git 对象、父链、实际写入范围、计划、交付、独立评审、浏览器记录、图片摘要和文档一致性。真实运行的记录只放本机。复制时先让调度退出，完整保存 SQLite、私库、documents、attempts，再对副本运行 verify。报告 HTML 适合阅读，不能用于恢复。

```powershell
node scripts/autonomy.mjs verify $run
node scripts/autonomy.mjs export $run (Join-Path $lab 'play')
```

导出到空目录。检查实际文件和报告后，只有主创作出同意决定才使用下列命令。将变量替换为核验得到的完整 SHA 和真实意见。它只记录该版本的接受决定，不触发合入。

```powershell
node scripts/autonomy.mjs audit $run $sha $decision
```

实验版信任操作者的本机账号，不能验证键盘前的人。不要把签署命令、外部档案或原运行目录开放给 Agent。需要正式 Designer 授权时仍用原工厂的受信入口。

## 06　换成自己的项目

从演练生成的 JSON 出发。清单禁止未知字段。项目源码只取指定本机 Git 提交，未提交文件和历史不会带入。检查整个提交无秘密、无子模块和链接，备好可运行的静态入口。不要把原项目的依赖目录或凭据一起塞入提交。

| 配置项 | 具体含义 |
|---|---|
| version、name、design | 目前格式为 1。名称与完整设计正文，design 不是文件路径 |
| source、sha | 受信本机仓库的绝对根目录与固定的完整 Git 提交号 |
| roles.actor、critic | 每个角色写明 model、effort、seconds、tokens、rounds |
| roles.planner、conductor | 成对提供才发起独立规划和编排，省略则按输入图执行 |
| limits | seconds、tokens、concurrency、redos，分别为总秒数、原始 Token 数、并发名额与每项质量返工上限 |
| tasks | 每个成果写 id、title、goal、criteria、deps、allow、visual，按需加 probe |
| integration | 多任务必填。包含整合 criteria、visual 及可选 probe |
| browser | 视觉任务及浏览器检查必填。用受信本机 Chrome 与 Playwright 绝对路径 |

id 由小写英文字母开头，可含数字和连字符。deps 是直接前置任务编号。allow 用精确相对路径或以 / 结尾的目录，禁止通配符和父路径。用最小的完整模块范围，让 Actor 可在范围内自行新增辅助文件。criteria 逐条写可验证的结果。visual 为 true 时，预置检查必须包含实拍。动作请读 [浏览器手册](autonomy-browser.md)。

秒数、轮次和 Token 的 0 表示该项不限制，返工 0 表示不允许质量返工，并发必须大于 0。整次角色执行共享截止时间，浏览器重放还有现有执行器自己的保护。Token 直接填个数。总额有限时，派工先按单次上限预留，无单次上限则占用全部剩余额度。余量不足时先等在途结算。未获得计量回执的已发请求保留预留。CLI 通常只在一次主对话结束时上报累计用量，工具往返不逐个算轮次。实际消耗可能越过预留，Controller 可停止继续派工，无法事先硬截每个 Token。

## 07　边界与成本

- 只支持本机 Codex CLI 真实派工。示例使用订阅登录，没有独立现金费用控制。连接其他计费服务前先补共享预留和计量。
- 每次执行使用新会话和完整文件副本。大仓库会占用磁盘。默认不开递归委派，优先验证任务间独立并行。
- 运行目录必须位于源码仓库之外。源码需事先清密。workspace-write 控制写入，不能承诺隔绝宿主的一切读取。只使用受信的项目与主机，禁止把它当成多租户沙箱。
- 实拍是固定离线 Chrome 环境。涉及构建依赖、外部服务、跨域登录、游戏高负载或人工审美时，必须为对应项目单独验证。
