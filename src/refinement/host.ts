import type { Effect } from 'effect';
import type { CaseSection, EvalCase, Retirement } from '../evals/cases';
import type { IWriter, Written } from '../writer/interface';
import type { OutsideServiceUnavailable } from "../jev/failure";
import type { WriterError } from "../writer/interface";

type Folders = { readonly local: string; readonly skills: string }
export interface InferenceSubscription extends IWriter {
  readonly tool: string
  readonly provider: string
  readonly model: string
}

export interface CaseHost<R, E extends {readonly reason: string}> {
  readCases(folder: string): Effect.Effect<readonly EvalCase[], E>
  readCaseFiles(folder: string): Effect.Effect<readonly {readonly file: string; readonly evalCase: EvalCase}[], E>
  readCase(input: {folder: string; file: string}): Effect.Effect<EvalCase, E>
  recordCaseSection(input: {folder: string; file: string; section: CaseSection}): Effect.Effect<void, E>
  retireCase(input: {folder: string; retiredFolder: string; id: string; retired: Retirement}): Effect.Effect<string, E>
  recordJevSpend(id: string, model: string, inputTokens: number, outputTokens: number): Effect.Effect<void, never, R>
}

export interface RefinementHost<R, E extends {readonly reason: string}, F = never> extends CaseHost<R,E> {
  join(...paths: string[]): string
  evalCasesFolder(folders: Folders): string
  retiredCasesFolder(folders: Folders): string
  runFolder(folders: Folders, run: string): string
  caseNames(folders: Folders): Effect.Effect<readonly string[], E>
  exists(file: string): Effect.Effect<boolean, F>
  readJson<A>(file: string): Effect.Effect<A, F>
  writeJson(file: string, value: unknown): Effect.Effect<void, F>
  writeWithSpend(writer: IWriter, id: string, input: Parameters<IWriter['write']>[0]): Effect.Effect<Written, WriterError | OutsideServiceUnavailable, R>
  unavailable(tool: string, reason: string): OutsideServiceUnavailable
}

type Grades = readonly {readonly case: string; readonly pass: boolean}[]
export interface RefinementDeps<R, E extends {readonly reason: string}, F, I> {
  readonly host: RefinementHost<R, E, F>
  readonly checkpoint?: import("./change").InstallCheckpoint | undefined
  readonly folders: Folders
  readonly intake: {
    text(item: string): Effect.Effect<string,I>
    recordInstalled(item: string, record: unknown): Effect.Effect<void,I>
  }
  readonly platform: {readonly tasks: {
    notesForAgent(input: { workflow: string; item: string }): Effect.Effect<string,unknown>
  }}
  readonly models: {readonly jev: string}
  readonly opusJudgeGrades: Grades
  readonly opusActionJudgeGrades: Grades
  readonly writers?: WriterSelection | undefined
}

export interface WriterSelection {
    run<A, E, R>(use: (backend: InferenceSubscription) => Effect.Effect<A,E,R>): Effect.Effect<A, E | OutsideServiceUnavailable, R>
}
