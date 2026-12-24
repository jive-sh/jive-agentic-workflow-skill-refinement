import { OutsideServiceUnavailable, type SelectedModel } from '@jive-sh/workflow-platform';
import { Context, Effect, Layer, Option } from 'effect';
import { Writer, WriterError, type IWriter, type MachineWriter } from './interface';

/**
 * The machine's inference subscriptions as the steps' writer. The machine picks which subscription answers each call, in
 * the order its owner configured, and says when none could: its stated reset reaches the platform as `retryAt`, so the
 * item keeps its place in the queue until then and the run is no try.
 */
export const writerOn = (machine: MachineWriter): IWriter => ({
  *write(input) {
    const answer = yield* Effect.tryPromise({
      try: () => machine.write(input),
      catch: (e) => new WriterError({ reason: `the machine's writer failed: ${e instanceof Error ? e.message : String(e)}` }),
    });
    if ('written' in answer) return answer.written;
    if ('unavailable' in answer) {
      const { service, reason, retryAt } = answer.unavailable;
      return yield* Effect.fail(new OutsideServiceUnavailable({ service, reason, retryAt: Option.fromNullishOr(retryAt) }));
    }
    return yield* Effect.fail(new WriterError({ reason: answer.failed }));
  },
});

export const WriterLive = (machine: MachineWriter) => Layer.succeed(Writer, writerOn(machine));

/** An entire comparison or judge batch uses one subscription, and still goes through AgentRunner for transcripts and usage. */
export class SelectedWriter extends Context.Service<SelectedWriter, IWriter & { readonly choice?: Readonly<SelectedModel> }>()("Refinement/SelectedWriter") {}
