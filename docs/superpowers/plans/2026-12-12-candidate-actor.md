# Candidate Actor execution plan

- Write a Git fixture test for one approved source file. A fixed Planner queues an Actor and an independently dispatched Critic. The Critic rejects the first real candidate, the Actor reads the latest checkout and returns a corrected edit, and the second candidate enters Audit.
- Verify that report-only output, undeclared paths and failed operator-defined checks never create candidate commits.
- Add a per-instance executor with a dedicated Git checkout, path allowlist and built-in checks. Restrict Actor output to full file replacements and validate them as data. Verify the recorded commit and review its controlled diff.
- Wire explicit startup configuration, preserve the manual candidate route and the existing report route, then run the full suite.
