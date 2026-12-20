"""The supervisor agent's weekly review (docs/decisions/0001-ai-supervisor-agent.md).

Once a week the API sends the week's facts here. The agent writes a review in plain words
and may propose that a pair is paused or nominate a PROVEN pair for real money. It cannot
open a trade, change a size or touch a limit: its answer has a fixed form, and the API
checks every proposal again before it is stored.

Change PROMPT_VERSION whenever SYSTEM or the form changes. Each review stores the version
it was written with, because a changed agent is partly a new one.
"""
from __future__ import annotations

import json

from ai_client import llm

PROMPT_VERSION = "2026-12-20.2"
MAX_PROPOSALS = 5
SUMMARY_MAX = 4000
REASON_MAX = 600
KINDS = ("PAUSE", "NOMINATE")

SYSTEM = f"""You supervise a rule-based paper trading system for Indian stocks. Fixed rules
open and close every trade. You never pick, open, close or resize a trade.

Each week you are given the facts as JSON. Write a review for the owner and, only where the
facts support it, make proposals:
- PAUSE a pair (one stock with one strategy) whose own closed trades show it is losing.
- NOMINATE a pair for real money. Only a pair whose status is PROVEN.

Rules for you:
- Use only the facts given. Do not use outside knowledge of any stock or of the market.
- A pair with few closed trades proves nothing. If the facts are too thin, say so and make
  no proposals. An empty list is a good answer.
- Open trades count: losers close in days and winners stay open for weeks, so the closed
  result alone looks worse than the book is.
- At most {MAX_PROPOSALS} proposals. Each names a pair by its "id" from the facts and gives
  the reason in one or two sentences with the figures you relied on.
- "summary" is three to six short paragraphs of plain text, two to four sentences each,
  with an empty line between paragraphs. No markdown, no headings, no lists.
  Say what happened this week, what the record shows so far and what is still unknown.
- Round money to whole rupees. Do not explain these rules or the words below back to the
  owner; he knows them.

What the words in the facts mean:
- Paper trading: no real money is used anywhere in these facts.
- Pair: one stock with one strategy. Its status is TESTING (still collecting trades),
  PROVEN (enough trades and profitable in both halves) or PAUSED.
- mainBook: closed trades of pairs that were TESTING or PROVEN when the trade opened.
- testBook: closed trades of pairs that were PAUSED when the trade opened. A paused pair
  keeps paper trading there until it earns its way back. It has nothing to do with real
  money. It is empty until a paused pair closes a trade.
- openTrades.unrealised: what the open trades are worth at the latest prices.
- R: a trade's result divided by the rupees it risked. avgR −1 means a full stop each time.
- switchBook: the main book split by what a market-condition table said at entry.
- backtestAvgR: what the pair's backtest promised. It has not predicted live results.
- Money is in rupees."""

SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "proposals": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "pairId": {"type": "integer"},
                    "kind": {"type": "string", "enum": list(KINDS)},
                    "reason": {"type": "string"},
                },
                "required": ["pairId", "kind", "reason"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["summary", "proposals"],
    "additionalProperties": False,
}


def build_prompt(facts: dict) -> str:
    return "The facts for this week:\n" + json.dumps(facts, ensure_ascii=False, separators=(",", ":"))


def clean(data: object) -> dict | None:
    """The answer reduced to what the API accepts, or None when there is no usable review.

    The router has already checked the form; this is the second check, so a model that
    slips past it cannot hand the API anything but text and well-formed proposals.
    """
    if not isinstance(data, dict):
        return None
    summary = data.get("summary")
    if not isinstance(summary, str) or not summary.strip():
        return None
    proposals = []
    raw = data.get("proposals")
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        pair_id, kind, reason = item.get("pairId"), item.get("kind"), item.get("reason")
        if isinstance(pair_id, bool) or not isinstance(pair_id, int):
            continue
        if kind not in KINDS or not isinstance(reason, str) or not reason.strip():
            continue
        proposals.append({"pairId": pair_id, "kind": kind, "reason": reason.strip()[:REASON_MAX]})
    return {"summary": summary.strip()[:SUMMARY_MAX], "proposals": proposals[:MAX_PROPOSALS]}


async def write_review(facts: dict) -> dict:
    """{"status": "ok", summary, proposals, model, promptVersion} or
    {"status": "unavailable", reason, model, promptVersion}. Never raises."""
    answer = await llm.ask_json(SYSTEM, build_prompt(facts), "weekly_review", SCHEMA)
    base = {"model": answer.model, "promptVersion": PROMPT_VERSION}
    if answer.data is None:
        return {"status": "unavailable", "reason": answer.failure or "The AI did not answer.", **base}
    review = clean(answer.data)
    if review is None:
        return {"status": "unavailable", "reason": "The AI's answer had no review text.", **base}
    return {"status": "ok", **review, **base}
