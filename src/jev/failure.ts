import { Data } from "effect";

/** What both engines call an outside service's failure: each has its own class of this name, with these fields and more. */
export declare class OutsideServiceUnavailable extends Data.TaggedError("OutsideServiceUnavailable")<{
  readonly service: string;
  readonly reason: string;
}> {}
