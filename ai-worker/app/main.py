"""AI worker HTTP API (called by the .NET backend only).

POST /v1/runs                 start a batch (documents fetched from the backend, events/artifacts posted back)
POST /v1/runs/{id}/cancel     cancel a running batch
POST /v1/records/revalidate   apply human corrections and re-run rules/routing (no LLM)
POST /v1/chat                 run-scoped Copilot chat (Server-Sent Events)
POST /v1/auth/copilot-check   validate a GitHub token for Copilot and list models
GET  /health                  liveness + dependencies
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from fastapi import BackgroundTasks, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from core.golden import parse_golden_csv
from core.llm import laya_client
from core.llm.ollama_client import DEFAULT_MODEL, OLLAMA_HOST, health
from core.pipeline import RunConfig
from core.policy import load_policy
from core.revalidate import CorrectionError, revalidate
from core.runner import run_batch
from ports.investigator import NullInvestigator

log = logging.getLogger("cae.worker")
logging.basicConfig(level=logging.INFO)
logging.getLogger("RapidOCR").setLevel(logging.WARNING)

INTERNAL_KEY = os.environ.get("CAE_INTERNAL_KEY", "dev-internal-key")
RUN_LOCK = asyncio.Semaphore(int(os.environ.get("CAE_MAX_CONCURRENT_RUNS", "1")))
CANCELLED: set[str] = set()
ACTIVE: dict[str, str] = {}


@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info("AI worker starting (Ollama %s, model %s, Laya %s)", OLLAMA_HOST, DEFAULT_MODEL,
             laya_client.LAYA_MODEL if laya_client.ENABLED else "disabled")
    preload = asyncio.create_task(asyncio.to_thread(laya_client.preload))  # don't block startup on model load
    yield
    preload.cancel()


app = FastAPI(title="CAE AI Worker", version="1.0.0", lifespan=lifespan)


def _auth(key: str | None) -> None:
    if key != INTERNAL_KEY:
        raise HTTPException(status_code=401, detail="invalid internal key")


class DocumentRef(BaseModel):
    id: str
    file_name: str
    url: str = Field(description="Backend URL to download the content (internal key required)")


class RunRequest(BaseModel):
    run_id: str
    documents: list[DocumentRef]
    golden_csv: str
    golden_name: str = "golden_records.csv"
    policy_profile: str = "case"
    callback_url: str = Field(description="Backend base URL for /internal/runs/{run_id}/...")
    model: str | None = None
    copilot_model: str | None = None
    use_copilot: bool = True


class RevalidateRequest(BaseModel):
    record: dict[str, Any]
    corrections: list[dict[str, Any]]
    golden_csv: str
    policy_profile: str = "case"


class ChatRequest(BaseModel):
    question: str
    history: list[dict[str, str]] = Field(default_factory=list)
    records: list[dict[str, Any]] = Field(default_factory=list)
    exceptions_md: str = ""
    copilot_model: str | None = None


@app.get("/health")
async def get_health():
    ok, msg = await asyncio.to_thread(health, DEFAULT_MODEL)
    return {"status": "ok" if ok else "degraded", "ollama": msg, "model": DEFAULT_MODEL, "laya": laya_client.status(),
            "active_runs": list(ACTIVE)}


@app.get("/alive")
async def alive():
    return {"status": "ok"}


@app.post("/v1/auth/copilot-check")
async def copilot_check(x_internal_key: str | None = Header(None), x_github_token: str | None = Header(None)):
    _auth(x_internal_key)
    if not x_github_token:
        raise HTTPException(400, "X-GitHub-Token required")
    from agents.copilot_investigator import CopilotInvestigator

    inv = CopilotInvestigator(github_token=x_github_token)
    try:
        ok, who, models = await inv.check()
    finally:
        await inv.close()
    return {"ok": ok, "detail": who, "models": models}


@app.post("/v1/runs", status_code=202)
async def start_run(req: RunRequest, background: BackgroundTasks, x_internal_key: str | None = Header(None),
                    x_github_token: str | None = Header(None)):
    _auth(x_internal_key)
    golden = parse_golden_csv(req.golden_csv.encode("utf-8"), source=req.golden_name)
    if golden.errors:
        raise HTTPException(422, {"golden_errors": golden.errors})
    background.add_task(_execute_run, req, x_github_token)
    return {"run_id": req.run_id, "status": "queued"}


@app.post("/v1/runs/{run_id}/cancel")
async def cancel_run(run_id: str, x_internal_key: str | None = Header(None)):
    _auth(x_internal_key)
    CANCELLED.add(run_id)
    return {"run_id": run_id, "status": "cancelling"}


async def _execute_run(req: RunRequest, token: str | None) -> None:
    headers = {"X-Internal-Key": INTERNAL_KEY}
    base = (os.environ.get("CAE_BACKEND_URL") or req.callback_url).rstrip("/")
    async with httpx.AsyncClient(timeout=60) as http:
        queue: asyncio.Queue = asyncio.Queue()
        counter = {"n": 0}

        async def post_events(batch: list[dict]) -> None:
            for attempt in range(3):
                try:
                    r = await http.post(f"{base}/internal/runs/{req.run_id}/events", json={"events": batch}, headers=headers)
                    r.raise_for_status()
                    return
                except Exception as e:  # noqa: BLE001
                    log.warning("event callback failed (%s), retry %d", e, attempt)
                    await asyncio.sleep(1 + attempt)

        async def pump() -> None:
            # single consumer → events reach the backend in order (batched when they pile up)
            while True:
                item = await queue.get()
                if item is None:
                    return
                batch = [item]
                while not queue.empty() and len(batch) < 50:
                    nxt = queue.get_nowait()
                    if nxt is None:
                        await post_events(batch)
                        return
                    batch.append(nxt)
                await post_events(batch)

        def emit(e: dict) -> None:
            counter["n"] += 1
            queue.put_nowait({**e, "event_id": f"{req.run_id}-{counter['n']}"})

        pump_task = asyncio.create_task(pump())

        async with RUN_LOCK:
            ACTIVE[req.run_id] = "running"
            work = Path(tempfile.mkdtemp(prefix=f"cae_in_{req.run_id}_"))
            try:
                files = []
                for d in req.documents:
                    url = d.url if d.url.startswith("http") else f"{base}{d.url}"
                    r = await http.get(url, headers=headers)
                    r.raise_for_status()
                    p = work / Path(d.file_name).name
                    p.write_bytes(r.content)
                    files.append(p)
                golden = parse_golden_csv(req.golden_csv.encode("utf-8"), source=req.golden_name)
                investigator = NullInvestigator()
                if req.use_copilot and token:
                    from agents.copilot_investigator import CopilotInvestigator

                    investigator = CopilotInvestigator(github_token=token, model=req.copilot_model)
                elif req.use_copilot:
                    investigator = NullInvestigator("No GitHub token: user is not signed in to Copilot")
                cfg = RunConfig(run_id=req.run_id, policy=load_policy(req.policy_profile), golden=golden,
                                model=req.model or DEFAULT_MODEL, investigator=investigator, emit=emit,
                                cancelled=lambda: req.run_id in CANCELLED)
                out_dir = work / "output"
                try:
                    result = await run_batch(files, out_dir, cfg)
                finally:
                    if hasattr(investigator, "close"):
                        await investigator.close()
                queue.put_nowait(None)
                await pump_task
                for rec in result.records:
                    await http.post(f"{base}/internal/runs/{req.run_id}/records", headers=headers,
                                    json=rec.model_dump(mode="json"))
                for p in result.outputs:
                    await http.post(f"{base}/internal/runs/{req.run_id}/artifacts", headers=headers,
                                    files={"file": (p.name, p.read_bytes(), "application/octet-stream")})
                await post_events([{"type": "run", "run_id": req.run_id, "status": "artifacts_ready",
                                    "event_id": f"{req.run_id}-artifacts"}])
            except Exception as e:  # noqa: BLE001
                log.exception("run %s failed", req.run_id)
                if not pump_task.done():
                    queue.put_nowait(None)
                    await pump_task
                await post_events([{"type": "run", "run_id": req.run_id, "status": "failed", "message": str(e),
                                    "event_id": f"{req.run_id}-failed"}])
            finally:
                ACTIVE.pop(req.run_id, None)
                CANCELLED.discard(req.run_id)


class ReportsRequest(BaseModel):
    run_id: str
    records: list[dict[str, Any]]
    golden_summary: dict[str, Any] = Field(default_factory=dict)


@app.post("/v1/reports")
async def reports(req: ReportsRequest, x_internal_key: str | None = Header(None)):
    """Regenerate the exceptions report (MD + CSV) from the current records (after human review)."""
    _auth(x_internal_key)
    from core.models import CorporateActionRecord
    from core.report import write_exceptions

    recs = [CorporateActionRecord.model_validate(r) for r in req.records]
    out = Path(tempfile.mkdtemp(prefix="cae_rep_"))
    md, csv_path = write_exceptions(recs, out, req.run_id, req.golden_summary)
    return {"md": md.read_text(encoding="utf-8"), "csv": csv_path.read_text(encoding="utf-8")}


@app.post("/v1/records/revalidate")
async def revalidate_record(req: RevalidateRequest, x_internal_key: str | None = Header(None)):
    _auth(x_internal_key)
    golden = parse_golden_csv(req.golden_csv.encode("utf-8"))
    try:
        rec = revalidate(req.record, req.corrections, golden, load_policy(req.policy_profile))
    except CorrectionError as e:
        raise HTTPException(422, str(e)) from e
    return rec.model_dump(mode="json")


@app.post("/v1/chat")
async def chat(req: ChatRequest, x_internal_key: str | None = Header(None), x_github_token: str | None = Header(None)):
    _auth(x_internal_key)
    if not x_github_token:
        raise HTTPException(401, "Sign in to Copilot to use the chat")
    from agents.chat_agent import ChatAgent
    from agents.copilot_investigator import CopilotInvestigator

    inv = CopilotInvestigator(github_token=x_github_token, model=req.copilot_model)
    agent = ChatAgent(inv)

    async def gen():
        try:
            async for item in agent.stream(req.question, req.history, req.records, req.exceptions_md):
                yield {"event": item["type"], "data": json.dumps(item, ensure_ascii=False, default=str)}
        finally:
            await inv.close()
    return EventSourceResponse(gen())
