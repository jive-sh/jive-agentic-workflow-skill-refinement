# jive-agentic-workflow-skill-refinement

The BPMN port of skill-sync's skill refinement workflow. A feedback item passes through Calibrate, Classify,
Draft, Choose, A/B, Judge and Install. The same workflow, `skillRefinement`, has three triggers: a feedback item
arriving, a request to run a parked item again, and a timer every five minutes whose one step, Requeue due, sends each
parked item back through the request trigger once its inputs changed, and ends its turn `checked`. A turn task carries
no item: the timer names its fields with `jive:turn` (`requeueTurn`, an empty `item` and `machine`), so
`refinementTask` still refuses a feedback task without its item or machine. Until 0.4.0 the timer was a second
workflow, `skillRefinementRetries`; an organization upgrading to 0.4.0 stops installing it. The diagram in
`workflows/` binds to the step exports in `src/index.ts`, and its process's `bpmn:documentation` is the description
the workflow page shows at its top.

The activity diagram shows Jev for Skill refinement › Classify the feedback and Skill refinement › Choose examples.
Both still use the CPU budget. The generative steps use the machine’s configured subscriptions. A writer can supply
measured `usage` with its spend. The worker passes it through without estimating subscription usage from token counts.

A step the machine's inference subscriptions or Jev could not do (a usage limit, Jev's billing error, an overload) fails
with the platform's `OutsideServiceUnavailable`, carrying the time the service said it can work again: the machine's
writer gives the reset its refusing subscription stated as `retryAt`, so this package reads no provider's words. Until
0.6.0 it read Claude's. The platform counts that run as no try, keeps the item's place in its queue and runs it again at the reset, or after its own doubling wait
when none was stated. A failure of the item's own still counts toward `RETRIES`. Until 0.5.0 such an item ended at
`waitingOnService` with a `retryAt` field and Requeue due sent it back at the end of the queue; 0.5.0 removes both,
and Requeue due sends back any item still parked there. 0.5.0 needs `@jive-sh/workflow-platform` 2.5.0, and the
organization's worker `fail` function must accept the worker's `outside` field and pass it on to the platform.
Otherwise the organization rejects the report, the run's lease runs out, and the platform fails it as a try.

`bun run compile` checks the diagrams against the code and writes `src/generated/`. An organization lists the
workflows' names from `jive-agentic-workflow-skill-refinement/workflow-names`, a module that imports nothing, in its
`installed.ts`, and its `convex.config.ts` installs a workflow-platform component per name. It imports the definitions
from `jive-agentic-workflow-skill-refinement/workflows` in its `installedWorkflows.ts`, which the modules that run
workflows read. This package's pipeline publishes a library; the organization's pipeline deploys its workflows into its
existing Convex deployment.

Steps execute on the worker's machine. `RefinementMachine`, `FileStore`, Jev and the writer services supply that
machine's configuration and model calls. The organization stores task state and file references; model credentials
stay on the machine. The agent budget starts at zero during migration.

The generative steps call the machine's writer, `MachineWriter`, which the daemon running the worker supplies: the
inference subscriptions configured on that machine, in their order. The daemon picks which one answers each call and
skips one that is limited until its reset, so no step names a provider. Each call answers with the text, with
`unavailable` (no subscription could do it, and until when), or with `failed` (a failure of the call's own, a try).
`runsOn`, the order as records name it, keys the judge's calibration on that machine. An item's inputs leave it out
(`sharedInputsOf`): each machine configures its own order and the queue is shared, so in 0.6.0, which put it in, a
machine whose order differed from the one an item ran on sent the item back on every timer turn it took. Until 0.6.0
the worker ran on one Claude account (`WriterConfig`).

`SkillFiles` reads the synced skills from skill-sync's service and installs through it (`SkillSyncServiceFilesLive`,
0.2.0), signed in as the machine the worker runs on. Each file Install writes lands only on the version it was built on
(the service's `ifHash`), so an edit landing between Install's read and its write is never overwritten, and Install
writes no local folder: its record is the task's `installed` field and `installed.json`. Calibrate, Choose and A/B still
read the A/B cases from the machine's synced skills folder (`RefinementMachine.skillsRoot`), and Choose and Calibrate
keep their caches in `cacheRoot`.

`runManagedTurn` is one worker turn for a long-lived machine. It takes every step but those on a compute resource
(`longLivedSteps`), which the organization's launcher runs on machines of its own. `@jive-sh/skill-sync` bundles this
package in its `managed-runtime` and calls `runManagedTurn` once `jive-daemon` hands it a managed worker grant
(`GetWorkerToken`, which `@jive-sh/jive` 0.23.0 added). A worker must bundle the version the organization installs,
since one of another version offers steps the organization does not have. From 0.6.0 `runManagedTurn` takes the
machine's `writer` (`MachineWriter`) in place of a Claude account, so a skill-sync bundling 0.6.0 passes its ordered
subscriptions.

No step declares a compute resource yet, because a launcher machine runs the platform's compute worker, which gives a step
only `FileStore` and `Tasks`:

| Step | Kind | Needs beyond `FileStore` and `Tasks` |
| --- | --- | --- |
| Calibrate, Draft, A/B, Judge | agent | `AgentRunner` (the machine's inference subscriptions, `MachineWriter`), Jev, the skills folder |
| Classify | code | Jev (a TypeSafe API key), `SkillFiles`, `RefinementMachine` |
| Choose | code | Jev, `SkillFiles`, `RefinementMachine` and its cache, the A/B cases folder |
| Install | code | `SkillFiles` (a sign-in to skill-sync's service), `RefinementMachine`, and Jev when it rebases |
| Requeue due (the timer's step) | code | `SkillFiles`, `RefinementMachine` and the skills folder, for the inputs it compares |

A code step moves to the launcher once its services have an implementation a launcher machine can have.

Install checks the skill and destination paths, edit size, rule deletion authorization, draft and judgment hashes,
and the winner recomputed from verdicts. Hashes catch accidental changes and mixed runs; they do not prove a worker
is honest. Tests live beside the steps and use fake service layers without calling models or editing live skills.

This migration is unreleased. Keep every old machine's queue and running workflow intact until the new worker has
completed real items. The worker and queue import are separate work in `@jive-sh/skill-sync`; these diagrams alone
do not migrate an intake or disable the old runner.
