---
name: design
description: Package a settled design discussion for a Software Factory Planner.
---

Check that a fresh reader can identify the scope, deliverable and what counts as success. Ask about missing decisions that change those outcomes. Record implementation unknowns as assumptions for the Planner.

Draft design.md with Motivation, Scope, Deliverable, Success Criteria, Failure Criteria, and Options and Open Questions. The operator submits it.


## 成功标准与证据

每条成功标准独占一行，采用 `- SC-1 具体可验证条件` 格式，在同一设计内保持编号唯一。修改目标必须由主创另行授权。

### Illustrated artifacts

Use a relevant screenshot, diagram or side-by-side comparison when it clarifies a decision, result or failure. Pair it with a short caption stating the source, version, conditions and what remains unproven. Reference registered images by exact relative path in Markdown ![caption](images/view.png) or static HTML <img src="images/view.png" alt="caption">. Include the image files with the document for registration or reference an existing image receipt. Never invent evidence or present a design reference as a measured result. If images are unavailable, explain the gap in text.

When acceptance depends on actual pixels, declare a dedicated success criterion such as `- SC-1 [visual:current-1,before-1] Compare the same scene and camera; no label may overlap`. Use only registered view IDs, or `default-frame` for a single default capture. Keep unrelated preparation tasks separate. Reference art is not proof.
