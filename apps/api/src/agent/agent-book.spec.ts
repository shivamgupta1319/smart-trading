import { describe, expect, it } from 'vitest';
import { buildAgentBook, gateDay, randomComparison, seededRandom, totals, type BookTrade } from './agent-book';

let nextId = 1;
const trade = (result: number | null, over: Partial<BookTrade> = {}): BookTrade => ({
  id: nextId++,
  closed: true,
  result,
  riskAmount: 100,
  agentApproved: null,
  agentPaused: false,
  nearResults: null,
  ...over,
});

describe('totals', () => {
  it('adds closed results and open trades at today\'s prices, and counts unpriced opens as zero', () => {
    const t = totals([trade(-100), trade(250), trade(60, { closed: false }), trade(null, { closed: false })]);
    expect(t).toMatchObject({ trades: 4, closed: 2, open: 2, unpriced: 1, closedNet: 150, openNow: 60, total: 210 });
    expect(t.avgR).toBeCloseTo(0.75, 5);
  });

  it('has no open figure and no average when there is nothing to work them out from', () => {
    expect(totals([trade(null, { closed: false })])).toMatchObject({ openNow: null, avgR: null, total: 0 });
    expect(totals([trade(50, { riskAmount: 0 })]).avgR).toBeNull();
  });
});

describe('randomComparison', () => {
  it('gives the same answer every time', () => {
    const a = seededRandom(7);
    const b = seededRandom(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it('is empty when the agent left out nothing, or everything', () => {
    expect(randomComparison([trade(10), trade(-10)])).toBeNull();
    expect(randomComparison([trade(10, { agentApproved: false })])).toBeNull();
  });

  it('puts an agent that skipped exactly the losers ahead of nearly every random book', () => {
    const trades = [
      ...Array.from({ length: 10 }, () => trade(-100, { agentApproved: false })),
      ...Array.from({ length: 30 }, () => trade(80, { agentApproved: true })),
    ];
    const c = randomComparison(trades);
    expect(c).toMatchObject({ books: 1000, leftOut: 10 });
    expect(c?.beatsPct).toBeGreaterThan(99);
  });

  it('puts an agent that skipped the winners behind them', () => {
    const trades = [
      ...Array.from({ length: 10 }, () => trade(300, { agentApproved: false })),
      ...Array.from({ length: 30 }, () => trade(-50)),
    ];
    expect(randomComparison(trades)?.beatsPct).toBeLessThan(1);
  });

  it('counts a tie with a random book as not ahead', () => {
    const same = [trade(10, { agentApproved: false }), trade(10), trade(10)];
    expect(randomComparison(same)?.beatsPct).toBe(0);
  });
});

describe('buildAgentBook', () => {
  const since = new Date('2026-12-21T04:00:00Z');
  const now = new Date('2027-01-20T04:00:00Z');
  const trades = [
    trade(-200, { agentApproved: false, nearResults: true }),
    trade(-150, { agentPaused: true, agentApproved: true }),
    trade(300, { agentApproved: true, nearResults: false }),
    trade(40, { closed: false }),
  ];
  const book = buildAgentBook(trades, { allow: 2, veto: 1, noOpinion: 0 }, since, now);

  it('leaves vetoed trades and trades on pairs it proposed to pause out of the agent\'s book', () => {
    expect(book.plain).toMatchObject({ trades: 4, total: -10, closedNet: -50 });
    expect(book.agent).toMatchObject({ trades: 2, total: 340 });
    expect(book.vetoed).toMatchObject({ trades: 1, closedNet: -200 });
    expect(book.onPausedPairs).toMatchObject({ trades: 1, closedNet: -150 });
  });

  it('builds the rule-only book from the near-results stamp alone', () => {
    expect(book.resultRule).toMatchObject({ trades: 3, total: 190 });
    expect(book.nearResults).toMatchObject({ trades: 1, closedNet: -200 });
  });

  it('reports each gate and whether all are met', () => {
    const met = Object.fromEntries(book.gates.map((g) => [g.key, g.met]));
    expect(met).toEqual({ TIME: false, VETOED_CLOSED: false, AHEAD_OF_PLAIN: true, AHEAD_OF_RANDOM: false, PLAIN_IN_PROFIT: false });
    expect(book.allGatesMet).toBe(false);
    expect(book.gates[0].now).toBe('30 days so far; three months are up on 2027-03-21');
    expect(book.gates[1].now).toBe('1 of 50');
    expect(book.verdicts.notYetChecked).toBe(1);
  });

  it('meets no gate and says so before the first stamp', () => {
    const empty = buildAgentBook([], { allow: 0, veto: 0, noOpinion: 0 }, null, now);
    expect(empty.since).toBeNull();
    expect(empty.gates.every((g) => !g.met)).toBe(true);
    expect(empty.gates[0].now).toBe('No trade stamped yet');
    expect(empty.random).toBeNull();
  });

  it('meets the time gate three calendar months after the first stamp', () => {
    expect(gateDay(since).toISOString()).toBe('2027-03-21T04:00:00.000Z');
    const later = buildAgentBook(trades, { allow: 2, veto: 1, noOpinion: 0 }, since, new Date('2027-03-21T04:00:00Z'));
    expect(later.gates[0].met).toBe(true);
  });
});
