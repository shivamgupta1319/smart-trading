"""Result dates: what is read from NSE's feed, and when Yahoo's estimate is used.

Run from apps/engine:  python -m pytest test/test_result_dates.py -q
"""
import os
import sys
from datetime import date

import httpx

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import result_dates  # noqa: E402

TODAY = date(2026, 12, 20)

NSE_ROWS = [
    {"bm_symbol": "INFY", "bm_date": "13-Jan-2027", "bm_purpose": "Financial Results", "bm_desc": "To consider Q3 results"},
    {"bm_symbol": "INFY", "bm_date": "23-Oct-2026", "bm_purpose": "Financial Results/Dividend", "bm_desc": ""},
    {"bm_symbol": "INFY", "bm_date": "02-Sep-2026", "bm_purpose": "Buyback", "bm_desc": "To consider a buyback of shares"},
    {"bm_symbol": "INFY", "bm_date": "17-Apr-2025", "bm_purpose": "Other business", "bm_desc": "audited financial RESULTS for the year"},
    {"bm_symbol": "INFY", "bm_date": "not a date", "bm_purpose": "Financial Results"},
    "junk",
]


def test_only_meetings_about_results_are_read_and_bad_rows_are_skipped():
    got = result_dates.parse_nse_meetings(NSE_ROWS)
    assert sorted(got) == [date(2025, 4, 17), date(2026, 10, 23), date(2027, 1, 13)]
    assert got[date(2026, 10, 23)] == "Financial Results/Dividend"
    assert result_dates.parse_nse_meetings({"error": "blocked"}) == {}


def test_nse_not_answering_is_none_and_an_empty_answer_is_no_dates():
    def client(handler):
        return httpx.Client(transport=httpx.MockTransport(handler))

    assert result_dates.fetch_nse(client(lambda r: httpx.Response(403, text="Forbidden")), "INFY") is None
    assert result_dates.fetch_nse(client(lambda r: httpx.Response(200, text="<html>")), "INFY") is None
    assert result_dates.fetch_nse(client(lambda r: httpx.Response(200, json=[])), "INFY") == {}
    seen = {}

    def ok(request):
        seen["url"] = str(request.url)
        return httpx.Response(200, json=NSE_ROWS)

    assert date(2027, 1, 13) in result_dates.fetch_nse(client(ok), "M&M")
    assert "symbol=M%26M" in seen["url"] and "index=equities" in seen["url"]


def test_an_nse_date_ahead_wins_and_yahoo_fills_in_only_where_nse_has_none():
    nse = result_dates.parse_nse_meetings(NSE_ROWS)
    rows = result_dates.rows_for("INFY", nse, date(2027, 1, 12), TODAY)
    assert [(r["date"], r["source"]) for r in rows] == [
        (date(2027, 1, 13), "NSE"), (date(2026, 10, 23), "NSE"),
    ]  # the April 2025 meeting is older than the history kept; Yahoo's estimate is dropped

    past_only = {d: p for d, p in nse.items() if d < TODAY}
    rows = result_dates.rows_for("INFY", past_only, date(2027, 1, 12), TODAY)
    assert (date(2027, 1, 12), "YAHOO_ESTIMATE") in [(r["date"], r["source"]) for r in rows]

    # NSE did not answer and Yahoo has nothing: nothing to store.
    assert result_dates.rows_for("INFY", None, None, TODAY) == []
    assert [r["source"] for r in result_dates.rows_for("INFY", None, date(2027, 1, 12), TODAY)] == ["YAHOO_ESTIMATE"]


def test_the_scheduler_refreshes_result_dates_after_the_daily_fetch():
    src = open(os.path.join(os.path.dirname(__file__), "..", "scheduler", "fetch_scheduler.py")).read()
    daily = src[src.index('run_fetch("scheduled daily")'):]
    assert "run_result_dates()" in daily[: daily.index("last_run_date = now.date()")]


if __name__ == "__main__":
    import pytest
    sys.exit(pytest.main([__file__, "-q"]))
