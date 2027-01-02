# jive-agentic-workflow-skill-refinement

Skill refinement turns a feedback item into a tested change to the synced skills. The local SQLite runner and the
managed worker use the same [step definitions and execution code](src/refinement/index.ts). The
[BPMN diagram](workflows/skill-refinement.bpmn) defines the routes between steps. The package publishes a library.
The organization installs the compiled workflow in its own Convex deployment.

## Inputs and outcomes

New feedback and a request to retry an item start at Skill refinement › Calibrate judge, which checks the judges
against past feedback. Every five minutes, Skill refinement › Retry eligible items sends parked items back through
the request input when their inputs change, at most 50 a turn. At each parked end it reads the item parked longest that
recorded its inputs, and reads the end in full only when that item is out of date: a change to the skills, Draft, the
judge or Jev's model puts it out of date first. The turn in the first five minutes after 0, 6, 12 and 18 UTC reads every end in
full, for an item the first look can't see: one that ran on a skill changed and then changed back, or one that parked
behind items that ran after a change it ran before. An end is read at most 200 items deep. The timer uses an empty item
and machine for its own turn and finishes at `checked`. Feedback tasks still require both fields. The agent budget starts at zero.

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
- Skill refinement › Install commits the change in one commit, whole or not at all, then retires each case the change
  merges in a commit of its own. What it committed before it stopped stays.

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

In the daemon, import `runManagedTurn` from [`jive-agentic-workflow-skill-refinement/managed-worker.ts`](managed-worker.ts).
This entry point also exports `managedWorkerTurn` and `managedWorkerServices`. The package root exports
`refinement` for SQLite and `retraction` for the organization without bringing the worker loop into Convex.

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

The organization authorizes the worker and selects the first eligible choice in the declared order. A run keeps
that choice until it ends. The binding determines where the writer runs.

- For a machine subscription, the daemon passes `modelOffers` to [runManagedTurn](src/managed-worker.ts).
  `MachineWriter.selectionFor` resolves the selected resource, model and public connector name on that machine.
- For an installed [generation connector](https://github.com/jive-sh/jive-resource-provider-agentic), the
  organization checks `inference.capacity` for the bound subscription and model. The [writer](src/writer/connector.ts)
  sends the instructions and prompt through the run’s `inference.generate` grant. The platform supplies the model
  and subscription. A refused or failed call never switches to a machine subscription within the run.

The organization binds `jev` to a classifier connector for `jev-latest` with permission to `classify`. Steps send
their questions through the run’s [classifier grant](src/jev/impl.ts). The connector holds the credential and
contacts the classifier. A missing or mismatched grant stops the claim before classification.

Calibrate, Draft and Judge use Jev and a writer. The writer may be a machine's own subscription or the organization's;
Jev is always the organization's. Workflow Platform allows that mix from 8.4.0, on the server and on the worker.

Each turn returns what it did ([`ManagedTurn`](src/managed-turn.ts)), so the daemon can log one line per step. A turn
that took a step names its workflow, step and run, the feedback item its task holds (none on the timer's turn task),
and how the run ended: the end state the worker reported, or the reason it reported the run failed, or that neither
report reached the organization. The reason keeps no address, and neither the deployment's host nor any token the
daemon handed the turn. `maybeInstalledTask` names the task whose item the turn installed.

Every comparison uses one writer for the current text and all candidates. The worker records transcripts and
reported spend through `AgentRunner`. A writer can supply measured subscription usage (`maybeUsage`) independently of
token cost.
If a binding disappears or a service is unavailable, `OutsideServiceUnavailable` preserves the item's queue
position without consuming a try. Explicit writer billing refusals use the same wait with a public reason.
The platform waits for the reported reset or applies its own backoff. A new
claim can select another eligible writer. An item's own failures count toward the [retry limit](src/steps-shared.ts). A
writer's failure is recorded on the task with the reason the machine gives, which must name no account and no folder.
The shared input fingerprint excludes machine-specific writer order so moving between workers cannot trigger a retry.

## The skills repository

The synced skills are the top-level folders of one git repository that hold a `SKILL.md`. The workflow declares that
repository as its `skills` resource ([models.ts](src/refinement/models.ts)):

```ts
skills: { provider: "git-host", type: "repository", permissions: ["read", "write-source"] }
```

The organization that runs the workflow binds `skills` to one repository on one of its own git host connections, and
grants `read` on it and `write-source` pinned to the repository's immutable id. No feedback item names a repository.
Every step lists `skills` and the platform's `Resources` service in its access, and reaches the repository through
[`jive-resource-provider-git-host`](https://github.com/jive-sh/jive-resource-provider-git-host)'s typed client. The
organization's `workers:resourceCall` passes each call to the connector as the step's run, so no step holds a
credential. The workflow never calls the Skill Sync service.

A step run reads one commit:

1. `repositories.defaultBranchHead` gives the default branch and its head commit.
2. `repositories.archiveLink` gives a short-lived address of the tree at that commit, and the run downloads it once.
   The managed worker keeps that tree in the daemon's `cacheRoot` under its commit, so a later run at the same head
   downloads nothing. A kept tree that can't be read, or is another commit's, is downloaded again. The address lets
   anyone download the tree until it expires, so no log, failure or task note names it.
3. Every file the run reads comes from that tree.

A write is one `repositories.commitSource`, after one `repositories.get` a run for the repository's immutable ids,
which the commit's grant is pinned to. A run's writes go one at a time, each on the commit the one before it made, so a
run's own writes never conflict with each other: Skill refinement › Choose examples places up to 8 cases at once, and a
step that places N cases makes N commits and N + 2 resource calls, or N + 3 when its tree has to be downloaded.

- Skill refinement › Choose examples commits each case's section, and Skill refinement › Retire cases each retirement
  (the archive and the deletion together). When anyone else committed since the read, the host answers `conflict`:
  the run reads the head again, and the write is sent on it while the files it writes hold there what the run read.
  So a commit to other files stays under it, and a change to one of its own files is never replaced: the step fails
  with that case's name. A branch that moves before each of 3 tries is an outside failure, and nothing is written.
- Skill refinement › Install commits the whole change on the commit the run read. On `conflict` nothing is written,
  and Install reads the head again and rebuilds the change on it, up to three times.

A call fails in one of two ways (`@jive-sh/workflow-platform` 6.11.0 and later):

- `ResourceCallFailed`: the call got no answer, because the organization couldn't be reached, or its server or the
  connector failed (a network failure, a 5xx, a 429, or an error the connector throws). Every call takes it as an
  outside failure (`OutsideServiceUnavailable`): the skills repository's, the writer's (`inference`) and Jev's
  (`jev`). The item waits without consuming a try and the call is sent again later; the writer's and Jev's reasons
  name no transport error. The platform waits a minute after the first such failure in a row, doubling up to 30
  minutes, so a connector that throws on the same request every time keeps its item waiting, tried every 30 minutes,
  until the connector is fixed or the item is withdrawn.
- `ResourceCallRefused`: the worker or the organization's server refused the call for what it asks, and refuses it
  again however often it is sent. The run fails with the refusal's words, which counts toward the
  [retry limit](src/steps-shared.ts), and is never waited on as an outage. The organization refuses a call whose
  arguments are over its cap (`MAX_FIELDS_BYTES`, 200,000 bytes of JSON) as `WorkerRequestTooLarge`, so a commit or a
  model request over the cap is sent as it is and fails with that refusal; the workflow measures nothing before
  sending. A change is never split into several commits.

The connector keeps its own limits on a commit (the GitHub connector's: 32 changes and 1,000,000 base64 characters)
and refuses a commit over them with its reason, which fails the item.

Install writes the item's history entry as a file of its own, `<primary skill>/history/<feedback item>.md`, and never
reads or writes a skill's `history.md`, which stays as the history up to now. A skill's history is therefore its
`history.md` and every file under its `history/`. A skill a change deletes has its history carried, in the same commit,
to `<primary skill>/history/<deleted skill>/`: its `history.md` and each file of its `history/` by the same name.

`autonomous-skill-refinement/typesafe-api-key` is a credential that lives beside the skills on a machine and is never
part of the repository. No read answers it, even from a repository that holds it, no kept tree holds it, and a change
that writes or deletes it is refused.

## Installation and verification

Skill refinement › Install verifies the draft and judgment hashes and recomputes the winner. The step checks
destination paths, edit size and authorization to remove rules. The commit lands only on the commit the worker read,
and every skill it edits or deletes must still hold the text the change was built on. A concurrent edit cannot be
overwritten by a stale retry. A retry after a lost answer finds the change committed and commits nothing again. Each
skill it wrote is then read again at the head, and the installed record's `syncListLine` names the commit that holds
it, as `<skill>: <files> files, holding the installed text at commit <commit>`. The task keeps the installation
record in its fields and in `installed.json`.

The package runs on `@jive-sh/workflow-platform` `^8.4.0`, built and tested on 8.4.0 with
`jive-abstract-agentic-workflow` `0.14.0`. Earlier releases ran on platform 5 (0.10.0 to 0.13.2) and 4 (0.9.2 and
earlier). The daemon and organization must use the same published package version, each on a platform in that range. From 0.12.0 every step needs the organization's
`skills` binding and its `workers:resourceCall`; a step of 0.12.0 can't be taken before the organization binds
`skills`. Keep existing queues and active runs intact during migration. The package's CI compiles the diagram before
the audit: the type check, the tests, the shared lint, which bans `null` and `undefined`, and the format check. The
tests compare local and managed routes, exercise model selection and retries, retract items through the platform's
own worker access and component, and install only into temporary fixtures behind a fake of the git-host provider's
functions, which keeps their rules: a conflict when the head moved, a refused deletion of a path the head lacks, and
the connector's refusal of a commit over its limits. The fake answers each call only after the scheduler has run
whatever else was waiting, as a host over a network does, so a step's calls in flight interleave.
