/**
 * WHEN AN ITEM THAT STOPPED ON A SERVICE OUTSIDE IT RUNS AGAIN: at the reset a Claude limit states, else an hour on. It
 * waits in the workflow's `waitingOnService` end state until the retries workflow sends it back through `rerun`.
 */

/** How long after a failure of Jev or of the generative model, other than a usage limit with a stated reset, an item runs again. */
export const RETRY_AFTER_SECONDS = 60 * 60;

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

/** When an item that stopped on an outside service at `at` (unix seconds) runs again. Pure. */
export const retryAtOf = (input: { readonly message: string; readonly at: number }): number => resetAfter(input) ?? input.at + RETRY_AFTER_SECONDS;
