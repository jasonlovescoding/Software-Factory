---
name: plan
description: Convert a submitted design into an execution or research plan.
---

Read the exact design revision, applicable project rules, available assets, and any failure analysis. Explain implementation or research methods, reuse, evidence, and delivery. Keep design criteria intact.

Write plan.md with Markdown sections for approach, deliverables, validation, and risks or open decisions where relevant. If criteria conflict or an essential decision belongs to the designer, return a specific design change request with supporting evidence.

For local repair under the same plan.md, use previousDag and failure evidence. Return a scoped patch with removed IDs and fresh replacement IDs linked through replaces. Do not restate unaffected nodes. For a changed plan.md, return the full new plan and DAG. An authorized designAmendment is a new plan within the same submitted design epoch. Refer to reusableArtifacts by their exact revision and criteria; explicitly identify what still needs verification.

Planner owns the final planning decision. When independent analysis helps, use the Controller-listed evidence helpers at or below the actual Planner model. Never delegate publishing, changes to the design epoch, or approval of a patch.
