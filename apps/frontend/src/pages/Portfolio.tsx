import { useEffect, useState, useRef, useCallback } from 'react';
import axios from 'axios';
import { createChart, ColorType, type IChartApi, AreaSeries } from 'lightweight-charts';
import { API } from '../config';
import { closeTradeAtRealPrice } from '../hooks/closeTrade';

const HOLD_LABELS: Record<string, { label: string; color: string; icon: string }> = {
  INTRADAY: { label: 'Intraday', color: '#22d3ee', icon: '⏱' },
  SHORT_SWING: { label: 'Short Swing', color: '#fbbf24', icon: '📅' },
  MID_SWING: { label: 'Mid Swing', color: '#a78bfa', icon: '📆' },
  LONG_POSITIONAL: { label: 'Long Term', color: '#60a5fa', icon: '🗓' },
  UNKNOWN: { label: 'Unknown', color: '#4b5563', icon: '❓' },
};

// Mirrors MIN_TRADES_FOR_CONFIDENCE on the API (default 20) — a (stock×strategy) cell is
// only "reliable" above this many closed trades.
const CONFIDENCE_MIN_TRADES = 20;
const CONFIDENCE_COLOR: Record<string, string> = {
  HIGH: '#10b981',
  MEDIUM: '#fbbf24',
  LOW: '#4b5563',
};

interface Trade {
  id: number;
  signalId: number;
  stockId: number;
  symbol: string;
  strategyName: string;
  signalType: string;
  holdDuration: string;
  entryPrice: number;
  exitPrice: number | null;
  stopLoss: number;
  target: number;
  quantity: number;
  capitalUsed: number;
  riskAmount: number;
  pnl: number | null;
  realizedPnl: number | null;
  pnlPercent: number | null;
  outcome: string | null;
  entryTime: string;
  exitTime: string | null;
  status: string;
  notes: string | null;
  originalStopLoss: number | null;
  trailingState: string;
  remainingQty: number | null;
  peakPrice: number | null;
  cellStatusAtEntry?: string | null;
}

// Decision-grade edge metrics computed per (stock×strategy) and per strategy cell.
interface EdgeMetrics {
  trades: number;
  wins: number;
  winRate: number;
  totalPnl: number;
  avgWin: number;
  avgLoss: number;
  expectancy: number;
  avgRMultiple: number;
  profitFactor: number | null; // null until the cell has a losing trade
  maxDrawdown: number;
  cellCapital: number;
  cellRoiPct: number;
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  reliable: boolean;
}

interface PortfolioStats {
  totalTrades: number;
  openTrades: number;
  closedTrades: number;
  totalPnl: number;
  netPnl: number;
  mainBook?: { trades: number; netPnl: number; avgR?: number | null };
  // The main book split by what the market-condition rules said when each trade opened.
  switchBook?: {
    approved: { trades: number; netPnl: number; avgR: number | null };
    switchedOff: { trades: number; netPnl: number; avgR: number | null };
    judged: number;
  };
  testBook?: { trades: number; netPnl: number };
  firstTradeAt?: string | null;
  investedNow: number;
  notionalNow: number;
  openPositions: number;
  activeCells: number;
  totalDeployedBase: number;
  roiPct: number;
  winRate: number;
  wins: number;
  losses: number;
  flat?: number; // closed within the scratch band: neither won nor lost
  avgWin: number;
  avgLoss: number;
  profitFactor: number | null; // null until there is a losing trade
  bestStrategy: string;
  bestCell: ({ symbol: string; strategy: string } & EdgeMetrics) | null;
  leaderboard: ({ symbol: string; strategy: string } & EdgeMetrics)[];
  strategyBreakdown: ({ strategy: string } & EdgeMetrics)[];
  stockWiseStrategyBreakdown: ({ symbol: string; strategy: string } & EdgeMetrics)[];
  equityCurve: { time: number; value: number }[];
  holdDurationStats: Record<string, { trades: number; pnl: number }>;
  windowDays: number | null;
}

export function Portfolio() {
  const [stats, setStats] = useState<PortfolioStats | null>(null);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'ALL' | 'OPEN' | 'CLOSED'>('ALL');
  const [holdFilter, setHoldFilter] = useState<string>('ALL');
  const [livePrices, setLivePrices] = useState<Record<string, number | null>>({});
  const [activeTab, setActiveTab] = useState<'PORTFOLIO' | 'MONITORED' | 'ANALYSIS' | 'RISK'>('PORTFOLIO');
  // What simply holding NIFTY 50 returned since the first trade here.
  const [benchmark, setBenchmark] = useState<
    { status: string; return_pct: number; since: string; message?: string } | null
  >(null);
  const [configs, setConfigs] = useState<any[]>([]);
  const [windowDays, setWindowDays] = useState<number | null>(null);
  const [risk, setRisk] = useState<any | null>(null);
  const [riskLoading, setRiskLoading] = useState(false);

  useEffect(() => {
    if (activeTab !== 'RISK') return;
    setRiskLoading(true);
    axios
      .get(`${API}/api/trades/risk`)
      .then((r) => setRisk(r.data))
      .catch(() => setRisk(null))
      .finally(() => setRiskLoading(false));
  }, [activeTab]);
  const equityRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<IChartApi | null>(null);

  const fetchLivePrices = async (tradeList: Trade[]) => {
    const openTrades = tradeList.filter(t => t.status === 'OPEN');
    if (openTrades.length === 0) return;
    try {
      const symbols = Array.from(new Set(openTrades.map(t => t.symbol)));
      const r = await axios.post(`${API}/api/engine/live-prices`, { symbols });
      setLivePrices(r.data);
    } catch (e) {
      console.error('Failed to fetch live prices', e);
    }
  };

  const closeTrade = async (signalId: number, symbol: string) => {
    if (await closeTradeAtRealPrice(signalId, symbol)) fetchData();
  };

  const removeTrade = async (tradeId: number) => {
    if (!window.confirm('Are you sure you want to completely delete this trade from your journal?')) return;
    try {
      await axios.delete(`${API}/api/trades/${tradeId}`);
      fetchData();
    } catch (e) {
      console.error('Failed to remove trade', e);
    }
  };

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const statsUrl = windowDays
        ? `${API}/api/trades/stats?window=${windowDays}`
        : `${API}/api/trades/stats`;
      const [statsRes, tradesRes, configsRes] = await Promise.all([
        axios.get(statsUrl),
        // A high limit so the journal lists every trade, not only the latest 200.
        axios.get(`${API}/api/trades?limit=5000`),
        axios.get(`${API}/api/configs`),
      ]);
      setStats(statsRes.data);
      setTrades(tradesRes.data);
      setConfigs(Array.isArray(configsRes.data) ? configsRes.data : []);
      fetchLivePrices(tradesRes.data);
    } catch (e) {
      console.error('Failed to fetch portfolio data', e);
    } finally {
      setLoading(false);
    }
  }, [windowDays]);

  // What the open trades are worth at the latest prices (main book only, before exit
  // costs). Shown beside the closed result because swing losers close within days while
  // winners stay open for weeks: the closed figure alone understates the book.
  const openBook = (() => {
    const open = trades.filter((t) => t.status === 'OPEN' && t.cellStatusAtEntry !== 'PAUSED');
    let result = 0;
    let priced = 0;
    let oldest: number | null = null;
    for (const t of open) {
      const started = new Date(t.entryTime).getTime();
      if (oldest === null || started < oldest) oldest = started;
      const quote = livePrices[t.symbol] as unknown;
      const price = typeof quote === 'number' ? quote : (quote as { price?: number } | null)?.price;
      if (typeof price !== 'number' || !(price > 0)) continue;
      const qty = t.remainingQty ?? t.quantity;
      result += (t.signalType === 'BUY' ? price - t.entryPrice : t.entryPrice - price) * qty + (t.realizedPnl || 0);
      priced += 1;
    }
    return {
      count: open.length,
      priced,
      result: priced > 0 ? result : null,
      oldestDays: oldest === null ? null : Math.floor((Date.now() - oldest) / 86_400_000),
    };
  })();
  const signedRupees = (n: number) => `${n < 0 ? '−' : ''}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')}`;
  const tone = (n: number | null | undefined) => ((n ?? 0) > 0 ? 'up' : (n ?? 0) < 0 ? 'down' : 'flat');

  // The NIFTY comparison starts on the day of the first trade and is re-read with the stats.
  const firstTradeAt = stats?.firstTradeAt ?? null;
  useEffect(() => {
    if (!firstTradeAt) return;
    let cancelled = false;
    axios
      .get(`${API}/api/engine/benchmark`, { params: { since: firstTradeAt.slice(0, 10) } })
      .then((res) => {
        if (!cancelled) setBenchmark(res.data);
      })
      .catch(() => {
        if (!cancelled) setBenchmark({ status: 'unavailable', return_pct: 0, since: '', message: 'The NIFTY comparison is not available right now.' });
      });
    return () => {
      cancelled = true;
    };
  }, [firstTradeAt]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    const intervalId = setInterval(() => {
      fetchLivePrices(trades);
    }, 10000);
    return () => clearInterval(intervalId);
  }, [trades]);

  // Render equity curve chart
  useEffect(() => {
    if (!equityRef.current || !stats?.equityCurve?.length) return;

    if (chartInstanceRef.current) {
      chartInstanceRef.current.remove();
      chartInstanceRef.current = null;
    }

    const chart = createChart(equityRef.current, {
      width: equityRef.current.clientWidth,
      height: 250,
      layout: {
        background: { type: ColorType.Solid, color: '#0f1629' },
        textColor: '#94a3b8',
        fontSize: 11,
        fontFamily: "'Inter', sans-serif",
      },
      grid: {
        vertLines: { color: 'rgba(30, 45, 71, 0.3)' },
        horzLines: { color: 'rgba(30, 45, 71, 0.3)' },
      },
      rightPriceScale: { borderColor: '#1e2d47' },
      timeScale: { borderColor: '#1e2d47' },
    });
    chartInstanceRef.current = chart;

    const areaSeries = chart.addSeries(AreaSeries, {
      topColor: stats.totalPnl >= 0 ? 'rgba(16, 185, 129, 0.4)' : 'rgba(248, 113, 113, 0.4)',
      bottomColor: stats.totalPnl >= 0 ? 'rgba(16, 185, 129, 0.02)' : 'rgba(248, 113, 113, 0.02)',
      lineColor: stats.totalPnl >= 0 ? '#10b981' : '#f87171',
      lineWidth: 2,
    });
    areaSeries.setData(stats.equityCurve as any);
    chart.timeScale().fitContent();

    const handleResize = () => {
      if (equityRef.current && chartInstanceRef.current) {
        chartInstanceRef.current.applyOptions({ width: equityRef.current.clientWidth });
      }
    };
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      if (chartInstanceRef.current) {
        chartInstanceRef.current.remove();
        chartInstanceRef.current = null;
      }
    };
  }, [stats, activeTab]);

  const filteredTrades = trades.filter((t) => {
    if (filter !== 'ALL' && t.status !== filter) return false;
    if (holdFilter !== 'ALL' && t.holdDuration !== holdFilter) return false;
    return true;
  });

  // ── Monitored cells: every active (stock × strategy) pair being scanned, merged with
  // its live fund/trade metrics. Untested pairs show the ₹10k base fund + 0 trades. ──
  const cellMetricsMap = new Map<string, { symbol: string; strategy: string } & EdgeMetrics>();
  (stats?.stockWiseStrategyBreakdown ?? []).forEach((s) =>
    cellMetricsMap.set(`${s.symbol}|${s.strategy}`, s),
  );
  const monitoredCells = configs
    .map((c: any) => {
      const symbol = c.stock?.symbol ?? c.symbol ?? '—';
      const strategy = c.strategyName;
      const m = cellMetricsMap.get(`${symbol}|${strategy}`);
      return {
        id: c.id,
        symbol,
        strategy,
        timeframe: c.timeframe ?? '—',
        fund: m?.cellCapital ?? 10000,
        growth: m?.cellRoiPct ?? 0,
        trades: m?.trades ?? 0,
        wins: m?.wins ?? 0,
        winRate: m?.winRate ?? 0,
        totalPnl: m?.totalPnl ?? 0,
        avgR: m?.avgRMultiple ?? 0,
        confidence: m?.confidence ?? null,
        traded: !!m,
      };
    })
    .sort((a, b) => b.fund - a.fund);
  const monitoredFundTotal = monitoredCells.reduce((s, c) => s + c.fund, 0);
  const monitoredTradedCount = monitoredCells.filter((c) => c.traded).length;

  if (loading) {
    return (
      <div className="page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem' }}>
          <div className="spinner" style={{ width: '32px', height: '32px' }}></div>
          <p className="page-subtitle">Loading portfolio data...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="page animate-fade-in">
      <div className="page-header">
        <h1 className="page-title">💼 <span>Portfolio</span> Tracker</h1>
        <p className="page-subtitle">
          Strategy-testing lab • each stock×strategy runs its own ₹10k fund (compounding) • intraday 5× / swing 1×
        </p>
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', gap: '1rem', marginBottom: '2rem', borderBottom: '1px solid var(--border-light)', overflowX: 'auto' }}>
        <button
          className={`tab-btn ${activeTab === 'PORTFOLIO' ? 'active' : ''}`}
          style={{
            background: 'transparent',
            border: 'none',
            color: activeTab === 'PORTFOLIO' ? 'var(--cyan)' : 'var(--text-muted)',
            padding: '0.75rem 1rem',
            fontSize: '1rem',
            fontWeight: activeTab === 'PORTFOLIO' ? 600 : 400,
            borderBottom: activeTab === 'PORTFOLIO' ? '2px solid var(--cyan)' : '2px solid transparent',
            cursor: 'pointer',
            transition: 'all 0.2s ease'
          }}
          onClick={() => setActiveTab('PORTFOLIO')}
        >
          Actual Portfolio
        </button>
        <button
          className={`tab-btn ${activeTab === 'MONITORED' ? 'active' : ''}`}
          style={{
            background: 'transparent',
            border: 'none',
            color: activeTab === 'MONITORED' ? 'var(--cyan)' : 'var(--text-muted)',
            padding: '0.75rem 1rem',
            fontSize: '1rem',
            fontWeight: activeTab === 'MONITORED' ? 600 : 400,
            borderBottom: activeTab === 'MONITORED' ? '2px solid var(--cyan)' : '2px solid transparent',
            cursor: 'pointer',
            transition: 'all 0.2s ease'
          }}
          onClick={() => setActiveTab('MONITORED')}
        >
          Monitored Stocks
        </button>
        <button
          className={`tab-btn ${activeTab === 'ANALYSIS' ? 'active' : ''}`}
          style={{
            background: 'transparent',
            border: 'none',
            color: activeTab === 'ANALYSIS' ? 'var(--cyan)' : 'var(--text-muted)',
            padding: '0.75rem 1rem',
            fontSize: '1rem',
            fontWeight: activeTab === 'ANALYSIS' ? 600 : 400,
            borderBottom: activeTab === 'ANALYSIS' ? '2px solid var(--cyan)' : '2px solid transparent',
            cursor: 'pointer',
            transition: 'all 0.2s ease'
          }}
          onClick={() => setActiveTab('ANALYSIS')}
        >
          Strategy Performance Analysis
        </button>
        <button
          className={`tab-btn ${activeTab === 'RISK' ? 'active' : ''}`}
          style={{
            background: 'transparent',
            border: 'none',
            color: activeTab === 'RISK' ? 'var(--cyan)' : 'var(--text-muted)',
            padding: '0.75rem 1rem',
            fontSize: '1rem',
            fontWeight: activeTab === 'RISK' ? 600 : 400,
            borderBottom: activeTab === 'RISK' ? '2px solid var(--cyan)' : '2px solid transparent',
            cursor: 'pointer',
            transition: 'all 0.2s ease'
          }}
          onClick={() => setActiveTab('RISK')}
        >
          Risk Engine
        </button>
      </div>

      {activeTab === 'MONITORED' && (
        <div className="animate-fade-in">
          {/* Summary — reconciles to the Actual Portfolio net.
              active-cell growth + deactivated-cell P&L = portfolio net. */}
          {(() => {
            const activeGrowth = monitoredFundTotal - monitoredCells.length * 10000; // Σ active cells' realized P&L
            const portfolioNet = stats?.netPnl ?? 0;                                  // ALL closed trades (Actual Portfolio)
            const deactivated = portfolioNet - activeGrowth;                          // pruned cells still in history
            return (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', gap: '1rem', marginBottom: '0.75rem' }}>
                  <div className="metric-card">
                    <p className="metric-label">Monitored Pairs</p>
                    <p className="metric-value" style={{ fontSize: '1.3rem' }}>{monitoredCells.length}</p>
                    <p className="metric-label">{monitoredTradedCount} traded · {monitoredCells.length - monitoredTradedCount} untested</p>
                  </div>
                  <div className="metric-card">
                    <p className="metric-label">Active-Cell Growth</p>
                    <p className={`metric-value ${activeGrowth >= 0 ? 'positive' : 'negative'}`} style={{ fontSize: '1.3rem' }}>
                      {activeGrowth >= 0 ? '+' : ''}₹{Math.round(activeGrowth).toLocaleString('en-IN')}
                    </p>
                    <p className="metric-label">{monitoredTradedCount} traded active cells only</p>
                  </div>
                  <div className="metric-card">
                    <p className="metric-label">Deactivated Cells</p>
                    <p className={`metric-value ${deactivated >= 0 ? 'positive' : 'negative'}`} style={{ fontSize: '1.3rem' }}>
                      {deactivated >= 0 ? '+' : ''}₹{Math.round(deactivated).toLocaleString('en-IN')}
                    </p>
                    <p className="metric-label">pruned pairs, still in portfolio history</p>
                  </div>
                  <div className="metric-card" style={{ border: '1px solid rgba(34, 197, 94, 0.25)' }}>
                    <p className="metric-label">Portfolio Net (all trades)</p>
                    <p className={`metric-value ${portfolioNet >= 0 ? 'positive' : 'negative'}`} style={{ fontSize: '1.3rem' }}>
                      {portfolioNet >= 0 ? '+' : ''}₹{Math.round(portfolioNet).toLocaleString('en-IN')}
                    </p>
                    <p className="metric-label">matches Actual Portfolio ✓</p>
                  </div>
                </div>
                <p className="page-subtitle" style={{ marginTop: 0, marginBottom: '1.5rem', fontSize: '0.78rem' }}>
                  Reconciliation: active-cell growth ({activeGrowth >= 0 ? '+' : ''}₹{Math.round(activeGrowth).toLocaleString('en-IN')})
                  {' '}+ deactivated cells ({deactivated >= 0 ? '+' : ''}₹{Math.round(deactivated).toLocaleString('en-IN')})
                  {' '}= portfolio net ({portfolioNet >= 0 ? '+' : ''}₹{Math.round(portfolioNet).toLocaleString('en-IN')}).
                  The table below lists only the <strong>{monitoredCells.length} currently-monitored</strong> pairs — the
                  losers were pruned, so the survivors read positive; the deactivated pairs' realized P&L still sits in the
                  Actual Portfolio total.
                </p>
              </>
            );
          })()}

          {/* Monitored cells table */}
          <div className="card">
            <h3 className="card-title" style={{ marginBottom: '0.5rem' }}>📡 Monitored Stock × Strategy Cells</h3>
            <p className="page-subtitle" style={{ marginTop: 0, marginBottom: '1rem', fontSize: '0.8rem' }}>
              Every (stock × strategy) pair the scanner is watching. Each runs its own ₹10k fund (compounding),
              intraday 5× / swing 1× leverage. Untested pairs sit at the ₹10k base. Sorted by fund size.
            </p>
            {monitoredCells.length === 0 ? (
              <p className="page-subtitle" style={{ margin: 0 }}>
                No active cells — the roster is empty. Run auto-select or add pairs on the Live Scanner page.
              </p>
            ) : (
              <div className="table-wrapper">
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Symbol</th>
                      <th>Strategy</th>
                      <th>TF</th>
                      <th style={{ textAlign: 'right' }}>Fund (₹10k →)</th>
                      <th style={{ textAlign: 'right' }}>Growth</th>
                      <th style={{ textAlign: 'right' }}>Trades</th>
                      <th style={{ textAlign: 'right' }}>Win Rate</th>
                      <th style={{ textAlign: 'right' }}>Total P&L</th>
                      <th style={{ textAlign: 'right' }}>Avg R</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {monitoredCells.map((c, i) => (
                      <tr key={`mon-${c.id}`} style={{ opacity: c.traded ? 1 : 0.55 }}>
                        <td style={{ color: 'var(--text-muted)' }}>{i + 1}</td>
                        <td><span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'var(--text-primary)' }}>{c.symbol}</span></td>
                        <td><span style={{ fontFamily: 'var(--font-mono)', color: 'var(--cyan)', fontSize: '0.8rem' }}>{c.strategy}</span></td>
                        <td><span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{c.timeframe}</span></td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)' }}>₹{Math.round(c.fund).toLocaleString('en-IN')}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)', fontWeight: 700, color: c.growth >= 0 ? 'var(--green)' : 'var(--red)' }}>
                          {c.traded ? `${c.growth >= 0 ? '+' : ''}${c.growth}%` : '—'}
                        </td>
                        <td style={{ textAlign: 'right' }}>{c.trades}</td>
                        <td style={{ textAlign: 'right', color: c.trades === 0 ? 'var(--text-muted)' : c.winRate >= 50 ? 'var(--green)' : 'var(--red)' }}>
                          {c.traded ? `${c.winRate}%` : '—'}
                        </td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)', fontWeight: 600, color: c.totalPnl >= 0 ? 'var(--green)' : 'var(--red)' }}>
                          {c.traded ? `${c.totalPnl >= 0 ? '+' : ''}₹${c.totalPnl.toLocaleString('en-IN')}` : '—'}
                        </td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)', color: c.avgR >= 0 ? 'var(--green)' : 'var(--red)' }}>
                          {c.traded ? `${c.avgR >= 0 ? '+' : ''}${c.avgR}R` : '—'}
                        </td>
                        <td>
                          {c.traded && c.confidence ? (
                            <span className="badge" style={{ background: `${CONFIDENCE_COLOR[c.confidence]}22`, color: CONFIDENCE_COLOR[c.confidence], border: `1px solid ${CONFIDENCE_COLOR[c.confidence]}55` }}>
                              {c.confidence}
                            </span>
                          ) : (
                            <span className="badge" style={{ background: 'var(--bg-input)', color: 'var(--text-muted)', border: '1px solid var(--border-light)' }}>
                              UNTESTED
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === 'RISK' && (
        <div className="animate-fade-in">
          {riskLoading ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '4rem' }}><div className="spinner"></div></div>
          ) : !risk ? (
            <div className="card" style={{ padding: '2rem', textAlign: 'center' }}>
              <p className="page-subtitle">No risk data.</p>
            </div>
          ) : (
            <>
              {/* Flags */}
              {risk.flags?.length > 0 && (
                <div className="card" style={{ padding: '1rem 1.25rem', marginBottom: '1.5rem', borderLeft: '4px solid var(--red)' }}>
                  {risk.flags.map((f: string, i: number) => (
                    <p key={i} style={{ margin: '0.25rem 0', color: 'var(--red)' }}>⚠️ {f}</p>
                  ))}
                </div>
              )}
              {risk.openPositions === 0 && (!risk.flags || risk.flags.length === 0) && (
                <div className="card" style={{ padding: '1rem 1.25rem', marginBottom: '1.5rem' }}>
                  <p className="page-subtitle" style={{ margin: 0 }}>No open positions — book is flat (zero risk deployed).</p>
                </div>
              )}

              {/* Top metrics */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', gap: '1rem', marginBottom: '2rem' }}>
                <div className="metric-card">
                  <p className="metric-label">Open Positions</p>
                  <p className="metric-value">{risk.openPositions}</p>
                  <p className="metric-label">₹{Number(risk.deployedBase).toLocaleString('en-IN')} deployed base</p>
                </div>
                <div className="metric-card">
                  <p className="metric-label">Margin Used</p>
                  <p className="metric-value">₹{Number(risk.marginUsed).toLocaleString('en-IN')}</p>
                  <p className="metric-label">{risk.marginUsedPct}% of base · ₹{Number(risk.notional).toLocaleString('en-IN')} notional</p>
                </div>
                <div className="metric-card">
                  <p className="metric-label">Total Heat (risk-at-stop)</p>
                  <p className="metric-value" style={{ color: risk.heatPct > 6 ? 'var(--red)' : 'var(--text-primary)' }}>₹{Number(risk.totalHeat).toLocaleString('en-IN')}</p>
                  <p className="metric-label">{risk.heatPct}% of deployed base</p>
                </div>
                <div className="metric-card">
                  <p className="metric-label">Notional Deployed</p>
                  <p className="metric-value">₹{Number(risk.notional).toLocaleString('en-IN')}</p>
                </div>
              </div>

              {/* Sector concentration */}
              {risk.sectorConcentration?.length > 0 && (
                <div style={{ marginBottom: '2rem' }}>
                  <h3 style={{ marginBottom: '1rem' }}>Sector Concentration</h3>
                  <div className="table-container">
                    <table className="data-table">
                      <thead><tr><th>Sector</th><th style={{ textAlign: 'right' }}>Exposure</th><th style={{ textAlign: 'right' }}>% of Book</th></tr></thead>
                      <tbody>
                        {risk.sectorConcentration.map((s: any, i: number) => (
                          <tr key={i}>
                            <td>{s.sector}</td>
                            <td style={{ textAlign: 'right' }}>₹{Number(s.exposure).toLocaleString('en-IN')}</td>
                            <td style={{ textAlign: 'right' }} className={s.pctOfBook > 40 ? 'negative' : ''}>{s.pctOfBook}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Per-position */}
              {risk.positions?.length > 0 && (
                <div>
                  <h3 style={{ marginBottom: '1rem' }}>Open Positions</h3>
                  <div className="table-container">
                    <table className="data-table">
                      <thead><tr><th>Symbol</th><th>Strategy</th><th>Sector</th><th style={{ textAlign: 'right' }}>Qty</th><th style={{ textAlign: 'right' }}>Notional</th><th style={{ textAlign: 'right' }}>Margin</th><th style={{ textAlign: 'right' }}>Risk @ Stop</th></tr></thead>
                      <tbody>
                        {risk.positions.map((p: any, i: number) => (
                          <tr key={i}>
                            <td><span className="stock-symbol" style={{ fontWeight: 600 }}>{p.symbol}</span></td>
                            <td>{p.strategy}</td>
                            <td>{p.sector}</td>
                            <td style={{ textAlign: 'right' }}>{p.qty}</td>
                            <td style={{ textAlign: 'right' }}>₹{Number(p.exposure).toLocaleString('en-IN')}</td>
                            <td style={{ textAlign: 'right' }}>₹{Number(p.margin).toLocaleString('en-IN')}</td>
                            <td style={{ textAlign: 'right', color: 'var(--red)' }}>₹{Number(p.riskAtStop).toLocaleString('en-IN')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Summary cards */}
      {stats && activeTab === 'PORTFOLIO' && (
        <>
          <div className="sc-books">
            <div className="sc-book">
              <span className="sc-book-name">Main book</span>
              <span className={`sc-book-pnl mono ${stats.netPnl > 0 ? 'up' : stats.netPnl < 0 ? 'down' : 'flat'}`}>
                {stats.netPnl < 0 ? '−' : ''}₹{Math.abs(Math.round(stats.netPnl)).toLocaleString('en-IN')}
              </span>
              <span className="sc-book-note">
                {stats.mainBook?.trades ?? stats.closedTrades} closed trades, after costs. Every figure on this page is the main book.
              </span>
            </div>
            <div className="sc-book">
              <span className="sc-book-name">Open trades</span>
              <span className={`sc-book-pnl mono ${tone(openBook.result)}`}>
                {openBook.result === null ? '–' : signedRupees(openBook.result)}
              </span>
              <span className="sc-book-note">
                {openBook.count === 0
                  ? 'No trade is open.'
                  : openBook.result === null
                    ? `${openBook.count} open. Waiting for prices.`
                    : `${openBook.count} open at the latest prices, before exit costs${openBook.priced < openBook.count ? ` (${openBook.priced} priced)` : ''}. The oldest has been open ${openBook.oldestDays} ${openBook.oldestDays === 1 ? 'day' : 'days'}.`}
              </span>
            </div>
            {!windowDays && (
              <div className="sc-book">
                <span className="sc-book-name">Closed and open together</span>
                <span className={`sc-book-pnl mono ${openBook.result === null ? 'flat' : tone(stats.netPnl + openBook.result)}`}>
                  {openBook.result === null ? '–' : signedRupees(stats.netPnl + openBook.result)}
                </span>
                <span className="sc-book-note">
                  The fairest single figure. Losing swing trades close within days and winning ones stay open for weeks, so closed trades alone look worse than the book is.
                </span>
              </div>
            )}
            <div className="sc-book">
              <span className="sc-book-name">Test book</span>
              <span className={`sc-book-pnl mono ${(stats.testBook?.netPnl ?? 0) > 0 ? 'up' : (stats.testBook?.netPnl ?? 0) < 0 ? 'down' : 'flat'}`}>
                {(stats.testBook?.netPnl ?? 0) < 0 ? '−' : ''}₹{Math.abs(Math.round(stats.testBook?.netPnl ?? 0)).toLocaleString('en-IN')}
              </span>
              <span className="sc-book-note">
                {(stats.testBook?.trades ?? 0) === 0
                  ? 'Empty. It only collects trades taken while a pair is paused, and none has been taken so far. A pair with the status "Testing" trades in the main book.'
                  : `${stats.testBook?.trades} trades taken while a pair was paused. Kept apart from the main book.`}
              </span>
            </div>
            <div className="sc-book">
              <span className="sc-book-name">Switch-approved</span>
              <span className={`sc-book-pnl mono ${(stats.switchBook?.approved.netPnl ?? 0) > 0 ? 'up' : (stats.switchBook?.approved.netPnl ?? 0) < 0 ? 'down' : 'flat'}`}>
                {(stats.switchBook?.approved.netPnl ?? 0) < 0 ? '−' : ''}₹{Math.abs(Math.round(stats.switchBook?.approved.netPnl ?? 0)).toLocaleString('en-IN')}
              </span>
              <span className="sc-book-note">
                {!stats.switchBook || stats.switchBook.judged === 0
                  ? 'The main book without the trades the market-condition rules would have skipped. No closed trade has been judged by the rules yet.'
                  : stats.switchBook.switchedOff.trades === 0
                    ? `The rules have judged ${stats.switchBook.judged} closed trades and would have skipped none, so this equals the main book.`
                    : `The main book without the ${stats.switchBook.switchedOff.trades} trades the market-condition rules would have skipped (those made ${stats.switchBook.switchedOff.netPnl < 0 ? '−' : ''}₹${Math.abs(Math.round(stats.switchBook.switchedOff.netPnl)).toLocaleString('en-IN')}). The rules get control only if this stays ahead.`}
              </span>
            </div>
            <div className="sc-book">
              <span className="sc-book-name">Just holding NIFTY 50</span>
              <span className={`sc-book-pnl mono ${benchmark?.status === 'ok' ? (benchmark.return_pct > 0 ? 'up' : benchmark.return_pct < 0 ? 'down' : 'flat') : 'flat'}`}>
                {benchmark?.status === 'ok' ? `${benchmark.return_pct > 0 ? '+' : benchmark.return_pct < 0 ? '−' : ''}${Math.abs(benchmark.return_pct).toFixed(2)}%` : '–'}
              </span>
              <span className="sc-book-note">
                {benchmark?.status === 'ok'
                  ? `Since ${new Date(benchmark.since).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}, the first trade here. A strategy has to beat this to be worth running.`
                  : !stats.firstTradeAt
                    ? 'Shown once the first trade is taken.'
                    : benchmark?.message || 'Loading the index…'}
              </span>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', gap: '1rem', marginBottom: '2rem' }}>
            <div className="metric-card">
              <p className="metric-label">Net P&L (realized)</p>
              <p className={`metric-value ${stats.netPnl >= 0 ? 'positive' : 'negative'}`} style={{ fontSize: '1.3rem' }}>
                {stats.netPnl >= 0 ? '+' : ''}₹{stats.netPnl.toLocaleString('en-IN')}
              </p>
              <p className={`metric-label ${stats.roiPct >= 0 ? 'positive' : 'negative'}`}>
                {stats.roiPct >= 0 ? '+' : ''}{stats.roiPct}% on ₹{stats.totalDeployedBase.toLocaleString('en-IN')} base
              </p>
            </div>
            <div className="metric-card">
              <p className="metric-label">Invested Now</p>
              <p className="metric-value" style={{ fontSize: '1.3rem' }}>
                ₹{stats.investedNow.toLocaleString('en-IN')}
              </p>
              <p className="metric-label">
                {stats.openPositions} open · {stats.activeCells} cells
                {stats.notionalNow != null ? ` · ₹${stats.notionalNow.toLocaleString('en-IN')} notional` : ''}
              </p>
            </div>
            <div className="metric-card">
              <p className="metric-label">Win Rate</p>
              <p className="metric-value highlight" style={{ fontSize: '1.3rem' }}>
                {stats.winRate}%
              </p>
              <p className="metric-label">
                {stats.wins} of {stats.wins + stats.losses + (stats.flat ?? 0)} closed trades won
              </p>
            </div>
            <div className="metric-card">
              <p className="metric-label">Profit Factor</p>
              {stats.profitFactor === null ? (
                <>
                  <p className="metric-value" style={{ fontSize: '1.3rem', color: 'var(--text-secondary)' }}>—</p>
                  <p className="metric-label">Needs a losing trade to work out</p>
                </>
              ) : (
                <>
                  <p className={`metric-value ${stats.profitFactor >= 1 ? 'positive' : 'negative'}`} style={{ fontSize: '1.3rem' }}>
                    {stats.profitFactor}
                  </p>
                  <p className="metric-label">Won ÷ lost. Above 1 is profitable</p>
                </>
              )}
            </div>
            <div className="metric-card">
              <p className="metric-label">Active / Total</p>
              <p className="metric-value" style={{ fontSize: '1.3rem' }}>
                <span style={{ color: 'var(--cyan)' }}>{stats.openTrades}</span>
                <span style={{ color: 'var(--text-muted)' }}> / </span>
                {stats.totalTrades}
              </p>
            </div>
          </div>

          {/* Secondary stats row */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', gap: '1rem', marginBottom: '2rem' }}>
            <div className="metric-card" style={{ background: 'var(--bg-input)' }}>
              <p className="metric-label">Won / Lost / Flat</p>
              <p className="metric-value" style={{ fontSize: '1.1rem' }}>
                <span style={{ color: 'var(--green)' }}>{stats.wins}</span>
                <span style={{ color: 'var(--text-muted)' }}> / </span>
                <span style={{ color: 'var(--red)' }}>{stats.losses}</span>
                <span style={{ color: 'var(--text-muted)' }}> / </span>
                <span style={{ color: 'var(--text-secondary)' }}>{stats.flat ?? 0}</span>
              </p>
              <p className="metric-label">Flat: closed within 0.1R of zero</p>
            </div>
            <div className="metric-card" style={{ background: 'var(--bg-input)' }}>
              <p className="metric-label">Avg Win</p>
              <p className="metric-value positive" style={{ fontSize: '1.1rem' }}>+₹{stats.avgWin}</p>
            </div>
            <div className="metric-card" style={{ background: 'var(--bg-input)' }}>
              <p className="metric-label">Avg Loss</p>
              {stats.losses === 0 ? (
                <p className="metric-value" style={{ fontSize: '1.1rem', color: 'var(--text-secondary)' }}>No losses yet</p>
              ) : (
                <p className="metric-value negative" style={{ fontSize: '1.1rem' }}>-₹{stats.avgLoss}</p>
              )}
            </div>
            <div className="metric-card" style={{ background: 'var(--bg-input)' }}>
              <p className="metric-label">Best Strategy</p>
              <p className="metric-value highlight" style={{ fontSize: '0.9rem' }}>{stats.bestStrategy}</p>
            </div>
            <div className="metric-card" style={{ background: 'var(--bg-input)', border: '1px solid rgba(34, 197, 94, 0.2)' }}>
              <p className="metric-label">🔒 Saved by Trailing</p>
              <p className="metric-value" style={{ fontSize: '1.1rem' }}>
                {(() => {
                  const saved = trades.filter(t => {
                    if (t.status !== 'CLOSED' || !t.trailingState || t.trailingState === 'INITIAL') return false;
                    if (t.outcome !== 'WIN' && t.outcome !== 'BREAKEVEN') return false;
                    
                    if (t.exitPrice !== null && t.target !== null) {
                      const hitTarget = t.signalType === 'BUY' ? t.exitPrice >= t.target : t.exitPrice <= t.target;
                      if (hitTarget) return false;
                    }
                    return true;
                  }).length;
                  return (
                    <span style={{ color: saved > 0 ? 'var(--green)' : 'var(--text-muted)' }}>
                      {saved} trade{saved !== 1 ? 's' : ''}
                    </span>
                  );
                })()}
              </p>
            </div>
          </div>
        </>
      )}

      {stats && activeTab === 'ANALYSIS' && (
        <>
          {/* Equity Curve + Hold Duration Breakdown */}
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '1.5rem', marginBottom: '2rem' }}>
            <div className="card">
              <h3 className="card-title" style={{ marginBottom: '1rem' }}>Equity Curve</h3>
              {stats.equityCurve.length > 0 ? (
                <div ref={equityRef} style={{ borderRadius: 'var(--radius-sm)', overflow: 'hidden' }}></div>
              ) : (
                <div className="empty-state" style={{ padding: '2rem' }}>
                  <p className="empty-subtitle">No closed trades yet — equity curve will appear after your first trade closes.</p>
                </div>
              )}
            </div>

            <div className="card">
              <h3 className="card-title" style={{ marginBottom: '1rem' }}>Hold Duration Breakdown</h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                {Object.entries(stats.holdDurationStats).map(([key, val]) => {
                  const info = HOLD_LABELS[key] || HOLD_LABELS.UNKNOWN;
                  return (
                    <div key={key} style={{
                      display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                      padding: '0.75rem', background: 'var(--bg-input)', borderRadius: 'var(--radius-sm)',
                      border: `1px solid ${info.color}30`,
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <span>{info.icon}</span>
                        <span style={{ color: info.color, fontWeight: 600, fontSize: '0.85rem' }}>{info.label}</span>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <p style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-primary)' }}>{val.trades} trades</p>
                        <p style={{ fontSize: '0.8rem', color: val.pnl >= 0 ? 'var(--green)' : 'var(--red)', fontFamily: 'var(--font-mono)' }}>
                          {val.pnl >= 0 ? '+' : ''}₹{val.pnl.toFixed(0)}
                        </p>
                      </div>
                    </div>
                  );
                })}
                {Object.keys(stats.holdDurationStats).length === 0 && (
                  <p className="page-subtitle" style={{ textAlign: 'center', padding: '1rem' }}>No data yet</p>
                )}
              </div>
            </div>
          </div>

          {/* Strategy Performance */}
          {stats.strategyBreakdown.length > 0 && (
            <div className="card" style={{ marginBottom: '2rem' }}>
              <h3 className="card-title" style={{ marginBottom: '1rem' }}>Strategy Performance</h3>
              <div className="table-wrapper">
                <table>
                  <thead>
                    <tr>
                      <th>Strategy</th>
                      <th>Trades</th>
                      <th>Wins</th>
                      <th>Win Rate</th>
                      <th>Total P&L</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.strategyBreakdown.map((s) => (
                      <tr key={s.strategy}>
                        <td><span style={{ fontFamily: 'var(--font-mono)', color: 'var(--cyan)', fontWeight: 600 }}>{s.strategy}</span></td>
                        <td>{s.trades}</td>
                        <td>{s.wins}</td>
                        <td>
                          <span style={{ color: s.winRate >= 50 ? 'var(--green)' : 'var(--red)' }}>
                            {s.winRate}%
                          </span>
                        </td>
                        <td>
                          <span style={{ color: s.totalPnl >= 0 ? 'var(--green)' : 'var(--red)', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>
                            {s.totalPnl >= 0 ? '+' : ''}₹{s.totalPnl.toLocaleString('en-IN')}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Leaderboard — best (stock × strategy) cells by fund growth */}
          <div className="card" style={{ marginBottom: '2rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <h3 className="card-title" style={{ margin: 0 }}>🏆 Leaderboard — best stock × strategy</h3>
              <div style={{ display: 'flex', gap: '0.4rem' }}>
                {([['All', null], ['90d', 90], ['30d', 30]] as const).map(([label, days]) => (
                  <button
                    key={label}
                    onClick={() => setWindowDays(days)}
                    className="tab-btn"
                    style={{
                      padding: '0.3rem 0.7rem', borderRadius: '6px', cursor: 'pointer',
                      border: '1px solid var(--border-light)', fontSize: '0.8rem',
                      background: windowDays === days ? 'var(--cyan)' : 'transparent',
                      color: windowDays === days ? '#000' : 'var(--text-muted)',
                    }}
                  >{label}</button>
                ))}
              </div>
            </div>
            <p className="page-subtitle" style={{ marginTop: 0, marginBottom: '1rem', fontSize: '0.8rem' }}>
              Each cell trades its own ₹10k fund (compounding). Ranked by fund growth among reliable
              pairs (≥ {CONFIDENCE_MIN_TRADES} trades){windowDays ? ` over the last ${windowDays} days` : ''}.
            </p>
            {stats.leaderboard && stats.leaderboard.length > 0 ? (
              <div className="table-wrapper">
                <table>
                  <thead>
                    <tr>
                      <th>#</th><th>Symbol</th><th>Strategy</th>
                      <th style={{ textAlign: 'right' }}>Fund (₹10k →)</th>
                      <th style={{ textAlign: 'right' }}>Growth</th>
                      <th style={{ textAlign: 'right' }}>Avg R</th>
                      <th style={{ textAlign: 'right' }}>Win Rate</th>
                      <th style={{ textAlign: 'right' }}>Trades</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.leaderboard.slice(0, 15).map((s, i) => (
                      <tr key={`lb-${s.symbol}-${s.strategy}`}>
                        <td style={{ color: 'var(--text-muted)' }}>{i + 1}</td>
                        <td><span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}>{s.symbol}</span></td>
                        <td><span style={{ fontFamily: 'var(--font-mono)', color: 'var(--cyan)' }}>{s.strategy}</span></td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)' }}>₹{s.cellCapital.toLocaleString('en-IN')}</td>
                        <td style={{ textAlign: 'right', color: s.cellRoiPct >= 0 ? 'var(--green)' : 'var(--red)', fontFamily: 'var(--font-mono)', fontWeight: 700 }}>
                          {s.cellRoiPct >= 0 ? '+' : ''}{s.cellRoiPct}%
                        </td>
                        <td style={{ textAlign: 'right', color: s.avgRMultiple >= 0 ? 'var(--green)' : 'var(--red)', fontFamily: 'var(--font-mono)' }}>
                          {s.avgRMultiple >= 0 ? '+' : ''}{s.avgRMultiple}R
                        </td>
                        <td style={{ textAlign: 'right' }}>{s.winRate}%</td>
                        <td style={{ textAlign: 'right' }}>{s.trades}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="page-subtitle" style={{ margin: 0 }}>
                No reliable cells yet — need ≥ {CONFIDENCE_MIN_TRADES} closed trades per pair. Keep forward-testing.
              </p>
            )}
          </div>

          {/* Stock-wise Strategy Performance — decision-grade edge metrics */}
          {stats.stockWiseStrategyBreakdown && stats.stockWiseStrategyBreakdown.length > 0 && (
            <div className="card" style={{ marginBottom: '2rem' }}>
              <h3 className="card-title" style={{ marginBottom: '0.5rem' }}>Stock-wise Strategy Performance</h3>
              <p className="page-subtitle" style={{ marginTop: 0, marginBottom: '1rem', fontSize: '0.8rem' }}>
                Rank by <strong>Avg R</strong> and <strong>Expectancy</strong> among <strong>reliable</strong> pairs
                (≥ {CONFIDENCE_MIN_TRADES} trades). Low-confidence rows are dimmed — don't trust real money to them yet.
              </p>
              <div className="table-wrapper">
                <table>
                  <thead>
                    <tr>
                      <th>Symbol</th>
                      <th>Strategy</th>
                      <th style={{ textAlign: 'right' }}>Trades</th>
                      <th style={{ textAlign: 'right' }}>Win Rate</th>
                      <th style={{ textAlign: 'right' }}>Expectancy</th>
                      <th style={{ textAlign: 'right' }}>Avg R</th>
                      <th style={{ textAlign: 'right' }}>Profit Factor</th>
                      <th style={{ textAlign: 'right' }}>Max DD</th>
                      <th style={{ textAlign: 'right' }}>Total P&L</th>
                      <th>Confidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.stockWiseStrategyBreakdown.map((s) => (
                      <tr key={`${s.symbol}-${s.strategy}`} style={{ opacity: s.reliable ? 1 : 0.45 }}>
                        <td><span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'var(--text-primary)' }}>{s.symbol}</span></td>
                        <td><span style={{ fontFamily: 'var(--font-mono)', color: 'var(--cyan)', fontWeight: 600 }}>{s.strategy}</span></td>
                        <td style={{ textAlign: 'right' }}>{s.trades}</td>
                        <td style={{ textAlign: 'right', color: s.winRate >= 50 ? 'var(--green)' : 'var(--red)' }}>{s.winRate}%</td>
                        <td style={{ textAlign: 'right', color: s.expectancy >= 0 ? 'var(--green)' : 'var(--red)', fontFamily: 'var(--font-mono)' }}>
                          {s.expectancy >= 0 ? '+' : ''}₹{s.expectancy.toLocaleString('en-IN')}
                        </td>
                        <td style={{ textAlign: 'right', color: s.avgRMultiple >= 0 ? 'var(--green)' : 'var(--red)', fontFamily: 'var(--font-mono)', fontWeight: 700 }}>
                          {s.avgRMultiple >= 0 ? '+' : ''}{s.avgRMultiple}R
                        </td>
                        <td style={{ textAlign: 'right', color: s.profitFactor === null ? 'var(--text-secondary)' : s.profitFactor >= 1 ? 'var(--green)' : 'var(--red)', fontFamily: 'var(--font-mono)' }}>{s.profitFactor === null ? '—' : s.profitFactor}</td>
                        <td style={{ textAlign: 'right', color: 'var(--red)', fontFamily: 'var(--font-mono)' }}>-₹{s.maxDrawdown.toLocaleString('en-IN')}</td>
                        <td style={{ textAlign: 'right' }}>
                          <span style={{ color: s.totalPnl >= 0 ? 'var(--green)' : 'var(--red)', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>
                            {s.totalPnl >= 0 ? '+' : ''}₹{s.totalPnl.toLocaleString('en-IN')}
                          </span>
                        </td>
                        <td>
                          <span className="badge" style={{ background: `${CONFIDENCE_COLOR[s.confidence]}22`, color: CONFIDENCE_COLOR[s.confidence], border: `1px solid ${CONFIDENCE_COLOR[s.confidence]}55` }}>
                            {s.confidence}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* Trade History */}
      {activeTab === 'PORTFOLIO' && (
        <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.75rem' }}>
          <h3 className="card-title" style={{ margin: 0 }}>Trade Journal</h3>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            {(['ALL', 'OPEN', 'CLOSED'] as const).map((f) => (
              <button
                key={f}
                className={`btn btn-sm ${filter === f ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setFilter(f)}
              >
                {f === 'ALL' ? 'All' : f === 'OPEN' ? '🟢 Open' : '⬜ Closed'}
              </button>
            ))}
            <select
              className="form-select"
              style={{ padding: '0.35rem 0.75rem', fontSize: '0.8rem', width: 'auto' }}
              value={holdFilter}
              onChange={(e) => setHoldFilter(e.target.value)}
            >
              <option value="ALL">All Durations</option>
              <option value="INTRADAY">⏱ Intraday</option>
              <option value="SHORT_SWING">📅 Short Swing</option>
              <option value="MID_SWING">📆 Mid Swing</option>
              <option value="LONG_POSITIONAL">🗓 Long Term</option>
            </select>
          </div>
        </div>

        {filteredTrades.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">📋</div>
            <p className="empty-title">No trades yet</p>
            <p className="empty-subtitle">
              Trades will appear here when the live scanner generates signals.
            </p>
          </div>
        ) : (
          <div className="table-wrapper">
            <table>
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Type</th>
                  <th>Symbol</th>
                  <th>Strategy</th>
                  <th>Duration</th>
                  <th>Qty</th>
                  <th>Entry ₹</th>
                  <th>Target ₹</th>
                  <th>Stop Loss ₹</th>
                  <th>Exit ₹</th>
                  <th>P&L</th>
                  <th>Outcome</th>
                  <th>Time</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredTrades.map((t) => {
                  const hold = HOLD_LABELS[t.holdDuration] || HOLD_LABELS.UNKNOWN;
                  return (
                    <tr key={t.id}>
                      <td>
                        <span className={`badge ${t.status === 'OPEN' ? 'badge-active' : 'badge-closed'}`}>
                          {t.status}
                        </span>
                      </td>
                      <td>
                        <span className={`badge ${t.signalType === 'BUY' ? 'badge-buy' : 'badge-sell'}`}>
                          {t.signalType}
                        </span>
                      </td>
                      <td>
                        <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'var(--text-primary)' }}>
                          {t.symbol}
                        </span>
                      </td>
                      <td>
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.8rem', color: 'var(--cyan)' }}>
                          {t.strategyName}
                        </span>
                      </td>
                      <td>
                        <span className="badge" style={{
                          background: `${hold.color}20`,
                          color: hold.color,
                          border: `1px solid ${hold.color}40`,
                          fontSize: '0.65rem',
                        }}>
                          {hold.icon} {hold.label}
                        </span>
                      </td>
                      <td>
                        <span className="mono" style={{ fontSize: '0.85rem' }}>
                          {t.remainingQty !== null && t.remainingQty < t.quantity ? `${t.remainingQty}/${t.quantity}` : t.quantity}
                        </span>
                      </td>
                      <td>
                        <span className="mono" style={{ fontSize: '0.85rem' }}>₹{t.entryPrice.toFixed(2)}</span>
                      </td>
                      <td>
                        <span className="mono" style={{ fontSize: '0.85rem', color: 'var(--green)' }}>₹{t.target.toFixed(2)}</span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                          <span className="mono" style={{ fontSize: '0.85rem', color: 'var(--red)' }}>₹{t.stopLoss.toFixed(2)}</span>
                          {t.originalStopLoss != null && Math.abs(t.originalStopLoss - t.stopLoss) > 0.01 && (
                            <span className="mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }} title="The stop this trade was planned with, before it was moved">
                              planned ₹{t.originalStopLoss.toFixed(2)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        {(() => {
                          let exitPriceToDisplay = t.exitPrice;
                          let isLivePrice = false;
                          if (t.status === 'OPEN') {
                             const priceData = livePrices[t.symbol];
                             const livePrice = priceData ? (typeof priceData === 'object' ? (priceData as any).price : priceData) : null;
                             if (livePrice) {
                               exitPriceToDisplay = livePrice;
                               isLivePrice = true;
                             }
                          }
                          
                          return exitPriceToDisplay ? (
                            <div style={{ display: 'flex', flexDirection: 'column' }}>
                              <span className="mono" style={{ fontSize: '0.85rem' }}>₹{exitPriceToDisplay.toFixed(2)}</span>
                              {isLivePrice && <span style={{ fontSize: '0.65rem', color: 'var(--cyan)' }}>Live</span>}
                            </div>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>—</span>
                          );
                        })()}
                      </td>
                      <td>
                        {(() => {
                          let pnlToDisplay = t.pnl;
                          let pnlPercentToDisplay = t.pnlPercent;
                          let isLivePnl = false;
                          
                          if (t.status === 'OPEN') {
                             const priceData = livePrices[t.symbol];
                             const livePrice = priceData ? (typeof priceData === 'object' ? (priceData as any).price : priceData) : null;
                             if (livePrice) {
                               const remQty = t.remainingQty !== null ? t.remainingQty : t.quantity;
                               const realized = t.realizedPnl || 0;
                               const unrealized = t.signalType === 'BUY' 
                                 ? (livePrice - t.entryPrice) * remQty 
                                 : (t.entryPrice - livePrice) * remQty;
                               
                               pnlToDisplay = unrealized + realized;
                               pnlPercentToDisplay = (pnlToDisplay / (t.quantity * t.entryPrice)) * 100;
                               isLivePnl = true;
                             }
                          }

                          return pnlToDisplay !== null ? (
                            <div>
                              <span style={{
                                fontFamily: 'var(--font-mono)',
                                fontWeight: 700,
                                color: pnlToDisplay >= 0 ? 'var(--green)' : 'var(--red)',
                                fontSize: '0.85rem',
                              }}>
                                {pnlToDisplay >= 0 ? '+' : ''}₹{pnlToDisplay.toFixed(0)}
                              </span>
                              <br />
                              <span style={{
                                fontSize: '0.7rem',
                                color: (pnlPercentToDisplay || 0) >= 0 ? 'var(--green)' : 'var(--red)',
                              }}>
                                {(pnlPercentToDisplay || 0) >= 0 ? '+' : ''}{(pnlPercentToDisplay || 0).toFixed(2)}%
                              </span>
                              {isLivePnl && <span style={{ fontSize: '0.65rem', color: 'var(--cyan)' }}>Live</span>}
                            </div>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>—</span>
                          );
                        })()}
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                          <span className={`badge ${t.outcome === 'WIN' ? 'badge-buy' : t.outcome === 'LOSS' ? 'badge-sell' : t.status === 'OPEN' ? 'badge-active' : ''}`}>
                            {t.outcome || (t.status === 'OPEN' ? '⏳ Open' : 'BREAKEVEN')}
                          </span>
                          {t.status === 'CLOSED' && t.trailingState && t.trailingState !== 'INITIAL' && (
                            <span style={{
                              fontSize: '0.6rem',
                              padding: '0.1rem 0.35rem',
                              borderRadius: '3px',
                              fontWeight: 600,
                              ...(t.trailingState === 'BREAKEVEN' ? { color: '#22c55e', background: '#22c55e15' } :
                                 t.trailingState === 'PROFIT_LOCK' ? { color: '#f59e0b', background: '#f59e0b15' } :
                                 t.trailingState === 'REVERSAL_EXIT' ? { color: '#ef4444', background: '#ef444415' } :
                                 { color: '#64748b', background: '#64748b15' })
                            }}>
                              {t.trailingState === 'BREAKEVEN' ? '🔒 BE Exit' :
                               t.trailingState === 'PROFIT_LOCK' ? '💰 Lock Exit' :
                               t.trailingState === 'REVERSAL_EXIT' ? '⚠️ Reversal' :
                               t.trailingState}
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ color: 'var(--text-muted)', fontSize: '0.78rem' }}>
                        {new Date(t.entryTime).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).toLowerCase()}
                        <br/>
                        <span style={{ fontSize: '0.65rem' }}>
                          {new Date(t.entryTime).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}
                        </span>
                        {t.status === 'OPEN' && (() => {
                          const days = Math.floor((Date.now() - new Date(t.entryTime).getTime()) / 86_400_000);
                          return days >= 1 ? (
                            <span style={{ display: 'block', fontSize: '0.65rem', whiteSpace: 'nowrap' }}>
                              open {days} {days === 1 ? 'day' : 'days'}
                            </span>
                          ) : null;
                        })()}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                          {t.status === 'OPEN' && (
                            <button 
                              className="btn btn-danger btn-sm" 
                              style={{ padding: '0.25rem 0.5rem', fontSize: '0.7rem' }}
                              onClick={() => closeTrade(t.signalId, t.symbol)}
                            >
                              Close
                            </button>
                          )}
                          <button
                            className="btn btn-sm"
                            style={{ 
                              padding: '0.25rem 0.5rem', 
                              fontSize: '0.7rem', 
                              background: 'transparent',
                              border: '1px solid var(--border-light)',
                              color: 'var(--text-muted)'
                            }}
                            onClick={() => removeTrade(t.id)}
                            title="Remove Trade"
                          >
                            🗑
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      )}
    </div>
  );
}
