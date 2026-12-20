"""The supervisor agent's endpoints. See `agent_review.py`."""
from fastapi import APIRouter
from pydantic import BaseModel

import agent_entry
import agent_review

router = APIRouter()


class ReviewRequest(BaseModel):
    facts: dict


@router.post("/weekly-review")
async def weekly_review(body: ReviewRequest):
    """Write the weekly review from the facts the API gathered. Stores nothing."""
    return await agent_review.write_review(body.facts)


class EntryTrade(BaseModel):
    symbol: str
    strategy: str
    side: str                      # BUY | SELL
    holdDuration: str | None = None
    entryPrice: float | None = None
    marketRegime: str | None = None
    indiaVix: float | None = None


class EntryCheckRequest(BaseModel):
    trade: EntryTrade
    company: str | None = None     # the company's name, to find headlines that do not use the symbol


@router.post("/entry-check")
async def entry_check(body: EntryCheckRequest):
    """Would the agent have skipped this entry, going by recent headlines? Stores nothing."""
    return await agent_entry.check_entry(body.trade.model_dump(exclude_none=True), body.company)
