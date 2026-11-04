"""LLM usage capture for telemetry (tokens, premium requests, AI credits, latency).

- Copilot: subscribe a `UsageCollector` to the SDK session (`session.on(collector.on_event)`); the SDK emits one
  `assistant.usage` event per model call, with tokens, `cost` (premium-request multiplier) and
  `copilot_usage.total_nano_aiu` (AI credits × 1e9). `cost` and `total_nano_aiu` are experimental in the SDK.
- Local models (Ollama, Laya): no cost; they report into the collector bound to the current context with
  `record(...)`, so the pipeline can attribute them to a document and stage.
"""

from __future__ import annotations

import contextlib
from collections.abc import Iterator
from contextvars import ContextVar
from dataclasses import asdict, dataclass, field
from datetime import timedelta
from typing import Any


@dataclass
class UsageEntry:
    provider: str                    # copilot | ollama | laya
    model: str | None
    purpose: str                     # classify | extract | investigate | chat
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    premium_requests: float = 0.0
    nano_aiu: float = 0.0
    duration_ms: int = 0

    def to_event(self, document: str | None = None, run_id: str | None = None) -> dict[str, Any]:
        return {"type": "usage", "run_id": run_id, "document": document, **asdict(self)}


@dataclass
class UsageCollector:
    purpose: str
    provider: str = "copilot"
    entries: list[UsageEntry] = field(default_factory=list)

    def add(self, entry: UsageEntry) -> None:
        self.entries.append(entry)

    def on_event(self, ev: Any) -> None:
        """Copilot SDK session handler: keeps only `assistant.usage` events."""
        etype = getattr(ev, "type", None)
        if getattr(etype, "value", etype) != "assistant.usage":
            return
        d = getattr(ev, "data", None)
        if d is None:
            return
        cu = getattr(d, "copilot_usage", None)
        dur = getattr(d, "duration", None)
        self.add(UsageEntry(
            provider=self.provider, model=getattr(d, "model", None), purpose=self.purpose,
            input_tokens=_int(getattr(d, "input_tokens", 0)), output_tokens=_int(getattr(d, "output_tokens", 0)),
            cache_read_tokens=_int(getattr(d, "cache_read_tokens", 0)),
            cache_write_tokens=_int(getattr(d, "cache_write_tokens", 0)),
            premium_requests=_float(getattr(d, "cost", 0)), nano_aiu=_float(getattr(cu, "total_nano_aiu", 0)),
            duration_ms=int(dur.total_seconds() * 1000) if isinstance(dur, timedelta) else _int(dur),
        ))

    def totals(self) -> list[dict[str, Any]]:
        return summarize(self.entries)


def summarize(entries: list[UsageEntry]) -> list[dict[str, Any]]:
    """Totals per (provider, model, purpose) — stored under audit.llm_usage in the record JSON."""
    groups: dict[tuple[str, str | None, str], dict[str, Any]] = {}
    for e in entries:
        g = groups.setdefault((e.provider, e.model, e.purpose), {
            "provider": e.provider, "model": e.model, "purpose": e.purpose, "calls": 0, "input_tokens": 0,
            "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0, "premium_requests": 0.0,
            "ai_credits": 0.0, "duration_ms": 0})
        g["calls"] += 1
        for k in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "duration_ms"):
            g[k] += getattr(e, k)
        g["premium_requests"] = round(g["premium_requests"] + e.premium_requests, 6)
        g["ai_credits"] = round(g["ai_credits"] + e.nano_aiu / 1e9, 9)
    return list(groups.values())


_current: ContextVar[UsageCollector | None] = ContextVar("cae_usage_collector", default=None)


@contextlib.contextmanager
def collecting(collector: UsageCollector) -> Iterator[UsageCollector]:
    """Bind a collector to the current context (propagates into asyncio.to_thread calls started inside)."""
    token = _current.set(collector)
    try:
        yield collector
    finally:
        _current.reset(token)


def record(provider: str, model: str | None, *, input_tokens: int = 0, output_tokens: int = 0,
           duration_ms: int = 0) -> None:
    """Report a local (free) model call into the collector of the current context, if any."""
    c = _current.get()
    if c is not None:
        c.add(UsageEntry(provider=provider, model=model, purpose=c.purpose, input_tokens=input_tokens,
                         output_tokens=output_tokens, duration_ms=duration_ms))


def _int(v: Any) -> int:
    try:
        return int(v or 0)
    except (TypeError, ValueError):
        return 0


def _float(v: Any) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0
