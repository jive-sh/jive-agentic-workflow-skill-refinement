/** When an item that stopped on Jev or Claude runs again: at the reset a usage limit states, an hour on for any other such failure. */
import { expect, test } from 'bun:test';
import { RETRY_AFTER_SECONDS, retryAtOf } from './retry';

const utc = (iso: string) => Date.parse(iso) / 1000;
const WEEKLY = "claude: You've hit your weekly limit · resets 6am (UTC)";

test.each([
  { name: 'a weekly limit hit before its reset hour retries at that hour the same day', message: WEEKLY, at: '2026-11-25T02:30:05Z', retry: '2026-11-25T06:00:00Z' },
  { name: 'a weekly limit hit after its reset hour retries at that hour the next day', message: WEEKLY, at: '2026-11-25T21:00:00Z', retry: '2026-11-26T06:00:00Z' },
  { name: 'a weekly limit that states Dec 2 retries then', message: 'claude: hit your weekly limit · resets Dec 2, 6am (UTC)', at: '2026-11-30T13:43:53Z', retry: '2026-12-02T06:00:00Z' },
  { name: 'a limit stating its reset date and minutes retries then', message: "claude: You've hit your 5-hour limit · resets Nov 27, 3:30pm (UTC)", at: '2026-11-25T21:00:00Z', retry: '2026-11-27T15:30:00Z' },
  { name: 'a failure stating no reset retries an hour on', message: 'claude: rate limit reached', at: '2026-11-25T21:00:00Z', retry: '2026-11-25T22:00:00Z' },
  { name: 'a Jev failure retries an hour on', message: 'jev: HTTP 400: Unknown model: jev-latest', at: '2026-11-26T00:18:28Z', retry: '2026-11-26T01:18:28Z' },
])('$name', ({ message, at, retry }) => {
  expect(retryAtOf({ message, at: utc(at) })).toBe(utc(retry));
});

test('the hour is the one RETRY_AFTER_SECONDS states', () => {
  expect(retryAtOf({ message: 'jev: down', at: 1000 })).toBe(1000 + RETRY_AFTER_SECONDS);
});
