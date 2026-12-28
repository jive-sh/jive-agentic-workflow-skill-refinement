import { FileStore } from "./platform";
import type { TaskFile } from "@jive-sh/workflow-platform";
import { Array, Context, Effect, Option, Predicate } from "effect";
import OPUS_ACTION_JUDGE_ORIGINAL from "./evals/opus-action-judge-original.json";
import OPUS_JUDGE_ORIGINAL from "./evals/opus-judge-original.json";
import type { WriterSelection } from "./refinement/host";
import type { MachineSubscription, MachineWriter } from "./writer/interface";
import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform";

/**
 * A machine's own cache of what a step worked out once (the judge's calibration, each A/B case's section) and of the skills
 * repository's tree at the commit it last read, never synced.
 */
export interface IMachineCache {
  /** The text kept under `key` (a path of plain words, such as `judge-calibration/<hash>.json`), if any. */
  read(key: string): Effect.fn.Return<Option.Option<string>>;
  write(input: { readonly key: string; readonly text: string }): Effect.fn.Return<void>;
}

/** What a managed claim resolves its model to: the machine's subscriptions by their public names, and its classifier's. */
export interface MachineBindings {
  readonly selectionFor: MachineWriter["selectionFor"];
  readonly maybeJevConnector: Option.Option<string>;
}

type Grades = ReadonlyArray<{ readonly case: string; readonly pass: boolean }>;

/** The machine a step runs on: its cache, and which models its calls run on: what every step needs beyond its task and the skills. */
export interface IRefinementMachine {
  /** None on a machine that takes work without a model selection, where every call goes to the machine's own writer. */
  readonly maybeBindings: Option.Option<MachineBindings>;
  readonly maybeWriters: Option.Option<WriterSelection<MachineSubscription>>;
  readonly cache: IMachineCache;
  readonly jevModel: string;
  /**
   * What the generative steps run on: the machine's inference subscriptions and their models, first choice first
   * (`MachineWriter`). An item's inputs leave it out (`sharedInputsOf`).
   */
  readonly writerModel: string;
  /** The machine's name, for records. */
  readonly name: string;
  /** The time now, unix seconds; a test gives its own clock. */
  readonly now: () => number;
  /** The Opus judge's grades of the original replies and actions, the bars a judge is calibrated against (`JUDGE_BASELINES`). */
  readonly baselines: { readonly replies: Grades; readonly actions: Grades };
}

export class RefinementMachine extends Context.Service<RefinementMachine, IRefinementMachine>()("RefinementMachine") {}

/** The Opus judge's grades of the original replies and actions: the bars a judge is calibrated against. */
export const JUDGE_BASELINES = { replies: OPUS_JUDGE_ORIGINAL.grades, actions: OPUS_ACTION_JUDGE_ORIGINAL.grades };

/** Reads a file of the task as text; the steps that write it always run before the steps that read it. */
export const readText = (files: ReadonlyArray<TaskFile>, name: string): Effect.Effect<string, unknown, FileStore> =>
  Effect.gen(function* () {
    const store = yield* FileStore;
    const file = yield* Effect.fromOption(
      Array.findFirst(files, (one) => one.name === name),
      () => `the task carries no file ${name}`,
    );
    return new TextDecoder().decode(yield* store.read(file));
  });

/** How many errors deep an outside service's failure is looked for. */
const WRAPPED_AT_MOST = 5;
const findOutsideFailureWithin = (input: { readonly error: unknown; readonly depth: number }): Option.Option<OutsideServiceUnavailable> => {
  const { error, depth } = input;
  if (depth === 0) return Option.none();
  if (error instanceof OutsideServiceUnavailable) return Option.some(error);
  return Predicate.hasProperty(error, "cause") ? findOutsideFailureWithin({ error: error.cause, depth: depth - 1 }) : Option.none();
};
/** The outside service's failure an error is, or wraps, whichever layer wrapped it. */
export const findOutsideFailure = (error: unknown): Option.Option<OutsideServiceUnavailable> => findOutsideFailureWithin({ error, depth: WRAPPED_AT_MOST });
