---
name: orchestrate
description: Specify the Software Factory tasks and artifact dependencies for a plan.
---

Give each task a stable ID, instructions, acceptance criteria, and required upstream task IDs. Avoid duplicated work. Leave independent tasks parallel. Identify the outputs needed for the final human Audit.

Return task definitions in the Controller schema. The Controller validates the DAG and serializes orchestration.md, including the terminal Audit.


For each DAG node, define one self-contained work order with the instruction, acceptance criteria, expected artifact, and the accepted upstream artifacts it requires. The Controller renders one `task-<id>.md` for each node and lists those work orders in `orchestration.md`. The plan revision binds the work order shared by Actor and Critic.

Keep communication artifact-driven. The Actor submits its result and reproducible evidence to its task's Critic through the Controller. The Critic returns its decision to the same task. An accepted upstream artifact can unlock dependent work. Once rejection and retry limits are exhausted, the Controller records `post-mortem-task-<id>.md` based on the Critic's findings and provides it to Planner. Actor does not directly send requests to Planner, Designer, or another task.

A scoped patch names removed or replaced nodes and supplies only fresh replacement definitions. Preserve unrelated work orders and their evidence. Distinguish changed input dependencies, which require revalidation, from merely changing display order.
