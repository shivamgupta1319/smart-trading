"""When each company on the roster announces its results.

Used for a plain rule, not by the AI: every new trade is stamped with whether it was
entered close to a results date (the API reads the "ResultDate" table), so "do not enter
near results" can be judged as a book of its own before it is allowed to block anything.

Sources, tested on 20 stocks on 2026-12-20:
  NSE's board-meeting feed   the official record. It answered for 19 of 20 and gave 144
                             result dates over two years. It knows the next date only once
                             the company has announced the meeting.
  Yahoo's calendar           an ESTIMATE of the next date. Over the same two years its past
                             dates matched 126 of NSE's 144 within a day and missed small
                             stocks entirely, so it is used only where NSE has no future
                             date, and stored marked as an estimate.
"""
from __future__ import annotations

import time
from datetime import date, datetime, timedelta

import httpx

NSE_HOME = "https://www.nseindia.com/"
NSE_BOARD_MEETINGS = "https://www.nseindia.com/api/corporate-board-meetings"
NSE_HEADERS = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.nseindia.com/companies-listing/corporate-filings-board-meetings",
}
PAUSE_BETWEEN_STOCKS_S = 1.0
KEEP_PAST_DAYS = 400          # a little over four quarters of history is enough for the stamp


def parse_nse_meetings(rows: object) -> dict[date, str]:
    """{meeting date: purpose} for the board meetings that consider financial results."""
    out: dict[date, str] = {}
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        purpose = f"{row.get('bm_purpose') or ''} {row.get('bm_desc') or ''}".strip()
        if "result" not in purpose.lower():
            continue
        try:
            day = datetime.strptime(str(row.get("bm_date")), "%d-%b-%Y").date()
        except ValueError:
            continue
        out[day] = (row.get("bm_purpose") or "Financial results")[:120]
    return out


def nse_client() -> httpx.Client:
    """A client that has visited NSE's home page first: the feed wants its cookies."""
    client = httpx.Client(headers=NSE_HEADERS, timeout=20, follow_redirects=True)
    try:
        client.get(NSE_HOME)
    except httpx.HTTPError as exc:
        print(f"   [results] NSE home page: {type(exc).__name__}")
    return client


def fetch_nse(client: httpx.Client, symbol: str) -> dict[date, str] | None:
    """Result-meeting dates from NSE, or None when NSE did not answer for this stock."""
    try:
        resp = client.get(NSE_BOARD_MEETINGS, params={"index": "equities", "symbol": symbol})
        if resp.status_code != 200:
            return None
        return parse_nse_meetings(resp.json())
    except (httpx.HTTPError, ValueError):
        return None


def fetch_yahoo_estimate(symbol: str, today: date) -> date | None:
    """Yahoo's estimate of the next results date, if it gives one in the future."""
    try:
        import yfinance as yf

        calendar = yf.Ticker(f"{symbol}.NS").calendar or {}
        days = [d for d in (calendar.get("Earnings Date") or []) if isinstance(d, date) and d >= today]
        return min(days) if days else None
    except Exception as exc:  # noqa: BLE001 - Yahoo fails in many ways; an estimate is optional
        print(f"   [results] Yahoo calendar failed for {symbol}: {type(exc).__name__}")
        return None


def rows_for(symbol: str, nse: dict[date, str] | None, yahoo: date | None, today: date) -> list[dict]:
    """The rows to store for one stock. Yahoo's estimate is kept only when NSE has no
    date from today on; an NSE date always wins."""
    rows = [{"symbol": symbol, "date": d, "source": "NSE", "purpose": p}
            for d, p in (nse or {}).items() if d >= today - timedelta(days=KEEP_PAST_DAYS)]
    if yahoo is not None and not any(r["date"] >= today for r in rows):
        rows.append({"symbol": symbol, "date": yahoo, "source": "YAHOO_ESTIMATE", "purpose": "Estimated by Yahoo"})
    return rows


def store(conn, symbol: str, rows: list[dict], nse_answered: bool) -> None:
    """Replace this stock's rows (caller owns the transaction). When NSE did not answer,
    its earlier rows are kept and only the estimate is refreshed."""
    from sqlalchemy import text

    if nse_answered:
        conn.execute(text('DELETE FROM "ResultDate" WHERE symbol = :s'), {"s": symbol})
    else:
        conn.execute(text('DELETE FROM "ResultDate" WHERE symbol = :s AND source = \'YAHOO_ESTIMATE\''), {"s": symbol})
        rows = [r for r in rows if r["source"] == "YAHOO_ESTIMATE"]
    for r in rows:
        conn.execute(text(
            'INSERT INTO "ResultDate" (symbol, date, source, purpose, "fetchedAt") '
            'VALUES (:symbol, :date, :source, :purpose, now()) '
            'ON CONFLICT (symbol, date) DO UPDATE SET source = EXCLUDED.source, '
            'purpose = EXCLUDED.purpose, "fetchedAt" = now()'
        ), r)
    # One row per stock saying when it was last looked at, so "no dates" and "never
    # checked" can be told apart.
    conn.execute(text(
        'INSERT INTO "ResultDateCheck" (symbol, "checkedAt", "nseAnswered") VALUES (:s, now(), :ok) '
        'ON CONFLICT (symbol) DO UPDATE SET "checkedAt" = now(), "nseAnswered" = EXCLUDED."nseAnswered"'
    ), {"s": symbol, "ok": nse_answered})


def roster_symbols(conn) -> list[str]:
    from sqlalchemy import text

    return [r[0] for r in conn.execute(text(
        'SELECT DISTINCT s.symbol FROM "ActiveConfiguration" c JOIN "Stock" s ON s.id = c."stockId" ORDER BY 1'
    )).fetchall()]


def refresh(symbols: list[str] | None = None, today: date | None = None) -> dict:
    """Fetch and store result dates for the roster's stocks. Returns a short summary."""
    from db.client import engine

    today = today or date.today()
    if symbols is None:
        with engine.connect() as conn:
            symbols = roster_symbols(conn)
    client = nse_client()
    summary = {"stocks": len(symbols), "nseAnswered": 0, "withFutureDate": 0, "estimates": 0}
    try:
        for symbol in symbols:
            nse = fetch_nse(client, symbol)
            has_future = bool(nse) and any(d >= today for d in nse)
            yahoo = None if has_future else fetch_yahoo_estimate(symbol, today)
            rows = rows_for(symbol, nse, yahoo, today)
            with engine.begin() as conn:
                store(conn, symbol, rows, nse_answered=nse is not None)
            summary["nseAnswered"] += nse is not None
            summary["withFutureDate"] += any(r["date"] >= today for r in rows)
            summary["estimates"] += any(r["source"] == "YAHOO_ESTIMATE" for r in rows)
            time.sleep(PAUSE_BETWEEN_STOCKS_S)
    finally:
        client.close()
    return summary
