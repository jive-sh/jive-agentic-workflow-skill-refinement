import type { OutsideServiceUnavailable } from "../jev/failure";
/**
 * THE GENERATIVE MODEL, for the steps that must write text: drafting a skill edit and writing a reply under a skill
 * version. Each call is a fresh, small request with only the text the step gives it: no tools, no settings, no history.
 */
import type { WriterSelection } from '../refinement/host';
import type { ActivityUsage, SelectedModel } from '@jive-sh/workflow-platform';
import { Context, Data, type Effect } from 'effect';

/** What one call spent, as the model's API reported it, and its list price. */
export interface WriterSpend {
  readonly usage?: readonly ActivityUsage[];
  readonly model: string;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

export interface Written {
  readonly text: string;
  readonly spend: WriterSpend;
}

export class WriterError extends Data.TaggedError('WriterError')<{ readonly reason: string }> {}

export interface IWriter {
  /**
   * `system` is the rules the text is written under (a skill version); `prompt` the one request. Fails with
   * `OutsideServiceUnavailable` where no inference subscription could do the work (a usage or rate limit, an overload, a
   * sign-in), which the workflow platform counts as no try; with `WriterError` for any other failure.
   */
  readonly write: (input: { readonly system: string; readonly prompt: string }) => Effect.fn.Return<Written, WriterError | OutsideServiceUnavailable>;
}

export class Writer extends Context.Service<Writer, IWriter>()('Writer') {}

/** What the machine answers one call with: the text, that no subscription could do it and until when, or another failure. */
export type MachineWritten =
  | { readonly written: Written }
  /** `retryAt` is when the subscription that refused said it can do the work again, in unix milliseconds; null where it named no time. */
  | { readonly unavailable: { readonly service: string; readonly reason: string; readonly retryAt: number | null } }
  | { readonly failed: string };

/** The daemon binds public connector names to its own subscriptions. */
export interface MachineWriter {
  readonly selection?: WriterSelection
  /** Resolve only this exact resource, model and connector. A refused claim waits for a new selection. */
  readonly forChoice?: (choice: Readonly<SelectedModel>) => WriterSelection | undefined
  /**
   * What it runs on, as records name it: each subscription and its model, first choice first. The judge's calibration on
   * that machine is keyed by it; an item's inputs leave it out.
   */
  readonly runsOn: string;
  write(input: { readonly system: string; readonly prompt: string }): Promise<MachineWritten>;
}
