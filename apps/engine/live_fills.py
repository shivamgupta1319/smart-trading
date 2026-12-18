"""What price a LIVE paper trade is booked at — entries and stop/target exits.

The scanner used to book an entry at the close of the last completed candle (for a
daily strategy that is YESTERDAY's close) and a stop-out at exactly the stop price.
Neither is a price the trade could have got: the signal is only seen after the bar
has closed, and the exit is a market order sent when a poll notices the level broke.

Rules (IST polling scanner, paper book):
  * Entry      — the live quote when the signal is found. This is the live twin of
                 the backtest's next-bar-open entry.
  * Stop hit   — the WORSE of the stop and the live price (price is already through).
  * Target hit — the target itself, never the better live price (conservative; the
                 backtest also books the target level).
"""
from __future__ import annotations

import math


def entry_geometry_ok(is_buy: bool, entry: float, stop: float, target: float) -> tuple[bool, str]:
    """A live entry is only valid with the stop on the losing side and the target on
    the winning side — the same check `strategies/base.simulate` applies. Price can
    run past either level between the candle close and the poll that sees the signal.
    """
    if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in (entry, stop, target)) or entry <= 0:
        return False, "missing price"
    if is_buy and not (stop < entry < target):
        return False, f"live ₹{entry} is outside stop ₹{stop} .. target ₹{target}"
    if not is_buy and not (target < entry < stop):
        return False, f"live ₹{entry} is outside target ₹{target} .. stop ₹{stop}"
    return True, ""


def stop_exit_price(is_buy: bool, stop: float, live: float) -> float:
    """Booked price for a stop-out noticed at `live`: the worse of the two."""
    return min(stop, live) if is_buy else max(stop, live)


def target_exit_price(target: float) -> float:
    """Booked price for a target hit: the level, not the (better) live price."""
    return target


def target_from_entry(is_buy: bool, entry: float, stop: float, r_multiple: float) -> float:
    """The target as a fixed reward:risk multiple of the REAL entry price.

    A swing signal is found on a completed candle but the trade is entered later (the
    next bar's open in the backtest, the live quote in the scanner). A target measured
    from the signal candle's close then sits anywhere from 2R to 10R from the entry that
    was actually taken. Measured from the entry, a 3R bucket is 3R.
    """
    risk = abs(entry - stop)
    return entry + r_multiple * risk if is_buy else entry - r_multiple * risk


def swing_peak(is_buy: bool, entry: float, stored_peak: float | None, latest: float,
               bar_extremes_since_entry=()) -> float:
    """Best price a swing trade has seen since entry: the highest high for a long, the
    lowest low for a short.

    Takes the stored peak, the live price and the extremes of the daily bars AFTER the
    entry day. The bars matter: the scanner polls every couple of minutes and can miss a
    high, and a peak that was never stored (the old code stored it only when the stop
    moved) is recovered from them. The backtest trails from bar highs in the same way.
    """
    values = [float(entry), float(latest)]
    if stored_peak is not None and math.isfinite(float(stored_peak)) and float(stored_peak) > 0:
        values.append(float(stored_peak))
    values.extend(float(v) for v in bar_extremes_since_entry if v is not None and math.isfinite(float(v)))
    return max(values) if is_buy else min(values)


def chandelier_stop(is_buy: bool, peak: float, atr: float, mult: float, current_stop: float) -> float:
    """The trailing stop after a ratchet: peak ∓ mult × ATR, never looser than it was."""
    if not (atr and atr > 0):
        return current_stop
    candidate = peak - mult * atr if is_buy else peak + mult * atr
    return max(current_stop, candidate) if is_buy else min(current_stop, candidate)


def swing_breakeven_stop(is_buy: bool, entry: float, risk: float, peak: float, at_r: float | None,
                   current_stop: float) -> float:
    """Profit protection for a swing trade: once its best price has been `at_r` times the
    risk beyond the entry, the stop is never below the entry again (above, for a short).

    Why: on the live book of 2026-12-18 six trades that had been above +1.5R still had the
    stop at the original level, and three closed losers had first been above +1R. The
    chandelier trail is 5 to 8 daily ranges wide, so it does not protect a gain of that size.
    `at_r` None or 0 turns the rule off; `risk` is entry to the ORIGINAL stop, per share.
    """
    if not at_r or at_r <= 0 or not risk or risk <= 0:
        return current_stop
    reached = (peak - entry) if is_buy else (entry - peak)
    if reached < at_r * risk:
        return current_stop
    return max(current_stop, entry) if is_buy else min(current_stop, entry)


def is_stale(is_buy: bool, entry: float, risk: float, bars_held: int, last_close: float,
             stale_bars: int | None, min_r: float) -> bool:
    """A swing trade that has gone nowhere: held `stale_bars` completed daily candles or
    more and its last completed close is still below `min_r` times the risk in profit.

    Unlike the blind time-stop (which cut every trade at N days and was measured to hurt
    15 of 16 strategies), a trade that is working is left alone. None or 0 = rule off.
    """
    if not stale_bars or stale_bars <= 0 or bars_held < stale_bars or not risk or risk <= 0:
        return False
    progress = (last_close - entry) if is_buy else (entry - last_close)
    return progress < min_r * risk
