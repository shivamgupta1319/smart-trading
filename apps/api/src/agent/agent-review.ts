/**
 * The supervisor agent's weekly review: the parts that are pure logic (no clock, no
 * database, no AI), so they can be tested. Decision record:
 * docs/decisions/0001-ai-supervisor-agent.md.
 *
 * The agent only writes and proposes. Every proposal is checked here before it is stored:
 * the agent cannot name a pair it was not shown, pause a pair on too few trades, or
 * nominate a pair that is not PROVEN.
 */
import type { IstClock } from '../reports/digest';
import { istClock, startOfIstWeek } from '../reports/digest';

export const REVIEW_AT = 16 * 60 + 5; // 16:05 IST, Friday: after the three digests
export const MAX_PROPOSALS = 5;
export const PAUSE_MIN_TRADES = 5; // closed trades a pair needs before the agent may propose a pause
export const MAX_PAIRS_IN_FACTS = 60;
export const REASON_MAX = 600;

export type ProposalKind = 'PAUSE' | 'NOMINATE';

/** The week key (IST date of its Monday) when the scheduled review is due, else null. */
export function reviewDue(clock: IstClock): string | null {
  if (clock.weekday !== 5 || clock.minutes < REVIEW_AT) return null;
  return istClock(startOfIstWeek(clock)).dateKey;
}

/** One Scorecard row, reduced to what this module reads. */
export interface ScorecardPair {
  id: number;
  symbol: string;
  strategyName: string;
  timeframe: string;
  status: string;
  liveEnabled: boolean;
  openTrades: number;
  live: {
    trades: number;
    wins: number;
    netPnl: number;
    avgR: number | null;
    profitFactor: number | null;
    windowAvgR: number | null;
  };
  backtest: { trades: number; avgR: number | null } | null;
}

/** A pair as the agent sees it. `id` is what it must quote in a proposal. */
export interface PairFact {
  id: number;
  symbol: string;
  strategy: string;
  timeframe: string;
  status: string;
  realMoneyOn: boolean;
  closedTrades: number;
  wins: number;
  netPnl: number;
  avgR: number | null;
  recentAvgR: number | null;
  profitFactor: number | null;
  openTrades: number;
  backtestAvgR: number | null;
}

const r2 = (n: number | null): number | null => (n === null ? null : Math.round(n * 100) / 100);

/**
 * The pairs worth showing the agent: those with a closed trade, and every PROVEN pair.
 * A pair with no closed trade has nothing to judge. Most traded first, capped so the
 * facts stay small; `notShown` says how many were left out.
 */
export function pairsForReview(rows: ScorecardPair[]): { pairs: PairFact[]; notShown: number } {
  const eligible = rows
    .filter((r) => r.live.trades > 0 || r.status === 'PROVEN')
    .sort((a, b) => b.live.trades - a.live.trades || b.openTrades - a.openTrades || a.id - b.id);
  const pairs = eligible.slice(0, MAX_PAIRS_IN_FACTS).map((r) => ({
    id: r.id,
    symbol: r.symbol,
    strategy: r.strategyName,
    timeframe: r.timeframe,
    status: r.status,
    realMoneyOn: r.liveEnabled,
    closedTrades: r.live.trades,
    wins: r.live.wins,
    netPnl: Math.round(r.live.netPnl),
    avgR: r2(r.live.avgR),
    recentAvgR: r2(r.live.windowAvgR),
    profitFactor: r2(r.live.profitFactor),
    openTrades: r.openTrades,
    backtestAvgR: r2(r.backtest?.avgR ?? null),
  }));
  return { pairs, notShown: rows.length - pairs.length };
}

export interface CheckedProposal {
  configId: number;
  symbol: string;
  strategyName: string;
  kind: ProposalKind;
  reason: string;
}

export interface DroppedProposal {
  proposal: unknown;
  why: string;
}

/**
 * Sort the agent's proposals into those that pass the rules and those that do not, with
 * the reason each was refused. `raw` is whatever the engine returned: nothing in it is
 * trusted.
 */
export function checkProposals(
  raw: unknown,
  pairs: PairFact[],
): { kept: CheckedProposal[]; dropped: DroppedProposal[] } {
  const kept: CheckedProposal[] = [];
  const dropped: DroppedProposal[] = [];
  const byId = new Map(pairs.map((p) => [p.id, p]));
  const seen = new Set<number>();

  for (const item of Array.isArray(raw) ? raw : []) {
    const drop = (why: string) => dropped.push({ proposal: item, why });
    if (typeof item !== 'object' || item === null) {
      drop('Not a proposal.');
      continue;
    }
    const { pairId, kind, reason } = item as Record<string, unknown>;
    if (typeof pairId !== 'number' || !Number.isInteger(pairId)) {
      drop('No pair named.');
      continue;
    }
    if (kind !== 'PAUSE' && kind !== 'NOMINATE') {
      drop('The agent may only propose a pause or a nomination.');
      continue;
    }
    if (typeof reason !== 'string' || !reason.trim()) {
      drop('No reason given.');
      continue;
    }
    const pair = byId.get(pairId);
    if (!pair) {
      drop('The pair was not among those shown to the agent.');
      continue;
    }
    if (seen.has(pairId)) {
      drop('A second proposal for the same pair.');
      continue;
    }
    if (kind === 'PAUSE' && pair.status === 'PAUSED') {
      drop('The pair is already paused.');
      continue;
    }
    if (kind === 'PAUSE' && pair.closedTrades < PAUSE_MIN_TRADES) {
      drop(`A pause needs at least ${PAUSE_MIN_TRADES} closed trades; this pair has ${pair.closedTrades}.`);
      continue;
    }
    if (kind === 'NOMINATE' && pair.status !== 'PROVEN') {
      drop(`Only a PROVEN pair can be nominated; this pair is ${pair.status}.`);
      continue;
    }
    if (kind === 'NOMINATE' && pair.realMoneyOn) {
      drop('Real money is already switched on for this pair.');
      continue;
    }
    if (kept.length >= MAX_PROPOSALS) {
      drop(`More than ${MAX_PROPOSALS} proposals in one review.`);
      continue;
    }
    seen.add(pairId);
    kept.push({
      configId: pair.id,
      symbol: pair.symbol,
      strategyName: pair.strategy,
      kind,
      reason: reason.trim().slice(0, REASON_MAX),
    });
  }
  return { kept, dropped };
}

/** What the engine's answer must look like to count as a written review. */
export interface EngineReview {
  status: 'ok';
  summary: string;
  proposals: unknown;
  model: string | null;
  promptVersion: string | null;
}

export interface EngineNoReview {
  status: 'unavailable';
  reason: string;
  model: string | null;
  promptVersion: string | null;
}

/** Read the engine's answer without trusting its shape. */
export function readEngineAnswer(body: unknown): EngineReview | EngineNoReview {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const model = text(b.model);
  const promptVersion = text(b.promptVersion);
  const summary = text(b.summary);
  if (b.status === 'ok' && summary) {
    return { status: 'ok', summary, proposals: b.proposals, model, promptVersion };
  }
  return {
    status: 'unavailable',
    reason: text(b.reason) ?? 'The engine sent no review.',
    model,
    promptVersion,
  };
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const MESSAGE_SUMMARY_MAX = 600;

export interface ReviewForMessage {
  weekLabel: string; // e.g. "14 Dec 2026 to 18 Dec 2026"
  status: 'WRITTEN' | 'NOT_WRITTEN';
  summary: string | null;
  failure: string | null;
  proposals: Array<{ kind: ProposalKind; symbol: string; strategyName: string }>;
}

/** The first paragraph, cut at a word if it is long. */
function opening(summary: string): string {
  const first = summary.trim().split(/\n+/)[0].trim();
  if (first.length <= MESSAGE_SUMMARY_MAX) return first;
  const cut = first.slice(0, MESSAGE_SUMMARY_MAX);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : cut.length)}…`;
}

/**
 * The short Telegram message after the Friday review (HTML parse mode). The full review
 * and the buttons are on the Agent page; this only says what is waiting there.
 */
export function formatReviewMessage(r: ReviewForMessage): string {
  const lines = ["<b>Smart Trading: the agent's weekly review</b>", esc(r.weekLabel), ''];
  if (r.status === 'NOT_WRITTEN' || !r.summary) {
    lines.push(
      `No review was written this week. ${esc(r.failure ?? 'The reason was not recorded.')}`,
      'You can ask for one on the Agent page.',
    );
    return lines.join('\n');
  }
  lines.push(esc(opening(r.summary)), '');
  if (r.proposals.length === 0) {
    lines.push('The agent proposed nothing.');
  } else {
    lines.push(`<b>Waiting for your answer: ${r.proposals.length}</b>`);
    for (const p of r.proposals) {
      lines.push(`${p.kind === 'PAUSE' ? 'Pause' : 'Nominate for real money'}: ${esc(p.symbol)} ${esc(p.strategyName.replace(/_/g, ' '))}`);
    }
  }
  lines.push('', 'The full review is on the Agent page. Nothing changes until you accept.');
  return lines.join('\n');
}
