import { type OtherTaskWrite, Resources, Tasks as TasksModule, Workflow } from "@jive-sh/workflow-platform";
import { Clock, Effect, Option, pipe, Schema } from "effect";
import { FileStore, Tasks } from "./platform";
import { step } from "./steps-shared";
import { draftVersion } from "./refinement";
import { RefinementMachine, readText } from "./env";
import { judgeVersion } from "./evals/cases";
import { RepositorySkillFilesLive } from "./skills/repository-skill-files";
import { shaOf, SkillFiles } from "./skills/skill-text";
import { SKILLS_RESOURCE } from "./skills/skills-repository";

/**
 * Everything an item runs on beyond its text that every machine computes the same: the skills' text, Draft's and the
 * judge's versions and Jev's model. The machine's inference subscriptions are left out: each machine configures its own
 * order and the queue is shared, so with them in (0.6.0), a machine whose order differed from the one an item ran on sent
 * the item back on every turn of the timer it took, and the item ran again for nothing.
 */
export const sharedInputsOf = (input: { readonly machine: { readonly jevModel: string }; readonly skillsSha: string }): string =>
  JSON.stringify({ judge: judgeVersion(), draft: draftVersion(), skills: input.skillsSha, jev: input.machine.jevModel });

/** An item's inputs: its own text and everything beyond it. */
export const inputsOf = (itemText: string, sharedInputs: string): string => shaOf(`${itemText}\n${sharedInputs}`);

/**
 * Why a parked item runs again, if it does: what it ran on changed (its text, a skill, Draft, the judge or Jev's model). An item
 * that never recorded its inputs stays parked. Pure.
 */
export const findRerunReason = (input: { readonly maybeInputs: Option.Option<string>; readonly currentInputs: string }): Option.Option<string> =>
  Option.map(
    Option.filter(input.maybeInputs, (inputs) => inputs !== input.currentInputs),
    () => "what it ran on changed: its text, a skill, Draft, the judge or Jev's model",
  );

/** What the turn reads of a parked task's fields, as they are stored. */
const decodeParked = Schema.decodeUnknownEffect(Schema.Struct({ inputs: Schema.OptionFromOptionalNullOr(Schema.String) }));

/**
 * The fields of the task each turn of the 5-minute timer starts (`jive:turn` in the diagram): a turn carries no feedback
 * item, so it names none, and `refinementTask` keeps refusing a feedback task without its item and machine.
 */
export const requeueTurn = { item: "", machine: "" };

// The organization accepts at most 50 other task writes per completion (worker-access/limits.ts).
const MAX_REQUEUES = 50;
/** The most items a turn reads at one end: a full look reads this many, and a first look goes no further. */
const FULL_LOOK = 200;
/** How long apart the timer starts its turns (`R/PT5M` in the diagram). */
const TURN_MS = 5 * 60 * 1000;
/** How long apart the full looks are: a turn that starts in the first `TURN_MS` after 0, 6, 12 and 18 UTC takes one. */
const FULL_LOOK_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * Whether a turn started at `now` reads every parked end in full (`FULL_LOOK` items each). Every other turn takes a first
 * look at each end, which finds what a shared input's change made out of date, and the full look finds the rest: an item
 * that ran on a skill changed and changed back, or one that parked behind items that ran after a change it ran before. Pure.
 */
export const isFullLook = (now: number): boolean => now % FULL_LOOK_EVERY_MS < TURN_MS;

/** The ends a parked item can be sent back from. A retracted item's end is never one: it stays retracted. */
export const parkedEnds = ["noWinner", "noCandidate", "noLongerApplies", "judgeNotCalibrated", "failed"] as const;

/**
 * Where items an outside service stopped waited until 0.5.0, when such a run became a failed run the platform counts as no
 * try and the item kept its place in the queue. Items still there are sent back as they are found; this goes once the
 * live workflow holds none.
 */
const RETIRED_WAITING_ON_SERVICE = "waitingOnService";

/**
 * The step the workflow's 5-minute timer starts, on a turn task that carries no item of its own. It sends back each
 * parked item whose reason to wait is gone (`findRerunReason`), and each item still at the retired `waitingOnService` end.
 * It compares against the skills at the repository's head, which every machine reads alike.
 *
 * An end answers the items there longest first, and a change to a shared input puts every item that recorded its inputs
 * before it out of date at once. So the item there longest that recorded its inputs is normally the first to go out of
 * date, and a turn reads an end in full only when that item is, or when the turn is a full look (`isFullLook`). To find it,
 * the turn reads 1 item, then 4, 16 and 64 up to `FULL_LOOK`, past the items that never recorded inputs, which stay parked.
 */
export const requeueDue = step.code({
  ...Workflow.STEP_DEFAULTS,
  maybeActivity: Option.some({
    ...Workflow.ACTIVITY_DEFAULTS,
    title: "Retry eligible items",
    description: "Requeue parked items when their inputs have changed.",
    effects: [{ op: "enqueue", target: "skillRefinement" }],
  }),
  endStates: ["checked"],
  access: {
    ...Workflow.NO_ACCESS,
    services: [Resources.Resources, RefinementMachine, Tasks, FileStore],
    tasks: { read: ["skillRefinement"], write: ["skillRefinement"] },
    resources: [SKILLS_RESOURCE],
  },
  run: function* () {
    const machine = yield* RefinementMachine;
    const tasks = yield* Tasks;
    const files = yield* Effect.provide(
      Effect.gen(function* () {
        return yield* SkillFiles;
      }),
      RepositorySkillFilesLive,
    );
    const sharedInputs = sharedInputsOf({ machine, skillsSha: yield* files.textSha() });
    const others: Array<OtherTaskWrite> = [];
    const complete = () => pipe(Workflow.outcome("checked"), Workflow.withOthers(others), Workflow.withNote(`${others.length} parked items sent back`));
    const sendBack = (taskId: string, why: string) => {
      others.push(
        pipe(Workflow.writeTo({ taskId, note: `sent back to be run again: ${why}` }), Workflow.inWorkflow("skillRefinement"), Workflow.requeuedBy("request")),
      );
    };
    const parkedAt = (end: string, limit: number) =>
      tasks.find({ ...TasksModule.FIND_DEFAULTS, maybeWorkflow: Option.some("skillRefinement"), maybeAt: Option.some({ end }), limit });
    /** Why a parked item runs again, if it does, beside whether it recorded its inputs at all. */
    const readParked = (parked: TasksModule.FoundTask) =>
      Effect.gen(function* () {
        const { inputs: maybeInputs } = yield* decodeParked(parked.fields);
        if (Option.isNone(maybeInputs)) return { recorded: false, maybeWhy: Option.none<string>() };
        const currentInputs = inputsOf(yield* readText(parked.files, "item.md"), sharedInputs);
        return { recorded: true, maybeWhy: findRerunReason({ maybeInputs, currentInputs }) };
      });
    /** Whether the item at `end` longest that recorded its inputs is out of date; false when none within `FULL_LOOK` did. */
    const frontIsOutOfDate = (end: string) =>
      Effect.gen(function* () {
        for (let limit = 1; ; limit = Math.min(4 * limit, FULL_LOOK)) {
          const found = yield* parkedAt(end, limit);
          for (const parked of found) {
            const { recorded, maybeWhy } = yield* readParked(parked);
            if (recorded) return Option.isSome(maybeWhy);
          }
          if (found.length < limit || limit === FULL_LOOK) return false;
        }
      });
    const fullLook = isFullLook(yield* Clock.currentTimeMillis);
    for (const end of parkedEnds) {
      if (!fullLook && !(yield* frontIsOutOfDate(end))) continue;
      for (const parked of yield* parkedAt(end, FULL_LOOK)) {
        const { maybeWhy } = yield* readParked(parked);
        if (Option.isSome(maybeWhy)) sendBack(parked.taskId, maybeWhy.value);
        if (others.length === MAX_REQUEUES) return complete();
      }
    }
    for (const parked of yield* parkedAt(RETIRED_WAITING_ON_SERVICE, MAX_REQUEUES - others.length)) {
      sendBack(parked.taskId, `it waited at ${RETIRED_WAITING_ON_SERVICE}, which 0.5.0 retired`);
    }
    return complete();
  },
});
