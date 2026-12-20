import { describe, expect, it } from 'vitest';
import { checkable, ENTRY_CHECK_WINDOW_MS, ENTRY_REASON_MAX, formatVetoMessage, readEntryAnswer, stampFor } from './agent-entry';

describe('reading the engine\'s verdict on an entry', () => {
  it('keeps a veto with its category, reason, model and the headlines shown', () => {
    const headlines = [{ title: 'Results on Thursday', publisher: 'ET', publishedAt: 1 }];
    expect(
      readEntryAnswer({ status: 'ok', verdict: 'VETO', category: 'RESULTS', reason: ' Results are due. ', model: 'm', promptVersion: 'v1', headlines }),
    ).toEqual({ verdict: 'VETO', category: 'RESULTS', reason: 'Results are due.', model: 'm', promptVersion: 'v1', headlines });
  });

  it('gives an allow no category', () => {
    expect(readEntryAnswer({ status: 'ok', verdict: 'ALLOW', category: 'RESULTS', reason: 'Routine news.' })).toMatchObject({
      verdict: 'ALLOW', category: null,
    });
  });

  it('turns everything else into no opinion, with the reason when there is one', () => {
    expect(readEntryAnswer({ status: 'ok', verdict: 'NO_OPINION', reason: 'No headline about this company in the last 3 days.' })).toMatchObject({
      verdict: 'NO_OPINION', reason: 'No headline about this company in the last 3 days.',
    });
    expect(readEntryAnswer({ status: 'unavailable', reason: 'Every AI model is busy.', model: 'm' })).toMatchObject({
      verdict: 'NO_OPINION', reason: 'Every AI model is busy.', model: 'm',
    });
    // A verdict the agent does not have, a veto without a reason, a made-up category, not JSON.
    expect(readEntryAnswer({ status: 'ok', verdict: 'BUY', reason: 'x' }).verdict).toBe('NO_OPINION');
    expect(readEntryAnswer({ status: 'ok', verdict: 'VETO', reason: '  ' })).toMatchObject({
      verdict: 'NO_OPINION', reason: 'The engine sent no verdict.',
    });
    expect(readEntryAnswer({ status: 'ok', verdict: 'VETO', category: 'HUNCH', reason: 'r' }).category).toBeNull();
    expect(readEntryAnswer('<html>502</html>')).toEqual({
      verdict: 'NO_OPINION', category: null, reason: 'The engine sent no verdict.', model: null, promptVersion: null, headlines: [],
    });
    expect(readEntryAnswer({ status: 'ok', verdict: 'VETO', reason: 'x'.repeat(2000) }).reason).toHaveLength(ENTRY_REASON_MAX);
  });

  it('stamps false for a veto, true for an allow and nothing for no opinion', () => {
    expect([stampFor('VETO'), stampFor('ALLOW'), stampFor('NO_OPINION')]).toEqual([false, true, null]);
  });
});

describe('which trades can still be checked', () => {
  const now = new Date('2026-12-21T04:30:00Z');
  const opened = (msAgo: number) => new Date(now.getTime() - msAgo);

  it('checks an open trade inside the window', () => {
    expect(checkable({ status: 'OPEN', createdAt: opened(ENTRY_CHECK_WINDOW_MS - 1000) }, now)).toEqual({ ok: true });
  });

  it('has no opinion on a trade that is too old or already closed', () => {
    expect(checkable({ status: 'OPEN', createdAt: opened(ENTRY_CHECK_WINDOW_MS + 1000) }, now)).toEqual({
      ok: false, reason: 'Not checked within ten minutes of the entry.',
    });
    expect(checkable({ status: 'CLOSED', createdAt: opened(60_000) }, now)).toEqual({
      ok: false, reason: 'The trade had already closed when it came to be checked.',
    });
  });
});

describe('the Telegram alert for a veto', () => {
  it('names the trade, gives the reason and says nothing is blocked', () => {
    const text = formatVetoMessage({ symbol: 'M&MFIN', strategyName: 'Golden_Cross', signalType: 'BUY', reason: '"Q3 results <today>": results are due.' });
    expect(text.split('\n')).toEqual([
      '<b>The agent would have skipped this trade</b>',
      'BUY M&amp;MFIN Golden Cross',
      '',
      '"Q3 results &lt;today&gt;": results are due.',
      '',
      "Nothing is blocked: the paper trade is open. It is left out of the agent's book.",
    ]);
  });
});
