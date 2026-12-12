---
name: orchestrate
description: Specify the Software Factory tasks and artifact dependencies for a plan.
---

Give each task a stable ID, instructions, acceptance criteria, and required upstream task IDs. Avoid duplicated work. Leave independent tasks parallel. Identify the outputs needed for the final human Audit.

Return task definitions in the Controller schema. The Controller validates the DAG and serializes orchestration.md, including the terminal Audit.
