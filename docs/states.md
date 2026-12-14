[设计手册](../design.md) / 状态与恢复

# 同一个现场，四个问题

工作台回答整个功能能否推进。DAG 回答任务到了哪一段。尝试记录回答一次请求发生了什么。待办回答还有谁需要介入。把这四件事压成一个状态，会把“等待评审”误读成“正在调用模型”。

## 1　整个功能还能前进吗

```mermaid
flowchart TD
  S{"终验通过或已完成？"} -->|是| F["finished"]
  S -->|否| G{"全局保护已触发？"}
  G -->|是| B["fully blocked"]
  G -->|否| H{"暂停或整条运行等待决定？"}
  H -->|是| A{"仍有在途工作？"}
  H -->|否| T{"局部受阻？"}
  T -->|否| R["running"]
  T -->|是| P{"另有可派任务、在途工作或可重排？"}
  A -->|是| L["partially blocked"]
  A -->|否| B
  P -->|是| L
  P -->|否| B
```

图示为主要分支。精确优先级见 [featureStatus](../src/task-artifacts.mjs)。人工暂停允许在途工作收尾。自动局部重排尚可进行时，工厂可继续运行。返工耗尽、也无法再编排且没有在途工作时，整条运行会受阻。终验已通过的功能即使合入另有待办也可显示 finished，查发布结果要看合入回执。

**例**　导出和导入互不依赖，汇总依赖两者。导出受阻，导入还能执行，属于部分阻塞。导入结束后只剩汇总在等导出，转为完全阻塞。两次统计都可能只有一个阻塞任务。Planner 在第一张图之前就要求补设计时，阻塞任务数甚至可以是零。

## 2　任务交到谁手里了

```mermaid
stateDiagram-v2
  [*] --> ready
  ready --> acting: 依赖满足且派出 Actor
  acting --> submitted: 登记交付
  submitted --> reviewing: 派出 Critic
  reviewing --> accepted: 评审通过
  reviewing --> ready: 有效退回且允许返工
  reviewing --> failed: 质量返工耗尽
  acting --> build_wait: 构建环境故障
  acting --> transport_wait: 请求故障
  reviewing --> transport_wait: 请求故障
  build_wait --> ready: 恢复执行
  transport_wait --> ready: 恢复 Actor
  transport_wait --> submitted: 恢复原交付评审
  accepted --> [*]
```

图中是典型持久化路径。恢复的目标取决于故障发生在哪一步。失败任务可被下一版编排替换，旧版仍保留原结论。阻塞也可以单独记录在运行上，不必改写每个任务的内部字段。

| DAG 显示 | 从记录中读到的事实 |
|---|---|
| pending | 还没有实际派出的角色尝试，可能正在等依赖 |
| actor running / critic running | 最近派出的角色阶段。看详情区分在途、已交付、已退回或等待重排 |
| retrying | 有基础设施重试标记或处于传输、构建等待，且没有优先显示的介入事项 |
| blocked | 需要介入，或 Critic 回执未知。先读相应待办 |
| approved | 已登记通过。整体验收另算 |

只有尝试的状态为 `running` 且角色与 `acting` 或 `reviewing` 匹配，才能据此说请求正在执行。刷新页面不会把一次历史断流变成新的派工。

## 3　重启后能否重发

```sequenceDiagram
  participant C as Controller
  participant DB as 持久记录
  participant K as Critic
  C->>DB: 绑定授权、原交付、候选版本及尝试
  C->>K: 发出评审
  Note over C,K: 服务重启，尚未保存有效回执
  C->>DB: 标记 receipt-unknown，建立待办
  Note over C,DB: 等待明确复评决定
  C->>DB: 校验原任务、尝试、候选仍匹配
  C->>K: 对同一份交付复评
  K-->>C: 返回独立结论
  C->>DB: 保存回执，再推进任务
```

请求可能已经计费。缺回执不能推导出“没有执行”，也不能算作质量退回。普通恢复不能替代明确复评。旧请求迟到时须重新核对当前记录。详见 [Controller](../src/controller.mjs)。

## 4　为什么回复后还在待办里

[待办核对逻辑](../src/interventions.mjs)按运行、计划、任务和触发依据识别事项。可把过程读成下列几步，部分步骤可以跳过。

| 观察点 | 能证明什么 | 还差什么 |
|---|---|---|
| 已生成事项 | 确实有阻塞依据 | 送达对应会话 |
| 已送达或已回复 | 通知链路有回执 | 有效决定或修复 |
| 调查中、请求维护、等待复核 | 已有处理方向 | 实际取证、部署或复评结果 |
| 已采取动作 | 有可查询的处置记录 | 核对原阻塞条件是否消失 |

Controller 根据当前事实重新计算活动事项。日志保留过去发生的事。已通过任务的抽查提醒不影响依赖放行。内部事件可提前触发调度，周期核对补漏，单纯经过一段时间不构成质量失败。
