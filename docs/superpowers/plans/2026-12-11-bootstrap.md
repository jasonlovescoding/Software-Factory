# Software Factory bootstrap

- Validate versioned planning artifacts and persist Controller state in SQLite. Test one rejected result, a process interruption, a resumed attempt and an explicit Audit.
- Run fixed and real adapters through the same Controller interface. Bound real calls and capture structured results. Add a local settings endpoint with write-only, process-memory keys.
- Serve a local UI for design intake, plan revisions, DAG, evidence and Audit. Exercise the HTTP workflow and browser, then use the existing read-only instance evidence for a bounded real run.
