import { Data, Option, pipe, Schema, String as Str } from "effect";

/** How the step a managed turn took ended, as the worker reported it to the organization. */
export type StepEnd = Data.TaggedEnum<{
  /** The worker reported this end state (the platform's `complete`). */
  Completed: { readonly endState: string };
  /** The worker reported that the run failed (the platform's `fail`), for this reason. */
  Failed: { readonly reason: string };
  /** Neither report reached the organization, which gives the step out again once the run's lease ends. */
  Unreported: {};
}>;
export const StepEnd = Data.taggedEnum<StepEnd>();

/** The step one managed turn took and how it ended. It holds no credential, no address and no file's content. */
export interface TurnStep {
  readonly workflow: string;
  readonly step: string;
  readonly run: string;
  /** The feedback item the task holds; none on the timer's turn task, whose item is empty. */
  readonly maybeItem: Option.Option<string>;
  readonly end: StepEnd;
}

/** What one turn of the managed worker did. */
export interface ManagedTurn {
  /** The step the turn took; none when it found nothing to take. */
  readonly maybeStep: Option.Option<TurnStep>;
  /** The task whose item this turn installed. */
  readonly maybeInstalledTask: Option.Option<string>;
}

const ItemField = Schema.Struct({ item: Schema.String });

/** The feedback item a taken task's stored fields hold. Pure. */
export const findItem = (fields: unknown): Option.Option<string> =>
  pipe(
    Schema.decodeUnknownOption(ItemField)(fields),
    Option.map(({ item }) => item),
    Option.filter(Str.isNonEmpty),
  );

/** A scheme, `://` and what follows up to a space, a quote or bracket, or the punctuation that ends a sentence. */
const ADDRESS = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{},;]*[^\s"'`<>()[\]{},;.!?:]/gi;

/**
 * `text` with every address in it replaced, and every one of `withheld` (a credential or a host name the turn holds), so
 * a reason the worker reported can be handed to the daemon's log. Pure.
 */
export const withoutAddressesOrCredentials = (input: { readonly text: string; readonly withheld: ReadonlyArray<string> }): string =>
  input.withheld.filter(Str.isNonEmpty).reduce((text, secret) => text.replaceAll(secret, "<withheld>"), input.text.replace(ADDRESS, "<address>"));
