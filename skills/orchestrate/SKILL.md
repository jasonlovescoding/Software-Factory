---
name: orchestrate
description: Specify the Software Factory tasks and artifact dependencies for a plan.
---

Give each task a stable ID, instructions, acceptance criteria, and required upstream task IDs. Avoid duplicated work. Leave independent tasks parallel. Identify the outputs needed for the final human Audit.

Return task definitions in the Controller schema. The Controller validates the DAG and serializes orchestration.md, including the terminal Audit.


For each DAG node, define one self-contained work order with the instruction, acceptance criteria, expected artifact, and the accepted upstream artifacts it requires. The Controller renders one `task-<id>.md` for each node and lists those work orders in `orchestration.md`. The plan revision binds the work order shared by Actor and Critic.

Keep communication artifact-driven. The Actor submits its result and reproducible evidence to its task's Critic through the Controller. The Critic returns its decision to the same task. An accepted upstream artifact can unlock dependent work. Once rejection and retry limits are exhausted, the Controller records `post-mortem-task-<id>.md` based on the Critic's findings and provides it to Planner. Actor does not directly send requests to Planner, Designer, or another task.

A scoped patch names removed or replaced nodes and supplies only fresh replacement definitions. Preserve unrelated work orders and their evidence. Distinguish changed input dependencies, which require revalidation, from merely changing display order.


## 成功标准与证据

任务用 covers 数组映射原设计 SC 编号，proof 写清验收产物。每个 SC 至少覆盖一次。逐项声明 missingInputs，局部重排也须保留覆盖，plan.md 原文不变。

## 依赖与可执行性

逐条反问去掉这条边会缺少什么具体产物或设计规定的前提。仅为方便、共享背景或最终验收所需的检查不作为前置。按当前执行器分配可写路径和可读输入。报告不得承担写入、运行、截图或自行打开未提供的文件。能并行的工作不互锁。每次重排保留原验收条款，列明由哪些节点接手、如何取得原始证据，缺失资料不可写成已读。把机械核验放在产物形成之后，独立 Critic 据实验收。

### Illustrated artifacts

Use a relevant screenshot, diagram or side-by-side comparison when it clarifies a decision, result or failure. Pair it with a short caption stating the source, version, conditions and what remains unproven. Reference registered images by exact relative path in Markdown ![caption](images/view.png) or static HTML <img src="images/view.png" alt="caption">. Include the image files with the document for registration or reference an existing image receipt. Never invent evidence or present a design reference as a measured result. If images are unavailable, explain the gap in text.

## Visual handoff

Use a fenced `factory-figure` JSON block for useful illustrations, e.g. `{"kind":"flow","title":"Handoff","items":["Source","Result"]}` or measured data `{"kind":"bars","title":"Elapsed (s)","items":[["Before",2],["After",1]]}`. Keep registered screenshots distinct from illustrations. Declare visualCriteria on visually judged tasks. Specify viewpoints, comparison conditions and failure signs. Preserve these on replacements.

Preserve each `[visual:...]` success criterion via covers on a candidate task with the required registered views, including replacements. Keep report-only prerequisites separate. Never substitute a diagram for a capture.

## 自主执行时的分工

只为真实输入、写入冲突或强制先后关系添加依赖。保留每项成功标准和不可变条件。能基于同一冻结版本独立制作的成果允许并行，汇合后重验上游能力。
