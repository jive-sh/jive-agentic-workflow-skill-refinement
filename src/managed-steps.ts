import { Resources, Workflow } from "@jive-sh/workflow-platform";
import { Array, Effect, Option, pipe, Result, Schema, String as Str } from "effect";
import { readText, RefinementMachine } from "./env";
import { checkpointFor, winnerOf } from "./install";
import { type IJev, Jev, JevError } from "./jev/interface";
import { managedHost } from "./managed-host";
import { AgentRunner, FileStore } from "./platform";
import { activityDetails, DraftReply, modelGroups, needsClassifier, steps, titles, type Activities, type StepKey } from "./refinement";
import { InstallCheckpoint } from "./refinement/change";
import { inputsOf, sharedInputsOf } from "./requeue";
import { RepositorySkillFilesLive } from "./skills/repository-skill-files";
import { shaOf } from "./skills/skill-text";
import { SKILLS_RESOURCE } from "./skills/skills-repository";
import { guarded, RETRIES, step, type Task } from "./steps-shared";
import { Writer } from "./writer/interface";

/** What a pass has done so far: each step's result as JSON, and what Judge saved for Install. */
const Progress = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })),
  checkpoint: Schema.OptionFromOptionalKey(InstallCheckpoint),
});
const encodeProgress = Schema.encodeSync(Schema.fromJsonString(Progress));
const progressFile = "progress.json";
const decodeDraft = Schema.decodeUnknownEffect(Schema.fromJsonString(DraftReply));

/** Ends a claim once its step has run: the workflow asks for the step `key` next. */
class Next {
  constructor(readonly key: StepKey) {}
}
/** How a claim left its item: at the workflow's next step, or at none, or with a winner that no longer applies. */
interface Left {
  readonly maybeNext: Option.Option<StepKey>;
  readonly gone: boolean;
}

const noClassifier: IJev = {
  *ask() {
    return yield* Effect.fail(new JevError({ reason: "This activity has no classifier grant" }));
  },
};

/** A claim executes one activity. Replay earlier results in order, then stop before the next call.
 * The shared workflow chooses which step comes next, including whether a revised draft needs new examples. */
const claim = (key: StepKey, task: Task) =>
  Effect.gen(function* () {
    const progress: Array<(typeof Progress.Type.entries)[number]> = [];
    let maybeCheckpoint = Option.none<InstallCheckpoint>();
    if (key !== "CALIBRATE") {
      const raw = yield* readText(task.files, progressFile);
      if (!Option.contains(task.fields.progressSha, shaOf(raw))) return yield* Effect.fail("The step records changed after the last claim");
      const saved = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Progress))(raw);
      progress.push(...saved.entries);
      maybeCheckpoint = saved.checkpoint;
    }
    const { runtime, machine, files, text, writes, writer, spend, maybeJev } = yield* managedHost({ task, key, maybeCheckpoint });
    let position = 0;
    let completed = false;
    const activity = <A, I>(name: StepKey, { success }: { readonly success: Schema.Codec<A, I> }) => ({
      run: <E, R>(execute: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          if (completed) return yield* Effect.fail(new Next(name));
          const maybeRecord = Array.get(progress, position++);
          if (Option.isSome(maybeRecord)) {
            const record = maybeRecord.value;
            if (record.key !== name) return yield* Effect.fail("Unexpected activity in this task: " + record.key);
            return yield* Schema.decodeUnknownEffect(success)(record.value);
          }
          if (name !== key) return yield* Effect.fail("The workflow needs " + name + " before " + key);
          const value = yield* execute;
          progress.push({ key: name, value: yield* Schema.encodeEffect(success)(value) });
          completed = true;
          return value;
        }),
    });
    const activities: Activities<unknown, never> = {
      CALIBRATE: activity("CALIBRATE", steps.CALIBRATE),
      CLASSIFY: activity("CLASSIFY", steps.CLASSIFY),
      DRAFT: activity("DRAFT", steps.DRAFT),
      CHOOSE: activity("CHOOSE", steps.CHOOSE),
      RETIRE: activity("RETIRE", steps.RETIRE),
      AB: activity("AB", steps.AB),
      JUDGE: activity("JUDGE", steps.JUDGE),
      INSTALL: activity("INSTALL", steps.INSTALL),
    };
    /** The step's latest result in this pass. */
    const recorded = <A, I>(name: StepKey, { success }: { readonly success: Schema.Codec<A, I> }) =>
      Effect.flatMap(
        Effect.fromOption(
          Array.findLast(progress, (entry) => entry.key === name),
          () => `This task has no result of ${name}`,
        ),
        ({ value }) => Schema.decodeUnknownEffect(success)(value),
      );
    let rule = "";
    if (key === "INSTALL") {
      const { draft, ranked } = yield* Effect.fromOption(
        Option.all({ draft: task.fields.draft, ranked: task.fields.ranked }),
        () => "No draft and verdicts recorded",
      );
      const draftBytes = yield* text(draft.file);
      const { candidates } = yield* decodeDraft(draftBytes);
      const drafted = yield* recorded("DRAFT", steps.DRAFT);
      const verified = winnerOf({
        candidates,
        draftBytes,
        draftSha: draft.sha,
        judgedText: yield* text(ranked.file),
        rankedSha: ranked.sha,
        maybeWinner: ranked.winner,
        wordsAfter: new Map(drafted.candidates.flatMap((c, i) => Option.toArray(Option.map(c.words, ({ after }) => [i + 1, after] as const)))),
      });
      if (Result.isFailure(verified)) return yield* Effect.fail(verified.failure);
      const { candidate, number } = verified.success;
      const judged = yield* recorded("JUDGE", steps.JUDGE);
      if (!Option.contains(judged.winner, number)) return yield* Effect.fail("The recorded winner changed");
      rule = candidate.summary;
    }
    // Direct, unselected runs can supply Jev as a service. Selected steps use only the claim's resource grant.
    const maybeLegacyJev = Option.isNone(task.maybeModelChoice) ? yield* Effect.serviceOption(Jev) : Option.none();
    const maybeClassifier = Option.orElse(maybeJev, () => maybeLegacyJev);
    const jev = Option.getOrElse(maybeClassifier, () => noClassifier);
    const feedback = runtime.runFeedback({ run: task.fields.item, item: task.fields.item, steps: activities });
    const result = yield* pipe(feedback, Effect.provideService(Writer, writer), Effect.provideService(Jev, jev), Effect.result);
    let left: Left = { maybeNext: Option.none(), gone: false };
    if (Result.isFailure(result)) {
      const { failure } = result;
      if (failure instanceof Next) left = { maybeNext: Option.some(failure.key), gone: false };
      else if (key === "INSTALL" && typeof failure === "string" && failure.includes("no longer applies"))
        return { left: { ...left, gone: true }, maybeNote: Option.some(failure), fields: {}, files: [] };
      else return yield* Effect.fail(failure);
    }
    if (!completed) return yield* Effect.fail("The claim ran no activity");
    if (key === "JUDGE" && Option.contains(left.maybeNext, "INSTALL")) {
      const drafted = yield* recorded("DRAFT", steps.DRAFT);
      const { winner: maybeWinner } = yield* recorded("JUDGE", steps.JUDGE);
      const raw = yield* text(drafted.file);
      if (!Option.exists(task.fields.draft, ({ sha }) => sha === shaOf(raw))) return yield* Effect.fail("the draft file isn't the one Draft recorded");
      maybeCheckpoint = yield* checkpointFor({ primary: drafted.skill, draft: yield* decodeDraft(raw), maybeWinner });
    }
    const saved = encodeProgress({ entries: progress, checkpoint: maybeCheckpoint });
    writes.set(progressFile, saved);
    /** What the step's result changes of the task, and the result in words. */
    const { fields, reason } = yield* Effect.gen(function* () {
      switch (key) {
        case "CALIBRATE": {
          const calibration = yield* recorded(key, steps.CALIBRATE);
          const inputs = inputsOf(yield* text("item.md"), sharedInputsOf({ machine, skillsSha: yield* files.textSha() }));
          return { fields: { ...NEW_PASS, inputs: Option.some(inputs) }, reason: steps.CALIBRATE.reason(calibration) };
        }
        case "CLASSIFY": {
          const classified = yield* recorded(key, steps.CLASSIFY);
          return { fields: { classified: Option.some(classified) }, reason: steps.CLASSIFY.reason(classified) };
        }
        case "DRAFT": {
          const drafted = yield* recorded(key, steps.DRAFT);
          const maybeDraft = Option.some({ ...drafted, sha: shaOf(yield* text(drafted.file)) });
          return { fields: { round: progress.filter((p) => p.key === key).length, draft: maybeDraft }, reason: steps.DRAFT.reason(drafted) };
        }
        case "CHOOSE": {
          const chosen = yield* recorded(key, steps.CHOOSE);
          return { fields: { chosenCases: Option.some(chosen.cases) }, reason: steps.CHOOSE.reason(chosen) };
        }
        case "RETIRE": {
          const retired = yield* recorded(key, steps.RETIRE);
          const chosen = yield* recorded("CHOOSE", steps.CHOOSE);
          const gone = new Set(retired.retired.map((c) => c.case));
          return { fields: { chosenCases: Option.some(chosen.cases.filter((id) => !gone.has(id))) }, reason: steps.RETIRE.reason(retired) };
        }
        case "AB":
          return { fields: {}, reason: steps.AB.reason(yield* recorded(key, steps.AB)) };
        case "JUDGE": {
          const ranked = yield* recorded(key, steps.JUDGE);
          return { fields: { ranked: Option.some({ ...ranked, sha: shaOf(yield* text(ranked.file)) }) }, reason: steps.JUDGE.reason(ranked) };
        }
        case "INSTALL": {
          const installed = yield* recorded(key, steps.INSTALL);
          const lists = { skills: Option.some(installed.skills), created: Option.some(installed.created), deleted: Option.some(installed.deleted) };
          return { fields: { installed: Option.some({ ...installed, ...lists, rule }) }, reason: steps.INSTALL.reason(installed) };
        }
      }
    });
    return {
      left,
      fields: { ...fields, progressSha: Option.some(shaOf(saved)) },
      maybeNote: Option.liftPredicate([reason, spend.line].filter(Str.isNonEmpty).join("; "), Str.isNonEmpty),
      files: [...writes].map(([name, value]) => ({ name, bytes: new TextEncoder().encode(value) })),
    };
  });

/** What Calibrate clears of an earlier pass over the item. */
const NEW_PASS = {
  round: 1,
  classified: Option.none(),
  draft: Option.none(),
  chosenCases: Option.none(),
  previousWhy: Option.none(),
  currentText: Option.none(),
  ranked: Option.none(),
  installed: Option.none(),
};

/** What the step does, as the platform's activity: the local runner's details of it, in the platform's terms. */
const activityOf = (key: StepKey) => {
  const details = activityDetails[key];
  return {
    ...Workflow.ACTIVITY_DEFAULTS,
    title: titles[key],
    description: steps[key].description,
    maybeQuestion: "question" in details ? Option.some(details.question) : Option.none(),
    effects: "effects" in details ? details.effects : [],
  };
};
/** Every step reads the skills or A/B cases, and Choose examples, Retire cases and Install write them: each reaches the repository. */
const sharedServices = [Resources.Resources, FileStore, RefinementMachine] as const;

type GroupStep<Group extends "drafting" | "checking"> = {
  [K in StepKey]: (typeof steps)[K]["modelGroup"] extends Group ? K : never;
}[StepKey];
type Exit<S extends readonly [string, ...string[]]> = (left: Left) => S[number];

/** Translate the activity chosen by runFeedback to the corresponding BPMN exit. */
const binding = <const S extends readonly [string, ...string[]]>(key: StepKey, endStates: S, exit: Exit<S>) => ({
  ...Workflow.STEP_DEFAULTS,
  endStates,
  maybeRetries: Option.some(RETRIES),
  run: function* (task: Task) {
    return yield* guarded(function* () {
      const { left, fields, maybeNote, files } = yield* Effect.provide(claim(key, task), RepositorySkillFilesLive);
      const reported = pipe(Workflow.outcome(exit(left)), Workflow.withFields(fields), Workflow.withFiles(files));
      // An empty note is none: a step that has nothing to say records no note.
      return Option.match(maybeNote, { onNone: () => reported, onSome: (note) => Workflow.withNote(note)(reported) });
    });
  },
});

const decision = <K extends GroupStep<"checking">>(key: K, exit: Exit<(typeof steps)[K]["endStates"]>) => {
  const { modelGroup } = steps[key];
  return step.decision({
    ...binding<(typeof steps)[K]["endStates"]>(key, steps[key].endStates, exit),
    modelGroup,
    activity: activityOf(key),
    access: { ...Workflow.NO_ACCESS, services: sharedServices, resources: [SKILLS_RESOURCE] },
  });
};
const agent = <K extends GroupStep<"drafting">>(key: K, exit: Exit<(typeof steps)[K]["endStates"]>) => {
  const { modelGroup } = steps[key];
  const classifier = needsClassifier(key);
  return step.agent({
    ...binding<(typeof steps)[K]["endStates"]>(key, steps[key].endStates, exit),
    modelGroup,
    maybeActivity: Option.some(activityOf(key)),
    access: {
      ...Workflow.NO_ACCESS,
      services: [AgentRunner, ...sharedServices],
      resources: [...(classifier ? [modelGroups.checking.choices[0].resource] : []), SKILLS_RESOURCE],
    },
  });
};

const goesTo = ({ maybeNext }: Left, key: StepKey) => Option.contains(maybeNext, key);

export const calibrate = agent("CALIBRATE", ({ maybeNext }) => (Option.isSome(maybeNext) ? "usable" : "notUsable"));
export const classify = decision("CLASSIFY", () => "classified");
export const draft = agent("DRAFT", (left) =>
  goesTo(left, "CHOOSE") ? "drafted" : goesTo(left, "AB") ? "covered" : goesTo(left, "DRAFT") ? "draftAgain" : "noneApplied",
);
export const choose = decision("CHOOSE", () => "chosen");
export const retire = decision("RETIRE", () => "retired");
export const ab = agent("AB", () => "written");
export const judge = agent("JUDGE", (left) => (goesTo(left, "INSTALL") ? "winner" : Option.isSome(left.maybeNext) ? "draftAgain" : "noWinner"));
export const install = decision("INSTALL", ({ gone }) => (gone ? "noLongerApplies" : "installed"));
