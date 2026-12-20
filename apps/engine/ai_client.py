"""The one place the engine talks to an AI model: through the AI router.

The AI router (https://ai.pseo.cloud, on work-pc) is an OpenAI-compatible gateway that
keeps track of which free models are actually answering and picks one. The engine used to
call OpenRouter and then Gemini itself, with its own fallback loop; when Gemini was busy
its raw error text ended up on the Sector page. All of that lives in the router now.

Settings (environment):
  AI_ROUTER_URL    base address ending in /v1. Default is the Docker host gateway, which is
                   how a container on work-pc reaches the router without leaving the machine.
  AI_ROUTER_KEY    this project's key (minted in the router: `mint-key.js mint smart-trading`).
  AI_ROUTER_MODEL  "auto" or a task alias such as "task:reasoning". Never a pinned model id:
                   free model ids die without notice, and the router exists to absorb that.
  AI_ROUTER_TIMEOUT_S  how long to wait for an answer.
  AI_ROUTER_JSON_MODEL  the alias used when the answer must be a fixed form (ask_json).
                   Default "auto". The router checks the answer against the form whichever
                   alias is used and gives valid JSON or an error. Tried on the live facts
                   on 2026-12-20, one answer each: "task:structured_extract" (an 8b model)
                   and "task:reasoning" (a flash-lite model) each wrote one block of text
                   and the first misread the figures; "auto" wrote the review asked for.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass

import httpx

SYSTEM_PROMPT = (
    "You are an expert Indian Stock Market Quantitative Analyst. You provide concise, "
    "insightful, and highly technical fundamental, technical, and sentimental analysis."
)

NOT_CONFIGURED = (
    "> [!WARNING]\n> **AI analysis is not set up.**\n\n"
    "Add `AI_ROUTER_KEY` to the stack's settings file and restart the engine."
)


def _unavailable(detail: str) -> str:
    return (
        "> [!WARNING]\n> **AI analysis is unavailable right now.**\n\n"
        f"{detail} This is usually temporary. Try again in a minute."
    )


@dataclass(frozen=True)
class JsonAnswer:
    """An answer in a fixed form. Exactly one of `data` and `failure` is set."""
    data: dict | None
    model: str | None      # the model that answered, as the router reports it
    failure: str | None    # plain words, never a provider's raw error


class AIClient:
    def __init__(self) -> None:
        self.base_url = os.getenv("AI_ROUTER_URL", "http://172.17.0.1:8771/v1").rstrip("/")
        self.key = os.getenv("AI_ROUTER_KEY", "")
        self.model = os.getenv("AI_ROUTER_MODEL", "auto")
        self.json_model = os.getenv("AI_ROUTER_JSON_MODEL", "auto")
        try:
            self.timeout = float(os.getenv("AI_ROUTER_TIMEOUT_S", "75"))
        except ValueError:
            self.timeout = 75.0

    async def generate(self, prompt: str) -> str:
        """The model's answer as markdown. On any failure, a plain-words notice instead:
        never a provider's raw error body, and never an exception."""
        if not self.key:
            return NOT_CONFIGURED
        payload = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": prompt},
            ],
        }
        headers = {"Authorization": f"Bearer {self.key}", "Content-Type": "application/json"}
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                resp = await client.post(f"{self.base_url}/chat/completions", headers=headers, json=payload)
        except httpx.TimeoutException:
            return _unavailable("The AI router did not answer in time.")
        except httpx.HTTPError as exc:
            print(f"[ai] router unreachable: {type(exc).__name__}: {exc}")
            return _unavailable("The AI router could not be reached.")

        if resp.status_code == 401:
            print("[ai] router rejected the key (401)")
            return "> [!WARNING]\n> **AI analysis is not set up.**\n\nThe AI router rejected this project's key."
        if resp.status_code == 429:
            return _unavailable("Every AI model is busy.")
        if resp.status_code != 200:
            print(f"[ai] router HTTP {resp.status_code}: {resp.text[:300]}")
            return _unavailable("The AI router returned an error.")
        try:
            text = resp.json()["choices"][0]["message"]["content"]
        except (ValueError, KeyError, IndexError, TypeError):
            print(f"[ai] unexpected router response: {resp.text[:300]}")
            return _unavailable("The AI router sent an answer that could not be read.")
        if not isinstance(text, str) or not text.strip():
            return _unavailable("The AI model returned an empty answer.")
        return text

    async def ask_json(self, system: str, prompt: str, name: str, schema: dict) -> JsonAnswer:
        """An answer that fits `schema` (a JSON schema), and which model gave it.

        Used where code acts on the answer (the supervisor agent), so the form is fixed
        and checked by the router. Never raises: a failure comes back in plain words.
        """
        if not self.key:
            return JsonAnswer(None, None, "The AI router key is not set.")
        payload = {
            "model": self.json_model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": prompt},
            ],
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": name, "strict": True, "schema": schema},
            },
        }
        headers = {"Authorization": f"Bearer {self.key}", "Content-Type": "application/json"}
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                resp = await client.post(f"{self.base_url}/chat/completions", headers=headers, json=payload)
        except httpx.TimeoutException:
            return JsonAnswer(None, None, "The AI router did not answer in time.")
        except httpx.HTTPError as exc:
            print(f"[ai] router unreachable: {type(exc).__name__}: {exc}")
            return JsonAnswer(None, None, "The AI router could not be reached.")

        model = resp.headers.get("x-ai-router-model")
        if resp.status_code == 401:
            return JsonAnswer(None, None, "The AI router rejected this project's key.")
        if resp.status_code == 429:
            return JsonAnswer(None, None, "Every AI model is busy.")
        if resp.status_code != 200:
            print(f"[ai] router HTTP {resp.status_code}: {resp.text[:300]}")
            return JsonAnswer(None, model, "No AI model gave an answer in the required form.")
        try:
            body = resp.json()
            model = model or body.get("model")
            data = json.loads(body["choices"][0]["message"]["content"])
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            print(f"[ai] unexpected router response: {resp.text[:300]}")
            return JsonAnswer(None, model, "The AI router sent an answer that could not be read.")
        if not isinstance(data, dict):
            return JsonAnswer(None, model, "The AI router sent an answer that could not be read.")
        return JsonAnswer(data, model, None)


llm = AIClient()
