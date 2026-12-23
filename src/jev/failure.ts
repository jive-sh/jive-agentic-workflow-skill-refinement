import { Data, type Option } from 'effect'

/** Both engines report this failure. The managed engine also supplies the subscription reset time. */
export declare class OutsideServiceUnavailable extends Data.TaggedError('OutsideServiceUnavailable')<{
  readonly service: string
  readonly reason: string
  readonly retryAt?: Option.Option<number>
}> {}
