import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { API_URL } from '../config';

type Kind = 'index' | 'vol' | 'price' | 'yield';

interface IndexRow {
  symbol: string;
  name: string;
  kind: Kind;
  available: boolean;
  last?: number;
  previousClose?: number;
  dayPct?: number | null;
  weekPct?: number | null;
  monthPct?: number | null;
  yearPct?: number | null;
  fromHighPct?: number | null;
  asOf?: string;
}

interface IndexGroup {
  key: string;
  name: string;
  rows: IndexRow[];
}

interface IndexesResponse {
  status: 'ok' | 'unavailable';
  message?: string;
  generatedAt?: string;
  loaded?: number;
  total?: number;
  groups: IndexGroup[];
}

const REFRESH_MS = 5 * 60 * 1000;
// The figures shown large at the top: the first things to look at before the open.
const HEADLINE = ['^NSEI', '^INDIAVIX', 'INR=X', 'BZ=F', '^GSPC'];

const num = (n: number | undefined) =>
  n === undefined ? '–' : n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const pct = (n: number | null | undefined) =>
  n === null || n === undefined ? '–' : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)}%`;

// A fear gauge going up is not good news, so it is not painted green.
const tone = (n: number | null | undefined, kind: Kind) =>
  kind === 'vol' || n === null || n === undefined || n === 0 ? 'flat' : n > 0 ? 'up' : 'down';

const day = (iso: string | undefined) =>
  iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '–';

/** A plain reading of India VIX. The bands are the usual rule of thumb, not a signal. */
function vixReading(v: number): string {
  if (v < 13) return 'Calm: traders expect small moves.';
  if (v < 20) return 'Normal range.';
  if (v < 25) return 'Nervous: bigger daily moves are expected.';
  return 'Fearful: large swings are expected.';
}

function Skeleton() {
  return (
    <div className="sc-skeleton" aria-hidden="true">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="sc-skeleton-row">
          <span className="skeleton-loader" style={{ width: '26%' }} />
          <span className="skeleton-loader" style={{ width: '12%' }} />
          <span className="skeleton-loader" style={{ width: '10%' }} />
          <span className="skeleton-loader" style={{ width: '10%' }} />
          <span className="skeleton-loader" style={{ width: '10%' }} />
        </div>
      ))}
    </div>
  );
}

export function Indexes() {
  const [data, setData] = useState<IndexesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const res = await axios.get<IndexesResponse>(`${API_URL}/engine/indexes`);
      if (res.data.status === 'ok') {
        setData(res.data);
        setFailed(null);
      } else {
        setFailed(res.data.message || 'The index data could not be loaded just now.');
      }
    } catch {
      setFailed('The index data could not be loaded just now.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = window.setInterval(() => load(true), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const all = data?.groups.flatMap((g) => g.rows) ?? [];
  const headline = HEADLINE.map((s) => all.find((r) => r.symbol === s)).filter(
    (r): r is IndexRow => !!r && r.available,
  );
  const missing = data ? (data.total ?? 0) - (data.loaded ?? 0) : 0;

  return (
    <main className="page">
      <div className="page-header sc-header">
        <div>
          <h1 className="page-title">Indexes</h1>
          <p className="page-subtitle">
            India and the world from daily closes. During a session the last value is the latest quote.
          </p>
        </div>
        <div className="ix-refresh">
          {data?.generatedAt && (
            <span className="ix-updated">
              Updated{' '}
              {new Date(data.generatedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}{' '}
              IST
            </span>
          )}
          <button className="btn btn-secondary" onClick={() => load()} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div aria-live="polite" className="sc-live-region">
        {failed && (
          <div className="alert alert-error sc-error" role="alert">
            <span>{failed}{data ? ' The figures below are the last ones loaded.' : ''}</span>
            <button className="btn btn-secondary" onClick={() => load()}>Try again</button>
          </div>
        )}
      </div>

      {loading && !data && <Skeleton />}

      {data && (
        <>
          {headline.length > 0 && (
            <div className="sc-books ix-headline">
              {headline.map((r) => (
                <div className="sc-book" key={r.symbol}>
                  <span className="sc-book-name">{r.name}</span>
                  <span className="sc-book-pnl mono">{num(r.last)}</span>
                  <span className="sc-book-note">
                    <span className={`mono ${tone(r.dayPct, r.kind)}`}>{pct(r.dayPct)}</span> today
                    {r.symbol === '^INDIAVIX' && r.last !== undefined ? `. ${vixReading(r.last)}` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}

          {missing > 0 && (
            <p className="ix-missing">
              {missing} of {data.total} could not be loaded and show a dash.
            </p>
          )}

          {data.groups.map((g) => (
            <section key={g.key} className="ix-group" aria-labelledby={`ix-${g.key}`}>
              <h2 className="ix-group-title" id={`ix-${g.key}`}>{g.name}</h2>
              <div className="table-wrapper ix-table">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col" className="ix-num">Last</th>
                      <th scope="col" className="ix-num">Day</th>
                      <th scope="col" className="ix-num">1 week</th>
                      <th scope="col" className="ix-num">1 month</th>
                      <th scope="col" className="ix-num">1 year</th>
                      <th scope="col" className="ix-num">From 1-year high</th>
                      <th scope="col" className="ix-num">As of</th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.rows.map((r) => (
                      <tr key={r.symbol} className={r.available ? '' : 'ix-unavailable'}>
                        <th scope="row" className="ix-name">{r.name}</th>
                        <td className="ix-num ix-last mono" data-label="Last">{r.available ? num(r.last) : 'No data'}</td>
                        <td className={`ix-num mono ${tone(r.dayPct, r.kind)}`} data-label="Day">{pct(r.dayPct)}</td>
                        <td className={`ix-num mono ${tone(r.weekPct, r.kind)}`} data-label="1 week">{pct(r.weekPct)}</td>
                        <td className={`ix-num mono ${tone(r.monthPct, r.kind)}`} data-label="1 month">{pct(r.monthPct)}</td>
                        <td className={`ix-num mono ${tone(r.yearPct, r.kind)}`} data-label="1 year">{pct(r.yearPct)}</td>
                        <td className="ix-num mono flat" data-label="From 1-year high">{pct(r.fromHighPct)}</td>
                        <td className="ix-num ix-asof" data-label="As of">{day(r.asOf)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}

          <p className="ix-foot">
            India VIX is recorded on every new paper trade so its effect can be measured later. It does not block
            any trade. Changes are measured over calendar days; "From 1-year high" compares with the highest close
            of the past year.
          </p>
        </>
      )}
    </main>
  );
}
