# 接手自主执行框架

## 自主工作台

- `node scripts/factory.mjs` 启动本地工作台。`node scripts/factory.mjs init DIR MANIFEST` 创建并登记新运行。已存在的自主运行用 `node scripts/factory.mjs register DIR` 登记，只读查看。列表保存在 FACTORY_HOME 指向的目录，默认 .local/autonomy。
- 确认项目和模型预算后可用 `node scripts/factory.mjs register DIR --codex` 允许从该工作台启动标准执行和暂停后续派发。重新只读登记即可撤回该入口的启动权。在途执行不会中断。需要额外依赖注入的项目仍由项目启动器派发，仅做只读登记。
- 点击实例名称查看执行和评审证据。刷新报告获取最新状态。大运行可用 `node scripts/factory.mjs report DIR NEW_HTML --linked` 生成引用原图的本地报告。恢复和签署仍走命令行。原服务及历史运行继续用 `node src/server.mjs`，不自动改写历史。

**先读 [设计](docs/autonomy.md)、[操作](docs/autonomy-operations.md)、[离线浏览器](docs/autonomy-browser.md)。** 本地分支 codex/factory-autonomy-1217 从 cc16187 创建。原工厂、历史试飞工作树和运行没有迁移。此文档本身不授予付费派工、重启、终验、合入或推送权限。

## 接手前十五分钟

1. 检查主仓和实际工作树的 AGENTS 约定、Git 分支及未提交改动。将另一个工作树的试飞功能视为独立版本，不整目录覆盖。保留当前主仓的旧能力。
2. 用 Node 24 跑固定响应测试。设置真实 Chrome、Playwright 和 Windows MXC 路径后再跑全套，区分跳过和通过。查看 test/autonomy-controller.test.mjs 中的真进程中断及 test/autonomy-browser.test.mjs 中的相邻模块破坏案例。
3. 若收到完整试飞目录，先运行 node scripts/autonomy.mjs verify 目录。只读已有报告即可，不必重派模型。拿到的若只是源码包，按手册建一个全新的演练目录，先检查配置。
4. 重点看一次真实 Actor 和 Critic 的 request.md、answer.md、probe/result.json 与最终文档。注意旧版首轮实验没有最终回归字段，禁止追补或冒充新版通过。

## 下一轮建议

优先验证相同目标下，工厂给独立 Actor 带来的损耗。冻结同一城市场景源码、成功标准、镜位、工具、模型和时间。先确认依赖与静态入口可在新副本运行，再比较独立执行和本版执行。不要把上一轮获胜代码带给对照组。比较盲评画面、首次出现可用成果的时间、精确用量、需要人工解困的次数、旧能力回退。缺少授权素材或构建条件时报告缺口。

通过后再接入正式工厂的单一身份、版本和预算来源。复用已有运行控制、授权和工作台，新增适配器把批准的设计、规划成果、任务范围和可继承的浏览器配置冻结成执行清单。将本版回执原样挂回正式任务，禁止跨版本猜测。旧任务选择旧执行器，升级前后分别复走候选、历史、断点、反馈和终验。没有生产迁移授权不切流。

继续推进时按收益排序。

- 允许 Planner 基于授权的成果清单提出完整任务拆分，Conductor 检验覆盖和可执行性。保留固定图路径用于对照，不能让计划扩大权限。
- 优先解决构建依赖复用、跨任务冲突工序、版本延续、证据归档和工作副本回收。目前冲突和整合失败会保留现场等待新方案。
- 接入多供应商前，先实现统一的时间、Token、费用和在途占位账。仅在真实任务支持时开放角色内委派，继承父权限、总预算和深度 2 的上限。独立 Actor 不得因缺少子代理而失去基本工具。
- 执行数据与来源凭据只留本机。CLI 不提供逐次工具往返的可靠计费，不把一次会话冒充一次模型请求。需支持更强隔离时先验证容器或独立主机，再考虑不受信项目。

## 代码入口

| 路径 | 职责 |
|---|---|
| [命令行](scripts/autonomy.mjs)、[演练](examples/autonomy/setup.mjs) | 显式创建、执行、复评、检查和导出 |
| [输入契约](src/autonomy/contract.mjs)、[角色提示](src/autonomy/prompts.mjs) | 冻结标准，校验任务图和评审 |
| [Controller](src/autonomy/controller.mjs)、[存储](src/autonomy/store.mjs) | 并发、预留、角色转换、租约、日志、文档 |
| [执行](src/autonomy/execution.mjs)、[CLI](src/autonomy/agent.mjs) | 一次角色执行、工具、取消与用量 |
| [快照](src/autonomy/snapshot.mjs)、[浏览器](src/autonomy/browser.mjs) | 真实源文件与隔离页面，禁止宿主运行候选 Node |
| [独立核验](src/autonomy/verify.mjs)、[报告](src/autonomy/report.mjs) | 离线一致性检查与只读工作台投影 |

**交接时的证据层级**　河港小样的固定编排和模型编排均已到待终验。多人试飞最终提交 4fee16154a24822300701c76f558c1086c8c4d62。实际只签了测试夹具，未签真实试飞。历史城市画面只做了同镜复播。没有证明三城完整交付、自动修复所有阻塞或多机调度。
