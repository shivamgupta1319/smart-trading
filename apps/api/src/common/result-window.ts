/**
 * "Entered near results": a plain rule, stamped on every new trade and never used to
 * block one. It gives the supervisor agent a fair yardstick: the agent is judged on what
 * this rule could not have done (docs/decisions/0001-ai-supervisor-agent.md).
 *
 * The dates come from the engine's daily refresh (apps/engine/result_dates.py).
 */

/** A trade counts as near results when they are due within this many days after entry… */
export const RESULT_DAYS_AHEAD = 3;
/** …or were announced this many days before it. Calendar days, in India time. */
export const RESULT_DAYS_BEHIND = 1;
/** Dates not refreshed for this long are not trusted: the stamp is "not known". */
export const RESULT_DATES_STALE_DAYS = 7;

const DAY_MS = 86_400_000;

/** The calendar day in India, as YYYY-MM-DD. */
export function istDay(at: Date): string {
  return new Date(at.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/** Whole days from one YYYY-MM-DD day to another (positive when `to` is later). */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

export interface ResultDatesKnown {
  /** When the engine last looked this stock up, or null if it never has. */
  checkedAt: Date | null;
  /** Whether NSE answered on that look-up. */
  nseAnswered: boolean;
  /** Result days on record for the stock, as YYYY-MM-DD. */
  days: string[];
}

/**
 * true  = results fall inside the window around the entry;
 * false = the dates are fresh and none falls inside it;
 * null  = not known: never looked up, looked up too long ago, or nothing on record
 *         because NSE did not answer.
 */
export function nearResults(entryAt: Date, known: ResultDatesKnown): boolean | null {
  if (!known.checkedAt) return null;
  if (entryAt.getTime() - known.checkedAt.getTime() > RESULT_DATES_STALE_DAYS * DAY_MS) return null;
  const entry = istDay(entryAt);
  const inWindow = known.days.some((day) => {
    const ahead = daysBetween(entry, day);
    return ahead <= RESULT_DAYS_AHEAD && ahead >= -RESULT_DAYS_BEHIND;
  });
  if (inWindow) return true;
  return known.nseAnswered || known.days.length > 0 ? false : null;
}
