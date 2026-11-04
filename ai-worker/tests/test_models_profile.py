"""`start.ps1 -Models Copilot` → CAE_LOCAL_MODELS=0: no Ollama / Laya, only Copilot-only runs are accepted."""
import asyncio

import pytest
from fastapi import BackgroundTasks, HTTPException

from app import main


def _request(mode: str) -> main.RunRequest:
    return main.RunRequest(run_id="r1", documents=[], golden_csv="", pipeline_mode=mode, callback_url="http://backend")


def test_health_skips_ollama_without_local_models(monkeypatch):
    monkeypatch.setattr(main, "LOCAL_MODELS", False)
    monkeypatch.setattr(main, "health", lambda *_: pytest.fail("Ollama must not be called"))
    monkeypatch.setattr(main, "list_models", lambda: pytest.fail("Ollama must not be called"))
    h = asyncio.run(main.get_health())
    assert h["status"] == "ok" and h["local_models"] is False
    assert h["ollama_models"] == [] and h["model"] is None


def test_hybrid_run_rejected_without_local_models(monkeypatch):
    monkeypatch.setattr(main, "LOCAL_MODELS", False)
    with pytest.raises(HTTPException) as e:
        asyncio.run(main.start_run(_request("hybrid"), BackgroundTasks(), main.INTERNAL_KEY, "token"))
    assert e.value.status_code == 422 and "-Models Copilot" in e.value.detail


def test_copilot_run_passes_the_models_guard(monkeypatch):
    monkeypatch.setattr(main, "LOCAL_MODELS", False)
    tasks = BackgroundTasks()
    # Empty golden CSV → rejected by the golden-records check, i.e. after the models guard.
    with pytest.raises(HTTPException) as e:
        asyncio.run(main.start_run(_request("copilot"), tasks, main.INTERNAL_KEY, "token"))
    assert e.value.status_code == 422 and "golden_errors" in e.value.detail
