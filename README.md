# jive-agentic-workflow-skill-refinement

The BPMN port of skill-sync's skill refinement workflow. A feedback item passes through Calibrate, Classify,
Draft, Choose, A/B, Judge and Install. The retry workflow revisits parked items every five minutes when their inputs
change or an outside service can be retried. The diagrams in `workflows/` bind to the step exports in `src/index.ts`.

`bun run compile` checks the diagrams against the code and writes `src/generated/`. An organization imports
`jive-agentic-workflow-skill-refinement/workflows` and installs a workflow-platform component per workflow. This package's
pipeline publishes a library; the organization's pipeline deploys its workflows into its existing Convex deployment.

Steps execute on the worker's machine. `RefinementMachine`, `FileStore`, Jev and the writer services supply that
machine's skills, configuration and model calls. The organization stores task state and file references; model
credentials stay on the machine. The agent budget starts at zero during migration.

Install checks the skill and destination paths, edit size, rule deletion authorization, draft and judgment hashes,
and the winner recomputed from verdicts. Hashes catch accidental changes and mixed runs; they do not prove a worker
is honest. Tests live beside the steps and use fake service layers without calling models or editing live skills.

This migration is unreleased. Keep every old machine's queue and running workflow intact until the new worker has
completed real items. The worker and queue import are separate work in `@jive-sh/skill-sync`; these diagrams alone
do not migrate an intake or disable the old runner.
