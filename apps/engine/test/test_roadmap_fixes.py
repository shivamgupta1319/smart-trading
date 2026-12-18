"""Regression tests for the v2 authenticity fixes:

  * 200-MA swing strategies no longer raise on short (walk-forward) slices.
  * BB mean-reversion intraday emits only valid-geometry trades.
  * The backtest sizes each trade to ONE portfolio slot (slot_capital), and
    reports ROI against that slot.

Run from apps/engine:  python -m pytest test/test_roadmap_fixes.py -q
"""
import os
import sys

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backtest_config import RISK  # noqa: E402
from strategies.base import BaseStrategy  # noqa: E402
from strategies.swing.golden_cross import GoldenCrossStrategy  # noqa: E402
from strategies.swing.ema200_macd import EMA200MACDStrategy  # noqa: E402
from strategies.swing.sma44_pullback import SMA44PullbackStrategy  # noqa: E402
from strategies.intraday.bb_mean_reversion_intraday import (  # noqa: E402
    BBMeanReversionIntradayStrategy,
)


def _random_ohlc(n, seed=0, freq="D"):
    rng = np.random.default_rng(seed)
    base = 100 + np.cumsum(rng.standard_normal(n) * 0.5)
    df = pd.DataFrame({
        "Open": base,
        "High": base + np.abs(rng.standard_normal(n)),
        "Low": base - np.abs(rng.standard_normal(n)),
        "Close": base + rng.standard_normal(n) * 0.2,
        "Volume": rng.integers(1000, 9000, n),
    })
    df.index = pd.date_range("2024-01-01", periods=n, freq=freq)
    return df


@pytest.mark.parametrize("Strat", [GoldenCrossStrategy, EMA200MACDStrategy, SMA44PullbackStrategy])
@pytest.mark.parametrize("n", [20, 50, 80, 199])
def test_200ma_strategies_safe_on_short_slices(Strat, n):
    """Walk-forward folds can be <200 bars; pandas_ta returns None there. The
    guard must produce a clean zero-signal frame instead of raising."""
    df = _random_ohlc(n, seed=n)
    out = Strat().generate_signals(df.copy())
    for col in ("signal", "stop_loss", "target"):
        assert col in out.columns
    assert (out["signal"] == 0).all()
    # run_backtest must not raise either (this is what 500'd /run-walk-forward).
    m = Strat().run_backtest(df.copy())
    assert m["totalTrades"] == 0


def test_bb_mean_reversion_geometry_is_valid():
    """Every emitted long must have target above entry-ish (room to the mid
    band); shorts the reverse. Invalid geometry would be silently skipped."""
    df = _random_ohlc(400, seed=7, freq="15min")
    out = BBMeanReversionIntradayStrategy().generate_signals(df.copy())
    longs = out[out["signal"] == 1]
    shorts = out[out["signal"] == -1]
    # For longs the target (mid band) must sit above the signal close.
    assert (longs["target"] > longs["Close"]).all()
    assert (longs["stop_loss"] < longs["Close"]).all()
    # For shorts the target must sit below the signal close.
    assert (shorts["target"] < shorts["Close"]).all()
    assert (shorts["stop_loss"] > shorts["Close"]).all()


def test_backtest_sizes_to_one_slot():
    """A single-cell backtest must cap notional at one slot (slot_capital) and
    report ROI against the slot, not the whole ₹1L account."""
    from backtest_config import LEVERAGE_INTRADAY
    assert RISK.slot_capital == RISK.initial_capital / RISK.max_concurrent_positions
    # Notional is capped at one slot × intraday leverage (the reworked cap), not the
    # bare slot — so a compounding cell can still deploy its leveraged notional.
    assert RISK.max_position_value == RISK.slot_capital * LEVERAGE_INTRADAY

    class _OneBuy(BaseStrategy):
        name, timeframe = "ONE_BUY", "1D"

        def generate_signals(self, df):
            df = df.copy()
            df["signal"] = 0
            df.iloc[0, df.columns.get_loc("signal")] = 1
            df["stop_loss"] = 95.0
            df["target"] = 110.0
            return df

    # entry ~100, target 110 hit on bar 2's high.
    idx = pd.date_range("2024-01-01", periods=3, freq="D")
    df = pd.DataFrame({
        "Open": [100, 100, 101], "High": [101, 102, 111],
        "Low": [99, 99, 100], "Close": [100, 101, 105],
    }, index=idx)
    sim = _OneBuy().simulate(df)
    # Sizing = min(notional, per-trade risk cap). 1D → delivery leverage 1×, notional =
    # slot_capital = 10k → notionalQty = floor(10k/entry~100) ≈ 99. Risk cap (FEAT-005):
    # riskBudget = 10k×0.02 = 200, risk/share = |entry−95| ≈ 5 → riskQty = 40, so the cap
    # binds and qty = 40. ROI denominator is still the slot, independent of qty.
    m = _OneBuy().run_backtest(df)
    assert m["totalTrades"] == 1
    # ROI denominator is the slot, so netProfit / slot_capital * 100 == roiPercentage.
    assert m["roiPercentage"] == pytest.approx(m["netProfit"] / RISK.slot_capital * 100, abs=0.01)


def test_per_trade_risk_cap_bounds_wide_stops():
    """Sizing bounds rupee-risk at fund × leverage × RISK_PER_TRADE_PCT (2% of what the
    trade may deploy), so a wide-stop trade can't out-risk a tight-stop one on the same
    fund. Mirrors the live formula in apps/api/src/common/risk.ts (parity)."""
    from backtest_config import RISK_PER_TRADE_PCT, LEVERAGE_INTRADAY, LEVERAGE_DELIVERY

    from strategies.base import position_qty  # the engine's real sizing function

    def qty(cell, lev, entry, stop, pct=RISK_PER_TRADE_PCT):
        return position_qty(cell * lev, cell * lev * pct, entry, abs(entry - stop))

    assert RISK_PER_TRADE_PCT == 0.02  # keep in lockstep with risk.ts default
    # Wide-stop swing (live open #241 IFCI·Fibonacci): notional 128 sh, cap trims to 38.
    assert qty(10000, LEVERAGE_DELIVERY, 78.00, 72.86) == 38
    # entry == stop → cap inert (no div-by-zero), falls back to notional qty.
    assert qty(10000, LEVERAGE_DELIVERY, 78.00, 78.00) == int(10000 / 78.00)
    # Cap disabled (pct huge) → qty equals the pre-feature notional qty (purely additive).
    assert qty(10000, LEVERAGE_DELIVERY, 78.00, 72.86, pct=1.0) == int(10000 / 78.00)
    # One share would risk ₹38 against a ₹10 budget: skipped (0), no longer forced to 1.
    assert qty(500, LEVERAGE_DELIVERY, 78.00, 40.00) == 0
    # One share costs more than the whole notional budget (₹33,980 vs ₹10k): skipped.
    assert qty(10000, LEVERAGE_DELIVERY, 33980.00, 32000.00) == 0
    # Exactly one share fits both bounds → 1.
    assert qty(10000, LEVERAGE_DELIVERY, 4000.00, 3800.00) == 1
    # INTRADAY (5×): the risk budget is 2% of Rs 50,000 = Rs 1,000, not Rs 200.
    assert LEVERAGE_INTRADAY == 5
    assert qty(10000, LEVERAGE_INTRADAY, 100.00, 95.00) == 200    # Rs 1,000 / Rs 5 a share
    assert qty(10000, LEVERAGE_INTRADAY, 100.00, 99.00) == 500    # stop so tight the Rs 50,000 limit binds
    assert qty(10000, LEVERAGE_INTRADAY, 4000.00, 3900.00) == 10  # Rs 1,000 / Rs 100 a share


def test_backtest_skips_a_trade_it_cannot_size():
    """The engine drops (and counts) a signal whose single share breaks the risk cap."""
    idx = pd.date_range("2024-01-01", periods=6, freq="D")
    df = pd.DataFrame({"Open": 5000.0, "High": 5050.0, "Low": 4950.0, "Close": 5000.0,
                       "Volume": 1000}, index=idx)

    class _WideStop(BaseStrategy):
        name = "WIDE_STOP_TEST"
        timeframe = "1D"

        def generate_signals(self, d):
            d = d.copy()
            d["signal"] = 0
            d.iloc[0, d.columns.get_loc("signal")] = 1
            d["stop_loss"] = 4000.0   # ₹1,000 risk per share vs a ₹200 budget
            d["target"] = 8000.0
            return d

    sim = _WideStop().simulate(df)
    assert sim["net_trades"] == []
    assert sim["skipped_unsizable"] == 1


# ── FEAT-005 Phase 4 / audit F3 — swing time-stop ─────────────────────────────

def _flat_swing_frame():
    """15 daily bars that never touch SL (90) or target (200), so only a time-stop
    can end the trade. Bar 12 opens at a distinctive 105 (the expected time-stop
    exit); the last bar closes at 90.5 (where a time-stop-less walk would mark out).
    The 98–102 range keeps ATR ≈ 4, so the chandelier trail sits at peak − 6×4 ≈ 78,
    far under the 90 stop — the trail provably never binds and can't confound this.
    """
    n = 15
    o = [100.0] * n
    o[12] = 105.0
    h = [102.0] * n
    h[12] = 106.0
    low = [98.0] * n
    low[14] = 90.4  # still above the 90 stop
    c = [100.0] * n
    c[14] = 90.5
    idx = pd.date_range("2024-01-01", periods=n, freq="D")
    return pd.DataFrame(
        {"Open": o, "High": h, "Low": low, "Close": c, "Volume": [5000] * n}, index=idx
    )


class _SwingHold(BaseStrategy):
    # Name must be a real SHORT_SWING key — _hold_bucket() resolves the bucket (and
    # hence the 10-bar time-stop) through STRATEGY_HOLD_DURATIONS.
    name, timeframe = "SMA44_Pullback", "1D"

    def generate_signals(self, df):
        df = df.copy()
        df["signal"] = 0
        df.iloc[0, df.columns.get_loc("signal")] = 1
        df["stop_loss"] = 90.0
        df["target"] = 200.0
        return df


_TIME_STOP_ON = {"SHORT_SWING": 10, "MID_SWING": 20, "LONG_POSITIONAL": 40}


def test_time_stop_is_off_by_default_like_the_live_stack(monkeypatch):
    """The code default must be what live runs with (off), or a backtest run outside
    the live containers uses a rule live does not have."""
    import backtest_config as bc

    for name in ("TIME_STOP_BARS_SHORT_SWING", "TIME_STOP_BARS_MID_SWING", "TIME_STOP_BARS_LONG_POSITIONAL"):
        if os.getenv(name) is None:
            bucket = name.removeprefix("TIME_STOP_BARS_")
            assert bc.time_stop_bars_for_bucket(bucket) is None, name


def test_time_stop_bars_for_bucket_semantics(monkeypatch):
    """INTRADAY is unbounded (15:15 square-off already ends it); 0 disables a bucket."""
    import backtest_config as bc

    monkeypatch.setattr(bc, "TIME_STOP_BARS_BY_BUCKET", {**_TIME_STOP_ON, "MID_SWING": 0})
    assert bc.time_stop_bars_for_bucket("SHORT_SWING") == 10
    assert bc.time_stop_bars_for_bucket("MID_SWING") is None
    assert bc.time_stop_bars_for_bucket("LONG_POSITIONAL") == 40
    assert bc.time_stop_bars_for_bucket("INTRADAY") is None
    assert bc.time_stop_bars_for_bucket(None) is None


def test_swing_time_stop_exits_on_the_bar_after_n(monkeypatch):
    """F3: a swing that hits neither stop nor target exits at the open of bar N+1.

    Entry is bar 1 (next_bar_entry), the SHORT_SWING stop is 10 bars, so the walk
    exits at bar 12's open (105) — NOT at the series end (90.5). This is the exact
    bar `live_scanner.auto_close_signals` fires on: the first session once 10
    completed daily candles exist after the entry date.
    """
    import backtest_config as bc

    monkeypatch.setattr(bc, "TIME_STOP_BARS_BY_BUCKET", dict(_TIME_STOP_ON))  # off by default
    df = _flat_swing_frame()
    sps = bc.slippage_per_share
    entry = 100.0 + sps(100.0)  # bar 1 open + adverse slippage

    # qty = min(notional, risk cap) — the FEAT-005 cap binds here (wide 10-pt stop).
    notional_qty = int(RISK.slot_capital * 1.0 / entry)  # 1D → delivery leverage 1×
    risk_qty = int((RISK.slot_capital * bc.RISK_PER_TRADE_PCT) / abs(entry - 90.0))
    qty = max(1, min(notional_qty, risk_qty))

    sim = _SwingHold().simulate(df)
    assert len(sim["gross_trades"]) == 1
    expected = (105.0 - sps(105.0) - entry) * qty  # exit at bar 12's OPEN
    assert sim["gross_trades"][0] == pytest.approx(expected, abs=0.01)

    # Same frame with the stop disabled → the walk runs to the series end and marks
    # to the last close (90.5), a loss. Proves the exit above is the time-stop's doing
    # and that the feature is purely additive when switched off.
    monkeypatch.setattr(bc, "TIME_STOP_BARS_BY_BUCKET", {})
    off = _SwingHold().simulate(df)
    assert len(off["gross_trades"]) == 1
    assert off["gross_trades"][0] == pytest.approx((90.5 - sps(90.5) - entry) * qty, abs=0.01)
    assert off["gross_trades"][0] < 0 < sim["gross_trades"][0]


def test_intraday_is_untouched_by_the_time_stop():
    """The time-stop is swing-only: INTRADAY still exits via the 3-phase/square-off
    path, so no bucket without a configured stop changes behaviour."""
    import backtest_config as bc

    assert "INTRADAY" not in bc.TIME_STOP_BARS_BY_BUCKET


# ── Audit 2026-07-15 F3 — persist the honest edge metrics ─────────────────────

def test_run_backtest_reports_measured_span_years():
    """spanYears must be MEASURED from the bars, not assumed per timeframe: raw ROI is
    cumulative over whatever history is stored (1D ≈ 5.1y vs 15m/5m ≈ 4.7mo), so the UI
    can only annualise honestly if the engine reports the actual span."""
    class _Noop(BaseStrategy):
        name, timeframe = "SPAN_PROBE", "1D"

        def generate_signals(self, df):
            df = df.copy()
            df["signal"] = 0
            df["stop_loss"] = 0.0
            df["target"] = 0.0
            return df

    idx = pd.date_range("2021-01-01", "2026-01-01", freq="D")
    df = pd.DataFrame({"Open": 100.0, "High": 101.0, "Low": 99.0, "Close": 100.0,
                       "Volume": 1000}, index=idx)
    assert _Noop().run_backtest(df)["spanYears"] == pytest.approx(5.0, abs=0.02)

    # Unknown rather than a wrong guess: no usable index → 0.0, and never raises
    # (a backtest must not die because the span can't be derived).
    assert _Noop().run_backtest(df.reset_index(drop=True))["spanYears"] == 0.0
    assert _Noop().run_backtest(df.iloc[:1])["spanYears"] == 0.0


def test_metrics_expose_the_edge_fields_reports_persists(monkeypatch):
    """The four edge metrics + spanYears must be present on EVERY run_backtest result —
    reports.save_report writes exactly these, and they were silently dropped before
    (F3), leaving roiPercentage as the only rankable column."""
    import backtest_config as bc

    # The frame is built so the trade ends in profit at the time-stop (off by default).
    monkeypatch.setattr(bc, "TIME_STOP_BARS_BY_BUCKET", dict(_TIME_STOP_ON))
    df = _flat_swing_frame()
    m = _SwingHold().run_backtest(df)
    for k in ("avgRMultiple", "profitFactor", "maxDrawdownPct", "expectancy",
              "spanYears", "roiPercentage", "totalTrades"):
        assert k in m, f"{k} missing from run_backtest metrics"
    assert m["totalTrades"] == 1
    # avgR is net ÷ rupees risked — sign must agree with the trade's P&L, and it is
    # NOT the ROI (different denominators: risk vs the ₹10k fund).
    assert m["avgRMultiple"] > 0
    assert m["avgRMultiple"] != m["roiPercentage"]


def test_zero_trade_cell_still_reports_every_field():
    """A 0-trade cell must not omit keys — save_report would KeyError on the UPSERT."""
    class _NoSignal(BaseStrategy):
        name, timeframe = "NO_SIGNAL", "1D"

        def generate_signals(self, df):
            df = df.copy()
            df["signal"] = 0
            df["stop_loss"] = 0.0
            df["target"] = 0.0
            return df

    m = _NoSignal().run_backtest(_flat_swing_frame())
    assert m["totalTrades"] == 0
    for k in ("avgRMultiple", "profitFactor", "maxDrawdownPct", "expectancy", "spanYears"):
        assert k in m


# ── Audit 2026-07-15 F1 — the live fetch must feed every strategy ─────────────

def test_live_fetch_covers_every_strategy_lookback():
    """The live 1D window must exceed the hungriest strategy's bar guard.

    Regression for F1, the worst defect the audit found: the scanner fetched "150d"
    (≈103 trading bars, −1 for the forming candle ≈ 102) while MTF_Alignment and
    Volume_Climax guard at 250 bars and the 200-SMA family at 200. Those strategies
    hit the guard, returned all-zeros, and could NEVER fire a live signal — 20 active
    cells sat at 0 live signals for the system's entire life while their backtests
    traded normally. Nothing failed; it was silent.

    So this asserts the invariant against the REAL guards parsed out of strategies/,
    not a copy of them: add a strategy needing more bars and this fails here rather
    than in production silence.
    """
    import re
    from pathlib import Path

    sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scanner"))
    from scanner.live_scanner import (  # noqa: E402
        MAX_STRATEGY_LOOKBACK_BARS, LIVE_PERIOD_BY_TF, TRADING_DAYS_PER_YEAR,
    )

    root = Path(__file__).resolve().parents[1] / "strategies"
    guards = {}
    for f in root.rglob("*.py"):
        for m in re.finditer(r"len\(df\)\s*<\s*(\d+)", f.read_text()):
            guards[f.name] = max(guards.get(f.name, 0), int(m.group(1)))
    assert guards, "no `len(df) < N` guards found — did the guard style change?"

    worst_file, worst = max(guards.items(), key=lambda kv: kv[1])
    assert worst <= MAX_STRATEGY_LOOKBACK_BARS, (
        f"{worst_file} needs {worst} bars but MAX_STRATEGY_LOOKBACK_BARS is "
        f"{MAX_STRATEGY_LOOKBACK_BARS}. Raise the live 1D period AND this constant, "
        f"or that strategy can never fire live."
    )

    period = LIVE_PERIOD_BY_TF["1D"]
    m = re.fullmatch(r"(\d+)(y|d)", period)
    assert m, f"unparseable 1D period {period!r}"
    n, unit = int(m.group(1)), m.group(2)
    # Calendar → trading days. yfinance periods are calendar-based; only ~69% are sessions.
    bars = n * TRADING_DAYS_PER_YEAR if unit == "y" else int(n * TRADING_DAYS_PER_YEAR / 365)
    bars -= 1  # the forming candle is dropped (df.iloc[:-1])
    assert bars > MAX_STRATEGY_LOOKBACK_BARS, (
        f"live 1D period {period!r} yields ~{bars} bars, which does not cover the "
        f"{MAX_STRATEGY_LOOKBACK_BARS}-bar guard — the F1 bug is back."
    )
    # The old value must not creep back: "150d" ≈ 102 bars was the actual bug.
    assert bars >= 2 * MAX_STRATEGY_LOOKBACK_BARS, (
        f"{period!r} ≈ {bars} bars only just clears the guard; indicators need warmup "
        f"beyond it (a 200-SMA is NaN for its first 200 bars)."
    )


# ── Audit 2026-07-15 F2 — Episodic_Pivot could never emit a signal ────────────

def test_episodic_pivot_can_emit_a_signal():
    """F2: the breakout test must run BEFORE this bar's high joins the consolidation range.

    The original code raised `consolidation_high` to include `highs[i]` and then tested
    `close > consolidation_high`, which reduces to `close[i] > high[i]` — impossible by
    OHLC definition. The strategy was mathematically incapable of a signal: 15 stored
    reports, 0 trades, ever. Nothing errored; it just silently did nothing.

    Fixture: a clean gap-and-go — big gap up, a few quiet consolidation days, then a
    close above the consolidation high. That MUST produce a signal.
    """
    from strategies.swing.episodic_pivot import EpisodicPivotStrategy

    o = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100]
    h = [101, 101, 101, 101, 101, 101, 101, 101, 101, 101]
    l = [ 99,  99,  99,  99,  99,  99,  99,  99,  99,  99]
    c = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100]
    # bar 10: gap up ~20% and hold; bars 11-13 consolidate under 126; bar 14 breaks out.
    o += [120, 123, 122, 123, 124]
    h += [125, 126, 125, 126, 130]
    l += [119, 121, 121, 122, 123]
    c += [124, 123, 123, 124, 129]   # 129 > the 126 consolidation high -> breakout
    idx = pd.date_range("2024-01-01", periods=len(o), freq="B")
    df = pd.DataFrame({"Open": o, "High": h, "Low": l, "Close": c,
                       "Volume": [10000] * len(o)}, index=idx)

    out = EpisodicPivotStrategy().generate_signals(df)
    sig = out["signal"].to_numpy()
    assert (sig > 0).any(), (
        "Episodic_Pivot emitted no signal on a textbook gap-and-go — the F2 bug is back "
        "(the breakout test is comparing close against a high that already includes this bar)."
    )
    # Geometry must be executable or simulate() discards it as invalid anyway.
    i = int(np.argmax(sig > 0))
    assert out["stop_loss"].to_numpy()[i] < df["Close"].to_numpy()[i] < out["target"].to_numpy()[i]


def test_strategy_without_a_signal_column_is_reported_not_silent():
    """A strategy that bails out on too few bars returns no `signal` column. The
    backtest flags it and the scanner warns once per cell per day (audit F1)."""
    from strategies.intraday.vwap_macd_rsi import VWAPMACDRSIStrategy as Strat
    import scanner.live_scanner as scanner

    short = _random_ohlc(20, seed=3, freq="15min")         # below its 50-bar guard
    assert "signal" not in Strat().generate_signals(short.copy()).columns
    sim = Strat().simulate(short.copy())
    assert sim["no_signal_column"] is True and sim["net_trades"] == []

    enough = _random_ohlc(200, seed=3, freq="15min")
    assert Strat().simulate(enough.copy())["no_signal_column"] is False

    scanner.cannot_evaluate.clear()
    assert scanner.warn_cannot_evaluate("TEST", "VWAP_MACD_RSI", "5m", 20) is True
    assert scanner.warn_cannot_evaluate("TEST", "VWAP_MACD_RSI", "5m", 20) is False  # once a day
    assert ("TEST", "VWAP_MACD_RSI") in scanner.cannot_evaluate



def test_swing_target_is_measured_from_the_entry_not_the_signal_close(monkeypatch):
    """Audit 2026-12-18: the signal candle closes at 110 with the stop at 90, the trade is
    entered at the next open, 100. SHORT_SWING plans 3R. From the close that is 170 (7R
    from the entry, never reached here); from the entry it is 130, reached on bar 5."""
    import backtest_config as bc
    import strategies.base as base

    df = _flat_swing_frame()
    df.iloc[0, df.columns.get_loc("Close")] = 110.0
    df.iloc[0, df.columns.get_loc("High")] = 110.0
    df.iloc[5, df.columns.get_loc("High")] = 135.0
    sps = bc.slippage_per_share
    entry = 100.0 + sps(100.0)

    sim = _SwingHold().simulate(df)
    qty = sim["trade_log"][0]["qty"]
    assert sim["trade_log"][0]["exit_ts"] == df.index[5]
    assert sim["gross_trades"][0] == pytest.approx((130.0 - sps(130.0) - entry) * qty, abs=0.01)

    # Switched off (only for a before/after comparison): the target is 170, never hit.
    monkeypatch.setattr(base, "TARGET_FROM_ENTRY", False)
    old = _SwingHold().simulate(df)
    assert old["trade_log"][0]["exit_ts"] == df.index[-1]


def _swing_rules(monkeypatch, breakeven=0.0, stale_short=0, min_r=0.5):
    import backtest_config as bc
    monkeypatch.setattr(bc, "SWING_EXIT_RULES", {
        "BREAKEVEN_AT_R": breakeven, "STALE_MIN_R": min_r,
        "STALE_BARS": {"SHORT_SWING": stale_short, "MID_SWING": 0, "LONG_POSITIONAL": 0},
    })


def test_new_swing_exit_rules_are_off_by_default():
    import backtest_config as bc
    assert bc.breakeven_at_r() is None
    assert bc.stale_exit_for_bucket("SHORT_SWING")[0] is None
    assert bc.stale_exit_for_bucket("INTRADAY")[0] is None


def test_breakeven_turns_a_round_trip_loss_into_a_flat_trade(monkeypatch):
    """Entry 100, stop 90. Bar 3 trades at 118 (+1.8R); the last bar falls to 89.
    Without the rule the trade is stopped at 90. With it (1.5R) the stop is at the
    entry from bar 4, and bar 14's fall closes the trade there."""
    import backtest_config as bc

    df = _flat_swing_frame()
    df.iloc[3, df.columns.get_loc("High")] = 118.0
    df.iloc[14, df.columns.get_loc("Low")] = 89.0
    sps = bc.slippage_per_share
    entry = 100.0 + sps(100.0)

    off = _SwingHold().simulate(df)
    qty = off["trade_log"][0]["qty"]
    assert off["gross_trades"][0] == pytest.approx((90.0 - sps(90.0) - entry) * qty, abs=0.01)

    _swing_rules(monkeypatch, breakeven=1.5)
    on = _SwingHold().simulate(df)
    # The stop is at the entry from bar 4, which opens at 100, already through it: the
    # trade is closed at that open. A loss of two slippages, not of the whole risk.
    assert on["trade_log"][0]["exit_ts"] == df.index[4]
    assert on["gross_trades"][0] == pytest.approx((100.0 - sps(100.0) - entry) * qty, abs=0.01)
    assert on["gross_trades"][0] > off["gross_trades"][0]


def test_stale_exit_closes_a_flat_trade_but_not_a_working_one(monkeypatch):
    import backtest_config as bc

    sps = bc.slippage_per_share
    entry = 100.0 + sps(100.0)
    # Flat at 100 for 10 bars (entry bar 1, so bar 11 is the 10th held): exit at bar 12's open.
    _swing_rules(monkeypatch, stale_short=10)
    df = _flat_swing_frame()
    sim = _SwingHold().simulate(df)
    qty = sim["trade_log"][0]["qty"]
    assert sim["trade_log"][0]["exit_ts"] == df.index[12]
    assert sim["gross_trades"][0] == pytest.approx((105.0 - sps(105.0) - entry) * qty, abs=0.01)

    # The same trade closing at 106 every day (+0.6R) is working: it is left to run.
    df = _flat_swing_frame()
    df["Close"] = 106.0
    df["High"] = 107.0
    sim = _SwingHold().simulate(df)
    assert sim["trade_log"][0]["exit_ts"] == df.index[-1]
