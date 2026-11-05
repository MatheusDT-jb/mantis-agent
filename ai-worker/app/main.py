"""AI worker HTTP API (called by the .NET backend only).

POST /v1/runs                 start a batch (documents fetched from the backend, events/artifacts posted back)
POST /v1/runs/{id}/cancel     cancel a running batch
POST /v1/records/revalidate   apply human corrections and re-run rules/routing (no LLM)
POST /v1/chat                 run-scoped Copilot chat (Server-Sent Events)
POST /v1/reviews/assist       review assistant: analyst instruction → proposal (approve / reject / correct)
POST /v1/auth/copilot-check   validate a GitHub token for Copilot and list models
POST /v1/preview              extracted text of a document (UI preview of formats the browser can't render)
GET  /health                  liveness + dependencies
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import secrets
import shutil
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

import httpx
from fastapi import BackgroundTasks, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from core.golden import parse_golden_csv
from core.llm import laya_client
from core.llm.ollama_client import DEFAULT_MODEL, OLLAMA_HOST, health, list_models
from core.pipeline import RunConfig
from core.policy import load_policy
from core.revalidate import CorrectionError, revalidate
from core.runner import run_batch

log = logging.getLogger("cae.worker")
logging.basicConfig(level=logging.INFO)
logging.getLogger("RapidOCR").setLevel(logging.WARNING)

INTERNAL_KEY = os.environ.get("CAE_INTERNAL_KEY") or ""
if not INTERNAL_KEY:
    # No shared key (F7): accept nothing rather than a well-known default. The AppHost always sets CAE_INTERNAL_KEY.
    INTERNAL_KEY = secrets.token_hex(32)
    log.warning("CAE_INTERNAL_KEY is not set: the worker generated a random key, so the backend can't call it")
MAX_DOCUMENT_BYTES = int(os.environ.get("CAE_MAX_DOCUMENT_BYTES", str(20 * 1024 * 1024)))
RUN_LOCK = asyncio.Semaphore(int(os.environ.get("CAE_MAX_CONCURRENT_RUNS", "1")))
CANCELLED: set[str] = set()
ACTIVE: dict[str, str] = {}
# start.ps1 -Models Copilot → the AppHost sets CAE_LOCAL_MODELS=0: no Ollama / Laya on this machine, Copilot-only runs.
LOCAL_MODELS = os.environ.get("CAE_LOCAL_MODELS", "1").lower() not in ("0", "false", "no", "off")
NO_LOCAL_MODELS_MSG = ("This environment runs without local models (started with -Models Copilot): "
                       "choose the Copilot-only pipeline in Run settings")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if LOCAL_MODELS:
        log.info("AI worker starting (Ollama %s, model %s, Laya %s)", OLLAMA_HOST, DEFAULT_MODEL,
                 laya_client.LAYA_MODEL if laya_client.ENABLED else "disabled")
    else:
        log.info("AI worker starting without local models (Copilot-only profile)")
    preload = asyncio.create_task(asyncio.to_thread(laya_client.preload))  # no-op when Laya is disabled
    yield
    preload.cancel()


app = FastAPI(title="Mantis AI Worker", version="1.0.0", lifespan=lifespan)


def _auth(key: str | None) -> None:
    if key is None or not secrets.compare_digest(key, INTERNAL_KEY):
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
    pipeline_mode: Literal["hybrid", "copilot"] = "hybrid"
    # per-step models: classify / extract / investigate (Copilot model ids) and local_extract (Ollama model)
    models: dict[str, str | None] = Field(default_factory=dict)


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
    from agents.copilot_investigator import MODEL_PREFERENCE

    if not LOCAL_MODELS:
        return {"status": "ok", "local_models": False, "ollama": "not used (Copilot-only models)", "model": None,
                "laya": laya_client.status(), "ollama_models": [], "copilot_preference": MODEL_PREFERENCE,
                "active_runs": list(ACTIVE)}
    ok, msg = await asyncio.to_thread(health, DEFAULT_MODEL)
    return {"status": "ok" if ok else "degraded", "local_models": True, "ollama": msg, "model": DEFAULT_MODEL,
            "laya": laya_client.status(), "ollama_models": await asyncio.to_thread(list_models),
            "copilot_preference": MODEL_PREFERENCE, "active_runs": list(ACTIVE)}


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
    if not LOCAL_MODELS and req.pipeline_mode != "copilot":
        raise HTTPException(422, NO_LOCAL_MODELS_MSG)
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
                from agents.factory import build_copilot

                wiring = build_copilot(req.pipeline_mode, req.use_copilot, token,
                                       classify_model=req.models.get("classify"),
                                       extract_model=req.models.get("extract"),
                                       investigate_model=req.models.get("investigate") or req.copilot_model)
                investigator = wiring.investigator
                cfg = RunConfig(run_id=req.run_id, policy=load_policy(req.policy_profile), golden=golden,
                                model=req.models.get("local_extract") or req.model or DEFAULT_MODEL,
                                investigator=investigator, emit=emit, cancelled=lambda: req.run_id in CANCELLED,
                                mode=req.pipeline_mode, cloud=wiring.cloud)
                out_dir = work / "output"
                try:
                    result = await run_batch(files, out_dir, cfg)
                finally:
                    await wiring.close()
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
                # Downloaded documents and output JSONs are plaintext copies: never leave them in the temp folder (F6).
                shutil.rmtree(work, ignore_errors=True)


class ReportsRequest(BaseModel):
    run_id: str
    records: list[dict[str, Any]]
    golden_summary: dict[str, Any] = Field(default_factory=dict)


class PreviewRequest(BaseModel):
    file_name: str
    content_b64: str


@app.post("/v1/preview")
async def preview(req: PreviewRequest, x_internal_key: str | None = Header(None)):
    """Text the agent reads from a document (OCR included), for formats the browser can't display natively.
    Containers (zip, e-mail attachments) return one part per file."""
    _auth(x_internal_key)
    from core.parsing.registry import UnsupportedDocument, expand, parse_file

    if len(req.content_b64) // 4 * 3 > MAX_DOCUMENT_BYTES + 3:  # checked before decoding
        raise HTTPException(413, f"Document is larger than the {MAX_DOCUMENT_BYTES // (1024 * 1024)} MB limit")
    try:
        raw = base64.b64decode(req.content_b64, validate=True)
    except ValueError as e:
        raise HTTPException(400, "content_b64 is not valid base64") from e

    def work() -> list[dict[str, Any]]:
        tmp = Path(tempfile.mkdtemp(prefix="cae_prev_"))
        try:
            src = tmp / (Path(req.file_name).name or "document")
            src.write_bytes(raw)
            parts: list[dict[str, Any]] = []
            for f in expand(src, tmp):
                try:
                    d = parse_file(f, tmp)
                except UnsupportedDocument as e:
                    parts.append({"file_name": f.name, "error": f"{e.reason}: {e}"})
                    continue
                parts.append({"file_name": f.name, "parser": d.parser, "source_kind": d.source_kind, "pages": d.pages,
                              "ocr_mean": d.ocr_mean, "text": d.full_text, "warnings": d.warnings})
            return parts
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    try:
        parts = await asyncio.to_thread(work)
    except UnsupportedDocument as e:
        raise HTTPException(422, f"{e.reason}: {e}") from e
    return {"parts": parts}


@app.post("/v1/reports")
async def reports(req: ReportsRequest, x_internal_key: str | None = Header(None)):
    """Regenerate the exceptions report (MD + CSV) from the current records (after human review)."""
    _auth(x_internal_key)
    from core.models import CorporateActionRecord
    from core.report import write_exceptions

    recs = [CorporateActionRecord.model_validate(r) for r in req.records]
    out = Path(tempfile.mkdtemp(prefix="cae_rep_"))
    try:
        md, csv_path = write_exceptions(recs, out, req.run_id, req.golden_summary)
        return {"md": md.read_text(encoding="utf-8"), "csv": csv_path.read_text(encoding="utf-8")}
    finally:
        shutil.rmtree(out, ignore_errors=True)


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


class ReviewAssistRequest(BaseModel):
    record: dict[str, Any]
    reasons: list[dict[str, Any]] = Field(default_factory=list)
    message: str
    history: list[dict[str, str]] = Field(default_factory=list)
    copilot_model: str | None = None


@app.post("/v1/reviews/assist")
async def review_assist(req: ReviewAssistRequest, x_internal_key: str | None = Header(None),
                        x_github_token: str | None = Header(None)):
    """Turn an analyst's instruction about one flagged record into a proposal (never applied here)."""
    _auth(x_internal_key)
    if not x_github_token:
        raise HTTPException(401, "Sign in to Copilot to use the review assistant")
    from agents.copilot_investigator import CopilotInvestigator
    from agents.review_agent import assist

    inv = CopilotInvestigator(github_token=x_github_token, model=req.copilot_model)
    try:
        return await assist(inv, req.record, req.reasons, req.message, req.history)
    except Exception as e:
        log.exception("review assist failed")
        raise HTTPException(502, f"Review assistant failed: {type(e).__name__}: {str(e)[:200]}") from e
    finally:
        await inv.close()
