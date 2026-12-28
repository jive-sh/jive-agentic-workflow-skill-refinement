import { Classified } from "./refinement";
import { TaskSchema } from "@jive-sh/workflow-platform";
import { Effect, Option, Schema } from "effect";

/** One drafted candidate, as Draft checked it: whether its edits apply to the skill's text, and why not. */
const CheckedCandidate = Schema.Struct({ summary: Schema.String, applies: Schema.Boolean, why: Schema.String });

/** What Draft recorded of its round: the file holding the whole draft, its hash, and the candidates it checked. */
export const DraftRecord = Schema.Struct({
  file: Schema.String,
  sha: Schema.String,
  skill: Schema.String,
  /** The skill's text the draft was written on, by hash. */
  draftedOn: Schema.String,
  candidates: Schema.Array(CheckedCandidate),
});
export type DraftRecord = typeof DraftRecord.Type;

/** What Judge recorded: the file of every reply's verdict, its hash, and the winner it ranked first (its number in the draft), if any. */
export const RankedRecord = Schema.Struct({ file: Schema.String, sha: Schema.String, winner: Schema.OptionFromNullOr(Schema.Finite), why: Schema.String });
export type RankedRecord = typeof RankedRecord.Type;

/** The replies and verdicts of the skill's current text, kept so a later round writes and judges only its new candidates. */
const CurrentText = Schema.Struct({ sha: Schema.String, replies: Schema.String, verdicts: Schema.String });

export { Classified };

/**
 * A field every pass through the workflow starts from empty, as steps read and write it. It is stored as null while it is
 * empty, which a pass can write again (an absent key can't be unset), and a task no step has written to yet has no key for it.
 */
const emptyUntilSet = <S extends Schema.Constraint>(schema: S) =>
  Schema.OptionFromNullOr(schema).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(Option.none())));

/**
 * One feedback item's task. The item's text, the drafts, the replies and the verdicts are files (the task carries
 * references), so Convex holds only what the steps decide on. `item.md` is the item's text, exactly as it was handed over.
 */
export const refinementTask = TaskSchema.makeWithFiles({
  fields: Schema.Struct({
    /** The item's id: `<arrived>-<slug>`, as skill-sync's intake names it. */
    item: Schema.String,
    /** The hash of `progress.json` as the last step left it; none until the first step ends. */
    progressSha: Schema.OptionFromOptionalKey(Schema.String),
    /** The machine whose agent handed the item over. */
    machine: Schema.String,
    /** The round of drafts this pass is on, counted from 1; Calibrate sets it at the start of each pass. */
    round: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
    /** What the pass ran on: the item's text, the skills and the versions of Draft, judge and models (`inputsOf`). */
    inputs: emptyUntilSet(Schema.String),
    classified: emptyUntilSet(Classified),
    /** The A/B cases the changed section owns (`choose`), chosen once per pass. */
    chosenCases: emptyUntilSet(Schema.Array(Schema.String)),
    draft: emptyUntilSet(DraftRecord),
    /** Why the last round's candidates didn't win, for the next round's Draft. */
    previousWhy: emptyUntilSet(Schema.String),
    currentText: emptyUntilSet(CurrentText),
    ranked: emptyUntilSet(RankedRecord),
    /** What was installed for the item, once it was. */
    installed: emptyUntilSet(
      Schema.Struct({
        skills: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
        created: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
        deleted: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
        skill: Schema.String,
        rule: Schema.String,
        wordsBefore: Schema.Finite,
        wordsAfter: Schema.Finite,
        files: Schema.Array(Schema.String),
        rebased: Schema.Boolean,
        syncListLine: Schema.String,
      }),
    ),
    /** Whether `earlier-tries.md` holds what the item carried over from the 0.7 runner. */
    earlierTries: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  }),
  files: [
    "installed.json",
    "progress.json",
    "item.md",
    "earlier-tries.md",
    "draft.json",
    "draft-2.json",
    "replies.json",
    "replies-2.json",
    "judged.json",
    "judged-2.json",
  ],
});

export type RefinementFields = typeof refinementTask.fields.Type;
