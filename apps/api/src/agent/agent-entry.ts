/**
 * The supervisor agent's check of each new entry: the parts that are pure logic.
 * Decision record: docs/decisions/0001-ai-supervisor-agent.md.
 *
 * Rules open every trade. Within minutes the agent is asked whether it would have skipped
 * it, going by recent headlines. Its answer is stamped once and never changed. Nothing is
 * blocked.
 */

/** A trade is checked only while it is this young; after that the agent has no opinion. */
export const ENTRY_CHECK_WINDOW_MS = 10 * 60_000;
/** Trades older than the window and younger than this get their "no opinion" row. */
export const ENTRY_SWEEP_MS = 24 * 3_600_000;
/** Entries checked per one-minute tick, so a burst of signals cannot flood the AI router. */
export const ENTRY_CHECKS_PER_TICK = 4;
/** How long a pause proposal counts against a pair in the agent's book. */
export const AGENT_PAUSE_STANDS_DAYS = 56;
export const ENTRY_REASON_MAX = 400;

export type Verdict = 'ALLOW' | 'VETO' | 'NO_OPINION';
const CATEGORIES = ['RESULTS', 'COMPANY_EVENT', 'REGULATORY', 'MARKET_EVENT'] as const;

export interface EntryDecision {
  verdict: Verdict;
  category: string | null;
  reason: string;
  model: string | null;
  promptVersion: string | null;
  headlines: unknown;
}

/**
 * Read the engine's answer without trusting its shape. Anything that is not a clear ALLOW
 * or VETO becomes NO_OPINION with the reason, so every trade still gets a row.
 */
export function readEntryAnswer(body: unknown): EntryDecision {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const base = {
    model: text(b.model),
    promptVersion: text(b.promptVersion),
    headlines: Array.isArray(b.headlines) ? b.headlines : [],
  };
  const reason = text(b.reason);
  if (b.status === 'ok' && (b.verdict === 'ALLOW' || b.verdict === 'VETO') && reason) {
    const category =
      b.verdict === 'VETO' && (CATEGORIES as readonly unknown[]).includes(b.category) ? (b.category as string) : null;
    return { verdict: b.verdict, category, reason: reason.slice(0, ENTRY_REASON_MAX), ...base };
  }
  return {
    verdict: 'NO_OPINION',
    category: null,
    reason: (reason ?? 'The engine sent no verdict.').slice(0, ENTRY_REASON_MAX),
    ...base,
  };
}

/** The stamp on the trade: false = vetoed, true = allowed, null = no opinion. */
export const stampFor = (verdict: Verdict): boolean | null =>
  verdict === 'VETO' ? false : verdict === 'ALLOW' ? true : null;

/** Whether a trade can still be checked, and if not, why it gets no opinion. */
export function checkable(
  trade: { status: string; createdAt: Date },
  now: Date,
): { ok: true } | { ok: false; reason: string } {
  if (now.getTime() - trade.createdAt.getTime() > ENTRY_CHECK_WINDOW_MS) {
    return { ok: false, reason: 'Not checked within ten minutes of the entry.' };
  }
  if (trade.status !== 'OPEN') {
    return { ok: false, reason: 'The trade had already closed when it came to be checked.' };
  }
  return { ok: true };
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The Telegram alert for a veto (HTML parse mode). */
export function formatVetoMessage(d: { symbol: string; strategyName: string; signalType: string; reason: string }): string {
  return [
    `<b>The agent would have skipped this trade</b>`,
    `${esc(d.signalType)} ${esc(d.symbol)} ${esc(d.strategyName.replace(/_/g, ' '))}`,
    '',
    esc(d.reason),
    '',
    'Nothing is blocked: the paper trade is open. It is left out of the agent\'s book.',
  ].join('\n');
}
