/** When a step stopped by Claude runs again: at the reset its usage limit states. */
import { expect, test } from 'bun:test';
import { resetAfter } from './retry';

const utc = (iso: string) => Date.parse(iso) / 1000;
const WEEKLY = "You've hit your weekly limit · resets 6am (UTC)";

test.each([
  { name: 'a weekly limit hit before its reset hour resets at that hour the same day', message: WEEKLY, at: '2026-11-25T02:30:05Z', reset: '2026-11-25T06:00:00Z' },
  { name: 'a weekly limit hit after its reset hour resets at that hour the next day', message: WEEKLY, at: '2026-11-25T21:00:00Z', reset: '2026-11-26T06:00:00Z' },
  { name: 'a weekly limit that states Dec 2 resets then', message: 'hit your weekly limit · resets Dec 2, 6am (UTC)', at: '2026-11-30T13:43:53Z', reset: '2026-12-02T06:00:00Z' },
  { name: 'a limit stating its reset date and minutes resets then', message: "You've hit your 5-hour limit · resets Nov 27, 3:30pm (UTC)", at: '2026-11-25T21:00:00Z', reset: '2026-11-27T15:30:00Z' },
])('$name', ({ message, at, reset }) => {
  expect(resetAfter({ message, at: utc(at) })).toBe(utc(reset));
});

test.each([
  { name: 'a rate limit that states no reset', message: 'rate limit reached' },
  { name: 'a Jev failure', message: 'HTTP 400: Unknown model: jev-latest' },
])('$name states none, so the platform waits on its own', ({ message }) => {
  expect(resetAfter({ message, at: utc('2026-11-25T21:00:00Z') })).toBeNull();
});
