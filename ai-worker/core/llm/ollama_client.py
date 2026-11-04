"""Ollama client returning JSON plus per-value confidence computed from token logprobs.

Ollama reports token logprobs from the model's distribution. We rebuild the generated text from the tokens,
locate every top-level JSON value's character span and aggregate the logprobs of the tokens overlapping it.
"""

from __future__ import annotations

import json
import math
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any

import ollama

from .. import usage

DEFAULT_MODEL = os.environ.get("CAE_LLM_MODEL", "llama3.1:8b")
OLLAMA_HOST = os.environ.get("OLLAMA_HOST", "http://localhost:11434")


@dataclass
class ValueConfidence:
    p_geo: float
    p_min: float
    weakest_token: str | None = None
    weakest_alternative: str | None = None
    n_tokens: int = 0


@dataclass
class LLMResult:
    data: dict[str, Any]
    raw: str
    confidences: dict[str, ValueConfidence] = field(default_factory=dict)
    value_tokens: dict[str, list[tuple[int, int, str, float, list[tuple[str, float]]]]] = field(default_factory=dict)
    model: str = DEFAULT_MODEL
    duration_ms: int = 0
    logprobs_available: bool = True

    def confidence_for(self, key: str, sub_start: int, sub_end: int) -> ValueConfidence | None:
        """Confidence over the tokens covering [sub_start, sub_end) *relative to the value's first character*."""
        toks = [t for t in self.value_tokens.get(key, []) if t[0] < sub_end and t[1] > sub_start]
        if not toks:
            return self.confidences.get(key)
        return _aggregate(toks)


class LLMUnavailable(Exception):
    pass


def _client() -> ollama.Client:
    return ollama.Client(host=OLLAMA_HOST, timeout=180)


def list_models() -> list[str]:
    """Models pulled in the local Ollama (empty when Ollama is not reachable)."""
    try:
        return sorted(m.model for m in _client().list().models)
    except Exception:  # noqa: BLE001
        return []


def health(model: str = DEFAULT_MODEL) -> tuple[bool, str]:
    try:
        models = [m.model for m in _client().list().models]
    except Exception as e:  # noqa: BLE001
        return False, f"Ollama not reachable at {OLLAMA_HOST}: {e}"
    if not any(m == model or m.split(":")[0] == model for m in models):
        return False, f"Model {model} not pulled (available: {', '.join(models)})"
    return True, "ok"


def chat_json(system: str, user: str, schema: dict[str, Any], *, model: str = DEFAULT_MODEL,
              num_ctx: int = 8192, retries: int = 2) -> LLMResult:
    last: Exception | None = None
    for attempt in range(retries + 1):
        try:
            t0 = time.perf_counter()
            r = _client().chat(
                model=model,
                messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
                format=schema,
                options={"temperature": 0, "seed": 42, "num_ctx": num_ctx},
                logprobs=True,
                top_logprobs=5,
                keep_alive="10m",
            )
            content = r.message.content or "{}"
            data = json.loads(content)
            res = LLMResult(data=data, raw=content, model=model, duration_ms=int((time.perf_counter() - t0) * 1000))
            usage.record("ollama", model, input_tokens=int(getattr(r, "prompt_eval_count", 0) or 0),
                         output_tokens=int(getattr(r, "eval_count", 0) or 0), duration_ms=res.duration_ms)
            if r.logprobs:
                res.confidences, res.value_tokens = _value_confidences(content, r.logprobs)
            else:
                res.logprobs_available = False
            return res
        except json.JSONDecodeError as e:
            last = e
        except (ollama.ResponseError, ConnectionError, OSError) as e:
            last = e
            time.sleep(1.5 * (attempt + 1))
        except Exception as e:  # httpx errors
            last = e
            time.sleep(1.5 * (attempt + 1))
    raise LLMUnavailable(f"LLM call failed after {retries + 1} attempts: {last}")


_KEY_RX = re.compile(r'"((?:[^"\\]|\\.)*)"\s*:\s*')


def _value_spans(content: str) -> dict[str, tuple[int, int]]:
    """Character spans of each top-level JSON value (string contents without quotes; literals as-is)."""
    spans: dict[str, tuple[int, int]] = {}
    depth = 0
    i = 0
    n = len(content)
    while i < n:
        ch = content[i]
        if ch == '"':
            m = _KEY_RX.match(content, i)
            if m and depth == 1:
                key = m[1]
                j = m.end()
                if j < n and content[j] == '"':
                    k = j + 1
                    while k < n and not (content[k] == '"' and content[k - 1] != "\\"):
                        k += 1
                    spans[key] = (j + 1, k)
                    i = k + 1
                    continue
                k = j
                if k < n and content[k] in "[{":
                    open_ch, close_ch = content[k], "]" if content[k] == "[" else "}"
                    d, k2 = 0, k
                    while k2 < n:
                        if content[k2] == open_ch:
                            d += 1
                        elif content[k2] == close_ch:
                            d -= 1
                            if d == 0:
                                break
                        k2 += 1
                    spans[key] = (k, k2 + 1)
                    i = k2 + 1
                    continue
                while k < n and content[k] not in ",}\n":
                    k += 1
                spans[key] = (j, k)
                i = k
                continue
            # skip string literal
            k = i + 1
            while k < n and not (content[k] == '"' and content[k - 1] != "\\"):
                k += 1
            i = k + 1
            continue
        if ch in "{[":
            depth += 1
        elif ch in "}]":
            depth -= 1
        i += 1
    return spans


def _aggregate(sel) -> ValueConfidence:
    probs = [math.exp(r[3]) for r in sel]
    geo = math.exp(sum(r[3] for r in sel) / len(sel))
    wi = min(range(len(sel)), key=lambda i: probs[i])
    weakest = sel[wi]
    alt = next((t for t, _ in weakest[4] if t != weakest[2]), None)
    return ValueConfidence(p_geo=round(geo, 4), p_min=round(probs[wi], 4), weakest_token=weakest[2],
                           weakest_alternative=alt, n_tokens=len(sel))


def _value_confidences(content: str, logprobs):
    tokens = [(lp.token, lp.logprob, [(t.token, t.logprob) for t in (lp.top_logprobs or [])]) for lp in logprobs]
    rebuilt = "".join(t[0] for t in tokens)
    offset = rebuilt.find(content) if rebuilt != content else 0
    if offset < 0:
        offset = 0
    ranges = []
    pos = 0
    for tok, lp, tops in tokens:
        ranges.append((pos - offset, pos - offset + len(tok), tok, lp, tops))
        pos += len(tok)
    out: dict[str, ValueConfidence] = {}
    per_value: dict[str, list] = {}
    for key, (s, e) in _value_spans(content).items():
        if e <= s:
            e = s + 1
        sel = [r for r in ranges if r[0] < e and r[1] > s]
        if not sel:
            continue
        out[key] = _aggregate(sel)
        per_value[key] = [(r[0] - s, r[1] - s, r[2], r[3], r[4]) for r in sel]
    return out, per_value
