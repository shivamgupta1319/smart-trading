/**
 * The agent's book: what the trades would have come to had the agent's vetoes and pause
 * proposals been obeyed, set beside the plain book of the same trades. Pure logic.
 * Decision record: docs/decisions/0001-ai-supervisor-agent.md ("Gates before real money").
 *
 * Every book is measured the same way: closed trades at their net result, open trades at
 * today's price before exit costs. Only trades opened since the agent's first stamp count,
 * so that older trades, equal in every book, do not hide the difference.
 */

/** Random books drawn for the comparison. */
export const RANDOM_BOOKS = 1000;
/** The gates of ADR 0001. */
export const GATE_MONTHS = 3;
export const GATE_VETOED_CLOSED = 50;
export const GATE_BEATS_RANDOM_PCT = 90;

export interface BookTrade {
  id: number;
  closed: boolean;
  /** Net result when closed; result at today's price when open; null when open and unpriced. */
  result: number | null;
  riskAmount: number;
  /** false = the agent would have skipped it; true = allowed; null = no opinion. */
  agentApproved: boolean | null;
  /** The agent had proposed pausing this pair when the trade was opened. */
  agentPaused: boolean;
  /** The plain result-date rule: true = entered near results. */
  nearResults: boolean | null;
}

export interface BookTotals {
  trades: number;
  closed: number;
  open: number;
  /** Open trades that had no price and count as zero. */
  unpriced: number;
  closedNet: number;
  /** Open trades at today's prices; null when none could be priced. */
  openNow: number | null;
  total: number;
  /** Average result of the closed trades in units of the risk taken; null when none. */
  avgR: number | null;
}

export function totals(trades: BookTrade[]): BookTotals {
  const closed = trades.filter((t) => t.closed);
  const open = trades.filter((t) => !t.closed);
  const priced = open.filter((t) => t.result !== null);
  const sum = (ts: BookTrade[]) => ts.reduce((s, t) => s + (t.result ?? 0), 0);
  const rs = closed.filter((t) => t.riskAmount > 0).map((t) => (t.result ?? 0) / t.riskAmount);
  return {
    trades: trades.length,
    closed: closed.length,
    open: open.length,
    unpriced: open.length - priced.length,
    closedNet: sum(closed),
    openNow: priced.length > 0 ? sum(priced) : null,
    total: sum(trades),
    avgR: rs.length > 0 ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
  };
}

/** Left out of the agent's book: vetoed on the news, or on a pair it proposed to pause. */
export const leftOutByAgent = (t: BookTrade): boolean => t.agentApproved === false || t.agentPaused;

/** A small seeded generator (mulberry32), so the comparison gives the same answer on every load. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface RandomComparison {
  books: number;
  leftOut: number;
  /** Share of the random books the agent's book is ahead of, 0–100. */
  beatsPct: number;
  /** The middle random book's total. */
  medianTotal: number;
}

/**
 * Is the agent better than chance? Draw books that leave out the same NUMBER of trades,
 * picked at random, and count how many the agent's book beats. Null when the agent has
 * left nothing out, or everything.
 */
export function randomComparison(trades: BookTrade[], books = RANDOM_BOOKS, seed = 20261220): RandomComparison | null {
  const k = trades.filter(leftOutByAgent).length;
  if (k === 0 || k >= trades.length) return null;
  const results = trades.map((t) => t.result ?? 0);
  const plain = results.reduce((s, r) => s + r, 0);
  const agent = plain - trades.reduce((s, t) => s + (leftOutByAgent(t) ? (t.result ?? 0) : 0), 0);
  const random = seededRandom(seed);
  const drawn: number[] = [];
  let beaten = 0;
  for (let b = 0; b < books; b++) {
    // The first k places of a partial shuffle are k trades picked without repeats.
    const pool = results.slice();
    let removed = 0;
    for (let i = 0; i < k; i++) {
      const j = i + Math.floor(random() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
      removed += pool[i];
    }
    const total = plain - removed;
    drawn.push(total);
    if (agent > total) beaten += 1;
  }
  drawn.sort((x, y) => x - y);
  return { books, leftOut: k, beatsPct: (beaten / books) * 100, medianTotal: drawn[Math.floor(books / 2)] };
}

export interface Gate {
  key: 'TIME' | 'VETOED_CLOSED' | 'AHEAD_OF_PLAIN' | 'AHEAD_OF_RANDOM' | 'PLAIN_IN_PROFIT';
  met: boolean;
  /** Where it stands, in plain words. */
  now: string;
}

export interface AgentBook {
  /** When the agent stamped its first trade; null when it has stamped none. */
  since: string | null;
  verdicts: { allow: number; veto: number; noOpinion: number; notYetChecked: number };
  plain: BookTotals;
  agent: BookTotals;
  resultRule: BookTotals;
  vetoed: BookTotals;
  onPausedPairs: BookTotals;
  nearResults: BookTotals;
  random: RandomComparison | null;
  gates: Gate[];
  allGatesMet: boolean;
}

const rupees = (n: number): string => `${n < 0 ? '-' : ''}₹${Math.round(Math.abs(n)).toLocaleString('en-IN')}`;

/** The day three months after `from`, the earliest the time gate can be met. */
export function gateDay(from: Date): Date {
  const d = new Date(from.getTime());
  d.setUTCMonth(d.getUTCMonth() + GATE_MONTHS);
  return d;
}

export function buildAgentBook(
  trades: BookTrade[],
  counts: { allow: number; veto: number; noOpinion: number },
  since: Date | null,
  now: Date,
): AgentBook {
  const plain = totals(trades);
  const agent = totals(trades.filter((t) => !leftOutByAgent(t)));
  const vetoed = totals(trades.filter((t) => t.agentApproved === false));
  const random = randomComparison(trades);
  const due = since ? gateDay(since) : null;
  const days = since ? Math.floor((now.getTime() - since.getTime()) / 86_400_000) : 0;
  const gates: Gate[] = [
    {
      key: 'TIME',
      met: due !== null && now.getTime() >= due.getTime(),
      now: due ? `${days} days so far; three months are up on ${due.toISOString().slice(0, 10)}` : 'No trade stamped yet',
    },
    { key: 'VETOED_CLOSED', met: vetoed.closed >= GATE_VETOED_CLOSED, now: `${vetoed.closed} of ${GATE_VETOED_CLOSED}` },
    {
      key: 'AHEAD_OF_PLAIN',
      met: agent.total > plain.total,
      now:
        agent.trades === plain.trades
          ? 'The agent has left no trade out yet'
          : `Agent's book ${rupees(agent.total)}, plain book ${rupees(plain.total)}`,
    },
    {
      key: 'AHEAD_OF_RANDOM',
      met: random !== null && random.beatsPct >= GATE_BEATS_RANDOM_PCT,
      now: random ? `Ahead of ${Math.round(random.beatsPct)}% of ${random.books} random books; ${GATE_BEATS_RANDOM_PCT}% needed` : 'Nothing to compare yet',
    },
    { key: 'PLAIN_IN_PROFIT', met: plain.closedNet > 0, now: `Closed trades after costs: ${rupees(plain.closedNet)}` },
  ];
  return {
    since: since ? since.toISOString() : null,
    verdicts: { ...counts, notYetChecked: Math.max(0, trades.length - counts.allow - counts.veto - counts.noOpinion) },
    plain,
    agent,
    resultRule: totals(trades.filter((t) => t.nearResults !== true)),
    vetoed,
    onPausedPairs: totals(trades.filter((t) => t.agentPaused)),
    nearResults: totals(trades.filter((t) => t.nearResults === true)),
    random,
    gates,
    allGatesMet: gates.every((g) => g.met),
  };
}
