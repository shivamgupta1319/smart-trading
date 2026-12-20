"""The supervisor agent's weekly review: a fixed answer form, and failures in plain words.

Run from apps/engine:  python -m pytest test/test_agent_review.py -q
"""
import asyncio
import json
import os
import sys

import httpx

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import agent_review  # noqa: E402
import ai_client  # noqa: E402

_REAL_ASYNC_CLIENT = httpx.AsyncClient

FACTS = {"week": "14 Dec 2026 to 18 Dec 2026", "pairs": [{"id": 7, "symbol": "IFCI", "trades": 9}]}
GOOD = {"summary": "A quiet week.", "proposals": [{"pairId": 7, "kind": "PAUSE", "reason": "Nine trades, −0.6R."}]}


def _route(monkeypatch, handler, key="ar_test_key"):
    """Point the shared client at a fake router answered by `handler(request)`."""
    monkeypatch.setenv("AI_ROUTER_KEY", key)
    monkeypatch.setenv("AI_ROUTER_URL", "http://router.test/v1")
    monkeypatch.delenv("AI_ROUTER_JSON_MODEL", raising=False)

    def factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return _REAL_ASYNC_CLIENT(*args, **kwargs)

    monkeypatch.setattr(ai_client.httpx, "AsyncClient", factory)
    monkeypatch.setattr(agent_review, "llm", ai_client.AIClient())


def _answer(content, model="mistral:large"):
    return httpx.Response(200, headers={"x-ai-router-model": model},
                          json={"choices": [{"message": {"content": json.dumps(content)}}]})


def _review():
    return asyncio.run(agent_review.write_review(FACTS))


def test_the_request_fixes_the_answer_form_and_never_pins_a_model(monkeypatch):
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["body"] = json.loads(request.content)
        return _answer(GOOD)

    _route(monkeypatch, handler)
    out = _review()
    assert seen["url"] == "http://router.test/v1/chat/completions"
    assert seen["body"]["model"] == "auto"                 # an alias, never a pinned model id
    fmt = seen["body"]["response_format"]
    assert fmt["type"] == "json_schema" and fmt["json_schema"]["strict"] is True
    assert fmt["json_schema"]["schema"]["properties"]["proposals"]["items"]["properties"]["kind"]["enum"] == ["PAUSE", "NOMINATE"]
    assert '"symbol":"IFCI"' in seen["body"]["messages"][1]["content"]      # the facts are sent as given
    system = seen["body"]["messages"][0]["content"]
    assert "never pick, open, close or resize" in system
    assert "testBook: closed trades of pairs that were PAUSED" in system      # the words are explained
    assert "nothing to do with real\n  money" in system
    assert out == {"status": "ok", **GOOD, "model": "mistral:large", "promptVersion": agent_review.PROMPT_VERSION}


def test_no_key_and_every_router_failure_come_back_in_plain_words(monkeypatch):
    called = []
    _route(monkeypatch, lambda r: called.append(1) or _answer(GOOD), key="")
    out = _review()
    assert out["status"] == "unavailable" and "key is not set" in out["reason"] and called == []

    raw = '{"error":{"code":503,"message":"schema_invalid after repair"}}'
    for status, words in ((401, "rejected"), (429, "busy"), (503, "required form"), (500, "required form")):
        _route(monkeypatch, lambda r, s=status: httpx.Response(s, text=raw))
        out = _review()
        assert out["status"] == "unavailable" and words in out["reason"]
        assert "schema_invalid" not in out["reason"] and "{" not in out["reason"]

    def timeout(request):
        raise httpx.ReadTimeout("slow", request=request)

    def refused(request):
        raise httpx.ConnectError("refused", request=request)

    _route(monkeypatch, timeout)
    assert "did not answer in time" in _review()["reason"]
    _route(monkeypatch, refused)
    assert "could not be reached" in _review()["reason"]


def test_an_answer_that_is_not_the_form_is_not_a_review(monkeypatch):
    _route(monkeypatch, lambda r: httpx.Response(200, json={"choices": [{"message": {"content": "Buy IFCI now."}}]}))
    assert "could not be read" in _review()["reason"]
    _route(monkeypatch, lambda r: _answer(["a", "list"]))
    assert _review()["status"] == "unavailable"
    _route(monkeypatch, lambda r: _answer({"summary": "   ", "proposals": []}))
    out = _review()
    assert out["status"] == "unavailable" and "no review text" in out["reason"]
    assert out["model"] == "mistral:large"                 # still recorded: which model failed matters


def test_clean_keeps_only_well_formed_proposals_and_caps_them():
    many = [{"pairId": i, "kind": "PAUSE", "reason": "r"} for i in range(1, 9)]
    assert len(agent_review.clean({"summary": "s", "proposals": many})["proposals"]) == agent_review.MAX_PROPOSALS

    mixed = {
        "summary": " Fine. ",
        "proposals": [
            {"pairId": 3, "kind": "PAUSE", "reason": "  losing  "},
            {"pairId": "3", "kind": "PAUSE", "reason": "id is text"},
            {"pairId": True, "kind": "PAUSE", "reason": "id is a flag"},
            {"pairId": 4, "kind": "BUY", "reason": "not a kind it has"},
            {"pairId": 5, "kind": "NOMINATE", "reason": ""},
            "open a trade",
        ],
    }
    assert agent_review.clean(mixed) == {
        "summary": "Fine.", "proposals": [{"pairId": 3, "kind": "PAUSE", "reason": "losing"}],
    }
    assert agent_review.clean({"summary": "s"}) == {"summary": "s", "proposals": []}
    long_reason = agent_review.clean({"summary": "s", "proposals": [{"pairId": 1, "kind": "PAUSE", "reason": "x" * 5000}]})
    assert len(long_reason["proposals"][0]["reason"]) == agent_review.REASON_MAX


def test_the_agent_endpoint_is_behind_the_key_and_the_ai_rate_limit():
    src = open(os.path.join(os.path.dirname(__file__), "..", "main.py")).read()
    block = src[src.index("agent_router, prefix"):]
    block = block[: block.index(")\n") + 1]
    assert "require_api_key" in block and "llm_rate_limiter" in block


if __name__ == "__main__":
    import pytest
    sys.exit(pytest.main([__file__, "-q"]))
