import { type AgentRunner, OutsideServiceUnavailable, type SelectedModel } from "@jive-sh/workflow-platform";
import { Context, Effect, Option } from "effect";
import { writerBillingFailure } from "./failure";
import { WriterError, type IMeasuredWriter, type MachineWriter } from "./interface";

/**
 * The machine's inference subscriptions as the steps' writer. The machine picks which subscription answers each call, in
 * the order its owner configured, and says when none could: its stated reset reaches the platform as `retryAt`, so the
 * item keeps its place in the queue until then and the run is no try.
 */
export const writerOn = (machine: MachineWriter): IMeasuredWriter => ({
  *write(input) {
    const answer = yield* Effect.tryPromise({
      try: () => machine.write(input),
      // Only the error's kind: its message can name a folder or an account of the machine, and others read the task.
      catch: (e) => new WriterError({ reason: `the machine's writer failed: ${e instanceof Error ? e.name : typeof e}` }),
    });
    if ("written" in answer) return answer.written;
    if ("unavailable" in answer) {
      const { service, reason, maybeRetryAt } = answer.unavailable;
      return yield* Effect.fail(new OutsideServiceUnavailable({ service, reason, retryAt: maybeRetryAt }));
    }
    const failure = Option.getOrElse(writerBillingFailure("writer", answer.failed), () => new WriterError({ reason: answer.failed }));
    return yield* Effect.fail(failure);
  },
});

/**
 * An entire comparison or judge batch uses one subscription, and still goes through AgentRunner for transcripts and usage.
 * `maybeChoice` is the model the organization reserved for the claim.
 */
export class SelectedWriter extends Context.Service<
  SelectedWriter,
  IMeasuredWriter & {
    readonly maybeChoice: Option.Option<Readonly<SelectedModel>>;
    readonly maybeConnectorBinding: Option.Option<AgentRunner.BoundInference["binding"]>;
  }
>()("Refinement/SelectedWriter") {}
