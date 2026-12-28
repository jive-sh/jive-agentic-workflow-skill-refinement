import type { OutsideServiceUnavailable } from "../jev/failure";
/**
 * THE GENERATIVE MODEL, for the steps that must write text: drafting a skill edit and writing a reply under a skill
 * version. Each call is a fresh, small request with only the text the step gives it: no tools, no settings, no history.
 */
import type { WriterSelection } from "../refinement/host";
import type { ActivityUsage, SelectedModel } from "@jive-sh/workflow-platform";
import { Context, Data, type Effect, type Option } from "effect";

/** What one call spent, as the model's API reported it, and its list price. */
export interface WriterSpend {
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

/** What a machine's own subscription wrote. */
export interface MeasuredWritten extends Written {
  /** What the call used of the subscription's quota, where its provider says so; the list price never stands in for it. */
  readonly maybeUsage: Option.Option<readonly ActivityUsage[]>;
}

export class WriterError extends Data.TaggedError("WriterError")<{ readonly reason: string }> {
  /** The platform records a failed agent run by its cause's text, so this is what a person reads on the task. */
  override get message() {
    return this.reason;
  }
}

export interface IWriter {
  /**
   * `system` is the rules the text is written under (a skill version); `prompt` the one request. Fails with
   * `OutsideServiceUnavailable` where no inference subscription could do the work (a usage or rate limit, an overload, a
   * sign-in), which the workflow platform counts as no try; with `WriterError` for any other failure.
   */
  readonly write: (input: { readonly system: string; readonly prompt: string }) => Effect.fn.Return<Written, WriterError | OutsideServiceUnavailable>;
}

export class Writer extends Context.Service<Writer, IWriter>()("Writer") {}

export interface IMeasuredWriter extends IWriter {
  readonly write: (input: { readonly system: string; readonly prompt: string }) => Effect.fn.Return<MeasuredWritten, WriterError | OutsideServiceUnavailable>;
}
/** One of the machine's inference subscriptions, as the daemon offers it to a managed claim. */
export interface MachineSubscription extends IMeasuredWriter {
  readonly tool: string;
  readonly provider: string;
  readonly model: string;
}

/** What the machine answers one call with: the text, that no subscription could do it and until when, or another failure. */
export type MachineWritten =
  | { readonly written: MeasuredWritten }
  /** `maybeRetryAt` is when the subscription that refused said it can do the work again, in unix milliseconds. */
  | { readonly unavailable: { readonly service: string; readonly reason: string; readonly maybeRetryAt: Option.Option<number> } }
  /** Why it failed, which is recorded on the task for others to read: it names no account and no folder of the machine. */
  | { readonly failed: string };

/** The daemon binds public connector names to its own subscriptions. */
export interface MachineWriter {
  /** The machine's subscriptions in its owner's order, for work no claim binds to one. */
  readonly maybeSelection: Option.Option<WriterSelection<MachineSubscription>>;
  /** Resolve only this exact resource, model and connector. A refused claim waits for a new selection. */
  readonly selectionFor: (choice: Readonly<SelectedModel>) => Option.Option<WriterSelection<MachineSubscription>>;
  /**
   * What it runs on, as records name it: each subscription and its model, first choice first. The judge's calibration on
   * that machine is keyed by it; an item's inputs leave it out.
   */
  readonly runsOn: string;
  write(input: { readonly system: string; readonly prompt: string }): Promise<MachineWritten>;
}
