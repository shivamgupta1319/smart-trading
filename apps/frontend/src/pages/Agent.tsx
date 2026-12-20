import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { Link } from 'react-router-dom';
import { API_URL } from '../config';

type ReviewStatus = 'WRITING' | 'WRITTEN' | 'NOT_WRITTEN';
type Kind = 'PAUSE' | 'NOMINATE';
type Decision = 'ACCEPTED' | 'REFUSED';

interface Proposal {
  id: number;
  configId: number;
  symbol: string;
  strategyName: string;
  kind: Kind;
  reason: string;
  decision: Decision | null;
  decidedAt: string | null;
}

interface Review {
  id: number;
  createdAt: string;
  weekKey: string;
  trigger: 'SCHEDULED' | 'MANUAL';
  status: ReviewStatus;
  summary: string | null;
  failure: string | null;
  model: string | null;
  promptVersion: string | null;
  dropped: Array<{ why: string }> | null;
  proposals: Proposal[];
}

const KIND_LABEL: Record<Kind, string> = { PAUSE: 'Pause', NOMINATE: 'Nominate for real money' };
const ACCEPT_LABEL: Record<Kind, string> = { PAUSE: 'Pause this pair', NOMINATE: 'Accept nomination' };

const day = (iso: string) =>
  new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
const dayAndTime = (iso: string) =>
  new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(iso));
const weekOf = (weekKey: string) => `Week of ${day(`${weekKey}T00:00:00+05:30`)}`;
const pairName = (p: Proposal) => `${p.symbol} · ${p.strategyName.replace(/_/g, ' ')}`;

/** The message an API refusal carries, or a plain fallback. */
function apiMessage(e: unknown, fallback: string): string {
  if (axios.isAxiosError(e)) {
    const m = (e.response?.data as { message?: unknown } | undefined)?.message;
    if (typeof m === 'string' && m) return m;
  }
  return fallback;
}

function decidedText(p: Proposal): string {
  const when = p.decidedAt ? ` on ${day(p.decidedAt)}` : '';
  if (p.decision === 'REFUSED') return `You refused this${when}.`;
  return p.kind === 'PAUSE' ? `You accepted this pause${when}.` : `You accepted this nomination${when}. Real money is switched on at the Scorecard.`;
}

function ProposalRow({
  proposal,
  busy,
  onDecide,
}: {
  proposal: Proposal;
  busy: boolean;
  onDecide: (p: Proposal, d: Decision) => void;
}) {
  // A pause changes the pair, and there is no button that undoes it: ask once more.
  const [confirming, setConfirming] = useState(false);
  // After Cancel the keyboard focus goes back to the button it came from.
  const [cancelled, setCancelled] = useState(false);
  const accept = () => {
    if (proposal.kind === 'PAUSE' && !confirming) setConfirming(true);
    else onDecide(proposal, 'ACCEPTED');
  };
  return (
    <li className="ag-proposal">
      <div className="ag-proposal-head">
        <span className={`badge sc-status ${proposal.kind === 'PAUSE' ? 'paused' : 'proven'}`}>{KIND_LABEL[proposal.kind]}</span>
        <Link to={`/stock/${proposal.symbol}`} className="ag-pair">
          {pairName(proposal)}
        </Link>
      </div>
      <p className="ag-reason">{proposal.reason}</p>
      {proposal.decision ? (
        <p className={`ag-decided ${proposal.decision === 'ACCEPTED' ? 'accepted' : ''}`}>{decidedText(proposal)}</p>
      ) : confirming ? (
        <div className="ag-confirm" role="group" aria-label={`Confirm pausing ${pairName(proposal)}`}>
          <p>
            Pause {pairName(proposal)}? It keeps paper trading, but in the test book, until 20 new trades average above
            +0.05R.
          </p>
          <div className="ag-actions">
            <button className="btn btn-primary" onClick={accept} disabled={busy} autoFocus>
              {busy ? 'Pausing…' : 'Yes, pause it'}
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => {
                setConfirming(false);
                setCancelled(true);
              }}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="ag-actions">
          <button className="btn btn-primary" onClick={accept} disabled={busy} autoFocus={cancelled}>
            {busy ? 'Saving…' : ACCEPT_LABEL[proposal.kind]}
          </button>
          <button className="btn btn-secondary" onClick={() => onDecide(proposal, 'REFUSED')} disabled={busy}>
            Refuse
          </button>
        </div>
      )}
    </li>
  );
}

function ReviewBody({
  review,
  busyId,
  onDecide,
  onRetry,
  starting,
}: {
  review: Review;
  busyId: number | null;
  onDecide: (p: Proposal, d: Decision) => void;
  onRetry?: () => void;
  starting?: boolean;
}) {
  if (review.status === 'WRITING') {
    return (
      <p className="ag-writing" role="status">
        <span className="spinner" aria-hidden="true" /> The agent is writing this review. It can take up to two minutes; this
        page updates by itself.
      </p>
    );
  }
  if (review.status === 'NOT_WRITTEN') {
    return (
      <div className="alert alert-warning ag-notwritten">
        <span>No review was written. {review.failure ?? 'The reason was not recorded.'}</span>
        {onRetry && (
          <button className="btn btn-sm btn-secondary" onClick={onRetry} disabled={starting}>
            Try again
          </button>
        )}
      </div>
    );
  }
  const refused = review.dropped ?? [];
  return (
    <>
      <div className="ag-summary">
        {(review.summary ?? '')
          .split(/\n+/)
          .filter((para) => para.trim())
          .map((para, i) => (
            <p key={i}>{para}</p>
          ))}
      </div>
      <h3 className="ag-h3">Proposals</h3>
      {review.proposals.length === 0 ? (
        <p className="ag-none">The agent proposed nothing in this review.</p>
      ) : (
        <ul className="ag-proposals">
          {review.proposals.map((p) => (
            <ProposalRow key={p.id} proposal={p} busy={busyId === p.id} onDecide={onDecide} />
          ))}
        </ul>
      )}
      {refused.length > 0 && (
        <details className="ag-refused">
          <summary>
            {refused.length === 1 ? '1 proposal was' : `${refused.length} proposals were`} stopped by the checks in code
          </summary>
          <ul>
            {refused.map((d, i) => (
              <li key={i}>{d.why}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

const writtenBy = (r: Review) =>
  [
    `${r.trigger === 'SCHEDULED' ? 'Friday review' : 'Asked for'}, ${dayAndTime(r.createdAt)}`,
    r.model ? `model ${r.model}` : null,
    r.promptVersion ? `instructions ${r.promptVersion}` : null,
  ]
    .filter(Boolean)
    .join(', ');

export function Agent() {
  const [reviews, setReviews] = useState<Review[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await axios.get<Review[]>(`${API_URL}/agent/reviews`, { params: { limit: 12 } });
      setReviews(res.data);
      setError(null);
    } catch {
      setError('The reviews could not be loaded. Check that the API is running, then try again.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // While a review is being written, look again every five seconds.
  const writing = reviews?.some((r) => r.status === 'WRITING') ?? false;
  useEffect(() => {
    if (!writing) return;
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [writing, load]);

  const start = async () => {
    setStarting(true);
    setNotice(null);
    try {
      await axios.post(`${API_URL}/agent/reviews/run`);
      await load();
    } catch (e) {
      setNotice(apiMessage(e, 'The review could not be started. Try again in a minute.'));
    } finally {
      setStarting(false);
    }
  };

  const decide = async (proposal: Proposal, decision: Decision) => {
    setBusyId(proposal.id);
    setNotice(null);
    try {
      const res = await axios.post<{ effect: string }>(`${API_URL}/agent/proposals/${proposal.id}/decision`, { decision });
      setNotice(decision === 'REFUSED' ? `Refused: ${KIND_LABEL[proposal.kind].toLowerCase()} for ${pairName(proposal)}.` : res.data.effect);
      await load();
    } catch (e) {
      setNotice(apiMessage(e, 'Your answer could not be saved. Try again.'));
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const [latest, ...earlier] = reviews ?? [];

  return (
    <main className="page ag-page">
      <div className="page-header sc-header">
        <div>
          <h1 className="page-title">Agent</h1>
          <p className="page-subtitle">
            An AI reads the paper book every Friday and writes what it sees. It can propose a pause or nominate a pair. It
            cannot open a trade or change a limit, and nothing changes until you accept.
          </p>
        </div>
        {/* With no review yet, the empty state below carries this button. */}
        {reviews !== null && reviews.length > 0 && (
          <button className="btn btn-secondary" onClick={start} disabled={starting || writing}>
            {writing ? 'Writing…' : starting ? 'Starting…' : 'Write a review now'}
          </button>
        )}
      </div>

      <div aria-live="polite" className="sc-live-region">
        {notice && <div className="alert alert-info">{notice}</div>}
      </div>

      {error && (
        <div className="alert alert-error sc-error" role="alert">
          <span>{error}</span>
          <button className="btn btn-sm btn-secondary" onClick={load}>
            Try again
          </button>
        </div>
      )}

      {reviews === null && !error && (
        <div className="ag-skeleton" aria-hidden="true">
          <span className="skeleton-loader" style={{ width: '40%' }} />
          <span className="skeleton-loader" style={{ width: '96%' }} />
          <span className="skeleton-loader" style={{ width: '90%' }} />
          <span className="skeleton-loader" style={{ width: '72%' }} />
        </div>
      )}

      {reviews !== null && reviews.length === 0 && (
        <div className="card empty-state">
          <div className="empty-title">No review has been written yet</div>
          <div className="empty-subtitle">
            The agent writes one every Friday at 16:05, after the market closes. You can also ask for one now.
          </div>
          <button className="btn btn-primary" onClick={start} disabled={starting}>
            {starting ? 'Starting…' : 'Write a review now'}
          </button>
        </div>
      )}

      {latest && (
        <article className="ag-review" aria-labelledby={`review-${latest.id}`}>
          <h2 className="ag-week" id={`review-${latest.id}`}>
            {weekOf(latest.weekKey)}
          </h2>
          <p className="ag-meta">{writtenBy(latest)}</p>
          <ReviewBody review={latest} busyId={busyId} onDecide={decide} onRetry={start} starting={starting} />
        </article>
      )}

      {earlier.length > 0 && (
        <section className="ag-earlier" aria-labelledby="earlier-reviews">
          <h2 className="ag-h2" id="earlier-reviews">
            Earlier reviews
          </h2>
          {earlier.map((r) => {
            const open = r.proposals.filter((p) => !p.decision).length;
            return (
              <details key={r.id} className="ag-old">
                <summary>
                  <span className="ag-old-week">{weekOf(r.weekKey)}</span>
                  <span className="ag-old-note">
                    {r.status === 'NOT_WRITTEN'
                      ? 'not written'
                      : open > 0
                        ? `${open} waiting for your answer`
                        : `${r.proposals.length} ${r.proposals.length === 1 ? 'proposal' : 'proposals'}`}
                  </span>
                </summary>
                <p className="ag-meta">{writtenBy(r)}</p>
                <ReviewBody review={r} busyId={busyId} onDecide={decide} />
              </details>
            );
          })}
        </section>
      )}
    </main>
  );
}
