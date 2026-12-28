import type { Effect, Option } from "effect";
import type { CaseSection, EvalCase, Retirement } from "../evals/cases";
import type { IWriter, Written } from "../writer/interface";
import type { OutsideServiceUnavailable } from "../jev/failure";
import type { WriterError } from "../writer/interface";
import type { InstallCheckpoint } from "./change";

type Folders = { readonly local: string; readonly skills: string };
export interface InferenceSubscription extends IWriter {
  readonly tool: string;
  readonly provider: string;
  readonly model: string;
}

export interface CaseHost<R, E extends { readonly reason: string }> {
  readCases(folder: string): Effect.Effect<readonly EvalCase[], E>;
  readCaseFiles(folder: string): Effect.Effect<readonly { readonly file: string; readonly evalCase: EvalCase }[], E>;
  readCase(input: { folder: string; file: string }): Effect.Effect<EvalCase, E>;
  recordCaseSection(input: { folder: string; file: string; section: CaseSection }): Effect.Effect<void, E>;
  retireCase(input: { folder: string; retiredFolder: string; id: string; retired: Retirement }): Effect.Effect<string, E>;
  recordJevSpend(id: string, model: string, inputTokens: number, outputTokens: number): Effect.Effect<void, never, R>;
}

type WriterInput = Parameters<IWriter["write"]>[0];
type WrittenWithSpend<R> = Effect.Effect<Written, WriterError | OutsideServiceUnavailable, R>;

/** `Subscription` is one of the machine's inference subscriptions as this host's `WriterSelection` offers it. */
export interface RefinementHost<
  R,
  E extends { readonly reason: string },
  F = never,
  Subscription extends InferenceSubscription = InferenceSubscription,
> extends CaseHost<R, E> {
  join(...paths: string[]): string;
  evalCasesFolder(folders: Folders): string;
  retiredCasesFolder(folders: Folders): string;
  runFolder(folders: Folders, run: string): string;
  caseNames(folders: Folders): Effect.Effect<readonly string[], E>;
  exists(file: string): Effect.Effect<boolean, F>;
  /** A file's JSON, for the reader to decode. */
  readJson(file: string): Effect.Effect<unknown, F>;
  /** Writes `value` as it is, so it must be JSON already: an Option in it would be written as an object. */
  writeJson(file: string, value: unknown): Effect.Effect<void, F>;
  /** One call on the steps' own writer (`Writer`), its spend recorded under `id`. */
  writeWithSpend(writer: IWriter, id: string, input: WriterInput): WrittenWithSpend<R>;
  /** The same on one subscription, which a whole comparison or batch of grades stays on. */
  writeOnSubscription(subscription: Subscription, id: string, input: WriterInput): WrittenWithSpend<R>;
  unavailable(tool: string, reason: string): OutsideServiceUnavailable;
}

type Grades = readonly { readonly case: string; readonly pass: boolean }[];
export interface RefinementDeps<R, E extends { readonly reason: string }, F, I, Subscription extends InferenceSubscription = InferenceSubscription> {
  readonly host: RefinementHost<R, E, F, Subscription>;
  /** The sources Install works from, saved before a worker was handed it; none where Install runs in the same process. */
  readonly maybeCheckpoint: Option.Option<InstallCheckpoint>;
  readonly folders: Folders;
  readonly intake: {
    text(item: string): Effect.Effect<string, I>;
    recordInstalled(item: string, record: unknown): Effect.Effect<void, I>;
  };
  readonly platform: {
    readonly tasks: {
      notesForAgent(input: { workflow: string; item: string }): Effect.Effect<string, unknown>;
    };
  };
  readonly models: { readonly jev: string };
  readonly opusJudgeGrades: Grades;
  readonly opusActionJudgeGrades: Grades;
  /** The subscriptions a comparison or batch picks one of; none, and every call goes to the steps' own writer. */
  readonly maybeWriters: Option.Option<WriterSelection<Subscription>>;
}

export interface WriterSelection<Subscription extends InferenceSubscription = InferenceSubscription> {
  run<A, E, R>(use: (backend: Subscription) => Effect.Effect<A, E, R>): Effect.Effect<A, E | OutsideServiceUnavailable, R>;
}
