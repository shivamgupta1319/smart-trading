import { describe, expect, it } from 'vitest';
import { istDay, nearResults } from './result-window';

// 10:00 India time on Monday 11 January 2027.
const ENTRY = new Date('2027-01-11T04:30:00Z');
const fresh = { checkedAt: new Date('2027-01-10T11:00:00Z'), nseAnswered: true };

describe('istDay', () => {
  it('uses the India calendar day, not the UTC one', () => {
    expect(istDay(new Date('2027-01-10T19:00:00Z'))).toBe('2027-01-11');
    expect(istDay(new Date('2027-01-11T18:00:00Z'))).toBe('2027-01-11');
  });
});

describe('nearResults', () => {
  it('is true from one day after the results to three days before them', () => {
    const on = (day: string) => nearResults(ENTRY, { ...fresh, days: ['2026-10-23', day] });
    expect(on('2027-01-09')).toBe(false);
    expect(on('2027-01-10')).toBe(true);
    expect(on('2027-01-11')).toBe(true);
    expect(on('2027-01-14')).toBe(true);
    expect(on('2027-01-15')).toBe(false);
  });

  it('is not known when the stock was never looked up or the look-up is over a week old', () => {
    expect(nearResults(ENTRY, { checkedAt: null, nseAnswered: false, days: ['2027-01-12'] })).toBeNull();
    const old = { checkedAt: new Date('2027-01-03T04:00:00Z'), nseAnswered: true, days: ['2027-01-12'] };
    expect(nearResults(ENTRY, old)).toBeNull();
    expect(nearResults(ENTRY, { ...old, checkedAt: new Date('2027-01-05T04:00:00Z') })).toBe(true);
  });

  it('is not known when NSE did not answer and nothing is on record', () => {
    expect(nearResults(ENTRY, { ...fresh, nseAnswered: false, days: [] })).toBeNull();
    // NSE answered with no result meetings at all: a real "no".
    expect(nearResults(ENTRY, { ...fresh, days: [] })).toBe(false);
    // NSE silent, but a Yahoo estimate far away is on record: a "no" on that estimate.
    expect(nearResults(ENTRY, { ...fresh, nseAnswered: false, days: ['2027-02-20'] })).toBe(false);
  });
});
