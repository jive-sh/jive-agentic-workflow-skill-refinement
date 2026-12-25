import { FileStore } from "./platform"
import type { TaskFile } from "@jive-sh/workflow-platform"
import { Context, Effect, type Option } from "effect"
import OPUS_ACTION_JUDGE_ORIGINAL from "./evals/opus-action-judge-original.json"
import OPUS_JUDGE_ORIGINAL from "./evals/opus-judge-original.json"
import { judgeVersion } from "./evals/cases"
import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform"

/** A machine's own cache of what a step worked out once (the judge's calibration, each A/B case's section) and of what it last read from skill-sync's service, never synced. */
export interface IMachineCache {
  /** The text kept under `key` (a path of plain words, such as `judge-calibration/<hash>.json`), if any. */
  read(key: string): Effect.fn.Return<Option.Option<string>>
  write(input: { readonly key: string; readonly text: string }): Effect.fn.Return<void>
}

/** The machine a step runs on: its cache, and which models its calls run on: what every step needs beyond its task and the skills. */
export interface IRefinementMachine {
  readonly bindings?: {
    readonly forChoice: import("./writer/interface").MachineWriter["forChoice"]
    readonly jevConnector: string | undefined
  }
  readonly writers?: import("./refinement/host").WriterSelection | undefined
  readonly cache: IMachineCache
  readonly jevModel: string
  /**
   * What the generative steps run on: the machine's inference subscriptions and their models, first choice first
   * (`MachineWriter`). The judge's calibration on this machine is keyed by it (`judgeKey`); an item's inputs leave it out
   * (`sharedInputsOf`).
   */
  readonly writerModel: string
  /** The machine's name, for records. */
  readonly name: string
  /** The time now, unix seconds; a test gives its own clock. */
  readonly now: () => number
  /** The Opus judge's grades of the original replies and actions, the bars a judge is calibrated against (`JUDGE_BASELINES`). */
  readonly baselines: { readonly replies: ReadonlyArray<{ readonly case: string; readonly pass: boolean }>; readonly actions: ReadonlyArray<{ readonly case: string; readonly pass: boolean }> }
}

export class RefinementMachine extends Context.Service<RefinementMachine, IRefinementMachine>()("RefinementMachine") {}

/** The Opus judge's grades of the original replies and actions: the bars a judge is calibrated against. */
export const JUDGE_BASELINES = { replies: OPUS_JUDGE_ORIGINAL.grades, actions: OPUS_ACTION_JUDGE_ORIGINAL.grades }

/** A file of the task by name; the steps that write it always run before the steps that read it. */
export const fileNamed = (files: ReadonlyArray<TaskFile>, name: string): Effect.Effect<TaskFile, string> => {
  const file = files.find((f) => f.name === name)
  return file === undefined ? Effect.fail(`the task carries no file ${name}`) : Effect.succeed(file)
}

/** Reads a file of the task as text. */
export const readText = (files: ReadonlyArray<TaskFile>, name: string): Effect.Effect<string, unknown, FileStore> =>
  Effect.gen(function* () {
    const store = yield* FileStore
    return new TextDecoder().decode(yield* store.read(yield* fileNamed(files, name)))
  })

/** Reads a JSON file of the task. */
export const readJson = <A>(files: ReadonlyArray<TaskFile>, name: string): Effect.Effect<A, unknown, FileStore> =>
  Effect.map(readText(files, name), (text) => JSON.parse(text) as A)

/** A file for a step's outcome: its name and bytes. */
export const jsonFile = (name: string, value: unknown) => ({ name, bytes: new TextEncoder().encode(JSON.stringify(value, null, 1)) })

/** Whether an error is an outside service's failure, whichever layer wrapped it. */
export const outsideFailureOf = (e: unknown): OutsideServiceUnavailable | undefined => {
  let at: unknown = e
  for (let depth = 0; depth < 5 && typeof at === "object" && at !== null; depth++) {
    if (at instanceof OutsideServiceUnavailable) return at
    at = (at as { readonly cause?: unknown }).cause
  }
  return undefined
}

/** The judge's version with the models it runs on, for calibration and for an item's inputs. */
export const judgeKey = (machine: IRefinementMachine): string => JSON.stringify({ judge: judgeVersion(), jev: machine.jevModel, writer: machine.writerModel })
