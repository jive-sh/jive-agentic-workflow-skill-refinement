import { AgentRunner } from "./platform"
import { AgentRunner as Agents, OutsideServiceUnavailable, type StepInput, Workflow } from "@jive-sh/workflow-platform"
import { Effect, Option, Result } from "effect"
import { outsideFailureOf } from "./env"
import { skillRefinement } from "./skill-refinement"
import type { RefinementFields } from "./task"

/** The steps' builder: it types each step's run by the services its `access` lists. */
export const step = Workflow.stepsWithModelsOf(skillRefinement.task, skillRefinement.modelGroups)

/** How a run that keeps failing for a reason of its own is tried again before it parks at `failed`. */
export const RETRIES = { limit: 2, delayMs: 60_000, giveUp: "failed" as const }

export const errorText = (e: unknown): string => (typeof e === "string" ? e : e instanceof Error && e.message ? e.message : typeof e === "object" && e && "reason" in e ? String(e.reason) : JSON.stringify(e))

/**
 * A step's run. A failure of an outside service, whichever layer wrapped it, fails the run with
 * `OutsideServiceUnavailable` and the time the service said it can work again (the machine's writer gives the reset its
 * refusing subscription stated): the platform counts it as no try and keeps the item's place in its queue until then. Any
 * other failure fails the run, which the platform tries again a few times (`RETRIES`).
 */
export const guarded = function* <Eff extends Effect.Effect<any, any, any>, A>(body: () => Generator<Eff, A, any>) {
  const run = Effect.gen(body)
  const result = yield* Effect.result(run)
  if (Result.isSuccess(result)) return result.success
  const outside = outsideFailureOf(result.failure)
  if (outside === undefined) return yield* Effect.fail(errorText(result.failure))
  return yield* Effect.fail(new OutsideServiceUnavailable({ service: outside.service, reason: outside.reason, retryAt: outside.retryAt }))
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

export type Task = Pick<StepInput<RefinementFields>, "fields" | "files" | "notes" | "maybeModelChoice">

/** One generative call, with no tools: the organization's agent runner, whose spend the worker records. */
export const write = function* (input: { readonly instructions: string; readonly prompt: string }) {
  const runner = yield* AgentRunner
  const result = yield* runner.run({ ...Agents.RUN_DEFAULTS, maybeInstructions: Option.some(input.instructions), prompt: input.prompt, files: [] })
  return result.output
}
