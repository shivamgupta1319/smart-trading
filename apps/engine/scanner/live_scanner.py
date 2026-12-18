"""Live Scanner — polls yfinance every 60s during NSE market hours and fires signals.

Implements a 3-Layer Smart Exit System:
  Layer 1 (Breakeven):    At 50% of target distance → SL moves to entry price
  Layer 2 (Profit Lock):  At 75% of target distance → SL locks 40% of unrealized profit
  Layer 3 (Reversal):     At 80%+ of target distance → detect reversal candle patterns → exit early
"""
import os
import time
import httpx
import pandas as pd
import pandas_ta as ta
import yfinance as yf
from datetime import datetime, time as dtime, timezone, date
import pytz
from sqlalchemy import text
from dotenv import load_dotenv

load_dotenv()

# Bring db engine in scope
import sys
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
from db.client import engine
from strategies import STRATEGY_REGISTRY, STRATEGY_HOLD_DURATIONS
from backtest_config import TARGET_FROM_ENTRY, breakeven_at_r, stale_exit_for_bucket, target_r_for_bucket
from entry_limits import candle_length, entry_allowed, intraday_entry_time_ok, limits_for_bucket
from live_fills import (
    swing_breakeven_stop, chandelier_stop, entry_geometry_ok, is_stale, stop_exit_price, swing_peak,
    target_exit_price, target_from_entry,
)
from data_checks import back_adjust
from market_calendar import is_trading_day, session_is_live
from market_condition import aligned, breadth_pct, direction_from_moves, move_from_day_open
# Shared intraday-exit primitives — same source of truth the backtest models.
from intraday_exits import (
    calculate_progress,
    detect_reversal,
    MIN_QTY_FOR_PARTIAL,
    REVERSAL_ZONE_START,
)

NESTJS_URL = os.getenv("NESTJS_SIGNAL_URL", "http://localhost:3000/api/signals/new")
# Shared API key sent to the NestJS API (no-op when unset / API auth disabled).
NEST_HEADERS = {"x-api-key": os.getenv("API_KEY")} if os.getenv("API_KEY") else {}
IST = pytz.timezone("Asia/Kolkata")


def _signals_base() -> str:
    return NESTJS_URL.replace("/signals/new", "/signals")


def book_partial(signal_id, percent, exit_price, reason) -> bool:
    """Book a partial exit and RECONCILE: only return True if the API confirms it.
    Prevents the scanner's in-memory state from advancing past a failed PATCH."""
    try:
        r = httpx.patch(
            f"{_signals_base()}/{signal_id}/partial-close",
            json={"percent": percent, "exitPrice": exit_price, "reason": reason},
            headers=NEST_HEADERS, timeout=10,
        )
        if r.status_code == 200:
            return True
        print(f"    ⚠️ partial-close #{signal_id} failed: HTTP {r.status_code} — will retry next poll")
        return False
    except Exception as e:
        print(f"    [ERROR] partial-close #{signal_id}: {e} — will retry next poll")
        return False


def close_trade(signal_id, exit_price) -> bool:
    try:
        r = httpx.patch(
            f"{_signals_base()}/{signal_id}/close",
            json={"exitPrice": exit_price}, headers=NEST_HEADERS, timeout=10,
        )
        if r.status_code == 200:
            return True
        print(f"    ⚠️ close #{signal_id} failed: HTTP {r.status_code} — will retry next poll")
        return False
    except Exception as e:
        print(f"    [ERROR] close #{signal_id}: {e} — will retry next poll")
        return False
MARKET_OPEN = dtime(9, 15)
MARKET_CLOSE = dtime(15, 30)
POLL_INTERVAL = 100  # seconds
# Pause after each candle DOWNLOAD (one per stock and timeframe per cycle). It used to
# be a fixed 1s per cell, so a 400-cell roster spent almost 7 minutes a cycle sleeping
# and open trades were only checked that often.
FETCH_PAUSE_SECONDS = 0.5
# A completed daily candle does not change during the day, so the two years of daily
# candles a swing pair needs are fetched once and reused for this long. Without it a
# roster of a few hundred swing pairs spent every pass downloading the same history, and
# open trades were checked only once per pass.
DAILY_CANDLES_MAX_AGE_SECONDS = int(os.getenv("DAILY_CANDLES_MAX_AGE_SECONDS", "1800"))
_daily_candles: dict = {}   # symbol -> (time.monotonic() when fetched, candles)


def candles_for_scan(symbol: str, timeframe: str, cache: dict) -> pd.DataFrame:
    """The candles to evaluate for one stock and timeframe in this pass.

    `cache` holds what this pass already fetched. Daily candles are also kept between
    passes for DAILY_CANDLES_MAX_AGE_SECONDS; intraday candles are fetched every pass.
    An empty result is never kept, so a failed download is retried on the next pass.
    """
    key = (symbol, timeframe)
    if key in cache:
        return cache[key]
    if timeframe == "1D":
        kept = _daily_candles.get(symbol)
        if kept and time.monotonic() - kept[0] < DAILY_CANDLES_MAX_AGE_SECONDS:
            cache[key] = kept[1]
            return kept[1]
    df = fetch_live_candles(symbol, timeframe)
    time.sleep(FETCH_PAUSE_SECONDS)  # be gentle on the data source, per download
    cache[key] = df
    if timeframe == "1D" and not df.empty:
        _daily_candles[symbol] = (time.monotonic(), df)
    return df

# ── Smart Trailing SL Configuration ──
# Phase triggers (50%/75%) and REVERSAL_ZONE_START (80%) now live in
# `intraday_exits` so the backtest models the exact same thresholds.
BREAKEVEN_THRESHOLD = 0.50   # Move SL to breakeven at 50% of target distance
PROFIT_LOCK_THRESHOLD = 0.75 # Lock profit at 75% of target distance
PROFIT_LOCK_PERCENT = 0.40   # Lock 40% of unrealized profit

# Track trailing state per signal to avoid redundant API calls
# {signal_id: "INITIAL" | "BREAKEVEN" | "PROFIT_LOCK"}
trailing_state_cache = {}


def is_market_open() -> bool:
    """Inside the session hours of a day the exchange is trading (holidays included: see
    market_calendar.py). Whether prices are actually moving is `market_is_live`."""
    now = datetime.now(IST)
    return is_trading_day(now.date()) and MARKET_OPEN <= now.time() <= MARKET_CLOSE


# The second check: is the index actually trading right now? Asked at most once every
# LIVE_CHECK_SECONDS; a "yes" is trusted for that long, a "no" is asked again next pass.
LIVE_CHECK_SECONDS = 600
_live_state = {"checked": 0.0, "live": False}


def newest_index_candle() -> datetime | None:
    """Time (IST, naive) of the NIFTY's newest 5-minute candle, or None."""
    try:
        df = yf.download("^NSEI", period="1d", interval="5m", progress=False, auto_adjust=True)
        if df.empty:
            return None
        return _ist_naive(df).index[-1].to_pydatetime()
    except Exception as e:
        print(f"  [WARN] could not read the index to confirm the market is trading: {e}")
        return None


def market_is_live() -> bool:
    """Whether the market is trading right now, from the index's newest candle. A stopped
    feed, a special closure or a holiday the calendar does not know all read as "no"."""
    if _live_state["live"] and time.monotonic() - _live_state["checked"] < LIVE_CHECK_SECONDS:
        return True
    now = datetime.now(IST).replace(tzinfo=None)
    _live_state["live"] = session_is_live(newest_index_candle(), now)
    _live_state["checked"] = time.monotonic()
    return _live_state["live"]


def get_active_configs():
    with engine.connect() as conn:
        rows = conn.execute(text("""
            SELECT ac.id, ac."stockId", ac."strategyName", ac.timeframe, s.symbol
            FROM "ActiveConfiguration" ac
            JOIN "Stock" s ON s.id = ac."stockId"
            WHERE s."isActive" = true
        """)).fetchall()
    return rows


# Longest lookback any strategy needs before it will emit a signal: MTF_Alignment and
# Volume_Climax guard at 250 bars, the 200-SMA family (SMA44_Pullback, EMA200_MACD,
# Golden_Cross) at 200. test_live_fetch_covers_every_strategy_lookback pins this to the
# real guards in strategies/, so adding a hungrier strategy fails the build rather than
# going quietly dead in live.
MAX_STRATEGY_LOOKBACK_BARS = 250
# ~252 NSE trading days per calendar year — for checking a yfinance period covers the above.
TRADING_DAYS_PER_YEAR = 252

# The 1D window MUST exceed MAX_STRATEGY_LOOKBACK_BARS or the hungry strategies hit their
# `len(df) < N` guard, silently return all-zeros, and can NEVER fire a live signal. That is
# exactly what happened: "150d" ≈ 103 trading bars (−1 for the forming candle ≈ 102) vs a
# 200–250 bar need, so 20 active cells produced 0 live signals for the system's entire life
# while their backtests traded happily (audit 2026-07-15 F1). "2y" ≈ 500 bars leaves room
# for indicator warmup on top of the guard — a 200-SMA is NaN for its first 200 bars, so
# clearing the guard alone is not enough for the newest bar to carry a valid value.
LIVE_PERIOD_BY_TF = {"1D": "2y", "15m": "10d", "5m": "5d"}


def fetch_live_candles(symbol: str, timeframe: str) -> pd.DataFrame:
    yf_symbol = symbol if symbol.endswith(".NS") else symbol + ".NS"
    interval_map = {"1D": "1d", "15m": "15m", "5m": "5m"}

    interval = interval_map.get(timeframe, "15m")
    period = LIVE_PERIOD_BY_TF.get(timeframe, "10d")

    df = yf.download(yf_symbol, period=period, interval=interval, progress=False, auto_adjust=True)
    if df.empty:
        return df

    # Use previous complete candle (not the currently forming one)
    df = df.iloc[:-1]
    df.columns = ['Open', 'High', 'Low', 'Close', 'Volume']
    # Scale prices before a reviewed demerger so indicators see one continuous series,
    # the same adjustment backtests get when they load stored history.
    return back_adjust(_ist_naive(df), symbol)


def _ist_naive(df: pd.DataFrame) -> pd.DataFrame:
    """IST clock-time index with no timezone (what data_checks and stored history use)."""
    if isinstance(df.index, pd.DatetimeIndex) and df.index.tz is not None:
        df = df.copy()
        df.index = df.index.tz_convert("Asia/Kolkata").tz_localize(None)
    return df


def cell_activity_today(stock_id: int, strategy_name: str, now_ist: datetime):
    """(trades this cell entered today, when its last trade closed) for the entry limits.

    Read from the Trade table, not scanner memory, so the limits survive a restart.
    `Trade.entryTime` / `exitTime` are stored UTC-naive; both sides are converted so
    the caller works in IST-naive time, like the backtest's bar index.
    """
    day_start_utc = (
        now_ist.replace(hour=0, minute=0, second=0, microsecond=0)
        .astimezone(timezone.utc).replace(tzinfo=None)
    )
    with engine.connect() as conn:
        row = conn.execute(text("""
            SELECT COUNT(*) FILTER (WHERE "entryTime" >= :day_start),
                   MAX("exitTime")
            FROM "Trade"
            WHERE "stockId" = :stock_id AND "strategyName" = :strategy
        """), {"day_start": day_start_utc, "stock_id": stock_id, "strategy": strategy_name}).fetchone()
    trades_today = int(row[0] or 0)
    last_exit = row[1]
    if last_exit is not None:
        last_exit = last_exit.replace(tzinfo=timezone.utc).astimezone(IST).replace(tzinfo=None)
    return trades_today, last_exit


# The market's condition, stamped on every signal (see market_condition.py). `direction` and
# `breadth` are refreshed at the end of each scan from the candles that scan downloaded, so a
# signal carries the reading from the cycle before it (about two minutes old). `regime` is
# NIFTY on daily bars, refreshed every half hour.
market_state = {"regime": None, "direction": None, "breadth": None, "regime_checked": 0.0}
REGIME_REFRESH_SECONDS = 1800


def refresh_market_state(cache: dict) -> None:
    """Update market_state from this cycle's candles. Never raises: a failed reading
    leaves the label empty rather than stopping the scan."""
    try:
        per_symbol = {}
        for (symbol, timeframe), df in cache.items():
            if timeframe in ("15m", "5m") and symbol not in per_symbol:
                move = move_from_day_open(df)
                if move is not None:
                    per_symbol[symbol] = move
        moves = list(per_symbol.values())
        market_state["direction"], _ = direction_from_moves(moves)
        market_state["breadth"] = breadth_pct(moves) if market_state["direction"] else None
    except Exception as e:
        print(f"  [WARN] market direction not updated: {e}")
    if time.monotonic() - market_state["regime_checked"] >= REGIME_REFRESH_SECONDS:
        market_state["regime_checked"] = time.monotonic()
        try:
            from routers.regime import INDEX_SYMBOL, _classify, _load_yf
            market_state["regime"] = _classify(_load_yf(INDEX_SYMBOL, is_index=True))["regime"]
        except Exception as e:
            print(f"  [WARN] market regime not updated: {e}")


def india_vix_now() -> float | None:
    """India VIX for the label on a new trade (cached five minutes). Never raises."""
    try:
        from routers.indexes import india_vix
        return india_vix()
    except Exception as e:
        print(f"  [WARN] India VIX not read: {e}")
        return None


# Newest candle each cell has already been evaluated on: {(symbol, tf, strategy): timestamp}.
last_evaluated = {}
# How many just-completed candles to look back over when a cycle ran long.
MAX_CATCHUP_BARS = 3


def pick_signal_row(df: pd.DataFrame, previously_seen, max_catchup: int = MAX_CATCHUP_BARS):
    """The candle to act on, or None.

    First evaluation of a cell (previously_seen is None): only the newest completed
    candle — never replay history on start-up. After that: the most recent signal
    among candles completed since the last evaluation, looking back at most
    `max_catchup` candles. The entry is still priced at the live quote and dropped
    if price has already left stop..target, so a slightly older signal is safe.
    """
    if df.empty or 'signal' not in df.columns:
        return None
    if previously_seen is None:
        window = df.iloc[[-1]]
    else:
        window = df[df.index > previously_seen].tail(max_catchup)
    hits = window[window['signal'].fillna(0) != 0]
    return hits.iloc[-1] if not hits.empty else None


# Cells whose strategy could not evaluate today: {(symbol, strategy): date warned}.
cannot_evaluate = {}


def warn_cannot_evaluate(symbol: str, strategy_name: str, timeframe: str, bars: int) -> bool:
    """Record (and print once per day) that a cell's strategy produced no `signal`
    column. Returns True when this call printed the warning."""
    today = datetime.now(IST).date()
    key = (symbol, strategy_name)
    first_today = cannot_evaluate.get(key) != today
    cannot_evaluate[key] = today
    if first_today:
        print(f"  ⚠️ CANNOT EVALUATE {symbol} ({strategy_name}, {timeframe}): strategy returned no "
              f"signal column from {bars} bars — this cell is NOT being scanned.")
    return first_today


def check_and_fire_signal(config, cache, last_fired_times):
    stock_id = config[1]
    strategy_name = config[2]
    timeframe = config[3]
    symbol = config[4]

    if strategy_name not in STRATEGY_REGISTRY:
        print(f"  [WARN] Unknown strategy: {strategy_name}")
        return

    strategy = STRATEGY_REGISTRY[strategy_name]

    try:
        df = candles_for_scan(symbol, timeframe, cache)
        
        if df.empty or len(df) < 30:
            print(f"  [INFO] {symbol}: insufficient data ({len(df)} bars)")
            return

        bars = len(df)
        df = strategy.generate_signals(df)
        if 'signal' not in df.columns:
            # The strategy gave up before producing signals (usually its minimum-bars
            # guard). Treating that as "no signal" is how 20 cells sat silent for the
            # system's whole life (audit F1) — so say it, once per cell per day.
            warn_cannot_evaluate(symbol, strategy_name, timeframe, bars)
            return
        df = strategy._apply_bucket_target(df)  # bucket reward:risk override (matches backtest)
        # Look at every candle completed since this cell was last evaluated, not just
        # the newest one: a scan cycle can outlast a 5-minute candle, and a signal on
        # a candle that completed mid-cycle used to be lost (the backtest takes it).
        seen_key = (symbol, timeframe, strategy_name)
        previously_seen = last_evaluated.get(seen_key)
        last_evaluated[seen_key] = df.index[-1]
        latest = pick_signal_row(df, previously_seen)
        if latest is None:
            print(f"  [INFO] {symbol} ({strategy_name}): No signal")
            return
        candle_time = latest.name
            
        # Prevent duplicate signals for the exact same candle. Keyed per STRATEGY:
        # keyed on (symbol, timeframe) alone, one strategy firing on a candle
        # silently blocked every other strategy on that stock and timeframe.
        fired_key = (symbol, timeframe, strategy_name)
        last_fired = last_fired_times.get(fired_key)
        if last_fired == candle_time:
            print(f"  [INFO] {symbol} ({strategy_name}): Signal already fired for this candle")
            return

        hold_duration = STRATEGY_HOLD_DURATIONS.get(strategy_name, "UNKNOWN")
        
        now_ist = datetime.now(IST)
        if hold_duration == "INTRADAY":
            # Entry window, and only a candle that completed today inside it: the
            # catch-up window reaches back into yesterday's last candles after a night,
            # and into the 09:15-09:30 candles when scanning starts at 09:30.
            ok, why = intraday_entry_time_ok(candle_time + candle_length(timeframe), now_ist.replace(tzinfo=None))
            if not ok:
                print(f"  [INFO] {symbol} ({strategy_name}): Skipped INTRADAY signal ({why})")
                return

        signal_type = "BUY" if latest['signal'] == 1 else "SELL"
        # Long-only for swing/positional (equity delivery can't hold shorts overnight).
        # base._apply_bucket_target already zeroes these, but guard here too.
        if signal_type == "SELL" and hold_duration != "INTRADAY":
            print(f"  [INFO] {symbol} ({strategy_name}): Dropped SELL for non-intraday ({hold_duration}) — long-only")
            return

        # Per-cell entry limits (daily cap + cooldown) — same rule the backtest applies.
        limits = limits_for_bucket(hold_duration)
        if limits is not None:
            now_naive = now_ist.replace(tzinfo=None)
            trades_today, last_exit = cell_activity_today(stock_id, strategy_name, now_ist)
            allowed, why = entry_allowed(limits, trades_today, last_exit, now_naive)
            if not allowed:
                print(f"  [INFO] {symbol} ({strategy_name}): entry blocked — {why}")
                last_fired_times[fired_key] = candle_time
                return
        # Book the entry at the LIVE quote, not the old candle close (for a 1D
        # strategy that close is yesterday's). No quote → no trade this poll; the
        # candle is not marked fired, so the next poll tries again.
        live_price = get_live_price(symbol)
        if not live_price:
            print(f"  [INFO] {symbol} ({strategy_name}): signal seen but no live price — retrying next poll")
            last_evaluated[seen_key] = previously_seen  # so the next poll sees this candle again
            return
        entry_price = round(float(live_price), 2)
        stop_loss = round(float(latest.get('stop_loss', latest['Close'] * 0.98)), 2)
        target = round(float(latest.get('target', latest['Close'] * 1.04)), 2)
        # Swing buckets: the planned reward:risk is measured from the price actually
        # paid, not from the signal candle's close (the backtest does the same).
        bucket_r = target_r_for_bucket(hold_duration)
        if TARGET_FROM_ENTRY and bucket_r is not None:
            target = round(target_from_entry(signal_type == "BUY", entry_price, stop_loss, bucket_r), 2)
        ok, why = entry_geometry_ok(signal_type == "BUY", entry_price, stop_loss, target)
        if not ok:
            print(f"  [INFO] {symbol} ({strategy_name}): signal dropped — {why}")
            last_fired_times[fired_key] = candle_time
            return
        payload = {
            "stockId": stock_id,
            "strategyName": strategy_name,
            "signalType": signal_type,
            "entryPrice": entry_price,
            "stopLoss": stop_loss,
            "target": target,
            "holdDuration": STRATEGY_HOLD_DURATIONS.get(strategy_name, "UNKNOWN"),
            # The market's condition as this trade is opened (labels only; nothing is blocked).
            "marketRegime": market_state["regime"],
            "marketDirection": market_state["direction"],
            "marketBreadthPct": market_state["breadth"],
            "alignedWithMarket": aligned(signal_type, market_state["direction"]),
            "indiaVix": india_vix_now(),
        }

        print(f"  🚨 SIGNAL: {signal_type} {symbol} @ ₹{payload['entryPrice']} ({strategy_name})")
        response = httpx.post(NESTJS_URL, json=payload, headers=NEST_HEADERS, timeout=10)
        if response.status_code >= 400:
            # e.g. 400 when one share cannot fit the risk cap — say why, don't claim success.
            print(f"  ⚠️ NestJS rejected the signal ({response.status_code}): {response.text[:200]}")
        else:
            print(f"  ✅ Posted to NestJS: {response.status_code}")
        
        # Mark this candle as fired
        last_fired_times[fired_key] = candle_time

    except Exception as e:
        print(f"  [ERROR] {symbol}: {e}")


def get_live_price(symbol: str) -> float:
    # Routes to the configured broker (Dhan/Upstox) when available, else yfinance.
    try:
        from brokers import get_live_price as _broker_live_price
        q = _broker_live_price(symbol)
        if q and q.get("price"):
            return q["price"]
        return None
    except Exception as e:
        print(f"  [ERROR] fetching live price for {symbol}: {e}")
        return None


def get_recent_candles(symbol: str, n: int = 10) -> pd.DataFrame:
    """Fetch the most recent N completed 15m candles for intraday reversal detection."""
    yf_symbol = symbol if symbol.endswith(".NS") else symbol + ".NS"
    try:
        df = yf.download(yf_symbol, period="5d", interval="15m", progress=False, auto_adjust=True)
        if df.empty:
            return df
        df = df.iloc[:-1]  # Exclude currently forming candle
        df.columns = ['Open', 'High', 'Low', 'Close', 'Volume']
        return df.tail(n)
    except Exception as e:
        print(f"  [ERROR] fetching recent candles for {symbol}: {e}")
        return pd.DataFrame()


def get_recent_daily_candles(symbol: str, n: int = 30) -> pd.DataFrame:
    """Most recent N completed DAILY candles — for the swing/mid/long ATR chandelier
    trail. The 15m series from get_recent_candles is the wrong timeframe for a daily
    trail (a length-14 ATR on ~10 rows is all-NaN, so the trail silently never moves)."""
    yf_symbol = symbol if symbol.endswith(".NS") else symbol + ".NS"
    try:
        df = yf.download(yf_symbol, period="90d", interval="1d", progress=False, auto_adjust=True)
        if df.empty:
            return df
        df = df.iloc[:-1]  # Exclude today's still-forming candle
        df.columns = ['Open', 'High', 'Low', 'Close', 'Volume']
        return df.tail(n)
    except Exception as e:
        print(f"  [ERROR] fetching recent daily candles for {symbol}: {e}")
        return pd.DataFrame()


def entry_date_ist(entry_time_raw) -> date | None:
    """IST calendar date of a trade's entry, from the API's ISO timestamp.

    The API serialises `Trade.entryTime` as UTC ISO ('...Z'); the swing time-stop
    counts DAILY candles, whose index is IST trading days, so the two must be
    compared in the same zone. Returns None if unparseable (caller skips the stop
    rather than guessing a date and closing a trade early).
    """
    if not entry_time_raw:
        return None
    try:
        dt = datetime.fromisoformat(str(entry_time_raw).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(IST).date()
    except (TypeError, ValueError):
        return None


def update_trailing_sl(signal_id: int, new_sl: float, state: str, peak_price: float = None):
    """Send PATCH request to NestJS to update the trailing stop loss."""
    base_url = NESTJS_URL.replace('/signals/new', '/signals')
    payload = {
        "newStopLoss": round(new_sl, 2),
        "trailingState": state,
    }
    if peak_price is not None:
        payload["peakPrice"] = round(peak_price, 2)
    
    try:
        r = httpx.patch(f"{base_url}/{signal_id}/update-sl", json=payload, headers=NEST_HEADERS, timeout=10)
        if r.status_code == 200:
            print(f"    ✅ Trailing SL updated: #{signal_id} → ₹{new_sl:.2f} ({state})")
        else:
            print(f"    ⚠️ Trailing SL update failed: {r.status_code}")
    except Exception as e:
        print(f"    [ERROR] updating trailing SL: {e}")


def auto_close_signals(cache):
    """
    Smart 3-Phase exit system:
    - Phase 1 (0-49%): Original SL
    - Phase 2 (50-74%): SL to Breakeven, book 35%
    - Phase 3 (75-99%): Trail SL below candle lows, book 35%
    - Reversal Detection (>=80%): Exit remaining on volume exhaustion
    """
    api_url = NESTJS_URL.replace("/signals/new", "/signals/active")
    now_time = datetime.now(IST).time()
    is_square_off_time = now_time >= dtime(15, 15)

    try:
        r = httpx.get(api_url, headers=NEST_HEADERS, timeout=10)
        if r.status_code != 200:
            return
        active_signals = r.json()
        
        for sig in active_signals:
            symbol = sig.get('stock', {}).get('symbol') or sig.get('symbol')
            if not symbol:
                continue
            
            latest_price = get_live_price(symbol)
            if not latest_price:
                continue
            
            trade = sig.get('trade')
            if not trade or trade['status'] != 'OPEN':
                continue
            
            qty = int(trade['quantity'])
            remaining_qty = int(trade.get('remainingQty', qty))
            
            if remaining_qty == 0:
                continue
            
            entry = float(trade['entryPrice'])
            sl = float(trade['stopLoss'])
            tp = float(sig['target'])
            is_buy = trade['signalType'] == 'BUY'
            signal_id = sig['id']
            
            current_state = trade.get('trailingState', "INITIAL")
            progress = calculate_progress(entry, tp, latest_price, is_buy)
            
            should_close = False
            exit_price = latest_price
            close_reason = ""
            
            recent_df = get_recent_candles(symbol)
            if not recent_df.empty:
                prev_low = recent_df['Low'].iloc[-2] if len(recent_df) >= 2 else recent_df['Low'].iloc[-1]
                prev_high = recent_df['High'].iloc[-2] if len(recent_df) >= 2 else recent_df['High'].iloc[-1]
            else:
                prev_low = latest_price
                prev_high = latest_price
            
            # NOTE: gate every transition on the state at the START of this poll
            # (`original_state`) and use elif, so a single poll advances AT MOST
            # one phase. The old code mutated current_state then re-checked it in
            # the same poll, cascading INITIAL→PHASE2→PHASE3 and booking 70% at
            # one price. Partials are also reconciled: SL/state only advance if
            # the partial-close PATCH actually succeeded.
            original_state = current_state
            hold_duration = sig.get('holdDuration') or "UNKNOWN"

            if hold_duration == "INTRADAY":
                # ── INTRADAY: 3-phase partial booking + breakeven + trail + reversal ──
                # ── PHASE 1 -> PHASE 2 (50%+): SL to breakeven, book 35% ──
                if original_state == "INITIAL" and progress >= 0.50:
                    booked = True
                    if qty >= MIN_QTY_FOR_PARTIAL:
                        print(f"  💰 PHASE 2 PARTIAL: {symbol} — Booking 35% at {progress*100:.0f}%")
                        booked = book_partial(signal_id, 0.35, latest_price, "Phase 2 Partial (50% Target)")
                    if booked:
                        be_sl = entry + (entry * 0.001) if is_buy else entry - (entry * 0.001)
                        sl_better = (is_buy and be_sl > sl) or (not is_buy and be_sl < sl)
                        new_sl = be_sl if sl_better else sl
                        update_trailing_sl(signal_id, new_sl, "PHASE2", latest_price)
                        sl = new_sl
                        current_state = "PHASE2"

                # ── PHASE 2 -> PHASE 3 (75%+): trail below candle, book another 35% ──
                elif original_state == "PHASE2" and progress >= 0.75:
                    booked = True
                    if qty >= MIN_QTY_FOR_PARTIAL:
                        print(f"  💰 PHASE 3 PARTIAL: {symbol} — Booking 35% at {progress*100:.0f}%")
                        booked = book_partial(signal_id, 0.35, latest_price, "Phase 3 Partial (75% Target)")
                    if booked:
                        trail_sl = prev_low - (prev_low * 0.001) if is_buy else prev_high + (prev_high * 0.001)
                        sl_better = (is_buy and trail_sl > sl) or (not is_buy and trail_sl < sl)
                        new_sl = trail_sl if sl_better else sl
                        update_trailing_sl(signal_id, new_sl, "PHASE3", latest_price)
                        sl = new_sl
                        current_state = "PHASE3"

                # PHASE 3 TRAILING (update SL with candle lows)
                if current_state == "PHASE3":
                    trail_sl = prev_low - (prev_low * 0.001) if is_buy else prev_high + (prev_high * 0.001)
                    sl_better = (is_buy and trail_sl > sl) or (not is_buy and trail_sl < sl)
                    if sl_better:
                        update_trailing_sl(signal_id, trail_sl, "PHASE3", latest_price)
                        sl = trail_sl

                # LAYER 3: Reversal Detection (80%+)
                if progress >= REVERSAL_ZONE_START and not should_close:
                    if not recent_df.empty:
                        is_reversal, reason = detect_reversal(recent_df, is_buy)
                        if is_reversal:
                            should_close = True
                            exit_price = latest_price
                            close_reason = f"REVERSAL DETECTED ({reason}) at {progress*100:.0f}%"

            else:
                # ── SWING / MID / LONG: ATR chandelier trailing stop, no partials,
                # no reversal. Exit happens below at the fixed target OR trailed SL.
                stored_peak = float(trade.get('peakPrice') or entry)
                atr_val = None
                # DAILY ATR — not the 15m recent_df — so the chandelier trail matches
                # the backtest (SWING_TRAIL_ATR_PERIOD on daily bars). Previously this
                # read the 15m series and produced an all-NaN ATR, so the trail was dead.
                from backtest_config import (
                    trail_mult_for_bucket, SWING_TRAIL_ATR_PERIOD, time_stop_bars_for_bucket,
                )
                # n=90 (not the 30 default): LONG_POSITIONAL's time-stop counts up to
                # 40 bars, so a 30-bar window could never reach it.
                daily_df = get_recent_daily_candles(symbol, n=90)
                entry_day = entry_date_ist(trade.get('entryTime'))
                # The peak is the best price since entry, from the daily bars after the
                # entry day as well as this poll: a high between two polls, or one from
                # before the peak was being stored, still counts (as in the backtest).
                bar_extremes = ()
                if entry_day and not daily_df.empty:
                    after_entry = daily_df[daily_df.index.date > entry_day]
                    bar_extremes = tuple(after_entry['High' if is_buy else 'Low'].dropna())
                peak = swing_peak(is_buy, entry, stored_peak, latest_price, bar_extremes)
                if not daily_df.empty and len(daily_df) > SWING_TRAIL_ATR_PERIOD:
                    try:
                        atr_series = ta.atr(
                            daily_df['High'], daily_df['Low'], daily_df['Close'],
                            length=SWING_TRAIL_ATR_PERIOD,
                        )
                        if atr_series is not None and not atr_series.dropna().empty:
                            atr_val = float(atr_series.dropna().iloc[-1])
                    except Exception:
                        atr_val = None
                new_sl = chandelier_stop(is_buy, peak, atr_val, trail_mult_for_bucket(hold_duration), sl)
                # Profit protection (off unless SWING_BREAKEVEN_AT_R is set): the risk is
                # entry to the ORIGINAL stop, as in the backtest.
                original_sl = float(trade.get('originalStopLoss') or trade['stopLoss'])
                risk_per_share = abs(entry - original_sl)
                new_sl = swing_breakeven_stop(is_buy, entry, risk_per_share, peak, breakeven_at_r(), new_sl)
                if new_sl != sl:
                    update_trailing_sl(signal_id, new_sl, "TRAILING", peak)
                    sl = new_sl
                elif round(peak, 2) != round(stored_peak, 2):
                    # The stop did not move but the peak did: store it, or the trail
                    # later starts from a lower price than the trade really reached.
                    update_trailing_sl(signal_id, sl, current_state, peak)

                # ── Time-stop (F3): exit flat after N daily bars held ──
                # Mirrors the swing walk in strategies/base.py. "N bars held, neither
                # stop nor target hit" is only knowable once bar N has CLOSED, so this
                # fires on the next session — the backtest's o[entry_idx + N + 1].
                # Deliberately BEFORE the SL/TP block below (which is gated on
                # `not should_close`) so both sides agree on which bar ends the trade.
                # Needs a parseable entry date and real candles; without either we
                # leave the trade alone rather than close it on a guess.
                time_stop_bars = time_stop_bars_for_bucket(hold_duration)
                if time_stop_bars is not None and entry_day and not daily_df.empty:
                    bars_held = int((daily_df.index.date > entry_day).sum())
                    if bars_held >= time_stop_bars:
                        should_close = True
                        exit_price = latest_price
                        close_reason = (
                            f"TIME-STOP ({hold_duration}: held {bars_held} bars "
                            f">= {time_stop_bars})"
                        )

                # ── Stale trade: held N completed daily candles and the last completed
                # close is still short of the minimum profit (off unless configured).
                # Same rule and same bar as the backtest walk in strategies/base.py.
                stale_bars, stale_min_r = stale_exit_for_bucket(hold_duration)
                if not should_close and stale_bars is not None and entry_day and not daily_df.empty:
                    completed = daily_df[daily_df.index.date > entry_day]
                    completed = completed[completed.index.date < datetime.now(IST).date()]
                    if len(completed) and is_stale(
                        is_buy, entry, risk_per_share, len(completed),
                        float(completed['Close'].iloc[-1]), stale_bars, stale_min_r,
                    ):
                        should_close = True
                        exit_price = latest_price
                        close_reason = (
                            f"STALE ({hold_duration}: held {len(completed)} days, "
                            f"still below +{stale_min_r}R)"
                        )

            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
            # SL / TP / Intraday Hit Check
            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
            if not should_close:
                sl_hit = latest_price <= sl if is_buy else latest_price >= sl
                tp_hit = latest_price >= tp if is_buy else latest_price <= tp
                if sl_hit:
                    should_close = True
                    # Price is already through the stop: book the worse of the two.
                    exit_price = stop_exit_price(is_buy, sl, latest_price)
                    close_reason = f"hit SL/Trailing SL (₹{sl}), filled ₹{exit_price}"
                elif tp_hit:
                    should_close = True
                    exit_price = target_exit_price(tp)
                    close_reason = f"hit Target (₹{tp})"

            if not should_close and sig.get('holdDuration') == 'INTRADAY' and is_square_off_time:
                should_close = True
                exit_price = latest_price
                close_reason = "INTRADAY auto square-off (>= 15:15 IST)"
                    
            if should_close:
                print(f"  🔒 AUTO-CLOSE {sig['signalType']} {symbol}: Price ₹{exit_price} {close_reason} (progress: {progress*100:.0f}%)")
                close_trade(signal_id, exit_price)
                
    except Exception as e:
        print(f"  [ERROR] auto-closing signals: {e}")


def main():
    print("🚀 Live Scanner started (Smart Trailing SL v2)")
    print(f"📡 Will POST signals to: {NESTJS_URL}")
    print(f"⏰ Market hours: {MARKET_OPEN} – {MARKET_CLOSE} IST")
    # Actual exit system (3-phase): SL→breakeven & book 35% at 50%, trail below
    # candles & book 35% at 75%, reversal-exit the remainder at 80%+.
    print(f"📐 3-Phase exit: BE+35%@50% | Trail+35%@75% | Reversal@{REVERSAL_ZONE_START*100:.0f}%+ | min qty for partials: {MIN_QTY_FOR_PARTIAL}")
    print("-" * 60)

    last_fired_times = {}
    cycle = 0

    while True:
        now = datetime.now(IST)
        cycle += 1
        cycle_start = time.monotonic()
        print(f"\n[{now.strftime('%H:%M:%S')} IST] ❤️  heartbeat cycle #{cycle} — scanning...")

        if not is_market_open():
            print("  Market is CLOSED. Sleeping 60s...")
            time.sleep(60)
            continue
        # A trading day by the calendar, but is anything trading? Without this an unknown
        # holiday opens paper trades at yesterday's closing prices.
        if not market_is_live():
            print("  The index has no fresh candle today: the market is not trading "
                  "(holiday, closure or a stopped price feed). Nothing opened or closed. Sleeping 120s...")
            time.sleep(120)
            continue

        configs = get_active_configs()
        cache = {}

        # 1. Smart auto-close with trailing SL + reversal detection
        auto_close_signals(cache)

        # 2. Check for new setups
        if now.time() < dtime(9, 30):
            print("  Skipping new setups before 9:30 AM IST (avoiding fake opening moves).")
        elif now.time() >= dtime(15, 15):
            print("  Skipping new setups after 3:15 PM IST (market closing soon).")
        elif not configs:
            print("  No active configurations. Add some via the UI.")
        else:
            for config in configs:
                print(f"  Checking {config[4]} with {config[2]} ({config[3]})...")
                check_and_fire_signal(config, cache, last_fired_times)

        refresh_market_state(cache)
        print(f"  Market: {market_state['regime'] or 'regime unknown'}, today "
              f"{market_state['direction'] or 'direction unknown'}"
              + (f" ({market_state['breadth']}% of stocks above their open)" if market_state['breadth'] is not None else ""))

        elapsed = time.monotonic() - cycle_start
        # Stall detection: if a cycle takes longer than the poll interval, the
        # scanner is falling behind (too many configs / slow yfinance).
        if elapsed > POLL_INTERVAL:
            print(f"  ⚠️ STALL: cycle #{cycle} took {elapsed:.0f}s > poll interval {POLL_INTERVAL}s — scanner is behind.")
        else:
            print(f"  Done in {elapsed:.1f}s ({len(configs)} configs). Sleeping {POLL_INTERVAL}s...")
        blind = sum(1 for d in cannot_evaluate.values() if d == now.date())
        if blind:
            print(f"  ⚠️ {blind} cell(s) could not be evaluated today (strategy returned no signals column).")
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    main()
