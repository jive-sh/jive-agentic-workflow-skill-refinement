import { OutsideServiceUnavailable, type StepInput, Workflow } from "@jive-sh/workflow-platform";
import { Effect, Option, Predicate, Result } from "effect";
import { findOutsideFailure } from "./env";
import { skillRefinement } from "./skill-refinement";
import type { RefinementFields } from "./task";

/** The steps' builder: it types each step's run by the services its `access` lists. */
export const step = Workflow.stepsWithModelsOf(skillRefinement.task, skillRefinement.modelGroups);

/** How a run that keeps failing for a reason of its own is tried again before it parks at `failed`. */
export const RETRIES = { limit: 2, delayMs: 60_000, giveUp: "failed" as const };

const errorText = (e: unknown): string => {
  if (typeof e === "string") return e;
  if (e instanceof Error && e.message !== "") return e.message;
  return Predicate.hasProperty(e, "reason") ? String(e.reason) : JSON.stringify(e);
};

/**
 * A step's run. A failure of an outside service, whichever layer wrapped it, fails the run with
 * `OutsideServiceUnavailable` and the time the service said it can work again (the machine's writer gives the reset its
 * refusing subscription stated): the platform counts it as no try and keeps the item's place in its queue until then. Any
 * other failure fails the run, which the platform tries again a few times (`RETRIES`).
 */
export const guarded = function* <A, E, R>(body: () => Effect.fn.Return<A, E, R>): Effect.fn.Return<A, string | OutsideServiceUnavailable, R> {
  const result = yield* Effect.result(Effect.gen(body));
  if (Result.isSuccess(result)) return result.success;
  const maybeOutside = findOutsideFailure(result.failure);
  if (Option.isNone(maybeOutside)) return yield* Effect.fail(errorText(result.failure));
  const { service, reason, retryAt } = maybeOutside.value;
  return yield* Effect.fail(new OutsideServiceUnavailable({ service, reason, retryAt }));
};

/** What Jev's calls in one run spent, for its note: the platform meters only the agent runner. */
export class JevSpend {
  calls = 0;
  inputTokens = 0;
  outputTokens = 0;
  readonly models = new Set<string>();
  add(a: { readonly model: string; readonly inputTokens: number; readonly outputTokens: number }) {
    this.calls += 1;
    this.inputTokens += a.inputTokens;
    this.outputTokens += a.outputTokens;
    this.models.add(a.model);
  }
  get line(): string {
    return this.calls === 0
      ? ""
      : `Jev (${[...this.models].join(", ")}): ${this.calls} calls, ${this.inputTokens} input and ${this.outputTokens} output tokens`;
  }
}

export type Task = Pick<StepInput<RefinementFields>, "fields" | "files" | "notes" | "maybeModelChoice" | "resources">;
