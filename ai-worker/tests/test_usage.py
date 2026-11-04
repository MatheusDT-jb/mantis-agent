import asyncio
from datetime import timedelta
from enum import Enum
from types import SimpleNamespace

from core.usage import UsageCollector, collecting, record, summarize


class FakeType(Enum):
    ASSISTANT_USAGE = "assistant.usage"
    ASSISTANT_MESSAGE = "assistant.message"


def usage_event(model="claude-sonnet-5.5", inp=1200, out=300, cache_read=800, cost=1.0, nano_aiu=2.5e9, ms=4200):
    data = SimpleNamespace(model=model, input_tokens=inp, output_tokens=out, cache_read_tokens=cache_read,
                           cache_write_tokens=None, cost=cost, copilot_usage=SimpleNamespace(total_nano_aiu=nano_aiu),
                           duration=timedelta(milliseconds=ms))
    return SimpleNamespace(type=FakeType.ASSISTANT_USAGE, data=data)


def test_collector_keeps_only_usage_events_and_maps_fields():
    c = UsageCollector(purpose="investigate")
    c.on_event(SimpleNamespace(type=FakeType.ASSISTANT_MESSAGE, data=SimpleNamespace(content="hi")))
    c.on_event(usage_event())
    c.on_event(usage_event(inp=100, out=50, cache_read=0, cost=0.0, nano_aiu=0, ms=900))
    assert len(c.entries) == 2
    e = c.entries[0]
    assert (e.provider, e.model, e.purpose) == ("copilot", "claude-sonnet-5.5", "investigate")
    assert (e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_tokens) == (1200, 300, 800, 0)
    assert e.premium_requests == 1.0 and e.nano_aiu == 2.5e9 and e.duration_ms == 4200


def test_collector_accepts_plain_string_event_type():
    c = UsageCollector(purpose="chat")
    c.on_event(SimpleNamespace(type="assistant.usage", data=SimpleNamespace(model="m", input_tokens=1)))
    assert c.entries[0].input_tokens == 1 and c.entries[0].nano_aiu == 0.0


def test_summary_groups_and_converts_ai_credits():
    c = UsageCollector(purpose="investigate")
    c.on_event(usage_event())
    c.on_event(usage_event())
    [g] = summarize(c.entries)
    assert g["calls"] == 2 and g["input_tokens"] == 2400 and g["premium_requests"] == 2.0
    assert g["ai_credits"] == 5.0 and g["duration_ms"] == 8400


def test_local_calls_are_recorded_into_the_bound_collector_across_threads():
    def local_model_call():
        record("ollama", "llama3.1:8b", input_tokens=900, output_tokens=120, duration_ms=1500)

    async def stage():
        c = UsageCollector(purpose="extract", provider="local")
        with collecting(c):
            await asyncio.to_thread(local_model_call)
        return c

    c = asyncio.run(stage())
    assert [(e.provider, e.purpose, e.input_tokens, e.premium_requests) for e in c.entries] == [
        ("ollama", "extract", 900, 0.0)]
    record("ollama", "x")  # no collector bound: silently ignored


def test_usage_event_payload():
    c = UsageCollector(purpose="investigate")
    c.on_event(usage_event())
    ev = c.entries[0].to_event(document="07_telecom_norte_jcp_SCAN.pdf", run_id="r1")
    assert ev["type"] == "usage" and ev["document"] == "07_telecom_norte_jcp_SCAN.pdf" and ev["nano_aiu"] == 2.5e9
