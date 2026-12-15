/**
 * WHEN A STEP STOPPED BY A SERVICE OUTSIDE IT RUNS AGAIN: at the reset a Claude limit states. A step fails with the
 * platform's `OutsideServiceUnavailable` carrying it (`guarded`), and the platform keeps the item's place in its queue
 * until then; with no reset stated, the platform's own wait applies.
 */

const DAY = 24 * 60 * 60;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The reset a usage-limit message states ("resets 6am (UTC)", "resets 3:30pm (UTC)", "resets Nov 27, 6am (UTC)"), as the
 * first such moment after `at` (unix seconds); none when the message states none it can read. Pure.
 */
export const resetAfter = (input: { readonly message: string; readonly at: number }): number | null => {
  const m = /resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i.exec(input.message);
  if (m === null) return null;
  const hour = (Number(m[3]) % 12) + (m[5]!.toLowerCase() === 'pm' ? 12 : 0);
  const minute = m[4] === undefined ? 0 : Number(m[4]);
  const from = new Date(input.at * 1000);
  if (m[1] !== undefined) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month < 0) return null;
    const thisYear = Date.UTC(from.getUTCFullYear(), month, Number(m[2]), hour, minute) / 1000;
    return thisYear > input.at ? thisYear : Date.UTC(from.getUTCFullYear() + 1, month, Number(m[2]), hour, minute) / 1000;
  }
  const today = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), hour, minute) / 1000;
  return today > input.at ? today : today + DAY;
};
