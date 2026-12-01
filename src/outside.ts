import { Data } from "effect"

/**
 * A service outside the workflow (Claude or Jev) could not do the work: a usage or rate limit, an overload, an outage.
 * It is never counted as a failed try of an item; the item waits and runs again (`retry.ts`).
 */
export class OutsideServiceUnavailable extends Data.TaggedError("OutsideServiceUnavailable")<{ readonly service: string; readonly reason: string }> {
  override get message() {
    return `OutsideServiceUnavailable: service=${this.service} reason=${this.reason}`
  }
}
