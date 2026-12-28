# jive-agentic-workflow-skill-refinement

Skill refinement turns a feedback item into a tested change to the synced skills. The local SQLite runner and the
managed worker use the same [step definitions and execution code](src/refinement/index.ts). The
[BPMN diagram](workflows/skill-refinement.bpmn) defines the routes between steps. The package publishes a library.
The organization installs the compiled workflow in its own Convex deployment.

## Inputs and outcomes

New feedback and a request to retry an item start at Skill refinement › Calibrate judge, which checks the judges
against past feedback. Every five minutes, Skill refinement › Retry eligible items sends parked items back through
the request input when their inputs change. The timer uses an empty item and machine for its own turn and finishes
at `checked`. Feedback tasks still require both fields. The agent budget starts at zero.

An item handed over by mistake is retracted with `skill-sync retract <item>`. The organization finds the item's task
and withdraws it to the `retracted` end, through the platform's `tasks.withdraw` (`@jive-sh/workflow-platform` 5.4.0
and later, behind its worker-access route `POST /worker/feedback/retract`). No line leads to that end and none leaves
it, and Retry eligible items never sends an item back from it. [`retraction`](src/skill-refinement.ts) exports the
end, and the ends an item is kept at instead; the organization passes it as its feedback settings' `maybeRetraction`.
`installed` is the one such end: an installed item already changed the synced skills, so its retraction is refused.
- An item waiting for a step, or parked at another end, goes to `retracted` at once.
- An item in Skill refinement › Choose examples, Skill refinement › Retire cases or Skill refinement › Install is
  refused until that step ends: each writes outside the workflow, and the platform never cuts such a run short.
- An item in any other step ends at `retracted` when that step's run ends, and the step after it never starts.

Three steps write outside the workflow before Install ends. `retraction.changesThatStay` says, in plain words, what each
one leaves in place. The answer to a retraction names every such step that already ran for the item:
- Skill refinement › Choose examples records the section Jev placed a case in, in that case's own file. The section
  holds for every item, so it stays.
- Skill refinement › Retire cases moves the cases the item contradicts to the retired cases. They stay retired.
- Skill refinement › Install may stop part way. The files it wrote before stopping stay as written.

Each step declares a nonempty `endStates` tuple. An outcome ID identifies the queue leaving the step. In BPMN,
the sequence flow's `name` selects that ID at a gateway and `jive:guard` supplies its display label. The start
event's `name` labels the input queue. For example, the `draftAgain` outcome of Skill refinement › Judge sends the
item back to Skill refinement › Propose skill edits under the label “Try another draft”. Editing a label leaves
the stored route ID unchanged.

The compiler generates `src/generated/` from the diagram and the exports in [src/index.ts](src/index.ts).
Import `skillRefinement` from `jive-agentic-workflow-skill-refinement/workflows` to run the workflow. Pass
`skillRefinement.graph` as `compiled` to `refinement.graph` for the local view. SQLite adds queue admission and
one shared failure edge. The managed scheduler handles the timer separately. An organization can import just the
workflow names from `jive-agentic-workflow-skill-refinement/workflow-names` during component registration.

## Model selection

The [model groups](src/refinement/models.ts) declare logical resources and exact models in priority order.
The host binds accounts to those resources. A missing account leaves its slot empty.

| Group | Choices in order | Steps |
| --- | --- | --- |
| `drafting` | `writer1`, `writer2`, `writer3` each use `claude-opus-5-5`, followed by `writer4` with `gpt-6.2-sol` | Skill refinement › Calibrate judge, Skill refinement › Propose skill edits, Skill refinement › A/B, Skill refinement › Judge |
| `checking` | `jev` uses `jev-latest` | Skill refinement › Classify, Skill refinement › Choose examples, Skill refinement › Retire cases, Skill refinement › Install |

The drafting group uses the agent budget and requires `generate` on each offered writer. Calibration, rule
preservation checks and reply grading also require `classify` on `jev`. Decisions use the CPU budget and require
only the classifier for inference. The timer needs no model.

For managed execution, the daemon passes a `modelOffers` callback to [runManagedTurn](src/managed-worker.ts).
The organization authorizes the worker and selects the first eligible choice in the declared order. The worker
checks the returned resource, exact model and public connector name against the offer. `MachineWriter.selectionFor`
resolves that one subscription for the claim. `JevConfig.maybeConnector` identifies the classifier binding.
Credentials and private account paths stay on the machine. With an empty list of offers, the timer can still run.

Each turn returns what it did ([`ManagedTurn`](src/managed-turn.ts)), so the daemon can log one line per step. A turn
that took a step names its workflow, step and run, the feedback item its task holds (none on the timer's turn task),
and how the run ended: the end state the worker reported, or the reason it reported the run failed, or that neither
report reached the organization. The reason keeps no address, and neither the deployment's host nor any token the
daemon handed the turn. `maybeInstalledTask` names the task whose item the turn installed.

The steps read the skills and A/B cases from the skill-sync service. The managed worker keeps the service's file
index, with its cursor, and each file's content under its hash in the daemon's `cacheRoot`. A later read, in the same
turn or the next, asks only for index changes after that cursor and downloads only content it doesn't hold. A kept
copy that no longer matches its hash is downloaded again. Deleting the folder only makes the next read start over.

Every comparison uses one writer for the current text and all candidates. The worker records transcripts and
reported spend through `AgentRunner`. A writer can supply measured subscription usage (`maybeUsage`) independently of
token cost.
If a binding disappears or a service is unavailable, `OutsideServiceUnavailable` preserves the item's queue
position without consuming a try. The platform waits for the reported reset or applies its own backoff. A new
claim can select another eligible writer. An item's own failures count toward the [retry limit](src/steps-shared.ts). A
writer's failure is recorded on the task with the reason the machine gives, which must name no account and no folder.
The shared input fingerprint excludes machine-specific writer order so moving between workers cannot trigger a retry.

## Installation and verification

Skill refinement › Install verifies the draft and judgment hashes and recomputes the winner. The step checks
destination paths, edit size and authorization to remove rules. The skill-sync service accepts each write only
against the file version the worker read. A concurrent edit cannot be overwritten by a stale retry. The task
keeps the installation record in its fields and in `installed.json`.

The package runs on `@jive-sh/workflow-platform` 5 from 0.10.0 (0.9.2 and earlier on 4), built for `^5.6.0` with
`jive-abstract-agentic-workflow` `0.12.0`. The daemon and organization must use the same published package version,
each on platform 5: a 5.x worker refuses a step built with 4.x. Keep existing queues and active runs intact during
migration. The package's CI compiles the diagram before the audit: the type check, the tests, the
shared lint, which bans `null` and `undefined`, and the format check. The tests compare local and managed routes, exercise model selection and retries, retract items through the
platform's own worker access and component, and install only into temporary fixtures or a fake skill-sync service.
