"""Market indexes at a glance: India, the world, and the things that move them.

One call returns every row. A row carries the last close and how far the index has moved
over a day, a week, a month and a year, plus the distance from its one-year high. Numbers
come from daily candles (Yahoo), so during a session the last value is the latest quote and
otherwise the last close; `asOf` says which day it belongs to.

India VIX is in the list. It is shown, and recorded on each paper trade
(`india_vix()` is read by the scanner), but it does not block anything.
"""
from __future__ import annotations

import math
from concurrent.futures import ThreadPoolExecutor

import pandas as pd
import yfinance as yf
from fastapi import APIRouter

from cache import cached

router = APIRouter()

INDEXES_TTL = 300       # seconds; the page is a reference view, not a ticker
INDIA_VIX_SYMBOL = "^INDIAVIX"
FETCH_WORKERS = 8

# kind: "index" (points), "vol" (a fear gauge: up is bad), "price" (commodity or currency),
# "yield" (percent).
GROUPS: list[dict] = [
    {"key": "india", "name": "India", "rows": [
        ("^NSEI", "NIFTY 50", "index"),
        ("^BSESN", "SENSEX", "index"),
        ("^NSEBANK", "NIFTY Bank", "index"),
        ("^NSMIDCP", "NIFTY Next 50", "index"),
        ("NIFTYMIDCAP150.NS", "NIFTY Midcap 150", "index"),
        ("NIFTYSMLCAP250.NS", "NIFTY Smallcap 250", "index"),
        ("^CRSLDX", "NIFTY 500", "index"),
        (INDIA_VIX_SYMBOL, "India VIX", "vol"),
    ]},
    {"key": "india_sectors", "name": "India: sectors", "rows": [
        ("^CNXIT", "NIFTY IT", "index"),
        ("^CNXAUTO", "NIFTY Auto", "index"),
        ("^CNXPHARMA", "NIFTY Pharma", "index"),
        ("^CNXFMCG", "NIFTY FMCG", "index"),
        ("^CNXMETAL", "NIFTY Metal", "index"),
        ("^CNXENERGY", "NIFTY Energy", "index"),
        ("^CNXREALTY", "NIFTY Realty", "index"),
        ("^CNXPSUBANK", "NIFTY PSU Bank", "index"),
        ("NIFTY_FIN_SERVICE.NS", "NIFTY Financial Services", "index"),
    ]},
    {"key": "usa", "name": "United States", "rows": [
        ("^GSPC", "S&P 500", "index"),
        ("^IXIC", "Nasdaq Composite", "index"),
        ("^DJI", "Dow Jones", "index"),
        ("^RUT", "Russell 2000", "index"),
        ("^VIX", "VIX (US)", "vol"),
    ]},
    {"key": "europe", "name": "Europe", "rows": [
        ("^FTSE", "FTSE 100 (UK)", "index"),
        ("^GDAXI", "DAX (Germany)", "index"),
        ("^FCHI", "CAC 40 (France)", "index"),
        ("^STOXX50E", "Euro Stoxx 50", "index"),
    ]},
    {"key": "asia", "name": "Asia Pacific", "rows": [
        ("^N225", "Nikkei 225 (Japan)", "index"),
        ("^HSI", "Hang Seng (Hong Kong)", "index"),
        ("000001.SS", "Shanghai Composite", "index"),
        ("^KS11", "KOSPI (South Korea)", "index"),
        ("^TWII", "Taiwan Weighted", "index"),
        ("^STI", "Straits Times (Singapore)", "index"),
        ("^AXJO", "ASX 200 (Australia)", "index"),
    ]},
    {"key": "macro", "name": "Oil, gold, rupee, rates", "rows": [
        ("BZ=F", "Brent crude (USD)", "price"),
        ("CL=F", "WTI crude (USD)", "price"),
        ("GC=F", "Gold (USD an ounce)", "price"),
        ("INR=X", "US dollar in rupees", "price"),
        ("DX-Y.NYB", "US dollar index", "price"),
        ("^TNX", "US 10-year yield (%)", "yield"),
    ]},
]


def _pct(now: float, then: float | None) -> float | None:
    if then is None or not math.isfinite(then) or then == 0:
        return None
    return round((now / then - 1) * 100, 2)


def summarise(closes: pd.Series) -> dict | None:
    """The figures of one row from its daily closes (oldest first). None when there are
    fewer than two closes. Look-backs are in calendar days, taking the last close on or
    before that day, so markets with different holidays are compared over the same span."""
    closes = closes.dropna()
    if len(closes) < 2:
        return None
    last = float(closes.iloc[-1])
    last_day = closes.index[-1]

    def close_before(days: int) -> float | None:
        earlier = closes[closes.index <= last_day - pd.Timedelta(days=days)]
        return float(earlier.iloc[-1]) if len(earlier) else None

    year = closes[closes.index >= last_day - pd.Timedelta(days=365)]
    high = float(year.max())
    return {
        "last": round(last, 2),
        "previousClose": round(float(closes.iloc[-2]), 2),
        "dayPct": _pct(last, float(closes.iloc[-2])),
        "weekPct": _pct(last, close_before(7)),
        "monthPct": _pct(last, close_before(30)),
        "yearPct": _pct(last, close_before(365)),
        "fromHighPct": _pct(last, high),
        "asOf": pd.Timestamp(last_day).strftime("%Y-%m-%d"),
    }


def _closes(symbol: str) -> pd.Series:
    hist = yf.Ticker(symbol).history(period="13mo", interval="1d")
    if hist.empty:
        return pd.Series(dtype=float)
    closes = hist["Close"]
    closes.index = pd.DatetimeIndex(closes.index).tz_localize(None).normalize()
    return closes


def _row(symbol: str, name: str, kind: str) -> dict:
    base = {"symbol": symbol, "name": name, "kind": kind}
    try:
        figures = summarise(_closes(symbol))
    except Exception as exc:  # one dead ticker must not blank the page
        print(f"[indexes] {symbol}: {type(exc).__name__}: {exc}")
        figures = None
    return {**base, "available": figures is not None, **(figures or {})}


def _build() -> dict:
    flat = [(g["key"], *row) for g in GROUPS for row in g["rows"]]
    with ThreadPoolExecutor(max_workers=FETCH_WORKERS) as pool:
        rows = list(pool.map(lambda r: (r[0], _row(r[1], r[2], r[3])), flat))
    groups = [
        {"key": g["key"], "name": g["name"], "rows": [row for key, row in rows if key == g["key"]]}
        for g in GROUPS
    ]
    loaded = sum(1 for _key, row in rows if row["available"])
    if loaded == 0:
        return None  # not cached: the next request tries again
    return {"status": "ok", "generatedAt": pd.Timestamp.now(tz="UTC").isoformat(), "loaded": loaded,
            "total": len(rows), "groups": groups}


@router.get("/indexes")
def get_indexes():
    """Every index row, grouped. Cached for five minutes."""
    try:
        result = cached("indexes:all", INDEXES_TTL, _build)
    except Exception as exc:
        print(f"[indexes] {type(exc).__name__}: {exc}")
        result = None
    return result or {"status": "unavailable", "message": "The index data could not be loaded just now.", "groups": []}


def india_vix() -> float | None:
    """The latest India VIX, or None. Cached, so the scanner can ask on every signal."""
    def _load():
        figures = summarise(_closes(INDIA_VIX_SYMBOL))
        return figures["last"] if figures else None
    try:
        return cached("indexes:india_vix", INDEXES_TTL, _load)
    except Exception as exc:
        print(f"[indexes] India VIX: {type(exc).__name__}: {exc}")
        return None
