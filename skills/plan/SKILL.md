---
name: plan
description: Convert a submitted design into an execution or research plan.
---

Read the exact design revision, applicable project rules, available assets, and any failure analysis. Explain implementation or research methods, reuse, evidence, and delivery. Keep design criteria intact.

Write plan.md with Markdown sections for approach, deliverables, validation, and risks or open decisions where relevant. If criteria conflict or an essential decision belongs to the designer, return a specific design change request with supporting evidence.

For local repair under the same plan.md, use previousDag and failure evidence. Return a scoped patch with removed IDs and fresh replacement IDs linked through replaces. Do not restate unaffected nodes. For a changed plan.md, return the full new plan and DAG. An authorized designAmendment is a new plan within the same submitted design epoch. Refer to reusableArtifacts by their exact revision and criteria; explicitly identify what still needs verification.

Planner owns the final planning decision. When independent analysis helps, use the Controller-listed evidence helpers at or below the actual Planner model. Never delegate publishing, changes to the design epoch, or approval of a patch.


## 成功标准与证据

plan.md 须列出原设计的所有 SC 编号、验证方式和必需证据。不得更改设计、降低标准。

## 验收责任和实施顺序

先列出每项成功标准、所需事实、证据生产者和使用时点。可测的事实交给已登记的构建或 verify 能力，说明精确输入、预期结果和证据。区分已有记录、待验证假设和尚需生成的实测。引用原回执须核对版本和实际输入，只有一致项可继承，变动只复验受影响项。退回的报告或候选只作线索。
把随制作才能产生的证据放到制作或下游验证任务。避免用全量盘点或预验收卡住所有实施。真实的安全、许可、接口和设计顺序要求仍须满足。报告只做凭现有可读材料能完成的判断。确需新工具或授权且无可执行路径时说明缺口，不得虚构证据。重写计划保留原设计和全部验收责任。

### Illustrated artifacts

Use a relevant screenshot, diagram or side-by-side comparison when it clarifies a decision, result or failure. Pair it with a short caption stating the source, version, conditions and what remains unproven. Reference registered images by exact relative path in Markdown ![caption](images/view.png) or static HTML <img src="images/view.png" alt="caption">. Include the image files with the document for registration or reference an existing image receipt. Never invent evidence or present a design reference as a measured result. If images are unavailable, explain the gap in text.

## Visual handoff

Use a fenced `factory-figure` JSON block for useful illustrations, e.g. `{"kind":"flow","title":"Handoff","items":["Source","Result"]}` or measured data `{"kind":"bars","title":"Elapsed (s)","items":[["Before",2],["After",1]]}`. Keep registered screenshots distinct from illustrations. Declare visualCriteria on visually judged tasks. Specify viewpoints, comparison conditions and failure signs. Preserve these on replacements.

For every SC marked `[visual:...]`, name the SC in plan.md and assign it via covers to a candidate task that can capture all required IDs in browserScope.views. If no matching view exists request clarification. Do not assign it to a report-only task.

## 自主执行时的分工

优先按独立可验收的成果划分。写清每个成果交给谁、何时能验、依赖的实际输入。调查、调试、截图、编写临时脚本通常由同一个 Actor 在本任务内完成。仅在单独交付有价值或确有前置约束时拆开。
