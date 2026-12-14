# 工作台会话

在工作台点击 Designer 名称进入运行，在「任务进展」「会话」「版本文档」「用量统计」之间切换。选择任务后，服务从当前计划读取任务要求、验收标准、报告和反馈。普通聊天可以讨论这些资料。Controller 只接受托管 Designer 在独立决策轮次返回的受限决定。新建讨论没有任务绑定，也不继承 Designer 的权限。

## 本地演练

在仓库根目录用 Node.js 24 执行 `node scripts/hosted-designer.mjs 4192`。需要已登录的 Codex CLI。首次启动会消耗一次真实模型回复的额度。演练的 Planner、Actor、Critic 使用固定响应，借用点公告缺少当周场地确认，触发 Controller 向真实 Designer 发送阻塞消息。关闭浏览器不影响收件。

本次隔离实例在阻塞后重启时登记一份固定的当周确认记录，Designer 可决定补证重派或继续调查。独立 Critic 逐项核对样例记录，最终 Audit 仍由主创裁决。重启同一命令会复用 `.local/hosted-4192` 下的运行和会话。先在 Designer 和讨论里分别约定不同代号，重启后只询问各自的代号。确认没有第二条相同通知。用 `node --test test/session-manager.test.mjs test/session-routes.test.mjs` 检查消息去重、来源、绑定和回执丢失恢复。

## 现有运行切换

- 切换前停下旧会话的主动操作，确认没有在途派工或有效代班，备份数据库和启动配置。仅用于本机直连工作台，选定一个有且仅有一个当前运行的 Designer。
- 设置 `FACTORY_SESSION_DIRECTORY` 为该实例独占的数据目录，`FACTORY_DESIGNER_NOTIFICATION_THREAD` 为原绑定 ID，`FACTORY_DESIGNER_APP_SERVER_MODEL` 为可用模型。可用 `FACTORY_CODEX_EXECUTABLE` 指定本机 CLI。不要同时配置外部 HTTP 桥接。保持原数据库、项目配置和工作树。
- 旧 Desktop 线程仍保存原历史和身份。工作台以独立 Codex 线程承接运行，原 ID 作为入口别名。已送达但未解决的事项只接续一次，带入当前设计、任务报告和已登记决策。聊天记录不复制旧 Desktop 全部对话。切换前确认旧通道没有送达状态未知的通知，避免对旧消息重复派发。
- 运行中的工厂通过 Controller 事件触发消息。一个会话串行，多会话独立。工作台展示的是本机已登记的消息，发送和回执按消息 ID 关联。收到回复不能解除阻塞。既有执行、验收、合入权限检查继续独立生效。
- 服务重启时按原线程恢复，已完成的模型回合按消息标识和轮次核对。未确认的已发请求留作待核对，不盲目重发。只有从未提交过消息的空会话可重新分配底层线程，工作台地址保持不变。
- 本机数据包含讨论和项目材料，应与运行数据库一起保护。不要提交这些文件。

## 受阻任务的常驻处置

阻塞通知、Designer 回复、Controller 记账和独立验收分开记录。聊天中的建议不能当执行凭据。自动处置需要当前绑定的托管 Designer、同一运行和计划、派工版本、候选、任务、阻塞事项及失败尝试。一个事项的同一组证据最多触发一次决策。过期或不确定的回执不能自动重发。

- 受阻任务可选择继续调查或上报主创，这两项通过 disposition 登记，保留阻塞。
- 补证由受信项目侧通过 FACTORY_STANDING_PACKET 指定本机 JSON 文件，启动时读取。字段为 id、planRev、dispatchRev、candidateHead、taskId、attemptId、interventionId、items。每份资料包含 name、source、text 和原文 UTF-8 的 sha256。工厂核对绑定、摘要及重复项。摘要只证明内容一致，来源和验收适用性仍由评审判断。
- 对于手动登记的 items，Designer 只能选择是否用整包材料执行 execute，无法替换资料、改写角色或指定任意函数。已提交报告的确认失败可补证重派。报告型 Actor 返回非法 JSON 时，当前任务只允许一次绑定新证据的 Markdown 格式恢复。需要完整结束、独立起止标记和非空正文。代码交付和 Critic 评审仍要求结构化输出。
- 暂停、更换设计、调整上限、终验、合入均不能通过这条自动决策通道执行。

### 自动调查

在 FACTORY_STANDING_PACKET 文件中可另设 library，指定 id（运行）、taskId、candidateHead（完整 SHA）、repository（本地 Git 仓库）和 files（可交给模型的文本文件路径数组）。启动时只读指定提交中的原文，不读取工作区改动。登记前确认所选文件可发给 Designer、Actor 和 Critic。

当对应任务出现 verification 阻塞且 Designer 登记 investigate 后，Controller 排除已经提交过的内容，再向绑定会话发起调查。Designer 可以选择有帮助的文件编号并写明用途，或说明材料不足并升级。Controller 复核具体阻塞、版本与回执后才能重派。无可用资料时仍保持阻塞。调查不能生成缺失的实测结果或替代独立评审。
