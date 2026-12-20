"""The supervisor agent's endpoints. See `agent_review.py`."""
from fastapi import APIRouter
from pydantic import BaseModel

import agent_review

router = APIRouter()


class ReviewRequest(BaseModel):
    facts: dict


@router.post("/weekly-review")
async def weekly_review(body: ReviewRequest):
    """Write the weekly review from the facts the API gathered. Stores nothing."""
    return await agent_review.write_review(body.facts)
