import { describe, expect, it } from 'vitest';
import { istClock } from '../reports/digest';
import {
  checkProposals,
  formatReviewMessage,
  MAX_PAIRS_IN_FACTS,
  MAX_PROPOSALS,
  pairsForReview,
  PAUSE_MIN_TRADES,
  readEngineAnswer,
  REASON_MAX,
  reviewDue,
  type PairFact,
  type ScorecardPair,
} from './agent-review';

// 2026-12-18 is a Friday. Times below are UTC; IST = UTC + 5:30.
const at = (iso: string) => istClock(new Date(iso));

const row = (id: number, over: Partial<ScorecardPair> = {}, live: Partial<ScorecardPair['live']> = {}): ScorecardPair => ({
  id,
  symbol: `S${id}`,
  strategyName: 'Golden_Cross',
  timeframe: '1d',
  status: 'TESTING',
  liveEnabled: false,
  openTrades: 0,
  backtest: { trades: 40, avgR: 0.51234 },
  ...over,
  live: { trades: 0, wins: 0, netPnl: 0, avgR: null, profitFactor: null, windowAvgR: null, ...live },
});

const pair = (id: number, over: Partial<PairFact> = {}): PairFact => ({
  id,
  symbol: `S${id}`,
  strategy: 'Golden_Cross',
  timeframe: '1d',
  status: 'TESTING',
  realMoneyOn: false,
  closedTrades: 8,
  wins: 2,
  netPnl: -900,
  avgR: -0.6,
  recentAvgR: -0.6,
  profitFactor: 0.4,
  openTrades: 0,
  backtestAvgR: 0.5,
  ...over,
});

describe('when the weekly review is due', () => {
  it('is due on Friday from 16:05 IST, keyed by that week\'s Monday', () => {
    expect(reviewDue(at('2026-12-18T10:34:00Z'))).toBeNull(); // Friday 16:04
    expect(reviewDue(at('2026-12-18T10:35:00Z'))).toBe('2026-12-14'); // Friday 16:05
    expect(reviewDue(at('2026-12-18T17:00:00Z'))).toBe('2026-12-14'); // still due later that day
  });

  it('is not due on any other day', () => {
    expect(reviewDue(at('2026-12-17T11:00:00Z'))).toBeNull(); // Thursday
    expect(reviewDue(at('2026-12-19T11:00:00Z'))).toBeNull(); // Saturday
  });
});

describe('which pairs the agent is shown', () => {
  it('shows pairs with a closed trade and every PROVEN pair, most traded first', () => {
    const { pairs, notShown } = pairsForReview([
      row(1), // nothing closed: nothing to judge
      row(2, {}, { trades: 3, wins: 1, netPnl: -410.6, avgR: -0.68421 }),
      row(3, { status: 'PROVEN', liveEnabled: true }),
      row(4, { openTrades: 2 }, { trades: 9, wins: 5, netPnl: 1200, avgR: 0.3, profitFactor: 1.8, windowAvgR: 0.3 }),
    ]);
    expect(pairs.map((p) => p.id)).toEqual([4, 2, 3]);
    expect(notShown).toBe(1);
    expect(pairs[1]).toMatchObject({ closedTrades: 3, netPnl: -411, avgR: -0.68, backtestAvgR: 0.51, realMoneyOn: false });
    expect(pairs[2]).toMatchObject({ status: 'PROVEN', realMoneyOn: true });
  });

  it('caps the list and says how many were left out', () => {
    const many = Array.from({ length: MAX_PAIRS_IN_FACTS + 15 }, (_, i) => row(i + 1, {}, { trades: 1 + (i % 7) }));
    const { pairs, notShown } = pairsForReview(many);
    expect(pairs).toHaveLength(MAX_PAIRS_IN_FACTS);
    expect(notShown).toBe(15);
    expect(pairs[0].closedTrades).toBe(7);
  });
});

describe('checking the agent\'s proposals', () => {
  const shown = [
    pair(1),
    pair(2, { closedTrades: PAUSE_MIN_TRADES - 1 }),
    pair(3, { status: 'PAUSED' }),
    pair(4, { status: 'PROVEN', avgR: 0.4 }),
    pair(5, { status: 'PROVEN', realMoneyOn: true }),
  ];

  it('keeps a pause with enough trades and a nomination of a PROVEN pair', () => {
    const { kept, dropped } = checkProposals(
      [
        { pairId: 1, kind: 'PAUSE', reason: '  Eight trades at −0.6R.  ' },
        { pairId: 4, kind: 'NOMINATE', reason: 'Proven and steady.' },
      ],
      shown,
    );
    expect(dropped).toEqual([]);
    expect(kept).toEqual([
      { configId: 1, symbol: 'S1', strategyName: 'Golden_Cross', kind: 'PAUSE', reason: 'Eight trades at −0.6R.' },
      { configId: 4, symbol: 'S4', strategyName: 'Golden_Cross', kind: 'NOMINATE', reason: 'Proven and steady.' },
    ]);
  });

  it('refuses what the agent may not do, and says why', () => {
    const { kept, dropped } = checkProposals(
      [
        { pairId: 2, kind: 'PAUSE', reason: 'Too early.' },
        { pairId: 3, kind: 'PAUSE', reason: 'Already paused.' },
        { pairId: 1, kind: 'NOMINATE', reason: 'Not proven.' },
        { pairId: 5, kind: 'NOMINATE', reason: 'Already on.' },
        { pairId: 99, kind: 'PAUSE', reason: 'A pair it was never shown.' },
        { pairId: 1, kind: 'BUY', reason: 'Open a trade.' },
        { pairId: 1, kind: 'PAUSE', reason: '   ' },
        { pairId: '1', kind: 'PAUSE', reason: 'Id as text.' },
        'pause everything',
      ],
      shown,
    );
    expect(kept).toEqual([]);
    expect(dropped.map((d) => d.why)).toEqual([
      `A pause needs at least ${PAUSE_MIN_TRADES} closed trades; this pair has ${PAUSE_MIN_TRADES - 1}.`,
      'The pair is already paused.',
      'Only a PROVEN pair can be nominated; this pair is TESTING.',
      'Real money is already switched on for this pair.',
      'The pair was not among those shown to the agent.',
      'The agent may only propose a pause or a nomination.',
      'No reason given.',
      'No pair named.',
      'Not a proposal.',
    ]);
  });

  it('takes one proposal per pair, at most the weekly limit, and trims long reasons', () => {
    const lots = Array.from({ length: MAX_PROPOSALS + 3 }, (_, i) => pair(100 + i));
    const { kept, dropped } = checkProposals(
      [
        { pairId: 100, kind: 'PAUSE', reason: 'x'.repeat(REASON_MAX + 500) },
        { pairId: 100, kind: 'PAUSE', reason: 'Again.' },
        ...lots.slice(1).map((p) => ({ pairId: p.id, kind: 'PAUSE', reason: 'Losing.' })),
      ],
      lots,
    );
    expect(kept).toHaveLength(MAX_PROPOSALS);
    expect(kept[0].reason).toHaveLength(REASON_MAX);
    expect(dropped.map((d) => d.why)).toEqual([
      'A second proposal for the same pair.',
      ...Array.from({ length: 3 }, () => `More than ${MAX_PROPOSALS} proposals in one review.`),
    ]);
  });

  it('treats anything that is not a list as no proposals', () => {
    expect(checkProposals(undefined, shown)).toEqual({ kept: [], dropped: [] });
    expect(checkProposals({ pairId: 1 }, shown)).toEqual({ kept: [], dropped: [] });
  });
});

describe('reading the engine\'s answer', () => {
  it('accepts a review only when it says ok and has text', () => {
    expect(readEngineAnswer({ status: 'ok', summary: ' A quiet week. ', proposals: [], model: 'm', promptVersion: 'v1' })).toEqual({
      status: 'ok', summary: 'A quiet week.', proposals: [], model: 'm', promptVersion: 'v1',
    });
    expect(readEngineAnswer({ status: 'ok', summary: '  ' })).toMatchObject({ status: 'unavailable' });
  });

  it('keeps the reason and the model when there is no review', () => {
    expect(readEngineAnswer({ status: 'unavailable', reason: 'Every AI model is busy.', model: 'm' })).toEqual({
      status: 'unavailable', reason: 'Every AI model is busy.', model: 'm', promptVersion: null,
    });
    expect(readEngineAnswer('<html>502</html>')).toEqual({
      status: 'unavailable', reason: 'The engine sent no review.', model: null, promptVersion: null,
    });
  });
});

describe('the Telegram message after the Friday review', () => {
  const week = '14 Dec 2026 to 18 Dec 2026';

  it('gives the opening paragraph and what is waiting for an answer', () => {
    const text = formatReviewMessage({
      weekLabel: week,
      status: 'WRITTEN',
      summary: 'The closed book lost ₹1,940; open trades are <ahead>.\n\nSecond paragraph, not sent.',
      failure: null,
      proposals: [
        { kind: 'PAUSE', symbol: 'KALYANKJIL', strategyName: 'RVOL_ORB' },
        { kind: 'NOMINATE', symbol: 'M&MFIN', strategyName: 'Golden_Cross' },
      ],
    });
    expect(text.split('\n')).toEqual([
      "<b>Smart Trading: the agent's weekly review</b>",
      week,
      '',
      'The closed book lost ₹1,940; open trades are &lt;ahead&gt;.',
      '',
      '<b>Waiting for your answer: 2</b>',
      'Pause: KALYANKJIL RVOL ORB',
      'Nominate for real money: M&amp;MFIN Golden Cross',
      '',
      'The full review is on the Agent page. Nothing changes until you accept.',
    ]);
  });

  it('says so when the agent proposed nothing, and cuts a long opening at a word', () => {
    const text = formatReviewMessage({
      weekLabel: week, status: 'WRITTEN', summary: 'word '.repeat(400), failure: null, proposals: [],
    });
    expect(text).toContain('The agent proposed nothing.');
    const opening = text.split('\n')[3];
    expect(opening.length).toBeLessThanOrEqual(601);
    expect(opening.endsWith('word…')).toBe(true);
  });

  it('gives the reason when no review was written', () => {
    const text = formatReviewMessage({
      weekLabel: week, status: 'NOT_WRITTEN', summary: null, failure: 'Every AI model is busy.', proposals: [],
    });
    expect(text).toContain('No review was written this week. Every AI model is busy.');
    expect(text).toContain('You can ask for one on the Agent page.');
    expect(text).not.toContain('Waiting for your answer');
  });
});
