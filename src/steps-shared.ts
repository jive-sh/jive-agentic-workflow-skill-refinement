import { Workflow } from "@jive-sh/workflow-platform"
import { AgentRunner } from "./platform"
import { Effect, Result, Schema } from "effect"
import { OutsideServiceUnavailable } from "./outside"
import { outsideFailureOf, RefinementMachine } from "./env"
import { Jev, type JevAnswers, type JevQuestion } from "./jev/interface"
import { retryAtOf } from "./retry"
import { type RefinementFields, refinementTask } from "./task"

/** The steps' builder: it types each step's run by the services its `access` lists. */
export const step = Workflow.stepsOf(refinementTask)

/** The end states a step may have beside its own: it waits on an outside service, or gave up. */
export const STOPS = ["waitingOnService", "failed"] as const

/** How a run that keeps failing for a reason of its own is tried again before it parks at `failed`. */
export const RETRIES = { limit: 2, delayMs: 60_000, giveUp: "failed" as const }

export const errorText = (e: unknown): string => (typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e))

/**
 * A step's run: a failure of an outside service ends the step `waitingOnService`, with when it runs again; any other
 * failure fails the run, which the platform tries again a few times (`RETRIES`).
 */
export const guarded = function* <Eff extends Effect.Effect<any, any, any>, A>(body: () => Generator<Eff, A, any>) {
  const machine = yield* RefinementMachine
  return yield* guardedAt(machine.now, body)
}

export const guardedAt = function* <Eff extends Effect.Effect<any, any, any>, A>(now: () => number, body: () => Generator<Eff, A, any>) {
  const run = Effect.gen(body)
  const result = yield* Effect.result(run)
  if (Result.isSuccess(result)) return result.success
  const outside = outsideFailureOf(result.failure)
  if (outside === undefined) return yield* Effect.fail(errorText(result.failure))
  const at = now()
  return {
    endState: "waitingOnService" as const,
    fields: { retryAt: retryAtOf({ message: `${outside.service}: ${outside.reason}`, at }) },
    note: `${outside.service} could not do the work: ${outside.reason}`.slice(0, 600),
  }
}

/** One generative call, with no tools: the organization's agent runner, whose spend the worker records. */
export const write = function* (input: { readonly instructions: string; readonly prompt: string }) {
  const runner = yield* AgentRunner
  const result = yield* runner.run({ instructions: input.instructions, prompt: input.prompt, files: [], tools: { kind: "none" } })
  return result.output
}

/** What Jev's calls in one run spent, for its note: the platform meters only the agent runner. */
export class JevSpend {
  calls = 0
  inputTokens = 0
  outputTokens = 0
  readonly models = new Set<string>()
  add(a: { readonly model: string; readonly inputTokens: number; readonly outputTokens: number }) {
    this.calls += 1
    this.inputTokens += a.inputTokens
    this.outputTokens += a.outputTokens
    this.models.add(a.model)
  }
  get line(): string {
    return this.calls === 0 ? "" : `Jev (${[...this.models].join(", ")}): ${this.calls} calls, ${this.inputTokens} input and ${this.outputTokens} output tokens`
  }
}

/** Asks Jev, adding what it spent to `spend`. */
export const askJev = function* <Q extends Readonly<Record<string, JevQuestion>>>(spend: JevSpend, input: { readonly state: unknown; readonly questions: Q }) {
  const jev = yield* Jev
  const answered: JevAnswers<Q> = yield* jev.ask(input)
  spend.add(answered)
  return answered
}

/** The text of the JSON object in a model's reply, which may be wrapped in words or a fence. */
export const jsonIn = (text: string): string => text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)

/** Decodes the JSON a model was asked for, naming what it was. */
export const decodeModelJson = <S extends Schema.Top>(schema: S, text: string, what: string) =>
  Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(jsonIn(text)), (e) => `${what} was not the JSON asked for: ${errorText(e)}`)

export type Task = { readonly fields: RefinementFields; readonly files: ReadonlyArray<{ readonly name: string; readonly ref: string }>; readonly notes: ReadonlyArray<{ readonly note: string }> }
export { OutsideServiceUnavailable }
