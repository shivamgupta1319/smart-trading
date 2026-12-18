"""The Indexes page figures (routers/indexes.py). No network: `summarise` is pure.

Run from apps/engine:  python -m pytest test/test_indexes.py -q
"""
import os
import sys

import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from routers import indexes  # noqa: E402
from routers.indexes import GROUPS, summarise  # noqa: E402


def _closes(values, end="2026-12-18"):
    idx = pd.bdate_range(end=end, periods=len(values))
    return pd.Series(values, index=idx, dtype=float)


def test_changes_are_measured_over_calendar_spans():
    values = [100.0] * 300
    values[-1] = 110.0          # today
    values[-2] = 100.0          # yesterday
    closes = _closes(values)
    closes.iloc[-8] = 88.0      # 9 Dec: older than the 7-day look-back, which lands on 11 Dec
    out = summarise(closes)
    assert out["last"] == 110.0 and out["previousClose"] == 100.0
    assert out["dayPct"] == 10.0
    assert out["weekPct"] == 10.0            # last close on or before 11 Dec = 100
    assert out["monthPct"] == 10.0
    assert out["yearPct"] == 10.0
    assert out["fromHighPct"] == 0.0         # today is the one-year high
    assert out["asOf"] == "2026-12-18"


def test_distance_from_the_high_and_missing_history():
    values = [100.0] * 30
    values[10] = 200.0
    out = summarise(_closes(values))
    assert out["fromHighPct"] == -50.0
    assert out["yearPct"] is None            # only six weeks of history
    assert summarise(_closes([100.0])) is None
    assert summarise(pd.Series(dtype=float)) is None


def test_one_dead_symbol_does_not_blank_the_page(monkeypatch):
    def fake(symbol):
        if symbol == "^BSESN":
            raise RuntimeError("no data")
        return _closes([100.0, 101.0, 102.0])
    monkeypatch.setattr(indexes, "_closes", fake)
    out = indexes._build()
    rows = {r["symbol"]: r for g in out["groups"] for r in g["rows"]}
    assert out["status"] == "ok" and out["loaded"] == out["total"] - 1
    assert rows["^BSESN"]["available"] is False
    assert rows["^NSEI"]["available"] is True and rows["^NSEI"]["last"] == 102.0


def test_nothing_loaded_is_reported_and_not_cached(monkeypatch):
    monkeypatch.setattr(indexes, "_closes", lambda symbol: pd.Series(dtype=float))
    assert indexes._build() is None


def test_the_list_has_india_vix_and_no_duplicate_symbols():
    symbols = [row[0] for g in GROUPS for row in g["rows"]]
    assert len(symbols) == len(set(symbols))
    assert indexes.INDIA_VIX_SYMBOL in symbols
    assert {g["key"] for g in GROUPS} >= {"india", "usa", "europe", "asia", "macro"}
